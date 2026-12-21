---
chapter: "06"
chapter_title: "Loop Control"
problem_id: "06-01"
title: "같은 도구 호출과 실패를 무한 반복하는 Doom Loop를 어떻게 탐지하고 탈출하는가"
repos: [autogen, browser-use, cline, opencode]
tags: [doom-loop, stall-detection, termination-condition, budget-reservation, consecutive-failure-counter, crash-loop]
---

# Chapter 06. Loop Control — 문제 01. 같은 도구 호출과 실패를 무한 반복하는 Doom Loop를 어떻게 탐지하고 탈출하는가

> **핵심 질문:** 무한 반복과 불필요한 행동을 어떻게 방지하는가?

## 1. 발생 상황 (Problem Statement)

Doom Loop는 에이전트가 **스스로 진전이 없다는 사실을 인식하지 못한 채** 같은 행동을 반복하는 상태입니다. 실제 운영에서는 대략 네 가지 형태로 나타납니다.

| 유형 | 전형적 증상 | 이번 비교에서 다루는 레포 |
|---|---|---|
| **동일 실패 반복** | 같은 인자로 `read_file("/wrong/path")`를 실패할 때까지 반복합니다. 에러 메시지를 읽고도 경로를 바꾸지 않습니다. | (직접 탐지하는 레포 없음, 아래 설명 참조) |
| **진동(oscillation)** | A 페이지 → B 페이지 → A 페이지를 오가거나, 두 에이전트가 서로에게 일을 계속 넘깁니다. | AutoGen(정체 카운터, 연속 발화자 제한) |
| **출력 절단 반복** | 모델이 출력 토큰 한계에 걸려 도구 호출 없이 끊긴 응답을 계속 냅니다. | Cline |
| **크래시 루프** | 특정 턴이 프로세스를 죽이고, 재시작 후 같은 턴을 재개하다 또 죽습니다. | OpenCode |

방치하면 생기는 장애는 다음과 같습니다.
- **비용 폭증:** 매 반복마다 누적 컨텍스트 전체를 다시 전송합니다. 반복 횟수 N에 대해 토큰 비용이 대략 O(N²)으로 늘어납니다.
- **SLA 위반 및 빈 결과:** 시간 예산을 모두 소진하고도 사용자에게 아무것도 전달하지 못합니다. browser-use 개발자가 직접 겪은 `timeout=25`에서 "the run ended empty" 사례가 여기에 해당합니다.
- **외부 부작용 중복:** 크래시 루프가 이어지면 이미 실행한 쓰기, 결제, 메일 발송 같은 동작이 반복될 수 있습니다. OpenCode는 이를 "at-least-once"라고 명시합니다.
- **상태 불일치:** 강제 취소로 루프를 끊으면 팀이나 세션 상태가 꼬여 다음 실행이 즉시 종료되거나 복구되지 않습니다. AutoGen의 CancellationToken 경고가 이 경우입니다.

**미리 밝혀 두는 사실:** 이번에 분석한 4개 레포 중 어느 것도 "같은 도구 + 같은 인자 + 같은 에러"를 지문(fingerprint)으로 비교해 탐지하는 로직을 수집된 코드 안에 갖고 있지 않습니다. browser-use는 0.x의 휴리스틱 루프 탐지를 **오히려 제거**했습니다. 그래서 이 장의 핵심 교훈은 "탐지 알고리즘"보다 **"어느 계층에서, 무엇을 진전(progress)으로 정의하고, 어떤 카운터를 언제 리셋하는가"**라는 설계 선택에 있습니다.

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. AutoGen — LLM Ledger 기반 정체(stall) 카운터와 조합형 다층 종료 조건

- **동작 흐름:**
  `handle_start (이미 terminated면 StopMessage)` → `GATHER FACTS (closed-book) → CREATE A PLAN` → `_n_stalls = 0` → `_reenter_outer_loop` → `handle_agent_response: delta = inner_messages + chat_message` → `stop_message = await termination_condition(delta)` → (발화 시) `termination_condition.reset()` → `_signal_termination` / (미발화 시) `_orchestrate_step`

- **핵심 구현 디테일:**
  - **오케스트레이터 계층(MagenticOne):**
    - `__init__`이 `max_stalls: int`를 받고 `self._n_rounds`, `self._n_stalls`를 상태로 둡니다.
    - Progress Ledger의 JSON 파싱 실패에는 별도 상한 `self._max_json_retries = 10`을 둡니다. 정체 감지와 별개로, 오케스트레이터 자신의 출력 파싱이 루프에 빠지는 것을 막는 2차 안전장치입니다.
    - 주의할 점이 있습니다. `_n_stalls`를 실제로 증가시키고 `max_stalls`와 비교해 재계획하는 `_orchestrate_step` 본문은 수집된 코드 범위에 없습니다. 증가 조건(예: "진전 없음" 판정 기준)은 이 데이터로 검증할 수 없습니다.
  - **팀 계층:**
    - `TerminationCondition`은 매 응답의 **델타 메시지만** 받아 호출되는 Callable입니다. 발화하면 즉시 `reset()`한 뒤 종료 신호를 보냅니다. 그래서 같은 팀 인스턴스를 다시 `run`할 수 있습니다.
    - 별도로 `max_turns`(기본 `None`, 무제한)가 있습니다.
  - **선택기 계층(Selector):**
    - `previous_speaker`가 있고 `allow_repeated_speaker=False`이면 직전 발화자를 후보에서 뺍니다.
    - 후보가 1명이면 LLM 호출을 건너뜁니다.
    - LLM 선택 결과가 유효하지 않으면 `while num_attempts < max_attempts`로 재시도합니다. 상한은 `max_selector_attempts`입니다.
  - **에이전트 계층:**
    - `AssistantAgentConfig.max_tool_iterations: int = Field(default=1, ge=1)`입니다.
    - 모델이 텍스트를 반환하거나 이 상한에 도달하면 도구 루프가 끝납니다.

- **실제 구현 코드:**
  - [_magentic_one_orchestrator.py (L91-L99)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L91-L99): `max_stalls`, `_max_json_retries = 10`, Ledger 필드 초기화
  - [_magentic_one_orchestrator.py (L134-L190)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L134-L190): facts → plan → outer loop 진입
  - [_magentic_one_orchestrator.py (L138-L144)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L138-L144): 이미 종료 상태면 즉시 StopMessage
  - [_magentic_one_orchestrator.py (L192-L220)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L192-L220) · [(L206-L213)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L206-L213): 델타 기반 종료 평가 → reset → 종료 신호
  - [_selector_group_chat.py (L194-L217)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L194-L217): 연속 발화자 제외
  - [_selector_group_chat.py (L247-L249)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L247-L249): `max_attempts` 재시도 루프
  - [_assistant_agent.py (L85-L85)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L85-L85): `max_tool_iterations`
  - [_base_group_chat.py (L254-L263)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L254-L263): 종료 후 reset, `ExternalTermination` 권장

- **장점:**
  - 진전 여부를 **LLM이 Ledger 관점에서 의미적으로 판단**하므로 "인자는 다르지만 실질적으로 같은 시도"도 정체로 잡을 수 있습니다.
  - 팀, 선택기, 에이전트 세 계층의 한도를 독립적으로 조합할 수 있습니다.
  - `n_stalls`가 직렬화 상태에 포함되어 재개 이후에도 정체 판단이 이어집니다.
- **단점:**
  - 기본값이 `termination_condition=None`, `max_turns=None`이라 설정을 빠뜨리면 무한 실행됩니다. 문서에도 "the group chat will run indefinitely"라고 적혀 있습니다.
  - 정체 판정 자체가 매 단계 LLM 호출이라 비용과 지연이 큽니다.
  - Ledger JSON 파싱 실패가 반복되면 최대 10회 재시도 비용이 붙습니다.
  - 동일 도구/인자 패턴을 결정론적으로 탐지하는 내장 로직은 없습니다.
- **적용하기 좋은 상황:**
  - 웹 브라우징, 코딩, 파일 처리 같은 이질적 에이전트를 묶은 개방형 장기 과제
  - "진전"의 정의가 문자열 비교로는 안 되는 의미적 작업

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - L156-158 주석: "Outer Loop for first time / Create the initial task ledger"
    - L163-164 주석: "1. GATHER FACTS - create a closed book task…"
    - L176-177 주석: "2. CREATE A PLAN - plan based on available information"
    - L248 docstring: "Not used in this orchestrator, we select next speaker in _orchestrate_step."
    - `_base_group_chat.py` 주석: "Setting the cancellation token potentially put the team in an inconsistent state… To gracefully stop the team, use ExternalTermination instead."
    - `_assistant_agent.py` docstring: "The agent stops when either the model returns a text response (instead of tool calls) or the maximum number of iterations is reached."
    - PR #688: "A parameter allow_repeat_speaker is also added"
  - 🧠 **AI 코드 추론:**
    - `n_stalls`를 `_n_rounds`와 분리해 상태로 둔 점에서 "라운드 수는 많지만 진전이 있는 경우"와 "정체"를 구분하려는 의도가 보입니다. 정체가 `max_stalls`에 도달하면 facts update와 재계획으로 외부 루프에 재진입하는 2단 구조로 추정됩니다(해당 분기 코드는 미수집).
    - `max_tool_iterations` 기본값을 1로 둔 것은 에이전트 내부 도구 루프를 보수적으로 막고, 반복 제어를 팀 레벨 종료 조건에 맡기려는 선택으로 보입니다.
    - `allow_repeated_speaker=False`는 한 에이전트가 자기 자신을 계속 선택하는 독백형 루프를 **구조적으로 차단**하는 간접적 Doom Loop 완화책입니다.

### 해결 방식 B. Browser Use — 휴리스틱 루프 탐지를 걷어내고 "예산 예약 + delivery-only 턴"으로 탈출 보장

- **동작 흐름:**
  `python() 호출 → left = delivery_at() - 경과시간` → `left <= 0이면 [NO_TIME] 반환` → `셀 타임아웃 = min(cell_timeout_s + grace, max(left, 1.0))` → `max_steps / timeout / browser_gone 도달 시 budget_hit 기록, finalizing 전환` → `DELIVER_NOW 프롬프트 + DELIVERY_TOOLS 강제` → `검증된 결과 없으면 DELIVERY_REPAIR 1회` → `partial()로 checkpoint(partial=True) 복구`

- **핵심 구현 디테일:**
  - **기본 예산:** `timeout_s = 1700`, `max_steps = 1000`, `cell_timeout_s = 120`, ultrafast `grace = 10s`
  - **delivery 시작 시점:** `delivery_at = timeout_s - max(0.1*timeout_s, min(30, 0.5*timeout_s))`
    - 기본 1700초 → `max(170, 30) = 170`초를 예약 → 1530초 시점에 delivery-only 턴 시작
    - `timeout=25` → `max(2.5, min(30, 12.5)) = 12.5`초를 예약. 10% 규칙만 쓰면 2.5초밖에 남지 않던 문제를 "최대 30초, 단 예산의 절반까지"라는 하한으로 보정합니다.
  - **셀 타임아웃 클램프:** 셀 하나가 delivery 예약 시간을 잠식하지 못하게 남은 시간 `left`로 상한을 겁니다. `max(left, 1.0)`으로 최소 1초는 보장합니다.
  - **delivery 턴의 실행 차단:** delivery 턴부터는 python 셀이 `NO_TIME` 또는 `NOT_RUN`으로 거부됩니다. 허용 도구는 `DELIVERY_TOOLS = ['finish_from_repl', 'finish']`뿐입니다.
  - **repair 1회 제한:** `checked_delivery` 플래그로 delivery guard가 **1회만** 작동합니다. 종료 단계 자체가 루프가 되는 것을 막습니다.
  - **재방문 집계:** `CellStats`가 URL 해시로 재방문(revisits)을 집계하지만, 텔레메트리일 뿐 제어 분기에는 쓰이지 않습니다.

- **실제 구현 코드:**
  - [loop.py (L94-L104)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L94-L104): `DELIVER_NOW` / `DELIVERY_REPAIR` / `DELIVERY_TOOLS`
  - [loop.py (L128-L129)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L128-L129): `NOT_RUN` / `NO_TIME`
  - [loop.py (L139-L152)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L139-L152): `Session` 필드(`timeout_s`, `max_steps`, `checked_delivery`, `budget_hit`)
  - [loop.py (L169-L184)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L169-L184): `delivery_at` / `time_left` / `partial`
  - [loop.py (L195-L208)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L195-L208): 남은 시간 체크와 셀 타임아웃 클램프
  - [service.py (L130-L142)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L130-L142): 0.x planner / loop_detection 옵션 `REMOVED`
  - [worker.py (L208-L213)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L208-L213): `CellStats.url` 재방문 해시 집계

- **장점:**
  - 루프에 빠지든 아니든 **결과 제출 단계가 시간적으로 예약**되어 있어 빈 결과로 끝나지 않습니다.
  - 탐지 휴리스틱의 오탐(정상적인 재시도를 루프로 오인해 끊는 문제)이 원천적으로 없습니다.
  - 구현이 단순합니다.
- **단점:**
  - 같은 실패 셀을 반복해도 **예산이 끝날 때까지 낭비**합니다. 기본 1530초, 1000스텝은 루프가 생기면 비싼 상한입니다.
  - 루프를 "탈출"한다기보다 "시간이 되면 강제로 마무리"하는 방식입니다.
- **적용하기 좋은 상황:**
  - SLA나 비용 상한이 명확하고, 실패해도 부분 결과에 가치가 있는 데이터 수집 및 스크래핑 작업
  - 자기 교정 능력이 강한 최신 모델을 쓰는 경우

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `loop.py` L170-171 docstring: "timeout=25 left it 2.5 s: the run ended empty". 짧은 예산에서 delivery를 앞당긴 이유입니다.
    - L200-201 주석: grace를 남은 시간에 더하면 "a short run(timeout=...) lost the delivery turn"
    - L99 주석: DELIVERY_REPAIR는 "bu-pi src/agent.ts:560, verbatim"
    - `worker.py` L136 주석: "hashes of URLs this worker saw (loop detection); never leave this process"
    - `service.py`에서 loop detection 옵션이 `REMOVED`로 표시됨
    - 제거 이유를 설명하는 PR/Issue는 수집된 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - "에이전트가 스스로 멈출 것"을 기대하지 않고 **하네스가 시간을 예약**해 제출을 보장하는 설계입니다.
    - `loop_detection_window` 같은 휴리스틱을 제거한 것은 오탐 비용과 유지보수 부담을 줄이고 강한 모델의 자기 교정에 의존하겠다는 단순화 트레이드오프로 보입니다.
    - URL 해시 집계를 남겨 둔 것은 향후 탐지를 재도입할 때를 대비한 관측 데이터 확보로 추정됩니다. "never leave this process"는 프라이버시 경계입니다.

### 해결 방식 C. Cline — "진전 시 리셋되는" 연속 실패 카운터로 출력 절단 루프 차단

- **동작 흐름:**
  `모델 응답이 max_tokens로 종료 && 도구 호출 없음 → 절단 감지` → `MAX_TOKENS_RECOVERY_NUDGE를 대화 메시지로 추가해 재요청` → `연속 절단 카운터++` → `카운터 > MAX_TOKENS_RECOVERY_LIMIT(3)이면 실행 실패로 종료` / `도구 호출이 생성된 턴이면 카운터 = 0`

- **핵심 구현 디테일:**
  - `MAX_TOKENS_RECOVERY_LIMIT = 3`
  - `MAX_TOKENS_RECOVERY_NUDGE = "Your previous response was cut off because it reached the model output-token limit..."`
  - **진전(progress)의 정의 = 도구 호출 생성.** 카운터는 *누적* 실패가 아니라 *연속* 실패만 셉니다. 단발성 과도한 응답 한 번은 복구되고, 계속 넘치는 모델은 끝납니다.
  - 텔레메트리 이벤트 `TASK_MAX_TOKENS_RECOVERY_EVENT`가 임포트되어 있습니다.

- **실제 구현 코드:**
  - [agent-runtime.ts (L61-L75)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L75): 상수 정의와 리셋 정책 주석

- **장점:**
  - 판정이 결정론적이고 추가 LLM 호출이 없습니다.
  - nudge로 "원인 정보(출력이 잘렸다)"를 모델에 피드백하므로, 단순 재시도가 아니라 **행동 변화를 유도하는 재시도**입니다.
- **단점:**
  - 3이라는 고정값이 모델과 작업에 따라 너무 관대하거나 엄격할 수 있습니다.
  - **"도구 호출 = 진전"이라는 정의가 핵심 허점입니다.** 같은 인자로 실패하는 도구를 반복 호출하는 진짜 Doom Loop는 매 턴 도구 호출을 만들어 내므로 이 카운터를 계속 리셋시킵니다.
  - 절단과 도구 호출이 번갈아 나오면 무한에 가까운 동작이 가능합니다.
- **적용하기 좋은 상황:**
  - 대용량 파일 생성이나 긴 diff 출력처럼 출력 토큰 한계에 자주 걸리는 코딩 에이전트

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `agent-runtime.ts` L64-71 주석: "The counter resets on any turn that makes progress (produces a tool call), so this bounds only a run of consecutive cut-off turns — a single over-long response recovers, while a model that keeps overflowing still ends rather than looping forever."
    - 관련 PR/Issue는 수집된 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - 실패 유형별로 **전용 카운터 + 전용 nudge**를 두는 패턴입니다. 범용 루프 탐지 대신 원인이 명확한 실패 모드 하나를 정밀 차단합니다.
    - nudge를 시스템 프롬프트가 아닌 대화 메시지로 넣는 것은 프롬프트 캐시 무효화를 피하려는 의도일 가능성이 있습니다.
    - 텔레메트리 이벤트는 모델별 절단 빈도를 보고 한도를 조정하기 위한 관측 장치로 보입니다.

### 해결 방식 D. OpenCode — SQLite에 영속화된 per-turn 재시작 카운터로 크래시 루프 차단

- **동작 흐름:**
  `부트 → resumeSuspendedSessions()로 고아 클레임 세션 조회` → `prepareResume(sessionID) → store.countResume()로 영속 카운터++` → `attempts > maxAttempts(10)이면 SessionEvent.Execution.Failed 발행 + store.release() + SessionDoorbell.silence()` / `아니면 SessionEvent.Synthetic("Continue after restart") 주입 후 재개` → `터미널 이벤트가 카운터 리셋 및 클레임 해제`

- **핵심 구현 디테일:**
  - `DEFAULT_MAX_ATTEMPTS = 10`
  - `RESUME_EXHAUSTED = { type: 'aborted', message: 'Execution was interrupted repeatedly and will not be resumed automatically.' }`
  - **카운터를 증가시키는 시점:** 재개 *이전*입니다. 그래서 재개 도중 SIGKILL을 당해도 시도가 이미 기록되어 있습니다.
  - **카운터를 리셋하는 조건:** 오직 터미널 이벤트(완료나 실패)뿐입니다. 부분 진행 후 재크래시는 리셋되지 않습니다.
  - **예산 단위:** 세션이 아니라 **턴**입니다. 정상 완료된 턴은 카운터를 남기지 않습니다.

- **실제 구현 코드:**
  - [restart.ts (L52-L70)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L52-L70): `RESUME_EXHAUSTED`, `DEFAULT_MAX_ATTEMPTS`, `Options`
  - [restart.ts (L100-L117)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L100-L117): 서비스 인터페이스와 at-least-once 주석
  - [restart.ts (L159-L183)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L159-L183): `prepareResume`의 카운터 증가와 임계값 초과 분기

- **장점:**
  - 인메모리 카운터로는 절대 잡을 수 없는 "프로세스를 죽이는 턴"을 SIGKILL이나 isolate eviction 이후에도 탐지합니다.
  - 리셋 조건이 엄격해 우회되지 않습니다.
- **단점:**
  - 한도 초과 후 사용자가 수동으로 재개하는 경로가 명시적으로 없습니다.
  - 복구 경로 자체가 크래시하면 같은 클레임이 다시 처리됩니다(at-least-once).
  - 같은 DB를 공유하는 비관리형 프로세스 간에는 스윕이 충돌할 수 있습니다.
  - 프로세스 내부의 논리적 Doom Loop(같은 도구 반복)는 다루지 않습니다.
- **적용하기 좋은 상황:**
  - 서버형 및 관리형 배포 환경에서 장시간 백그라운드 세션을 운영하는 경우

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `restart.ts` L60-67 주석: "The counter is durable and only a terminal event resets it, so a turn that keeps dying cannot crash-loop across restarts. Turns that complete never accumulate: the budget is per-turn, not per-session."
    - L100-116 주석: "Recovery is at-least-once: local coordination prevents concurrent drains, not repeated external side effects after a crash."
    - 비관리형 환경 제한은 "unregistered servers sharing the database never sweep"로 명시되어 있습니다.
    - 관련 PR/Issue는 수집된 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - `store.release()`와 `SessionDoorbell.silence()`를 commit 콜백으로 묶은 것은 "실패 이벤트는 발행됐는데 클레임이 남아 다음 부트에 또 재개되는" 경쟁 조건을 막기 위한 원자성 확보로 보입니다.
    - `"Continue after restart"` 합성 메시지는 LLM이 재시작 맥락을 인지해 완료된 단계를 반복하지 않도록 하는 **의미적 루프 완화**입니다.

## 3. Issue · PR 의사결정 과정 추적

수집된 Issue/PR 데이터는 **AutoGen의 PR 2건뿐**입니다. 나머지 3개 레포는 코드 주석이 유일한 직접 근거입니다.

```mermaid
flowchart LR
  A["발화자 선택 제어 요구 (PR #688)"] --> B["0.2 GroupChat: 같은 에이전트 연속 발화로 독백 루프 가능"]
  B --> C["auto / manual / random / round_robin + allow_repeat_speaker 도입"]
  C --> D["현행: RoundRobin·Selector 팀 분리, allow_repeated_speaker, max_selector_attempts"]
  D --> E["종료 기준 다양화 요구 (PR #4123 AgentNameTermination)"]
  E --> F["남은 한계: 동일 도구·인자 반복을 직접 탐지하는 조건은 없음"]
```

- **[PR #688 — Update speaker selector in GroupChat and update some notebooks](https://github.com/microsoft/autogen/pull/688)**
  - 📌 **개발자 직접 근거:** "There are a lot of ask for having more control on speaker selection... A parameter allow_repeat_speaker is also added." 선택 방식(auto/manual/random/round_robin)과 연속 발화 허용 여부 파라미터가 도입되었습니다.
  - 🧠 **AI 코드 추론:** 이 결정이 현재 `SelectorGroupChatManager.select_speaker`에서 `previous_speaker`를 후보에서 빼는 분기로 이어졌습니다. 이는 루프를 *탐지*하는 것이 아니라 루프가 생길 수 있는 *구조를 제거*하는 접근입니다. 다만 A→B→A→B 진동은 막지 못합니다. 0.2 시대 PR이라 현재 팀 클래스 분리 구조와는 세부가 다릅니다.

- **[PR #4123 — Agent name termination](https://github.com/microsoft/autogen/pull/4123)**
  - 📌 **개발자 직접 근거:** 마지막 발화 에이전트 이름으로 종료하는 조건이 없어서 `AgentNameTermination`을 추가했습니다. 외부 의존성이 없어 리뷰 요청에 따라 `autogen-agentchat` 패키지로 옮겼습니다.
  - 🧠 **AI 코드 추론:** 종료 조건을 "델타를 받는 Callable" 플러그인으로 늘려 가는 확장 방향을 보여 줍니다. 같은 인터페이스로 "최근 N개 델타에서 동일 `FunctionCall`(name+arguments)이 k회 반복되면 종료" 같은 **사용자 정의 Doom Loop 조건**을 쉽게 끼워 넣을 수 있습니다. 해당 조건 구현 코드 자체는 수집 데이터에 없습니다.

- **PR 데이터가 없는 레포에 대한 추가 조사 키워드:**
  - **browser-use:** `loop_detection removed`, `loop_detection_window`, `1.0 rewrite planner removed`, `delivery turn timeout empty result`
  - **Cline:** `max_tokens recovery`, `output token limit cut off loop`, `MAX_TOKENS_RECOVERY_LIMIT`, `consecutive mistake`
  - **OpenCode:** `crash loop resume`, `countResume`, `orphaned claim sweep`, `session restart at-least-once`
  - **AutoGen:** `max_stalls`, `progress ledger is_progress_being_made`, `is_in_loop`, `magentic one replan`

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | AutoGen | Browser Use | Cline | OpenCode |
|---|---|---|---|---|
| 핵심 메커니즘 | LLM Ledger 정체 카운터(`n_stalls`/`max_stalls`) + 조합형 `TerminationCondition` + 다층 한도 | 시간·스텝 예산 + delivery-only 턴 예약 + 1회 repair | 실패 유형 전용 연속 카운터 + 교정 nudge | SQLite 영속 per-turn 재시작 카운터 |
| 판단 기준 / 트리거 | 오케스트레이터 LLM의 진전 판정, 메시지 델타, `max_turns`, `max_tool_iterations` | 경과 시간 ≥ `delivery_at`, `max_steps`, `browser_gone` | `max_tokens` 종료 && 도구 호출 없음이 연속 3회 초과 | `attempts > 10` (재개 직전 증가) |
| 진전(리셋) 정의 | LLM이 판단(의미적) | 없음(탐지하지 않음) | 도구 호출 생성 | 턴의 터미널 이벤트 |
| 처리 시점 | 매 에이전트 응답 직후 | 매 셀 실행 전, 예산 임박 시 | 매 모델 응답 직후 | 프로세스 부트 시 |
| 원본/상태 재참조 가능 여부 | Ledger(task/facts/plan/n_stalls) 직렬화로 재개 가능 | `partial()`로 checkpoint 부분 결과 복구 | 대화에 nudge가 남아 모델이 원인 재참조 가능 | 이벤트 저장소 + 합성 "Continue after restart"로 맥락 유지 |
| 추가 LLM 호출 비용 | 높음(매 단계 Ledger, JSON 재시도 최대 10회) | 낮음(delivery 1회 + repair 최대 1회) | 없음(재요청 자체는 발생) | 없음 |
| 예상 위험 / 실패 모드 | 기본 무제한 설정, Ledger 판정 오류로 정체-재계획 사이클, 하드 취소 시 상태 불일치 | 루프가 예산 끝까지 지속되어 비용 낭비 | 실패하는 도구 호출이 "진전"으로 간주되어 카운터 무력화 | at-least-once 부작용 중복, 수동 재개 경로 부재, DB 공유 충돌 |

**아키텍처 선택 가이드 (If-Then):**
- **If** "진전"을 문자열이나 인자 비교로 정의할 수 없는 개방형 멀티에이전트 작업이고 LLM 비용을 감당할 수 있다 → **AutoGen식 의미적 정체 카운터**를 쓰십시오. 단, `max_turns`와 `TerminationCondition`을 반드시 함께 설정하십시오. 기본값이 무제한입니다.
- **If** 정확한 탐지보다 "어떤 경우에도 결과를 제출하고 SLA를 지키는 것"이 최우선이다 → **browser-use식 예산 예약**을 **바닥(floor) 안전망**으로 쓰십시오. 이것만으로 루프 비용을 줄일 수는 없습니다.
- **If** 원인이 명확한 특정 실패 모드(출력 절단, 스키마 오류, 권한 거부 등)가 반복된다 → **Cline식 유형별 연속 카운터 + 원인 nudge**를 실패 유형마다 두십시오. 리셋 조건을 "도구 호출 생성"이 아니라 **"도구 호출 *성공* 또는 새 관측 생성"**으로 강화하십시오.
- **If** 장시간 서버형 세션이 있고 프로세스 크래시가 발생할 수 있다 → **OpenCode식 영속 카운터**가 필수입니다. 인메모리 카운터는 크래시와 함께 사라집니다.
- **If** 프로덕션 코딩이나 운영 에이전트를 만든다 → 하이브리드로 결합하십시오. 구성은 다음 다섯 가지입니다.
  1. (도구명 + 정규화된 인자 + 에러 해시) 지문 기반 결정론적 탐지: 수집 레포에 없는 공백을 메우는 부분입니다.
  2. 유형별 연속 카운터와 nudge
  3. 탐지 후 1회 개입 뒤에도 지속되면 LLM 재계획
  4. 예산 예약 delivery
  5. 영속 크래시 카운터

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오: 사내 RCA(장애 원인 분석) 에이전트**
- 도구는 `query_logs(service, time_range, filter)`, `get_metrics(...)`, `kubectl_describe(...)`, `read_runbook(...)`입니다.
- 대표적인 Doom Loop는 다음 세 가지입니다.
  - 존재하지 않는 서비스명으로 `query_logs`를 같은 인자로 반복 호출하는 경우
  - 로그와 메트릭 사이를 오가며 같은 시간 구간만 반복 조회하는 진동
  - 대용량 로그 덤프로 인한 출력 절단 반복

**비교 실험군 설계:**
- **Baseline (A):** `max_steps = 40`, `timeout = 600s`만 둡니다. 탐지는 없습니다.
- **후보 B (Cline 방식):** Baseline에 실패 유형별 연속 카운터를 더합니다.
  - 대상 유형은 출력 절단, 동일 도구 에러, 스키마 오류입니다.
  - 한도는 3이고, 각 유형에 원인 nudge를 둡니다.
  - 리셋 조건은 Cline 원본대로 "도구 호출 생성"입니다.
- **후보 C (AutoGen 방식):** Baseline에 매 3스텝마다 경량 LLM Progress Ledger를 더합니다.
  - Ledger 필드는 `is_progress_being_made`와 `is_in_loop`입니다(필드명은 실험 설계용 가정).
  - 정체가 2회 누적되면 facts update와 재계획을 수행합니다.
  - JSON 재시도 한도는 3입니다.
- **하이브리드 (D):**
  - ① `fingerprint = hash(tool_name, canonical_json(args), normalize(error_msg))`를 최근 6스텝 윈도우로 비교합니다. 같은 지문이 2회 나오면 "이미 시도한 호출: {args} → {error}" nudge를 주고, 3회면 해당 지문을 차단합니다.
  - ② A↔B 진동은 지문 시퀀스 주기 2 탐지로 잡습니다.
  - ③ 리셋 조건은 "**새로운 관측 해시 발생**"입니다. 도구 호출 성공만으로는 리셋하지 않습니다.
  - ④ 차단 이후에도 정체가 이어지면 C의 재계획을 1회만 실행합니다.
  - ⑤ browser-use식 `delivery_at = T - max(0.1T, min(30, 0.5T))`로 "현재까지 근거로 작성한 RCA 초안" 제출을 강제합니다.
  - ⑥ 세션 재개 카운터를 SQLite에 영속화합니다.

**측정 지표:**
- 루프 유입률: 동일 지문 3회 이상 발생 세션 비율
- 루프 탈출률: 탐지 후 다른 행동으로 전환한 비율
- RCA 정답률: 사전 라벨링된 장애 50건 대상
- 세션당 토큰 비용
- p95 지연
- 빈 결과 비율
- 오탐률: 정상 재시도(예: 일시적 429 후 동일 인자 재호출)를 루프로 차단한 비율

**반증 가능 가설:**
1. **H1:** B는 출력 절단 루프를 A 대비 80% 이상 줄이지만, *동일 인자 도구 실패 루프*에서는 A와 유의미한 차이가 없을 것입니다. 도구 호출이 카운터를 리셋하기 때문입니다. B의 동일 실패 루프 유입률이 A보다 30% 이상 낮게 나오면 이 가설은 기각합니다.
2. **H2:** C는 진동형 루프 탈출률이 가장 높겠지만, 세션당 토큰 비용이 A 대비 25% 이상 증가할 것입니다.
3. **H3:** D는 루프 유입 세션의 평균 토큰 비용을 A 대비 50% 이상 줄이면서 RCA 정답률 하락은 2%p 이내일 것입니다. 오탐률 5% 초과 시 지문 정규화나 윈도우 설계가 실패한 것으로 판단합니다.
4. ** H4:** 예산 예약 delivery(D의 ⑤)를 적용하면 빈 결과 비율이 A 대비 90% 이상 줄어들 것입니다. 특히 `timeout ≤ 60s`인 짧은 예산 구간에서 효과가 가장 클 것입니다. 10% 규칙만 쓸 때 짧은 예산에서 delivery 시간이 2~6초로 줄어드는 문제를 `min(30, 0.5T)` 하한이 보정하기 때문입니다. 짧은 예산 구간에서 D와 "10% 규칙만 적용한 변형 D′"의 빈 결과 비율 차이가 2%p 미만이면, 하한 보정의 효과가 이 도메인에서는 미미하다고 판단하고 H4를 기각합니다.

**실험 운영 메모:**
- 모든 실험군은 같은 모델, 같은 온도(0), 같은 장애 50건 시나리오로 각 3회 반복합니다. 결과는 평균과 분산으로 보고합니다.
- 오탐률은 "정상 재시도" 시나리오를 별도로 10건 주입해 측정합니다. 예를 들어 일시적 429 이후 동일 인자로 재호출하면 성공하는 경우입니다. 측정 지표 정의가 탐지 로직에 맞춰 바뀌지 않도록, 지문 정규화 규칙은 실험 전에 고정합니다.

## 6. 적용 조건 및 남은 한계

**엣지 케이스:**
- **정당한 동일 인자 재호출:** 폴링(`get_job_status(id)`), 레이트 리밋 백오프 후 재시도, 최종 일관성(eventual consistency) 조회는 "같은 도구 + 같은 인자" 반복이 *정상 동작*입니다. 지문 기반 탐지(D의 ①)를 그대로 쓰면 이런 경우를 오탐으로 차단합니다.
  - 🧠 **AI 코드 추론:** browser-use가 0.x의 루프 탐지 옵션을 `REMOVED`로 표시한 배경에도 이런 오탐 비용이 있었을 가능성이 큽니다([service.py (L130-L142)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L130-L142)). 다만 제거 이유를 밝힌 PR/Issue는 수집된 데이터에 없습니다.
  - 대응: 도구 메타데이터에 `idempotent_poll: true` 같은 플래그를 두어 탐지 대상에서 빼십시오. 아니면 에러 해시가 **429·503 같은 일시적 오류일 때 카운트를 가중치 0.5로** 낮추십시오.
- **에러 메시지 비결정성:** 에러에 타임스탬프, 요청 ID, 스택 주소가 섞이면 같은 실패라도 지문이 매번 달라져 탐지가 무력화됩니다. `normalize(error_msg)`에서 숫자, UUID, 경로 접미사를 마스킹해야 합니다. 반대로 정규화가 지나치면 서로 다른 실패를 같은 실패로 묶는 오탐이 생깁니다.
- **의미적으로 같은 변형 시도:** `filter="error"` → `filter="ERROR"` → `filter="err*"`처럼 인자는 다르지만 실질적으로 같은 시도는 결정론적 지문으로 잡을 수 없습니다. 이 영역은 AutoGen식 의미적 정체 판정만 다룰 수 있고, 그 대가로 매 단계 LLM 비용이 붙습니다.
  - 📌 **개발자 직접 근거:** AutoGen은 `_n_stalls`/`max_stalls`를 상태로 두고, Ledger 파싱 실패에 `_max_json_retries = 10`을 별도로 둡니다([_magentic_one_orchestrator.py (L91-L99)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L91-L99)).
  - 🧠 **AI 코드 추론:** 정체 판정 자체가 LLM 출력에 의존하므로 "정체 판정기의 루프"를 막는 2차 상한이 필요했던 것으로 보입니다.
- **카운터 리셋의 허점:** Cline의 리셋 조건 "도구 호출 생성"은 절단 루프 하나를 막는 데는 충분하지만, 실패하는 도구 호출이 끼어들면 카운터가 계속 0으로 돌아갑니다([agent-runtime.ts (L61-L75)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L75)). 여러 카운터를 조합할 때는 **카운터 간 상호 리셋 관계**를 명시적으로 설계해야 합니다. 예를 들어 "A 카운터 리셋 이벤트가 B 카운터도 리셋하는가"를 정해 두어야 합니다.
- **크래시 루프와 부작용 중복:** OpenCode의 영속 카운터는 크래시 루프를 10회로 묶지만, 그 10회 동안 외부 부작용이 반복될 수 있습니다.
  - 📌 **개발자 직접 근거:** "Recovery is at-least-once: local coordination prevents concurrent drains, not repeated external side effects after a crash."([restart.ts (L100-L117)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L100-L117))
  - 대응: 쓰기 도구에는 반드시 멱등성 키를 붙이십시오. 루프 제어 계층만으로는 부작용 중복을 막을 수 없습니다.

**프로덕션 체크리스트:**
1. **무제한 기본값 제거:** 모든 루프 계층에 명시적 상한이 있는지 확인하십시오. 대상은 팀 `max_turns`, 에이전트 `max_tool_iterations`, 선택기 `max_selector_attempts`, 전체 시간 예산입니다. AutoGen은 `termination_condition`과 `max_turns`를 모두 생략하면 무한 실행됩니다.
2. **"진전"의 정의를 문서화:** 각 카운터마다 무엇이 증가 이벤트이고 무엇이 리셋 이벤트인지 표로 정리하십시오. 리셋 조건은 "도구 호출 생성"보다 강한 "**새로운 관측(observation) 해시 발생**"을 기본으로 하십시오.
3. **탈출 경로의 종료 보장:** delivery나 repair 같은 종료 단계 자체에 1회 제한을 거십시오. browser-use는 `checked_delivery` 플래그로 이를 구현합니다([loop.py (L139-L152)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L139-L152)). 셀 타임아웃은 남은 예산으로 클램프하십시오([loop.py (L195-L208)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L195-L208)).
4. **우아한 중단 경로 사용:** 루프를 외부에서 끊을 때는 하드 취소 대신 상태를 정리하는 종료 신호를 쓰십시오. AutoGen은 CancellationToken 대신 `ExternalTermination`을 권장합니다([_base_group_chat.py (L254-L263)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L254-L263)).
5. **카운터 영속성과 관측:** 프로세스 경계를 넘는 카운터는 재개 *이전*에 영속 저장소에 증가시키십시오([restart.ts (L159-L183)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L159-L183)). 모든 탐지와 차단 이벤트를 텔레메트리로 남겨 한도 값(3, 10 등)을 데이터로 재조정하십시오. 한도 초과 후 **사람이 재개하는 경로(수동 resume API)**도 마련해야 합니다.

**남은 한계:**
- 분석한 4개 레포 모두 **결정론적 지문 기반 동일 실패 탐지가 수집 코드에 없습니다.** 따라서 이 장의 하이브리드 D ①·② 부분은 레퍼런스 구현이 없는 설계 제안이며, 5장의 실험으로 검증해야 합니다.
- AutoGen의 `_n_stalls` 증가 조건과 재계획 분기(`_orchestrate_step` 본문)는 수집 범위 밖이라, 정체 판정 기준을 코드 수준에서 확정하지 못했습니다.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. "같은 도구를 같은 인자로 3번 호출하면 차단한다"는 규칙을 제안했는데, 이 규칙이 프로덕션에서 깨지는 경우는 무엇이고 어떻게 보완합니까?**
- **모범 사고 흐름:**
  1. **오탐 측면:** 폴링, 백오프 재시도, 최종 일관성 조회는 동일 인자 반복이 정상입니다. 그래서 지문에 **결과(에러/관측) 해시**를 포함시켜야 합니다. "같은 호출 + 같은 결과"만 루프로 봅니다. 상태가 바뀌는 폴링은 결과 해시가 달라 자연히 제외됩니다.
  2. **미탐 측면:** 인자를 조금씩 바꾸는 변형 시도는 지문으로 못 잡습니다. 이 부분은 의미적 판정(AutoGen식)이 필요하지만 매 단계 LLM 비용이 듭니다. 그래서 **결정론적 탐지를 1차 필터로, 의미적 판정을 의심 구간에만 트리거**하는 계층화가 비용 대비 합리적입니다.
  3. **개입 방식:** 바로 차단하지 말고 "이미 시도한 호출 → 결과" nudge를 먼저 1회 주십시오. Cline이 원인 정보를 대화 메시지로 피드백하는 방식과 같습니다. 그래도 반복되면 차단합니다.
  4. **트레이드오프 요약:** 윈도우와 임계값이 작을수록 비용 절감은 크지만 오탐이 늘어납니다. 그래서 오탐률 상한(예: 5%)을 SLO로 정하고 텔레메트리로 조정해야 합니다.

**Q2. browser-use는 루프 탐지를 오히려 제거했습니다. 탐지가 없는 설계가 합리적일 수 있는 조건은 무엇이며, 그럼에도 당신이라면 무엇을 추가하겠습니까?**
- **모범 사고 흐름:**
  1. 📌 browser-use는 0.x의 loop detection 옵션을 `REMOVED`로 표시하고, 대신 `delivery_at` 예약과 delivery-only 턴으로 **결과 제출을 시간적으로 보장**합니다. 짧은 예산에서 "the run ended empty"를 겪고 하한을 보정한 기록이 주석에 있습니다([loop.py (L169-L184)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L169-L184)).
  2. 🧠 이 설계가 합리적인 조건은 세 가지입니다. (a) 모델의 자기 교정 능력이 강하고, (b) 오탐으로 정상 작업을 끊는 비용이 루프 비용보다 크며, (c) 부분 결과에도 가치가 있어야 합니다.
  3. 약점은 루프가 생기면 **예산 끝까지 비용을 태운다**는 점입니다. 기본 1530초, 1000스텝은 비싼 상한입니다.
  4. **추가할 것:** 이미 집계 중인 `CellStats` URL 재방문 해시([worker.py (L208-L213)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L208-L213))를 **차단이 아닌 "delivery 조기 전환" 트리거**로 쓰겠습니다. 오탐이 나도 손실은 "조금 일찍 제출"에 그치므로, 탐지의 오탐 비용을 낮추면서 루프 비용을 줄일 수 있습니다.

**Q3. 카운터를 언제 리셋할지가 왜 탐지 알고리즘만큼 중요합니까? Cline과 OpenCode의 리셋 정책을 비교해 설명해 보십시오.**
- **모범 사고 흐름:**
  1. 카운터의 의미는 리셋 조건이 결정합니다. 리셋이 너무 쉬우면 루프가 카운터를 계속 0으로 되돌려 **무력화**되고, 너무 어려우면 정상적인 긴 작업이 누적 실패로 **조기 종료**됩니다.
  2. 📌 **Cline:** "progress = 도구 호출 생성"이면 리셋합니다. 연속 절단만 세므로 단발 실패는 관대하게 넘기고 절단 루프는 정확히 끊습니다. 그러나 실패하는 도구 호출도 리셋을 일으키므로, 절단과 실패 호출이 번갈아 나오면 막을 수 없습니다.
  3. 📌 **OpenCode:** "터미널 이벤트"에서만 리셋합니다. 부분 진행 후 재크래시는 리셋되지 않으며, 예산은 per-turn입니다. 크래시 루프 탐지라는 목적에 맞게 **우회 불가능성**을 우선했습니다. 대가로 "부분적으로 진전이 있는데 가끔 죽는 긴 턴"도 10회 후에는 포기됩니다.
  4. **원칙:** 리셋 이벤트는 "카운터가 막으려는 실패 모드가 *해소되었다는 증거*"여야 합니다. 단순히 "무언가 일어났다"는 신호로는 부족합니다. 동일 실패 루프 카운터라면 "도구 호출 성공 + 새로운 관측 해시"가 적절한 리셋 조건입니다.

**Q4. 멀티에이전트 팀에서 두 에이전트가 서로에게 일을 계속 넘기는 진동 루프를 어떻게 다루겠습니까? AutoGen의 `allow_repeated_speaker=False`로 충분합니까?**
- **모범 사고 흐름:**
  1. 📌 `allow_repeated_speaker=False`는 직전 발화자를 후보에서 제외할 뿐입니다([_selector_group_chat.py (L194-L217)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L194-L217)). 독백형 루프(A→A→A)는 구조적으로 막지만 A→B→A→B 진동은 오히려 이 제약 아래에서 더 자연스럽게 생깁니다. 후보가 2명이면 강제 교대가 되기 때문입니다.
  2. 🧠 **선택지 1: 결정론적 탐지.** 발화자 시퀀스 + 메시지 내용 해시에서 주기 2(또는 k) 패턴을 탐지합니다. 이것을 `TerminationCondition`처럼 델타를 받는 Callable로 구현해 끼워 넣을 수 있습니다. PR #4123이 보여 준 확장 방향과 같습니다. 종료 대신 "재계획 요청"을 반환하도록 설계하는 것이 더 유용합니다.
  3. **선택지 2: 의미적 판정.** MagenticOne처럼 오케스트레이터가 Ledger로 정체를 판단하고 `max_stalls` 도달 시 facts와 plan을 갱신합니다. 진동의 근본 원인은 대개 "누가 담당인지에 대한 계획 부재"이므로, 재계획이 단순 종료보다 회복률이 높습니다.
  4. **트레이드오프와 최종 답:** 탐지는 저렴하지만 원인을 고치지 못하고, 재계획은 원인을 고치지만 비쌉니다. 그래서 "결정론적 주기 탐지 → 1회 재계획 → 그래도 지속 시 `ExternalTermination`으로 우아하게 종료하고 부분 결과 제출"의 단계적 에스컬레이션을 제시합니다. 마지막 단계는 반드시 하드 취소가 아닌 상태 정합성을 보장하는 종료여야 합니다.
