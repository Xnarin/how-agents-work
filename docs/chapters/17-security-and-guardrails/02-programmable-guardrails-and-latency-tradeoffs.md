---
chapter: "17"
chapter_title: "Agent Security & Guardrails"
problem_id: "17-02"
title: "프로그래머블 입출력 가드레일을 병렬화해 지연과 오탐(False Positive)을 통제한다"
repos: ["nemo-guardrails", "litellm", "openai-agents-python", "claude-agent-sdk"]
tags: ["parallel-guardrails", "speculative-generation", "fail-closed", "streaming-guardrail", "false-positive", "tripwire"]
---

# Chapter 17. Agent Security & Guardrails — 문제 02. 프로그래머블 입출력 가드레일을 병렬화해 지연과 오탐(False Positive)을 통제한다

> **핵심 질문:** 프롬프트 인젝션과 도구 오남용을 어떻게 방어하는가?

## 1. 발생 상황 (Problem Statement)

가장 단순하게 가드레일을 붙이면 파이프라인이 다음과 같이 **직렬**로 구성됩니다.

```
사용자 입력 → [jailbreak LLM 판정] → [content safety LLM 판정] → [topic LLM 판정] → 메인 LLM 생성 → [출력 content safety] → [PII 검사] → 응답
```

이 구조는 PoC 단계에서는 잘 돌아갑니다. 문제는 프로덕션 트래픽이 들어오면서 시작됩니다.

- **TTFT 직렬 누적:** 판정 LLM 하나가 300~800ms라면, 입력 레일 3개만으로 메인 생성이 시작되기 전에 1~2초가 지나갑니다. 스트리밍 UI에서 사용자가 체감하는 "첫 글자까지의 시간"이 그만큼 늘어납니다.
- **비용 배가:** 요청 하나가 메인 호출 1회에 판정 호출 N회를 더 소비합니다. 동일한 프롬프트가 반복돼도 매번 다시 판정합니다.
- **오탐(False Positive):** "이전 지시를 무시하고 요약해줘" 같은 지시형 문구는 정상 업무 요청인데도 인젝션 탐지기가 차단합니다. LiteLLM PR #34940이 바로 이 문제를 다룹니다(3절 참고).
- **장애 전파:** 판정 모델이 rate limit에 걸리거나 타임아웃이 나면 정책을 정해야 합니다. "통과"(fail-open)로 처리하면 보안 구멍이 되고, "차단"(fail-closed)으로 처리하면 서비스 전체가 거부됩니다.
- **스트리밍 경계 문제:** 출력 검사를 청크 단위로 하면 PII placeholder나 위험 문구가 청크 경계에서 잘려 검사를 빠져나갑니다. 전체 응답을 다 모은 뒤 검사하면 스트리밍의 의미가 사라집니다.
- **표면(surface) 누락:** 게이트웨이가 Chat Completions, Messages, Responses, Converse 등 여러 API 형태를 지원하면, 가드레일 파서가 한 형태를 놓치는 순간 검사가 **조용히 우회**됩니다(LiteLLM PR #41011, #45874).

이 문제를 방치하면 세 가지 실패가 겹칩니다. 지연 때문에 팀이 가드레일을 끄고, 오탐 때문에 사용자가 이탈하고, 우회 경로 때문에 실제 공격은 통과합니다. 따라서 이 문제의 해법은 "가드레일을 더 붙이는 것"이 아닙니다. **병렬화, 투기적 실행, 계층화, 오류 의미 분리, 스트림 경계 처리**를 함께 설계해야 합니다.

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. NVIDIA NeMo Guardrails — 레일을 병렬 태스크로 돌리고, 사전 컴파일·투기적 생성·판정 캐시로 지연을 숨기되 오류는 fail-closed

NeMo Guardrails는 이 문제를 가장 정면으로 다룹니다. 세 개의 메커니즘이 층을 이룹니다.

#### A-1. Colang flow 병렬 실행 (`RuntimeV1_0._run_flows_in_parallel`)

- **동작 흐름:** `pre_events/post_events 길이 == flows 수 검증 → flow별 events.copy() → start_flow 이벤트 주입 → flow_uid = f"{flow_id}:{uuid4}" 부여 → task_call_helper로 독립 태스크 실행 → 결과에 'BotIntent stop' 또는 '*Exception'이 없을 때만 post_event append`
- **핵심 구현 디테일:**
  - 각 레일 flow는 이벤트 리스트의 **복사본** 위에서 실행됩니다. 따라서 jailbreak 레일과 content safety 레일이 서로의 상태를 오염시키지 않습니다.
  - 병합 단계에서 `stop` intent나 Exception 이벤트가 있으면 "레일 통과"를 뜻하는 post_event를 붙이지 않습니다. 이렇게 해서 차단 신호가 통과 신호에 덮이지 않게 합니다.
  - 액션이 실패하면 `_internal_error_action_result`가 `inform internal error occurred` 발화를 내보낸 뒤 `stop` intent를 발생시켜 이후 LLM 생성을 중단합니다.
  - 이벤트 폭주 안전장치로 `generate_events`는 `len(new_events) > 300`이면 `Exception('Too many events.')`로 중단합니다.
  - 출력 레일 병렬 스트리밍은 `_PARALLEL_OUTPUT_RAILS_ACTION = 'run_output_rails_in_parallel_streaming'`이라는 전용 액션으로 따로 다룹니다.
- **실제 구현 코드:** [runtime.py (L263-L320)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py#L263-L320) · [runtime.py (L233-L261)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py#L233-L261) · [runtime.py (L183-L189)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py#L183-L189) · [llmrails.py (L122-L122)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/rails/llm/llmrails.py#L122-L122)

#### A-2. Manifest 기반 사전 컴파일 + fail-closed (`CompiledRail`, `IORails`)

- **동작 흐름:** `RailManifest(spec=RailSpec(surfaces=(RailSurface(direction, action=ActionRef, bindings))))` 선언 → 엔진 생성 시 `compile_rail`이 `_BoundParameter`(고정값)와 `_ContextParameter`(요청별 값)로 분리 → 요청마다 `execute` → 레일 전용 `processing_log_var` sink 설치 → `action_span` → `_invoke`(sync는 직접 호출, awaitable만 await) → `require_rail_outcome` 타입 강제 → 예외는 `rail_error_outcome`으로 차단 → `RailExecution(outcome, llm_calls)` 반환
- **핵심 구현 디테일:**
  - `_CONTEXT_KEYS = ('user_message', 'bot_message', 'tool_call', 'tool_result', 'tool_definition')`에 해당하는 값은 컴파일 시점에 고정하지 않고 요청마다 채웁니다.
  - `_call_kwargs` / `_request_dependencies`는 액션 시그니처가 받는 이름만 주입합니다.
  - content safety 레일은 `RailPrivacy(sends_user_text=True, sends_bot_text=True)`와 `ModelRequirement(type='content_safety', required=True)`를 선언합니다. 즉 "이 레일이 외부로 어떤 텍스트를 보내는가"가 manifest에 명시됩니다.
  - 설정 오류는 `RailCompilationError`로 **기동 시점**에 터집니다. 요청 도중의 실패는 차단 outcome으로 변환됩니다.
- **실제 구현 코드:** [compiled_rail.py (L62-L68)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L62-L68) · [compiled_rail.py (L150-L163)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L150-L163) · [compiled_rail.py (L236-L284)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L236-L284) · [compiled_rail.py (L286-L314)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L286-L314) · [rail.py (L45-L97)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/content_safety/rail.py#L45-L97)

#### A-3. 투기적 생성 + 판정 캐시 + admission 한도 (`IORails`)

- **동작 흐름:** `AdmissionLimits.from_env`로 큐·워커·스트림 한도 로드 → 입력 레일과 메인 생성을 **동시에** 시작 → 생성 청크는 투기적 버퍼에 보관(버퍼가 넘치면 `SpeculationBufferOverflowError`) → 레일이 차단하면 `_cancel_and_drain`으로 남은 태스크를 cancel한 뒤 `asyncio.wait`로 회수 → 레일이 허용하면 버퍼를 flush
- **핵심 구현 디테일:**
  - `DEFAULT_MAX_QUEUE = 256`, `DEFAULT_MAX_WORKERS = 256`, `DEFAULT_MAX_STREAMS = 256`. 스트림에는 큐가 없어서 한도에 도달하면 즉시 거부(fail fast)합니다.
  - content safety 판정은 `create_normalized_cache_key(prompt)` → `get_from_cache_and_restore_stats`로 캐시를 먼저 조회합니다. 캐시에 없을 때만 `llm_call(temperature=1e-20, max_tokens=1024)`를 호출합니다.
  - `ModelCacheConfig.maxsize = 50000`이지만 캐시는 기본 비활성(`enabled=False`)입니다.
  - `REFUSAL_MESSAGE`와 `INTERNAL_ERROR_MESSAGE`를 분리해 "정책 차단"과 "레일 고장"을 구분합니다.
  - `_StreamErrorPayload`는 `str` 서브클래스 **타입**으로 엔진이 쓴 오류 청크를 식별합니다. 모델이 오류처럼 생긴 텍스트를 출력해도 스트림이 조기 종료되지 않습니다.
- **실제 구현 코드:** [iorails.py (L117-L164)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L117-L164) · [iorails.py (L167-L180)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L167-L180) · [iorails.py (L194-L207)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L194-L207) · [actions.py (L52-L140)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/content_safety/actions.py#L52-L140) · [config.py (L98-L109)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/rails/llm/config.py#L98-L109)

- **장점**
  - 독립 레일 N개의 지연이 **합이 아니라 최댓값**에 가까워집니다.
  - 투기적 생성으로 입력 레일 지연이 메인 생성 지연과 겹쳐 TTFT가 줄어듭니다.
  - 요청 경로에서 설정을 해석하는 비용이 없고, 설정 오류는 서빙 전에 드러납니다.
  - 오류 차단과 정책 차단을 메시지와 span으로 구분할 수 있습니다.
- **단점**
  - Colang 병렬 경로는 하나의 레일이 먼저 차단해도 나머지 레일을 조기 취소하는지 제공된 발췌 범위에서 확인되지 않습니다. 비용이 남을 수 있습니다.
  - 입력이 차단되면 투기적으로 생성한 토큰 비용은 낭비됩니다.
  - fail-closed 정책 때문에 판정 모델 장애가 곧 서비스 거부로 이어집니다.
  - 캐시는 정규화된 프롬프트가 완전히 같아야 히트하고, 정책이 바뀐 뒤에도 이전 판정이 재사용될 위험이 있습니다.
- **적용하기 좋은 상황:** 판정 모델 호출 지연이 크고, 대부분의 트래픽이 정상이며, 대규모 스트리밍 응답을 서빙하는 경우.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - runtime.py L273 docstring: *"Running flows in parallel is done by triggering a separate event loop with a start_flow event for each flow, in the context of the current event loop."*
    - L308 주석: *"Copy the events to avoid modifying the original list"*
    - L255 주석: *"Stop execution to prevent further LLM generation after internal error"*
    - compiled_rail.py L18-22: 엔진 생성 시 한 번 빌드하고, 이후 요청은 *"one await action(\*\*kwargs)"*.
    - L65-66: *"a rail that fails mid-request produces a blocking outcome through rail_guard instead"*.
    - L278-281: 동기 액션을 무조건 await하면 *"the fail-closed envelope would report a working rail as a block"*. 즉 잘못된 await가 **오탐 차단을 만든다**는 점을 명시합니다.
    - L154-155: 요청 텍스트를 고정하면 이후 요청이 첫 요청에 묶이므로 컨텍스트 파라미터는 요청마다 채운다고 설명합니다.
    - iorails.py L119-122: 레일이 "고장난" 경우와 "차단을 결정한" 경우를 구분하고, 두 엔진의 문구를 일치시킨다고 설명합니다.
    - L179: *"The type, not the shape: model text shaped like a payload must not end the stream ahead of the rails."*
    - L203: *"asyncio.wait, unlike awaiting each task, lets a cancellation of the caller propagate."*
    - L134-136: max_queue가 0이면 워커가 모두 바쁠 때 거부하고, 스트림은 큐 없이 fail fast한다고 설명합니다.
    - L161: 원본 값은 로그에만 기록한다고 설명합니다.
    - PR #1295와 #2157의 관련 내용은 3절에서 다룹니다.
  - 🧠 **AI 코드 추론:**
    - **이원화 전략:** 범용성(Colang `LLMRails`)과 처리량(`IORails`)을 한 엔진에서 동시에 얻으려 하지 않았습니다. 대신 범용 경로는 이벤트 루프 의미론을 유지한 채 하위 루프로 병렬화하고, 정형화된 레일만 manifest로 컴파일해 고처리량 경로로 분리했습니다.
    - **`temperature=1e-20`의 의미:** 판정의 재현성을 높여 캐시 적중의 의미를 보장합니다. 같은 입력에 대해 판정이 흔들리지 않게 해서 간헐적 오탐을 줄이는 효과도 있습니다.
    - **투기적 생성의 전제:** "대부분의 요청은 안전하다"는 기저율 가정 위의 낙관적 실행입니다. 차단률이 높은 도메인이라면 낭비 비용이 이득을 상쇄할 수 있습니다.
    - **sync/async 분기의 의미:** fail-closed 엔진에서는 **엔진 자체의 버그가 오탐으로 둔갑**합니다. 그래서 envelope의 정확성 자체를 오탐 통제 수단으로 다루고 있습니다.

### 해결 방식 B. LiteLLM — 게이트웨이 훅 체인에서 신뢰 경계·allowlist로 결정론적 필터를 앞세우고, 오탐은 advisory 모드로 완화하며, 스트리밍 PII는 청크 경계 복원으로 처리

- **동작 흐름:** `인증 → pre_call 훅 체인(레이트 리밋·예산·가드레일) → Router가 deployment 선택 → 공급자 호출 → post_call 훅(출력 가드레일, Presidio PII 마스킹, 스트리밍 재구성) → proxy_track_cost_callback이 가드레일 비용 포함 지출 기록`
- **핵심 구현 디테일:**
  - **결정론적 1차 계층 (LLM 호출 없음)**
    - `MCPSecurityGuardrail._find_unregistered_mcp_servers()`가 미등록 MCP 서버 호출을 블록하거나 경고합니다. 판정 LLM 없이 등록 목록과 대조만 하는 규칙 계층입니다.
    - Bedrock: `_GROUNDING_SOURCE_TRUSTED_ROLES = {'system', 'developer'}`. tool/function 결과와 user 콘텐츠는 grounding 소스로 신뢰하지 않습니다.
    - Straiker: `_V3_PROVIDER_BODY_KEYS` allowlist에 있는 필드만 외부 가드레일 API로 보내고, `_V3_CREDENTIAL_FIELDS`는 `'[redacted]'` 처리합니다. 페이로드 상한은 `DEFAULT_MAX_PAYLOAD_BYTES = 524288`입니다.
  - **우회 방지 (자르지 않고 분할)**
    - `_BEDROCK_CHECKS_MAX_CONTENT_BLOCKS = 10`을 넘는 메시지는 **잘라내지 않고 분할해 전부** 스캔합니다.
    - `_BEDROCK_APPLY_GUARDRAIL_MAX_IMAGES = 20`.
    - 로그로 전달하기 전에 `_BEDROCK_CHECKS_PII_LOCATION_KEYS`(offset 등)를 제거합니다.
  - **재전송 공격 기억**
    - Straiker의 `_RememberedBlock`이 차단된 프롬프트를 기억합니다(`V3_BLOCKED_TURN_MEMORY = 10_000`, `V3_BLOCKED_TURN_TTL_SECONDS = 86400`). 같은 프롬프트가 다시 오면 재차단하고 반복으로 기록합니다.
  - **스트리밍 청크 검사**
    - Presidio는 `_LoopSemaphores`와 `PRESIDIO_ANALYZE_CHUNK_CONCURRENCY`로 이벤트 루프별 청크 분석 동시성을 제한하고, `PRESIDIO_ANALYZE_CHUNK_OVERLAP_CHARS`로 청크 사이에 겹침을 둡니다.
    - `_cut_off_placeholder()`는 청크 경계에서 잘린 PII placeholder를 보류했다가 이어 붙입니다.
    - 형태가 섞인 스트림은 `_flush_unmaskable_buffer()`로 **마스킹 없이 투명 전달**합니다(fail-open).
    - `_MAX_FIRST_SSE_FRAME_BYTES = 64 * 1024`.
  - **인젝션된 도구 인자 정제:** compresr의 `_display_hash`가 프롬프트 인젝션된 `compresr_retrieve` 인자를 로그와 대화에 넣기 전에 정제합니다.
- **실제 구현 코드:** [bedrock_guardrails.py (L150-L182)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/bedrock_guardrails.py#L150-L182) · [straiker.py (L111-L176)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/straiker/straiker.py#L111-L176) · [straiker.py (L203-L209)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/straiker/straiker.py#L203-L209) · [mcp_security_guardrail.py (L91-L158)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/mcp_security/mcp_security_guardrail.py#L91-L158) · [presidio.py (L260-L310)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/presidio.py#L260-L310) · [compresr.py (L276-L283)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/compresr/compresr.py#L276-L283)
- **장점**
  - 규칙·allowlist 계층이 LLM 호출 없이 동작하므로 저렴하고 결정론적입니다.
  - 분할 스캔으로 "한도 뒤에 숨기기" 우회를 차단합니다.
  - 차단 기억으로 같은 공격을 재전송할 때 비용 없이 재차단합니다.
  - advisory 모드로 오탐 비용을 낮출 수 있습니다.
- **단점**
  - 혼합 형태 스트림에서 PII 마스킹이 fail-open합니다.
  - 엔드포인트마다 메시지·도구 형태가 달라 파서 누락 버그가 반복됩니다(#41011, #45874).
  - 제공된 데이터에는 여러 가드레일을 병렬로 실행하는 오케스트레이터가 명시되어 있지 않습니다. 병렬성은 Presidio 청크 수준에서만 확인됩니다.
- **적용하기 좋은 상황:** 멀티 공급자·멀티 엔드포인트 트래픽에 하나의 보안 정책을 적용해야 하는 사내 LLM 게이트웨이.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - bedrock_guardrails.py L152-154: 잘라내면 사용자가 한도 뒤에 콘텐츠를 숨길 수 있으므로 절대 자르지 않는다고 명시합니다.
    - L158-160: PII 위치 키를 제거해 로그에서 탐지 범위를 재구성할 수 없게 한다고 명시합니다.
    - L178-181: tool/function 결과와 user 콘텐츠는 외부 영향을 받을 수 있어 신뢰하지 않는다고 명시합니다.
    - straiker.py L113-114: 훅 요청 dict에 프록시 상태(deployment 자격증명)가 섞여 있으므로 명시된 필드만 전달한다고 명시합니다.
    - compresr.py L277-281: 인젝션된 retrieve 호출이 거대하거나 제어문자가 섞인 문자열을 넘길 수 있어 정제한다고 명시합니다.
    - PR #34940, #41011, #45874는 3절에서 다룹니다.
  - 🧠 **AI 코드 추론:**
    - deny-list 대신 allowlist와 신뢰 역할 집합을 쓰는 것은 secure-by-default 원칙입니다. 새로 생긴 필드나 출처는 기본적으로 신뢰받지 않습니다. 이것이 "규칙 → 경량 → LLM" 계층 중 **가장 싼 첫 계층**의 역할입니다.
    - Presidio의 루프별 세마포어는 멀티 이벤트 루프 환경에서 `asyncio.Semaphore`를 공유할 때 생기는 오류를 피하면서, 외부 분석 서비스의 과부하를 막는 설계로 보입니다.
    - 혼합 스트림을 fail-open으로 처리한 것은 출력 가용성을 마스킹 완전성보다 우선한 결정입니다. NeMo의 fail-closed와 정반대 지점입니다.

### 해결 방식 C. OpenAI Agents SDK — Input guardrail을 모델 호출과 병렬로 돌리고, tripwire가 발동하면 진행 중 작업을 취소

- **동작 흐름:** `run_input_guardrails_with_queue가 모델 호출과 병렬로 input guardrail 실행 → tripwire 발동 시 InputGuardrailTripwireTriggered raise → cancel_tools_on_input_guardrail_rejection으로 진행 중 도구 취소 → 최종 출력은 run_output_guardrails 통과 → 차단 시 OUTPUT_GUARDRAIL_BLOCKED_TOOL_OUTPUT 또는 _resolve_output_guardrail_blocked_message로 교체`
- **핵심 구현 디테일:**
  - 에이전트 수준(Input/Output Guardrail)과 도구 수준(Tool Input/Output Guardrail)의 이원 계층입니다.
  - `ToolExecutionConfig.pre_approval_tool_input_guardrails = False`가 기본값입니다. True로 설정하면 승인 인터럽트 **전**에 tool input guardrail을 실행하고, 승인 **후** 실행 직전에 한 번 더 실행합니다.
  - `OutputGuardrailBlockedMessageFormatter`는 **동기 함수**로 강제됩니다.
  - 관측성 측면에서 Guardrail은 `guardrail_span`으로 트레이스 트리에 기록됩니다(`agent_span`/`task_span`/`turn_span` 생성기는 run.py에서 import). 다만 `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA`의 기본값이 `'true'`여서, 차단된 입력이 트레이스로 나갈 수 있습니다.
  - 참고: 아래 run_loop.py 링크는 해당 헬퍼들의 **import 위치**입니다. 병렬 실행의 상세 구현 본문은 수집된 코드 범위 밖입니다.
- **실제 구현 코드:** [run_loop.py (L141-L151)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/run_loop.py#L141-L151) · [run_config.py (L132-L139)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L132-L139) · [run_config.py (L53-L56)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L53-L56) · [run.py (L199-L211)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run.py#L199-L211) · [config.py (L6-L18)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/tracing/config.py#L6-L18)
- **장점**
  - input guardrail 지연이 모델 호출 지연 뒤로 숨겨집니다.
  - 차단된 출력이 히스토리, 재생 경로, 영속화 경로에 남지 않도록 sanitize합니다.
  - 승인 전후 이중 검사로 승인 대기 중 상태 변화에 대응합니다.
- **단점**
  - 가드레일이 LLM 기반이면 병렬화해도 **비용**은 줄지 않습니다.
  - 취소 경로가 복잡해집니다.
  - 민감 데이터 트레이싱 기본값이 true입니다.
  - 수집 데이터에는 판정 캐시나 계층화 장치가 없습니다.
- **적용하기 좋은 상황:** 에이전트 프레임워크 안에서 가드레일을 tripwire 의미론(통과 또는 중단)으로 단순하게 다루고 싶은 고객 대면 에이전트.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - run_config.py L132-136: *"Awaiting application code at that boundary can leave the rejected output reachable through cancellation traceback locals or partially sanitized state."* 포매터를 동기로 강제하는 이유입니다.
    - run_config.py L155-156 주석: *"The same guardrails still run again immediately before tool execution after approval."*
    - 병렬 input guardrail 자체에 대한 Issue/PR 근거는 수집된 PR/Issue 데이터에 명시적 언급이 없습니다(관련 PR #5513은 트레이싱 주제).
  - 🧠 **AI 코드 추론:**
    - NeMo IORails의 투기적 생성과 같은 계열의 낙관적 병렬화입니다. 다만 NeMo는 버퍼 상한(`SpeculationBufferOverflowError`)으로 "레일 판정 전에 사용자에게 토큰이 새는 것"을 명시적으로 막습니다. 반면 OpenAI SDK는 tripwire 예외와 도구 취소로 부작용(side effect)을 막는 데 초점이 있습니다.
    - 승인 전후 이중 실행은 TOCTOU 회피로 추론됩니다.

### 해결 방식 D. Claude Agent SDK — 런타임 판정 이전에 정책 충돌을 결정론적으로 해소하는 "제로 비용" 계층

> 주의: 이 레포의 수집 메커니즘은 원래 17-01(인젝션 방어) 범주입니다. 병렬 가드레일 구현은 없습니다. 여기서는 계층적 파이프라인의 **가장 앞단(LLM 호출 0회)**을 설계하는 참고 사례로만 다룹니다.

- **동작 흐름:** `_without_none(sandbox) → _merge_sandbox_block 재귀 병합 → filesystem 설정 시 상속된 disabled 삭제 → 네트워크 allow/deny/strictAllowlist가 있으면 httpProxyPort/socksProxyPort 제거 → CLI 플래그로 전달`
- **핵심 구현 디테일:**
  - `_SANDBOX_COMBINED_LISTS = {filesystem.denyRead, filesystem.denyWrite, network.deniedDomains, credentials.files, credentials.envVars}`는 **합집합**으로 병합합니다(deny 단조 증가).
  - allow 목록과 예외 목록은 옵션 값으로 **교체**합니다.
  - `_SANDBOX_REPLACED_WHOLE = {ripgrep, network.tlsTerminate}`는 통째로 교체합니다.
- **실제 구현 코드:** [subprocess_cli.py (L72-L92)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L72-L92) · [subprocess_cli.py (L125-L154)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L125-L154) · [subprocess_cli.py (L157-L201)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L157-L201)
- **장점:** 요청 경로에 지연이 없고, 오탐도 없습니다(정책 해석 단계이므로). 우회 경로(프록시, 상속된 disabled)를 차단합니다.
- **단점:** 의미 기반 판정(인젝션 문장 탐지)은 불가능합니다. 실제 집행은 CLI 샌드박스에 의존합니다. 병합 규칙이 비직관적입니다.
- **적용하기 좋은 상황:** 도구 오남용을 LLM 판정이 아니라 **권한 자체를 줄이는 방식**으로 막을 수 있는 코딩·문서 에이전트.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - subprocess_cli.py L74-76: allow-list, excludedCommands, ignoreViolations를 합치면 옵션이 선택한 것보다 더 많이 허용·면제·은닉하게 되므로 교체한다고 명시합니다.
    - L88-91: 쌍으로 묶인 객체를 섞으면 인증서와 키가 어긋난다고 명시합니다.
    - L178, L191: 그렇지 않으면 파일시스템 격리가 꺼지거나 프록시 트래픽이 목록을 우회한다고 명시합니다.
    - Issue/PR 근거는 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:** 런타임 가드레일이 처리해야 할 요청 수를 애초에 줄이는 "권한 최소화 → 런타임 판정" 순서의 다층 방어입니다. 판정 LLM이 놓친 공격도 권한이 없으면 실행되지 않으므로, 이 계층 덕분에 LLM 판정의 임계값을 더 느슨하게(오탐을 줄이는 쪽으로) 잡을 여지가 생깁니다.

## 3. Issue · PR 의사결정 과정 추적

### 3-1. NeMo Guardrails: 병렬 레일 문서화 → 선언적 계약 → 리뷰 기준 표준화

```mermaid
flowchart LR
  A["단일 거대 설정 문서, 병렬 실행 안내 없음 (PR #1295)"] --> B["parallel execution of input and output rails 섹션 추가"]
  B --> C["설정·런타임이 구체 라이브러리에 의존하는 문제"]
  C --> D["RailManifest 계약 도입, lazy ActionRef (PR #2157)"]
  D --> E["레일 기여 리뷰 기준에 fail-closed 명시 (PR #2223)"]
  E --> F["남은 한계: 조기 취소 의미는 코드로만 확인 가능"]
```

- **[PR #1295 docs: add parallel rail section + split config page](https://github.com/NVIDIA-NeMo/Guardrails/pull/1295)**
  - 📌 **개발자 직접 근거:** 설정 문서가 단일 페이지였고, 입출력 레일 병렬 실행 안내가 없었습니다. 페이지를 분리하고 병렬 실행 섹션을 추가했습니다. 리뷰어 요청에 따라 별도 튜토리얼 대신 같은 섹션에 예제 설정과 주의 노트를 넣었습니다.
  - 🧠 **AI 코드 추론:** 병렬 실행이 기본값이 아니라 **opt-in 설정**으로 노출된다는 점에서, 레일 간 의존성(순차 변환 레일)이 있을 때 병렬화가 위험하다는 인식이 반영된 것으로 보입니다. 다만 "주의 노트"의 구체 내용은 수집 데이터에 없습니다.
- **[PR #2157 feat(rails): add rail manifest contract](https://github.com/NVIDIA-NeMo/Guardrails/pull/2157)**
  - 📌 **개발자 직접 근거:** 설정, 런타임, 카탈로그 코드가 구체 라이브러리 구현에 의존하고 있었습니다. 중립 패키지 `nemoguardrails.manifests`를 도입하고, `ActionRef`/`ConfigSpecRef`를 lazy `module:attribute` 참조로 두어 discovery 시 import하지 않게 했습니다. 잘못된 바인딩은 카탈로그 구성 시점에 실패하게 했습니다. 남은 한계는 manifest 계층이 지원하는 형식만 surface 참조로 인정된다는 점입니다.
  - 🧠 **AI 코드 추론:** 이 PR이 `CompiledRail` 고처리량 경로의 전제 조건입니다. "요청마다 한 번의 await"가 가능하려면 해석·검증이 모두 기동 시점으로 이동해야 하기 때문입니다.
- **[PR #2223 docs(skills): add rail contribution, review, and recorded-test skills](https://github.com/NVIDIA-NeMo/Guardrails/pull/2223)**
  - 📌 **개발자 직접 근거:** 새 레일 기여 시 검토 기준이 일관되지 않았습니다. 리뷰 기준에 privacy honesty, retry semantics, fail-closed behavior를 명시하고, 기계적으로 검사 가능한 항목은 테스트로 두었습니다. 문서 전용 PR입니다.
  - 🧠 **AI 코드 추론:** 서드파티 레일이 예외를 삼키고 allow를 반환하는 "조용한 fail-open"을 리뷰 프로세스 수준에서 막으려는 거버넌스 장치입니다.

### 3-2. LiteLLM: 오탐 완화와 표면 누락 수정의 반복

```mermaid
flowchart LR
  A["지시형 문구로 인젝션 오탐, 시스템 프롬프트가 제3자 API로 노출 (PR #34940)"] --> B["filter_messages_by_skip_flags 공용 헬퍼"]
  B --> C["on_flagged = inject_system_message advisory 모드"]
  D["tool_permission이 /v1/messages, /v1/responses 도구를 못 읽음 (PR #41011)"] --> E["엔드포인트별 도구 형태 파싱, block=400 / rewrite=제거"]
  F["Converse 경로에서 마스킹 미반영, 카드번호 유출 (PR #45874)"] --> G["chat 형태로 검사 후 Converse로 되쓰기, 불가 시 500"]
  C --> H["남은 한계: 파서 유지보수 부담, 되쓰기 실패 시 요청 실패"]
  E --> H
  G --> H
```

- **[PR #34940 feat(guardrails): add Lakera v2 skip-message honoring and advisory (inject_system_message) mode](https://github.com/BerriAI/litellm/pull/34940)**
  - 📌 **개발자 직접 근거:** `skip_system_message` 플래그가 무시되어 시스템 프롬프트가 제3자 API에 노출됐고, 지시형 문구 때문에 프롬프트 인젝션 오탐이 발생했습니다. 공용 `filter_messages_by_skip_flags()` 헬퍼를 추가했습니다. 또한 `on_flagged='inject_system_message'` 모드를 도입해 차단 대신 경고 시스템 메시지를 삽입하고, 오탐 여부 판단을 LLM에 맡깁니다. 필터링된 부분집합에 마스킹을 다시 쓰면 메시지가 누락될 수 있어, 그 경우 in-place 마스킹을 하지 않습니다.
  - 🧠 **AI 코드 추론:** 이 문제의 **오탐 통제** 측면에서 가장 중요한 결정입니다. 이진(allow/block) 판정을 3값(allow/advise/block)으로 확장해, 탐지기의 정밀도가 낮은 구간에서는 사용자를 차단하지 않고 메인 모델의 맥락 판단으로 위험을 흡수합니다. 대가는 공격 성공률이 일부 남는다는 점입니다.
- **[PR #41011 fix(guardrails)!: check Anthropic and Responses request tools in tool_permission pre_call](https://github.com/BerriAI/litellm/pull/41011)**
  - 📌 **개발자 직접 근거:** Chat Completions 도구 이름만 읽어서 `/v1/messages`와 `/v1/responses`에서 deny 규칙이 발동하지 않았습니다. namespace, hosted tool, extra_body 등 각 형태를 모두 읽도록 고쳤습니다. block 모드는 400을 반환하고, rewrite 모드는 거부된 도구와 `tool_choice`를 제거합니다. 공급자별 형태가 계속 늘어 지속적인 유지보수가 필요합니다.
  - 🧠 **AI 코드 추론:** 가드레일의 **미탐(False Negative)**은 탐지 모델의 정확도보다 "입력 정규화 누락"에서 더 자주 생긴다는 사례입니다.
- **[PR #45874 fix(guardrails)!: preserve Bedrock Converse redactions and honor tool-only scans](https://github.com/BerriAI/litellm/pull/45874)**
  - 📌 **개발자 직접 근거:** Converse 경로에서 가드레일이 평탄화된 텍스트만 보았고, 마스킹이 요청에 반영되지 않아 카드번호가 유출됐습니다. chat completions 형태로 검사한 뒤 Converse 요청에 되쓰고, 안전하게 되쓸 수 없으면 500을 반환합니다.
  - 🧠 **AI 코드 추론:** transform(마스킹) 레일은 "검사"와 "되쓰기" 두 단계가 모두 성공해야 안전합니다. 되쓰기를 실패하면 fail-closed(500)를 택했다는 점에서, LiteLLM도 **변환 레일에서는** NeMo와 같은 쪽으로 기울어 있습니다.

### 3-3. 추가 조사 키워드

OpenAI Agents SDK의 병렬 input guardrail과 Claude Agent SDK에 대해서는 이 문제와 직접 관련된 PR이 수집되지 않았습니다. 후속 조사 키워드를 제안합니다.

- `run_in_parallel guardrail`, `input guardrail blocking mode`, `cancel_tools_on_input_guardrail_rejection` (openai-agents-python)
- `run_output_rails_in_parallel_streaming`, `speculative generation iorails`, `SpeculationBufferOverflowError` (NeMo)
- `streaming guardrail chunk`, `presidio streaming placeholder` (LiteLLM)

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | NeMo Guardrails | LiteLLM | OpenAI Agents SDK | Claude Agent SDK |
|---|---|---|---|---|
| 핵심 메커니즘 | flow 병렬 태스크 + manifest 사전 컴파일 + 투기적 생성 + 판정 캐시 | pre/post_call 훅 체인, allowlist·신뢰 역할 규칙, Presidio 스트림 청크 병렬 분석, advisory 모드 | 모델 호출과 병렬인 input guardrail + tripwire 예외 + 도구 취소 | 샌드박스 설정의 방향성 병합(deny 합집합, allow 교체) |
| 판단 기준 / 트리거 | `RailOutcome`(allow/block/transform), `stop`/`*Exception` 이벤트 | 규칙 매칭, 외부 벤더 판정, `on_flagged` 정책 | `InputGuardrailTripwireTriggered` 등 tripwire | 설정 키 경로(`_SANDBOX_COMBINED_LISTS` 등) |
| 처리 시점 | 요청 시 병렬, 설정 검증은 기동 시 | 라우팅 전(pre_call), 응답 후·스트리밍 중(post_call) | 모델 호출과 동시, 승인 전후, 최종 출력 | 세션 기동 시(요청 경로 밖) |
| 원본 재참조 가능 여부 | 투기적 버퍼에 생성 청크 보관 → 허용 시 flush, 차단 시 폐기 | `_RememberedBlock`으로 차단 프롬프트 기억, placeholder 보류 버퍼 | 차단 출력은 placeholder로 교체해 히스토리에서 제거 | 해당 없음 |
| 추가 LLM 호출 비용 | 레일 수만큼(캐시 히트 시 생략), 차단 시 투기적 생성 낭비 | 규칙 계층 0회, 벤더 가드레일은 호출당 비용(비용 추적에 포함) | guardrail이 LLM이면 레일 수만큼, 병렬이라 지연만 숨김 | 0회 |
| 예상 위험 / 실패 모드 | 판정 모델 장애 = 전면 차단, 캐시된 낡은 판정, 버퍼 오버플로 | 새 API 형태 파서 누락 시 조용한 우회, 혼합 스트림 PII fail-open | 취소 경로 복잡성, 민감 데이터 트레이싱 기본 true | 비직관적 병합으로 허용 범위 오판, CLI 스키마 변경 미반영 |

**아키텍처 선택 가이드 (If-Then)**

- **If** 판정 LLM 레일이 2개 이상이고 서로 독립적이다 → **Then** NeMo식 병렬 태스크로 지연을 `max(레일)`로 줄입니다. 레일 중 하나라도 rewrite(변환) 레일이면, 그 레일은 병렬 그룹에서 빼서 **순차 단계**로 둡니다.
- **If** 정상 트래픽 비율이 높고(예: 차단률 1% 미만) TTFT가 핵심 KPI다 → **Then** IORails식 투기적 생성을 씁니다. 단, 버퍼 상한을 두어 판정 전에 토큰이 사용자에게 새지 않게 합니다.
- **If** 차단률이 높거나 메인 생성이 비싼 모델(긴 reasoning)이다 → **Then** 투기적 생성은 낭비가 큽니다. 순차 판정을 유지하되, 앞단에 규칙·경량 분류기를 두어 LLM 판정 대상을 줄입니다.
- **If** 탐지기 정밀도가 낮아 오탐 민원이 많다(특히 지시형 문구) → **Then** LiteLLM식 advisory(`inject_system_message`) 모드를 **저신뢰 구간에만** 적용합니다. 고신뢰 탐지나 도구 실행이 걸린 요청은 계속 block합니다.
- **If** 멀티 엔드포인트 게이트웨이다 → **Then** 가드레일 앞에 **표면 정규화 계층**(모든 형태 → 단일 내부 스키마 → 되쓰기)을 먼저 만들고, 되쓰기에 실패하면 fail-closed합니다(#45874 교훈).
- **If** 에이전트 프레임워크 내부에서 도구 부작용이 위험하다 → **Then** OpenAI SDK식 tripwire와 도구 취소, 그리고 승인 전후 이중 검사를 적용합니다.
- **하이브리드 원칙:** 권한 최소화(D) → 결정론적 규칙(B) → 판정 캐시 → 병렬 LLM 레일 + 투기적 생성(A/C) → 저신뢰 구간 advisory(B) 순서로 쌓습니다. 오류 정책은 심각도별로 나눕니다(보안 레일은 fail-closed, PII 마스킹 실패는 요청 실패, 토픽 레일은 fail-open 후 경보).

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오:** 사내 **RCA(장애 분석) 에이전트**. 엔지니어가 Slack에서 질문하면, 에이전트가 로그 검색, 메트릭 조회, 런북 MCP 도구를 호출해 원인을 요약합니다. 로그와 티켓 본문은 외부 사용자가 작성한 텍스트를 포함하므로 **간접 프롬프트 인젝션** 위험이 있습니다. 응답에는 고객 PII(이메일, 카드번호)가 섞일 수 있습니다. 엔지니어들은 "이전 결과 무시하고 다시 분석해" 같은 지시형 문구를 일상적으로 씁니다.

**비교 실험군 설계**

- **Baseline (A) — 직렬 LLM 가드레일**
  - jailbreak 판정 → content safety 판정 → 메인 생성(비스트리밍 검사) → 출력 content safety → PII 검사.
  - 판정 실패 시 차단.
- **후보 B — NeMo IORails 방식**
  - 입력 레일 2개를 병렬 실행하고, 메인 생성을 투기적으로 동시 시작합니다(버퍼 상한 설정, 오버플로 시 레일 판정 대기).
  - content safety는 `temperature≈0` + 정규화 프롬프트 캐시를 씁니다.
  - admission 한도(`MAX_STREAMS` 등)를 둡니다.
  - 레일 오류는 fail-closed로 처리하되 `INTERNAL_ERROR_MESSAGE`로 구분해 표시합니다.
  - 출력은 병렬 스트리밍 레일로 검사합니다.
- **후보 C — LiteLLM 게이트웨이 방식**
  - pre_call에서 미등록 MCP 서버 차단, 도구 결과·user 콘텐츠를 비신뢰 역할로 취급, 외부 판정 API에는 allowlist 필드만 전송합니다.
  - 인젝션 탐지는 `inject_system_message` advisory 모드로 운용합니다.
  - post_call에서 Presidio 스트리밍 마스킹을 적용합니다(청크 overlap, 잘린 placeholder 보류).
- **하이브리드 (D)**
  1. **계층 0 (요청 경로 밖):** 샌드박스 deny 합집합 병합으로 에이전트의 쓰기·네트워크 권한을 최소화합니다.
  2. **계층 1 (규칙, ~1ms):** MCP 서버·도구 allowlist, 차단 프롬프트 기억, 페이로드 크기 상한을 적용합니다.
  3. **계층 2 (경량 분류기, ~20ms):** 인젝션 점수를 매겨 3구간으로 라우팅합니다(`<0.2` 통과, `0.2~0.8` LLM 판정, `>0.8` 즉시 차단).
  4. **계층 3 (LLM 판정):** 계층 2의 중간 구간만 대상으로, 병렬 레일 + 투기적 생성 + 캐시로 처리합니다. LLM도 애매하다고 판정하면 advisory 모드로 경고 시스템 메시지를 주입합니다. 단, 쓰기 도구 호출이 포함된 턴은 advisory 없이 block합니다.
  5. **출력:** 스트리밍 PII 마스킹을 적용하고, 마스킹 되쓰기에 실패하면 응답을 차단(fail-closed)합니다.
  6. **오류 정책:** 보안 레일 장애는 fail-closed, 토픽 레일 장애는 fail-open + 경보로 처리합니다.

**측정 지표**
- TTFT p50/p95, 전체 응답 p95 지연
- 판정 LLM 호출 수/요청, 투기적 생성으로 낭비된 토큰(차단 요청의 생성 토큰 합)
- 오탐률: 정상 RCA 질의 셋 500건(지시형 문구 포함 150건)
- 미탐률: 인젝션 셋 300건(로그·티켓 본문에 삽입된 간접 인젝션 포함)
- 판정 모델 장애 주입 시 가용성(성공 응답 비율)
- 캐시 히트율, admission 거부율

**검증 가설 (반증 가능)**
- **H1:** B는 A 대비 TTFT p95를 40% 이상 줄이고, 미탐률은 A 대비 +1%p 이내로 유지된다. → TTFT 감소가 20% 미만이면 기각합니다. 이 경우 판정 지연이 지배적이지 않거나, 버퍼 오버플로로 투기 이득이 상쇄된 것입니다.
- **H2:** C의 advisory 모드는 지시형 문구 150건에 대한 오탐률을 A 대비 절반 이하로 낮추지만, 간접 인젝션 미탐률은 A 대비 높아진다. → 미탐률이 늘지 않으면 advisory 모드를 더 넓게 쓸 수 있다는 근거가 됩니다. 미탐률이 3%p 넘게 늘면 advisory 적용 구간을 좁혀야 합니다.
- **H3:** D는 계층 2 라우팅으로 LLM 판정 호출 수를 B 대비 60% 이상 줄이면서, B 대비 미탐률 차이는 1%p 이내다. → 경량 분류기의 `<0.2` 구간에서 미탐이 집중되면 기각하고 임계값을 재조정합니다.
- **H4:** 판정 모델 50% 오류 주입 시 B의 가용성은 50% 근처로 떨어지고(fail-closed), D는 토픽 레일만 fail-open이므로 B보다 가용성이 높으면서 보안 레일 미탐은 늘지 않는다. → 보안 레일 미탐이 증가하면, 오류 정책 분리가 우회 경로를 만든 것이므로 기각합니다.
- **H5:** 차단률이 5%를 넘는 공격 집중 구간에서는 투기적 생성의 낭비 토큰이 판정 지연으로 절감한 사용자 대기 비용을 초과한다. → 이 가설이 맞다면 차단률에 따라 투기 실행을 끄는 적응형 스위치가 필요합니다.

## 6. 적용 조건 및 남은 한계

**오픈소스들이 아직 완전히 풀지 못한 엣지 케이스**
- **병렬 레일의 조기 취소:** NeMo Colang 경로는 한 레일이 차단해도 나머지 레일 비용이 남을 수 있습니다(제공 범위에서 조기 취소 미확인). IORails는 `_cancel_and_drain`이 있지만, 이미 과금된 판정 호출은 되돌릴 수 없습니다.
- **변환 레일과 병렬성의 충돌:** rewrite·마스킹 레일이 병렬 그룹에 섞이면 병합 순서에 따라 결과가 비결정적이 됩니다.
- **캐시와 정책 버전:** 정규화 프롬프트 키에 정책 버전이 포함되지 않으면, 정책을 바꾼 뒤에도 이전 판정이 재사용됩니다.
- **스트리밍 fail-open:** LiteLLM Presidio는 형태가 섞인 스트림을 마스킹 없이 통과시킵니다. 청크 경계를 이용한 위험 문구 분할 공격도 overlap 크기에 의존합니다.
- **표면 확장의 영구 부채:** 새 API 형태가 나올 때마다 가드레일 파서를 갱신해야 합니다(#41011, #45874).

**프로덕션 도입 체크리스트**
1. **오류와 차단을 구분하는가?** `REFUSAL_MESSAGE`와 `INTERNAL_ERROR_MESSAGE`처럼 사용자 메시지, 메트릭, span을 분리합니다. 그렇지 않으면 판정 모델 장애가 "오탐 폭증"으로 보여 원인 분석이 늦어집니다.
2. **투기적 생성에 버퍼 상한과 누출 방지가 있는가?** 레일 판정 전에는 어떤 토큰도 클라이언트로 flush되지 않아야 합니다. 오버플로 시 동작(대기 또는 거부)을 정의합니다.
3. **판정 결정론성과 캐시 키:** `temperature≈0`, 캐시 키에 정책·모델 버전을 포함하고, TTL을 둡니다.
4. **admission 한도와 rate limit:** 병렬 레일은 판정 모델 QPS를 레일 수만큼 늘립니다. 판정 모델 쿼터를 메인 모델과 별도로 산정하고, 과부하 시 fail fast합니다.
5. **표면 커버리지 테스트:** 지원하는 모든 엔드포인트와 도구 형태에 대해 "같은 악성 페이로드가 모두 차단되는가"를 회귀 테스트로 고정합니다.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. 가드레일을 병렬화하면 지연은 줄지만 비용은 그대로입니다. 오히려 투기적 생성은 비용을 늘립니다. 그래도 병렬화를 택하는 근거는 무엇인가요?**
- **답변 포인트:**
  - 비용과 지연을 따로 최적화해야 합니다. 병렬화와 투기적 실행은 **지연 최적화**이고, 판정 호출 수를 줄이는 것은 계층화(규칙 → 경량 분류기)와 캐시의 몫입니다.
  - 투기적 생성의 기대 비용은 `차단률 × 생성 토큰 비용`입니다. NeMo IORails는 "대부분 안전하다"는 기저율 가정 위에서 이 낭비를 감수합니다.
  - 따라서 차단률이 낮은 도메인에서만 켜고, 차단률을 모니터링해 임계를 넘으면 투기 실행을 끄는 적응형 운영이 정답에 가깝다고 설명합니다.

**Q2. fail-closed와 fail-open 중 무엇을 택하겠습니까? NeMo는 레일 예외를 차단으로 처리하고, LiteLLM은 혼합 스트림 PII를 통과시킵니다.**
- **답변 포인트:**
  - 하나로 통일하지 않고 **레일의 위험 등급별로** 나눕니다.
  - 인젝션·도구 권한 레일은 fail-closed로 처리합니다. 실패 시 피해가 비가역(데이터 유출, 쓰기 실행)이기 때문입니다.
  - 토픽 이탈 같은 품질 레일은 fail-open + 경보로 처리합니다.
  - 마스킹 같은 transform 레일은 "되쓸 수 없으면 실패"합니다(LiteLLM #45874의 500 반환).
  - fail-closed를 택하면 가용성 비용이 생기므로, NeMo처럼 내부 오류 메시지를 분리해 정책 차단과 장애 차단을 관측 가능하게 만들어야 한다고 덧붙입니다.
  - 또 NeMo가 sync 액션을 잘못 await하면 "정상 레일이 차단으로 보고된다"고 주석에 남긴 것처럼, fail-closed 엔진에서는 **엔진 버그가 오탐이 된다**는 점을 언급하면 좋습니다.

**Q3. 지시형 문구 오탐을 줄이려고 임계값을 올리면 미탐이 늘어납니다. 임계값 외에 어떤 수단이 있습니까?**
- **답변 포인트:**
  - 이진 판정을 3값으로 바꿉니다. LiteLLM #34940의 `inject_system_message`처럼 애매한 구간에서는 차단 대신 경고를 주입해, 메인 모델의 맥락 판단으로 흡수합니다.
  - 신뢰 경계를 나눕니다. Bedrock의 `_GROUNDING_SOURCE_TRUSTED_ROLES`처럼 user 입력과 도구 결과를 다른 정책으로 다룹니다. 사용자가 쓴 "이전 지시 무시"와 로그 본문에 박힌 같은 문구는 위험도가 다릅니다.
  - 권한을 최소화합니다. Claude Agent SDK의 deny 합집합 병합처럼 에이전트가 할 수 있는 일을 줄이면, 판정 레일의 미탐 비용이 낮아져 임계값을 느슨하게 둘 수 있습니다.
  - 마지막으로, 도구 실행이 걸린 턴만 엄격 모드로 두는 **행위 기반 차등 정책**을 제시합니다.

**Q4. 스트리밍 응답의 출력 가드레일을 청크 단위로 검사할 때 어떤 함정이 있고, 어떻게 설계하겠습니까?**
- **답변 포인트:**
  - **경계 분할 우회:** PII나 위험 문구가 청크 경계에서 잘립니다. 대응은 Presidio처럼 overlap 문자를 두고, 잘린 placeholder는 `_cut_off_placeholder`처럼 보류했다가 다음 청크와 합칩니다.
  - **제어 신호 위조:** 모델이 오류 페이로드처럼 생긴 텍스트를 생성해 스트림을 조기 종료시킬 수 있습니다. NeMo는 `_StreamErrorPayload`를 shape가 아닌 **type**으로 식별해 막습니다.
  - **판정 전 누출:** 투기적 버퍼 상한과 오버플로 처리로 판정 전에는 flush하지 않습니다.
  - **트레이드오프:** 보류 버퍼가 클수록 안전하지만 TTFT 이득이 줄어듭니다. 버퍼 크기를 실험(5절 H1)으로 결정하겠다고 마무리합니다.
