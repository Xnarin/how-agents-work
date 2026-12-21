---
repo_id: "adk-python"
title: "Google ADK (Python)"
github: "google/adk-python"
commit_sha: "cabb13699c4c83bdced476b2dcc622174eab9f9b"
chapters: ["07", "08", "04", "12", "11"]
---

# Google ADK (Python) 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [google/adk-python](https://github.com/google/adk-python)
- **분석 기준 커밋:** [`cabb13699c4c`](https://github.com/google/adk-python/tree/cabb13699c4c83bdced476b2dcc622174eab9f9b)

## 핵심 아키텍처 요약
ADK의 실행 중심은 `Runner`입니다. `Runner`는 루트 에이전트(또는 워크플로 `BaseNode`)를 `App`으로 감싸고, Session·Artifact·Memory·Credential 서비스와 `PluginManager`를 주입받아 한 세션 안에서 이벤트를 생성하고 저장합니다. 세션 이벤트 로그가 단일 진실 소스입니다. 되감기(rewind)와 컴팩션을 반영한 활성 이벤트 뷰(`get_active_events`) 위에서 서브에이전트 라우팅이 이뤄지고, `isolation_scope` 기반 태스크 스코프가 계산됩니다. 텔레메트리는 OpenTelemetry GenAI 시맨틱 컨벤션을 따릅니다. 비동기 제너레이터를 건너는 스팬 컨텍스트 누수는 `stream_in_scope`로 막습니다. 평가(Evaluation)는 같은 `Runner`와 `App`에 내부 eval 플러그인을 합쳐 실행하는 방식으로 프레임워크에 내장되어 있습니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Runner` | App/에이전트/노드를 받아 세션·아티팩트·메모리·자격증명 서비스와 플러그인을 조합해 에이전트 호출 생명주기를 실행 | [runners.py](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py) |
| `get_fast_api_app` | URI 옵션으로 Memory/Session/Artifact 서비스와 Eval 매니저를 생성해 FastAPI 서버를 구성 | [fast_api.py](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/cli/fast_api.py) |
| `SkillToolset` | 스킬 탐색(list/search)·로드·언로드·스크립트 실행 도구를 제공하고 스킬 수명주기를 세션 state로 관리 | [skill_toolset.py](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py) |
| `McpTool / MCPSessionManager` | MCP 서버 도구 래핑, 출력 스키마 크기 제한, 세션 풀 TTL 및 HTTP 트레이싱 | [mcp_tool.py](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_tool.py) |
| `telemetry._instrumentation / tracing` | OTel 컨텍스트를 비동기 스트림에 안전하게 부착하고 GenAI semconv 속성으로 에이전트·LLM·도구 스팬을 기록 | [_instrumentation.py](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py) |
| `EvaluationGenerator` | 평가 케이스용 세션을 준비하고 내부 eval 플러그인을 얹은 Runner로 추론 결과(궤적)를 생성 | [evaluation_generator.py](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py) |

## 추출된 핵심 메커니즘

### [Ch.07] Runner에 Session/Memory/Artifact 서비스를 주입하고 이벤트 로그로 상태를 영속화
`Runner`는 `session_service`(필수), `memory_service`·`artifact_service`·`credential_service`(선택)를 별도 추상 클래스로 주입받습니다. 서버 모드에서는 `session_service_uri`로 memory/sqlite/postgresql/mysql/agentengine 백엔드를 선택합니다. 상태는 세션 이벤트 로그에 쌓이고, 라우팅 같은 판단은 되감기·중단이 반영된 `get_active_events` 뷰 위에서 이뤄집니다.

**동작 흐름:**
- `get_fast_api_app` → `create_memory_service_from_options` → `create_session_service_from_options` → `create_artifact_service_from_options`로 서비스 개별 생성
- `Runner.__init__(app|agent|node, session_service, memory_service, ...)`에서 정확히 하나의 실행 대상을 `App`으로 정규화
- `_session_for_routing`이 아직 저장되지 않은 사용자 FunctionResponse를 세션 복사본에 임시로 붙여, FunctionCall을 낸 에이전트로 라우팅
- `get_active_events`로 되감기(rewind)된 이벤트를 제외하고, 마지막 이벤트가 `is_abort_event`이면 라우팅 보정을 생략

**핵심 파라미터/상수:** `session_service_uri: 'memory://' | 'sqlite://' | 'postgresql://' | 'mysql://' | 'agentengine://' (None이면 에이전트별 로컬 SQLite)`, `plugin_close_timeout: float = 5.0`, `auto_create_session: bool = False`, `resumability_config: ResumabilityConfig | None`

**실제 구현 코드:**
- [runners.py (L228-L273)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L228-L273) — `Runner`: Runner가 보유한 서비스·플러그인·캐시·재개 설정 속성 정의
- [runners.py (L275-L311)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L275-L311) — `Runner.__init__`: app/agent/node 상호배타 입력과 서비스 주입 시그니처
- [runners.py (L145-L166)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L145-L166) — `_session_for_routing`: 활성 이벤트 뷰와 abort 검사 후 사용자 FunctionResponse를 임시로 포함해 라우팅
- [fast_api.py (L280-L307)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/cli/fast_api.py#L280-L307) — `get_fast_api_app`: Memory/Session/Artifact 서비스를 URI 옵션으로 각각 생성

- 📌 **개발자 직접 근거:** runners.py docstring: 'It manages the execution of an agent within a session, handling message processing, event generation, and interaction with various services like artifact storage, session management, and memory.' / runners.py `_session_for_routing` docstring: '_find_agent_to_run runs before new_message is appended to session.events, so a user FunctionResponse must be attached here to route back to the agent that issued the FunctionCall.' / fast_api.py docstring: session_service_uri 'Defaults to per-agent local SQLite storage if None.'
- 🧠 **AI 코드 추론:** 세션 객체를 직접 변경하지 않고 `model_copy`로 라우팅용 뷰를 만들어, 판단 단계와 영속화 단계를 분리했습니다. 덕분에 부분 실패 시 세션이 오염되지 않습니다. / memory_service를 선택값으로 둔 것은 장기 기억을 필수 경로에서 빼서 단기 세션만으로도 동작하게 하려는 의도로 보입니다. 대신 기억 추출·망각 정책은 서비스 구현체에 위임됩니다.

### [Ch.08] isolation_scope로 서브에이전트(태스크 에이전트)의 대화 뷰를 격리
코디네이터가 함수 호출로 태스크 에이전트에 위임하거나, 태스크 모드 LlmAgent가 워크플로 노드로 실행되면 해당 이벤트에 `isolation_scope`가 찍힙니다. 새 사용자 메시지는 아직 종료되지 않은 가장 최근 스코프로 보내져 그 태스크 에이전트의 뷰에만 들어갑니다. 스코프는 `finish_task`의 SUCCESS/ERROR 응답이 오거나 호출이 abort되면 닫힙니다.

**동작 흐름:**
- 이벤트에 `isolation_scope`가 하나도 없으면 즉시 None 반환(fast path)
- `get_active_events`로 활성 이벤트를 구한 뒤 `find_finished_scope_runs`로 종료된 (scope, invocation_id) 집합을 계산
- 역순으로 순회하며 compaction 이벤트를 건너뛰고, 종료되지 않은 첫 스코프를 반환
- `Runner._append_user_event`가 그 스코프로 사용자 메시지를 태깅
- `_stamp_event_branch_context`가 함수 응답 이벤트에 짝이 되는 FunctionCall의 `branch`와 `isolation_scope`를 상속

**핵심 파라미터/상수:** `FC 위임 스코프 = fc.id`, `워크플로 노드 스코프 = '<node_name>@<run_id>'`, `종료 조건: finish_task FunctionResponse (SUCCESS | ERROR) 또는 invocation abort`, `_UNCACHED_TRANSFER_APPS: 컨텍스트 캐시 없이 agent transfer가 실행되는 앱을 한 번만 경고`

**실제 구현 코드:**
- [runners.py (L90-L132)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L90-L132) — `_find_active_task_scope`: 두 종류의 태스크 스코프와 종료 규칙, 역순 탐색으로 활성 스코프 결정
- [runners.py (L213-L225)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L213-L225) — `_stamp_event_branch_context`: 응답 이벤트에 매칭 FunctionCall의 branch/isolation_scope 전파
- [runners.py (L206-L210)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L206-L210) — `_can_transfer_between_agents`: 에이전트 트리에 transfer 가능한 에이전트가 있는지 _agent_router에 위임해 판단

- 📌 **개발자 직접 근거:** runners.py `_find_active_task_scope` docstring: 'A FunctionResponse containing an 'error' key (tool validation failure) keeps the run active so the task agent can retry. Keying finished runs by (scope, invocation_id) lets a workflow task node open a fresh scoped run on a later invocation in the same session.' / runners.py 주석: 'get_active_events never adds events, so a history with no scoped event has no active task scope and both passes below can be skipped.'
- 🧠 **AI 코드 추론:** 격리를 별도 세션이 아닌 같은 세션 안의 이벤트 태그로 구현했습니다. 저장소는 하나로 유지하면서 에이전트별 뷰만 필터링하는 방식이고, 단일 로그의 감사 가능성과 컨텍스트 격리를 함께 얻습니다. / 종료 키를 (scope, invocation_id)로 둔 것은 같은 노드가 여러 턴에 걸쳐 재실행될 때 이전 종료 기록이 새 실행을 막지 않게 하려는 트레이드오프로 보입니다.

### [Ch.04] 스킬 지연 탐색·수명주기 상한과 MCP 출력 스키마 상한으로 도구 컨텍스트 예산 관리
`SkillToolset`은 스킬 카탈로그를 LAZY(`list_skills` 호출로 탐색) 또는 EAGER(시스템 지시문에 XML로 주입) 방식으로 노출합니다. 로드된 스킬은 PERSISTENT/BOUNDED/EPHEMERAL 수명주기로 관리되며, BOUNDED 스킬은 `max_active_skills`를 넘으면 LRU로 방출됩니다. MCP 도구는 출력 스키마가 16KB를 넘으면 `response_json_schema`를 보내지 않아 토큰 폭증을 막습니다.

**동작 흐름:**
- LAZY 모드: 모델이 `list_skills`/`search_skills` 호출 → `load_skill` → 활성 스킬명을 state 키 `_adk_activated_skill_{agent}`에 기록
- 수명주기 메타는 별도 키 `_adk_skill_meta_{agent}`에 저장(`activated_in` = invocation_id)
- `_is_expired`: EPHEMERAL 스킬은 다른 invocation이 조회하면 만료 처리(run_live에서는 만료 없음)
- BOUNDED 스킬이 상한을 넘으면 가장 오래 전에 로드된 BOUNDED 스킬을 방출하고 `_UNLOADED_SKILL_NOTICE`로 대체
- MCP: 직렬화한 outputSchema가 `_MAX_RESPONSE_JSON_SCHEMA_LENGTH`를 넘으면 드롭하고, 경고는 LRU(최대 1024개)로 중복 억제

**핵심 파라미터/상수:** `_DEFAULT_MAX_ACTIVE_SKILLS = 5`, `_DEFAULT_SCRIPT_TIMEOUT = 300`, `_MAX_SKILL_PAYLOAD_BYTES = 16 MB`, `_MAX_GENERATED_ARTIFACT_BYTES = 5 MiB, _MAX_GENERATED_ARTIFACTS_COUNT = 50`, `_MAX_RESPONSE_JSON_SCHEMA_LENGTH = 16 * 1024`, `_MAX_WARNED_OUTPUT_SCHEMA_DROPS = 1024`, `SkillLifecycleConfig.revalidate_skills = False (기본값)`

**실제 구현 코드:**
- [skill_toolset.py (L107-L156)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L107-L156) — `SkillLifecycleMode`: 활성 스킬 state 키와 PERSISTENT/BOUNDED/EPHEMERAL 정의
- [skill_toolset.py (L159-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L159-L231) — `SkillLifecycleConfig / _is_expired`: max_active_skills 검증, 메타 키 분리, invocation 기반 만료
- [skill_toolset.py (L234-L251)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L234-L251) — `SkillDiscoveryMode`: LAZY/EAGER 카탈로그 노출 트레이드오프
- [mcp_tool.py (L80-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_tool.py#L80-L93) — `_MAX_RESPONSE_JSON_SCHEMA_LENGTH`: MCP 출력 스키마 크기 상한과 경고 LRU

- 📌 **개발자 직접 근거:** mcp_tool.py 주석: 'Server-generated schemas reach about 70,000 characters and Gemini expands each $ref when tokenizing, so eighteen such tools exceeded its 1,048,576-token input limit.' / skill_toolset.py LAZY docstring: 'Costs a model turn before the first load_skill, and keeps the system instruction free of skill names. Preferable for a large or changing catalog.' / skill_toolset.py `revalidate_skills` 설명: 'Off by default: a registry lookup per active skill per turn, and re-stating one invalidates the prompt cache.' / skill_toolset.py `_skill_lifecycle_state_key` docstring: 'Deliberately not under the _adk_activated_skill_ prefix: consumers elsewhere scan for that prefix'
- 🧠 **AI 코드 추론:** 스킬 활성 상태를 세션 state에 두었기 때문에 프로세스 재시작이나 세션 재개 후에도 로드된 도구 집합이 복원됩니다. 이는 Progressive disclosure를 상태 관리와 결합한 설계입니다. / EPHEMERAL 만료 기준을 시간이 아닌 invocation_id로 잡아, 한 턴 안의 여러 모델 스텝이 같은 스킬을 쓸 수 있게 했습니다. 정확도와 토큰 회수 사이의 균형점입니다.

### [Ch.12] 비동기 제너레이터 경계에서 OTel 컨텍스트를 안전하게 붙였다 떼는 stream_in_scope 트레이싱
ADK 텔레메트리 스코프는 이벤트를 바깥으로 yield하는 async generator를 감쌉니다. yield를 가로질러 attach 토큰을 들고 있으면 detach가 다른 컨텍스트에서 실행되어 이후 스팬이 이미 끝난 스팬에 매달립니다. `stream_in_scope`는 각 `__anext__` 구간마다 attach/detach를 짝지어 이를 막습니다. 스팬 속성은 GenAI semconv(에이전트명, 도구명, 대화 ID 등)를 따르고, PII와 HTTP 바디 기록은 각각 별도 환경변수로 제어합니다.

**동작 흐름:**
- 스코프 생성 시 OTel 컨텍스트를 값으로 보관(attach하지 않음)
- `stream_in_scope._drive(step)`: attach(active_ctx) → await → 현재 컨텍스트를 active_ctx로 저장 → detach
- 소비자 쪽 예외는 `pending`에 담아 다음 drive에서 `athrow`로 내부 핸들러에 전달
- finally 블록에서 `closing.__aexit__`도 스코프 컨텍스트 안에서 실행해, 중첩 스코프 종료와 after_agent 콜백 스팬이 같은 트레이스에 남게 함
- `_recording_span`: 예외 발생 시 `record_exception`, `ERROR_TYPE` 설정, StatusCode.ERROR 기록 후 span.end()

**핵심 파라미터/상수:** `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS (PII 속성 기록 끄기)`, `ADK_CAPTURE_MCP_HTTP_BODIES (기본 off)`, `MCP_SESSION_ID = 'mcp.session.id'`, `_ADK_EXPERIMENTAL_MCP_HTTP_RESPONSE_END_EVENT = 'adk.experimental.mcp.http.client.response.end'`, `_SESSION_IDLE_TTL_SECONDS = 900.0, _SESSION_USE_PIN_WARN_SECONDS = 4 * TTL`

**실제 구현 코드:**
- [_instrumentation.py (L72-L111)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L72-L111) — `_using / _recording_span`: attach 없이 스팬을 값으로 전달하고 예외를 기록하는 컨텍스트 매니저
- [_instrumentation.py (L117-L189)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L117-L189) — `stream_in_scope`: drive 단위 attach/detach, 예외 전달, 스코프 내 종료 처리
- [tracing.py (L15-L22)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L15-L22) — `NOTE`: SDK가 다루지 않는 프레임워크 상위 구성요소에 트레이싱을 집중한다는 원칙
- [tracing.py (L121-L158)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L121-L158) — `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS`: PII와 MCP HTTP 바디 캡처 옵트인 상수
- [mcp_session_manager.py (L159-L184)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_session_manager.py#L159-L184) — `create_mcp_http_client`: httpx 계측 가능 시 MCP HTTP 클라이언트를 OTel로 계측

- 📌 **개발자 직접 근거:** _instrumentation.py `stream_in_scope` docstring: 'context_api.detach does not raise on that; it logs Failed to detach context and carries on, leaving the scope's span attached to the consumer's context for good, so everything traced there afterwards is parented to a span that has already ended.' / tracing.py NOTE: 'the information that is recorded by the Agent Development Kit should be focused on the higher-level constructs of the framework that are not observable by the SDK.' / tracing.py 주석: 'agreeing to record prompt content is not the same decision as agreeing to export raw HTTP payloads.' / mcp_session_manager.py 주석: 'Until an httpx2 instrumentor exists, 2.x goes untraced rather than broken.'
- 🧠 **AI 코드 추론:** attach 토큰을 들고 있지 않고 컨텍스트를 값으로 운반하는 방식은 asyncio 제너레이터 종료(finalizer) 경로까지 고려한 결정입니다. 트레이스 트리의 무결성을 성능보다 앞에 둔 것으로 보입니다. / 실험적 이벤트를 `adk.experimental.*` 네임스페이스로 격리해, 표준 semconv가 나오면 깨지는 변경 없이 교체할 여지를 남겼습니다.

### [Ch.11] 프로덕션과 동일한 Runner/App에 내부 eval 플러그인을 얹어 궤적을 생성·채점
`EvaluationGenerator`는 평가 대상 에이전트(서브에이전트도 가능)를 사용자 App 복사본에 내부 eval 플러그인과 함께 실행합니다. 이렇게 하면 컨텍스트 캐시나 재개 설정 같은 앱 전역 설정이 평가에도 그대로 적용됩니다. 평가 세션은 고정 session_id면 재사용하고, 아니면 초기 state와 이벤트를 `mark_restored`로 주입해 생성합니다. 채점 측에서는 최종 응답 매칭이나 루브릭 평가에 중간 텍스트를 포함할지 옵션으로 고를 수 있습니다.

**동작 흐름:**
- `_get_or_create_eval_session`: pinned session_id가 있으면 get_session으로 재사용, 없으면 create_session 후 initial_session.events를 깊은 복사·`mark_restored`하여 append
- `_build_eval_runner_kwargs`: app이 있으면 `app.model_copy(plugins + internal_eval_plugins, root_agent=대상)`, 없으면 `App.model_construct`로 래핑
- `_TURN_ENDING_FUNCTION_CALLS`(finish_task, transfer_to_agent, task_completed)로 실제 턴 종료를 판정해 궤적을 분할
- 추론 실패(InferenceStatus.FAILURE)는 not-evaluated 결과로 저장(PR #3805)
- `include_intermediate_responses_in_final`이 켜져 있으면 도구 호출 전 텍스트까지 judge 프롬프트에 포함(PR #5316, #5698)

**핵심 파라미터/상수:** `_TURN_ENDING_FUNCTION_CALLS = {'finish_task', 'transfer_to_agent', 'task_completed'}`, `_AUDIO_CHUNK_BYTES = 16000 (Live 평가)`, `기본 앱/사용자: ('EvaluationGenerator', 'test_user_id')`, `include_intermediate_responses_in_final: bool = False`

**실제 구현 코드:**
- [evaluation_generator.py (L86-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L86-L93) — `_TURN_ENDING_FUNCTION_CALLS`: 핸드오프·태스크 종료 함수 호출을 턴 종료로 간주
- [evaluation_generator.py (L151-L181)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L151-L181) — `_get_or_create_eval_session`: 평가 세션 재사용 또는 초기 상태·이벤트 복원
- [evaluation_generator.py (L190-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L190-L231) — `_build_eval_runner_kwargs`: App 복사본에 내부 eval 플러그인을 병합해 Runner 구성
- [fast_api.py (L252-L265)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/cli/fast_api.py#L252-L265) — `create_eval_managers`: 서버에 EvalSets/EvalSetResults 매니저를 내장

- 📌 **개발자 직접 근거:** evaluation_generator.py `_build_eval_runner_kwargs` docstring: 'the App's context_cache_config, resumability_config, and any other application-wide configuration participate in the eval run. The copy leaves the caller's App instance untouched' / evaluation_generator.py 주석: 'A pinned id may name a session the caller prepared, so reuse it instead of replacing it' / PR #5316: 'From the user's perspective this is one continuous response. But the rubric evaluator only judges step 3.'
- 🧠 **AI 코드 추론:** 평가를 별도 하니스가 아니라 플러그인 주입으로 구현해, 콜백·플러그인 체계가 관측과 평가의 공통 확장점이 되도록 했습니다. / transfer_to_agent를 턴 종료로 처리한 것은 멀티에이전트 핸드오프 궤적을 평가 단위로 정확히 끊기 위한 설계로 보입니다.
