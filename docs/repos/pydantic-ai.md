---
repo_id: "pydantic-ai"
title: "PydanticAI"
github: "pydantic/pydantic-ai"
commit_sha: "1aa830f3f517a4f94073db85ecaf8b6ff656dd9e"
chapters: ["05", "06", "12", "04"]
---

# PydanticAI 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [pydantic/pydantic-ai](https://github.com/pydantic/pydantic-ai)
- **분석 기준 커밋:** [`1aa830f3f517`](https://github.com/pydantic/pydantic-ai/tree/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e)

## 핵심 아키텍처 요약
PydanticAI는 그래프 기반 에이전트 루프로 동작합니다. 루프는 `UserPromptNode` → `ModelRequestNode` → `CallToolsNode` 순서로 노드를 실행하며, 모든 호출에 타입이 지정된 `RunContext`를 전달합니다. 횡단 관심사는 `AbstractCapability` 미들웨어 체인으로 분리되어 있습니다. 관측(`Instrumentation`), 도구 공급(`Toolset`), 도구 검증·실행 래핑(`wrap_tool_validate`/`wrap_tool_execute`) 등이 여기에 속하고, `CapabilityOrdering`으로 위상 정렬됩니다. 오류 복구는 예외 타입으로 구분합니다. `ModelRetry`는 모델에게 재시도를 요청하고 재시도 예산을 소모하며, `ToolFailed`는 종결 실패를 알리고 예산을 소모하지 않습니다. 실행 종료는 `UsageLimits`(기본 `request_limit=50`), 카테고리별 `AgentRetries`, `deadline`/`RunTimedOut`의 조합으로 보장합니다. 관측은 OpenTelemetry GenAI semconv를 따르는 span 트리와 baggage 전파로 구현됩니다. 콘텐츠 캡처는 fail-closed `ContentPolicy`로 제어하고, Temporal 같은 durable 실행 엔진에서도 replay-safe하게 트레이싱합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `ModelRetry / ToolFailed` | 도구·출력 검증기·훅에서 던지는 복구 신호 예외입니다. 재시도 요청과 종결 실패를 타입으로 구분합니다. | [exceptions.py](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py) |
| `RunContext` | deps, model, usage, usage_limits, deadline 등 실행 상태를 도구와 capability에 타입 안전하게 전달하는 컨텍스트입니다. | [_run_context.py](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_run_context.py) |
| `AbstractCapability / CapabilityOrdering` | wrap_tool_validate, wrap_tool_execute, wrap_model_request 등 훅을 가진 미들웨어 추상화입니다. outermost/innermost 및 wraps 제약으로 순서를 정합니다. | [abstract.py](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py) |
| `Instrumentation capability` | 에이전트 실행, 모델 요청, 도구 실행에 대한 OpenTelemetry/Logfire span을 생성하고 캐시 건강도 속성을 기록합니다. | [instrumentation.py](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py) |
| `_instrumentation (ContentPolicy 등)` | GenAI semconv 속성 상수, 토큰 히스토그램 경계, span별 콘텐츠 캡처 정책(fail-closed)을 관리합니다. | [_instrumentation.py](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py) |
| `AgentRetries` | tools와 output 카테고리별 재시도 예산을 지정하는 TypedDict입니다. | [abstract.py](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/agent/abstract.py) |
| `ReplaySafeSDKTracerProvider` | Temporal 워크플로 replay 중 중복 span 생성을 억제하면서 Logfire의 flush와 export 경로를 유지합니다. | [_replay_safe_tracer_provider.py](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/durable_exec/temporal/_replay_safe_tracer_provider.py) |

## 추출된 핵심 메커니즘

### [Ch.05] ModelRetry(재시도 요청)와 ToolFailed(종결 실패)를 예외 타입으로 분리
도구 함수, 인자 검증기, capability 훅은 실패를 두 가지 예외 중 하나로 보고합니다. `ModelRetry`는 재시도·교정 지시를 붙인 retry 프롬프트를 모델에 돌려보내고 도구의 retry 예산을 소모합니다. `ToolFailed`는 리소스 없음이나 확정적 업스트림 오류처럼 다시 호출해도 소용없는 실패를 실패 결과로만 전달합니다. 이때 재시도 지시를 붙이지 않고 예산도 소모하지 않습니다. 두 예외 모두 pydantic core schema로 직렬화되어 durable 실행 경계를 넘어 전달될 수 있습니다.

**동작 흐름:**
- 도구, args validator, 또는 `after_tool_execute` 같은 훅에서 예외 발생
- `ModelRetry(message)`인 경우: retry/correction 지시를 덧붙인 피드백을 모델에 전송 → 도구별 retry 예산 차감 → 예산 소진 시 `ToolRetriesExceeded`
- `ToolFailed(message)`인 경우: 실패한 tool result만 모델에 전달 → retry 예산 미소모 → 반복 실패는 run 수준 `UsageLimits`로 제한
- `__get_pydantic_core_schema__`가 kind `model-retry`/`tool-failed`로 (역)직렬화

**핵심 파라미터/상수:** `ModelRetry kind = 'model-retry'`, `ToolFailed kind = 'tool-failed'`, `ModelRetry._pydantic_ai_held_to: tuple[str, Authority] | None`

**실제 구현 코드:**
- [exceptions.py (L95-L138)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L95-L138) — `ModelRetry`: 재시도 요청 예외입니다. 도구, 출력 검증기, 훅에서 발생 가능하며 직렬화 스키마를 포함합니다.
- [exceptions.py (L141-L188)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L141-L188) — `ToolFailed`: 종결 실패 예외입니다. retry 예산을 소모하지 않으며 UsageLimits로 제한하도록 안내합니다.
- [exceptions.py (L36-L92)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L36-L92) — `__all__`: ModelRateLimitError, ModelTimeoutError, ModelServerError 등 인프라 오류와 ToolRetriesExceeded, OutputRetriesExceeded 등 논리 오류의 분류 체계입니다.

- 📌 **개발자 직접 근거:** exceptions.py ModelRetry docstring: 'For a terminal failure the model should see but not retry, raise ToolFailed instead.' / exceptions.py ToolFailed docstring: 'unlike ModelRetry it does not prepend retry/correction instructions and does not consume the tool's retry budget. Bound repeated failures with UsageLimits at the run level instead.'
- 🧠 **AI 코드 추론:** 인프라 오류(ModelHTTPError 계열)는 모델 계층 예외로, 도구 논리 실패는 ModelRetry/ToolFailed로 분리했습니다. 이로써 05-01의 '일시적 오류 vs 논리 실패' 구분을 타입 계층으로 해결합니다. / `__eq__`/`__hash__`를 message 기반으로 정의한 것은 replay나 테스트에서 예외 동일성 비교를 위한 것으로 보입니다.

### [Ch.06] UsageLimits 기본값 + 카테고리별 AgentRetries + deadline 상속으로 다층 종료 보장
모든 run은 UsageLimits를 강제합니다. 사용자가 지정하지 않아도 기본 `UsageLimits()`(request_limit=50)가 적용됩니다. 재시도는 `AgentRetries`의 tools/output 카테고리별로 따로 예산을 두며, per-tool 또는 per-toolset 값이 이를 덮어쓸 수 있습니다. `timeout=`은 `RunContext.deadline`으로 변환됩니다. 하위 run은 상위 deadline을 상속하고 더 앞당기기만 할 수 있으며, 초과 시 `RunTimedOut`이 발생합니다.

**동작 흐름:**
- Agent.run(usage_limits=?, timeout=?, retries=?) 호출
- usage_limits 미지정 시 기본 `UsageLimits()` 적용 → `RunContext.usage_limits`에 live 객체로 노출
- 도구 실패 시 `AgentRetries['tools']` 예산 차감, 출력 검증 실패 시 `AgentRetries['output']` 차감
- 한도 초과 시 `UsageLimitExceeded` 또는 `ToolRetriesExceeded`/`OutputRetriesExceeded` 발생
- deadline 경과 시 run 취소 → `RunTimedOut`; 중첩 run은 부모 deadline 상속

**핵심 파라미터/상수:** `UsageLimits() 기본 request_limit = 50`, `AgentRetries = {tools: int, output: int} (int 하나는 둘 다에 적용)`, `RunContext.deadline: datetime | None (UTC)`, `RequestLimitApproachingWarning`

**실제 구현 코드:**
- [_run_context.py (L297-L320)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_run_context.py#L297-L320) — `RunContext.usage_limits / deadline`: 기본 UsageLimits 강제(request_limit=50)와 deadline 상속 규칙을 설명합니다.
- [abstract.py (L121-L141)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/agent/abstract.py#L121-L141) — `AgentRetries`: tools/output 카테고리별 재시도 예산과 우선순위(per-tool > toolset > agent)를 정의합니다.
- [abstract.py (L226-L237)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/agent/abstract.py#L226-L237) — `AgentRunEvents.cancel`: 다른 태스크나 스레드에서도 안전한 idempotent 취소이며 RunCancelled로 표면화됩니다.

- 📌 **개발자 직접 근거:** _run_context.py: 'if no limits were passed, the run enforces the default UsageLimits() (e.g. request_limit=50)' / _run_context.py: 'so tools and capabilities can disclose or adapt to the run's budget (e.g. a budget-disclosure capability) without having to be configured with a duplicate copy' / _run_context.py deadline: 'its own timeout= can only make it earlier'
- 🧠 **AI 코드 추론:** 한도를 RunContext에 노출하는 설계는, 한도를 사후 차단기에서 에이전트가 인지 가능한 예산으로 바꾸려는 의도로 보입니다. / deadline을 단조 감소로만 허용해 서브에이전트가 부모의 시간 예산을 우회하지 못하게 했습니다.

### [Ch.12] Instrumentation capability + OTel baggage로 run/model/tool span을 하나의 트리로 연결
`Instrumentation`은 일반 capability로 구현되어 agent run, model request, tool execution span을 생성합니다. run 진입 시 agent 이름, run ID, conversation ID를 OTel baggage에 넣어 하위 span이 속성으로 복사하게 합니다. 중첩 run에서 대화 ID가 다르면 `pydantic_ai.root_conversation_id`로 최상위 대화를 연결합니다. GenAI semconv 속성, 토큰 히스토그램, 프로바이더 request-id, 프롬프트 캐시 건강도(hit_ratio, collapse 이벤트)도 함께 기록합니다.

**동작 흐름:**
- Agent(instrument=...) 또는 capabilities=[Instrumentation(...)] 등록
- run 시작 → `_agent_run_baggage`가 gen_ai.agent.name / gen_ai.agent.call.id / gen_ai.conversation.id baggage 설정
- model request span: gen_ai.system, gen_ai.request.model, 설정값(temperature 등) 기록, x-request-id/request-id 헤더를 `pydantic_ai.provider.request_id`로 기록
- tool span: bind_tool_call_span으로 도구 호출을 run span 하위에 연결
- 캐시 collapse가 'unexpected'일 때만 `pydantic_ai.cache.collapse` 이벤트 발행

**핵심 파라미터/상수:** `DEFAULT_INSTRUMENTATION_VERSION = 5`, `AGENT_NAME_BAGGAGE_KEY = 'gen_ai.agent.name'`, `RUN_ID_BAGGAGE_KEY = 'gen_ai.agent.call.id'`, `CONVERSATION_ID_BAGGAGE_KEY = 'gen_ai.conversation.id'`, `ROOT_CONVERSATION_ID_ATTRIBUTE = 'pydantic_ai.root_conversation_id'`, `TOKEN_HISTOGRAM_BOUNDARIES = (1, 4, 16, ..., 67108864)`, `_CACHE_COLLAPSE_EVENT_REASONS = {'unexpected'}`

**실제 구현 코드:**
- [instrumentation.py (L124-L132)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L124-L132) — `_agent_run_baggage`: run 메타데이터를 OTel baggage로 넣어 하위 span에 전파합니다.
- [instrumentation.py (L167-L196)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L167-L196) — `Instrumentation`: capability 형태의 계측과 캐시 건강도 속성 정의입니다. durable 엔진에서 safe_at_runtime=True입니다.
- [instrumentation.py (L116-L121)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L116-L121) — `_CACHE_COLLAPSE_EVENT_REASONS / _conversation_cache_marks`: 예상치 못한 캐시 붕괴만 이벤트로 발행하며, 마크는 run 간 프로세스 전역으로 유지합니다.
- [_instrumentation.py (L62-L112)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L62-L112) — `GenAI semconv 상수`: baggage 키, 모델 설정 속성, request-id 헤더, 토큰/TTFC 히스토그램 경계입니다.

- 📌 **개발자 직접 근거:** instrumentation.py Instrumentation docstring: 'Other capabilities can add attributes to these spans using the OpenTelemetry API' / instrumentation.py _agent_run_baggage docstring: 'so the model request and tool spans started inside the run can copy them as attributes' / instrumentation.py: '_conversation_cache_marks ... Process-wide, because the Instrumentation capability can't carry the marks across runs' / _instrumentation.py: TIME_TO_FIRST_CHUNK 버킷은 spec advisory이며 'users can override it by configuring a View'
- 🧠 **AI 코드 추론:** 계측을 별도 레이어가 아닌 capability로 만들었습니다. 그래서 다른 capability와 동일한 순서 제약과 durable 규칙을 적용받고, 사용자가 대체하거나 확장할 수 있습니다. / baggage를 쓰면 span 부모-자식 관계가 durable 엔진 activity 등으로 끊겨도 run 식별자로 재결합할 수 있습니다.

### [Ch.12] span 단위 fail-closed ContentPolicy와 Temporal replay-safe 트레이서
프롬프트와 콘텐츠 export 여부를 전역 설정이 아니라 요청 span에 태그된 `ContentPolicy`로 판단합니다. 정책의 span ID가 현재 span과 다르거나, 정책 span이 이미 끝났거나, trace가 다르면 콘텐츠를 내보내지 않습니다(fail closed). durable 실행에서는 `request_policy_scope`로 정책을 다른 컨텍스트에 재설치합니다. Temporal에서는 `ReplaySafeSDKTracerProvider`가 replay 중 span을 억제하면서 Logfire flush 경로를 유지합니다.

**동작 흐름:**
- open_model_request_span이 `include_content_ctx`에 ContentPolicy(span, include_content, tracer) 설정
- FallbackModel 등은 `span_include_content(span)`으로 조회 → span_id 일치와 include_content일 때만 True
- 내부 하위 span(decision model `decide`)은 `open_request_policy()` → is_recording()·trace_id 확인 후 같은 tracer 사용
- durable unit은 `request_policy_scope(policy)`로 정책 설치 후 plain set으로 복원
- Temporal: ReplaySafeSDKTracerProvider.get_tracer → replay-safe provider에 위임, span processor는 공유

**핵심 파라미터/상수:** `include_content_ctx: ContextVar[ContentPolicy | None] (default None)`, `ContentPolicy(span, include_content, tracer)`, `create_tracer_provider(..., shutdown_on_exit=False)`

**실제 구현 코드:**
- [_instrumentation.py (L122-L168)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L122-L168) — `ContentPolicy / span_include_content`: span ID 태그 기반 fail-closed 콘텐츠 캡처 판정입니다.
- [_instrumentation.py (L171-L218)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L171-L218) — `open_request_policy / current_model_request_span / request_policy_scope`: 하위 span과 durable unit에서 정책을 안전하게 조회하고 재설치합니다.
- [_replay_safe_tracer_provider.py (L10-L46)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/durable_exec/temporal/_replay_safe_tracer_provider.py#L10-L46) — `ReplaySafeSDKTracerProvider`: replay 중 span 억제와 Logfire force_flush 호환을 함께 보장합니다.

- 📌 **개발자 직접 근거:** _instrumentation.py ContentPolicy docstring: 'Naming the span means a reader can only honour a policy set for the span in front of it, and anything else fails closed.' / _instrumentation.py: 'Restoring it is a plain set rather than a reset (an interrupted streamed run finalizes the context manager in a different Context, where reset raises)' / _replay_safe_tracer_provider.py: 'installing Temporal's provider there directly would make logfire.force_flush() silently skip span export'
- 🧠 **AI 코드 추론:** 관측성의 기본값을 '보안상 안전한 쪽'으로 두었습니다. 즉 콘텐츠 누락은 허용하되, 유출은 허용하지 않는 트레이드오프를 택했습니다. / tracer를 정책에 함께 실어 비전역 TracerProvider 사용 시에도 하위 span이 같은 트리에 묶이도록 했습니다.

### [Ch.04] defer_loading 기반 Tool Search와 wrap_tool_validate 미들웨어로 도구 선택·검증 제어
도구가 많을 때는 `defer_loading=True`로 표시한 도구를 초기 컨텍스트에서 제외합니다. 이후 키워드 검색으로 발견해 노출하며, Anthropic과 OpenAI Responses에서는 네이티브 tool search를 쓰고 그 외 프로바이더에서는 자동 주입된 `search_tools` 함수 도구로 대체합니다. `tool_choice` 설정으로 auto/required/none/특정 도구 목록을 프로바이더 공통으로 강제할 수 있습니다. 인자 검증과 실행은 capability의 `wrap_tool_validate`(raw args → validated args)와 `wrap_tool_execute` 체인으로 가로채어 교정하거나 차단할 수 있습니다.

**동작 흐름:**
- Tool(defer_loading=True) 등록 → ToolSearch capability 자동 주입
- 네이티브 지원 모델: wire에 defer_loading 전송 / 미지원: `search_tools` 로컬 도구 노출
- 검색 결과로 발견된 도구명 파싱(parse_discovered_tools) → 다음 요청의 tool defs에 추가
- 모델 도구 호출 → RawToolArgs(str | dict) → wrap_tool_validate 체인 → ValidatedToolArgs → wrap_tool_execute 체인
- 검증 실패 시 ModelRetry 경로로 교정 피드백 전송

**핵심 파라미터/상수:** `defer_loading=True`, `ToolSearch(strategy=callable | 'bm25' | 'regex')`, `tool_choice: 'auto' | 'required' | 'none' | list[str]`, `RawToolArgs = str | dict[str, Any]`, `ValidatedToolArgs = dict[str, Any]`

**실제 구현 코드:**
- [abstract.py (L117-L127)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L117-L127) — `RawToolArgs / WrapToolValidateHandler / WrapToolExecuteHandler`: 도구 인자 검증 전후와 실행을 래핑하는 미들웨어 핸들러 타입입니다.
- [abstract.py (L191-L233)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L191-L233) — `CapabilityOrdering`: outermost/innermost, wraps/wrapped_by, requires 제약으로 미들웨어 순서를 위상 정렬합니다.
- [_session.py (L136-L139)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/realtime/_session.py#L136-L139) — `ToolManager / gate_catalogs / parse_discovered_tools`: 실시간 세션에서도 동일한 ToolManager, 정의 게이트, tool search 발견 파싱을 재사용합니다.
- [toolset.py (L9-L20)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/toolset.py#L9-L20) — `Toolset`: 툴셋을 capability로 공급하는 최소 래퍼입니다.

- 📌 **개발자 직접 근거:** PR #5143: 'agents with large toolsets can mark tools as defer_loading=True to keep them out of the model's initial context until they're discovered by keyword' / PR #5143 코멘트(Wh1isper): local fallback은 'each discovery can change the tool-definition prefix ... invalidates the prompt cache' / PR #3611: 'this only affects function tools ..., not output tools (used internally for structured output)' / abstract.py CapabilityOrdering docstring: 'the first capability in the list is the outermost layer, wrapping all others'
- 🧠 **AI 코드 추론:** 도구 선택 문제를 프로바이더 기능 위에 얇은 추상화를 얹는 방식으로 풀었습니다. 그 결과 네이티브 기능이 있으면 쓰고 없으면 동일 의미의 로컬 구현으로 대체합니다. / 검증 단계를 raw와 validated로 타입 분리한 것은, 깨진 JSON 문자열도 훅에서 수선할 수 있게 하려는 ACI 설계로 보입니다.
