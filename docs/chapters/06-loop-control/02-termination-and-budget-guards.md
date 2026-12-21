---
chapter: "06"
chapter_title: "Loop Control"
problem_id: "06-02"
title: "스텝·재귀·토큰·비용 한도를 조합해 안전하게 실행을 종료한다"
repos: [autogen, langgraph, openai-agents-python, pydantic-ai]
tags: [termination-condition, recursion-limit, usage-limits, graceful-stop, deadline, timeout-policy]
---

# Chapter 06. Loop Control — 문제 02. 스텝·재귀·토큰·비용 한도를 조합해 안전하게 실행을 종료한다

> **핵심 질문:** 무한 반복과 불필요한 행동을 어떻게 방지하는가?

## 1. 발생 상황 (Problem Statement)

에이전트 루프는 "모델 호출 → 도구 실행 → 결과 관찰 → 다시 모델 호출"을 반복합니다. 종료 조건은 보통 **모델이 도구 호출 대신 최종 텍스트를 내놓을 때**입니다. 그런데 이 조건은 모델이 스스로 "끝났다"고 판단해야만 성립합니다. 모델이 그렇게 판단하지 않는 상황은 운영 중에 꽤 자주 생깁니다.

- **판단 실패형 루프:** 검색 결과가 계속 불충분하다고 보고 같은 검색을 쿼리만 바꿔 반복합니다. 멀티에이전트에서는 두 에이전트가 서로에게 확인을 요청하며 핑퐁을 벌입니다.
- **외부 대기형 정체:** LLM API나 외부 도구가 응답하지 않아 루프가 한 스텝에 멈춘 채 벽시계 시간만 흐릅니다. 스텝 카운터는 올라가지 않으므로 `max_iterations`로는 잡을 수 없습니다.
- **위임 폭발:** 서브에이전트가 다시 서브에이전트를 부르며 각자 자기 한도만 지킵니다. 이 경우 전체 비용과 시간은 한도의 곱으로 늘어납니다.

`max_iterations` 하나로만 막으면 다음과 같은 장애로 이어집니다.

1. **완료 직전 절단:** 9번째 스텝에서 답을 거의 완성했는데 한도 10에 걸려 예외로 끝납니다. 사용자는 아무것도 받지 못하고, 앞서 쓴 비용은 그대로 손실됩니다.
2. **한 턴 내 비용 폭증:** 스텝 수는 적어도 한 스텝에서 100k 토큰짜리 컨텍스트를 반복 전송하면 비용이 터집니다. 스텝 수와 비용은 비례하지 않습니다.
3. **시간 SLA 위반:** 스텝 한도로는 "30초 안에 응답"을 보장할 수 없습니다.
4. **불일치 상태:** 강제 취소로 끊으면 부분 기록된 상태(체크포인트, 대화 스레드)가 남습니다. 그 결과 재실행이 즉시 종료되거나 오염된 상태에서 시작합니다.

따라서 다음 세 가지가 함께 필요합니다.

- **복합 종료 조건:** 스텝 + 재귀 깊이 + 요청/토큰 수 + 시간을 함께 적용합니다.
- **계층별 한도:** 팀, 에이전트, 도구, 서브에이전트 단위로 한도를 나눕니다.
- **우아한 종료(graceful stop):** 예외 대신 정리된 최종 출력을 만들고, 상태를 일관되게 정리합니다.

이 장에서는 4개 프레임워크가 이 문제를 각각 어떤 축으로 풀었는지 해부합니다.

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. AutoGen — 메시지 델타로 평가하는 조합형 `TerminationCondition` + 계층별 반복 한도

- **동작 흐름:**
  `BaseGroupChat 생성 시 termination_condition·max_turns를 매니저 팩토리에 주입 → 에이전트 응답 수신 → delta = inner_messages + chat_message → stop_message = await termination_condition(delta) → 값이 있으면 termination_condition.reset() → _signal_termination(stop_message) → 재실행 시 이미 terminated면 StopMessage로 즉시 종료`

- **핵심 구현 디테일:**
  - **델타 기반 평가:** 종료 조건은 전체 히스토리가 아니라 **직전 응답에서 새로 생긴 메시지(delta)**만 받는 Callable 객체입니다. 조건 객체가 상태(누적 메시지 수 등)를 내부에 들고 있으므로 스트리밍 환경에서도 매번 전체를 다시 스캔할 필요가 없습니다.
  - **발화 즉시 reset:** `handle_agent_response`에서 `stop_message`가 반환되면 곧바로 `termination_condition.reset()`을 호출한 뒤 종료 신호를 보냅니다. 같은 팀 인스턴스로 `run()`을 다시 호출해 대화를 이어갈 수 있는 이유가 이것입니다.
  - **이미 종료된 상태 방어:** `handle_start`에서 조건이 이미 terminated 상태면 `'The group chat has already terminated.'` StopMessage를 내고 바로 끝냅니다.
  - **계층별 한도가 독립적으로 존재합니다.**
    - 팀 수준: `max_turns: int | None` (기본 `None` = 무제한)
    - 에이전트 수준: `max_tool_iterations: int = Field(default=1, ge=1)`. 모델이 텍스트를 반환하거나 이 한도에 도달하면 도구 루프를 끝냅니다.
    - 선택기 수준: `SelectorGroupChat`에서 `allow_repeated_speaker=False`면 직전 발화자를 후보에서 제외합니다. 후보가 하나뿐이면 LLM 호출을 생략합니다. LLM의 발화자 선택은 `while num_attempts < max_attempts`로 `max_selector_attempts`까지만 재시도합니다.
  - **함정:** `termination_condition`과 `max_turns`가 모두 기본 `None`이라 **설정을 빠뜨리면 무한 실행**됩니다.

- **실제 구현 코드:**
  - [_magentic_one_orchestrator.py (L138-144)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L138-L144): 이미 종료된 조건이면 즉시 StopMessage
  - [_magentic_one_orchestrator.py (L206-213)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L206-L213): delta 평가 → reset → 종료 신호
  - [_selector_group_chat.py (L194-217)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L194-L217): 연속 발화자 제외, 단일 후보 시 LLM 생략
  - [_selector_group_chat.py (L247-249)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L247-L249): `max_attempts`까지 선택 재시도
  - [_assistant_agent.py (L85-85)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L85-L85): `max_tool_iterations` 기본 1, 최소 1
  - [_base_group_chat.py (L254-263)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L254-L263): 종료 후 reset, 우아한 중단에는 `ExternalTermination` 권장

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점
    - 메시지 수, 특정 텍스트, 에이전트 이름, 외부 신호 같은 종료 기준을 OR/AND로 엮을 수 있습니다.
    - 팀, 에이전트, 선택기 한도를 독립적으로 튜닝할 수 있습니다.
    - 종료 후 자동 reset 덕분에 대화형 세션을 이어갈 수 있습니다.
  - 단점
    - 기본값이 무제한입니다.
    - 같은 도구·같은 인자를 반복하는 Doom Loop를 직접 탐지하는 내장 로직은 제공된 코드에 없습니다.
    - `CancellationToken` 하드 취소는 팀을 불일치 상태로 남길 수 있습니다.
  - 적용 상황: 여러 에이전트가 대화로 협업하고, 종료 기준이 도메인마다 달라 조합이 필요한 대화형 팀.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_base_group_chat.py` L260-263: *"Setting the cancellation token potentially put the team in an inconsistent state... To gracefully stop the team, use ExternalTermination instead."* 하드 취소와 우아한 종료를 명시적으로 구분합니다.
    - `_swarm_group_chat.py` L146: *"Without a termination condition, the group chat will run indefinitely."* 무제한 기본값을 개발자가 인지하고 문서로 경고하고 있습니다.
    - `_assistant_agent.py` L146: *"The agent stops when either the model returns a text response (instead of tool calls) or the maximum number of iterations is reached."*
    - PR #688: *"There are a lot of ask for having more control on speaker selection... A parameter allow_repeat_speaker is also added"*
  - 🧠 **AI 코드 추론:**
    - 종료 조건을 delta만 받는 Callable로 만든 덕분에 `MaxMessage`, `TextMention` 같은 원자 조건을 조합 연산자로 엮기 쉽습니다. 이는 "종료 정책을 데이터처럼 조립한다"는 설계입니다.
    - `max_tool_iterations` 기본값을 1로 둔 것은 에이전트 내부 루프를 보수적으로 막고, 반복 제어 책임을 팀 레벨 종료 조건으로 끌어올리려는 의도로 보입니다.
    - `allow_repeated_speaker=False`는 한 에이전트가 자기 자신을 계속 선택하는 독백형 루프를 **구조적으로** 차단하는 간접 Doom Loop 완화책입니다.

### 해결 방식 B. LangGraph — 슈퍼스텝 `recursion_limit` + `TimeoutPolicy`(run/idle) 이중 시간 한도

- **동작 흐름:**
  `config['recursion_limit'] 지정(기본 25) → PregelLoop.tick()에서 step >= stop 검사 → 초과 시 GraphRecursionError → (태스크 단위) TimeoutPolicy(run_timeout, idle_timeout, refresh_on) → _TimedAttemptScope가 run_timeout과 idle 감시를 병렬 실행 → LangChain 콜백 또는 runtime.heartbeat()로 _last_progress 갱신 → 초과 시 NodeTimeoutError → RetryPolicy.max_attempts에 따라 재시도 또는 실패`

- **핵심 구현 디테일:**
  - **스텝 축:** `PregelLoop`는 `step`(현재 슈퍼스텝)과 `stop`(종료 한도) 필드를 들고 있습니다. `tick()`에서 `step >= stop`이면 `GraphRecursionError`를 냅니다. 그래프의 사이클(에이전트 → 도구 → 에이전트)이 몇 바퀴를 돌든 슈퍼스텝 수로 상한이 걸립니다.
  - **시간 축 ①, `run_timeout`:** 벽시계 기준 절대 한도입니다. `asyncio.wait_for` 방식으로 동작합니다.
  - **시간 축 ②, `idle_timeout`:** **마지막 진행 신호 이후** 경과 시간 한도입니다. 진행 신호가 들어오면 타이머가 리셋됩니다.
    - `refresh_on='auto'`: `_IdleProgressCallbackHandler`가 LangChain 콜백 이벤트(LLM 토큰 스트림 등)를 진행 신호로 변환합니다.
    - `refresh_on='heartbeat'`: 사용자가 `runtime.heartbeat()`를 명시적으로 호출해야 합니다.
  - **취소 후 쓰기 차단:** `_TimedAttemptScope`는 send, stream, call을 각각 guard하고, guarded write를 `close()`와 직렬화합니다. 타임아웃으로 취소된 백그라운드 태스크가 경계 이후에 체크포인트로 writes를 남기지 못합니다. 우아한 종료의 핵심인 **상태 일관성**을 런타임이 보장하는 부분입니다.
  - **재시도와 통합:** `NodeTimeoutError`가 나면 `RetryPolicy.max_attempts`가 재시도 여부를 결정합니다.
  - **제약:** sync 태스크는 in-process 취소가 불안전해서 timeout을 지원하지 않습니다.

- **실제 구현 코드:**
  - [_loop.py (L179-181)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L179-L181): `PregelLoop.step`, `PregelLoop.stop` 필드
  - [_retry.py (L124-219)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_retry.py#L124-L219): `_TimedAttemptScope`, run/idle timeout과 guarded writes
  - [_retry.py (L270-308)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_retry.py#L270-L308): `_IdleProgressCallbackHandler`, 콜백을 idle 갱신 신호로 변환하며 weakref로 scope 수명 관리

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점
    - "총 몇 초"(run)와 "진행 없이 몇 초"(idle)를 동시에 걸 수 있습니다. 느리지만 진행 중인 LLM 스트림과 실제로 멈춘 호출을 구분할 수 있습니다.
    - 타임아웃 후 부분 write가 체크포인트에 새지 않습니다.
  - 단점
    - sync 노드는 timeout을 쓸 수 없습니다.
    - idle 진행 신호 감지가 best-effort라 동시성이 높으면 중복 이벤트가 생길 수 있습니다.
    - 제공 코드 범위에서 토큰·비용 한도가 루프에 통합된 근거는 없습니다.
  - 적용 상황: 외부 API 대기나 긴 LLM 호출이 섞인 노드가 많고, 체크포인트 기반 재개가 중요한 그래프형 워크플로.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_retry.py` L124-137 docstring: *"Guarded writes are serialized with close() so cancelled background tasks cannot persist writes past the timeout boundary."*
    - `func/__init__.py` L162-169 timeout 파라미터 docstring: *"Supported only for async tasks; sync tasks cannot be safely cancelled in-process"*
    - 설계 배경을 담은 Issue/PR은 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - send, stream, call을 따로 guard하면서 콜백은 lock 바깥에서 실행하는 구조입니다. "취소 후 오염 방지"와 "사용자 콜백으로 인한 데드락 방지"를 함께 노린 것으로 보입니다.
    - idle 진행 신호를 LangChain 콜백에 연결한 것은 기존 생태계를 활용하는 선택입니다. 반대로 LangChain을 쓰지 않는 순수 Python 노드는 `heartbeat()`를 직접 넣어야 한다는 결합 비용이 생깁니다.
    - `recursion_limit`은 "에이전트 턴"이 아니라 "그래프 슈퍼스텝"을 세는 한도입니다. 따라서 노드 수가 많은 그래프에서는 같은 25라도 실제 에이전트 턴 수가 훨씬 적을 수 있습니다.

### 해결 방식 C. OpenAI Agents SDK — 단일 `max_turns` 상한 + `RunErrorHandlers`로 예외를 정상 출력으로 전환

- **동작 흐름:**
  `Runner.run이 max_turns 결정(미지정 시 DEFAULT_MAX_TURNS) → run_single_turn 실행 → 결과가 NextStepRunAgain이면 턴 카운터 증가 → 한도 초과 시 MaxTurnsExceeded → RunErrorHandlers가 있으면 resolve_run_error_handler_result로 해석 → finalize_max_turns_handler_output으로 최종 출력 검증·확정`

- **핵심 구현 디테일:**
  - **단일 축 한도:** `DEFAULT_MAX_TURNS = 10`. 한 턴의 결과는 `NextStepFinalOutput`, `NextStepHandoff`, `NextStepRunAgain`, `NextStepInterruption` 중 하나로 분기합니다. 루프를 계속 돌게 하는 `NextStepRunAgain`(도구 실행 후 재호출)이 턴 카운터를 소모합니다. Handoff 경로도 같은 루프 위에 있으므로 모든 경로에 하나의 상한이 공통 적용됩니다.
  - **우아한 종료 훅:** 한도 초과는 기본적으로 `MaxTurnsExceeded` 예외입니다. `RunErrorHandlers`를 등록하면 애플리케이션이 정의한 결과로 바꿀 수 있습니다. 예를 들어 "지금까지 수집한 정보로 부분 답변 생성"이나 "사용자에게 추가 지시 요청" 같은 결과입니다. 이 결과는 `finalize_max_turns_handler_output`이 **최종 출력으로 검증·확정**하므로, 핸들러 출력도 정상 출력과 같은 계약을 따르게 됩니다.

- **실제 구현 코드:**
  - [run_config.py (L45-45)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L45-L45): `DEFAULT_MAX_TURNS = 10`
  - [run.py (L145-159)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run.py#L145-L159): `finalize_max_turns_handler_output` 등 내부 헬퍼 import
  - [run_loop.py (L31-50)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/run_loop.py#L31-L50): 루프 내 `MaxTurnsExceeded` 등 예외 import

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점
    - 개념이 단순해 실수할 여지가 적습니다.
    - **기본값이 유한(10)**이라 설정을 빠뜨려도 무한 루프가 나지 않습니다.
    - 핸들러로 "완료 직전 절단" 문제를 부분 결과 반환으로 완화할 수 있습니다.
  - 단점
    - 축이 턴 하나뿐입니다. 제공 코드 범위에서 토큰·비용·시간 한도가 기본 루프에 통합된 근거는 없습니다.
    - Doom Loop 패턴을 직접 탐지하지 않습니다.
    - 기본값 10은 복잡한 작업에 부족할 수 있습니다.
  - 적용 상황: 단일 또는 소수 에이전트의 도구 사용 루프에서 최악의 실행 길이만 확실히 보장하면 되는 서비스.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급 없음. 코드 주석 형태의 개발자 근거도 입력에 없습니다.
  - 🧠 **AI 코드 추론:**
    - 턴 단위 상한은 구현이 단순하면서도 도구 경로와 Handoff 경로에 공통으로 걸리므로 일차 안전장치로 선택된 것으로 보입니다.
    - "예외는 엄격하게, 정책은 핸들러로"라는 분리는 라이브러리 기본 동작을 fail-fast로 두고, 우아한 종료 방식은 애플리케이션 도메인에 위임하는 트레이드오프입니다.

### 해결 방식 D. PydanticAI — 항상 켜진 `UsageLimits` + 카테고리별 `AgentRetries` + 단조 감소 `deadline`

- **동작 흐름:**
  `Agent.run(usage_limits=?, timeout=?, retries=?) → usage_limits 미지정 시 기본 UsageLimits() 적용 → RunContext.usage_limits에 live 객체로 노출 → 도구 실패 시 AgentRetries['tools'] 차감, 출력 검증 실패 시 AgentRetries['output'] 차감 → 한도 초과 시 UsageLimitExceeded / ToolRetriesExceeded / OutputRetriesExceeded → deadline 경과 시 run 취소 후 RunTimedOut (중첩 run은 부모 deadline 상속)`

- **핵심 구현 디테일:**
  - **기본 한도 강제:** 사용자가 아무것도 넘기지 않아도 `UsageLimits()`(기본 `request_limit = 50`)가 적용됩니다. 한도 접근 시 `RequestLimitApproachingWarning`이라는 사전 경고 수단도 있습니다.
  - **예산을 에이전트에게 노출:** `RunContext.usage_limits`와 `RunContext.usage`를 통해 도구와 capability가 **남은 예산을 읽고 행동을 바꿀 수 있습니다.** 예를 들어 남은 요청이 적으면 탐색을 멈추고 요약 단계로 넘어가는 식입니다.
  - **재시도 예산의 카테고리 분리:** `AgentRetries = {tools: int, output: int}`이며, int 하나를 넘기면 두 카테고리에 모두 적용됩니다. 우선순위는 per-tool > toolset > agent입니다. 예외 의미도 구분됩니다. `ModelRetry`는 예산을 소모하고, `ToolFailed`는 종결 실패이며 예산을 소모하지 않습니다.
  - **deadline 상속(단조 감소):** `timeout=`은 `RunContext.deadline`(UTC `datetime`)으로 변환됩니다. 하위 run은 부모 deadline을 상속하며 자기 `timeout=`으로 **더 앞당기기만** 할 수 있습니다.
  - **협조적 취소:** `AgentRunEvents.cancel`은 다른 태스크나 스레드에서 호출해도 안전한 idempotent 취소이며, `RunCancelled`로 표면화됩니다.

- **실제 구현 코드:**
  - [_run_context.py (L297-320)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_run_context.py#L297-L320): 기본 `UsageLimits` 강제와 deadline 상속 규칙
  - [abstract.py (L121-141)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/agent/abstract.py#L121-L141): `AgentRetries` 카테고리와 우선순위
  - [abstract.py (L226-237)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/agent/abstract.py#L226-L237): `AgentRunEvents.cancel`, idempotent 취소 후 `RunCancelled`

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점
    - 기본 한도가 항상 켜져 있습니다.
    - 서브에이전트 위임에서도 전체 시간 예산이 새지 않습니다.
    - 한도가 사후 차단기가 아니라 **에이전트가 인지하는 예산**이 됩니다.
  - 단점
    - Doom Loop 직접 탐지기가 없어 한도 도달에 의존합니다.
    - `usage_limits`가 mutable live 객체라 실수로 수정하면 강제 한도가 바뀝니다.
    - 기본 50은 복잡한 작업에 부족할 수 있습니다.
  - 적용 상황: 서브에이전트 위임이 있고 비용과 시간 SLA가 있는 프로덕션 서비스.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_run_context.py`: *"if no limits were passed, the run enforces the default UsageLimits() (e.g. request_limit=50)"*
    - `_run_context.py`: *"so tools and capabilities can disclose or adapt to the run's budget (e.g. a budget-disclosure capability) without having to be configured with a duplicate copy"*
    - `_run_context.py` deadline: *"its own timeout= can only make it earlier"*
    - 설계 배경 Issue/PR은 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - 한도를 `RunContext`에 노출한 것은 종료를 "외부에서 끊는 것"에서 "에이전트가 예산을 보고 스스로 마무리하는 것"으로 옮기려는 의도로 보입니다. 우아한 종료를 런타임 예외가 아니라 정책 레벨에서 구현할 수 있는 토대입니다.
    - deadline을 단조 감소로만 허용한 것은, 서브에이전트가 자기 `timeout`을 크게 잡아 부모의 시간 예산을 우회하는 것을 구조적으로 막는 장치입니다.
    - 재시도 예산을 tools와 output으로 나눈 것은 출력 스키마 검증 실패와 도구 실패가 서로의 예산을 잠식하지 않게 하려는 것입니다.

## 3. Issue · PR 의사결정 과정 추적

수집된 Issue/PR 데이터는 AutoGen의 PR 2건뿐입니다. LangGraph, OpenAI Agents SDK, PydanticAI는 코드 주석과 구조 변화를 중심으로 정리합니다.

```mermaid
flowchart LR
  A["PR #688: 발화자 선택 제어 요청 다수"] --> B["기존 GroupChat: 같은 에이전트 연속 발화 통제 불가"]
  B --> C["auto/manual/random/round_robin + allow_repeat_speaker 도입"]
  C --> D["현재: RoundRobin/Selector 팀 분리, allow_repeated_speaker + max_selector_attempts"]
  E["PR #4123: 마지막 발화자 이름 기준 종료 부재"] --> F["AgentNameTermination 추가"]
  F --> G["리뷰: 외부 의존성 없으므로 autogen-agentchat으로 이동"]
  D --> H["조합형 TerminationCondition 생태계"]
  G --> H
  H --> I["남은 한계: 기본값 무제한, Doom Loop 직접 탐지 없음"]
```

- **[PR #688 — Update speaker selector in GroupChat and update some notebooks](https://github.com/microsoft/autogen/pull/688)**
  - 📌 **개발자 직접 근거:** *"There are a lot of ask for having more control on speaker selection... A parameter allow_repeat_speaker is also added"*. auto, manual, random, round_robin 선택 방식과 연속 발화 허용 여부 파라미터를 도입했습니다. 0.2 시대 GroupChat 기준 PR이며, 현재는 팀 클래스별로 분리되어 있습니다.
  - 🧠 **AI 코드 추론:** 이 결정은 종료 조건이 아니라 **루프가 생기는 구조 자체**를 다룹니다. 현재 `SelectorGroupChatManager.select_speaker`(L194-217)가 직전 발화자를 후보에서 빼고, 후보가 하나면 LLM 호출을 건너뛰는 로직이 그 후손입니다. "끊는 것"보다 "애초에 돌지 않게 하는 것"이 먼저라는 교훈을 보여 줍니다.

- **[PR #4123 — Agent name termination](https://github.com/microsoft/autogen/pull/4123)**
  - 📌 **개발자 직접 근거:** 마지막 발화 에이전트 이름을 기준으로 대화를 종료할 조건이 없어서 `AgentNameTermination`을 추가했습니다. 외부 의존성이 없다는 이유로, 리뷰 요청에 따라 `autogen-agentchat` 패키지로 옮겼습니다.
  - 🧠 **AI 코드 추론:** 새 종료 기준을 프레임워크 코어 수정 없이 **조건 클래스 하나 추가**로 끝낼 수 있었다는 점이 delta 기반 Callable 설계의 확장성을 보여 줍니다. 다만 해당 조건의 구현 코드는 입력에 없어 세부 동작은 확인할 수 없습니다.

- **PR 데이터가 없는 레포의 코드 기반 관찰과 추가 조사 키워드**
  - LangGraph: 취소 후 writes 직렬화 보호(`_TimedAttemptScope` docstring)와 sync 태스크 timeout 미지원 주석이 핵심 설계 제약입니다. 추가 조사 키워드: `recursion_limit default`, `GraphRecursionError`, `TimeoutPolicy idle_timeout`, `heartbeat`, `NodeTimeoutError retry`
  - OpenAI Agents SDK: 추가 조사 키워드: `MaxTurnsExceeded`, `max_turns error handler`, `RunErrorHandlers`, `graceful max turns`
  - PydanticAI: 추가 조사 키워드: `UsageLimits default request_limit`, `RequestLimitApproachingWarning`, `AgentRetries tools output`, `deadline inherit`, `RunTimedOut`

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | AutoGen | LangGraph | OpenAI Agents SDK | PydanticAI |
|---|---|---|---|---|
| 핵심 메커니즘 | 델타 기반 조합형 `TerminationCondition` + `max_turns` + `max_tool_iterations` + 선택기 한도 | 슈퍼스텝 `recursion_limit` + `TimeoutPolicy`(run/idle) + `RetryPolicy` | `max_turns` 단일 상한 + `RunErrorHandlers` | 기본 `UsageLimits` + 카테고리별 `AgentRetries` + 상속 `deadline` |
| 판단 기준 / 트리거 | 매 응답 delta에 대한 조건 평가, 턴 수 | `step >= stop`, 벽시계 및 무진행 시간 | 턴 카운터 > `max_turns` | 요청 수(기본 50), 재시도 카테고리 예산, deadline 경과 |
| 처리 시점 | 에이전트 응답 수신 직후 | 슈퍼스텝 `tick()` 시점, 태스크 실행 중 비동기 감시 | `NextStepRunAgain` 후 다음 턴 진입 시 | 요청·재시도 시점, deadline은 실행 중 취소 |
| 기본값 안전성 | **무제한**(`None`/`None`) | 유한(25) | 유한(10) | 유한(50) + 항상 강제 |
| 우아한 종료 수단 | `ExternalTermination`, 종료 후 자동 reset | guarded writes로 취소 후 상태 오염 방지 | 핸들러로 예외를 최종 출력으로 전환 | `ctx.usage`로 예산 인지, `RequestLimitApproachingWarning`, idempotent `cancel` |
| 원본 재참조(종료 후 재개) 가능 여부 | 높음: reset 후 같은 팀 재실행, `save_state`/`load_state` | 높음: 체크포인터로 마지막 일관 상태에서 재개 | 제한적: 승인 대기용 `RunState` 직렬화는 있으나 한도 초과 재개 근거는 입력에 없음 | 입력 범위에서 근거 없음 |
| 추가 LLM 호출 비용 | 종료 평가 자체는 0. Selector는 최대 `max_selector_attempts`회 추가 호출 | 0 (타임아웃 후 재시도 시 재호출 발생) | 0 (핸들러가 LLM을 부르면 추가) | 0 (적응형 capability 구현에 따라 다름) |
| 예상 위험 / 실패 모드 | 설정 누락 시 무한 실행, 하드 취소 후 다음 run 즉시 종료 | 깊은 정상 그래프의 조기 종료, 짧은 idle로 느린 LLM 중단, sync 노드 timeout 불가 | 10턴 부족으로 조기 절단, 토큰·시간 축 부재 | live 한도 객체 오변경, 50 부족, Doom Loop는 한도까지 방치 |

- **아키텍처 선택 가이드 (If-Then):**
  - **If** 멀티에이전트 대화이고 종료 기준이 도메인 이벤트("APPROVE" 텍스트, 특정 에이전트 발화, 외부 신호)라면 **Then** AutoGen식 조합형 종료 조건을 쓰십시오. 단, 반드시 `max_turns` 같은 하드 상한을 OR로 함께 거십시오.
  - **If** 외부 API나 장시간 LLM 호출 때문에 "스텝은 안 늘었는데 시간만 흐르는" 장애가 주된 위험이라면 **Then** LangGraph식 run + idle 이중 타임아웃을 도입하고, 취소 시 부분 write를 차단하십시오.
  - **If** 단일 에이전트이고 "최악의 실행 길이 보장 + 사용자에게 뭐라도 돌려주기"가 목표라면 **Then** OpenAI SDK식 `max_turns` + 에러 핸들러(부분 결과 반환)가 가장 저비용입니다.
  - **If** 서브에이전트 위임이 있고 비용과 시간 SLA가 계약으로 존재한다면 **Then** PydanticAI식 기본 강제 사용량 한도와 단조 감소 deadline을 쓰십시오.
  - **If** 위 조건이 둘 이상 겹친다면(대부분의 프로덕션) **Then** 하이브리드로 가십시오.
    - 하드 상한: 턴, 요청, deadline을 OR로 조합합니다.
    - 소프트 신호: 예산 80% 도달 시 에이전트에게 "마무리하라"는 지시를 주입합니다.
    - 종료 핸들러: 부분 결과를 반환합니다.
    - 일관성 보장: 체크포인트 또는 reset을 계층화합니다.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오: 장애 RCA(근본 원인 분석) 에이전트**

알람이 발생하면 에이전트가 로그 검색, 메트릭 조회, 배포 이력, 트레이스 조회 도구를 반복 호출해 원인 가설을 좁힙니다. 필요하면 "DB 전문 서브에이전트"에 위임합니다. 운영 요구사항은 다음과 같습니다.

- 온콜 엔지니어에게 **90초 내** 1차 리포트를 전달합니다.
- 인시던트당 LLM 비용 상한은 \$0.50입니다.
- 끊기더라도 "현재까지 수집한 증거와 유력 가설"은 반드시 전달합니다.

**비교 실험군 설계:**

- **Baseline (A):** `max_iterations = 10` 단일 한도이며, 초과 시 예외로 실패 처리합니다.
- **후보 B (OpenAI SDK 방식):** `max_turns = 10` + `RunErrorHandlers`. 초과 시 핸들러가 지금까지의 도구 결과를 템플릿으로 요약한 부분 리포트를 반환합니다. 추가 LLM 호출은 없습니다.
- **후보 C (LangGraph + PydanticAI 방식):** `recursion_limit` + 요청 한도 30 + 전체 deadline 90초. 서브에이전트는 부모 deadline을 상속하고 앞당기기만 허용합니다. 도구 노드에는 `run_timeout = 20s`, `idle_timeout = 8s`를 걸어 멈춘 로그 쿼리를 끊습니다.
- **하이브리드 (D):** C의 하드 한도(요청 30, 토큰 누적 상한, deadline 90초, 서브에이전트 상속)에 다음을 더합니다.
  - ① **소프트 예산 신호:** 요청 또는 시간 예산의 75% 소진 시 시스템 메시지로 "남은 예산 N, 지금부터 추가 탐색 없이 결론을 정리하라"를 주입합니다. PydanticAI의 `ctx.usage` 노출과 `RequestLimitApproachingWarning` 아이디어를 응용한 것입니다.
  - ② **하드 한도 도달 시 우아한 종료:** B의 핸들러로 부분 리포트를 반환합니다.
  - ③ **구조적 루프 차단:** AutoGen의 `allow_repeated_speaker`를 응용해, 같은 도구·같은 인자 해시가 직전에 호출됐으면 도구 실행 대신 "이미 동일 결과 있음" 관찰을 반환합니다.
  - ④ **상태 일관성:** 종료 시 체크포인트를 커밋하고 조건 상태를 reset해, 온콜이 "계속"을 누르면 이어서 실행합니다.

**측정 지표:**

- RCA 정확도: 사후 확정된 원인과 Top-1/Top-3 가설 일치율
- **유효 응답률:** 사용자가 아무 결과도 받지 못한 비율의 역수
- 인시던트당 토큰과 비용의 평균 및 p99
- 종료까지 p95 지연
- 동일 도구·동일 인자 재호출 횟수
- 한도 도달 종료 비율과 자연 종료 비율

**반증 가능 가설:**

1. **H1 (우아한 종료):** B는 A 대비 정확도 저하 없이 유효 응답률을 15%p 이상 높인다. 한도 도달 케이스에서 부분 리포트의 Top-3 적중률이 30% 미만이면 "부분 결과도 가치 있다"는 전제가 반증됩니다.
2. **H2 (시간 축):** C는 A 대비 p95 지연을 90초 이내로 수렴시킨다. idle_timeout으로 인한 정상 호출 오중단이 전체 도구 호출의 2%를 넘으면 idle 임계값 설계가 반증됩니다.
3. **H3 (소프트 예산 신호):** D는 C 대비 한도 도달 종료 비율을 50% 이상 줄이고, 비용 p99를 20% 이상 낮춘다. 소프트 신호 주입 후 Top-1 정확도가 C보다 5%p 이상 떨어지면 "조기 정리 지시가 탐색을 너무 일찍 멈추게 한다"는 부작용이 확인됩니다.
4. **H4 (구조적 루프 차단):** D의 동일 도구·인자 재호출 횟수는 C 대비 70% 이상 감소한다. 감소하지 않는다면 루프의 주원인이 "완전 동일 반복"이 아니라 "쿼리만 살짝 바꾼 유사 반복"이라는 뜻입니다. 이 경우 인자 해시 대신 의미 유사도(임베딩 거리) 기반의 근사 중복 탐지로 설계를 바꿔야 합니다.

**실험 운영 메모:**

- 과거 인시던트 리플레이 세트를 쓰십시오. 사후 원인이 확정된 건 최소 200건이 필요하며, 도구 응답은 녹화본으로 고정합니다. 그래야 실험군 간 차이가 한도 정책에서만 나옵니다.
- 지연 실험(H2)은 녹화본만으로는 부족합니다. 도구 응답에 지연과 무응답을 인위적으로 주입하는 카오스 변형 세트를 따로 두십시오. 예를 들어 5%는 30초 지연, 2%는 무응답으로 설정합니다.
- 모든 실험군에서 **종료 사유**(`natural`, `turn_limit`, `request_limit`, `deadline`, `idle_timeout`, `dedup_block`)를 구조화 로그로 남기십시오. 원인별로 나눠 보지 않으면 H3, H4를 검증할 수 없습니다.

## 6. 적용 조건 및 남은 한계

### 엣지 케이스

1. **"느리지만 정상"과 "멈춤"의 구분 실패**
   - idle 감시는 진행 신호에 의존합니다.
   - 스트리밍을 지원하지 않는 모델 엔드포인트나 LangChain 콜백을 거치지 않는 순수 HTTP 호출은 응답이 올 때까지 진행 신호가 없습니다. 그러면 정상 호출도 `idle_timeout`에 걸립니다.
   - 📌 **개발자 직접 근거:** LangGraph `_retry.py` L270-308의 `_IdleProgressCallbackHandler`는 콜백 이벤트를 진행 신호로 변환합니다. `refresh_on='heartbeat'` 모드에서는 사용자가 `runtime.heartbeat()`를 직접 호출해야 합니다.
   - 🧠 **AI 코드 추론:** 콜백 경로 밖의 I/O에는 heartbeat를 수동으로 넣어야 합니다. 그렇지 않다면 해당 노드는 idle 대신 run timeout만 걸어야 안전합니다.
2. **sync 코드 경로는 시간 한도의 사각지대**
   - 📌 **개발자 직접 근거:** LangGraph `func/__init__.py` L162-169에 *"Supported only for async tasks; sync tasks cannot be safely cancelled in-process"*라고 명시되어 있습니다.
   - 🧠 **AI 코드 추론:** 레거시 SDK가 블로킹 호출을 한다면 프로세스 격리(별도 워커와 하드 kill)나 클라이언트 레벨 소켓 타임아웃으로 보완해야 합니다. 프레임워크의 deadline만 믿으면 안 됩니다.
3. **하드 취소 후 재실행이 즉시 종료되거나 오염된 상태에서 시작**
   - 📌 **개발자 직접 근거:** AutoGen `_base_group_chat.py` L260-263은 `CancellationToken`이 팀을 불일치 상태로 남길 수 있다고 경고하고, `ExternalTermination`을 쓰라고 권장합니다.
   - 🧠 **AI 코드 추론:** [_magentic_one_orchestrator.py (L138-144)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L138-L144)처럼 "이미 terminated" 상태를 검사하는 경로가 있습니다. 따라서 reset이 누락된 채 재실행하면 사용자 입장에서는 "아무 일도 안 하고 끝나는" 증상으로 나타날 수 있습니다.
4. **한도 단위의 불일치**
   - 🧠 **AI 코드 추론:** 각 프레임워크의 숫자 한도는 같은 것을 세지 않습니다.
     - LangGraph `recursion_limit`는 슈퍼스텝을 셉니다.
     - OpenAI SDK `max_turns`는 모델 턴을 셉니다.
     - PydanticAI `request_limit`는 모델 요청을 셉니다.
     - AutoGen `max_turns`는 팀 발화 턴을 셉니다.
   - 같은 "10"이라도 실제 허용되는 작업량이 다릅니다. 프레임워크를 옮기거나 하이브리드로 조합할 때 숫자를 그대로 복사하면 조기 절단이나 과다 허용이 생깁니다.
5. **위임 체인의 예산 누수**
   - 🧠 **AI 코드 추론:** 시간은 PydanticAI의 단조 감소 deadline으로 상속됩니다([_run_context.py (L297-320)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_run_context.py#L297-L320)).
   - 반면 요청·토큰 예산은 서브에이전트에 사용량 객체를 명시적으로 넘기지 않으면 각자 기본 한도로 새로 시작할 수 있습니다. 이 경우 "한도의 곱" 문제가 비용 축에서 재발합니다.
   - 입력 범위에서 사용량 자동 합산이 보장된다는 근거는 없습니다. 반드시 통합 테스트로 확인하십시오.

### 프로덕션 체크리스트

- [ ] **무제한 기본값 제거:** 모든 루프에 최소 하나의 하드 상한이 있습니다. 특히 AutoGen 팀은 `termination_condition`과 `max_turns`가 모두 `None`이면 배포를 차단하는 린트나 팩토리 가드를 둡니다.
- [ ] **세 축 동시 적용:** 횟수(턴·요청), 비용(토큰·금액), 시간(전체 deadline과 도구별 idle/run)을 OR로 걸었습니다. 서브에이전트는 시간과 비용 예산을 상속받으며 더 줄일 수만 있습니다.
- [ ] **우아한 종료 경로 검증:** 한도 도달 시 사용자는 예외 스택이 아니라 부분 결과와 종료 사유를 받습니다. 핸들러 출력이 정상 출력과 같은 스키마 검증을 통과합니다.
- [ ] **상태 일관성:** 취소·타임아웃 이후 체크포인트나 대화 스레드에 부분 write가 남지 않습니다. 재실행 전 종료 조건이 reset됩니다. 카오스 테스트(도구 무응답 주입)로 이를 확인했습니다.
- [ ] **관측성:** 종료 사유, 소진 예산 비율, 동일 호출 재시도 횟수를 메트릭으로 수집합니다. "한도 도달 종료 비율" 대시보드에 알람 임계값이 있습니다. 이 비율이 오르면 한도가 아니라 프롬프트나 도구 품질을 먼저 의심합니다.

### 남은 한계

- 네 프레임워크 모두 **같은 행동을 반복하는 Doom Loop를 직접 탐지하는 내장 로직**이 제공된 코드 범위에 없습니다. 한도는 루프를 "끝내 줄" 뿐 "알아차리지" 못합니다. 그 사이에 소모되는 비용은 실험 D의 중복 차단기처럼 애플리케이션 레이어에서 막아야 합니다.
- 소프트 예산 신호(75% 시점 "마무리하라" 주입)가 실제로 모델 행동을 바꾸는지는 모델과 프롬프트에 의존합니다. 따라서 보장이 아니라 확률적 완화책입니다.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. "`max_iterations`를 넉넉히 50으로 잡으면 되지 않나요? 왜 굳이 여러 축이 필요합니까?"**

- **모범 사고 흐름:**
  1. 스텝 한도는 **반복 횟수**만 제한하고 **비용과 시간**은 제한하지 못합니다. 이 둘은 스텝 수와 비례하지 않습니다.
     - 비용: 한 스텝의 컨텍스트가 100k 토큰이면 5스텝만으로 예산이 터집니다.
     - 시간: 외부 API가 멈추면 스텝 카운터는 그대로인데 SLA가 깨집니다.
  2. 한도를 올리면 정상 작업의 조기 절단은 줄지만, 비정상 루프의 최악 비용은 선형으로 커집니다. 한도 하나로는 두 위험을 동시에 낮출 수 없다는 것이 핵심 트레이드오프입니다.
  3. 그래서 축을 분리합니다. 횟수 상한은 넉넉하게 두고, 시간(deadline·idle)과 비용(요청·토큰)은 SLA에서 역산해 빡빡하게 겁니다. LangGraph의 run/idle 이중 타임아웃과 PydanticAI의 기본 `UsageLimits`가 각 축의 대표 구현입니다.

**Q2. "idle_timeout과 run_timeout을 둘 다 두는 이유는? 하나로 충분하지 않나요?"**

- **모범 사고 흐름:**
  1. run_timeout만 쓰는 경우를 봅시다. 긴 리포트를 정상적으로 스트리밍 중인 LLM과 소켓이 멈춘 호출을 구분하지 못합니다. 멈춘 호출을 빨리 끊으려고 run을 짧게 잡으면 정상적인 긴 생성이 잘립니다.
  2. idle만 쓰는 경우는 반대입니다. 진행 신호가 조금씩이라도 계속 오는 호출(토큰을 아주 느리게 뱉는 모델, 끝없이 페이지네이션하는 도구)은 영원히 끊기지 않습니다.
  3. 따라서 "멈춤 감지(idle, 짧게)"와 "절대 상한(run, 길게)"을 함께 둡니다. 비용은 진행 신호 계측의 결합도입니다. LangGraph는 LangChain 콜백을 재사용해 이 비용을 낮췄습니다. 대신 콜백 밖의 I/O는 `heartbeat()`를 수동으로 넣어야 합니다.
  4. 추가 포인트로, 타임아웃의 진짜 난이도는 끊는 것보다 **끊긴 뒤 상태**에 있습니다. 취소된 백그라운드 태스크가 경계 이후 write를 남기지 못하게 직렬화한 `_TimedAttemptScope` 설계를 언급하면 시니어 시그널이 됩니다.

**Q3. "서브에이전트가 또 서브에이전트를 부르는 구조에서 예산은 어떻게 나누겠습니까?"**

- **모범 사고 흐름:**
  1. 각 에이전트가 독립 한도를 가지면 전체 소모량은 깊이와 분기 수의 곱으로 커집니다. 로컬 한도의 합은 글로벌 보장이 되지 못합니다.
  2. 시간은 **절대 시각(deadline) 전파**가 정답에 가깝습니다. 상대 timeout을 넘기면 각 레벨이 시계를 리셋합니다. PydanticAI처럼 자식은 부모 deadline을 상속하고 더 앞당기기만 하게 하면, 어떤 자식도 부모 예산을 우회할 수 없습니다.
  3. 비용과 요청은 **공유 카운터**(부모 사용량 객체 전달)와 **할당(sub-budget)** 사이의 트레이드오프입니다.
     - 공유 카운터는 전체 상한이 정확하지만, 먼저 실행된 자식이 예산을 다 써 버리는 기아 문제가 생깁니다.
     - 할당은 공정하지만, 남는 예산이 회수되지 않아 낭비가 생깁니다.
  4. 실무 답변은 다음과 같습니다. 전체 상한은 공유 카운터로 강제하고, 자식에게는 "남은 예산의 x%까지"라는 소프트 상한을 함께 넘깁니다. 자식이 예산을 인지할 수 있도록 PydanticAI처럼 `RunContext`로 노출합니다.

**Q4. "한도에 걸렸을 때 예외를 던지는 게 맞습니까, 부분 결과를 돌려주는 게 맞습니까?"**

- **모범 사고 흐름:**
  1. 정답은 계층에 따라 다르다는 것입니다.
     - **라이브러리 기본값**은 예외(fail-fast)가 맞습니다. 프레임워크는 도메인에서 "부분 결과"가 무엇인지 모르기 때문입니다.
     - **애플리케이션 경계**에서는 부분 결과로 변환해야 합니다. OpenAI SDK가 `MaxTurnsExceeded`를 기본으로 던지면서 `RunErrorHandlers`로 변환을 위임하고, 핸들러 출력도 최종 출력 검증을 통과시키는 구조가 이 분리의 예입니다.
  2. 부분 결과의 위험은 **불완전한 답이 완전한 답처럼 보이는 것**입니다. 그래서 반드시 종료 사유와 신뢰도("예산 소진으로 탐색 중단, 가설 2개 미검증")를 출력 계약에 포함해야 합니다.
  3. 부분 결과를 LLM으로 다시 요약하면 품질은 오르지만 예산을 이미 초과한 상태에서 추가 비용과 지연이 생깁니다. 대안은 두 가지입니다. 템플릿 기반 요약을 쓰거나, 소프트 신호로 예산의 일부(예: 마지막 10%)를 "마무리 전용"으로 예약해 두는 것입니다.
  4. 마지막으로, 검증 가능한 주장으로 끝맺으십시오. 실험 설계의 H1처럼 "한도 도달 케이스에서 부분 결과의 실사용 가치"를 지표로 측정해 정책을 결정합니다.
