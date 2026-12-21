---
chapter: "06"
chapter_title: "Loop Control"
problem_id: "06-02"
title: "Combining Step, Recursion, Token, and Cost Limits to Terminate Execution Safely"
repos: [autogen, langgraph, openai-agents-python, pydantic-ai]
tags: [termination-condition, recursion-limit, usage-limits, graceful-stop, deadline, timeout-policy]
---

# Chapter 06. Loop Control — Problem 02. Combining Step, Recursion, Token, and Cost Limits to Terminate Execution Safely

> **Core question:** How do you prevent infinite loops and unnecessary actions?

## 1. Problem Statement

An agent loop repeats the cycle "call model → run tools → observe results → call model again." The normal exit condition is **the model emitting final text instead of a tool call**. But that condition only holds if the model decides on its own that it is done, and in production it often doesn't.

- **Judgment-failure loops:** The model decides the search results are still insufficient and repeats the same search with slightly different queries. In multi-agent setups, two agents ping-pong, each asking the other for confirmation.
- **Waiting-on-external stalls:** The LLM API or an external tool stops responding, so the loop hangs on a single step while wall-clock time keeps running. The step counter never advances, so `max_iterations` cannot catch it.
- **Delegation explosion:** A sub-agent calls another sub-agent, and each one respects only its own limit. Total cost and time grow as the *product* of the limits.

Relying on `max_iterations` alone leads to the following failures:

1. **Truncation just before completion:** The answer is nearly done at step 9, but the limit of 10 trips and the run ends with an exception. The user gets nothing, and everything already spent is lost.
2. **Cost blow-up within a single turn:** Even with few steps, resending a 100k-token context on every step blows the budget. Step count and cost are not proportional.
3. **Time SLA violations:** A step limit cannot guarantee "respond within 30 seconds."
4. **Inconsistent state:** A forced cancellation leaves partially written state (checkpoints, conversation threads). A rerun then either terminates immediately or starts from corrupted state.

So three things are needed together:

- **Composite termination conditions:** Apply steps + recursion depth + request/token counts + time together.
- **Per-layer limits:** Set limits separately per team, agent, tool, and sub-agent.
- **Graceful stop:** Produce a cleaned-up final output instead of raising an exception, and leave state consistent.

This chapter dissects which axis each of the four frameworks uses to attack the problem.

## 2. How Each Open-Source Project Solves It

### Approach A. AutoGen — Composable `TerminationCondition` Evaluated on Message Deltas + Per-Layer Iteration Limits

- **Flow:**
  `BaseGroupChat injects termination_condition and max_turns into the manager factory at construction → agent response received → delta = inner_messages + chat_message → stop_message = await termination_condition(delta) → if a value is returned, termination_condition.reset() → _signal_termination(stop_message) → on rerun, if already terminated, exit immediately with a StopMessage`

- **Key implementation details:**
  - **Delta-based evaluation:** A termination condition is a Callable that receives only the **messages newly produced by the latest response (the delta)**, not the full history. Because the condition object holds its own state (e.g., accumulated message count), streaming setups never need to rescan everything.
  - **Reset on fire:** When `handle_agent_response` gets a `stop_message`, it calls `termination_condition.reset()` right away and then sends the termination signal. This is why you can call `run()` again on the same team instance and continue the conversation.
  - **Guard against already-terminated state:** In `handle_start`, if the condition is already terminated, it emits a `'The group chat has already terminated.'` StopMessage and ends immediately.
  - **Per-layer limits exist independently.**
    - Team level: `max_turns: int | None` (default `None` = unlimited)
    - Agent level: `max_tool_iterations: int = Field(default=1, ge=1)`. The tool loop ends when the model returns text or this limit is reached.
    - Selector level: In `SelectorGroupChat`, `allow_repeated_speaker=False` excludes the previous speaker from the candidates. If only one candidate remains, the LLM call is skipped. LLM speaker selection retries only up to `max_selector_attempts`, via `while num_attempts < max_attempts`.
  - **Pitfall:** `termination_condition` and `max_turns` both default to `None`, so **forgetting to set them means unbounded execution**.

- **Implementation code:**
  - [_magentic_one_orchestrator.py (L138-144)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L138-L144): immediate StopMessage if the condition has already terminated
  - [_magentic_one_orchestrator.py (L206-213)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L206-L213): evaluate delta → reset → termination signal
  - [_selector_group_chat.py (L194-217)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L194-L217): exclude consecutive speaker; skip the LLM when there is a single candidate
  - [_selector_group_chat.py (L247-249)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_selector_group_chat.py#L247-L249): retry selection up to `max_attempts`
  - [_assistant_agent.py (L85-85)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/agents/_assistant_agent.py#L85-L85): `max_tool_iterations` defaults to 1, minimum 1
  - [_base_group_chat.py (L254-263)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L254-L263): reset after termination; `ExternalTermination` recommended for graceful stops

- **Pros / Cons / Best fit**
  - Pros
    - Termination criteria such as message count, specific text, agent name, or an external signal can be combined with OR/AND.
    - Team, agent, and selector limits can be tuned independently.
    - Automatic reset after termination lets conversational sessions continue.
  - Cons
    - The defaults are unlimited.
    - The provided code has no built-in logic that directly detects a Doom Loop (repeating the same tool with the same arguments).
    - A hard `CancellationToken` cancel can leave the team in an inconsistent state.
  - Best fit: conversational teams where multiple agents collaborate through dialogue and termination criteria differ by domain, so composition is needed.

- **Separating Design Intent:**
  - 📌 **Developer Evidence:**
    - `_base_group_chat.py` L260-263: *"Setting the cancellation token potentially put the team in an inconsistent state... To gracefully stop the team, use ExternalTermination instead."* It explicitly distinguishes hard cancellation from graceful termination.
    - `_swarm_group_chat.py` L146: *"Without a termination condition, the group chat will run indefinitely."* The developers are aware of the unlimited default and warn about it in the docs.
    - `_assistant_agent.py` L146: *"The agent stops when either the model returns a text response (instead of tool calls) or the maximum number of iterations is reached."*
    - PR #688: *"There are a lot of ask for having more control on speaker selection... A parameter allow_repeat_speaker is also added"*
  - 🧠 **AI Code Inference:**
    - Making termination conditions Callables that receive only the delta makes it easy to combine atomic conditions such as `MaxMessage` and `TextMention` with composition operators. The design idea is "assemble termination policy like data."
    - Defaulting `max_tool_iterations` to 1 appears intended to constrain the agent's internal loop conservatively and shift responsibility for loop control up to team-level termination conditions.
    - `allow_repeated_speaker=False` is an indirect Doom Loop mitigation that **structurally** blocks monologue-style loops in which one agent keeps selecting itself.

### Approach B. LangGraph — Superstep `recursion_limit` + Dual Time Limits via `TimeoutPolicy` (run/idle)

- **Flow:**
  `config['recursion_limit'] set (default 25) → PregelLoop.tick() checks step >= stop → on overflow, GraphRecursionError → (per task) TimeoutPolicy(run_timeout, idle_timeout, refresh_on) → _TimedAttemptScope runs the run_timeout and idle watchers in parallel → _last_progress refreshed by LangChain callbacks or runtime.heartbeat() → on overflow, NodeTimeoutError → retry or fail according to RetryPolicy.max_attempts`

- **Key implementation details:**
  - **Step axis:** `PregelLoop` holds `step` (the current superstep) and `stop` (the termination limit) fields. `tick()` raises `GraphRecursionError` when `step >= stop`. No matter how many times the graph cycles (agent → tool → agent), the superstep count caps it.
  - **Time axis ①, `run_timeout`:** An absolute wall-clock limit, implemented in the style of `asyncio.wait_for`.
  - **Time axis ②, `idle_timeout`:** A limit on elapsed time **since the last progress signal**. Each progress signal resets the timer.
    - `refresh_on='auto'`: `_IdleProgressCallbackHandler` converts LangChain callback events (such as LLM token streams) into progress signals.
    - `refresh_on='heartbeat'`: The user must call `runtime.heartbeat()` explicitly.
  - **Write blocking after cancellation:** `_TimedAttemptScope` guards send, stream, and call separately, and serializes guarded writes with `close()`. A background task cancelled by a timeout cannot leave writes in the checkpoint after the boundary. This is the runtime guaranteeing **state consistency**, the core of graceful stop.
  - **Integration with retries:** When `NodeTimeoutError` is raised, `RetryPolicy.max_attempts` decides whether to retry.
  - **Constraint:** Sync tasks don't support timeouts, because in-process cancellation is unsafe for them.

- **Implementation code:**
  - [_loop.py (L179-181)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L179-L181): `PregelLoop.step` and `PregelLoop.stop` fields
  - [_retry.py (L124-219)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_retry.py#L124-L219): `_TimedAttemptScope`, run/idle timeouts, and guarded writes
  - [_retry.py (L270-308)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_retry.py#L270-L308): `_IdleProgressCallbackHandler`, which converts callbacks into idle-refresh signals and manages scope lifetime via weakref

- **Pros / Cons / Best fit**
  - Pros
    - You can set "total seconds" (run) and "seconds without progress" (idle) at the same time. This distinguishes a slow but progressing LLM stream from a call that has genuinely hung.
    - Partial writes after a timeout don't leak into the checkpoint.
  - Cons
    - Sync nodes cannot use timeouts.
    - Idle progress detection is best-effort, so high concurrency can produce duplicate events.
    - Within the provided code, there is no evidence that token or cost limits are integrated into the loop.
  - Best fit: graph-style workflows with many nodes that wait on external APIs or make long LLM calls, where checkpoint-based resumption matters.

- **Separating Design Intent:**
  - 📌 **Developer Evidence:**
    - `_retry.py` L124-137 docstring: *"Guarded writes are serialized with close() so cancelled background tasks cannot persist writes past the timeout boundary."*
    - `func/__init__.py` L162-169 timeout parameter docstring: *"Supported only for async tasks; sync tasks cannot be safely cancelled in-process"*
    - No explicit mention of the design background in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - The structure guards send, stream, and call separately while running callbacks outside the lock. This appears aimed at both "preventing contamination after cancellation" and "preventing deadlocks caused by user callbacks."
    - Wiring the idle progress signal into LangChain callbacks leverages the existing ecosystem. The flip side is a coupling cost: pure-Python nodes that don't use LangChain must insert `heartbeat()` themselves.
    - `recursion_limit` counts "graph supersteps," not "agent turns." In a graph with many nodes, the same 25 can therefore mean far fewer actual agent turns.

### Approach C. OpenAI Agents SDK — A Single `max_turns` Cap + `RunErrorHandlers` to Turn Exceptions into Normal Output

- **Flow:**
  `Runner.run decides max_turns (DEFAULT_MAX_TURNS if unspecified) → run_single_turn executes → if the result is NextStepRunAgain, the turn counter increments → on overflow, MaxTurnsExceeded → if RunErrorHandlers exist, resolve_run_error_handler_result interprets it → finalize_max_turns_handler_output validates and finalizes the final output`

- **Key implementation details:**
  - **Single-axis limit:** `DEFAULT_MAX_TURNS = 10`. A turn's result branches into one of `NextStepFinalOutput`, `NextStepHandoff`, `NextStepRunAgain`, or `NextStepInterruption`. `NextStepRunAgain` (re-calling after tool execution) is what keeps the loop going and consumes the turn counter. Because the Handoff path is on the same loop, one cap applies uniformly to every path.
  - **Graceful-stop hook:** By default, exceeding the limit raises a `MaxTurnsExceeded` exception. Registering `RunErrorHandlers` lets the application replace it with a result it defines, for example "generate a partial answer from the information gathered so far" or "ask the user for further instructions." `finalize_max_turns_handler_output` **validates and finalizes that result as the final output**, so handler output follows the same contract as normal output.

- **Implementation code:**
  - [run_config.py (L45-45)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L45-L45): `DEFAULT_MAX_TURNS = 10`
  - [run.py (L145-159)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run.py#L145-L159): imports of internal helpers such as `finalize_max_turns_handler_output`
  - [run_loop.py (L31-50)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/run_loop.py#L31-L50): imports of exceptions such as `MaxTurnsExceeded` used in the loop

- **Pros / Cons / Best fit**
  - Pros
    - The concept is simple, leaving little room for mistakes.
    - **The default is finite (10)**, so forgetting to configure it still won't produce an infinite loop.
    - Handlers can mitigate the "truncation just before completion" problem by returning a partial result.
  - Cons
    - There is only one axis: turns. Within the provided code, there is no evidence that token, cost, or time limits are integrated into the default loop.
    - It does not directly detect Doom Loop patterns.
    - The default of 10 may be too low for complex tasks.
  - Best fit: services built on tool-use loops with a single agent or a few agents, where you only need a firm guarantee on worst-case execution length.

- **Separating Design Intent:**
  - 📌 **Developer Evidence:** No explicit mention in the collected PR/Issue data. There is also no developer evidence in the form of code comments in the input.
  - 🧠 **AI Code Inference:**
    - A turn-level cap is simple to implement and applies uniformly to both the tool path and the Handoff path, so it appears to have been chosen as the primary safety net.
    - The split "strict exceptions, policy in handlers" is a trade-off: the library defaults to fail-fast and delegates the graceful-stop strategy to the application domain.

### Approach D. PydanticAI — Always-On `UsageLimits` + Per-Category `AgentRetries` + Monotonically Shrinking `deadline`

- **Flow:**
  `Agent.run(usage_limits=?, timeout=?, retries=?) → if usage_limits is unspecified, default UsageLimits() applies → exposed as a live object on RunContext.usage_limits → on tool failure, decrement AgentRetries['tools']; on output validation failure, decrement AgentRetries['output'] → on limit overflow, UsageLimitExceeded / ToolRetriesExceeded / OutputRetriesExceeded → when the deadline passes, cancel the run and raise RunTimedOut (nested runs inherit the parent deadline)`

- **Key implementation details:**
  - **Enforced default limit:** Even if the user passes nothing, `UsageLimits()` (default `request_limit = 50`) applies. There is also an advance-warning mechanism, `RequestLimitApproachingWarning`, when the limit is near.
  - **Exposing the budget to the agent:** Through `RunContext.usage_limits` and `RunContext.usage`, tools and capabilities can **read the remaining budget and change their behavior**. For example, when few requests remain, they can stop exploring and move on to a summarization step.
  - **Separate retry budgets by category:** `AgentRetries = {tools: int, output: int}`; passing a single int applies it to both categories. Precedence is per-tool > toolset > agent. The exception semantics are also distinct: `ModelRetry` consumes budget, while `ToolFailed` is a terminal failure and does not consume budget.
  - **Deadline inheritance (monotonically shrinking):** `timeout=` is converted to `RunContext.deadline` (a UTC `datetime`). Child runs inherit the parent deadline and can **only make it earlier** with their own `timeout=`.
  - **Cooperative cancellation:** `AgentRunEvents.cancel` is an idempotent cancel that is safe to call from another task or thread, and it surfaces as `RunCancelled`.

- **Implementation code:**
  - [_run_context.py (L297-320)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_run_context.py#L297-L320): enforced default `UsageLimits` and deadline inheritance rules
  - [abstract.py (L121-141)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/agent/abstract.py#L121-L141): `AgentRetries` categories and precedence
  - [abstract.py (L226-237)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/agent/abstract.py#L226-L237): `AgentRunEvents.cancel`, idempotent cancellation followed by `RunCancelled`

- **Pros / Cons / Best fit**
  - Pros
    - The default limit is always on.
    - The overall time budget doesn't leak, even across sub-agent delegation.
    - Limits become **a budget the agent is aware of**, rather than a after-the-fact circuit breaker.
  - Cons
    - There is no direct Doom Loop detector, so it relies on hitting the limit.
    - `usage_limits` is a mutable live object, so an accidental modification changes the enforced limit.
    - The default of 50 may be too low for complex tasks.
  - Best fit: production services with sub-agent delegation and cost and time SLAs.

- **Separating Design Intent:**
  - 📌 **Developer Evidence:**
    - `_run_context.py`: *"if no limits were passed, the run enforces the default UsageLimits() (e.g. request_limit=50)"*
    - `_run_context.py`: *"so tools and capabilities can disclose or adapt to the run's budget (e.g. a budget-disclosure capability) without having to be configured with a duplicate copy"*
    - `_run_context.py` deadline: *"its own timeout= can only make it earlier"*
    - No explicit mention of the design-background Issue/PR in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - Exposing limits on `RunContext` appears intended to move termination from "being cut off externally" to "the agent reads its budget and wraps up on its own." It lays the foundation for implementing graceful stop at the policy level rather than as a runtime exception.
    - Allowing the deadline only to shrink is a structural safeguard against a sub-agent setting a large `timeout` of its own to get around the parent's time budget.
    - Splitting the retry budget into tools and output keeps output-schema validation failures and tool failures from eating into each other's budget.

## 3. Tracing the Issue and PR Decision Process

The only collected Issue/PR data is two AutoGen PRs. For LangGraph, the OpenAI Agents SDK, and PydanticAI, we focus on code comments and structural changes.

```mermaid
flowchart LR
  A["PR #688: Many requests for speaker selection control"] --> B["Old GroupChat: no control over the same agent speaking consecutively"]
  B --> C["Introduce auto/manual/random/round_robin + allow_repeat_speaker"]
  C --> D["Now: RoundRobin/Selector teams split, allow_repeated_speaker + max_selector_attempts"]
  E["PR #4123: No termination based on last speaker name"] --> F["Add AgentNameTermination"]
  F --> G["Review: no external dependencies, so move to autogen-agentchat"]
  D --> H["Composable TerminationCondition ecosystem"]
  G --> H
  H --> I["Remaining limits: unlimited defaults, no direct Doom Loop detection"]
```

- **[PR #688 — Update speaker selector in GroupChat and update some notebooks](https://github.com/microsoft/autogen/pull/688)**
  - 📌 **Developer Evidence:** *"There are a lot of ask for having more control on speaker selection... A parameter allow_repeat_speaker is also added"*. It introduced the auto, manual, random, and round_robin selection methods and a parameter controlling whether consecutive speakers are allowed. This is a PR against the 0.2-era GroupChat; the logic is now split across per-team classes.
  - 🧠 **AI Code Inference:** This decision addresses not the termination condition but **the structure that creates loops in the first place**. The current `SelectorGroupChatManager.select_speaker` (L194-217), which removes the previous speaker from the candidates and skips the LLM call when only one candidate remains, is its descendant. It illustrates the lesson that "keeping it from looping at all" comes before "cutting it off."

- **[PR #4123 — Agent name termination](https://github.com/microsoft/autogen/pull/4123)**
  - 📌 **Developer Evidence:** There was no condition to end a conversation based on the last speaking agent's name, so `AgentNameTermination` was added. Because it has no external dependencies, it was moved to the `autogen-agentchat` package at the reviewers' request.
  - 🧠 **AI Code Inference:** The fact that a new termination criterion could be added as **a single condition class** without modifying the framework core shows the extensibility of the delta-based Callable design. However, the implementation of that condition isn't in the input, so its detailed behavior can't be verified.

- **Code-based observations for repos without PR data, and further research keywords**
  - LangGraph: The key design constraints are the serialized write protection after cancellation (the `_TimedAttemptScope` docstring) and the comment stating that sync tasks don't support timeouts. Further research keywords: `recursion_limit default`, `GraphRecursionError`, `TimeoutPolicy idle_timeout`, `heartbeat`, `NodeTimeoutError retry`
  - OpenAI Agents SDK: Further research keywords: `MaxTurnsExceeded`, `max_turns error handler`, `RunErrorHandlers`, `graceful max turns`
  - PydanticAI: Further research keywords: `UsageLimits default request_limit`, `RequestLimitApproachingWarning`, `AgentRetries tools output`, `deadline inherit`, `RunTimedOut`

## 4. Technical Comparison and Selection Criteria

| Comparison | AutoGen | LangGraph | OpenAI Agents SDK | PydanticAI |
|---|---|---|---|---|
| Core mechanism | Delta-based composable `TerminationCondition` + `max_turns` + `max_tool_iterations` + selector limits | Superstep `recursion_limit` + `TimeoutPolicy` (run/idle) + `RetryPolicy` | Single `max_turns` cap + `RunErrorHandlers` | Default `UsageLimits` + per-category `AgentRetries` + inherited `deadline` |
| Criteria / trigger | Condition evaluated on each response delta; turn count | `step >= stop`; wall-clock and no-progress time | Turn counter > `max_turns` | Request count (default 50), per-category retry budgets, deadline expiry |
| When it is handled | Immediately after an agent response is received | At superstep `tick()`; async watchers while a task runs | On entering the next turn after `NextStepRunAgain` | At request/retry time; deadline cancels mid-run |
| Default safety | **Unlimited** (`None`/`None`) | Finite (25) | Finite (10) | Finite (50) + always enforced |
| Graceful-stop mechanism | `ExternalTermination`, automatic reset after termination | Guarded writes prevent state contamination after cancellation | Handler converts the exception into final output | Budget awareness via `ctx.usage`, `RequestLimitApproachingWarning`, idempotent `cancel` |
| Can the run be resumed after termination | High: rerun the same team after reset, `save_state`/`load_state` | High: resume from the last consistent state via checkpointer | Limited: `RunState` serialization exists for approval waits, but the input has no evidence of resuming after a limit overrun | No evidence within the input scope |
| Extra LLM call cost | Termination evaluation itself costs 0. Selector makes up to `max_selector_attempts` extra calls | 0 (re-calls occur when retrying after a timeout) | 0 (extra if the handler calls an LLM) | 0 (depends on how adaptive capabilities are implemented) |
| Expected risk / failure mode | Unbounded execution if misconfigured; next run ends immediately after a hard cancel | Early termination of deep but healthy graphs; a short idle limit interrupting a slow LLM; no timeout for sync nodes | Early truncation from too few turns (10); no token or time axis | Accidental mutation of the live limits object; 50 too low; Doom Loops are left running until the limit |

- **Architecture selection guide (If-Then):**
  - **If** it's a multi-agent conversation and the termination criteria are domain events (an "APPROVE" text, a specific agent speaking, an external signal), **then** use AutoGen-style composable termination conditions. But always OR them with a hard cap such as `max_turns`.
  - **If** the main risk is "steps aren't increasing but time keeps passing" because of external APIs or long LLM calls, **then** adopt LangGraph-style dual run + idle timeouts and block partial writes on cancellation.
  - **If** you have a single agent and the goal is "guarantee worst-case execution length + always give the user something back," **then** OpenAI SDK-style `max_turns` + an error handler (returning a partial result) is the cheapest option.
  - **If** you have sub-agent delegation and cost and time SLAs exist as contracts, **then** use PydanticAI-style enforced default usage limits and a monotonically shrinking deadline.
  - **If** two or more of the above apply (most production systems), **then** go hybrid.
    - Hard caps: OR together turns, requests, and the deadline.
    - Soft signal: When 80% of the budget is reached, inject a "wrap up" instruction to the agent.
    - Termination handler: Return a partial result.
    - Consistency guarantee: Layer checkpoints or resets.

## 5. Applying This to Your Project (Experiment Design)

**Scenario: an incident RCA (root cause analysis) agent**

When an alert fires, the agent repeatedly calls log search, metric query, deployment history, and trace lookup tools to narrow down root-cause hypotheses. When needed, it delegates to a "DB specialist sub-agent." The operational requirements are:

- Deliver a first report to the on-call engineer **within 90 seconds**.
- The LLM cost cap is \$0.50 per incident.
- Even if cut off, "the evidence collected so far and the leading hypotheses" must be delivered.

**Experiment groups:**

- **Baseline (A):** A single limit of `max_iterations = 10`; exceeding it fails the run with an exception.
- **Candidate B (OpenAI SDK style):** `max_turns = 10` + `RunErrorHandlers`. On overflow, the handler returns a partial report that summarizes the tool results so far using a template. No extra LLM calls.
- **Candidate C (LangGraph + PydanticAI style):** `recursion_limit` + request limit of 30 + overall deadline of 90 seconds. Sub-agents inherit the parent deadline and may only shorten it. Tool nodes get `run_timeout = 20s` and `idle_timeout = 8s` to cut off hung log queries.
- **Hybrid (D):** Takes C's hard limits (30 requests, a cumulative token cap, a 90-second deadline, sub-agent inheritance) and adds the following.
  - ① **Soft budget signal:** When 75% of the request or time budget is used, inject a system message: "Remaining budget N; from now on, stop exploring and organize your conclusions." This adapts PydanticAI's `ctx.usage` exposure and the `RequestLimitApproachingWarning` idea.
  - ② **Graceful stop on hitting a hard limit:** Return a partial report via B's handler.
  - ③ **Structural loop blocking:** Adapting AutoGen's `allow_repeated_speaker`, if the same tool + same-argument hash was just called, return an "identical result already available" observation instead of running the tool.
  - ④ **State consistency:** On termination, commit the checkpoint and reset the condition state so that the on-call engineer can pick up where it left off by pressing "continue."

**Metrics:**

- RCA accuracy: Top-1/Top-3 hypothesis match rate against the root cause confirmed after the fact
- **Effective response rate:** The inverse of the rate at which users receive no result at all
- Mean and p99 of tokens and cost per incident
- p95 latency to termination
- Number of repeated calls with the same tool and same arguments
- Share of runs terminated by hitting a limit vs. terminated naturally

**Falsifiable hypotheses:**

1. **H1 (graceful stop):** B raises the effective response rate by at least 15 percentage points over A with no loss of accuracy. If the Top-3 hit rate of partial reports in limit-hit cases is below 30%, the premise that "partial results are still valuable" is falsified.
2. **H2 (time axis):** C brings p95 latency within 90 seconds compared with A. If healthy calls wrongly cut off by idle_timeout exceed 2% of all tool calls, the idle threshold design is falsified.
3. **H3 (soft budget signal):** D reduces the limit-hit termination rate by at least 50% and lowers p99 cost by at least 20% relative to C. If Top-1 accuracy after the soft signal is injected drops more than 5 percentage points below C, that confirms the side effect that "the early wrap-up instruction makes exploration stop too soon."
4. **H4 (structural loop blocking):** D's count of repeated same-tool, same-argument calls falls by at least 70% relative to C. If it doesn't, the main cause of loops is not "exact repetition" but "similar repetition with slightly changed queries." In that case, the design must switch from argument hashing to approximate-duplicate detection based on semantic similarity (embedding distance).

**Experiment operations notes:**

- Use a replay set of past incidents. You need at least 200 cases with confirmed post-incident root causes, and tool responses must be frozen from recordings. That way, differences between groups come only from the limit policy.
- Recordings alone are insufficient for the latency experiment (H2). Keep a separate chaos-variant set that artificially injects delays and non-responses into tool responses, for example 30-second delays on 5% of calls and no response on 2%.
- In every group, log the **termination reason** (`natural`, `turn_limit`, `request_limit`, `deadline`, `idle_timeout`, `dedup_block`) as structured logs. Without a per-cause breakdown, you cannot verify H3 and H4.

## 6. Applicability Conditions and Remaining Limitations

### Edge Cases

1. **Failing to distinguish "slow but healthy" from "stalled"**
   - Idle monitoring depends on progress signals.
   - Model endpoints that don't support streaming, and pure HTTP calls that bypass LangChain callbacks, emit no progress signal until the response arrives. Healthy calls then trip `idle_timeout` as well.
   - 📌 **Developer Evidence:** LangGraph's `_IdleProgressCallbackHandler` in `_retry.py` L270-308 converts callback events into progress signals. In `refresh_on='heartbeat'` mode, the user must call `runtime.heartbeat()` directly.
   - 🧠 **AI Code Inference:** I/O outside the callback path needs manual heartbeats. If that isn't possible, it is safer to apply only a run timeout to that node instead of an idle timeout.
2. **Sync code paths are a blind spot for time limits**
   - 📌 **Developer Evidence:** LangGraph `func/__init__.py` L162-169 states explicitly: *"Supported only for async tasks; sync tasks cannot be safely cancelled in-process"*.
   - 🧠 **AI Code Inference:** If a legacy SDK makes blocking calls, supplement with process isolation (a separate worker plus a hard kill) or client-level socket timeouts. Don't rely on the framework's deadline alone.
3. **After a hard cancel, a rerun ends immediately or starts from corrupted state**
   - 📌 **Developer Evidence:** AutoGen `_base_group_chat.py` L260-263 warns that a `CancellationToken` can leave the team in an inconsistent state and recommends `ExternalTermination`.
   - 🧠 **AI Code Inference:** As in [_magentic_one_orchestrator.py (L138-144)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_magentic_one/_magentic_one_orchestrator.py#L138-L144), there is a path that checks for the "already terminated" state. So rerunning without a reset can show up, from the user's perspective, as a symptom of "it ends without doing anything."
4. **Mismatched limit units**
   - 🧠 **AI Code Inference:** The numeric limits in each framework don't count the same thing.
     - LangGraph `recursion_limit` counts supersteps.
     - OpenAI SDK `max_turns` counts model turns.
     - PydanticAI `request_limit` counts model requests.
     - AutoGen `max_turns` counts team speaking turns.
   - Even the same "10" permits a different amount of work. Copying the number as-is when migrating frameworks or composing a hybrid causes either early truncation or excessive allowance.
5. **Budget leakage along delegation chains**
   - 🧠 **AI Code Inference:** Time is inherited through PydanticAI's monotonically shrinking deadline ([_run_context.py (L297-320)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_run_context.py#L297-L320)).
   - Request and token budgets, however, may start fresh with each sub-agent's own default limits unless the usage object is explicitly passed to it. In that case the "product of limits" problem reappears on the cost axis.
   - The input contains no evidence that usage is automatically aggregated. Be sure to verify this with integration tests.

### Production Checklist

- [ ] **Remove unlimited defaults:** Every loop has at least one hard cap. For AutoGen teams in particular, add a lint rule or factory guard that blocks deployment when both `termination_condition` and `max_turns` are `None`.
- [ ] **Apply all three axes at once:** Count (turns/requests), cost (tokens/money), and time (overall deadline plus per-tool idle/run) are combined with OR. Sub-agents inherit time and cost budgets and may only reduce them.
- [ ] **Verify the graceful-stop path:** On hitting a limit, the user receives a partial result and the termination reason, not an exception stack. Handler output passes the same schema validation as normal output.
- [ ] **State consistency:** No partial writes remain in checkpoints or conversation threads after a cancel or timeout. Termination conditions are reset before a rerun. Confirm this with chaos tests (injecting unresponsive tools).
- [ ] **Observability:** Collect termination reason, share of budget consumed, and same-call retry counts as metrics. The "limit-hit termination rate" dashboard has an alert threshold. When that rate rises, suspect prompt or tool quality before the limit itself.

### Remaining Limitations

- None of the four frameworks has **built-in logic that directly detects a Doom Loop of repeated identical behavior** within the provided code. Limits only "end" a loop; they don't "notice" it. The cost burned in the meantime must be blocked at the application layer, like experiment D's duplicate blocker.
- Whether the soft budget signal (injecting "wrap up" at 75%) actually changes model behavior depends on the model and prompt. It is a probabilistic mitigation, not a guarantee.

## 7. Likely Follow-Up Interview Questions (Deep-Dive Q&A)

**Q1. "Can't I just set `max_iterations` generously to 50? Why do you need multiple axes?"**

- **Model reasoning:**
  1. A step limit constrains only the **number of iterations**, not **cost or time**, and neither is proportional to step count.
     - Cost: If one step's context is 100k tokens, five steps are enough to blow the budget.
     - Time: If an external API hangs, the step counter stays put while the SLA breaks.
  2. Raising the limit reduces early truncation of healthy work, but the worst-case cost of an abnormal loop grows linearly. The core trade-off is that one limit cannot lower both risks at once.
  3. So separate the axes. Leave the count cap generous, and set time (deadline/idle) and cost (requests/tokens) tightly, derived backward from the SLA. LangGraph's dual run/idle timeouts and PydanticAI's default `UsageLimits` are representative implementations of those axes.

**Q2. "Why have both idle_timeout and run_timeout? Isn't one enough?"**

- **Model reasoning:**
  1. Consider run_timeout alone. It can't tell an LLM that is healthily streaming a long report from a call whose socket has hung. If you set run short to cut off hung calls quickly, you truncate healthy long generations.
  2. Idle alone is the opposite. A call that keeps emitting even small progress signals (a model emitting tokens very slowly, a tool that paginates endlessly) is never cut off.
  3. So you pair "stall detection (idle, short)" with "an absolute cap (run, long)." The cost is coupling to progress-signal instrumentation. LangGraph lowered that cost by reusing LangChain callbacks; in return, I/O outside callbacks needs manual `heartbeat()` calls.
  4. As an additional point, the real difficulty of timeouts lies not in cutting off but in the **state after the cut**. Mentioning the `_TimedAttemptScope` design, which serializes writes so cancelled background tasks can't persist anything past the boundary, is a senior-level signal.

**Q3. "In a setup where a sub-agent calls another sub-agent, how would you divide the budget?"**

- **Model reasoning:**
  1. If each agent has an independent limit, total consumption grows as the product of depth and fan-out. The sum of local limits doesn't add up to a global guarantee.
  2. For time, **propagating an absolute point in time (a deadline)** is closest to the right answer. Passing a relative timeout makes each level reset the clock. If children inherit the parent deadline and can only move it earlier, as in PydanticAI, no child can bypass the parent's budget.
  3. For cost and requests, the trade-off is between a **shared counter** (passing the parent's usage object) and **allocation** (sub-budgets).
     - A shared counter enforces the overall cap precisely, but creates starvation: whichever child runs first can use up the whole budget.
     - Allocation is fair, but unused budget isn't reclaimed, which wastes it.
  4. The practical answer: enforce the overall cap with a shared counter, and also give each child a soft cap such as "up to x% of the remaining budget." Expose the budget through `RunContext`, as PydanticAI does, so children can be aware of it.

**Q4. "When a limit is hit, is it right to throw an exception or to return a partial result?"**

- **Model reasoning:**
  1. The answer depends on the layer.
     - **Library defaults** should raise an exception (fail-fast), because a framework doesn't know what a "partial result" means in your domain.
     - **At the application boundary**, convert to a partial result. The OpenAI SDK exemplifies this split: it throws `MaxTurnsExceeded` by default, delegates conversion to `RunErrorHandlers`, and runs handler output through final-output validation.
  2. The risk of a partial result is **an incomplete answer looking like a complete one**. So the termination reason and confidence ("exploration stopped due to budget exhaustion; 2 hypotheses unverified") must be part of the output contract.
  3. Re-summarizing a partial result with an LLM raises quality but adds cost and latency when the budget is already exceeded. There are two alternatives: use a template-based summary, or use a soft signal to reserve part of the budget (e.g., the last 10%) as "wrap-up only."
  4. Finally, end with a verifiable claim. As in the experiment design's H1, measure "the real-world value of partial results in limit-hit cases" as a metric and use it to decide the policy.
