---
chapter: "12"
chapter_title: "Observability"
problem_id: "12-01"
title: "중첩된 LLM·도구·서브에이전트 호출을 하나의 트레이스 트리로 추적한다"
repos: [phoenix, pydantic-ai, langfuse, adk-python]
tags: [OpenTelemetry, GenAI-semconv, trace-tree, context-propagation, baggage, span-ingestion]
---

# Chapter 12. Observability — 문제 01. 중첩된 LLM·도구·서브에이전트 호출을 하나의 트레이스 트리로 추적한다

> **핵심 질문:** 실패 원인을 어떻게 추적하는가?

## 1. 발생 상황 (Problem Statement)

에이전트 한 번의 실행 안에는 보통 다음과 같은 호출이 중첩됩니다.

```
agent run (root)
 ├─ model request #1  (프롬프트 v3, temperature 0.2)
 ├─ tool: search_logs  → 결과 40KB
 ├─ sub-agent run: "summarizer"
 │    ├─ model request #2
 │    └─ tool: fetch_doc
 └─ model request #3  → 최종 오답
```

사용자가 "답이 틀렸다"고 신고하면 엔지니어는 질문 하나에 답해야 합니다. **어느 단계의 입력과 출력이 오답을 만들었는가?** 이 질문에 답하려면 다음 세 조건이 모두 갖춰져야 합니다.

1. **부모-자식 관계가 정확해야 합니다.** model request #3이 summarizer의 출력을 받았다는 사실이 트리 구조에 드러나야 합니다.
2. **각 노드에 원인 분석용 속성이 있어야 합니다.** 모델명, 설정값, 토큰, 프로바이더 request-id, (동의한 경우) 프롬프트와 도구 결과가 필요합니다.
3. **포맷이 표준이어야 합니다.** 여러 언어와 프레임워크에서 나온 스팬을 한 백엔드에서 합칠 수 있어야 합니다. OTel과 GenAI semconv가 이 역할을 합니다.

실제 운영에서는 이 조건들이 다음 상황에서 깨집니다.

| 발생 조건 | 증상 | 방치 시 장애 |
|---|---|---|
| async generator가 이벤트를 `yield`하는 스트리밍 루프에서 OTel context를 attach한 채 yield | detach가 다른 Context에서 실행되어 실패. 이후 스팬이 **이미 끝난 스팬의 자식**으로 붙음 | 트리가 엉뚱하게 이어지고, RCA를 할 때 원인 단계를 잘못 지목함 |
| 서버가 자체 APM 스팬과 LLM 관측 스팬을 같은 프로세스에서 동시에 생성 | HTTP 핸들러나 DB 쿼리 스팬이 에이전트 트레이스에 섞임 | 트레이스 UI에 노이즈가 섞이고 비용·지연 집계가 오염됨 |
| 서브에이전트가 별도 conversation ID로 실행되거나, durable 엔진(Temporal) activity 경계에서 부모 span이 끊김 | 서브 트레이스가 고아(orphan)가 되고, replay 때마다 span이 중복 생성됨 | 멀티에이전트 실패를 끝까지 역추적할 수 없음 |
| 스팬 속성 한도(OTel 기본 128)를 넘는 긴 대화 이력 | 속성이 조용히 축출(evict)됨 | 정작 문제의 메시지가 트레이스에서 사라짐 |
| 콘텐츠 캡처 정책이 전역 플래그로만 관리됨 | 중단된 스트림 뒤에 다른 요청의 정책이 적용됨 | PII 유출 사고로 이어짐 |
| 수집 파이프라인이 동기식이고 원본을 보관하지 않음 | 변환 버그가 생기면 스팬이 영구 손실됨 | 장애가 난 바로 그 트레이스가 없음 |

이 장에서는 네 오픈소스가 각각 **트리의 어느 지점을 지키는지** 비교합니다.

- **Phoenix:** 서버 내부 플레인 분리와 버퍼링 영속화
- **PydanticAI:** 프레임워크 내부의 baggage 전파와 fail-closed 정책
- **Langfuse:** 수집 측 파이프라인과 불변 스팬 모델
- **ADK:** async generator 경계의 컨텍스트 위생

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Arize Phoenix — "앰비언트 컨텍스트를 끊고, 메모리에 버퍼링한 뒤 트레이스 트리째 DB에 쓴다"

Phoenix는 OTLP로 외부 스팬을 받는 관측 서버입니다. 동시에 플레이그라운드, 실험, LLM-as-judge 평가자처럼 **서버가 직접 LLM을 호출하는 경로**도 갖고 있습니다. 이 장에서 볼 핵심은 후자입니다. 서버 자신의 LLM 호출을 서버 자신의 APM과 섞지 않고 하나의 깨끗한 트리로 저장하는 방법입니다.

#### A-1. 버퍼링 `Tracer` + `detached_otel_context`

- **동작 흐름:**
  `Tracer(span_cost_calculator=...)` 생성(전용 TracerProvider, `SpanLimits(max_span_attributes=100_000)`)
  → `detached_otel_context(parent_context)`로 빈 Context 또는 명시적 부모 Context를 attach
  → `llm_client.chat_completion_create(tracer=tracer, otel_context=...)`가 스팬 생성
  → 완료된 스팬이 `_BufferedSpanExporter.export`에 누적
  → `tracer.get_db_traces(project_id)`로 trace·span·span_cost 모델 생성
  → `session.add_all(db_traces)` → `SpanInsertEvent` 발행
  → 조회 시 `SpanCostSummaryByExperimentDataLoader`가 `ExperimentRun.trace_id = Trace.trace_id` 조인으로 비용과 토큰을 SUM

- **핵심 구현 디테일:**
  - **컨텍스트 단절:** `detached_otel_context`는 현재 이벤트 루프에 떠 있는 앰비언트 Context(서버 APM의 HTTP 요청 스팬 등)를 무시합니다. 새 스팬은 빈 Context나 호출자가 명시한 부모 아래에서만 시작합니다. `extract_otel_context`는 W3C `traceparent`를 추출해 외부에서 넘어온 부모를 명시적으로 이어 붙이는 데 씁니다.
  - **버퍼 익스포터:** `_BufferedSpanExporter`는 lock으로 보호되는 메모리 리스트에 완료 스팬을 쌓기만 합니다. 네트워크 export가 없으므로 OTLP 수집 경로(BulkInserter)를 거치지 않습니다.
  - **전용 프로바이더 구성:** 리소스에 `PROJECT_NAME`을 넣고, 속성 한도를 **128에서 `100_000`으로** 올리며, `shutdown_on_exit=False`로 프로세스 종료 훅에 등록하지 않습니다. 작업 단위로 생성하고 버리는 일회성 프로바이더이기 때문입니다.
  - **반복 실행 단위:** `_stream_single_chat_completion`은 반복 실행(repetition)마다 새 `Tracer`를 만듭니다. 스트림이 끝나면 DB에 trace를 저장하고 Span 결과를 반환합니다.
  - **두 OTel 플레인:** `server/telemetry.py`는 서버 APM 플레인(`_SERVICE_NAME = 'arize-phoenix-server'`)과 in-process OpenInference 플레인을 같은 이벤트 루프에서 운영합니다. `_ProviderSpanRegistry`는 `on_start` 시점에 **조상 span_id 집합을 미리 계산**해 두고, "이 스팬이 OpenInference 실행의 자손인가?"를 O(1)로 판정합니다(`is_descendant`). 관련 상수로 `_MAX_DB_QUERY_TEXT_LENGTH = 8192`가 있으며, APM 측 DB 쿼리 텍스트의 길이 상한으로 보입니다(추론). 외부 전송은 `PHOENIX_AGENTS_COLLECTOR_ENDPOINT / PHOENIX_AGENTS_COLLECTOR_API_KEY`로 구성합니다.

- **실제 구현 코드:**
  [tracers.py (L65-L80)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L65-L80) · [tracers.py (L83-L105)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L83-L105) · [tracers.py (L133-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L133-L185) · [telemetry.py (L1-L20)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L1-L20) · [telemetry.py (L149-L201)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L149-L201) · [subscriptions.py (L112-L169)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/subscriptions.py#L112-L169) · [span_cost_summary_by_experiment.py (L21-L57)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/dataloaders/span_cost_summary_by_experiment.py#L21-L57)

#### A-2. `ReadableSpan.__init__` 참조 카운트 몽키패치 (클라이언트 실험)

- **동작 흐름:**
  `capture_spans(resource)` 진입 → `SpanModifier(resource)` 생성
  → `_monkey_patch_span_init`: `_SPAN_INIT_MONKEY_PATCH_LOCK` 아래에서 count가 1이 되면 `ReadableSpan.__init__`을 `_patched_span_init`으로 교체
  → `_ACTIVE_MODIFIER.set(modifier)` (ContextVar)
  → 스팬 생성 시 `modify_resource`가 `span._resource.merge(resource)` 수행. `INVALID_SPAN_ID` 스팬은 건너뜀
  → 종료 시 ContextVar를 리셋하고, count가 0이 되면 원본 `__init__` 복원

- **핵심 구현 디테일:** 사용자가 어떤 TracerProvider를 쓰든 상관없이, 스팬 **생성자** 단계에서 실험 프로젝트 리소스를 병합합니다. 그래서 기존에 계측된 에이전트를 노트북에서 데이터셋 실험으로 돌려도 run별 트레이스가 실험 프로젝트로 귀속됩니다. 클라이언트 측 타임아웃 기본값은 `DEFAULT_TIMEOUT_IN_SECONDS = 60`입니다.
- **실제 구현 코드:** [experiments/\_\_init\_\_.py (L93-L125)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L93-L125) · [experiments/\_\_init\_\_.py (L128-L166)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L128-L166)

- **장점:**
  - 내부 LLM 호출이 OTLP 왕복 없이 즉시 trace 트리와 `span_cost`로 저장됩니다.
  - APM 플레인과 OpenInference 플레인이 분리되어 에이전트 트레이스에 서버 내부 스팬이 섞이지 않습니다.
  - 비용이 스팬 단위로 저장되므로 실험·예제·트레이스 단위로 다시 집계할 수 있습니다.
  - (A-2) 사용자 계측 코드를 수정하지 않고 run과 trace를 연결합니다.
- **단점:**
  - 누적 카운트가 버퍼 기준이므로, 하나의 트레이스를 여러 `get_db_traces` 호출로 나누면 집계가 틀어집니다.
  - 작업마다 TracerProvider를 생성하는 비용이 듭니다.
  - 스트림이 중간에 끊기면 버퍼에 쌓인 스팬이 기록되지 않을 수 있습니다.
  - (A-2) OTel SDK private 속성(`_resource`, `_context`)에 의존하고, 패치가 활성화된 동안 프로세스 전체의 스팬 생성 경로에 영향을 줍니다.
- **적용하기 좋은 상황:** 관측 서버나 플랫폼이 직접 LLM을 호출하는 경우(플레이그라운드, 실험, judge)에 그 결과를 외부 에이전트 트레이스와 같은 UI·스키마로 보여줘야 할 때 적합합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `telemetry.py` docstring은 upstream `BaseInstrumentor`를 쓰지 않는 이유를 설명합니다. `BaseInstrumentor`는 프로세스 전역 싱글턴이므로 `uninstrument()` 시 리스너를 전역에서 해제하고, 그 결과 임베디드 `launch_app` 세션과 멀티 엔진 구성이 깨진다는 것입니다.
    - 같은 docstring은 두 플레인을 같은 이벤트 루프에서 돌리고, OpenInference 실행 중에는 `detached_otel_context()`가 앰비언트 Context를 교체한다고 명시합니다.
    - `Tracer` 구성부(위 L133-L185 범위)의 주석은 긴 멀티스텝 대화의 전체 메시지 이력을 LLM 스팬에 기록할 때 속성이 축출되지 않도록 기본 한도 128을 올렸다고 설명합니다.
    - `Tracer` docstring은 누적 카운트가 버퍼 기준이므로 트레이스를 여러 `get_db_traces` 호출로 나누지 말라고 경고합니다.
    - `_monkey_patch_span_init` 주석은 첫 호출자가 패치를 설치하고 마지막 호출자가 원본을 복원한다고 명시합니다.
  - 🧠 **AI 코드 추론:**
    - 메모리 버퍼 후 일괄 저장 방식은 BulkInserter를 거치지 않으므로, 실험 run 레코드와 trace를 **같은 DB 세션 문맥**에서 연결하기 쉽습니다. 비동기 수집이었다면 "run은 있는데 trace가 아직 없는" 경쟁 상태를 처리해야 했을 것입니다.
    - `_ProviderSpanRegistry`의 `WeakKeyDictionary` 기반 조상 레지스트리는 `end()`가 누락되어도 메모리 누수를 막기 위한 방어적 선택으로 보입니다.
    - A-2는 전역 TracerProvider를 교체하지 않고 생성자에 개입합니다. 사용자가 이미 설정한 프로바이더(Logfire, Datadog 등)와 공존하기 위한 선택으로 보입니다.

---

### 해결 방식 B. PydanticAI — "계측을 capability로 만들고, baggage로 run 식별자를 하위 span에 복사한다"

- **동작 흐름:**
  `Agent(instrument=...)` 또는 `capabilities=[Instrumentation(...)]` 등록
  → run 시작 시 `_agent_run_baggage`가 `gen_ai.agent.name` / `gen_ai.agent.call.id` / `gen_ai.conversation.id`를 OTel baggage에 설정
  → model request span에 `gen_ai.system`, `gen_ai.request.model`, temperature 등 설정값과 `x-request-id`/`request-id` 응답 헤더(`pydantic_ai.provider.request_id`)를 기록
  → tool span은 `bind_tool_call_span`으로 run span 하위에 바인딩
  → 서브에이전트처럼 중첩 run의 conversation ID가 다르면 `pydantic_ai.root_conversation_id`로 최상위 대화를 연결
  → 캐시 collapse 사유가 `'unexpected'`일 때만 `pydantic_ai.cache.collapse` 이벤트 발행

- **핵심 구현 디테일:**
  - **계측 버전 고정:** `DEFAULT_INSTRUMENTATION_VERSION = 5`. 스키마 변경을 버전으로 관리합니다.
  - **baggage 키는 GenAI semconv를 그대로 사용합니다:** `AGENT_NAME_BAGGAGE_KEY = 'gen_ai.agent.name'`, `RUN_ID_BAGGAGE_KEY = 'gen_ai.agent.call.id'`, `CONVERSATION_ID_BAGGAGE_KEY = 'gen_ai.conversation.id'`.
  - **토큰 히스토그램:** `TOKEN_HISTOGRAM_BOUNDARIES = (1, 4, 16, ..., 67108864)`. 4배수 지수 버킷으로 1토큰부터 약 6,700만 토큰까지 덮습니다. TTFC(time-to-first-chunk) 버킷은 spec advisory 값입니다.
  - **캐시 건강도:** `_conversation_cache_marks`가 대화별 hit_ratio를 프로세스 전역으로 유지합니다. `_CACHE_COLLAPSE_EVENT_REASONS = {'unexpected'}`이므로 예상된 붕괴(예: 의도적인 프롬프트 변경)는 이벤트로 만들지 않습니다.
  - **fail-closed `ContentPolicy`:** `open_model_request_span`이 `include_content_ctx: ContextVar[ContentPolicy | None]`(기본 `None`)에 `ContentPolicy(span, include_content, tracer)`를 설정합니다. `span_include_content(span)`은 **정책의 span ID가 현재 span과 일치하고 `include_content`가 True일 때만** True를 반환합니다. span이 이미 끝났거나 trace가 다르면 콘텐츠를 내보내지 않습니다.
  - **하위 span 정책 상속:** FallbackModel의 decision model(`decide`) 같은 내부 하위 span은 `open_request_policy()`에서 `is_recording()`과 trace_id를 확인한 뒤 **정책에 실린 같은 tracer**로 span을 엽니다.
  - **durable 경계:** `request_policy_scope(policy)`로 정책을 다른 Context에 다시 설치하고, 복원할 때는 reset이 아닌 plain set을 씁니다.
  - **Temporal replay:** `ReplaySafeSDKTracerProvider.get_tracer`는 replay-safe provider에 위임하되 span processor는 공유합니다. 그래서 replay 중에는 span이 억제되면서도 `logfire.force_flush()` 경로는 유지됩니다. `Instrumentation`은 durable 엔진에서 `safe_at_runtime=True`입니다.

- **실제 구현 코드:**
  [instrumentation.py (L124-L132)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L124-L132) · [instrumentation.py (L167-L196)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L167-L196) · [instrumentation.py (L116-L121)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L116-L121) · [\_instrumentation.py (L62-L112)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L62-L112) · [\_instrumentation.py (L122-L168)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L122-L168) · [\_instrumentation.py (L171-L218)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L171-L218) · [\_replay\_safe\_tracer\_provider.py (L10-L46)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/durable_exec/temporal/_replay_safe_tracer_provider.py#L10-L46)

- **장점:**
  - 표준 GenAI semconv를 따르므로 Logfire 외의 임의 OTel 백엔드로도 export할 수 있습니다.
  - baggage 덕분에 서브에이전트와 도구 span까지 run ID로 필터링할 수 있습니다.
  - `pydantic_ai.provider.request_id`가 있으면 "OpenAI 쪽 장애였는가?"를 벤더 지원 티켓으로 바로 확인할 수 있습니다.
  - 스트리밍 중단으로 Context가 꼬여도 다른 요청의 콘텐츠 정책이 잘못 적용되지 않습니다.
  - Temporal replay에서도 중복 span이 생기지 않습니다.
- **단점:**
  - GenAI semconv 일부가 'Development' 안정성이므로 속성 이름과 버킷이 바뀔 수 있습니다.
  - `_conversation_cache_marks`가 프로세스 전역이라 멀티 프로세스나 멀티 레플리카 환경에서는 공유되지 않습니다.
  - ContextVar와 OTel Context의 상호작용을 이해해야 디버깅할 수 있습니다.
  - `ReplaySafeSDKTracerProvider`가 SDK private 필드(`_active_span_processor`, `_span_limits`)에 의존합니다.
- **적용하기 좋은 상황:** 중첩 에이전트와 다중 프로바이더를 쓰는 프로덕션 환경에서, PII 통제와 durable 실행까지 고려해야 하는 경우에 적합합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `Instrumentation` docstring: *"Other capabilities can add attributes to these spans using the OpenTelemetry API"*
    - `_agent_run_baggage` docstring: *"so the model request and tool spans started inside the run can copy them as attributes"*
    - `_conversation_cache_marks` 주석: *"Process-wide, because the Instrumentation capability can't carry the marks across runs"*
    - TTFC 버킷 주석: spec advisory이며 *"users can override it by configuring a View"*
    - `ContentPolicy` docstring: *"Naming the span means a reader can only honour a policy set for the span in front of it, and anything else fails closed."*
    - 복원 주석: *"Restoring it is a plain set rather than a reset (an interrupted streamed run finalizes the context manager in a different Context, where reset raises)"*
    - `_replay_safe_tracer_provider.py`: *"installing Temporal's provider there directly would make logfire.force_flush() silently skip span export"*
    - PR [#4640](https://github.com/pydantic/pydantic-ai/pull/4640)에서 Capability 추상화가 도입되었고, 계측도 그 위에 구성됩니다. 다만 수집된 본문에 계측 관련 세부 논의는 없습니다.
  - 🧠 **AI 코드 추론:**
    - 계측을 별도 레이어가 아닌 **capability**로 만들었기 때문에 `CapabilityOrdering`의 위상 정렬과 durable 규칙(`safe_at_runtime`)을 다른 미들웨어와 똑같이 적용받습니다. 사용자는 계측을 대체하거나 확장할 수 있습니다.
    - baggage를 쓰는 이유는 부모-자식 링크가 끊겨도(durable activity, 별도 프로세스) **속성 기반으로 재결합**할 수 있게 하려는 것으로 보입니다. 트리 링크와 식별자 속성이라는 이중 안전장치입니다.
    - `ContentPolicy`에 tracer를 함께 실은 이유는 비전역 TracerProvider를 쓸 때 하위 span이 다른 프로바이더로 새어 나가 트리가 갈라지는 문제를 막기 위해서로 보입니다.
    - 관측성의 기본값을 "콘텐츠 누락은 허용하고 유출은 허용하지 않는" 쪽에 두었습니다.

---

### 해결 방식 C. Langfuse — "수집 측에서 OTLP 원본을 S3에 보존하고, 큐를 거쳐 parent_observation_id 트리로 append-only 저장한다"

- **동작 흐름:**
  OTLP POST → `OtelIngestionProcessor.publishToOtelIngestionQueue()`가 **S3에 원본 저장** 후 Redis `OtelIngestionQueue`에 발행
  → 워커가 `prepareOtelBatch()`로 `ResourceSpan`을 `IngestionEventType[]`로 변환
  → `IngestionService.mergeAndWrite()`가 eventType(trace/observation/score)으로 분기 → `ClickhouseWriter.addToQueue()`
  → ClickHouse에 append-only 기록. 중첩은 `parent_observation_id`로 표현
  → 조회 시 `getObservationsForTrace()`가 `shouldSkipObservationsFinal(projectId)`를 확인하고, OTel 프로젝트면 dedup용 `ORDER BY` / `LIMIT 1 BY id`를 생략

- **핵심 구현 디테일:**
  - **쓰기 경로 분기:** `checkHeaderBasedDirectWrite`는 SDK 버전(python `>=4.0.0`, javascript `>=5.0.0`)이나 `ingestion-version >= 4` 헤더를 보고 새 events 테이블에 직접 쓸지 결정합니다. 레거시 테이블과 events 테이블에 동시에 쓰는 dual-write 기간이 존재합니다.
  - **불변 필드 보호:** `immutableEntityKeys`는 Traces의 경우 `['id','project_id','timestamp','created_at','environment']`입니다. 같은 id로 늦게 도착한 이벤트가 병합되더라도 이 필드는 덮어쓰지 못합니다.
  - **크기 가드:** `SKIP_TRACE_SIZE_CHECK_BELOW_BYTES = 16_000_000` 미만이면 크기 검사를 생략합니다. `LANGFUSE_API_TRACE_OBSERVATIONS_SIZE_LIMIT_BYTES`는 트레이스 관측 페이로드를 제한하고, `TRACE_TO_OBSERVATIONS_INTERVAL`은 타임스탬프 기반 관측 조회 범위를 정합니다.
  - **평가 루프 격리:** 내부 LLM-as-judge 트레이스는 `'langfuse-'` 환경 접두사로 격리합니다. 그렇지 않으면 평가 트레이스가 다시 평가 대상이 되는 무한 루프가 생깁니다.

- **실제 구현 코드:**
  [otelIngestionQueue.ts (L62-L126)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L62-L126) · [observations.ts (L164-L216)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/repositories/observations.ts#L164-L216) · [IngestionService/index.ts (L127-L176)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/services/IngestionService/index.ts#L127-L176)

- **장점:**
  - 표준 OTLP를 받으므로 어떤 언어나 프레임워크의 계측 라이브러리와도 바로 호환됩니다.
  - S3 원본이 남아 있어 변환 로직에 버그가 있어도 **재처리(replay)** 할 수 있습니다.
  - OTel 프로젝트는 스팬을 불변으로 취급하므로 dedup 쿼리 비용이 사라집니다.
- **단점:**
  - S3와 Redis 큐를 경유하므로 UI에 보이기까지 수 초에서 수십 초 지연이 생깁니다.
  - dual-write 마이그레이션 기간에는 운영 복잡도가 높아집니다.
  - 트리의 **정확성은 결국 클라이언트가 보낸 parent span ID에 달려 있습니다.** 수집 측은 잘못 연결된 트리를 교정하지 못합니다.
- **적용하기 좋은 상황:** 여러 팀과 언어의 LLM 호출을 단일 트레이스 저장소로 통합해야 하는 멀티 에이전트 조직에 적합합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `getObservationsForTrace` 내부 주석(L175)은 *"OTel projects use immutable spans - no need for deduplication"* 이라고 적고 있습니다.
    - `checkHeaderBasedDirectWrite` 범위의 주석(L77-L84)은 *"Legacy media processing follows legacy persistence, independently of whether the same batch also qualifies for a direct events-table write"* 라고 설명합니다.
    - PR [#13033](https://github.com/langfuse/langfuse/pull/13033)은 트레이스 다운로드를 백엔드 엔드포인트로 통합했습니다. 관측 수가 350개를 넘으면 대용량 필드를 제외합니다(`TRACE_DOWNLOAD_OMIT_LARGE_FIELDS_THRESHOLD=350`).
  - 🧠 **AI 코드 추론:**
    - append-only 저장과 `LIMIT 1 BY id` 조합은 분산 수집에서 이벤트 순서가 보장되지 않아도 최신 상태를 재구성할 수 있게 해 줍니다. CRDT와 유사한 설계입니다. OTel 스팬은 end 시점에 한 번만 export되므로 이 병합 자체가 필요 없다는 판단이 `shouldSkipObservationsFinal`로 이어진 것으로 보입니다.
    - dual-write와 SDK 버전·헤더 게이팅은 무중단 스키마 마이그레이션을 위한 점진적 롤아웃 전략으로 보입니다.

---

### 해결 방식 D. Google ADK (Python) — "async generator의 매 `__anext__`마다 OTel context를 attach/detach 쌍으로 묶는다"

- **동작 흐름:**
  스코프 생성 시 OTel 컨텍스트를 **값으로만 보관**(attach하지 않음)
  → `stream_in_scope._drive(step)`: `attach(active_ctx)` → 내부 제너레이터 한 스텝 `await` → 그 시점의 현재 컨텍스트를 `active_ctx`로 갱신 → `detach`
  → 소비자 쪽에서 던진 예외는 `pending`에 담아 두었다가 다음 drive에서 `athrow`로 내부 핸들러에 전달
  → `finally`에서 `closing.__aexit__`도 스코프 컨텍스트 안에서 실행해, 중첩 스코프 종료와 `after_agent` 콜백 스팬이 같은 트레이스에 남도록 함
  → `_recording_span`: 예외 발생 시 `record_exception` → `ERROR_TYPE` 속성 → `StatusCode.ERROR` → `span.end()`

- **핵심 구현 디테일:**
  - **문제의 본질:** yield를 가로질러 attach 토큰을 들고 있으면 소비자가 다른 Context에서 다음 값을 당기거나 제너레이터를 닫습니다. 이때 `context_api.detach`는 예외를 던지지 않고 "Failed to detach context" 로그만 남깁니다. 그러면 스코프의 span이 소비자 Context에 **영구히** 붙어 버리고, 이후 모든 스팬이 이미 끝난 span의 자식이 됩니다. 조용한 실패라서 테스트로 발견하기 어렵습니다.
  - **프라이버시 제어 분리:** `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS`로 PII 속성 기록을 끌 수 있고, `ADK_CAPTURE_MCP_HTTP_BODIES`는 기본 off입니다. 두 결정은 별개입니다.
  - **MCP 계측:** `create_mcp_http_client`는 httpx 계측이 가능할 때 MCP HTTP 클라이언트를 OTel로 계측합니다. 세션은 `mcp.session.id`로 식별합니다. 실험 이벤트는 `adk.experimental.mcp.http.client.response.end` 네임스페이스로 격리합니다. 세션 관리는 `_SESSION_IDLE_TTL_SECONDS = 900.0`이며, 핀 사용이 `4 * TTL`을 넘으면 경고합니다.
  - **트레이싱 범위 원칙:** 프레임워크가 기록하는 정보는 SDK가 관측할 수 없는 상위 구성요소(에이전트, 서브에이전트 라우팅, 도구 디스패치)에 집중합니다.

- **실제 구현 코드:**
  [\_instrumentation.py (L72-L111)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L72-L111) · [\_instrumentation.py (L117-L189)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L117-L189) · [tracing.py (L15-L22)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L15-L22) · [tracing.py (L121-L158)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L121-L158) · [mcp\_session\_manager.py (L159-L184)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_session_manager.py#L159-L184)

- **장점:**
  - 에이전트, LLM, 도구, 서브에이전트로 이어지는 중첩 호출이 **스트리밍 중에도** 하나의 트리로 유지됩니다.
  - 예외가 span status와 `ERROR_TYPE`으로 남으므로 "어느 노드에서 터졌나"를 바로 필터링할 수 있습니다.
  - 프롬프트 기록 동의와 HTTP 바디 export 동의를 분리합니다.
- **단점:**
  - 커스텀 에이전트가 직접 `context.attach`를 호출하면 같은 문제가 다시 생깁니다. 프레임워크가 강제할 수 없는 영역입니다.
  - MCP SDK 2.x(httpx2) 조합에서는 HTTP 호출이 트레이싱되지 않습니다.
  - 기본 설정에서 일부 스팬에 PII가 포함될 수 있습니다.
- **적용하기 좋은 상황:** 이벤트 스트림을 yield하는 멀티에이전트 런타임을 Cloud Trace 등 OTel 백 엔드로 내보내야 하는 경우에 적합합니다. 특히 Gemini처럼 SDK 자체 계측이 이미 LLM 호출 스팬을 만들고, 프레임워크는 그 위의 에이전트·도구 라우팅 계층만 책임지면 되는 구성에서 효과가 큽니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_instrumentation.py`의 스코프 구현부(L72-L111, L117-L189 범위) 주석은 yield를 가로질러 attach 상태를 유지하면 소비자 Context에서 detach가 실패하고, 이 실패가 예외가 아닌 로그로만 남는다고 설명합니다. 그래서 컨텍스트를 "값으로 보관했다가 스텝마다 attach/detach"하는 구조를 택했다고 밝힙니다.
    - 같은 범위의 주석은 `closing.__aexit__`를 스코프 컨텍스트 안에서 실행하는 이유를 적고 있습니다. 중첩 스코프 종료와 `after_agent` 콜백 스팬을 같은 트레이스에 남기기 위해서입니다.
    - `tracing.py` 모듈 상단(L15-L22)은 프레임워크 트레이싱의 범위를 정의합니다. SDK가 볼 수 없는 상위 구성요소를 기록하는 데 집중한다는 내용입니다.
  - 🧠 **AI 코드 추론:**
    - 컨텍스트를 attach된 상태로 두지 않고 "스냅샷 값"으로 들고 다니면, 제너레이터가 어느 Task나 Context에서 재개되든 매 스텝이 자기 완결적인 attach/detach 쌍이 됩니다. 이 방식은 asyncio 실행 모델과 OTel의 토큰 기반 Context 관리 사이의 불일치를 프레임워크 경계에서 흡수합니다.
    - 소비자 예외를 `pending`에 담아 `athrow`로 넘기는 이유는 내부 제너레이터의 `try/finally`가 **스코프 Context 안에서** 실행되게 하려는 것으로 보입니다. 그래야 정리 단계에서 만들어진 스팬도 올바른 부모를 갖습니다.
    - MCP HTTP 바디 export를 별도 플래그로 기본 off에 둔 것은, 프롬프트 기록 동의와 외부 시스템 페이로드 기록 동의를 법적·운영적으로 다른 위험으로 본다는 뜻입니다.

---

## 3. Issue · PR 의사결정 과정 추적

네 프로젝트가 같은 문제를 다르게 푼 이유는 **"트리가 깨지는 지점이 어디라고 보았는가"** 에서 갈립니다. 공개 PR 본문에서 확인되는 근거는 제한적이므로, 코드 주석과 docstring에 남은 결정 기록을 중심으로 재구성합니다.

### 3-1. 의사결정 흐름 개요

```mermaid
flowchart LR
    P["문제: 중첩 호출 트리가<br/>깨지거나 오염됨"] --> Q{"트리가 깨지는<br/>지점은?"}

    Q -->|"서버 내부:<br/>APM과 LLM 스팬 혼재"| A1["Phoenix:<br/>detached_otel_context +<br/>전용 TracerProvider"]
    A1 --> A2["BaseInstrumentor 전역 싱글턴 거부<br/>(launch_app·멀티 엔진 보호)"]
    A2 --> A3["버퍼 익스포터로<br/>DB 세션에서 run↔trace 직결"]

    Q -->|"프레임워크 내부:<br/>run 식별·콘텐츠 정책"| B1["PydanticAI:<br/>Instrumentation capability<br/>(PR #4640 위에 구성)"]
    B1 --> B2["baggage로 run/conversation ID 복사<br/>(링크 끊겨도 속성으로 재결합)"]
    B2 --> B3["ContentPolicy fail-closed +<br/>ReplaySafe provider"]

    Q -->|"수집 측:<br/>유실·중복·스키마 이행"| C1["Langfuse:<br/>S3 원본 보존 + 큐"]
    C1 --> C2["append-only +<br/>OTel은 불변 스팬 → dedup 생략"]
    C2 --> C3["SDK 버전·헤더 게이팅<br/>dual-write 이행"]

    Q -->|"런타임 경계:<br/>async generator yield"| D1["ADK:<br/>컨텍스트를 값으로 보관"]
    D1 --> D2["__anext__마다<br/>attach/detach 쌍"]
    D2 --> D3["예외는 pending→athrow,<br/>정리도 스코프 Context 안에서"]
```

### 3-2. 프로젝트별 결정 포인트

**(1) Phoenix — "전역 계측기를 쓰지 않는다"**

- 📌 **개발자 직접 근거:** `telemetry.py` docstring([L1-L20](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L1-L20))은 upstream `BaseInstrumentor`를 거부한 이유를 명시합니다. 프로세스 전역 싱글턴이라 `uninstrument()`가 리스너를 전역에서 해제하고, 그 결과 임베디드 `launch_app` 세션과 멀티 엔진 구성이 깨진다는 것입니다.
- 📌 **개발자 직접 근거:** `Tracer` 구성부([L133-L185](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L133-L185)) 주석은 긴 대화 이력의 속성 축출을 막으려고 한도를 128에서 100,000으로 올렸다고 설명합니다.
- 🧠 **AI 코드 추론:** 결정 순서는 "편리한 표준 계측기 → 전역 상태 충돌 발견 → 레지스트리 기반 자체 구현"으로 보입니다. 관측 서버는 **자기 자신을 관측하는 동시에 남을 관측하는** 특수한 위치에 있기 때문에, 일반 애플리케이션이라면 문제가 없는 전역 싱글턴이 여기서는 버그가 됩니다.

**(2) PydanticAI — "계측도 하나의 capability다"**

- 📌 **개발자 직접 근거:** PR [#4640](https://github.com/pydantic/pydantic-ai/pull/4640)이 Capability 추상화를 도입했고, `Instrumentation`은 그 위에 구성됩니다([instrumentation.py L124-L132](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L124-L132)). 단, 수집된 PR 본문에는 계측 설계에 대한 세부 논의가 없습니다.
- 📌 **개발자 직접 근거:** 복원 주석([\_instrumentation.py L171-L218](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L171-L218) 범위)은 중단된 스트리밍 run이 **다른 Context에서 finalize될 수 있고**, 그때 `reset`이 예외를 던지므로 plain set을 쓴다고 밝힙니다. ADK가 풀려던 것과 같은 근본 문제를 다른 층위에서 마주친 셈입니다.
- 📌 **개발자 직접 근거:** `_replay_safe_tracer_provider.py`([L10-L46](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/durable_exec/temporal/_replay_safe_tracer_provider.py#L10-L46)) 주석은 Temporal provider를 직접 설치하면 `logfire.force_flush()`가 span export를 조용히 건너뛴다고 경고합니다.
- 🧠 **AI 코드 추론:** "조용히 실패하는" 경로가 반복해서 발견되자 설계 원칙이 **fail-closed**로 수렴한 것으로 보입니다. 정책이 현재 span과 정확히 일치하지 않으면 콘텐츠를 내보내지 않고, provider는 교체하지 않고 위임하며, reset 대신 set을 씁니다.

**(3) Langfuse — "수집 측은 교정이 아니라 보존과 재처리를 책임진다"**

- 📌 **개발자 직접 근거:** `getObservationsForTrace` 주석([observations.ts L164-L216](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/repositories/observations.ts#L164-L216) 내 L175)은 *"OTel projects use immutable spans - no need for deduplication"* 이라고 적고 있습니다.
- 📌 **개발자 직접 근거:** PR [#13033](https://github.com/langfuse/langfuse/pull/13033)은 트레이스 다운로드를 백엔드로 옮겼고, 관측이 350개를 넘으면 대용량 필드를 생략합니다. 트리가 커질수록 "트리 전체를 한 번에 본다"는 요구와 페이로드 크기 사이에서 절충이 필요하다는 증거입니다.
- 🧠 **AI 코드 추론:** Langfuse는 클라이언트가 만든 트리의 정확성을 **보장할 수 없다**는 전제에서 출발합니다. 그래서 투자 방향을 "잘못된 트리를 고친다"가 아니라 "원본을 잃지 않는다(S3)"와 "스키마 이행 중에도 쓰기를 멈추지 않는다(dual-write)"에 두었습니다.

**(4) ADK — "제너레이터 경계에서 생긴 문제는 제너레이터 경계에서 막는다"**

- 📌 **개발자 직접 근거:** 스코프 구현부([\_instrumentation.py L72-L111](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L72-L111), [L117-L189](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L117-L189)) 주석은 detach 실패가 로그만 남기는 조용한 실패이고, 이후 스팬이 이미 끝난 span의 자식이 된다고 설명합니다.
- 🧠 **AI 코드 추론:** 이 버그는 단위 테스트에서는 잘 드러나지 않습니다. 소비자가 같은 Task에서 끝까지 순회하면 재현되지 않기 때문입니다. 웹 서버가 스트림을 중간에 끊거나 다른 Task로 넘기는 프로덕션 조건에서만 나타나므로, 실제 장애 보고에서 역추적해 들어간 수정으로 보입니다.

### 3-3. 공통 교훈

| 교훈 | 근거가 된 프로젝트 |
|---|---|
| OTel Context는 **토큰 기반**이라 "연 Context에서 닫아야 한다"는 불변식을 깨는 실행 모델(async generator, 중단 스트림, durable replay)에서 반드시 깨진다 | ADK, PydanticAI |
| 전역 상태(전역 provider, 전역 instrumentor, 전역 플래그)는 관측 코드에서 가장 흔한 오염원이다 | Phoenix, PydanticAI |
| 트리 링크 하나에만 의존하지 말고 **식별자 속성으로 이중화**하라 | PydanticAI(baggage), Phoenix(trace_id 조인) |
| 수집 측은 트리를 교정할 수 없으므로 원본 보존과 재처리 경로를 준비하라 | Langfuse |

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Phoenix (A) | PydanticAI (B) | Langfuse (C) | ADK (D) |
|---|---|---|---|---|
| 지키는 트리 지점 | 서버 내부 LLM 호출과 APM 분리 | 프레임워크 내부 run·도구·서브에이전트 연결 | 수집·저장 파이프라인 | async generator 스트리밍 경계 |
| 컨텍스트 전파 방식 | `detached_otel_context`로 앰비언트 차단 + `traceparent` 명시 추출 | OTel 부모 링크 + baggage(`gen_ai.agent.call.id` 등) 이중화 | 클라이언트가 보낸 parent span ID를 `parent_observation_id`로 저장 | 컨텍스트 스냅샷을 스텝마다 attach/detach |
| 표준 준수 | OpenInference 규약 | GenAI semconv(일부 Development 단계) | OTLP 수신(포맷 비종속) | OTel + GenAI 계열 속성 |
| 저장/전송 | 메모리 버퍼 → DB 직접 저장 | 사용자가 구성한 exporter(Logfire 등) | S3 원본 → Redis 큐 → ClickHouse append-only | 사용자가 구성한 exporter(Cloud Trace 등) |
| 콘텐츠(PII) 통제 | 프로젝트 단위 | span 일치 시에만 허용하는 fail-closed `ContentPolicy` | 수집 측 정책 | `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` / MCP 바디 별도 플래그 |
| durable·replay 대응 | 해당 없음(동기 저장) | `ReplaySafeSDKTracerProvider` | S3 재처리 가능 | 별도 메커니즘 없음 |
| 속성 한도 대응 | 한도 100,000으로 상향 | 기본 SDK 설정 | 페이로드 크기 한도·다운로드 시 필드 생략 | 기본 SDK 설정 |
| 가시화 지연 | 즉시(동일 트랜잭션) | exporter 배치 주기 | 수 초~수십 초 | exporter 배치 주기 |
| 주요 리스크 | SDK private 속성 의존, 스트림 중단 시 버퍼 유실 | 프로세스 전역 캐시 마크, semconv 변경 | 잘못된 parent는 교정 불가, dual-write 복잡도 | 사용자 코드의 직접 `attach`는 막지 못함 |

### If-Then 아키텍처 선택 가이드

- **If** 우리 서비스가 *관측 플랫폼 자체*이고 플랫폼이 직접 LLM을 호출한다면(플레이그라운드, judge 등) → **Then** Phoenix식 **전용 TracerProvider + 앰비언트 Context 차단 + 동기 저장**을 택하십시오. 플랫폼 APM과 고객 트레이스를 물리적으로 분리하는 것이 가장 중요합니다.
- **If** 에이전트가 스트리밍 이벤트를 `yield`하는 async generator 구조라면 → **Then** 어떤 프레임워크를 쓰든 ADK식 **"스냅샷 보관 + 스텝 단위 attach/detach"** 래퍼를 런타임 경계에 두십시오. 이 조치 없이 백엔드를 아무리 개선해도 트리는 클라이언트에서 이미 틀어집니다.
- **If** 서브에이전트가 다른 프로세스, 큐, durable activity로 넘어가 부모 링크가 끊길 수 있다면 → **Then** PydanticAI식 **baggage 기반 식별자 이중화**(`gen_ai.agent.call.id`, root conversation ID)를 도입하십시오. 링크가 끊겨도 속성 조인으로 트리를 복원할 수 있습니다.
- **If** 규제 산업이거나 PII 유출이 치명적이라면 → **Then** 콘텐츠 캡처를 전역 플래그가 아닌 **span에 바인딩된 fail-closed 정책**으로 바꾸십시오.
- **If** 여러 언어와 팀의 트레이스를 한 곳에 모아야 하고 유실이 허용되지 않는다면 → **Then** Langfuse식 **원본 보존 → 큐 → append-only 저장** 파이프라인을 택하십시오. 대신 실시간성은 포기해야 합니다.
- **If** 위 조건이 둘 이상 겹친다면(대부분의 프로덕션) → **Then** 계층을 나눠 조합하십시오. **클라이언트는 D+B**(트리 정확성·식별자·정책), **수집은 C**(보존·재처리)가 일반적인 정답입니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 시나리오: 핀테크 고객지원 멀티에이전트

- **구성:** 라우터 에이전트가 사용자 질문을 받아 `account_agent`(계좌 조회 도구), `policy_agent`(약관 RAG), `escalation_agent`(상담원 이관)로 분기합니다. `policy_agent`는 다시 `summarizer` 서브에이전트를 호출합니다.
- **실행 환경:** FastAPI SSE로 토큰을 스트리밍합니다. 장기 작업(분쟁 접수)은 Temporal activity에서 실행합니다.
- **현재 문제:** 오답 신고의 약 30%에서 트레이스 트리가 끊기거나, HTTP 핸들러와 DB 스팬이 섞여 RCA에 평균 40분 이상이 걸린다고 가정합니다. 감사 과정에서 스팬에 계좌번호가 남은 사례도 발견되었습니다.

### 5-2. 실험군

| 실험군 | 구성 | 의도 |
|---|---|---|
| **A (Baseline)** | OTel 자동 계측(FastAPI, httpx, LLM SDK)만 사용. 전역 TracerProvider 하나, 콘텐츠 캡처 전역 플래그 on | 현재 상태 재현 |
| **B (런타임 경계 강화)** | A + ADK식 `stream_in_scope` 래퍼를 모든 에이전트 이벤트 제너레이터에 적용 + Phoenix식으로 LLM 플레인을 별도 provider와 detached context로 분리 | 클라이언트 측 트리 정확성만 개선했을 때의 효과 측정 |
| **C (식별자·정책 강화)** | A + PydanticAI식 baggage(`gen_ai.agent.call.id`, `gen_ai.conversation.id`, root conversation ID) 전파 + span 바인딩 fail-closed 콘텐츠 정책 + Temporal replay-safe provider | 링크가 끊겨도 속성으로 복원할 수 있는지, PII 통제 효과 측정 |
| **D (하이브리드)** | B + C + Langfuse식 수집 파이프라인(OTLP 원본을 오브젝트 스토리지에 저장 → 큐 → append-only 저장, 재처리 잡) | 프로덕션 목표 아키텍처 |

### 5-3. 측정 지표

| 지표 | 정의 | 수집 방법 |
|---|---|---|
| **Orphan Span Rate** | 부모 span ID가 존재하지만 같은 trace 안에서 부모를 찾을 수 없는 span 비율 | 저장소에서 self-join 쿼리 |
| **Wrong-Parent Rate** | 이미 `end_time`이 지난 span을 부모로 갖고, 자신의 `start_time`이 부모 종료 이후인 span 비율 | 시간 역전 검사 쿼리 (ADK가 막는 증상을 직접 측정) |
| **Foreign Span Contamination** | 에이전트 trace 안에 섞인 HTTP 핸들러·DB 쿼리 span 수 | span 이름과 instrumentation scope 필터 |
| **Reattach Success Rate** | 부모 링크가 끊긴 서브 트레이스 중 baggage 식별자로 root run에 재결합된 비율 | `gen_ai.agent.call.id` 조인 |
| **PII Leak Count** | 콘텐츠 정책이 off인 요청의 span에서 탐지된 PII 패턴 수 | DLP 스캐너 배치 |
| **Replay Duplicate Rate** | Temporal replay로 중복 생성된 span 비율 | 동일 activity attempt의 span 수 비교 |
| **Span Loss Rate** | 클라이언트가 export한 span 수 대비 저장된 span 수 | 클라이언트 카운터와 저장소 카운트 비교 |
| **Ingest-to-Visible p95** | export 시점부터 UI 조회 가능 시점까지의 지연 | 합성 트레이스 주입 |
| **RCA MTTR** | 오답 신고부터 원인 노드 특정까지 걸린 시간 | 온콜 엔지니어 블라인드 실험(동일 장애 20건) |
| **Overhead** | 에이전트 요청 p99 지연과 CPU 증가분 | 부하 테스트 |

### 5-4. 검증 가설

- **H1:** B는 A 대비 Wrong-Parent Rate를 **90% 이상** 줄인다. 스트림 중단(클라이언트 disconnect) 시나리오를 의도적으로 주입했을 때 차이가 가장 크게 나타날 것이다.
- **H2:** C는 Temporal activity 경계에서 Orphan Span 자체는 줄이지 못하지만, Reattach Success Rate를 **95% 이상**으로 끌어올려 RCA MTTR을 단축한다. 즉 "트리 링크"와 "식별자 조인"은 서로 대체재가 아니라 보완재다.
- **H3:** C의 fail-closed 정책은 SSE 중단 후 다음 요청에서 발생하던 PII 누출을 **0건**으로 만든다. 대가로 콘텐츠가 기록되어야 할 span 중 일부(5% 미만)에서 콘텐츠가 누락될 수 있으며, 이 누락률을 함께 보고한다.
- **H4:** D는 Span Loss Rate를 가장 낮게 유지하지만 Ingest-to-Visible p95가 A 대비 수 초 이상 증가한다. 온콜 RCA에서는 이 지연이 MTTR에 유의미한 영향을 주지 않는다(신고는 사건 발생 후 수 분 뒤에 들어오므로).
- **H5:** 모든 실험군에서 요청 p99 지연 증가는 **3% 미만**이다. 넘는다면 대화 이력 전체를 속성으로 기록하는 경로가 원인일 가능성이 높으므로, 속성 한도 상향 대신 이벤트·외부 저장 참조로 전환하는 대안을 검토한다.

### 5-5. 실험 운영 메모

- 장애 주입 세트를 고정하십시오. 클라이언트 disconnect, 도구 타임아웃, 서브에이전트 예외, Temporal worker 재시작, 200턴 이상의 긴 대화가 기본 세트입니다.
- RCA MTTR은 같은 엔지니어가 같은 장애를 두 번 보지 않도록 실험군별로 교차 배정해야 학습 효과가 섞이지 않습니다.

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **사용자 코드의 직접 `context.attach`:** ADK식 래퍼는 프레임워크가 소유한 제너레이터만 보호합니다. 커스텀 도구나 에이전트가 yield를 가로질러 attach를 유지하면 같은 문제가 다시 생깁니다. 린트 규칙이나 코드 리뷰 체크리스트로 보완해야 합니다.
- **스레드·프로세스 풀로 넘어가는 도구:** `run_in_executor`나 multiprocessing으로 실행되는 도구에는 contextvars가 자동으로 전파되지 않을 수 있습니다(특히 프로세스 경계). 명시적인 `traceparent`와 baggage 직렬화가 필요합니다.
- **스트림 중단 시 버퍼 유실:** Phoenix식 메모리 버퍼는 스트림이 중간에 끊기면 그때까지의 span을 기록하지 못할 수 있습니다. 정작 "중단된 요청"이 가장 디버깅이 필요한 요청이라는 점이 역설입니다. 취소 경로에서도 flush하는 `finally` 처리가 필요합니다.
- **프로세스 전역 상태와 수평 확장:** PydanticAI의 캐시 마크처럼 프로세스 전역에 둔 관측 상태는 레플리카 간에 공유되지 않습니다. sticky session이 아니면 대화별 지표가 레플리카 수만큼 쪼개집니다.
- **semconv 변경:** GenAI semconv의 Development 단계 속성은 이름이 바뀔 수 있습니다. 대시보드와 알림이 속성 이름에 하드코딩되어 있으면 업그레이드 시 조용히 깨집니다.
- **수집 측 교정 불가:** Langfuse식 파이프라인은 원본을 보존할 뿐, 클라이언트가 잘못 연결한 parent를 바로잡지 못합니다. 재처리로 고칠 수 있는 것은 변환 버그뿐이고, 계측 버그는 고칠 수 없습니다.

### 6-2. 프로덕션 체크리스트

1. **트리 정합성 SLO를 정의했는가?** Orphan Span Rate와 Wrong-Parent Rate를 상시 대시보드로 두고, 배포 후 임계값(예: 0.5%)을 넘으면 알림이 울리도록 구성하십시오. 트리 깨짐은 대부분 조용한 실패입니다.
2. **LLM 관측 플레인과 서비스 APM 플레인이 분리되어 있는가?** 같은 프로세스에서 둘을 운영한다면 provider, 리소스 속성, 앰비언트 Context 처리 방식을 명시적으로 나누십시오.
3. **콘텐츠 캡처가 요청(span) 단위 fail-closed인가?** 전역 플래그만으로 관리하고 있다면 스트림 중단 시나리오로 누출 테스트를 수행하십시오. MCP·HTTP 바디처럼 외부 페이로드는 별도 동의 플래그로 분리하십시오.
4. **링크가 끊겨도 복원할 수 있는가?** 모든 span에 run ID와 root conversation ID를 속성으로 복사하고, durable 엔진을 쓴다면 replay 중 span 억제 여부를 검증하십시오.
5. **원본을 보존하고 재처리 경로가 있는가?** 수집 변환 로직을 배포할 때 원본에서 재처리할 수 있는지, 속성 한도(기본 128)에 걸려 축출되는 속성이 없는지 확인하십시오.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "async generator에서 OTel context를 attach한 채 yield하면 왜 문제가 되나요? 그냥 `with tracer.start_as_current_span()`으로 감싸면 되지 않나요?"

**모범 사고 흐름:**
1. **메커니즘:** OTel의 `attach`는 contextvars 토큰을 반환하고, `detach`는 그 토큰을 **만든 Context에서** reset해야 합니다. 제너레이터는 yield에서 멈췄다가 소비자의 Context에서 재개되거나 닫힙니다. 그래서 `with` 블록의 `__exit__`가 다른 Context에서 실행될 수 있습니다.
2. **증상:** detach가 실패해도 예외가 아니라 로그만 남습니다. 결과적으로 이미 끝난 span이 소비자 쪽 현재 span으로 남고, 이후 span이 모두 그 아래에 붙습니다. 트리는 존재하지만 **틀린** 트리가 됩니다. 아예 없는 것보다 위험합니다.
3. **해법과 트레이드오프:** 컨텍스트를 값으로 보관하고 `__anext__` 한 스텝마다 attach/detach 쌍으로 감쌉니다. 비용은 스텝마다 contextvar 조작이 늘어나는 것인데, LLM 호출 지연에 비하면 무시할 수준입니다. 더 큰 비용은 예외 전달(`athrow`)과 종료(`aclose`)까지 같은 규칙으로 감싸야 하는 **구현 복잡도**입니다.
4. **한계 인정:** 프레임워크 밖의 사용자 코드가 직접 attach하면 막을 수 없다는 점을 함께 말하면 시니어다운 답이 됩니다.

### Q2. "부모-자식 링크가 있는데 왜 baggage로 run ID를 또 복사하나요? 중복 아닌가요?"

**모범 사고 흐름:**
1. **링크는 단일 실패 지점입니다.** durable activity, 큐, 별도 프로세스, 계측되지 않은 서드파티 라이브러리 중 하나만 거쳐도 parent span ID가 끊깁니다.
2. **속성은 독립적인 복구 경로입니다.** 모든 span에 `gen_ai.agent.call.id`와 root conversation ID가 있으면, 링크가 끊겨도 "이 run에 속한 span 전부"를 조인으로 모을 수 있습니다. 트리 모양은 일부 잃어도 **소속**은 잃지 않습니다.
3. **트레이드오프:** baggage는 하위 호출의 HTTP 헤더로도 전파되므로 크기와 **외부 유출**을 관리해야 합니다. 신뢰 경계를 넘는 호출에서는 baggage를 제거하거나 허용 목록으로 걸러야 합니다. 또 span마다 속성이 늘어 저장 비용이 소폭 증가합니다.
4. **결론:** 링크는 "구조", 속성은 "소속"을 담당하는 서로 다른 계약이므로 중복이 아니라 이중화입니다.

### Q3. "콘텐츠 캡처를 왜 fail-closed로 설계하나요? 디버깅에 필요한 프롬프트가 빠지면 오히려 RCA가 어려워지지 않나요?"

**모범 사고 흐름:**
1. **비대칭 비용:** 콘텐츠 누락은 디버깅이 조금 불편해지는 수준이지만, 유출은 규제 위반과 신뢰 손실로 이어지며 되돌릴 수 없습니다. 비용이 비대칭이면 기본값은 비용이 작은 실패 쪽에 둡니다.
2. **왜 전역 플래그는 부족한가:** 스트림 중단으로 Context가 꼬이면 이전 요청의 "캡처 허용" 정책이 다음 요청의 span에 적용될 수 있습니다. 정책에 span ID를 묶어 두면 "지금 내 앞의 span에 대해 설정된 정책"만 따르게 됩니다.
3. **RCA 보완책:** 콘텐츠 대신 해시, 길이, 토큰 수, 프로바이더 request-id를 항상 기록하면 대부분의 원인 분석이 가능합니다. 필요하면 별도 보안 저장소에 암호화해 두고 접근을 감사하는 방식으로 분리합니다.
4. **측정:** 실험에서 "누락률"과 "유출 0건"을 함께 보고해 트레이드오프가 실제로 감내 가능한 범위인지 데이터로 보여줍니다.

### Q4. "수집 파이프라인을 Langfuse처럼 S3 → 큐 → append-only로 만들면 실시간성이 떨어집니다. 그래도 그렇게 하시겠습니까?"

**모범 사고 흐름:**
1. **요구사항 분리:** 관측 데이터에는 두 소비자가 있습니다. 실시간 알림(지연·에러율)과 사후 RCA(트레이스 트리 열람)입니다. 앞의 것은 메트릭 경로로 처리하고, 트레이스 저장소는 **완전성**을 우선해도 됩니다.
2. **원본 보존의 가치:** 변환 버그로 스팬이 손실되면, 하필 장애가 난 그 트레이스가 없습니다. 원본이 있으면 변환을 고친 뒤 재처리할 수 있습니다. 이 가치는 몇 초의 지연보다 큽니다.
3. **append-only와 불변성:** OTel span은 종료 시 한 번 export되는 불변 데이터이므로, 업서트나 dedup 없이 쓰기 처리량을 확보하고 조회 비용도 줄일 수 있습니다. 반대로 같은 id가 여러 번 갱신되는 레거시 이벤트 모델에서는 `LIMIT 1 BY id` 같은 병합 비용을 감수해야 합니다.
4. **예외 조건:** 플랫폼 자체가 LLM을 호출하고 결과를 같은 화면에서 즉시 보여줘야 하는 경우(플레이그라운드, 실험)라면 Phoenix처럼 동기 저장이 맞습니다. 즉 답은 "항상 큐"가 아니라 **누가 언제 그 트레이스를 보는가**에 따라 경로를 나눈다는 것입니다.
5. **한계 명시:** 어떤 수집 파이프라인도 클라이언트가 잘못 연결한 parent는 교정하지 못하므로, 트리 정확성 투자는 반드시 클라이언트 런타임 경계에서 먼저 이루어져야 한다고 덧붙이면 답이 완성됩니다.
