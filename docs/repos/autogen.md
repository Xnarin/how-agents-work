---
repo_id: "autogen"
title: "AutoGen"
github: "microsoft/autogen"
commit_sha: "8390985108cb1e3881f5f7297765758d8ad2540c"
chapters: ["08", "06", "07", "14"]
---

# AutoGen 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [microsoft/autogen](https://github.com/microsoft/autogen)
- **분석 기준 커밋:** [`8390985108cb`](https://github.com/microsoft/autogen/tree/8390985108cb1e3881f5f7297765758d8ad2540c)

## 핵심 아키텍처 요약
AutoGen AgentChat은 Core API의 `SingleThreadedAgentRuntime` 위에서 동작하는 토픽 기반 pub/sub 멀티에이전트 프레임워크입니다. `BaseGroupChat`은 팀마다 UUID(`_team_id`)로 그룹·참가자·매니저·출력 토픽을 따로 만들고, 각 참가자를 `ChatAgentContainer`로 감싸 런타임에 등록합니다. 다음 발화자는 `BaseGroupChatManager`의 하위 클래스가 `select_speaker`로 정하며, 하위 클래스마다 방식이 다릅니다. RoundRobin은 인덱스 순환, Selector는 LLM과 사용자 함수, Swarm은 `HandoffMessage`, MagenticOne은 Task/Progress Ledger를 씁니다. 종료는 메시지 델타마다 평가되는 조합형 `TerminationCondition`과 `max_turns`가 맡고, 모든 매니저와 에이전트는 Pydantic `BaseState` 기반 `save_state`/`load_state`로 대화 스레드와 라우팅 커서를 직렬화해 재개할 수 있습니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `BaseGroupChat` | AgentChat 팀과 Core 런타임을 잇는 기반 클래스. 팀별 토픽을 구성하고 참가자와 매니저를 등록하며 run/pause/resume/reset을 담당 | [_base_group_chat.py](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py) |
| `SwarmGroupChatManager / Swarm` | 가장 최근 `HandoffMessage.target`을 다음 발화자로 고르는 핸드오프 기반 라우터 | [_swarm_group_chat.py](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py) |
| `SelectorGroupChatManager` | selector_func → candidate_func → LLM 선택 순으로 다음 발화자를 결정하고, 연속 발화 제한과 선택 재시도 한도를 적용 | [_selector_group_chat.py](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py) |
| `MagenticOneOrchestrator` | facts/plan Ledger를 만들어 외부 루프로 작업을 위임·재계획하는 오케스트레이터. n_rounds/n_stalls를 추적 | [_magentic_one_orchestrator.py](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py) |
| `RoundRobinGroupChatManager` | `_next_speaker_index`를 순환시키는 가장 단순한 라우터. 중첩 팀을 참가자로 받을 수 있음 | [_round_robin_group_chat.py](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_round_robin_group_chat.py) |
| `State models (BaseState 계층)` | type/version 필드를 가진 Pydantic 상태 스키마. 매니저별 라우팅 커서(next_speaker_index, previous_speaker, current_speaker, n_stalls 등)를 정의 | [_states.py](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/state/_states.py) |
| `SingleThreadedAgentRuntime` | 단일 asyncio 큐로 Publish/Send/Response 엔벨로프를 수신 순서대로 전달하는 Core 런타임 | [_single_threaded_agent_runtime.py](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-core/src/autogen_core/_single_threaded_agent_runtime.py) |
| `AssistantAgent` | 도구 호출, 핸드오프, max_tool_iterations 반복 루프를 수행하는 기본 LLM 에이전트 | [_assistant_agent.py](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py) |
| `CodeExecutorAgent` | 코드 실행 전 `approval_func`로 ApprovalRequest/ApprovalResponse 승인 게이트를 거치는 실험적 에이전트 | [_code_executor_agent.py](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_code_executor_agent.py) |

## 추출된 핵심 메커니즘

### [Ch.08] HandoffMessage 하나로 라우팅과 컨텍스트 전달을 함께 처리하는 Swarm
Swarm은 별도의 라우터 LLM 없이 스레드를 역순으로 훑어 마지막 `HandoffMessage.target`을 다음 발화자로 정합니다. 핸드오프가 없으면 현재 발화자가 계속 말합니다. 핸드오프 직전에 실행된 도구 호출과 결과는 `HandoffMessage.context`에 담겨 대상 에이전트에게 넘어갑니다. 재개 시에는 최신 핸드오프의 target이 유효한 참가자인지 검증합니다.

**동작 흐름:**
- AssistantAgent가 handoffs 설정에 따라 핸드오프 도구 호출 → 같은 턴의 다른 도구 호출을 먼저 실행 → `HandoffMessage`(context에 도구 호출/결과 포함)를 chat_message로 반환
- SwarmGroupChatManager.select_speaker: thread가 비면 `_current_speaker`(초기값은 participants[0]) 반환
- 아니면 reversed(thread)에서 첫 HandoffMessage를 찾아 `_current_speaker = message.target`로 갱신, assert로 참가자 여부 확인
- 핸드오프가 없으면 `_current_speaker` 유지
- 재시작 시 validate_group_state가 새 task 또는 기존 스레드의 최신 HandoffMessage target을 검사하고, 유효하지 않으면 ValueError

**핵심 파라미터/상수:** `handoffs: List[HandoffBase | str] (AssistantAgentConfig)`, `SwarmManagerState.current_speaker`, `self._current_speaker = self._participant_names[0]`

**실제 구현 코드:**
- [_swarm_group_chat.py (L82-L98)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L82-L98) — `SwarmGroupChatManager.select_speaker`: 역순 탐색으로 최신 HandoffMessage.target을 다음 발화자로 선택
- [_swarm_group_chat.py (L47-L73)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L47-L73) — `SwarmGroupChatManager.validate_group_state`: 재개 시 새 task나 기존 스레드의 핸드오프 target 유효성 검증
- [_assistant_agent.py (L163-L172)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L163-L172) — `AssistantAgent (Hand off behavior docstring)`: 핸드오프 전 도구 실행, context 전달, 다중 핸드오프 시 첫 번째만 실행
- [_selector_group_chat.py (L133-L145)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L133-L145) — `SelectorGroupChatManager._add_messages_to_context`: HandoffMessage.context의 LLM 메시지를 모델 컨텍스트에 먼저 펼친 뒤 본 메시지를 추가

- 📌 **개발자 직접 근거:** _swarm_group_chat.py L71-72 주석: 'The latest handoff message should always target a valid participant. Do not look past the latest handoff message.' / _assistant_agent.py L166-172 docstring: 핸드오프 전에 도구 호출이 실행되고 그 결과가 HandoffMessage.context로 대상 에이전트에 전달되며, 다중 핸드오프 시 첫 번째만 실행되므로 parallel tool calls 비활성화를 권장 / _swarm_group_chat.py L56, L66-69 에러 메시지: HandoffTermination에서 재개할 때 유효한 target을 가진 HandoffMessage를 새 task로 주라고 안내
- 🧠 **AI 코드 추론:** 라우팅 결정권을 각 에이전트에 분산해 중앙 매니저는 상태 기계 역할만 하도록 단순화한 설계로 보임 / 컨텍스트 전달 범위를 '핸드오프 직전 도구 호출/결과'로 한정해, 전체 히스토리는 그룹 스레드 브로드캐스트로 공유하고 핸드오프 전용 증분만 덧붙이는 2층 구조 / assert 기반 검증과 validate_group_state를 함께 써서, 런타임 중 위반은 버그로 보고 재개 시 입력 오류는 사용자 오류로 구분함

### [Ch.08] Facts/Plan Ledger 기반 MagenticOne 오케스트레이터의 위임 루프
MagenticOneOrchestrator는 시작할 때 LLM으로 사실 수집(GATHER FACTS)과 계획 수립(CREATE A PLAN)을 차례로 수행해 Task Ledger를 만들고 외부 루프에 들어갑니다. 에이전트 응답이 올 때마다 종료 조건을 평가한 뒤 `_orchestrate_step`으로 다음 단계를 정합니다. 정체 횟수(n_stalls)와 라운드 수(n_rounds)를 상태로 유지하고, 최대 정체 한도 `max_stalls`를 받아 진척 없는 루프에 대비합니다.

**동작 흐름:**
- handle_start: 이미 terminated면 StopMessage로 조기 종료
- messages를 합쳐 `_task` 생성 → ORCHESTRATOR_TASK_LEDGER_FACTS_PROMPT로 `_facts` 생성
- ORCHESTRATOR_TASK_LEDGER_PLAN_PROMPT(team 설명 포함)로 `_plan` 생성
- `_n_stalls = 0` → `_reenter_outer_loop(cancellation_token)`
- handle_agent_response: inner_messages와 chat_message로 delta 구성 → termination_condition(delta) 평가 → 미종료면 `_orchestrate_step`
- 예외 발생 시 SerializableException으로 감싸 `_signal_termination_with_error` 후 다시 raise

**핵심 파라미터/상수:** `max_stalls: int`, `self._max_json_retries = 10`, `self._n_rounds, self._n_stalls`, `final_answer_prompt (기본 ORCHESTRATOR_FINAL_ANSWER_PROMPT)`

**실제 구현 코드:**
- [_magentic_one_orchestrator.py (L91-L99)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L91-L99) — `MagenticOneOrchestrator.__init__`: max_stalls, _max_json_retries = 10, Ledger 필드 초기화
- [_magentic_one_orchestrator.py (L134-L190)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L134-L190) — `MagenticOneOrchestrator.handle_start`: 조기 종료 검사 → facts 수집 → plan 수립 → 외부 루프 진입
- [_magentic_one_orchestrator.py (L192-L220)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L192-L220) — `MagenticOneOrchestrator.handle_agent_response`: delta 기반 종료 평가 후 _orchestrate_step 호출, 예외를 직렬화해 종료 신호

- 📌 **개발자 직접 근거:** _magentic_one_orchestrator.py L156-158 주석: 'Outer Loop for first time / Create the initial task ledger' / L163-164 주석: '1. GATHER FACTS - create a closed book task and generate a response and update the chat history', L176-177: '2. CREATE A PLAN - plan based on available information' / L248 docstring: 'Not used in this orchestrator, we select next speaker in _orchestrate_step.'
- 🧠 **AI 코드 추론:** closed-book 사실 수집을 먼저 해서 계획 단계의 환각을 줄이고, 이후 재계획 때 facts update 프롬프트로 지식을 갱신하는 2단 루프 구조로 추정 / n_stalls를 상태에 포함한 것은 정체 감지를 재개 이후에도 이어가 Doom Loop 탈출 판단의 연속성을 유지하려는 의도 / 예외를 SerializableException으로 바꿔 output queue로 흘려보내 run_stream 소비자가 오류를 받도록 함

### [Ch.06] 델타 기반 조합형 TerminationCondition과 다층 반복 한도
팀 수준에서는 매 응답의 메시지 델타로 `TerminationCondition`을 평가하고, 별도로 `max_turns` 상한을 둡니다. 종료 조건이 발화하면 즉시 reset한 뒤 종료 신호를 보내므로 같은 팀을 다시 run할 수 있습니다. 에이전트 수준의 `max_tool_iterations`(ge=1)와 Selector의 `max_selector_attempts`, `allow_repeated_speaker`가 내부 반복을 따로 제한합니다.

**동작 흐름:**
- BaseGroupChat 생성 시 termination_condition과 max_turns를 매니저 팩토리에 주입
- 에이전트 응답 수신 → delta = inner_messages + chat_message
- stop_message = await termination_condition(delta) → 값이 있으면 termination_condition.reset() → _signal_termination(stop_message)
- 재시작 시 이미 terminated 상태면 'The group chat has already terminated.' StopMessage로 즉시 종료
- Selector: previous_speaker가 있고 allow_repeated_speaker=False면 후보에서 제외 → `while num_attempts < max_attempts`로 LLM 선택 재시도
- AssistantAgent: 모델이 텍스트를 반환하거나 max_tool_iterations에 도달하면 도구 루프 종료

**핵심 파라미터/상수:** `max_turns: int | None (기본 None = 무제한)`, `max_tool_iterations: int = Field(default=1, ge=1)`, `max_selector_attempts`, `allow_repeated_speaker`, `termination_condition 기본 None ('the group chat will run indefinitely')`

**실제 구현 코드:**
- [_magentic_one_orchestrator.py (L138-L144)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L138-L144) — `handle_start (early stop)`: 이미 종료된 조건이면 StopMessage로 즉시 종료
- [_magentic_one_orchestrator.py (L206-L213)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L206-L213) — `handle_agent_response (termination check)`: 델타로 종료 조건 평가 → reset → 종료 신호
- [_selector_group_chat.py (L194-L217)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L194-L217) — `SelectorGroupChatManager.select_speaker`: 연속 발화자 제외와 단일 후보 시 LLM 호출 생략
- [_selector_group_chat.py (L247-L249)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L247-L249) — `SelectorGroupChatManager._select_speaker`: max_attempts까지 LLM 발화자 선택 재시도
- [_assistant_agent.py (L85-L85)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L85-L85) — `AssistantAgentConfig.max_tool_iterations`: 도구 반복 상한 (기본 1, 최소 1)
- [_base_group_chat.py (L254-L263)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L254-L263) — `BaseGroupChat.run docstring`: 종료 후 reset, 우아한 중단에는 ExternalTermination 권장

- 📌 **개발자 직접 근거:** PR #688: 'There are a lot of ask for having more control on speaker selection... A parameter allow_repeat_speaker is also added' / _base_group_chat.py L260-263: 'Setting the cancellation token potentially put the team in an inconsistent state... To gracefully stop the team, use ExternalTermination instead.' / _swarm_group_chat.py L146: 'Without a termination condition, the group chat will run indefinitely.' / _assistant_agent.py L146: 'The agent stops when either the model returns a text response (instead of tool calls) or the maximum number of iterations is reached.'
- 🧠 **AI 코드 추론:** 종료 조건을 Callable 객체로 만들고 델타만 넘기는 설계 덕분에 MaxMessage, TextMention 같은 조건을 조합 연산자로 엮기 쉬움 / max_tool_iterations 기본값을 1로 둔 것은 에이전트 내부 루프를 보수적으로 막고 반복 제어를 팀 레벨 종료 조건에 맡기려는 의도로 보임 / allow_repeated_speaker는 한 에이전트가 자기 자신을 계속 선택하는 독백형 루프를 구조적으로 막는 간접적 Doom Loop 완화책

### [Ch.07] 버전 태그가 붙은 Pydantic 상태로 라우팅 커서까지 직렬화해 재개
모든 상태는 `type`과 `version` 필드를 가진 `BaseState`를 상속합니다. 그룹챗 매니저는 `message_thread`(msg.dump())와 `current_turn`에 더해 매니저별 라우팅 커서를 저장합니다. 복원할 때는 `MessageFactory.create`로 메시지 타입을 다시 만들고, Selector는 모델 컨텍스트까지 재구성합니다. HandoffTermination으로 멈춘 Swarm은 사람이 새 HandoffMessage를 주면 이어서 실행됩니다.

**동작 흐름:**
- save_state: SwarmManagerState(message_thread=[msg.dump()], current_turn, current_speaker).model_dump()
- 외부 저장소(JSON 등)에 보관
- load_state: XxxManagerState.model_validate(state) → message_factory.create(message)로 메시지 객체 복원
- Selector는 `_add_messages_to_context`로 BaseChatMessage를 모델 컨텍스트에 다시 주입
- run(task=None)으로 이전 작업 이어가기, Swarm은 validate_group_state로 재개 입력 검증

**핵심 파라미터/상수:** `BaseState.version = '1.0.0'`, `RoundRobinManagerState.next_speaker_index`, `SelectorManagerState.previous_speaker`, `SwarmManagerState.current_speaker`, `MagenticOneOrchestratorState: task/facts/plan/n_rounds/n_stalls`, `ChatAgentContainerState.message_buffer`, `SocietyOfMindAgentState.inner_team_state`

**실제 구현 코드:**
- [_states.py (L6-L80)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/state/_states.py#L6-L80) — `BaseState 계층`: 팀·매니저·에이전트·컨테이너별 상태 스키마 정의
- [_swarm_group_chat.py (L100-L112)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L100-L112) — `SwarmGroupChatManager.save_state/load_state`: 스레드와 current_speaker 직렬화/복원
- [_selector_group_chat.py (L116-L131)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L116-L131) — `SelectorGroupChatManager.save_state/load_state`: 복원 시 모델 컨텍스트 재구성
- [_round_robin_group_chat.py (L58-L70)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_round_robin_group_chat.py#L58-L70) — `RoundRobinGroupChatManager.save_state/load_state`: next_speaker_index 커서 보존
- [_magentic_one_orchestrator.py (L225-L245)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L225-L245) — `MagenticOneOrchestrator.save_state/load_state`: Ledger와 정체 카운터까지 영속화

- 📌 **개발자 직접 근거:** _states.py L7 docstring: 'Base class for all saveable state' / _base_group_chat.py L59-61 docstring: 'handles high-level features like running, pausing, resuming, and resetting the team.' / _base_group_chat.py L291 예시 주석: 'Run the team again without a task to continue the previous task.' / _swarm_group_chat.py L66-69: HandoffTermination에서 재개할 때 유효한 target의 HandoffMessage를 새 task로 주라는 안내 / PR #4005: 'AgentState: persistent state for agents'
- 🧠 **AI 코드 추론:** 메시지를 객체가 아닌 dump() dict로 저장하고 MessageFactory로 타입을 복원하게 해, 저장 포맷과 런타임 클래스를 분리했음 / 각 매니저가 최소한의 라우팅 커서만 추가로 저장하도록 BaseGroupChatManagerState를 상속하는 구조는 새 팀 타입을 추가할 때의 비용을 낮춤 / HITL을 'HandoffTermination으로 종료 → 상태 보존 → 사람 응답을 HandoffMessage로 재입력'이라는 종료-재개 패턴으로 풀어, 실행 중 블로킹 대기 없이 장기 대기를 지원

### [Ch.14] 팀 UUID로 격리한 토픽 pub/sub와 단일 큐 순차 전달 런타임
BaseGroupChat은 인스턴스마다 `_team_id`(uuid4)를 만들어 그룹·매니저·참가자·출력 토픽 이름에 붙입니다. 이렇게 하면 같은 런타임 안에서도 팀 간 메시지가 섞이지 않습니다. `SingleThreadedAgentRuntime`은 하나의 asyncio Queue로 엔벨로프를 수신 순서대로 꺼내 처리합니다. 기본 내장 런타임은 `ignore_unhandled_exceptions=False`로 만들어 백그라운드 예외를 숨기지 않습니다.

**동작 흐름:**
- __init__: _team_id = uuid4 → group_topic_{id}, {manager}_{id}, {participant}_{id}, output_topic_{id} 생성
- _init: 각 참가자를 ChatAgentContainer로 register → 자기 토픽과 그룹 토픽 구독
- 매니저를 register → 자기 토픽, 그룹 토픽, 출력 토픽 구독
- 런타임 RunContext._run이 `_process_next()`로 큐를 반복 소비
- stop_when_idle: message_queue.join() 후 shutdown

**핵심 파라미터/상수:** `self._team_id = str(uuid.uuid4())`, `SingleThreadedAgentRuntime(ignore_unhandled_exceptions=False)`, `PublishMessageEnvelope / SendMessageEnvelope / ResponseMessageEnvelope`, `intervention_handlers (DropMessage)`

**실제 구현 코드:**
- [_base_group_chat.py (L105-L142)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L105-L142) — `BaseGroupChat.__init__`: team_id 기반 토픽 생성과 내장 런타임 예외 정책
- [_base_group_chat.py (L191-L245)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L191-L245) — `BaseGroupChat._init`: 참가자와 매니저 등록 및 TypeSubscription 구성
- [_single_threaded_agent_runtime.py (L99-L129)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-core/src/autogen_core/_single_threaded_agent_runtime.py#L99-L129) — `RunContext`: 큐 소비 루프와 stop/stop_when_idle/stop_when
- [_single_threaded_agent_runtime.py (L149-L158)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-core/src/autogen_core/_single_threaded_agent_runtime.py#L149-L158) — `SingleThreadedAgentRuntime docstring`: 단일 큐 수신 순서 전달, 고동시성 부적합 명시
- [_assistant_agent.py (L117-L120)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L117-L120) — `AssistantAgent warning`: 에이전트 인스턴스의 비 thread-safe 경고
- [_assistant_agent.py (L145-L145)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L145-L145) — `AssistantAgent (tool call behavior)`: 다중 도구 호출을 동시 실행하며, 비활성화는 모델 클라이언트 설정으로

- 📌 **개발자 직접 근거:** _base_group_chat.py L105-108 주석: 'The team ID is a UUID that is used to identify the team and its participants in the agent runtime. It is used to create unique topic types for each participant.' / _base_group_chat.py L140 주석: 'Background exceptions must not be ignored as it results in non-surfaced exceptions and early team termination.' / _single_threaded_agent_runtime.py L150-157: 'Messages are delivered in the order they are received... not suitable for high-throughput or high-concurrency scenarios.' / _assistant_agent.py L118-120: 'The assistant agent is not thread-safe or coroutine-safe. It should not be shared between multiple tasks or coroutines'
- 🧠 **AI 코드 추론:** 공유 메모리 락 대신 '에이전트별 소유 상태와 메시지 전달'이라는 액터 모델로 상태 충돌을 회피하는 설계 / 브로드캐스트 그룹 토픽과 직접 토픽을 분리해, 히스토리 공유와 발화 요청을 다른 채널로 처리함 / 예외 무시를 끈 것은 조용한 조기 종료를 막아 디버깅 가능성을 우선한 트레이드오프
