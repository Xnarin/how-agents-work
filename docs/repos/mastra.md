---
repo_id: "mastra"
title: "Mastra"
github: "mastra-ai/mastra"
commit_sha: "f6f3123f985bee55ca8359e8ee8c6ffc8544bca2"
chapters: ["07", "02", "18", "11"]
---

# Mastra 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [mastra-ai/mastra](https://github.com/mastra-ai/mastra)
- **분석 기준 커밋:** [`f6f3123f985b`](https://github.com/mastra-ai/mastra/tree/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2)

## 핵심 아키텍처 요약
Mastra는 에이전트의 agentic loop 자체를 워크플로우(step/dowhile)로 구성하는 TypeScript 프레임워크입니다. 모델 호출(llm-execution), 도구 호출, 스코어러 실행이 모두 워크플로우 step이고, 각 step의 상태는 직렬화 가능한 스냅샷(WorkflowRunState)으로 저장소에 기록됩니다. 그래서 suspend/resume, 크래시 후 복구, time travel, 여러 프로세스에 나뉜 evented 실행을 하나의 엔진으로 지원합니다. 메모리(MessageHistory, SemanticRecall, WorkingMemory, Observational Memory)는 에이전트의 입력/출력 Processor 파이프라인에 자동으로 끼워지는 processor로 통일되어 있습니다. 관측성 계층은 AGENT_RUN, MODEL_STEP, TOOL_CALL, SCORER_RUN 등 세분화된 span으로 실행 궤적을 기록하고, 이 궤적은 평가와 데이터셋 구축에 다시 쓰입니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Workflow` | step 그래프 정의와 실행, suspend/resume, time travel, restart, run ownership(lease) 관리를 맡는 핵심 실행 엔진 | [workflow.ts](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/workflow.ts) |
| `WorkflowEventProcessor (evented engine)` | pubsub 이벤트로 step을 여러 프로세스에 분산 실행하며 resume, timeTravel, restart 인자를 이벤트 체인에 실어 전달 | [index.ts](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/evented/workflow-event-processor/index.ts) |
| `Durable Agentic Loop Builder` | 에이전트 루프를 durable 워크플로우로 만들고 스냅샷 영속화 정책(defaultShouldPersistSnapshot)과 직렬화 입력 스키마를 정의 | [durable-loop-builder.ts](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts) |
| `Durable LLM Execution Step` | 모델 호출 step. modelList 기반 폴백, step/total 타임아웃 구분, 청크 스트리밍 발행을 담당 | [llm-execution.ts](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/steps/llm-execution.ts) |
| `Durable Serializable Types` | 프로세스 경계를 넘을 수 있도록 메모리 설정, 모델 설정, 스코어러, 클라이언트 도구를 JSON-safe 형태로 정의 | [types.ts](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts) |
| `@mastra/memory Memory` | 스레드/리소스 메모리, 시맨틱 리콜, Working Memory 도구, Observational Memory, 스레드 브랜칭을 구현 | [index.ts](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/index.ts) |
| `Tracing SpanType` | 에이전트, 모델, 도구, 워크플로우, 메모리, 스코어러 실행을 구분하는 span 분류 체계 | [tracing.ts](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/observability/types/tracing.ts) |

## 추출된 핵심 메커니즘

### [Ch.07] 에이전트 루프를 durable 워크플로우 스냅샷으로 영속화해 크래시 후 복구
DurableAgent는 agentic loop를 워크플로우로 실행하고, 매 step의 상태를 직렬화 가능한 스냅샷으로 저장합니다. 기본 정책은 'pending | paused | suspended | running' 상태를 모두 저장하며, 그 덕분에 프로세스 재시작 후 고아 RUNNING 런을 recoverActiveRuns로 되살릴 수 있습니다. 재개된 런이 시작 당시와 같은 조건으로 이어지도록 모델 폴백 목록(modelList), 타임아웃 예산, 에이전트 버전 ID도 함께 저장합니다.

**동작 흐름:**
- DurableAgent.createWorkflow → shouldPersistSnapshot 정책 주입 (사용자 지정값 또는 recovery-aware 기본값)
- durableAgenticInputSchema에 messageListState, modelConfig, modelList, scorers, agentVersionId, requestContextEntries를 JSON-safe 형태로 저장
- 각 step 실행 → defaultShouldPersistSnapshot가 running 상태도 저장 → 크래시 발생 시 저장소에 running 런이 남음
- 재시작 → recoverActiveRuns가 고아 RUNNING 런을 찾아 재개 → agentVersionId로 시작 당시 버전에 고정
- llm-execution step이 modelList의 maxRetries와 enabled를 따라 폴백 → step 타임아웃은 다음 모델로 폴백하고, total 타임아웃은 resolveTotalTimeoutAbort로 런 실패 처리

**핵심 파라미터/상수:** `defaultShouldPersistSnapshot: workflowStatus in pending/paused/suspended/running`, `recovery.durableAgents: 'auto'`, `SerializableModelListEntry { id, config, maxRetries, enabled }`, `SerializableModelSettings.timeout { stepMs, totalMs, firstChunkMs }`, `WORKFLOW_RUN_LEASE_TTL_MS (run ownership lease)`, `agentVersionId (#22128)`

**실제 구현 코드:**
- [durable-loop-builder.ts (L157-L179)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L157-L179) — `defaultShouldPersistSnapshot`: running 상태까지 저장해 부팅 시 고아 런 복구를 지원하는 영속화 정책
- [durable-loop-builder.ts (L185-L214)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L185-L214) — `durableAgenticInputSchema`: 재개에 필요한 messageListState, modelList, scorers, agentVersionId 등을 담는 직렬화 입력 스키마
- [types.ts (L205-L231)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L205-L231) — `SerializableModelSettings`: headers는 제외하고 timeout 예산은 저장해 cold resume 때 다시 적용
- [types.ts (L117-L129)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L117-L129) — `SerializableModelListEntry`: 모델 폴백 목록 항목: 다음 모델로 넘어가기 전 maxRetries, enabled 여부
- [llm-execution.ts (L132-L147)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/steps/llm-execution.ts#L132-L147) — `resolveTotalTimeoutAbort`: total 타임아웃은 재시도나 폴백 없이 런 실패로, step 타임아웃은 다음 모델 폴백으로 구분
- [workflow.ts (L104-L112)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/workflow.ts#L104-L112) — `claimWorkflowRunOwnership / WORKFLOW_RUN_LEASE_TTL_MS`: 런 소유권 lease와 fencing으로 여러 프로세스의 중복 실행을 방지

- 📌 **개발자 직접 근거:** durable-loop-builder.ts 주석: 영속 스냅샷은 suspend 후 resumeStream()과, 프로세스 재시작 후 고아 RUNNING 런의 부팅 시 복구를 모두 지원하며, 후자는 루프 실행 중 행이 실제로 running으로 기록되어야 한다(issue #19056) / durable-loop-builder.ts 주석: persistStepUpdate가 suspended/paused 스냅샷을 이후의 running 업데이트로 덮어쓰지 않도록 막기 때문에 running에 true를 반환해도 안전하다 / types.ts 주석: headers는 의도적으로 제외하고 in-process RunRegistryEntry에 저장해 durable storage에 도달하지 않게 한다 / llm-execution.ts 주석: total 타임아웃은 clean abort가 아니라 런 실패로 드러나야 하고 재시도나 폴백 대상이 아니며, step 예산은 다음 모델로 폴백한다
- 🧠 **AI 코드 추론:** 에이전트 루프를 별도 런타임으로 만들지 않고 워크플로우 엔진에 올려서 영속화, 재개, 분산 실행 기능을 한 곳에서 재사용하는 설계로 보입니다 / 직렬화할 수 없는 요소(processor 인스턴스, 클로저)는 hasErrorProcessors, toolsetToolNames 같은 플래그나 이름으로만 저장합니다. 재구성이 불가능할 때 조용히 누락되는 대신 명시적으로 실패하도록 한 트레이드오프입니다

### [Ch.07] 워크플로우 time travel과 대화 스레드 브랜칭으로 특정 시점에서 분기
워크플로우 레벨에서는 createTimeTravelExecutionParams, createRestartExecutionParams로 특정 step부터 다시 실행할 수 있고, evented 엔진은 timeTravel/restart 인자를 이벤트 체인에 실어 전달합니다. 대화 레벨에서는 branchPointMessageId 기준으로 스레드를 브랜칭하거나 복제할 수 있으며, 브랜치 상태는 'pending'/'ready'로 관리됩니다.

**동작 흐름:**
- Workflow run → createTimeTravelExecutionParams로 재실행 대상 step과 컨텍스트 구성
- evented 엔진: ProcessorArgs.timeTravel, restart, resumeSteps를 re-publish되는 step 이벤트에 포함
- 대화 분기: BranchThreadInput { threadId, branchPointMessageId } → 새 스레드에 PublicThreadBranchMetadata 기록
- 내부 메타데이터 state가 'pending'에서 'ready'로 바뀌어야 사용 가능 → listThreadBranches 또는 ThreadBranchHistoryOutput으로 계보 조회
- agent-controller의 raw storage fallback은 브랜치 계보가 있는 행을 BRANCHING_UNSUPPORTED로 거부

**핵심 파라미터/상수:** `BranchThreadInput.branchPointMessageId`, `InternalThreadBranchMetadata.state: 'pending' | 'ready'`, `ThreadCloneMetadata { sourceThreadId, clonedAt, lastMessageId }`, `MASTRA_THREAD_BRANCH_METADATA_KEY`

**실제 구현 코드:**
- [workflow.ts (L171-L177)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/workflow.ts#L171-L177) — `createTimeTravelExecutionParams / createRestartExecutionParams`: time travel 및 restart 실행 파라미터 생성 유틸
- [index.ts (L111-L159)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/evented/workflow-event-processor/index.ts#L111-L159) — `ProcessorArgs`: timeTravel, restart, resumeSteps, resumeData를 이벤트 체인에 전달하는 인자 구조
- [types.ts (L241-L285)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/storage/types.ts#L241-L285) — `BranchThreadInput / InternalThreadBranchMetadata`: 메시지 시점 기준 스레드 브랜칭과 pending/ready 상태
- [types.ts (L287-L313)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/storage/types.ts#L287-L313) — `ThreadCloneMetadata / StorageCloneThreadInput`: 스레드 복제와 출처 메타데이터
- [agent-controller.ts (L118-L160)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent-controller/agent-controller.ts#L118-L160) — `assertRawControllerThreadAvailable`: 브랜치 계보가 있는 스레드를 raw storage fallback에서 거부

- 📌 **개발자 직접 근거:** agent-controller.ts 주석: 공유 히스토리 브랜칭에 참여하는 행을 거부하며, 행 하나 읽기와 인덱스된 ready-child 쿼리 하나만 쓰고 thread-table 스캔은 하지 않는다
- 🧠 **AI 코드 추론:** 브랜치를 메시지 복사가 아니라 부모 스레드와 분기점 메시지에 대한 참조(lineage)로 표현해 저장 비용을 줄이려는 의도로 보입니다 / pending/ready 2단계 상태는 브랜치 생성 도중 크래시가 나도 반쯤 만들어진 브랜치가 노출되지 않게 하려는 장치로 추론됩니다

### [Ch.02] 메모리를 Processor 파이프라인으로 통합하고 Working Memory와 Observational Memory를 계층화
Memory 설정(lastMessages, semanticRecall, workingMemory)에 따라 MessageHistory, SemanticRecall, WorkingMemory processor가 에이전트 파이프라인에 자동으로 추가됩니다. Working Memory는 createWorkingMemoryTool과 deepMergeWorkingMemory로 에이전트가 직접 갱신하는 구조화 상태이고, Observational Memory는 Observer/Reflector가 컨텍스트 임계값을 넘은 메시지를 관찰과 요약으로 압축합니다.

**동작 흐름:**
- new Memory({ lastMessages, semanticRecall, workingMemory }) → 해당 processor를 inputProcessors에 자동 추가
- Working Memory: 에이전트가 working memory 도구 호출 → parseWorkingMemoryJson → deepMergeWorkingMemory로 기존 상태에 병합
- Observational Memory: 메시지 토큰이 임계값을 넘으면 Observer가 관찰 생성 → 관찰이 임계값을 넘으면 Reflector가 압축
- 관찰 사이클 중 resolveThreadTitleUpdate로 스레드 제목 갱신 (titlePinned면 갱신 안 함)
- 모델에는 관찰 결과와 아직 관찰되지 않은 메시지만 전달 → recall 도구로 원문 조회

**핵심 파라미터/상수:** `lastMessages: 10 (PR #9254 예시)`, `Observer 임계값: 컨텍스트 윈도우의 15% (200k 기준 30,000 토큰)`, `Reflector 임계값: 컨텍스트 윈도우의 20% (200k 기준 40,000 토큰)`, `resolveThreadTitleUpdate: candidate.length < 3이면 갱신하지 않음`, `WORKING_MEMORY_STATE_PROCESSOR_ID`

**실제 구현 코드:**
- [index.ts (L112-L128)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/index.ts#L112-L128) — `ObservationalMemory / WorkingMemoryExtractor / createWorkingMemoryTool / deepMergeWorkingMemory`: Observational Memory, Working Memory 추출기와 도구, deep merge 유틸 import
- [index.ts (L132-L148)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/index.ts#L132-L148) — `Extractor / WorkingMemoryExtractor / ModelByInputTokens`: 관찰 기반 추출기와 입력 토큰에 따른 모델 선택을 공개 API로 노출
- [index.ts (L1-L6)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/processors/working-memory-state/index.ts#L1-L6) — `WorkingMemoryStateProcessor`: Working Memory 상태 processor와 캐시 키
- [thread-title.ts (L5-L19)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/processors/observational-memory/observation-strategies/thread-title.ts#L5-L19) — `resolveThreadTitleUpdate`: OM 사이클의 제목 갱신 규칙: 사용자 고정(titlePinned) 우선
- [types.ts (L156-L176)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L156-L176) — `SerializableDurableState`: memoryConfig, threadId, resourceId, observationalMemory, fixedMemory를 durable 상태로 보존

- 📌 **개발자 직접 근거:** PR #9254: 메모리 기능이 다른 에이전트 processor와 같은 방식으로 동작하도록 processor로 마이그레이션 / PR #33141: 임계값 기본값은 관찰 전 메시지 15%, 반영 전 관찰 20%로, 200,000 토큰 윈도우에서 Mastra Code의 30,000/40,000 토큰에 해당 / thread-title.ts 주석: 사용자가 session.thread.rename()으로 고정한 제목(titlePinned)은 OM 사이클이 바꾸지 않는다
- 🧠 **AI 코드 추론:** Letta식 자기편집 메모리와 Mem0식 외부 추출 사이의 절충으로 보입니다. Working Memory는 에이전트가 도구로 직접 갱신하고, Observational Memory는 별도 모델이 배경에서 압축합니다 / 임계값을 절대 토큰이 아니라 모델 컨텍스트 윈도우 비율로 둔 것은 모델 교체 시에도 망각 시점이 비례 조정되도록 하려는 설계로 추론됩니다

### [Ch.18] 인덱스가 붙은 런 로그 스트림과 워커 직접 발행으로 재접속 및 서버 장애 복구
모든 스트림 업데이트는 런 로그 위치인 index를 달고 나가며, 클라이언트는 마지막으로 받은 index + 1을 offset으로 넘겨 중복 없이 재접속합니다. evented 엔진에서는 step을 실행한 서버가 자기 출력을 thread stream에 직접 쓰므로, 런을 시작한 서버가 죽어도 세션이 출력과 종료 이벤트를 받습니다.

**동작 흐름:**
- llm-execution step이 모델 청크 수신 → processAndEmitChunk → emitChunkEvent로 AGENT_STREAM_TOPIC에 발행
- 각 업데이트에 런 로그 index 부여 (iteration-complete, ownership marker 등 클라이언트에 가지 않는 엔트리 때문에 번호 공백이 생길 수 있음)
- 클라이언트 끊김 → observe({ runId, offset: lastIndex + 1 })로 재개
- evented 런: 워커가 thread stream에 먼저 쓰고 run stream에 씀 → 런 종료를 처리한 서버가 run-completed 발행

**핵심 파라미터/상수:** `offset = 마지막 index + 1`, `AGENT_STREAM_TOPIC`, `synthesized abort 업데이트는 index 없음`, `call-time outputProcessors가 있으면 relay 방식 유지 (COR-1705)`

**실제 구현 코드:**
- [durable-loop-builder.ts (L31-L55)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L31-L55) — `AGENT_STREAM_TOPIC / withExecutionStreamProducer / emitChunkEvent`: durable 루프의 스트림 토픽, 실행 fence, 청크 및 finish 이벤트 발행
- [llm-execution.ts (L97-L114)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/steps/llm-execution.ts#L97-L114) — `ensureRemoteAbortListener / publishStepStartChunk / emitChunkEvent`: 원격 abort 수신과 step 시작 및 청크 이벤트 발행
- [index.ts (L217-L226)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/evented/workflow-event-processor/index.ts#L217-L226) — `isResumedRunningRecord`: resumedAt으로 재개된 running 레코드를 판별 (resumePayload는 직렬화 중 사라질 수 있음)

- 📌 **개발자 직접 근거:** PR #29520: 받은 업데이트 수로 재개하면 너무 이른 지점에 붙어 업데이트가 반복되고, 그 어긋남이 완료된 step마다 하나씩 커진다 / PR #32454: 서버가 죽었는지 아무도 알아챌 필요가 없게 만든다 (before: worker → run stream → starting server relay → thread stream, after: worker → thread stream, then run stream)
- 🧠 **AI 코드 추론:** 클라이언트 쪽 카운팅 대신 서버가 정한 로그 위치를 커서로 쓰는 append-only 로그 모델이라 exactly-once에 가까운 재개를 얻습니다 / relay를 없애는 대신 call-time processor처럼 특정 서버에만 있는 상태가 있으면 예외 경로를 남기는, 일관성과 가용성 사이의 트레이드오프로 보입니다

### [Ch.11] 샘플링 스코어러와 세분화된 span 궤적을 데이터셋 실험으로 연결
에이전트에는 스코어러를 sampling(none 또는 ratio)과 filter 조건으로 붙일 수 있습니다. durable 런에서는 스코어러 이름만 직렬화해 실행 시점에 Mastra에서 다시 찾습니다. SpanType은 MODEL_STEP, TOOL_CALL, MCP_TOOL_CALL, SCORER_RUN, SCORER_STEP 등으로 궤적을 세분화하고, 운영 트레이스를 데이터셋에 넣어 버전 비교 실험을 돌릴 수 있습니다.

**동작 흐름:**
- Agent scorers 설정 → SerializableScorerEntry { scorerName, sampling, filter }로 durable 입력에 저장
- 런 종료 → executeDurableAgentScorers가 sampling 비율과 filter 조건으로 채점 여부 결정 → SCORER_RUN/SCORER_STEP span 기록 (judgeModel, prompt)
- Traces 탭에서 운영 트레이스 선택 → 데이터셋에 추가 (requestContext 포함)
- Playground에서 에이전트 버전이나 설정 변경 → 데이터셋 실험 실행으로 회귀 비교

**핵심 파라미터/상수:** `SerializableScoringSamplingConfig: { type: 'none' } | { type: 'ratio', rate }`, `SerializableScorerEntry.filter: ScoringFilter (JSON-safe predicate)`, `SpanType.SCORER_RUN / SCORER_STEP / CLASSIFIER_EVALUATION`, `ScorerStepAttributes.judgeModel`, `returnScorerData`

**실제 구현 코드:**
- [types.ts (L131-L151)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L131-L151) — `SerializableScoringSamplingConfig / SerializableScorerEntry`: 스코어러 샘플링과 filter를 직렬화하고, 실행 시 이름으로 다시 찾음
- [tracing.ts (L44-L136)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/observability/types/tracing.ts#L44-L136) — `SpanType`: 모델, 도구, MCP, 워크플로우, 메모리, 스코어러 궤적을 구분하는 span 분류
- [tracing.ts (L216-L253)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/observability/types/tracing.ts#L216-L253) — `ScorerRunAttributes / ScorerStepAttributes`: 스코어러 대상 범위, 정의 출처, judgeModel 기록
- [durable-loop-builder.ts (L66-L92)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L66-L92) — `executeDurableAgentScorers`: durable 루프 공유 유틸 가운데 스코어러 실행 함수 import

- 📌 **개발자 직접 근거:** PR #13938: 운영 트레이스로 평가 데이터셋을 빠르게 만들기 위해 체크박스 선택과 일괄 'Add to dataset' 기능을 제공 / types.ts 주석: filter는 JSON-safe predicate라 직렬화 왕복 후에도 그대로 유지된다
- 🧠 **AI 코드 추론:** 스코어러를 런 루프 안의 step으로 실행하고 span으로 남겨, 평가 결과가 같은 trace에 붙어 궤적과 점수를 함께 분석할 수 있게 한 설계로 보입니다 / sampling과 filter를 직렬화 설정으로 둔 것은 online 평가 비용을 운영 중에 통제하려는 의도로 추론됩니다
