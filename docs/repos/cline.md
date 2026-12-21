---
repo_id: "cline"
title: "Cline"
github: "cline/cline"
commit_sha: "9989d14323e87ca176c90916100e9437751b9129"
chapters: ["01", "05", "06", "07", "09"]
---

# Cline 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [cline/cline](https://github.com/cline/cline)
- **분석 기준 커밋:** [`9989d14323e8`](https://github.com/cline/cline/tree/9989d14323e87ca176c90916100e9437751b9129)

## 핵심 아키텍처 요약
Cline은 VSCode 확장 기반의 코딩 에이전트로, SDK 레이어(@cline/agents, @cline/core, @cline/llms)와 VSCode 호스트 레이어(SdkController + 다수의 Coordinator)로 분리된 계층 구조를 가진다. 핵심 실행 루프는 AgentRuntime이 모델 요청 → 도구 호출 → 사용자 승인 → 결과 반영을 반복하며, 각 턴마다 prepareTurn 파이프라인이 컨텍스트 압축 여부를 결정한다. 대화 히스토리는 messages.json(불변 원본)과 compaction sidecar(파생 작업 컨텍스트)로 분리 저장되어 압축 후에도 원본이 보존된다. 사용자 승인(HITL)은 toolPolicies 기반 자동 승인과 명시적 사용자 확인 게이트로 구성되며, 클라우드 세션은 별도의 SdkCloudSessionCoordinator가 관리한다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `AgentRuntime` | 모델 요청 발행, 도구 호출 처리, 오류 복구(재시도/컨텍스트 압축), 루프 제어를 담당하는 핵심 실행 엔진 | [agent-runtime.ts](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts) |
| `SdkController` | VSCode 확장의 최상위 컨트롤러. SDK 세션 생명주기를 관리하고 다수의 Coordinator를 조율하여 웹뷰 gRPC 스트림에 이벤트를 브리지 | [SdkController.ts](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts) |
| `compaction.ts (ContextPipelinePrepareTurn)` | 매 턴 전 토큰 추정치를 계산하고 임계값 초과 시 basic/agentic 압축 전략을 실행하는 컨텍스트 파이프라인 | [compaction.ts](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts) |
| `SdkCompactionCoordinator` | 사용자가 수동으로 /compact 명령을 실행할 때 세션 트랜스크립트를 읽고 압축 후 sidecar에 저장하는 VSCode 측 조율자 | [sdk-compaction-coordinator.ts](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-compaction-coordinator.ts) |
| `LocalRuntimeHost / HubRuntimeHost` | 로컬 및 클라우드(Hub) 환경에서 세션 시작, 재개, 압축 상태 직렬화/역직렬화, 체크포인트 관리를 담당하는 런타임 호스트 | [local-runtime-host.ts](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/runtime/host/local-runtime-host.ts) |

## 추출된 핵심 메커니즘

### [Ch.01] 불변 원본 보존 + Compaction Sidecar로 컨텍스트 폭증 제어
Cline은 messages.json을 append-only 불변 원본으로 유지하고, 압축된 작업 컨텍스트는 별도의 compaction sidecar에 저장한다. prepareTurn 파이프라인은 매 턴마다 토큰 추정치를 계산하여 COMPACTION_TRIGGER_RATIO 임계값 초과 시 basic(결정론적) 또는 agentic(LLM 기반) 전략으로 압축을 실행한다. 컨텍스트 윈도우 오버플로우가 실제 발생하면 overflowRecovery 플래그가 설정되어 LLM 의존 없이 반드시 basic 전략으로 복구한다.

**동작 흐름:**
- 매 턴 시작 시 createContextCompactionPrepareTurn이 호출됨
- createTokenEstimator로 현재 메시지 토큰 추정 → resolveEffectiveMaxInputTokens와 비교
- 추정치가 COMPACTION_TRIGGER_RATIO 초과 또는 overflowRecovery=true이면 압축 실행
- overflowRecovery=true이면 runBasicCompaction(결정론적), 아니면 설정에 따라 runAgenticCompaction
- 압축 결과를 compaction sidecar에 저장 → messages.json은 변경 없음
- 다음 턴부터 sidecar의 working context를 모델 요청에 주입

**핵심 파라미터/상수:** `COMPACTION_TRIGGER_RATIO (compaction-shared.ts에서 임포트)`, `DEFAULT_MAX_INPUT_TOKENS`, `DEFAULT_PRESERVE_RECENT_TOKENS`, `DEFAULT_TARGET_RATIO`, `LONG_CONVERSATION_TARGET_RATIO = 0.5`, `MAX_INPUT_UNDERESTIMATE_FACTOR`

**실제 구현 코드:**
- [compaction.ts (L37-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L37-L167) — `ContextPipelinePrepareTurnInput / createContextCompactionPrepareTurn`: prepareTurn 파이프라인 입력 타입 정의 및 overflowRecovery 플래그, 토큰 추정 트리거 로직
- [compaction.ts (L101-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L101-L167) — `BUILTIN_COMPACTION_STRATEGIES / LONG_CONVERSATION_TARGET_RATIO`: basic/agentic 전략 선택 및 LONG_CONVERSATION_TARGET_RATIO=0.5 상수 정의
- [sdk-compaction-coordinator.ts (L1-L145)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-compaction-coordinator.ts#L1-L145) — `SdkCompactionCoordinator.compactTask`: 수동 /compact 명령 처리: 세션 mutex 획득 후 read/compact/persist 시퀀스 실행

- 📌 **개발자 직접 근거:** PR #10651 본문: 'messages.json remains the canonical transcript: full-fidelity, append-only session history. The compaction sidecar stores derived working context plus source-prefix metadata.' / sdk-compaction-coordinator.ts L1-25 주석: 'Before this, the VSCode button sent the literal text /compact to the model, which the SDK does not treat as a runtime command, so the model improvised a fake Conversation Summary instead of compacting (CLINE-2503).'
- 🧠 **AI 코드 추론:** sidecar 분리 설계는 체크포인트(Time Travel) 기능과 직접 연동됨 — 원본이 보존되어야 특정 시점으로 롤백 가능 / overflowRecovery 시 agentic 전략을 금지하는 것은 '복구가 또 다른 LLM 요청에 의존하면 안 된다'는 안전 원칙의 반영

### [Ch.05] 일시적 프로바이더 오류와 컨텍스트 오버플로우를 분류하여 차별화된 복구 전략 적용
AgentRuntime은 isRetryableProviderError로 일시적 오류(rate limit, 5xx, 네트워크)를 분류하여 지수 백오프로 최대 3회 재시도한다. 컨텍스트 윈도우 오버플로우는 별도의 ContextWindowOverflowError로 처리되며, 압축 후 재시도하거나 압축 불가 시 명확한 터미널 메시지를 반환한다. 콘텐츠 필터 차단은 재시도가 무의미하다는 별도 메시지로 구분된다.

**동작 흐름:**
- 모델 요청 실패 시 classifyProviderError로 오류 분류
- isRetryableProviderError=true이면 지수 백오프 대기 후 재시도 (최대 PROVIDER_ERROR_MAX_RETRIES=3회)
- 컨텍스트 오버플로우 감지 시 overflowRecovery=true로 prepareTurn 재실행
- 히스토리가 없어 압축 불가 → CONTEXT_WINDOW_OVERFLOW_NOTHING_TO_COMPACT_MESSAGE 반환
- 압축 후 재시도도 실패 → CONTEXT_WINDOW_OVERFLOW_RECOVERY_FAILED_MESSAGE 반환
- 콘텐츠 필터 차단 → CONTENT_FILTER_EMPTY_TURN_MESSAGE 반환 (재시도 안내 없음)

**핵심 파라미터/상수:** `PROVIDER_ERROR_MAX_RETRIES = 3`, `PROVIDER_ERROR_RETRY_BASE_DELAY_MS = 1_000`, `PROVIDER_ERROR_RETRY_MAX_DELAY_MS = 15_000`

**실제 구현 코드:**
- [agent-runtime.ts (L61-L133)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L133) — `PROVIDER_ERROR_MAX_RETRIES / ContextWindowOverflowError / CONTENT_FILTER_EMPTY_TURN_MESSAGE`: 재시도 상수, 컨텍스트 오버플로우 에러 클래스, 콘텐츠 필터 터미널 메시지 정의

- 📌 **개발자 직접 근거:** agent-runtime.ts L77-86 주석: 'Retrying only transient errors — and never auth, context-overflow, or other client errors (see isRetryableProviderError) — keeps well-behaved providers on their existing single-request path' / agent-runtime.ts L93-99 주석: 'Terminal message for a turn the provider blocked. Kept separate from the generic empty-response text because the two call for opposite user action: an empty response is worth retrying, a filtered one reproduces every time.'
- 🧠 **AI 코드 추론:** PROVIDER_ERROR_RETRY_MAX_DELAY_MS=15_000 상한선은 사용자 체감 대기 시간과 rate limit 회복 시간의 균형점 / 컨텍스트 오버플로우를 재시도 불가 오류로 분류하고 별도 복구 경로를 두는 것은 오버플로우가 재시도로 해결되지 않는 구조적 문제임을 인식한 설계

### [Ch.06] MAX_TOKENS 출력 절단 감지 및 연속 실패 카운터로 Doom Loop 방지
모델이 출력 토큰 한계에 도달하여 도구 호출 없이 턴이 종료되면 MAX_TOKENS_RECOVERY_NUDGE를 추가하여 재시도한다. 연속으로 절단이 발생하면 MAX_TOKENS_RECOVERY_LIMIT(3회) 초과 시 실행을 종료한다. 단, 도구 호출이 성공하면 카운터가 리셋되어 단일 과도한 응답은 복구되지만 지속적 오버플로우는 루프 없이 종료된다.

**동작 흐름:**
- 모델 응답이 max_tokens로 종료되고 도구 호출이 없으면 절단 감지
- MAX_TOKENS_RECOVERY_NUDGE를 다음 요청에 추가하여 간결한 응답 유도
- 연속 절단 카운터 증가 → MAX_TOKENS_RECOVERY_LIMIT=3 초과 시 실행 실패로 종료
- 도구 호출 성공 시 카운터 리셋 (진전이 있으면 계속 허용)

**핵심 파라미터/상수:** `MAX_TOKENS_RECOVERY_LIMIT = 3`, `MAX_TOKENS_RECOVERY_NUDGE = 'Your previous response was cut off because it reached the model output-token limit...'`

**실제 구현 코드:**
- [agent-runtime.ts (L61-L75)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L75) — `MAX_TOKENS_RECOVERY_LIMIT / MAX_TOKENS_RECOVERY_NUDGE`: 출력 절단 복구 한계(3회)와 모델에게 전달하는 간결성 유도 메시지 정의

- 📌 **개발자 직접 근거:** agent-runtime.ts L64-71 주석: 'The counter resets on any turn that makes progress (produces a tool call), so this bounds only a run of consecutive cut-off turns — a single over-long response recovers, while a model that keeps overflowing still ends rather than looping forever.'
- 🧠 **AI 코드 추론:** TASK_MAX_TOKENS_RECOVERY_EVENT 텔레메트리 이벤트(L45)가 임포트되어 있어 절단 복구 빈도를 모니터링하여 모델별 동작 패턴 분석에 활용하는 것으로 추정 / nudge 메시지가 시스템 프롬프트가 아닌 대화 내 메시지로 추가되는 방식은 캐시 무효화를 최소화하기 위한 설계일 가능성

### [Ch.07] Compaction Sidecar + Checkpoint History로 세션 재개 및 Time Travel 지원
세션 재개 시 최신 유효한 compaction sidecar를 로드하여 working context를 복원하고, canonical messages.json은 전체 히스토리 소스로 유지된다. SdkController는 findCheckpointForRun, readSessionCheckpointHistory 등을 통해 체크포인트 히스토리를 관리하며, 특정 체크포인트로 복원(Time Travel)하면 createRestoredCheckpointMetadata로 메타데이터를 생성하고 해당 시점의 sidecar를 활성화한다. 클라우드 세션은 SessionVersioningService를 통해 별도 버저닝된다.

**동작 흐름:**
- 세션 재개 시 prepareTaskResumeStartInput이 호출됨
- readSessionCheckpointHistory로 체크포인트 목록 로드
- 최신 유효 compaction sidecar 존재 시 working context로 주입
- 체크포인트 복원 요청 시 findCheckpointForRun으로 대상 체크포인트 탐색
- createRestoredCheckpointMetadata로 복원 메타데이터 생성
- 해당 시점의 sidecar를 활성화하고 이후 메시지는 canonical history에서 재생

**핵심 파라미터/상수:** `IDLE_CONNECTION_TTL_MS = 5 * 60_000 (클라우드 세션 유휴 연결 TTL)`, `CLOUD_SANDBOX_IDLE_HOURS = 24 (클라우드 샌드박스 만료 시간)`

**실제 구현 코드:**
- [SdkController.ts (L9-L24)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L9-L24) — `findCheckpointForRun / readSessionCheckpointHistory / createRestoredCheckpointMetadata`: 체크포인트 탐색 및 복원 메타데이터 생성 함수 임포트 — Time Travel 기능의 진입점
- [SdkController.ts (L82-L86)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L82-L86) — `findVisibleCheckpointUserMessageByRun / getCheckpointRunCountForMessage`: 웹뷰에 표시할 체크포인트 메시지 탐색 및 실행 횟수 계산

- 📌 **개발자 직접 근거:** PR #10651 본문: 'Resume/start paths preserve canonical history and use only the latest valid sidecar projection.'
- 🧠 **AI 코드 추론:** SessionVersioningService 임포트(local-runtime-host.ts L104)는 세션 버전 간 sidecar 호환성 검증에 사용되는 것으로 추정 / createCoreSessionSnapshot(L103)은 체크포인트 생성 시 현재 상태의 스냅샷을 찍는 함수로, shadow git과 유사한 역할을 SDK 레벨에서 수행

### [Ch.09] toolPolicies 기반 계층적 승인 게이트와 클라우드 세션의 자동 승인 모드
AgentRuntime은 resolveToolPolicy로 와일드카드('*') 정책과 도구별 정책을 병합하여 autoApprove 여부를 결정한다. 의존성 도구가 비활성화되면 상위 도구도 자동으로 비활성화된다. 클라우드 세션(PR #13799)은 Act 모드에서 자동 승인으로 실행되며, 로컬 세션은 requestToolApproval 콜백을 통해 사용자 확인 게이트를 거친다. 승인 거부된 도구 호출은 TOOL_REJECTION_SUFFIX로 표시되어 모델에게 전달된다.

**동작 흐름:**
- 도구 호출 전 resolveToolPolicy(toolName, policies, dependencies) 실행
- 와일드카드 정책('*')과 도구별 정책 병합 → 의존성 비활성화 시 상위 도구도 비활성화
- policy.autoApprove=true이면 즉시 실행, false이면 requestToolApproval 콜백 호출
- 사용자가 거부하면 TOOL_REJECTION_SUFFIX를 도구 결과에 추가하여 모델에 반환
- 클라우드 세션은 SdkCloudSessionCoordinator.requestToolApproval으로 라우팅

**핵심 파라미터/상수:** `TOOL_REJECTION_SUFFIX (거부 시 모델에 전달되는 접미사)`, `QUEUE_COMMAND_TIMEOUT_MS = 30_000 (클라우드 명령 타임아웃)`

**실제 구현 코드:**
- [agent-runtime.ts (L216-L234)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L216-L234) — `resolveToolPolicy`: 와일드카드와 도구별 정책 병합, 의존성 비활성화 전파 로직
- [sdk-cloud-session-coordinator.ts (L179-L179)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-cloud-session-coordinator.ts#L179-L179) — `requestToolApproval`: 클라우드 세션의 도구 승인 요청 콜백 — 자동 승인 모드에서 즉시 허용

- 📌 **개발자 직접 근거:** PR #13799 본문: 'Cloud tasks use the existing conversation, History, and notification UI. They run in Act mode with automatic tool approval and never fall back to Local.' / sdk-cloud-session-coordinator.ts L1-14 주석: 'Cloud sessions run in a hosted sandbox and keep going after the user moves on'
- 🧠 **AI 코드 추론:** isToolAutoApproved 함수(SdkController.ts L108 임포트)는 VSCode 측에서 정책을 사전 평가하여 불필요한 gRPC 왕복을 줄이는 최적화로 추정 / TOOL_REJECTION_SUFFIX를 도구 결과에 포함시키는 방식은 모델이 거부 사실을 컨텍스트로 인식하여 대안 행동을 취할 수 있도록 하는 설계
