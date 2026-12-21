---
chapter: "09"
chapter_title: "Human in the Loop"
problem_id: "09-02"
title: "실행 도중 멈춰 사람 피드백을 받아 상태를 수정하고 자연스럽게 재개한다"
repos: [cline, crewai, langgraph, autogen]
tags: [interrupt-resume, checkpoint, human-feedback, idempotency, state-serialization, tool-approval]
---

# Chapter 09. Human in the Loop — 문제 02. 실행 도중 멈춰 사람 피드백을 받아 상태를 수정하고 자연스럽게 재개한다

> **핵심 질문:** 어떤 순간에 사람의 개입을 요청하는가?

## 1. 발생 상황 (Problem Statement)

문제 01이 "이 도구를 실행해도 되는가?"라는 Y/N 게이트였다면, 문제 02는 그 다음 단계입니다. 사람이 승인만 하는 것이 아니라 **실행 계획 자체를 고치는 상황**입니다. 실제 운영에서는 다음 조건에서 자주 발생합니다.

- **도구 인자 수정:** 에이전트가 `kubectl rollout restart deploy/api -n prod`를 제안하자, 운영자가 "prod 말고 `-n staging`으로 먼저 해"라고 인자만 바꿔 승인합니다.
- **대안 지시:** 이메일 발송 도구 호출에 대해 사람이 "보내지 말고 초안만 저장해"라고 방향을 바꿉니다.
- **장기 대기 후 재개:** 승인 요청이 수 시간 동안 대기합니다. 그동안 프로세스가 재시작되거나 웹 세션이 끊기고, 다른 클라이언트에서 재개될 수 있습니다.
- **멀티에이전트 중간 개입:** 그룹챗에서 특정 에이전트가 사람에게 핸드오프한 뒤, 사람 응답을 받아 원래 발화 순서대로 이어가야 합니다.

방치하면 다음 장애가 발생합니다.

1. **부작용 중복 실행:** 재개 시 중단된 노드나 턴이 처음부터 다시 돌면서 이미 승인되어 실행된 결제, 배포, 메일 발송이 한 번 더 실행됩니다.
2. **거절된 호출 재시도:** 플래너가 "요청과 이전 턴"만 보고 다시 계획하면, 사람이 거절한 바로 그 호출을 또 제안합니다. 사람은 같은 승인 요청을 반복해서 받게 되고 결국 무지성 승인으로 이어집니다.
3. **상태 불일치:** 메시지 스레드는 복원됐는데 라우팅 커서(다음 발화자, 턴 카운터)가 초기화되면, 재개 후 엉뚱한 에이전트가 말하거나 `max_turns`가 리셋됩니다.
4. **스키마 드리프트:** 직렬화된 상태를 배포 후 새 코드로 역직렬화하면 검증에 실패해 재개 자체가 불가능해집니다.

핵심 난제는 **"멈춘 지점의 정확한 상태" + "사람이 바꾼 내용" + "멈춘 뒤 이미 일어난 일"** 세 가지를 동시에 보존한 채 루프에 다시 넣는 것입니다.

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. LangGraph — INTERRUPT 채널 + 체크포인터로 그래프 상태 자체를 멈추고 수정 후 재개

- **동작 흐름:**
  `compile(interrupt_before=[...])` 또는 노드 내부 `interrupt(value)` → `PregelLoop.tick()`에서 `should_interrupt()` 검사 → `GraphInterrupt` 예외 → 체크포인터가 `__interrupt__` 채널 write를 포함한 체크포인트 저장 → 사람이 `graph.update_state(config, values)` 또는 `Command(resume=value)` 제공 → 같은 `thread_id`로 `graph.invoke(None, config)` → `CONFIG_KEY_RESUMING=True`로 중단 지점 이후 재개 → `GraphResumeEvent` 콜백

- **핵심 구현 디테일:**
  - 인터럽트와 재개를 별도 메커니즘으로 만들지 않고 **특수 채널 상수**로 표현합니다. `INTERRUPT = '__interrupt__'`, `RESUME = '__resume__'`입니다. 그래서 일반 상태 채널과 같은 체크포인트 경로로 영속화됩니다.
  - 루프는 `CONFIG_KEY_RESUMING`, `CONFIG_KEY_STRICT_RESUME`, `CONFIG_KEY_RESUME_MAP` config 키로 "지금이 재개 실행인지", "재개 값을 엄격히 검증할지", "여러 interrupt에 대한 재개 값을 어떻게 매핑할지"를 판별합니다.
  - 중단 게이트는 두 가지입니다. 하나는 컴파일 시점의 정적 게이트 `interrupt_before` / `interrupt_after: All | Sequence[str]`입니다. 다른 하나는 노드 안에서 조건부로 부르는 동적 `interrupt()`입니다.
  - 사람의 "상태 수정"은 두 경로로 들어옵니다. `update_state()`로 채널 값을 직접 덮어쓰거나(예: 도구 인자 필드 수정), `Command(resume=..., goto=...)`로 재개 값과 다음 경로를 함께 지정합니다.

- **실제 구현 코드:**
  - [types.py (L11-L15)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/serde/types.py#L11-L15): `INTERRUPT`, `RESUME` 채널 상수 정의
  - [_loop.py (L41-L65)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L41-L65): `CONFIG_KEY_RESUMING`, `CONFIG_KEY_STRICT_RESUME`, `CONFIG_KEY_RESUME_MAP` 임포트
  - [main.py (L86-L92)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/main.py#L86-L92): Pregel 엔진의 `INTERRUPT`, `CONFIG_KEY_CHECKPOINT_ID` 연동

- **장점:**
  - 상태가 **구조화된 채널 값**이라 사람이 "인자만" 정밀하게 수정할 수 있습니다. LLM이 자연어 피드백을 해석하는 과정을 거치지 않습니다.
  - 체크포인터 통합 덕분에 프로세스가 재시작돼도 재개할 수 있습니다.
  - `Command`로 재개와 경로 전환을 한 번에 처리할 수 있습니다.
- **단점:**
  - 재개 시 **중단된 노드가 처음부터 재실행**됩니다. `interrupt()` 호출 전에 부작용(외부 API 호출)이 있으면 그 부작용이 반복됩니다.
  - 노드 실행 중간의 부분 완료 상태는 저장되지 않습니다.
- **적용하기 좋은 상황:** 워크플로우가 명시적 그래프로 모델링되어 있고, 사람이 수정할 대상이 상태 스키마의 특정 필드로 정의되는 경우입니다. 예: 승인 대기 중인 `pending_tool_call.args`.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - 수집된 PR/Issue 데이터에 명시적 언급 없음.
    - 코드 측 근거는 두 가지입니다. 첫째, `types.py`의 `Durability` 타입 docstring(L100-106)이 `'sync'`/`'async'`/`'exit'` 각 모드의 영속화 시점을 명시합니다. 둘째, `_loop.py` L193-194에서 `interrupt_after`, `interrupt_before`가 `PregelLoop` 클래스 레벨 필드로 선언되어 있습니다.
  - 🧠 **AI 코드 추론:**
    - INTERRUPT를 별도 채널 상수로 분리한 이유는 인터럽트 상태를 일반 채널 값과 **동일한 체크포인트 메커니즘**에 실어 영속화하기 위한 것으로 보입니다. 이렇게 하면 "멈춤" 전용 저장 경로를 따로 만들 필요가 없습니다.
    - `interrupt_before/after`는 컴파일 시점의 정적 게이트라 런타임 판단 비용이 없습니다. 대신 "금액 > 100만원일 때만 멈춤" 같은 조건부 중단은 노드 내부 `interrupt()`로만 표현할 수 있습니다.
    - `CONFIG_KEY_STRICT_RESUME`이 존재한다는 점은, 재개 값과 interrupt 지점의 불일치(잘못된 재개)를 감지하는 엄격 모드가 선택적으로 필요했음을 시사합니다. 미설정 시 이전 interrupt 값이 그대로 소비되는 상황을 감지하지 못할 위험이 있습니다.

### 해결 방식 B. CrewAI — 재개 턴에 "요청 이후 일어난 일"을 인용 블록으로 주입하고, 피드백을 레슨으로 학습

- **동작 흐름:**
  도구 호출 전 `run_before_tool_call_hooks` → (`HookAborted` 시 의도적 중단) → 승인 대기로 일시정지, 승인·거절 응답을 대화 메시지로 기록(`_approval_run_of`, `_answered_call_messages`) → 재개 시 `_since_request_block`이 요청 이후 메시지를 `<since_the_request>` 펜스로 감싸 플래너와 단계에 전달 → 플래너는 승인·수행된 호출은 반복하지 않고 거절된 호출은 실행하지 않음 → (Flow 레벨) `@human_feedback` → `MethodExecutionPausedEvent`/`FlowPausedEvent` → resume → `learn=True`면 `_distill_and_store_lessons`

- **핵심 구현 디테일:**
  - `_PLANNING_HISTORY_MESSAGES = 20`: 요청 이후 메시지는 최대 20개만 가져옵니다.
  - `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`: 메시지 하나가 길면 `_both_ends`로 **앞과 뒤를 모두 보존**하며 2000자로 자릅니다. 도구 호출 메시지는 인자가 앞에, 승인 결과가 뒤에 오기 때문입니다. 앞만 자르면 "승인됐는지"를 잃습니다.
  - `_passthrough_exceptions = (ToolExecutionFailedError, HookAborted)`: 사람의 중단은 일시적 오류가 아닙니다. 그래서 `max_retry_limit` 재시도 루프가 이 예외를 삼키지 못하게 합니다. 이 장치가 없으면 사람이 거절해도 재시도 루프가 같은 호출을 다시 시도할 수 있습니다.
  - `_withheld_tool_call_ids`: `keep_across_turns=False` 도구와 그 결과 아티팩트 읽기를 다음 턴 대화 기록에서 제외합니다. 재개 후 컨텍스트에 남길 것과 뺄 것을 구분하는 장치입니다.
  - PR #8142 이후로는 in-run 피드백과 resume 피드백이 하나의 `_store_feedback_lessons`를 공유합니다. strict 증류에 실패하면 리뷰를 pending으로 되돌리고 기록된 응답을 취소합니다.

- **실제 구현 코드:**
  - [agent_executor.py (L290-L320)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L290-L320): `_since_request_block`, 재개 턴에서 수행·승인·거절된 호출을 데이터로 전달
  - [core.py (L176-L181)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agent/core.py#L176-L181): `_passthrough_exceptions`, 의도적 중단을 재시도 루프에서 분리
  - [core.py (L242-L270)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agent/core.py#L242-L270): `_withheld_tool_call_ids`, 턴 간 보존하지 않을 도구 호출 제외
  - [flow/runtime/__init__.py (L87-L121)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/flow/runtime/__init__.py#L87-L121): `HumanFeedbackPending`, `_distill_and_store_lessons` 등 플로우 일시정지·레슨 증류 함수

- **장점:**
  - "멈춘 뒤 이미 일어난 일"을 명시적으로 재주입해 **승인된 호출의 재실행과 거절된 호출의 재시도**를 동시에 겨냥합니다.
  - 승인 상태가 메시지로 남기 때문에 체크포인트와 프로세스 경계를 넘어 보존됩니다.
  - 사람 피드백이 일회성 수정에 그치지 않고 메모리 레슨으로 축적됩니다. 다음 번에는 같은 질문 자체를 줄일 수 있습니다.
- **단점:**
  - 중복 방지가 **LLM이 인용 블록 지시를 따르는지에 의존**합니다. 결정론적 차단이 아닙니다.
  - 20개 / 2000자 절단으로 승인 맥락이 잘릴 수 있습니다.
  - 레슨 저장이 at-least-once라 중복 레슨이 생길 수 있습니다.
- **적용하기 좋은 상황:** 이메일 리뷰처럼 비동기로 사람 승인을 받아 수 시간 뒤 재개되는 대화형 에이전트입니다. 특히 사람 피드백이 자연어(대안 지시)로 들어오는 경우에 맞습니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - agent_executor.py L293-298 주석: 재개된 턴은 승인 결과로 시작하는데, *"a plan made from the request and the earlier turns alone does the request again: the same call, approved or not"*.
    - agent_executor.py L298-299 주석: *"A long message keeps both ends: the answer to a call comes after its arguments"*.
    - core.py L176-177 주석: *"Deliberate stops, not transient errors: never swallowed into the max_retry_limit loop"*.
    - [PR #8142](https://github.com/crewAIInc/crewAI/pull/8142): *"A strict distillation failure on resume keeps the review pending and undoes the recorded reply, so a retry records it once"*.
  - 🧠 **AI 코드 추론:**
    - 승인 상태를 실행기 내부 플래그가 아니라 **대화 메시지**로 표현한 것은 직렬화 대상을 하나(메시지 로그)로 통일하려는 선택으로 보입니다. 그 대가로 "이미 실행됨" 판정이 LLM 해석에 맡겨집니다.
    - `_both_ends` 절단은 토큰 예산 제약 안에서 **판정에 필요한 신호(인자 + 결과)의 위치**를 알고 설계한 휴리스틱입니다.
    - 일시정지·재개를 학습(레슨)과 연결한 것은 HITL 빈도 자체를 장기적으로 줄이려는 개선 루프를 노린 것으로 보입니다.

### 해결 방식 C. AutoGen — 버전 태그 Pydantic 상태로 메시지 스레드와 라우팅 커서를 직렬화하는 "종료-재개" 패턴

- **동작 흐름:**
  `HandoffTermination` 등으로 팀 실행 종료 → `save_state()`: `SwarmManagerState(message_thread=[msg.dump()], current_turn, current_speaker).model_dump()` → 외부 저장소(JSON) 보관 → 사람 응답 수신 → `load_state()`: `XxxManagerState.model_validate(state)` → `message_factory.create(message)`로 메시지 객체 복원 → (Selector) `_add_messages_to_context`로 모델 컨텍스트 재주입 → `run(task=HandoffMessage(...))` 또는 `run(task=None)`으로 이어가기 → Swarm은 `validate_group_state`로 재개 입력 검증

- **핵심 구현 디테일:**
  - 모든 상태는 `type`과 `version` 필드를 가진 `BaseState`를 상속하며, `BaseState.version = '1.0.0'`입니다.
  - 매니저마다 **라우팅 커서**를 추가로 저장합니다.
    - RoundRobin: `next_speaker_index`
    - Selector: `previous_speaker`
    - Swarm: `current_speaker`
    - MagenticOne: `task/facts/plan/n_rounds/n_stalls`. Ledger와 정체 카운터까지 저장합니다.
  - 중첩 구조도 재귀적으로 저장합니다. 참가자 버퍼는 `ChatAgentContainerState.message_buffer`, 중첩 팀은 `SocietyOfMindAgentState.inner_team_state`에 담깁니다.
  - 사람의 "수정"은 실행 중 블로킹 입력이 아니라 **재개 입력 메시지**로 들어갑니다. 예를 들어 Swarm에서는 사람이 유효한 target을 가진 `HandoffMessage`를 새 task로 넣어야 합니다.

- **실제 구현 코드:**
  - [_states.py (L6-L80)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/state/_states.py#L6-L80): 팀·매니저·에이전트·컨테이너별 `BaseState` 계층
  - [_swarm_group_chat.py (L100-L112)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L100-L112): 스레드와 `current_speaker` 직렬화/복원
  - [_selector_group_chat.py (L116-L131)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L116-L131): 복원 시 모델 컨텍스트 재구성
  - [_round_robin_group_chat.py (L58-L70)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_round_robin_group_chat.py#L58-L70): `next_speaker_index` 커서 보존
  - [_magentic_one_orchestrator.py (L225-L245)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L225-L245): Ledger와 정체 카운터 영속화

- **장점:**
  - 재개 후 **발화 순서와 턴 카운터가 그대로 이어집니다.** 멀티에이전트에서 특히 중요합니다.
  - 저장 포맷(dict)과 런타임 클래스가 분리되어 있고, `type/version`으로 스키마 진화에 대비합니다.
  - 실행이 완전히 종료되기 때문에 장기 대기 중에도 프로세스나 메모리 리소스를 붙잡지 않습니다.
- **단점:**
  - **턴 경계 스냅샷**입니다. LLM 호출 도중이나 도구 실행 도중의 정밀 체크포인트가 없습니다.
  - 커스텀 메시지 타입은 `custom_message_types`에 미리 등록해야 복원됩니다.
  - `version` 필드는 있지만 마이그레이션 로직은 보이지 않습니다.
  - 제공된 코드 범위에는 특정 시점으로 되감는 API가 없습니다.
  - 취소로 중단된 팀은 불일치 상태가 저장될 수 있습니다.
- **적용하기 좋은 상황:** 웹 세션 간 대화 지속, 멀티에이전트 팀에서 특정 에이전트가 사람에게 넘기는 HITL 흐름, 사람 응답이 수 시간에서 수 일 걸리는 경우입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_states.py` L7 docstring: *"Base class for all saveable state"*.
    - `_base_group_chat.py` L59-61 docstring: *"handles high-level features like running, pausing, resuming, and resetting the team."*
    - `_base_group_chat.py` L291 예시 주석: *"Run the team again without a task to continue the previous task."*
    - `_swarm_group_chat.py` L66-69: HandoffTermination에서 재개할 때 유효한 target의 HandoffMessage를 새 task로 주라는 안내.
    - [PR #4005](https://github.com/microsoft/autogen/pull/4005): .NET 런타임에서 *"AgentState: persistent state for agents"*를 별도 서비스로 명시.
  - 🧠 **AI 코드 추론:**
    - 메시지를 `dump()` dict로 저장하고 `MessageFactory`로 타입을 복원하는 구조는 저장 포맷과 런타임 클래스의 결합을 끊으려는 의도로 보입니다.
    - 각 매니저가 `BaseGroupChatManagerState`를 상속해 최소한의 커서만 추가하게 한 것은, 새 팀 타입을 추가할 때 상태 설계 비용을 낮추려는 의도로 보입니다.
    - HITL을 "실행 중 블로킹 대기"가 아니라 "종료 → 상태 보존 → 사람 응답을 메시지로 재입력"으로 푼 것은 이벤트 루프를 붙잡지 않으려는 pub/sub 런타임의 특성에서 나온 선택으로 보입니다.

### 해결 방식 D. Cline — 거절 결과를 도구 결과 문자열로 모델에 되먹이고, 정책으로 개입 빈도를 조절

- **동작 흐름:**
  도구 호출 전 `resolveToolPolicy(toolName, policies, dependencies)` → 와일드카드(`'*'`) 정책과 도구별 정책 병합, 의존 도구가 비활성화되면 상위 도구도 비활성화 → `autoApprove=true`면 즉시 실행, 아니면 `requestToolApproval` 콜백 → 사용자가 거부하면 도구 결과에 `TOOL_REJECTION_SUFFIX`를 붙여 모델에 반환 → 모델이 그 컨텍스트를 보고 다음 행동 결정. 클라우드 세션은 `SdkCloudSessionCoordinator.requestToolApproval`로 라우팅되며 자동 승인됩니다.

- **핵심 구현 디테일:**
  - 피드백 반영 경로가 **도구 결과 채널**입니다. 상태 그래프를 수정하는 대신 "거부됨"이라는 관측(observation)을 루프에 넣고, 대안 행동은 모델이 스스로 선택하게 합니다. 이는 문제 02의 "상태 수정"을 가장 얇게 구현한 형태입니다. 입력 데이터에 도구 인자 직접 편집 기능의 근거는 없습니다.
  - `QUEUE_COMMAND_TIMEOUT_MS = 30_000`: 클라우드 명령 타임아웃입니다.
  - 클라우드 세션은 Act 모드 + 자동 승인으로 실행되어 원격 샌드박스에서 사람 개입 자체를 없앱니다.

- **실제 구현 코드:**
  - [agent-runtime.ts (L216-L234)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L216-L234): `resolveToolPolicy`, 와일드카드·도구별 정책 병합과 의존성 비활성화 전파
  - [sdk-cloud-session-coordinator.ts (L179-L179)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-cloud-session-coordinator.ts#L179-L179): 클라우드 세션의 `requestToolApproval` 콜백

- **장점:**
  - 구현이 단순하고 루프 구조를 바꾸지 않습니다. 거부도 하나의 관측일 뿐입니다.
  - 정책 병합으로 "사람에게 물어볼 도구"를 세밀하게 고를 수 있습니다.
- **단점:**
  - 사람이 인자를 고치거나 대안을 지시해도 그 반영이 **전적으로 모델의 다음 생성에 의존**합니다.
  - 실행 중 대기 구조라 장기 대기나 프로세스 재시작 후 재개는 별도 메커니즘(클라우드 세션, 핸드오프)에 맡겨집니다.
  - 클라우드 자동 승인은 파괴적 도구를 확인 없이 실행할 수 있습니다.
- **적용하기 좋은 상황:** 사람이 IDE 앞에 상주하며 즉시 응답하는 대화형 코딩 에이전트처럼 대기 시간이 짧은 HITL입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - [PR #13799](https://github.com/cline/cline/pull/13799) 본문: *"Cloud tasks use the existing conversation, History, and notification UI. They run in Act mode with automatic tool approval and never fall back to Local."*
    - `sdk-cloud-session-coordinator.ts` L1-14 주석: *"Cloud sessions run in a hosted sandbox and keep going after the user moves on"*.
    - 도구 인자 수정 후 재개에 대한 직접 근거는 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - `TOOL_REJECTION_SUFFIX`를 도구 결과에 넣는 방식은 모델이 거부 사실을 컨텍스트로 인식하고 대안 행동을 취하게 하는 설계입니다.
    - `isToolAutoApproved`(SdkController.ts L108 임포트)는 VSCode 측에서 정책을 사전 평가해 불필요한 gRPC 왕복을 줄이는 최적화로 추정됩니다.
    - "사용자가 떠나도 계속 도는" 클라우드 세션에서 자동 승인을 택한 것은, 장기 대기 재개 문제를 해결하기보다 **회피**한 선택으로 읽힙니다.

## 3. Issue · PR 의사결정 과정 추적

```mermaid
flowchart LR
  A["CrewAI: 재개 턴이 같은 호출을 다시 계획"] --> B["코드 주석: 요청과 이전 턴만으로 계획하면 승인 여부와 무관하게 재실행"]
  B --> C["_since_request_block 도입: 20개 메시지, 2000자 양끝 보존"]
  C --> D["PR #8142: resume 피드백도 레슨 저장, 타입 보존"]
  D --> E["남은 한계: at-least-once 레슨 저장"]
  F["Cline: 원격 샌드박스에서 대화형 승인 불가"] --> G["PR #13799: Act 모드 + 자동 승인"]
  G --> H["로컬-클라우드 핸드오프는 PR #14418로 분리"]
  H --> I["남은 한계: 60초 grace period, 아카이빙 타이밍"]
  J["AutoGen: .NET 런타임 역할 불명확"] --> K["PR #4005: AgentState 영속 서비스 분리"]
  K --> L["남은 한계: Management, Scheduling 로드맵"]
```

**① CrewAI [PR #8142](https://github.com/crewAIInc/crewAI/pull/8142) — "fix(flow): learn from resumed human feedback and keep the reviewed output's type"**
- 📌 **개발자 직접 근거:**
  - 제기된 문제는 세 가지였습니다.
    - resume으로 전달된 피드백은 레슨을 남기지 않았습니다.
    - pre-review가 Pydantic/dict 출력을 repr 문자열로 바꿨습니다.
    - LiteLLM의 JSON 문자열 구조화 출력은 조용히 무시되었습니다.
  - 결정 사항은 다음과 같습니다.
    - in-run과 resume이 하나의 `_store_feedback_lessons`를 공유합니다.
    - Pydantic 출력은 `response_model=type(output)`로 타입을 유지합니다.
    - 리뷰 코멘트를 반영해 secret, `exclude=True` 필드, 기본값에서 바뀐 private attribute가 있는 모델은 변경 없이 보여줍니다.
    - strict 증류에 실패하면 리뷰를 pending으로 유지하고 기록된 응답을 되돌립니다.
  - 남은 한계는 레슨이 리뷰의 영속 완료 전에 저장되어 at-least-once 전달이 된다는 점입니다.
- 🧠 **AI 코드 추론:**
  - 이 PR의 본질은 **"재개 경로가 in-run 경로와 다른 코드를 타면서 생긴 비대칭"**을 제거한 것입니다. 재개 경로는 테스트가 덜 되는 경로라 이런 비대칭 버그가 자주 생깁니다.
  - "pending 유지 + 응답 되돌리기"는 재개 처리를 사실상 트랜잭션처럼 다룹니다. 실패하면 사람 응답 소비를 롤백해서 재시도 시 정확히 한 번만 기록되게 합니다.
  - 타입 보존 이슈는 문제 02와 직결됩니다. 사람이 수정한 출력이 문자열로 변질되면 다음 단계가 구조화 데이터를 기대하다가 깨지기 때문입니다.

**② CrewAI [PR #5896](https://github.com/crewAIInc/crewAI/pull/5896) — "Lorenze/feat/conversational flows"**
- 📌 **개발자 직접 근거:**
  - 멀티턴 대화를 하나의 세션으로 다룰 방법이 없었습니다.
  - 그래서 각 사용자 입력을 같은 `session_id`의 새 kickoff로 처리하기로 했습니다. `ChatState`/`ConversationalConfig`와 LLM 라우터(`converse`/`end`)를 제공하고, `finalize_session_traces`로 세션당 트레이스 하나를 남깁니다.
  - 남은 한계는 experimental 단계라는 점과, 중첩 플로우의 트레이스 defer/finalize 오류 시 트레이스가 유실되거나 중복될 위험입니다.
- 🧠 **AI 코드 추론:** "사람 입력마다 새 kickoff"는 AutoGen의 종료-재개 패턴과 같은 계열입니다. 실행을 붙잡아 두지 않고, 세션 ID로 상태를 이어 붙입니다.

**③ Cline [PR #13799](https://github.com/cline/cline/pull/13799) — "feat(vscode): Cline Cloud sessions"**
- 📌 **개발자 직접 근거:**
  - 원격 샌드박스에서는 로컬과 같은 대화형 승인이 불가능했습니다.
  - 그래서 클라우드는 Act 모드 + 자동 승인으로 실행하고, 로컬 전용 편집/리셋 컨트롤은 숨겼습니다. 로컬-클라우드 핸드오프는 별도 PR #14418로 분리했습니다.
  - 남은 한계는 두 가지입니다. 60초 grace period 때문에 다른 클라이언트의 빠른 재개가 숨겨질 수 있습니다. 트랜스크립트 아카이빙은 뷰어가 샌드박스 종료 전에 연결을 해제하는지에 의존합니다.
- 🧠 **AI 코드 추론:** "실행 중 멈춤 → 사람 수정 → 재개"를 원격 환경에서 구현하는 비용이 너무 커서 **HITL을 제거하는 쪽**으로 결정한 사례입니다. 문제 02의 난이도를 반증적으로 보여줍니다.

**④ AutoGen [PR #4005](https://github.com/microsoft/autogen/pull/4005) — "Refactoring the services and implementing an in-memory runtime for .NET"**
- 📌 **개발자 직접 근거:** Worker/Gateway/Registry/AgentState로 서비스 역할을 정리하면서 *"AgentState: persistent state for agents"*를 독립 서비스로 명시했습니다. Management/Scheduling/Discovery는 로드맵으로 남았습니다.
- 🧠 **AI 코드 추론:** 상태 영속화를 런타임의 1급 서비스로 분리한 결정은 Python 쪽 `save_state/load_state` 패턴을 분산 환경으로 확장하려는 방향과 일치합니다.

**LangGraph — 수집된 PR 데이터 없음.** 코드 구조로 보면 `RESUME`, `CONFIG_KEY_STRICT_RESUME`, `CONFIG_KEY_RESUME_MAP`이 따로 존재합니다. 이는 "단일 interrupt 재개"에서 "다중 interrupt 매핑 재개"와 "엄격 검증"으로 진화해 왔음을 시사합니다. 추가 조사 키워드는 다음과 같습니다.
- `interrupt resume map multiple interrupts`
- `strict resume mismatch`
- `node re-execution side effects interrupt`
- `update_state as_node`
- `Command goto resume`

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | LangGraph | CrewAI | AutoGen | Cline |
|---|---|---|---|---|
| 핵심 메커니즘 | `__interrupt__` 채널 + 체크포인터, `update_state`/`Command(resume)` | 승인 결과를 메시지로 기록 + `_since_request_block` 재주입 + 레슨 학습 | `BaseState`(type/version) 직렬화 + 라우팅 커서 보존, 종료-재개 | `TOOL_REJECTION_SUFFIX`를 도구 결과로 되먹임 + `resolveToolPolicy` |
| 사람 수정의 표현 | 구조화된 채널 값 덮어쓰기 / 재개 값 | 자연어 응답 + 승인·거절 메시지 | 새 task 메시지(`HandoffMessage`) | 거부 관측 문자열 |
| 판단 기준 / 트리거 | `interrupt_before/after`(정적), `interrupt()`(동적) | `run_before_tool_call_hooks`, `HookAborted`, `@human_feedback` | `HandoffTermination` 등 `TerminationCondition` | `policy.autoApprove == false` |
| 처리 시점 | 슈퍼스텝 경계에서 체크포인트, 재개 시 중단 노드 재실행 | 재개 턴의 계획 단계에서 컨텍스트 주입 | 턴 경계 스냅샷 → 다음 `run()` | 도구 호출 직전 동기 대기 |
| 원본 재참조 가능 여부 | 가능(체크포인트 히스토리) | 부분적(최근 20개, 2000자 양끝) | 가능(전체 `message_thread` dump) | 대화 히스토리 내 |
| 추가 LLM 호출 비용 | 없음(구조적 재개) | 인용 블록 토큰 증가 + 레슨 증류 호출 | 없음(Selector는 컨텍스트 재주입 토큰) | 거부 후 재계획 턴 1회 |
| 중복 실행 방지 | 구조적이지만 노드 내 부작용은 재실행 | LLM 지시 의존(비결정론) | 턴 경계라 턴 내부 부작용은 범위 밖 | 모델 판단 의존 |
| 예상 위험 / 실패 모드 | `interrupt()` 이전 부작용 반복, strict 미설정 시 잘못된 재개 값 소비 | 절단으로 승인 맥락 손실 → 재실행, 레슨 중복 | 스키마 변경 시 `model_validate` 실패, 취소 시 불일치 상태 저장 | 자동 승인 오설정 시 파괴적 실행, gRPC 지연 타임아웃 |

**아키텍처 선택 가이드 (If-Then):**

- **If** 사람이 수정할 대상이 "도구 인자", "다음 경로"처럼 **스키마로 정의 가능한 필드**이고, 프로세스 재시작 후에도 재개해야 한다면 **→ LangGraph식 채널 + 체크포인트.** 단, `interrupt()` 이전에는 부작용을 두지 말고 부작용 노드를 분리하십시오.
- **If** 사람 피드백이 **자연어 대안 지시**이고, 재개 시 LLM이 다시 계획해야 한다면 **→ CrewAI식 "요청 이후 일어난 일" 주입.** 이때 중복 방지를 LLM에만 맡기지 말고 결정론적 가드를 덧붙이십시오.
- **If** **멀티에이전트 팀**이고 사람 응답이 수 시간 이상 걸린다면 **→ AutoGen식 종료-재개.** 라우팅 커서를 반드시 함께 저장하십시오.
- **If** 사람이 즉시 응답하는 IDE형 단기 대기이고 구현 비용을 최소화해야 한다면 **→ Cline식 거부 관측 피드백.** 장기 대기가 생기는 순간 한계에 부딪힙니다.
- **하이브리드:** 프로덕션에서는 대개 아래 조합이 정답입니다.
  1. LangGraph식 **구조적 상태** 안에 승인 대기 중인 `pending_call`을 둡니다.
  2. 재개 시 CrewAI식 **since-request 요약**을 플래너 프롬프트에 넣습니다.
  3. 실행 계층에서는 **call_id 기반 멱등성 키**로 같은 호출의 재실행을 결정론적으로 차단합니다.
  4. 멀티에이전트라면 AutoGen식 **커서 보존**을 추가합니다.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**도메인 시나리오: Kubernetes 장애 대응(RCA) 에이전트**

에이전트는 로그와 메트릭 조회(읽기 전용, 자동 승인)와 `rollout restart`/`scale`/`rollback`(쓰기, 사람 승인 필요)을 수행합니다. 운영자는 Slack으로 승인하고, 응답은 수 초에서 수 시간까지 걸립니다. 운영자 응답 유형은 세 가지입니다.
- (a) 승인
- (b) 인자 수정 승인 (`namespace=prod → staging`, `replicas=10 → 4`)
- (c) 거절 + 대안 지시 ("restart 말고 먼저 `kubectl describe pod`로 OOM 여부 확인")

**비교 실험군 설계:**

- **Baseline (A) — Cline식 인메모리 동기 대기 + 거부 관측:** 승인 프롬프트에서 루프가 블로킹됩니다. 수정이나 대안은 자연어로 도구 결과에 붙여 모델에 전달합니다. 프로세스가 재시작되면 작업이 유실됩니다.
- **후보 B — LangGraph식 구조적 interrupt:**
  - `pending_tool_call: {call_id, name, args}`를 상태 채널로 둡니다.
  - 쓰기 도구 노드 앞에 `interrupt_before`를 둡니다.
  - 운영자 응답을 `update_state`로 `args`에 덮어쓰거나, `Command(goto="investigate", resume=지시문)`으로 경로를 전환합니다.
  - 체크포인터는 Postgres를 씁니다.
- **후보 C — CrewAI식 since-request 주입:**
  - 승인·거절과 수정 내용을 대화 메시지로 기록합니다.
  - 재개 턴의 플래너 프롬프트에 `<since_the_request>` 블록을 넣습니다. 최근 20개 메시지, 메시지당 2000자, 양끝 보존입니다.
  - 확정된 피드백은 레슨으로 저장합니다(예: "prod restart 전 staging 선행").
- **하이브리드 (D):**
  - B의 구조적 `pending_tool_call`에 C의 since-request 요약을 더합니다.
  - 실행 계층에 `call_id` 멱등성 테이블(`executed_calls`)을 둡니다. 같은 `call_id`이거나 `(name, args_hash)`가 같고 이미 executed 또는 rejected인 호출은 LLM 판단과 무관하게 실행기가 차단합니다.
  - 부작용 도구는 `interrupt()` 이후 별도 노드에서만 실행합니다.

**측정 지표:**
- 중복 부작용 실행률: 같은 쓰기 호출이 2회 이상 실행된 비율. 가장 중요합니다.
- 거절 호출 재제안률: 거절된 `(name, args)`가 재개 후 다시 승인 요청으로 올라온 비율.
- 인자 수정 반영 정확도: 운영자가 수정한 인자가 실제 실행 인자와 정확히 일치한 비율.
- 재시작 후 재개 성공률: 승인 대기 중 워커를 강제 종료하고 재기동한 뒤 정상 재개된 비율. 상태 유실, 역직렬화 실패, 엉뚱한 노드에서 시작한 경우는 모두 실패로 셉니다.
- 승인 요청 반복 횟수(Approval Fatigue): 인시던트 1건당 운영자가 받은 승인 요청 수와, 같은 요청이 반복된 횟수입니다.
- 재개 지연(Resume Latency, p50/p95): 운영자 응답을 받은 시점부터 다음 도구 실행까지 걸린 시간입니다.
- 재개 턴 추가 토큰: since-request 블록 주입과 레슨 증류에 쓰인 토큰입니다.
- 스키마 드리프트 내성: 상태 스키마에 필드를 하나 추가해 배포한 뒤, 배포 전에 저장된 체크포인트의 재개 성공률을 봅니다.

**실험 절차 (결함 주입 포함):**
1. 실제 인시던트 타임라인 50건을 재생 가능한 시나리오로 만듭니다. 운영자 응답 유형 (a)/(b)/(c)를 각각 1/3씩 섞습니다.
2. 시나리오마다 아래 결함을 무작위로 주입합니다.
   - 승인 대기 중 워커 SIGKILL
   - 승인 직후, 실행 완료 기록 전 워커 SIGKILL. 중복 실행을 가장 잘 드러내는 지점입니다.
   - 운영자 응답 지연(1분, 1시간, 8시간)
   - 대기 중 배포로 상태 스키마 변경
3. 쓰기 도구는 실제 클러스터 대신 호출 로그를 남기는 목(mock) API로 대체합니다. 실행 횟수는 목 API 쪽 로그로 셉니다. 에이전트 자신의 기록은 믿지 않습니다.

**검증 가설:**
- **H1 (중복 실행):** "승인 직후 SIGKILL" 조건에서 A와 C는 중복 부작용 실행률이 0보다 큽니다. B는 부작용이 노드 안 `interrupt()` 이전에 있을 때만 중복이 생깁니다. D는 멱등성 테이블 덕분에 0%에 수렴합니다. 이 가설이 깨지면 멱등성 키 생성 시점(실행 전 기록인지, 실행 후 기록인지)을 먼저 의심합니다.
- **H2 (인자 수정 정확도):** 응답 유형 (b)에서 B와 D는 구조적 `update_state` 덕분에 정확도가 약 100%입니다. A와 C는 자연어 수정을 LLM이 다시 해석해야 하므로 정확도가 떨어집니다. 특히 `replicas` 같은 숫자 인자에서 오류가 날 것으로 예상합니다.
- **H3 (거절 재제안):** 응답 유형 (c)에서 C와 D는 since-request 블록 덕분에 A보다 거절 호출 재제안률이 낮습니다. 절단 경계를 넘는 긴 인시던트(메시지 20개 초과)에서는 C의 재제안률이 다시 오릅니다. D는 `(name, args_hash)` 차단 덕분에 그렇지 않습니다.
- **H4 (장기 대기):** 8시간 지연 + 재시작 조건에서 A의 재개 성공률은 0%에 가깝고, B와 D는 체크포인터 덕분에 95% 이상을 유지합니다.
- **H5 (비용):** D의 재개 턴 토큰은 B보다 늘어납니다. 그래도 거절 재제안이 줄어 인시던트당 총 LLM 호출 수는 B보다 적거나 같습니다.

## 6. 적용 조건 및 남은 한계

**적용 조건:**
- 구조적 재개(B·D)는 **사람이 수정할 대상을 상태 스키마로 미리 정의할 수 있을 때** 효과적입니다. 운영자가 "이번엔 다른 방식으로 접근해"처럼 계획 전체를 바꾸면, 결국 C식 자연어 재계획 경로가 필요합니다.
- 멱등성 가드는 **외부 시스템이 멱등 키를 받거나, 실행 결과를 조회해 "이미 적용됨"을 확인할 수 있을 때** 완전해집니다. 예를 들어 `rollout restart`는 재실행해도 의미가 크게 달라지지 않지만, 결제나 메일 발송은 외부 API에 멱등 키를 넘길 수 없으면 "실행 직후, 기록 직전" 크래시 구간을 완전히 막을 수 없습니다.

**엣지 케이스:**
- **노드 재실행 함정 (LangGraph):** 재개하면 중단된 노드가 처음부터 다시 돕니다. 따라서 같은 노드 안에서 `interrupt()` 앞에 둔 외부 호출(예: 티켓 생성)은 재개 때마다 반복됩니다. 🧠 **AI 코드 추론:** `CONFIG_KEY_RESUME_MAP`이 따로 있다는 점으로 보아, 한 노드에 `interrupt()`가 여러 개 있으면 재개 값을 순서나 키로 매칭합니다. 따라서 조건문으로 interrupt 호출 순서가 바뀌는 코드는 다른 질문의 답을 받을 위험이 있습니다.
- **승인 맥락 절단 (CrewAI):** 📌 **개발자 직접 근거:** 요청 이후 메시지는 20개, 메시지당 2000자로 제한되고, 긴 메시지는 "인자 뒤에 답이 오므로" 양끝을 보존합니다(agent_executor.py L298-299 주석). 🧠 **AI 코드 추론:** 메시지 개수 제한은 양끝 보존과 별개입니다. 승인 이후 대화가 20개를 넘으면 승인 메시지 자체가 블록에서 빠질 수 있습니다.
- **취소 중 저장 (AutoGen):** 턴 경계 스냅샷이라, 취소로 중단된 팀의 `save_state()`는 메시지 스레드와 커서가 서로 맞지 않는 상태를 저장할 수 있습니다. `version` 필드는 있지만 마이그레이션 로직은 보이지 않으므로, 스키마를 바꾼 배포 이후 `model_validate` 실패는 사용자가 직접 처리해야 합니다.
- **정책 오설정 (Cline):** 📌 **개발자 직접 근거:** 클라우드 세션은 *"automatic tool approval"*로 실행됩니다([PR #13799](https://github.com/cline/cline/pull/13799)). 와일드카드 `'*'`의 `autoApprove`가 잘못 병합되면, 로컬에서 승인받던 파괴적 도구가 원격에서는 확인 없이 실행됩니다.
- **동시 재개 경쟁:** 같은 `thread_id`/`session_id`에 운영자 두 명이 동시에 응답하는 경우입니다. 📌 **개발자 직접 근거:** Cline의 60초 grace period가 "다른 클라이언트의 빠른 재개"를 가릴 수 있다는 한계가 PR #13799에 명시되어 있습니다. 🧠 **AI 코드 추론:** 체크포인트 기반 재개도 낙관적 동시성 제어(체크포인트 ID 비교)가 없으면 마지막 쓰기가 이기는(last-write-wins) 문제가 생깁니다.

**프로덕션 체크리스트:**
1. **부작용 격리:** 외부 부작용이 있는 도구는 승인 게이트 이후의 별도 노드나 턴에서만 실행하고, `interrupt()` 이전에는 읽기 전용 동작만 두십시오.
2. **결정론적 멱등성 가드:** 실행 **직전에** `call_id`(또는 `(name, args_hash)`)를 `pending`으로 기록하고, 실행 후 `executed`로 바꾸십시오. 재개 시 `pending`으로 남은 호출은 바로 재실행하지 말고 외부 시스템 상태를 조회해 판정하십시오. 거절된 호출은 `rejected`로 기록해 LLM이 다시 제안해도 실행기가 차단하게 하십시오.
3. **상태 스키마 버전 관리:** 저장되는 모든 상태에 `version`을 두고, 배포마다 "이전 버전 → 현재 버전" 마이그레이션 함수와 회귀 테스트(구버전 체크포인트 재개)를 갖추십시오. 필드 추가는 반드시 기본값과 함께 하십시오.
4. **재개 경로 대칭성 테스트:** CrewAI PR #8142가 보여주듯 재개 경로는 in-run 경로와 다른 코드를 타기 쉽습니다. 같은 피드백을 in-run과 resume 양쪽으로 넣었을 때 결과 상태(출력 타입, 레슨, 커서)가 같은지 확인하는 테스트를 CI에 두십시오.
5. **승인 만료와 감사 로그:** 승인 요청에 TTL을 두십시오. 오래된 승인은 그사이 바뀐 환경(예: 이미 다른 사람이 롤백함)에 적용될 수 있습니다. 만료된 승인은 재검증을 요구하고, 누가 어떤 인자를 어떻게 바꿨는지 diff를 감사 로그로 남기십시오.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. "LangGraph는 재개 시 중단된 노드를 처음부터 다시 실행합니다. 왜 노드 중간 상태를 저장하지 않는 설계를 택했을까요? 그리고 그 결과 생기는 중복 부작용은 어떻게 막겠습니까?"**

- **모범 사고 흐름:**
  1. **트레이드오프 인식:** 노드 중간의 파이썬 실행 상태(스택, 지역 변수, 열린 커넥션)를 직렬화하려면 코루틴 스냅샷 같은 무거운 메커니즘이 필요합니다. 이식성과 디버깅 가능성도 크게 떨어집니다. 슈퍼스텝 경계에서 채널 값만 저장하면 체크포인트가 단순 데이터가 되므로, 사람이 `update_state`로 직접 고칠 수도 있습니다. 즉 "정밀 재개"를 포기하고 "수정 가능한 상태"를 얻은 선택입니다.
  2. **결과로 생기는 계약:** 노드는 재실행되어도 안전해야(re-entrant) 합니다. 이 계약을 지키는 책임은 프레임워크가 아니라 사용자에게 있습니다.
  3. **대응:** (a) 부작용 노드를 interrupt 노드와 분리하고, (b) 부작용 호출에 멱등 키를 붙이고, (c) 외부 API가 멱등 키를 지원하지 않으면 "실행 전 pending 기록 → 재개 시 외부 상태 조회"로 at-most-once에 가깝게 만듭니다.
  4. **한계 인정:** "실행 완료, 기록 전 크래시" 구간은 외부 시스템의 협조 없이는 exactly-once로 만들 수 없습니다. 이를 인정하고 보상 트랜잭션(롤백 도구)을 준비하는 것이 시니어다운 답입니다.

**Q2. "CrewAI는 '이미 승인·실행된 호출'을 결정론적 플래그가 아니라 대화 메시지와 프롬프트 지시로 처리합니다. 이 설계를 옹호한다면, 그리고 비판한다면 각각 어떻게 말하겠습니까?"**

- **모범 사고 흐름:**
  1. **옹호:** 상태의 단일 진실 공급원(source of truth)이 메시지 로그 하나라서, 직렬화나 체크포인트, 프로세스 경계 문제가 단순해집니다. 사람 피드백이 "보내지 말고 초안만 저장해" 같은 자연어 대안이면 어차피 LLM이 재계획해야 하므로, 판단 근거를 같은 컨텍스트에 두는 것이 일관적입니다. 📌 주석이 밝히듯, 이 장치는 "요청과 이전 턴만으로 세운 계획은 같은 호출을 반복한다"는 실제 실패를 겨냥합니다.
  2. **비판:** 프롬프트 준수는 확률적입니다. 20개, 2000자 절단 경계를 넘으면 근거 자체가 사라집니다. 결제나 배포 같은 비가역 작업에서 "대부분 안 반복한다"는 보장으로는 부족합니다.
  3. **결론(하이브리드):** 판단(무엇을 할지)은 LLM 컨텍스트에, 차단(같은 것을 다시 하지 않기)은 실행 계층의 결정론적 가드에 맡겨 계층을 나눕니다. 이렇게 하면 LLM이 지시를 어겨도 실행기가 막고, LLM은 "왜 막혔는지"를 관측으로 받아 다음 계획에 반영합니다.

**Q3. "멀티에이전트 그룹챗에서 사람 피드백 후 재개했더니 엉뚱한 에이전트가 발화했습니다. 무엇을 의심하고, 상태 설계를 어떻게 바꾸겠습니까?"**

- **모범 사고 흐름:**
  1. **원인 가설:** 메시지 스레드만 복원하고 **라우팅 커서**(RoundRobin의 `next_speaker_index`, Selector의 `previous_speaker`, Swarm의 `current_speaker`)를 복원하지 않았을 가능성이 가장 높습니다. 다음으로는 재개 입력이 잘못된 경우(예: Swarm에서 유효하지 않은 target의 `HandoffMessage`)와, 취소 중 저장으로 스레드와 커서가 서로 어긋난 경우를 의심합니다.
  2. **설계 원칙:** "대화 내용"과 "제어 흐름 상태"는 별개입니다. AutoGen이 매니저마다 최소 커서를 따로 저장하고, MagenticOne은 `n_rounds`/`n_stalls`까지 저장하는 이유가 여기에 있습니다. 커서를 빠뜨리면 턴 카운터가 리셋되어 `max_turns` 같은 안전장치도 무력화됩니다.
  3. **개선:** (a) 커서와 카운터를 스레드와 **원자적으로** 함께 저장합니다. (b) `load_state` 직후 불변식을 검증합니다(커서가 가리키는 참가자가 존재하는지, 턴 수가 스레드 길이와 맞는지). (c) 취소 시에는 저장을 거부하거나 마지막 일관된 턴 경계로 되돌린 뒤 저장합니다.

**Q4. "Cline은 클라우드 세션에서 HITL을 아예 자동 승인으로 대체했습니다. 당신이 리뷰어라면 승인하겠습니까?"**

- **모범 사고 흐름:**
  1. **맥락 이해:** 📌 PR #13799와 코드 주석에 따르면 클라우드 세션은 "사용자가 떠나도 계속 도는" 원격 샌드박스입니다. 실행 중 동기 승인 대기를 원격에서 구현하려면 장기 대기, 다중 클라이언트 재개, 연결 끊김 처리가 모두 필요합니다. 이 비용을 감안하면 HITL을 제거하는 것은 합리적인 범위 축소입니다.
  2. **조건부 승인 기준:** 샌드박스가 실제로 격리되어 있는가(외부 자격 증명이나 프로덕션 네트워크에 접근할 수 없는가)를 확인하겠습니다. 격리가 보장되면 자동 승인의 피해 반경이 샌드박스 안으로 한정되므로 승인합니다. 격리가 보장되지 않으면 승인하지 않습니다.
  3. **보완 요구:** (a) `resolveToolPolicy` 수준에서 파괴적 도구 목록을 클라우드에서도 비활성화하는 deny 정책을 둡니다. (b) 장기적으로는 동기 대기가 아니라 B·C식 "종료 → 상태 저장 → 사람 응답으로 재개" 경로를 마련합니다. (c) 60초 grace period 같은 타이밍 의존 한계는 명시적 세션 소유권(lease)으로 대체합니다.
  4. **핵심 메시지:** HITL은 "모든 곳에 넣는 것"이 아닙니다. **피해 반경과 대기 비용을 저울질해 어디에 둘지 고르는 것**입니다. 자동 승인 자체보다 그 결정의 전제(격리)를 검증하지 않는 것이 더 위험합니다.
