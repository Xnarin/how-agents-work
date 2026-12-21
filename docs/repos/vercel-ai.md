---
repo_id: "vercel-ai"
title: "Vercel AI SDK"
github: "vercel/ai"
commit_sha: "a6c12c72f1161199639cee30df28d2ded9941fe2"
chapters: ["05", "18", "06", "04"]
---

# Vercel AI SDK 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [vercel/ai](https://github.com/vercel/ai)
- **분석 기준 커밋:** [`a6c12c72f116`](https://github.com/vercel/ai/tree/a6c12c72f1161199639cee30df28d2ded9941fe2)

## 핵심 아키텍처 요약
핵심 실행 루프는 `generateText`와 `streamText`입니다. 두 함수는 스텝마다 `prepareStep`으로 모델·도구·설정을 다시 정하고, 모델을 호출한 뒤 도구를 실행합니다. 이 과정을 `stopWhen` 조건이 충족될 때까지 반복하는 멀티스텝 구조입니다. `ToolLoopAgent`는 이 함수들을 감싸는 얇은 클래스로, 기본 정지 조건(20스텝)과 `prepareCall`, 콜백 병합, User-Agent 태깅을 추가합니다. 스트리밍 경로에서는 `executeToolsFromStream` TransformStream이 모델 청크를 즉시 전달합니다. 동시에 tool-call 청크를 모아 승인 여부를 판정하고, `model-call-end` 시점에 동시성 제한을 두고 도구를 실행합니다. 프로바이더 오류는 `StreamProviderError`로 정규화해 재시도 가능 여부를 판정하고, `retry-after` 헤더를 존중하는 지수 백오프로 재시도합니다. UI 계층에는 sequence 기반 재개(resume)와 abort 프레임을 갖춘 WebSocket 전송이 따로 있습니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `streamText` | 멀티스텝 스트리밍 텍스트 생성 루프. 재시도 경계, 타임아웃, 도구 실행, 스티어링, UI 메시지 스트림 변환을 통합한다 | [stream-text.ts](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.ts) |
| `generateText` | 비스트리밍 멀티스텝 생성 루프. 도구 호출 파싱·수리, 승인, 동시 실행, 정지 조건을 처리한다 | [generate-text.ts](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/generate-text.ts) |
| `ToolLoopAgent` | generateText/streamText를 감싸는 에이전트 클래스. 기본 정지 조건, prepareCall, 콜백 병합, 에이전트 헤더 태깅을 담당한다 | [tool-loop-agent.ts](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent.ts) |
| `ToolLoopAgentSettings` | stopWhen, prepareStep, activeTools, toolOrder, repairToolCall, toolApproval 등 에이전트 설정 타입 정의 | [tool-loop-agent-settings.ts](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts) |
| `executeToolsFromStream` | 모델 스트림을 통과시키며 도구 호출을 수집·승인 판정하고, 스텝 종료 시 동시성 제한 하에 실행 결과를 스트림에 주입한다 | [execute-tools-from-stream.ts](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts) |
| `retryWithExponentialBackoffRespectingRetryHeaders` | 재시도 가능 오류 판정과 retry-after 헤더를 반영한 지수 백오프 재시도 전략 | [retry-with-exponential-backoff.ts](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/util/retry-with-exponential-backoff.ts) |
| `normalizeStreamProviderError` | 스트림 중 전달되는 이질적인 프로바이더 오류 페이로드를 StreamProviderError로 정규화하고 재시도 가능성을 추론한다 | [normalize-stream-provider-error.ts](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/prompt/normalize-stream-provider-error.ts) |
| `WebSocketChatTransport` | send/resume/abort 요청 프레임과 sequence 번호가 붙은 chunk 응답 프레임으로 UI 메시지 스트림을 전송·재개하는 ChatTransport | [websocket-chat-transport.ts](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts) |
| `Telemetry / TelemetryDispatcher` | 스텝·모델 호출·도구 실행 단위 라이프사이클 훅과 내구성(durable) 실행용 트레이싱 컨텍스트 인터페이스 | [telemetry.ts](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/telemetry/telemetry.ts) |

## 추출된 핵심 메커니즘

### [Ch.05] 프로바이더 오류를 재시도 가능성으로 정규화하고 retry-after를 존중하는 지수 백오프로 재시도
`isRetryableError`는 `APICallError`나 `GatewayError`의 `isRetryable === true` 플래그만 보고 일시 오류인지 판단합니다. 스트림 중에 날짜 형식이 제각각인 프로바이더 오류 페이로드가 오면 `normalizeStreamProviderError`가 `StreamProviderError`로 바꿉니다. 이때 명시적 재시도 플래그, 메시지 패턴('overloaded' 등), 상태코드(408/409/429/5xx) 순서로 재시도 가능성을 추론합니다. 재시도 지연은 `retry-after-ms`, `retry-after` 헤더를 우선 쓰고, 값이 비정상이면 지수 백오프로 되돌아갑니다.

**동작 흐름:**
- 모델 호출 실패 → `isRetryableError(error)` 확인. APICallError 또는 GatewayError의 isRetryable 플래그를 보고, 필요하면 `additionalRetryableError`로 확장
- 스트림 내부 오류 → `normalizeStreamProviderError`가 response.error, outer.error 등 중첩 구조에서 message, type, code, statusCode를 추출
- 재시도 가능성 판정 순서: explicitRetryability → `inferExactMessageMetadata`(overloaded→503, internal server error→500) → `isRetryableStatusCode`
- 지연 계산: `getRetryDelayInMs`가 GatewayError면 cause의 헤더까지 조회 → `retry-after-ms` → `retry-after`(초 단위 또는 HTTP 날짜) 순으로 확인
- 헤더 값이 0 이상이고 (60초 미만이거나 지수 백오프 지연보다 작을 때)만 채택하고, 그렇지 않으면 exponentialBackoffDelay 사용
- `retryWithExponentialBackoff`가 maxRetries까지 반복하고, 모두 실패하면 `RetryError`로 감싸 던짐
- streamText에서는 `streamRetries` 옵션과 `onError`의 `{ retry: true }` 반환으로 스트림 재시도를 사용자가 제어

**핵심 파라미터/상수:** `DEFAULT_INITIAL_RETRY_DELAY_IN_MS = 2000`, `DEFAULT_RETRY_BACKOFF_FACTOR = 2`, `maxRetries 기본값 = 2`, `retry-after 상한: 60 * 1000 ms (또는 백오프 지연보다 작을 때)`, `재시도 상태코드: 408, 409, 429, >= 500`, `streamRetries (streamText 옵션)`

**실제 구현 코드:**
- [retry-with-exponential-backoff.ts (L10-L66)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/util/retry-with-exponential-backoff.ts#L10-L66) — `getRetryDelayInMs`: retry-after-ms와 retry-after 헤더를 파싱하고 합리성(0~60s)을 검사한 뒤 지수 백오프로 대체
- [retry-with-exponential-backoff.ts (L68-L115)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/util/retry-with-exponential-backoff.ts#L68-L115) — `isRetryableError / retryWithExponentialBackoffRespectingRetryHeaders`: APICallError와 GatewayError의 isRetryable 기반 판정 및 재시도 전략 구성
- [normalize-stream-provider-error.ts (L9-L94)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/prompt/normalize-stream-provider-error.ts#L9-L94) — `normalizeStreamProviderError`: 중첩 오류 페이로드에서 상태코드와 재시도 가능성을 추론해 StreamProviderError로 변환
- [stream-text.test-d.ts (L113-L176)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.test-d.ts#L113-L176) — `stream retries`: streamRetries 옵션과 onError가 { retry: true }를 반환하는 재시도 계약의 타입 테스트

- 📌 **개발자 직접 근거:** retry-with-exponential-backoff.ts L35 주석: 'retry-ms is more precise than retry-after and used by e.g. OpenAI' / retry-with-exponential-backoff.ts L68-72 docstring: 모델 호출 시작 실패와 '아직 출력을 내지 않은 응답 스트림의 재시도 가능 오류'가 같은 정의를 공유하도록 설계 / retry-with-exponential-backoff.ts L82-84 docstring: rate limit 헤더가 제공되고 합리적인 범위(0-60초)일 때만 존중 / normalize-stream-provider-error.ts L5-8 docstring: 잘 형성된 프로바이더 오류만 정규화하고 기존 Error나 형식이 깨진 값은 바꾸지 않음 / normalize-stream-provider-error.ts L96 주석: 다른 JavaScript realm에서 생성된 Error는 instanceof로 잡히지 않으므로 toString 검사를 병행
- 🧠 **AI 코드 추론:** 재시도 정의를 '출력이 아직 없는 스트림'으로 제한한 것은, 부분 출력이 이미 클라이언트로 나간 뒤 재시도하면 중복 토큰이 생기는 문제를 피하려는 의도로 보입니다 / 명시 플래그 → 메시지 → 상태코드 순의 단계적 추론은 프로바이더 다양성에 대응하면서 오판을 최소화하는 보수적 설계입니다 / `additionalRetryableError` 훅으로 확장 지점을 남겨, 사용자 도메인 오류도 재시도 대상으로 추가할 수 있게 했습니다

### [Ch.18] 모델 스트림을 즉시 전달하면서 도구 호출을 수집·승인·동시 실행하는 TransformStream 파이프라인
`executeToolsFromStream`은 모든 청크를 먼저 `enqueue`해 실시간성을 지킵니다. tool-call 청크가 오면 `resolveToolApproval`로 not-applicable, user-approval, denied, approved 중 하나로 분기합니다. 승인 요청에는 HMAC 서명을 붙여 클라이언트가 승인을 위조하지 못하게 합니다. 실제 실행은 `model-call-end`에서 finishReason이 허용될 때 `mapWithConcurrency`로 수행되고, 재시도 경계 청크가 오면 대기 큐를 초기화해 중복 실행을 막습니다.

**동작 흐름:**
- 청크 수신 → `controller.enqueue(chunk)`로 즉시 전달
- `isStreamRetryAttemptBoundaryPart(chunk)`이면 `toolCallsToExecute.length = 0`으로 이전 시도의 호출을 폐기
- tool-call 청크 → invalid이거나 등록되지 않은 도구(provider-executed dynamic tool 등)면 무시 → `resolveToolApproval` 호출
- not-applicable → approvalId를 소비하지 않고 바로 큐에 추가
- user-approval → `maybeSignApproval`로 서명한 `tool-approval-request`를 내보내고 실행 보류
- denied → 자동 request·response 쌍과 `tool-output-denied` 방출(서명 없음)
- approved → 자동 승인 쌍을 방출한 뒤 큐에 추가
- `model-call-end` → `isToolExecutionAllowedFinishReason` 확인 → `toolCallsToExecute.splice(0)`로 큐 소비 → `mapWithConcurrency`가 `executeToolCall` 실행
- 실행 중간 결과는 `onPreliminaryToolResult`로 내보내고, 완료 시 `tool-execution-end`(toolExecutionMs)와 결과를 방출. 예외는 error 청크로 변환

**핵심 파라미터/상수:** `toolCallConcurrency (기본: 무제한, 1이면 순차 실행)`, `experimental_toolApprovalSecret (HMAC 서명 비밀키)`, `toolApproval 결과 타입: 'not-applicable' | 'user-approval' | 'denied' | 'approved'`, `스트림 파트 타입: 'tool-approval-request', 'tool-approval-response', 'tool-output-denied', 'tool-execution-end'`

**실제 구현 코드:**
- [execute-tools-from-stream.ts (L88-L125)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L88-L125) — `executeToolsFromStream (forward & retry boundary)`: 청크 즉시 전달, 재시도 경계에서 큐 초기화, invalid 및 미등록 도구 무시
- [execute-tools-from-stream.ts (L127-L230)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L127-L230) — `resolveToolApproval / maybeSignApproval`: 승인 상태별 분기와 HMAC 서명된 tool-approval-request 방출
- [execute-tools-from-stream.ts (L233-L281)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L233-L281) — `model-call-end / mapWithConcurrency`: finishReason 확인 후 큐를 소비하며 동시성 제한 하에 도구를 실행하고 결과·오류를 스트림에 주입
- [tool-loop-agent-settings.ts (L151-L169)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts#L151-L169) — `toolApproval / experimental_toolApprovalSecret`: 승인 설정 우선순위와 HMAC 서명 비밀키 설정
- [stream-text.ts (L177-L181)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.ts#L177-L181) — `createStreamRetryAttemptBoundaryPart`: streamText가 재시도 시도 경계 파트를 생성·판별하는 유틸을 사용

- 📌 **개발자 직접 근거:** execute-tools-from-stream.ts L136-139 주석: 승인이 필요 없는 도구는 approval id를 소비하지 않아야, 결정적 id 시퀀스에 의존하는 호출자에게 id 생성이 안정적으로 유지됨 / execute-tools-from-stream.ts L150-152 주석: 서명이 있으면 이후 요청이 클라이언트 이력의 승인을 재생해 도구를 실행할 수 있으므로, 거부된 호출에는 서명을 붙이면 안 됨 / execute-tools-from-stream.ts L239 주석: 다른 finish 이벤트가 같은 호출을 재실행하지 못하도록 큐를 소비함 / tool-loop-agent-settings.ts L163-168 주석: HMAC 서명으로 클라이언트가 위조한 승인을 방지 / PR #11110: OpenAI 내장 MCP 도구의 사람 승인을 기존 도구 정의에 통합
- 🧠 **AI 코드 추론:** L245-247 주석은 '실행을 await하지 않는다'고 하지만 실제 코드는 `await executeToolCall`을 사용합니다. 실행 시점을 `model-call-end`로 옮기면서 주석만 남은 흔적으로 보입니다 / 승인 판정을 스트림 파트로 표현해서, UI 계층이 별도 RPC 없이 같은 스트림 프로토콜로 승인 UI를 그릴 수 있게 했습니다 / 재시도 경계 파트를 일급 스트림 타입으로 만든 것은 '스트림 재시도'와 '도구 부수효과'를 안전하게 분리하려는 설계입니다

### [Ch.06] ToolLoopAgent의 기본 정지 조건(20스텝)과 prepareCall/prepareStep 기반 루프 제어
`ToolLoopAgent`는 사용자가 `stopWhen`을 지정하지 않으면 `createDefaultStopCondition(20, onWarning)`을 주입해 무한 도구 루프를 막습니다. `prepareCall`은 호출 단위로 설정을 덮어쓰고, `prepareStep`은 스텝마다 설정과 runtimeContext를 바꿉니다. 실행 상한은 abortSignal, timeout과 함께 걸립니다. abort나 timeout으로 끝난 경우는 onError로 보고하지 않아 정상 중단과 실제 오류를 구분합니다.

**동작 흐름:**
- `generate()` 또는 `stream()` 호출 → `prepareCall`이 `callOptionsSchema`로 options를 `validateTypes` 검증
- 설정에서 콜백을 분리하고 `stopWhen: this.settings.stopWhen ?? createDefaultStopCondition(20, ...)`를 적용
- 사용자 `settings.prepareCall`로 호출 인자를 재구성하고 instructions와 prompt를 분리
- 설정 콜백과 호출 콜백을 `mergeCallbacks`로 병합하고, timeout은 호출값이 설정값보다 우선
- `agentHeaders`로 'ai-sdk-agent/tool-loop' User-Agent 접미사를 붙인 뒤 generateText/streamText에 위임
- 예외 발생 시 `isCausedByAbort`가 아니고 abortSignal도 중단 상태가 아닐 때만 `settings.onError`에 notify한 뒤 재던짐

**핵심 파라미터/상수:** `stopWhen 기본값 = isStepCount(20) (createDefaultStopCondition(20, onWarning))`, `Arrayable<StopCondition>: 배열이면 어느 하나만 충족해도 정지`, `timeout (호출값 ?? preparedCall.timeout)`, `experimental_steering: 다음 스텝 경계에서 사용자 메시지 주입`, `version = 'agent-v1'`

**실제 구현 코드:**
- [tool-loop-agent.ts (L93-L197)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent.ts#L93-L197) — `ToolLoopAgent.prepareCall`: callOptionsSchema 검증, 기본 stopWhen 주입, 사용자 prepareCall 적용, prompt 인자 분리
- [tool-loop-agent.ts (L199-L291)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent.ts#L199-L291) — `agentHeaders / generate`: 에이전트 User-Agent 태깅, 콜백 병합, abort를 제외한 오류만 onError로 보고
- [tool-loop-agent-settings.ts (L97-L103)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts#L97-L103) — `stopWhen`: 정지 조건 정의와 기본값 isStepCount(20) 문서화
- [tool-loop-agent-settings.ts (L145-L174)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts#L145-L174) — `runtimeContext / prepareStep`: runtimeContext는 불변으로 취급하고, 변경은 prepareStep에서 하도록 규정

- 📌 **개발자 직접 근거:** tool-loop-agent-settings.ts L98-101 docstring: 마지막 스텝에 도구 결과가 있을 때 적용되는 정지 조건이며, 배열이면 어느 하나만 충족해도 정지하고 기본값은 isStepCount(20) / tool-loop-agent-settings.ts L146-147: runtimeContext는 불변으로 취급하고, 변경이 필요하면 prepareStep에서 갱신 / tool-loop-agent.ts L283-285 주석: generateText에는 onError 옵션이 없어 throw 전에 보고하며, streamText처럼 abort와 timeout은 보고하지 않음 / tool-loop-agent.ts L199-203 docstring: ToolLoopAgent 사용량을 집계할 수 있도록 요청에 태그를 붙임
- 🧠 **AI 코드 추론:** 에이전트 자체에 루프 로직을 두지 않고 generateText/streamText에 위임해, 스트리밍과 비스트리밍의 정지 의미론을 하나의 구현으로 유지합니다 / 콜백을 settings와 call 양쪽에서 병합하는 구조는 에이전트 정의(정적)와 요청 처리(동적) 관심사를 분리하려는 의도로 보입니다

### [Ch.04] activeTools·toolOrder·toolCallers로 도구 노출을 제어하고 repair/refine 훅으로 잘못된 호출을 복구
`activeTools`는 결과 타입을 바꾸지 않고 모델에 노출할 도구만 제한합니다. `toolOrder`는 도구 정의 순서를 고정해 프로바이더 측 프롬프트 캐싱 효율을 높입니다. `experimental_toolCallers`는 어떤 호출자(직접 호출 'AI_SDK_DIRECT_TOOL_CALL' 또는 code_mode 같은 caller 도구)가 각 도구를 부를 수 있는지 지정합니다. 파싱에 실패한 호출은 `repairToolCall`로 복구하고, 파싱된 입력은 `experimental_refineToolInput`으로 실행 전에 정제합니다.

**동작 흐름:**
- 설정 단계: `activeTools`로 노출 도구를 부분집합으로 제한 → `toolOrder`로 나열된 도구를 먼저, 나머지는 알파벳순으로 정렬
- streamText/generateText에서 `filterActiveTools`와 `createToolSearchState`로 스텝별 도구 집합을 구성
- `experimental_toolCallers`가 caller 도구(예: code_mode)를 통한 간접 호출 허용 범위를 결정
- 모델 tool-call → `parseToolCall`이 스키마 검증 → 실패 시 `repairToolCall` 함수로 수리 시도
- 파싱 성공 입력 → `experimental_refineToolInput[toolName]`으로 정제(같은 타입 형태 유지) → 실행, 콜백, 텔레메트리에 반영
- 구조화 출력(streamObject)은 `repairText`로 원시 텍스트를 JSON 파싱이 가능하게 수리

**핵심 파라미터/상수:** `activeTools: ActiveTools<TOOLS>`, `toolOrder: 부분 목록 허용, 미지정 도구는 알파벳순`, `experimental_toolCallers: { getInventory: ['AI_SDK_DIRECT_TOOL_CALL', 'code_mode'] }`, `repairToolCall / experimental_repairToolCall(deprecated)`, `experimental_refineToolInput`, `repairText (streamObject)`

**실제 구현 코드:**
- [tool-loop-agent-settings.ts (L117-L138)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts#L117-L138) — `activeTools / toolOrder / toolCallConcurrency`: 노출 도구 제한, 캐싱을 위한 순서 고정, 스텝 내 동시 실행 수 설정
- [tool-loop-agent-settings.ts (L158-L194)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts#L158-L194) — `experimental_toolCallers / repairToolCall / experimental_refineToolInput`: 호출자 제한, 파싱 실패 수리 함수, 파싱 후 입력 정제 훅
- [stream-text.test-d.ts (L192-L223)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.test-d.ts#L192-L223) — `experimental_toolCallers`: code_mode caller 도구와 AI_SDK_DIRECT_TOOL_CALL 허용 목록 사용 예
- [stream-object.ts (L245-L257)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-object/stream-object.ts#L245-L257) — `repairText`: 모델 원시 출력을 JSON 파싱이 가능하도록 수리하는 함수 옵션
- [stream-text.ts (L109-L114)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.ts#L109-L114) — `createToolSearchState / filterActiveTools`: streamText가 도구 검색 상태와 활성 도구 필터를 사용

- 📌 **개발자 직접 근거:** tool-loop-agent-settings.ts L118-119: activeTools는 결과의 도구 호출·결과 타입을 바꾸지 않고 사용 가능한 도구만 제한 / tool-loop-agent-settings.ts L126-128: toolOrder는 도구 정의를 안정적인 순서로 유지해 프로바이더 측 캐싱을 개선할 수 있음 / tool-loop-agent-settings.ts L191-192: 정제된 입력은 같은 타입 형태여야 하며 실행, 출력, 콜백, 텔레메트리에 사용됨
- 🧠 **AI 코드 추론:** 도구 집합 자체는 정적 타입으로 유지하고 노출만 동적으로 줄이는 방식은, TS 타입 추론과 런타임 유연성을 함께 얻기 위한 절충입니다 / toolCallers는 code-mode(코드로 도구를 조합 호출)처럼 도구 수가 폭증하는 상황에서 직접 노출을 줄이는 확장 경로로 보입니다

### [Ch.18] sequence 번호 기반 resume/abort 프레임을 갖춘 WebSocket 채팅 전송
`WebSocketChatTransport`는 클라이언트→서버 send, resume, abort 프레임과 서버→클라이언트 start, chunk, end, error, no-active 프레임을 zod discriminatedUnion으로 엄격하게 검증합니다. chunk 프레임마다 음이 아닌 정수 `sequence`를 붙이고 요청별 `lastSequence`를 추적해, 연결이 끊겨도 스트림을 재개할 수 있습니다. 진행 중 생성이 없으면 서버가 `no-active`로 응답합니다.

**동작 흐름:**
- submit 또는 regenerate → `prepareSendMessagesRequest`로 커스터마이즈 → `{type:'send', requestId, messages, ...}` 전송
- 서버 → start → chunk(sequence, UIMessageChunk) 반복 → end 또는 error
- ActiveRequest가 lastSequence, controller, abortListener를 보관
- 재연결 → `prepareReconnectToStreamRequest` → `{type:'resume', lastSequence}` 전송(이 전송은 lastSequence를 생략해 전체 재생을 요청) → 활성 스트림이 없으면 no-active
- 사용자 중단 → `{type:'abort', requestId}` 전송, `createAbortError`가 signal.reason을 우선 사용
- 모든 프레임은 `getRequestFrameSchema()`와 `createResponseFrameSchemas()`로 검증하고, 스키마는 lazily 캐시

**핵심 파라미터/상수:** `WEBSOCKET_OPEN_STATE = 1`, `sequence: z.number().int().nonnegative()`, `응답 프레임 타입: 'start' | 'chunk' | 'end' | 'error' | 'no-active'`, `요청 프레임 타입: 'send' | 'resume' | 'abort'`

**실제 구현 코드:**
- [websocket-chat-transport.ts (L24-L77)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L24-L77) — `WebSocketChatTransportRequest / Response`: send, resume, abort 요청과 start, chunk(sequence), end, error, no-active 응답 프레임 정의
- [websocket-chat-transport.ts (L143-L175)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L143-L175) — `WebSocketChatTransportInitOptions`: 핸드셰이크 헤더 제약, prepareSend와 prepareReconnect 커스터마이즈 훅
- [websocket-chat-transport.ts (L185-L209)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L185-L209) — `ActiveRequest / createAbortError`: 요청별 lastSequence와 abort 리스너 추적, abort 사유 전파
- [websocket-chat-transport.ts (L215-L312)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L215-L312) — `createRequestFrameSchema / createResponseFrameSchemas`: zod discriminatedUnion 기반 프레임 검증과 스키마 캐싱

- 📌 **개발자 직접 근거:** websocket-chat-transport.ts L42 주석: lastSequence는 이 전송에서 생략되어 전체 UI 메시지 재생을 요청함 / websocket-chat-transport.ts L151-153 주석: 브라우저 WebSocket API는 핸드셰이크 헤더를 설정할 수 없으므로 쿠키, 쿼리 파라미터, 서브프로토콜로 인증
- 🧠 **AI 코드 추론:** sequence 필드를 프로토콜에 미리 정의해 두고 현재는 전체 재생만 쓰는 것은, 향후 증분 재개로 확장할 여지를 남긴 단계적 설계로 보입니다 / requestId 단위 다중화로 하나의 소켓 위에서 여러 채팅 요청을 동시에 처리할 수 있게 했습니다
