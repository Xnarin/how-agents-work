---
chapter: "07"
chapter_title: "State Management"
problem_id: "07-01"
title: "프로세스 크래시나 장기 대기 후 중단된 지점에서 정확히 재개한다"
repos: [adk-python, autogen, cline, langgraph]
tags: [checkpoint, resume, event-sourcing, time-travel, human-in-the-loop, durability]
---

# Chapter 07. State Management — 문제 01. 프로세스 크래시나 장기 대기 후 중단된 지점에서 정확히 재개한다

> **핵심 질문:** 중단된 작업을 어떻게 재개하는가?

## 1. 발생 상황 (Problem Statement)

에이전트 작업은 웹 요청-응답보다 수명이 훨씬 깁니다. 대표적인 예는 다음과 같습니다.

- **프로세스 크래시 / 서버 재시작:** 30분짜리 코드 리팩터링 작업에서 도구를 40번 호출하던 도중 배포 롤링 재시작으로 워커 Pod가 교체됩니다. 상태가 메모리에만 있었다면 지금까지 쓴 LLM 토큰과 도구 실행 결과가 모두 사라집니다.
- **장기 대기(Human-in-the-Loop):** "프로덕션 DB 마이그레이션을 실행할까요?"라는 승인 요청에 사람이 몇 시간 뒤에야 답합니다. 그동안 프로세스를 붙잡아 두면 커넥션과 메모리가 묶입니다. 반대로 프로세스를 놓아 버리면 답이 왔을 때 *누가 그 질문을 했는지*(어떤 에이전트, 어떤 도구 호출)를 알 수 없습니다.
- **네트워크 단절 / 클라이언트 이탈:** IDE나 브라우저가 닫혔다가 다시 열리면 사용자는 이전 작업 맥락이 그대로 이어지기를 기대합니다.

이 문제를 방치하면 다음 장애로 이어집니다.

1. **비용 폭증:** 매번 처음부터 재실행하므로 이미 끝난 LLM 호출과 도구 호출을 중복으로 지불합니다.
2. **부작용 중복 실행:** 이미 보낸 이메일, 이미 만든 PR, 이미 실행한 `kubectl apply`가 재실행 과정에서 한 번 더 일어납니다(멱등성 붕괴).
3. **라우팅 오류:** 멀티에이전트에서 "다음 발화자"나 "FunctionCall을 낸 에이전트" 같은 커서가 사라집니다. 그 결과 사람의 응답이 엉뚱한 에이전트에게 전달됩니다.
4. **상태 오염:** 반쯤 저장된 상태나 다른 세션의 이벤트가 섞여 들어가면, 재개된 에이전트가 잘못된 전제 위에서 추론합니다.

결국 "무엇을, 어느 경계에서, 어떤 키로 저장하고, 재개할 때 무엇을 다시 실행하지 않을 것인가"를 설계해야 합니다. 이 장에서는 네 레포가 이 질문에 서로 다르게 답하는 방식을 비교합니다.

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Google ADK (Python) — "세션 이벤트 로그를 단일 진실 소스로 두고, 서비스 주입으로 백엔드를 교체"

- **동작 흐름:**
  `get_fast_api_app` → URI 옵션으로 Memory/Session/Artifact 서비스 개별 생성 → `Runner.__init__`에서 실행 대상을 `App`으로 정규화 → 실행 중 생성되는 모든 이벤트를 `session_service`에 append → 재개 시 세션 이벤트 로드 → `get_active_events`로 되감기(rewind)된 이벤트를 제외한 활성 뷰 계산 → `_session_for_routing`으로 사용자의 FunctionResponse를 세션 *복사본*에 임시 부착 → FunctionCall을 낸 에이전트로 라우팅

- **핵심 구현 디테일:**
  - `Runner`는 `session_service`를 **필수**로, `memory_service`·`artifact_service`·`credential_service`를 **선택**으로 받습니다. 실행 대상은 `app` / `agent` / `node` 중 정확히 하나만 허용하는 상호배타 입력입니다.
  - `session_service_uri`는 `'memory://' | 'sqlite://' | 'postgresql://' | 'mysql://' | 'agentengine://'` 중 하나입니다. `None`이면 **에이전트별 로컬 SQLite**로 기본 설정됩니다. 즉 기본값부터 프로세스 재시작을 견디는 디스크 영속화입니다.
  - 장기 대기 재개의 핵심은 `_session_for_routing`입니다. `_find_agent_to_run`은 `new_message`가 `session.events`에 append되기 **전에** 실행됩니다. 그래서 사람이 보낸 FunctionResponse를 세션 복사본에 미리 붙여야 FunctionCall을 낸 원래 에이전트를 찾을 수 있습니다. 마지막 이벤트가 `is_abort_event`이면 이 라우팅 보정을 건너뜁니다.
  - 그 밖의 파라미터로 `plugin_close_timeout: float = 5.0`, `auto_create_session: bool = False`, `resumability_config: ResumabilityConfig | None`이 있습니다. `resumability_config`의 세부 동작은 입력 코드 범위에 포함되지 않아 여기서는 존재만 확인합니다.

- **실제 구현 코드:**
  - [runners.py (L228-L273)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L228-L273) — Runner의 서비스·플러그인·캐시·재개 설정 속성
  - [runners.py (L275-L311)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L275-L311) — `Runner.__init__` 상호배타 입력과 서비스 주입 시그니처
  - [runners.py (L145-L166)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L145-L166) — `_session_for_routing`
  - [fast_api.py (L280-L307)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/cli/fast_api.py#L280-L307) — URI 기반 서비스 생성

- **장점:**
  - 세션(단기)·메모리(장기)·아티팩트(대용량 바이너리)의 수명과 백엔드를 독립적으로 교체할 수 있습니다.
  - 되감기·중단(abort)·재개를 "이벤트 로그 + 활성 뷰"라는 하나의 데이터 모델로 처리합니다.
- **단점:**
  - 세션과 메모리 사이의 일관성은 애플리케이션이 직접 관리해야 합니다.
  - 이벤트를 누적하는 저장 방식이라, 백엔드 버그(다른 세션 이벤트 반환 등)가 곧바로 컨텍스트 오염이 됩니다.
  - 동시 쓰기 충돌(`StaleSessionError`)을 처리하지 않으면 재개 경로가 깨질 수 있습니다.
- **적용하기 좋은 상황:**
  - 개발 중에는 `memory://`, 프로덕션에서는 `postgresql://`이나 관리형 `agentengine://`으로 **같은 에이전트 코드**를 옮기려는 경우
  - 장기 실행 도구 호출에 대한 사람의 응답을 정확한 에이전트로 되돌려야 하는 경우
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - runners.py docstring: *"It manages the execution of an agent within a session, handling message processing, event generation, and interaction with various services like artifact storage, session management, and memory."*
    - `_session_for_routing` docstring: *"_find_agent_to_run runs before new_message is appended to session.events, so a user FunctionResponse must be attached here to route back to the agent that issued the FunctionCall."*
    - fast_api.py docstring: `session_service_uri` *"Defaults to per-agent local SQLite storage if None."*
    - PR #1644에서 DB 세션 서비스의 이벤트 누출 버그(issue 1641)를 수정했습니다.
  - 🧠 **AI 코드 추론:**
    - 세션 객체를 직접 변경하지 않고 `model_copy`로 라우팅용 뷰를 만들어 **판단 단계와 영속화 단계를 분리**했습니다. 라우팅 판단 중 실패해도 저장된 세션은 오염되지 않습니다.
    - `memory_service`를 선택값으로 둔 것은 장기 기억을 필수 경로에서 빼서, 재개에 필요한 최소 상태를 "세션 이벤트 로그" 하나로 한정하려는 의도로 보입니다.
    - 결과적으로 ADK의 재개는 **이벤트 소싱(event sourcing)**에 가깝습니다. 상태 스냅샷이 아니라 이벤트를 재생해 현재 뷰를 계산합니다.

### 해결 방식 B. AutoGen — "버전 태그가 붙은 Pydantic 상태로 대화 스레드와 라우팅 커서를 턴 경계에서 스냅샷"

- **동작 흐름:**
  `team.save_state()` → 각 매니저가 `XxxManagerState(message_thread=[msg.dump()], current_turn, <라우팅 커서>).model_dump()` 생성 → 호출자가 JSON 등 외부 저장소에 보관 → (재시작/대기 후) `team.load_state(state)` → `XxxManagerState.model_validate(state)` → `message_factory.create(message)`로 메시지 객체 복원 → (Selector) `_add_messages_to_context`로 모델 컨텍스트 재주입 → `run(task=None)`으로 이어서 실행. Swarm은 새 `HandoffMessage`를 받아 `validate_group_state`로 검증한 뒤 재개합니다.

- **핵심 구현 디테일:**
  - 모든 상태는 `type`과 `version` 필드를 가진 `BaseState`를 상속합니다(`BaseState.version = '1.0.0'`).
  - 매니저마다 **자신만의 최소 라우팅 커서**를 추가로 저장합니다.
    - `RoundRobinManagerState.next_speaker_index`
    - `SelectorManagerState.previous_speaker`
    - `SwarmManagerState.current_speaker`
    - `MagenticOneOrchestratorState`: `task` / `facts` / `plan` / `n_rounds` / `n_stalls` (Ledger와 정체 카운터까지 보존)
  - 에이전트 측에는 `ChatAgentContainerState.message_buffer`가 있고, 중첩 팀은 `SocietyOfMindAgentState.inner_team_state`로 재귀 저장됩니다.
  - 메시지는 객체가 아니라 `msg.dump()` dict로 저장됩니다. 복원할 때 `MessageFactory.create`가 타입을 판별해 재구성하므로, 커스텀 메시지는 `custom_message_types`로 미리 등록해야 합니다.

- **실제 구현 코드:**
  - [_states.py (L6-L80)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/state/_states.py#L6-L80) — `BaseState` 계층 전체
  - [_swarm_group_chat.py (L100-L112)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L100-L112) — 스레드와 `current_speaker` 직렬화/복원
  - [_selector_group_chat.py (L116-L131)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L116-L131) — 복원 시 모델 컨텍스트 재구성
  - [_round_robin_group_chat.py (L58-L70)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_round_robin_group_chat.py#L58-L70) — `next_speaker_index` 커서 보존
  - [_magentic_one_orchestrator.py (L225-L245)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L225-L245) — Ledger·정체 카운터 영속화

- **장점:**
  - `type`/`version` 필드로 스키마 진화와 판별 기반 역직렬화에 대비합니다.
  - 라우팅 커서를 함께 저장하므로 재개 후에도 발화 순서가 같습니다.
  - `TeamState.agent_states`와 `inner_team_state`로 중첩 팀까지 저장할 수 있습니다.
- **단점:**
  - LLM 호출 도중의 정밀 체크포인트가 아니라 **턴 경계 스냅샷**입니다.
  - 저장 시점을 프레임워크가 아니라 **호출자**가 정합니다. 크래시 직전에 `save_state`를 부르지 않았다면 마지막 저장 이후의 진행은 사라집니다.
  - 제공된 코드 범위에는 특정 시점으로 되감는 API가 없습니다.
- **적용하기 좋은 상황:**
  - 웹 세션 간 대화 지속
  - `HandoffTermination` 기반 HITL처럼 "멈추고 → 몇 시간 뒤 사람 응답으로 이어가기" 흐름
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_states.py` L7 docstring: *"Base class for all saveable state"*
    - `_base_group_chat.py` L59-61 docstring: *"handles high-level features like running, pausing, resuming, and resetting the team."*
    - `_base_group_chat.py` L291 예시 주석: *"Run the team again without a task to continue the previous task."*
    - `_swarm_group_chat.py` L66-69: `HandoffTermination`에서 재개할 때 유효한 target을 가진 `HandoffMessage`를 새 task로 주라고 안내합니다.
    - PR #4005(.NET 런타임 리팩터링): *"AgentState: persistent state for agents"*를 별도 서비스로 명시했습니다. 다만 이 PR은 .NET 서비스 구조에 관한 것이며, Python AgentChat의 `save_state`/`load_state` 설계를 직접 논의하지는 않습니다.
  - 🧠 **AI 코드 추론:**
    - `dump()` dict + `MessageFactory` 조합은 **저장 포맷과 런타임 클래스를 분리**합니다. 클래스 이름이 바뀌어도 저장 데이터가 덜 깨집니다.
    - 매니저마다 `BaseGroupChatManagerState`를 상속해 커서 필드 한두 개만 추가하는 구조라, 새 팀 타입을 추가하는 비용이 낮습니다.
    - HITL을 "실행 중 블로킹 대기"가 아니라 **종료 → 상태 보존 → 재입력** 패턴으로 풀었습니다. 그래서 몇 시간짜리 대기에도 프로세스를 붙잡지 않습니다.

### 해결 방식 C. Cline — "불변 canonical history와 파생 compaction sidecar를 분리하고, 체크포인트 히스토리로 Time Travel 지원"

- **동작 흐름:**
  세션 재개 요청 → `prepareTaskResumeStartInput` 호출 → `readSessionCheckpointHistory`로 체크포인트 목록 로드 → 최신 *유효* compaction sidecar가 있으면 working context로 주입(없거나 stale이면 canonical `messages.json` 전체로 폴백) → (복원 요청 시) `findCheckpointForRun`으로 대상 체크포인트 탐색 → `createRestoredCheckpointMetadata`로 복원 메타데이터 생성 → 해당 시점의 sidecar 활성화, 이후 메시지는 canonical history에서 재생

- **핵심 구현 디테일:**
  - `messages.json`은 **append-only 불변 원본**입니다. 컨텍스트 압축 결과는 별도의 **sidecar**(파생 작업 컨텍스트)에만 기록됩니다. 압축을 해도 원본이 사라지지 않으므로 어느 시점으로든 복원할 수 있습니다.
  - sidecar는 prefix-hash로 유효성을 검증합니다. 불일치하면 stale로 간주해 무시하고 전체 히스토리로 폴백합니다. 재개 정확성은 지키지만 첫 턴이 느려질 수 있습니다.
  - 웹뷰 표시용으로 `findVisibleCheckpointUserMessageByRun`과 `getCheckpointRunCountForMessage`가 체크포인트별 사용자 메시지와 실행 횟수를 계산합니다.
  - 클라우드 세션에는 `IDLE_CONNECTION_TTL_MS = 5 * 60_000`(유휴 연결 TTL 5분)과 `CLOUD_SANDBOX_IDLE_HOURS = 24`(샌드박스 만료 24시간)라는 시간 경계가 있습니다. 클라우드 세션 버저닝은 `SessionVersioningService`가 맡습니다.

- **실제 구현 코드:**
  - [SdkController.ts (L9-L24)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L9-L24) — `findCheckpointForRun` / `readSessionCheckpointHistory` / `createRestoredCheckpointMetadata` 임포트(Time Travel 진입점)
  - [SdkController.ts (L82-L86)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L82-L86) — `findVisibleCheckpointUserMessageByRun` / `getCheckpointRunCountForMessage`
  - ⚠️ 두 링크 모두 **임포트 구문**입니다. sidecar 유효성 검증과 복원의 실제 본문 로직은 이번에 수집된 코드 범위에 포함되지 않았습니다.

- **장점:**
  - 원본을 보존하므로 임의 시점으로 복원할 수 있고, 디버깅이나 "에이전트가 실수하기 직전으로 롤백"이 가능합니다.
  - sidecar 덕분에 재개할 때 전체 히스토리를 다시 압축하지 않아도 됩니다.
- **단점:**
  - stale sidecar로 폴백하면 첫 턴 지연과 토큰이 늘어납니다.
  - 클라우드 샌드박스는 24시간 뒤 만료되어 실행 환경까지는 복원할 수 없습니다.
  - 체크포인트를 복원한 뒤 새 작업이 이전 sidecar와 충돌하면 압축 컨텍스트가 어긋날 수 있습니다.
- **적용하기 좋은 상황:** 코딩 에이전트처럼 실험적인 변경을 여러 방향으로 시도하고, 실수 이전 시점으로 자주 롤백해야 하는 IDE 통합 에이전트
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #10651 본문: *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."*
    - 같은 PR에서 "압축이 canonical history를 교체하면 체크포인트 복원 시 원본 데이터가 소실된다"는 문제를 제기했습니다.
  - 🧠 **AI 코드 추론:**
    - `local-runtime-host.ts` L104의 `SessionVersioningService` 임포트는 세션 버전 간 sidecar 호환성 검증에 쓰이는 것으로 추정됩니다.
    - `createCoreSessionSnapshot`(L103)은 체크포인트 생성 시 현재 상태를 스냅샷하는 함수로 보이며, shadow git과 비슷한 역할을 SDK 레벨에서 수행하는 것으로 추정됩니다.
    - 핵심 설계 원칙은 **"원본(source of truth)과 투영(projection)의 분리"**입니다. CQRS의 이벤트 저장소/읽기 모델 분리와 같은 형태입니다.

### 해결 방식 D. LangGraph — "슈퍼스텝마다 채널 스냅샷을 thread_id + checkpoint_id로 영속화하고, Durability 모드로 저장 시점 제어"

- **동작 흐름:**
  `graph.invoke(input, config={'configurable': {'thread_id': 'T1'}})` → `PregelLoop.__enter__`에서 `checkpointer.get_tuple(config)`로 최신 `CheckpointTuple` 로드 → 슈퍼스텝 실행 → `create_checkpoint()` → `checkpointer.put()` 저장 → (크래시 후) 같은 `thread_id`로 호출하면 최신 체크포인트에서 이어서 실행 → (타임트래블) config에 `checkpoint_id`를 지정하면 `channels_from_checkpoint()`로 그 시점의 채널 복원 → DeltaChannel은 ancestor walk로 델타 writes를 재조합

- **핵심 구현 디테일:**
  - `Checkpoint`는 `channel_values`, `channel_versions`, `versions_seen`으로 구성됩니다. 값뿐 아니라 "어떤 노드가 어느 버전까지 봤는가"도 저장하므로, 재개 시 **다음에 실행할 노드**를 결정론적으로 다시 계산할 수 있습니다.
  - `CONFIG_KEY_CHECKPOINT_ID`는 특정 시점 재개용 키이고, `CONFIG_KEY_CHECKPOINT_NS`는 서브그래프 네임스페이스를 격리하는 키입니다.
  - `CheckpointMetadata.source`는 `'input' | 'loop' | 'update' | 'fork'` 중 하나로, 체크포인트가 어떻게 생겼는지 기록합니다.
  - `Durability`의 세 모드:
    - `'sync'`: 다음 스텝 전에 저장을 완료합니다.
    - `'async'`: 저장과 다음 스텝 실행을 겹칩니다.
    - `'exit'`: 그래프 종료 시에만 저장합니다.
  - `PregelLoop`는 `_delta_write_futs`, `_exit_delta_writes`, `_stored_delta_writes`로 DeltaChannel 영속화를 조율합니다. 핵심 불변식은 "체크포인트는 그것을 만든 writes보다 먼저 durable해지지 않는다"입니다.
  - `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT`(기본 5000, 환경변수로 변경 가능)은 ancestor walk 길이의 상한입니다. 이 값을 넘으면 전체 스냅샷을 찍어 복원 비용을 제한하는 것으로 보입니다.

- **실제 구현 코드:**
  - [base/\_\_init\_\_.py (L101-L155)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L101-L155) — `Checkpoint`, `CheckpointTuple` 데이터 구조
  - [\_loop.py (L175-L282)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L175-L282) — `PregelLoop` 상태 필드와 DeltaChannel 영속화 조율
  - [types.py (L100-L106)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/types.py#L100-L106) — `Durability` 타입

- **장점:**
  - 슈퍼스텝 단위로 복구 지점이 촘촘합니다.
  - 임의의 `checkpoint_id`에서 fork할 수 있습니다.
  - `Durability='async'`로 저장 지연을 숨길 수 있습니다.
- **단점:**
  - 오래된 스레드에서는 DeltaChannel ancestor walk가 느려질 수 있습니다.
  - 브랜치를 분기한 뒤 abandoned writes가 누출되는 버그가 있었습니다(PR #8548).
  - `checkpoint_id` 없이 재개하면 최신 체크포인트 기준으로 실행되어 의도치 않게 상태를 덮어쓸 수 있습니다.
- **적용하기 좋은 상황:** 사람 승인 게이트가 그래프 중간에 있고, 크래시 복구와 "과거 시점에서 다른 경로 시도"가 모두 필요한 장기 실행 워크플로
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_loop.py` L229-244 주석: *"a checkpoint never becomes durable before the writes that produced it. If a write or the previous save failed, the save fails too"*
    - PR #8548 본문: *"The first checkpoint of a new branch snapshots the delta channels its base has pending writes for, so the walk stops inside the branch."*
  - 🧠 **AI 코드 추론:**
    - DeltaChannel은 전체 스냅샷보다 저장 공간을 아끼지만, 브랜치를 분기할 때 writes가 어느 브랜치에 속하는지 추적하기 어려워지는 트레이드오프가 있습니다.
    - `Durability='exit'`는 짧은 그래프에서 중간 저장을 생략해 성능을 얻습니다. 대신 중간에 크래시가 나면 전체를 재실행해야 합니다. 즉 Durability는 **"복구 지점 밀도 ↔ 쓰기 지연"을 운영자가 직접 고르는 다이얼**입니다.

## 3. Issue · PR 의사결정 과정 추적

### 3-1. LangGraph PR #8548 — 타임트래블 fork에 버려진 브랜치가 섞이는 문제

```mermaid
flowchart LR
  A["문제: 과거 checkpoint에서 fork 시 상태 오염"] --> B["원인: DeltaChannel ancestor walk가 이전 브랜치 pending writes까지 재조합"]
  B --> C["대안: 새 브랜치 첫 checkpoint에서 해당 DeltaChannel 강제 스냅샷"]
  C --> D["채택: PR 8548, bulk_update_state는 첫 슈퍼스텝에서만 대상 집합 취득"]
  D --> E["남은 조건: plain resume은 스냅샷 불필요, checkpoint_id 지정 resume은 seal 필요"]
```

- [PR #8548 — fix(langgraph): don't replay an abandoned branch into a DeltaChannel fork](https://github.com/langchain-ai/langgraph/pull/8548)
  - 📌 **개발자 직접 근거:**
    - 과거 체크포인트에서 새 브랜치를 시작하면 이전 브랜치의 pending writes가 ancestor walk를 통해 새 브랜치로 새어 들어왔습니다.
    - 수정 방식은 "새 브랜치의 첫 체크포인트가 base의 pending writes가 있는 delta channel을 스냅샷해서 walk가 브랜치 안에서 멈추게" 하는 것입니다.
    - plain resume은 로드된 writes를 재사용하므로 스냅샷이 필요 없습니다. 반면 `checkpoint_id`로 주소를 지정한 resume은 태스크를 재실행하므로 여전히 seal이 필요합니다.
  - 🧠 **AI 코드 추론:**
    - "재개(resume)"와 "분기(fork)"는 같은 체크포인트 API를 공유하지만 **의미가 다릅니다**. resume은 *같은 미래를 이어가는 것*이고, fork는 *다른 미래를 만드는 것*입니다.
    - 델타 저장 방식은 이 둘을 구분하지 않으면 미래가 섞입니다. 델타/증분 저장을 도입할 때는 브랜치 경계에서 **seal(스냅샷 강제)** 규칙을 함께 설계해야 합니다.

### 3-2. Cline PR #10651 — 압축이 원본을 덮어써 체크포인트 복원이 깨지는 문제

```mermaid
flowchart LR
  A["문제: compaction이 canonical history 교체"] --> B["한계: checkpoint 복원 시 원본 메시지 소실"]
  B --> C["대안: messages.json append-only 유지 + sidecar 분리"]
  C --> D["채택: PR 10651, 최신 유효 sidecar projection만 사용"]
  D --> E["남은 한계: hub sidecar 소유권 경쟁 조건은 별도 커밋"]
```

- [PR #10651 — Preserve canonical session history during compaction ENG-1967](https://github.com/cline/cline/pull/10651)
  - 📌 **개발자 직접 근거:**
    - *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."*
    - hub compaction sidecar의 소유권 경쟁 조건은 별도 커밋으로 처리되었습니다.
  - 🧠 **AI 코드 추론:**
    - 컨텍스트 압축(Chapter 05류 문제)과 재개(이 문제)는 서로 독립적이지 않습니다. 압축이 원본을 *변형*하는 순간 재개와 롤백의 기반이 사라집니다.
    - 그래서 "원본은 불변, 압축은 투영"이라는 경계가 필요하며, sidecar의 유효성(prefix-hash)이 그 경계를 지키는 장치입니다.

### 3-3. ADK PR #1644 — DB 세션 서비스의 이벤트 누출

```mermaid
flowchart LR
  A["문제: issue 1641 DB 세션 서비스 이벤트 누출"] --> B["한계: 이벤트 로그가 진실 소스라 누출이 곧 컨텍스트 오염"]
  B --> C["수정: DB 세션 서비스 구현 수정"]
  C --> D["채택: PR 1644, 리뷰는 단일 커밋 squash만 요구"]
  D --> E["남은 한계: 원인 상세 미기술, 타 백엔드 동일 위험 미확인"]
```

- [PR #1644 — fix: issue 1641 database session service leaks events](https://github.com/google/adk-python/pull/1644)
  - 📌 **개발자 직접 근거:**
    - DB 세션 서비스가 이벤트를 누출하는 문제를 구현 수정으로 해결했습니다.
    - 리뷰에서는 커밋 squash만 요구되었고, PR 본문에 상세 원인은 기술되어 있지 않습니다.
  - 🧠 **AI 코드 추론:**
    - 이벤트 소싱 구조에서는 **저장소 격리 = 재개 정확성**입니다. 백엔드를 플러그형으로 교체할 수 있게 한 만큼, 백엔드마다 "다른 세션 이벤트를 반환하지 않는가"를 검증하는 **공통 conformance 테스트**가 필요합니다.

### 3-4. AutoGen PR #4005 — 상태를 별도 서비스로 명시

- [PR #4005 — Refactoring the services and implementing an in-memory runtime for .NET](https://github.com/microsoft/autogen/pull/4005)
  - 📌 **개발자 직접 근거:**
    - .NET 런타임을 Worker/Gateway/Registry/AgentState 서비스로 정리하면서 *"AgentState: persistent state for agents"*를 독립 서비스로 명시했습니다.
    - Management/Scheduling/Discovery는 로드맵으로 남았습니다.
  - 🧠 **AI 코드 추론:**
    - Python AgentChat의 `save_state`/`load_state`는 "호출자가 저장소를 고른다"는 라이브러리 수준 API입니다. 반면 .NET 쪽에서는 상태 영속화를 **런타임 인프라 서비스**로 끌어올리려는 방향이 보입니다.
    - 다만 이 PR은 Python 상태 스키마를 직접 다루지 않습니다.

- **추가 조사 키워드 제안** (수집 데이터에 없는 영역):
  - AutoGen: `load_state version migration`, `save_state cancellation inconsistent`
  - ADK: `ResumabilityConfig`, `StaleSessionError`, `rewind`
  - Cline: `compaction sidecar race`, `checkpoint restore workspace`
  - LangGraph: `durability exit crash`, `pending writes resume`

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | ADK (A) | AutoGen (B) | Cline (C) | LangGraph (D) |
|---|---|---|---|---|
| 핵심 메커니즘 | 세션 이벤트 로그(이벤트 소싱) + `get_active_events` 활성 뷰 | `BaseState` 상속 Pydantic 스냅샷 + 매니저별 라우팅 커서 | append-only `messages.json` + compaction sidecar + 체크포인트 히스토리 | 슈퍼스텝별 채널 스냅샷(`channel_values`/`versions_seen`) + `BaseCheckpointSaver` |
| 판단 기준 / 트리거 | 이벤트 생성 시 append, 재개 시 FunctionResponse로 원 에이전트 라우팅 | 호출자의 명시적 `save_state()` 호출, `HandoffTermination` 종료 | 세션 재개(`prepareTaskResumeStartInput`) / 체크포인트 복원 요청 | 슈퍼스텝 완료, `thread_id` / `checkpoint_id` config |
| 처리 시점 | 이벤트 단위(실행 중 지속) | 턴 경계(호출자 결정) | 턴/체크포인트 단위, 압축 시 sidecar 갱신 | 슈퍼스텝 단위, `Durability` = sync / async / exit |
| 원본 재참조 가능 여부 | 가능(전체 이벤트 로그, rewind는 뷰에서 제외) | 저장한 최신 스냅샷만(이력 버저닝은 호출자 몫) | 가능(canonical history 불변) | 가능(`checkpoint_id`별 이력, fork 지원) |
| 추가 LLM 호출 비용 | 재개 자체는 없음 | 재개 자체는 없음. 저장 안 된 진행분은 재실행 | 유효 sidecar면 없음. stale이면 전체 히스토리 투입으로 토큰 증가 | 완료된 태스크는 재사용. 중단된 노드는 재실행 |
| 예상 위험 / 실패 모드 | 백엔드 격리 실패(이벤트 누출), `StaleSessionError` 동시 쓰기 | 스키마 변경 시 `model_validate` 실패(마이그레이션 부재), 취소 중 불일치 상태 저장 | stale sidecar 폴백 지연, 복원 후 sidecar 충돌, 24h 샌드박스 만료 | DeltaChannel fork 누출(PR 8548), `exit` 모드 중간 크래시 시 전체 재실행, `checkpoint_id` 누락 시 덮어쓰기 |

**아키텍처 선택 가이드 (If-Then):**

- **If** 워크플로가 명시적 그래프(분기·병렬·승인 게이트)이고 크래시 복구 정밀도가 최우선 → **LangGraph식 슈퍼스텝 체크포인트**. 부작용 노드가 있으면 `Durability='sync'`로 시작하십시오.
- **If** 대화형 멀티에이전트이고 "사람 응답까지 몇 시간 대기"가 주된 중단 원인 → **AutoGen식 종료-재개 패턴**. 프로세스를 붙잡지 않고, 라우팅 커서만 정확히 보존하면 됩니다.
- **If** 같은 에이전트 코드를 로컬 → 관리형 백엔드로 옮겨야 하고, 감사(audit)·되감기 요구가 있음 → **ADK식 이벤트 로그**. 이벤트가 곧 감사 로그가 됩니다.
- **If** 컨텍스트 압축을 공격적으로 쓰면서도 롤백이 필요함 → **Cline식 원본/투영 분리**. 이 분리 없이 압축을 도입하면 재개와 롤백이 깨집니다.
- **하이브리드:** 실무에서 가장 견고한 조합은 다음과 같습니다.
  - **불변 이벤트 로그(A/C)를 원본으로** 둡니다.
  - 재개 속도를 위해 **스텝 경계 스냅샷(D)**을 주기적으로 찍습니다.
  - **라우팅 커서(B)**를 스냅샷 필드에 명시합니다.
  - 이렇게 하면 "스냅샷 + 이후 이벤트 재생"으로 빠르게 복원하고, 스냅샷이 손상되면 이벤트 로그에서 재구성할 수 있습니다.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오: 장애 RCA(Root Cause Analysis) 에이전트**

알림이 오면 에이전트가 다음 순서로 일합니다.

1. 로그 검색 도구를 10~30회 호출합니다.
2. 메트릭을 조회합니다.
3. 가설을 세웁니다.
4. "롤백 실행" 같은 부작용 도구 직전에 **온콜 엔지니어 승인**을 요청합니다. 승인은 평균 40분, 최대 수 시간 뒤에 옵니다.

워커는 Kubernetes에서 수시로 재스케줄됩니다.

**비교 실험군:**

- **Baseline (A):** 상태는 메모리에만 둡니다. 승인 대기 중에는 프로세스를 블로킹합니다. 크래시가 나면 알림 단위로 처음부터 재실행합니다.
- **후보 B (AutoGen식 턴 경계 스냅샷):**
  - 매 에이전트 턴 종료와 승인 요청 시 `save_state`에 해당하는 스냅샷(`message_thread`, `current_turn`, `pending_approval_tool_call_id`, `version`)을 Postgres에 저장합니다.
  - 승인 요청 시 실행을 종료하고, 승인이 오면 재개합니다.
- **후보 C (LangGraph식 스텝 체크포인트):**
  - RCA를 그래프로 모델링합니다(`collect_logs` → `hypothesize` → `approval_gate` → `remediate`).
  - `thread_id = incident_id`로 슈퍼스텝마다 체크포인트를 저장합니다. `Durability`는 수집 단계에서 `'async'`, `remediate` 직전에는 `'sync'`로 둡니다.
- **하이브리드 (D):**
  - 원본으로 append-only 이벤트 로그(ADK/Cline식)를 둡니다. 도구 호출과 결과마다 `idempotency_key`를 붙입니다.
  - N스텝마다 스냅샷을 찍고, 스냅샷에는 라우팅 커서를 명시합니다.
  - 복원은 "가장 최근 스냅샷 로드 → 스냅샷 이후 이벤트 재생" 순서로 진행합니다. 스냅샷이 손상되었거나 `version`이 맞지 않으면 이벤트 로그 처음부터 재구성합니다.
  - 부작용 도구(`rollback`, `scale`, `kubectl apply`)는 실행 전에 이벤트 로그에서 같은 `idempotency_key`의 *완료 이벤트*가 있는지 확인합니다. 완료 이벤트가 있으면 재실행하지 않고 기록된 결과를 반환합니다.
  - 로그 검색 결과가 길어 컨텍스트를 압축해야 할 때는 Cline식 sidecar 투영에만 기록하고, 원본 이벤트 로그는 건드리지 않습니다.
  - 승인 응답은 ADK `_session_for_routing`처럼 `pending_approval_tool_call_id`로 원래 요청 주체에 매칭합니다. 매칭이 실패하면 재개하지 않고 사람에게 다시 확인합니다.

**장애 주입(Fault Injection) 방법:**

| 주입 지점 | 방법 | 검증 목적 |
|---|---|---|
| 로그 수집 중간 (N번째 도구 호출) | 무작위 스텝에서 `SIGKILL` | 재개 지점 정확도, 중복 LLM 호출량 |
| 체크포인트/스냅샷 쓰기 도중 | 저장소 쓰기 직후·커밋 직전에 Pod 종료 | 반쯤 저장된 상태로 재개하지 않는지 |
| 부작용 도구 실행 직후, 결과 기록 직전 | 도구 호출 성공 직후 kill | 멱등성 키로 중복 롤백을 막는지 |
| 승인 대기 중 | 2~6시간 대기 + 그 사이 워커 2회 재배포 | 응답이 올바른 tool call로 라우팅되는지 |
| 배포 간 스키마 변경 | 상태 필드 추가 후 구버전 스냅샷으로 재개 | `version` 기반 마이그레이션·폴백 동작 |

**측정 지표:**

- **재개 성공률:** 장애 주입 후 사람 개입 없이 정상 종료한 인시던트 비율
- **중복 부작용 건수:** 같은 `idempotency_key`로 외부 시스템에 실제 요청이 2회 이상 나간 횟수(목표 0)
- **중복 토큰 비용:** (장애 주입 실행의 총 토큰 − 무장애 실행의 총 토큰) / 무장애 실행 토큰
- **재개 지연:** 재시작부터 첫 LLM 호출 재개까지 p50/p95. 스냅샷 로드와 이벤트 재생 시간을 분리해 측정합니다.
- **저장 오버헤드:** 스텝당 쓰기 지연(p95), 인시던트당 스토리지 크기
- **라우팅 정확도:** 승인 응답이 원래 `pending_approval_tool_call_id`에 매칭된 비율
- **승인 대기 중 리소스 점유:** 대기 시간 동안 점유된 워커 프로세스·커넥션 수

**검증 가설:**

- **H1:** Baseline(A) 대비 B/C/D 모두 승인 대기 중 리소스 점유를 0에 가깝게 줄입니다. 종료-재개 패턴의 효과입니다.
- **H2:** 중복 토큰 비용은 C ≈ D < B < A 순서입니다. B는 턴 경계 스냅샷이라 턴 중간에 크래시가 나면 그 턴 전체를 재실행하기 때문입니다.
- **H3:** "도구 실행 직후 kill" 시나리오에서 중복 부작용이 0인 것은 D뿐입니다. B와 C는 상태 저장은 하지만, *외부 시스템과의 정확히-한 번* 실행은 보장하지 않습니다. 체크포인트는 내부 상태 일관성을 지킬 뿐, 외부 세계의 멱등성은 별도 설계가 필요하다는 가설입니다.
- **H4:** C에서 `remediate` 직전 `'sync'` 전환은 전체 `'sync'` 대비 p95 스텝 지연을 크게 줄이면서도 부작용 직전 복구 지점은 보장합니다.
- **H5:** D는 스냅샷 주기 N이 커질수록 재개 지연이 선형으로 늘어납니다. LangGraph `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT`처럼 재생 길이에 상한을 두면 p95 재개 지연을 일정 범위 안에 묶을 수 있습니다.

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **"도구는 실행됐는데 결과는 기록되지 않음" 구간:** 네 레포의 체크포인트는 모두 *에이전트 내부 상태*의 일관성을 다룹니다. 외부 API 호출과 상태 저장 사이의 원자성은 보장하지 않습니다.
  - 🧠 **AI 코드 추론:** LangGraph의 불변식 *"a checkpoint never becomes durable before the writes that produced it"*([\_loop.py L175-L282](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L175-L282))는 내부 writes와 체크포인트의 순서를 지킵니다. 하지만 그 노드 안에서 나간 HTTP 요청까지 되돌리지는 않습니다. 중단된 노드는 재실행되므로 부작용 도구는 반드시 멱등해야 합니다.
- **스키마 진화:** AutoGen은 `BaseState.version = '1.0.0'` 필드를 두었지만([\_states.py L6-L80](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/state/_states.py#L6-L80)), 수집된 코드 범위에서 버전 간 마이그레이션 로직은 확인되지 않았습니다. 필드명을 바꾸거나 필수 필드를 추가하면 구버전 스냅샷의 `model_validate`가 실패할 수 있습니다.
- **커스텀 메시지 타입 누락:** AutoGen에서 `custom_message_types`를 등록하지 않은 채 `load_state`를 호출하면 `MessageFactory.create`가 메시지를 복원하지 못합니다. 이 장애는 저장 시점이 아니라 **재개 시점에야** 드러납니다.
- **fork와 resume의 혼동:** LangGraph에서 `checkpoint_id`를 지정하면 그 시점부터 태스크를 재실행하는 *분기*가 됩니다. "이어서 실행"을 의도했다면 `checkpoint_id` 없이 `thread_id`만 넘겨야 합니다. 📌 **개발자 직접 근거:** PR #8548은 plain resume과 `checkpoint_id` 지정 resume이 서로 다른 seal 요구 조건을 가진다고 명시합니다.
- **실행 환경은 복원되지 않음:** Cline의 `CLOUD_SANDBOX_IDLE_HOURS = 24`처럼 대화 상태는 남아도 샌드박스·파일시스템·임시 자격증명은 만료될 수 있습니다. 대화 상태만 복원하면 "존재하지 않는 파일을 수정하려는" 재개가 일어납니다.
- **동시 재개:** 같은 세션을 두 워커가 동시에 재개하면(예: 승인 웹훅 재전송) 이벤트가 두 번 append되거나, ADK에서처럼 `StaleSessionError`가 발생합니다. 재개 경로에도 세션 단위 락이나 낙관적 동시성 제어가 필요합니다.

### 6-2. 프로덕션 체크리스트

1. **재개 키 체계를 고정했는가?**
   - `thread_id`/`session_id`를 도메인 키(예: `incident_id`)에 결정론적으로 매핑해야 합니다.
   - 서브그래프나 중첩 팀의 네임스페이스(`CONFIG_KEY_CHECKPOINT_NS`, `inner_team_state`)가 서로 격리되는지 확인합니다.
2. **부작용 도구마다 멱등성 키와 "완료 이벤트 선조회"가 있는가?**
   - 체크포인트 밀도와 무관하게, 중단된 스텝은 다시 실행된다고 가정해야 합니다.
3. **저장 시점이 위험도에 맞는가?**
   - 부작용 직전에는 동기 저장(`Durability='sync'` 또는 명시적 `save_state`)을 사용합니다.
   - 읽기 전용 수집 구간에서만 비동기·지연 저장을 허용합니다.
   - AutoGen처럼 호출자가 저장 시점을 정하는 구조라면, 턴 종료 훅에서 저장을 강제합니다.
4. **백엔드 conformance 테스트가 있는가?**
   - "다른 세션의 이벤트를 반환하지 않는다", "동시 쓰기 시 하나는 실패한다", "재시작 후 동일한 활성 뷰를 계산한다"를 모든 저장소 구현(`memory://`, `sqlite://`, `postgresql://` 등)에 같은 테스트로 돌립니다(ADK PR #1644의 교훈).
5. **원본과 투영을 분리했는가?**
   - 압축·요약·스냅샷은 파생물로 취급합니다. 파생물이 깨지면 원본에서 재구성하는 폴백 경로를 실제 장애 주입으로 검증합니다(Cline PR #10651의 교훈).

### 6-3. 남은 한계

- 네 레포 모두 **"LLM 호출 도중"**의 중단은 복구하지 않습니다. 스트리밍 응답 중간에 크래시가 나면 그 호출은 다시 지불해야 합니다.
- 재생 기반(A/C/D-Delta)은 이력이 길어질수록 재개 비용이 커집니다. 스냅샷 기반(B)은 저장 공간이 커집니다. 어느 쪽이든 **보존 기간(retention)과 압축 정책**을 따로 설계해야 합니다.
- 사람이 수 시간 뒤 응답할 때, 그 사이 외부 세계(예: 장애 상황 자체)가 바뀌었을 수 있습니다. 상태를 정확히 복원하는 것과 **복원된 판단이 아직 유효한지**는 별개의 문제입니다. 재개 직후 핵심 전제(메트릭, 배포 버전)를 재검증하는 단계를 두는 것이 안전합니다.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "체크포인트를 매 스텝 동기 저장하면 안전하지 않나요? 왜 굳이 Durability 모드를 나눕니까?"

**모범 사고 흐름:**

1. **비용부터 짚습니다.** 동기 저장은 스텝마다 저장소 왕복 지연을 임계 경로에 추가합니다. 도구 호출이 수십 번인 에이전트라면 누적 지연이 체감될 정도로 커집니다.
2. **위험 비대칭을 짚습니다.** 읽기 전용 스텝은 재실행해도 비용(토큰·시간)만 들고 정합성은 깨지지 않습니다. 반면 부작용 스텝 직전의 복구 지점이 없으면 중복 실행이라는 *정합성* 사고가 납니다.
3. **결론:** LangGraph의 `'sync' | 'async' | 'exit'`는 "복구 지점 밀도 ↔ 쓰기 지연"을 고르는 다이얼입니다. 저는 구간별로 다르게 설정하겠습니다. 수집 구간은 `async`, 부작용 직전은 `sync`로 둡니다.
4. **보강:** 동기 저장을 해도 *외부 부작용*은 보호되지 않습니다. 중단된 노드는 재실행되므로 멱등성 키가 필요하다고 덧붙입니다. 이 부분이 시니어 답변을 가르는 지점입니다.

### Q2. "이벤트 소싱(ADK)과 상태 스냅샷(AutoGen) 중 하나를 고르라면요?"

**모범 사고 흐름:**

- **이벤트 소싱의 이점:** 감사 로그, 되감기, 임의 시점 재구성이 자연스럽습니다. 백엔드를 교체해도 데이터 모델이 같습니다.
- **이벤트 소싱의 대가:** 재개 비용이 이력 길이에 비례합니다. 저장소 격리 버그가 곧 컨텍스트 오염이 됩니다(ADK PR #1644). 이벤트 스키마 변경이 과거 이벤트 전체에 영향을 줍니다.
- **스냅샷의 이점:** 재개가 O(1) 로드에 가깝고 구현이 단순합니다. `next_speaker_index` 같은 라우팅 커서를 명시적으로 담기 쉽습니다.
- **스냅샷의 대가:** 저장 시점 사이의 진행은 사라집니다. 이력이 없어서 "왜 이 상태가 되었는가"를 설명하지 못합니다.
- **결론:** 하나만 고르기보다 **원본은 이벤트 로그, 성능은 주기적 스냅샷**으로 가겠습니다. 이것은 LangGraph DeltaChannel이 `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT`로 재생 길이에 상한을 두는 것과 같은 원리입니다. 스냅샷 주기는 p95 재개 지연 목표에서 역산해 정합니다.

### Q3. "사람 승인이 3시간 뒤에 왔는데, 그 사이 워커가 두 번 바뀌었습니다. 응답을 어떻게 올바른 에이전트에 전달합니까?"

**모범 사고 흐름:**

1. **프로세스 메모리에 의존하면 안 됩니다.** 대기 중에는 실행을 *종료*하고 상태만 남겨야 합니다. AutoGen의 `HandoffTermination` → `HandoffMessage`로 재개하는 패턴이 그 예입니다.
2. **라우팅 키를 상태에 명시합니다.** 대기를 유발한 tool call ID와, 그것을 낸 에이전트 식별자를 저장합니다.
3. **ADK의 미묘한 순서 문제를 언급합니다.** 📌 `_session_for_routing` docstring에 따르면, 라우팅 판단(`_find_agent_to_run`)은 새 메시지가 세션에 append되기 *전에* 일어납니다. 그래서 FunctionResponse를 세션 **복사본**에 미리 붙여 판단합니다([runners.py L145-L166](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L145-L166)). 🧠 판단용 뷰와 영속화를 분리한 덕분에, 라우팅에 실패해도 저장된 세션은 오염되지 않습니다.
4. **엣지 케이스까지 다룹니다.** 웹훅이 중복 전송될 수 있으므로 재개 진입점에 세션 락이나 낙관적 동시성 제어를 둡니다. 3시간 사이 전제가 바뀌었을 수 있으므로 재개 직후 상황을 재검증하는 스텝을 넣습니다.

### Q4. "컨텍스트 압축을 도입했더니 롤백 기능이 깨졌습니다. 원인과 해결책은?"

**모범 사고 흐름:**

- **원인:** 압축 결과가 원본 히스토리를 *교체*했기 때문입니다. 복원 대상 시점의 원본 메시지가 이미 사라졌습니다. 📌 Cline PR #10651이 제기한 바로 그 문제입니다.
- **해결:**
  - 원본(`messages.json`)은 append-only 불변으로 유지합니다.
  - 압축은 sidecar 투영으로만 기록합니다.
  - sidecar에는 원본 prefix 해시를 붙여 유효성을 검증합니다.
  - 해시가 맞지 않으면 원본 전체로 폴백합니다.
- **트레이드오프:**
  - 저장 공간이 늘어납니다(원본과 투영을 모두 보관).
  - stale 폴백 시 첫 턴의 토큰과 지연이 증가합니다.
  - 다중 작성자 환경에서는 sidecar 소유권 경쟁 조건이 생깁니다. 📌 PR #10651에서도 이 문제를 별도 커밋으로 처리했습니다.
- **일반화:** 이것은 CQRS의 "쓰기 모델(불변 원본) / 읽기 모델(투영)" 분리와 같은 원리입니다.
  - 압축(Chapter 05)과 재개(Chapter 07)는 독립된 기능이 아니라, **같은 원본을 공유하는 두 소비자**로 설계해야 합니다.
  - LangGraph PR #8548의 fork seal 문제도 같은 교훈을 줍니다. 파생·증분 표현을 도입할 때는 **경계(브랜치, 압축 시점)에서 무엇을 봉인할지**를 함께 정해야 합니다.
