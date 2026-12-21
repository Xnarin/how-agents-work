---
chapter: "05"
chapter_title: "Error Recovery"
problem_id: "05-01"
title: "Distinguish Transient Infrastructure Errors from Logical Tool Failures and Recover from Each Differently"
repos: [browser-use, cline, opencode, pydantic-ai]
tags: [error-classification, retry-budget, exponential-backoff, transient-error, model-retry, mcp-resilience]
---

# Chapter 05. Error Recovery — Problem 01. Distinguish Transient Infrastructure Errors from Logical Tool Failures and Recover from Each Differently

> **Core question:** How do you recover from a failed tool execution?

## 1. Problem Statement

In an agent loop, "failure" falls into two completely different categories.

| Category | Examples | Right owner | Right handling |
|---|---|---|---|
| **Transient infrastructure error** | 429 Rate Limit, 5xx, `overloaded`, dropped connection, stream timeout | **The system (runtime)** | Back off, then retry the identical request. The model doesn't need to know about the failure. |
| **Logical tool failure** | File not found, bad arguments, nonexistent resource, syntax error | **The model (agent)** | Feed the failure back to the model so it changes strategy. Repeating the same call verbatim is wrong. |
| (Edge case) Structural failure | Context window exceeded, content filter block, auth failure, HTTP 501 | **System + user** | Retrying yields the same result. Needs a separate path: compaction, termination, or user guidance. |

Mixing the two causes the following failures.

1. **Treating a transient error as a logical failure:** A 429 enters the model context as a "tool failure." The model abandons a perfectly good plan and tries a bogus alternative. More commonly, the SDK's default retries (usually 2–3) run out and **the entire run terminates**. In a long-running task, a browser session and working state built up over tens of minutes vanish in a single rate-limit burst. browser-use PR #6710 addresses exactly this problem.
2. **Treating a logical failure as a transient error:** The agent re-requests a nonexistent file path with exponential backoff, over and over. Latency grows and the result stays the same. If you retry a content-filter block the same way as an "empty response," every attempt returns the same result and only the bill grows.
3. **Choosing the wrong retry unit:** If you retry the "whole turn" when only the model request should be retried, tools with side effects that already ran (file writes, clicks, payment API calls) get **executed twice**.
4. **Designing timeouts badly:** If a blanket timeout cuts off a streaming request, the response is discarded but the provider bills in full. A case recorded in a browser-use comment is `$1.84 billed vs cost_usd $0.0074`.

The problem boils down to three questions. **Who classifies?** (runtime exception type / HTTP code / tool author). **What gets retried?** (one inference / one MCP call / the model's next action). **What gets preserved?** (session, history, browser, files).

---

## 2. Anatomy of Each Open-Source Approach

The four repos solve this problem at **different layers**. Keeping that in mind makes the comparison easier.

- **browser-use:** the model request layer and the execution sandbox (REPL worker) layer
- **Cline:** the model request layer and the context/content policy layer
- **OpenCode:** the tool transport (MCP client) layer
- **PydanticAI:** the tool semantic layer. The tool author declares the nature of a failure.

### Approach A. Browser Use — "An independent 11-attempt budget per inference + kill only the hung cell and preserve state"

- **Flow:**
  `Model request raises → classify via isinstance(e, TRANSIENT) or an in-body HTTP 200 failed code ∈ TRANSIENT_FAILED_CODES → accumulate rate_limit_attempts (including the SDK's initial attempt, cap RATE_LIMIT_ATTEMPTS=11) → after the first attempt, turn off SDK retries and re-request only the failed inference with backoff → on success, the next turn gets a fresh budget`
  `(separate path) cell timeout → _kill_tree SIGKILLs the worker process group → worker restarts → RESTARTED message tells the model "only Python variables were lost" → _head(path) recovers partial output`

- **Key implementation details:**
  - `TRANSIENT = (ModelRateLimitError, ModelUnavailableError, ModelServerError, ModelConnectionError)`: transience is determined by exception **type**.
  - `TRANSIENT_FAILED_CODES = {server_error, overloaded, request_timeout, upstream_stream_failed, model_request_failed}`: gateway responses that arrive as HTTP 200 but carry a failure code in the body are also treated as transient. A classifier that only looks at status codes misses these.
  - `RATE_LIMIT_ATTEMPTS = 11`: restores the 0.13.14 resilience of "1 initial attempt + 10 retries" in 1.0. The budget is **per inference** and resets on success.
  - The `Session` fields `sdk_attempts`, `prior_attempts`, `rate_limit_attempts`, and `provider_retried` **sum SDK-internal retries and loop retries into a single budget**. `provider_retried` tracks one provider retry per run.
  - Timeouts have two tiers: `MODEL_TIMEOUT_S = 300` and `STREAM_TIMEOUT_S = 930`. The stream timeout is separate so that a streaming turn isn't cut by a blanket 300-second limit.
  - Cell failure handling: `_kill_tree / _end_worker / kill_workers` tear down the worker and its child processes wholesale, by process group on POSIX and by job object on Windows. This keeps zombie Chrome helpers and subprocesses from lingering.

- **Implementation code:**
  [loop.py (L106-L127)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L106-L127) · [loop.py (L159-L164)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L159-L164) · [session.py (L54-L54)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L54-L54) · [session.py (L222-L258)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L222-L258)

- **Strengths:**
  - Only the failed **inference** is retried, so tools (cells) that already ran are not executed twice.
  - The browser session and tool history survive, so a rate-limit burst doesn't end a long-running task.
  - A hung cell doesn't kill the whole run. Files, checkpoints, and the browser survive.
- **Weaknesses:**
  - Python variables are lost on restart, so the model must rebuild its state. That costs extra steps and tokens.
  - It relies on a **whitelist** of 4 exception types and 5 failure codes. If a provider introduces a new code, it is misclassified as non-transient and the run ends early.
  - Accumulated retries (up to 11) raise gateway billing.
- **Good fit:** Gateways with frequent rate limiting, multi-tenant provider environments, and long-running tasks (tens of minutes or more) that execute scripts against unstable web pages.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - loop.py L106 comment: *"0.13.14: one initial request plus ten retries, including the SDK"*. This states that 11 is meant to preserve the measured resilience of the previous version.
    - loop.py L111-114 comment: states that in-HTTP-200 `request_timeout` and `upstream_stream_failed` are transient and **not billed**. That is the rationale for retries being cheap.
    - loop.py L119-122 comment: records the case where a blanket 300-second cut severed a streaming turn that was billed in full (`$1.84 billed vs cost_usd $0.0074`), which led to introducing `STREAM_TIMEOUT_S = 930`.
    - session.py L1 docstring: *"Kill-and-restart on timeout; files and the browser survive."*
    - PR #6710 body: *"Keep the browser session and tool history intact. A successful inference gives the next turn a fresh budget."*
  - 🧠 **AI Code Inference:**
    - The runtime owns the infrastructure layer (model request retries). The logical layer (cell failures) is handed to the model to retry on its own within `max_steps`. The structure appears to have removed 0.x's runtime-side failure counter such as `max_failures` (see the REMOVED notice in service.py) and delegated logical-failure judgment to the model.
    - Splitting state into a **persistent layer** (files, browser) and a **volatile layer** (Python variables) is a strategy to minimize recovery cost. Expensive state (a logged-in browser) lives outside the process, and only cheap state (variables) is sacrificed.
    - "Per-inference budget + reset on success" treats only **consecutive failures** as fatal and absorbs sporadic failures indefinitely. However, no total retry cap for the whole run is visible at this level.

---

### Approach B. Cline — "Retry only retryable errors with 3 exponential-backoff attempts; route structural failures to dedicated terminal messages"

- **Flow:**
  `Model request fails → classify with classifyProviderError → if isRetryableProviderError=true, retry up to 3 times with exponential backoff (1s base, 15s cap)`
  `→ on context overflow (ContextWindowOverflowError), re-run prepareTurn with overflowRecovery=true (compact, then retry)`
  `→ no history left to compact: CONTEXT_WINDOW_OVERFLOW_NOTHING_TO_COMPACT_MESSAGE`
  `→ still failing after compaction: CONTEXT_WINDOW_OVERFLOW_RECOVERY_FAILED_MESSAGE`
  `→ content filter block: CONTENT_FILTER_EMPTY_TURN_MESSAGE (no retry guidance)`

- **Key implementation details:**
  - `PROVIDER_ERROR_MAX_RETRIES = 3`, `PROVIDER_ERROR_RETRY_BASE_DELAY_MS = 1_000`, `PROVIDER_ERROR_RETRY_MAX_DELAY_MS = 15_000`. These are conservative, so even in the worst case the total wait stays within tens of seconds.
  - `isRetryableProviderError` is a **whitelist**. It retries only rate limits, 5xx, and network errors, and does not retry auth, context-overflow, or other client errors.
  - Context overflow is "not retryable" but not "unrecoverable." It is promoted to a dedicated error class, `ContextWindowOverflowError`, and routed to a **different recovery mechanism**: compaction. Rather than resending the same request, it transforms the request (compacts it) and then retries.
  - Empty responses and content-filter blocks get different terminal messages. The surface symptom (an empty turn) is the same, but the action the user should take is the opposite.

- **Implementation code:**
  [agent-runtime.ts (L61-L133)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L133)

- **Strengths:**
  - Each error type has its own recovery path: retry, compact-then-retry, or immediate termination with user guidance. No retry cost is wasted.
  - Well-behaved providers stay on the "single-request path." The retry logic adds no overhead to the normal path.
  - Users get precise guidance. "Try again" and "change your prompt" are distinguished.
- **Weaknesses:**
  - Three retries is roughly the same situation browser-use PR #6710 flagged: "three consecutive 429s end the run." It may be insufficient in heavily rate-limited environments.
  - Classification accuracy depends on each provider's error format. The classification logic needs touching every time a new provider is added.
- **Good fit:** IDE-style agents where users pick among multiple LLM providers themselves, and human-in-the-loop (HITL) environments where a person is present to read and act on terminal messages.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - agent-runtime.ts L77-86 comment: *"Retrying only transient errors — and never auth, context-overflow, or other client errors (see isRetryableProviderError) — keeps well-behaved providers on their existing single-request path"*
    - agent-runtime.ts L93-99 comment: *"Terminal message for a turn the provider blocked. Kept separate from the generic empty-response text because the two call for opposite user action: an empty response is worth retrying, a filtered one reproduces every time."*
    - Issue/PR: No explicit mention in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - The `PROVIDER_ERROR_RETRY_MAX_DELAY_MS = 15_000` cap looks like a compromise between the wait an IDE user will tolerate and rate-limit recovery time. In a product with a human at the screen, a multi-minute backoff looks like a hang.
    - Taking context overflow out of the retry set and sending it down the compaction path means it is recognized as a **structural failure that reproduces deterministically unless the input changes**.
    - The three-way split by "retry value" (worth retrying / worth retrying after transforming the input / not worth retrying) is effectively the design principle.

---

### Approach C. OpenCode — "Judge transience with HTTP semantics at the MCP transport layer + reinterpret 404/410 based on connection state"

- **Flow:**
  `MCP tool call (McpClient.callTool) → isTransient(error) check → HTTP 408/429/5xx (excluding 501) or a network TypeError triggers a Schedule-based retry`
  `→ anything else (ToolCallError, NotFoundError, etc.) fails immediately and is returned to the LLM as an error result`
  `→ a 404/410 after connection is reinterpreted as "a server restart that forgot the session" (connected flag)`
  `→ McpLifecycle.advance() handles state transitions in a single function and emits a ToolsChanged event when the tool list changes`

- **Key implementation details:**
  - `isTransient()`: treats 408 (Request Timeout), 429, and 5xx as transient. **501 (Not Implemented) is the exception.** It reflects HTTP semantics rather than judging by status-code range.
  - Node/Bun `fetch` throws network failures as a `TypeError` (carrying a system error code). The code handles this runtime quirk directly.
  - **The same status code means different things in different contexts.** A 404 before connecting means "the server or endpoint doesn't exist." A 404/410 after connecting means "the server restarted and forgot the session." The `connected` flag distinguishes them.
  - Timeout tiers:
    - `DEFAULT_STARTUP_TIMEOUT = 30,000 ms`
    - `DEFAULT_CATALOG_TIMEOUT = 30,000 ms`
    - `DEFAULT_EXECUTION_TIMEOUT = 12 hours`
    - `ATTACHED_EXECUTION_TIMEOUT = 10 minutes`
    - `STARTUP_GRACE_MS = 2,000 ms`
    - `FALLBACK_LIST_TIMEOUT = '5 seconds'`
    - `ProbeTimeout = 5,000 ms`
  - `STARTUP_GRACE_MS`: when the model is called, wait 2 seconds for MCP servers that are still connecting. It prevents the false logical failure "the tool doesn't exist."

- **Implementation code:**
  [client.ts (L79-L111)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/client.ts#L79-L111) · [index.ts (L143-L159)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/index.ts#L143-L159) · [index.ts (L173-L177)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/index.ts#L173-L177)

- **Strengths:**
  - Transience is judged at the **tool-call level**. It absorbs flaky remote tool servers independently of model-request-layer retries.
  - The `connected` flag lets it reinterpret 404/410 correctly. A "server restart" doesn't get misreported to the model as the logical failure "resource not found."
  - Collecting state transitions in one place (`advance()`) reduces race conditions in recovery paths such as reconnection and tool-list changes.
- **Weaknesses:**
  - How 4xx codes such as 400 and 403 are handled isn't explicit in `isTransient()`. It implicitly relies on the default of "non-transient."
  - A 12-hour `DEFAULT_EXECUTION_TIMEOUT` is very long. A hung remote tool can hold resources for a long time.
  - If a server that has been down longer than `REPLAY_LIMIT_MS` (1 hour) reconnects, the event backlog isn't fully replayed, so events can be lost.
- **Good fit:** Environments where internal remote MCP servers (logs, metrics, ticketing, etc.) frequently go down for deploys or restarts, and environments integrating third-party MCP servers that require OAuth.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - client.ts comment (L104-L110): *"Overloaded or restarting servers and dropped connections usually recover within a second. Fetch reports network failures as a TypeError carrying a system error code. 501 means the server will never support the request."*
    - index.ts comment (L130-L132): *"Set once the server connects: a remote server's 404 or 410 after that is a restart that forgot the session, not a server that's gone."*
    - Issue/PR: No explicit mention in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - The observation that servers "usually recover within a second" appears to justify the short retry schedule. Model rate limits (recovery in tens of seconds to minutes) and MCP server restarts (recovery in seconds) have different recovery-time distributions. The implicit judgment is that retry policy should be separated by layer.
    - `STARTUP_GRACE_MS` (2 seconds) is a race-condition mitigation. It stops "infrastructure not ready yet" from leaking to the model as the logical fact "the tool doesn't exist."
    - The `ServerEntry.tagged` cache is rebuilt only when the tool list changes. This appears intended to cut tool-schema serialization cost in environments with frequent reconnects.

---

### Approach D. PydanticAI — "The tool author declares the nature of a failure via exception type: ModelRetry vs ToolFailed"

- **Flow:**
  `Exception raised in a tool / args validator / after_tool_execute hook`
  `→ ModelRetry(message): appends retry/correction instructions and feeds back to the model → deducts from the per-tool retry budget → raises ToolRetriesExceeded when exhausted`
  `→ ToolFailed(message): passes only a failed tool result, no retry instructions, no budget consumed → repetition is bounded by run-level UsageLimits`
  `→ __get_pydantic_core_schema__ (de)serializes with kind 'model-retry' / 'tool-failed' → crosses the durable execution boundary`

- **Key implementation details:**
  - The exception hierarchy splits along two axes.
    - **Infrastructure axis:** model-layer exceptions such as `ModelRateLimitError`, `ModelTimeoutError`, and `ModelServerError`
    - **Logic axis:** `ModelRetry`, `ToolFailed`, `ToolRetriesExceeded`, `OutputRetriesExceeded`
  - `ModelRetry` is a "failure that might be fixed." Use it for things like a malformed date or a nonexistent enum value; it tells the model to try again along with correction instructions.
  - `ToolFailed` is a "failure that calling again won't fix." Use it for a missing resource or a definitive upstream error. It states the fact and attaches no retry instruction. Because it **doesn't consume budget**, the model keeps room to route around via another tool or path.
  - `ModelRetry._pydantic_ai_held_to: tuple[str, Authority] | None`: a field that tracks which party (authority) a retry request is attributed to.
  - Both exceptions serialize through pydantic core schema, so the meaning "retry request vs terminal failure" is preserved even across a Temporal activity boundary.
  - Architecture-level safety nets: `UsageLimits` (default `request_limit=50`), per-category `AgentRetries`, and `deadline`/`RunTimedOut`.

- **Implementation code:**
  [exceptions.py (L95-L138)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L95-L138) · [exceptions.py (L141-L188)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L141-L188) · [exceptions.py (L36-L92)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L36-L92)

- **Strengths:**
  - The **tool author**, who knows best what kind of failure occurred, declares it explicitly. There is no risk of heuristic-classifier misclassification.
  - Terminal failures don't eat into the retry budget. A single "file A not found" doesn't reduce later chances for legitimate corrective retries.
  - Because the exceptions are serializable, their meaning is preserved in durable execution engines too.
- **Weaknesses:**
  - If the tool author picks wrong, it misbehaves as written. For example, if a transient error is thrown as `ToolFailed`, the model sees a healthy tool as "broken" and routes around it.
  - Repeated `ToolFailed` isn't stopped by the retry budget, so you must also set `UsageLimits`.
  - Automatically retrying a transient infrastructure error inside a tool (e.g., a 429 from an external API the tool calls) with backoff is outside this mechanism's scope. The tool author has to implement it.
- **Good fit:** Agents with many tools that touch external APIs and resources, where failures fixable by correcting arguments are mixed with definitive ones. Also organizations where the tool team and agent platform team are separate and you want to enforce failure semantics through a contract.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `ModelRetry` docstring: *"For a terminal failure the model should see but not retry, raise ToolFailed instead."*
    - `ToolFailed` docstring: *"unlike ModelRetry it does not prepend retry/correction instructions and does not consume the tool's retry budget. Bound repeated failures with UsageLimits at the run level instead."*
    - Issue/PR: No explicit mention in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - Infrastructure errors (the `ModelHTTPError` family) are model-layer exceptions, while a tool's logical failures are split into `ModelRetry`/`ToolFailed`. This solves 05-01's "transient vs logical" split **with the type system**.
    - The key contribution is splitting logical failures again into "correctable" and "terminal." The other repos mostly treat logical failures as one lump: "hand it to the model."
    - Defining `__eq__`/`__hash__` on the message looks intended for comparing exception identity in replay or tests. When a durable engine re-executes, it must recognize the same failure as the same failure to preserve determinism.

---

## 3. Tracing the Issue · PR Decision Process

The only real PR discussion in the input data is **browser-use PR #6710**. It is a good case study showing empirically where, how many times, and in what unit transient-error retries should happen.

```mermaid
flowchart LR
  A["Problem: three consecutive 429s exhaust SDK default retries and end the run"] --> B["Existing limit: 0.13.14 recovered even from 10 consecutive 429s, but 1.0 regressed"]
  C["Alternatives: delegate to SDK retries vs loop-level per-inference retries"]
  B --> C
  C --> D["Adopted PR #6710: 11-attempt budget per inference including the SDK's initial attempt, then SDK retries off"]
  D --> E["Remaining limits: stop if wait exceeds 60s or delivery deadline has under 1s left; transports with their own retry loops are outside the budget"]
```

### PR #6710 — [fix(agent): recover from transient HTTP 429s after SDK retries](https://github.com/browser-use/browser-use/pull/6710)

- **Problem:** Three consecutive 429s exhausted the SDK's default retries and terminated the entire run. The previous version (0.13.14) recovered even from up to 10 consecutive 429s, so this is a **regression**.
- **Decisions:**
  1. The budget unit is **one inference**, not the run. It is 11 attempts, including the SDK's initial attempt.
  2. After the first attempt, **SDK retries are turned off.** If SDK retries and loop retries multiplied (e.g., 3 × 11 = 33), the budget would lose meaning, so a single party owns retrying.
  3. Only the failed inference is re-requested. The session and tool history are left alone.
  4. It honors explicit retry opt-outs, quota errors, and provider-requested delays.
  5. A successful inference gives the next turn a fresh budget.
- **Remaining limits:** Retrying stops if the provider-requested wait exceeds 60 seconds, or if less than 1 second remains before the delivery deadline. Transport layers with their own retry loops are left outside the budget, so their retry counts aren't controlled by this budget.

**Design intent:**
- 📌 **Developer Evidence:**
  - PR body: *"Keep the browser session and tool history intact. A successful inference gives the next turn a fresh budget."*
  - loop.py L106 comment: *"0.13.14: one initial request plus ten retries, including the SDK"*
- 🧠 **AI Code Inference:**
  - Honoring quota errors means distinguishing "per-minute limit exceeded" (transient) from "monthly quota exhausted" (permanent) even within the 429 family. It's a practical lesson that status codes alone don't finish 05-01's classification.
  - "Stop if the wait exceeds 60 seconds" and "stop if less than 1 second remains before the delivery deadline" bind retries inside a **time budget**. Combined with the delivery-only turn at the 90% budget mark, the intent appears to be that retries must not cost the chance to deliver the final result.
  - Turning off SDK retries applies the classic distributed-systems principle against retry amplification (multiplicative blowup from stacked retries) to the agent loop.

### Repos without PR data (Cline, OpenCode, PydanticAI)

No Issue/PR data was collected for these three repos. We only summarize the design decisions that can be confirmed from code comments.

| Repo | Decision confirmed in code | Keywords for further research |
|---|---|---|
| Cline | No retries for auth, context-overflow, or client errors. Content filter and empty response are separated | `isRetryableProviderError`, `OpenRouter "Provider returned error"`, `ContextWindowOverflowError`, `content filter retry` |
| OpenCode | Excludes 501. Interprets a post-connection 404/410 as a restart | `isTransient MCP`, `McpLifecycle advance`, `session not found 404 MCP reconnect`, `STARTUP_GRACE` |
| PydanticAI | Introduced `ToolFailed` to separate it from the retry budget | `ToolFailed`, `ModelRetry budget`, `ToolRetriesExceeded`, `UsageLimits tool failure loop`, `Temporal exception serialization` |

---

## 4. Technical Comparison and Selection Criteria

| Dimension | browser-use | Cline | OpenCode | PydanticAI |
|---|---|---|---|---|
| **Layer of operation** | Model request + REPL worker | Model request + context policy | MCP tool transport | Tool semantics (exception contract) |
| **Core mechanism** | `TRANSIENT` type tuple + `TRANSIENT_FAILED_CODES`, 11-attempt budget per inference, kill-and-restart | `isRetryableProviderError` whitelist, 3 exponential-backoff retries, dedicated overflow/filter paths | `isTransient()` HTTP-semantics judgment, `connected` flag, `McpLifecycle` state machine | `ModelRetry` (correctable, consumes budget) vs `ToolFailed` (terminal, no budget consumed) |
| **Decision criterion / trigger** | Exception type + failed code in HTTP 200 body | Provider error classification result | HTTP 408/429/5xx (excluding 501), `TypeError`, connection state | Exception type thrown by the tool author |
| **When handled** | Right after an inference request fails (inside the turn) / on cell timeout | Right after an inference request fails; overflow re-runs `prepareTurn` | Right after each MCP `callTool` failure | When the tool execution result is returned |
| **Retry cap** | `RATE_LIMIT_ATTEMPTS = 11` (per inference, reset on success) | `PROVIDER_ERROR_MAX_RETRIES = 3`, delay 1s–15s | Schedule-based (no cap stated in the input) | Per-tool retry budget, `UsageLimits` (`request_limit=50`) |
| **State preservation / source re-reference** | Preserves session and tool history. On restart, files and browser survive; only Python variables are lost | On overflow, compact then retry. Original `messages.json` is preserved separately | Re-establishes the session on reconnect; tool-list changes propagate via `ToolsChanged` | History retained; exception serialization preserved in durable engines |
| **Extra LLM call cost** | Transient errors re-request the same inference (up to 11 times). Cell restart adds state-rebuild steps | Up to 3 re-requests + a summarization call when compacting | MCP retries themselves make no LLM calls. Logical failures are handled in the model's next turn | A model re-call per `ModelRetry`. `ToolFailed` costs a turn in which the model finds a workaround |
| **Expected risk / failure mode** | Early termination if a new transient code isn't registered; accumulated retry billing | Rate-limit bursts that 3 retries can't cover; misclassifying OpenRouter generic errors | Implicit 400/403 handling, 12-hour execution timeout, event loss after 1+ hour of downtime | Tool-author misjudgment; `ToolFailed` repeat loops (if `UsageLimits` isn't set) |

### Architecture Selection Guide (If-Then)

1. **If** your model gateway is frequently rate-limited, tasks take tens of minutes or more, and you can't afford to lose intermediate state (browser login, long sessions)
   → **The browser-use approach.** Give each inference a generous budget, turn off SDK retries, and keep expensive state outside the process.
2. **If** it's an IDE/chat-style product where a human waits at the screen and users choose among multiple providers
   → **The Cline approach.** Keep responsiveness with a short backoff cap (15s) and few retries, and hand structural failures to the user as clear terminal messages.
3. **If** your tools are remote MCP servers that wobble frequently because of deploys or restarts
   → **The OpenCode approach.** Put an independent transience check at the tool-call layer and reinterpret status codes based on connection state.
4. **If** you have many tools, and the same "failure" is sometimes fixed by correcting arguments and sometimes never will be
   → **The PydanticAI approach.** Enforce `ModelRetry`/`ToolFailed` in the tool contract and cap with `UsageLimits`.
5. **If** you're designing a new production agent
   → **A hybrid is the default.** Separate three layers.
   - (L1) Model request layer: browser-use-style per-inference budget + Cline-style overflow/filter branching
   - (L2) Tool transport layer: OpenCode-style HTTP-semantics judgment + short retries
   - (L3) Tool semantic layer: PydanticAI-style correctable/terminal distinction

   **Give each layer's retries an independent budget, but have upper layers turn off or sum lower-layer retries to prevent multiplicative blowup.**

---

## 5. Applying This to Your Project (Experiment Design)

### Scenario: an RCA (root cause analysis) agent

- It calls models through an internal LLM gateway. 429s are frequent at peak hours.
- Tools are three remote MCP servers: `logs-mcp` (log search), `metrics-mcp` (Prometheus queries), and `deploy-mcp` (deploy history).
- Typical logical failures: nonexistent service names, invalid PromQL syntax, time ranges outside the retention window, and namespaces without permission (403).
- One RCA averages 20–40 steps, and the deliverable is an RCA report. The report contains cause hypotheses, supporting queries, and a timeline, and is automatically attached to the incident ticket.
- There is one tool with side effects: `deploy-mcp`'s `rollback` call. It runs only after human approval, but it is a non-idempotent tool, so a bad retry design can cause a **duplicate rollback**.
- There are three key operational requirements. An incident is itself a window of infrastructure instability, so **gateway 429s and MCP server restarts hit at the same time.** The RCA must still run to completion. And logical failures (bad PromQL) must be corrected quickly by the model.

### Experiment Groups

| Group | Setup | Intent |
|---|---|---|
| **A. Baseline** | Only SDK default retries (2–3). Every MCP tool failure (429, 5xx, 404, syntax error) is passed to the model as an error string. Turn-level retries | A baseline for the "no design at all" state many teams are in today |
| **B. L1 hardened (browser-use style)** | An independent 11-attempt budget per inference at the model request layer. SDK retries off after the first attempt. Honors `Retry-After`. Failure codes in HTTP 200 bodies are also treated as transient. Tool layer same as A | Measure in isolation how much early termination from rate-limit bursts drops |
| **C. L2+L3 hardened (OpenCode + PydanticAI style)** | `isTransient()`-style judgment in the MCP client (408/429/5xx, excluding 501, network errors). A 404/410 after `connected` triggers reconnect then retry. Tool wrappers split logical failures into `ModelRetry` (PromQL syntax, service-name typos) and `ToolFailed` (403, outside retention). Model layer same as A | Measure how much tool-layer misclassification causes the model to take "bogus detours" |
| **D. Hybrid** | B + C + Cline-style overflow compaction path. A **time budget shared across all layers** (e.g., total retry wait per RCA ≤ 5 minutes). Non-idempotent tools (`rollback`) are excluded from L2 retries and require an idempotency key | The target architecture applying layer separation and multiplicative-blowup prevention together |

```mermaid
flowchart LR
  F["Fault Injector: gateway 429 injection rate 0/10/30% + random MCP server restarts + logical-failure scenario set"] --> G{"Experiment group A / B / C / D"}
  G --> L1["L1 model request retries"]
  G --> L2["L2 MCP transport retries"]
  G --> L3["L3 tool semantic classification"]
  L1 --> M["Measure: completion rate, amplification factor, repeated-failure rate, cost, duplicate side effects"]
  L2 --> M
  L3 --> M
```

**Fault injection method:**
- Inject 429s probabilistically from a proxy in front of the gateway (0%, 10%, 30%, plus a "100% for 30 seconds" burst). Include `Retry-After` on some, and send some as quota-exhaustion-style 429s.
- Restart MCP server containers at random. This reproduces the case where a server forgets the session and returns 404.
- Fix a set of 30 logical-failure scenarios: misspelled service names, PromQL syntax errors, out-of-retention queries, 403 namespaces, and so on.

### Metrics

| Metric | Definition | What it reveals |
|---|---|---|
| **RCA completion rate** | Share of runs that deliver a final report | Whether transient errors kill runs |
| **Infrastructure-caused early termination rate** | Share of runs terminated by 429/5xx/connection errors | Whether L1/L2 retries are sufficient |
| **Retry amplification factor** | Actual HTTP requests ÷ logical requests | Whether multi-layer retries blow up multiplicatively |
| **Repeated identical logical failure rate** | Share of cases where the same tool called with the same arguments fails the same way 2+ times | Whether logical failures are being treated like transient errors |
| **Misclassification avoidance rate** | Share of healthy tools that the model avoids afterward because they hit a transient error | Whether infrastructure errors leak out as logical failures |
| **Duplicate side-effect count** | Times a non-idempotent tool such as `rollback` ran more often than intended | Safety of the retry-unit design (target: 0) |
| **Cost / p95 latency** | Tokens, billed amount, and completion time per RCA | The trade-off between resilience and cost/responsiveness |
| **RCA accuracy** | Agreement with pre-labeled root causes | The effect of the recovery strategy on final quality |

### Hypotheses to Validate

- **H1:** At a 30% 429 injection rate, B and D substantially reduce the infrastructure-caused early termination rate relative to A. The target is a reduction of at least 80% versus A.
- **H2:** C and D significantly lower the repeated identical logical failure rate and the misclassification avoidance rate compared to A and B. The reasoning is that `ToolFailed` cuts off pointless retries for 403s and out-of-retention queries, and `connected`-based reinterpretation prevents mistaking a "server-restart 404" for "service doesn't exist."
- **H3:** Turning on each layer's retries independently can make the amplification factor spike. For example, naively combining B and C while leaving SDK retries on raises the amplification factor. In contrast, D's "lower-layer retries off + shared time budget" keeps the amplification factor at B-alone levels.
- **H4:** In D, the duplicate side-effect count is 0. Conversely, A's turn-level retries cause at least one duplicate `rollback` under burst injection.
- **Falsification condition:** If B's added cost exceeds the value gained from the better completion rate, meaning more than the cost of a human rerunning a failed RCA, the L1 budget should shrink. Don't copy the number 11 as-is; re-derive the budget size from measurements.

- 🧠 **AI Code Inference:** browser-use's 11 comes from the context of "preserving 0.13.14's measured resilience" (📌 loop.py L106 comment). There is no guarantee it fits another gateway's 429 recovery-time distribution. The real deliverable of this experiment is "a budget size that fits our own gateway's recovery-time distribution."

---

## 6. Applicability Conditions and Remaining Limits

### Edge Cases

1. **Same 429, different meaning:** A per-minute rate limit (transient) and monthly quota exhaustion (permanent) both arrive as 429. A classifier that only looks at status codes handles quota exhaustion with 11 backoff retries and just wastes time. This is also why PR #6710 separately honors quota errors (📌 "honors quota errors" in the PR body). You need to parse the error code or type in the response body.
2. **Transport-layer retries of non-idempotent tools:** OpenCode-style MCP retries also fire when the request reached the server but only the response was lost (dropped connection, 504). Read tools are fine. But tools like `rollback`, payments, and message sending get executed twice. 🧠 AI Code Inference: the `isTransient()` code in the input doesn't show any branch that checks a tool's idempotency. So guaranteeing idempotency (idempotency keys, server-side deduplication) remains the tool designer's responsibility.
3. **Mid-stream failures:** If a stream is cut off after half has arrived, a "retry" means paying again for tokens already billed. browser-use reduced billing losses from blanket cuts with `STREAM_TIMEOUT_S = 930` (📌 loop.py L119-122 comment). But none of the repos shows the ability to resume a partial response.
4. **Infrastructure errors inside a tool:** If an external API called inside a PydanticAI tool returns 429, it leaks to the model as either `ModelRetry` or `ToolFailed` unless the tool author backs off themselves (📌 the `ToolFailed` docstring only advises bounding repeated failures with `UsageLimits`). The L3 layer alone doesn't close problem 05-01.
5. **Whitelist staleness:** `TRANSIENT_FAILED_CODES`, `isRetryableProviderError`, and `isTransient()` all depend on lists of known codes. When a provider introduces a new error code, it falls to the default (non-transient), and a transient outage turns into early termination. Defaulting to "don't retry" is a safe choice in itself. But without a way to observe unclassified codes, you won't notice such regressions.

### Production Checklist

- [ ] **Is there exactly one retry owner per layer?** Confirm that SDK retries and loop retries aren't both on, and monitor the amplification factor (actual requests ÷ logical requests) on a dashboard.
- [ ] **Is there a global time budget?** Separately from the per-inference attempt budget, enforce a cap on total retry wait across the run and a deadline for delivering the final result. browser-use's "stop if the wait exceeds 60 seconds, stop if under 1 second remains before the delivery deadline" is a reference model.
- [ ] **Are non-idempotent tools excluded from retries or protected by idempotency keys?** Put `idempotent: bool` in tool metadata and have the L2 retrier read it.
- [ ] **Are logical failures split into "correctable / terminal," with repeated terminal failures blocked by a run-level cap (`UsageLimits`, etc.)?**
- [ ] **Are unclassified errors observable?** Collect error codes the classifier drops into "unknown" as a separate metric. This metric catches new provider codes and whitelist staleness.

---

## 7. Likely Interview Follow-Ups (Deep-Dive Q&A)

### Q1. "Transient errors just need retrying. Why not give it a generous 30 retries?"

**Model reasoning:**
1. **Unit and multiplication matter before count.** If the SDK retries 3 times, the loop 11 times, and the MCP layer 3 times, each on its own, the worst-case request count multiplies. That is a retry storm piling load onto an upstream that is already failing. This is why browser-use turned off SDK retries after the first attempt (📌 PR #6710).
2. **Count alone isn't enough; you need a time budget.** 30 attempts × exponential backoff can run tens of minutes. A product where users wait (Cline's 15-second cap) and a batch job (browser-use's 11 per inference) tolerate different waits.
3. **"Reset on success" has a trap too.** A per-inference budget absorbs sporadic failures indefinitely. So you need a separate cost and time cap for the whole run.
4. **Conclusion:** Answer "which layer, in what unit, within what time budget," not "how many." Set the number by measuring the gateway's recovery-time distribution.

### Q2. "I get feeding logical failures back to the model, but how do you stop the model from repeating the same failure forever?"

**Model reasoning:**
1. Split logical failures in two: **correctable** (argument errors) and **terminal** (resource not found, no permission). PydanticAI types these as `ModelRetry` and `ToolFailed`.
2. Give correctable failures a per-tool retry budget, and cut them off with `ToolRetriesExceeded` once it's exhausted. Terminal failures consume no budget, but they also carry no "try again" instruction, nudging the model to find another path.
3. **Trade-off:** Since terminal failures use no budget, the model can stubbornly repeat the same call. That's why a run-level `UsageLimits` is mandatory (📌 `ToolFailed` docstring). On top of that, you can add a repetition detector that hashes "same tool + same arguments + same failure" and injects a warning.
4. Finally, there's a cost to putting classification on the tool author. Manage it with tool-contract review and tests (asserting the exception type per failure kind).

### Q3. "OpenCode interprets the same 404 differently before and after connecting. Isn't that kind of context-dependent classification risky?"

**Model reasoning:**
1. **Classifying by status code alone is actually riskier.** If a 404 from a server that restarted and forgot the session is passed to the model as "resource not found," the model abandons a healthy tool and looks for a bogus alternative. It's a textbook path for infrastructure errors leaking into logical failures (📌 index.ts L130-L132 comment).
2. **The risk lies in the cost of a wrong call.** If the server really did remove the endpoint but you interpret it as a "restart," you repeat reconnects and retries for nothing. So the reinterpretation path also needs a short retry cap and a "still 404 after reconnect means confirmed failure" rule.
3. **Generalization:** The classifier's input should be `(status code, response body, connection/session state, recent history)`. browser-use treating a failed code in an HTTP 200 body as a transient error follows the same principle.

### Q4. "When handling a hung tool execution, would you kill and restart the process, or just return the timeout result to the model and leave it running?"

**Model reasoning:**
1. **The risk of leaving it running:** If a hung cell holds resources (CPU, memory, a browser CDP connection), later cells on the same worker stall in a cascade. Child processes may also linger as zombies.
2. **The cost of killing it:** You lose in-memory state (Python variables). The model spends steps and tokens rebuilding it.
3. **browser-use's answer is state layering.** Expensive state (browser, files) lives outside the process and survives; only cheap state (variables) is sacrificed. It cleans up wholesale by process group or job object, and uses the `RESTARTED` message to tell the model exactly "what was lost" (📌 session.py L1 docstring: *"files and the browser survive"*). Recovering partial output so the model can see where it failed is also key.
4. **Selection criterion:** If a tool can externalize its state, kill-and-restart is the default. If it has expensive in-memory state that can't be externalized (a loaded large model, mid-computation intermediates), introduce checkpointing first and then restart. 🧠 AI Code Inference: the earlier design decision isn't "kill or not," but "where to put state so that little is lost on restart."
