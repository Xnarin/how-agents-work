---
chapter: "14"
chapter_title: "Concurrency"
problem_id: "14-02"
title: "How Do Parallel Agents and Nodes Handle Conflicts When They Modify the Same State or Files?"
repos: [langgraph, lightrag, crewai, codex]
tags: [lost-update, reducer, keyed-lock, unique-constraint, single-writer, state-isolation]
---

# Chapter 14. Concurrency — Problem 02. How Do Parallel Agents and Nodes Handle Conflicts When They Modify the Same State or Files?

> **Core question:** How do you handle parallel tool execution and state conflicts?

## 1. Problem Statement

The moment an agent system becomes "parallel," multiple writers start modifying the same target at the same time. In practice, conflicts surface at four points.

1. **Graph/workflow state keys**
   - Three fan-out nodes each write their result to `state["findings"]` in the same superstep.
   - Without a merge rule, only one node's result survives. This is the classic **Lost Update**.
   - It gets worse when the surviving result depends on execution timing. Replaying from a checkpoint yields a different answer, and the bug becomes irreproducible.

2. **External storage (knowledge graphs, vector DBs)**
   - Worker A upserts the edge `(Alice → Bob)` while worker B concurrently upserts the same relationship as `(Bob → Alice)`.
   - Both check that the edge doesn't exist and then insert: a **check-then-insert race**. The result is a duplicate edge.
   - Retrieval over this state puts the same relationship into the context twice, wasting tokens, and the coexisting, differing descriptions make answers contradictory.

3. **Shared memory**
   - Multiple agents concurrently run "read → compare with similar entries → merge and write" against a single Memory instance.
   - If two consolidations each merge and overwrite the same existing memory, one of the merges is lost.

4. **Session runtime state and workspace files**
   - Tool calls, MCP server reconnects, network proxy reconfiguration, and settings persistence overlap asynchronously.
   - Another task reads a half-updated configuration, or two parallel tools apply patches to the same file.

**Failures you get if you ignore this:**
- **Reduced accuracy** from dropped results
- **Higher token costs** from duplicated data
- **Deadlocks** when locks are introduced incorrectly. The canonical case is an orphaned lock, where a cancelled thread acquires a lock and then vanishes.
- **Undebuggable systems** due to non-deterministic replays

This chapter compares how four open-source projects break this problem at different layers.

| Repo | Layer addressed | Core mechanism |
|---|---|---|
| LangGraph | State merging | Declared merge rules (Reducers) |
| LightRAG | Storage | DB constraints + keyed lock |
| CrewAI | Write path | Single-writer serialization + state isolation |
| Codex CLI | Runtime | Single active turn + purpose-specific Semaphores |

---

## 2. Anatomy of Each Open-Source Approach

### Approach A. LangGraph — "Don't prevent conflicts; declare the merge rule in the type" (Reducer + deterministic write ordering)

- **Flow:**
  `Declare a reducer with class State(TypedDict): messages: Annotated[list, add_messages] → StateGraph._add_schema() parses Annotated and creates a BinaryOperatorAggregate channel → parallel nodes each write in the same superstep → apply_writes() calls BinaryOperatorAggregate.update() in writes_sort_key order → reducer_fn aggregates sequentially → checkpoint is saved`

- **Key implementation details:**
  - **Two kinds of channels.**
    - A field with a reducer → a `BinaryOperatorAggregate` channel. It folds multiple writes in the same step via `reducer_fn(accumulator, new_value)`.
    - A field without a reducer → a `LastValue` channel. According to the input analysis, it has "last write wins" semantics.
  - **There are no locks at all.** Nodes never mutate shared state directly. After execution finishes, they only submit a list of writes. The engine applies them all at once at the superstep boundary, so concurrent mutation never occurs. This is the BSP (Bulk Synchronous Parallel) structure of the Pregel model.
  - **Deterministic ordering.** The tuple `writes_sort_key(task_path, task_id, idx)` sorts the writes of parallel tasks. As a result, even order-sensitive reducers like `operator.add` produce the same value in live execution and in checkpoint replay.
  - **Functional API.** `@task` returns a Future from `_TaskFunction.__call__`. `retry_policy`, `cache_policy`, and `timeout` are delegated to `_call_with_options`. So you can express parallelism with the pattern `futures = [my_task(x) for x in items]` → `[f.result() for f in futures]` while staying integrated with checkpointing.

- **Implementation code:**
  - [state.py (L135-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/graph/state.py#L135-L204)
  - [checkpoint/base/__init__.py (L193-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L193-L204)
  - [func/__init__.py (L86-L94)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/func/__init__.py#L86-L94)

- **Strengths:**
  - The merge strategy is visible in the type declaration. Code review alone can tell you whether a field is safe for parallel writes.
  - With no locks, there are no deadlocks.
  - The sort key makes time-travel and replay results reproducible.

- **Weaknesses:**
  - Protection is **limited to graph-internal state channels**. Reducers do not protect files that nodes write directly, external DBs, or API side effects.
  - Reducers are opt-in. A field you forget can silently lose data.
  - Ordering by `task_id` is deterministic, but hard for humans to predict intuitively.

- **Good fit:**
  - Aggregations where associativity/commutativity holds, or where deterministic ordering is enough: message accumulation, merging parallel search results, vote tallying.
  - Workflows whose state is confined to engine memory and checkpoints.

- **⚠️ Verification point:**
  - The input analysis describes `LastValue` as "last write wins."
  - However, the collected data does not include the body of `LastValue.update`.
  - Whether it silently overwrites or raises an exception when multiple writes arrive in the same step should be verified directly in the channel implementation at the relevant commit before you rely on it. That difference separates "silent data loss" from "immediate failure."

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - The `writes_sort_key` docstring states: *"Live execution applies a super-step's tasks in this order, so a saver that replays stored writes... must sort them by it too, or an order-sensitive reducer rebuilds a different value"*.
    - In other words, reproducibility of order-sensitive reducers is an explicit design goal.
    - The example code in func/__init__.py presents the pattern `futures = [add_one_task(n) for n in numbers]; results = [f.result() for f in futures]` as the official usage.
    - The collected PR/Issue data contains no explicit mention of the Issue/PR that decided this design.
  - 🧠 **AI Code Inference:**
    - Making `LastValue` the default and reducers opt-in prioritizes usability for the common case of single-node writes. In exchange, it shifts the responsibility of identifying parallel-write fields onto the user.
    - If `task_id` is a path-based hash, you should examine the possibility of sort-key collisions when tasks on the same path run repeatedly.

---

### Approach B. LightRAG — "Push conflict resolution down to DB constraints, and bind the app level with a keyed lock on normalized keys"

LightRAG has two mechanisms: (B-1) preventing graph write conflicts and (B-2) the concurrency infrastructure for multi-worker environments.

#### B-1. Undirected edge normalization + unique index + keyed lock

- **Flow:**
  `_canonical_edge_endpoints(src, tgt) → a sorted tuple yields (edge_lo, edge_hi) → upsert into the (edge_lo, edge_hi) compound unique index → on a race, the second insert is rejected with _DUPLICATE_KEY_CODE(11000) and handled → reads keep the existing bidirectional $or query`

  The manual entity edit path looks like this:
  `_normalize_manual_entity_name → _manual_entity_lock_keys(requested, normalized) builds a sorted key set → _reject_self_loop_relation / _require_non_empty_description validate (before locking) → acquire get_storage_keyed_lock → modify via _sanitize_graph_fields(reject_unknown=True)`

- **Key implementation details:**
  - **Direction normalization.**
    - `(A,B)` and `(B,A)` are sorted and mapped to the same `(edge_lo, edge_hi)`.
    - The edge is stored as **two fields** rather than a delimiter-joined string ID like `"A|B"`. This avoids ID collisions and input-sanitization problems when an entity name contains the delimiter.
  - **The DB is the final arbiter.**
    - Even if two workers simultaneously check "doesn't exist" and insert, the unique index rejects the second one.
    - The MongoDB duplicate-key error code `_DUPLICATE_KEY_CODE = 11000` is treated as a race signal.
  - **Choosing keys for the keyed lock.**
    - Manual edits lock **both** the requested spelling and the normalized spelling.
    - This is because the document ingest pipeline takes locks by normalized name in the same GraphDB namespace. If you lock only one, the two paths can hold different keys while modifying the same node.
    - The key set is acquired in **sorted** order, which reduces the chance of deadlock from inverted acquisition order on multi-key locks.
  - **Validate outside the lock.**
    - Self-loops and empty descriptions are rejected before the lock is taken. A rejected request writes nothing and does not extend lock hold time.
    - The edit path's `_sanitize_graph_fields` rejects unspecified fields with `reject_unknown=True`, and re-validates numeric fields after coercing them.
  - **Bulk-write boundaries.**
    - `_chunk_by_budget` splits bulk batches using byte budget as the primary criterion and record count as the secondary.
    - Related constants: `DEFAULT_MONGO_UPSERT_MAX_PAYLOAD_BYTES = 16MB`, `DEFAULT_MONGO_UPSERT_MAX_RECORDS_PER_BATCH = 128`, `_GRAPH_BATCH_QUERY_MAX_PAYLOAD_BYTES = 15 MiB`, `_GET_EDGES_BATCH_CHUNK_SIZE = 500`.
  - **Content-level merging.**
    - According to the architecture summary, description fragments and source_id values for the same entity or relationship are merged by concatenating them with `GRAPH_FIELD_SEP`.
    - When the fragment count or token count exceeds a threshold, an LLM summary is triggered.
    - In other words, the data layer performs reducer-style merging: not "who won" but "combine both."

- **Implementation code:**
  - [mongo_impl.py (L129-L131)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L129-L131)
  - [mongo_impl.py (L170-L183)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L170-L183)
  - [mongo_impl.py (L236-L281)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L236-L281)
  - [utils_graph.py (L251-L276)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L251-L276)
  - [utils_graph.py (L305-L319)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L305-L319)

#### B-2. Bounded executor · cancellation-safe lock · collection reader gate

- **Flow:**
  - **Reads:** `run_in_milvus_executor → get_loop_semaphore('milvus', MILVUS_SUBMIT_LIMIT) → bounded_submit(get_milvus_executor())`
  - **Writes/deletes:** `run_in_milvus_executor_uninterruptible → _bounded_submit_impl(wait_for_completion=True, on_committed)`
  - **Collection rebuild:** `_CollectionGate.close() → wait_idle() → drop/rebuild → reopen() in finally`
  - **Read lease:** `_CollectionGate.acquire_read()` increments the lease and then rechecks the gate → if closed, release and retry

- **Key implementation details:**
  - **Dedicated thread pool.**
    - Blocking Milvus SDK calls run not in asyncio's default executor but in a dedicated thread pool sized by `MILVUS_SUBMIT_LIMIT`.
    - A per-loop semaphore also limits the number of submissions.
  - **Asymmetric cancellation semantics.**
    - Reads drop out immediately when cancelled.
    - Writes defer cancellation until they complete, and run `on_committed` on success.
    - Reason: if the caller is cancelled mid-write and releases its lock early, the still-running call **could delete rows that another writer has already written**.
  - **Preventing orphaned locks.**
    - `UnifiedLock._acquire_mp_lock_in_executor` wraps `run_in_executor(lock.acquire)` in `asyncio.shield`.
    - If cancelled while waiting, a completion callback immediately returns the lock that is acquired later.
    - Without this handling, "a cancelled executor thread eventually acquires the lock, and with no owner left to release it, the whole process deadlocks."
  - **Related constants:** `DEFAULT_MAX_ASYNC = 4`, `DEFAULT_MAX_PARALLEL_INSERT = 3`, `_KEYED_LEASE_POLL_BASE = 0.02`, `_KEYED_LEASE_POLL_MAX = 0.5`. The last two appear to be the exponential polling range for keyed leases.

- **Implementation code:**
  - [milvus_impl.py (L57-L128)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L57-L128)
  - [milvus_impl.py (L131-L172)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L131-L172)
  - [milvus_impl.py (L200-L266)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L200-L266)
  - [shared_storage.py (L255-L290)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/shared_storage.py#L255-L290)
  - [constants.py (L112-L114)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L112-L114)

- **Strengths:**
  - In multi-worker (gunicorn) environments, where application locks can't cross process boundaries, DB constraints still guarantee final consistency.
  - Because locks are per key, different entities are processed in parallel.
  - It covers operational edge cases such as cancellation, rebuilds, and thread-pool saturation.

- **Weaknesses:**
  - Existing data requires an edge migration (`_EDGE_MIGRATION_PROGRESS_INTERVAL`).
  - Each backend must implement normalization separately.
  - Semaphores are per loop while executors are per process. With multiple event loops, the submission queue can grow N-fold.
  - Many invariants, such as no nested submission and no re-entrance, make it harder to maintain.

- **Good fit:**
  - Environments where multiple workers ingest documents concurrently while updating the same entities and relationships.
  - Deployments that use a synchronous-SDK vector DB from a multi-worker server.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - mongo_impl.py docstring: because the sorted pair maps `(A,B)` and `(B,A)` to the same value, the compound unique index rejects the second of any racing inserts regardless of direction.
    - utils_graph.py docstring: both spellings are locked because the doc-ingest pipeline locks by normalized name in the same GraphDB namespace.
    - utils_graph.py docstring: rejection happens at the same layer as empty-description validation, that is, before the keyed lock, so a rejected request writes nothing.
    - milvus_impl.py comment: the default executor has an unbounded wait queue and is shared with UnifiedLock and login hashing, so putting Milvus calls there would make lock acquisition queue up behind them. Also, `run_in_storage_io` has a single worker, so it would serialize every search behind one flush.
    - milvus_impl.py docstring: if the caller releases the lock mid-write, the still-running call may delete rows written by another writer.
    - shared_storage.py docstring: if a cancelled executor thread eventually acquires the lock, there is no owner to release it, and every process deadlocks.
    - In PR #3103 (Chapter 3 below), a reviewer asked for write-time edge normalization.
  - 🧠 **AI Code Inference:**
    - Pushing conflict resolution down to DB constraints is a design that fundamentally blocks the check-then-insert race, which is hard to prevent in multi-process setups with application locks alone.
    - The app-level keyed lock looks less like "the last line of defense for correctness" than an "optimization that reduces unnecessary conflicts" and a "guard for the read-modify-write section."
    - Moving validation outside the lock is a choice to minimize lock hold time and protect throughput.
    - Giving reads and writes different cancellation semantics reflects the asymmetric requirement: responsiveness for reads, consistency for writes.

---

### Approach C. CrewAI — "Serialize writes through a single-writer queue, and isolate state with deepcopy"

- **Flow:**
  `remember() → _submit_save: acquire _reset_lock(RLock) → contextvars.copy_context() → _save_pool.submit(ctx.run, fn) → register the future in _pending_saves (guarded by _pending_lock) → (on pool shutdown, RuntimeError → fall back to synchronous execution) → wait with drain_writes() when needed`

- **Key implementation details:**
  - **Single writer.**
    - `_save_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='memory-save')`.
    - No matter how many agents call concurrently, save operations are processed in a single line.
    - According to the architecture summary, a save includes LLM-based scope inference and consolidation (duplicate merging). So the atomicity of "read–compare–write" is achieved purely through serial execution, without fine-grained locks.
  - **Blocking reset/save races.** This is handled with `_reset_lock = threading.RLock`. The list of pending futures is guarded by `_pending_lock = threading.Lock`.
  - **Guaranteeing late saves.** A save that arrives after the pool has already shut down (RuntimeError) falls back to synchronous execution and succeeds.
  - **Copy safety.** `Memory.__deepcopy__` does not copy private attributes that can't be pickled (`ThreadPoolExecutor`, `Lock`) and instead recreates them with defaults. This prevents the mishap of a cloned Memory sharing the original's thread pool and lock.
  - **Flow state isolation.**
    - `_build_definition_state_model` copies the declared state defaults with `copy.deepcopy(state_definition.default)`.
    - This blocks Flow instances built from the same declaration from sharing inner lists/dicts (the same family as Python's mutable-default pitfall).
    - According to the input analysis, if deepcopy fails, it falls back to a shallow dict copy.
  - **Parallel candidate computation.** `TodoList.can_parallelize` is true only when `len(get_ready_todos()) > 1`, that is, when two or more pending steps have their dependencies satisfied. This is a preventive measure: rather than resolving conflicts, it **limits parallelization itself, which could cause conflicts, via the dependency graph**.
  - Additionally, `_conversation_flow_lock = Lock()` exists in `agent/core.py` (no line information in the input).

- **Implementation code:**
  - [unified_memory.py (L170-L209)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L170-L209)
  - [unified_memory.py (L302-L320)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L302-L320)
  - [flow/runtime/__init__.py (L192-L201)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/flow/runtime/__init__.py#L192-L201)
  - [planning_types.py (L147-L159)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L147-L159)

- **Strengths:**
  - The simplest implementation of the four. It needs neither a lock-ordering convention nor deadlock analysis.
  - Saves proceed in the background, so the agent loop is not blocked.

- **Weaknesses:**
  - Throughput is capped by the speed of a single worker. If every save involves an LLM call, the queue backs up easily.
  - **Read-your-writes breaks.** Recalling right after an asynchronous save may miss a memory that hasn't been applied yet. At points that require consistency, you must call `drain_writes()` explicitly.
  - It can't cross process boundaries. If multiple processes write to the same store, the serialization is defeated.

- **Good fit:** A crew in a single process where multiple agents/threads share one Memory instance and write frequency is well below processing capacity.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - unified_memory.py L303-L307 comment: *"The future is tracked so that drain_writes() can wait for it. If the pool has been shut down ... the save runs synchronously as a fallback so late saves still succeed"*.
    - unified_memory.py L180 comment: *"Deepcopy that handles unpickleable private attrs (ThreadPoolExecutor, Lock)"*.
    - flow/runtime/__init__.py L196-L197 comment: *"Isolate nested values. A shallow dict() copy leaves inner containers shared across flows built from the same declaration"*.
    - PR #4420 (Chapter 3 below) fixed a type-compatibility problem in the lock-protected state proxy.
  - 🧠 **AI Code Inference:**
    - The intent is to guarantee consolidation atomicity without fine-grained locks, through the simple model of "writes are serial, reads are parallel."
    - `contextvars.copy_context()` is presumed to carry the event bus and tracing parent scope through to the background save events.
    - The `> 1` condition in `can_parallelize` restricts parallel execution to "steps with no dependencies." It appears intended to reduce, at planning time, conflicts between steps that touch the same artifact. However, there is no guarantee that "no dependency = doesn't touch the same resource."

---

### Approach D. OpenAI Codex CLI — "Eliminate the biggest contention with a single active turn per session, and split the remaining shared resources into purpose-specific Semaphores"

- **Flow:**
  `active_turn: Mutex<Option<ActiveTurn>> guarantees a single active turn per session → tool calls in the model output run in parallel via ToolCallRuntime(parallel) → file changes accumulate in SharedTurnDiffTracker → (inferred) FuturesOrdered collects results in call order`

  In parallel with this, a dedicated Semaphore guards each shared resource:
  - `initial_context_publication`: serializes prefix publication until the baseline context is installed
  - `thread_settings_persistence`: serializes settings persistence
  - `managed_network_proxy_refresh_lock`: serializes proxy rebuild/apply cycles
  - `mcp_refresh`: owns invalidation and serializes refreshes

- **Key implementation details:**
  - **Single active turn.**
    - Within a session, only one task runs at a time, and it can be interrupted by user input.
    - For the largest piece of shared state, the conversation history, this eliminates "concurrent writers" at the source.
    - Turn-level parallelism is obtained through subagent threads (separate sessions).
  - **Purpose-specific lock splitting.**
    - Instead of one giant Mutex, it keeps `initial_context_publication: Semaphore`, `thread_settings_persistence: Arc<Semaphore>`, and `managed_network_proxy_refresh_lock: Semaphore` separate.
    - So a settings-file write (waiting on I/O) doesn't block proxy reconfiguration or tool execution.
  - **Idempotent rebuild.** A proxy update isn't an incremental patch; it **rebuilds from the current SessionState every time** while holding the lock. Even when two updates overlap, the last cycle reflects the entire latest state, so there is no ordering race between patches.
  - **Doesn't block captured calls.** `mcp_refresh` serializes refreshes but does not block calls that have already been captured and are in flight.
  - **Lifetime separation.** `McpToolApprovalMetadataMap = HashMap<(McpServerKey, String), Weak<McpToolApprovalContext>>`. When an in-flight call finishes, the `Weak` reference is naturally invalidated. The lookup table doesn't hold a call's lifetime.

- **Implementation code:**
  - [session.rs (L76-L138)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L76-L138)
  - [turn.rs (L74-L82)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L74-L82)
  - [turn.rs (L162-L162)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L162-L162)

- **Strengths:**
  - History ordering stays simple, and contention on each shared resource doesn't interfere with the others.
  - Idempotent rebuilds structurally eliminate update races.

- **Weaknesses:**
  - With so many kinds of Semaphores, any code that acquires two or more in a nested fashion needs a lock-ordering convention.
  - **Conflict-resolution logic for parallel tool calls modifying the same file is not found in the collected code.**
    - `SharedTurnDiffTracker` is only confirmed to accumulate changes.
    - Whether it detects or rejects competing patches to the same file is unverified.

- **Good fit:** A single-user agent runtime (CLI, IDE agent) that shares one conversation state while tool calls, MCP refreshes, and settings changes overlap asynchronously.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - session.rs L78 comment: *"A session has at most 1 running task at a time, and can be interrupted by user input."*
    - L104-L105 comment: *"Serializes rebuild/apply cycles for the running proxy; each cycle rebuilds from the current SessionState while holding this lock."*
    - L116 comment: *"Owns invalidation and serializes refreshes without blocking captured calls."*
    - The collected PR/Issue data contains no explicit mention of the Issue/PR that decided this design.
  - 🧠 **AI Code Inference:**
    - Judging from the `FuturesOrdered` import, it is presumed that results of parallel-executed tools are recorded in history in the original call order, preserving the model's `call_id` ordering expectation. The body of the collection loop was not provided.
    - The combination of lock splitting and idempotent rebuilds reads as an application of the principle "keep lock scope narrow, and keep work inside the lock deterministic."

---

## 3. Tracing the Issue · PR Decision-Making Process

### 3-1. LightRAG PR #3103 — The edge-normalization invariant must hold even when the backend changes

```mermaid
flowchart LR
  A["Problem: AGE cannot be installed on managed PostgreSQL"] --> B["Existing limitation: graph layer unusable"]
  B --> C["Alternative: PGTableGraphStorage on plain tables + B-tree"]
  C --> D["Review request: write-time edge normalization + shared connection pool"]
  D --> E["Normalization approach: Python min/max instead of SQL LEAST/GREATEST"]
  E --> F["Remaining limitation: deadlock/serialization errors handled by retry"]
```

- **Link:** [PR #3103 feat(kg): add PGTableGraphStorage — PostgreSQL-native graph backend (no AGE dependency)](https://github.com/HKUDS/LightRAG/pull/3103)
- 📌 **Developer Evidence:**
  - It started from the problem that AGE can't be installed on managed PostgreSQL, so the graph layer was unavailable.
  - A backend built on plain tables and B-trees was added, and undirected edges were normalized with Python `min/max` instead of SQL `LEAST/GREATEST`.
  - Review requested **write-time edge normalization** and use of a shared connection pool.
  - Transient write errors (deadlock/serialization) are handled by retry.
- 🧠 **AI Code Inference:**
  - The notable point in PR #3103 is that normalization is done in Python `min/max` rather than in a SQL function (`LEAST/GREATEST`). This lets the application normalize with the same rule at the same layer as the MongoDB backend's `_canonical_edge_endpoints`. It looks like a choice to reduce the risk that, because collation rules of DB functions differ per backend, the same pair sorts in a different order.
  - The reviewer asked for "write-time normalization" because **the invariant must be enforced on writes, not reads, for the DB constraint to act as arbiter**. Read-time normalization alone (the bidirectional `$or` query) can't prevent duplicates, since duplicate rows have already been stored by then.
  - Handling deadlock/serialization errors by retry means the PostgreSQL backend accepted an optimistic model, "retry when the DB detects a conflict," instead of pessimistic locking. This requires the retried write operations to be idempotent. The combination of upsert and normalized keys provides that idempotency.

### 3-2. CrewAI PR #4420 — A lock-protected state proxy must behave like the original type

```mermaid
flowchart LR
  A["Problem: a proxy was introduced to protect shared state with a lock"] --> B["Side effect: proxy object is incompatible with the original type"]
  B --> C["Impact: possible misbehavior in type checks, serialization, and user code"]
  C --> D["Fix: adjust the proxy for type compatibility"]
  D --> E["Lesson: concurrency wrappers must be transparent"]
```

- **Link:** [PR #4420](https://github.com/crewAIInc/crewAI/pull/4420)
- 📌 **Developer Evidence:**
  - As mentioned in Chapter 2, Approach C, this PR fixed a **type-compatibility problem** in the lock-protected state proxy.
  - The collected data does not include this PR's detailed diff, review comments, or concrete failure cases. The "Impact" step in the diagram above therefore summarizes a general pattern and is not a quotation from the PR body.
- 🧠 **AI Code Inference:**
  - The easiest way to wrap shared state in a lock is to intercept access with a proxy object. But proxies easily behave differently from the original `dict`/`list`/model in paths such as `isinstance` checks, Pydantic validation, `json.dumps`, and `copy.deepcopy`.
  - This PR illustrates the principle that **a concurrency guard must not be visible to the user**. If the guard changes the type, users eventually bypass the proxy and reach for the original, which defeats the protection.
  - This belongs to the same family of problems as `Memory.__deepcopy__` in Chapter 2, Approach C, which recreates `ThreadPoolExecutor` and `Lock` instead of copying them. Concurrency primitives need special handling in serialization and cloning paths.

### 3-3. Evidence gaps — what was not confirmed via PRs

| Repo | Mechanism | Evidence level |
|---|---|---|
| LangGraph | Deterministic ordering via `writes_sort_key` | Confirmed via docstring; deciding PR not collected |
| LangGraph | How `LastValue` handles multiple writes | **Unverified** (channel body not collected) |
| LightRAG | Undirected edge normalization | Docstring + PR #3103 review |
| LightRAG | Cancellation-safe lock, asymmetric cancellation | Confirmed via docstring; deciding PR not collected |
| CrewAI | Single-writer save pool | Confirmed via comments |
| CrewAI | Type compatibility of lock-protected proxy | PR #4420 (details not collected) |
| Codex CLI | Single active turn, purpose-specific Semaphores | Confirmed via comments; deciding PR not collected |
| Codex CLI | Conflict handling for parallel patches to the same file | **Unverified** |

```mermaid
flowchart LR
  W["Parallel writers appear"] --> Q1{"Is state confined within the engine?"}
  Q1 -- Yes --> R["LangGraph: declare merge rules with Reducers"]
  Q1 -- No --> Q2{"External storage + multiple processes?"}
  Q2 -- Yes --> L["LightRAG: normalized key + DB unique constraint + keyed lock"]
  Q2 -- No --> Q3{"Low write frequency and single process?"}
  Q3 -- Yes --> C["CrewAI: single-writer queue + deepcopy isolation"]
  Q3 -- No --> X["Codex: single active turn + per-resource Semaphore + idempotent rebuild"]
```

> This flowchart summarizes that the four repos handle conflicts at **different layers**. In practice you don't pick just one; you layer them (see Hybrid D in Chapter 5).

---

## 4. Technical Comparison and Selection Criteria

| Criterion | LangGraph (Reducer) | LightRAG (DB constraint + keyed lock) | CrewAI (single writer + isolation) | Codex CLI (single turn + purpose-specific Semaphore) |
|---|---|---|---|---|
| **Conflict-resolution layer** | Graph state channel | External storage + app lock | Memory write path | Session runtime |
| **Conflict-handling philosophy** | Merge | Reject + merge (reject, then normalize and merge) | Serialize | Avoid + serialize |
| **Lock usage** | None (BSP superstep) | Keyed lock + inter-process lock | RLock/Lock + single worker | Many Semaphores/Mutexes |
| **Deadlock risk** | None | Low (sorted acquisition + cancellation-safe handling) | Very low | Medium (needs ordering convention for nested acquisition) |
| **Multi-process consistency** | Depends on the checkpointer | **Guaranteed by DB constraint** | Not guaranteed | Per session (within a process) |
| **Throughput** | High (nodes fully parallel) | Parallel per key | Capped by single worker | Tools parallel, turns serial |
| **Reproducibility (replay)** | **Deterministic** (`writes_sort_key`) | Depends on DB state | Depends on queue order | Guaranteed by turn order |
| **read-your-writes** | From the next superstep | Immediately after commit | Requires `drain_writes()` | Guaranteed within a turn |
| **External side-effect protection** | ❌ (files/APIs unprotected) | ✅ (storage only) | Memory store only | Partial (file patch conflicts unverified) |
| **Failure mode on mistakes** | Missing reducer → possible silent loss | Missing per-backend normalization → duplicates | Queue backlog → latency | Lock-order inversion → deadlock |
| **Implementation/operations difficulty** | Low | High | Low | Medium |

### If-Then Architecture Selection Guide

- **If** the results of parallel nodes stay within graph state, and the aggregation is associative or deterministic ordering is enough → **Then** use a LangGraph-style Reducer. Declare a reducer explicitly on every field that receives parallel writes, and use tests to watch for parallel writes landing on fields without a reducer.
- **If** multiple workers or processes upsert the same logical entity into the same external store → **Then** go the LightRAG way. Don't treat app locks as the basis of correctness. Make **write-time key normalization + a DB unique constraint** the final arbiter, and use keyed locks only as an optimization for read-modify-write sections.
- **If** writes include "read–compare–merge" logic such as LLM calls that makes fine-grained locking hard to design, write frequency is low, and you run a single process → **Then** use a CrewAI-style single-writer queue. Just be sure to put a drain point right before any read that needs consistency.
- **If** tool execution, settings updates, and external-connection reconfiguration overlap asynchronously around a single conversation history → **Then** go the Codex way. Reduce the largest shared state (history) to one writer with a single active turn, and separate the other resources with purpose-specific Semaphores. Design updates as **idempotent rebuilds from current state** instead of incremental patches.
- **If** parallel tools may modify the same **file** → **Then** none of the four repos shows a complete solution. You'll need to design one of the following yourself:
  - A keyed lock per file path
  - Optimistic concurrency control based on a content hash (Compare-And-Swap)
  - Excluding steps that touch the same file from parallel candidates at planning time (an extension of CrewAI's `can_parallelize`)
- **If** you run an async runtime where cancellation is common → **Then** when sending lock-acquisition waits to an executor, always apply the `shield` + completion-callback-release pattern, as in LightRAG's `UnifiedLock`. Defer cancellation for writes and cancel only reads immediately.

---

## 5. Applying This to Your Project (Experiment Design)

### Real-world domain scenario: "Internal technical-docs research agent"

- When a user asks a question, a planner fans out into 4–6 sub-questions.
- Each researcher node does three things:
  - Records search results in the graph state `findings`
  - Upserts discovered entities and relationships into a shared knowledge graph (MongoDB or PostgreSQL)
  - Stores "facts learned from this question" in long-term memory
- Meanwhile, three background ingest workers feed newly uploaded documents into the same knowledge graph.
- Finally, a writer node generates `report.md`, and a reviewer node applies edit patches to the same file.

All four conflict points from Chapter 1 (state keys, external storage, shared memory, files) exist in this scenario.

### Experimental arms

| Arm | Configuration | Intent |
|---|---|---|
| **A (Baseline)** | `findings: list` (no reducer), knowledge graph with check-then-insert, each node saves memory synchronously on its own, each node overwrites the file | Measure the loss rate of the "naive parallelization" commonly written today |
| **B (state-merge focused)** | `findings: Annotated[list, operator.add]`, everything else as in A | Isolate how much external conflict remains when only intra-graph conflicts are prevented |
| **C (storage focused)** | A's state definition + normalized edge key + compound unique index + entity keyed lock (both requested and normalized spellings, sorted acquisition) | Measure how much external-storage duplication DB constraints alone eliminate |
| **D (hybrid)** | B's reducer + C's storage constraints + single-writer memory queue (`max_workers=1`) + `drain_writes()` before the report stage + path-level keyed lock and content-hash CAS for `report.md` | Measure the consistency and performance cost of layering the best technique at each layer |

### Metrics

- **Consistency metrics**
  - `findings` loss rate = 1 − (number of results remaining in state / number of results actually produced)
  - Duplicate-edge ratio in the knowledge graph: fraction of groups with row count > 1, grouped by `(min(src,tgt), max(src,tgt))`
  - Memory consolidation loss count: number of merge results for the same existing memory that were not reflected
  - File patch loss count: number of times a reviewer patch was overwritten and lost by the writer's output
- **Reproducibility metrics**
  - Final-state hash match rate across 10 replays from the same checkpoint
- **Performance/cost metrics**
  - Overall latency p50/p95, ingest throughput (docs/min)
  - Peak backlog length of the memory save queue and drain wait time
  - Increase in answer-generation tokens due to duplicated context
  - Unique violations (11000 or the PostgreSQL equivalent error) and retry counts
- **Stability metrics**
  - Number of deadlocks/orphaned locks under random cancellation injection (chaos testing)

### Hypotheses

- **H1:** B drives the `findings` loss rate to 0 versus A, and the replay state-hash match rate reaches 100%. However, knowledge-graph duplication rate and file loss show no significant difference from A.
  - What it validates: quantifies the Chapter 2 Approach A weakness that a Reducer's protection is limited to graph state channels.
- **H2:** C drives the duplicate-edge ratio to 0 in the window where ingest workers and researchers write concurrently. In exchange, the number of calls into the unique-violation handling path grows in proportion to concurrency.
  - What it validates: confirms that the "DB is the final arbiter" design doesn't eliminate contention but **surfaces contention as errors to be handled**.
- **H3:** D's single-writer memory queue backs up under a 6-researcher fan-out when LLM consolidation per save exceeds 1 second. `drain_writes()` waiting becomes the main driver of report-stage p95 latency.
  - What it validates: confirms the CrewAI approach's throughput ceiling with real numbers and finds the threshold at which to expand the queue into per-key multi-writer.
- **H4:** Under random cancellation injection, only the variant that doesn't apply `shield` + completion-callback release to executor-based lock acquisition causes orphaned locks.
  - What it validates: reproduces the failure mode warned about in the LightRAG shared_storage.py docstring.

> **Experiment note:** Races depend on timing, so at low load even A looks fine. Inject an artificial delay (`asyncio.sleep(random.uniform(0, 0.05))`) before each write point to widen the race window before measuring.

---

## 6. Applicability Conditions and Remaining Limitations

### Edge cases

- **Even with a Reducer, order-sensitive operations may be "deterministic but not semantically correct."**
  - `writes_sort_key` guarantees the same order for the same input. But that order carries no business meaning such as "earlier-finished results first" or "higher-confidence results first."
  - If order must carry meaning, sort by an explicit key inside the reducer.
- **Inconsistent normalization rules across backends.**
  - The MongoDB backend uses `sorted`, and the PostgreSQL table backend uses Python `min/max`. Both are at the application layer, so consistency is high.
  - However, if Unicode normalization (NFC/NFD), case, or whitespace handling of entity names differs across write paths, "different spellings of the same entity" slip past the unique constraint. This is why LightRAG locks both the requested and normalized spellings in manual edits.
- **Process boundary of a single-writer queue.**
  - CrewAI's `max_workers=1` serializes only within a process. Once two worker processes use the same memory store, consolidation races return.
- **"No dependency ≠ no resource conflict."**
  - `can_parallelize` looks only at the dependency graph. If two independent steps are planned to write the same output file, they run in parallel and conflict.
- **Parallel tools modifying the same file.**
  - Codex CLI's `SharedTurnDiffTracker` is only confirmed to accumulate changes. Logic for detecting or rejecting competing patches was not found within the collected scope. This is a gap you must design for yourself.
- **Unverified `LastValue` semantics.**
  - Until you directly verify at the relevant commit whether multiple writes in the same superstep overwrite or raise an exception, don't assume that "a field without a reducer fails safely."

### Production checklist

1. **Enumerate parallel-write fields.** List every state key written by fan-out nodes, and enforce via static checks or unit tests that each key has a reducer declared. Fail CI if two or more nodes write to a key without a reducer.
2. **Put the final arbiter for external storage in the DB.** Map logically identical entities and relationships to a normalized key at write time, and put a unique constraint on that key. Provide a path that treats duplicate-key errors not as "exceptions" but as "normal contention signals" (re-read then merge, or ignore).
3. **Sorted acquisition for multi-key locks, validation outside the lock.** Code that takes multiple keys always acquires them in sorted order. Move long-running or fallible work such as input validation, rejection decisions, and LLM calls outside the lock-held section.
4. **Cancellation-safety tests.** Include tests that inject random cancellations during lock waits and writes. Write paths should defer cancellation, or determine commit status before releasing the lock, and locks acquired in an executor should be returned even if the owner has vanished.
5. **Make drain points for async writes explicit.** If you use background saves, enforce a drain at points where "earlier writes must be visible from here on" (right before report generation, right before session end). Expose queue backlog length as a metric.

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "LangGraph has no locks, so how do parallel nodes avoid conflicting? Does that mean you don't need locks?"

**Model line of reasoning:**
- First separate the premise. There are no locks because **nodes never mutate shared state directly**. Nodes only submit a list of writes, and the engine applies reducers in `writes_sort_key` order at the superstep boundary. It's a BSP model in which concurrent mutation structurally does not exist.
- State the trade-offs.
  - Gained: no deadlocks, and deterministic replay.
  - Lost: you can't see another node's result immediately within the same superstep (it's visible from the next step). Protection is limited to state channels.
- The conclusion is not "you don't need locks." **They aren't needed for graph state, but you still need separate concurrency control for the files, DBs, and API side effects that nodes touch.**
- Bonus point: noting that what happens on a field missing a reducer (`LastValue`) must be checked against the per-commit implementation shows a habit of judging from code rather than documentation.

### Q2. "If you already take a keyed lock, why do you also need a unique index? Isn't that redundant?"

**Model line of reasoning:**
- The two mechanisms have **different protection scopes.**
  - An app-level keyed lock is a cooperative mechanism within a process (or a group of workers tied together by shared memory). It can't stop other deployments, other backend clients, paths that don't take the lock, or paths with a different normalized spelling.
  - A DB unique constraint is a **non-cooperative mechanism enforced on every writer**.
- Explain by dividing roles.
  - unique index = the last line of defense for correctness (rejects the second insert in a check-then-insert race)
  - keyed lock = protection of read-modify-write sections such as description merging + fewer unnecessary contention errors (throughput optimization)
- Trade-off: to use a unique constraint, key normalization must be consistent **at write time**. That's why existing data needs migration and every backend must implement the same normalization. It's also why the reviewer in PR #3103 asked for write-time normalization.
- Prepare for the follow-up: why use two fields instead of a `"A|B"` string ID? → If an entity name contains the delimiter, different pairs can collide on the same ID.

### Q3. "Serializing writes through a single worker like CrewAI is simple. When should you abandon this approach?"

**Model line of reasoning:**
- Acknowledge the strengths first. For compound operations like consolidation, "read, compare via LLM, merge and write," fine-grained locks are hard to design. Serialization gives you atomicity without a lock-ordering convention or deadlock analysis.
- Present three signals to abandon it.
  1. **Throughput:** when (write arrival rate × average save time) approaches 1 and the queue keeps growing. It's reached quickly when saves involve LLM calls.
  2. **Process scaling:** the moment you have two or more worker processes, the serialization guarantee vanishes.
  3. **read-your-writes requirements:** when drain waits become a major source of user-perceived latency.
- Present alternatives in stages. A single queue → **multiple writers partitioned by key (scope/entity)** (hash-route the same key to the same worker) → once you cross process boundaries, move to storage-layer constraints/CAS (the LightRAG way).
- Core message: the essence of scaling is narrowing the unit of serialization from "everything" to "the keys that can conflict."

### Q4. "Two parallel tool calls try to modify the same file. How would you design this in an agent runtime like Codex?"

**Model line of reasoning:**
- Start honestly. In the collected Codex code, only the single active turn, purpose-specific Semaphores, and `SharedTurnDiffTracker` accumulation were confirmed. Resolution of competing patches to the same file was not. So you propose a design.
- Propose layered defenses.
  1. **Prevention (planning stage):** extract the target paths of tool calls before execution. Exclude calls with overlapping paths from the parallel batch and run them sequentially. This extends CrewAI's `can_parallelize` dependency check into a "resource conflict" check.
  2. **Detection (execution stage):** when applying a patch, run a CAS that compares "the hash of the file content seen when the patch was made" with the current hash. If they differ, reject it and return the result to the model so it regenerates the patch against the latest content.
  3. **Serialization (last resort):** a path-level keyed lock. When taking multiple files, acquire them sorted by normalized absolute path.
- Compare the trade-offs.
  - Prevention gives up some parallelism but is simplest.
  - CAS keeps parallelism but costs retries (extra model calls).
  - Locks are definitive, but they don't solve the problem of a model-generated patch being based on stale content. A lock only serializes writes; it **can't prevent a stale read**.
- Mention result ordering too. Even when run in parallel, results should be recorded in history in the original `call_id` order so the model sees a consistent context. Add as inferential evidence that Codex's `FuturesOrdered` import is presumed to serve this intent.
- Conclusion: the right design for LLM agents is not "take a lock," but **"reduce conflicts at planning time, and detect the remaining ones and send them back to the model to regenerate."** Because the patch author is a model rather than a human, the cost of conflict resolution can be made cheap, at "one retry."
