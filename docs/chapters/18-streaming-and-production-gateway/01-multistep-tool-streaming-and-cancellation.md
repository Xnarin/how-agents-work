---
chapter: "18"
chapter_title: "Streaming UX & Production Gateway"
problem_id: "18-01"
title: "멀티스텝 도구 호출·추론 토큰의 실시간 스트리밍 프로토콜과 중단/복구 UX"
repos: [vercel-ai, dify, mastra, gemini-cli]
tags: [streaming-protocol, tool-approval, resume-offset, abort-signal, think-tag, durable-execution]
---

# Chapter 18. Streaming UX & Production Gateway — 문제 01. 멀티스텝 도구 호출·추론 토큰의 실시간 스트리밍 프로토콜과 중단/복구 UX

> **핵심 질문:** 실시간 멀티스텝 스트리밍과 대규모 멀티 모델 트래픽을 어떻게 안정적으로 서빙하는가?

## 1. 발생 상황 (Problem Statement)

단일 LLM 호출이라면 SSE로 토큰을 흘려보내는 것만으로 충분합니다. 에이전트는 사정이 다릅니다. **추론 토큰 → 텍스트 → tool-call 인자 → 도구 실행(수 초~수 분) → 도구 결과 → 재추론**이 한 요청 안에서 여러 번 반복됩니다. 이때 아래 다섯 가지 조건이 겹치면서 장애가 생깁니다.

| 발생 조건 | 방치했을 때의 장애 |
|---|---|
| **스트림 재시도**: 프로바이더 오류로 모델 스트림을 처음부터 다시 받음 | 이전 시도에서 수집한 tool-call이 그대로 남아 **도구가 두 번 실행됨**(결제·배포·티켓 생성 같은 부수효과가 중복) |
| **사람 승인(HITL)**: 실행 전에 사용자의 확인이 필요한 도구 | 승인 상태를 클라이언트가 보낸 대화 이력에 의존하면 **승인 위조·재생 공격**이 가능 |
| **네트워크 단절과 재접속**: 모바일, 롤링 배포, 프록시 idle timeout | 클라이언트가 "받은 개수"로 재개 지점을 계산하면 **업데이트 중복 또는 누락**. 스텝이 늘어날수록 어긋남이 누적됨 |
| **분산 실행**: 스텝을 실행한 워커와 런을 시작한 서버가 다름 | 시작 서버가 죽으면 세션이 출력과 종료 이벤트를 받지 못해 **런이 수십 분간 방치**됨 |
| **사용자 취소(AbortSignal)** | 스트림만 닫히고 실행 루프는 계속 도는 **ghost execution**, 메모리 누수, unhandled rejection으로 인한 서버 크래시 |

추론 모델에는 **표현 계층의 결함**도 있습니다. 도구 호출이 `</think>` 전에 생성을 끊어버리면, 이후의 최종 답변 전체가 "생각 중" 영역으로 렌더링됩니다.

정리하면 이 문제는 "토큰을 빨리 보여주는 UX 문제"에 그치지 않습니다. **부수효과의 정확히-한-번(exactly-once) 실행, 보안, 분산 장애 복구가 한꺼번에 걸린 프로토콜 설계 문제**입니다.

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Vercel AI SDK — "청크는 즉시 흘리고, 도구는 `model-call-end`에서 큐를 소비해 실행"하는 TransformStream 파이프라인 + sequence 기반 WebSocket 전송

Vercel AI SDK는 두 계층에서 이 문제를 다룹니다. A-1은 **서버 측 스트림 파이프라인**, A-2는 **클라이언트–서버 전송 프로토콜**입니다.

#### A-1. `executeToolsFromStream` 파이프라인

- **동작 흐름:**
  `청크 수신 → controller.enqueue(chunk)로 즉시 전달 → 재시도 경계 파트면 toolCallsToExecute.length = 0 → tool-call이면 resolveToolApproval 분기 → model-call-end에서 isToolExecutionAllowedFinishReason 확인 → toolCallsToExecute.splice(0)로 큐 소비 → mapWithConcurrency로 executeToolCall → tool-execution-end(toolExecutionMs)와 결과 방출`

- **핵심 구현 디테일:**
  1. **전달 우선 원칙.** 모든 청크를 먼저 `enqueue`합니다. 그래서 텍스트·추론 토큰의 스트리밍이 도구 처리 로직 때문에 지연되지 않습니다.
  2. **재시도 경계의 일급화.** `streamText`는 재시도할 때 `createStreamRetryAttemptBoundaryPart`로 "시도 경계" 파트를 스트림에 끼웁니다. 파이프라인은 `isStreamRetryAttemptBoundaryPart(chunk)`가 참이면 `toolCallsToExecute.length = 0`으로 이전 시도의 호출을 버립니다. 재시도된 스트림이 같은 tool-call을 다시 내보내더라도 실행은 한 번만 일어납니다.
  3. **승인 4분기.** `resolveToolApproval`의 결과에 따라 처리가 갈립니다.
     - `'not-applicable'`: approvalId를 **소비하지 않고** 큐에 추가합니다.
     - `'user-approval'`: `maybeSignApproval`이 HMAC 서명을 붙인 `tool-approval-request`를 내보내고, 실행은 보류합니다.
     - `'denied'`: 자동 request/response 쌍과 `tool-output-denied`를 내보내며, **서명은 붙이지 않습니다**.
     - `'approved'`: 자동 승인 쌍을 내보낸 뒤 큐에 추가합니다.
  4. **실행 게이트.** 실제 실행은 `model-call-end` 시점에 finishReason이 허용될 때만 일어납니다. 이때 `splice(0)`로 큐를 비우기 때문에, 다른 finish 이벤트가 와도 같은 호출이 다시 실행되지 않습니다.
  5. **동시성.** `toolCallConcurrency`의 기본값은 무제한이고, 1로 두면 순차 실행입니다. 중간 결과는 `onPreliminaryToolResult`로, 예외는 error 청크로 변환해 내보냅니다.
  6. invalid tool-call과 등록되지 않은 도구(provider-executed dynamic tool 등)는 이 파이프라인이 실행하지 않고 건너뜁니다.

- **실제 구현 코드:**
  - [execute-tools-from-stream.ts (L88-L125)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L88-L125) — 즉시 전달, 재시도 경계에서 큐 초기화
  - [execute-tools-from-stream.ts (L127-L230)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L127-L230) — `resolveToolApproval` / `maybeSignApproval`
  - [execute-tools-from-stream.ts (L233-L281)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L233-L281) — `model-call-end` / `mapWithConcurrency`
  - [tool-loop-agent-settings.ts (L151-L169)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts#L151-L169) — `toolApproval` / `experimental_toolApprovalSecret`
  - [stream-text.ts (L177-L181)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.ts#L177-L181) — 재시도 경계 파트 유틸 사용

#### A-2. `WebSocketChatTransport`

- **동작 흐름:**
  `submit/regenerate → prepareSendMessagesRequest → {type:'send', requestId, messages} → 서버: start → chunk(sequence) 반복 → end | error → (단절 시) prepareReconnectToStreamRequest → {type:'resume'} → 활성 스트림 없으면 no-active → (취소 시) {type:'abort', requestId}`

- **핵심 구현 디테일:**
  - 요청 프레임은 `'send' | 'resume' | 'abort'`, 응답 프레임은 `'start' | 'chunk' | 'end' | 'error' | 'no-active'`입니다. 모두 zod `discriminatedUnion`으로 검증하며, 스키마는 `getRequestFrameSchema()` / `createResponseFrameSchemas()`가 lazily 캐시합니다.
  - chunk 프레임마다 `sequence: z.number().int().nonnegative()`가 붙습니다. `ActiveRequest`는 요청별로 `lastSequence`, `controller`, `abortListener`를 보관합니다.
  - **현재 기본 구현은 resume 시 `lastSequence`를 생략해 전체 재생을 요청합니다.** 증분 재개용 필드는 정의돼 있지만 사용하지 않는 상태입니다.
  - `createAbortError`는 `signal.reason`을 우선 사용해 취소 사유를 그대로 전파합니다. 소켓 상태는 `WEBSOCKET_OPEN_STATE = 1`로 확인합니다.

- **실제 구현 코드:**
  - [websocket-chat-transport.ts (L24-L77)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L24-L77) — 요청/응답 프레임 정의
  - [websocket-chat-transport.ts (L143-L175)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L143-L175) — 핸드셰이크 헤더 제약, prepare 훅
  - [websocket-chat-transport.ts (L185-L209)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L185-L209) — `ActiveRequest` / `createAbortError`
  - [websocket-chat-transport.ts (L215-L312)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L215-L312) — 프레임 스키마 검증과 캐싱

- **장점:**
  - 토큰 스트리밍이 도구 실행에 막히지 않습니다.
  - 재시도로 인한 이중 실행을 구조적으로 차단합니다.
  - 승인 UI를 별도 RPC 없이 같은 스트림 프로토콜로 그릴 수 있습니다.
  - provider-executed 도구(OpenAI MCP)와 로컬 도구가 같은 승인 프로토콜을 따릅니다.
  - 전송 계층은 SSE와 같은 `ChatTransport` 인터페이스라 교체가 쉽습니다.
- **단점:**
  - 도구 실행이 `model-call-end`까지 미뤄져서, 모델이 스트리밍하는 동안 도구를 미리 실행(speculative execution)할 수 없습니다.
  - `toolCallConcurrency`의 기본값이 무제한이라 외부 API 쿼터를 넘을 수 있습니다.
  - 도구 예외는 error 청크로만 전파되므로 복구 정책은 사용자 코드가 맡아야 합니다.
  - resume는 전체 재생이라 긴 응답일수록 재전송 비용이 커집니다.
- **적용하기 좋은 상황:** HITL 승인이 섞인 채팅 UI에서 토큰, 승인 요청, 도구 결과를 하나의 스트림으로 보여줘야 할 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - execute-tools-from-stream.ts L136-139 주석: 승인이 필요 없는 도구는 approval id를 소비하지 않아야 결정적 id 시퀀스에 의존하는 호출자에게 id 생성이 안정적으로 유지된다.
    - L150-152 주석: 서명이 있으면 이후 요청이 클라이언트 이력의 승인을 재생해 도구를 실행할 수 있으므로, **거부된 호출에는 서명을 붙이면 안 된다**.
    - L239 주석: 다른 finish 이벤트가 같은 호출을 재실행하지 못하도록 큐를 소비한다.
    - tool-loop-agent-settings.ts L163-168 주석: HMAC 서명은 클라이언트가 위조한 승인을 막기 위한 것이다.
    - websocket-chat-transport.ts L42 주석: 이 전송은 lastSequence를 생략해 전체 UI 메시지 재생을 요청한다.
    - L151-153 주석: 브라우저 WebSocket API는 핸드셰이크 헤더를 설정할 수 없으므로 쿠키·쿼리·서브프로토콜로 인증한다.
    - PR #11110: OpenAI 내장 MCP 도구의 사람 승인을 기존 도구 정의에 통합했다.
  - 🧠 **AI 코드 추론:**
    - L245-247 주석은 "실행을 await하지 않는다"고 하지만 실제 코드는 `await executeToolCall`을 씁니다. 실행 시점을 `model-call-end`로 옮기면서 주석만 남은 흔적으로 보입니다. 이 점에서 "스트리밍 중 병렬 실행"에서 "스트림 종료 후 일괄 실행"으로 정책을 바꿨을 가능성이 있습니다.
    - 재시도 경계를 스트림 파트 타입으로 승격한 것은 **스트림 재시도(멱등)와 도구 부수효과(비멱등)를 분리**하려는 설계입니다. 실행 시점을 `model-call-end`로 미룬 것도 같은 목적으로 보입니다. 재시도될 수 있는 스트림 도중에 부수효과를 일으키지 않으려는 것입니다.
    - `sequence`를 정의만 해두고 전체 재생을 쓰는 것은 증분 재개로 확장할 여지를 남긴 단계적 설계로 보입니다. requestId로 다중화해서 소켓 하나로 여러 요청을 처리할 수 있습니다.

---

### 해결 방식 B. Dify — 백엔드 도구 스트림을 `run_id:tool_call_id` 불변 스냅샷으로 투영하고, `<think>` 태그를 스트림 단위로 보정

Dify는 전송 프로토콜보다 **"에이전트 백엔드가 내보낸 원시 이벤트를 UI용으로 어떻게 정규화할 것인가"**에 집중합니다. Agent v2(`DifyAgentNode`)는 백엔드 스트림 이벤트를 `StreamChunkEvent`, agent_log, 도구 활동 스냅샷으로 투영합니다.

- **동작 흐름:**
  `백엔드 이벤트 → _ToolStreamPart(allowlist 필드만) 파싱 → _ToolCallState 상태 전이(STARTED/RUNNING/SUCCEEDED/FAILED/CANCELLED/NOT_EXECUTED), 종료 시 stop_clock으로 elapsed_time 기록 → live 표시는 _bounded_text/_clip, 영속화는 _PersistenceSanitizer.value + _redact_text → _fit_text 이진 탐색으로 history 바이트 예산 맞춤 → 텍스트는 ThinkStreamState.feed_text로 <think> 보정, 도구 호출 중단·스트림 종료 시 close_if_open`

- **핵심 구현 디테일:**
  - **ID 설계.** `WorkflowAgentToolActivity`의 id는 `<run_id>:<tool_call_id>`입니다. 병렬로 실행된 동명 호출(예: `shell_run` 두 개)이나 재시도 시도가 UI에서 하나로 합쳐지지 않습니다.
  - **live와 영속의 이중 경로.**
    - 실시간 표시는 `_TOOL_FIELD_LIMIT = 16 * 1024`(16KB)로 자릅니다.
    - 영속화할 때는 `_PersistenceSanitizer`가 비밀 키와 Bearer 토큰을 마스킹하고, 중첩 깊이가 16 이상이면 `'[truncated]'`로 절단합니다.
  - **`_fit_text`.** JSON 바이트 예산 안에 들어가는 최장 접두사를 이진 탐색으로 찾습니다. 문자열 길이가 아니라 직렬화된 바이트 기준이라 이스케이프로 늘어나는 길이까지 반영됩니다.
  - **미완료 도구 처리.** 결과 없이 끝난 호출에는 `_UNFINISHED_TOOL_ERROR = 'Tool call did not return a result.'`가 채워집니다. `_EARLY_TOOL_NAMES`(shell_run/shell_wait/shell_input/shell_interrupt)는 별도로 취급됩니다.
  - **think 태그 보정.** `ThinkStreamState`가 청크 경계를 넘나드는 `<think>` 열림/닫힘 상태를 추적합니다. 도구 호출로 생성이 끊기면 `close_if_open`으로 태그를 강제로 닫습니다.

- **실제 구현 코드:**
  - [tool_activity.py (L108-L125)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L108-L125) — `WorkflowAgentToolActivity`
  - [tool_activity.py (L228-L269)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L228-L269) — `_PersistenceSanitizer`
  - [tool_activity.py (L307-L316)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L307-L316) — `_fit_text`
  - [think_tags.py (L1-L65)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent/think_tags.py#L1-L65) — `ThinkStreamState`

- **장점:**
  - 병렬 호출과 재시도가 UI에서 각각 독립 항목으로 보입니다.
  - 실시간성(live)과 보안(영속 마스킹)을 경로별로 따로 최적화합니다.
  - 모델별 출력 결함을 프로토콜 계층에서 흡수합니다.
- **단점:**
  - 정규식 기반 마스킹은 비표준 형식의 비밀값을 놓칠 수 있습니다.
  - 투영이 순수 인메모리라 프로세스가 크래시하면 진행 중인 활동 상태가 사라집니다.
  - 16KB 절단으로 디버깅 정보가 손실될 수 있습니다.
- **적용하기 좋은 상황:** 노코드/로우코드 플랫폼처럼 여러 추론 모델과 도구 백엔드를 붙이면서, 실행 기록을 감사 로그로 안전하게 남겨야 할 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - tool_activity.py L111-112 docstring: id를 `<backend run_id>:<tool_call_id>`로 둬서 병렬 동명 호출과 재시도 시도가 하나로 합쳐지지 않게 한다.
    - L3-4: 순수 인메모리이며 상태를 영속하지 않고 allowlist 도구 필드만 읽는다.
    - think_tags.py L3-6: 도구 호출이 `</think>` 전에 생성을 중단해 최종 답변이 thinking으로 렌더링되는 문제가 있었고, 주석에 issue #41558이 링크돼 있다.
    - 수집된 PR 데이터에는 이 메커니즘의 도입 논의가 명시적으로 없습니다.
  - 🧠 **AI 코드 추론:**
    - 투영 계층을 순수 함수형·불변 스냅샷으로 둔 것은 **실시간 이벤트 렌더링과 이력 재구성에 같은 로직을 재사용**하려는 의도로 보입니다.
    - allowlist 파싱(`_ToolStreamPart`)은 백엔드가 새 필드를 추가해도 UI와 저장소로 새어 나가지 않게 하는 방어선입니다.
    - think 보정은 프론트엔드가 아니라 서버에서 해야 SSE 소비자 모두(웹 UI, API 클라이언트)가 같은 결과를 얻는다는 판단으로 보입니다.

---

### 해결 방식 C. Mastra — append-only 런 로그 index를 재개 커서로 쓰고, 워커가 thread stream에 직접 발행

Mastra는 agentic loop 자체를 워크플로우(step/dowhile)로 구성하고, step 상태를 직렬화 가능한 스냅샷으로 저장합니다. 스트리밍도 이 **내구성 있는(durable) 런 로그** 위에 얹혀 있습니다.

- **동작 흐름:**
  `llm-execution step이 모델 청크 수신 → processAndEmitChunk → emitChunkEvent로 AGENT_STREAM_TOPIC에 발행 → 각 업데이트에 런 로그 index 부여 → 클라이언트 단절 → observe({ runId, offset: lastIndex + 1 })로 재개 → (evented 런) 워커가 thread stream에 먼저 쓰고 run stream에 씀 → 런 종료를 처리한 서버가 run-completed 발행`

- **핵심 구현 디테일:**
  - **offset 의미론.** offset은 "받은 업데이트 개수"가 아니라 **런 로그 위치**입니다. iteration-complete, ownership marker처럼 클라이언트에 가지 않는 엔트리 때문에 index에 공백이 생길 수 있습니다. 그래서 클라이언트는 개수를 세지 말고 **서버가 붙여준 index + 1**을 써야 합니다.
  - **원격 abort.** `ensureRemoteAbortListener`가 다른 프로세스에서 온 abort를 받아 llm-execution step을 멈춥니다. 다만 synthesized abort 업데이트에는 index가 없습니다.
  - **직접 발행.** evented 엔진에서는 step을 실행한 서버가 자기 출력을 thread stream에 직접 씁니다. 시작 서버의 생존 여부와 관계없이 출력이 전달됩니다. 예외적으로 call-time `outputProcessors`가 있는 런은 기존 relay 방식을 유지합니다(COR-1705).
  - **재개 판별.** `isResumedRunningRecord`는 `resumedAt`으로 재개된 running 레코드를 판별합니다. `resumePayload`는 직렬화 중 사라질 수 있어서 판별 기준으로 쓰지 않습니다.

- **실제 구현 코드:**
  - [durable-loop-builder.ts (L31-L55)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L31-L55) — `AGENT_STREAM_TOPIC` / `withExecutionStreamProducer` / `emitChunkEvent`
  - [llm-execution.ts (L97-L114)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/steps/llm-execution.ts#L97-L114) — `ensureRemoteAbortListener` / `publishStepStartChunk`
  - [workflow-event-processor/index.ts (L217-L226)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/evented/workflow-event-processor/index.ts#L217-L226) — `isResumedRunningRecord`

- **장점:**
  - 스텝이 많은 도구 루프에서도 재접속 시 중복이나 누락이 없습니다.
  - 시작 서버의 장애를 감지하지 않아도 출력이 계속 전달됩니다.
  - 롤링 배포 중에도 세션이 유지됩니다.
- **단점:**
  - abort와 finish 사이에 재접속하면 abort를 다시 받습니다.
  - call-time outputProcessors나 process-local pubsub를 쓰는 런은 여전히 relay 방식에 머뭅니다.
  - 런 로그 저장소와 pubsub 인프라가 필요해 운영 복잡도가 높습니다.
- **적용하기 좋은 상황:** 모바일·불안정 네트워크 클라이언트, 수십 분짜리 장시간 에이전트 런, 여러 워커 노드에 분산 실행되는 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #29520: 받은 업데이트 수로 재개하면 너무 이른 지점에 붙어 업데이트가 반복되고, 그 어긋남이 완료된 step마다 하나씩 커진다. 3-step 루프에서 28개 절단 지점 중 16개에서 재현됐다.
    - PR #32454: "서버가 죽었는지 아무도 알아챌 필요가 없게 만든다." 경로가 before `worker → run stream → starting server relay → thread stream`에서 after `worker → thread stream, then run stream`으로 바뀌었다. 배경은 beta에서 런이 35분, 73분 동안 방치된 사례다.
  - 🧠 **AI 코드 추론:**
    - 클라이언트 측 카운팅 대신 **서버가 정한 append-only 로그 위치를 커서로 쓰는 모델**이라, Kafka consumer offset과 같은 방식으로 exactly-once에 가까운 재개를 얻습니다.
    - relay를 없애면서도 call-time processor처럼 특정 서버 메모리에만 있는 상태가 있으면 예외 경로를 남겼습니다. **가용성(직접 발행)과 일관성(processor 적용 보장)** 사이에서 일관성 쪽을 보수적으로 지킨 선택으로 보입니다.

---

### 해결 방식 D. Google Gemini CLI — 취소/단절 상태 분리와 "복구 가능한 스트림 오류" 분류 (부분 적용)

> ⚠️ Gemini CLI의 수집 데이터는 주로 Chapter 05(재시도)와 16(MCP)에 맞춰져 있습니다. 18-01과 직접 맞닿는 근거는 **PR #28316(취소 처리)**과 **`RECOVERABLE_STREAM_ERRORS`** 두 가지뿐입니다. 이 절은 그 범위 안에서만 분석합니다.

- **동작 흐름:**
  `(취소) taskId별 Set<AbortController>로 동시 실행 루프 추적 → 취소 시 전부 abort → setup 단계 try...finally로 정리 보장 → 사용자 명시 취소는 canceled, 소켓 끊김 abort는 재개 가능한 input-required로 전이`
  `(스트림 오류) 서브에이전트 루프에서 모델 출력 이상이 RECOVERABLE_STREAM_ERRORS에 속하면 인프라 재시도와 별도 경로로 복구, GRACE_PERIOD_MS(1분) 유예`

- **핵심 구현 디테일:**
  - `RECOVERABLE_STREAM_ERRORS` = `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, `THINKING_ONLY_RESPONSE`, `NO_RESPONSE_TEXT`, `NO_FINISH_REASON`, `MAX_TOKENS_EXCEEDED`. 이 중 `THINKING_ONLY_RESPONSE`는 Dify의 think 태그 문제와 같은 계열의 모델 결함을 **오류 유형으로 분류**한 것입니다.
  - 인프라 오류 쪽은 `isRetryableError`가 판정합니다. 400은 제외하고 429/499/5xx만 재시도하며, `DEFAULT_MAX_ATTEMPTS = 10`, 백오프는 5초에서 30초까지입니다.
  - **취소의 의미론적 분리.** "사용자가 원해서 멈춘 것(canceled)"과 "네트워크가 끊겨서 멈춘 것(input-required, 재개 가능)"을 다른 상태로 둡니다.

- **실제 구현 코드:**
  - [local-executor.ts (L118-L127)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L118-L127) — `GRACE_PERIOD_MS` / `RECOVERABLE_STREAM_ERRORS`
  - [retry.ts (L191-L235)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/utils/retry.ts#L191-L235) — `isRetryableError`
  - (PR #28316의 a2a-server 취소 코드는 입력에 라인 정보가 없어 링크를 생략합니다)

- **장점:**
  - ghost execution과 unhandled rejection을 `Set<AbortController>`와 `try...finally`로 구조적으로 막습니다.
  - 취소 사유에 따라 재개 가능 여부를 다르게 표시합니다.
  - 모델 출력 결함과 인프라 오류를 섞지 않습니다.
- **단점:**
  - 수정 범위가 a2a-server 경로에 한정됩니다.
  - 스트림 재개 offset 같은 전송 프로토콜 수준의 복구는 이 데이터에서 확인되지 않습니다.
- **적용하기 좋은 상황:** CLI·에이전트 서버처럼 한 task에 여러 실행 루프(서브에이전트 등)가 동시에 붙는 구조에서 취소 정리를 보장해야 할 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #28316: 취소해도 실행 스트림이 끝나지 않는 'ghost execution', 경쟁 조건, 메모리 누수, 서버를 죽이는 unhandled rejection이 있었다. 해결책으로 taskId별 `Set<AbortController>`와 try...finally를 도입했고, canceled와 input-required를 구분하는 상태 전이를 명시했다.
    - retry.ts L219 주석: 400은 명시적으로 재시도하지 않는다.
  - 🧠 **AI 코드 추론:**
    - 컨트롤러를 단일 값이 아니라 `Set`으로 둔 것은 하나의 task에 실행 루프가 동시에 여러 개 생길 수 있다는 사실(재시도, 재연결 중 중복 실행 등)을 인정한 설계입니다.
    - 모델 출력 이상을 별도 집합으로 다룬 것은, 이런 오류에는 동일 요청 재전송보다 교정 프롬프트가 효과적이기 때문으로 보입니다.

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Mastra: "재개 커서는 누가 정하는가" → "누가 발행하는가"

```mermaid
flowchart LR
  A["PR #29520 문제: 클라이언트가 받은 개수로 offset 계산"] --> B["비전달 로그 엔트리로 step마다 1씩 어긋남, 28개 중 16개 지점 재현"]
  B --> C["결정: 모든 업데이트에 index 동봉, 재개는 index + 1, offset 의미는 유지"]
  C --> D["PR #32454 문제: 시작 서버만 relay, 서버 소멸 시 35분과 73분 방치"]
  D --> E["결정: step 실행 서버가 thread stream에 직접 발행"]
  E --> F["남은 한계: index 없는 abort 중복, call-time outputProcessors 런은 relay 유지"]
```

- [PR #29520](https://github.com/mastra-ai/mastra/pull/29520) — fix: index observe chunks for resume (COR-1506)
  - 📌 **개발자 직접 근거:** 어긋남은 완료된 step마다 하나씩 커진다. 해결책은 offset의 의미를 바꾸지 않고 index를 실어 보내는 것이었다. 남은 한계로, index가 없는 abort는 재개 지점을 움직이지 않으므로 abort와 finish 사이에 재접속하면 abort가 중복 전달된다.
  - 🧠 **AI 코드 추론:** offset 의미를 바꾸는 대신 index를 추가한 것은 **기존 클라이언트와의 하위 호환**을 지키는 선택입니다. 멀티스텝에서만 드러나는 버그라 단일 턴 테스트로는 잡히지 않았을 것입니다. "절단 지점 전수 테스트"가 이 문제를 찾아낸 검증 방법론이라는 점도 눈여겨볼 만합니다.
- [PR #32454](https://github.com/mastra-ai/mastra/pull/32454) — let every server that runs an evented agent step write its output to the thread stream
  - 📌 **개발자 직접 근거:** 목표는 "서버가 죽었는지 아무도 알아챌 필요가 없게" 만드는 것이었다. default durable 엔진, process-local pubsub, 자체 pubsub 에이전트, call-time outputProcessors 런은 relay를 유지한다. PR 라벨은 `status:changes-requested`로, 아직 확정되지 않은 상태다.
  - 🧠 **AI 코드 추론:** 장애 감지(heartbeat + failover) 대신 **장애 감지가 필요 없는 토폴로지**를 고른 것은, 분산 시스템에서 failure detector의 오탐과 미탐을 아예 피하려는 설계입니다.

### 3-2. Vercel AI SDK: 병렬 도구 호출에서 승인 프로토콜까지

```mermaid
flowchart LR
  A["PR #734: OpenAI tool_calls로 한 응답에 병렬 호출 등장"] --> B["Svelte 우선 병렬 tool_calls 지원"]
  B --> C["PR #11110: OpenAI MCP 도구 승인이 SDK 승인 흐름과 단절"]
  C --> D["결정: mcp_approval_request 파싱, mcp_approval_response 반환"]
  D --> E["남은 한계: 타 프로바이더 경고 시스템은 후속 PR"]
```

- [PR #734](https://github.com/vercel/ai/pull/734) — Tool Calling and Parallel Function Calling
  - 📌 **개발자 직접 근거:** 한 응답에 여러 함수 호출이 포함될 수 있게 되면서 Svelte 구현부터 병렬 지원을 추가했다. 다른 프레임워크로의 확장과 테스트는 리뷰에서 요청됐다.
  - 🧠 **AI 코드 추론:** 오늘날 `toolCallsToExecute` 큐와 `mapWithConcurrency` 구조는 이 시점부터 생긴 "한 스텝 = N개 호출" 전제를 일반화한 결과로 보입니다.
- [PR #11110](https://github.com/vercel/ai/pull/11110) — feat(openai): MCP tool approval
  - 📌 **개발자 직접 근거:** provider-executed 도구의 응답을 전달할 수 있게 스펙과 흐름을 바꿨다. 리뷰어는 generate-text.ts와 stream-text.ts 테스트 추가를 요청했다.
  - 🧠 **AI 코드 추론:** 승인 이벤트를 스트림 파트(`tool-approval-request/response`)로 표준화했기 때문에 provider-executed 도구와 로컬 도구가 같은 UI 컴포넌트로 렌더링됩니다. 이후 HMAC 서명(`experimental_toolApprovalSecret`)이 추가된 것은 "승인을 클라이언트 이력에 실어 다시 보내는" 구조가 낳은 위조 공격 면을 뒤늦게 막은 것으로 보입니다. 서명 도입 PR은 입력 데이터에 없습니다.

### 3-3. Gemini CLI: 취소의 의미론

```mermaid
flowchart LR
  A["PR #28316 문제: 취소해도 실행 루프 지속, ghost execution"] --> B["경쟁 조건, 메모리 누수, unhandled rejection 크래시"]
  B --> C["결정: taskId별 Set AbortController와 try finally"]
  C --> D["상태 분리: 사용자 취소는 canceled, 소켓 끊김은 input-required"]
  D --> E["남은 한계: a2a-server 한정, 연결 이슈 없음"]
```

- [PR #28316](https://github.com/google-gemini/gemini-cli/pull/28316)
  - 📌 **개발자 직접 근거:** 사용자 취소(canceled)와 소켓 끊김(input-required, 재개 가능)을 구분하는 상태 전이 설계를 명시했다. 라벨은 `status/need-issue`다.
  - 🧠 **AI 코드 추론:** 이 구분은 Mastra·Vercel이 전송 계층에서 푼 "재개"를 **작업 상태 머신 계층**에서 푼 것입니다. 소켓 끊김을 canceled로 처리하면 재개 프로토콜이 아무리 정교해도 서버가 이미 작업을 버린 뒤입니다.

### 3-4. Dify: 근거 상태
- 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급이 없습니다. 다만 think_tags.py 주석이 issue #41558을 참조합니다.
- **추가 조사 키워드 제안:** `think tag unclosed tool call`, `agent_v2 tool activity`, `ResponseStreamFilter pause resume`, `redact bearer token persistence`.

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Vercel AI SDK | Dify | Mastra | Gemini CLI (부분) |
|---|---|---|---|---|
| 핵심 메커니즘 | TransformStream 즉시 전달 + 도구 큐 + 승인 4분기(HMAC) + WebSocket send/resume/abort 프레임 | 백엔드 이벤트 → 불변 `WorkflowAgentToolActivity` 투영 + `ThinkStreamState` 보정 | append-only 런 로그 index 커서 + 워커 직접 발행 | `Set<AbortController>` 취소 정리 + `RECOVERABLE_STREAM_ERRORS` 분류 |
| 판단 기준 / 트리거 | `isStreamRetryAttemptBoundaryPart`, `model-call-end` + `isToolExecutionAllowedFinishReason`, `resolveToolApproval` 결과 | 도구 상태 전이(STARTED~NOT_EXECUTED), `_TOOL_FIELD_LIMIT` 16KB, sanitizer 깊이 16 | `offset = lastIndex + 1`, 런 종료 처리 서버의 run-completed | 취소 주체(사용자 vs 소켓), 오류 유형 집합 |
| 처리 시점 | 청크 수신 즉시 전달, 도구는 모델 호출 종료 후 일괄 | 이벤트 수신 시 투영, 영속화 시 마스킹 | step 실행 중 발행, 재접속 시 로그 재생 | 취소 신호 시점, 스트림 오류 발생 시점 |
| 원본 재참조 가능 여부 | 전체 재생 resume(서버 버퍼가 있을 때만), 없으면 `no-active` | 불가(인메모리, 크래시 시 소실), 영속본은 절단·마스킹됨 | 가능(런 로그와 스냅샷이 저장소에 존재) | input-required 상태면 작업 재개 가능 |
| 추가 LLM 호출 비용 | 없음(재시도 시 모델 재호출만) | 없음 | 없음(재접속은 로그 재생) | 복구 가능 오류에 대해 교정 재요청 비용 |
| 예상 위험 / 실패 모드 | secret 미설정 시 승인 재생 위조, 무제한 동시성의 쿼터 초과, 긴 응답의 전체 재전송 | 정규식 마스킹 누락, 의도된 `<think>` 텍스트 변형, 크래시 시 진행 상태 소실 | abort 중복 수신, index 공백 오해석, relay 예외 경로 잔존 | a2a 외 경로 미적용, 10회 재시도로 인한 체감 지연 |

**아키텍처 선택 가이드 (If-Then):**

- **If** 도구에 결제·배포·삭제 같은 비멱등 부수효과가 있고, 모델 스트림이 재시도될 수 있다 → **Then** Vercel 방식처럼 *재시도 경계를 스트림 타입으로 만들고, 도구 실행을 모델 호출 종료 시점으로 미뤄라.* 스트리밍 도중 실행하는 최적화는 멱등 도구에만 허용하라.
- **If** HITL 승인을 클라이언트가 보낸 대화 이력으로 이어 붙인다 → **Then** 승인 요청에 서버 서명(HMAC)을 붙이고, **거부된 호출에는 서명하지 마라**.
- **If** 런이 수 분 이상 걸리거나 클라이언트 네트워크가 불안정하다 → **Then** Mastra 방식처럼 *서버가 부여한 로그 위치를 커서로* 써라. 클라이언트 카운팅은 금지다.
- **If** 실행 노드와 세션 노드가 다른 분산 구조다 → **Then** relay 대신 실행 노드가 세션 스트림에 직접 쓰는 토폴로지를 우선 검토하라.
- **If** 여러 추론 모델을 섞어 쓰고 실행 기록을 감사 로그로 남겨야 한다 → **Then** Dify 방식으로 live와 영속 경로를 분리하고, think 보정을 서버에서 수행하라.
- **If** 취소 UX를 설계한다 → **Then** Gemini CLI처럼 "사용자 취소"와 "연결 단절"을 다른 상태로 두고, 모든 실행 루프의 AbortController를 집합으로 추적하라.
- **하이브리드 권장안:** 실행 계층은 Vercel의 경계 파트와 지연 실행, 전송 계층은 Mastra의 index 커서, 표현 계층은 Dify의 투영·보정, 작업 상태는 Gemini의 canceled/input-required 분리. 네 계층은 서로 독립적이므로 단계적으로 도입할 수 있습니다.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오:** 사내 **장애 분석(RCA) 에이전트**.
- 사용자가 "결제 API p99 급증 원인 분석"을 요청합니다.
- 에이전트는 추론 모델로 다음 6~10스텝을 수행합니다: 메트릭 조회 → 로그 검색 → 배포 이력 조회 → 가설 수립 → 롤백 제안.
- 마지막 단계의 `rollback_deploy` 도구는 사람 승인이 필요한 비멱등 도구입니다.
- 엔지니어는 노트북 VPN 환경에서 접속하며, 서버는 3대 이상으로 롤링 배포됩니다.

**비교 실험군:**
- **Baseline (A):** 단일 SSE 연결. 도구는 tool-call 청크를 받는 즉시 실행합니다. 재접속하면 처음부터 다시 요청하고, 취소는 연결 종료뿐입니다.
- **후보 B (Vercel 방식):**
  - 재시도 경계 파트를 둡니다.
  - 도구 실행은 `model-call-end`에 일괄로 하고, `toolCallConcurrency = 3`으로 제한합니다.
  - `rollback_deploy`는 user-approval + HMAC 서명을 적용합니다.
  - WebSocket 전체 재생 resume를 씁니다.
- **후보 C (Mastra 방식):** 런 로그 저장소(Redis Streams 등)에 index를 붙여 append합니다. 재접속은 `offset = lastIndex + 1`이고, 워커가 세션 스트림에 직접 발행합니다.
- **하이브리드 (D):**
  - 실행 계층은 B를 따릅니다.
  - 전송 계층은 C의 index 커서를 씁니다. WebSocket의 `sequence`를 로그 index로 채우고 resume에 `lastSequence`를 실제로 전송합니다.
  - 표현 계층은 Dify식 `run_id:tool_call_id` 투영과 think 보정을 적용합니다.
  - 상태 계층은 canceled / input-required로 분리합니다.
  - abort 업데이트에도 index를 부여해 중복을 제거합니다.

**측정 지표와 반증 가능 가설:**

| # | 가설 | 지표 | 반증 조건 |
|---|---|---|---|
| H1 | B와 D는 스트림 재시도 주입(프로바이더 5xx를 10% 확률로 주입) 시 **도구 중복 실행 0건**, A는 1% 이상 | 도구 실행 로그의 (run_id, tool_call_id) 중복 수 | B/D에서 중복이 1건이라도 발생 |
| H2 | 8-step 런의 모든 청크 경계 절단 지점(Mastra PR #29520의 전수 절단 방법론 차용)에서 재접속하면, C/D는 중복·누락 0, A/B는 전체 재생으로 누락 0이지만 **재전송 바이트가 D 대비 5배 이상** | 중복/누락 이벤트 수, 재접속당 재전송 바이트 | D에서 중복이나 누락 발생, 또는 B의 재전송량이 D의 2배 미만 |
| H3 | 롤링 배포 중(시작 서버 종료) C/D는 런 완료 이벤트 수신율 99% 이상, A는 50% 미만 | run-completed 수신율, 방치 런 지속 시간 | C/D의 수신율 < 95% |
| H4 | B/D의 도구 지연 실행은 **최종 답변까지 p95 지연을 A 대비 15% 이상 늘리지 않음** | end-to-end p95, time-to-first-token | p95 증가가 15% 초과(이 경우 멱등 도구에 한한 조기 실행을 검토) |
| H5 | 위조된 승인(이전 세션의 approval 재생)을 주입하면 B/D는 100% 거부 | 위조 승인 실행 성공 수 | 1건이라도 실행 |
| H6 | 취소 후 10초 이내에 남아 있는 실행 루프 수가 D는 0, A는 0보다 큼 | 살아 있는 AbortController/코루틴 수, 메모리 증가량 | D에서 ghost execution 관측 |

## 6. 적용 조건 및 남은 한계

**오픈소스들이 아직 해결하지 못한 엣지 케이스:**
- **도구 실행 중의 재접속.** Vercel은 도구를 `model-call-end` 이후에 실행하지만, 그 실행 도중 클라이언트가 끊기면 resume가 의존할 서버 버퍼가 필요합니다. 버퍼가 없으면 `no-active`로 끝나 진행 중인 도구 결과를 볼 수 없습니다.
- **abort의 멱등성.** Mastra는 index 없는 abort 때문에 중복 전달이 남아 있고, Vercel은 abort 프레임을 보낸 뒤 서버가 이미 실행한 부수효과를 되돌리는 보상(compensation) 로직이 없습니다.
- **크래시 내구성 vs 경량성.** Dify의 투영은 인메모리라 크래시 시 진행 상태가 사라집니다. Mastra는 내구성을 얻는 대신 저장소와 pubsub에 의존합니다. 둘 사이의 중간 지점(예: 경계 이벤트만 영속)은 어느 쪽도 제공하지 않습니다.
- **동시 도구 간 순서.** `mapWithConcurrency`는 부수효과 순서를 보장하지 않습니다. 순서가 중요한 도구 묶음(조회 → 변경)은 사용자가 직접 `toolCallConcurrency = 1`로 설정해야 합니다.

**프로덕션 도입 체크리스트:**
1. ☐ 재시도되는 스트림과 비멱등 도구 실행 사이에 **명시적 경계(boundary) 이벤트**가 있는가? 도구 실행 키(run_id + tool_call_id)로 서버 측 중복 실행 방지를 이중으로 걸었는가?
2. ☐ HITL 승인에 **서버 서명**(`experimental_toolApprovalSecret` 등)이 설정되어 있는가? 거부된 호출에 서명이 붙지 않는가?
3. ☐ 재개 커서가 **서버가 부여한 로그 위치**인가? 클라이언트가 개수를 세고 있지는 않은가? index 공백을 클라이언트가 정상으로 처리하는가?
4. ☐ 취소를 **사용자 취소 / 연결 단절**로 구분하는가? 한 task의 모든 AbortController를 추적하고 `finally`로 정리하는가?
5. ☐ 추론 모델의 `<think>` 미닫힘, `THINKING_ONLY_RESPONSE` 같은 **모델 출력 결함**을 서버에서 정규화하는가? 영속 로그에 비밀값 마스킹과 크기 제한(16KB, 깊이 16 등)이 걸려 있는가?

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. "도구를 모델 스트리밍 중에 바로 실행하면 지연이 줄어드는데, 왜 Vercel은 `model-call-end`까지 미뤘다고 보나요?"**
- **사고 포인트:** 지연과 정확히-한-번 실행 사이의 트레이드오프입니다.
- 스트림은 재시도될 수 있습니다(멱등). 도구는 부수효과를 가질 수 있습니다(비멱등). 스트리밍 도중 실행하면 재시도 경계 이전 시도의 tool-call이 이미 실행된 뒤라서 되돌릴 수 없습니다.
- `model-call-end` + `isToolExecutionAllowedFinishReason` + `splice(0)` 조합은 "완결된 시도의 호출만, 한 번만" 실행한다는 불변식을 만듭니다.
- 보너스 답변: L245-247 주석과 코드(`await`)의 불일치를 근거로 정책이 바뀐 흔적을 언급하고, 개선안으로 "멱등으로 표시된 도구만 조기 실행"을 제안합니다.

**Q2. "재접속할 때 클라이언트가 받은 메시지 수를 offset으로 보내면 왜 안 되나요?"**
- **사고 포인트:** 커서의 소유권입니다. Mastra PR #29520의 사례가 답입니다.
- 서버 로그에는 클라이언트에 가지 않는 엔트리(iteration-complete, ownership marker)가 있습니다. 그래서 "받은 개수"와 "로그 위치"가 step마다 1씩 어긋나고, 멀티스텝일수록 누적됩니다. 3-step 루프에서 28개 절단 지점 중 16개에서 재현됐습니다.
- 해법은 서버가 부여한 index를 실어 보내고 `index + 1`로 재개하는 것입니다(Kafka offset과 같은 모델).
- 한계도 함께 말해야 합니다. index 없는 synthesized abort는 중복 전달되므로 제어 이벤트에도 위치를 부여해야 합니다.

**Q3. "HMAC 서명을 왜 거부된 호출에는 붙이지 않나요? 승인 서명 없이 secret을 생략하면 무슨 일이 일어나나요?"**
- **사고 포인트:** 상태를 클라이언트에 맡기는 stateless 설계의 보안 경계입니다.
- 승인 결과는 다음 요청의 대화 이력에 실려 돌아옵니다. 서명은 "이 승인 요청은 서버가 발행했다"는 증명이므로, 거부된 호출에 서명이 붙어 있으면 공격자가 그 레코드를 approved로 재구성해 재생할 수 있습니다(L150-152 주석).
- secret을 설정하지 않으면 서명이 생략되어 위조 승인에 노출됩니다.
- 대안으로 서버 측 승인 상태 저장소를 둘 수 있습니다. 이 방식은 보안상 단순하지만 수평 확장과 세션 친화성 비용이 생깁니다. 이 트레이드오프를 설명해야 합니다.

**Q4. "분산 환경에서 런을 시작한 서버가 죽으면 스트림을 어떻게 살리겠습니까? heartbeat로 감지해서 failover하면 되지 않나요?"**
- **사고 포인트:** 장애 감지 자체를 없애는 토폴로지입니다.
- Mastra PR #32454는 failure detector를 넣는 대신 "step을 실행한 서버가 thread stream에 직접 쓰는" 구조로 바꿨습니다. 개발자 표현으로는 "서버가 죽었는지 아무도 알아챌 필요가 없게" 만든 것입니다.
- heartbeat failover는 오탐(살아 있는데 죽었다고 판단해 이중 relay)과 미탐(35분·73분 방치)이 모두 생길 수 있습니다.
- 다만 call-time outputProcessors처럼 특정 서버 메모리에만 있는 변환 로직이 있으면 직접 발행 시 처리가 누락되므로 relay를 남겼습니다. **"상태가 어디에 있느냐가 토폴로지를 결정한다"**는 결론으로 마무리합니다.
- Gemini CLI의 canceled / input-required 분리를 함께 언급하면, 전송 복구와 작업 상태 복구가 둘 다 있어야 완결된다는 점까지 보여줄 수 있습니다.
