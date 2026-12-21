---
chapter: "14"
chapter_title: "Concurrency"
problem_id: "14-01"
title: "Running Multiple Tool Calls in Parallel While Guaranteeing Concurrency Limits and Message Ordering"
repos: [lightrag, codex, crewai, langgraph]
tags: [parallel-tool-calls, bounded-concurrency, semaphore, ordering-guarantee, reducer, cancellation-safety]
---

# Chapter 14. Concurrency — Problem 01. Running Multiple Tool Calls in Parallel While Guaranteeing Concurrency Limits and Message Ordering

> **Core question:** How do you handle parallel tool execution and state conflicts?

## 1. Problem Statement

Imagine an LLM that returns five `tool_calls` in a single turn. For an incident-analysis agent, these might be `search_logs`, `query_metrics`, `get_traces`, `list_deployments`, and `describe_pod`. Engineers typically have three options, and each one fails in a different way.

| Approach | Looks like | What actually breaks |
|---|---|---|
| **Sequential execution** | Safe | If each tool takes 2–3 seconds, turn latency exceeds 10 seconds. User interrupts increase, and timeout retries inflate token cost. |
| **Unbounded parallelism (`gather(*all)`)** | Fast | Cascading 429s (rate limits) from external APIs. The shared thread pool saturates, so **unrelated work (lock acquisition, auth hashing) starves.** If results are recorded in completion order, `call_id` and result order diverge, and the model pairs results with the wrong calls. |
| **Parallel + direct writes to shared state** | Fast and simple | When two tools write to the same state field (message list, memory, vector collection) at once, only the last write survives. Depending on cancellation timing, an **orphaned lock can deadlock the entire process.** |

This problem actually decomposes into three sub-problems.

1. **Bounding:** How many calls may run at once, and where do you enforce the limit (globally, per resource, per loop)?
2. **Ordering:** Can you run calls in parallel while making the order in which results are recorded to history or state deterministic?
3. **Merging & Cancellation:** How do you merge parallel results written to the same state, and what do you guarantee if execution is cancelled midway?

Each of the four repos compared in this chapter digs deep into a different part of these three axes.

- **LightRAG:** bounding and cancellation safety
- **Codex:** parallel execution and ordering on top of a single active turn
- **CrewAI:** write serialization and parallel-candidate computation
- **LangGraph:** deterministic merge ordering

---

## 2. Anatomy of Each Open-Source Solution

### Solution A. LightRAG — Resource-Dedicated Bounded Executor + Asymmetric Cancellation Semantics + Reader Gate

- **Execution flow:**
  `call run_in_milvus_executor` → `get_loop_semaphore('milvus', MILVUS_SUBMIT_LIMIT) limits per-loop submissions` → `bounded_submit(get_milvus_executor()) submits to the dedicated thread pool` → (for writes/deletes) `run_in_milvus_executor_uninterruptible` → `_bounded_submit_impl(wait_for_completion=True, on_committed)` → on success, run `on_committed`

- **Key implementation details:**
  - **Dedicated pool isolation:** Blocking Milvus SDK calls are kept off the default asyncio executor. LightRAG uses a dedicated `ThreadPoolExecutor` sized `MILVUS_SUBMIT_LIMIT`, and uses the same value as the per-loop semaphore size. The result is "pool workers = number of concurrent submissions allowed."
  - **Asymmetric cancellation:**
    - Reads (`run_in_milvus_executor`) allow ordinary cancellation.
    - Writes and deletes are wrapped in `run_in_milvus_executor_uninterruptible`. Even if the caller is cancelled, it waits until the actual SDK call finishes before exiting (`wait_for_completion=True`). The `on_committed` callback runs only if the commit succeeded.
  - **`_CollectionGate` (reader lease + drop barrier):**
    - The read path increments the lease in `acquire_read()` first, then **re-checks** the gate state. If the gate closed in between, it releases the lease and retries. This is a double-check pattern.
    - The rebuild path proceeds as `close()` (block new leases) → `wait_idle()` (drain in-flight leases) → drop/rebuild → `reopen()` in `finally`.
  - **Orphaned-lock prevention:** `UnifiedLock._acquire_mp_lock_in_executor` wraps `run_in_executor(lock.acquire)` in `asyncio.shield`. Even if the waiting coroutine is cancelled, the executor thread eventually acquires the lock, and at that point **a completion callback releases it immediately.**
  - **Default limits:** `DEFAULT_MAX_ASYNC = 4` (async LLM concurrency), `DEFAULT_MAX_PARALLEL_INSERT = 3` (parallel inserts). Keyed-lease polling starts at `_KEYED_LEASE_POLL_BASE = 0.02` seconds and backs off up to `_KEYED_LEASE_POLL_MAX = 0.5` seconds.

- **Implementation code:**
  - [milvus_impl.py (L57-L128)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L57-L128): dedicated pool, per-loop semaphore, submission-invariant comments
  - [milvus_impl.py (L131-L172)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L131-L172): `run_in_milvus_executor_uninterruptible`
  - [milvus_impl.py (L200-L266)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L200-L266): `_CollectionGate`
  - [shared_storage.py (L255-L290)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/shared_storage.py#L255-L290): `UnifiedLock._acquire_mp_lock_in_executor`
  - [constants.py (L112-L114)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L112-L114): `DEFAULT_MAX_ASYNC` / `DEFAULT_MAX_PARALLEL_INSERT`

- **Strengths:**
  - Slow external I/O never occupies the shared default executor, so **unrelated work such as lock acquisition or login doesn't starve.**
  - Because write cancellation is deferred, you never get a ghost write where "the caller released the lock but the SDK call is still alive."
  - Leases are taken per single submission, so drain wait time is bounded.
- **Weaknesses:**
  - The semaphore is **per event loop** while the executor is **per process**. With N loops, up to N times as many submissions can queue in front of the pool.
  - When the pool is saturated, a rebuild must wait through multiple round trips.
  - There are many invariants, such as "no nested submission inside a submitted callable, no re-acquiring NamespaceLock." Violating them causes deadlocks.
- **Best suited for:** Server-style agent backends that run multiple gunicorn workers alongside external systems with synchronous SDKs (vector DBs, legacy APIs), where each tool is "slow blocking I/O."

- **Separating design intent:**
  - 📌 **Developer Evidence:** (All from code comments and docstrings; the collected PR/Issue data contains no explicit mention)
    - `milvus_impl.py` comment: The default executor has an **unbounded wait queue** and is shared with `UnifiedLock` and login hashing. Putting Milvus calls there would make lock acquisition queue up behind them.
    - Comment in the same file: `run_in_storage_io` has **a single worker**, which would serialize every search behind one flush. In other words, "single-worker serialization" is an explicitly rejected alternative.
    - Docstring: If the caller releases the lock mid-write, the still-running call **can delete rows written by another writer.**
    - `shared_storage.py` docstring: If a cancelled executor thread eventually acquires the lock, no owner remains to release it, and **every process deadlocks.**
  - 🧠 **AI Code Inference:**
    - Giving reads and writes different cancellation semantics hard-codes an asymmetric requirement into the code: "reads want fast response, writes want consistency."
    - Taking leases per **submission** rather than per method seems intended to keep long spans, such as waiting on embedding generation, from blocking the rebuild path.
    - The key point is choosing a middle value (`MILVUS_SUBMIT_LIMIT`) rather than either the shared default executor or a single worker. It is empirical evidence that the answer between this chapter's "sequential vs. unbounded parallel" is a **per-resource bounded pool.**

---

### Solution B. OpenAI Codex CLI — One Active Turn per Session + Parallel ToolCallRuntime + Purpose-Specific Semaphores

- **Execution flow:**
  `user input` → `secure a single active turn via active_turn: Mutex<Option<ActiveTurn>>` → `route the model's tool_calls through ToolRouter` → `execute in parallel with tools::parallel::ToolCallRuntime` → `accumulate file changes in SharedTurnDiffTracker` → (inferred) `collect results in original call order with FuturesOrdered` → `record to history`

- **Key implementation details:**
  - **Serial outside, parallel inside:** At the session level, the invariant "at most one task at a time" holds. Parallelism is allowed only among **tool calls within a single turn.** Cross-turn message-ordering problems therefore cannot arise structurally.
  - **Order-preserving collection:** `turn.rs` imports `FuturesOrdered`. Rust's `FuturesOrdered` drives its inner futures concurrently but yields results **in the order they were pushed.** Notably, this is not completion order.
  - **Purpose-specific Semaphore split:** Each shared resource gets its own independent lock.
    - `initial_context_publication`: serializes prefix publication until the baseline context is installed.
    - `thread_settings_persistence: Arc<Semaphore>`: serializes settings persistence.
    - `managed_network_proxy_refresh_lock`: serializes the proxy's rebuild/apply cycles. Each cycle **rebuilds from scratch from the current `SessionState`.**
    - `mcp_refresh`: owns invalidation and serializes refreshes. It **does not block calls that were already captured.**
  - **Lifetime separation:** `McpToolApprovalMetadataMap = HashMap<(McpServerKey, String), Weak<McpToolApprovalContext>>`. The approval context of an in-flight MCP call is referenced via `Weak`. When the call ends, the lookup table entry is invalidated automatically.

- **Implementation code:**
  - [session.rs (L76-L138)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L76-L138): `Session` struct, single-task convention, purpose-specific Semaphores, TaskTracker, Weak approval map
  - [turn.rs (L74-L82)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L74-L82): `ToolRouter` / `ToolCallRuntime` / `SharedTurnDiffTracker` imports
  - [turn.rs (L162-L162)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L162-L162): `FuturesOrdered` import

- **Strengths:**
  - Locks are split by purpose, so proxy-rebuild I/O doesn't block MCP refresh or settings persistence.
  - The single-active-turn invariant makes reasoning about conversation-history order extremely simple.
  - The `Weak` map decouples "lifetime of an in-flight call" from "lookup table," preventing leaks and dangling references.
- **Weaknesses:**
  - There are many kinds of Semaphores. Without a documented lock-acquisition order, deadlock risk emerges.
  - Within a session, there is **no turn-level parallelism.** Greater parallelism relies on sub-agent threads.
  - In the provided code range, the **concurrency limit for parallel tool calls** is not visible.
- **Best suited for:** Local coding agents or IDE agent runtimes that share a single conversation state while tool calls, MCP refreshes, and settings changes overlap asynchronously.

- **Separating design intent:**
  - 📌 **Developer Evidence:** (Code comments; the collected PR/Issue data contains no explicit mention)
    - `session.rs` L78 comment: *"A session has at most 1 running task at a time, and can be interrupted by user input."*
    - `session.rs` L104-105 comment: *"Serializes rebuild/apply cycles for the running proxy; each cycle rebuilds from the current SessionState while holding this lock."*
    - `session.rs` L116 comment: *"Owns invalidation and serializes refreshes without blocking captured calls."*
  - 🧠 **AI Code Inference:**
    - Judging from the `FuturesOrdered` import, parallel tool results are presumably recorded in history **in original `call_id` order** to honor the model's ordering expectations. However, the actual usage body wasn't included in the input, so this cannot be confirmed.
    - "Rebuild from current state every time" for proxy refresh sidesteps the problem through **idempotent reconstruction** rather than confronting races between incremental patches head-on.
    - `SharedTurnDiffTracker` accumulates file changes from parallel tools. But conflict detection when two tools modify the same file concurrently is not visible in the provided code. This remains an open area.

---

### Solution C. CrewAI — Single-Worker Write Pool + Context Propagation + Dependency-Based Parallel Candidate Computation

- **Execution flow:**
  `remember()` → `_submit_save`: acquire `_reset_lock` (RLock) → `contextvars.copy_context()` → `_save_pool.submit(ctx.run, fn)` → add future to `_pending_saves` (guarded by `_pending_lock`) → wait in `drain_writes()`
  (if the pool is shut down and `RuntimeError` is raised) → **synchronous fallback execution**
  Planning side: `get_ready_todos()` → if `can_parallelize` (= `len(get_ready_todos()) > 1`), independent steps are treated as parallel candidates

- **Key implementation details:**
  - **Write serialization:** `_save_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='memory-save')`. Memory saves (including LLM-based consolidation) always queue in a single line.
  - **Blocking reset/save races:** Submission itself happens under `_reset_lock`. A new save cannot slip in during a reset.
  - **contextvars copy:** Because execution goes through `ctx.run`, the caller's context variables (presumably events and tracing scope) persist in the background thread.
  - **Copy safety:** `Memory.__deepcopy__` does not copy private attributes that cannot be pickled, such as `ThreadPoolExecutor` or `Lock`; it creates new ones instead.
  - **State isolation:** The Flow's `_build_definition_state_model` clones the default state with `copy.deepcopy(state_definition.default)`. Flows built from the same declaration thus never share inner lists or dicts.
  - **Parallel-candidate determination:** `TodoList.can_parallelize` is true when two or more pending items have their dependencies satisfied. What sets it apart from the other repos is that "can these run at once?" is **computed from the dependency graph.**
  - Additionally, `_conversation_flow_lock = Lock()` in `agent/core.py` protects the conversational flow.

- **Implementation code:**
  - [unified_memory.py (L170-L209)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L170-L209): `_save_pool`, locks, `__deepcopy__`
  - [unified_memory.py (L302-L320)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L302-L320): `_submit_save`
  - [runtime/__init__.py (L192-L201)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/flow/runtime/__init__.py#L192-L201): `_build_definition_state_model`
  - [planning_types.py (L147-L159)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L147-L159): `TodoList.can_parallelize` / `running_count`

- **Strengths:**
  - It **eliminates races in "read → compare → write" consolidation structurally, with a single worker.** No complicated lock design is needed.
  - Saves proceed in the background without blocking the agent loop.
  - Deepcopy prevents the classic mutable-default bug where "flow A's state changes leak into flow B."
- **Weaknesses:**
  - When saves burst, the single-worker queue backs up.
  - Recalling right after an async save can miss memories not yet applied (no read-your-writes guarantee; `drain_writes()` is required).
  - If deepcopy fails, it falls back to a shallow dict copy, so isolation may be incomplete.
  - On the synchronous fallback path, the calling thread blocks.
- **Best suited for:** Multi-agent crews where several agents and threads share one Memory instance, and write consistency matters more than write throughput.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `unified_memory.py` L303-L307 comment: *"The future is tracked so that drain_writes() can wait for it. If the pool has been shut down ... the save runs synchronously as a fallback so late saves still succeed"*
    - `flow/runtime/__init__.py` L196-L197 comment: *"Isolate nested values. A shallow dict() copy leaves inner containers shared across flows built from the same declaration"*
    - `unified_memory.py` L180 comment: *"Deepcopy that handles unpickleable private attrs (ThreadPoolExecutor, Lock)"*
    - [PR #4420 "New Unified Memory System"](https://github.com/crewAIInc/crewAI/pull/4420): It was reported that the Flow state proxies (`LockedListProxy`, `LockedDictProxy`) failed `isinstance` checks. The fix made them **subclass** list/dict so lock-protected state proxies behave like ordinary containers.
  - 🧠 **AI Code Inference:**
    - With the simple model "writes serialized, reads parallel," the intent seems to be securing consolidation atomicity without fine-grained locking. CrewAI **adopted** the single-worker serialization that LightRAG **rejected.** The difference lies in the target workload: whether search latency matters (LightRAG) or write consistency matters (CrewAI).
    - Copying `contextvars` is presumed to carry the parent scope of the event bus and tracing through to background save events.

---

### Solution D. LangGraph — Merging Parallel Results via Reducer Annotations + Deterministic Write Sorting

- **Execution flow:**
  Declare `class State(TypedDict): messages: Annotated[list, add_messages]` → `StateGraph._add_schema()` parses `Annotated` and creates a `BinaryOperatorAggregate` channel → parallel nodes in the same superstep write to `messages` → `apply_writes()` calls `BinaryOperatorAggregate.update()` in `writes_sort_key` order → sequential aggregation through the reducer → save checkpoint

- **Key implementation details:**
  - **Declarative merge strategy:**
    - A field with a reducer becomes a `BinaryOperatorAggregate` that combines all parallel writes.
    - A field without a reducer becomes a `LastValue` channel where the last write wins. Reducers are therefore opt-in.
  - **Deterministic ordering:** Writes from parallel tasks are sorted with `writes_sort_key(task_path, task_id, idx)` and then applied. **Regardless of actual completion order**, the same superstep always aggregates in the same order.
  - **Replay consistency:** When a checkpointer replays stored writes, it must also sort by the same key. This contract is spelled out in the `checkpoint/base` layer.
  - **Functional API:** A function wrapped with `@task` returns a Future immediately on call (`_TaskFunction.__call__`). `retry_policy`, `cache_policy`, and `timeout` are delegated to `_call_with_options`. The usage pattern is `futures = [t(x) for x in items]; [f.result() for f in futures]`. Because **the order in which you read results is the list order**, order preservation is built into the usage pattern itself.

- **Implementation code:**
  - [state.py (L135-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/graph/state.py#L135-L204): `StateGraph`, Annotated reducer parsing
  - [checkpoint/base/__init__.py (L193-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L193-L204): `writes_sort_key`
  - [func/__init__.py (L86-L94)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/func/__init__.py#L86-L94): `_TaskFunction.__call__`

- **Strengths:**
  - The merge strategy is attached to the type, so "how does this field combine under parallel writes?" is visible directly in code review.
  - A sort key removes the nondeterminism of completion order, so the same input yields the same state. This enables reproduction, debugging, and time travel.
  - `@task` Futures are integrated with checkpointing, retries, and caching.
- **Weaknesses:**
  - The sort order is based on `task_path` and `task_id`, so it does not necessarily match "the order the LLM called the tools." If a reducer is order-sensitive, results may defy intuition.
  - If parallel nodes write to a field with no reducer, **silent data loss** (LastValue) occurs.
  - The provided code range does not include a mechanism for a **concurrency limit** (how many tasks run at once).
- **Best suited for:** Aggregations that are commutative or have a clear order, such as message accumulation, vote tallies, and merging parallel search results. Also workflows that need checkpoint-based resumption and reproducibility.

- **Separating design intent:**
  - 📌 **Developer Evidence:** (Docstrings; the collected PR/Issue data contains no explicit mention)
    - `checkpoint/base/__init__.py` L193-204 docstring: *"Live execution applies a super-step's tasks in this order, so a saver that replays stored writes... must sort them by it too, or an order-sensitive reducer rebuilds a different value"*
    - `func/__init__.py` docstring example: `futures = [add_one_task(n) for n in numbers]; results = [f.result() for f in futures]`
  - 🧠 **AI Code Inference:**
    - LangGraph solves "ordering of parallel execution" **at apply time rather than at execution time.** Execution may finish in any order; a deterministic order is enforced only when results are applied to state.
    - Since `task_id` is derived from a path hash, sort collisions may occur when tasks on the same path run multiple times.
    - Making `LastValue` the default improves usability for simple cases. The cost is that users must recognize the risk of data loss under parallel writes themselves.

---

## 3. Tracing the Issue · PR Decision Process

In the collected data, the only Issue/PR directly tied to this problem is **CrewAI PR #4420.** For LightRAG, Codex, and LangGraph, only code-comment and docstring evidence exists. Below, we trace PR #4420 as an actual decision flow and reconstruct the design flow of the rest from the **traces of "rejected alternatives" left in comments.**

### 3-1. CrewAI PR #4420 — Type Compatibility of Lock-Protected State Proxies

```mermaid
flowchart LR
  A["Problem raised: LockedListProxy / LockedDictProxy fail isinstance checks"] --> B["Existing limitation: lock-wrapped proxies not recognized as list/dict"]
  B --> C["Options: keep wrapper vs. subclass built-in types"]
  C --> D["Adopted: PR 4420 fixes it by subclassing list/dict"]
  D --> E["Remaining limitation: details of the fix not visible in collected body"]
```

- Link: [crewAIInc/crewAI PR #4420 — New Unified Memory System](https://github.com/crewAIInc/crewAI/pull/4420)
- 📌 **Developer Evidence:** The Flow state proxies `LockedListProxy` and `LockedDictProxy` failed `isinstance` checks. They were changed to subclass list/dict so lock-protected state proxies behave like ordinary containers. The details of the fix cannot be confirmed because the provided body is truncated.
- 🧠 **AI Code Inference:** Wrapping state in a proxy for concurrency protection breaks `isinstance(x, list)` branches in user code and Pydantic validation. **"Type transparency breaks the moment you add concurrency safety"** is a very common secondary failure in parallel state management. Subclassing restores transparency. However, you must verify that code paths in `list`'s C-implemented methods that the proxy doesn't override (e.g., some in-place operations) can't bypass the lock.

### 3-2. LightRAG's Rejected-Alternatives Flow, Reconstructed from Code Comments

```mermaid
flowchart LR
  A["Problem: running blocking Milvus SDK calls from async code"] --> B["Option 1: use the default executor"]
  B --> B2["Rejected: unbounded queue + shared with UnifiedLock and login hashing → lock acquisition pushed back"]
  A --> C["Option 2: run_in_storage_io single worker"]
  C --> C2["Rejected: all searches serialized behind one flush"]
  B2 --> D["Adopted: dedicated MILVUS_SUBMIT_LIMIT pool + per-loop semaphore"]
  C2 --> D
  D --> E["New problem: cancelling a write deletes other writers' rows · orphaned-lock deadlock"]
  E --> F["Adopted: uninterruptible writes + asyncio.shield callback release"]
```

- 📌 **Developer Evidence:** The rejection reasons for every node are actually written in the comments and docstrings of `milvus_impl.py` and `shared_storage.py`. No related PR/Issue numbers exist in the collected data.
- 🧠 **AI Code Inference:** The structure rejects the two alternatives as "too shared" and "too serialized," respectively, and converges on a middle value. It exactly reproduces this chapter's baseline scenario of "sequential vs. unbounded parallel."

### 3-3. Recommended Keywords for Further Research

For repos with sparse PR data, collecting additional Issues/PRs with the keywords below can strengthen the decision evidence.

- **codex:** `parallel tool calls`, `ToolCallRuntime`, `FuturesOrdered`, `call_id order`, `parallel_tool_calls`, `turn diff conflict`
- **langgraph:** `writes_sort_key`, `order-sensitive reducer`, `InvalidUpdateError`, `max_concurrency`, `parallel node LastValue`
- **lightrag:** `MILVUS_SUBMIT_LIMIT`, `default executor starvation`, `orphaned lock`, `UnifiedLock cancel`, `gunicorn workers deadlock`
- **crewai:** `drain_writes`, `memory save race`, `can_parallelize`, `LockedListProxy`

---

## 4. Technical Comparison and Selection Criteria

| Dimension | LightRAG | Codex CLI | CrewAI | LangGraph |
|---|---|---|---|---|
| Core mechanism | Resource-dedicated bounded thread pool + per-loop semaphore + asymmetric cancellation + reader gate | One active turn per session + parallel `ToolCallRuntime` + purpose-specific Semaphores | Single-worker write pool + RLock + contextvars propagation + dependency-based parallel candidates | Reducer channel (`BinaryOperatorAggregate`) + deterministic application via `writes_sort_key` |
| Primary sub-problem addressed | **Bounding** + cancellation safety | **Boundary serialization** + ordering (inferred) | **Write consistency** + parallelizability judgment | **Merging** + order reproducibility |
| Decision criterion / trigger | Whether a semaphore slot is free at submission, whether it's a write (uninterruptible branch), whether the gate is open | Whether `active_turn` is empty, per-resource Semaphores | `remember()` call, pool shutdown (`RuntimeError`), `len(get_ready_todos()) > 1` | Writes to the same channel in the same superstep, whether a reducer is declared |
| When it acts | **Submission time** (admission control) and cancellation time | Turn start (admission) + result-collection time | Write submission time (queuing) | **Apply time** (end of superstep) |
| Ordering guarantee | Not an ordering guarantee (manages limits only) | Call order preserved via `FuturesOrdered` (inferred) | Single-worker FIFO: write order = submission order | `(task_path, task_id, idx)` sort |
| Re-execution / reproducibility | Low (execution order nondeterministic) | Turn-level history reproducible; internal execution order nondeterministic | Write order reproducible; execution order nondeterministic | **High.** Checkpoint replay reconstructs the same value using the same sort key |
| Extra LLM call cost | None | None | LLM may be used for consolidation on the save path (serialized, so throughput-limited) | None |
| Expected risks / failure modes | Deadlock on nested submission or NamespaceLock re-acquisition; N× queueing with multiple loops | Deadlock if Semaphore acquisition order is violated; concurrent edits to the same file go undetected | Queue backlog, read-your-writes violations, lost writes if `drain_writes` is skipped | Silent loss in fields missing a reducer; unintuitive results from order-sensitive reducers |

### Architecture Selection Guide (If-Then)

- **If** your tools are slow blocking I/O on synchronous SDKs (vector DBs, legacy REST) and the server runs multiple workers
  → Give each tool (or external system) its own **LightRAG-style resource-dedicated bounded pool.** Never share the default `asyncio` executor.
- **If** tools have side effects (writes, deletes, payments, deployments) and users interrupt frequently
  → Make **only writes uninterruptible**, and update downstream state (history recording, cache invalidation) via an `on_committed` callback only when the commit succeeds. Let read tools be cancelled normally to preserve interrupt responsiveness.
- **If** the order of result messages returned to the model must match `call_id` order (the OpenAI/Anthropic tool-result convention)
  → Use **parallel execution with an order-preserving collection** (Rust `FuturesOrdered`; in Python, the return order of `asyncio.gather` or an index-based slot array). **Do not append in completion order.**
- **If** parallel tools must write results into the same state field (messages, evidence list, scores)
  → Merge at apply time with **LangGraph-style reducer declarations + a deterministic sort key.** For fields without a reducer, add a static check (or runtime assert) that forbids parallel writes.
- **If** writes have a "read → compare → write" structure (consolidation, dedup, upsert-merge) that needs atomicity and write throughput is low
  → Serialize with a **CrewAI-style single-worker write queue**, and place a barrier like `drain_writes()` before reads to secure read-your-writes.
- **If** a session has many asynchronously overlapping management tasks (settings persistence, MCP refresh, proxy rebuild)
  → Apply **Codex-style purpose-specific Semaphore splitting + idempotent rebuilds.** At the same time, **pin down the lock-acquisition-order convention in documentation.**
- **If** you can't tell from LLM output alone which tools depend on each other's output
  → **Compute parallel candidates from a dependency graph, like CrewAI's `can_parallelize`.** Don't assume "the model returned them together = independent."

> **Hybrid conclusion:** The four repos' solutions are not substitutes for each other; they are **complementary pieces at different layers.** The practical answer usually takes this shape:
> `admission control (LightRAG)` + `boundary serialization (Codex)` + `write serialization (CrewAI)` + `deterministic merge (LangGraph)`

---

## 5. Applying This to Your Project (Experiment Design)

### 5-1. Real-World Domain Scenario

**Scenario: Kubernetes incident-analysis (SRE) agent**

- A user asks, "Find the cause of the payment API latency spike."
- The LLM returns an average of 4–7 `tool_calls` per turn.
  - Reads: `search_logs` (Elasticsearch, sync SDK), `query_metrics` (Prometheus HTTP), `get_traces` (Jaeger), `describe_pod` (kube API)
  - Writes: `annotate_incident` (add a note to the incident ticket), `save_finding` (store findings in vector memory)
- Constraints
  - Elasticsearch is a shared cluster resource, so **3 or more concurrent queries trigger 429s.**
  - The incident-ticket API **keeps only the last write** when the same ticket receives concurrent PATCHes.
  - On-call engineers often **interrupt mid-run** when they don't like the results.
  - The server runs as gunicorn with 4 workers × 1 event loop per worker.

### 5-2. Experimental Groups

| Group | Configuration | Limit | Ordering | Merge / Cancellation |
|---|---|---|---|---|
| **A. Baseline** | Sequentially `await` all tools in a `for` loop | 1 | Naturally call order | Direct append; immediate stop on cancel |
| **B. Unbounded parallel** | `asyncio.gather(*all_calls)` + blocking SDKs on the default executor (`run_in_executor(None, ...)`) | Unbounded | Append to history in completion order | Direct writes to shared state; ordinary cancellation |
| **C. Per-resource bounded (LightRAG-style)** | Dedicated `ThreadPoolExecutor(max_workers=k)` per external system + per-loop `Semaphore(k)` (k=2 for ES) | k per resource | Restore `call_id` order via `gather` return index | Write tools use `asyncio.shield` + wait for completion, callback after commit |
| **D. Hybrid** | C + single-worker write queue for write tools (CrewAI-style) + result merging via reducer and sort key `(turn_id, call_index)` (LangGraph-style) + single-active-turn boundary (Codex-style) | k per resource + 1 turn | Sort by `call_index`, then record in a batch | Write serialization + uninterruptible + drain barrier before reads |

### 5-3. Metrics

| Category | Metric | How to measure |
|---|---|---|
| Latency | Turn p50/p95 latency (seconds) | From first tool_call dispatch to last result recorded |
| Stability | External API 429 rate, retry count | Aggregate HTTP status in the tool wrapper |
| Isolation | **Unrelated-work wait time** | While parallel tools run, measure `UnifiedLock`-like lock-acquisition delay and login-hashing delay from a separate loop |
| Ordering correctness | `call_id` ↔ result mismatch rate | After history replay, compare the `call_id` order of tool_results with the original tool_calls order |
| Consistency | Write loss rate | Add N notes to the same ticket in parallel; (notes actually retained) / N |
| Cancellation safety | Number of orphaned locks / ghost writes | Inject 1,000 interrupts at random points (chaos test), then inspect lock state and write logs |
| Reproducibility | State-hash match rate on re-runs with identical input | Re-run 20 times using recorded tool responses (with randomized delays) |
| Quality | Root-cause-analysis accuracy | LLM-as-judge + human review against ground-truth RCAs of 50 past incidents |

### 5-4. Hypotheses

- **H1 (Latency):** C and D reduce turn p95 latency by **50% or more** versus A. B has the best p50, but its p95 is worse than C's because of 429 retries.
- **H2 (Isolation):** In B, parallel SDK calls occupy the default executor, so unrelated lock-acquisition delay **spikes into the multi-second range**; in C/D there is no meaningful increase over the baseline (A).
- **H3 (Ordering):** B has a `call_id` mismatch rate above 0, and RCA accuracy drops in turns with mismatches. A/C/D have a 0% mismatch rate.
- **H4 (Consistency):** Parallel ticket-write loss rate is above 0 for B and C, and 0% only for D, which has a write queue. → This confirms that "limits alone do not solve write consistency on the same resource."
- **H5 (Cancellation):** In chaos tests, B produces at least one orphaned lock or ghost write, while C/D, which apply shield and completion waiting, produce zero.
- **H6 (Reproducibility):** State-hash match rate is 100% for D and below 100% for the other parallel groups.

> **Decision rule:** If D is more than 10% slower than C on latency, first isolate whether write-queue backlog is the cause (experiment by write-tool ratio). For workloads with a low write ratio, concluding that C + order restoration alone is sufficient is also a valid result.

---

## 6. Applicability Conditions and Remaining Limitations

### 6-1. Edge Cases

- **Hidden dependencies between tools:** Some calls are **returned together but are logically sequential**, such as when the model returns `create_branch` and `push_commit` in the same turn. Under parallel execution, the latter finishes first and fails. Declare `depends_on` or `side_effect_scope` in tool metadata and compute parallelizability from a graph, as CrewAI's `can_parallelize` does.
- **Parallel writes to the same resource:** As Codex leaves unresolved in `SharedTurnDiffTracker`, when two tools modify the same file or the same ticket concurrently, limits and ordering guarantees alone cannot prevent conflicts. You need keyed locks per resource key (similar to LightRAG's keyed lease) or a write queue.
- **Multiple event loops × process-level pool:** As seen in LightRAG's weaknesses, the semaphore is per loop and the pool is per process. As loops increase, the real queue grows too. External API rate limits are **cluster-wide, crossing process boundaries**, so you separately need a distributed token bucket (e.g., Redis).
- **Unbounded waits on uninterruptible writes:** Making writes uncancellable means interrupts also stall when an SDK call hangs. You must apply an **SDK-level timeout** and provide a reconciliation path (idempotency-key lookup) to verify whether the commit actually happened after a timeout.
- **Order-sensitive reducers vs. sort-key mismatch:** LangGraph's sort criterion is `task_path`/`task_id`, not LLM call order. If you need "results from earlier-called tools to come first," include `call_index` directly in the sort key.

### 6-2. Production Checklist

1. **[ ] Do blocking SDK calls avoid the default executor?** Verify that each external system has a dedicated bounded pool and a same-sized semaphore, and that the pool size is at or below that system's rate limit.
2. **[ ] Are tool_results recorded in `call_id` order?** Review the history-recording code for any "append in completion order," and verify ordering with tests that inject random delays.
3. **[ ] Does every state field that may receive parallel writes have a merge strategy declared?** Add an assert or lint that detects paths writing two or more times in the same superstep to a field without a reducer (LastValue behavior).
4. **[ ] Are write tools cancellation-safe?** Confirm with chaos tests (random interrupts) that `asyncio.shield` (or an equivalent), completion waiting, post-commit callbacks, SDK timeouts, and idempotency keys are all in place.
5. **[ ] Are the lock-acquisition-order and no-nested-submission conventions documented?** If you have many Semaphores as in Codex, or a "no nested submission inside a submitted callable" invariant as in LightRAG, make violations throw immediately in runtime debug mode.

### 6-3. Remaining Limitations

- Among the four repos analyzed in this chapter, only LightRAG (`DEFAULT_MAX_ASYNC = 4`, `MILVUS_SUBMIT_LIMIT`) states a **global concurrency limit for parallel tool calls** explicitly in code. The limit mechanisms of Codex and LangGraph were not visible in the provided code range.
- Codex's use of `FuturesOrdered` is an **inference** based on the import. The actual result-collection path needs further verification.
- None of the four repos resolves **semantic conflicts between tools** (two tools producing contradictory results). That is a reasoning-layer problem, not a concurrency one, and connects to the Verification topic in a later chapter.

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "You parallelized tool calls and applied a single global `asyncio.Semaphore(10)`. What could go wrong?"

**Model line of reasoning:**
- **Start by pointing out that the unit of the limit is wrong.** A single global semaphore bounds only the "total concurrent count." If 10 slow Elasticsearch calls occupy every slot, fast kube API calls are blocked too (head-of-line blocking). Split the limit per resource.
- **Look at the semaphore and the execution resource separately.** Even with a semaphore, throwing blocking SDKs onto the default executor means the thread pool is shared with other work. As the LightRAG comments point out, unrelated work like lock acquisition or authentication starves. So match **"semaphore size = dedicated pool worker count."**
- **Raise the scope problem.** `asyncio.Semaphore` is per event loop. With 4 gunicorn workers, real concurrency is 40 calls. Against external rate limits, you need a distributed rate limiter.
- **Trade-off:** The more you split per resource, the more values to tune and the more operational complexity. So the usual compromise is to isolate only "external systems with rate limits" and group the rest under a shared limit.

### Q2. "If you need guaranteed result order, why not just run sequentially? Why bother with parallel plus order restoration?"

**Model line of reasoning:**
- **Distinguish two kinds of ordering guarantees.** "Execution order" and "recording (apply) order" differ. What the model requires is recording order: tool_results pairing exactly with `call_id`. Execution order need not match.
- **Give two implementations as examples.** Codex (inferred) enforces order at collection time with `FuturesOrdered`; LangGraph enforces it at apply time with `writes_sort_key`. Both share the same principle: **nondeterministic execution, deterministic application.**
- **Add the exception.** If tools have real dependencies, execution order matters too. In that case, don't run sequentially; use topological sorting over a dependency graph and parallelize only the "parallelizable batches" (CrewAI `can_parallelize`).
- **Trade-off:** Order restoration must wait until the slowest tool finishes before recording any results. This conflicts with streaming UX (showing fast results first). The countermeasure is a dual path: **stream to the UI in completion order, and record to model history in call order.**

### Q3. "When a user interrupts, is it right to cancel all running tools immediately?"

**Model line of reasoning:**
- **Separate reads from writes.** Reads have no side effects when cancelled immediately, so prioritize responsiveness. Writes are different. Even if the caller coroutine is cancelled, the SDK thread or remote request may still be alive. Releasing the lock in this state causes, as the LightRAG docstring warns, **ghost writes that delete other writers' data.**
- **Solution:** Shield writes, wait for completion, then propagate the cancellation. Update downstream state (`on_committed`) only when the commit succeeds. Lock acquisition itself must also be cancellation-safe. If the executor acquires the lock after cancellation, a callback releases it immediately and prevents an orphaned lock.
- **Trade-off:** Uninterruptible sections lengthen interrupt latency. If the SDK hangs, the wait becomes unbounded. So always use timeouts and idempotency keys together to make it an "uncancellable but finite" section.
- **Additional point:** History must contain a result for each cancelled call's `call_id` (e.g., `"cancelled"`). Otherwise the API may raise an unpaired tool_call error on the next turn.

### Q4. "When parallel nodes write to the same state field, would you choose locking or merging with a reducer?"

**Model line of reasoning:**
- **Decide by the nature of the operation.** If the result is **associative and accumulative** (appending messages, merging lists, summing counts), a reducer is better. It preserves parallelism without locks, and a sort key gives you reproducibility too (LangGraph).
- **If it's "read → decide → write,"** you need locks or serialization. For example, consolidation that compares against existing memories and merges involves decisions that depend on the previous value, so it's hard to express as a reducer. That's why CrewAI chose a single-worker write pool.
- **Point out two pitfalls.**
  - Reducers are opt-in, so a field that's missing one **silently loses data** as LastValue.
  - With locking, wrapping state in a proxy can break type transparency (the `isinstance` issue in CrewAI PR #4420).
- **Conclusive answer:** "By default I'd preserve parallelism with reducers, serialize only fields that need decisions based on prior state through a single writer, and add a guard in CI that detects parallel writes to fields without a reducer." Answering with this **layered hybrid** is the senior-level response.
