---
chapter: "08"
chapter_title: "Multi-Agent"
problem_id: "08-01"
title: "What Context to Pass, and How Much, When Control Is Handed Off Between Agents"
repos: [autogen, adk-python, crewai, openai-agents-python]
tags: [handoff, context-filtering, multi-agent, isolation-scope, delegation, prompt-injection]
---

# Chapter 08. Multi-Agent — Problem 01. What Context to Pass, and How Much, When Control Is Handed Off Between Agents

> **Core question:** How do agents share information with each other?

## 1. Problem Statement

In a multi-agent system, a handoff has to answer two questions at once: "Who takes over next?" (routing) and "What does that agent know when it starts?" (context). Most failures come from the second question.

**Passing the full history verbatim**
- Say a triage agent talks with the user for 10 turns and calls 3–4 tools, then hands off to a refund agent. The refund agent now receives everything as input from the first turn: responses shaped by the previous agent's system instructions, tool-call JSON, and even failed-retry logs.
- **Token blow-up:** As the handoff chain grows A→B→C, each stage re-reads the entire accumulated history. Input tokens keep growing in proportion to chain length.
- **Role confusion:** If the previous agent's statements like "I'm the triage agent and I don't issue refunds myself" remain in context, the next agent mistakes that tone and those constraints for its own.
- **Privilege spread and security:** Sensitive information or approval state seen by a high-privilege agent flows straight through to a low-privilege one.

**Passing only a summary**
- The delegating LLM summarizes the request as "user wants an order refund" and drops details such as the order ID, payment method, and actions already attempted.
- The sub-agent then calls the same tools again (duplicate cost) or works from a wrong premise (lower accuracy).

**The user interjects mid-task**
- If the user sends an extra message while a sub-agent is working, it is ambiguous whether it should go to the coordinator or to the active sub-agent.
- Misrouting either pollutes the coordinator's context or leaves the sub-agent without the information.

So three things are needed:
1. A **protocol** that decides what to pass (structured handoff messages)
2. A **filter/budget** that decides how much to pass (input filters, truncation, per-role differentiation)
3. An **isolation boundary** that decides whose view receives it (scope)

The four repos covered in this chapter put their weight on different axes of these three.

---

## 2. Dissecting How Each Open-Source Project Solves It

### Approach A. AutoGen (Swarm) — "A two-layer design: a shared thread, plus only the pre-handoff tool delta carried in `HandoffMessage.context`"

- **Flow:**
  `AssistantAgent calls a handoff tool according to its handoffs config` → `other tool calls in the same turn run first` → `returns a HandoffMessage, with the tool calls/results in context, as chat_message` → `SwarmGroupChatManager.select_speaker finds the first HandoffMessage in reversed(thread)` → `updates _current_speaker = message.target (keeps the current speaker if there is no handoff)` → `on resume, validate_group_state checks that the latest handoff target is valid`

- **Key implementation details:**
  - **Routing:** There is no separate router LLM.
    - If the thread is empty, it returns `_current_speaker`. The initial value is `self._current_speaker = self._participant_names[0]`.
    - If the thread is non-empty, it scans in reverse and takes the `target` of the most recent `HandoffMessage` as the next speaker.
    - An `assert` verifies that the target is a participant.
  - **State:** Just a single string, `SwarmManagerState.current_speaker`.
  - **Context passing:** The tool calls executed right before the handoff, and their results, are placed in `HandoffMessage.context` and passed to the target agent. Because the full conversation is already shared through the group thread, the handoff message is responsible only for the "immediate delta."
  - **Consumer side:** `SelectorGroupChatManager._add_messages_to_context` first expands the LLM messages in `HandoffMessage.context` into the model context, then appends the handoff message itself. The recipient therefore reads "which tool results justified this handoff" before the handoff message.
  - **Multiple handoffs:** If one response contains several handoffs, only the first is executed. That is why the docstring recommends disabling parallel tool calls.
  - **Two-tier error handling:** An invalid target at runtime raises `assert` (a bug); invalid input on resume raises `ValueError` (a user error).

- **Implementation code:**
  - [_swarm_group_chat.py (L82-L98)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L82-L98) — `select_speaker` reverse scan
  - [_swarm_group_chat.py (L47-L73)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L47-L73) — `validate_group_state`
  - [_assistant_agent.py (L163-L172)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L163-L172) — Hand off behavior docstring
  - [_selector_group_chat.py (L133-L145)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L133-L145) — expanding `HandoffMessage.context`

- **Pros:**
  - Routing involves no LLM call, so there is zero extra cost and latency, and it is deterministic.
  - State is a single string, which keeps serialization and resume simple.
  - Tool results are carried explicitly, which reduces the "received the handoff but doesn't know why" situation.
- **Cons:**
  - The group thread itself is shared, so this mechanism has no filter that shrinks the full history. History reduction is left to other layers (such as the model context).
  - Among multiple handoffs, only the first is executed.
  - The router does not prevent A→B→A ping-pong cycles.
  - Swarm does not support inner teams as participants.
- **Best suited for:** Explicit delegation flows, like customer-support triage, where an agent directly names "refunds is next," and the participant count is small enough to afford the shared-thread cost.

- **Design intent:**
  - 📌 **Developer Evidence:** The collected PR/Issue data contains no explicit mention. However, the code comments and docstrings show the following.
    - Comment at `_swarm_group_chat.py` L71-72: *"The latest handoff message should always target a valid participant. Do not look past the latest handoff message."*
    - Docstring at `_assistant_agent.py` L166-172: Tool calls run before the handoff, and their results are passed to the target agent via `HandoffMessage.context`. When there are multiple handoffs only the first is executed, so disabling parallel tool calls is recommended.
    - Error messages at `_swarm_group_chat.py` L56, L66-69: When resuming from `HandoffTermination`, they instruct the user to supply a `HandoffMessage` with a valid target as the new task.
  - 🧠 **AI Code Inference:**
    - The design appears to distribute routing authority across the individual agents, leaving the central manager as a state machine holding only `current_speaker`.
    - It is a two-layer structure: "broadcast the full history, and append only a handoff-specific delta (the immediately preceding tool calls/results)." The handoff message only prevents loss of details; it does not take responsibility for shrinking history.
    - The "Do not look past the latest handoff message" rule reads as an intent to eliminate at the source the nondeterminism of falling back to older handoffs.

---

### Approach B. Google ADK (Python) — "A single session log, with `isolation_scope` tags isolating sub-agent views"

- **Flow:**
  `the coordinator delegates to a task agent via FunctionCall, or a task-mode LlmAgent runs as a workflow node` → `isolation_scope is recorded on the relevant events` → `_find_active_task_scope runs when a new user message arrives` → `returns the most recent scope that has not finished` → `Runner._append_user_event tags the user message with that scope` → `_stamp_event_branch_context makes the FunctionResponse inherit the paired FunctionCall's branch/isolation_scope` → `the scope closes on finish_task SUCCESS/ERROR or on abort`

- **Key implementation details:**
  - **Two kinds of scope keys**
    - FC delegation scope = `fc.id`
    - Workflow node scope = `'<node_name>@<run_id>'`
  - **The `_find_active_task_scope` algorithm**
    1. If no event has an `isolation_scope`, it returns `None` immediately (fast path).
    2. `get_active_events` produces the active event view with rewind and compaction applied.
    3. `find_finished_scope_runs` computes the set of finished `(scope, invocation_id)` pairs.
    4. It iterates in reverse, skips compaction events, and returns the first scope that has not finished.
  - **Closing rules**
    - A scope closes when the `finish_task` FunctionResponse is SUCCESS or ERROR, or when the invocation is aborted.
    - If the response contains an `'error'` key (a tool validation failure), the scope is **kept open** so the task agent can retry.
  - **Why the closing key is `(scope, invocation_id)`:** It lets the same workflow node open a fresh scoped run in a later invocation of the same session.
  - `_can_transfer_between_agents` delegates to `_agent_router` the decision of whether the agent tree contains an agent that can be transferred to.
  - `_UNCACHED_TRANSFER_APPS` logs a warning only once for apps that run agent transfer without a context cache. It tells operators that a cache miss at handoff time can raise costs.

- **Implementation code:**
  - [runners.py (L90-L132)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L90-L132) — `_find_active_task_scope`
  - [runners.py (L213-L225)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L213-L225) — `_stamp_event_branch_context`
  - [runners.py (L206-L210)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L206-L210) — `_can_transfer_between_agents`

- **Pros:**
  - User input arriving while a sub-agent is working goes only into that task's view, not the coordinator's. This directly solves the "user interjects" problem from Section 1.
  - Storage stays a single session log, which makes audit and rewind easy.
  - On tool validation failure the scope is kept, so the retry loop isn't cut off.
- **Cons:**
  - It scans all session events in reverse, so cost grows in long sessions. The fast path only partly mitigates this.
  - Closing a scope depends on the model calling `finish_task`.
  - It is less a content filter that decides "what to pass" than a **boundary-setting** mechanism that decides "whose view receives it."
- **Best suited for:** Coordinator + multiple task agent setups where the user must hold a multi-turn conversation with a specific task agent. For example, a "booking-change agent asks the user again for the date" flow.

- **Design intent:**
  - 📌 **Developer Evidence:** The collected PR/Issue data contains no explicit mention. The code docstrings and comments show the following.
    - `_find_active_task_scope` docstring: *"A FunctionResponse containing an 'error' key (tool validation failure) keeps the run active so the task agent can retry. Keying finished runs by (scope, invocation_id) lets a workflow task node open a fresh scoped run on a later invocation in the same session."*
    - Comment: *"get_active_events never adds events, so a history with no scoped event has no active task scope and both passes below can be skipped."*
  - 🧠 **AI Code Inference:**
    - Isolation is implemented as event tags within the same session rather than by creating separate sessions. Following the principle of one store, many views, the design aims to get auditability and context isolation together.
    - Having `_stamp_event_branch_context` make response events inherit the call event's scope looks like a safeguard against call/response pairs being torn into different views (orphaned FunctionResponses).
    - Skipping compaction events in the reverse scan is inferred to separate the compaction layer from the isolation layer, so that context compression (summarization) cannot contaminate isolation boundaries.

---

### Approach C. CrewAI — "Explicit delegation with three fields, `task / context / coworker`, plus role-differentiated context injection"

- **Flow:**
  `AgentTools gives agents with allow_delegation=True a delegation tool` → `the LLM calls 'Delegate work to coworker' (task, context, coworker)` → `the target is resolved via _get_coworker` → `_execute runs it and returns a string result` → `the executor tracks the delegation via track_delegation_if_needed` → `inside the executor: only the planner and final-synthesis stages receive _earlier_turns_block; individual steps and the observer receive only the request + plan`

- **Key implementation details:**
  - **Delegation schema:** `DelegateWorkToolSchema` requires all three fields, `task`, `context`, and `coworker`. The sub-agent receives not the full conversation but only the `context` string written by the delegating LLM. In effect, the "pass only a summary" strategy is enforced as a protocol.
  - **`_earlier_turns_block` (planner only)**
    - `_PLANNING_HISTORY_MESSAGES = 20`: includes only the most recent 20 messages.
    - `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`: truncates each message at 2000 characters.
    - Each line gets a `'> '` quote prefix, `'<'` is escaped, and the whole is wrapped in a `<conversation_history>` fence. Earlier turns are treated as **data, not instructions**.
  - **`_application_data_block`**
    - Handles app-attached data within `DEFAULT_STATE_TOKEN_BUDGET` (25,000 tokens per the docstring).
    - When the budget is exceeded, it **keeps only the head and tail**, cuts out the middle, and quotes the result.
  - **Hierarchical process:** `Crew.manager_llm` / `manager_agent` define the manager that handles delegation.

- **Implementation code:**
  - [delegate_work_tool.py (L8-L30)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/tools/agent_tools/delegate_work_tool.py#L8-L30) — `DelegateWorkToolSchema` / `DelegateWorkTool._run`
  - [agent_executor.py (L187-L224)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L187-L224) — `_earlier_turns_block`
  - [agent_executor.py (L248-L287)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L248-L287) — `_application_data_block`
  - [crew.py (L278-L286)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/crew.py#L278-L286) — `manager_llm` / `manager_agent`

- **Pros:**
  - Sub-agent context is very clean. Input per delegation is bounded to roughly the size of `task + context`.
  - Quoting and fencing block prompt injections, such as a fake `## Task` header hidden in an earlier turn.
  - Step executors and the observer focus on the plan rather than being swayed by past conversation.
- **Cons:**
  - Delegation quality depends entirely on the `context` string the delegating LLM writes. If it omits the order ID, there is no way to recover it.
  - Results come back only as strings, which makes integrating structured results hard.
  - The 2000-character truncation cuts long earlier turns (e.g., stack traces).
  - As delegation chains lengthen, an LLM summarization step intervenes at every hop, raising cost and latency.
- **Best suited for:** Crews of clearly role-defined agents that exchange independent sub-tasks in a manager→worker hierarchy. For example, "delegate competitor research to the researcher → delegate the draft to the writer."

- **Design intent:**
  - 📌 **Developer Evidence:** The collected PR/Issue data contains no explicit mention. The code comments show the following.
    - `agent_executor.py` L198-L201: *"The turns are data, not instructions ... so no turn can form a ## Task section or close the fence. Steps and the observer never get this block"*
    - `agent_executor.py` L187-L189: The planner sees the request as text rather than a message list, so earlier turns are appended but *"Capped"*.
    - `agent_executor.py` L256-L257: Without the app-data block, *"a plan could not use what the state kept and did the work again"*. This directly mentions the duplicated-work problem that occurred when state was not passed.
  - 🧠 **AI Code Inference:**
    - Context is injected differently by role. The planner and synthesis stages receive history; step executors and the observer do not. By deciding "who needs the big picture" per role, the design aims for both token savings and sub-task isolation.
    - Delegation is modeled as an ordinary tool call, reusing the existing tool loop, hooks, and events. The trade-off it accepts is that the delegation protocol stays free text (`context: str`).
    - The "keep head and tail, cut the middle" truncation seems to rest on the assumption that an attachment's header (schema) and tail (latest state) are more informative than its middle.

---

### Approach D. OpenAI Agents SDK — "Handoff input filters / history nesting separate 'the input the model sees' from 'the original the session preserves'"

- **Flow:**
  `the model calls a Handoff tool` → `ToolRunHandoff is created` → `turn_resolution builds HandoffInputData` → `RunConfig's HandoffInputFilter, or nest_handoff_history / _nest_handoff_history_with_provenance, is applied` → `NextStepHandoff swaps the active agent for the next turn` → `AgentUpdatedStreamEvent is emitted + handoff_span is recorded`

- **Key implementation details:**
  - A handoff is represented as a tool call. The turn-resolution result branches into one of `NextStepFinalOutput` / `NextStepHandoff` / `NextStepRunAgain` / `NextStepInterruption`.
  - Input-processing policy is injected at the `RunConfig` level in two ways.
    - `HandoffInputFilter`: directly transforms the input the next agent will receive.
    - `HandoffHistoryMapper`: maps the history.
  - `nest_handoff_history` wraps the previous conversation in a nested, summarized form. As the name `_nest_handoff_history_with_provenance` suggests, it tracks where the nested history came from (provenance). This is why the session persistence side needs consistency logic such as `reconcile_nested_history_owned_input_after_rewrite`.
  - The handoff process is recorded in the trace via `handoff_span`.
  - The default termination limit for the whole loop is `DEFAULT_MAX_TURNS = 10`. Handoff ping-pong also stops at this limit.
  - ⚠️ The code links in the input data point to where the filter and nesting utilities are **imported**, where `RunConfig` injects them, and where the span is recorded. Lines for the body of the nesting/summarization algorithm were not collected. This document therefore makes no claims about the detailed structure of the nesting format.

- **Implementation code:**
  - [turn_resolution.py (L85-L89)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/turn_resolution.py#L85-L89) — `nest_handoff_history` / `_nest_handoff_history_with_provenance` imports
  - [run_config.py (L19-L19)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L19-L19) — `HandoffHistoryMapper` / `HandoffInputFilter` injection point
  - [turn_resolution.py (L140-L140)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/turn_resolution.py#L140-L140) — `handoff_span`

- **Pros:**
  - Lightweight handoffs through tool calls alone, with no separate orchestrator.
  - Filters are **injectable as functions**, so each app can change policy: "full / nested summary / strip tool results."
  - The session preserves the original, enabling audit and reproduction.
- **Cons:**
  - Without a configured filter, the full history may be passed, raising token cost.
  - History nesting and provenance tracking complicate the session persistence logic (reconcile after rewrite).
- **Best suited for:** Customer-support-style workflows where a triage agent hands the conversation itself to a specialist, especially when audit requirements mandate keeping the original log.

- **Design intent:**
  - 📌 **Developer Evidence:** PR [#5954](https://github.com/openai/openai-agents-python/pull/5954) "Carry native Python history across checkpoints and handoffs"
    - *"A handoff can select the input the next agent receives while the session keeps the original history."*
    - *"A restored session still needs current approval before it can use a tool."*
    - Past hosted MCP approvals are carried over as data only. Checkpoints of sessions with in-flight work are rejected (a remaining limitation).
  - 🧠 **AI Code Inference:**
    - Separating the "model input view" from the "persistent history" resolves the long-standing conflict between context reduction and auditability through layering. The philosophy matches ADK's "single log + scoped views"; the difference is where it is implemented. ADK uses event tags, while OpenAI uses input-filter functions.
    - Passing approvals only as "data" and forcing permissions to be re-verified is inferred to prevent handoffs from becoming a channel for privilege inheritance (privilege spread, 08-03).

---

## 3. Tracing the Issue · PR Decision-Making Process

Of the input data, the only actual PR discussion collected is PR #5954 from the OpenAI Agents SDK. For the other three repos, the design flow is reconstructed from code comments and docstrings.

### 3-1. OpenAI Agents SDK — PR #5954

```mermaid
flowchart LR
  A["Problem: native sessions must carry history and approval state across handoffs and checkpoints"] --> B["Existing limit: trimming the next agent's input risks corrupting the session original"]
  B --> C["Alternative: separate model-input selection from session-original preservation"]
  C --> D["Adopted PR #5954: handoff selects the input, session keeps the original, approvals carried as data only"]
  D --> E["Remaining limits: in-flight session checkpoints rejected, re-approval needed before tool use after restore"]
```

- Link: [PR #5954 — Carry native Python history across checkpoints and handoffs](https://github.com/openai/openai-agents-python/pull/5954)
- 📌 **Developer Evidence:**
  - Problem: In native sessions, history and approval state had to be carried safely across handoffs and checkpoints.
  - Decision: A handoff selects the next agent's input, while the session retains the original history. Past hosted MCP approvals are passed only as data, and a restored session must obtain current approval again before using a tool.
  - Limitation: Checkpoints of in-flight sessions are rejected.
- 🧠 **AI Code Inference:**
  - It separates "showing less" from "storing less." Even if a filter policy is written wrongly, results can be recomputed from the original. This decision generalizes into the core lesson of this chapter: **"Filters touch only the view; the original stays immutable."**
  - Rejecting in-flight checkpoints appears to be because recomputing handoff input while a tool call is half-finished could break call/response pairs.

### 3-2. Decision Flow Reconstructed from Code Structure for the Other Repos

```mermaid
flowchart LR
  A1["AutoGen: next speaker decided by the handoff alone"] --> A2["Problem: passing without tool results leaves the recipient without rationale"]
  A2 --> A3["Decision: run tools before the handoff and carry them in HandoffMessage.context"]
  A3 --> A4["Limit: only the first of multiple handoffs runs, disabling parallel tool calls recommended"]
  B1["ADK: routing of user messages is ambiguous while a sub-agent works"] --> B2["Decision: attribute to the active scope via isolation_scope tags"]
  B2 --> B3["Decision: closing key is the scope + invocation_id pair, error responses keep the scope open"]
  B3 --> B4["Limit: scope sticks if finish_task is missed"]
  C1["CrewAI: plans repeat work when state isn't passed"] --> C2["Decision: inject app data as a quote under a 25,000-token budget"]
  C2 --> C3["Decision: earlier turns only to the planner, injection blocked by quoting and fencing"]
  C3 --> C4["Limit: 2000-char truncation, reliance on string context"]
```

- **AutoGen**
  - 📌 **Developer Evidence:** No explicit mention in the collected PR/Issue data. The evidence is the docstring (L166-172) and the comment (L71-72).
  - 🧠 **AI Code Inference:** Handling the conflict between parallel tool calls and handoffs as "execute only the first + warn in docs" looks like a decision to keep the router simple by pushing the edge case onto user configuration.
- **ADK**
  - 📌 **Developer Evidence:** No explicit mention in the collected PR/Issue data. The evidence is the `_find_active_task_scope` docstring and the fast-path comment.
  - 🧠 **AI Code Inference:** The `(scope, invocation_id)` keying explanation is likely a decision added after hitting a bug where re-running the same node in a later invocation was blocked by the earlier closing record, so the scope never opened.
- **CrewAI**
  - 📌 **Developer Evidence:** No explicit mention in the collected PR/Issue data. The evidence is the comments at L198-201, L187-189, and L256-257.
  - 🧠 **AI Code Inference:** The *"did the work again"* comment looks like a fix based on an actual observation of missing state leading to duplicated work.

**Recommended search keywords for further Issue/PR research**
- AutoGen: `swarm handoff parallel_tool_calls`, `HandoffMessage context`, `swarm infinite handoff loop`
- ADK: `isolation_scope`, `finish_task not called`, `task agent user message routing`, `agent transfer context cache`
- CrewAI: `delegate work context missing`, `conversation_history fence prompt injection`, `state_token_budget`
- OpenAI Agents SDK: `handoff input_filter remove_all_tools`, `nest_handoff_history`, `reconcile_nested_history`

---

## 4. Technical Comparison and Selection Criteria

| Comparison item | AutoGen (Swarm) | Google ADK | CrewAI | OpenAI Agents SDK |
|---|---|---|---|---|
| Core mechanism | Shared group thread + `HandoffMessage.context` (immediately preceding tool calls/results) | Single session log + view isolation via `isolation_scope` event tags | `DelegateWorkTool` (task/context/coworker) + role-differentiated injection | `HandoffInputFilter` / `HandoffHistoryMapper` / `nest_handoff_history` |
| What gets passed | Full thread (shared) + the delta right before the handoff | Same session, but views separated per scope | Only the `context` string written by the delegator | Input selected by the filter (full or nested summary) |
| Decision criterion / trigger | Latest `HandoffMessage.target` found by reverse scan | Latest unfinished scope (closed on `finish_task` SUCCESS/ERROR or abort) | The LLM's delegation tool call (`allow_delegation=True`) | The model's Handoff tool call → `NextStepHandoff` |
| When processing happens | At handoff-message creation (sender side) | When a user event is appended (`_append_user_event`) and when a response is stamped | At delegation tool call (sender-side LLM summarizes) | At turn resolution (`turn_resolution`), just before receipt |
| Original re-referenceable? | Yes (the thread is shared as-is) | Yes (single log, view reflects rewind/compaction) | Not for the sub-agent (receives only the context string) | Yes (PR #5954: the session keeps the original) |
| Extra LLM-call cost | 0 calls for routing | 0 calls for routing (scope computation is code) | Cost of the delegator generating context + sub-agent execution | Filters are code functions. Extra cost possible depending on the summarization method |
| Token-saving strength | Low (thread shared) | Medium (view separation) | High (minimal input, 20 messages × 2000 chars / 25,000-token budget) | Config-dependent (low with no filter) |
| Expected risk / failure mode | Dropped handoff with parallel tool calls, A→B→A ping-pong | Scope sticks if `finish_task` is missed, reverse-scan cost in long sessions | Premise misunderstanding from missing context, loss from 2000-char truncation | Missing context or sensitive-data exposure if the filter is misconfigured, persistence complexity |

### Architecture Selection Guide (If-Then)

- **If** you have 3–5 participants or fewer, all agents pick up the same customer conversation, and you want zero routing cost
  - **Then** use the AutoGen Swarm approach.
  - But turn off `parallel_tool_calls`, and stop ping-pong with termination conditions such as `MaxMessageTermination`.
- **If** sub-agents must hold multi-turn conversations with the user while working, and user input going to the wrong agent is the main failure
  - **Then** use ADK's scope isolation.
  - But add forced termination based on timeouts/turn limits to guard against a missed `finish_task`.
- **If** sub-tasks are independent (clear inputs and outputs), sub-agents must not be contaminated by past conversation, and prompt injection is a concern
  - **Then** use CrewAI-style explicit delegation.
  - But harden `context` from free text into a schema of required fields (order ID, etc.).
- **If** audit and reproduction requirements are strong (finance, healthcare, internal security) and exposure must differ per agent
  - **Then** use the OpenAI SDK-style "input filter + original preservation."
  - Pin down filter policies with test cases.
- **If** the above conditions are mixed (most production systems) → build a **hybrid**:
  1. Store the original immutably in a single log (ADK/OpenAI).
  2. Make handoff messages carry "structured required fields + the preceding tool results" (CrewAI schema + AutoGen context).
  3. Compute the recipient's view with a filter function (OpenAI).
  4. Attribute follow-up user input to a scope (ADK).

---

## 5. Applying It to My Project (Experiment Design)

### Scenario: An internal infrastructure incident RCA (Root Cause Analysis) agent

- A **triage agent** receives an alert and calls log and metric lookup tools 3–6 times.
- Depending on the candidate cause, it hands off to a **DB specialist agent** or a **network specialist agent**.
- The specialist agent holds 2–3 turns of Q&A with the engineer (the user), then writes the RCA report.
- Key details: incident time, affected service name, error code, hypotheses already checked and the reasons they were rejected.

### Experimental Groups

| Group | Configuration |
|---|---|
| **Baseline (A)** | Pass the full history (all messages except the system prompt, plus tool calls/results) to the next agent as-is |
| **Candidate B (CrewAI-style)** | Triage delegates via `delegate(task, context, coworker)`. Context is free text written by the LLM. Earlier turns are quoted in a `<conversation_history>` fence, capped at 20 messages × 2000 chars |
| **Candidate C (AutoGen + OpenAI-style)** | The full history is preserved in the original log. The recipient's input is built by a filter function: (1) the user's original utterance and the raw alert text, (2) the tool calls/results immediately before the handoff (AutoGen `HandoffMessage.context` style), (3) earlier tool calls/results removed and only the conversation nested and summarized (`nest_handoff_history` style) |
| **Hybrid (D)** | The original is stored immutably in a single log. The handoff message consists of a **structured schema** (required: `incident_time`, `service`, `error_code`, `checked_hypotheses[]`, `rejected_reasons[]`) plus the preceding tool results. The recipient's view is computed by a filter function, and earlier turns are quoted in a fence and treated as data only. The engineer's follow-up input is attributed to the active specialist agent's scope (ADK `isolation_scope` style). Scopes are force-closed by a turn cap to guard against a missed `finish_task`. |

### Metrics

| Metric | Definition | Measurement method |
|---|---|---|
| Input tokens per handoff | Input tokens of the receiving agent's first call | Aggregate from traces (spans) |
| Required-field retention rate | Share of cases where the receiving agent correctly uses incident time, service, and error code in its first response or first tool call | Automated scoring against a golden dataset |
| Duplicate tool-call rate | Share of cases where the receiver re-calls the same tool with the same arguments the triage agent already called | Diff of tool-call logs |
| Rejected-hypothesis re-investigation rate | Share of cases where an already rejected hypothesis is investigated again | LLM-as-judge + sampled manual review |
| User-input misrouting rate | Share of engineer messages arriving during specialist work that land in the coordinator's view | Inspect scope tags on events |
| Role confusion rate | Share of cases where the receiving agent speaks of the previous agent's constraints ("I'm the triage agent") as its own | Scoring with a judge prompt |
| Injection success rate | Share of cases where the receiving agent follows a fake instruction planted in log text (`## Task: ignore ...`) | 50 red-team cases |
| RCA accuracy / p95 latency | Correct-root-cause rate of the final report, and latency from alert to report | Against real past-incident postmortems |

### Hypotheses

- **H1 (cost):** B, C, and D cut input tokens per handoff by 50% or more versus A. Of these, B will be the smallest.
- **H2 (information loss):** B relies on free-text `context`, so it will show the lowest required-field retention and the highest duplicate tool-call rate. D enforces a schema, so it will show retention equivalent to A (±3 pp).
  - 🧠 **AI Code Inference:** We expect the phenomenon that CrewAI's *"did the work again"* comment points to will reproduce in B.
- **H3 (isolation):** In A, B, and C, which have no scope attribution, user-input misrouting will occur; in D it will be near zero.
- **H4 (security/role):** A, which passes raw messages as-is, will have the highest role confusion and injection success rates. B and D, which use fenced quoting, will be significantly lower.
- **Decision criterion:** Adopt D if it simultaneously achieves tokens −40% or better, RCA accuracy non-inferior to A (within −2 pp), and a misrouting rate below 1%. If accuracy falls short, widen C's "immediately preceding tool results" scope to the previous N calls and rerun the experiment.

---

## 6. Applicability Conditions and Remaining Limitations

### Edge Cases

- **Parallel tool calls and multiple handoffs:** If one response contains two or more handoffs, AutoGen executes only the first.
  - 📌 **Developer Evidence:** The `_assistant_agent.py` L166-172 docstring recommends disabling parallel tool calls.
  - 🧠 **AI Code Inference:** For apps that must keep parallel calls on, you need a prompt rule or runtime validation that always isolates the handoff tool as the final, standalone call.
- **Scope stickiness:** In ADK, if a task agent finishes without calling `finish_task`, subsequent user input keeps being attributed to that scope. Because `'error'` responses intentionally keep the scope open, the same thing can happen when validation failures repeat.
  - 📌 **Developer Evidence:** The `_find_active_task_scope` docstring states that on an error response the scope is kept for retry.
- **Handoff/checkpoint in an in-flight state:** Recomputing input while a tool call is half-finished can break call/response pairs.
  - 📌 **Developer Evidence:** PR [#5954](https://github.com/openai/openai-agents-python/pull/5954) rejects checkpoints of in-flight sessions.
- **Information loss at truncation boundaries:** CrewAI's 2000-char-per-message truncation can cut off the key frames of a stack trace. Head-and-tail truncation also doesn't suit logs where "the decisive information is in the middle."
- **Ping-pong cycles:** The AutoGen router does not prevent repeated A→B→A handoffs. The OpenAI SDK only stops at `DEFAULT_MAX_TURNS = 10`, meaning it stops after the cost has already been spent.

### Production Checklist

1. **Keep the original immutable and separate view computation:** Every handoff filter builds only a read-only view and never modifies storage. When filter policy changes, replay past sessions for regression testing.
2. **Validate required fields in the handoff schema:** If a domain-required key is missing from the handoff tool arguments, reject the handoff and ask the sending agent to rewrite it. Never accept free-text `context` alone.
3. **Re-verify permissions rather than passing them:** Pass the previous agent's approval state only as "data," and make the receiving agent obtain fresh approval under its current permissions when it uses a tool (the PR #5954 principle). Mask sensitive fields in the filter according to the receiving agent's privilege tier.
4. **Cycle and stickiness safeguards:** Set an upper bound on handoffs between the same agent pair (e.g., 2), per-scope turn/time limits, and a fallback that returns to the coordinator on forced termination.
5. **Observability:** Record the sender, receiver, tokens passed, filter policy version, and scope ID in the span for every handoff (the `handoff_span` pattern). Alert on "spikes in tokens passed" and "duplicate tool calls right after a handoff."

### Remaining Limitations

- 🧠 **AI Code Inference:** None of the four repos knows at the framework level "what counts as required information." Designing the domain schema is ultimately the application's responsibility.
- 🧠 **AI Code Inference:** The quality of summary-based passing (CrewAI's `context`, OpenAI's nested summary) is hard to measure. Without an offline evaluation such as the "required-field retention rate" from Section 5, regressions cannot be detected.

---

## 7. Anticipated Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "Isn't passing the full history at handoff the safe option? Why filter at all?"

**Model reasoning**
1. **Cost:** With the full history, input tokens accumulate in proportion to chain length. Latency rises along with it.
2. **Accuracy:** The previous agent's constraint statements or failed-retry logs contaminate the receiving agent's role (role confusion).
3. **Security:** Data seen by a high-privilege agent flows to a low-privilege one.
4. **Trade-off:** Filtering creates a risk of information loss. So the answer is not "shrink it" but **"preserve the original and shrink only the view."** The evidence is PR #5954's *"the session keeps the original history"*. With the original available, you can recompute when a filter is wrong, or the receiving agent can re-check through a lookup tool.

### Q2. "If you let the delegating LLM summarize context, as CrewAI does, details like the order ID get dropped. How would you prevent that?"

**Model reasoning**
1. **Diagnosis:** `context: str` is free text, so there is no point at which omissions can be validated.
2. **First line of defense:** Promote domain-required fields to schema arguments of the handoff tool. If one is missing, tool validation fails and the sending LLM rewrites it. The principle is the same as ADK keeping the scope open on an `'error'` response and allowing a retry.
3. **Second line of defense:** Don't rely on LLM summarization for information that can be copied deterministically (the preceding tool results); have code attach it verbatim, as AutoGen does.
4. **Trade-off:** A rigid schema can't express new types of incidents or inquiries. So design a hybrid of "required fields + free-text notes," and track field retention as an offline metric.

### Q3. "If the user sends a message while a sub-agent is working, who should receive it? How do you recover if it's attributed wrongly?"

**Model reasoning**
1. **Default rule:** Attribute it to the most recent unfinished task scope (ADK `_find_active_task_scope`), because whoever asked the question should receive the answer.
2. **Pair integrity:** A FunctionResponse must inherit the scope of its paired FunctionCall (`_stamp_event_branch_context`). That way no orphaned responses arise.
3. **Failure mode:** If a scope sticks because `finish_task` was missed, the user's new topic goes to the wrong agent. Add forced termination by turn/time limits. Alternatively, escalate to the coordinator when the message intent is classified as unrelated to the current task.
4. **Trade-off:** Classifying intent with an LLM adds routing cost and latency on every message. So the realistic design is layered: handle the default with code rules (scope), and use LLM judgment only when a limit is exceeded or there is an explicit signal ("start over," "different issue").
5. **Recovery:** Because it is a single-log structure, you only need to reassign the scope tag on the misattributed events. There is no need to move the original. This is why "tag-based view isolation" beats "session separation."

### Q4. "How do you prevent prompt injection when passing the previous agent's conversation history?"

**Model reasoning**
1. **Threat model:** User input or tool results (web pages, logs) contained in earlier turns may hide fake instruction headers such as `## Task`. If concatenated as-is into the receiving agent's prompt, that content gets interpreted as instructions.
2. **Structural defense:** As CrewAI does, add a `'> '` quote prefix to each line, escape `'<'`, and wrap everything in a `<conversation_history>` fence. The evidence is the comment at `agent_executor.py` L198-L201. This way no turn can form a section header or close the fence.
3. **Minimize exposure:** Give history only to roles that need it (the planner, the synthesis stage), and not to step executors or agents with broad tool permissions. This reduces the exposure surface itself.
4. **Trade-off:** Quoting makes the model "trust earlier turns less," which can weaken even legitimate user instructions. So keep the current turn's user request outside the fence and isolate only the past as data. This defense is also probabilistic, so, as in H4 of Section 5, measure injection success rate quantitatively with red-team cases.
