---
chapter: "15"
chapter_title: "Reliability"
problem_id: "15-01"
title: "Preventing Duplicate External API Calls and Side Effects on Retry and Resume"
repos: ["openhands", "langgraph", "openai-agents-python", "codex"]
tags: ["idempotency", "retry-policy", "distributed-lock", "node-cache", "guardrail", "resume-consistency"]
---

# Chapter 15. Reliability — Problem 01. Preventing Duplicate External API Calls and Side Effects on Retry and Resume

> **Core question:** How do you prevent duplicate execution and side effects?

## 1. Problem Statement

Agents re-execute work far more often than ordinary web servers do. The typical paths are:

| Re-execution path | Concrete trigger | Typical side effect |
|---|---|---|
| **Network retry** | The connection drops just before the `tools/call` response arrives (timeout, 5xx, TCP reset) | The server processed the request, but the client sees a failure and resends → **two payments, two emails** |
| **Checkpoint resume** | After a process crash or a deploy, the last checkpoint's superstep runs again | Tools that already ran after the checkpoint run a second time → **a file patch applied twice, duplicate tickets** |
| **User interrupt / fork / resume** | The user presses ESC mid-turn and types again, or forks from an earlier point | The initial input is recorded twice or lost. The meaning of an unfinished tool call becomes ambiguous |
| **Multi-process contention** | Several tabs or processes refresh the same credential at once | A **single-use (one-time) token** (an OAuth refresh token) is consumed twice → the entire session is revoked |
| **Resume after approval (HITL)** | State changes while waiting for approval (TOCTOU) | A call that was safe when approved becomes dangerous by the time it runs |

If left unaddressed, the consequences fall into two categories:

- **Irreversible external damage:** Payments, emails, deployments, and external tickets cannot be undone. They translate directly into lost customer trust or lost money.
- **Silent state corruption:** The same patch is applied twice and breaks the code. A double-consumed refresh token causes cascading auth failures. A cached error causes a node to be skipped forever. These become secondary incidents whose root cause is hard to trace.

The key point is **not "preventing re-execution" but "distinguishing what is safe to re-execute from what is not."** The four repos compared in this chapter draw that line at different layers:

- **OpenHands:** a distributed lock at the point where a resource is consumed
- **LangGraph:** a node result cache
- **OpenAI Agents SDK:** a pre-execution blocking gate
- **Codex CLI:** retry scope limits at the protocol layer, plus input parking

## 2. How Each Open-Source Project Solves It

### Approach A. OpenHands — "Consume a single-use resource exactly once with Promise coalescing + a distributed lock + re-checking inside the lock"

- **Flow:**
  `tokenFor(id)` → `refreshDue(grant)` checks whether expiry is within 60 seconds → `refresh(id)` → reuse the pending Promise for the same id from the `refreshing` Map → acquire `store.withGrantLock(id)` → re-check the latest grant with `readGrant()` inside the lock → `refreshGrant()` → `store.updateGrant(id, grant, {replacing: current.refreshToken})` → on save failure, `store.keepUnsaved(id, grant)` + `setTimeout(UNSAVED_RETRY_MS)` → on a revoked error, `updateGrant(id, null)` to force re-authentication

- **Key implementation details:**
  - **Proactive refresh threshold:** `REFRESH_EARLY_MS = 60_000`. A grant becomes a refresh candidate 60 seconds before expiry, which reduces the "call with expired token → 401 → retry" path.
  - **First line of defense — in-process dedup:** The `refreshing` Map keeps exactly one in-flight refresh Promise per connection id. N concurrent requests in the same process collapse into a single network call (the single-flight pattern).
  - **Second line of defense — cross-process dedup:** `store.withGrantLock(id)` serializes every Canvas process that shares the same store. The crucial step is **re-reading** with `readGrant()` after acquiring the lock. If another process finished refreshing first, this process does not reuse the already-spent refresh token. Checking before the lock and again after it makes this a double-checked structure.
  - **Third line of defense — preventing late responses from overwriting:** The save carries a `{replacing: current.refreshToken}` condition. If a new sign-in replaced the grant in the meantime, a late-arriving refresh result does not overwrite it.
  - **Recovery on save failure:** Even if the keychain or file lock fails, the new token is not discarded. The server has already consumed the old refresh token, so discarding the new one would make recovery impossible. `keepUnsaved()` holds it in memory and retries the save after `UNSAVED_RETRY_MS = 10_000`.

- **Implementation code:**
  [mars-tunnel-bridge.mjs (L173-L204)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/scripts/mars-tunnel-bridge.mjs#L173-L204) · [mars-tunnel-bridge.mjs (L212-L272)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/scripts/mars-tunnel-bridge.mjs#L212-L272)

- **Pros / Cons / When to use**
  - ✅ Pros
    - Defends at two levels, in-process (Map) and cross-process (lock), which structurally prevents double consumption of a single-use resource.
    - Because it re-checks inside the lock, a waiter that wakes up makes no unnecessary external call.
  - ❌ Cons
    - If the process restarts while the new token exists only in memory, the token is lost. A refresh token that has already been consumed cannot be revived, so re-authentication is required.
    - This is not a general tool-call framework. It is a solution tailored to **one specific side effect: OAuth refresh**.
  - 🎯 When to use
    - Environments where multiple tabs, workers, or processes share a single credential or external resource (e.g., a one-time payment token, a reservation slot).

- **Design intent:**
  - 📌 **Developer Evidence:**
    - L173 comment: *"One refresh per connection at a time: a refresh token works only once."*
    - L207-210 comment: *"Every Canvas process sharing the store takes the same lock and re-reads the grant under it, so a refresh token is spent once. A grant replaced meanwhile, by a new sign-in for the team, is never overwritten or forgotten by this late answer."*
    - No related Issue/PR is explicitly mentioned in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - `replacing: current.refreshToken` is CAS (compare-and-swap) style optimistic locking. It reads as a conflict-resolution mechanism that checks at save time whether "the value I meant to replace is still unchanged."
    - `REFRESH_EARLY_MS = 60s` appears to be a safety margin that absorbs network latency and lock wait time.
    - The essence of this pattern is **"take a lock right before an irreversible operation, and re-verify the preconditions inside the lock."** It is a general principle that transfers directly to payment and email-sending tools.

---

### Approach B. LangGraph — "Cache node/task results for the same input so a re-run skips the node and re-applies the stored writes"

- **Flow:**
  Configure with `@task(cache_policy=CachePolicy(ttl=300))` or `add_node(..., cache_policy=...)` → before PregelRunner executes, `cache.get([(namespace, cache_key)])` → **hit:** apply the stored writes directly through `apply_writes()` and skip node execution → **miss:** run the node → check `_cacheable(writes)` → if there is no INTERRUPT/ERROR, `cache.set()`

- **Key implementation details:**
  - **Cache key:**
    - The default is a pickle hash of the input. You can override it with `key_func`.
    - The namespace is separated by the `CACHE_NS_WRITES` constant.
  - **Errors and interrupts are not cached:** `_cacheable()` excludes writes containing `INTERRUPT` or `ERROR` from caching. A cache hit *skips* the node, so a cached error would cause a "silent failure": the node is skipped forever without even raising an exception. This guard prevents that.
  - **Concurrency / expiry:**
    - `InMemoryCache` serializes get/set with a `threading.RLock` (`_lock`).
    - Entries past their TTL (in seconds) are treated as expired.
  - **Selective invalidation:** `_TaskFunction.clear_cache()` / `aclear_cache()` can clear the cache for a specific task only.
  - **Durability mode:** `Durability='exit'` saves a checkpoint only when the graph exits. It is an option that reduces the cost of saving intermediate steps. (See the inference below for the catch.)

- **Implementation code:**
  [_loop.py (L169-L172)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L169-L172) · [func/\_\_init\_\_.py (L96-L106)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/func/__init__.py#L96-L106) · [cache/memory/\_\_init\_\_.py (L11-L53)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/cache/memory/__init__.py#L11-L53)

- **Pros / Cons / When to use**
  - ✅ Pros
    - Can be enabled declaratively at the framework level (no node code changes).
    - Excluding error and interrupt results from the cache prevents the "errors get baked in" problem.
    - TTL and selective invalidation let you manage stale data.
  - ❌ Cons
    - The default pickle-hash key produces excessive cache misses when inputs contain timestamps or random IDs.
    - As the PR #4486 review pointed out, in statistics-based regression tests the cache flattens variance and hides real performance changes.
    - The key limitation: **a cache "reuses results"; it does not guarantee "the external call happened exactly once."**
      - If a node calls an external API and crashes before `cache.set()`, the resume gets a cache miss and the external call happens again.
      - `InMemoryCache` does not survive a process restart.
  - 🎯 When to use
    - When you want to avoid repeating expensive LLM calls or **read-type** external API lookups on retry or resume.
    - It is not sufficient as the primary defense against write-type side effects.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `_loop.py` L169-172 comment: *"A cache hit skips the node, so a cached error would skip it without raising: only a node that finished goes to the cache."*
    - PR #4486 "Cache nodes/tasks" introduced the BaseCache interface, FileCache, the pickle-hash default key, and the PregelLoop/PregelRunner integration. RedisCache was left as a TODO.
  - 🧠 **AI Code Inference:**
    - `_cacheable()` excludes only INTERRUPT and ERROR. The code does not reveal a policy for **partial success**, where a node wrote to only some channels before finishing.
    - The `key_func` override is a pragmatic escape hatch that delegates the nondeterministic-input problem to the user. In other words, **the user owns the responsibility for designing the idempotency key.**
    - `Durability='exit'` reduces the number of saves, but a crash rolls back to an earlier point. That widens the re-execution scope. In graphs with side effects, it can therefore increase the risk of duplicate execution. "Preventing duplicate saves" and "preventing duplicate execution" are different axes.

---

### Approach C. OpenAI Agents SDK — "Block before the side effect happens: tripwire guardrails + re-checks before and after approval + sandbox limits"

> ⚠️ Scope note: The mechanisms collected from this repo are **not mechanisms that eliminate duplicate execution itself (idempotency keys, caching, retry limits).** They block executions that could cause side effects in advance, and re-validate at resume time after approval. This is closer to the solution space of 15-02 (preventing risky actions). From the 15-01 perspective, the relevant points are "TOCTOU defense on resume" and "cancelling in-flight tools on rejection."

- **Flow:**
  `run_input_guardrails_with_queue` runs input guardrails **in parallel** with the model call → when a tripwire fires, it raises `InputGuardrailTripwireTriggered` and cancels in-flight tools via `cancel_tools_on_input_guardrail_rejection` → (tool approval path) if `pre_approval_tool_input_guardrails=True`, the first check runs before the approval interrupt → the check runs again right before execution after approval → the final output passes through `run_output_guardrails`, and if blocked it is replaced with `OUTPUT_GUARDRAIL_BLOCKED_TOOL_OUTPUT` or `_resolve_output_guardrail_blocked_message`

- **Key implementation details:**
  - **Default:** `ToolExecutionConfig.pre_approval_tool_input_guardrails = False`. When enabled, the check runs twice, before and after approval.
  - **Synchronous enforcement for the block-message formatter:** `OutputGuardrailBlockedMessageFormatter` must be a synchronous function. If cancellation happens while awaiting at that boundary, the rejected output could remain reachable through traceback locals or in a partially sanitized state.
  - **Sandbox resource limits (`SandboxArchiveLimits`):**
    - `DEFAULT_MAX_ARCHIVE_INPUT_BYTES = 1 GiB`
    - `DEFAULT_MAX_ARCHIVE_EXTRACTED_BYTES = 4 GiB`
    - `DEFAULT_MAX_ARCHIVE_MEMBERS = 100_000`
    - `DEFAULT_MAX_MANIFEST_ENTRY_CONCURRENCY = 4`
    - Note that the limits object defaults to None, so you must enable it explicitly.
  - **`SandboxRunConfig.cwd` is not an isolation boundary:** It only changes the base for relative-path resolution.

- **Implementation code:**
  [run_loop.py (L141-L151)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/run_loop.py#L141-L151) · [run_config.py (L132-L139)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L132-L139) · [run_config.py (L191-L222)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L191-L222) · [run_config.py (L261-L272)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L261-L272)

- **Pros / Cons / When to use**
  - ✅ Pros
    - Provides two layers of defense: agent-level and tool-level.
    - Re-checks at resume time after an approval wait, reducing the risk on resume paths where "the state at approval differs from the state at execution."
    - Blocked output does not remain in history, replay, or persistence paths. This prevents **blocked content from re-entering the execution context on resume**.
  - ❌ Cons
    - It does not address the same tool call going out twice because of a network retry.
    - A parallel guardrail must cancel tools that have already started when it fires. But **cancellation cannot undo a request that has already left the process.**
    - LLM-based guardrails add latency and cost.
  - 🎯 When to use
    - Customer-facing agents, or coding agents with shell and file tools, where you need to filter out "calls that must not run."
    - A supplementary layer that **must be** combined with other idempotency mechanisms.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `run_config.py` L132-136: *"Awaiting application code at that boundary can leave the rejected output reachable through cancellation traceback locals or partially sanitized state."*
    - L155-156: *"The same guardrails still run again immediately before tool execution after approval."*
    - L269-271: *"This setting changes relative-path resolution only. It does not confine the run to cwd..."*
    - No related Issue/PR is explicitly mentioned in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - Running input guardrails in parallel with the model call is a choice made to hide latency. The price is the complexity of "cancelling in-flight work when a guardrail fires." **When a parallel guardrail overlaps with an irreversible tool, cancellation can come too late**, which is the structural weakness of this design.
    - Running checks both before and after approval appears designed to guard against state changes during the approval wait (TOCTOU). As re-validation at resume time, it belongs to the same family of principles as OpenHands' "re-check inside the lock."

---

### Approach D. OpenAI Codex CLI — "Limit retries to side-effect-free protocol methods, and make interrupt/resume paths consistent through a locking convention and an interrupt marker"

- **Flow:**
  `preserve_initial_input_during`: if `can_block` and there is input, `park_initial_input(take(input))` → `lock_active_turn`: verify with `Arc::ptr_eq` that the active_turn's task has the same `turn_context`, otherwise return `TurnAborted` → after prepare completes, re-take the same lock and reclaim the input (**only the winner records it**) → fork uses `ForkSnapshot::TruncateBeforeNthUserMessage(n)` (truncates the unfinished turn) or `ForkSnapshot::Interrupted` (appends a `<turn_aborted>` marker) → `approval_publications: TaskTracker` drains approval results and config writes before the rollout is closed → RMCP streamable HTTP retries a failed initialize by recreating the transport, and afterward retries only `tools/list`

- **Key implementation details:**
  - **Input parking & winner-records:**
    - If the startup step can block, a suspension may detach the task *before* the lock is taken. So the input is parked in the TurnContext first.
    - Afterward, under the same lock, only the side whose turn identity (`Arc::ptr_eq`) matches records the input.
    - As a result, both loss (when the interrupt comes first) and duplication (when both paths record) are prevented.
  - **Consistent fork semantics:** `Interrupted` mode appends the **same** `<turn_aborted>` marker as a real interrupt. The model interprets the forked history exactly like a "turn that was actually interrupted." This reduces the ambiguity of mistaking an unfinished tool call for completed (and re-running it) or for never executed.
  - **Drain before shutdown:**
    - The `approval_publications` TaskTracker flushes all approval results and config writes before the rollout ends.
    - `preserve_review_writes: bool` lets review evidence finish being saved even if the turn is interrupted.
  - **Retry scope limited at the protocol layer:**
    - Only `initialize` (with transport recreation) and the read-only `tools/list` are retried.
    - **`tools/call`, which may have side effects, is not retried.**
    - Retries apply only to retryable HTTP statuses and to request-layer failures with no status.

- **Implementation code:**
  [turn.rs (L183-L219)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L183-L219) · [thread_manager.rs (L231-L274)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/thread_manager.rs#L231-L274) · [session.rs (L84-L90)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L84-L90)

- **Pros / Cons / When to use**
  - ✅ Pros
    - Even without a per-tool idempotency key, the simple, conservative rule "retry = read-only methods only" eliminates duplicate side effects at the source.
    - Even if the interrupt happens before the lock is acquired, the input is recovered on the cleanup path.
    - Forks and real interrupts use the same marker, so the model's interpretation after resume stays consistent.
  - ❌ Cons
    - Transient `tools/call` failures are not recovered automatically. The user or the model must decide again (availability is sacrificed).
    - Mid-turn fork has no non-interrupting snapshot option yet (TODO).
  - 🎯 When to use
    - Conversational agents where users frequently interrupt, resume, and fork.
    - Environments where you cannot control the idempotency of the tool server (MCP).

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `turn.rs` L183 comment: *"Keep the initial input recoverable while a startup step can block."*
    - L202-203, L217 comments: *"Suspension can detach the task before we acquire the lock. Park the input first"* / *"Only the winner records the input."*
    - `thread_manager.rs` L255-257: Interrupted mode *"appends the same <turn_aborted> marker produced by a real interrupt"*
    - PR #25147: *"Retrying hosted_apps_bridge tools/call ... would risk replaying side-effecting tool calls"*
  - 🧠 **AI Code Inference:**
    - `Arc::ptr_eq` compares **instance identity**, not value equality. It reads as a guard against ABA-style races, where a new turn in the same session would hijack the previous turn's input.
    - Idempotency is judged by "the read/write nature of the protocol method," not by "a per-tool key." This is a conservative strategy that secures safety purely on the client side, without server cooperation.

## 3. Tracing Issue and PR Decisions

The collected Issue/PR data covers **2 items** (LangGraph PR #4486, Codex PR #25147). For OpenHands and the OpenAI Agents SDK, the only evidence obtained was code comments.

### 3-1. Codex PR #25147 — Deciding "what to retry" at the protocol layer

```mermaid
flowchart LR
  A["Problem: transient failure in codex_apps' RMCP initialize or first tools/list"] --> B["Existing limitation: no recovery path when the handshake fails"]
  B --> C1["Option 1: retry tools/call in hosted_apps_bridge"]
  B --> C2["Option 2: retry the handshake itself, recreating the transport"]
  C1 --> X["Rejected: does not handle initialize failures and risks replaying side-effecting tool calls"]
  C2 --> D["Adopted in PR #25147: retry only initialize + tools/list"]
  D --> E["Remaining limitation: only retryable statuses and status-less request-layer failures are covered; no automatic recovery for tools/call"]
```

- Link: [PR #25147 — [codex] Retry streamable HTTP initialize failures](https://github.com/openai/codex/pull/25147)
- 📌 **Developer Evidence:**
  - The tools/call retry proposal was rejected for two reasons.
    - (1) It does not address initialize, which is where the failure actually occurs.
    - (2) *"would risk replaying side-effecting tool calls"*.
  - The team therefore decided on a handshake retry (with transport recreation) followed by retries limited to `tools/list`.
  - Non-retryable statuses are not retried.
- 🧠 **AI Code Inference:**
  - This PR is a case of placing retries **"where the cause lies (the handshake)" and "where repetition is safe (read methods)"**, not "where the symptom appeared (tools/call)."
  - It shows that the criterion for choosing where to retry is not "failure frequency" but **"the semantic safety of repeated execution."**

### 3-2. LangGraph PR #4486 — Introducing the node cache and "never cache errors"

```mermaid
flowchart LR
  A["Problem: repeatedly running nodes/tasks with the same input increases external API calls and cost"] --> B["Existing limitation: nodes always re-run on retry/resume"]
  B --> C["Design: BaseCache interface, FileCache, pickle-hash default key"]
  C --> D["Adopted in PR #4486: cache get/set integrated into PregelLoop/PregelRunner"]
  D --> F["Follow-up defense: _cacheable excludes INTERRUPT/ERROR writes"]
  D --> E["Remaining limitation: RedisCache TODO; variance flattened in statistical tests"]
```

- Link: [PR #4486 — Cache nodes/tasks](https://github.com/langchain-ai/langgraph/pull/4486)
- 📌 **Developer Evidence:**
  - PR #4486 delivered BaseCache, FileCache, the pickle-hash key, and the loop integration.
  - RedisCache was left as a TODO.
  - A reviewer pointed out that in statistics-based regression tests the cache flattens variance.
  - The `_loop.py` L169-172 comment states that only finished nodes are cached, because "caching an error would make the node be skipped without an exception."
- 🧠 **AI Code Inference:**
  - That the shared backend (RedisCache) is a TODO reads as meaning that, as of the collection time, **dedup across multiple workers or processes** requires users to implement BaseCache themselves.
  - However, the collected data cannot confirm whether the `_cacheable` filter was introduced together with PR #4486 or added later. The "follow-up defense" in the diagram above reflects logical order, not a guaranteed chronological one.

### 3-3. Additional research keywords for repos without PR data

- **OpenHands:** `mars-tunnel-bridge refresh token`, `withGrantLock`, `keepUnsaved`, `refresh token reuse revoked`
- **OpenAI Agents SDK:** `pre_approval_tool_input_guardrails`, `cancel_tools_on_input_guardrail_rejection`, `RunState resume duplicate tool call`, `idempotency`
- **Common:** `idempotency key tool call`, `at-least-once tool execution`, `checkpoint resume side effect`

## 4. Comparison Table and Selection Criteria

| Dimension | OpenHands | LangGraph | OpenAI Agents SDK | Codex CLI |
|---|---|---|---|---|
| Core mechanism | single-flight Map + distributed lock + re-check inside lock + CAS-style save (`replacing`) | Node/task result cache (`CachePolicy`, `_cacheable`) | tripwire guardrail + re-check before and after approval + sandbox limits | Retry read-only methods only + input park/winner-records + fork with `<turn_aborted>` marker |
| Decision criterion / trigger | Within `REFRESH_EARLY_MS = 60_000` of expiry | Cache key (pickle hash or `key_func`) hit, TTL | Guardrail tripwire fires, approval interrupt | Method type (`initialize`/`tools/list` vs `tools/call`), retryable status, `Arc::ptr_eq` turn identity |
| When it acts | **Right before** the irreversible operation (inside the lock) | **Before** node execution (lookup) / **after** (store) | **In parallel** with the model call, **before and after** approval, **after** output | Decides whether to retry **after** failure; at interrupt/fork **time** |
| Can the original state be re-consulted? | Re-reads the latest state with `readGrant()` inside the lock | Re-applies cached writes (no original call); `clear_cache()` can force a re-run | Blocked output is sanitized and cannot be re-referenced (intentional) | Reclaims parked input on the cleanup path; truncates history or adds a marker on fork |
| Extra LLM call cost | None | None (actually saves cost) | Extra cost if the guardrail is LLM-based | None |
| Expected risk / failure mode | Token loss if restarted during a failed save; refresh delay if the lock is held too long | Crash after the call but before `cache.set` → re-run; key collisions / nondeterministic input; InMemory lost on restart; stale data | Cancellation cannot undo a request already sent; guardrail latency; misreading cwd as isolation | Transient `tools/call` failures not recovered; side effects if a method is misclassified as read-only; duplicated input if the lock convention is violated |
| Re-execution paths covered | Multi-process contention | Checkpoint resume, repeated execution | Resume after HITL approval | Network retry, user interrupt/fork |

### Architecture selection guide (If-Then)

- **If** the external resource is *single-use* (refresh token, one-time payment approval code, reservation slot) and shared by multiple workers
  → **Then** use the OpenHands approach. Single-flight, a distributed lock, re-check inside the lock, and a CAS save are all essential. Decide "who consumes it" before deciding how to retry.
- **If** you cannot control the idempotency of the tool server (third-party MCP, legacy API)
  → **Then** use the Codex approach. Do not automatically retry write calls. Report the failure to the model or user as an "unknown outcome," and retry only read calls.
- **If** expensive *read/compute* nodes re-run on every resume or retry and cost is the problem
  → **Then** use the LangGraph cache. For write nodes, however, do not rely on the cache as an idempotency mechanism, and use `key_func` to strip nondeterministic fields such as timestamps.
- **If** the flow resumes after approval (HITL)
  → **Then** add the OpenAI Agents SDK's double check before and after approval. This re-validates state changes between approval time and execution time.
- **If** the tool is an irreversible write (payment, email, deployment) that *must succeed*
  → **Then** a **hybrid** is the answer. None of the four repos provides a general-purpose idempotency key, so you must combine the following yourself:
  1. Pass an idempotency key derived from the tool-call ID to the external API (server-side dedup).
  2. Record the key and its state (`pending`/`done`/`unknown`) in a local "execution ledger." This is the LangGraph cache extended with a persistent backend.
  3. Take a lock right before execution and re-check the ledger (OpenHands).
  4. Forbid automatic retries for APIs that do not support keys (Codex).

## 5. Applying It to Your Own Project (Experiment Design)

### Scenario: an internal incident-response (RCA) + remediation automation agent

The agent's workflow is:

1. Query logs and metrics (read).
2. Analyze the root cause (LLM).
3. Create a Jira incident ticket (write).
4. Send a notification to the Slack on-call channel (write).
5. Create a config-rollback PR (write, approval required).

There are 3 workers, and runs resume from checkpoints. The external API's p99 timeout is 30 seconds.

For the **fault-injection (chaos) condition**, one of the following is applied at random on each run:

- (a) The connection closes right before a write API responds
- (b) A worker is killed right after a write tool executes but before the checkpoint is saved
- (c) While waiting for approval, the target config has already been rolled back by someone else
- (d) Two workers process the same incident at the same time

### Experiment groups

| Group | Configuration |
|---|---|
| **Baseline (A)** | Every tool call retried 3 times with exponential backoff. Checkpoint saved at every superstep. No dedup |
| **Candidate B (Codex-style)** | Retry read tools only. A write-tool failure is returned to the model as an `unknown_outcome` result, and the model verifies with a lookup tool before deciding |
| **Candidate C (LangGraph-style)** | `CachePolicy(ttl=600)` + `key_func` (timestamp stripped) on every node. Persistent cache backend. Writes are also skipped via the cache |
| **Hybrid (D)** | Per write tool, `idempotency_key = hash(thread_id, step, tool_call_id)`. Persistent ledger (`pending`→`done`). `withLock(key)` + ledger re-check right before execution (OpenHands). No retries for APIs that do not support keys (Codex). Precondition re-check right before execution after approval (Agents SDK). Cache only on read and LLM nodes (LangGraph) |

### Metrics

- **Duplicate side-effect rate:** The fraction of incidents with 2+ Jira tickets, 2+ Slack messages, or 2+ rollback PRs
- **Omission rate:** The fraction of runs where a required ticket or notification is missing
- **Unnecessary execution rate:** Under condition (c), the fraction of runs that created a PR for a config that had already been rolled back
- **Cost and latency:** Token cost per run, number of external API calls, p95 completion latency under fault injection
- **Human intervention rate:** The fraction of runs where a human had to verify an `unknown_outcome`

### Falsifiable hypotheses

- **H1:** Baseline (A) will show a duplicate side-effect rate of **10% or more** under conditions (a) and (b). Hybrid (D) will drop to **0.5% or less** under the same conditions.
  - Rationale: A treats a lost response as a "failure" and calls the write API again. D absorbs the second call with the server-side idempotency key and the local ledger.
  - Falsification condition: If D's duplicate rate exceeds 0.5%, one of the following has failed. Isolate each to find the cause.
    - The external API actually ignores the idempotency key
    - The ledger's `pending` record is persisted later than the actual call
- **H2:** Candidate B (Codex-style) will lower the duplicate side-effect rate to D's level. In exchange, **its omission rate and human intervention rate will be higher than D's**.
  - Expected figure: the omission rate will be at least 3× D's.
  - Rationale: B hands write failures off as `unknown_outcome` instead of recovering automatically. If the model skips the verification lookup or misreads it, the result is a omission.
  - Falsification condition: If the omission-rate gap is under 1.5×, B alone is sufficient. In that case, D's ledger complexity is not justified.
- **H3:** Candidate C (LangGraph-style) will cut LLM cost and read-API call counts the most. However, under condition (b) its duplicate side-effect rate will be **statistically indistinguishable from A's**.
  - Rationale: If the process crashes after the external call but before `cache.set()`, the result is a cache miss and a re-run. The cache is a "result reuse" mechanism, not an "execute exactly once" mechanism.
  - Falsification condition: If C's duplicate rate under (b) falls to half of A's or less, then most crashes are actually landing after `cache.set()`. In that case, re-examine the distribution of kill timings first.
- **H4:** Under condition (c), the unnecessary execution rate will split as follows:
  - D, which re-checks after approval: converges to 0%
  - A, B, and C, which have no re-check: grows in proportion to approval wait time
- **H5:** Under condition (d), D's pre-execution lock will bring **ticket duplication to zero**. In exchange, p95 completion latency will increase over A by **no more than the lock wait time**. The target is within +2 seconds.
  - Falsification condition: If latency grows substantially, the lock scope is wider than "one external call." For example, the LLM analysis step may have ended up inside the lock.

**Decision rule:** The primary metric is the sum of the duplicate side-effect rate and the omission rate. Cost and latency are treated as constraints.

- If D's p95 latency rises by 20% or more over A, or operational complexity (the number of ledger incidents) becomes unmanageable, adopt B as the default.
- Then re-run the experiment with a reduced variant that applies D selectively only to tools where duplication is fatal (the rollback PR).

## 6. Applicability and Remaining Limits

### Edge cases

1. **An "unknown outcome" cannot be eliminated.**
   - If the response is lost after a write request goes out, the client cannot, in principle, distinguish success from failure (the Two Generals problem).
   - None of the four repos *removes* this state. Each simply *handles* it differently.
     - Codex does not retry.
     - OpenHands re-reads the state inside the lock.
     - LangGraph skips only when the result has been stored.
   - 🧠 **AI Code Inference:** In production, then, the existence of a "reconciliation (lookup) API" is a precondition for idempotency design. For an external system with neither a lookup API nor an idempotency key, at-most-once (no retries) is the only safe choice.
2. **Lock and cache lifetimes differ from process lifetimes.**
   - LangGraph's `InMemoryCache` serializes contention only within a single process via `threading.RLock`. It has no effect across restarts or multiple workers.
   - 📌 **Developer Evidence:** In PR #4486, RedisCache was left as a TODO.
   - OpenHands' `keepUnsaved()` is also in-memory, so a restart before the re-save loses the token.
   - Carrying these patterns over to multiple workers without a persistent backend leaves you in a state where "this worker holds the lock, but the other workers don't know."
3. **Nondeterministic inputs make keys unstable.**
   - Keys such as the pickle-hash default or `hash(..., tool_call_id)` change every time if the input contains timestamps, random IDs, or argument ordering that the LLM generates differently on each run.
   - When the key changes, dedup is silently defeated.
   - In particular, if the LLM **regenerates a tool call of the same intent with a different `tool_call_id`** on resume, a key based on the call ID will not recognize it as the same call.
   - 🧠 **AI Code Inference:** The key should be built not from a "model-generated ID" but from **values normalized to business meaning**, for example `(incident_id, action_type, target)`.
4. **There is no way to express partial success.**
   - If a single tool bundles several external calls (e.g., create a ticket + assign an owner + attach a label), a mid-way failure leaves no record in the ledger of what completed.
   - 🧠 **AI Code Inference:** LangGraph's `_cacheable()` considers only INTERRUPT and ERROR. No partial-success policy is visible in the code. For irreversible tools, it is safer to split them finely: **one external call = one tool**.
5. **Cancellation from a parallel guardrail can come too late.**
   - `cancel_tools_on_input_guardrail_rejection` cancels in-flight tools. But it cannot undo a request that has already left the socket.
   - If the configuration allows an irreversible tool to start before the guardrail verdict, parallel mode is unsuitable. At minimum, that tool should be switched to run sequentially after the guardrail completes.

### Production checklist

- [ ] **Tool classification table:** Have you classified every tool as `read` / `idempotent-write` (key supported) / `non-idempotent-write`?
  - Is automatic retry allowed only for the first two kinds? (The Codex PR #25147 principle)
- [ ] **Write-ahead ledger:** Do you persist `pending` to the ledger **before** an irreversible call?
  - On resume, do you classify a `pending` state as `unknown` and start with a reconciliation lookup, rather than assuming "done" or "not executed"?
- [ ] **Re-check inside the lock:** Right before consuming a shared resource, do you take a lock and re-read the latest state?
  - Is the save done under a CAS condition (the `replacing` approach)?
  - Is the lock scope minimized to a single external call?
- [ ] **No error caching:** Are you sure that errors and interrupt results are never recorded in the cache or in the ledger's `done` state?
  - Is there an operational path for forcibly invalidating a specific key (a feature like `clear_cache()`)?
- [ ] **Chaos regression tests:** Do you regularly inject the fault conditions (a)-(d) from Section 5 in CI or staging?
  - Do you block deployment when the duplicate side-effect rate is non-zero?
  - Do you turn off the cache during measurement so it does not mask variance in statistical tests? (A point raised in the PR #4486 review)

## 7. Likely Interview Follow-Ups (Deep-Dive Q&A)

### Q1. "We added exponential backoff and a max retry count, so isn't that safe?"

- **The trap:** Backoff handles **load**. It does not handle **semantic safety**. If a write request was processed by the server and only the response was lost, no amount of backoff prevents the second call from becoming a second payment.
- **Model line of reasoning:**
  1. Before setting a retry policy, first ask "does repeating this call produce the same result?" and classify the method or tool.
  2. Codex PR #25147 rejected retrying `tools/call` on the grounds that it *"would risk replaying side-effecting tool calls"*. Instead, it confined retries to `initialize` and the read-only `tools/list`.
  3. Point out the trade-off. Blocking write retries lowers availability (transient failures are exposed to the user). To compensate, either make writes "safe to retry" with a server-side idempotency key, or provide a manual re-run path after a reconciliation lookup.
- **Prepare for the follow-up:** "Then who generates the idempotency key?"
  - The client must generate it **before retrying** and keep it fixed. Generating a new one per retry defeats the purpose.
  - In an agent, a business-meaning key is more stable than a `tool_call_id` that the LLM may regenerate.

### Q2. "Doesn't turning on LangGraph's node cache solve duplicate execution on checkpoint resume?"

- **Model line of reasoning:**
  1. Pin down when the cache is used. `cache.set()` happens **after the node completes**. In the window "external call succeeded → crash before cache store," resume gets a cache miss and repeats the external call.
  2. 📌 As the `_loop.py` L169-172 comment says, a cache hit is a mechanism that *skips* the node. That is why errors are not cached. In other words, the cache is an optimization for "result reuse," not an exactly-once guarantee.
  3. Reducing checkpoint saves, as with `Durability='exit'`, moves the resume point earlier. That widens the re-execution scope. Mention that "saving cost" and "minimizing re-execution scope" pull in opposite directions.
  4. The conclusion: use the cache for read and LLM nodes, and for write nodes use **a `pending` record before the call + a server-side key**. A cache cannot replace a ledger.
- **What's being evaluated:** whether you distinguish "preventing duplicate saves" from "preventing duplicate execution," and whether you can point to the crash-timing window concretely.

### Q3. "A distributed lock should be enough. Why does OpenHands also re-read inside the lock and add a CAS?"

- **Model line of reasoning:**
  1. What a lock guarantees is **"only one runs at a time"**, no more. When a waiting process finally acquires the lock, the previous process may already have consumed the refresh token. Proceeding with a value read before the lock would reuse a spent token. That is why it re-reads with `readGrant()` inside the lock (double-checked).
  2. The CAS (`replacing: current.refreshToken`) prevents a different problem. If a path outside the lock (e.g., the user's new sign-in) replaced the grant, it stops a late-arriving refresh result from overwriting it.
     - 📌 L207-210 comment: *"A grant replaced meanwhile, by a new sign-in for the team, is never overwritten or forgotten by this late answer."*
  3. Summarize the trade-offs.
     - If you make the external call while holding the lock, its latency propagates to every waiter.
     - If the lock TTL is shorter than the external call, a second consumption can happen after the lock has expired.
     - So the lock TTL must be set longer than the external call's p99 timeout. At the same time, a fencing token (the CAS condition) must reject "late writes from an expired lock."
- **Prepare for the follow-up:** "Why is there a separate Map-based single-flight?"
  - To coalesce N requests within the same process into one without lock contention, reducing load on the store.
  - The first line (in-process) and second line (cross-process) of defense are separate because their cost structures differ.

### Q4. "What is risky when resuming after HITL approval, and how do you prevent it?"

- **Model line of reasoning:**
  1. The risk is TOCTOU. A precondition validated at approval time may no longer hold at execution time. For example, someone else has already rolled it back, or the target resource has changed.
  2. 📌 The OpenAI Agents SDK checks before approval when `pre_approval_tool_input_guardrails=True`, and *"The same guardrails still run again immediately before tool execution after approval."* In other words, it checks again right before execution. This is the same principle as OpenHands' "re-check inside the lock": **validate right before use, and where possible inside the same atomic section.**
  3. Also handle history consistency on resume. On fork, Codex appends the **same** `<turn_aborted>` marker as a real interrupt. This reduces the ambiguity of the model mistaking an unfinished tool call for "completed" and skipping it, or for "not executed" and running it again.
  4. Summarize the trade-offs.
     - Re-checks add latency, and cost too if the guardrail is LLM-based.
     - If a post-approval re-check rejects the call, the task the user approved does not run. The UX must be able to explain "why it didn't run."
     - In conclusion, applying re-checks selectively only to irreversible tools is the realistic choice.
- **What's being evaluated:** whether you avoid mistaking a guardrail for "duplicate prevention." You should be able to explain the **layer separation**: a guardrail *blocks calls that must not run*, while dedup is handled by separate mechanisms (keys, ledgers, retry-scope limits).
