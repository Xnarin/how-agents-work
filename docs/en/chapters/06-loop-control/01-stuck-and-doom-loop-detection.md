---
chapter: "06"
chapter_title: "Loop Control"
problem_id: "06-01"
title: "How to Detect and Escape a Doom Loop of Repeated Identical Tool Calls and Failures"
repos: [autogen, browser-use, cline, opencode]
tags: [doom-loop, stall-detection, termination-condition, budget-reservation, consecutive-failure-counter, crash-loop]
---

# Chapter 06. Loop Control — Problem 01. How to Detect and Escape a Doom Loop of Repeated Identical Tool Calls and Failures

> **Core question:** How do you prevent infinite loops and pointless actions?

## 1. Problem Statement

A Doom Loop is a state in which an agent **repeats the same action without realizing it is making no progress**. In production it shows up in roughly four forms.

| Type | Typical symptom | Repos covered in this comparison |
|---|---|---|
| **Repeated identical failure** | The agent keeps calling `read_file("/wrong/path")` with the same arguments and fails every time. It reads the error message but never changes the path. | (No repo detects this directly; see the explanation below) |
| **Oscillation** | The agent bounces A page → B page → A page, or two agents keep handing work back and forth. | AutoGen (stall counter, consecutive-speaker restriction) |
| **Repeated output truncation** | The model hits its output-token limit and keeps emitting cut-off responses with no tool call. | Cline |
| **Crash loop** | A particular turn kills the process; after restart the same turn resumes and kills it again. | OpenCode |

Left unchecked, these cause the following failures:
- **Cost explosion:** Every iteration resends the entire accumulated context. Token cost grows roughly as O(N²) in the number of iterations N.
- **SLA violation and empty results:** The time budget is exhausted and the user receives nothing. The browser-use developers hit exactly this with `timeout=25`: "the run ended empty."
- **Duplicated external side effects:** A crash loop can repeat writes, payments, or emails that already executed. OpenCode explicitly calls this "at-least-once."
- **Inconsistent state:** Breaking the loop with a forced cancellation can corrupt team or session state, so the next run terminates immediately or cannot recover. AutoGen's CancellationToken warning describes this case.

**A caveat up front:** None of the four repos analyzed contains, in the collected code, logic that detects loops by fingerprinting "same tool + same arguments + same error." browser-use actually **removed** its 0.x heuristic loop detection. So the key lesson of this chapter lies less in a "detection algorithm" than in a set of design choices: **at which layer, what counts as progress, and when each counter resets.**

## 2. Dissecting Each Open-Source Approach

### Approach A. AutoGen — LLM Ledger-Based Stall Counter and Composable Multi-Layer Termination Conditions

- **Execution flow:**
  `handle_start (StopMessage if already terminated)` → `GATHER FACTS (closed-book) → CREATE A PLAN` → `_n_stalls = 0` → `_reenter_outer_loop` → `handle_agent_response: delta = inner_messages + chat_message` → `stop_message = await termination_condition(delta)` → (if fired) `termination_condition.reset()` → `_signal_termination` / (if not fired) `_orchestrate_step`

- **Key implementation details:**
  - **Orchestrator layer (MagenticOne):**
    - `__init__` takes `max_stalls: int` and keeps `self._n_rounds` and `self._n_stalls` as state.
    - JSON parse failures of the Progress Ledger get a separate cap, `self._max_json_retries = 10`. Independent of stall detection, this is a secondary safeguard against the orchestrator's own output parsing falling into a loop.
    - One caveat: the body of `_orchestrate_step`, which actually increments `_n_stalls`, compares it with `max_stalls`, and triggers replanning, is outside the collected code. The increment condition (for example, the criterion for judging "no progress") cannot be verified from this data.
  - **Team layer:**
    - `TerminationCondition` is a Callable invoked with **only the delta messages** of each response. When it fires, the orchestrator immediately calls `reset()` and then sends the termination signal. This is why the same team instance can be `run` again.
    - Separately there is `max_turns` (default `None`, unlimited).
  - **Selector layer:**
    - If `previous_speaker` exists and `allow_repeated_speaker=False`, the previous speaker is removed from the candidates.
    - If only one candidate remains, the LLM call is skipped.
    - If the LLM's selection is invalid, it retries with `while num_attempts < max_attempts`. The cap is `max_selector_attempts`.
  - **Agent layer:**
    - `AssistantAgentConfig.max_tool_iterations: int = Field(default=1, ge=1)`.
    - The tool loop ends when the model returns text or this cap is reached.

- **Implementation code:**
  - [_magentic_one_orchestrator.py (L91-L99)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L91-L99): `max_stalls`, `_max_json_retries = 10`, Ledger field initialization
  - [_magentic_one_orchestrator.py (L134-L190)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L134-L190): facts → plan → entering the outer loop
  - [_magentic_one_orchestrator.py (L138-L144)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L138-L144): immediate StopMessage if already terminated
  - [_magentic_one_orchestrator.py (L192-L220)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L192-L220) · [(L206-L213)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L206-L213): delta-based termination evaluation → reset → termination signal
  - [_selector_group_chat.py (L194-L217)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L194-L217): excluding the consecutive speaker
  - [_selector_group_chat.py (L247-L249)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L247-L249): `max_attempts` retry loop
  - [_assistant_agent.py (L85-L85)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L85-L85): `max_tool_iterations`
  - [_base_group_chat.py (L254-L263)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L254-L263): reset after termination, `ExternalTermination` recommended

- **Strengths:**
  - Because the **LLM judges progress semantically from the Ledger's perspective**, it can flag "different arguments but effectively the same attempt" as a stall.
  - Limits at the team, selector, and agent layers can be combined independently.
  - `n_stalls` is part of the serialized state, so stall judgment carries over after a resume.
- **Weaknesses:**
  - The defaults are `termination_condition=None` and `max_turns=None`, so omitting configuration means an unbounded run. The docs say so as well: "the group chat will run indefinitely."
  - Stall judgment is itself an LLM call on every step, so cost and latency are high.
  - Repeated Ledger JSON parse failures add up to 10 retries' worth of cost.
  - There is no built-in logic that deterministically detects repeated tool/argument patterns.
- **Good fit:**
  - Open-ended, long-running tasks that combine heterogeneous agents such as web browsing, coding, and file handling
  - Semantic tasks where "progress" cannot be defined by string comparison

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - L156-158 comment: "Outer Loop for first time / Create the initial task ledger"
    - L163-164 comment: "1. GATHER FACTS - create a closed book task…"
    - L176-177 comment: "2. CREATE A PLAN - plan based on available information"
    - L248 docstring: "Not used in this orchestrator, we select next speaker in _orchestrate_step."
    - `_base_group_chat.py` comment: "Setting the cancellation token potentially put the team in an inconsistent state… To gracefully stop the team, use ExternalTermination instead."
    - `_assistant_agent.py` docstring: "The agent stops when either the model returns a text response (instead of tool calls) or the maximum number of iterations is reached."
    - PR #688: "A parameter allow_repeat_speaker is also added"
  - 🧠 **AI Code Inference:**
    - Keeping `n_stalls` as state separate from `_n_rounds` suggests an intent to distinguish "many rounds but making progress" from a genuine "stall." When stalls reach `max_stalls`, the design is presumably two-tiered: update facts, replan, and re-enter the outer loop (the code for that branch was not collected).
    - Defaulting `max_tool_iterations` to 1 appears to be a conservative choice: it limits the agent's internal tool loop and leaves repetition control to team-level termination conditions.
    - `allow_repeated_speaker=False` is an indirect Doom Loop mitigation that **structurally blocks** monologue-style loops in which one agent keeps selecting itself.

### Approach B. Browser Use — Removing Heuristic Loop Detection and Guaranteeing Escape via "Budget Reservation + Delivery-Only Turn"

- **Execution flow:**
  `python() call → left = delivery_at() - elapsed` → `if left <= 0, return [NO_TIME]` → `cell timeout = min(cell_timeout_s + grace, max(left, 1.0))` → `on reaching max_steps / timeout / browser_gone, record budget_hit and switch to finalizing` → `DELIVER_NOW prompt + forced DELIVERY_TOOLS` → `if no verified result, one DELIVERY_REPAIR` → `partial() recovers the checkpoint (partial=True)`

- **Key implementation details:**
  - **Default budget:** `timeout_s = 1700`, `max_steps = 1000`, `cell_timeout_s = 120`, ultrafast `grace = 10s`
  - **When delivery starts:** `delivery_at = timeout_s - max(0.1*timeout_s, min(30, 0.5*timeout_s))`
    - Default 1700s → reserves `max(170, 30) = 170` seconds → the delivery-only turn starts at the 1530-second mark
    - `timeout=25` → reserves `max(2.5, min(30, 12.5)) = 12.5` seconds. Under the pure 10% rule only 2.5 seconds remained; the floor "up to 30 seconds, but at most half the budget" corrects this.
  - **Cell timeout clamp:** The remaining time `left` caps each cell so that no single cell can eat into the reserved delivery window. `max(left, 1.0)` guarantees at least one second.
  - **Blocking execution in the delivery turn:** From the delivery turn on, python cells are rejected with `NO_TIME` or `NOT_RUN`. The only allowed tools are `DELIVERY_TOOLS = ['finish_from_repl', 'finish']`.
  - **One-shot repair:** The `checked_delivery` flag lets the delivery guard fire **only once**. This keeps the finalization stage itself from becoming a loop.
  - **Revisit counting:** `CellStats` counts revisits by URL hash, but this is telemetry only and is not used in any control branch.

- **Implementation code:**
  - [loop.py (L94-L104)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L94-L104): `DELIVER_NOW` / `DELIVERY_REPAIR` / `DELIVERY_TOOLS`
  - [loop.py (L128-L129)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L128-L129): `NOT_RUN` / `NO_TIME`
  - [loop.py (L139-L152)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L139-L152): `Session` fields (`timeout_s`, `max_steps`, `checked_delivery`, `budget_hit`)
  - [loop.py (L169-L184)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L169-L184): `delivery_at` / `time_left` / `partial`
  - [loop.py (L195-L208)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L195-L208): remaining-time check and cell timeout clamp
  - [service.py (L130-L142)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L130-L142): 0.x planner / loop_detection options marked `REMOVED`
  - [worker.py (L208-L213)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L208-L213): `CellStats.url` revisit hash counting

- **Strengths:**
  - Whether or not the agent falls into a loop, the **result-submission stage is reserved in time**, so the run never ends empty.
  - False positives from detection heuristics (mistaking a legitimate retry for a loop and cutting it off) are eliminated at the root.
  - The implementation is simple.
- **Weaknesses:**
  - Repeating the same failing cell **wastes budget until it runs out**. The default 1530 seconds and 1000 steps make for an expensive cap once a loop forms.
  - It does not so much "escape" the loop as "force a wrap-up when time is up."
- **Good fit:**
  - Data collection and scraping tasks with clear SLA or cost caps, where partial results still have value
  - Setups using recent models with strong self-correction

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `loop.py` L170-171 docstring: "timeout=25 left it 2.5 s: the run ended empty". This is why delivery was moved earlier for short budgets.
    - L200-201 comment: adding grace to the remaining time means "a short run(timeout=...) lost the delivery turn"
    - L99 comment: DELIVERY_REPAIR is "bu-pi src/agent.ts:560, verbatim"
    - `worker.py` L136 comment: "hashes of URLs this worker saw (loop detection); never leave this process"
    - In `service.py`, the loop detection option is marked `REMOVED`
    - The collected data contains no explicit PR/Issue explaining why it was removed.
  - 🧠 **AI Code Inference:**
    - Rather than expecting "the agent to stop itself," the harness **reserves time** to guarantee submission.
    - Removing heuristics such as `loop_detection_window` looks like a simplification tradeoff: cut false-positive cost and maintenance burden, and rely on the stronger model's self-correction.
    - Keeping the URL-hash counting is presumably to retain observational data in case detection is reintroduced later. "never leave this process" is a privacy boundary.

### Approach C. Cline — Blocking Output-Truncation Loops with a Consecutive-Failure Counter That Resets on Progress

- **Execution flow:**
  `model response ends with max_tokens && no tool call → truncation detected` → `append MAX_TOKENS_RECOVERY_NUDGE as a conversation message and re-request` → `consecutive truncation counter++` → `if counter > MAX_TOKENS_RECOVERY_LIMIT (3), end the run as failed` / `if the turn produced a tool call, counter = 0`

- **Key implementation details:**
  - `MAX_TOKENS_RECOVERY_LIMIT = 3`
  - `MAX_TOKENS_RECOVERY_NUDGE = "Your previous response was cut off because it reached the model output-token limit..."`
  - **Definition of progress = producing a tool call.** The counter tracks only *consecutive* failures, not *cumulative* ones. A single over-long response recovers, while a model that keeps overflowing still ends.
  - The telemetry event `TASK_MAX_TOKENS_RECOVERY_EVENT` is imported.

- **Implementation code:**
  - [agent-runtime.ts (L61-L75)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L75): constant definitions and reset-policy comment

- **Strengths:**
  - Judgment is deterministic and needs no extra LLM call.
  - The nudge feeds the cause ("the output was cut off") back to the model, so this is not a plain retry but a **retry designed to induce a change in behavior**.
- **Weaknesses:**
  - The fixed value of 3 can be too lenient or too strict depending on model and task.
  - **The definition "tool call = progress" is the central loophole.** A true Doom Loop that repeatedly calls a failing tool with the same arguments produces a tool call every turn, and therefore keeps resetting this counter.
  - If truncation and tool calls alternate, near-infinite behavior is possible.
- **Good fit:**
  - Coding agents that frequently hit output-token limits, such as when generating large files or long diffs

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `agent-runtime.ts` L64-71 comment: "The counter resets on any turn that makes progress (produces a tool call), so this bounds only a run of consecutive cut-off turns — a single over-long response recovers, while a model that keeps overflowing still ends rather than looping forever."
    - The collected data contains no explicit related PR/Issue.
  - 🧠 **AI Code Inference:**
    - This is a pattern of **a dedicated counter plus a dedicated nudge** per failure type. Instead of generic loop detection, it precisely blocks one failure mode whose cause is well understood.
    - Injecting the nudge as a conversation message rather than into the system prompt may be intended to avoid invalidating the prompt cache.
    - The telemetry event looks like an observability hook for tuning the limit based on per-model truncation frequency.

### Approach D. OpenCode — Blocking Crash Loops with a Per-Turn Restart Counter Persisted in SQLite

- **Execution flow:**
  `boot → resumeSuspendedSessions() looks up orphaned claimed sessions` → `prepareResume(sessionID) → store.countResume() increments the persistent counter` → `if attempts > maxAttempts (10), emit SessionEvent.Execution.Failed + store.release() + SessionDoorbell.silence()` / `otherwise inject SessionEvent.Synthetic("Continue after restart") and resume` → `a terminal event resets the counter and releases the claim`

- **Key implementation details:**
  - `DEFAULT_MAX_ATTEMPTS = 10`
  - `RESUME_EXHAUSTED = { type: 'aborted', message: 'Execution was interrupted repeatedly and will not be resumed automatically.' }`
  - **When the counter is incremented:** *before* resuming. So even if the process is SIGKILLed mid-resume, the attempt has already been recorded.
  - **When the counter is reset:** only on a terminal event (completion or failure). A re-crash after partial progress does not reset it.
  - **Budget unit:** the **turn**, not the session. A turn that completes normally leaves no counter behind.

- **Implementation code:**
  - [restart.ts (L52-L70)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L52-L70): `RESUME_EXHAUSTED`, `DEFAULT_MAX_ATTEMPTS`, `Options`
  - [restart.ts (L100-L117)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L100-L117): service interface and the at-least-once comment
  - [restart.ts (L159-L183)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L159-L183): `prepareResume` counter increment and threshold-exceeded branch

- **Strengths:**
  - It detects the "turn that kills the process," which an in-memory counter can never catch, even after SIGKILL or isolate eviction.
  - The strict reset condition cannot be bypassed.
- **Weaknesses:**
  - There is explicitly no path for the user to resume manually after the limit is exceeded.
  - If the recovery path itself crashes, the same claim is processed again (at-least-once).
  - Sweeps can collide between unmanaged processes sharing the same DB.
  - It does not address logical Doom Loops inside a process (the same tool repeated).
- **Good fit:**
  - Server-style and managed deployments that run long-lived background sessions

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `restart.ts` L60-67 comment: "The counter is durable and only a terminal event resets it, so a turn that keeps dying cannot crash-loop across restarts. Turns that complete never accumulate: the budget is per-turn, not per-session."
    - L100-116 comment: "Recovery is at-least-once: local coordination prevents concurrent drains, not repeated external side effects after a crash."
    - The limitation for unmanaged environments is stated explicitly: "unregistered servers sharing the database never sweep".
    - The collected data contains no explicit related PR/Issue.
  - 🧠 **AI Code Inference:**
    - Bundling `store.release()` and `SessionDoorbell.silence()` into the commit callback appears to secure atomicity against a race condition in which "the failure event is emitted but the claim remains and gets resumed again on the next boot."
    - The `"Continue after restart"` synthetic message is a **semantic loop mitigation**: it lets the LLM recognize the restart context so it does not repeat already-completed steps.

## 3. Tracing the Issue · PR Decision Process

The only Issue/PR data collected is **two AutoGen PRs**. For the other three repos, code comments are the sole direct evidence.

```mermaid
flowchart LR
  A["Demand for speaker-selection control (PR #688)"] --> B["0.2 GroupChat: same agent speaking consecutively can cause monologue loops"]
  B --> C["Introduce auto / manual / random / round_robin + allow_repeat_speaker"]
  C --> D["Current: separate RoundRobin and Selector teams, allow_repeated_speaker, max_selector_attempts"]
  D --> E["Demand for more termination criteria (PR #4123 AgentNameTermination)"]
  E --> F["Remaining limitation: no condition directly detects repeated identical tool calls and arguments"]
```

- **[PR #688 — Update speaker selector in GroupChat and update some notebooks](https://github.com/microsoft/autogen/pull/688)**
  - 📌 **Developer Evidence:** "There are a lot of ask for having more control on speaker selection... A parameter allow_repeat_speaker is also added." The PR introduced selection modes (auto/manual/random/round_robin) and a parameter controlling whether consecutive speaking is allowed.
  - 🧠 **AI Code Inference:** This decision led to the branch in the current `SelectorGroupChatManager.select_speaker` that removes `previous_speaker` from the candidates. It does not *detect* loops; it *removes the structure* in which a loop can form. It does not stop A→B→A→B oscillation, however. This is a 0.2-era PR, so details differ from today's split team-class structure.

- **[PR #4123 — Agent name termination](https://github.com/microsoft/autogen/pull/4123)**
  - 📌 **Developer Evidence:** There was no condition for terminating based on the last speaking agent's name, so `AgentNameTermination` was added. Having no external dependencies, it was moved into the `autogen-agentchat` package at the reviewers' request.
  - 🧠 **AI Code Inference:** It shows the direction of extension: growing termination conditions as "Callable plugins that receive deltas." Through the same interface you can easily plug in a **custom Doom Loop condition** such as "terminate if the same `FunctionCall` (name+arguments) repeats k times in the last N deltas." The code implementing such a condition is not in the collected data.

- **Additional research keywords for repos without PR data:**
  - **browser-use:** `loop_detection removed`, `loop_detection_window`, `1.0 rewrite planner removed`, `delivery turn timeout empty result`
  - **Cline:** `max_tokens recovery`, `output token limit cut off loop`, `MAX_TOKENS_RECOVERY_LIMIT`, `consecutive mistake`
  - **OpenCode:** `crash loop resume`, `countResume`, `orphaned claim sweep`, `session restart at-least-once`
  - **AutoGen:** `max_stalls`, `progress ledger is_progress_being_made`, `is_in_loop`, `magentic one replan`

## 4. Technical Comparison and Selection Criteria

| Comparison item | AutoGen | Browser Use | Cline | OpenCode |
|---|---|---|---|---|
| Core mechanism | LLM Ledger stall counter (`n_stalls`/`max_stalls`) + composable `TerminationCondition` + multi-layer limits | Time/step budget + reserved delivery-only turn + one repair | Per-failure-type consecutive counter + corrective nudge | SQLite-persisted per-turn restart counter |
| Decision criterion / trigger | Orchestrator LLM's progress judgment, message deltas, `max_turns`, `max_tool_iterations` | Elapsed time ≥ `delivery_at`, `max_steps`, `browser_gone` | `max_tokens` stop && no tool call more than 3 times in a row | `attempts > 10` (incremented just before resume) |
| Progress (reset) definition | Judged by the LLM (semantic) | None (no detection) | Producing a tool call | The turn's terminal event |
| When it acts | Right after every agent response | Before every cell execution, when the budget is near | Right after every model response | At process boot |
| Can original/state be re-referenced? | Resumable via serialized Ledger (task/facts/plan/n_stalls) | `partial()` recovers the checkpoint's partial result | The nudge stays in the conversation so the model can re-reference the cause | Event store + synthetic "Continue after restart" preserves context |
| Extra LLM call cost | High (Ledger every step, up to 10 JSON retries) | Low (one delivery + at most one repair) | None (the re-request itself still occurs) | None |
| Expected risk / failure mode | Unbounded by default, stall-replan cycles from Ledger misjudgment, state inconsistency on hard cancel | Loop persists to the end of the budget, wasting cost | Failing tool calls count as "progress," neutralizing the counter | Duplicated at-least-once side effects, no manual resume path, DB-sharing collisions |

**Architecture selection guide (If-Then):**
- **If** the work is open-ended multi-agent work where "progress" cannot be defined by string or argument comparison, and you can afford the LLM cost → use an **AutoGen-style semantic stall counter**. Always set `max_turns` and `TerminationCondition` alongside it, because the defaults are unbounded.
- **If** the top priority is "always submit a result and keep the SLA" rather than accurate detection → use **browser-use-style budget reservation** as a **floor safety net**. It alone will not reduce loop cost.
- **If** a specific failure mode with a clear cause (output truncation, schema errors, permission denials, etc.) keeps recurring → place a **Cline-style per-type consecutive counter + cause nudge** on each failure type. Strengthen the reset condition from "tool call produced" to **"tool call *succeeded* or a new observation produced."**
- **If** you run long-lived server-side sessions where the process can crash → an **OpenCode-style persistent counter** is mandatory. An in-memory counter disappears with the crash.
- **If** you are building a production coding or operations agent → combine them into a hybrid with these five components:
  1. Deterministic detection based on a (tool name + normalized arguments + error hash) fingerprint: this fills the gap that no collected repo covers.
  2. Per-type consecutive counters and nudges
  3. LLM replanning if the problem persists after one intervention following detection
  4. Budget-reserved delivery
  5. A persistent crash counter

## 5. Applying This to My Project (Experiment Design)

**Scenario: an internal RCA (root cause analysis) agent**
- The tools are `query_logs(service, time_range, filter)`, `get_metrics(...)`, `kubectl_describe(...)`, and `read_runbook(...)`.
- The three representative Doom Loops are:
  - Repeatedly calling `query_logs` with identical arguments for a nonexistent service name
  - Oscillating between logs and metrics while querying the same time window over and over
  - Repeated output truncation caused by large log dumps

**Experimental arms:**
- **Baseline (A):** Only `max_steps = 40` and `timeout = 600s`. No detection.
- **Candidate B (Cline style):** Baseline plus per-failure-type consecutive counters.
  - Target types are output truncation, identical tool errors, and schema errors.
  - The limit is 3, with a cause nudge for each type.
  - The reset condition follows Cline's original: "tool call produced."
- **Candidate C (AutoGen style):** Baseline plus a lightweight LLM Progress Ledger every 3 steps.
  - The Ledger fields are `is_progress_being_made` and `is_in_loop` (field names are assumed for the experiment design).
  - After 2 accumulated stalls, it performs a facts update and replans.
  - The JSON retry limit is 3.
- **Hybrid (D):**
  - ① Compare `fingerprint = hash(tool_name, canonical_json(args), normalize(error_msg))` over a window of the last 6 steps. On the second occurrence of the same fingerprint, send an "already tried: {args} → {error}" nudge; on the third, block that fingerprint.
  - ② Catch A↔B oscillation by detecting period-2 in the fingerprint sequence.
  - ③ The reset condition is "**a new observation hash appears**." A successful tool call alone does not reset.
  - ④ If stalling continues after blocking, run C's replanning exactly once.
  - ⑤ Use browser-use-style `delivery_at = T - max(0.1T, min(30, 0.5T))` to force submission of "an RCA draft based on the evidence so far."
  - ⑥ Persist the session resume counter in SQLite.

**Metrics:**
- Loop entry rate: share of sessions with 3 or more occurrences of the same fingerprint
- Loop escape rate: share that switch to a different action after detection
- RCA accuracy: on 50 pre-labeled incidents
- Token cost per session
- p95 latency
- Empty-result rate
- False-positive rate: share of legitimate retries (e.g., re-calling with identical arguments after a transient 429) blocked as loops

**Falsifiable hypotheses:**
1. **H1:** B will cut output-truncation loops by 80% or more versus A, but will show no meaningful difference from A on *identical-argument tool failure loops*, because tool calls reset the counter. If B's identical-failure loop entry rate comes out 30% or more lower than A's, this hypothesis is rejected.
2. **H2:** C will have the highest escape rate for oscillation loops, but will raise per-session token cost by 25% or more versus A.
3. **H3:** D will cut the average token cost of loop-entering sessions by 50% or more versus A, while RCA accuracy drops by no more than 2 percentage points. If the false-positive rate exceeds 5%, we conclude that the fingerprint normalization or window design has failed.
4. **H4:** Applying budget-reserved delivery (D's ⑤) will cut the empty-result rate by 90% or more versus A. The effect will be largest in short-budget regimes with `timeout ≤ 60s`, because the `min(30, 0.5T)` floor corrects the problem where the 10% rule alone shrinks delivery time to 2–6 seconds on short budgets. If, in the short-budget regime, the empty-result rate gap between D and "variant D′ using only the 10% rule" is under 2 percentage points, we conclude that the floor correction has negligible effect in this domain and reject H4.

**Experiment operations notes:**
- All arms use the same model, the same temperature (0), and the same 50 incident scenarios, repeated 3 times each. Results are reported as mean and variance.
- The false-positive rate is measured by injecting 10 separate "legitimate retry" scenarios, for example cases where re-calling with identical arguments after a transient 429 succeeds. To keep the metric definitions from shifting to fit the detection logic, the fingerprint normalization rules are frozen before the experiment.

## 6. Applicability Conditions and Remaining Limitations

**Edge cases:**
- **Legitimate identical-argument re-calls:** For polling (`get_job_status(id)`), retry after rate-limit backoff, and eventual-consistency reads, repeating "same tool + same arguments" is *correct behavior*. Fingerprint-based detection (D's ①) used as-is would block these as false positives.
  - 🧠 **AI Code Inference:** This false-positive cost was quite possibly part of the background to browser-use marking its 0.x loop detection option `REMOVED` ([service.py (L130-L142)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L130-L142)). However, the collected data contains no PR/Issue stating the reason for removal.
  - Mitigation: add a flag such as `idempotent_poll: true` in tool metadata to exclude those tools from detection. Alternatively, **weight the count at 0.5 when the error hash corresponds to a transient error like 429 or 503**.
- **Non-deterministic error messages:** If errors contain timestamps, request IDs, or stack addresses, the fingerprint differs every time even for the same failure, defeating detection. `normalize(error_msg)` must mask numbers, UUIDs, and path suffixes. Conversely, over-normalization lumps different failures together and causes false positives.
- **Semantically identical variant attempts:** Attempts like `filter="error"` → `filter="ERROR"` → `filter="err*"`, which differ in arguments but are effectively the same, cannot be caught by a deterministic fingerprint. Only AutoGen-style semantic stall judgment handles this region, at the price of LLM cost on every step.
  - 📌 **Developer Evidence:** AutoGen keeps `_n_stalls`/`max_stalls` as state and sets a separate `_max_json_retries = 10` for Ledger parse failures ([_magentic_one_orchestrator.py (L91-L99)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L91-L99)).
  - 🧠 **AI Code Inference:** Since stall judgment itself depends on LLM output, a secondary cap seems to have been needed to prevent "a loop in the stall judge."
- **Loopholes in counter resets:** Cline's reset condition, "tool call produced," is sufficient to stop a truncation loop, but once failing tool calls intervene, the counter keeps returning to 0 ([agent-runtime.ts (L61-L75)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L75)). When combining multiple counters, you must explicitly design the **reset relationships between counters**. For example, decide whether "a reset event for counter A also resets counter B."
- **Crash loops and duplicated side effects:** OpenCode's persistent counter bounds a crash loop to 10 attempts, but external side effects can repeat during those 10 attempts.
  - 📌 **Developer Evidence:** "Recovery is at-least-once: local coordination prevents concurrent drains, not repeated external side effects after a crash." ([restart.ts (L100-L117)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L100-L117))
  - Mitigation: always attach idempotency keys to write tools. The loop-control layer alone cannot prevent duplicated side effects.

**Production checklist:**
1. **Remove unbounded defaults:** Verify that every loop layer has an explicit cap: team `max_turns`, agent `max_tool_iterations`, selector `max_selector_attempts`, and the overall time budget. In AutoGen, omitting both `termination_condition` and `max_turns` means an unbounded run.
2. **Document the definition of "progress":** For each counter, tabulate which events increment it and which reset it. By default, use "**a new observation hash appears**" as the reset condition, which is stronger than "tool call produced."
3. **Guarantee termination of the escape path:** Put a one-shot limit on the finalization stages themselves, such as delivery and repair. browser-use implements this with the `checked_delivery` flag ([loop.py (L139-L152)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L139-L152)). Clamp cell timeouts to the remaining budget ([loop.py (L195-L208)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L195-L208)).
4. **Use a graceful stop path:** When breaking a loop from outside, use a termination signal that cleans up state instead of a hard cancel. AutoGen recommends `ExternalTermination` over CancellationToken ([_base_group_chat.py (L254-L263)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L254-L263)).
5. **Counter persistence and observability:** For counters that cross process boundaries, increment them in persistent storage *before* resuming ([restart.ts (L159-L183)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L159-L183)). Emit telemetry for every detection and block event so you can retune the limit values (3, 10, etc.) from data. You also need a **path for a human to resume (a manual resume API)** after the limit is exceeded.

**Remaining limitations:**
- In all four repos analyzed, **deterministic fingerprint-based detection of identical failures is absent from the collected code.** Therefore Hybrid D's ① and ② in this chapter are design proposals with no reference implementation and must be validated with the experiment in Section 5.
- AutoGen's `_n_stalls` increment condition and replanning branch (the body of `_orchestrate_step`) are outside the collected scope, so the stall-judgment criteria could not be confirmed at the code level.

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. You proposed the rule "block when the same tool is called with the same arguments 3 times." When does this rule break in production, and how do you fix it?**
- **Model reasoning:**
  1. **False positives:** For polling, backoff retries, and eventual-consistency reads, repeating identical arguments is normal. So the fingerprint must include a **result (error/observation) hash**. Only "same call + same result" counts as a loop. Polling whose state changes produces different result hashes and is naturally excluded.
  2. **False negatives:** Variant attempts that tweak arguments slightly cannot be caught by a fingerprint. That part needs semantic judgment (AutoGen style), but it costs an LLM call every step. So a cost-effective layering is **deterministic detection as the first-line filter, with semantic judgment triggered only on suspicious stretches**.
  3. **Intervention style:** Don't block right away; first give one "already tried call → result" nudge. This mirrors how Cline feeds the cause back as a conversation message. If repetition continues, then block.
  4. **Tradeoff summary:** Smaller windows and thresholds save more cost but increase false positives. So set a false-positive ceiling (e.g., 5%) as an SLO and tune it with telemetry.

**Q2. browser-use actually removed loop detection. Under what conditions can a design without detection be reasonable, and what would you still add?**
- **Model reasoning:**
  1. 📌 browser-use marks the 0.x loop detection option `REMOVED` and instead **guarantees result submission in time** through the `delivery_at` reservation and the delivery-only turn. The comments record the "the run ended empty" experience on short budgets and the floor correction that followed ([loop.py (L169-L184)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L169-L184)).
  2. 🧠 This design is reasonable under three conditions: (a) the model's self-correction is strong, (b) the cost of cutting off legitimate work through a false positive exceeds the cost of loops, and (c) partial results have value.
  3. The weakness is that once a loop forms, it **burns cost until the end of the budget**. The default 1530 seconds and 1000 steps make for an expensive cap.
  4. **What I'd add:** I would use the `CellStats` URL revisit hash it already collects ([worker.py (L208-L213)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L208-L213)) as a trigger for **"early transition to delivery," not for blocking**. Even on a false positive, the loss is merely "submitting a bit early," so this lowers the false-positive cost of detection while still cutting loop cost.

**Q3. Why does deciding when to reset a counter matter as much as the detection algorithm? Compare Cline's and OpenCode's reset policies.**
- **Model reasoning:**
  1. The reset condition determines what a counter means. If resetting is too easy, a loop keeps returning the counter to 0 and **neutralizes** it; if too hard, legitimate long tasks are **terminated early** by accumulated failures.
  2. 📌 **Cline:** It resets when "progress = a tool call produced." Because it counts only consecutive truncations, it forgives one-off failures and cuts truncation loops precisely. But failing tool calls also trigger resets, so it cannot stop truncations that alternate with failing calls.
  3. 📌 **OpenCode:** It resets only on a "terminal event." A re-crash after partial progress is not reset, and the budget is per-turn. It prioritized **unbypassability**, matching the purpose of crash-loop detection. The price is that even "a long turn that makes partial progress but occasionally dies" is abandoned after 10 attempts.
  4. **Principle:** A reset event must be "*evidence that the failure mode the counter guards against has been resolved*." A mere signal that "something happened" is not enough. For an identical-failure loop counter, "tool call succeeded + new observation hash" is an appropriate reset condition.

**Q4. In a multi-agent team, how would you handle an oscillation loop where two agents keep handing work back and forth? Is AutoGen's `allow_repeated_speaker=False` enough?**
- **Model reasoning:**
  1. 📌 `allow_repeated_speaker=False` merely excludes the previous speaker from the candidates ([_selector_group_chat.py (L194-L217)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L194-L217)). It structurally blocks monologue loops (A→A→A), but A→B→A→B oscillation actually arises more naturally under this constraint, because with two candidates it forces alternation.
  2. 🧠 **Option 1: deterministic detection.** Detect a period-2 (or k) pattern in the speaker sequence plus message-content hashes. You can implement it as a Callable that receives deltas, like a `TerminationCondition`, and plug it in. This matches the extension direction PR #4123 demonstrated. It is more useful to design it to return a "request replan" rather than terminate.
  3. **Option 2: semantic judgment.** As in MagenticOne, the orchestrator judges stalls from the Ledger and, on reaching `max_stalls`, updates facts and plan. The root cause of oscillation is usually "no plan for who owns the task," so replanning has a higher recovery rate than simply terminating.
  4. **Tradeoffs and final answer:** Detection is cheap but does not fix the cause; replanning fixes the cause but is expensive. So I propose staged escalation: "deterministic period detection → one replan → if it still persists, terminate gracefully with `ExternalTermination` and submit a partial result." The last step must be a termination that preserves state consistency, never a hard cancel.
