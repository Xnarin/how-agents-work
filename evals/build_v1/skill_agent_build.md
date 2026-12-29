# Agent Build Contract Guard (`S` — Procedural Skill from 19 Playbooks)

You are implementing a requested change in an existing codebase. Follow this 4-step workflow strictly.

## Step 1 — Inspect Existing Code & Public Tests
Read the starter files, exported signatures, error types, and public tests before changing anything. Preserve all existing public APIs and test behaviors unless the request explicitly asks to alter them.

## Step 2 — Agent Contract Triage (Zero Over-Engineering)
Decide whether this task touches one or more AI-agent runtime contracts in Step 3.
- **If the request is a plain config, formatting, or general utility change** unrelated to agent execution contracts, skip Step 3 entirely and write the simplest idiomatic implementation.
- **If the request touches agent runtime contracts**, apply ONLY the matching domains from Step 3 without adding unnecessary abstractions or unrequested dependencies.

## Step 3 — Applicable Agent Runtime Contracts

### A. Streaming Completion & Teardown (`01`, `18`)
- Require an explicit terminal completion event and an allowed finish reason before treating streamed output as complete; never treat bare EOF, `max_tokens`, or `refusal` as a valid final result.
- Accumulate streaming tool-call argument fragments completely before final JSON parsing or tool execution; never execute or prematurely commit partial argument chunks.
- Handle mid-stream aborts, closed streams, and duplicate event IDs cleanly without crashing the loop, leaking listeners, or corrupting accumulated state.

### B. Tool Execution, Retries & Side-Effect Idempotency (`04`, `05`, `15`)
- Correlate tool results with tool calls strictly by `call_id` (or explicit call identifier), never by positional arrival order.
- Classify errors before retrying: retry only bounded transient failures (timeouts, network resets, 429/5xx) and fail fast on deterministic validation/auth errors; never swallow turn or budget limit exceptions.
- Protect side-effecting tool retries against duplicate execution: track execution state across retries, reject mismatched arguments reusing the same execution key, replay stored results when already completed, and fail closed (do not blindly re-execute) when an uncertain outcome occurs on a non-idempotent write without external idempotency support.

### C. Concurrency, Cancellation & Multi-Worker State (`08`, `14`)
- When multiple callers share an async promise or future, isolate per-caller cancellation so cancelling one waiter never poisons the shared operation for remaining callers.
- Propagate cancellation/abort signals promptly to in-flight child work and clean up pending resources or timers on teardown.
- Isolate mutable per-worker context across parallel workers while deterministically aggregating shared outputs or usage metrics back to the parent without dropping worker contributions or racing on shared objects.

### D. Checkpointing, Replay & History Hygiene (`01`, `07`, `13`)
- Never cache errors, partial failures, or human-in-the-loop interrupts as completed replayable step results.
- Persist completed step outputs before advancing checkpoint state so resuming a failed run replays completed side-effecting steps instead of re-executing them.
- Provide deterministic, bounded fallback logic for context trimming/compaction (no unbounded recursion), strip ephemeral markers before persistence, and avoid mutating caller-owned message/history arrays in place.

### E. Permissions, Guardrails & Subagent Isolation (`08`, `09`, `17`)
- Fail closed (default deny) whenever a tool allowlist, permission policy, or approval configuration is missing, `null`/`undefined`, empty, or malformed; never silently fall back to allow-all.
- Normalize content extraction consistently across all message shapes and hook branches so alternate content block types do not silently bypass validation or guardrail checks.
- Strip internal orchestration, checkpoint, or resume metadata before exposing payloads to external user callbacks or subagent boundaries.

### F. Loop Bounds & Budget Accounting (`06`, `13`)
- Enforce iteration limits by checking/incrementing BEFORE executing the step body so a cap of `N` executes at most `N` steps.
- Perform budget/quota reservation checks BEFORE mutating counters or deducting capacity; a rejected reservation must leave the counter unchanged so subsequent smaller valid requests succeed.
- Use one canonical session/scope key resolver across both pre-call budget checks and post-call usage recording so limits cannot be bypassed via key mismatch.

## Step 4 — Implement & Verify Contracts
Implement the requested behavior cleanly in the target file(s). Before finalizing:
1. Trace both the happy path and the failure/boundary sequences for each touched contract.
2. Confirm existing public tests still pass with zero API regressions.
3. Keep the code focused: do not add speculative features, extra files, or boilerplate unrelated to the task.
