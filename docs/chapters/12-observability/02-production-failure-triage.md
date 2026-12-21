---
chapter: "12"
chapter_title: "Observability"
problem_id: "12-02"
title: "프로덕션 에이전트의 지연·에러·프롬프트 버전별 품질 저하를 진단한다"
repos: ["phoenix", "langfuse", "adk-python", "openai-agents-python"]
tags: ["OpenTelemetry", "span-query-DSL", "online-evaluation", "trace-integrity", "ingestion-latency", "cost-attribution"]
---

# Chapter 12. Observability — 문제 02. 프로덕션 에이전트의 지연·에러·프롬프트 버전별 품질 저하를 진단한다

> **핵심 질문:** 실패 원인을 어떻게 추적하는가?

## 1. 발생 상황 (Problem Statement)

프로덕션 에이전트에 하루 수천~수만 건의 실행이 쌓이면, 장애 대응의 첫 질문은 "무엇이 실패했나"에서 "**어느 집합이 언제부터 나빠졌나**"로 바뀝니다. 실제로 마주치는 질문은 다음과 같습니다.

- **지연:** p95 응답 시간이 2배로 늘었다. LLM 호출이 느려진 것인지, 특정 도구(MCP 서버 등)가 느려진 것인지, 서브에이전트 Handoff가 루프를 돌고 있는 것인지 알아야 합니다.
- **에러:** 같은 도구 인자 패턴에서 반복해서 실패하는가? 에러가 한 스팬에서 끝나는지, 트레이스 전체를 실패시키는지도 구분해야 합니다.
- **버전별 품질 저하:** 프롬프트 v12 배포 뒤 사용자 불만이 늘었다. 그런데 에러 코드는 그대로입니다. 출력 품질이 떨어진 것은 LLM-as-judge 같은 평가 신호를 붙여야만 보입니다.

이 문제를 방치하면 실패 양상이 다음과 같이 증폭됩니다.

1. **오염된 트레이스 트리:** 비동기 스트리밍에서 컨텍스트가 새면 이후 스팬이 이미 끝난 스팬의 자식으로 붙습니다. 이 상태에서는 "느린 스팬"을 찾아도 엉뚱한 부모에게 지연이 귀속되어 잘못된 원인을 고치게 됩니다.
2. **관측 지연:** 수집 파이프라인이 수 분씩 늦으면, 롤백 결정 시점에 아직 데이터가 보이지 않습니다.
3. **필터 불가능:** 스팬 단위 검색만 있고 "에러 스팬이 2개 이상이고 총비용이 $0.5를 넘는 트레이스" 같은 **트레이스 단위 질의**가 없으면, 수천 건을 눈으로 훑어야 합니다.
4. **품질 신호 부재:** 에러가 아닌 품질 저하는 평가를 따로 돌리지 않으면 영원히 보이지 않습니다. 평가를 돌리더라도 "왜 이 세션은 평가되지 않았는지"를 관측할 수 없으면 커버리지가 조용히 무너집니다.

이 장에서 다루는 4개 오픈소스는 이 문제의 **서로 다른 층**을 해결합니다.

| 레포 | 담당하는 층 |
|---|---|
| Phoenix | 저장·질의·온라인 평가 |
| Langfuse | 수집 지연 |
| Google ADK | 계측 시점의 트리 무결성 |
| OpenAI Agents SDK | 프레임워크 내장 스팬 계층 |

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Arize Phoenix — "스팬을 SQL로 영속화하고, 트레이스 단위 DSL과 quiet-period 온라인 평가로 품질 저하까지 질의 가능하게 만든다"

Phoenix는 이 문제에 가장 넓게 대응합니다. 아래에서 세 개의 하위 메커니즘으로 나눠 봅니다.

#### A-1. 버퍼링 `Tracer` + 분리된 OTel 컨텍스트 → 내부 LLM 호출의 트레이스·비용 영속화

- **동작 흐름:** `Tracer(span_cost_calculator=...)` 생성 → `detached_otel_context(parent_context)`로 깨끗한 Context를 attach → `llm_client.chat_completion_create(tracer=tracer, otel_context=...)`가 스팬 생성 → `_BufferedSpanExporter.export`에 누적 → `tracer.get_db_traces(project_id)` → `session.add_all(db_traces)` → `SpanInsertEvent` 발행 → `SpanCostSummaryByExperimentDataLoader`가 실험 단위로 비용 집계
- **핵심 구현 디테일:**
  - 작업마다 전용 `TracerProvider`를 만들고 `SpanLimits(max_span_attributes=100_000)`를 설정합니다. OTel 기본 한도 128로는 긴 멀티스텝 대화의 메시지 이력 속성이 **축출(evict)** 되기 때문입니다.
  - `shutdown_on_exit=False`를 지정해 프로세스 종료 훅이 작업별 프로바이더를 건드리지 않게 합니다.
  - `_BufferedSpanExporter`는 lock으로 보호되는 메모리 리스트에 완료된 스팬을 쌓습니다. OTLP → BulkInserter 수집 경로를 거치지 않고 trace·span·span_cost 모델을 바로 만들어 한 번에 DB에 기록합니다.
  - `_SERVICE_NAME = 'arize-phoenix-server'`인 서버 APM 플레인과 OpenInference 플레인을 분리합니다. `_ProviderSpanRegistry`는 `on_start`에서 조상 span_id 집합을 미리 계산해 두므로 `is_descendant`를 O(1)로 판정할 수 있습니다.
  - `SpanCostSummaryByExperimentDataLoader._load_fn`은 `ExperimentRun.trace_id = Trace.trace_id`로 조인한 뒤 SpanCost의 비용·토큰을 SUM합니다. 따라서 **"실험(=프롬프트/모델 변형) 단위 비용"** 을 사후에 다시 집계할 수 있습니다.
- **실제 구현 코드:**
  - [tracers.py (L65-L80)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L65-L80) — `detached_otel_context` / `extract_otel_context`
  - [tracers.py (L83-L105)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L83-L105) — `_BufferedSpanExporter`
  - [tracers.py (L133-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L133-L185) — `Tracer`
  - [telemetry.py (L1-L20)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L1-L20) — 두 플레인 설계 docstring
  - [telemetry.py (L149-L201)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L149-L201) — `_ProviderSpanRegistry`
  - [subscriptions.py (L112-L169)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/subscriptions.py#L112-L169) — `_stream_single_chat_completion`
  - [span_cost_summary_by_experiment.py (L21-L57)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/dataloaders/span_cost_summary_by_experiment.py#L21-L57) — 실험별 비용 합산

#### A-2. 스팬/트레이스 표현식 필터 DSL

- **동작 흐름:** 사용자가 Python 표현식을 입력 → SQL로 컴파일 → `latency_ms` 같은 DB 계산 필드와 캐스팅된 커스텀 속성으로 필터링 → 트레이스 단위 집계(`error_count`, `total_cost`, `tool_span_count`)와 계층 정량자(`any(s.parent_span ...)`)를 적용
- **핵심 구현 디테일:** 다음 두 PR이 이 기능의 골격을 만들었습니다(상세는 3절).
  - PR #2911은 `latency_ms`를 DB 계산 필드로 바꾸고, 커스텀 속성에 `str()/float()/int()` 캐스팅을 도입했습니다.
  - PR #14973은 같은 문법을 트레이스 필드로 확장했습니다.
  - 이 DSL이 있으면 "**에러가 있고 도구 스팬이 5개를 넘는 트레이스**"처럼 반복 실패 패턴을 바로 한 줄로 거를 수 있습니다.

#### A-3. 스팬·세션 단위 온라인 평가 큐 (품질 저하 탐지)

- **동작 흐름:** 스팬 수집 → `project_sessions.last_span_ingested_at`를 배치당 1회 단조 증가로 갱신 → `SpanEvaluationProducer` / `SessionEvaluationProducer`가 eligible criteria와 구성 fingerprint로 멱등 작업 생성 → 세션은 `evaluationDelaySeconds` 경과와 `content_complete`를 확인한 뒤 스케줄 → `EvaluationConsumer`가 claim → 세션 hydration(트레이스별 최초 root span, 최대 1,000 트레이스) → 평가자 실행 → 결과를 세션 어노테이션으로 게시 → evaluate-once 키를 닫음
- **핵심 구현 디테일:**
  - `DEFAULT_EVALUATION_DELAY_SECONDS = 300`, `MINIMUM_EVALUATION_DELAY_SECONDS = 10`. 스팬은 도착 즉시 평가하므로 delay 값으로 0을 저장합니다.
  - `EvalWorkStatus`는 `PENDING/RUNNING/DONE/ERROR/FAILED/EXPIRED/DROPPED/CONTENT_LOST/FILTERED_OUT/SAMPLED_OUT`의 10개 상태로 나뉩니다. **평가되지 않은 이유까지 상태로 남깁니다.**
  - builtin 평가자의 구현 버전이 fingerprint에 포함됩니다. 그래서 평가자 구현이 바뀌면 재평가가 자동으로 스케줄됩니다.
  - 동시성은 `PHOENIX_ONLINE_EVAL_MAX_EVALUATOR_CONCURRENCY`로, 세션 평가 활성화는 `PHOENIX_ONLINE_EVAL_SESSION_ENABLED`로 제어합니다.
- **실제 구현 코드:**
  - [models.py (L222-L243)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/db/models.py#L222-L243) — `EvalWorkStatus` / `EvaluationTarget` / delay 상수
  - [app.py (L175-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/app.py#L175-L185) — 생산자·소비자 연결
- **장점:**
  - 지연(`latency_ms`), 에러(`error_count`), 비용(`total_cost`), 품질(어노테이션)이 모두 **같은 SQL 저장소**에 있어 교차 질의가 가능합니다.
  - 실험 단위 비용 집계로 프롬프트/모델 변형별 비교가 가능합니다.
  - 평가 미수행 사유(`SAMPLED_OUT`, `CONTENT_LOST`)가 관측 가능합니다.
- **단점:**
  - 버퍼 기반이라 트레이스를 여러 `get_db_traces` 호출로 나누면 누적 카운트가 틀어집니다.
  - 스트림이 중간에 끊기면 버퍼에 쌓인 스팬이 기록되지 않을 수 있습니다.
  - 세션은 evaluate-once라 이후 활동이 생겨도 재평가하지 않습니다(#14903로 이연).
  - TRACE 타겟 평가는 아직 미지원입니다.
  - SQLite와 PostgreSQL 사이에 `LIKE` 대소문자 처리와 latency 값 차이가 있습니다.
- **적용하기 좋은 상황:** 데이터셋 기반 실험과 프로덕션 온라인 평가를 같은 UI·DB에서 묶어, "어떤 변형에서 품질·비용이 나빠졌나"를 질의로 답해야 할 때.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - telemetry.py docstring: upstream `BaseInstrumentor`는 프로세스 전역 싱글턴입니다. 그래서 `uninstrument()` 시 리스너가 전역에서 해제되고, 임베디드 `launch_app` 세션과 멀티 엔진 구성이 깨진다고 명시합니다. 서버 APM과 in-process OpenInference 두 플레인을 같은 이벤트 루프에서 돌리며, OpenInference 실행 중에는 `detached_otel_context()`가 앰비언트 Context를 교체한다고도 적혀 있습니다.
    - tracers.py 주석(L176-179 부근): 긴 멀티스텝 대화의 전체 메시지 이력이 축출되지 않도록 기본 한도 128을 상향했다고 밝힙니다.
    - `Tracer` docstring: 누적 카운트가 버퍼 기준이므로 트레이스를 여러 `get_db_traces` 호출로 나누지 말라고 경고합니다.
    - models.py 주석(L238-239): 트레이스·세션은 quiet period를 두고, 스팬은 도착 즉시 평가해 0을 저장한다고 명시합니다.
    - PR #14460 / #14467 / #14501의 결정 사항은 3절에 정리합니다.
  - 🧠 **AI 코드 추론:**
    - 메모리 버퍼 후 일괄 저장은 BulkInserter를 우회합니다. 그 결과 실험 run과 trace를 같은 트랜잭션 문맥에서 연결하기 쉬워지고, `ExperimentRun.trace_id` 조인이 결정적으로 성립합니다.
    - `_ProviderSpanRegistry`의 WeakKeyDictionary는 `end()` 호출이 누락되어도 메모리가 새지 않게 하려는 방어적 선택으로 보입니다.
    - 세션 종료 신호가 없는 대화형 에이전트에서 "300초 동안 조용하면 끝난 것"이라는 휴리스틱은 실용적 절충입니다.
    - `EvalWorkStatus`를 세분화한 것은 **평가 커버리지 자체를 관측 대상으로** 만든 설계입니다.

### 해결 방식 B. Langfuse — "수집 경로를 신호 기반으로 라우팅해 관측 데이터의 지연(~10분)을 없앤다"

- **동작 흐름:** OTLP 배치 수신 → `checkHeaderBasedDirectWrite()` 검사 → (미충족 시) `isOtelDirectWriteOrgCutoffConfigured()` → `batchContainsLangfuseScope()` → `isProjectOrgPastOtelDirectWriteCutoff()`로 `orgCreatedAtCache` 조회(miss 시 Postgres 인덱스 읽기) → `isOrgPastOtelDirectWriteCutoff()`에서 `orgCreatedAt >= cutoff`이면 `direct_org_cutoff` 경로 선택
- **핵심 구현 디테일:**
  - 쓰기 경로는 `OtelWritePath = 'dual' | 'direct_header' | 'direct_env' | 'direct_scope' | 'direct_org_cutoff'`의 5가지입니다. `dual`(레거시 + events 테이블 동시 기록)을 타면 events 테이블에 데이터가 **최대 ~10분 늦게** 나타납니다.
  - 헤더 조건은 `x-langfuse-ingestion-version >= 4`, 또는 SDK 버전 python>=4.0.0 / javascript>=5.0.0입니다.
  - `batchContainsLangfuseScope`는 배치 내 모든 `resourceSpan`의 `scopeSpans`를 스캔합니다. 컬렉터가 포워딩해 SDK 트래픽과 일반 OTel 트래픽이 섞인 배치를 판별하기 위해서이며, Langfuse SDK 스코프가 있으면 기존 경로를 유지합니다.
  - `ORG_CREATED_AT_CACHE_TTL_MS = 60 * 60 * 1000`(1시간), `orgCreatedAtCache max = 10_000`. 날짜 파싱이 실패하면 NaN 비교 결과가 false가 되어 **기존 경로로 안전하게 후퇴**합니다.
  - cutoff 날짜는 `LANGFUSE_MIGRATION_V4_OTEL_DIRECT_WRITE_ORG_CREATED_CUTOFF`(ISO 날짜, Cloud 전용)로 설정합니다.
  - 아키텍처 맥락: 전체 흐름은 OTel 수집 → Redis 큐 → ClickHouse append-only이며, `LIMIT 1 BY id`로 최신 이벤트를 병합합니다. LLM-as-a-Judge 평가 트레이스는 `langfuse-` 환경 접두사로 격리해 평가가 평가를 낳는 무한 루프를 막습니다.
- **실제 구현 코드:**
  - [otelIngestionQueue.ts (L172-L190)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L172-L190) — `batchContainsLangfuseScope`
  - [otelIngestionQueue.ts (L213-L263)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L213-L263) — `isOrgPastOtelDirectWriteCutoff`
  - [otelIngestionQueue.ts (L230-L242)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L230-L242) — `orgCreatedAtCache`
- **장점:**
  - 표준 OTel SDK만 쓰는 신규 사용자도 즉시 데이터를 확인할 수 있습니다.
  - 기존 사용자는 경로를 바꾸지 않아 무중단 마이그레이션이 됩니다.
  - 라우팅 판정이 로컬 캐시 조회로 끝나 오버헤드가 거의 없습니다.
- **단점:**
  - 코호트를 조직 컬럼이 아닌 가입일만으로 나눠 정밀도에 한계가 있습니다.
  - 캐시가 stale하면 최대 1시간 동안 다른 경로로 갈 수 있습니다.
  - self-hosted는 `LANGFUSE_MIGRATION_V4_NATIVE_OTEL_BEHAVIOUR`로 배포 단위 전환만 가능합니다.
- **적용하기 좋은 상황:** 저장 스키마를 마이그레이션하는 동안 신·구 경로를 병행해야 하고, **"배포 직후 데이터가 안 보인다"** 는 관측 공백이 치명적인 SaaS 관측 플랫폼.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - otelIngestionQueue.ts 주석(L192-211 부근): "cutoff 이후 생성된 조직은 v4 preview가 강제 활성화되어 events 테이블만 읽는다. `x-langfuse-ingestion-version: 4` 헤더 없이 dual-write 경로를 타면 최대 ~10분 지연으로 나타난다 — a broken first experience."
    - 캐시 주석(L230-235): "조직 가입일은 바뀌지 않고, project → organization 매핑은 드문 `projects.transfer`로만 바뀐다. stale 항목은 TTL 내에 자가 교정되며, 두 목적지 모두 데이터가 도달하는 라우팅 힌트이므로 허용 가능하다."
    - 수집된 PR/Issue 데이터에는 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - 헤더 → 스코프 → 조직 날짜 순의 우선순위는 SDK 채택률이 낮은 과도기에도 사용자 경험을 보장하려는 점진적 마이그레이션 전략입니다.
    - "어느 경로든 데이터는 도달한다"는 불변식이 있기 때문에 캐시 정확도를 포기하고 가용성을 택할 수 있었습니다. 진단 관점에서는 **데이터 신선도(freshness)를 SLO로 다룬 사례**로 읽힙니다.

### 해결 방식 C. Google ADK (Python) — "async generator 경계마다 attach/detach를 짝지어 트레이스 트리 무결성을 지킨다"

- **동작 흐름:** 스코프 생성 시 OTel 컨텍스트를 **값으로만** 보관(attach 안 함) → `stream_in_scope._drive(step)`: `attach(active_ctx)` → await → 현재 컨텍스트를 `active_ctx`로 저장 → `detach` → 소비자 쪽 예외는 `pending`에 담아 다음 drive에서 `athrow`로 전달 → finally에서 `closing.__aexit__`도 스코프 컨텍스트 안에서 실행 → `_recording_span`이 예외 시 `record_exception`, `ERROR_TYPE`, `StatusCode.ERROR` 기록 후 `span.end()`
- **핵심 구현 디테일:**
  - 핵심 함정: yield를 가로질러 attach 토큰을 들고 있으면, detach가 다른 컨텍스트에서 실행됩니다. 이때 `context_api.detach`는 예외를 던지지 않고 "Failed to detach context" 로그만 남깁니다. 결과적으로 **이후 모든 스팬이 이미 끝난 스팬 밑에 매달립니다.** 지연 진단에서 이 문제는 "느린 스팬의 부모가 틀린" 형태로 나타나 가장 찾기 어렵습니다.
  - 해결: `__anext__` 한 번마다 attach/detach를 짝짓습니다. 종료 경로(`closing.__aexit__`)까지 스코프 안에서 돌려, 중첩 스코프 종료와 `after_agent` 콜백 스팬이 같은 트레이스에 남게 합니다.
  - 프라이버시 제어가 둘로 나뉩니다. `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS`는 PII 속성 기록을 끄는 스위치이고, `ADK_CAPTURE_MCP_HTTP_BODIES`는 MCP HTTP 바디 캡처 스위치로 기본 off입니다.
  - MCP 관련: `MCP_SESSION_ID = 'mcp.session.id'`, 실험 이벤트 `adk.experimental.mcp.http.client.response.end`, 세션 `_SESSION_IDLE_TTL_SECONDS = 900.0`, `_SESSION_USE_PIN_WARN_SECONDS = 4 * TTL`.
- **실제 구현 코드:**
  - [_instrumentation.py (L72-L111)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L72-L111) — `_using` / `_recording_span`
  - [_instrumentation.py (L117-L189)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L117-L189) — `stream_in_scope`
  - [tracing.py (L15-L22)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L15-L22) — 상위 구성요소 집중 원칙
  - [tracing.py (L121-L158)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L121-L158) — PII/HTTP 바디 옵트인 상수
  - [mcp_session_manager.py (L159-L184)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_session_manager.py#L159-L184) — `create_mcp_http_client`
- **장점:**
  - 스트리밍 중에도 에이전트 → LLM → 도구 → 서브에이전트가 하나의 트리로 유지되어, 지연 귀속이 정확합니다.
  - 예외가 스팬 상태로 일관되게 기록됩니다.
  - 콘텐츠 동의와 HTTP 페이로드 동의를 분리합니다.
- **단점:**
  - 사용자가 커스텀 에이전트에서 직접 컨텍스트를 attach하면 같은 버그가 재발합니다.
  - MCP SDK 2.x(httpx2) 조합의 HTTP 호출은 트레이싱되지 않습니다.
  - 저장·질의·평가는 외부 백엔드(Cloud Trace 등)에 맡깁니다.
- **적용하기 좋은 상황:** 스트리밍 응답을 내는 멀티에이전트 시스템을 OTel 백엔드로 디버깅해야 하고, 트레이스가 "가끔 이상하게 붙는" 증상을 겪는 경우.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `stream_in_scope` docstring: "context_api.detach does not raise on that; it logs Failed to detach context and carries on, leaving the scope's span attached to the consumer's context for good, so everything traced there afterwards is parented to a span that has already ended."
    - tracing.py NOTE: ADK가 기록하는 정보는 "SDK가 관측하지 못하는 프레임워크 상위 구성요소"에 집중해야 한다고 명시합니다.
    - tracing.py 주석: "agreeing to record prompt content is not the same decision as agreeing to export raw HTTP payloads."
    - mcp_session_manager.py: "Until an httpx2 instrumentor exists, 2.x goes untraced rather than broken."
    - 수집된 PR/Issue 데이터에는 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - attach 토큰을 들고 있지 않고 컨텍스트를 값으로 운반하는 방식은 asyncio 제너레이터 finalizer 경로까지 고려한 결정입니다. drive마다 attach/detach하는 비용보다 **트리 무결성**을 우선했습니다.
    - "untraced rather than broken"은 관측성이 실행 경로를 절대 깨지 않게 하는 원칙입니다.
    - `adk.experimental.*` 네임스페이스는 표준 semconv가 나오면 깨지는 변경 없이 교체할 여지를 남긴 것입니다.

### 해결 방식 D. OpenAI Agents SDK — "agent/task/turn/function/handoff 스팬 계층을 Runner에 내장하고 usage·에러를 스팬에 부착한다"

- **동작 흐름:** `TraceCtxManager` + `create_trace_for_run`으로 실행 트레이스 시작 → `include_task_and_turn_spans(config)`가 True면 `task_span`·`turn_span` 생성 → 모델 호출은 `response_span`, 도구는 `function_span`, Guardrail은 `guardrail_span`, Handoff는 `handoff_span` → 오류는 `SpanError` / `_error_tracing`, 사용량은 `attach_usage_to_span`으로 부착 → 디버그 로그에서는 `_tools_for_logging`이 MCP `authorization`/`headers`를 `'[REDACTED]'`로 마스킹
- **핵심 구현 디테일:**
  - 턴 루프의 기본 한도는 `DEFAULT_MAX_TURNS = 10`입니다. `turn_span`이 있으면 "몇 번째 턴에서 지연·토큰이 폭증했나"를 스팬으로 바로 확인할 수 있습니다.
  - `TracingConfig.include_task_and_turn_spans`는 생략 시 True입니다.
  - `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA`는 기본 `'true'`라 프로덕션에서 명시적으로 꺼야 합니다.
  - 대용량 필드 처리: Codex 확장은 `SPAN_TRIM_KEYS = ('arguments','command','output','result','error','text','changes','items')`에 해당하는 필드를 `span_data_max_chars = 8192`로 자릅니다.
- **실제 구현 코드:**
  - [config.py (L6-L18)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/tracing/config.py#L6-L18) — `TracingConfig`
  - [run_config.py (L53-L56)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L53-L56) — `_default_trace_include_sensitive_data`
  - [run.py (L199-L211)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run.py#L199-L211) — span 생성기 import
  - [openai_responses.py (L190-L200)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/models/openai_responses.py#L190-L200) — `_tools_for_logging`
  - [codex_tool.py (L63-L72)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/extensions/experimental/codex/codex_tool.py#L63-L72) — `SPAN_TRIM_KEYS`
- **장점:**
  - 프레임워크가 의미 단위(턴, Handoff, Guardrail)로 스팬을 강제하므로, 사용자가 계측 코드를 쓰지 않아도 실패 지점이 트리로 보입니다.
  - usage가 스팬에 붙어 턴 단위 비용 진단이 가능합니다.
- **단점:**
  - 민감 데이터 기본값이 true입니다.
  - 애플리케이션 OTel 컨텍스트로의 자동 부모 연결이 보류(Deferred) 상태라, 상위 웹 서버 트레이스와 자동으로 이어지지 않습니다.
  - 저장·질의·평가 계층이 없습니다.
- **적용하기 좋은 상황:** Handoff·Guardrail·도구 체인이 복잡한 멀티에이전트에서 "어느 단계가 실패했나"를 빠르게 봐야 하는 운영 환경.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - openai_responses.py L191 docstring: "Leave wire payloads intact when redacting hosted MCP credentials for debug logs."
    - PR #5513: "Processor failures report delivery loss while preserving agent results. Credentials stay out of lifecycle records and saved Session state."
  - 🧠 **AI 코드 추론:**
    - `turn_span`을 옵션으로 둔 것은 스팬 수 증가에 따른 오버헤드와 세밀한 진단 사이의 트레이드오프입니다.
    - 프로세서 실패를 "전달 손실"로만 보고하는 것은 관측 경로를 실행 경로와 격리한 설계입니다. ADK의 "untraced rather than broken"과 같은 철학입니다.

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Phoenix: 필터 DSL의 진화 (스팬 → SQL → 트레이스)

```mermaid
flowchart LR
  A["PR #1235: 스팬 스트리밍/필터/익스포트 도입"] --> B["PR #2911: SQL 영속 계층으로 DSL 이전"]
  B --> C["한계: JSON 경로 불일치, DB 방언 차이"]
  C --> D["latency_ms 계산 필드 + str/float/int 캐스팅"]
  D --> E["PR #14973: 트레이스 단위 DSL - error_count, total_cost, any 정량자"]
  E --> F["남은 한계: annotations 대상 모호성, SQLite LIKE 대소문자"]
```

- [PR #1235](https://github.com/Arize-ai/phoenix/pull/1235) — feat(trace): span streaming, filtering, and exporting
  - 📌 **개발자 직접 근거:** #1234, #1242, #1198 요구를 묶어 스팬 스트리밍·필터·익스포트를 도입했습니다. 본문에 세부 설계 설명은 없습니다.
  - 🧠 **AI 코드 추론:** 초기에는 "수집된 스팬을 거르고 꺼내기"가 진단의 최소 단위였던 것으로 보입니다.
- [PR #2911](https://github.com/Arize-ai/phoenix/pull/2911) — feat(persistence): span query DSL with SQL
  - 📌 **개발자 직접 근거:** 필터링을 SQL 계층으로 옮기자 속성 JSON 경로가 일관되지 않았고 DB 방언 간 차이가 생겼습니다. 이에 `latency_ms`를 DB 계산 필드로 바꾸고 `str()/float()/int()` 캐스팅을 도입했습니다. 남은 한계로 SQLite latency 값의 미세한 차이, `LIKE`의 대소문자 비구분, 특수문자 이스케이프 미해결을 적었습니다.
  - 🧠 **AI 코드 추론:** 메모리 필터에서 SQL 필터로 바꾸면 수천~수백만 스팬에서 "느린 스팬 상위 N"을 DB 인덱스로 처리할 수 있습니다. 대신 **같은 질의가 백엔드마다 다른 결과를 내는** 비용을 떠안은 것입니다.
- [PR #14973](https://github.com/Arize-ai/phoenix/pull/14973) — feat(traces): expression filter DSL
  - 📌 **개발자 직접 근거:** 스팬·세션 필터는 있었지만 트레이스 단위 질의가 없었습니다. 같은 Python 표현식 문법을 트레이스 필드로 컴파일해 `error_count`, `total_cost`, `tool_span_count` 집계와 `any(s.parent_span ...)` 계층 정량자를 지원했습니다. 리뷰에서 `annotations`가 트레이스 어노테이션인지 스팬 어노테이션인지 모호하다는 네이밍 지적이 나왔습니다.
  - 🧠 **AI 코드 추론:** "반복 실패 패턴"은 대개 단일 스팬이 아니라 **트레이스 형태**(도구 호출 과다, 에러 후 재시도 루프)에서 드러납니다. 그래서 트레이스 집계 DSL이 진단 생산성을 가장 크게 끌어올리는 단계로 보입니다.

### 3-2. Phoenix: 세션 온라인 평가 (품질 저하 탐지 파이프라인)

```mermaid
flowchart LR
  A["문제: 온라인 평가에 내구성 있는 조정 장치 없음"] --> B["PR #14460: leased cursor + 멱등 작업 + fingerprint"]
  B --> C["PR #14467: 300초 quiet delay + content_complete + evaluate-once"]
  C --> D["PR #14501: SPAN/SESSION 공통 claim-to-terminal 실행"]
  D --> E["남은 한계: 재평가 #14903 이연, TRACE 타겟 미지원"]
```

- [PR #14460](https://github.com/Arize-ai/phoenix/pull/14460) — feat(online-eval): session eval queue
  - 📌 **개발자 직접 근거:** leased cursor 워터마크와 멱등 작업 단위를 도입했고, builtin 구현 버전을 fingerprint에 포함했습니다. 세션 liveness 쓰기는 savepoint로 격리해, 실패해도 이미 삽입된 스팬을 롤백하지 않게 했습니다. `evaluation_delay_seconds`와 세션 작업 테이블은 #14467로 분리했습니다.
  - 🧠 **AI 코드 추론:** 평가 부가 기능의 실패가 1차 데이터(스팬) 손실로 번지지 않게 막는 장애 격리입니다.
- [PR #14467](https://github.com/Arize-ai/phoenix/pull/14467) — feat(online-eval): session evaluation sweep and evaluation-delay API
  - 📌 **개발자 직접 근거:** 기본 300초 / 최소 10초 quiet delay, `content_complete` 조건, evaluate-once 계약을 채택했습니다. 리뷰 후 `last_activity_at`와 `evaluated_through` 워터마크 구조로 재작업했고, 수집 비용은 **최악 약 1%** 로 벤치마크했습니다. 재평가와 revision fencing은 #14903로 이연했고, 필터·샘플링이 있는 세션 기준은 스윕에서 제외했습니다.
  - 🧠 **AI 코드 추론:** 수집 핫패스에 쓰기를 추가하는 변경이라 성능 회귀를 수치로 증명한 뒤 병합했습니다. 관측 기능 자체의 오버헤드를 관측한 셈입니다.
- [PR #14501](https://github.com/Arize-ai/phoenix/pull/14501) — feat(online-eval): execute session evaluations
  - 📌 **개발자 직접 근거:** SPAN과 SESSION이 같은 claim-to-terminal 실행 경로를 공유하도록 통합했습니다. 세션 작업은 claim 이후 hydration(트레이스별 최초 root span, 최대 1,000 트레이스)을 거쳐 평가자를 실행하고, 결과를 세션 어노테이션으로 게시한 뒤 evaluate-once 키를 닫는 순서로 종결 상태(terminal)까지 진행합니다. 실패는 `ERROR`/`FAILED`, 내용 손실은 `CONTENT_LOST` 같은 별도 상태로 남습니다.
  - 🧠 **AI 코드 추론:** 대상 종류마다 실행기를 따로 만들면 "스팬 평가는 재시도되는데 세션 평가는 조용히 사라지는" 비대칭이 생기기 쉽습니다. 공통 claim-to-terminal 계약은 **모든 작업이 반드시 어떤 종결 상태로 끝난다**는 불변식을 강제합니다. 이 불변식 덕분에 `EvalWorkStatus` 분포만 보고도 평가 커버리지 붕괴를 감지할 수 있습니다. TRACE 타겟이 빠진 것은 트레이스의 "끝"을 판정할 quiet-period 규칙을 아직 합의하지 못했기 때문으로 추정됩니다.

### 3-3. 레포 간 수렴: "관측은 실행을 깨지 않는다"

네 레포는 서로 다른 층을 다루지만, 의사결정 근거를 나란히 놓으면 같은 원칙으로 수렴합니다.

```mermaid
flowchart LR
  A["관측 실패가 실행 실패로 번질 위험"] --> B["ADK: httpx2는 untraced rather than broken"]
  A --> C["OpenAI SDK PR #5513: 프로세서 실패는 delivery loss로만 보고"]
  A --> D["Phoenix PR #14460: liveness 쓰기를 savepoint로 격리"]
  A --> E["Langfuse: 캐시 stale이어도 두 경로 모두 데이터 도달"]
  B --> F["공통 원칙: 관측 경로의 실패를 1차 데이터와 결과로부터 격리"]
  C --> F
  D --> F
  E --> F
  F --> G["대가: 관측 공백이 조용히 생김 → 커버리지와 신선도를 별도 지표로 관측해야 함"]
```

- 📌 **개발자 직접 근거:** ADK의 mcp_session_manager.py 주석("2.x goes untraced rather than broken"), OpenAI Agents SDK PR #5513("Processor failures report delivery loss while preserving agent results"), Phoenix PR #14460(savepoint 격리), Langfuse 캐시 주석("두 목적지 모두 데이터가 도달하는 라우팅 힌트이므로 허용 가능")이 각각 이 원칙을 명시합니다.
- 🧠 **AI 코드 추론:** 이 원칙에는 대가가 있습니다. 관측 실패가 **조용해진다**는 점입니다. 그래서 성숙한 시스템은 "관측의 관측"을 함께 도입합니다. Phoenix의 `SAMPLED_OUT`/`CONTENT_LOST` 상태, Langfuse의 ~10분 지연을 장애로 정의한 판단, ADK의 "Failed to detach context" 로그를 경보 대상으로 삼는 것이 그 예입니다. 실무에서는 이 세 가지를 **평가 커버리지·수집 신선도·트리 무결성 지표**로 승격해야 합니다.

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Phoenix | Langfuse | Google ADK | OpenAI Agents SDK |
|---|---|---|---|---|
| 담당 층 | 저장·질의·온라인 평가 | 수집 파이프라인 라우팅 | 계측 시점 컨텍스트 무결성 | 프레임워크 내장 스팬 계층 |
| 지연 진단 | `latency_ms` 계산 필드로 SQL 필터·정렬 | 수집 지연(freshness) 자체를 제거 | 지연이 올바른 부모 스팬에 귀속되도록 보장 | `turn_span`으로 턴 단위 지연 확인 |
| 에러 진단 | 트레이스 DSL `error_count`, `any(...)` 정량자 | (본 원고 범위 밖) | `_recording_span`이 `StatusCode.ERROR`·`ERROR_TYPE` 기록 | `SpanError`/`_error_tracing` 부착 |
| 프롬프트/버전별 품질 | 실험 단위 비용 집계 + 스팬·세션 온라인 평가 | LLM-as-a-Judge(평가 트레이스는 `langfuse-` 환경 격리) | 없음(외부 백엔드 위임) | 없음(외부 백엔드 위임) |
| 비용 귀속 | `ExperimentRun.trace_id` 조인으로 SpanCost SUM | (본 원고 범위 밖) | 없음 | `attach_usage_to_span`으로 스팬에 usage 부착 |
| 트리 무결성 보장 | `detached_otel_context`로 플레인 분리 | 해당 없음 | `stream_in_scope`의 drive 단위 attach/detach | Runner가 스팬 계층 강제, 상위 앱 컨텍스트 자동 연결은 보류 |
| 프라이버시 기본값 | (본 원고 범위 밖) | (본 원고 범위 밖) | MCP HTTP 바디 기본 off, 콘텐츠 캡처 스위치 분리 | `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA` 기본 `'true'` |
| 관측 실패 처리 | savepoint 격리, 미평가 사유를 상태로 기록 | 캐시 stale 허용, NaN 시 기존 경로로 후퇴 | "untraced rather than broken" | 프로세서 실패를 delivery loss로만 보고 |
| 주요 한계 | 버퍼 분할 금지, 세션 재평가 미지원, TRACE 타겟 미지원, DB 방언 차이 | 가입일 기반 코호트, 최대 1시간 stale | 사용자 커스텀 attach 시 재발, httpx2 미추적 | 저장·질의·평가 없음, 민감 데이터 기본 노출 |

**If-Then 아키텍처 선택 가이드**

- **If** "트레이스 트리가 가끔 이상하게 붙는다", "느린 스팬의 부모가 이미 끝난 스팬이다"라는 증상이 있다면 → **Then** 백엔드를 바꾸기 전에 ADK `stream_in_scope` 패턴(값으로 컨텍스트 운반, `__anext__`마다 attach/detach)부터 적용합니다. 오염된 트리 위에서는 어떤 질의 DSL도 엉뚱한 답을 냅니다.
- **If** Handoff·Guardrail·도구 체인이 복잡하고 계측 코드를 직접 쓸 여력이 없다면 → **Then** OpenAI Agents SDK의 내장 스팬 계층을 그대로 씁니다. 단, `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA`를 반드시 끄고 외부 백엔드를 연결합니다.
- **If** "에러 스팬 2개 이상 + 비용 $0.5 초과 트레이스"처럼 **트레이스 단위 질의**와 프롬프트 변형별 품질·비용 비교가 필요하다면 → **Then** Phoenix의 SQL 저장 + 트레이스 DSL + 온라인 평가를 채택합니다.
- **If** 관측 플랫폼 자체를 운영하며 스키마 마이그레이션 중 신·구 경로를 병행해야 한다면 → **Then** Langfuse식 신호 우선순위 라우팅(헤더 → 스코프 → 조직 속성)과 "어느 경로든 데이터 도달" 불변식을 설계에 넣습니다.
- **If** 롤백 결정이 배포 후 5분 안에 이뤄져야 한다면 → **Then** 수집 신선도(freshness p95)를 SLO로 정의하고, 세션 평가 quiet delay(기본 300초)가 결정 창보다 길지 않은지 확인합니다. 길다면 스팬 단위 즉시 평가를 먼저 신호로 씁니다.
- **If** 세 가지가 모두 필요하다면 → **Then** "계측 무결성(ADK 패턴) + 프레임워크 스팬(SDK) + 저장·평가(Phoenix)"로 층을 나눠 조합합니다. 5절의 실험군 D가 이 구성입니다.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**이커머스 CS 멀티에이전트**를 가정합니다.
- 구성: 라우터 에이전트 → (주문조회 / 환불 / 상품추천) 서브에이전트로 Handoff합니다. 각 서브에이전트는 MCP 서버(주문 DB, 결제 게이트웨이)를 도구로 호출하며, 응답은 스트리밍으로 전달합니다.
- 트래픽: 하루 약 2만 세션, 세션당 평균 4턴.
- 사건: 프롬프트 v12(환불 정책 문구 변경) 배포 뒤 다음 세 현상이 동시에 관측됩니다.
  1. p95 지연이 2배로 증가
  2. 환불 서브에이전트의 결제 MCP 도구 에러가 간헐적으로 발생
  3. 에러 코드는 그대로인데 "환불 불가" 오안내 불만 증가

이 실험의 목표는 **세 원인을 서로 분리해 귀속하는 능력**을 비교하는 것입니다.

### 5-2. 장애 주입(Fault Injection) 설계

재현 가능한 비교를 위해 스테이징에서 다음 세 결함을 동시에 주입합니다.
- **F1 (지연):** 결제 MCP 도구에 무작위 30% 확률로 +2초 지연을 넣습니다.
- **F2 (에러 패턴):** 특정 주문 ID 패턴의 인자에서 도구 예외를 발생시킵니다.
- **F3 (품질):** 프롬프트 v12를 배포합니다. v12에는 환불 가능 조건을 잘못 해석하게 만드는 문구를 넣습니다.
- **F4 (트리 오염 유발):** 스트리밍 중 일부 클라이언트 연결을 중간에 끊고, 커스텀 미들웨어가 yield 경계를 가로질러 컨텍스트를 attach하도록 둡니다.

### 5-3. 실험군

| 실험군 | 구성 | 의도 |
|---|---|---|
| **A (Baseline)** | OpenAI Agents SDK 기본 트레이싱(기본 설정 그대로) + 애플리케이션 로그 + 범용 APM 대시보드 | 현재 다수 팀의 출발점 |
| **B (계측 무결성 중심)** | A + 커스텀 스트리밍 경계에 ADK `stream_in_scope` 패턴 적용 + 표준 OTel 백엔드 | 트리 무결성만으로 귀속 정확도가 얼마나 오르는지 측정 |
| **C (저장·평가 중심)** | A + Phoenix로 내보내기, 트레이스 DSL 질의, 스팬 즉시 평가 + 세션 평가(300초 delay), 프롬프트 버전을 실험/속성으로 태깅 | 질의·평가 능력의 효과 측정 |
| **D (하이브리드)** | B의 컨텍스트 위생 + C의 저장·평가 + `include_task_and_turn_spans=True` + 민감 데이터 off + 수집 freshness·평가 커버리지·orphan span 비율을 별도 대시보드로 운영 | 층별 해법 조합의 효과 측정 |

### 5-4. 측정 지표

- **진단 정확도**
  - 원인 귀속 정확도: F1~F3 각각을 올바른 스팬/버전에 귀속한 비율
  - 오귀속률: 지연이 잘못된 부모 스팬에 귀속된 비율
- **트리 무결성**
  - orphan/misparented span 비율: 이미 종료된 부모 밑에 시작된 스팬 수 ÷ 전체 스팬
  - "Failed to detach context" 로그 발생 건수
- **시간**
  - MTTD: 주입 시점부터 이상 탐지까지
  - MTTR-diagnose: 탐지부터 원인 확정까지(온콜 엔지니어 3인 블라인드 측정)
- **신선도·커버리지**
  - 수집 freshness p50/p95: 스팬 종료부터 질의 가능 시점까지
  - 평가 커버리지: `DONE` ÷ 전체 eligible. `SAMPLED_OUT`/`CONTENT_LOST`/`EXPIRED` 분포도 함께 봅니다.
- **오버헤드**
  - 에이전트 p95 지연 증가분
  - 수집 경로 CPU
  - 평가 LLM 비용(세션당)

### 5-5. 검증 가설

- **H1:** B는 A 대비 orphan span 비율을 F4 조건에서 90% 이상 낮춥니다. 그 결과 F1 귀속 정확도가 유의미하게 오릅니다. 다만 F3(품질)은 B만으로 탐지되지 않습니다.
- **H2:** C는 트레이스 DSL(`error_count >= 1 and tool_span_count > 5` 류)로 F2의 MTTR-diagnose를 A 대비 절반 이하로 줄입니다. 반면 F4 조건에서는 오염된 트리 탓에 F1 귀속 오류가 남습니다. "좋은 질의 도구도 나쁜 데이터를 고치지 못한다"는 점을 확인하는 가설입니다.
- **H3:** F3 탐지에는 온라인 평가가 필수입니다. 세션 평가의 MTTD는 quiet delay(300초)만큼 바닥이 정해지므로, 스팬 즉시 평가가 F3의 첫 신호를 더 빨리 냅니다.
- **H4:** D는 모든 결함에서 귀속 정확도가 가장 높습니다. 에이전트 p95 오버헤드는 5% 이내이고, 수집 측 추가 비용은 Phoenix PR #14467이 보고한 최악 ~1% 수준을 크게 넘지 않습니다.
- **H5 (반증 조건):** D의 `turn_span`·전체 평가로 스팬 수와 평가 비용이 늘어, 세션당 평가 비용이 에이전트 실행 비용의 20%를 넘는다고 합시다. 이 경우 샘플링을 도입해야 하며, `SAMPLED_OUT` 비율을 커버리지 지표로 함께 보고해야 합니다.

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **세션 종료 신호 부재:** 사용자가 300초 넘게 생각한 뒤 이어서 대화하면, 이미 평가된 세션의 뒷부분은 evaluate-once 계약 때문에 평가되지 않습니다(재평가는 #14903로 이연). 장시간 상담 도메인에서는 품질 저하가 체계적으로 과소 집계됩니다.
- **스트림 중단:** 클라이언트가 스트리밍 중간에 끊으면 두 가지 문제가 생깁니다. Phoenix의 버퍼형 `Tracer`는 쌓인 스팬을 기록하지 못할 수 있습니다. ADK 패턴 밖의 커스텀 제너레이터에서는 finalizer가 다른 컨텍스트에서 실행되어 트리가 오염될 수 있습니다. 가장 진단이 필요한 실패 케이스가 가장 관측이 약한 셈입니다.
- **DB 방언 차이:** 같은 DSL 질의가 SQLite와 PostgreSQL에서 다른 결과를 낼 수 있습니다(`LIKE` 대소문자, latency 미세 차이). 로컬 재현 결과와 프로덕션 대시보드가 어긋날 수 있습니다.
- **상위 트레이스 단절:** OpenAI Agents SDK는 애플리케이션 OTel 컨텍스트로의 자동 부모 연결이 보류 상태입니다. 그래서 웹 게이트웨이 지연과 에이전트 내부 지연이 별개 트레이스로 갈라집니다. trace_id를 수동으로 전파하거나 상관 키를 둬야 합니다.
- **미추적 경로:** MCP SDK 2.x(httpx2) 조합은 ADK에서 "untraced rather than broken"으로 처리됩니다. 도구 지연이 도구 스팬 내부의 HTTP 단위로 쪼개지지 않으므로, MCP 서버 측 계측으로 보완해야 합니다.

### 6-2. 프로덕션 체크리스트

1. **민감 데이터 기본값 점검:** `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA`를 명시적으로 `false`로 둡니다. ADK의 `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS`와 `ADK_CAPTURE_MCP_HTTP_BODIES`는 **별개의 동의 결정**으로 문서화합니다.
2. **트리 무결성 경보:** "Failed to detach context" 로그와 misparented span 비율을 경보 지표로 등록합니다. 커스텀 스트리밍 코드에서는 yield를 가로질러 attach 토큰을 들고 있지 않도록 코드 리뷰 규칙을 둡니다.
3. **관측의 관측 대시보드:** 수집 freshness p95, 평가 커버리지(`EvalWorkStatus` 분포), 익스포터 delivery loss를 하나의 대시보드에 둡니다. freshness p95가 롤백 결정 창을 넘으면 장애로 취급합니다.
4. **버전 태깅 강제:** 모든 트레이스에 프롬프트 버전·모델·평가자 버전을 속성으로 붙입니다. 실험/버전 단위 비용·품질 집계가 사후에 가능해야 합니다. 평가자 구현이 바뀌면 fingerprint 변경으로 재평가가 일어난다는 점을 비용 계획에 반영합니다.
5. **속성 한도와 절단 정책:** 긴 대화 이력이 OTel 기본 속성 한도(128)에서 축출되지 않는지 확인합니다. 대용량 필드(도구 인자·출력)의 절단 길이(예: `span_data_max_chars = 8192`)를 "진단에 충분한가"와 "비용·PII에 안전한가" 두 기준으로 정합니다.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. 스트리밍 에이전트에서 트레이스 트리가 오염되는 원리를 설명하고, 왜 이 버그는 예외가 아니라 "조용히" 나타나나요?**

- **모범 사고 흐름:**
  - async generator가 yield하면 제어가 소비자에게 넘어갑니다. 이때 attach 토큰을 들고 있으면 다음 재개나 finalizer가 다른 Context에서 실행될 수 있습니다.
  - 그 상태에서 `context_api.detach`를 부르면 OTel은 예외 대신 로그만 남깁니다. 스코프 스팬은 소비자 컨텍스트에 영구히 붙은 채로 남고, 이후 스팬은 모두 이미 끝난 스팬의 자식이 됩니다.
  - 해법은 컨텍스트를 **값으로** 들고 다니며 `__anext__`마다 attach/detach를 짝짓는 것입니다. 종료 경로(`aclose`/`__aexit__`)까지 같은 스코프 안에서 돌립니다.
  - **트레이드오프:** drive마다 attach/detach 비용이 듭니다. 대신 트리 무결성을 얻습니다.
  - 덧붙일 시니어 관점: OTel이 예외를 던지지 않는 것은 "관측이 실행을 깨지 않는다"는 원칙의 결과입니다. 그러니 이 실패를 잡으려면 로그 기반 경보와 misparented span 지표가 필요하다고 연결합니다.

**Q2. 세션 온라인 평가에 300초 quiet delay와 evaluate-once를 둔 이유는 무엇이고, 이것이 품질 저하 탐지에 어떤 사각지대를 만드나요?**

- **모범 사고 흐름:**
  - 대화형 에이전트에는 명시적 세션 종료 신호가 없습니다. 그래서 "일정 시간 조용하면 끝났다"는 휴리스틱과 `content_complete` 확인으로 평가 시점을 정합니다.
  - evaluate-once는 평가 비용을 예측 가능하게 만들고, 중복 어노테이션을 막습니다.
  - **대가 1 — 탐지 하한:** 탐지 MTTD가 최소 delay만큼 늦어집니다.
  - **대가 2 — 과소 집계:** 이후 활동이 생긴 세션의 뒷부분은 평가되지 않습니다(재평가 #14903 이연).
  - **보완:** 빠른 첫 신호는 스팬 즉시 평가로 잡습니다. 세션 평가는 정확도 확인용으로 이원화합니다. 미평가 사유(`SAMPLED_OUT`, `CONTENT_LOST`, `EXPIRED`)를 커버리지 지표로 감시합니다.
  - 덧붙일 관점: Phoenix는 수집 핫패스에 쓰기를 추가하는 변경의 비용(최악 ~1%)을 벤치마크로 증명하고 병합했습니다. 관측 기능 자체의 오버헤드를 측정하는 습관이 중요하다는 점을 언급합니다.

**Q3. 스팬 단위 필터만 있는 시스템과 트레이스 단위 DSL이 있는 시스템은 진단 생산성에서 무엇이 다른가요? SQL로 옮길 때의 비용은요?**

- **모범 사고 흐름:**
  - 반복 실패는 대개 단일 스팬이 아니라 **트레이스의 형태**로 드러납니다. 도구 호출 과다, 에러 후 재시도 루프, 비용 폭증 같은 것들입니다.
  - 트레이스 집계(`error_count`, `total_cost`, `tool_span_count`)와 계층 정량자(`any(s.parent_span ...)`)가 있으면, 이런 패턴을 한 줄 질의로 모집단화할 수 있습니다.
  - SQL로 옮기면 인덱스로 대규모 질의가 가능해집니다. 대신 JSON 경로 불일치, 타입 캐스팅 필요, DB 방언별 결과 차이(`LIKE` 대소문자, latency 미세 차이)를 떠안습니다.
  - API 설계 비용도 있습니다. `annotations`가 트레이스 것인지 스팬 것인지 같은 네이밍 모호성이 생깁니다.
  - 결론: 질의 표현력은 데이터 일관성 위에서만 가치가 있습니다. 그래서 트리 무결성 → 질의 → 평가 순으로 투자해야 한다고 정리합니다.

**Q4. 관측 파이프라인을 마이그레이션하는 중에 신규 사용자에게만 "데이터가 10분 늦게 보이는" 문제가 생겼습니다. 어떻게 설계하겠습니까?**

- **모범 사고 흐름:**
  - 먼저 이것을 기능 버그가 아니라 **freshness SLO 위반**으로 정의합니다. 첫 경험에서 데이터가 안 보이면 사용자는 계측이 고장 났다고 판단합니다.
  - Langfuse처럼 신뢰도 높은 신호부터 라우팅합니다: 명시적 헤더/SDK 버전 → 배치 스코프 → 조직 가입일 cutoff. 혼합 배치(컬렉터 포워딩)는 보수적으로 기존 경로에 둡니다.
  - 판정은 로컬 캐시(TTL 1시간, 최대 1만 항목)로 끝내 핫패스 오버헤드를 없앱니다. 파싱 실패(NaN) 시에는 기존 경로로 후퇴합니다.
  - 캐시 stale을 허용할 수 있는 근거는 "어느 경로든 데이터는 결국 도달한다"는 불변식입니다. 이 불변식이 없다면 정확도를 위해 동기 조회를 택해야 합니다.
  - **트레이드오프:** 가입일 기반 코호트는 정밀도가 낮고 최대 1시간 오분류가 있습니다. 대신 무중단 마이그레이션과 낮은 지연을 얻습니다. 경로별 freshness를 분리 측정해, 오분류가 실제 사용자 영향으로 이어지는지 확인하겠다고 답합니다.

💡 **Ollanta 클라우드 활용 Tip:** Ollanta 클라우드의 AI 작업 공간에서 이 원고를 학습 자료로 쓴다면, 5절 실험군 A~D의 지표 정의를 그대로 붙여 넣고 팀 상황에 맞는 대시보드 쿼리 초안을 함께 다듬어 보세요. 경로·라인 번호는 반드시 본문의 퍼머링크와 대조해 확인하는 것을 권합니다.
