---
chapter: "07"
chapter_title: "State Management"
problem_id: "07-02"
title: "특정 시점으로 되돌아가(Time Travel) 다른 경로를 탐색하거나 디버깅한다"
repos: ["langgraph", "cline", "adk-python", "openhands"]
tags: ["time-travel", "checkpoint", "fork", "rewind", "event-sourcing", "replay"]
---

# Chapter 07. State Management — 문제 02. 특정 시점으로 되돌아가(Time Travel) 다른 경로를 탐색하거나 디버깅한다

> **핵심 질문:** 중단된 작업을 어떻게 재개하는가?
> 이 문제에서는 질문을 한 단계 좁힙니다. "최신 지점"이 아니라 **과거의 임의 지점**에서 재개하려면 상태를 어떻게 저장하고, 어떻게 가리키고, 어떻게 분기해야 하는가?

---

## 1. 발생 상황 (Problem Statement)

에이전트는 한 번의 실행에서 수십~수백 단계를 거칩니다. 그 사이 잘못된 분기가 생기는 지점은 대개 하나입니다. 도구 선택을 잘못했거나, 사용자 승인 단계에서 잘못된 답이 들어갔거나, 중간 요약(컴팩션)이 핵심 정보를 버렸을 수 있습니다. 운영자에게 필요한 동작은 크게 세 가지입니다.

1. **롤백(Rewind):** 잘못된 분기 직전으로 돌아가 이후 이벤트를 "없던 일"로 만든다.
2. **포크(Fork):** 과거 시점을 base로 삼아 새 브랜치를 만들고, 원래 브랜치는 보존한 채 다른 입력이나 다른 상태 수정으로 재실행한다.
3. **리플레이(Replay) 디버깅:** 같은 시점에서 같은 입력으로 다시 실행해 원인을 재현하고, 두 브랜치를 비교한다.

이 기능이 없거나 잘못 구현되면 다음과 같은 장애가 생깁니다.

| 실패 유형 | 구체적 증상 | 결과 |
|---|---|---|
| 처음부터 재실행 | 200스텝 작업의 180번째에서 실수했는데 1번부터 다시 돌림 | LLM 토큰 비용과 시간이 그대로 반복됨. 비결정성 때문에 같은 실수가 재현되지 않아 디버깅 불가 |
| 원본 소실 | 컴팩션이 히스토리를 요약본으로 **교체**함 | 컴팩션 이전 시점으로 복원할 수 없음 (Cline PR #10651의 문제의식) |
| 브랜치 오염 | 포크한 새 브랜치에 버려진 브랜치의 pending write가 섞여 들어옴 | 겉보기에는 복원이 성공했지만 상태가 틀림. 가장 찾기 어려운 버그 (LangGraph PR #8548) |
| 세션 격리 실패 | 저장소가 다른 세션의 이벤트를 반환함 | 되감기 대상 이벤트 집합 자체가 오염됨 (ADK PR #1644) |
| 외부 부작용 불일치 | 대화 상태는 되돌렸지만 파일 시스템이나 샌드박스는 그대로임 | 에이전트가 "없어야 할" 파일을 보고 엉뚱하게 추론함 |

핵심은 Time Travel이 "저장"만의 문제가 아니라는 점입니다. 실제로 풀어야 하는 것은 세 가지입니다.
- **주소 지정:** 어떤 키로 과거 시점을 가리키는가
- **재구성:** 저장된 조각에서 그 시점의 상태를 어떻게 다시 만드는가
- **분기 격리:** 새 브랜치가 옛 브랜치의 잔여물을 어떻게 끊어내는가

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. LangGraph — 슈퍼스텝마다 체크포인트를 찍고 `checkpoint_id`로 주소 지정해 포크

- **동작 흐름:**
  `graph.invoke(input, config={'configurable': {'thread_id': 'T1'}})` → `PregelLoop.__enter__`에서 `checkpointer.get_tuple(config)`로 최신 `CheckpointTuple` 로드 → 슈퍼스텝 실행 → `create_checkpoint()` → `checkpointer.put()` 저장 → (Time Travel) config에 `checkpoint_id` 지정 → `channels_from_checkpoint()`로 채널 복원 → `DeltaChannel`은 ancestor walk로 델타 writes를 재조합 → 새 브랜치로 실행

- **핵심 구현 디테일:**
  - **스냅샷 단위:** `Checkpoint`는 `channel_values`, `channel_versions`, `versions_seen`으로 구성됩니다. 값뿐 아니라 "어떤 노드가 어떤 채널 버전을 이미 봤는가"까지 저장하므로, 복원 후 다음에 실행할 노드를 결정적으로 다시 계산할 수 있습니다.
  - **주소 체계:** `thread_id`가 대화(스레드)를, `CONFIG_KEY_CHECKPOINT_ID`가 그 안의 특정 시점을 가리킵니다. `CONFIG_KEY_CHECKPOINT_NS`는 서브그래프 네임스페이스를 격리합니다.
  - **계보 표기:** `CheckpointMetadata.source`가 `'input' | 'loop' | 'update' | 'fork'` 중 하나로 기록됩니다. 체크포인트가 어떤 경로로 생겼는지 메타데이터에 남기 때문에, 포크로 생긴 체크포인트를 일반 루프 진행과 구분할 수 있습니다.
  - **영속화 시점:** `Durability`는 `'sync' | 'async' | 'exit'`입니다. `async`는 체크포인트 저장과 다음 스텝 실행을 겹쳐 지연을 줄입니다. `exit`는 종료 시점에만 저장합니다.
  - **델타 저장과 상한:** `DeltaChannel`은 매 스텝 전체 값을 저장하지 않고 델타만 저장합니다. 복원할 때는 조상 체크포인트를 거슬러 올라가며 델타를 재조합합니다. 이 walk의 길이는 `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT`(기본 5000, 환경변수로 변경 가능)으로 제한됩니다.
  - **내구성 불변식:** `_loop.py` 주석에 따르면 체크포인트는 그것을 만든 writes보다 먼저 durable해지지 않습니다. write나 직전 save가 실패하면 save도 실패합니다.

- **실제 구현 코드:**
  - [__init__.py (L101-L155)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L101-L155): `Checkpoint`, `CheckpointTuple` 데이터 구조
  - [_loop.py (L175-L282)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L175-L282): `PregelLoop`의 `_delta_write_futs`, `_exit_delta_writes`, `_stored_delta_writes` 등 델타 영속화 조율 필드
  - [types.py (L100-L106)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/types.py#L100-L106): `Durability` 타입

- **장점:**
  - 슈퍼스텝 단위로 복구 지점이 촘촘해서 "정확히 그 노드 직전"으로 돌아갈 수 있습니다.
  - `source: 'fork'` 같은 계보 메타데이터 덕분에 포크가 1급 개념으로 다뤄집니다.
  - 저장 시점을 `Durability`로 조절해 성능과 안전성을 맞출 수 있습니다.
- **단점:**
  - `DeltaChannel`은 오래된 스레드일수록 ancestor walk 비용이 커집니다.
  - 브랜치 분기 시 writes가 어느 브랜치 소속인지 추적하기 어렵습니다. 실제 누출 버그가 있었습니다(PR #8548).
  - `checkpoint_id` 없이 재개하면 최신 체크포인트가 기준이 되어 의도치 않게 상태를 덮어쓸 수 있습니다.
- **적용하기 좋은 상황:** 그래프 구조가 명확한 워크플로, HITL 승인 대기, 크래시 복구, "같은 시점에서 상태만 바꿔 A/B 재실행"이 잦은 실험형 에이전트

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #8548 본문: *"The first checkpoint of a new branch snapshots the delta channels its base has pending writes for, so the walk stops inside the branch."*
    - `_loop.py` L229-244 주석: *"a checkpoint never becomes durable before the writes that produced it. If a write or the previous save failed, the save fails too"*
  - 🧠 **AI 코드 추론:**
    - `DeltaChannel`은 저장 공간과 브랜치 추적 복잡도를 맞바꾼 설계입니다. 선형 히스토리에서는 효율적이지만, 포크가 생기면 "ancestor"가 어느 브랜치의 조상인지가 정확성 문제로 바뀝니다.
    - `Durability='exit'`는 짧은 그래프에서 중간 저장을 생략해 성능을 얻습니다. 대신 중간 시점이 저장되지 않으므로 **그 실행에 대해서는 Time Travel 해상도가 사실상 사라집니다.** 디버깅 목적이라면 `sync`나 `async`가 전제입니다.

---

### 해결 방식 B. Cline — 원본 히스토리는 append-only로 두고, 컴팩션은 sidecar로 분리해 체크포인트 복원과 독립시킴

- **동작 흐름:**
  세션 재개 시 `prepareTaskResumeStartInput` 호출 → `readSessionCheckpointHistory`로 체크포인트 목록 로드 → 최신 유효 compaction sidecar가 있으면 working context로 주입 → (Time Travel) `findCheckpointForRun`으로 대상 체크포인트 탐색 → `createRestoredCheckpointMetadata`로 복원 메타데이터 생성 → 해당 시점의 sidecar 활성화 → 이후 메시지는 canonical history(`messages.json`)에서 재생

- **핵심 구현 디테일:**
  - **두 층 저장:**
    - `messages.json`은 **불변 원본(canonical history)**입니다. 체크포인트 복원의 근거가 됩니다.
    - compaction sidecar는 **파생된 작업 컨텍스트**입니다. 모델에 실제로 들어가는 압축본이며, 정체는 "projection(투영)"입니다.
    - 컴팩션이 원본을 덮어쓰지 않으므로 압축 이전 시점으로도 복원할 수 있습니다.
  - **유효성 판정:** sidecar는 prefix-hash로 검증됩니다. 해시가 일치하지 않는 stale sidecar는 무시되고 전체 히스토리로 폴백합니다.
  - **UI 연결:** `findVisibleCheckpointUserMessageByRun`, `getCheckpointRunCountForMessage`가 웹뷰에 보여줄 체크포인트 메시지를 찾고, 그 메시지에서 몇 번 실행(run)이 있었는지 계산합니다. 같은 사용자 메시지에서 여러 번 재실행한 이력이 있다는 뜻이므로, run 단위로 체크포인트를 구분합니다.
  - **클라우드 세션 수명:** `IDLE_CONNECTION_TTL_MS = 5 * 60_000`(유휴 연결 TTL)과 `CLOUD_SANDBOX_IDLE_HOURS = 24`(샌드박스 만료)가 있습니다. 24시간이 지나면 샌드박스는 복원할 수 없습니다.

- **실제 구현 코드:**
  - [SdkController.ts (L9-L24)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L9-L24): `findCheckpointForRun` / `readSessionCheckpointHistory` / `createRestoredCheckpointMetadata` 임포트. Time Travel의 진입점
  - [SdkController.ts (L82-L86)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L82-L86): `findVisibleCheckpointUserMessageByRun` / `getCheckpointRunCountForMessage`

- **장점:**
  - 원본 보존 원칙 덕분에 "컴팩션 이전으로 돌아가기"가 구조적으로 보장됩니다.
  - sidecar를 쓰면 복원할 때마다 전체 히스토리를 재요약할 필요가 없습니다.
  - 사용자 메시지 기준 run 카운트가 있어 IDE UX에서 "이 메시지로 되돌아가기"가 자연스럽습니다.
- **단점:**
  - prefix-hash가 불일치하면 전체 히스토리로 폴백합니다. 첫 턴이 느려지고 토큰 비용이 튈 수 있습니다.
  - 클라우드 샌드박스는 24시간이 지나면 만료됩니다. 대화는 되돌릴 수 있어도 실행 환경은 되돌릴 수 없는 비대칭이 생깁니다.
- **적용하기 좋은 상황:** 코딩 에이전트처럼 컨텍스트가 길어 컴팩션이 필수이고, 사용자가 특정 메시지 시점으로 자주 롤백하는 대화형 도구

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** PR #10651 본문: *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."* 체크포인트 탐색·복원 함수의 구체 구현이나 파일 상태 복원 방식은 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - `createCoreSessionSnapshot`은 체크포인트를 만들 때 현재 상태를 스냅샷하는 함수로 보입니다. 기존 Cline의 shadow git과 비슷한 역할을 SDK 레벨에서 하는 것으로 추정됩니다.
    - `local-runtime-host.ts`의 `SessionVersioningService` 임포트는 세션 버전 간 sidecar 호환성 검증에 쓰이는 것으로 추정됩니다(Pass 1 추론이며 코드 링크는 입력에 없음).
    - "원본은 append-only, 파생 뷰는 버릴 수 있음"은 이벤트 소싱의 projection 원칙을 LLM 컨텍스트 압축에 적용한 것입니다. 그래서 sidecar가 깨져도 정확성은 유지되고, 성능만 떨어집니다.

---

### 해결 방식 C. Google ADK (Python) — 세션 이벤트 로그를 단일 진실 소스로 두고, rewind는 "활성 이벤트 뷰"에서 제외하는 방식

- **동작 흐름:**
  `get_fast_api_app` → `create_session_service_from_options`(URI로 백엔드 선택) → `Runner.__init__`에서 app/agent/node 중 하나를 `App`으로 정규화 → 이벤트를 세션 로그에 누적 → 라우팅 시 `get_active_events`로 되감긴(rewound) 이벤트를 제외한 뷰 생성 → 마지막 이벤트가 `is_abort_event`이면 라우팅 보정 생략 → `_session_for_routing`이 `model_copy`로 만든 세션 복사본에 미저장 사용자 FunctionResponse를 임시로 붙여 라우팅

- **핵심 구현 디테일:**
  - **논리적 되감기:** 데이터 모델상 rewind는 이벤트를 물리적으로 지우지 않습니다. `get_active_events`라는 **읽기 시점 필터**가 되감긴 이벤트를 판단 대상에서 뺍니다. 원본 로그는 남아 있으므로 "되감기 전에 무슨 일이 있었나"를 감사할 수 있습니다.
  - **판단과 영속화의 분리:** `_session_for_routing`은 세션을 직접 변경하지 않고 복사본 위에서 라우팅을 결정합니다. docstring에 따르면 `_find_agent_to_run`이 `new_message`를 `session.events`에 붙이기 전에 실행되므로, FunctionCall을 낸 에이전트로 돌아가려면 사용자 FunctionResponse를 여기서 임시로 붙여야 합니다.
  - **백엔드 교체:** `session_service_uri`는 `memory://`, `sqlite://`, `postgresql://`, `mysql://`, `agentengine://`를 지원합니다. None이면 에이전트별 로컬 SQLite를 씁니다.
  - **재개 설정:** `resumability_config: ResumabilityConfig | None`, `auto_create_session: bool = False`, `plugin_close_timeout: float = 5.0`
  - **동시성:** stale session에 동시에 쓰면 `StaleSessionError`가 발생합니다. 처리하지 않으면 위험합니다.

- **실제 구현 코드:**
  - [runners.py (L145-L166)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L145-L166): `_session_for_routing`. 활성 이벤트 뷰와 abort 검사
  - [runners.py (L228-L273)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L228-L273): `Runner` 속성(서비스·플러그인·재개 설정)
  - [runners.py (L275-L311)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L275-L311): `Runner.__init__` 상호배타 입력과 서비스 주입
  - [fast_api.py (L280-L307)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/cli/fast_api.py#L280-L307): URI 기반 서비스 생성

- **장점:**
  - rewind, abort, 재개, 컴팩션을 모두 "이벤트 로그 + 활성 뷰"라는 하나의 데이터 모델로 처리합니다.
  - 원본 로그가 남아 감사와 사후 분석이 가능합니다.
  - 개발용 인메모리와 프로덕션 DB를 URI만으로 전환할 수 있습니다.
- **단점:**
  - 이벤트 누적형이라 백엔드 격리 버그가 곧바로 컨텍스트 오염으로 이어집니다(PR #1644).
  - 수집 데이터 범위에서는 LangGraph의 `source: 'fork'` 같은 **명시적 브랜치 계보**가 확인되지 않습니다. rewind는 "같은 세션 안의 선형 되감기"에 가깝고, 원래 경로를 살려둔 병렬 포크가 어떻게 지원되는지는 추가 확인이 필요합니다.
  - 세션과 메모리 서비스가 분리되어 있습니다. 세션을 되감아도 장기 메모리에 이미 추출된 기억은 되돌아가지 않을 수 있습니다.
- **적용하기 좋은 상황:** 멀티에이전트 라우팅이 있고, "마지막 N개 이벤트 취소 후 재시도" 수준의 롤백과 감사 추적이 중요한 서비스형 에이전트

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - runners.py docstring: *"It manages the execution of an agent within a session, handling message processing, event generation, and interaction with various services like artifact storage, session management, and memory."*
    - `_session_for_routing` docstring: *"_find_agent_to_run runs before new_message is appended to session.events, so a user FunctionResponse must be attached here to route back to the agent that issued the FunctionCall."*
    - fast_api.py: session_service_uri는 *"Defaults to per-agent local SQLite storage if None."*
    - rewind 정책 자체의 설계 논의는 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - `model_copy`로 라우팅 전용 뷰를 만드는 패턴은 "판단은 복사본에서, 기록은 확정 후에"라는 원칙입니다. 덕분에 부분 실패가 세션을 오염시키지 않습니다. Time Travel 관점에서 보면, 되감은 뒤 재실행이 실패해도 로그가 반쯤 쓰인 상태로 남지 않는다는 의미입니다.
    - `memory_service`가 선택값인 이유는 장기 기억을 필수 경로에서 빼기 위해서로 보입니다. 그 대가로 rewind와 메모리 사이의 일관성은 애플리케이션 책임이 됩니다.

---

### 해결 방식 D. OpenHands — `seq` 커서로 이벤트 스트림의 위치를 주소화 (참고 사례: 재개 전용, 포크 미지원)

> Pass 1 데이터에서 OpenHands 메커니즘은 문제 07-01(재개)에만 매핑되어 있습니다. 여기서는 Time Travel의 전제 조건인 **"이벤트 위치를 단조 증가 번호로 주소화"**하는 기법을 보여주는 대조군으로만 다룹니다.

- **동작 흐름:**
  WebSocket 연결 → `createSeqCursor()`로 `SeqCursor` 초기화 → durable 프레임 수신 시 `routeSessionFrame()`에서 `advanceCursor(seq)` 호출 → delta 프레임은 `StreamingDeltaBatcher.enqueue()`로 넘기고 `item_started`/`item_aborted`에 따라 `openStreamingSlot`/`abortStreamingSlot` 처리 → sync 프레임 수신 시 `onSync(through_seq)` 호출, `isHistoryReady = true` → 재연결 시 마지막 seq를 URL 파라미터로 전달

- **핵심 구현 디테일:**
  - 프레임은 durable, transient, delta 세 종류이며, **커서를 전진시키는 것은 durable 프레임뿐**입니다. 스트리밍 텍스트 조각(delta)은 재개 지점이 될 수 없습니다.
  - delta가 아닌 프레임을 처리하기 전에는 항상 `batcher.flush()`를 호출해 이벤트 순서를 보장합니다.
  - `replayThroughSeq`와 `isHistoryReady`로 "리플레이 중"과 "실시간" 상태를 구분합니다.

- **실제 구현 코드:**
  - [conversation-websocket-context.tsx (L167-L209)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/contexts/conversation-websocket-context.tsx#L167-L209): `routeSessionFrame`
  - [conversation-websocket-context.tsx (L1-L99)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/contexts/conversation-websocket-context.tsx#L1-L99): `isHistoryReady`, `SeqCursor`, `StreamingDeltaBatcher` 상태

- **장점:** 위치 주소가 명확해서 중복이나 누락 없이 재생됩니다. "seq N 시점의 상태"를 정의할 수 있는 기반이 됩니다.
- **단점:** 이것은 **클라이언트 뷰 복원**이지 에이전트 상태 롤백이나 포크가 아닙니다. 서버가 보관하는 범위를 넘어선 seq는 재개에 실패하고 전체 재로드가 필요합니다.
- **적용하기 좋은 상황:** Time Travel UI의 "타임라인 스크러빙"이나 디버깅 뷰어를 만들 때, 이벤트 위치를 가리키는 프로토콜로 참고합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** L167-183 주석: *"Durable and transient frames are unwrapped and returned for the caller's normal event handling; a durable frame also advances the resume cursor and stamps its seq on the event, so the UI can place a slot relative to it."* Time Travel(롤백/포크) 관련 내용은 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:** 세 프레임 타입으로 나눈 이유는 영구 이벤트와 휘발성 스트림의 재개 의미가 다르기 때문입니다. 이를 Time Travel로 확장하려면 서버 측에서 seq를 에이전트 상태 스냅샷과 매핑해야 합니다.

---

## 3. Issue · PR 의사결정 과정 추적

```mermaid
flowchart LR
  subgraph LG["LangGraph PR #8548"]
    L1["문제: 과거 체크포인트에서 포크 시 버려진 브랜치의 pending writes가 새 브랜치로 누출"] --> L2["원인: DeltaChannel ancestor walk가 브랜치 경계를 모름"]
    L2 --> L3["결정: 새 브랜치 첫 체크포인트에서 해당 DeltaChannel 강제 스냅샷"]
    L3 --> L4["남은 조건: plain resume은 seal 불필요, checkpoint_id 지정 resume은 seal 필요"]
  end
  subgraph CL["Cline PR #10651"]
    C1["문제: 컴팩션이 canonical history를 교체하면 체크포인트 복원 시 원본 소실"] --> C2["결정: messages.json append-only + sidecar projection 분리"]
    C2 --> C3["남은 한계: hub sidecar 소유권 경쟁 조건은 별도 커밋"]
  end
  subgraph ADK["ADK PR #1644"]
    A1["문제: DB 세션 서비스 이벤트 누출 issue 1641"] --> A2["결정: DB 세션 서비스 구현 수정"]
    A2 --> A3["남은 한계: 원인 미기술, 타 백엔드 동일 위험 미확인"]
  end
```

### 3-1. LangGraph [PR #8548 — fix(langgraph): don't replay an abandoned branch into a DeltaChannel fork](https://github.com/langchain-ai/langgraph/pull/8548)

- **문제:** 과거 체크포인트를 base로 새 브랜치를 시작합니다. 그런데 base에는 원래 브랜치가 남긴 pending writes가 있습니다. `DeltaChannel`의 ancestor walk는 조상 체인을 따라 델타를 재조합하므로, 버려진 브랜치의 write까지 새 브랜치 상태에 섞여 들어갔습니다.
- **결정:** 새 브랜치의 첫 체크포인트에서, base에 pending writes가 있는 델타 채널을 강제로 전체 스냅샷합니다. 그러면 walk가 브랜치 내부에서 멈춥니다. `bulk_update_state`는 첫 슈퍼스텝에서만 해당 채널 집합을 취득합니다.
- **남은 조건:**
  - plain resume(재실행 없이 로드한 writes를 그대로 재사용)에는 스냅샷이 필요 없습니다.
  - `checkpoint_id`로 주소를 지정한 resume은 태스크를 재실행하므로 여전히 seal이 필요합니다.
- 📌 **개발자 직접 근거:** *"The first checkpoint of a new branch snapshots the delta channels its base has pending writes for, so the walk stops inside the branch."*
- 🧠 **AI 코드 추론:** 이 수정은 **"포크 지점에 전체 스냅샷을 두어 브랜치 경계를 물리적으로 만든다"**는 일반 원칙입니다. 델타 압축은 브랜치 경계를 넘지 않아야 하고, 경계를 넘는 순간 정확성이 깨집니다. 반대로 보면, 포크가 잦은 워크로드일수록 델타 저장의 공간 이득은 줄어듭니다.

### 3-2. Cline [PR #10651 — Preserve canonical session history during compaction ENG-1967](https://github.com/cline/cline/pull/10651)

- **문제:** 압축이 원본을 교체하는 구조에서는 체크포인트가 가리키는 과거 메시지가 사라집니다.
- **결정:** 원본은 append-only로 두고, 압축은 sidecar projection으로만 존재하게 했습니다. 재개와 시작 경로는 최신 유효 sidecar만 사용합니다.
- **남은 한계:** hub compaction sidecar 소유권 경쟁 조건은 별도 커밋에서 처리했습니다.
- 📌 **개발자 직접 근거:** *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."*
- 🧠 **AI 코드 추론:** Time Travel과 Context Compaction(챕터 간 교차 문제)이 충돌하는 지점을 저장 계층 분리로 풀었습니다. 체크포인트는 원본 좌표계를, sidecar는 성능 캐시를 담당합니다.

### 3-3. ADK [PR #1644 — fix: issue 1641 database session service leaks events](https://github.com/google/adk-python/pull/1644)

- **문제:** DB 세션 서비스가 이벤트를 누출했습니다.
- **결정:** 구현을 수정했습니다. 리뷰에서는 단일 커밋 squash만 요구되었습니다.
- 📌 **개발자 직접 근거:** PR 제목과 issue 1641 참조 외에 상세 원인은 수집 데이터에 명시적 언급이 없습니다.
- 🧠 **AI 코드 추론:** 이벤트 로그를 단일 진실 소스로 삼는 시스템에서 저장소 격리 실패는 곧 "되감기 기준선의 오염"입니다. `get_active_events` 필터가 아무리 정확해도 입력 이벤트 집합이 틀리면 소용이 없습니다.

### 3-4. 추가 조사 키워드 (데이터 부족 영역)
- ADK: `rewind`, `get_active_events`, `ResumabilityConfig`, `invocation_id rewind`. rewind 이후 같은 세션에서 계속 진행하는지, 세션 복제(fork)를 지원하는지 확인 필요
- Cline: `restore checkpoint workspace`, `shadow git`, `createCoreSessionSnapshot`. 대화 롤백과 파일 롤백이 원자적으로 묶이는지 확인 필요
- LangGraph: `update_state as_node fork`, `get_state_history`, `checkpoint_ns subgraph time travel`
- OpenHands: `event stream replay server retention`, `seq gap`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | LangGraph | Cline | Google ADK | OpenHands (참고) |
|---|---|---|---|---|
| 핵심 메커니즘 | 슈퍼스텝별 채널 스냅샷(`Checkpoint`) + `DeltaChannel` | append-only `messages.json` + compaction sidecar + run별 체크포인트 | 세션 이벤트 로그 + `get_active_events` 활성 뷰 | durable 프레임 `seq` 커서 |
| 주소 지정 키 | `thread_id` + `checkpoint_id` (+ `checkpoint_ns`) | 사용자 메시지 + run 카운트 (`findCheckpointForRun`) | 세션 + 이벤트 (rewind 마킹) | seq 번호 |
| 판단 기준 / 트리거 | 사용자가 config에 `checkpoint_id` 지정, 또는 상태 업데이트 → `source: 'fork'`/`'update'` | 사용자가 UI에서 체크포인트 복원 요청 | rewind 이벤트 발생 시 활성 뷰 재계산, `is_abort_event` 검사 | 재연결 시 마지막 seq 전송 |
| 처리 시점 | 쓰기 시점(매 슈퍼스텝, `Durability`로 조절) + 읽기 시점 델타 재조합 | 쓰기 시점 원본 append, 읽기 시점 sidecar 선택 | 읽기 시점 필터링(뷰) | 읽기 시점 재전송 |
| 원본 재참조 가능 여부 | 가능 (조상 체크포인트 유지, 브랜치 공존) | 가능 (canonical history 불변) | 가능 (되감긴 이벤트도 로그에 남는 구조로 추정) | 서버 보관 범위 내에서만 |
| 명시적 포크(병렬 브랜치) | ✅ `source: 'fork'` | △ run 단위 재실행 이력 (계보 모델은 미확인) | 데이터상 미확인 | ❌ |
| 추가 LLM 호출 비용 | 복원 자체는 0. 포크 후 재실행 노드만 비용 발생 | 복원은 0. sidecar가 stale하면 전체 히스토리 폴백으로 첫 턴 비용 증가 | 복원은 0. 되감은 뒤 재실행분만 발생 | 0 |
| 예상 위험 / 실패 모드 | 델타 브랜치 누출(#8548), `checkpoint_id` 누락 시 최신 덮어쓰기, 긴 ancestor walk | sidecar 불일치, 샌드박스 24h 만료로 환경 복원 불가, 외부 부작용 비대칭 | 백엔드 격리 실패(#1644), `StaleSessionError`, 메모리 서비스와 불일치 | 보관 기간 초과 seq, 에이전트 상태 롤백 불가 |

### 아키텍처 선택 가이드 (If-Then)

- **If** 에이전트가 명시적 그래프(노드/엣지)이고, "같은 시점에서 상태를 바꿔 여러 번 돌려보는" 실험이나 디버깅이 핵심이다
  → **LangGraph식 체크포인트 + 포크**. `Durability='sync'` 또는 `'async'`를 쓰고, 포크 지점에서는 전체 스냅샷을 강제합니다(#8548의 교훈).
- **If** 대화형 에이전트이고 컨텍스트가 길어 컴팩션이 상시 일어나며, 사용자가 "이 메시지로 돌아가기"를 누르는 UX가 핵심이다
  → **Cline식 원본/sidecar 분리**. 체크포인트는 원본 좌표로만 가리키고, 압축본은 언제든 버릴 수 있는 캐시로 취급합니다.
- **If** 멀티에이전트 라우팅이 있고, 롤백은 주로 "최근 몇 턴 취소" 수준이며, 감사 로그가 중요하다
  → **ADK식 이벤트 로그 + 활성 뷰**. 단, 포크가 필요해지면 세션 복제 계층을 따로 설계해야 합니다.
- **If** 클라이언트가 Time Travel 타임라인 UI를 보여줘야 한다
  → **OpenHands식 seq 커서**를 서버 체크포인트 ID와 매핑해 UI 프로토콜로 사용합니다.
- **하이브리드 권장 구성:**
  - 이벤트 로그(append-only, 단조 seq)를 단일 진실 소스로 둡니다. (ADK, OpenHands)
  - N 스텝마다, 그리고 **모든 포크 지점에서** 상태 스냅샷을 찍습니다. (LangGraph)
  - 압축본은 원본 seq 범위에 해시를 묶은 sidecar로 저장합니다. (Cline)
  - 정리하면 "로그 = 정확성, 스냅샷 = 복원 속도, sidecar = 토큰 비용"으로 책임을 나누는 구조입니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 시나리오: 프로덕션 장애 RCA(근본 원인 분석) 에이전트

에이전트는 다음 도구로 원인 가설을 세우고 검증합니다.
- 메트릭 조회
- 로그 검색
- 배포 이력 조회
- `kubectl describe`

평균 40~80 스텝이 걸리고, 25스텝 무렵 컨텍스트 컴팩션이 1회 이상 일어납니다. 대표적인 실패는 "초반에 DB 커넥션 풀 가설에 고착되어 이후 모든 도구 호출이 그 가설을 확인하는 방향으로만 흐르는 것"입니다. SRE는 고착이 시작된 스텝으로 돌아가 다른 가설을 주입하고 재실행하고 싶어합니다.

### 비교 실험군

| 실험군 | 구성 |
|---|---|
| **Baseline (A)** | Time Travel 없음. 잘못된 분기를 발견하면 같은 알림 입력으로 처음부터 재실행하고, 프롬프트에 "DB 가설은 배제하라"를 덧붙임 |
| **후보 B (LangGraph식)** | 매 스텝 체크포인트(`Durability='async'`). 고착 시작 스텝의 `checkpoint_id`에서 상태를 수정해 포크(`source: 'fork'`). 포크 지점은 전체 스냅샷 |
| **후보 C (Cline식)** | append-only 이벤트 원본 + compaction sidecar. 사용자 메시지(SRE 개입 지점) 단위 체크포인트로 복원하고, 해당 시점 sidecar를 활성화 |
| **하이브리드 (D)** | 단조 seq 이벤트 로그 + 10스텝마다 스냅샷 + 포크 지점 강제 스냅샷 + seq 범위 해시가 걸린 sidecar. 롤백 시 "가장 가까운 이전 스냅샷 + 이후 이벤트 리플레이(도구 결과는 로그에서 재사용, LLM 재호출 없음)" |

### 측정 지표
- **RCA 정답률:** 사후 확정된 실제 원인과 일치하는지
- **복구 비용:** 포크 이후 정답까지의 추가 LLM 토큰과 도구 호출 수
- **복원 지연:** 복원 요청부터 첫 액션까지의 p50/p95
- **상태 무결성:** 복원된 상태를 원본 브랜치 동일 시점 상태와 해시로 비교. 불일치율로 #8548 유형 누출을 검출
- **재현율:** 같은 체크포인트에서 temperature 0으로 재실행했을 때 원래 경로를 재현하는 비율. 디버깅 가능성의 지표

### 반증 가능한 가설
1. **H1:** B·C·D는 A 대비 "잘못된 분기 발견 후 정답까지 추가 토큰"을 **50% 이상** 줄인다. 고착 시작이 전체 스텝의 후반 50%에 있는 케이스에서 감소율이 30% 미만이면 기각합니다.
2. **H2:** 컴팩션 이전 시점으로 롤백하는 케이스에서, 원본을 보존하지 않는 변형(B에서 압축이 원본을 교체하도록 바꾼 대조군)은 복원 정확도가 떨어지고, C·D는 100% 무결성을 유지한다. C·D에서 해시 불일치가 1건이라도 나오면 sidecar 무효화 로직을 재설계합니다.
3. **H3:** D의 "스냅샷 + 리플레이"는 B의 "매 스텝 스냅샷" 대비 저장 용량을 **70% 이상** 줄이면서 복원 p95 지연 증가는 **200ms 이내**다. 지연 증가가 이를 넘으면 스냅샷 간격(10)을 줄이는 쪽으로 조정합니다.
4. **H4:** 포크 지점 강제 스냅샷을 끈 D' 변형에서는 연속 포크(포크의 포크) 시나리오의 상태 무결성 불일치가 0보다 크게 나타난다. 0이면 강제 스냅샷 비용을 정당화할 근거가 약해집니다.

---

## 6. 적용 조건 및 남은 한계

**오픈소스들이 아직 완전히 풀지 못한 엣지 케이스**
- **외부 부작용의 비가역성:** 대화와 그래프 상태는 되돌려도, 이미 실행된 `kubectl apply`, 발송된 슬랙 메시지, 결제 API 호출은 되돌아가지 않습니다. Cline의 `CLOUD_SANDBOX_IDLE_HOURS = 24` 만료처럼 환경이 사라지는 비대칭도 있습니다.
- **델타 저장과 포크의 충돌:** LangGraph는 #8548로 포크 경계를 봉인했습니다. 하지만 `checkpoint_id` 지정 resume에서는 여전히 seal이 필요하다는 조건이 남아 있습니다. 직접 구현할 때도 같은 함정이 있습니다.
- **장기 메모리와의 불일치:** ADK처럼 세션과 메모리가 분리된 구조에서는 rewind 이전에 추출된 장기 기억이 살아남아, 되감긴 경로의 결론이 다음 실행에 새어 들어올 수 있습니다.
- **비결정성:** 같은 체크포인트에서 재실행해도 LLM 샘플링과 도구의 시간 의존성(메트릭이 계속 변함) 때문에 원래 경로가 재현되지 않을 수 있습니다. 디버깅용 리플레이와 탐색용 재실행을 구분해야 합니다.
- **저장소 격리:** ADK #1644 처럼 세션 서비스 백엔드가 다른 세션의 이벤트를 섞어 반환하면, 되감기 로직이 아무리 정확해도 기준이 되는 이벤트 집합이 처음부터 틀립니다. 백엔드를 URI로 바꿀 수 있는 구조(`memory://` → `postgresql://`)에서는 백엔드마다 격리 보장 수준이 다를 수 있습니다. 개발 환경에서 통과한 테스트가 프로덕션에서도 통과한다는 보장은 없습니다.
- **스냅샷 해상도와 내구성 모드의 상충:** LangGraph `Durability='exit'`처럼 중간 저장을 생략하는 모드에서는 그 실행의 중간 시점으로 돌아갈 수 없습니다. 성능 최적화가 디버깅 능력을 조용히 없애는 셈인데, 대부분의 팀은 장애가 난 뒤에야 이를 알게 됩니다.

**프로덕션 적용 전 체크리스트**

1. **포크 경계 봉인 테스트를 회귀 스위트에 넣었는가?**
   - 테스트 절차: 과거 체크포인트에서 포크하고, 원본 브랜치를 계속 진행합니다. 그다음 포크 브랜치 상태를 원본 브랜치의 동일 시점 상태와 해시로 비교합니다.
   - 반드시 포함할 케이스: "포크의 포크", "pending writes가 남은 base에서의 포크".
   - 이 경로는 #8548 유형 누출이 실제로 발생한 경로입니다.
2. **모든 부작용 도구에 가역성 등급을 매겼는가?**
   - `read-only`, `idempotent`, `irreversible` 세 등급으로 나눕니다.
   - Time Travel 이후 재실행 경로에서 `irreversible` 도구가 호출되면 HITL 승인을 강제합니다.
   - 리플레이 모드에서는 도구를 실제로 호출하지 않고 로그에 기록된 결과를 재사용하도록 분기합니다.
3. **압축본이 원본을 교체하지 않는가?**
   - Cline #10651처럼 원본 로그는 append-only로 유지합니다.
   - 압축본에는 원본 seq 범위와 prefix-hash를 묶어 둡니다.
   - 해시가 일치하지 않으면 전체 히스토리로 폴백하고, 이 폴백률을 메트릭으로 수집합니다. 폴백률이 급증한다는 것은 sidecar 무효화 로직에 버그가 있다는 신호입니다.
4. **주소 지정 누락을 막는 가드가 있는가?**
   - `checkpoint_id` 없이 resume하면 최신 체크포인트가 기준이 됩니다. Time Travel API에서는 대상 ID를 필수 인자로 받습니다.
   - "최신에서 재개"와 "과거에서 포크"는 서로 다른 엔드포인트로 분리합니다.
   - ADK식 구조라면 `StaleSessionError`를 재시도 또는 사용자 알림으로 명시적으로 처리합니다.
5. **보존 정책과 비용 상한을 정했는가?**
   - 델타 ancestor walk 길이 상한을 둡니다. LangGraph `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT`이 그 예입니다.
   - 체크포인트 TTL과 샌드박스 만료 시간을 함께 정하고, 그 내용을 사용자에게 노출합니다. 예: "이 시점의 대화는 복원 가능하지만 실행 환경은 만료됨"
   - 장기 메모리에 쓰는 기억에는 원본 세션 seq를 태깅합니다. 그래야 rewind할 때 해당 기억을 무효화할 수 있습니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "매 스텝 전체 스냅샷을 찍으면 간단한데, 왜 델타 저장이나 이벤트 리플레이 같은 복잡한 방식을 쓰나요? 그리고 델타를 쓰면 포크에서 무엇이 깨지나요?"

**모범 사고 흐름:**
- **비용 구조부터 짚습니다.**
  - 에이전트 상태의 대부분은 계속 커지는 메시지 리스트입니다. 매 스텝 전체 스냅샷을 찍으면 저장량이 스텝 수의 제곱에 비례해 늘어납니다.
  - 델타 저장은 이를 선형으로 줄입니다.
- **대가는 복원 시점의 재조합 비용, 그리고 계보 의존성입니다.**
  - 델타를 재조합하려면 "내 조상이 누구인가"를 알아야 합니다.
  - 선형 히스토리에서는 조상이 하나뿐이라 문제가 없습니다.
  - 포크가 생기면 base 체크포인트에 원래 브랜치의 pending writes가 남아 있을 수 있습니다. ancestor walk가 이것까지 따라가면 버려진 브랜치의 write가 새 브랜치로 섞여 들어옵니다.
- 📌 **개발자 직접 근거:** LangGraph PR #8548은 이 문제를 *"The first checkpoint of a new branch snapshots the delta channels its base has pending writes for, so the walk stops inside the branch."*로 해결했습니다.
- **트레이드오프 결론:**
  - 포크 지점에는 반드시 전체 스냅샷을 둡니다. 브랜치 경계를 물리적으로 만드는 것입니다.
  - 그 외 구간은 델타로 저장합니다.
  - 포크 빈도가 높은 워크로드라면 델타의 공간 이득이 줄어든다는 점도 함께 언급합니다.
  - 덧붙일 내용: walk 길이 상한(`DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT`)도 필요합니다. 오래된 스레드의 복원 지연이 끝없이 늘어나는 것을 막기 위해서입니다.

### Q2. "컨텍스트 컴팩션과 Time Travel은 어떻게 공존하나요? 압축 이후 시점에서 압축 이전으로 롤백하면요?"

**모범 사고 흐름:**
- **충돌 지점을 정의합니다.** 컴팩션이 히스토리를 요약본으로 교체하면, 체크포인트가 가리키던 과거 메시지가 사라집니다. 좌표계가 파괴되는 것입니다.
- **해법은 저장 계층 분리입니다.**
  - 원본은 append-only로 두고, 체크포인트는 원본 좌표만 가리킵니다.
  - 압축본은 언제든 버리고 다시 만들 수 있는 projection(캐시)으로 둡니다.
- 📌 **개발자 직접 근거:** Cline PR #10651 *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."*
- **꼬리의 꼬리로 "그럼 sidecar가 깨지면?"이 나올 수 있습니다.**
  - prefix-hash로 유효성을 판정하고, 불일치하면 전체 히스토리로 폴백합니다.
  - 정확성은 유지되고 첫 턴의 토큰 비용과 지연만 늘어납니다.
  - 🧠 **AI 코드 추론:** 이벤트 소싱의 "projection은 언제든 재생성 가능해야 한다" 원칙을 LLM 컨텍스트에 적용한 사례입니다.
- **트레이드오프:** 저장 공간이 원본과 압축본 이중으로 듭니다. 그 대신 "정확성 실패"를 "성능 저하"로 강등시킬 수 있습니다. 시니어가 강조할 부분은 이 강등입니다.

### Q3. "대화 상태는 되돌렸는데 에이전트가 이미 파일을 지우거나 외부 API를 호출했다면요? Time Travel의 일관성을 어떻게 보장하나요?"

**모범 사고 흐름:**
- **먼저 한계를 인정합니다.** 외부 세계는 되돌릴 수 없습니다. Time Travel이 보장하는 범위는 "에이전트의 인지 상태"까지입니다.
- 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에는 대화 롤백과 파일·환경 롤백을 원자적으로 묶는 방식에 대한 명시적 언급이 없습니다. Cline의 경우 클라우드 샌드박스가 `CLOUD_SANDBOX_IDLE_HOURS = 24` 이후 만료되는 비대칭이 코드 상수로 확인될 뿐입니다.
- **설계 대안을 세 층으로 제시합니다.**
  1. **로컬에서 되돌릴 수 있는 환경:** 워크스페이스를 shadow git이나 파일 시스템 스냅샷으로 관리하고, 체크포인트 ID와 1:1로 묶습니다. 대화와 파일을 함께 복원합니다.
  2. **멱등한 외부 호출:** 멱등키를 체크포인트 계보에 포함시킵니다. 재실행할 때 중복 실행되지 않습니다.
  3. **되돌릴 수 없는 호출:** 리플레이 모드에서는 로그의 결과를 재사용하고 실제 호출을 막습니다. 탐색(포크) 모드에서는 HITL 승인을 강제합니다.
- **트레이드오프:** 환경 스냅샷은 저장 비용과 복원 지연이 크고, 모든 도구에 가역성 등급을 매기는 운영 부담도 생깁니다. 반대로 이를 생략하면 에이전트가 "없어야 할 파일"을 보고 잘못 추론합니다. 이런 오류는 재현이 어려워서, 디버깅 기능 자체가 디버깅을 방해하는 역설이 생깁니다.

### Q4. "rewind를 이벤트 물리 삭제로 할지, 논리적 제외(활성 뷰)로 할지 어떻게 결정하나요? 멀티 인스턴스 환경에서 주의할 점은요?"

**모범 사고 흐름:**
- **물리 삭제:**
  - 장점: 구현이 단순하고 저장량이 줄어듭니다.
  - 단점: 감사와 사후 분석이 불가능합니다. "되감기 전에 무엇이 잘못됐는지" 비교하는 디버깅 목적과 정면으로 충돌합니다.
- **논리 제외:**
  - ADK는 `get_active_events`라는 읽기 시점 필터를 씁니다.
  - 장점: 원본이 보존되어 감사할 수 있습니다.
  - 단점: 모든 읽기 경로가 같은 필터를 거쳐야 합니다. 필터를 우회하는 코드 경로가 하나라도 생기면 되감긴 이벤트가 되살아납니다.
- 📌 **개발자 직접 근거:** ADK `_session_for_routing` docstring은 판단을 `model_copy`로 만든 복사본 위에서 한다는 점을 보여줍니다. 다만 rewind 정책 자체의 설계 논의는 수집 데이터에 명시적 언급이 없습니다.
- 🧠 **AI 코드 추론:** "판단은 복사본에서, 기록은 확정 후에" 패턴입니다. 되감은 뒤 재실행이 실패해도 로그가 반쯤 쓰인 상태로 남지 않습니다.
- **멀티 인스턴스 주의점:**
  1. **stale 쓰기:** 두 인스턴스가 같은 세션에 동시에 쓰면 `StaleSessionError`가 납니다. 낙관적 동시성 제어를 명시적으로 처리하지 않으면 rewind 마킹이 유실될 수 있습니다.
  2. **저장소 격리:** ADK PR #1644처럼 백엔드가 이벤트를 누출하면 활성 뷰 계산의 입력 자체가 오염됩니다. 필터의 정확성보다 저장소 격리 테스트가 먼저입니다.
- **결론:**
  - 디버깅과 감사가 요구되면 논리 제외를 기본으로 하고, 보존 기간이 지난 뒤 비동기로 컴팩션 또는 아카이빙합니다.
  - 병렬 포크가 필요해지면 활성 뷰만으로는 부족합니다. LangGraph의 `source: 'fork'`처럼 계보를 1급 개념으로 다루는 세션 복제 계층을 추가해야 합니다.
