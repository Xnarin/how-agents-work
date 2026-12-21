---
chapter: "09"
chapter_title: "Human in the Loop"
problem_id: "09-02"
title: "Pause Mid-Execution for Human Feedback, Amend State, and Resume Cleanly"
repos: [cline, crewai, langgraph, autogen]
tags: [interrupt-resume, checkpoint, human-feedback, idempotency, state-serialization, tool-approval]
---

# Chapter 09. Human in the Loop — Problem 02. Pause Mid-Execution for Human Feedback, Amend State, and Resume Cleanly

> **Core question:** At what moment do you ask for human intervention?

## 1. Problem Statement

If Problem 01 was a Y/N gate ("May this tool run?"), Problem 02 is the next step. The human doesn't just approve; they **edit the execution plan itself**. In production, this commonly happens in the following situations.

- **Editing tool arguments:** The agent proposes `kubectl rollout restart deploy/api -n prod`. The operator says "Not prod, try `-n staging` first," changes only the argument, and approves.
- **Giving an alternative instruction:** For an email-sending tool call, the human redirects: "Don't send it, just save a draft."
- **Resuming after a long wait:** An approval request sits for hours. Meanwhile the process restarts or the web session drops, and the run may be resumed from a different client.
- **Mid-run intervention in multi-agent systems:** In a group chat, one agent hands off to a human. After the human replies, the conversation must continue in the original speaking order.

Left unaddressed, these situations cause the following failures.

1. **Duplicate side effects:** On resume, the interrupted node or turn reruns from the start, and a payment, deployment, or email that was already approved and executed runs a second time.
2. **Retrying rejected calls:** If the planner re-plans from only "the request and earlier turns," it proposes the exact call the human just rejected. The human receives the same approval request over and over, which ends in mindless approval.
3. **State inconsistency:** If the message thread is restored but the routing cursor (next speaker, turn counter) is reset, the wrong agent speaks after resume, or `max_turns` resets.
4. **Schema drift:** If serialized state is deserialized by newly deployed code and validation fails, resuming becomes impossible.

The core difficulty is to preserve three things simultaneously — **the exact state at the pause point**, **what the human changed**, and **what has happened since the pause** — and feed them back into the loop.

## 2. Dissecting How Each Open-Source Project Solves It

### Approach A. LangGraph — Pause the graph state itself with an INTERRUPT channel + checkpointer, then amend and resume

- **Flow:**
  `compile(interrupt_before=[...])` or an in-node `interrupt(value)` → `should_interrupt()` check in `PregelLoop.tick()` → `GraphInterrupt` exception → the checkpointer saves a checkpoint that includes the `__interrupt__` channel write → the human supplies `graph.update_state(config, values)` or `Command(resume=value)` → `graph.invoke(None, config)` with the same `thread_id` → `CONFIG_KEY_RESUMING=True` resumes after the pause point → `GraphResumeEvent` callback

- **Key implementation details:**
  - Interrupt and resume are not separate mechanisms; they are expressed as **special channel constants**: `INTERRUPT = '__interrupt__'` and `RESUME = '__resume__'`. They are therefore persisted through the same checkpoint path as ordinary state channels.
  - The loop uses the config keys `CONFIG_KEY_RESUMING`, `CONFIG_KEY_STRICT_RESUME`, and `CONFIG_KEY_RESUME_MAP` to determine "is this a resumed run?", "should resume values be validated strictly?", and "how are resume values mapped across multiple interrupts?"
  - There are two interrupt gates. One is the static, compile-time gate `interrupt_before` / `interrupt_after: All | Sequence[str]`. The other is the dynamic `interrupt()` that a node calls conditionally.
  - Human "state edits" enter via two paths: overwrite channel values directly with `update_state()` (e.g., fix a tool-argument field), or specify the resume value and the next route together with `Command(resume=..., goto=...)`.

- **Implementation code:**
  - [types.py (L11-L15)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/serde/types.py#L11-L15): definition of the `INTERRUPT` and `RESUME` channel constants
  - [_loop.py (L41-L65)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L41-L65): imports of `CONFIG_KEY_RESUMING`, `CONFIG_KEY_STRICT_RESUME`, `CONFIG_KEY_RESUME_MAP`
  - [main.py (L86-L92)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/main.py#L86-L92): the Pregel engine's wiring of `INTERRUPT` and `CONFIG_KEY_CHECKPOINT_ID`

- **Pros:**
  - State is a **structured channel value**, so a human can edit "just the argument" precisely, with no LLM interpreting natural-language feedback.
  - Because the checkpointer is integrated, a run can be resumed even after a process restart.
  - `Command` handles resume and route switching in one step.
- **Cons:**
  - On resume, **the interrupted node reruns from the beginning**. Any side effect (external API call) placed before the `interrupt()` call is repeated.
  - Partial-completion state in the middle of a node is not saved.
- **Best suited for:** Workflows modeled as an explicit graph, where the thing a human edits is defined as a specific field in the state schema — e.g., `pending_tool_call.args` while awaiting approval.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - No explicit mention in the collected PR/Issue data.
    - Code-side evidence comes in two parts. First, the docstring of the `Durability` type in `types.py` (L100-106) spells out when each mode (`'sync'`/`'async'`/`'exit'`) persists. Second, `_loop.py` L193-194 declares `interrupt_after` and `interrupt_before` as class-level fields of `PregelLoop`.
  - 🧠 **AI Code Inference:**
    - INTERRUPT appears to be split out as a dedicated channel constant so interrupt state can ride on the **same checkpoint mechanism** as ordinary channel values. That removes the need for a separate "pause"-specific persistence path.
    - `interrupt_before/after` are static compile-time gates, so they carry no runtime decision cost. In exchange, conditional pauses such as "pause only when the amount exceeds 1M KRW" can be expressed only with an in-node `interrupt()`.
    - The existence of `CONFIG_KEY_STRICT_RESUME` suggests an optional strict mode was needed to detect mismatches between a resume value and its interrupt point (a wrong resume). Without it, there is a risk of failing to notice that a stale interrupt value is being consumed.

### Approach B. CrewAI — Inject "what happened since the request" into the resumed turn as a quoted block, and learn lessons from feedback

- **Flow:**
  `run_before_tool_call_hooks` before a tool call → (`HookAborted` means a deliberate stop) → pause awaiting approval, recording the approve/reject reply as conversation messages (`_approval_run_of`, `_answered_call_messages`) → on resume, `_since_request_block` wraps the messages since the request in a `<since_the_request>` fence and hands them to the planner and steps → the planner does not repeat calls that were approved and performed, and does not execute rejected calls → (Flow level) `@human_feedback` → `MethodExecutionPausedEvent`/`FlowPausedEvent` → resume → if `learn=True`, `_distill_and_store_lessons`

- **Key implementation details:**
  - `_PLANNING_HISTORY_MESSAGES = 20`: at most 20 messages since the request are fetched.
  - `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`: a long message is truncated to 2000 characters by `_both_ends`, which **keeps both the head and the tail**. In a tool-call message the arguments come first and the approval result comes last; truncating only the tail end would lose "was it approved?"
  - `_passthrough_exceptions = (ToolExecutionFailedError, HookAborted)`: a human stop is not a transient error, so the `max_retry_limit` retry loop must not swallow these exceptions. Without this, the retry loop could retry the same call even after the human rejected it.
  - `_withheld_tool_call_ids`: excludes tools with `keep_across_turns=False`, and reads of their result artifacts, from the next turn's conversation history. It separates what stays in context after resume from what is dropped.
  - Since PR #8142, in-run feedback and resume feedback share a single `_store_feedback_lessons`. If strict distillation fails, the review is returned to pending and the recorded reply is undone.

- **Implementation code:**
  - [agent_executor.py (L290-L320)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L290-L320): `_since_request_block`, which passes performed, approved, and rejected calls to the resumed turn as data
  - [core.py (L176-L181)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agent/core.py#L176-L181): `_passthrough_exceptions`, separating deliberate stops from the retry loop
  - [core.py (L242-L270)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agent/core.py#L242-L270): `_withheld_tool_call_ids`, excluding tool calls that should not persist across turns
  - [flow/runtime/__init__.py (L87-L121)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/flow/runtime/__init__.py#L87-L121): flow pause and lesson-distillation functions such as `HumanFeedbackPending` and `_distill_and_store_lessons`

- **Pros:**
  - It explicitly re-injects "what happened since the pause," targeting both **re-execution of approved calls and retries of rejected calls**.
  - Because approval state lives in messages, it survives checkpoint and process boundaries.
  - Human feedback is not a one-off fix; it accumulates as memory lessons, so the same question can be asked less often next time.
- **Cons:**
  - Duplicate prevention **depends on the LLM following the quoted-block instruction**. It is not a deterministic block.
  - The 20-message / 2000-character truncation can cut off approval context.
  - Lesson storage is at-least-once, so duplicate lessons can occur.
- **Best suited for:** Conversational agents that collect human approval asynchronously, such as email review, and resume hours later. It is an especially good fit when human feedback arrives as natural language (alternative instructions).

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - agent_executor.py L293-298 comment: a resumed turn starts from the approval outcome, because *"a plan made from the request and the earlier turns alone does the request again: the same call, approved or not"*.
    - agent_executor.py L298-299 comment: *"A long message keeps both ends: the answer to a call comes after its arguments"*.
    - core.py L176-177 comment: *"Deliberate stops, not transient errors: never swallowed into the max_retry_limit loop"*.
    - [PR #8142](https://github.com/crewAIInc/crewAI/pull/8142): *"A strict distillation failure on resume keeps the review pending and undoes the recorded reply, so a retry records it once"*.
  - 🧠 **AI Code Inference:**
    - Representing approval state as **conversation messages** rather than internal executor flags looks like a choice to unify the serialization target into one thing (the message log). The cost is that the "already executed" judgment is left to LLM interpretation.
    - `_both_ends` truncation is a heuristic that **knows where the signal needed for the judgment (arguments + result) sits**, within a token budget.
    - Linking pause/resume to learning (lessons) seems aimed at an improvement loop that reduces HITL frequency itself over the long term.

### Approach C. AutoGen — A "terminate-and-resume" pattern that serializes the message thread and routing cursor as version-tagged Pydantic state

- **Flow:**
  Team run ends via `HandoffTermination` or similar → `save_state()`: `SwarmManagerState(message_thread=[msg.dump()], current_turn, current_speaker).model_dump()` → store externally (JSON) → receive human reply → `load_state()`: `XxxManagerState.model_validate(state)` → restore message objects with `message_factory.create(message)` → (Selector) re-inject into the model context via `_add_messages_to_context` → continue with `run(task=HandoffMessage(...))` or `run(task=None)` → Swarm validates the resume input with `validate_group_state`

- **Key implementation details:**
  - All state inherits from `BaseState`, which carries `type` and `version` fields; `BaseState.version = '1.0.0'`.
  - Each manager additionally stores its own **routing cursor**.
    - RoundRobin: `next_speaker_index`
    - Selector: `previous_speaker`
    - Swarm: `current_speaker`
    - MagenticOne: `task/facts/plan/n_rounds/n_stalls` — it even stores the ledger and the stall counters.
  - Nested structures are saved recursively. Participant buffers go in `ChatAgentContainerState.message_buffer`, and nested teams in `SocietyOfMindAgentState.inner_team_state`.
  - The human's "edit" enters not as a blocking input during execution but as a **resume input message**. In Swarm, for example, the human must supply a `HandoffMessage` with a valid target as the new task.

- **Implementation code:**
  - [_states.py (L6-L80)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/state/_states.py#L6-L80): the `BaseState` hierarchy for teams, managers, agents, and containers
  - [_swarm_group_chat.py (L100-L112)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L100-L112): serialization/restoration of the thread and `current_speaker`
  - [_selector_group_chat.py (L116-L131)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L116-L131): rebuilding the model context on restore
  - [_round_robin_group_chat.py (L58-L70)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_round_robin_group_chat.py#L58-L70): preserving the `next_speaker_index` cursor
  - [_magentic_one_orchestrator.py (L225-L245)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L225-L245): persisting the ledger and stall counters

- **Pros:**
  - After resume, **speaking order and turn counters carry on unchanged** — especially important in multi-agent systems.
  - The storage format (dict) is separated from runtime classes, and `type/version` prepares for schema evolution.
  - Because execution fully terminates, no process or memory resources are held during a long wait.
- **Cons:**
  - It is a **turn-boundary snapshot**. There is no fine-grained checkpoint during an LLM call or a tool execution.
  - Custom message types must be registered in `custom_message_types` ahead of time to be restored.
  - A `version` field exists, but no migration logic is visible.
  - The code in scope contains no API for rewinding to a specific point in time.
  - A team interrupted by cancellation may save an inconsistent state.
- **Best suited for:** Conversations that persist across web sessions, HITL flows where a specific agent in a multi-agent team hands off to a human, and cases where the human response takes hours to days.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - `_states.py` L7 docstring: *"Base class for all saveable state"*.
    - `_base_group_chat.py` L59-61 docstring: *"handles high-level features like running, pausing, resuming, and resetting the team."*
    - `_base_group_chat.py` L291 example comment: *"Run the team again without a task to continue the previous task."*
    - `_swarm_group_chat.py` L66-69: guidance that, when resuming from a HandoffTermination, you should pass a HandoffMessage with a valid target as the new task.
    - [PR #4005](https://github.com/microsoft/autogen/pull/4005): in the .NET runtime, names *"AgentState: persistent state for agents"* as a standalone service.
  - 🧠 **AI Code Inference:**
    - Storing messages as `dump()` dicts and restoring types through `MessageFactory` looks intended to decouple the storage format from runtime classes.
    - Having each manager inherit `BaseGroupChatManagerState` and add only a minimal cursor looks intended to lower the state-design cost of adding a new team type.
    - Solving HITL as "terminate → preserve state → re-enter the human reply as a message," rather than "block and wait during execution," looks like a choice that stems from a pub/sub runtime's desire not to hold the event loop.

### Approach D. Cline — Feed the rejection back to the model as a tool-result string, and tune intervention frequency through policy

- **Flow:**
  Before a tool call, `resolveToolPolicy(toolName, policies, dependencies)` → merge the wildcard (`'*'`) policy with per-tool policies; if a dependency tool is disabled, the parent tool is disabled too → if `autoApprove=true`, execute immediately; otherwise call the `requestToolApproval` callback → if the user rejects, append `TOOL_REJECTION_SUFFIX` to the tool result and return it to the model → the model decides its next action based on that context. Cloud sessions are routed through `SdkCloudSessionCoordinator.requestToolApproval` and are auto-approved.

- **Key implementation details:**
  - The feedback path is the **tool-result channel**. Instead of modifying a state graph, it injects the observation "rejected" into the loop and lets the model choose an alternative action on its own. This is the thinnest possible implementation of Problem 02's "state edit." The input data contains no evidence of a feature for directly editing tool arguments.
  - `QUEUE_COMMAND_TIMEOUT_MS = 30_000`: the cloud command timeout.
  - Cloud sessions run in Act mode with auto-approval, eliminating human intervention entirely in the remote sandbox.

- **Implementation code:**
  - [agent-runtime.ts (L216-L234)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L216-L234): `resolveToolPolicy`, merging wildcard and per-tool policies and propagating dependency disablement
  - [sdk-cloud-session-coordinator.ts (L179-L179)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-cloud-session-coordinator.ts#L179-L179): the cloud session's `requestToolApproval` callback

- **Pros:**
  - Simple to implement and does not change the loop structure. A rejection is just another observation.
  - Policy merging allows fine-grained selection of "which tools to ask a human about."
- **Cons:**
  - Even if a human fixes an argument or gives an alternative instruction, applying it **depends entirely on the model's next generation**.
  - Because it is a wait-while-running structure, long waits or resuming after a process restart are left to separate mechanisms (cloud sessions, handoff).
  - Cloud auto-approval may run destructive tools without confirmation.
- **Best suited for:** Short-wait HITL, such as an interactive coding agent where the human sits at the IDE and responds immediately.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - [PR #13799](https://github.com/cline/cline/pull/13799) body: *"Cloud tasks use the existing conversation, History, and notification UI. They run in Act mode with automatic tool approval and never fall back to Local."*
    - `sdk-cloud-session-coordinator.ts` L1-14 comment: *"Cloud sessions run in a hosted sandbox and keep going after the user moves on"*.
    - No explicit mention in the collected PR/Issue data of direct evidence for resuming after a tool-argument edit.
  - 🧠 **AI Code Inference:**
    - Putting `TOOL_REJECTION_SUFFIX` into the tool result is a design that lets the model perceive the rejection as context and take an alternative action.
    - `isToolAutoApproved` (imported at SdkController.ts L108) is presumed to be an optimization that pre-evaluates policy on the VSCode side to cut unnecessary gRPC round trips.
    - Choosing auto-approval for cloud sessions that "keep going after the user leaves" reads as **avoiding** the long-wait resume problem rather than solving it.

## 3. Tracing the Issue · PR Decision-Making

```mermaid
flowchart LR
  A["CrewAI: resumed turn re-plans the same call"] --> B["Code comment: planning from only the request and earlier turns re-runs the call regardless of approval"]
  B --> C["_since_request_block introduced: 20 messages, 2000 chars with both ends kept"]
  C --> D["PR #8142: resume feedback also stores lessons, preserves types"]
  D --> E["Remaining limit: at-least-once lesson storage"]
  F["Cline: interactive approval impossible in remote sandbox"] --> G["PR #13799: Act mode + auto-approval"]
  G --> H["Local-cloud handoff split out into PR #14418"]
  H --> I["Remaining limit: 60s grace period, archiving timing"]
  J["AutoGen: .NET runtime roles unclear"] --> K["PR #4005: AgentState split into a persistence service"]
  K --> L["Remaining limit: Management, Scheduling roadmap"]
```

**① CrewAI [PR #8142](https://github.com/crewAIInc/crewAI/pull/8142) — "fix(flow): learn from resumed human feedback and keep the reviewed output's type"**
- 📌 **Developer Evidence:**
  - Three problems were raised.
    - Feedback delivered via resume left no lessons.
    - Pre-review turned Pydantic/dict output into a repr string.
    - LiteLLM's JSON-string structured output was silently ignored.
  - The decisions were as follows.
    - In-run and resume share a single `_store_feedback_lessons`.
    - Pydantic output keeps its type via `response_model=type(output)`.
    - Reflecting a review comment, models with secrets, `exclude=True` fields, or private attributes changed from their defaults are shown unmodified.
    - If strict distillation fails, the review stays pending and the recorded reply is reverted.
  - The remaining limit is that lessons are stored before the review is durably completed, which makes delivery at-least-once.
- 🧠 **AI Code Inference:**
  - The essence of this PR is removing **"the asymmetry created because the resume path ran different code from the in-run path."** Resume paths are less tested, so asymmetry bugs like this occur often.
  - "Keep pending + revert the reply" treats resume handling almost like a transaction. On failure it rolls back the consumption of the human reply so that a retry records it exactly once.
  - The type-preservation issue is directly relevant to Problem 02. If a human-edited output degrades into a string, the next step breaks because it expected structured data.

**② CrewAI [PR #5896](https://github.com/crewAIInc/crewAI/pull/5896) — "Lorenze/feat/conversational flows"**
- 📌 **Developer Evidence:**
  - There was no way to treat a multi-turn conversation as a single session.
  - So each user input is handled as a new kickoff with the same `session_id`. It provides `ChatState`/`ConversationalConfig` and an LLM router (`converse`/`end`), and leaves one trace per session via `finalize_session_traces`.
  - The remaining limits are that it is still experimental, and that errors in trace defer/finalize for nested flows risk losing or duplicating traces.
- 🧠 **AI Code Inference:** "A new kickoff per human input" belongs to the same family as AutoGen's terminate-and-resume pattern: it doesn't hold the execution open; it stitches state together via the session ID.

**③ Cline [PR #13799](https://github.com/cline/cline/pull/13799) — "feat(vscode): Cline Cloud sessions"**
- 📌 **Developer Evidence:**
  - Interactive approval like the local flow was not possible in a remote sandbox.
  - So the cloud runs in Act mode + auto-approval and hides local-only edit/reset controls. The local-cloud handoff was split out into a separate PR #14418.
  - There are two remaining limits. Because of the 60-second grace period, a fast resume from another client may be hidden. Transcript archiving depends on whether the viewer disconnects before the sandbox shuts down.
- 🧠 **AI Code Inference:** A case where the cost of implementing "pause mid-run → human edit → resume" in a remote environment was too high, so the decision was to **remove HITL**. It shows the difficulty of Problem 02 by counterexample.

**④ AutoGen [PR #4005](https://github.com/microsoft/autogen/pull/4005) — "Refactoring the services and implementing an in-memory runtime for .NET"**
- 📌 **Developer Evidence:** While reorganizing service roles into Worker/Gateway/Registry/AgentState, it named *"AgentState: persistent state for agents"* as an independent service. Management/Scheduling/Discovery were left on the roadmap.
- 🧠 **AI Code Inference:** The decision to split state persistence out as a first-class runtime service is consistent with extending the Python-side `save_state/load_state` pattern to a distributed environment.

**LangGraph — no PR data collected.** Judging by code structure, `RESUME`, `CONFIG_KEY_STRICT_RESUME`, and `CONFIG_KEY_RESUME_MAP` exist separately. This suggests an evolution from "single-interrupt resume" to "multi-interrupt mapped resume" and "strict validation." Suggested search keywords for further research:
- `interrupt resume map multiple interrupts`
- `strict resume mismatch`
- `node re-execution side effects interrupt`
- `update_state as_node`
- `Command goto resume`

## 4. Technical Comparison and Selection Criteria

| Criterion | LangGraph | CrewAI | AutoGen | Cline |
|---|---|---|---|---|
| Core mechanism | `__interrupt__` channel + checkpointer, `update_state`/`Command(resume)` | Record approval results as messages + `_since_request_block` re-injection + lesson learning | `BaseState` (type/version) serialization + routing-cursor preservation, terminate-and-resume | Feed `TOOL_REJECTION_SUFFIX` back as a tool result + `resolveToolPolicy` |
| How human edits are expressed | Overwriting structured channel values / resume value | Natural-language reply + approve/reject messages | New task message (`HandoffMessage`) | Rejection observation string |
| Decision criterion / trigger | `interrupt_before/after` (static), `interrupt()` (dynamic) | `run_before_tool_call_hooks`, `HookAborted`, `@human_feedback` | `TerminationCondition` such as `HandoffTermination` | `policy.autoApprove == false` |
| When it is handled | Checkpoint at superstep boundary; interrupted node reruns on resume | Context injected at the planning step of the resumed turn | Turn-boundary snapshot → next `run()` | Synchronous wait right before the tool call |
| Can the original be re-referenced? | Yes (checkpoint history) | Partially (last 20 messages, 2000 chars with both ends) | Yes (full `message_thread` dump) | Within the conversation history |
| Extra LLM call cost | None (structural resume) | More quoted-block tokens + lesson-distillation call | None (Selector pays context re-injection tokens) | One re-planning turn after rejection |
| Duplicate-execution prevention | Structural, but side effects inside a node are re-executed | Depends on LLM instruction (non-deterministic) | Turn-boundary, so side effects inside a turn are out of scope | Depends on model judgment |
| Expected risk / failure mode | Repeated pre-`interrupt()` side effects; wrong resume value consumed when strict is unset | Approval context lost to truncation → re-execution; duplicate lessons | `model_validate` fails on schema change; inconsistent state saved on cancellation | Destructive execution if auto-approve is misconfigured; gRPC latency timeouts |

**Architecture selection guide (If-Then):**

- **If** what a human edits is a **field definable by schema**, like "tool arguments" or "next route," and you must resume even after a process restart, **→ LangGraph-style channels + checkpoints.** But don't place side effects before `interrupt()`; split side-effect nodes out.
- **If** human feedback is a **natural-language alternative instruction** and the LLM must re-plan on resume, **→ CrewAI-style injection of "what happened since the request."** Don't leave duplicate prevention to the LLM alone; add a deterministic guard.
- **If** it's a **multi-agent team** and human responses take hours or more, **→ AutoGen-style terminate-and-resume.** Always save the routing cursor along with the thread.
- **If** it's short IDE-style waiting with an immediately responding human and you must minimize implementation cost, **→ Cline-style rejection-observation feedback.** You will hit its limits the moment long waits appear.
- **Hybrid:** In production, the following combination is usually the right answer.
  1. Keep the approval-pending `pending_call` inside LangGraph-style **structured state**.
  2. On resume, put a CrewAI-style **since-request summary** into the planner prompt.
  3. In the execution layer, use a **call_id-based idempotency key** to block re-execution of the same call deterministically.
  4. For multi-agent systems, add AutoGen-style **cursor preservation**.

## 5. Applying It to My Project (Experiment Design)

**Domain scenario: a Kubernetes incident-response (RCA) agent**

The agent performs log and metric queries (read-only, auto-approved) and `rollout restart`/`scale`/`rollback` (writes, requiring human approval). Operators approve through Slack, and responses take anywhere from a few seconds to several hours. There are three types of operator response.
- (a) Approve
- (b) Approve with edited arguments (`namespace=prod → staging`, `replicas=10 → 4`)
- (c) Reject + alternative instruction ("Don't restart; first check for OOM with `kubectl describe pod`")

**Experimental arms:**

- **Baseline (A) — Cline-style in-memory synchronous wait + rejection observation:** The loop blocks at the approval prompt. Edits or alternatives are attached in natural language to the tool result and passed to the model. If the process restarts, the work is lost.
- **Candidate B — LangGraph-style structured interrupt:**
  - Keep `pending_tool_call: {call_id, name, args}` as a state channel.
  - Put `interrupt_before` ahead of the write-tool node.
  - Overwrite `args` with the operator's response via `update_state`, or switch routes with `Command(goto="investigate", resume=instruction)`.
  - Use Postgres for the checkpointer.
- **Candidate C — CrewAI-style since-request injection:**
  - Record approvals, rejections, and edits as conversation messages.
  - Insert a `<since_the_request>` block into the planner prompt of the resumed turn: the latest 20 messages, 2000 characters per message, both ends kept.
  - Store confirmed feedback as lessons (e.g., "run in staging before restarting prod").
- **Hybrid (D):**
  - Add C's since-request summary to B's structured `pending_tool_call`.
  - Put a `call_id` idempotency table (`executed_calls`) in the execution layer. A call with the same `call_id`, or the same `(name, args_hash)`, that is already executed or rejected is blocked by the executor regardless of LLM judgment.
  - Run side-effecting tools only in a separate node after `interrupt()`.

**Metrics:**
- Duplicate side-effect execution rate: the fraction of runs where the same write call executed two or more times. This is the most important metric.
- Rejected-call re-proposal rate: the fraction of rejected `(name, args)` that come back as an approval request after resume.
- Argument-edit fidelity: the fraction where the operator-edited arguments exactly match the arguments actually executed.
- Resume success rate after restart: the fraction that resume correctly after the worker is force-killed and restarted during an approval wait. State loss, deserialization failure, and starting at the wrong node all count as failures.
- Approval request repetitions (Approval Fatigue): the number of approval requests an operator receives per incident, and how many times the same request was repeated.
- Resume latency (p50/p95): the time from receiving the operator's response to the next tool execution.
- Extra tokens on the resumed turn: tokens spent on since-request block injection and lesson distillation.
- Schema drift tolerance: add one field to the state schema and deploy, then measure the resume success rate of checkpoints saved before the deployment.

**Procedure (with fault injection):**
1. Build 50 real incident timelines into replayable scenarios. Mix operator response types (a)/(b)/(c) at one-third each.
2. Randomly inject the following faults into each scenario.
   - Worker SIGKILL during the approval wait
   - Worker SIGKILL right after approval but before the execution-complete record is written. This is the point that best exposes duplicate execution.
   - Operator response delays (1 minute, 1 hour, 8 hours)
   - A deployment during the wait that changes the state schema
3. Replace write tools with a mock API that logs calls instead of touching a real cluster. Count executions from the mock API's logs. Do not trust the agent's own records.

**Hypotheses:**
- **H1 (duplicate execution):** Under "SIGKILL right after approval," A and C have a duplicate side-effect rate above zero. B produces duplicates only when the side effect sits before `interrupt()` within the node. D converges to 0% thanks to the idempotency table. If this hypothesis fails, first suspect the timing of idempotency-key creation (recorded before execution or after).
- **H2 (argument-edit fidelity):** For response type (b), B and D reach roughly 100% accuracy thanks to structural `update_state`. A and C are less accurate because the LLM must re-interpret natural-language edits. We expect errors especially on numeric arguments such as `replicas`.
- **H3 (rejected re-proposal):** For response type (c), C and D have a lower rejected-call re-proposal rate than A thanks to the since-request block. In long incidents that cross the truncation boundary (more than 20 messages), C's re-proposal rate rises again. D does not suffer this thanks to the `(name, args_hash)` block.
- **H4 (long wait):** Under 8-hour delay + restart, A's resume success rate is near 0%, while B and D stay above 95% thanks to the checkpointer.
- **H5 (cost):** D's resumed-turn tokens exceed B's. Even so, because rejected re-proposals drop, the total number of LLM calls per incident is less than or equal to B's.

## 6. Applicability Conditions and Remaining Limits

**Applicability conditions:**
- Structural resume (B, D) is effective **when the thing a human edits can be defined in the state schema in advance**. If an operator changes the whole plan ("approach this differently this time"), you ultimately still need the C-style natural-language re-planning path.
- An idempotency guard is complete only **when the external system accepts an idempotency key, or when you can query the execution result to confirm "already applied."** For example, `rollout restart` doesn't change meaning much if rerun, but for payments or email, if you can't pass an idempotency key to the external API, you can't fully close the "crash right after execution, right before recording" window.

**Edge cases:**
- **Node re-execution trap (LangGraph):** On resume, the interrupted node reruns from the start. An external call placed before `interrupt()` in the same node (e.g., creating a ticket) is therefore repeated on every resume. 🧠 **AI Code Inference:** Given that `CONFIG_KEY_RESUME_MAP` exists separately, when a node has several `interrupt()` calls, resume values are matched by order or key. Code whose interrupt-call order changes through conditionals therefore risks receiving the answer to a different question.
- **Approval-context truncation (CrewAI):** 📌 **Developer Evidence:** Messages since the request are limited to 20, 2000 characters each, and long messages keep both ends "because the answer comes after the arguments" (agent_executor.py L298-299 comment). 🧠 **AI Code Inference:** The message-count limit is independent of both-ends preservation. If more than 20 messages follow the approval, the approval message itself can drop out of the block.
- **Saving during cancellation (AutoGen):** Because it is a turn-boundary snapshot, `save_state()` on a team interrupted by cancellation can save a state where the message thread and cursor don't match. A `version` field exists but no migration logic is visible, so handling `model_validate` failures after a schema-changing deployment is left to the user.
- **Policy misconfiguration (Cline):** 📌 **Developer Evidence:** Cloud sessions run with *"automatic tool approval"* ([PR #13799](https://github.com/cline/cline/pull/13799)). If the wildcard `'*'` `autoApprove` is merged incorrectly, a destructive tool that required approval locally runs remotely without confirmation.
- **Concurrent-resume race:** Two operators respond at the same time to the same `thread_id`/`session_id`. 📌 **Developer Evidence:** PR #13799 explicitly lists as a limit that Cline's 60-second grace period can hide "a fast resume from another client." 🧠 **AI Code Inference:** Checkpoint-based resume also suffers last-write-wins problems without optimistic concurrency control (comparing checkpoint IDs).

**Production checklist:**
1. **Side-effect isolation:** Run tools with external side effects only in a separate node or turn after the approval gate, and keep only read-only operations before `interrupt()`.
2. **Deterministic idempotency guard:** Record `call_id` (or `(name, args_hash)`) as `pending` **right before** execution and flip it to `executed` afterward. On resume, don't immediately rerun calls left as `pending`; query the external system's state to decide. Record rejected calls as `rejected` so the executor blocks them even if the LLM proposes them again.
3. **State-schema versioning:** Put a `version` on all persisted state, and for each deployment provide a "previous version → current version" migration function plus regression tests (resuming old-version checkpoints). Always add fields together with defaults.
4. **Resume-path symmetry tests:** As CrewAI PR #8142 shows, the resume path easily ends up running different code from the in-run path. Put a test in CI that feeds the same feedback through both in-run and resume and verifies that the resulting state (output type, lessons, cursor) is identical.
5. **Approval expiry and audit logs:** Give approval requests a TTL. A stale approval may be applied to an environment that has changed in the meantime (e.g., someone else already rolled back). Require re-validation for expired approvals, and keep an audit-log diff of who changed which arguments and how.

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. "LangGraph reruns the interrupted node from the start on resume. Why might it have chosen a design that doesn't save mid-node state? And how would you prevent the duplicate side effects that result?"**

- **Model line of reasoning:**
  1. **Recognize the trade-off:** Serializing mid-node Python execution state (stack, local variables, open connections) would need a heavyweight mechanism like coroutine snapshots, and portability and debuggability would drop sharply. If you save only channel values at the superstep boundary, a checkpoint is plain data, so a human can even fix it directly with `update_state`. In short, it gave up "precise resume" to gain "editable state."
  2. **The contract that follows:** Nodes must be safe to re-execute (re-entrant). The responsibility for upholding this contract lies with the user, not the framework.
  3. **Mitigation:** (a) Separate side-effect nodes from interrupt nodes; (b) attach idempotency keys to side-effecting calls; (c) if the external API doesn't support idempotency keys, get close to at-most-once with "record pending before execution → query external state on resume."
  4. **Acknowledge the limit:** The "executed, crashed before recording" window cannot be made exactly-once without the external system's cooperation. Admitting this and preparing compensating transactions (rollback tools) is the senior-level answer.

**Q2. "CrewAI handles 'calls already approved and executed' through conversation messages and prompt instructions rather than a deterministic flag. How would you defend this design, and how would you criticize it?"**

- **Model line of reasoning:**
  1. **Defense:** The single source of truth for state is one message log, which simplifies serialization, checkpointing, and process-boundary issues. When human feedback is a natural-language alternative like "don't send it, just save a draft," the LLM has to re-plan anyway, so keeping the basis for judgment in the same context is consistent. 📌 As the comment states, this mechanism targets a real failure: "a plan made from the request and earlier turns alone repeats the same call."
  2. **Critique:** Prompt compliance is probabilistic. Beyond the 20-message / 2000-character truncation boundary, the evidence itself disappears. For irreversible operations like payments or deployments, "it usually doesn't repeat" is not a sufficient guarantee.
  3. **Conclusion (hybrid):** Split the layers — leave judgment (what to do) to the LLM context, and blocking (not doing the same thing again) to a deterministic guard in the execution layer. That way the executor blocks the call even if the LLM disobeys the instruction, and the LLM receives "why it was blocked" as an observation to fold into its next plan.

**Q3. "After resuming a multi-agent group chat following human feedback, the wrong agent spoke. What do you suspect, and how would you change the state design?"**

- **Model line of reasoning:**
  1. **Hypotheses:** Most likely, only the message thread was restored and the **routing cursor** (RoundRobin's `next_speaker_index`, Selector's `previous_speaker`, Swarm's `current_speaker`) was not. Next suspects: a bad resume input (e.g., in Swarm, a `HandoffMessage` with an invalid target), and a save during cancellation that left the thread and cursor out of sync.
  2. **Design principle:** "Conversation content" and "control-flow state" are separate. This is why AutoGen stores a minimal cursor separately per manager, and why MagenticOne even stores `n_rounds`/`n_stalls`. If you drop the cursor, the turn counter resets and safeguards like `max_turns` are neutralized.
  3. **Improvements:** (a) Save cursor and counters together with the thread **atomically**. (b) Validate invariants right after `load_state` (does the participant the cursor points to exist? does the turn count match the thread length?). (c) On cancellation, refuse to save, or roll back to the last consistent turn boundary and then save.

**Q4. "Cline replaced HITL entirely with auto-approval in cloud sessions. If you were the reviewer, would you approve it?"**

- **Model line of reasoning:**
  1. **Understand the context:** 📌 According to PR #13799 and the code comment, a cloud session is a remote sandbox that "keeps going after the user moves on." Implementing a synchronous approval wait during execution remotely requires handling long waits, multi-client resume, and disconnects. Given that cost, removing HITL is a reasonable scope reduction.
  2. **Conditions for approval:** I would verify that the sandbox is actually isolated (it cannot reach external credentials or the production network). If isolation is guaranteed, the blast radius of auto-approval is confined to the sandbox, so I'd approve. If isolation isn't guaranteed, I wouldn't.
  3. **Follow-up requirements:** (a) At the `resolveToolPolicy` level, add a deny policy that disables the list of destructive tools in the cloud as well. (b) In the long term, build a B/C-style "terminate → save state → resume on human reply" path instead of a synchronous wait. (c) Replace timing-dependent limits like the 60-second grace period with explicit session ownership (a lease).
  4. **Key message:** HITL is not "something you put everywhere." It's **choosing where to put it by weighing blast radius against waiting cost.** Failing to verify the premise of the decision (isolation) is riskier than auto-approval itself.
