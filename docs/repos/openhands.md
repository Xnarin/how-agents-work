---
repo_id: "openhands"
title: "OpenHands"
github: "OpenHands/OpenHands"
commit_sha: "e0e833d08c8694f62eed11fe80cf8715852c5023"
chapters: ["01", "07", "06", "15"]
---

# OpenHands 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [OpenHands/OpenHands](https://github.com/OpenHands/OpenHands)
- **분석 기준 커밋:** [`e0e833d08c86`](https://github.com/OpenHands/OpenHands/tree/e0e833d08c8694f62eed11fe80cf8715852c5023)

## 핵심 아키텍처 요약
OpenHands는 이벤트 스트림 기반의 범용 AI 에이전트 플랫폼으로, WebSocket을 통해 서버에서 클라이언트로 세션 프레임(durable/transient/delta)을 스트리밍하고 프론트엔드 Zustand 스토어에 누적한다. 컨텍스트 폭증 문제는 서버 측 condense API와 클라이언트 측 useAwaitContextCompaction 훅으로 해결하며, 샌드박스 생명주기(PAUSED/STARTING/MISSING)를 추적해 메시지 큐잉과 재개를 지원한다. 루프 제어는 DEFAULT_MAX_ITERATIONS(500)와 max_budget_per_run 예산 한도로 구현되며, 세션 재개 시 seq 커서 기반 히스토리 리플레이로 정확한 상태 복원을 보장한다. 샌드박스 격리는 Docker 컨테이너 기반 런타임으로 구현되고, MARS 터널 브리지를 통해 DigitalOcean 관리형 에이전트 세션에 안전하게 연결한다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `ConversationWebSocketContext` | WebSocket 연결 관리, 세션 프레임 라우팅, 히스토리 리플레이, 메시지 큐잉 및 재연결 복구를 담당하는 핵심 컨텍스트 | [conversation-websocket-context.tsx](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/contexts/conversation-websocket-context.tsx) |
| `useAwaitContextCompaction` | condense 요청 후 Condensation 이벤트와 per_turn_token 감소를 감지해 컨텍스트 압축 결과를 보고하는 훅 | [use-await-context-compaction.ts](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/hooks/use-await-context-compaction.ts) |
| `useCompactContextAction` | 사용자가 수동으로 컨텍스트 압축을 트리거하는 액션 훅; 압축 전 토큰 스냅샷과 이벤트 ID 베이스라인을 캡처 | [use-compact-context-action.ts](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/hooks/use-compact-context-action.ts) |
| `AgentServerAdapter` | 에이전트 서버 API 어댑터; 대화 생성, 예산 설정, 샌드박스 상태 조회, 런타임 서비스 정보 시스템 프롬프트 주입을 담당 | [agent-server-adapter.ts](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/api/agent-server-adapter.ts) |
| `MarsTunnelBridge` | DigitalOcean 관리형 에이전트 샌드박스에 대한 포트포워드 터널 관리, OAuth 토큰 갱신, 세션 생명주기 제어 | [mars-tunnel-bridge.mjs](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/scripts/mars-tunnel-bridge.mjs) |

## 추출된 핵심 메커니즘

### [Ch.01] condense API + Condensation 이벤트 감지로 컨텍스트 압축
에이전트가 장기 실행되어 per_turn_token이 증가하면 사용자 또는 시스템이 /condense 엔드포인트를 호출한다. useCompactContextAction은 요청 직전에 per_turn_token 스냅샷과 이벤트 ID 베이스라인을 캡처하고, useAwaitContextCompaction이 이후 스트림에서 Condensation 이벤트를 감지해 토큰 절감량을 계산한다. 압축 확인은 METRICS_SETTLE_MS(2500ms) 안정화 대기 후 완료되며, DEFAULT_TIMEOUT_MS(90000ms) 내에 Condensation 이벤트가 없으면 'timeout' 실패로 처리한다.

**동작 흐름:**
- handleCompact() 호출 → useMetricsStore에서 per_turn_token 스냅샷 캡처 → useEventStore에서 현재 eventIds 베이스라인 저장
- condense() 뮤테이션으로 POST /condense 요청 → onSuccess 시 setBeforeToken(snapshot) 호출
- useAwaitContextCompaction이 useEventStore 구독 → 새 이벤트 중 isCondensationEvent() 탐지
- Condensation 이벤트 발견 → finishFromMetricsIfReady()로 afterToken < beforeToken 확인 → 즉시 'compacted' 완료
- 토큰 미감소 시 scheduleSettleFinish()로 METRICS_SETTLE_MS 후 'no_change' 완료 → DEFAULT_TIMEOUT_MS 초과 시 'timeout' 완료

**핵심 파라미터/상수:** `METRICS_SETTLE_MS = 2_500`, `DEFAULT_TIMEOUT_MS = 90_000`, `per_turn_token (MetricsStore에서 실시간 추적)`

**실제 구현 코드:**
- [use-compact-context-action.ts (L80-L111)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/hooks/use-compact-context-action.ts#L80-L111) — `handleCompact`: 압축 요청 전 per_turn_token 스냅샷과 eventIds 베이스라인을 캡처하는 핵심 로직
- [use-await-context-compaction.ts (L62-L164)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/hooks/use-await-context-compaction.ts#L62-L164) — `useAwaitContextCompaction`: Condensation 이벤트 감지 및 토큰 감소 확인 로직; METRICS_SETTLE_MS와 DEFAULT_TIMEOUT_MS 상수 사용

- 📌 **개발자 직접 근거:** use-compact-context-action.ts L85-88 주석: 'The condense POST can return only after the server already emitted its Condensation event, so the await baseline must be captured *before* the request fires, not when the post-ack effect starts.' / use-await-context-compaction.ts L6-9 주석: 'How long to wait after a Condensation event for a lower per_turn_token' (METRICS_SETTLE_MS), 'Give up waiting for condensation / metrics and surface whatever we have' (DEFAULT_TIMEOUT_MS)
- 🧠 **AI 코드 추론:** HTTP /condense 응답과 실제 이벤트 스트림 Condensation 이벤트 사이의 비동기 갭을 처리하기 위해 이중 구독(이벤트 스토어 + 메트릭 스토어) 패턴을 사용한 것으로 추론됨 / baselineEventIds를 요청 전에 캡처하는 설계는 서버가 POST 응답 전에 이미 Condensation 이벤트를 방출할 수 있는 경쟁 조건을 방지하기 위한 것

### [Ch.07] seq 커서 기반 세션 히스토리 리플레이로 정확한 재개
WebSocket 재연결 시 routeSessionFrame 함수가 각 durable 프레임의 seq 번호를 advanceCursor 콜백으로 추적한다. 재연결 시 마지막으로 처리한 seq를 서버에 전달해 그 이후 이벤트만 수신하므로 중복 없이 정확한 지점에서 재개된다. sync 프레임은 히스토리 리플레이 완료 시점을 알리며, isHistoryReady 상태가 true로 전환된다.

**동작 흐름:**
- WebSocket 연결 수립 → createSeqCursor()로 SeqCursor 초기화
- 서버에서 durable 프레임 수신 → routeSessionFrame()에서 advanceCursor(seq) 호출로 커서 전진
- delta 프레임 → StreamingDeltaBatcher.enqueue() → item_started/item_aborted → openStreamingSlot/abortStreamingSlot
- sync 프레임 수신 → onSync(through_seq) 호출 → isHistoryReady = true 전환
- 재연결 시 마지막 seq를 WebSocket URL 파라미터로 전달 → 서버가 해당 seq 이후 이벤트만 전송

**핵심 파라미터/상수:** `SeqCursor (createSeqCursor로 생성)`, `replayThroughSeq (리플레이 완료 기준 seq)`, `isHistoryReady (히스토리 리플레이 완료 플래그)`

**실제 구현 코드:**
- [conversation-websocket-context.tsx (L167-L209)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/contexts/conversation-websocket-context.tsx#L167-L209) — `routeSessionFrame`: 세션 프레임 타입별 라우팅; durable 프레임에서 advanceCursor 호출, sync 프레임에서 onSync 호출
- [conversation-websocket-context.tsx (L1-L99)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/contexts/conversation-websocket-context.tsx#L1-L99) — `ConversationWebSocketContext`: isHistoryReady, SeqCursor, StreamingDeltaBatcher 등 재개 관련 상태 관리

- 📌 **개발자 직접 근거:** conversation-websocket-context.tsx L167-183 주석: 'Durable and transient frames are unwrapped and returned for the caller's normal event handling; a durable frame also advances the resume cursor and stamps its seq on the event, so the UI can place a slot relative to it.'
- 🧠 **AI 코드 추론:** delta/durable/transient 세 가지 프레임 타입 분리는 스트리밍 텍스트(delta)와 영구 이벤트(durable)의 서로 다른 재개 의미론을 처리하기 위한 설계로 추론됨 / batcher.flush()를 delta 외 모든 프레임 처리 전에 호출하는 것은 스트리밍 텍스트가 후속 이벤트를 추월하지 못하도록 순서를 보장하는 메커니즘

### [Ch.06] max_iterations + max_budget_per_run 이중 한도로 안전한 실행 종료
에이전트 실행은 DEFAULT_MAX_ITERATIONS(500)와 max_budget_per_run(USD) 두 가지 독립적인 한도로 제어된다. max_iterations는 대화 설정의 conversation_settings.max_iterations에서 읽으며 미설정 시 500이 기본값이다. max_budget_per_run은 양수 USD 값으로만 활성화되며 미설정 시 요청에서 제외된다. 예산 한도 초과 시 useBudgetLimitError 훅이 에러 메시지를 감지해 UI에 표시한다.

**동작 흐름:**
- 대화 시작 요청 생성 시 resolveMaxIterations(value) 호출 → 숫자면 그 값, 아니면 DEFAULT_MAX_ITERATIONS(500) 반환
- resolveMaxBudgetPerRun(value) 호출 → 양수 숫자면 max_budget_per_run 포함, 아니면 필드 제외
- budgetOption(maxBudgetPerRun)으로 요청 페이로드 구성 → 에이전트 서버로 전송
- 실행 중 비용 누적 → max_budget_per_run 초과 시 서버가 에러 이벤트 방출
- useBudgetLimitError(errorMessage) 훅이 에러 감지 → ChatInterface에서 예산 한도 배너 표시

**핵심 파라미터/상수:** `DEFAULT_MAX_ITERATIONS = 500`, `max_budget_per_run (USD, 양수일 때만 활성화)`, `accumulated_cost (MetricsSnapshot에서 추적)`

**실제 구현 코드:**
- [agent-server-adapter.ts (L190-L208)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/api/agent-server-adapter.ts#L190-L208) — `resolveMaxIterations, resolveMaxBudgetPerRun, budgetOption`: 반복 횟수와 예산 한도 해석 및 요청 페이로드 구성 로직
- [chat-interface.tsx (L129-L130)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/components/features/chat/chat-interface.tsx#L129-L130) — `useBudgetLimitError`: 예산 한도 초과 에러 감지 및 UI 배너 표시

- 📌 **개발자 직접 근거:** agent-server-adapter.ts L190-192 주석: 'Falls back to the same default the code agent uses when the user has not configured conversation_settings.max_iterations (see buildConfiguredConversationSettings).' / agent-server-adapter.ts L198-201 주석: 'conversation_settings.max_budget_per_run (USD). Unset means no limit, and the field is then left out so the request is unchanged.'
- 🧠 **AI 코드 추론:** budgetOption 함수가 undefined일 때 빈 객체를 반환하는 패턴은 스프레드 연산자로 조건부 필드를 추가하는 관용적 방식으로, 서버가 필드 부재를 '한도 없음'으로 해석하도록 설계된 것으로 추론됨

### [Ch.15] 샌드박스 PAUSED/STARTING 상태에서 메시지 큐잉으로 중복 전송 방지
클라우드 대화의 샌드박스가 PAUSED 또는 STARTING 상태일 때 전송된 메시지는 HeldMessage 인터페이스로 큐에 보관된다. 샌드박스가 준비되어 WebSocket이 열리면 큐에 보관된 메시지가 순서대로 전송된다. 이 메커니즘은 사용자가 샌드박스 시작을 기다리는 동안 메시지를 입력해도 중복 전송이나 유실 없이 정확히 한 번 전달을 보장한다.

**동작 흐름:**
- 사용자가 메시지 전송 → 샌드박스 상태 확인 → PAUSED/STARTING이면 HeldMessage 큐에 저장
- hadBubble 플래그로 낙관적 UI 버블 존재 여부 기록
- 샌드박스 준비 완료 → WebSocket OPEN → 큐에서 메시지 순서대로 꺼내 전송
- 전송 결과: queued=true(큐잉됨) 또는 queued=false(즉시 전송됨) 반환

**핵심 파라미터/상수:** `HeldMessage 인터페이스 (message: SendMessageRequest, hadBubble: boolean)`, `SendMessageResult.queued (boolean)`, `CONVERSATION_SANDBOX_STARTING_MESSAGE`

**실제 구현 코드:**
- [conversation-websocket-context.tsx (L104-L121)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/contexts/conversation-websocket-context.tsx#L104-L121) — `HeldMessage, SendMessageResult`: 샌드박스 대기 중 메시지 큐잉을 위한 인터페이스 정의
- [agent-server-conversation-service.api.ts (L142-L157)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/api/conversation-service/agent-server-conversation-service.api.ts#L142-L157) — `CREATE_CONVERSATION_TIMEOUT_MS, CONVERSATION_SANDBOX_STARTING_MESSAGE`: 샌드박스 시작 타임아웃(5분)과 시작 중 메시지 전송 차단 에러 메시지

- 📌 **개발자 직접 근거:** conversation-websocket-context.tsx L104-112 주석: 'A message submitted while its cloud conversation had no runtime URL yet (sandbox PAUSED/STARTING). Held until that conversation's socket opens.' / agent-server-conversation-service.api.ts L142-144 주석: 'Creating the first conversation right after a cold agent-server boot (fresh machine or the packaged desktop app, where uvx may still be warming caches) can exceed the client's 60s default timeout.'
- 🧠 **AI 코드 추론:** CREATE_CONVERSATION_TIMEOUT_MS를 5분(300,000ms)으로 설정한 것은 uvx 패키지 캐시 워밍업 시간을 고려한 것으로, 데스크톱 앱의 콜드 스타트 시나리오를 명시적으로 처리하는 설계 / hadBubble 플래그는 낙관적 UI 패턴에서 메시지 전송 실패 시 UI 롤백을 정확히 수행하기 위한 상태 추적 메커니즘

### [Ch.15] OAuth 토큰 갱신 시 분산 잠금으로 refresh token 단일 소비 보장
MARS 터널 브리지에서 OAuth 액세스 토큰이 REFRESH_EARLY_MS(60초) 이내로 만료될 때 refresh() 함수가 호출된다. refreshing Map으로 동일 연결에 대한 중복 갱신 요청을 단일 Promise로 합쳐 refresh token이 한 번만 소비되도록 보장한다. store.withGrantLock()으로 다중 Canvas 프로세스 간 경쟁 조건을 방지하며, 잠금 실패 시 keepUnsaved()로 새 토큰을 메모리에 보관하고 UNSAVED_RETRY_MS(10초) 후 재저장을 시도한다.

**동작 흐름:**
- tokenFor(id) 호출 → refreshDue(grant) 확인 → 만료 60초 전이면 refresh(id) 호출
- refreshing Map에서 동일 id의 pending Promise 확인 → 있으면 재사용, 없으면 새 Promise 생성
- store.withGrantLock(id) 획득 → readGrant()로 최신 grant 재확인 (다른 프로세스가 이미 갱신했을 수 있음)
- refreshGrant() 호출 → 성공 시 store.updateGrant(id, grant, {replacing: current.refreshToken}) 저장
- 저장 실패 시 store.keepUnsaved(id, grant) → setTimeout(UNSAVED_RETRY_MS)으로 재저장 시도
- revoked 에러 시 store.updateGrant(id, null) → UI에 재인증 요청

**핵심 파라미터/상수:** `REFRESH_EARLY_MS = 60_000`, `UNSAVED_RETRY_MS = 10_000`, `refreshing Map (연결별 단일 갱신 Promise 추적)`

**실제 구현 코드:**
- [mars-tunnel-bridge.mjs (L173-L204)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/scripts/mars-tunnel-bridge.mjs#L173-L204) — `refreshing, tokenFor, refreshDue`: 중복 갱신 방지를 위한 refreshing Map과 만료 임박 감지 로직
- [mars-tunnel-bridge.mjs (L212-L272)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/scripts/mars-tunnel-bridge.mjs#L212-L272) — `refresh`: 분산 잠금 기반 토큰 갱신; 잠금 실패 시 keepUnsaved + UNSAVED_RETRY_MS 재시도

- 📌 **개발자 직접 근거:** mars-tunnel-bridge.mjs L173 주석: 'One refresh per connection at a time: a refresh token works only once.' / mars-tunnel-bridge.mjs L207-210 주석: 'Every Canvas process sharing the store takes the same lock and re-reads the grant under it, so a refresh token is spent once. A grant replaced meanwhile, by a new sign-in for the team, is never overwritten or forgotten by this late answer.'
- 🧠 **AI 코드 추론:** replacing 필드({replacing: current.refreshToken})를 updateGrant에 전달하는 패턴은 낙관적 잠금(optimistic locking)으로, 다른 프로세스가 이미 갱신한 경우 현재 갱신 결과를 무시하고 새 토큰을 revoke하는 충돌 해결 전략 / REFRESH_EARLY_MS를 60초로 설정한 것은 네트워크 지연과 잠금 대기 시간을 고려한 안전 마진으로 추론됨
