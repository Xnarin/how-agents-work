---
repo_id: "letta"
title: "Letta (MemGPT)"
github: "letta-ai/letta-code"
commit_sha: "18e61fb3017af71b6ba4157391ca0be3d8ae03f0"
chapters: ["01", "19", "02", "07"]
---

# Letta (MemGPT) 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [letta-ai/letta-code](https://github.com/letta-ai/letta-code)
- **분석 기준 커밋:** [`18e61fb3017a`](https://github.com/letta-ai/letta-code/tree/18e61fb3017af71b6ba4157391ca0be3d8ae03f0)

## 핵심 아키텍처 요약
Letta Code는 클라우드 Letta API 백엔드와 로컬 백엔드(`LocalBackend` extends `HeadlessBackend`)를 함께 지원하는 에이전트 하네스입니다. TUI(`AppCoordinator`, `useSubmitHandler`)와 headless 모드가 같은 턴 실행 루프를 공유합니다. 로컬 실행에서는 `PiStreamAdapter`가 프로바이더 호출 전에 컨텍스트 압력을 추정합니다. 임계 초과나 overflow 오류가 나면 `LocalBackend.compactForContextPressure` 또는 `compactAfterContextOverflow` 콜백으로 대화를 요약·압축한 뒤 재시도합니다. 에이전트의 장기 기억은 Git 기반 메모리 파일시스템(MemFS)에 저장됩니다. 메모리가 바뀌어 커밋되면 시스템 프롬프트를 다시 컴파일해 `<memory_update>` 블록으로 대화 중에 주입합니다. 턴이 끝나면 post-turn sync, reflection 서브에이전트, 백그라운드 repair worker가 이 메모리 체크아웃을 유지·보수합니다. 대화 기록은 `LocalStore`가 JSONL transcript와 manifest로 영속화하므로, 세션을 다시 시작하면 `lastSession` 기준으로 재개할 수 있습니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Local Compaction` | all / sliding_window / self_compact 계열 압축 모드, 요약 길이 제한, 압축 진척 검증, 축소 불가 컨텍스트의 fallback 처리 | [compaction.ts](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts) |
| `PiStreamAdapter` | 프로바이더 호출 전 컨텍스트 압력 추정, overflow 감지와 압축 후 재시도, 프롬프트 floor 검증, compaction 이벤트 스트리밍 | [pi-stream-adapter.ts](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts) |
| `LocalBackend` | 압축 콜백 연결, MemFS 기반 시스템 프롬프트 재컴파일, 대화 중 memory_update 주입, compaction mod 훅 발행 | [local-backend.ts](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts) |
| `LocalStore` | 에이전트·대화·메시지의 로컬 영속화, transcript JSONL/manifest 관리, resident tail window 유지 | [local-store.ts](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-store.ts) |
| `SettingsManager` | lastSession / sessionsByServer 기반 세션 재개 정보, reflection·memory reminder 주기 설정 저장 | [settings-manager.ts](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/settings-manager.ts) |
| `Submit Handler` | 사용자 입력 처리, post-turn memory sync, reflection 서브에이전트 실행, PreCompact 훅 연결 | [use-submit-handler.ts](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/cli/app/use-submit-handler.ts) |

## 추출된 핵심 메커니즘

### [Ch.01] 4가지 압축 모드와 진척 보장형 대화 압축
로컬 백엔드는 `all`, `sliding_window`, `self_compact_all`, `self_compact_sliding_window` 네 가지 압축 모드를 지원하며 기본값은 sliding_window(최근 30% 유지)입니다. 압축 후에는 `assertLocalCompactionProgress`로 메시지 수나 토큰 수가 실제로 줄었는지 확인합니다. 줄지 않으면 모드에 따라 서로 다른 에러를 던집니다. overflow로 촉발된 full 압축이 진척을 내지 못하면 최신 user 턴만 남기고 오래된 메시지를 버린 뒤 system_alert 경고를 남깁니다.

**동작 흐름:**
- `planLocalAllCompaction` 또는 `planLocalSlidingWindowCompaction`으로 압축 계획 수립
- `summarizeLocalMessagesAll` / `summarizeLocalMessagesSlidingWindow`로 요약 생성 (ALL_WORD_LIMIT=500, SLIDING_WORD_LIMIT=300)
- `finishLocalFullCompaction`에서 `assertLocalCompactionProgress(stats,'all')`로 축소 여부 검증
- 진척이 없고 trigger가 'context_window_overflow'이면 최신 user 턴을 찾음 → user 경계 단위로 cutoff를 늘리며 context_window 안에 들어갈 때까지 앞쪽 메시지를 절단
- 결과를 `packageLocalSummaryMessage` 또는 system_alert JSON으로 포장 → `persist(summary, packedSummary, remaining)`로 저장

**핵심 파라미터/상수:** `LOCAL_DEFAULT_COMPACTION_MODE = 'sliding_window'`, `LOCAL_DEFAULT_SLIDING_WINDOW_PERCENTAGE = 0.3`, `ALL_WORD_LIMIT = 500`, `SLIDING_WORD_LIMIT = 300`, `TRANSCRIPT_FALLBACK_MAX_CHAR_STEPS = 120000 → 2000 (10단계)`, `토큰 추정: (systemPrompt.length + packedWarning.length) / 4`

**실제 구현 코드:**
- [compaction.ts (L29-L64)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L29-L64) — `ALL_WORD_LIMIT, LocalCompactionMode`: 요약 단어 제한, transcript fallback 단계, 압축 모드 정의
- [compaction.ts (L85-L129)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L85-L129) — `assertLocalPressureBudget, assertLocalCompactionProgress`: 압축 후 예산 초과와 진척 부재를 감지해 모드별 에러를 발생
- [compaction.ts (L131-L214)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L131-L214) — `finishLocalFullCompaction`: 축소 불가 시 최신 user 턴만 보존하는 절단 fallback과 영속화

- 📌 **개발자 직접 근거:** compaction.ts L174-175 경고 문구: 'older messages were dropped because compaction could not reduce the context. The latest turn was kept.' / compaction.ts L122-123 에러 메시지: 'Irreducible context: full compaction would not reduce the message count or estimated tokens.'
- 🧠 **AI 코드 추론:** sliding_window를 기본값으로 둔 것은 최근 맥락을 원문 그대로 유지하는 쪽을 우선한 선택으로 보임 / self_compact 모드는 같은 모델이 자기 대화를 요약하게 해 프롬프트 캐시와 일관성을 노린 것으로 추정됨 / 에러 타입을 둘로 나눈 것은 sliding window 계획 실패 시 full 모드로 escalate하는 상위 로직을 위한 것으로 추정됨

### [Ch.01] 프로바이더 호출 전 압력 기반 선제 압축과 overflow 시 재시도
`PiStreamAdapter`는 LLM을 호출하기 전에 `estimateProviderContextTokens`로 컨텍스트 압력을 추정합니다. 임계치를 넘으면 `onContextPressure` 콜백으로 선제 압축을 실행합니다. 호출 중 overflow 에러가 나면 `onContextWindowOverflow`로 압축한 뒤 최대 3회까지 재시도합니다. 시스템 프롬프트와 도구 정의만으로 컨텍스트 창을 넘으면, 엔진이 조용히 잘라내는 대신 명시적 에러를 던집니다.

**동작 흐름:**
- `compactBeforeProviderCall`이 `estimateProviderContextTokens(input)`로 토큰 수 계산
- `resolveAvailableLocalModelForTurn` → `resolvePiModelForAgent`로 모델의 contextWindow 확인
- `shouldCompactForContextPressure` 판정 시 `LocalBackend.compactForContextPressure` 실행
- overflow 에러는 `isOverflowError`(PiProviderError면 `isContextOverflow`, 아니면 `isContextWindowOverflowError`)로 감지 → `compactAfterContextOverflow` 실행
- `inputAfterCompaction`으로 uiMessages와 systemPrompt 교체 → 재시도
- `emitCompactionChunks`가 event_message(compaction)와 summary_message를 UI로 스트리밍

**핵심 파라미터/상수:** `LOCAL_CONTEXT_OVERFLOW_MAX_COMPACTIONS = 3`, `LOCAL_PROVIDER_MAX_RETRIES = 3`, `nextPowerOfTwoAtLeast 시작값 8192, 상한 1_048_576`

**실제 구현 코드:**
- [pi-stream-adapter.ts (L58-L109)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts#L58-L109) — `LOCAL_CONTEXT_OVERFLOW_MAX_COMPACTIONS, PiStreamAdapterOptions`: 재시도 상수와 overflow/pressure 콜백 인터페이스
- [pi-stream-adapter.ts (L151-L182)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts#L151-L182) — `assertPromptFloorFitsContextWindow`: 시스템 프롬프트와 도구 정의가 창을 넘는지 사전 검증
- [pi-stream-adapter.ts (L246-L320)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts#L246-L320) — `isOverflowError, emitCompactionChunks, compactBeforeProviderCall`: overflow 감지, 압축 이벤트 방출, 선제 압축 진입점
- [local-backend.ts (L173-L196)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L173-L196) — `LocalBackend constructor`: executor에 compactAfterContextOverflow와 compactForContextPressure 콜백을 연결

- 📌 **개발자 직접 근거:** pi-stream-adapter.ts L173 에러 메시지: 'The engine would silently truncate the prompt, dropping memory and persona before the model sees them.'
- 🧠 **AI 코드 추론:** 압력 기반 선제 압축과 에러 기반 사후 압축을 함께 둔 것은 추정 오차를 보완하는 이중 안전망으로 보임 / 메모리 블록이 시스템 프롬프트에 들어가므로 프롬프트 floor 검증은 core memory 보호 장치 역할을 함

### [Ch.19] Git 기반 메모리 파일시스템(MemFS)과 대화 중 memory_update 주입
Letta의 core memory는 Git 저장소로 관리되는 메모리 파일시스템(MemFS)으로 구현됩니다. 에이전트는 메모리 스킬을 사용해 파일을 직접 편집하고 커밋합니다. 커밋되면 로컬 백엔드가 시스템 프롬프트를 다시 컴파일하고 `<memory_update>` 블록을 대화 중에 주입합니다. 이때 '새 메모리가 이전 메모리보다 우선한다'는 규칙을 명시해 충돌을 해소합니다.

**동작 흐름:**
- 에이전트 생성 시 `stampRootMemoryOnCreateBody` / `initializeLocalMemoryRepo`로 메모리 Git 저장소 초기화
- 에이전트가 파일·쉘 도구로 메모리 파일을 편집하고, 변경 파일만 명시적 경로로 stage한 뒤 commit
- `getCommittedMemfsRevision` → `compileLocalSystemPrompt`로 core memory 재렌더링
- `formatMidConversationMemoryUpdate`가 revision과 '최신 메모리가 우선' 규칙을 담은 블록을 생성해 대화에 주입

**핵심 파라미터/상수:** `capabilities.promptRecompile = true`, `capabilities.localMemfs = true`, `READ_ONLY_BLOCK_LABELS = ['memory_filesystem']`, `GIT_MEMORY_ENABLED_TAG`

**실제 구현 코드:**
- [local-backend.ts (L126-L144)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L126-L144) — `formatMidConversationMemoryUpdate, LocalBackend.capabilities`: 커밋 revision 기반 memory_update 블록 생성, promptRecompile/localMemfs 기능 선언
- [local-backend.ts (L1-L10)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L1-L10) — `initializeLocalMemoryRepo, hasMemoryHead`: 메모리 Git 저장소 초기화 의존성
- [memory-constants.ts (L1-L1)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/agent/memory-constants.ts#L1-L1) — `READ_ONLY_BLOCK_LABELS`: 에이전트가 편집할 수 없는 메모리 블록 라벨

- 📌 **개발자 직접 근거:** local-backend.ts L132: 'Treat the following freshly rendered memory context as authoritative from now on; where it conflicts with earlier memory context, this newer memory context wins.' / PR #5306: 'Agents edit memory directly using the memory skills. The memory builtin remains available to the harness for automatic conflict and invalid-tree repair'
- 🧠 **AI 코드 추론:** MemGPT의 core memory 블록을 파일 + Git으로 재구성해, 자기편집 메모리에 버전 관리와 협업 능력을 더한 설계로 보임 / 직접 편집과 백그라운드 위임 사이를 오간 PR 흐름은 지연 시간과 정합성 사이의 트레이드오프 탐색을 보여줌

### [Ch.02] 체크아웃 lease와 백그라운드 repair worker로 메모리 동시 쓰기 조정
여러 harness writer(post-turn sync, reflection 통합, memory worker)가 같은 메모리 체크아웃을 수정하므로, Git 디렉터리에 둔 per-checkout lease로 직렬화합니다. post-turn sync가 미완료 merge/rebase를 발견하면 repair 전용 memory worker를 백그라운드로 띄웁니다. 시도 기록과 토큰으로 매 턴 중복 실행을 막습니다. reflection은 설정된 step 수마다 트리거되어 대화에서 기억을 추출합니다.

**동작 흐름:**
- 턴 종료 시 `runPostTurnMemorySyncBounded` 실행 → lease를 대기 없이 claim하고, 다른 writer가 소유 중이면 이번 턴은 skip
- 충돌 감지 시 HEAD, 미완료 operation의 head, 시도 토큰을 기록 → repair worker 실행 (`LETTA_MEMORY_WORKER_SESSION=1`)
- worker 실행 중에는 'MEMORY REPAIR IN PROGRESS', 해결에 실패하면 'MEMORY GIT CONFLICT' 리마인더 표시
- reflectionTrigger='step-count'에서 reflectionStepCount 도달 시 `launchReflectionSubagent` 실행 → `buildReflectionMemoryScope` worktree에서 메모리 갱신 후 lease를 잡고 merge

**핵심 파라미터/상수:** `MEMORY_WORKER_SESSION_ENV = 'LETTA_MEMORY_WORKER_SESSION'`, `reflectionTrigger 기본값 'step-count', reflectionStepCount = 25`, `memoryReminderInterval 기본값 25 (또는 'compaction' / 'auto-compaction')`, `reflectionMerge = 'auto'`

**실제 구현 코드:**
- [memory-worker-session.ts (L1-L7)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/agent/subagents/memory-worker-session.ts#L1-L7) — `isMemoryWorkerSession`: memory worker 프로세스 식별용 환경변수
- [use-submit-handler.ts (L23-L37)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/cli/app/use-submit-handler.ts#L23-L37) — `runPostTurnMemorySyncBounded, buildReflectionMemoryScope`: post-turn 메모리 sync와 reflection worktree 의존성
- [settings-manager.ts (L147-L164)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/settings-manager.ts#L147-L164) — `DEFAULT_SETTINGS`: reflection·memory reminder 주기 기본값

- 📌 **개발자 직접 근거:** PR #4626: 'no heartbeat-based reclaim, which could let a paused holder resume alongside a new owner' / PR #4626: 'workers stage only the files they change, so a concurrent edit degrades to a Git conflict rather than being swept into another writer's commit' / PR #4627: 'cancel them so a detached child cannot outlive the session that owns its checkout (in-flight work is dropped by design)'
- 🧠 **AI 코드 추론:** 메모리 일관성 문제를 DB 트랜잭션이 아니라 Git 충돌 해결로 바꾼 점이 독특함. 대신 충돌 복구 품질이 LLM에 의존하게 됨. / reflection을 step 수 기반으로 트리거하는 것은 sleep-time compute 개념을 하네스 수준에서 구현한 것으로 보임

### [Ch.07] JSONL transcript 영속화와 lastSession 기반 세션 재개
`LocalStore`는 대화를 JSONL transcript와 manifest로 디스크에 저장합니다. 압축 시에도 compaction entry(firstKeptMessageId, previousMessages)를 함께 기록해 원본 이력을 보존합니다. 메모리에는 최근 메시지 tail만 resident로 올립니다. 설정 파일은 서버별 `lastSession`(agentId, conversationId)을 기억해 /resume과 재시작 시 이어서 작업하게 합니다. 대화 fork 기능은 특정 시점에서 분기하는 데 쓰입니다.

**동작 흐름:**
- 메시지 추가 시 `LocalTranscriptPersistOptions.transcript`에 따라 append / append-compaction / rewrite / skip 중 하나로 기록
- 압축 시 compaction.summaryMessage, firstKeptMessageId, previousMessages, stats를 transcript에 남김
- 로드 시 `readLocalTranscriptTailWindow`로 tail만 resident로 올림 (DEFAULT_RESIDENT_MESSAGE_TAIL_LIMIT=100)
- `shouldPersistSessionState()`가 참이면 lastSession / sessionsByServer 저장 → 재시작 시 `getResumeDataFromBackend`로 미결 승인까지 복구
- `selectLocalMessagesForFork`로 대화를 분기

**핵심 파라미터/상수:** `RESIDENT_WINDOW_LIMIT = 24`, `DEFAULT_RESIDENT_MESSAGE_TAIL_LIMIT = 100`, `LEGACY_LOCAL_CONTEXT_WINDOW_LIMIT = 128000`, `HEADLESS_STREAM_RESUME_POLICY = { initialDelayMs: 250, maxAttempts: 20, maxDelayMs: 2000 }`, `LETTA_DISABLE_SESSION_PERSIST, LETTA_CODE_AGENT_ROLE=subagent 시 세션 영속화 비활성화`

**실제 구현 코드:**
- [local-store.ts (L152-L160)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-store.ts#L152-L160) — `RESIDENT_WINDOW_LIMIT, DEFAULT_RESIDENT_MESSAGE_TAIL_LIMIT`: resident window와 tail 제한 상수
- [local-store.ts (L238-L248)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-store.ts#L238-L248) — `LocalTranscriptPersistOptions`: append/compaction/rewrite 영속화 모드와 compaction 메타데이터
- [local-store.ts (L267-L320)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-store.ts#L267-L320) — `LocalStore`: 대화별 transcript 메타데이터, session entry 인덱스, resident tail 상태 관리
- [settings-manager.ts (L51-L64)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/settings-manager.ts#L51-L64) — `SessionRef, Settings.lastSession`: 재개용 세션 참조
- [settings-manager.ts (L183-L189)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/settings-manager.ts#L183-L189) — `shouldPersistSessionState`: 서브에이전트·읽기전용 모드에서 세션 영속화 차단
- [headless.ts (L242-L252)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/headless.ts#L242-L252) — `HEADLESS_STREAM_RESUME_POLICY`: 스트림 재개 backoff 정책과 재시도 상수

- 📌 **개발자 직접 근거:** 수집된 PR/Issue·주석에 명시적 언급 없음
- 🧠 **AI 코드 추론:** transcript(전체 이력)와 resident window(작업 컨텍스트)를 분리한 것은 디스크를 archival/recall 계층으로, 메모리를 main context로 쓰는 MemGPT식 페이징의 로컬 구현으로 해석됨 / 서버 키(local: 또는 API URL)별로 세션을 분리해, 백엔드를 전환해도 호환되지 않는 세션으로 재개되는 것을 막음
