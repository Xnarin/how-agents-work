---
chapter: "07"
chapter_title: "State Management"
problem_id: "07-01"
title: "Resume Exactly Where You Left Off After a Process Crash or a Long Wait"
repos: [adk-python, autogen, cline, langgraph]
tags: [checkpoint, resume, event-sourcing, time-travel, human-in-the-loop, durability]
---

# Chapter 07. State Management — Problem 01. Resume Exactly Where You Left Off After a Process Crash or a Long Wait

> **Core question:** How do you resume interrupted work?

## 1. Problem Statement

Agent tasks live far longer than a web request-response cycle. Typical cases:

- **Process crash / server restart:** A 30-minute code-refactoring task is 40 tool calls in when a rolling deployment replaces the worker Pod. If state lived only in memory, every LLM token spent and every tool result so far is gone.
- **Long waits (Human-in-the-Loop):** A human answers "Should I run the production DB migration?" hours later. Holding the process open ties up connections and memory. Letting it go means that when the answer arrives, nobody knows *who asked the question* (which agent, which tool call).
- **Network drop / client departure:** When an IDE or browser closes and reopens, the user expects the previous task context to carry on as-is.

Leaving this problem unaddressed leads to the following failures:

1. **Cost blowup:** Re-running from scratch every time means paying again for LLM calls and tool calls that already finished.
2. **Duplicate side effects:** Emails already sent, PRs already created, and `kubectl apply` already executed happen a second time during replay (idempotency breaks).
3. **Routing errors:** In multi-agent systems, cursors such as "next speaker" or "the agent that issued the FunctionCall" disappear. The human's response then gets delivered to the wrong agent.
4. **State corruption:** If half-saved state or events from another session leak in, the resumed agent reasons from the wrong premises.

In the end, you have to design for: "What do we save, at which boundary, under which key, and what must we *not* re-execute on resume?" This chapter compares how four repos answer that question differently.

## 2. How Each Open-Source Project Solves It

### Approach A. Google ADK (Python) — "Make the session event log the single source of truth, and swap backends via service injection"

- **Flow:**
  `get_fast_api_app` → create Memory/Session/Artifact services individually from URI options → `Runner.__init__` normalizes the execution target into an `App` → every event produced during execution is appended to `session_service` → on resume, load session events → `get_active_events` computes an active view that excludes rewound events → `_session_for_routing` temporarily attaches the user's FunctionResponse to a session *copy* → route to the agent that issued the FunctionCall

- **Key implementation details:**
  - `Runner` takes `session_service` as **required** and `memory_service`, `artifact_service`, and `credential_service` as **optional**. The execution target is a mutually exclusive input: exactly one of `app` / `agent` / `node` is allowed.
  - `session_service_uri` is one of `'memory://' | 'sqlite://' | 'postgresql://' | 'mysql://' | 'agentengine://'`. If `None`, it defaults to **per-agent local SQLite**. In other words, the default already gives you disk persistence that survives a process restart.
  - The crux of long-wait resumption is `_session_for_routing`. `_find_agent_to_run` runs **before** `new_message` is appended to `session.events`. So the human's FunctionResponse must be attached to a session copy up front to find the original agent that issued the FunctionCall. If the last event is an `is_abort_event`, this routing adjustment is skipped.
  - Other parameters include `plugin_close_timeout: float = 5.0`, `auto_create_session: bool = False`, and `resumability_config: ResumabilityConfig | None`. The detailed behavior of `resumability_config` is outside the collected code range, so we only confirm its existence here.

- **Implementation code:**
  - [runners.py (L228-L273)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L228-L273) — Runner's service, plugin, cache, and resumability attributes
  - [runners.py (L275-L311)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L275-L311) — `Runner.__init__` mutually exclusive inputs and service-injection signature
  - [runners.py (L145-L166)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L145-L166) — `_session_for_routing`
  - [fast_api.py (L280-L307)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/cli/fast_api.py#L280-L307) — URI-based service creation

- **Pros:**
  - Session (short-term), memory (long-term), and artifacts (large binaries) can each swap lifetimes and backends independently.
  - Rewind, abort, and resume are all handled by a single data model: "event log + active view."
- **Cons:**
  - The application must manage consistency between session and memory itself.
  - Because storage accumulates events, a backend bug (such as returning another session's events) immediately becomes context contamination.
  - If concurrent-write conflicts (`StaleSessionError`) are not handled, the resume path can break.
- **Good fit when:**
  - You want to move the **same agent code** from `memory://` in development to `postgresql://` or managed `agentengine://` in production.
  - You must route a human's response to a long-running tool call back to the exact right agent.
- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - runners.py docstring: *"It manages the execution of an agent within a session, handling message processing, event generation, and interaction with various services like artifact storage, session management, and memory."*
    - `_session_for_routing` docstring: *"_find_agent_to_run runs before new_message is appended to session.events, so a user FunctionResponse must be attached here to route back to the agent that issued the FunctionCall."*
    - fast_api.py docstring: `session_service_uri` *"Defaults to per-agent local SQLite storage if None."*
    - PR #1644 fixed an event-leak bug in the DB session service (issue 1641).
  - 🧠 **AI Code Inference:**
    - Instead of mutating the session object, the code builds a routing-only view with `model_copy`, **separating the decision phase from the persistence phase**. Even if routing fails midway, the stored session stays clean.
    - Making `memory_service` optional appears intended to take long-term memory off the critical path, limiting the minimum state needed for resume to a single "session event log."
    - As a result, ADK's resume is closer to **event sourcing**: it replays events to compute the current view rather than restoring a state snapshot.

### Approach B. AutoGen — "Snapshot the conversation thread and routing cursor at turn boundaries as version-tagged Pydantic state"

- **Flow:**
  `team.save_state()` → each manager builds `XxxManagerState(message_thread=[msg.dump()], current_turn, <routing cursor>).model_dump()` → the caller stores it in external storage such as JSON → (after restart/wait) `team.load_state(state)` → `XxxManagerState.model_validate(state)` → restore message objects via `message_factory.create(message)` → (Selector) re-inject the model context via `_add_messages_to_context` → continue with `run(task=None)`. Swarm receives a new `HandoffMessage`, validates it with `validate_group_state`, and then resumes.

- **Key implementation details:**
  - All state inherits from `BaseState`, which carries `type` and `version` fields (`BaseState.version = '1.0.0'`).
  - Each manager additionally stores **its own minimal routing cursor**:
    - `RoundRobinManagerState.next_speaker_index`
    - `SelectorManagerState.previous_speaker`
    - `SwarmManagerState.current_speaker`
    - `MagenticOneOrchestratorState`: `task` / `facts` / `plan` / `n_rounds` / `n_stalls` (even the Ledger and stall counters are preserved)
  - On the agent side there is `ChatAgentContainerState.message_buffer`, and nested teams are saved recursively through `SocietyOfMindAgentState.inner_team_state`.
  - Messages are stored as `msg.dump()` dicts, not objects. On restore, `MessageFactory.create` identifies the type and reconstructs the message, so custom messages must be registered in advance via `custom_message_types`.

- **Implementation code:**
  - [_states.py (L6-L80)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/state/_states.py#L6-L80) — the full `BaseState` hierarchy
  - [_swarm_group_chat.py (L100-L112)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L100-L112) — thread and `current_speaker` serialization/restoration
  - [_selector_group_chat.py (L116-L131)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L116-L131) — model-context reconstruction on restore
  - [_round_robin_group_chat.py (L58-L70)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_round_robin_group_chat.py#L58-L70) — preserving the `next_speaker_index` cursor
  - [_magentic_one_orchestrator.py (L225-L245)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L225-L245) — persisting the Ledger and stall counters

- **Pros:**
  - The `type`/`version` fields prepare for schema evolution and discriminator-based deserialization.
  - Routing cursors are saved alongside the thread, so speaking order stays the same after resume.
  - `TeamState.agent_states` and `inner_team_state` let you save even nested teams.
- **Cons:**
  - It is a **turn-boundary snapshot**, not a fine-grained checkpoint taken mid-LLM-call.
  - The **caller**, not the framework, decides when to save. If `save_state` wasn't called just before a crash, all progress since the last save is lost.
  - The provided code range contains no API for rewinding to a specific point in time.
- **Good fit when:**
  - Conversations must persist across web sessions.
  - You need an HITL flow like `HandoffTermination`: "stop → resume hours later with the human's reply."
- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - `_states.py` L7 docstring: *"Base class for all saveable state"*
    - `_base_group_chat.py` L59-61 docstring: *"handles high-level features like running, pausing, resuming, and resetting the team."*
    - `_base_group_chat.py` L291 example comment: *"Run the team again without a task to continue the previous task."*
    - `_swarm_group_chat.py` L66-69: When resuming from `HandoffTermination`, it instructs you to pass a `HandoffMessage` with a valid target as the new task.
    - PR #4005 (.NET runtime refactoring): It lists *"AgentState: persistent state for agents"* as a separate service. However, this PR concerns the .NET service structure and does not directly discuss the design of Python AgentChat's `save_state`/`load_state`.
  - 🧠 **AI Code Inference:**
    - The `dump()` dict + `MessageFactory` combination **decouples the storage format from runtime classes**. Saved data is less likely to break when class names change.
    - Each manager inherits `BaseGroupChatManagerState` and adds only one or two cursor fields, so adding a new team type is cheap.
    - HITL is solved with a **terminate → preserve state → re-enter** pattern rather than a blocking wait during execution. That's why even multi-hour waits don't hold the process.

### Approach C. Cline — "Separate immutable canonical history from a derived compaction sidecar, and support time travel through checkpoint history"

- **Flow:**
  Session resume request → call `prepareTaskResumeStartInput` → load the checkpoint list with `readSessionCheckpointHistory` → if a latest *valid* compaction sidecar exists, inject it as the working context (if missing or stale, fall back to the full canonical `messages.json`) → (on a restore request) find the target checkpoint with `findCheckpointForRun` → generate restore metadata with `createRestoredCheckpointMetadata` → activate the sidecar from that point, and replay later messages from canonical history

- **Key implementation details:**
  - `messages.json` is the **append-only, immutable original**. Context-compaction results are written only to a separate **sidecar** (a derived working context). Compaction never destroys the original, so you can restore to any point.
  - The sidecar is validated by a prefix hash. On mismatch it is treated as stale, ignored, and the system falls back to the full history. Resume correctness is preserved, but the first turn may be slower.
  - For webview display, `findVisibleCheckpointUserMessageByRun` and `getCheckpointRunCountForMessage` compute the user message and run count per checkpoint.
  - Cloud sessions have two time boundaries: `IDLE_CONNECTION_TTL_MS = 5 * 60_000` (idle-connection TTL of 5 minutes) and `CLOUD_SANDBOX_IDLE_HOURS = 24` (sandbox expiry of 24 hours). Cloud session versioning is handled by `SessionVersioningService`.

- **Implementation code:**
  - [SdkController.ts (L9-L24)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L9-L24) — imports of `findCheckpointForRun` / `readSessionCheckpointHistory` / `createRestoredCheckpointMetadata` (the time-travel entry points)
  - [SdkController.ts (L82-L86)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L82-L86) — `findVisibleCheckpointUserMessageByRun` / `getCheckpointRunCountForMessage`
  - ⚠️ Both links point to **import statements**. The actual logic for sidecar validation and restoration is not in the code range collected this time.

- **Pros:**
  - Preserving the original lets you restore to any point, enabling debugging and "roll back to just before the agent made a mistake."
  - Thanks to the sidecar, resume doesn't have to re-compact the whole history.
- **Cons:**
  - Falling back from a stale sidecar increases first-turn latency and token usage.
  - Cloud sandboxes expire after 24 hours, so the execution environment itself can't be restored.
  - If new work after a checkpoint restore conflicts with the previous sidecar, the compacted context can drift out of sync.
- **Good fit when:** IDE-integrated agents, like coding agents, that try experimental changes in several directions and frequently roll back to a point before a mistake
- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - PR #10651 body: *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."*
    - The same PR raised the problem that "if compaction replaces canonical history, the original data is lost on checkpoint restore."
  - 🧠 **AI Code Inference:**
    - The `SessionVersioningService` import at `local-runtime-host.ts` L104 is presumed to be used for checking sidecar compatibility across session versions.
    - `createCoreSessionSnapshot` (L103) appears to snapshot the current state when a checkpoint is created, presumably playing a role at the SDK level similar to a shadow git.
    - The core design principle is **separating the source of truth from its projection**. It has the same shape as CQRS's split between event store and read model.

### Approach D. LangGraph — "Persist a channel snapshot every superstep keyed by thread_id + checkpoint_id, and control save timing with Durability modes"

- **Flow:**
  `graph.invoke(input, config={'configurable': {'thread_id': 'T1'}})` → in `PregelLoop.__enter__`, load the latest `CheckpointTuple` with `checkpointer.get_tuple(config)` → run a superstep → `create_checkpoint()` → save via `checkpointer.put()` → (after a crash) calling again with the same `thread_id` continues from the latest checkpoint → (time travel) specifying `checkpoint_id` in config restores that point's channels via `channels_from_checkpoint()` → DeltaChannel reassembles delta writes through an ancestor walk

- **Key implementation details:**
  - `Checkpoint` consists of `channel_values`, `channel_versions`, and `versions_seen`. Because it stores not just values but also "which node has seen up to which version," the **next node to run** can be recomputed deterministically on resume.
  - `CONFIG_KEY_CHECKPOINT_ID` is the key for resuming from a specific point, and `CONFIG_KEY_CHECKPOINT_NS` is the key that isolates subgraph namespaces.
  - `CheckpointMetadata.source` is one of `'input' | 'loop' | 'update' | 'fork'` and records how the checkpoint came to be.
  - The three `Durability` modes:
    - `'sync'`: Finish saving before the next step starts.
    - `'async'`: Overlap saving with execution of the next step.
    - `'exit'`: Save only when the graph exits.
  - `PregelLoop` coordinates DeltaChannel persistence with `_delta_write_futs`, `_exit_delta_writes`, and `_stored_delta_writes`. The key invariant is "a checkpoint never becomes durable before the writes that produced it."
  - `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT` (default 5000, overridable by environment variable) caps the ancestor-walk length. Past that value, the system appears to take a full snapshot to bound restore cost.

- **Implementation code:**
  - [base/\_\_init\_\_.py (L101-L155)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L101-L155) — `Checkpoint` and `CheckpointTuple` data structures
  - [\_loop.py (L175-L282)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L175-L282) — `PregelLoop` state fields and DeltaChannel persistence coordination
  - [types.py (L100-L106)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/types.py#L100-L106) — the `Durability` type

- **Pros:**
  - Recovery points are dense, one per superstep.
  - You can fork from any `checkpoint_id`.
  - `Durability='async'` hides save latency.
- **Cons:**
  - On long-lived threads, the DeltaChannel ancestor walk can get slow.
  - There was a bug where abandoned writes leaked after branching (PR #8548).
  - Resuming without a `checkpoint_id` runs against the latest checkpoint and can unintentionally overwrite state.
- **Good fit when:** Long-running workflows with a human-approval gate in the middle of the graph that need both crash recovery and "try a different path from a past point"
- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - `_loop.py` L229-244 comment: *"a checkpoint never becomes durable before the writes that produced it. If a write or the previous save failed, the save fails too"*
    - PR #8548 body: *"The first checkpoint of a new branch snapshots the delta channels its base has pending writes for, so the walk stops inside the branch."*
  - 🧠 **AI Code Inference:**
    - DeltaChannel saves more storage than a full snapshot, but at the cost of making it harder to track which branch a write belongs to when branching.
    - `Durability='exit'` gains performance on short graphs by skipping intermediate saves. In exchange, a mid-run crash forces a full re-execution. Durability is thus a **dial the operator uses to trade recovery-point density against write latency**.

## 3. Tracing the Issue/PR Decision Process

### 3-1. LangGraph PR #8548 — Abandoned branches leaking into a time-travel fork

```mermaid
flowchart LR
  A["Problem: state contamination when forking from a past checkpoint"] --> B["Cause: DeltaChannel ancestor walk reassembles even the previous branch's pending writes"]
  B --> C["Alternative: force a snapshot of that DeltaChannel at the new branch's first checkpoint"]
  C --> D["Adopted: PR 8548, bulk_update_state acquires the target set only on the first superstep"]
  D --> E["Remaining condition: plain resume needs no snapshot, resume with checkpoint_id needs a seal"]
```

- [PR #8548 — fix(langgraph): don't replay an abandoned branch into a DeltaChannel fork](https://github.com/langchain-ai/langgraph/pull/8548)
  - 📌 **Developer Evidence:**
    - When a new branch started from a past checkpoint, the previous branch's pending writes leaked into the new branch through the ancestor walk.
    - The fix: "the new branch's first checkpoint snapshots the delta channels its base has pending writes for, so the walk stops inside the branch."
    - A plain resume reuses the loaded writes, so it doesn't need a snapshot. A resume addressed by `checkpoint_id`, however, re-executes tasks and therefore still needs a seal.
  - 🧠 **AI Code Inference:**
    - "Resume" and "fork" share the same checkpoint API but **mean different things**. Resume *continues the same future*; fork *creates a different future*.
    - A delta storage scheme that doesn't distinguish the two mixes up futures. When introducing delta/incremental storage, design a **seal (forced snapshot)** rule at branch boundaries alongside it.

### 3-2. Cline PR #10651 — Compaction overwrote the original, breaking checkpoint restore

```mermaid
flowchart LR
  A["Problem: compaction replaces canonical history"] --> B["Limitation: original messages lost on checkpoint restore"]
  B --> C["Alternative: keep messages.json append-only + separate sidecar"]
  C --> D["Adopted: PR 10651, use only the latest valid sidecar projection"]
  D --> E["Remaining limitation: hub sidecar ownership race condition handled in a separate commit"]
```

- [PR #10651 — Preserve canonical session history during compaction ENG-1967](https://github.com/cline/cline/pull/10651)
  - 📌 **Developer Evidence:**
    - *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."*
    - The ownership race condition of the hub compaction sidecar was handled in a separate commit.
  - 🧠 **AI Code Inference:**
    - Context compaction (a Chapter 05-type problem) and resume (this problem) are not independent. The moment compaction *mutates* the original, the foundation for resume and rollback disappears.
    - That's why you need the boundary "the original is immutable; compaction is a projection," and the sidecar's validity check (prefix-hash) is the mechanism that enforces it.

### 3-3. ADK PR #1644 — Event leakage in the DB session service

```mermaid
flowchart LR
  A["Problem: issue 1641, DB session service leaks events"] --> B["Limitation: the event log is the source of truth, so a leak is directly context contamination"]
  B --> C["Fix: patch the DB session service implementation"]
  C --> D["Adopted: PR 1644, review only asked for a single-commit squash"]
  D --> E["Remaining limitation: root cause not described, same risk in other backends unverified"]
```

- [PR #1644 — fix: issue 1641 database session service leaks events](https://github.com/google/adk-python/pull/1644)
  - 📌 **Developer Evidence:**
    - The DB session service's event leak was resolved with an implementation fix.
    - Review only asked for a commit squash, and the PR body does not describe the detailed root cause.
  - 🧠 **AI Code Inference:**
    - In an event-sourced design, **storage isolation = resume correctness**. Since the backend is pluggable, you need a **shared conformance test** that verifies for every backend that it never returns another session's events.

### 3-4. AutoGen PR #4005 — Making state an explicit, separate service

- [PR #4005 — Refactoring the services and implementing an in-memory runtime for .NET](https://github.com/microsoft/autogen/pull/4005)
  - 📌 **Developer Evidence:**
    - While reorganizing the .NET runtime into Worker/Gateway/Registry/AgentState services, it listed *"AgentState: persistent state for agents"* as an independent service.
    - Management/Scheduling/Discovery were left on the roadmap.
  - 🧠 **AI Code Inference:**
    - Python AgentChat's `save_state`/`load_state` is a library-level API where "the caller picks the storage." On the .NET side, by contrast, the direction appears to be elevating state persistence into a **runtime infrastructure service**.
    - That said, this PR does not directly deal with the Python state schema.

- **Suggested follow-up search keywords** (areas not covered by the collected data):
  - AutoGen: `load_state version migration`, `save_state cancellation inconsistent`
  - ADK: `ResumabilityConfig`, `StaleSessionError`, `rewind`
  - Cline: `compaction sidecar race`, `checkpoint restore workspace`
  - LangGraph: `durability exit crash`, `pending writes resume`

## 4. Technical Comparison and Selection Criteria

| Criterion | ADK (A) | AutoGen (B) | Cline (C) | LangGraph (D) |
|---|---|---|---|---|
| Core mechanism | Session event log (event sourcing) + `get_active_events` active view | `BaseState`-derived Pydantic snapshot + per-manager routing cursor | append-only `messages.json` + compaction sidecar + checkpoint history | Per-superstep channel snapshot (`channel_values`/`versions_seen`) + `BaseCheckpointSaver` |
| Decision criterion / trigger | Append on event creation; on resume, route FunctionResponse to the original agent | Caller's explicit `save_state()` call, `HandoffTermination` termination | Session resume (`prepareTaskResumeStartInput`) / checkpoint restore request | Superstep completion, `thread_id` / `checkpoint_id` config |
| Processing timing | Per event (continuous during execution) | Turn boundary (caller decides) | Per turn/checkpoint; sidecar updated on compaction | Per superstep, `Durability` = sync / async / exit |
| Original re-readable? | Yes (full event log; rewind is excluded from the view) | Only the latest saved snapshot (history versioning is the caller's job) | Yes (canonical history is immutable) | Yes (history per `checkpoint_id`, fork supported) |
| Extra LLM call cost | None for resume itself | None for resume itself; unsaved progress is re-executed | None with a valid sidecar; with a stale one, full history is fed in, increasing tokens | Completed tasks are reused; interrupted nodes are re-executed |
| Expected risk / failure mode | Backend isolation failure (event leak), `StaleSessionError` on concurrent writes | `model_validate` failure on schema change (no migration), inconsistent state saved during cancellation | Fallback latency on stale sidecar, sidecar conflict after restore, 24h sandbox expiry | DeltaChannel fork leak (PR 8548), full re-execution on mid-run crash in `exit` mode, overwrite when `checkpoint_id` is omitted |

**Architecture selection guide (If-Then):**

- **If** the workflow is an explicit graph (branches, parallelism, approval gates) and crash-recovery precision is the top priority → **LangGraph-style superstep checkpoints**. If any node has side effects, start with `Durability='sync'`.
- **If** it's a conversational multi-agent system and "waiting hours for a human response" is the main cause of interruption → **AutoGen-style terminate-and-resume**. Don't hold the process; just preserve the routing cursor accurately.
- **If** you need to move the same agent code from local to a managed backend and you have audit and rewind requirements → **ADK-style event log**. The events double as an audit log.
- **If** you use context compaction aggressively but still need rollback → **Cline-style original/projection separation**. Introducing compaction without this separation breaks resume and rollback.
- **Hybrid:** The most robust combination in practice looks like this:
  - Make an **immutable event log (A/C) the source of truth**.
  - Periodically take **step-boundary snapshots (D)** for resume speed.
  - Put the **routing cursor (B)** explicitly in the snapshot fields.
  - This restores quickly via "snapshot + replay of subsequent events," and if a snapshot is corrupted, you can rebuild from the event log.

## 5. Applying It to Your Project (Experiment Design)

**Scenario: an incident RCA (Root Cause Analysis) agent**

When an alert fires, the agent works in this order:

1. Call log-search tools 10–30 times.
2. Query metrics.
3. Form hypotheses.
4. Request **on-call engineer approval** right before a side-effecting tool such as "execute rollback." Approval arrives after 40 minutes on average, and up to several hours at worst.

Workers are rescheduled frequently on Kubernetes.

**Experimental arms:**

- **Baseline (A):** State lives only in memory. The process blocks while awaiting approval. On a crash, it re-runs from scratch per alert.
- **Candidate B (AutoGen-style turn-boundary snapshots):**
  - At the end of every agent turn and at approval requests, store a snapshot equivalent to `save_state` (`message_thread`, `current_turn`, `pending_approval_tool_call_id`, `version`) in Postgres.
  - Terminate execution at the approval request and resume when approval arrives.
- **Candidate C (LangGraph-style step checkpoints):**
  - Model the RCA as a graph (`collect_logs` → `hypothesize` → `approval_gate` → `remediate`).
  - Save a checkpoint every superstep with `thread_id = incident_id`. Set `Durability` to `'async'` during collection and `'sync'` right before `remediate`.
- **Hybrid (D):**
  - Keep an append-only event log (ADK/Cline style) as the source of truth. Attach an `idempotency_key` to every tool call and result.
  - Take a snapshot every N steps, and put the routing cursor explicitly in the snapshot.
  - Restore in this order: "load the most recent snapshot → replay events after the snapshot." If the snapshot is corrupted or its `version` doesn't match, rebuild from the start of the event log.
  - Before running a side-effecting tool (`rollback`, `scale`, `kubectl apply`), check the event log for a *completion event* with the same `idempotency_key`. If one exists, don't re-execute; return the recorded result.
  - When long log-search results force context compaction, write only to a Cline-style sidecar projection and leave the original event log untouched.
  - Match the approval response to the original requester via `pending_approval_tool_call_id`, as in ADK's `_session_for_routing`. If matching fails, don't resume; ask the human again.

**Fault injection:**

| Injection point | Method | Validation goal |
|---|---|---|
| Mid log collection (Nth tool call) | `SIGKILL` at a random step | Resume-point accuracy, duplicate LLM call volume |
| During checkpoint/snapshot write | Kill the Pod right after the storage write, before commit | That it never resumes from half-saved state |
| Right after a side-effecting tool runs, before the result is recorded | Kill immediately after a successful tool call | That the idempotency key prevents a duplicate rollback |
| During approval wait | Wait 2–6 hours, with two worker redeployments in between | That the response is routed to the correct tool call |
| Schema change between deployments | Add a state field, then resume from an old-version snapshot | `version`-based migration and fallback behavior |

**Metrics:**

- **Resume success rate:** Share of incidents that finish normally after fault injection without human intervention
- **Duplicate side-effect count:** Number of times an actual request went out to an external system 2+ times with the same `idempotency_key` (target 0)
- **Duplicate token cost:** (total tokens of the fault-injected run − total tokens of the fault-free run) / tokens of the fault-free run
- **Resume latency:** p50/p95 from restart to the first resumed LLM call. Measure snapshot-load time and event-replay time separately.
- **Storage overhead:** Per-step write latency (p95), storage size per incident
- **Routing accuracy:** Share of approval responses matched to the original `pending_approval_tool_call_id`
- **Resource occupancy while awaiting approval:** Number of worker processes and connections held during the wait

**Hypotheses:**

- **H1:** Compared to Baseline (A), B/C/D all cut resource occupancy during approval waits to near zero. This is the effect of the terminate-and-resume pattern.
- **H2:** Duplicate token cost ranks C ≈ D < B < A. B uses turn-boundary snapshots, so a crash mid-turn re-executes that entire turn.
- **H3:** In the "kill right after tool execution" scenario, only D has zero duplicate side effects. B and C persist state, but they don't guarantee *exactly-once* execution against external systems. The hypothesis is that checkpoints preserve internal state consistency only, and idempotency in the outside world requires separate design.
- **H4:** In C, switching to `'sync'` just before `remediate` greatly reduces p95 step latency compared to `'sync'` everywhere, while still guaranteeing a recovery point right before the side effect.
- **H5:** In D, resume latency grows linearly as the snapshot interval N grows. Capping replay length, as LangGraph's `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT` does, can keep p95 resume latency within a bounded range.

## 6. Applicability and Remaining Limits

### 6-1. Edge Cases

- **The "tool ran but its result wasn't recorded" window:** All four repos' checkpoints deal with consistency of the *agent's internal state*. None guarantees atomicity between an external API call and the state save.
  - 🧠 **AI Code Inference:** LangGraph's invariant *"a checkpoint never becomes durable before the writes that produced it"* ([\_loop.py L175-L282](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L175-L282)) preserves the ordering of internal writes and the checkpoint. But it doesn't undo an HTTP request that went out from inside that node. An interrupted node is re-executed, so side-effecting tools must be idempotent.
- **Schema evolution:** AutoGen has a `BaseState.version = '1.0.0'` field ([\_states.py L6-L80](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/state/_states.py#L6-L80)), but no cross-version migration logic was found in the collected code range. Renaming a field or adding a required field can make `model_validate` fail on old snapshots.
- **Missing custom message types:** In AutoGen, calling `load_state` without registering `custom_message_types` leaves `MessageFactory.create` unable to restore messages. This failure surfaces **only at resume time**, not at save time.
- **Confusing fork with resume:** In LangGraph, specifying `checkpoint_id` creates a *branch* that re-executes tasks from that point. If you intended to "continue where it left off," pass only `thread_id` without `checkpoint_id`. 📌 **Developer Evidence:** PR #8548 states explicitly that plain resume and resume addressed by `checkpoint_id` have different seal requirements.
- **The execution environment isn't restored:** As with Cline's `CLOUD_SANDBOX_IDLE_HOURS = 24`, conversation state may survive while the sandbox, filesystem, and temporary credentials expire. Restoring only conversation state leads to a resume that tries to "edit files that no longer exist."
- **Concurrent resume:** If two workers resume the same session at once (e.g., a retransmitted approval webhook), events get appended twice, or a `StaleSessionError` occurs, as in ADK. The resume path also needs a per-session lock or optimistic concurrency control.

### 6-2. Production Checklist

1. **Have you fixed the resume-key scheme?**
   - Map `thread_id`/`session_id` deterministically to a domain key (e.g., `incident_id`).
   - Verify that subgraph and nested-team namespaces (`CONFIG_KEY_CHECKPOINT_NS`, `inner_team_state`) are isolated from each other.
2. **Does every side-effecting tool have an idempotency key and a "check for completion event first" step?**
   - Regardless of checkpoint density, assume an interrupted step will run again.
3. **Does save timing match the risk level?**
   - Use synchronous saves (`Durability='sync'` or an explicit `save_state`) right before side effects.
   - Allow async or deferred saves only in read-only collection phases.
   - If the caller decides save timing, as in AutoGen, enforce saves in a turn-end hook.
4. **Do you have backend conformance tests?**
   - Run the same tests against every storage implementation (`memory://`, `sqlite://`, `postgresql://`, etc.): "never returns another session's events," "one of two concurrent writes fails," and "computes the same active view after restart" (the lesson of ADK PR #1644).
5. **Have you separated the original from projections?**
   - Treat compaction, summaries, and snapshots as derivatives. If a derivative breaks, validate the fallback path that rebuilds from the original with real fault injection (the lesson of Cline PR #10651).

### 6-3. Remaining Limits

- None of the four repos recovers from an interruption **in the middle of an LLM call**. If a crash occurs mid-stream, you pay for that call again.
- Replay-based designs (A/C/D-Delta) get more expensive to resume as history grows. Snapshot-based designs (B) consume more storage. Either way, you need to design **retention and compaction policies** separately.
- When a human responds hours later, the outside world (e.g., the incident itself) may have changed in the meantime. Restoring state exactly is a separate matter from whether **the restored judgment is still valid**. It's safer to add a step right after resume that re-verifies key premises (metrics, deployed version).

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "Isn't saving a checkpoint synchronously at every step the safest option? Why split Durability into modes?"

**Model line of reasoning:**

1. **Start with cost.** Synchronous saving adds a storage round-trip to the critical path on every step. For an agent making dozens of tool calls, the accumulated latency becomes noticeable.
2. **Point out the risk asymmetry.** Re-running a read-only step costs only tokens and time; correctness isn't broken. Without a recovery point just before a side-effecting step, though, you get a *correctness* incident: duplicate execution.
3. **Conclusion:** LangGraph's `'sync' | 'async' | 'exit'` is a dial for trading "recovery-point density" against "write latency." I'd configure it per phase: `async` for collection, `sync` right before side effects.
4. **Reinforce:** Even with synchronous saves, *external side effects* aren't protected. Add that an interrupted node is re-executed, so idempotency keys are required. This is the point that separates senior answers.

### Q2. "If you had to pick one, event sourcing (ADK) or state snapshots (AutoGen)?"

**Model line of reasoning:**

- **Benefits of event sourcing:** Audit logs, rewind, and reconstruction at any point come naturally. The data model stays the same even when you swap backends.
- **Cost of event sourcing:** Resume cost is proportional to history length. A storage-isolation bug becomes context contamination directly (ADK PR #1644). Changing the event schema affects all past events.
- **Benefits of snapshots:** Resume is close to an O(1) load, and the implementation is simple. It's easy to carry routing cursors like `next_speaker_index` explicitly.
- **Cost of snapshots:** Progress between save points is lost. With no history, you can't explain "why did we end up in this state?"
- **Conclusion:** Rather than choosing one, I'd go with **event log for the source of truth, periodic snapshots for performance**. This is the same principle as LangGraph DeltaChannel capping replay length with `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT`. I'd set the snapshot interval by working backward from the p95 resume-latency target.

### Q3. "A human approval arrives three hours later, and the worker has changed twice in between. How do you deliver the response to the right agent?"

**Model line of reasoning:**

1. **Don't rely on process memory.** While waiting, *terminate* execution and leave only the state behind. AutoGen's `HandoffTermination` → resume-with-`HandoffMessage` pattern is an example.
2. **Put the routing key in the state explicitly.** Store the ID of the tool call that triggered the wait and the identifier of the agent that issued it.
3. **Mention ADK's subtle ordering issue.** 📌 According to the `_session_for_routing` docstring, the routing decision (`_find_agent_to_run`) happens *before* the new message is appended to the session. So the FunctionResponse is pre-attached to a session **copy** to make the decision ([runners.py L145-L166](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L145-L166)). 🧠 Because the decision view is separated from persistence, a routing failure leaves the stored session uncontaminated.
4. **Cover the edge cases too.** Webhooks can be delivered twice, so put a session lock or optimistic concurrency control at the resume entry point. Premises may have changed over those three hours, so add a step that re-verifies the situation right after resume.

### Q4. "We introduced context compaction and rollback broke. What's the cause and the fix?"

**Model line of reasoning:**

- **Cause:** The compaction result *replaced* the original history. The original messages at the restore target are already gone. 📌 This is exactly the problem Cline PR #10651 raised.
- **Fix:**
  - Keep the original (`messages.json`) append-only and immutable.
  - Record compaction only as a sidecar projection.
  - Attach the original's prefix hash to the sidecar to validate it.
  - If the hash doesn't match, fall back to the full original.
- **Trade-offs:**
  - Storage grows (you keep both the original and the projection).
  - On a stale fallback, first-turn tokens and latency increase.
  - In multi-writer environments, a sidecar ownership race condition arises. 📌 PR #10651 also handled this problem in a separate commit.
- **Generalization:** This is the same principle as CQRS's "write model (immutable original) / read model (projection)" split.
  - Compaction (Chapter 05) and resume (Chapter 07) shouldn't be designed as independent features, but as **two consumers sharing the same original**.
  - LangGraph PR #8548's fork-seal problem teaches the same lesson: when introducing a derived or incremental representation, decide **what to seal at the boundary (branch, compaction point)** at the same time.
