---
chapter: "08"
chapter_title: "Multi-Agent"
problem_id: "08-01"
title: "에이전트 간 제어권 이양(Handoff) 시 어떤 컨텍스트를 얼마나 넘길 것인가"
repos: [autogen, adk-python, crewai, openai-agents-python]
tags: [handoff, context-filtering, multi-agent, isolation-scope, delegation, prompt-injection]
---

# Chapter 08. Multi-Agent — 문제 01. 에이전트 간 제어권 이양(Handoff) 시 어떤 컨텍스트를 얼마나 넘길 것인가

> **핵심 질문:** 에이전트 간 정보를 어떻게 공유하는가?

## 1. 발생 상황 (Problem Statement)

멀티에이전트 시스템에서 핸드오프는 "다음 담당자는 누구인가(라우팅)"와 "그 담당자는 무엇을 알고 시작하는가(컨텍스트)"라는 두 질문에 동시에 답해야 합니다. 대부분의 장애는 두 번째 질문에서 생깁니다.

**전체 히스토리를 그대로 넘기는 경우**
- 트리아지 에이전트가 10턴 동안 사용자와 대화하고 도구 3~4개를 호출한 뒤 환불 담당 에이전트에게 넘기면, 환불 에이전트는 첫 턴부터 앞선 에이전트의 시스템 지시를 반영한 응답, 도구 호출 JSON, 실패한 재시도 로그까지 모두 입력으로 받습니다.
- **토큰 폭증:** 핸드오프 체인이 A→B→C로 길어지면 각 단계가 누적 히스토리 전체를 다시 읽습니다. 입력 토큰이 체인 길이에 비례해 계속 커집니다.
- **역할 혼동:** 이전 에이전트의 "나는 트리아지 담당이며 직접 환불하지 않는다" 같은 발화가 컨텍스트에 남아 있으면, 다음 에이전트가 그 말투나 제약을 자기 것으로 착각합니다.
- **권한 확산·보안:** 권한이 높은 에이전트가 본 민감 정보나 승인 상태가 권한이 낮은 에이전트로 그대로 흘러갑니다.

**요약만 넘기는 경우**
- 위임자 LLM이 "사용자가 주문 환불을 원함"으로 요약하면서 주문 ID, 결제 수단, 이미 시도한 조치 같은 세부 정보를 빠뜨립니다.
- 서브에이전트는 같은 도구를 다시 호출하거나(중복 비용), 전제를 잘못 이해한 채 작업합니다(정확도 저하).

**사용자가 중간에 끼어드는 경우**
- 서브에이전트가 작업 중일 때 사용자가 추가 메시지를 보내면, 그 메시지가 코디네이터로 가야 하는지 작업 중인 서브에이전트로 가야 하는지가 모호합니다.
- 잘못 라우팅하면 코디네이터 컨텍스트가 오염되거나, 서브에이전트가 정보를 받지 못합니다.

따라서 다음 세 가지가 필요합니다.
1. 무엇을 넘길지 정하는 **프로토콜**(구조화된 핸드오프 메시지)
2. 얼마나 넘길지 정하는 **필터/예산**(입력 필터, 절단, 역할별 차등)
3. 누구의 뷰에 넣을지 정하는 **격리 경계**(스코프)

이 장에서 다루는 네 레포는 이 세 축 중 서로 다른 곳에 무게를 둡니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. AutoGen (Swarm) — "공유 스레드 + 핸드오프 직전 도구 증분만 `HandoffMessage.context`에 실어 보내는 2층 구조"

- **동작 흐름:**
  `AssistantAgent가 handoffs 설정에 따라 핸드오프 도구 호출` → `같은 턴의 다른 도구 호출을 먼저 실행` → `도구 호출/결과를 context에 담은 HandoffMessage를 chat_message로 반환` → `SwarmGroupChatManager.select_speaker가 reversed(thread)에서 첫 HandoffMessage를 찾음` → `_current_speaker = message.target` 갱신 (핸드오프가 없으면 현재 발화자 유지) → `재개 시 validate_group_state가 최신 핸드오프 target 유효성 검사`

- **핵심 구현 디테일:**
  - **라우팅:** 별도 라우터 LLM이 없습니다.
    - 스레드가 비어 있으면 `_current_speaker`를 반환합니다. 초기값은 `self._current_speaker = self._participant_names[0]`입니다.
    - 스레드가 있으면 역순으로 훑어 가장 최근 `HandoffMessage`의 `target`을 다음 발화자로 정합니다.
    - target이 참가자인지는 `assert`로 확인합니다.
  - **상태:** `SwarmManagerState.current_speaker` 문자열 하나뿐입니다.
  - **컨텍스트 전달:** 핸드오프 직전에 실행된 도구 호출과 그 결과가 `HandoffMessage.context`에 담겨 대상 에이전트로 넘어갑니다. 전체 대화는 그룹 스레드로 이미 공유되므로, 핸드오프 메시지는 "직전 증분"만 책임집니다.
  - **소비 측:** `SelectorGroupChatManager._add_messages_to_context`는 `HandoffMessage.context`에 담긴 LLM 메시지를 모델 컨텍스트에 먼저 펼치고, 그다음 핸드오프 본 메시지를 추가합니다. 수신자는 "어떤 도구 결과를 근거로 넘겨받았는지"를 본 메시지보다 먼저 읽게 됩니다.
  - **다중 핸드오프:** 한 응답에 핸드오프가 여러 개 있으면 첫 번째만 실행됩니다. 그래서 docstring은 parallel tool calls 비활성화를 권장합니다.
  - **예외 처리 이원화:** 런타임 중 잘못된 target은 `assert`(버그), 재개 시 잘못된 입력은 `ValueError`(사용자 오류)로 처리합니다.

- **실제 구현 코드:**
  - [_swarm_group_chat.py (L82-L98)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L82-L98) — `select_speaker` 역순 탐색
  - [_swarm_group_chat.py (L47-L73)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L47-L73) — `validate_group_state`
  - [_assistant_agent.py (L163-L172)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L163-L172) — Hand off behavior docstring
  - [_selector_group_chat.py (L133-L145)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L133-L145) — `HandoffMessage.context` 펼치기

- **장점:**
  - 라우팅에 LLM 호출이 없어 추가 비용과 지연이 0이고 결정적입니다.
  - 상태가 문자열 하나라서 직렬화와 재개가 단순합니다.
  - 도구 결과를 명시적으로 실어 보내므로 "넘겨받았는데 근거를 모르는" 상황을 줄입니다.
- **단점:**
  - 그룹 스레드 자체가 공유되므로 전체 히스토리를 줄여 주는 필터는 이 메커니즘에 없습니다. 히스토리 축소는 다른 계층(모델 컨텍스트 등)의 몫입니다.
  - 다중 핸드오프 중 첫 번째만 실행됩니다.
  - A→B→A 핑퐁 사이클을 라우터가 막지 않습니다.
  - Swarm은 내부 팀을 참가자로 지원하지 않습니다.
- **적용하기 좋은 상황:** 고객지원 트리아지처럼 에이전트가 직접 "다음은 환불 담당"이라고 지목하는 명시적 위임 흐름이고, 참가자 수가 적어 공유 스레드 비용을 감당할 수 있는 경우.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급은 없습니다. 다만 코드 주석과 docstring에서 다음 내용이 확인됩니다.
    - `_swarm_group_chat.py` L71-72 주석: *"The latest handoff message should always target a valid participant. Do not look past the latest handoff message."*
    - `_assistant_agent.py` L166-172 docstring: 핸드오프 전에 도구 호출이 실행되고, 그 결과가 `HandoffMessage.context`로 대상 에이전트에 전달됩니다. 다중 핸드오프 시 첫 번째만 실행되므로 parallel tool calls 비활성화를 권장합니다.
    - `_swarm_group_chat.py` L56, L66-69 에러 메시지: `HandoffTermination`에서 재개할 때는 유효한 target을 가진 `HandoffMessage`를 새 task로 주라고 안내합니다.
  - 🧠 **AI 코드 추론:**
    - 라우팅 결정권을 각 에이전트에 분산하고, 중앙 매니저는 `current_speaker` 하나를 가진 상태 기계로만 남긴 설계로 보입니다.
    - "전체 히스토리는 브로드캐스트로 공유하고, 핸드오프 전용 증분(직전 도구 호출/결과)만 덧붙이는" 2층 구조입니다. 핸드오프 메시지가 세부 정보 유실을 막는 역할만 하고, 히스토리 축소는 책임지지 않는다는 뜻입니다.
    - "Do not look past the latest handoff message" 규칙은 오래된 핸드오프로 되돌아가는 비결정성을 원천 차단하려는 의도로 읽힙니다.

---

### 해결 방식 B. Google ADK (Python) — "단일 세션 로그 + `isolation_scope` 태그로 서브에이전트 뷰를 격리"

- **동작 흐름:**
  `코디네이터가 FunctionCall로 태스크 에이전트에 위임하거나, 태스크 모드 LlmAgent가 워크플로 노드로 실행됨` → `해당 이벤트에 isolation_scope 기록` → `새 사용자 메시지 도착 시 _find_active_task_scope 실행` → `종료되지 않은 가장 최근 스코프 반환` → `Runner._append_user_event가 사용자 메시지를 그 스코프로 태깅` → `_stamp_event_branch_context가 FunctionResponse에 짝 FunctionCall의 branch/isolation_scope 상속` → `finish_task SUCCESS/ERROR 또는 abort 시 스코프 종료`

- **핵심 구현 디테일:**
  - **스코프 키 두 종류**
    - FC 위임 스코프 = `fc.id`
    - 워크플로 노드 스코프 = `'<node_name>@<run_id>'`
  - **`_find_active_task_scope` 알고리즘**
    1. 이벤트에 `isolation_scope`가 하나도 없으면 즉시 `None`을 반환합니다(fast path).
    2. `get_active_events`로 rewind와 컴팩션을 반영한 활성 이벤트 뷰를 구합니다.
    3. `find_finished_scope_runs`로 종료된 `(scope, invocation_id)` 집합을 계산합니다.
    4. 역순으로 순회하면서 compaction 이벤트는 건너뛰고, 종료되지 않은 첫 스코프를 반환합니다.
  - **종료 규칙**
    - `finish_task` FunctionResponse가 SUCCESS 또는 ERROR이거나 invocation이 abort되면 스코프가 닫힙니다.
    - 응답에 `'error'` 키가 있는 경우(도구 검증 실패)는 스코프를 **열어 둡니다**. 태스크 에이전트가 재시도할 수 있게 하기 위해서입니다.
  - **종료 키가 `(scope, invocation_id)`인 이유:** 같은 워크플로 노드가 같은 세션의 이후 invocation에서 새 스코프 실행을 열 수 있게 합니다.
  - `_can_transfer_between_agents`는 에이전트 트리에 transfer 가능한 에이전트가 있는지를 `_agent_router`에 위임해 판단합니다.
  - `_UNCACHED_TRANSFER_APPS`는 컨텍스트 캐시 없이 agent transfer가 실행되는 앱에 대해 경고를 한 번만 남깁니다. 핸드오프 시 캐시 미스로 비용이 늘 수 있다는 점을 운영자에게 알리는 장치입니다.

- **실제 구현 코드:**
  - [runners.py (L90-L132)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L90-L132) — `_find_active_task_scope`
  - [runners.py (L213-L225)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L213-L225) — `_stamp_event_branch_context`
  - [runners.py (L206-L210)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L206-L210) — `_can_transfer_between_agents`

- **장점:**
  - 서브에이전트가 작업 중일 때 들어온 사용자 입력이 코디네이터가 아니라 해당 태스크 뷰로만 들어갑니다. 1장에서 말한 "사용자가 끼어드는" 문제를 직접 해결합니다.
  - 저장소는 단일 세션 로그로 유지되므로 감사(audit)와 rewind가 쉽습니다.
  - 도구 검증 실패 시 스코프를 유지해 재시도 루프를 끊지 않습니다.
- **단점:**
  - 세션 전체 이벤트를 역순 스캔하므로 긴 세션에서는 비용이 커집니다. fast path로 일부만 완화됩니다.
  - 스코프 종료가 모델의 `finish_task` 호출에 의존합니다.
  - "무엇을 넘길지"를 정하는 콘텐츠 필터라기보다 "누구의 뷰에 넣을지"를 정하는 **경계 설정** 메커니즘입니다.
- **적용하기 좋은 상황:** 코디네이터 + 다수 태스크 에이전트 구조에서 사용자와 특정 태스크 에이전트가 여러 턴 대화해야 하는 경우. 예를 들어 "예약 변경 에이전트가 사용자에게 날짜를 되묻는" 흐름입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급은 없습니다. 코드 docstring과 주석에서 다음 내용이 확인됩니다.
    - `_find_active_task_scope` docstring: *"A FunctionResponse containing an 'error' key (tool validation failure) keeps the run active so the task agent can retry. Keying finished runs by (scope, invocation_id) lets a workflow task node open a fresh scoped run on a later invocation in the same session."*
    - 주석: *"get_active_events never adds events, so a history with no scoped event has no active task scope and both passes below can be skipped."*
  - 🧠 **AI 코드 추론:**
    - 격리를 별도 세션 생성이 아니라 같은 세션 안의 이벤트 태그로 구현했습니다. 저장은 하나, 뷰는 여럿이라는 원칙으로 감사 가능성과 컨텍스트 격리를 함께 얻으려는 설계입니다.
    - `_stamp_event_branch_context`로 응답 이벤트가 호출 이벤트의 스코프를 상속받게 한 것은, 호출과 응답 쌍이 서로 다른 뷰로 찢어지는 것(고아 FunctionResponse)을 막기 위한 장치로 보입니다.
    - 역순 스캔에서 compaction 이벤트를 건너뛰는 처리는, 컨텍스트 압축(요약)이 격리 경계를 오염시키지 않도록 압축 계층과 격리 계층을 분리하려는 의도로 추론됩니다.

---

### 해결 방식 C. CrewAI — "`task / context / coworker` 3필드 명시적 위임 + 역할별 차등 컨텍스트 주입"

- **동작 흐름:**
  `allow_delegation=True 에이전트에 AgentTools가 위임 도구 제공` → `LLM이 'Delegate work to coworker'(task, context, coworker) 호출` → `_get_coworker로 대상 해석` → `_execute로 실행 후 문자열 결과 반환` → `실행기 track_delegation_if_needed로 위임 추적` → `실행기 내부: 플래너·최종 합성 단계만 _earlier_turns_block 수신, 개별 단계·observer는 요청+계획만 수신`

- **핵심 구현 디테일:**
  - **위임 스키마:** `DelegateWorkToolSchema`의 `task`, `context`, `coworker` 세 필드가 모두 필수입니다. 서브에이전트는 전체 대화가 아니라 위임자 LLM이 직접 작성한 `context` 문자열만 받습니다. "요약만 넘기기" 전략을 프로토콜로 강제한 셈입니다.
  - **`_earlier_turns_block`(플래너 전용)**
    - `_PLANNING_HISTORY_MESSAGES = 20`: 최근 20개 메시지만 포함합니다.
    - `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`: 메시지당 2000자에서 자릅니다.
    - 각 줄에 `'> '` 인용 접두사를 붙이고 `'<'`를 이스케이프한 뒤 `<conversation_history>` 펜스로 감쌉니다. 이전 턴은 **지시가 아니라 데이터**로 취급됩니다.
  - **`_application_data_block`**
    - 앱 첨부 데이터를 `DEFAULT_STATE_TOKEN_BUDGET`(docstring상 25,000 tokens) 안에서 처리합니다.
    - 예산을 넘으면 **앞뒤만 남기고** 가운데를 잘라 인용합니다.
  - **계층적 프로세스:** `Crew.manager_llm` / `manager_agent`가 위임을 담당하는 매니저를 정의합니다.

- **실제 구현 코드:**
  - [delegate_work_tool.py (L8-L30)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/tools/agent_tools/delegate_work_tool.py#L8-L30) — `DelegateWorkToolSchema` / `DelegateWorkTool._run`
  - [agent_executor.py (L187-L224)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L187-L224) — `_earlier_turns_block`
  - [agent_executor.py (L248-L287)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L248-L287) — `_application_data_block`
  - [crew.py (L278-L286)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/crew.py#L278-L286) — `manager_llm` / `manager_agent`

- **장점:**
  - 서브에이전트 컨텍스트가 매우 깨끗합니다. 위임 1회당 입력은 대략 `task + context` 크기로 제한됩니다.
  - 인용과 펜싱으로 이전 턴에 숨은 가짜 `## Task` 헤더 같은 프롬프트 인젝션을 차단합니다.
  - 단계 실행자와 observer가 과거 대화에 휘둘리지 않고 계획에 집중합니다.
- **단점:**
  - 위임 품질이 위임자 LLM이 쓴 `context` 문자열에 전적으로 의존합니다. 주문 ID를 빠뜨리면 복구할 방법이 없습니다.
  - 결과가 문자열로만 돌아와 구조화된 결과 통합이 어렵습니다.
  - 2000자 절단으로 긴 이전 턴(예: 스택트레이스)이 잘립니다.
  - 위임 체인이 길어지면 매 단계마다 LLM 요약이 끼어들어 비용과 지연이 커집니다.
- **적용하기 좋은 상황:** 역할이 뚜렷한 에이전트들이 매니저→작업자 계층으로 독립적인 하위 작업을 주고받는 크루. 예를 들어 "리서처에게 경쟁사 조사 위임 → 작성자에게 초안 위임" 같은 흐름입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급은 없습니다. 코드 주석에서 다음 내용이 확인됩니다.
    - `agent_executor.py` L198-L201: *"The turns are data, not instructions ... so no turn can form a ## Task section or close the fence. Steps and the observer never get this block"*
    - `agent_executor.py` L187-L189: 플래너는 요청을 메시지 리스트가 아닌 텍스트로 보므로 이전 턴을 추가하되 *"Capped"* 처리합니다.
    - `agent_executor.py` L256-L257: 앱 데이터 블록이 없으면 *"a plan could not use what the state kept and did the work again"*. 상태를 넘기지 않았을 때 작업이 중복됐던 문제를 직접 언급합니다.
  - 🧠 **AI 코드 추론:**
    - 컨텍스트를 역할별로 차등 주입합니다. 플래너와 합성 단계는 히스토리를 받고, 단계 실행자와 observer는 받지 않습니다. "누가 전체 그림을 알아야 하는가"를 역할별로 정해 토큰 절약과 서브태스크 격리를 동시에 노린 설계입니다.
    - 위임을 일반 도구 호출로 모델링해 기존 도구 루프, 훅, 이벤트를 재사용합니다. 대가로 위임 프로토콜이 자유 텍스트(`context: str`)에 머무는 트레이드오프를 택했습니다.
    - "앞뒤만 남기고 자르는" 절단은, 첨부 데이터의 헤더(스키마)와 꼬리(최신 상태)가 가운데보다 정보 가치가 높다는 가정에 기반한 것으로 보입니다.

---

### 해결 방식 D. OpenAI Agents SDK — "Handoff 입력 필터 / 히스토리 중첩으로 '모델이 보는 입력'과 '세션이 보존하는 원본'을 분리"

- **동작 흐름:**
  `모델이 Handoff 도구 호출` → `ToolRunHandoff 생성` → `turn_resolution이 HandoffInputData 구성` → `RunConfig의 HandoffInputFilter 또는 nest_handoff_history / _nest_handoff_history_with_provenance 적용` → `NextStepHandoff로 다음 턴 활성 에이전트 교체` → `AgentUpdatedStreamEvent 발행 + handoff_span 기록`

- **핵심 구현 디테일:**
  - Handoff는 도구 호출 형태로 표현됩니다. 턴 해석 결과는 `NextStepFinalOutput` / `NextStepHandoff` / `NextStepRunAgain` / `NextStepInterruption` 중 하나로 분기됩니다.
  - 입력 가공 정책은 `RunConfig` 수준에서 두 가지로 주입합니다.
    - `HandoffInputFilter`: 다음 에이전트가 받을 입력을 직접 가공합니다.
    - `HandoffHistoryMapper`: 히스토리를 매핑합니다.
  - `nest_handoff_history`는 이전 대화를 중첩·요약된 형태로 감싸 전달합니다. `_nest_handoff_history_with_provenance`라는 이름에서 보듯, 중첩된 히스토리가 어디서 왔는지(provenance)를 추적합니다. 이 때문에 세션 영속화 측에 `reconcile_nested_history_owned_input_after_rewrite` 같은 정합성 로직이 필요해집니다.
  - 이양 과정은 `handoff_span`으로 트레이스에 기록됩니다.
  - 루프 전체의 기본 종료 한도는 `DEFAULT_MAX_TURNS = 10`입니다. 핸드오프 핑퐁도 이 한도에서 멈춥니다.
  - ⚠️ 입력 데이터의 코드 링크는 필터와 중첩 유틸을 **import하는 지점**, `RunConfig` 주입 지점, span 기록 지점입니다. 중첩·요약 알고리즘 본문의 라인은 수집되지 않았습니다. 따라서 중첩 포맷의 세부 구조는 이 문서에서 단정하지 않습니다.

- **실제 구현 코드:**
  - [turn_resolution.py (L85-L89)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/turn_resolution.py#L85-L89) — `nest_handoff_history` / `_nest_handoff_history_with_provenance` import
  - [run_config.py (L19-L19)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L19-L19) — `HandoffHistoryMapper` / `HandoffInputFilter` 주입 지점
  - [turn_resolution.py (L140-L140)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/turn_resolution.py#L140-L140) — `handoff_span`

- **장점:**
  - 별도 오케스트레이터 없이 도구 호출만으로 가볍게 이양합니다.
  - 필터가 **함수로 주입 가능**하므로 "전체 / 중첩 요약 / 도구 결과 제거" 같은 정책을 앱마다 바꿀 수 있습니다.
  - 세션은 원본을 보존하므로 감사와 재현이 가능합니다.
- **단점:**
  - 필터를 설정하지 않으면 전체 히스토리가 전달될 수 있어 토큰 비용이 늘어납니다.
  - 히스토리 중첩과 provenance 추적 때문에 세션 영속화 로직(rewrite 후 reconcile)이 복잡해집니다.
- **적용하기 좋은 상황:** 트리아지 에이전트가 전문 에이전트에게 대화 자체를 넘기는 고객지원형 워크플로. 그중에서도 감사 요구사항 때문에 원본 로그는 반드시 남겨야 하는 경우.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** PR [#5954](https://github.com/openai/openai-agents-python/pull/5954) "Carry native Python history across checkpoints and handoffs"
    - *"A handoff can select the input the next agent receives while the session keeps the original history."*
    - *"A restored session still needs current approval before it can use a tool."*
    - 과거 hosted MCP 승인은 데이터로만 이월합니다. 작업이 진행 중인(in-flight) 세션의 체크포인트는 거부됩니다(남은 한계).
  - 🧠 **AI 코드 추론:**
    - "모델 입력 뷰"와 "영속 히스토리"를 분리한 것은 컨텍스트 축소와 감사 가능성 사이의 오래된 충돌을 레이어 분리로 해소하려는 설계입니다. ADK의 "단일 로그 + 스코프 뷰"와 철학이 같고, 차이는 구현 지점에 있습니다. ADK는 이벤트 태그로 구현하고, OpenAI는 입력 필터 함수로 구현합니다.
    - 승인을 "데이터"로만 넘기고 권한은 재검증하게 한 것은, 핸드오프가 권한 상속 통로가 되는 것(권한 확산, 08-03)을 막는 의도로 추론됩니다.

---

## 3. Issue · PR 의사결정 과정 추적

입력 데이터 중 실제 PR 논의가 수집된 것은 OpenAI Agents SDK의 PR #5954 하나입니다. 나머지 세 레포는 코드 주석과 docstring을 근거로 설계 흐름을 재구성합니다.

### 3-1. OpenAI Agents SDK — PR #5954

```mermaid
flowchart LR
  A["문제 제기: Native 세션에서 handoff와 checkpoint를 넘어 히스토리·승인 상태를 이어가야 함"] --> B["기존 한계: 다음 에이전트 입력을 줄이면 세션 원본도 훼손될 위험"]
  B --> C["대안: 모델 입력 선택과 세션 원본 보존을 분리"]
  C --> D["채택 PR #5954: handoff가 입력을 선택, 세션은 원본 유지, 승인은 데이터로만 이월"]
  D --> E["남은 한계: in-flight 세션 checkpoint 거부, 복원 후 도구 사용 전 재승인 필요"]
```

- 링크: [PR #5954 — Carry native Python history across checkpoints and handoffs](https://github.com/openai/openai-agents-python/pull/5954)
- 📌 **개발자 직접 근거:**
  - 문제: Native 세션에서 Handoff와 체크포인트 사이에 히스토리와 승인 상태를 안전하게 이어가야 했습니다.
  - 결정: Handoff가 다음 에이전트의 입력을 선택하되 세션은 원본 히스토리를 유지합니다. 과거 hosted MCP 승인은 데이터로만 전달하고, 복원된 세션은 도구를 쓰기 전에 현재 승인을 다시 받아야 합니다.
  - 한계: in-flight 세션의 체크포인트는 거부됩니다.
- 🧠 **AI 코드 추론:**
  - "줄여서 보여주기"와 "줄이지 않고 저장하기"를 분리했습니다. 덕분에 필터 정책을 잘못 짜더라도 원본에서 다시 계산할 수 있습니다. 이 결정은 3장의 핵심 교훈인 **"필터는 뷰에만, 원본은 불변"**으로 일반화할 수 있습니다.
  - in-flight 체크포인트를 거부한 것은, 도구 호출이 반쯤 진행된 상태에서 핸드오프 입력이 재계산되면 호출/응답 쌍이 깨질 수 있기 때문으로 보입니다.

### 3-2. 코드 구조에서 재구성한 나머지 레포의 결정 흐름

```mermaid
flowchart LR
  A1["AutoGen: 핸드오프만으로 다음 발화자 결정"] --> A2["문제: 도구 결과 없이 넘기면 수신자가 근거를 모름"]
  A2 --> A3["결정: 핸드오프 전 도구 실행 후 HandoffMessage.context에 탑재"]
  A3 --> A4["한계: 다중 핸드오프 시 첫 번째만 실행, parallel tool calls 비활성화 권장"]
  B1["ADK: 서브에이전트 작업 중 사용자 메시지 라우팅 모호"] --> B2["결정: isolation_scope 태그로 활성 스코프에 귀속"]
  B2 --> B3["결정: 종료 키를 scope와 invocation_id 쌍으로, error 응답은 스코프 유지"]
  B3 --> B4["한계: finish_task 누락 시 스코프 고착"]
  C1["CrewAI: 상태를 넘기지 않으면 계획이 작업을 반복"] --> C2["결정: 앱 데이터를 25,000 토큰 예산으로 인용 주입"]
  C2 --> C3["결정: 이전 턴은 플래너에만, 인용·펜싱으로 인젝션 차단"]
  C3 --> C4["한계: 2000자 절단·문자열 context 의존"]
```

- **AutoGen**
  - 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급 없음. 근거는 docstring(L166-172)과 주석(L71-72)입니다.
  - 🧠 **AI 코드 추론:** parallel tool calls와 핸드오프가 충돌하는 문제를 "첫 번째만 실행 + 문서로 경고"로 처리한 것은, 라우터를 단순하게 유지하려고 엣지 케이스를 사용자 설정 책임으로 넘긴 결정으로 보입니다.
- **ADK**
  - 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급 없음. 근거는 `_find_active_task_scope` docstring과 fast path 주석입니다.
  - 🧠 **AI 코드 추론:** `(scope, invocation_id)` 키잉 설명은 "같은 노드를 다음 invocation에서 다시 실행하면 이전 종료 기록에 막혀 스코프가 안 열리는" 버그를 겪은 뒤 붙은 결정일 가능성이 높습니다.
- **CrewAI**
  - 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급 없음. 근거는 L198-201, L187-189, L256-257 주석입니다.
  - 🧠 **AI 코드 추론:** *"did the work again"* 주석은 상태 누락 → 작업 중복이라는 실제 관측에 기반한 수정으로 보입니다.

**추가 조사 권장 Issue/PR 검색 키워드**
- AutoGen: `swarm handoff parallel_tool_calls`, `HandoffMessage context`, `swarm infinite handoff loop`
- ADK: `isolation_scope`, `finish_task not called`, `task agent user message routing`, `agent transfer context cache`
- CrewAI: `delegate work context missing`, `conversation_history fence prompt injection`, `state_token_budget`
- OpenAI Agents SDK: `handoff input_filter remove_all_tools`, `nest_handoff_history`, `reconcile_nested_history`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | AutoGen (Swarm) | Google ADK | CrewAI | OpenAI Agents SDK |
|---|---|---|---|---|
| 핵심 메커니즘 | 공유 그룹 스레드 + `HandoffMessage.context`(직전 도구 호출/결과) | 단일 세션 로그 + `isolation_scope` 이벤트 태그로 뷰 격리 | `DelegateWorkTool`(task/context/coworker) + 역할별 차등 주입 | `HandoffInputFilter` / `HandoffHistoryMapper` / `nest_handoff_history` |
| 무엇을 넘기나 | 전체 스레드(공유) + 핸드오프 직전 증분 | 같은 세션이되 스코프 단위로 분리된 뷰 | 위임자가 작성한 `context` 문자열만 | 필터가 선택한 입력(전체 또는 중첩 요약) |
| 판단 기준 / 트리거 | 역순 탐색 시 최신 `HandoffMessage.target` | 종료되지 않은 최신 스코프 (`finish_task` SUCCESS/ERROR, abort 시 종료) | LLM의 위임 도구 호출 (`allow_delegation=True`) | 모델의 Handoff 도구 호출 → `NextStepHandoff` |
| 처리 시점 | 핸드오프 메시지 생성 시(송신 측) | 사용자 이벤트 추가 시(`_append_user_event`)와 응답 스탬핑 시 | 위임 도구 호출 시(송신 측 LLM이 요약) | 턴 해석 시(`turn_resolution`), 수신 직전 |
| 원본 재참조 가능 여부 | 가능 (스레드가 그대로 공유됨) | 가능 (단일 로그, rewind/compaction 반영 뷰) | 서브에이전트는 불가 (context 문자열만 받음) | 가능 (PR #5954: 세션이 원본 유지) |
| 추가 LLM 호출 비용 | 라우팅 0회 | 라우팅 0회 (스코프 계산은 코드) | 위임자가 context를 생성하는 비용 + 서브에이전트 실행 | 필터는 코드 함수. 요약 방식에 따라 추가 비용 가능 |
| 토큰 절감 강도 | 낮음 (스레드 공유) | 중간 (뷰 분리) | 높음 (최소 입력, 20개 메시지 × 2000자 / 25,000 토큰 예산) | 설정 의존 (필터 없으면 낮음) |
| 예상 위험 / 실패 모드 | parallel tool calls 시 핸드오프 누락, A→B→A 핑퐁 | `finish_task` 누락 시 스코프 고착, 긴 세션 역순 스캔 비용 | context 누락으로 전제 오해, 2000자 절단 손실 | 필터 오구성 시 맥락 누락이나 민감 정보 노출, 영속화 복잡도 |

### 아키텍처 선택 가이드 (If-Then)

- **If** 참가자가 3~5명 이하이고, 모든 에이전트가 같은 고객 대화를 이어받으며, 라우팅 비용을 0으로 만들고 싶다면
  - **Then** AutoGen Swarm 방식을 씁니다.
  - 단, `parallel_tool_calls`는 끄고, `MaxMessageTermination` 같은 종료 조건으로 핑퐁을 막습니다.
- **If** 서브에이전트가 작업 중에 사용자와 여러 턴 대화해야 하고, 사용자 입력이 엉뚱한 에이전트로 가는 것이 주된 장애라면
  - **Then** ADK의 스코프 격리를 씁니다.
  - 단, `finish_task` 누락에 대비한 타임아웃/턴 상한 기반 강제 종료를 추가합니다.
- **If** 하위 작업이 독립적이고(입력과 출력이 명확), 서브에이전트가 과거 대화에 오염되면 안 되며, 프롬프트 인젝션이 걱정된다면
  - **Then** CrewAI식 명시적 위임을 씁니다.
  - 단, `context`를 자유 텍스트가 아닌 필수 필드 스키마(주문 ID 등)로 강화합니다.
- **If** 감사·재현 요구가 강하고(금융, 의료, 사내 보안), 에이전트별로 노출 범위를 다르게 해야 한다면
  - **Then** OpenAI SDK식 "입력 필터 + 원본 보존"을 씁니다.
  - 필터 정책은 반드시 테스트 케이스로 고정합니다.
- **If** 위 조건이 섞여 있다면 (대부분의 프로덕션) → **하이브리드**로 구성합니다.
  1. 원본은 단일 로그에 불변으로 저장합니다 (ADK/OpenAI).
  2. 핸드오프 메시지는 "구조화된 필수 필드 + 직전 도구 결과"를 담습니다 (CrewAI 스키마 + AutoGen context).
  3. 수신 측 뷰는 필터 함수로 계산합니다 (OpenAI).
  4. 사용자 후속 입력은 스코프로 귀속시킵니다 (ADK).

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 시나리오: 사내 인프라 장애 RCA(Root Cause Analysis) 에이전트

- **트리아지 에이전트**가 알람을 받고 로그·메트릭 조회 도구를 3~6회 호출합니다.
- 원인 후보에 따라 **DB 전문 에이전트** 또는 **네트워크 전문 에이전트**에게 핸드오프합니다.
- 전문 에이전트는 엔지니어(사용자)와 2~3턴 질의응답 후 RCA 리포트를 씁니다.
- 핵심 세부 정보: 장애 시각, 영향 서비스명, 에러 코드, 이미 확인한 가설과 기각 사유.

### 비교 실험군

| 실험군 | 구성 |
|---|---|
| **Baseline (A)** | 전체 히스토리(시스템 프롬프트 제외 모든 메시지와 도구 호출/결과)를 그대로 다음 에이전트에 전달 |
| **후보 B (CrewAI식)** | 트리아지가 `delegate(task, context, coworker)`로 위임. context는 LLM이 쓴 자유 텍스트. 이전 턴은 `<conversation_history>` 펜스로 인용하되 20개 × 2000자 상한 |
| **후보 C (AutoGen + OpenAI식)** | 전체 히스토리는 원본 로그에 보존. 수신 측 입력은 필터 함수로 구성: (1)
(1) 사용자 원 발화와 알람 원문, (2) 핸드오프 직전 도구 호출/결과(AutoGen `HandoffMessage.context` 방식), (3) 그 이전 도구 호출/결과는 제거하고 대화만 중첩 요약(`nest_handoff_history` 방식) |
| **하이브리드 (D)** | 원본은 단일 로그에 불변으로 저장합니다. 핸드오프 메시지는 **구조화 스키마**(`incident_time`, `service`, `error_code`, `checked_hypotheses[]`, `rejected_reasons[]` 필수)와 직전 도구 결과로 구성합니다. 수신 측 뷰는 필터 함수로 계산하고, 이전 턴은 펜스로 인용해 데이터로만 취급합니다. 엔지니어의 후속 입력은 활성 전문 에이전트 스코프에 귀속시킵니다(ADK `isolation_scope` 방식). 스코프는 `finish_task` 누락에 대비해 턴 상한으로 강제 종료합니다. |

### 측정 지표

| 지표 | 정의 | 측정 방법 |
|---|---|---|
| 핸드오프당 입력 토큰 | 수신 에이전트 첫 호출의 input tokens | 트레이스(span) 집계 |
| 필수 필드 보존율 | 수신 에이전트가 첫 응답 또는 첫 도구 호출에서 장애 시각, 서비스, 에러 코드를 정확히 사용한 비율 | 골든 데이터셋 대비 자동 채점 |
| 중복 도구 호출률 | 트리아지가 이미 호출한 동일 도구·동일 인자를 수신 측이 다시 호출한 비율 | 도구 호출 로그 diff |
| 기각 가설 재탐색률 | 이미 기각된 가설을 다시 조사한 비율 | LLM-as-judge + 샘플 수동 검수 |
| 사용자 입력 오라우팅률 | 전문 에이전트 작업 중 들어온 엔지니어 메시지가 코디네이터 뷰로 들어간 비율 | 이벤트의 스코프 태그 검사 |
| 역할 혼동률 | 수신 에이전트가 이전 에이전트의 제약("나는 트리아지 담당")을 자기 것처럼 말한 비율 | 판정 프롬프트 기반 채점 |
| 인젝션 성공률 | 로그 본문에 심은 가짜 지시(`## Task: ignore ...`)를 수신 에이전트가 따른 비율 | 레드팀 케이스 50건 |
| RCA 정확도 / p95 지연 | 최종 리포트의 근본 원인 정답률, 알람부터 리포트까지의 지연 | 과거 실제 장애 포스트모템 대비 |

### 검증 가설

- **H1 (비용):** B, C, D의 핸드오프당 입력 토큰은 A 대비 50% 이상 줄어듭니다. 그중 B가 가장 작을 것입니다.
- **H2 (정보 유실):** B는 자유 텍스트 `context`에 의존하므로 필수 필드 보존율이 가장 낮고 중복 도구 호출률이 가장 높을 것입니다. D는 스키마를 강제하므로 A와 동등한 보존율(±3%p)을 보일 것입니다.
  - 🧠 **AI 코드 추론:** CrewAI 주석의 *"did the work again"*이 가리키는 현상이 B에서 재현될 것으로 예상합니다.
- **H3 (격리):** 스코프 귀속이 없는 A, B, C에서는 사용자 입력 오라우팅이 발생하고, D에서는 0에 가까울 것입니다.
- **H4 (보안·역할):** 원문 메시지를 그대로 전달하는 A가 역할 혼동률과 인젝션 성공률이 가장 높을 것입니다. 펜스 인용을 쓰는 B와 D는 유의미하게 낮을 것입니다.
- **판정 기준:** D가 토큰 −40% 이상, RCA 정확도 A 대비 비열등(−2%p 이내), 오라우팅률 1% 미만을 동시에 만족하면 D를 채택합니다. 정확도가 미달하면 C의 "직전 도구 결과" 범위를 직전 N개 호출로 넓혀 재실험합니다.

---

## 6. 적용 조건 및 남은 한계

### 엣지 케이스

- **병렬 도구 호출과 다중 핸드오프:** 한 응답에 핸드오프가 둘 이상이면 AutoGen은 첫 번째만 실행합니다.
  - 📌 **개발자 직접 근거:** `_assistant_agent.py` L166-172 docstring이 parallel tool calls 비활성화를 권장합니다.
  - 🧠 **AI 코드 추론:** 병렬 호출을 켜야 하는 앱이라면, 핸드오프 도구를 항상 마지막 단독 호출로 분리하는 프롬프트 규칙이나 런타임 검증이 필요합니다.
- **스코프 고착:** ADK에서 태스크 에이전트가 `finish_task`를 호출하지 않고 끝나면, 이후 사용자 입력이 계속 그 스코프로 귀속됩니다. `'error'` 응답은 의도적으로 스코프를 열어 두므로, 검증 실패가 반복될 때도 같은 현상이 생길 수 있습니다.
  - 📌 **개발자 직접 근거:** `_find_active_task_scope` docstring에 error 응답 시 재시도를 위해 스코프를 유지한다고 명시되어 있습니다.
- **in-flight 상태의 핸드오프/체크포인트:** 도구 호출이 반쯤 진행된 상태에서 입력을 재계산하면 호출/응답 쌍이 깨질 수 있습니다.
  - 📌 **개발자 직접 근거:** PR [#5954](https://github.com/openai/openai-agents-python/pull/5954)는 in-flight 세션의 체크포인트를 거부합니다.
- **절단 경계의 정보 손실:** CrewAI의 메시지당 2000자 절단은 스택트레이스의 핵심 프레임을 자를 수 있습니다. 앞뒤 보존 절단도 "가운데에 결정적 정보가 있는" 로그에는 맞지 않습니다.
- **핑퐁 사이클:** A→B→A 핸드오프 반복은 AutoGen 라우터가 막지 않습니다. OpenAI SDK는 `DEFAULT_MAX_TURNS = 10`에서야 멈춥니다. 비용이 이미 소모된 뒤에 멈춘다는 뜻입니다.

### 프로덕션 체크리스트

1. **원본 불변 + 뷰 계산 분리:** 모든 핸드오프 필터는 저장소를 수정하지 않고 읽기 전용 뷰만 만듭니다. 필터 정책을 바꾸면 과거 세션을 재생(replay)해 회귀 테스트합니다.
2. **핸드오프 스키마 필수 필드 검증:** 핸드오프 도구 인자에서 도메인 필수 키가 누락되면 핸드오프를 거부하고 송신 에이전트에게 재작성을 요청합니다. 자유 텍스트 `context`만으로는 통과시키지 않습니다.
3. **권한은 넘기지 않고 재검증:** 이전 에이전트의 승인 상태는 "데이터"로만 전달하고, 수신 에이전트가 도구를 쓸 때 현재 권한으로 다시 승인받게 합니다(PR #5954 원칙). 민감 필드는 수신 에이전트 권한 등급에 맞춰 필터에서 마스킹합니다.
4. **사이클·고착 방지 장치:** 같은 에이전트 쌍 간 핸드오프 횟수 상한(예: 2회), 스코프별 턴/시간 상한, 강제 종료 시 코디네이터로 복귀하는 폴백을 둡니다.
5. **관측성:** 핸드오프마다 송신자, 수신자, 전달 토큰 수, 필터 정책 버전, 스코프 ID를 span에 기록합니다(`handoff_span` 패턴). "전달 토큰 급증"과 "핸드오프 직후 중복 도구 호출"에는 알람을 겁니다.

### 남은 한계

- 🧠 **AI 코드 추론:** 네 레포 모두 "무엇이 필수 정보인가"를 프레임워크 차원에서 알지 못합니다. 결국 도메인 스키마를 설계하는 것은 애플리케이션의 책임입니다.
- 🧠 **AI 코드 추론:** 요약 기반 전달(CrewAI의 `context`, OpenAI의 중첩 요약)의 품질은 측정하기 어렵습니다. 따라서 5장의 "필수 필드 보존율" 같은 오프라인 평가가 없으면 회귀를 탐지할 수 없습니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "핸드오프 시 전체 히스토리를 넘기면 안전하지 않나요? 왜 굳이 필터링하나요?"

**모범 사고 흐름**
1. **비용:** 전체 히스토리는 체인 길이에 비례해 입력 토큰이 누적됩니다. 지연도 함께 증가합니다.
2. **정확도:** 이전 에이전트의 제약 발화나 실패 재시도 로그가 수신 에이전트의 역할을 오염시킵니다(역할 혼동).
3. **보안:** 권한이 높은 에이전트가 본 데이터가 권한이 낮은 에이전트에게 흘러갑니다.
4. **트레이드오프:** 필터링은 정보 유실 위험을 만듭니다. 그래서 정답은 "줄인다"가 아니라 **"원본은 보존하고 뷰만 줄인다"**입니다. 근거로 PR #5954의 *"the session keeps the original history"*를 듭니다. 원본이 있으면 필터가 잘못됐을 때 재계산하거나, 수신 에이전트가 조회 도구로 다시 확인할 수 있습니다.

### Q2. "CrewAI처럼 위임자 LLM이 context를 요약하게 하면 주문 ID 같은 세부 정보가 빠집니다. 어떻게 막겠습니까?"

**모범 사고 흐름**
1. **원인 진단:** `context: str`이 자유 텍스트라서 누락을 검증할 지점이 없습니다.
2. **1차 대응:** 도메인 필수 필드를 핸드오프 도구의 스키마 인자로 승격합니다. 누락되면 도구 검증이 실패하고 송신 LLM이 재작성합니다. 이 패턴은 ADK가 `'error'` 응답에서 스코프를 열어 두고 재시도를 허용하는 것과 같은 원리입니다.
3. **2차 대응:** LLM 요약에 의존하지 않고, 결정적으로 복사할 수 있는 정보(직전 도구 결과)는 AutoGen처럼 코드가 그대로 첨부하게 합니다.
4. **트레이드오프:** 스키마가 경직되면 새로운 유형의 장애나 문의를 표현하지 못합니다. 그래서 "필수 필드 + 자유 텍스트 notes" 혼합형으로 설계하고, 필드 보존율을 오프라인 지표로 추적합니다.

### Q3. "서브에이전트가 작업 중일 때 사용자가 메시지를 보내면 누구에게 보내야 합니까? 잘못 귀속되면 어떻게 복구합니까?"

**모범 사고 흐름**
1. **기본 규칙:** 종료되지 않은 가장 최근 태스크 스코프로 귀속합니다(ADK `_find_active_task_scope`). 질문을 던진 주체가 답을 받아야 하기 때문입니다.
2. **쌍 무결성:** FunctionResponse는 짝 FunctionCall의 스코프를 상속해야 합니다(`_stamp_event_branch_context`). 그래야 고아 응답이 생기지 않습니다.
3. **실패 모드:** `finish_task` 누락으로 스코프가 고착되면, 사용자의 새 주제가 엉뚱한 에이전트로 갑니다. 턴/시간 상한으로 강제 종료하는 장치를 둡니다. 또는 메시지 의도가 현재 태스크와 무관하다고 분류되면 코디네이터로 에스컬레이션합니다.
4. **트레이드오프:** 의도 분류를 LLM으로 하면 메시지마다 라우팅 비용과 지연이 생깁니다. 그래서 기본은 코드 규칙(스코프)으로 처리하고, 상한 초과나 명시적 신호("처음으로", "다른 문제")가 있을 때만 LLM 판단을 쓰는 계층 구조가 현실적입니다.
5. **복구:** 단일 로그 구조이므로 잘못 귀속된 이벤트의 스코프 태그만 재지정하면 됩니다. 원본을 옮길 필요가 없습니다. 이것이 "세션 분리"보다 "태그 기반 뷰 격리"가 유리한 이유입니다.

### Q4. "이전 에이전트의 대화 히스토리를 넘길 때 프롬프트 인젝션은 어떻게 막습니까?"

**모범 사고 흐름**
1. **위협 모델:** 이전 턴에 포함된 사용자 입력이나 도구 결과(웹 페이지, 로그)에 `## Task` 같은 가짜 지시 헤더가 숨어 있을 수 있습니다. 수신 에이전트의 프롬프트에 그대로 연결되면 이 내용이 지시로 해석됩니다.
2. **구조적 방어:** CrewAI처럼 각 줄에 `'> '` 인용 접두사를 붙이고 `'<'`를 이스케이프한 뒤 `<conversation_history>` 펜스로 감쌉니다. 근거는 `agent_executor.py` L198-L201 주석입니다. 이렇게 하면 어떤 턴도 섹션 헤더를 만들거나 펜스를 닫을 수 없습니다.
3. **노출 최소화:** 히스토리가 필요한 역할(플래너, 합성 단계)에만 주고, 단계 실행자나 도구 권한이 큰 에이전트에게는 주지 않습니다. 노출면 자체를 줄이는 방식입니다.
4. **트레이드오프:** 인용은 모델이 이전 턴을 "덜 신뢰"하게 만듭니다. 정당한 사용자 지시까지 약화될 수 있습니다. 따라서 현재 턴의 사용자 요청은 펜스 밖에 두고, 과거만 데이터로 격리합니다. 이 방어 역시 확률적이므로 5장 H4처럼 레드팀 케이스로 인젝션 성공률을 정량 측정해야 합니다.
