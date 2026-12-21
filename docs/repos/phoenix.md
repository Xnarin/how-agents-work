---
repo_id: "phoenix"
title: "Arize Phoenix"
github: "Arize-ai/phoenix"
commit_sha: "a268d093e8d42601825c3abb468b2bb0ea8096ac"
chapters: ["12", "11"]
---

# Arize Phoenix 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [Arize-ai/phoenix](https://github.com/Arize-ai/phoenix)
- **분석 기준 커밋:** [`a268d093e8d4`](https://github.com/Arize-ai/phoenix/tree/a268d093e8d42601825c3abb468b2bb0ea8096ac)

## 핵심 아키텍처 요약
Phoenix는 OpenTelemetry와 OpenInference semconv 기반의 LLM 관측·평가 서버입니다. 외부 에이전트의 스팬은 OTLP(gRPC/HTTP)로 수집되어 SQL(SQLite/PostgreSQL)의 trace·span·span_cost 테이블에 저장됩니다. 서버 내부의 플레이그라운드·실험·평가자 실행은 메모리 내 `Tracer`로 스팬을 버퍼링한 뒤 DB 모델로 직접 영속화합니다. 백그라운드 데몬 `ExperimentRunner`는 데이터셋 기반 실험의 태스크와 평가 큐를 상태 머신으로 운영합니다. 온라인 평가 계층(`SpanEvaluationProducer`, `SessionEvaluationProducer`, `EvaluationConsumer`)은 프로덕션 스팬·세션을 DB 기반 작업 큐로 평가하고, 그 결과를 어노테이션으로 게시합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Tracer (in-memory)` | OTel TracerProvider를 감싸 스팬을 버퍼링하고, 비용 계산을 포함한 DB trace/span 모델을 생성 | [tracers.py](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py) |
| `ServerTelemetry / _ProviderSpanRegistry` | 서버 APM 플레인과 OpenInference 플레인을 분리하고, 프로바이더별 스팬의 조상 관계를 추적 | [telemetry.py](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py) |
| `ExperimentRunner` | 실험 claim/resume, 공정성, 재시도 heap, 평가 우선 디스패치를 담당하는 백그라운드 데몬 | [experiment_runner.py](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py) |
| `Experiments (client)` | 클라이언트 측 실험 실행. `capture_spans`로 태스크 스팬에 실험 프로젝트 리소스를 주입 | [__init__.py](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py) |
| `SpanEvaluations / DocumentEvaluations` | span_id(및 문서 position) 인덱스의 score/label/explanation 평가 결과 컨테이너 | [span_evaluations.py](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py) |
| `Online eval producers/consumer` | 스팬·트레이스·세션 단위 온라인 평가 작업을 생성하고 소비 | [app.py](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/app.py) |
| `SpanCost DataLoaders` | 실험·예제·트레이스 단위 토큰/비용 합산 조회 | [span_cost_summary_by_experiment.py](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/dataloaders/span_cost_summary_by_experiment.py) |

## 추출된 핵심 메커니즘

### [Ch.12] 버퍼링 Tracer와 분리된 OTel 컨텍스트로 내부 LLM 호출을 트레이스 트리로 영속화
서버 내부의 LLM 호출(플레이그라운드, 실험, 평가자)은 `Tracer`가 `_BufferedSpanExporter`에 스팬을 모읍니다. 이후 `get_db_traces(project_id)`로 trace·span·span_cost 모델을 만들어 한 번에 DB에 기록합니다. `detached_otel_context`가 앰비언트 컨텍스트를 끊기 때문에, 서버 APM 스팬과 OpenInference 스팬이 서로 섞여 부모-자식으로 엮이지 않습니다. 저장된 SpanCost는 ExperimentRun.trace_id 조인을 통해 실험 단위로 합산됩니다.

**동작 흐름:**
- `Tracer(span_cost_calculator=...)` 생성 → 전용 TracerProvider와 `SpanLimits(max_span_attributes=100_000)` 구성
- `detached_otel_context(parent_context)`로 빈 Context 또는 명시적 부모 Context를 attach
- `llm_client.chat_completion_create(tracer=tracer, otel_context=...)`가 스팬 생성 → `_BufferedSpanExporter.export`에 누적
- `tracer.get_db_traces(project_id)` → `session.add_all(db_traces)` → `SpanInsertEvent` 발행
- `SpanCostSummaryByExperimentDataLoader`가 ExperimentRun → Trace → SpanCost를 조인해 비용과 토큰을 SUM

**핵심 파라미터/상수:** `SpanLimits(max_span_attributes=100_000)`, `shutdown_on_exit=False`, `_MAX_DB_QUERY_TEXT_LENGTH = 8192`, `_SERVICE_NAME = 'arize-phoenix-server'`, `PHOENIX_AGENTS_COLLECTOR_ENDPOINT / PHOENIX_AGENTS_COLLECTOR_API_KEY`

**실제 구현 코드:**
- [tracers.py (L65-L80)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L65-L80) — `detached_otel_context / extract_otel_context`: 앰비언트 컨텍스트와 분리된 깨끗한 Context에서 스팬을 시작하고, W3C traceparent를 추출
- [tracers.py (L83-L105)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L83-L105) — `_BufferedSpanExporter`: lock으로 보호되는 메모리 버퍼에 완료된 스팬을 누적
- [tracers.py (L133-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L133-L185) — `Tracer`: PROJECT_NAME 리소스, 100_000 속성 한도, shutdown_on_exit=False로 프로바이더 구성
- [telemetry.py (L1-L20)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L1-L20) — `module docstring`: 두 개의 OTel 플레인을 운영하고 upstream instrumentor를 쓰지 않는 이유를 설명
- [telemetry.py (L149-L201)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L149-L201) — `_ProviderSpanRegistry`: on_start에서 조상 span_id 집합을 미리 만들어 O(1) is_descendant 판정을 제공
- [subscriptions.py (L112-L169)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/subscriptions.py#L112-L169) — `_stream_single_chat_completion`: 반복 실행마다 Tracer를 만들고, 스트림이 끝나면 DB trace를 저장한 뒤 Span 결과를 반환
- [span_cost_summary_by_experiment.py (L21-L57)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/dataloaders/span_cost_summary_by_experiment.py#L21-L57) — `SpanCostSummaryByExperimentDataLoader._load_fn`: ExperimentRun.trace_id = Trace.trace_id 조인으로 실험별 비용과 토큰을 합산

- 📌 **개발자 직접 근거:** telemetry.py docstring: upstream BaseInstrumentor는 프로세스 전역 싱글턴이라 uninstrument() 시 리스너를 전역에서 해제하고, 이 때문에 임베디드 launch_app 세션과 멀티 엔진 구성이 깨진다고 명시 / telemetry.py docstring: 서버 APM과 in-process OpenInference 트레이싱 두 플레인을 같은 이벤트 루프에서 돌리며, OpenInference 실행 중에는 detached_otel_context()가 앰비언트 Context를 교체한다고 명시 / tracers.py 주석(L0176-0179): 긴 멀티스텝 대화의 전체 메시지 이력을 LLM 스팬에 기록할 때 속성이 축출되지 않도록 기본 한도 128을 상향 / tracers.py Tracer docstring: 누적 카운트가 버퍼 기준이므로 트레이스를 여러 get_db_traces 호출로 나누지 말라고 경고
- 🧠 **AI 코드 추론:** 메모리 버퍼 후 일괄 저장 방식은 수집 파이프라인(BulkInserter)을 거치지 않으므로, 실험 run과 trace를 같은 트랜잭션 문맥에서 연결하기 쉬움 / WeakKeyDictionary 기반 조상 레지스트리는 end() 호출 누락에도 메모리 누수를 막기 위한 방어적 선택으로 보임

### [Ch.11] 평가 우선·백오프 재시도 기반의 백그라운드 실험 러너 상태 머신
`ExperimentRunner`는 DB에서 실험을 claim한 뒤 `RunningExperiment`를 만들고, 전역 세마포어 좌석을 먼저 확보한 다음 작업을 고릅니다. 작업 선택 우선순위는 eval 큐 > 준비된 재시도 > 태스크 큐입니다. 초기에는 '성공했지만 평가가 누락된 run'을 페이지네이션으로 끝까지 재조정하고, 그 스캔이 소진된 뒤에야 태스크 단계로 넘어갑니다. 재시도 가능한 오류는 min-heap 지수 백오프로 처리하고, 레이트리밋은 프로바이더 키별 AdaptiveTokenBucket으로 제어합니다.

**동작 흐름:**
- 실험 row claim → `RunningExperiment` 생성
- 전역 `Semaphore` 좌석 획득 → 버퍼 refill → eval > retry > task 순으로 작업 선택
- 1단계: `_ensure_eval_buffer`가 평가 누락 run을 experiment_run.id 기준 페이지네이션으로 소진될 때까지 enqueue
- 2단계: `_ensure_task_buffer`가 태스크 생성 → `on_task_success`가 eval 작업을 반응형으로 enqueue
- 레이트리밋 시 블로킹 없이 skip, 재시도 가능 오류는 `RetryItem` heap에 지수 백오프로 등록
- `_run_and_release`에서 취소 스코프 등록 → 실행 → 해제 → 좌석 반환

**핵심 파라미터/상수:** `EXPERIMENT_STALE_CLAIM_TIMEOUT`, `AutoCreateTokenBucketRegistry(maxsize=100)`, `_EXPERIMENT_STREAM_BUFFER_SIZE = 1000`, `EvaluatorRunSpec.evaluator_project_id (평가 트레이스 기록용 프로젝트)`

**실제 구현 코드:**
- [experiment_runner.py (L1-L72)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L1-L72) — `module docstring`: 디스패치 모델, 2단계 시퀀싱, 재시도와 완료 규칙 및 각 설계 이유
- [experiment_runner.py (L202-L212)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L202-L212) — `_sanitize_error_message`: 사용자에게는 예외 클래스명만 노출해 경로나 API 키 유출을 차단
- [experiment_runner.py (L253-L270)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L253-L270) — `EvaluatorRunSpec`: 실험 시작 시 평가자 입력 매핑, 출력 설정, 트레이스 프로젝트를 고정
- [experiment_runner.py (L279-L288)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L279-L288) — `AutoCreateTokenBucketRegistry`: 레이트리밋 키별 AdaptiveTokenBucket을 LRU로 자동 생성

- 📌 **개발자 직접 근거:** experiment_runner.py docstring: 선택 시점에 전역 동시성을 제한해 아직 실행할 수 없는 작업을 고르지 않도록 세마포어를 먼저 획득한다고 명시 / experiment_runner.py docstring: 평가 출력은 사용자에게 보이는 피드백이므로 신선도를 위해 우선 처리하고, 백오프를 지키기 위해 재시도를 새 태스크보다 먼저 처리한다고 명시 / experiment_runner.py docstring: 재조정 단계와 반응형 eval 생산자가 겹치지 않도록 2단계 시퀀싱을 둔다고 명시 / _sanitize_error_message docstring: 서드파티 SDK 오류 문자열에 내부 경로나 API 키가 섞일 수 있어 클래스명만 반환한다고 명시
- 🧠 **AI 코드 추론:** 완료 판정을 큐, 재시도, in-flight, DB 소진 플래그로 데이터 기반 처리해 분산 재시작에 강한 eventual consistency 모델을 택함 / EvaluatorRunSpec을 frozen dataclass로 만든 것은 실험 도중 평가자 정의가 바뀌어도 결과 재현성을 지키기 위한 스냅샷 전략으로 보임

### [Ch.11] 스팬·트레이스·세션 단위 온라인 평가 큐와 quiet-period 스케줄링
프로덕션 트레이스를 대상으로 `EvaluationTarget`(SPAN/TRACE/SESSION)별 온라인 평가를 수행합니다. 스팬은 도착 즉시 평가합니다. 세션은 마지막 스팬 수집 후 지연 시간(기본 300초, 최소 10초)이 지나면 평가합니다. 작업 단위는 `EvalWorkStatus` 상태 머신을 따르는 DB 행으로 관리되며, 세션 평가는 다중 턴 대화 전사를 입력으로 LLM/CODE/BUILTIN 평가자에 전달합니다.

**동작 흐름:**
- 스팬 수집 → `project_sessions.last_span_ingested_at`를 배치당 1회 단조 증가로 갱신
- `SpanEvaluationProducer` / `SessionEvaluationProducer`가 eligible criteria와 구성 fingerprint로 멱등 작업 생성
- 세션은 `evaluationDelaySeconds` 경과와 content_complete 조건을 확인한 뒤 스케줄
- `EvaluationConsumer`가 claim → 세션 hydration(트레이스별 최초 root span, 최대 1,000 트레이스) → 평가자 실행
- 결과를 세션 어노테이션으로 게시 → evaluate-once 키를 닫음

**핵심 파라미터/상수:** `DEFAULT_EVALUATION_DELAY_SECONDS = 300`, `MINIMUM_EVALUATION_DELAY_SECONDS = 10`, `EvalWorkStatus: PENDING/RUNNING/DONE/ERROR/FAILED/EXPIRED/DROPPED/CONTENT_LOST/FILTERED_OUT/SAMPLED_OUT`, `PHOENIX_ONLINE_EVAL_SESSION_ENABLED`, `PHOENIX_ONLINE_EVAL_MAX_EVALUATOR_CONCURRENCY`

**실제 구현 코드:**
- [models.py (L222-L243)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/db/models.py#L222-L243) — `EvalWorkStatus / EvaluationTarget / DEFAULT_EVALUATION_DELAY_SECONDS`: 평가 작업 상태, 평가 대상 단위, quiet-period 상수 정의
- [app.py (L175-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/app.py#L175-L185) — `EvaluationConsumer / SpanEvaluationProducer / SessionEvaluationProducer`: 온라인 평가 생산자·소비자와 동시성 메트릭을 서버에 연결

- 📌 **개발자 직접 근거:** models.py 주석(L0238-0239): 트레이스와 세션은 평가 전 quiet period를 두고, 스팬은 도착 즉시 평가해 0을 저장한다고 명시 / PR #14501: 일시적 프로바이더 실패는 attempt를 소모하지 않고, stale 구성은 실행 전에 만료시킨다고 명시 / PR #14460: liveness 쓰기 실패가 이미 삽입된 스팬을 롤백하지 않도록 savepoint로 격리한다고 명시
- 🧠 **AI 코드 추론:** 세션 종료 신호가 없는 대화형 에이전트에서 지연 기반 휴리스틱으로 '완료된 궤적'을 정의하는 실용적 절충 / EvalWorkStatus를 세분화(SAMPLED_OUT, CONTENT_LOST 등)해 평가되지 않은 이유를 관측 가능하게 만든 것으로 보임

### [Ch.12] ReadableSpan.__init__ 참조 카운트 몽키패치로 실험 스팬에 프로젝트 리소스 주입
클라이언트 실험 실행 시 `capture_spans(resource)` 컨텍스트 안에서 생성되는 모든 스팬에 실험 프로젝트 리소스를 병합합니다. 사용자 코드가 어떤 TracerProvider를 쓰든 태스크 실행 스팬이 해당 실험 프로젝트로 귀속됩니다. 패치는 전역 lock과 참조 카운트로 첫 진입 시 설치하고 마지막 해제 시 복원하며, 활성 modifier는 ContextVar로 격리합니다.

**동작 흐름:**
- `capture_spans(resource)` 진입 → `SpanModifier(resource)` 생성
- `_monkey_patch_span_init`: count가 1이 되면 `ReadableSpan.__init__`을 `_patched_span_init`으로 교체
- `_ACTIVE_MODIFIER.set(modifier)` → 스팬 생성 시 `modify_resource`가 `span._resource.merge(resource)` 수행
- INVALID_SPAN_ID 스팬은 건너뜀 → 종료 시 ContextVar 리셋, count가 0이 되면 원본 복원

**핵심 파라미터/상수:** `_SPAN_INIT_MONKEY_PATCH_LOCK`, `_ACTIVE_MODIFIER (ContextVar)`, `DEFAULT_TIMEOUT_IN_SECONDS = 60`

**실제 구현 코드:**
- [__init__.py (L93-L125)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L93-L125) — `SpanModifier / _patched_span_init`: 유효한 스팬에 리소스 속성을 병합
- [__init__.py (L128-L166)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L128-L166) — `_monkey_patch_span_init / capture_spans`: lock과 참조 카운트로 패치를 설치·복원하고 ContextVar로 modifier를 활성화

- 📌 **개발자 직접 근거:** _monkey_patch_span_init 주석: 첫 호출자가 패치를 설치하고 마지막 호출자가 원본을 복원한다고 명시
- 🧠 **AI 코드 추론:** TracerProvider를 교체하지 않고 스팬 생성자 단계에서 개입해, 사용자가 이미 설정한 전역 프로바이더와 공존하도록 설계한 것으로 보임 / OpenInference 리소스의 PROJECT_NAME 병합이 실험 run과 trace를 연결하는 핵심 키 역할을 하는 것으로 추정

### [Ch.11] span_id와 문서 position을 인덱스로 한 중간 단계 평가 결과 컨테이너
`SpanEvaluations`는 개별 스팬(LLM, 도구 등 중간 단계)에 대한 score/label/explanation을 `context.span_id`로 인덱싱합니다. `DocumentEvaluations`는 여기에 `document_position`을 더해 검색 스팬의 개별 문서 relevance까지 평가합니다. 인덱스 별칭 정규화와 dtype 검증을 거친 뒤 Parquet 메타데이터에 eval_id, eval_name, eval_type을 담아 저장하고 복원합니다.

**동작 흐름:**
- DataFrame 입력 → `_clean_dataframe`에서 `find_valid_index_names`로 인덱스 자동 설정
- `is_valid_result_columns`로 score(numeric), label/explanation(string) 검증
- 별칭 'span_id' → 'context.span_id'로 unalias → 결과 열만 남김
- `to_pyarrow_table`에서 b'arize' 메타데이터 기록 → `save`는 'evaluations-{id}.parquet'로 저장

**핵심 파라미터/상수:** `EVAL_NAME_COLUMN_PREFIX = 'eval.'`, `EVAL_PARQUET_FILE_NAME = 'evaluations-{id}.parquet'`, `index_names: ('context.span_id','span_id'), ('document_position','position')`

**실제 구현 코드:**
- [span_evaluations.py (L61-L81)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py#L61-L81) — `NeedsResultColumns`: score/label/explanation 결과 열의 dtype 검증
- [span_evaluations.py (L125-L156)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py#L125-L156) — `Evaluations._clean_dataframe`: 인덱스 자동 설정, 검증, 별칭 정규화
- [span_evaluations.py (L252-L319)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py#L252-L319) — `SpanEvaluations / DocumentEvaluations`: span 단위와 span+문서 position 단위의 평가 인덱스 정의

- 📌 **개발자 직접 근거:** SpanEvaluations docstring: toxicity, hallucination 같은 단일 평가 작업의 스팬별 어노테이션이며, TraceDatasets에 붙여 스팬과 함께 조인·분석할 수 있다고 명시 / DocumentEvaluations docstring: relevance 같은 문서 단위 평가를 위한 컨테이너라고 명시
- 🧠 **AI 코드 추론:** `__init_subclass__`로 인덱스 스키마를 선언적으로 주입해 평가 대상 단위 확장을 쉽게 만든 구조 / 평가 결과를 trace 데이터와 같은 키 체계(context.span_id)로 맞춘 것이 궤적 단위 평가의 기반이 됨
