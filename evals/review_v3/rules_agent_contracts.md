# Agent Contract Review Rules (`R` — Fixed Prefix, 16 Rules)

Apply ONLY rules whose `When` trigger and `Evidence required` appear directly in the provided code.
If required evidence is missing, **abstain** rather than speculating.

## A. Streaming Completion & Teardown

### [AC-01] Explicit Stream Completion
- **When:** Code consumes an LLM/event stream and saves or returns final output.
- **Verify:** Success requires an explicit terminal event and allowed finish reason (never plain EOF, `max_tokens`, or refusal).
- **Do not flag:** Paths returning `incomplete`/`truncated` or raising on missing finish reason.
- **Evidence required:** Stream loop and final-return branch.
- **Abstain if:** Completion checks live in an unseen wrapper.

### [AC-02] Deferred Streaming Tool-Arg Validation
- **When:** Streaming tool/function-call argument deltas are accumulated incrementally.
- **Verify:** Partial JSON deltas are neither executed nor hard-failed before block/stream completion.
- **Do not flag:** Read-only UI previews that never invoke tools or abort retryable turns.
- **Evidence required:** Delta accumulation site and parsing/dispatch consumer.
- **Abstain if:** Downstream buffer consumption is not visible.

### [AC-03] Stream Disconnect & Close Handling
- **When:** Async stream/pipe/WebSocket reads can race with concurrent `disconnect()`/`close()`.
- **Verify:** Both EOF and closed-resource/abort exceptions are handled without crashing the loop or leaking readers.
- **Do not flag:** Transport errors explicitly propagated to callers by contract.
- **Evidence required:** Receive handler and concurrent close path or error contract.
- **Abstain if:** Transport close semantics are not shown.

## B. Tool-Call Correlation & Execution

### [AC-04] Tool-Call ID Correlation & Ordering
- **When:** Code formats, merges, or replays `tool_calls` with `tool_call_results`.
- **Verify:** Results match calls by `call_id` rather than assuming positional equality or arrival order.
- **Do not flag:** Sequential single-tool loops where reordering is structurally impossible.
- **Evidence required:** Both `tool_calls` and `tool_call_results` pairing/comparison logic.
- **Abstain if:** Upstream normalization is already visible.

### [AC-05] Side-Effect Idempotency & Conflict Guard
- **When:** Tool execution retries, resumes, or deduplicates external side effects via ledger/key.
- **Verify:** Guard regenerated `tool_call_id`s, reject mismatched payloads on reused keys, and never auto-retry non-idempotent writes on uncertain outcomes.
- **Do not flag:** Read-only tools or verified idempotent APIs checking identical payloads.
- **Evidence required:** Ledger lookup, retry trigger, and payload/tool-kind handling.
- **Abstain if:** Idempotency lives in an unseen external service.

### [AC-06] Failure Typing & Retry Budget Propagation
- **When:** Tool/schema repair loops catch errors and feed feedback to the model for retry.
- **Verify:** Terminal errors stay separate from retryable errors, and cost/turn limits propagate out unswallowed.
- **Do not flag:** Bounded loops re-raising limit exceptions before generic catches.
- **Evidence required:** Exception catch hierarchy and retry/budget check in the loop.
- **Abstain if:** Budget limits are enforced outside the visible stack.

## C. Cancellation, Concurrency & Lifecycle

### [AC-07] Shared Future / Lock Shielding
- **When:** A method awaits a shared instance `Future`/`Task`/promise reused across callers or turns.
- **Verify:** Shared awaits use `asyncio.shield` (or per-waiter isolation) so cancelling one caller cannot poison the shared future.
- **Do not flag:** Private per-call futures or intentional broadcast cancellation.
- **Evidence required:** Shared future reuse and direct unshielded `await`.
- **Abstain if:** Future ownership scope is not visible.

### [AC-08] Cancellation Propagation & In-Flight Cleanup
- **When:** Async teardown cancels child tasks/RPCs or catches `asyncio.CancelledError`.
- **Verify:** In-flight remote RPCs are cancelled/tracked on disconnect, and `except CancelledError` never blindly swallows outer cancellation.
- **Do not flag:** Handlers re-raising on outer cancellation or detaching tracked cleanup.
- **Evidence required:** Cancel / `except CancelledError` block and teardown flow.
- **Abstain if:** Cancel semantics reside in an unseen wrapper.

### [AC-09] Async Init Ordering Before Probes
- **When:** Client/transport/session runs async setup alongside connect or discovery probes.
- **Verify:** Probes and tool calls await initialization readiness and abort cleanly if transport closes mid-wait.
- **Do not flag:** Synchronous setup finished in the constructor before async calls.
- **Evidence required:** Async readiness state and probe/connect call racing ahead.
- **Abstain if:** Init lifecycle is outside the shown code.

## D. Context Compaction, State & Replay

### [AC-10] Deterministic Overflow & Bounded Compaction
- **When:** Context overflow recovery or compaction runs inside an agent loop.
- **Verify:** Recovery provides a deterministic fallback (no unbounded recursive LLM calls) with progress checks, retry caps, and valid slice bounds.
- **Do not flag:** Compaction with progress assertions, retry caps, and deterministic fallback.
- **Evidence required:** Overflow/compaction handler and retry/fallback branch.
- **Abstain if:** Fallback lives in an unseen caller.

### [AC-11] Ephemeral Marker & Transcript Hygiene
- **When:** History is compacted, forked, or transformed across provider schemas.
- **Verify:** Ephemeral markers (`cache_control`) and one-shot iterators are stripped/materialized safely, without mutating immutable transcripts.
- **Do not flag:** Transformations creating fresh copies without mutating source entries.
- **Evidence required:** History transform site and marker or mutation risk.
- **Abstain if:** Provider payload constraints are not evidenced.

### [AC-12] Checkpoint Replay & Error-Cache Exclusion
- **When:** Agent nodes cache outputs or persist checkpoints for pause/resume.
- **Verify:** Errors and HITL interrupts are never cached as successes, and writes persist before checkpoint state advances.
- **Do not flag:** Cache filters excluding errors/interrupts or atomic write-then-commit steps.
- **Evidence required:** Cache write predicate or checkpoint commit order.
- **Abstain if:** Durability lives in an unseen storage layer.

## E. Permissions, Guardrails & Multi-Agent Isolation

### [AC-13] Fail-Closed Authorization & Default Deny
- **When:** Code resolves tool allowlists, permissions, sandboxes, or HITL decisions.
- **Verify:** Missing, `None`/`undefined`, empty, or malformed config fails closed rather than silently widening to allow-all.
- **Do not flag:** Explicit opt-in unrestricted modes guarded upstream.
- **Evidence required:** Policy resolver and consumer branch interpreting missing output.
- **Abstain if:** Downstream interpretation of `None`/`undefined` is not visible.

### [AC-14] Cross-Hook & Endpoint Guardrail Parity
- **When:** Guardrails inspect content across multiple hooks (`pre_call`, `post_call`, `streaming`, `logging_only`) or API formats.
- **Verify:** All hooks share normalized content extraction so no endpoint, tool output, or logging path silently skips scanning.
- **Do not flag:** Documented scope exclusions enforced by explicit policy flags.
- **Evidence required:** Two or more hooks/endpoint branches showing divergent extraction.
- **Abstain if:** Only one hook path is visible.

### [AC-15] Subagent / Handoff State & Routing Isolation
- **When:** Runtime delegates to subagents, agent-as-tool calls, or multi-agent handoffs.
- **Verify:** Internal checkpoint/resume metadata is stripped before user callbacks, and active agent model/tool overrides are honored without scope leaks.
- **Do not flag:** Internal callbacks explicitly typed for resume metadata.
- **Evidence required:** Subagent dispatch path and leaked field or ignored override.
- **Abstain if:** Subagent/handoff schema definitions are outside the shown code.

## F. Loop Bounds & Session Budget Consistency

### [AC-16] Pre-Step Loop Bounds & Canonical Session Budget
- **When:** Agent loops enforce iteration caps or hooks enforce per-session cost/token budgets.
- **Verify:** Iteration caps increment and check BEFORE executing the body step, and pre-call checks use the exact same session key as post-call charging.
- **Do not flag:** Calibrated 0-based post-checks without overrun, or one shared key resolver.
- **Evidence required:** Counter check order or both check and charge key paths.
- **Abstain if:** One side of the check/charge pair is outside the shown code.
