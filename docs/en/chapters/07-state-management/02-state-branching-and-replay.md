---
chapter: "07"
chapter_title: "State Management"
problem_id: "07-02"
title: "Travel Back to a Specific Point in Time (Time Travel) to Explore Alternative Paths or Debug"
repos: ["langgraph", "cline", "adk-python", "openhands"]
tags: ["time-travel", "checkpoint", "fork", "rewind", "event-sourcing", "replay"]
---

# Chapter 07. State Management — Problem 02. Travel Back to a Specific Point in Time (Time Travel) to Explore Alternative Paths or Debug

> **Core question:** How do you resume interrupted work?
> This problem narrows that question. How do you store, address, and branch state so you can resume not from the "latest point" but from **an arbitrary point in the past**?

---

## 1. Problem Statement

An agent goes through dozens to hundreds of steps in a single run. The point where things go wrong is usually just one. Maybe it picked the wrong tool, maybe a wrong answer slipped in at a user approval step, or maybe an intermediate summary (compaction) threw away key information. Operators need three capabilities:

1. **Rewind:** Go back to just before the bad branch and make everything after it "never happened."
2. **Fork:** Use a past point as the base to create a new branch, preserving the original branch while re-running with different inputs or modified state.
3. **Replay debugging:** Re-run from the same point with the same input to reproduce the cause, then compare the two branches.

If this capability is missing or implemented badly, you get failures like these:

| Failure type | Concrete symptom | Consequence |
|---|---|---|
| Re-running from scratch | A mistake at step 180 of a 200-step task, so you rerun from step 1 | LLM token cost and time are spent all over again. Because of non-determinism, the same mistake may not reproduce, making debugging impossible |
| Loss of the original | Compaction **replaces** the history with a summary | You can't restore to any point before compaction (the motivation behind Cline PR #10651) |
| Branch contamination | Pending writes from an abandoned branch leak into the newly forked branch | Restoration looks successful but the state is wrong. The hardest kind of bug to find (LangGraph PR #8548) |
| Session isolation failure | The store returns events from another session | The very set of events targeted by the rewind is corrupted (ADK PR #1644) |
| External side-effect mismatch | Conversation state is rolled back, but the file system or sandbox is not | The agent sees files that "shouldn't exist" and reasons incorrectly |

The key point is that Time Travel is not just a "storage" problem. Three things actually need solving:
- **Addressing:** What key identifies a past point?
- **Reconstruction:** How do you rebuild the state at that point from stored pieces?
- **Branch isolation:** How does a new branch cut itself off from the remnants of the old one?

---

## 2. Dissecting How Each Open-Source Project Solves It

### Approach A. LangGraph — Checkpoint every superstep, address with `checkpoint_id`, and fork

- **Execution flow:**
  `graph.invoke(input, config={'configurable': {'thread_id': 'T1'}})` → `PregelLoop.__enter__` loads the latest `CheckpointTuple` via `checkpointer.get_tuple(config)` → run a superstep → `create_checkpoint()` → persist with `checkpointer.put()` → (Time Travel) specify `checkpoint_id` in config → restore channels via `channels_from_checkpoint()` → `DeltaChannel` reassembles delta writes with an ancestor walk → execute on a new branch

- **Key implementation details:**
  - **Snapshot unit:** A `Checkpoint` consists of `channel_values`, `channel_versions`, and `versions_seen`. Because it stores not only values but also "which node has already seen which channel version," the next nodes to run can be recomputed deterministically after restoration.
  - **Addressing scheme:** `thread_id` identifies the conversation (thread), and `CONFIG_KEY_CHECKPOINT_ID` identifies a specific point within it. `CONFIG_KEY_CHECKPOINT_NS` isolates subgraph namespaces.
  - **Lineage marking:** `CheckpointMetadata.source` is recorded as one of `'input' | 'loop' | 'update' | 'fork'`. Since metadata records how a checkpoint came to exist, forked checkpoints can be distinguished from ordinary loop progress.
  - **Persistence timing:** `Durability` is `'sync' | 'async' | 'exit'`. `async` overlaps checkpoint saving with the next step's execution to cut latency. `exit` saves only at termination.
  - **Delta storage and its bound:** `DeltaChannel` stores only deltas rather than the full value at every step. On restoration, it walks back through ancestor checkpoints and reassembles the deltas. The length of this walk is capped by `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT` (default 5000, configurable via environment variable).
  - **Durability invariant:** According to a comment in `_loop.py`, a checkpoint never becomes durable before the writes that produced it. If a write or the previous save fails, the save fails too.

- **Implementation code:**
  - [__init__.py (L101-L155)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L101-L155): `Checkpoint` and `CheckpointTuple` data structures
  - [_loop.py (L175-L282)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L175-L282): Delta persistence coordination fields in `PregelLoop`, such as `_delta_write_futs`, `_exit_delta_writes`, and `_stored_delta_writes`
  - [types.py (L100-L106)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/types.py#L100-L106): the `Durability` type

- **Strengths:**
  - Recovery points are dense at superstep granularity, so you can return to "exactly before that node."
  - Lineage metadata such as `source: 'fork'` makes forking a first-class concept.
  - `Durability` lets you tune when to persist, balancing performance against safety.
- **Weaknesses:**
  - For `DeltaChannel`, ancestor-walk cost grows as threads get older.
  - When branches diverge, it is hard to track which branch a write belongs to. A real leak bug existed (PR #8548).
  - Resuming without a `checkpoint_id` uses the latest checkpoint as the base, which can unintentionally overwrite state.
- **Good fit:** Workflows with a clear graph structure, HITL approval waits, crash recovery, and experimental agents that frequently do "A/B re-runs from the same point with modified state"

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - PR #8548 body: *"The first checkpoint of a new branch snapshots the delta channels its base has pending writes for, so the walk stops inside the branch."*
    - `_loop.py` L229-244 comment: *"a checkpoint never becomes durable before the writes that produced it. If a write or the previous save failed, the save fails too"*
  - 🧠 **AI Code Inference:**
    - `DeltaChannel` trades storage space for branch-tracking complexity. It is efficient for linear history, but once forks appear, the question of which branch an "ancestor" belongs to becomes a correctness issue.
    - `Durability='exit'` gains performance on short graphs by skipping intermediate saves. In exchange, no intermediate points are stored, so **Time Travel resolution effectively disappears for that run.** For debugging purposes, `sync` or `async` is a prerequisite.

---

### Approach B. Cline — Keep the original history append-only, separate compaction into a sidecar, and decouple it from checkpoint restoration

- **Execution flow:**
  On session resume, call `prepareTaskResumeStartInput` → load the checkpoint list with `readSessionCheckpointHistory` → if a latest valid compaction sidecar exists, inject it as the working context → (Time Travel) look up the target checkpoint with `findCheckpointForRun` → build restoration metadata with `createRestoredCheckpointMetadata` → activate the sidecar for that point → replay subsequent messages from the canonical history (`messages.json`)

- **Key implementation details:**
  - **Two-layer storage:**
    - `messages.json` is the **immutable original (canonical history)**. It is the basis for checkpoint restoration.
    - The compaction sidecar is a **derived working context**. It is the compressed version that actually goes into the model, and in essence it is a "projection."
    - Because compaction never overwrites the original, you can restore to points before compression.
  - **Validity check:** The sidecar is validated with a prefix hash. A stale sidecar whose hash doesn't match is ignored, and the system falls back to the full history.
  - **UI wiring:** `findVisibleCheckpointUserMessageByRun` and `getCheckpointRunCountForMessage` find the checkpoint message to show in the webview and count how many runs occurred from that message. This means the same user message may have been re-run multiple times, so checkpoints are distinguished per run.
  - **Cloud session lifetime:** There are `IDLE_CONNECTION_TTL_MS = 5 * 60_000` (idle connection TTL) and `CLOUD_SANDBOX_IDLE_HOURS = 24` (sandbox expiry). After 24 hours, the sandbox cannot be restored.

- **Implementation code:**
  - [SdkController.ts (L9-L24)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L9-L24): imports of `findCheckpointForRun` / `readSessionCheckpointHistory` / `createRestoredCheckpointMetadata`. The entry point for Time Travel
  - [SdkController.ts (L82-L86)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L82-L86): `findVisibleCheckpointUserMessageByRun` / `getCheckpointRunCountForMessage`

- **Strengths:**
  - The preserve-the-original principle structurally guarantees "going back to before compaction."
  - With a sidecar, you don't need to re-summarize the full history on every restore.
  - Per-user-message run counts make "go back to this message" natural in IDE UX.
- **Weaknesses:**
  - A prefix-hash mismatch triggers a fallback to the full history. The first turn gets slower and token cost can spike.
  - Cloud sandboxes expire after 24 hours. This creates an asymmetry: you can roll back the conversation but not the execution environment.
- **Good fit:** Conversational tools like coding agents, where contexts are long, compaction is mandatory, and users frequently roll back to a specific message

- **Design intent, separated:**
  - 📌 **Developer Evidence:** PR #10651 body: *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."* The collected PR/Issue data makes no explicit mention of how checkpoint lookup/restore functions are concretely implemented or how file state is restored.
  - 🧠 **AI Code Inference:**
    - `createCoreSessionSnapshot` appears to be the function that snapshots current state when creating a checkpoint. It likely plays a role at the SDK level similar to Cline's earlier shadow git.
    - The `SessionVersioningService` import in `local-runtime-host.ts` is presumed to be used for verifying sidecar compatibility across session versions (a Pass 1 inference; no code link is in the input).
    - "The original is append-only; derived views are disposable" applies the event-sourcing projection principle to LLM context compression. That's why correctness survives a broken sidecar and only performance degrades.

---

### Approach C. Google ADK (Python) — Make the session event log the single source of truth, and implement rewind by excluding events from the "active event view"

- **Execution flow:**
  `get_fast_api_app` → `create_session_service_from_options` (backend chosen by URI) → `Runner.__init__` normalizes one of app/agent/node into an `App` → events accumulate in the session log → at routing time, `get_active_events` builds a view that excludes rewound events → if the last event is `is_abort_event`, skip routing correction → `_session_for_routing` temporarily attaches the unsaved user FunctionResponse to a session copy created via `model_copy` and routes on that

- **Key implementation details:**
  - **Logical rewind:** In the data model, rewind does not physically delete events. A **read-time filter** called `get_active_events` excludes rewound events from consideration. Since the original log remains, you can audit "what happened before the rewind."
  - **Separating decision from persistence:** `_session_for_routing` does not mutate the session directly; it decides routing on a copy. According to the docstring, `_find_agent_to_run` runs before `new_message` is appended to `session.events`, so to route back to the agent that issued the FunctionCall, the user FunctionResponse must be temporarily attached here.
  - **Backend swapping:** `session_service_uri` supports `memory://`, `sqlite://`, `postgresql://`, `mysql://`, and `agentengine://`. If None, it uses per-agent local SQLite.
  - **Resume settings:** `resumability_config: ResumabilityConfig | None`, `auto_create_session: bool = False`, `plugin_close_timeout: float = 5.0`
  - **Concurrency:** Concurrent writes to a stale session raise `StaleSessionError`. Leaving this unhandled is risky.

- **Implementation code:**
  - [runners.py (L145-L166)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L145-L166): `_session_for_routing`. Active event view and abort check
  - [runners.py (L228-L273)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L228-L273): `Runner` attributes (services, plugins, resumability config)
  - [runners.py (L275-L311)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L275-L311): `Runner.__init__` mutually exclusive inputs and service injection
  - [fast_api.py (L280-L307)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/cli/fast_api.py#L280-L307): URI-based service creation

- **Strengths:**
  - Rewind, abort, resume, and compaction are all handled by a single data model: "event log + active view."
  - The original log remains, enabling auditing and post-hoc analysis.
  - You can switch between in-memory for development and a production DB with just a URI.
- **Weaknesses:**
  - Because events accumulate, a backend isolation bug directly leads to context contamination (PR #1644).
  - Within the collected data, no **explicit branch lineage** like LangGraph's `source: 'fork'` was found. Rewind looks closer to "linear rewind within the same session," and how parallel forks that keep the original path alive are supported requires further verification.
  - Session and memory services are separate. Even if you rewind a session, memories already extracted into long-term memory may not be rolled back.
- **Good fit:** Service-style agents with multi-agent routing where rollback at the level of "cancel the last N events and retry" and audit trails matter

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - runners.py docstring: *"It manages the execution of an agent within a session, handling message processing, event generation, and interaction with various services like artifact storage, session management, and memory."*
    - `_session_for_routing` docstring: *"_find_agent_to_run runs before new_message is appended to session.events, so a user FunctionResponse must be attached here to route back to the agent that issued the FunctionCall."*
    - fast_api.py: for session_service_uri, *"Defaults to per-agent local SQLite storage if None."*
    - The collected PR/Issue data makes no explicit mention of design discussions about the rewind policy itself.
  - 🧠 **AI Code Inference:**
    - Building a routing-only view with `model_copy` follows the principle "decide on a copy, record after commit." This keeps partial failures from corrupting the session. From a Time Travel perspective, it means that if a re-run after rewinding fails, the log isn't left half-written.
    - `memory_service` is probably optional to keep long-term memory off the required path. The price is that consistency between rewind and memory becomes the application's responsibility.

---

### Approach D. OpenHands — Address positions in the event stream with a `seq` cursor (reference case: resume only, no fork support)

> In the Pass 1 data, the OpenHands mechanism is mapped only to Problem 07-01 (resume). Here it serves purely as a control case demonstrating the technique that Time Travel presupposes: **"addressing event positions with monotonically increasing numbers."**

- **Execution flow:**
  WebSocket connects → initialize `SeqCursor` via `createSeqCursor()` → on receiving a durable frame, `routeSessionFrame()` calls `advanceCursor(seq)` → delta frames are passed to `StreamingDeltaBatcher.enqueue()`, with `openStreamingSlot`/`abortStreamingSlot` handled according to `item_started`/`item_aborted` → on receiving a sync frame, call `onSync(through_seq)` and set `isHistoryReady = true` → on reconnect, pass the last seq as a URL parameter

- **Key implementation details:**
  - There are three frame types: durable, transient, and delta. **Only durable frames advance the cursor.** A streaming text fragment (delta) cannot be a resume point.
  - Before processing any non-delta frame, `batcher.flush()` is always called to guarantee event ordering.
  - `replayThroughSeq` and `isHistoryReady` distinguish the "replaying" state from the "live" state.

- **Implementation code:**
  - [conversation-websocket-context.tsx (L167-L209)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/contexts/conversation-websocket-context.tsx#L167-L209): `routeSessionFrame`
  - [conversation-websocket-context.tsx (L1-L99)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/src/contexts/conversation-websocket-context.tsx#L1-L99): `isHistoryReady`, `SeqCursor`, and `StreamingDeltaBatcher` state

- **Strengths:** Position addresses are unambiguous, so replay has no duplicates or gaps. It provides a foundation for defining "the state at seq N."
- **Weaknesses:** This is **client-view restoration**, not agent state rollback or forking. A seq beyond what the server retains fails to resume and requires a full reload.
- **Good fit:** When building a Time Travel UI "timeline scrubber" or a debugging viewer, use it as a reference protocol for pointing at event positions.

- **Design intent, separated:**
  - 📌 **Developer Evidence:** L167-183 comment: *"Durable and transient frames are unwrapped and returned for the caller's normal event handling; a durable frame also advances the resume cursor and stamps its seq on the event, so the UI can place a slot relative to it."* The collected PR/Issue data makes no explicit mention of Time Travel (rollback/fork).
  - 🧠 **AI Code Inference:** The reason for splitting into three frame types is that durable events and volatile streams have different resume semantics. To extend this to Time Travel, the server side would need to map seq to agent state snapshots.

---

## 3. Tracing the Issue · PR Decision-Making Process

```mermaid
flowchart LR
  subgraph LG["LangGraph PR #8548"]
    L1["Problem: forking from a past checkpoint leaks the abandoned branch's pending writes into the new branch"] --> L2["Cause: the DeltaChannel ancestor walk doesn't know branch boundaries"]
    L2 --> L3["Decision: force a snapshot of the affected DeltaChannel at the new branch's first checkpoint"]
    L3 --> L4["Remaining condition: plain resume needs no seal; resume with a specified checkpoint_id does"]
  end
  subgraph CL["Cline PR #10651"]
    C1["Problem: compaction replacing canonical history loses the original on checkpoint restore"] --> C2["Decision: append-only messages.json + separate sidecar projection"]
    C2 --> C3["Remaining limitation: hub sidecar ownership race condition handled in a separate commit"]
  end
  subgraph ADK["ADK PR #1644"]
    A1["Problem: DB session service event leak (issue 1641)"] --> A2["Decision: fix the DB session service implementation"]
    A2 --> A3["Remaining limitation: cause not described; same risk in other backends unverified"]
  end
```

### 3-1. LangGraph [PR #8548 — fix(langgraph): don't replay an abandoned branch into a DeltaChannel fork](https://github.com/langchain-ai/langgraph/pull/8548)

- **Problem:** A new branch starts from a past checkpoint as its base. But that base has pending writes left by the original branch. Since the `DeltaChannel` ancestor walk reassembles deltas along the ancestor chain, writes from the abandoned branch got mixed into the new branch's state.
- **Decision:** At the new branch's first checkpoint, force a full snapshot of any delta channel for which the base has pending writes. The walk then stops inside the branch. `bulk_update_state` acquires that channel set only in the first superstep.
- **Remaining conditions:**
  - Plain resume (reusing loaded writes as-is without re-execution) doesn't need a snapshot.
  - Resume addressed by `checkpoint_id` re-executes tasks, so it still needs the seal.
- 📌 **Developer Evidence:** *"The first checkpoint of a new branch snapshots the delta channels its base has pending writes for, so the walk stops inside the branch."*
- 🧠 **AI Code Inference:** This fix embodies a general principle: **"put a full snapshot at the fork point to create a physical branch boundary."** Delta compression must not cross branch boundaries, and correctness breaks the moment it does. Conversely, the more fork-heavy the workload, the smaller the space savings from delta storage.

### 3-2. Cline [PR #10651 — Preserve canonical session history during compaction ENG-1967](https://github.com/cline/cline/pull/10651)

- **Problem:** When compression replaces the original, the past messages a checkpoint points to disappear.
- **Decision:** Keep the original append-only, and let compression exist only as a sidecar projection. Resume and start paths use only the latest valid sidecar.
- **Remaining limitation:** The hub compaction sidecar ownership race condition was handled in a separate commit.
- 📌 **Developer Evidence:** *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."*
- 🧠 **AI Code Inference:** The point where Time Travel and Context Compaction (a cross-chapter problem) collide was resolved by separating storage layers. Checkpoints own the original coordinate system; the sidecar owns the performance cache.

### 3-3. ADK [PR #1644 — fix: issue 1641 database session service leaks events](https://github.com/google/adk-python/pull/1644)

- **Problem:** The DB session service leaked events.
- **Decision:** Fixed the implementation. Review only requested squashing into a single commit.
- 📌 **Developer Evidence:** Beyond the PR title and the reference to issue 1641, the collected data makes no explicit mention of the detailed cause.
- 🧠 **AI Code Inference:** In a system that treats the event log as the single source of truth, a storage isolation failure amounts to "contamination of the rewind baseline." No matter how accurate the `get_active_events` filter is, it's useless if the input event set is wrong.

### 3-4. Additional Research Keywords (Areas with Insufficient Data)
- ADK: `rewind`, `get_active_events`, `ResumabilityConfig`, `invocation_id rewind`. Need to verify whether execution continues in the same session after a rewind and whether session cloning (fork) is supported
- Cline: `restore checkpoint workspace`, `shadow git`, `createCoreSessionSnapshot`. Need to verify whether conversation rollback and file rollback are bound atomically
- LangGraph: `update_state as_node fork`, `get_state_history`, `checkpoint_ns subgraph time travel`
- OpenHands: `event stream replay server retention`, `seq gap`

---

## 4. Technical Comparison and Selection Criteria

| Comparison item | LangGraph | Cline | Google ADK | OpenHands (reference) |
|---|---|---|---|---|
| Core mechanism | Per-superstep channel snapshots (`Checkpoint`) + `DeltaChannel` | append-only `messages.json` + compaction sidecar + per-run checkpoints | Session event log + `get_active_events` active view | durable-frame `seq` cursor |
| Addressing key | `thread_id` + `checkpoint_id` (+ `checkpoint_ns`) | User message + run count (`findCheckpointForRun`) | Session + event (rewind marking) | seq number |
| Decision criterion / trigger | User specifies `checkpoint_id` in config, or a state update → `source: 'fork'`/`'update'` | User requests checkpoint restore from the UI | Active view recomputed when a rewind event occurs; `is_abort_event` check | Last seq sent on reconnect |
| When processing happens | Write time (every superstep, tunable via `Durability`) + read-time delta reassembly | Original appended at write time, sidecar selected at read time | Read-time filtering (view) | Read-time resend |
| Original re-referenceable? | Yes (ancestor checkpoints retained, branches coexist) | Yes (canonical history immutable) | Yes (presumably rewound events remain in the log) | Only within the server's retention range |
| Explicit fork (parallel branches) | ✅ `source: 'fork'` | △ per-run re-execution history (lineage model unverified) | Unverified in data | ❌ |
| Extra LLM call cost | Restore itself is 0. Only nodes re-run after a fork incur cost | Restore is 0. If the sidecar is stale, fallback to full history raises first-turn cost | Restore is 0. Only the re-run after rewinding incurs cost | 0 |
| Expected risks / failure modes | Delta branch leak (#8548), overwriting latest when `checkpoint_id` is omitted, long ancestor walks | Sidecar mismatch, environment can't be restored after 24h sandbox expiry, external side-effect asymmetry | Backend isolation failure (#1644), `StaleSessionError`, inconsistency with memory service | seq past the retention period, no agent state rollback |

### Architecture Selection Guide (If-Then)

- **If** your agent is an explicit graph (nodes/edges), and experimenting or debugging by "changing state at the same point and running it multiple times" is central
  → **LangGraph-style checkpoints + fork**. Use `Durability='sync'` or `'async'`, and force a full snapshot at fork points (the lesson of #8548).
- **If** your agent is conversational, contexts are long so compaction happens constantly, and the "go back to this message" UX is central
  → **Cline-style original/sidecar separation**. Point checkpoints only at original coordinates, and treat the compressed version as a cache that can be discarded at any time.
- **If** you have multi-agent routing, rollback is mostly at the level of "cancel the last few turns," and audit logs matter
  → **ADK-style event log + active view**. However, if forking becomes necessary, you'll need to design a separate session-cloning layer.
- **If** the client must show a Time Travel timeline UI
  → Use an **OpenHands-style seq cursor** as the UI protocol, mapped to server checkpoint IDs.
- **Recommended hybrid setup:**
  - Make the event log (append-only, monotonic seq) the single source of truth. (ADK, OpenHands)
  - Take a state snapshot every N steps and **at every fork point**. (LangGraph)
  - Store compressed versions as sidecars bound by hash to the original seq range. (Cline)
  - In short, divide responsibilities: "log = correctness, snapshot = restore speed, sidecar = token cost."

---

## 5. Applying This to Your Project (Experiment Design)

### Scenario: A production incident RCA (root cause analysis) agent

The agent forms and validates root-cause hypotheses using these tools:
- Metrics queries
- Log search
- Deployment history lookup
- `kubectl describe`

A run takes 40–80 steps on average, and context compaction happens at least once around step 25. The typical failure is "fixating early on a DB connection pool hypothesis, after which every tool call flows only toward confirming that hypothesis." The SRE wants to go back to the step where the fixation began, inject a different hypothesis, and re-run.

### Comparison Groups

| Group | Configuration |
|---|---|
| **Baseline (A)** | No Time Travel. When a bad branch is discovered, re-run from the start with the same alert input, appending "rule out the DB hypothesis" to the prompt |
| **Candidate B (LangGraph-style)** | Checkpoint every step (`Durability='async'`). Modify state at the `checkpoint_id` of the step where fixation began and fork (`source: 'fork'`). Fork points get full snapshots |
| **Candidate C (Cline-style)** | Append-only event original + compaction sidecar. Restore to checkpoints keyed by user message (the SRE intervention point) and activate the sidecar for that point |
| **Hybrid (D)** | Monotonic-seq event log + snapshot every 10 steps + forced snapshot at fork points + sidecar guarded by a seq-range hash. On rollback: "nearest earlier snapshot + replay of subsequent events (tool results reused from the log, no LLM re-calls)" |

### Metrics
- **RCA accuracy:** Whether the result matches the actual cause confirmed after the fact
- **Recovery cost:** Additional LLM tokens and tool calls from the fork to the correct answer
- **Restore latency:** p50/p95 from the restore request to the first action
- **State integrity:** Compare the restored state against the original branch's state at the same point by hash. The mismatch rate detects #8548-type leaks
- **Reproducibility:** The rate at which re-running from the same checkpoint at temperature 0 reproduces the original path. An indicator of debuggability

### Falsifiable Hypotheses
1. **H1:** B, C, and D cut "additional tokens to the correct answer after discovering a bad branch" by **50% or more** versus A. If the reduction is under 30% for cases where fixation begins in the latter 50% of total steps, the hypothesis is rejected.
2. **H2:** In cases that roll back to before compaction, a variant that doesn't preserve the original (a control where B is modified so compression replaces the original) shows lower restoration accuracy, while C and D maintain 100% integrity. If even one hash mismatch appears in C or D, redesign the sidecar invalidation logic.
3. **H3:** D's "snapshot + replay" cuts storage by **70% or more** versus B's "snapshot every step," while p95 restore latency increases by **no more than 200ms**. If the latency increase exceeds that, adjust by reducing the snapshot interval (10).
4. **H4:** In the D' variant with forced fork-point snapshots turned off, state integrity mismatches appear (greater than 0) in successive-fork scenarios (a fork of a fork). If it is 0, the case for justifying the cost of forced snapshots weakens.

---

## 6. Applicability Conditions and Remaining Limitations

**Edge cases the open-source projects haven't fully solved**
- **Irreversibility of external side effects:** Even if you roll back conversation and graph state, a `kubectl apply` that already ran, a Slack message already sent, or a payment API call already made won't be undone. There are also asymmetries where the environment disappears, such as Cline's `CLOUD_SANDBOX_IDLE_HOURS = 24` expiry.
- **Delta storage vs. forking:** LangGraph sealed the fork boundary with #8548. But the condition remains that resume specified by `checkpoint_id` still needs the seal. The same trap exists if you implement this yourself.
- **Inconsistency with long-term memory:** In architectures like ADK where session and memory are separate, long-term memories extracted before a rewind survive, so conclusions from the rewound path can leak into later runs.
- **Non-determinism:** Even when re-running from the same checkpoint, the original path may not reproduce because of LLM sampling and time dependence in tools (metrics keep changing). You must distinguish debugging replay from exploratory re-run.
- **Storage isolation:** As with ADK #1644, if the session service backend returns events mixed in from other sessions, then no matter how accurate the rewind logic is, the baseline event set is wrong from the start. In architectures where the backend can be swapped by URI (`memory://` → `postgresql://`), isolation guarantees may differ per backend. There's no assurance that tests passing in a dev environment will pass in production.
- **Snapshot resolution vs. durability mode:** In modes that skip intermediate saves, like LangGraph `Durability='exit'`, you can't return to intermediate points of that run. A performance optimization silently removes debugging capability, and most teams only find out after an incident.

**Pre-production checklist**

1. **Is a fork-boundary sealing test in your regression suite?**
   - Test procedure: Fork from a past checkpoint and let the original branch keep progressing. Then compare the forked branch's state against the original branch's state at the same point by hash.
   - Cases that must be included: "fork of a fork" and "fork from a base with remaining pending writes."
   - This is exactly the path where #8548-type leaks actually occurred.
2. **Has every side-effecting tool been given a reversibility class?**
   - Split into three classes: `read-only`, `idempotent`, and `irreversible`.
   - If an `irreversible` tool is called on a post-Time-Travel re-execution path, force HITL approval.
   - In replay mode, branch so that tools aren't actually called and the results recorded in the log are reused.
3. **Does the compressed version never replace the original?**
   - Keep the original log append-only, as in Cline #10651.
   - Bind the original seq range and a prefix-hash to the compressed version.
   - On hash mismatch, fall back to the full history, and collect this fallback rate as a metric. A surge in the fallback rate signals a bug in the sidecar invalidation logic.
4. **Is there a guard against missing addresses?**
   - Resuming without a `checkpoint_id` uses the latest checkpoint as the base. Make the target ID a required argument in the Time Travel API.
   - Separate "resume from latest" and "fork from the past" into different endpoints.
   - With an ADK-style architecture, handle `StaleSessionError` explicitly, with a retry or a user notification.
5. **Have you set retention policy and cost caps?**
   - Cap the delta ancestor-walk length. LangGraph's `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT` is an example.
   - Define checkpoint TTL and sandbox expiry together, and surface that to users. For example: "The conversation at this point can be restored, but the execution environment has expired."
   - Tag memories written to long-term memory with the originating session seq, so they can be invalidated on rewind.

---

## 7. Anticipated Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "Taking a full snapshot at every step is simple. Why use something complicated like delta storage or event replay? And what breaks at a fork when you use deltas?"

**Model reasoning path:**
- **Start with the cost structure.**
  - Most of an agent's state is a message list that keeps growing. Taking a full snapshot at every step makes storage grow in proportion to the square of the step count.
  - Delta storage reduces this to linear.
- **The price is reassembly cost at restore time, plus lineage dependence.**
  - To reassemble deltas, you need to know "who my ancestors are."
  - In linear history there's only one ancestor, so no problem.
  - Once forks appear, the base checkpoint may still hold pending writes from the original branch. If the ancestor walk follows those too, writes from the abandoned branch get mixed into the new branch.
- 📌 **Developer Evidence:** LangGraph PR #8548 solved this problem with *"The first checkpoint of a new branch snapshots the delta channels its base has pending writes for, so the walk stops inside the branch."*
- **Trade-off conclusion:**
  - Always place a full snapshot at fork points, creating a physical branch boundary.
  - Store everything else as deltas.
  - Also mention that for workloads with high fork frequency, the space benefit of deltas shrinks.
  - Add: a walk-length cap (`DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT`) is also needed, to prevent restore latency on old threads from growing without bound.

### Q2. "How do context compaction and Time Travel coexist? What if you roll back from a post-compression point to a pre-compression one?"

**Model reasoning path:**
- **Define the point of conflict.** When compaction replaces history with a summary, the past messages a checkpoint pointed to disappear. The coordinate system is destroyed.
- **The solution is storage-layer separation.**
  - Keep the original append-only, and have checkpoints point only at original coordinates.
  - Treat the compressed version as a projection (cache) that can be discarded and rebuilt at any time.
- 📌 **Developer Evidence:** Cline PR #10651 *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."*
- **The follow-up to the follow-up may be "then what if the sidecar breaks?"**
  - Validity is determined by prefix-hash, and on mismatch the system falls back to the full history.
  - Correctness is preserved; only first-turn token cost and latency increase.
  - 🧠 **AI Code Inference:** This applies the event-sourcing principle that "a projection must be regenerable at any time" to LLM context.
- **Trade-off:** Storage is doubled (original plus compressed version). In exchange, you can downgrade a "correctness failure" into a "performance degradation." That downgrade is what a senior engineer should emphasize.

### Q3. "What if you roll back the conversation state but the agent has already deleted files or called an external API? How do you guarantee Time Travel consistency?"

**Model reasoning path:**
- **Acknowledge the limit first.** The outside world can't be rolled back. What Time Travel guarantees extends only to the "agent's cognitive state."
- 📌 **Developer Evidence:** The collected PR/Issue data makes no explicit mention of how to atomically bind conversation rollback with file/environment rollback. For Cline, all that's visible is the asymmetry that cloud sandboxes expire after `CLOUD_SANDBOX_IDLE_HOURS = 24`, as a code constant.
- **Present design alternatives in three layers.**
  1. **Locally reversible environments:** Manage the workspace with shadow git or file-system snapshots, bound 1:1 to checkpoint IDs. Restore the conversation and files together.
  2. **Idempotent external calls:** Include idempotency keys in the checkpoint lineage, so re-execution doesn't run duplicates.
  3. **Irreversible calls:** In replay mode, reuse results from the log and block actual calls. In exploration (fork) mode, force HITL approval.
- **Trade-off:** Environment snapshots carry high storage cost and restore latency, and assigning reversibility classes to every tool adds operational burden. Skipping them, on the other hand, lets the agent see "files that shouldn't exist" and reason wrongly. Such errors are hard to reproduce, creating the paradox of a debugging feature getting in the way of debugging.

### Q4. "How do you decide between implementing rewind as physical event deletion versus logical exclusion (an active view)? What should you watch for in a multi-instance setup?"

**Model reasoning path:**
- **Physical deletion:**
  - Pros: Simple to implement and reduces storage.
  - Cons: Auditing and post-hoc analysis become impossible. It directly conflicts with the debugging goal of comparing "what went wrong before the rewind."
- **Logical exclusion:**
  - ADK uses a read-time filter called `get_active_events`.
  - Pros: The original is preserved and can be audited.
  - Cons: Every read path must go through the same filter. If even one code path bypasses it, rewound events come back to life.
- 📌 **Developer Evidence:** The ADK `_session_for_routing` docstring shows that decisions are made on a copy created with `model_copy`. However, the collected data makes no explicit mention of design discussions about the rewind policy itself.
- 🧠 **AI Code Inference:** This is the "decide on a copy, record after commit" pattern. If a re-run after rewinding fails, the log isn't left half-written.
- **Multi-instance cautions:**
  1. **Stale writes:** If two instances write to the same session concurrently, `StaleSessionError` occurs. If optimistic concurrency control isn't handled explicitly, rewind markings can be lost.
  2. **Storage isolation:** If the backend leaks events, as in ADK PR #1644, the input to the active-view computation is itself corrupted. Storage isolation tests come before filter correctness.
- **Conclusion:**
  - If debugging and auditing are required, default to logical exclusion, then compact or archive asynchronously after the retention period.
  - When parallel forks become necessary, an active view alone isn't enough. You must add a session-cloning layer that treats lineage as a first-class concept, like LangGraph's `source: 'fork'`.
