---
chapter: "18"
chapter_title: "Streaming UX & Production Gateway"
problem_id: "18-01"
title: "Real-Time Streaming Protocols and Abort/Resume UX for Multi-Step Tool Calls and Reasoning Tokens"
repos: [vercel-ai, dify, mastra, gemini-cli]
tags: [streaming-protocol, tool-approval, resume-offset, abort-signal, think-tag, durable-execution]
---

# Chapter 18. Streaming UX & Production Gateway — Problem 01. Real-Time Streaming Protocols and Abort/Resume UX for Multi-Step Tool Calls and Reasoning Tokens

> **Key question:** How do you reliably serve real-time multi-step streaming and large-scale multi-model traffic?

## 1. Problem Statement

For a single LLM call, pushing tokens over SSE is enough. Agents are different. **Reasoning tokens → text → tool-call arguments → tool execution (seconds to minutes) → tool results → re-reasoning** repeats many times within a single request. Failures appear when the following five conditions overlap.

| Condition | Failure if left unhandled |
|---|---|
| **Stream retry**: a provider error forces the model stream to restart from the beginning | Tool calls collected in the previous attempt are still queued, so **the tool runs twice** (duplicate side effects such as payments, deployments, ticket creation) |
| **Human approval (HITL)**: a tool requires user confirmation before running | If approval state depends on the conversation history sent by the client, **forged and replayed approvals** become possible |
| **Network drops and reconnects**: mobile, rolling deploys, proxy idle timeouts | If the client computes the resume point from a "received count", **updates are duplicated or lost**. The drift accumulates with every additional step |
| **Distributed execution**: the worker that executes a step differs from the server that started the run | If the starting server dies, the session never receives output or the terminal event, and **the run is abandoned for tens of minutes** |
| **User cancellation (AbortSignal)** | The stream closes but the execution loop keeps running: **ghost execution**, memory leaks, and server crashes from unhandled rejections |

Reasoning models also have a **presentation-layer defect**. If a tool call cuts generation off before `</think>`, the entire final answer that follows is rendered inside the "thinking" region.

In short, this problem goes beyond "a UX problem of showing tokens quickly." It is a **protocol design problem in which exactly-once execution of side effects, security, and distributed failure recovery are all at stake at once**.

## 2. How Each Open-Source Project Solves It

### Approach A. Vercel AI SDK — A TransformStream pipeline that "forwards chunks immediately and executes tools by draining a queue at `model-call-end`", plus a sequence-based WebSocket transport

The Vercel AI SDK addresses this problem at two layers. A-1 is the **server-side stream pipeline**; A-2 is the **client–server transport protocol**.

#### A-1. The `executeToolsFromStream` pipeline

- **Flow:**
  `receive chunk → forward immediately via controller.enqueue(chunk) → if the part is a retry-boundary part, toolCallsToExecute.length = 0 → if tool-call, branch on resolveToolApproval → at model-call-end, check isToolExecutionAllowedFinishReason → drain the queue with toolCallsToExecute.splice(0) → executeToolCall via mapWithConcurrency → emit tool-execution-end (toolExecutionMs) and the result`

- **Key implementation details:**
  1. **Forward first.** Every chunk is `enqueue`d before anything else, so streaming of text and reasoning tokens is never delayed by tool-handling logic.
  2. **Retry boundaries as first-class parts.** When `streamText` retries, it inserts an "attempt boundary" part into the stream via `createStreamRetryAttemptBoundaryPart`. When `isStreamRetryAttemptBoundaryPart(chunk)` is true, the pipeline discards the previous attempt's calls with `toolCallsToExecute.length = 0`. Even if the retried stream emits the same tool-call again, execution happens only once.
  3. **Four approval branches.** `resolveToolApproval` returns one of four outcomes:
     - `'not-applicable'`: the call is added to the queue **without consuming** an approvalId.
     - `'user-approval'`: `maybeSignApproval` emits a `tool-approval-request` with an HMAC signature, and execution is held back.
     - `'denied'`: emits an automatic request/response pair and `tool-output-denied`, **without a signature**.
     - `'approved'`: emits an automatic approval pair, then adds the call to the queue.
  4. **Execution gate.** Actual execution happens at `model-call-end`, and only if the finishReason is allowed. Because the queue is emptied with `splice(0)`, other finish events cannot cause the same call to run again.
  5. **Concurrency.** The default `toolCallConcurrency` is unlimited; setting it to 1 makes execution sequential. Intermediate results go through `onPreliminaryToolResult`, and exceptions are converted into error chunks.
  6. Invalid tool-calls and unregistered tools (e.g. provider-executed dynamic tools) are skipped by this pipeline rather than executed.

- **Implementation code:**
  - [execute-tools-from-stream.ts (L88-L125)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L88-L125) — immediate forwarding, queue reset at retry boundaries
  - [execute-tools-from-stream.ts (L127-L230)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L127-L230) — `resolveToolApproval` / `maybeSignApproval`
  - [execute-tools-from-stream.ts (L233-L281)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L233-L281) — `model-call-end` / `mapWithConcurrency`
  - [tool-loop-agent-settings.ts (L151-L169)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts#L151-L169) — `toolApproval` / `experimental_toolApprovalSecret`
  - [stream-text.ts (L177-L181)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.ts#L177-L181) — use of the retry-boundary part utilities

#### A-2. `WebSocketChatTransport`

- **Flow:**
  `submit/regenerate → prepareSendMessagesRequest → {type:'send', requestId, messages} → server: start → repeated chunk(sequence) → end | error → (on disconnect) prepareReconnectToStreamRequest → {type:'resume'} → no-active if no active stream → (on cancel) {type:'abort', requestId}`

- **Key implementation details:**
  - Request frames are `'send' | 'resume' | 'abort'`; response frames are `'start' | 'chunk' | 'end' | 'error' | 'no-active'`. All are validated with a zod `discriminatedUnion`, and the schemas are lazily cached by `getRequestFrameSchema()` / `createResponseFrameSchemas()`.
  - Every chunk frame carries `sequence: z.number().int().nonnegative()`. `ActiveRequest` keeps `lastSequence`, `controller`, and `abortListener` per request.
  - **The current default implementation omits `lastSequence` on resume and requests a full replay.** The field for incremental resume is defined but unused.
  - `createAbortError` prefers `signal.reason`, propagating the cancellation reason as-is. Socket state is checked with `WEBSOCKET_OPEN_STATE = 1`.

- **Implementation code:**
  - [websocket-chat-transport.ts (L24-L77)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L24-L77) — request/response frame definitions
  - [websocket-chat-transport.ts (L143-L175)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L143-L175) — handshake header constraints, prepare hooks
  - [websocket-chat-transport.ts (L185-L209)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L185-L209) — `ActiveRequest` / `createAbortError`
  - [websocket-chat-transport.ts (L215-L312)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/ui/websocket-chat-transport.ts#L215-L312) — frame schema validation and caching

- **Pros:**
  - Token streaming is never blocked by tool execution.
  - Double execution caused by retries is structurally prevented.
  - The approval UI can be rendered from the same stream protocol, with no separate RPC.
  - Provider-executed tools (OpenAI MCP) and local tools follow the same approval protocol.
  - The transport layer implements the same `ChatTransport` interface as SSE, so swapping is easy.
- **Cons:**
  - Because tool execution is deferred until `model-call-end`, tools cannot be executed speculatively while the model is still streaming.
  - The default `toolCallConcurrency` is unlimited, so external API quotas can be exceeded.
  - Tool exceptions propagate only as error chunks, so recovery policy is left to user code.
  - Resume is a full replay, so retransmission cost grows with response length.
- **Best suited for:** chat UIs with HITL approval that must present tokens, approval requests, and tool results as a single stream.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - Comment at execute-tools-from-stream.ts L136-139: tools that need no approval must not consume an approval id, so id generation stays stable for callers that rely on a deterministic id sequence.
    - Comment at L150-152: if a signature is present, a later request could replay an approval from client history to run the tool, so **a denied call must not be signed**.
    - Comment at L239: the queue is drained so that other finish events cannot re-execute the same call.
    - Comment at tool-loop-agent-settings.ts L163-168: the HMAC signature exists to prevent approvals forged by the client.
    - Comment at websocket-chat-transport.ts L42: this transport omits lastSequence and requests a full replay of UI messages.
    - Comment at L151-153: the browser WebSocket API cannot set handshake headers, so authentication uses cookies, query parameters, or subprotocols.
    - PR #11110: integrated human approval for OpenAI's built-in MCP tools into the existing tool definition.
  - 🧠 **AI Code Inference:**
    - The comment at L245-247 says execution is "not awaited", but the actual code uses `await executeToolCall`. This looks like a leftover comment from when execution was moved to `model-call-end`. It suggests the policy may have shifted from "parallel execution during streaming" to "batch execution after the stream ends."
    - Promoting the retry boundary to a stream-part type is a design that **separates stream retry (idempotent) from tool side effects (non-idempotent)**. Deferring execution to `model-call-end` appears to serve the same goal: avoiding side effects in the middle of a stream that may be retried.
    - Defining `sequence` but using full replay looks like a staged design that leaves room to extend to incremental resume. Multiplexing by requestId lets a single socket serve multiple requests.

---

### Approach B. Dify — Project the backend tool stream into immutable `run_id:tool_call_id` snapshots and repair `<think>` tags at the stream level

Dify focuses less on the transport protocol and more on **how to normalize the raw events emitted by the agent backend for the UI**. Agent v2 (`DifyAgentNode`) projects backend stream events into `StreamChunkEvent`, agent_log, and tool-activity snapshots.

- **Flow:**
  `backend event → parse into _ToolStreamPart (allowlisted fields only) → _ToolCallState transitions (STARTED/RUNNING/SUCCEEDED/FAILED/CANCELLED/NOT_EXECUTED), recording elapsed_time via stop_clock on termination → live display uses _bounded_text/_clip; persistence uses _PersistenceSanitizer.value + _redact_text → _fit_text binary search to fit the history byte budget → text goes through ThinkStreamState.feed_text for <think> repair; close_if_open on tool-call interruption or stream end`

- **Key implementation details:**
  - **ID design.** The id of `WorkflowAgentToolActivity` is `<run_id>:<tool_call_id>`. Same-name calls executed in parallel (e.g. two `shell_run` calls) and retry attempts are never merged into one in the UI.
  - **Dual paths for live and persisted data.**
    - Live display is truncated at `_TOOL_FIELD_LIMIT = 16 * 1024` (16KB).
    - When persisting, `_PersistenceSanitizer` masks secret keys and Bearer tokens, and truncates to `'[truncated]'` once nesting depth reaches 16.
  - **`_fit_text`.** Finds, via binary search, the longest prefix that fits within the JSON byte budget. It measures serialized bytes rather than string length, so growth from escaping is accounted for.
  - **Unfinished tool handling.** Calls that end without a result are filled with `_UNFINISHED_TOOL_ERROR = 'Tool call did not return a result.'`. `_EARLY_TOOL_NAMES` (shell_run/shell_wait/shell_input/shell_interrupt) are handled separately.
  - **Think-tag repair.** `ThinkStreamState` tracks the open/close state of `<think>` across chunk boundaries. If generation is cut off by a tool call, `close_if_open` force-closes the tag.

- **Implementation code:**
  - [tool_activity.py (L108-L125)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L108-L125) — `WorkflowAgentToolActivity`
  - [tool_activity.py (L228-L269)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L228-L269) — `_PersistenceSanitizer`
  - [tool_activity.py (L307-L316)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L307-L316) — `_fit_text`
  - [think_tags.py (L1-L65)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent/think_tags.py#L1-L65) — `ThinkStreamState`

- **Pros:**
  - Parallel calls and retries appear as independent items in the UI.
  - Real-time responsiveness (live) and security (masking on persistence) are optimized separately per path.
  - Model-specific output defects are absorbed at the protocol layer.
- **Cons:**
  - Regex-based masking can miss secrets in non-standard formats.
  - The projection is purely in-memory, so in-flight activity state is lost if the process crashes.
  - The 16KB truncation can lose debugging information.
- **Best suited for:** no-code/low-code platforms that attach many reasoning models and tool backends and must safely retain execution records as audit logs.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - Docstring at tool_activity.py L111-112: the id is `<backend run_id>:<tool_call_id>` so parallel same-name calls and retry attempts are never merged into one.
    - L3-4: purely in-memory, persists no state, and reads only allowlisted tool fields.
    - think_tags.py L3-6: a tool call could halt generation before `</think>`, causing the final answer to render as thinking; the comment links issue #41558.
    - The collected PR data contains no explicit discussion of how this mechanism was introduced.
  - 🧠 **AI Code Inference:**
    - Keeping the projection layer pure-functional with immutable snapshots appears intended to **reuse the same logic for live event rendering and history reconstruction**.
    - Allowlist parsing (`_ToolStreamPart`) is a defensive line that keeps new fields added by the backend from leaking into the UI and storage.
    - Doing the think repair on the server rather than the frontend appears to reflect a judgment that every SSE consumer (web UI, API clients) should get the same result.

---

### Approach C. Mastra — Use the append-only run-log index as the resume cursor, and have workers publish directly to the thread stream

Mastra builds the agentic loop itself as a workflow (step/dowhile) and stores step state as serializable snapshots. Streaming sits on top of this **durable run log**.

- **Flow:**
  `llm-execution step receives model chunk → processAndEmitChunk → publish to AGENT_STREAM_TOPIC via emitChunkEvent → each update gets a run-log index → client disconnects → resume with observe({ runId, offset: lastIndex + 1 }) → (evented run) worker writes to thread stream first, then run stream → the server that handles run completion publishes run-completed`

- **Key implementation details:**
  - **Offset semantics.** The offset is not a "count of received updates" but a **run-log position**. Entries that never reach the client, such as iteration-complete and ownership markers, can leave gaps in the index. Clients must therefore not count; they must use **the server-assigned index + 1**.
  - **Remote abort.** `ensureRemoteAbortListener` receives aborts from other processes and stops the llm-execution step. However, synthesized abort updates carry no index.
  - **Direct publishing.** In the evented engine, the server that ran the step writes its own output directly to the thread stream, so output is delivered regardless of whether the starting server is alive. As an exception, runs with call-time `outputProcessors` keep the existing relay path (COR-1705).
  - **Resume detection.** `isResumedRunningRecord` identifies a resumed running record by `resumedAt`. `resumePayload` is not used as the criterion because it can disappear during serialization.

- **Implementation code:**
  - [durable-loop-builder.ts (L31-L55)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L31-L55) — `AGENT_STREAM_TOPIC` / `withExecutionStreamProducer` / `emitChunkEvent`
  - [llm-execution.ts (L97-L114)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/steps/llm-execution.ts#L97-L114) — `ensureRemoteAbortListener` / `publishStepStartChunk`
  - [workflow-event-processor/index.ts (L217-L226)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/evented/workflow-event-processor/index.ts#L217-L226) — `isResumedRunningRecord`

- **Pros:**
  - No duplicates or gaps on reconnect, even in tool loops with many steps.
  - Output keeps flowing without having to detect a failure of the starting server.
  - Sessions survive rolling deploys.
- **Cons:**
  - Reconnecting between an abort and the finish replays the abort.
  - Runs that use call-time outputProcessors or process-local pubsub still fall back to relay.
  - Requires a run-log store and pubsub infrastructure, which raises operational complexity.
- **Best suited for:** mobile and unreliable-network clients, long agent runs lasting tens of minutes, and environments where execution is distributed across multiple worker nodes.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - PR #29520: resuming by the count of received updates attaches too early, repeating updates, and the drift grows by one per completed step. It reproduced at 16 of 28 truncation points in a 3-step loop.
    - PR #32454: "make it so nobody needs to notice that the server died." The path changed from before `worker → run stream → starting server relay → thread stream` to after `worker → thread stream, then run stream`. The background was cases in beta where runs were abandoned for 35 and 73 minutes.
  - 🧠 **AI Code Inference:**
    - Because the model uses **a server-assigned position in an append-only log as the cursor** instead of client-side counting, it achieves near-exactly-once resume in the same way as a Kafka consumer offset.
    - While removing the relay, the authors still kept an exception path for state that lives only in one server's memory, such as call-time processors. This looks like a conservative choice, favoring consistency (guaranteed processor application) over availability (direct publishing).

---

### Approach D. Google Gemini CLI — Separating cancel from disconnect, and classifying "recoverable stream errors" (partial coverage)

> ⚠️ The data collected for Gemini CLI mainly targets Chapter 05 (retries) and Chapter 16 (MCP). The only evidence that directly touches 18-01 is **PR #28316 (cancellation handling)** and **`RECOVERABLE_STREAM_ERRORS`**. This section analyzes only within that scope.

- **Flow:**
  `(cancellation) track concurrent execution loops with a per-taskId Set<AbortController> → abort all on cancel → cleanup guaranteed by try...finally in the setup phase → explicit user cancel transitions to canceled; socket-drop abort transitions to resumable input-required`
  `(stream error) if a model-output anomaly in the subagent loop belongs to RECOVERABLE_STREAM_ERRORS, recover on a path separate from infrastructure retries, with a GRACE_PERIOD_MS (1 minute) grace window`

- **Key implementation details:**
  - `RECOVERABLE_STREAM_ERRORS` = `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, `THINKING_ONLY_RESPONSE`, `NO_RESPONSE_TEXT`, `NO_FINISH_REASON`, `MAX_TOKENS_EXCEEDED`. Among these, `THINKING_ONLY_RESPONSE` **classifies as an error type** the same family of model defect as Dify's think-tag problem.
  - Infrastructure errors are judged by `isRetryableError`. It excludes 400 and retries only 429/499/5xx, with `DEFAULT_MAX_ATTEMPTS = 10` and backoff from 5 to 30 seconds.
  - **Semantic separation of cancellation.** "Stopped because the user wanted it (canceled)" and "stopped because the network dropped (input-required, resumable)" are kept as different states.

- **Implementation code:**
  - [local-executor.ts (L118-L127)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L118-L127) — `GRACE_PERIOD_MS` / `RECOVERABLE_STREAM_ERRORS`
  - [retry.ts (L191-L235)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/utils/retry.ts#L191-L235) — `isRetryableError`
  - (The a2a-server cancellation code from PR #28316 has no line information in the input, so its link is omitted)

- **Pros:**
  - Ghost execution and unhandled rejections are prevented structurally with `Set<AbortController>` and `try...finally`.
  - Resumability is signaled differently depending on the cancellation reason.
  - Model output defects are not mixed with infrastructure errors.
- **Cons:**
  - The fix is scoped to the a2a-server path.
  - Transport-level recovery, such as a stream resume offset, is not evidenced in this data.
- **Best suited for:** CLI and agent-server architectures where multiple execution loops (e.g. subagents) attach concurrently to a single task and cancellation cleanup must be guaranteed.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - PR #28316: there was "ghost execution" where the execution stream did not end after cancellation, along with race conditions, memory leaks, and unhandled rejections that killed the server. The fix introduced a per-taskId `Set<AbortController>` and try...finally, and spelled out the state transitions that distinguish canceled from input-required.
    - Comment at retry.ts L219: 400 is explicitly not retried.
  - 🧠 **AI Code Inference:**
    - Holding controllers in a `Set` rather than a single value acknowledges that one task can have several execution loops at once (e.g. duplicate execution during retries or reconnects).
    - Treating model output anomalies as a separate set appears to reflect that a corrective prompt is more effective for such errors than resending the identical request.

## 3. Tracing Issue · PR Decisions

### 3-1. Mastra: "Who decides the resume cursor?" → "Who publishes?"

```mermaid
flowchart LR
  A["PR #29520 problem: client computes offset from received count"] --> B["Non-delivered log entries cause drift of 1 per step, reproduced at 16 of 28 points"]
  B --> C["Decision: attach index to every update, resume at index + 1, keep offset semantics"]
  C --> D["PR #32454 problem: only the starting server relays, runs abandoned for 35 and 73 minutes when it dies"]
  D --> E["Decision: the server that runs the step publishes directly to the thread stream"]
  E --> F["Remaining limits: duplicate abort without index, runs with call-time outputProcessors keep relay"]
```

- [PR #29520](https://github.com/mastra-ai/mastra/pull/29520) — fix: index observe chunks for resume (COR-1506)
  - 📌 **Developer Evidence:** The drift grows by one per completed step. The fix was to ship the index without changing the meaning of offset. As a remaining limit, an abort without an index does not move the resume point, so reconnecting between the abort and the finish delivers the abort twice.
  - 🧠 **AI Code Inference:** Adding an index instead of changing the offset's meaning preserves **backward compatibility with existing clients**. This bug only surfaces in multi-step runs, so a single-turn test would likely not have caught it. It is also worth noting that "exhaustive testing of truncation points" was the validation methodology that exposed the problem.
- [PR #32454](https://github.com/mastra-ai/mastra/pull/32454) — let every server that runs an evented agent step write its output to the thread stream
  - 📌 **Developer Evidence:** The goal was to make it so "nobody needs to notice that the server died." The default durable engine, process-local pubsub, agents with their own pubsub, and runs with call-time outputProcessors keep the relay. The PR label is `status:changes-requested`, so it is not yet finalized.
  - 🧠 **AI Code Inference:** Choosing a **topology that needs no failure detection** over failure detection (heartbeat + failover) is a design that avoids the false positives and false negatives of failure detectors in distributed systems altogether.

### 3-2. Vercel AI SDK: From parallel tool calls to the approval protocol

```mermaid
flowchart LR
  A["PR #734: OpenAI tool_calls enable parallel calls in one response"] --> B["Parallel tool_calls support, Svelte first"]
  B --> C["PR #11110: OpenAI MCP tool approval disconnected from the SDK approval flow"]
  C --> D["Decision: parse mcp_approval_request, return mcp_approval_response"]
  D --> E["Remaining limits: warning system for other providers deferred to a follow-up PR"]
```

- [PR #734](https://github.com/vercel/ai/pull/734) — Tool Calling and Parallel Function Calling
  - 📌 **Developer Evidence:** Once a single response could contain multiple function calls, parallel support was added starting with the Svelte implementation. Extending and testing it for other frameworks was requested in review.
  - 🧠 **AI Code Inference:** Today's `toolCallsToExecute` queue and `mapWithConcurrency` structure appear to generalize the "one step = N calls" premise that arose at this point.
- [PR #11110](https://github.com/vercel/ai/pull/11110) — feat(openai): MCP tool approval
  - 📌 **Developer Evidence:** Changed the spec and flow so that responses from provider-executed tools can be passed through. The reviewer requested tests in generate-text.ts and stream-text.ts.
  - 🧠 **AI Code Inference:** Because approval events were standardized as stream parts (`tool-approval-request/response`), provider-executed tools and local tools render with the same UI components. The later addition of HMAC signing (`experimental_toolApprovalSecret`) appears to belatedly close the forgery attack surface created by a structure that "sends approvals back in client history." The PR that introduced signing is not in the input data.

### 3-3. Gemini CLI: The semantics of cancellation

```mermaid
flowchart LR
  A["PR #28316 problem: execution loop continues after cancel, ghost execution"] --> B["Race conditions, memory leaks, unhandled rejection crashes"]
  B --> C["Decision: per-taskId Set of AbortControllers and try finally"]
  C --> D["State separation: user cancel is canceled, socket drop is input-required"]
  D --> E["Remaining limits: a2a-server only, no linked issue"]
```

- [PR #28316](https://github.com/google-gemini/gemini-cli/pull/28316)
  - 📌 **Developer Evidence:** Spelled out a state-transition design that distinguishes user cancellation (canceled) from socket disconnect (input-required, resumable). The label is `status/need-issue`.
  - 🧠 **AI Code Inference:** This distinction solves at the **task state-machine layer** the "resume" problem that Mastra and Vercel solve at the transport layer. If a socket drop is treated as canceled, then no matter how sophisticated the resume protocol is, the server has already discarded the task.

### 3-4. Dify: Evidence status
- 📌 **Developer Evidence:** There is no explicit mention in the collected PR/Issue data. However, a comment in think_tags.py references issue #41558.
- **Suggested search keywords for further research:** `think tag unclosed tool call`, `agent_v2 tool activity`, `ResponseStreamFilter pause resume`, `redact bearer token persistence`.

## 4. Technical Comparison and Selection Criteria

| Criterion | Vercel AI SDK | Dify | Mastra | Gemini CLI (partial) |
|---|---|---|---|---|
| Core mechanism | TransformStream immediate forwarding + tool queue + four approval branches (HMAC) + WebSocket send/resume/abort frames | Backend events → immutable `WorkflowAgentToolActivity` projection + `ThinkStreamState` repair | Append-only run-log index cursor + direct worker publishing | `Set<AbortController>` cancellation cleanup + `RECOVERABLE_STREAM_ERRORS` classification |
| Decision criteria / trigger | `isStreamRetryAttemptBoundaryPart`, `model-call-end` + `isToolExecutionAllowedFinishReason`, `resolveToolApproval` result | Tool state transitions (STARTED~NOT_EXECUTED), `_TOOL_FIELD_LIMIT` 16KB, sanitizer depth 16 | `offset = lastIndex + 1`, run-completed from the server that handles run termination | Cancellation initiator (user vs. socket), error-type set |
| Processing time | Chunks forwarded on arrival; tools run in a batch after the model call ends | Projected on event receipt; masked on persistence | Published during step execution; log replayed on reconnect | At cancellation signal; at stream error occurrence |
| Original re-referenceability | Full-replay resume (only if a server buffer exists), otherwise `no-active` | Not possible (in-memory, lost on crash); persisted copy is truncated and masked | Possible (run log and snapshots exist in storage) | Task can be resumed if in input-required state |
| Additional LLM call cost | None (only the model re-call on retry) | None | None (reconnect replays the log) | Corrective re-request cost for recoverable errors |
| Expected risks / failure modes | Forged approval replay if secret is unset, quota overruns from unlimited concurrency, full retransmission of long responses | Regex masking misses, alteration of intentional `<think>` text, loss of in-progress state on crash | Duplicate abort delivery, misreading index gaps, residual relay exception path | Not applied outside a2a, perceived latency from 10 retries |

**Architecture selection guide (If-Then):**

- **If** tools have non-idempotent side effects such as payments, deployments, or deletions, and the model stream can be retried → **Then** follow Vercel: *make the retry boundary a stream type and defer tool execution until the model call ends.* Allow execution during streaming only for idempotent tools.
- **If** HITL approval is carried through the conversation history sent by the client → **Then** attach a server signature (HMAC) to approval requests, and **never sign denied calls**.
- **If** runs take several minutes or longer, or client networks are unstable → **Then** follow Mastra and *use a server-assigned log position as the cursor.* Client-side counting is forbidden.
- **If** the execution node and session node differ in a distributed architecture → **Then** consider first a topology in which the execution node writes directly to the session stream instead of relaying.
- **If** you mix several reasoning models and must keep execution records as audit logs → **Then** separate the live and persisted paths as Dify does, and perform think repair on the server.
- **If** you are designing cancellation UX → **Then** like Gemini CLI, keep "user cancel" and "connection drop" as different states, and track the AbortControllers of all execution loops as a set.
- **Recommended hybrid:** Vercel's boundary part and deferred execution for the execution layer, Mastra's index cursor for the transport layer, Dify's projection and repair for the presentation layer, and Gemini's canceled/input-required split for task state. The four layers are independent of one another, so they can be adopted incrementally.

## 5. Applying This to Your Project (Experiment Design)

**Scenario:** An internal **incident analysis (RCA) agent**.
- A user requests "analyze the cause of the payment API p99 spike."
- The agent performs the following 6–10 steps with a reasoning model: query metrics → search logs → look up deploy history → form hypotheses → propose rollback.
- The final step's `rollback_deploy` tool is a non-idempotent tool that requires human approval.
- Engineers connect from laptops over VPN, and the server runs on three or more instances with rolling deploys.

**Experimental arms:**
- **Baseline (A):** A single SSE connection. Tools execute as soon as a tool-call chunk arrives. On reconnect, the request restarts from the beginning, and cancellation is just closing the connection.
- **Candidate B (Vercel approach):**
  - Add a retry-boundary part.
  - Run tools in a batch at `model-call-end`, limited with `toolCallConcurrency = 3`.
  - Apply user-approval + HMAC signing to `rollback_deploy`.
  - Use WebSocket full-replay resume.
- **Candidate C (Mastra approach):** Append to a run-log store (e.g. Redis Streams) with an index attached. Reconnect uses `offset = lastIndex + 1`, and workers publish directly to the session stream.
- **Hybrid (D):**
  - The execution layer follows B.
  - The transport layer uses C's index cursor. Fill the WebSocket `sequence` with the log index and actually send `lastSequence` on resume.
  - The presentation layer applies Dify-style `run_id:tool_call_id` projection and think repair.
  - The state layer separates canceled / input-required.
  - Assign an index to abort updates as well to eliminate duplicates.

**Metrics and falsifiable hypotheses:**

| # | Hypothesis | Metric | Falsification condition |
|---|---|---|---|
| H1 | With stream-retry injection (provider 5xx injected at 10% probability), B and D show **0 duplicate tool executions**, while A shows 1% or more | Number of duplicate (run_id, tool_call_id) pairs in tool execution logs | Even one duplicate occurs in B/D |
| H2 | When reconnecting at every chunk-boundary truncation point of an 8-step run (borrowing the exhaustive-truncation methodology from Mastra PR #29520), C/D show 0 duplicates and 0 losses, while A/B show 0 losses via full replay but **retransmit 5x or more bytes than D** | Number of duplicate/lost events, retransmitted bytes per reconnect | D shows duplicates or losses, or B's retransmission volume is less than 2x D's |
| H3 | During rolling deploys (starting server terminated), C/D receive run-completed events at 99% or more, while A is below 50% | run-completed reception rate, duration of abandoned runs | C/D reception rate < 95% |
| H4 | B/D's deferred tool execution **does not increase p95 latency to the final answer by more than 15% versus A** | End-to-end p95, time-to-first-token | p95 increase exceeds 15% (in which case consider early execution limited to idempotent tools) |
| H5 | When forged approvals are injected (replaying an approval from a previous session), B/D reject 100% | Number of successfully executed forged approvals | Even one executes |
| H6 | Within 10 seconds after cancellation, the number of remaining execution loops is 0 for D and greater than 0 for A | Number of live AbortControllers/coroutines, memory growth | Ghost execution observed in D |

## 6. Applicability and Remaining Limits

**Edge cases the open-source projects have not yet solved:**
- **Reconnecting during tool execution.** Vercel runs tools after `model-call-end`, but if the client disconnects mid-execution, resume needs a server buffer to rely on. Without one, it ends with `no-active` and the in-progress tool result cannot be seen.
- **Idempotency of abort.** Mastra still delivers duplicates because abort carries no index, and Vercel has no compensation logic to undo side effects the server has already executed after an abort frame is sent.
- **Crash durability vs. lightness.** Dify's projection is in-memory, so progress state vanishes on a crash. Mastra gains durability but depends on storage and pubsub. Neither offers a middle ground (e.g. persisting only boundary events).
- **Ordering among concurrent tools.** `mapWithConcurrency` does not guarantee side-effect ordering. For tool groups where order matters (read → write), users must set `toolCallConcurrency = 1` themselves.

**Production adoption checklist:**
1. ☐ Is there an **explicit boundary event** between a retried stream and non-idempotent tool execution? Have you added a second layer of server-side duplicate-execution protection keyed on the tool execution key (run_id + tool_call_id)?
2. ☐ Is a **server signature** (e.g. `experimental_toolApprovalSecret`) configured for HITL approval? Is it ensured that denied calls are not signed?
3. ☐ Is the resume cursor a **server-assigned log position**? Is the client counting anything? Does the client handle index gaps as normal?
4. ☐ Do you distinguish cancellation into **user cancel / connection drop**? Do you track every AbortController of a task and clean up in `finally`?
5. ☐ Do you normalize **model output defects** such as an unclosed `<think>` or `THINKING_ONLY_RESPONSE` on the server? Do persisted logs have secret masking and size limits (16KB, depth 16, etc.)?

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. "Running a tool immediately while the model is still streaming would reduce latency. Why do you think Vercel deferred it until `model-call-end`?"**
- **Thinking point:** The trade-off between latency and exactly-once execution.
- A stream can be retried (idempotent). A tool can have side effects (non-idempotent). If you execute during streaming, the tool-calls from an attempt before the retry boundary have already run and cannot be undone.
- The combination of `model-call-end` + `isToolExecutionAllowedFinishReason` + `splice(0)` establishes the invariant "only calls from a completed attempt, and only once."
- Bonus answer: cite the mismatch between the comment at L245-247 and the code (`await`) as a trace of a policy change, and propose "execute early only tools marked idempotent" as an improvement.

**Q2. "Why shouldn't the client send the number of messages it has received as the offset when reconnecting?"**
- **Thinking point:** Ownership of the cursor. Mastra PR #29520 is the answer.
- The server log contains entries that never reach the client (iteration-complete, ownership markers). So "received count" and "log position" drift apart by 1 per step, and the drift accumulates with more steps. It reproduced at 16 of 28 truncation points in a 3-step loop.
- The fix is to ship the server-assigned index and resume at `index + 1` (the same model as a Kafka offset).
- Mention the limit too: a synthesized abort without an index is delivered twice, so control events need positions as well.

**Q3. "Why isn't the HMAC signature attached to denied calls? What happens if you omit the secret and have no approval signature?"**
- **Thinking point:** The security boundary of a stateless design that entrusts state to the client.
- The approval result comes back in the next request's conversation history. The signature is proof that "the server issued this approval request," so if a denied call carries a signature, an attacker could reconstruct that record as approved and replay it (comment at L150-152).
- If no secret is configured, the signature is omitted and the system is exposed to forged approvals.
- An alternative is a server-side approval-state store. That is simpler from a security standpoint but incurs horizontal-scaling and session-affinity costs. You should explain this trade-off.

**Q4. "In a distributed environment, if the server that started the run dies, how would you keep the stream alive? Couldn't you detect it with a heartbeat and fail over?"**
- **Thinking point:** A topology that eliminates failure detection itself.
- Instead of adding a failure detector, Mastra PR #32454 switched to a structure where "the server that ran the step writes directly to the thread stream." In the developers' words, it makes it so "nobody needs to notice that the server died."
- Heartbeat failover can produce both false positives (judging a live server dead and double-relaying) and false negatives (35- and 73-minute abandonment).
- However, transformation logic that lives only in one server's memory, such as call-time outputProcessors, would be skipped under direct publishing, so the relay was kept. Close with the conclusion: **"where the state lives determines the topology."**
- Mentioning Gemini CLI's canceled / input-required split as well shows that both transport recovery and task-state recovery are needed to be complete.
