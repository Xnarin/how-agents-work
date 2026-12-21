---
chapter: "08"
chapter_title: "Multi-Agent"
problem_id: "08-02"
title: "How an Orchestrator Delegates Work to Subagents and Aggregates the Results"
repos: [open-deep-research, crewai, deepagents, gpt-researcher]
tags: [orchestrator, delegation, fan-out, subagent, context-isolation, result-aggregation]
---

# Chapter 08. Multi-Agent — Problem 02. How an Orchestrator Delegates Work to Subagents and Aggregates the Results

> **Core question:** How do agents share information with each other?

## 1. Problem Statement

A single agent hits its limits quickly on tasks like these:

- "Compare the operating cost and performance of vector DBs A, B, and C."
- "Find the cause of this outage in the logs, the metrics, and the deploy history."

Every sub-topic keeps piling up search results, scraped pages, and tool outputs inside one context window. So you split the work across specialized subagents. The moment you do, you have to decide four things at once:

1. **Delegation interface:** Do you model delegation as a **Tool** the LLM calls, or as a **Graph Node** the developer drew in advance? With tools, the LLM decides how many subtasks there are and how to decompose them. With graphs, the code decides.
2. **Context handoff scope:** What do you pass to the subagent? The options are a one-line task description, a context string summarized by the delegator, a full copy of the parent conversation, or a shared State object.
3. **Result aggregation format:** In what form do you take back the subagent's result and merge it into the upper-level history: free text, a compressed summary, or structured JSON?
4. **Termination and conflict coordination:** When do you stop re-delegation, rewrite, and verification loops? And how do you stop subagents from collecting the same material twice?

Leave these decisions unmade and the following failures show up in practice:

| Unmade decision | Failure mode |
|---|---|
| No concurrency cap | Fan-out grows to dozens of calls, hits search-API and LLM-API rate limits, and exhausts resources |
| Too much context handed over | Passing the full parent history multiplies token cost by N per subagent and leaks sensitive information |
| Too little context handed over | A subagent given one line of task misreads the premise and researches the wrong thing |
| Recursive delegation allowed | A subagent delegates again, and that subagent delegates again, forming an endless chain |
| No cap on revision loops | The writer ↔ fact_checker loop hits LangGraph's `recursion_limit` and crashes the whole run |
| Duplicate collection ignored | Parallel subagents scrape the same URLs repeatedly, wasting cost and polluting results with duplicates |

This chapter dissects, in real code, how each of the four repos answered these decisions.

---

## 2. Dissecting Each Open-Source Solution

### Approach A. Open Deep Research — Fan out `ConductResearch` tool calls in parallel to subgraphs and return results as ToolMessages

- **Flow:**
  `The supervisor LLM is invoked with bind_tools([ConductResearch, ResearchComplete, think_tool]) (research_iterations += 1)` → `supervisor_tools filters tool_calls down to name == 'ConductResearch'` → `conduct_research_calls[:max_concurrent_research_units] are executed; the rest are split off as overflow` → `each research_topic is wrapped in a HumanMessage and passed to researcher_subgraph.ainvoke` → `run in parallel via asyncio.gather` → `zip(tool_results, allowed_conduct_research_calls) pairs each result with its tool_call_id to build a ToolMessage` → `return to the supervisor loop`

- **Key implementation details:**
  - **Delegation schema:** `state.py` defines `ConductResearch` and `ResearchComplete` as Pydantic tool schemas. The field description for `ConductResearch.research_topic` demands detailed instructions of "at least a paragraph". The subagent cannot see the parent context at all, so the delegation message itself must be standalone.
  - **Concurrency guard:** `max_concurrent_research_units` defaults to `5` and accepts values from `1` to `20`. Even if the LLM calls ConductResearch 8 times, only the first 5 run and the remaining 3 are split off as overflow. The provided code does not show what happens to the overflow afterward.
  - **Result aggregation:** Each subgraph result re-enters the supervisor history as a `ToolMessage` carrying the original call's `tool_call_id`. From the supervisor's point of view, a subagent is just a "tool with a long response". Per the architecture summary, a subagent returns only the `compressed_research` it distilled with the compress prompt when it finishes. The raw material never travels upward.
  - **Loop termination:** The `research_iterations` counter, hard limits (`max_researcher_iterations`, `max_react_tool_calls`), `think_tool`-based reflection, and the `ResearchComplete` tool call together control termination.
  - **Decomposition guidance:** The `<Scaling Rules>` section of `lead_researcher_prompt` advises how many subagents to use per question type.

- **Implementation code:**
  - [deep_researcher.py (L178-L223)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L178-L223): the supervisor's tool binding and the `research_iterations` increment
  - [deep_researcher.py (L282-L309)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L282-L309): filtering, cap slicing, `asyncio.gather`, and ToolMessage construction
  - [state.py (L15-L22)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/state.py#L15-L22): `ConductResearch` / `ResearchComplete` schemas
  - [prompts.py (L123-L136)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/prompts.py#L123-L136): `<Scaling Rules>`

- **Pros / Cons / When to use:**
  - **Pros:**
    - The LLM dynamically decides the number of subtasks and how to decompose them.
    - Comparison questions (A vs B vs C) run in parallel, cutting wall-clock time.
    - A code-level cap defends against rate limits.
  - **Cons:**
    - Because of `gather`, the slowest subagent determines the latency of the entire iteration (tail latency).
    - Subagents cannot see each other's work, so duplicate research can occur.
    - Overflow calls are not executed immediately.
  - **Best for:** Comparative or multi-faceted research where the question splits cleanly into non-overlapping sub-topics.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - Comment at `deep_researcher.py` L0290: *"Limit concurrent research units to prevent resource exhaustion"*
    - `configuration.py` L0073: *"with more concurrency, you may run into rate limits."*
    - `prompts.py` L0105: *"Bias towards single agent - Use single agent for simplicity unless the user request has clear opportunity for parallelization"*
    - PR #134 moved the previous Workflow and Multi-Agent approaches into legacy and added the v2 agent. The PR body contains no concrete design discussion.
  - 🧠 **AI Code Inference:**
    - This looks like a **dual-control structure**: the LLM (probabilistic judgment) decides "how many, and how to split", while code slicing (a deterministic guard) decides "how many may run at most".
    - Biasing the prompt toward a single agent is inferred to be a cost/quality trade-off that curbs unnecessary fan-out cost.
    - Returning results as ToolMessages lets the supervisor read results and re-delegate through its existing ReAct loop. No separate integration logic is needed for the delegation mechanism.

---

### Approach B. CrewAI — Explicit handoff via three fields (`task / context / coworker`) and role-differentiated context injection

- **Flow:**
  `For an agent with allow_delegation=True, AgentTools provides the delegation tool` → `the LLM calls 'Delegate work to coworker' (task, context, coworker)` → `_get_coworker resolves the target agent` → `_execute runs it and returns a string result` → `the executor tracks delegation via track_delegation_if_needed` → `inside the executor, only the planner and the final synthesis step receive the earlier-turns quote block; individual steps and the observer receive only the request and the plan`

- **Key implementation details:**
  - **Delegation schema:** `DelegateWorkToolSchema` requires all three fields, `task`, `context`, and `coworker`. The `context` string the delegator LLM writes is the only information the subagent (coworker) receives. The parent's full conversation is not passed along.
  - **Planner-only earlier-turns block (`_earlier_turns_block`):**
    - `_PLANNING_HISTORY_MESSAGES = 20`: includes only the 20 most recent messages.
    - `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`: truncates each message to 2000 characters.
    - Each line is quoted with `> `, `<` is escaped, and the whole block is wrapped in a `<conversation_history>` fence.
    - This way, even if a past turn contains a fake header like "## Task", it is not interpreted as an instruction.
  - **Application data block (`_application_data_block`):** Fits app-attached data within `DEFAULT_STATE_TOKEN_BUDGET` (25,000 tokens per the docstring). When the budget is exceeded, it **keeps only the head and tail**, cutting the middle, and quotes the result.
  - **Hierarchical process:** Setting `Crew.manager_llm` / `manager_agent` makes the manager handle delegation in the hierarchical process.

- **Implementation code:**
  - [delegate_work_tool.py (L8-L30)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/tools/agent_tools/delegate_work_tool.py#L8-L30): `DelegateWorkToolSchema` / `DelegateWorkTool._run`
  - [agent_executor.py (L187-L224)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L187-L224): `_earlier_turns_block`
  - [agent_executor.py (L248-L287)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L248-L287): `_application_data_block`
  - [crew.py (L278-L286)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/crew.py#L278-L286): `manager_llm` / `manager_agent`

- **Pros / Cons / When to use:**
  - **Pros:**
    - The subagent's context stays clean because it consists only of the context the delegator summarized.
    - Quoting and fencing structurally block prompt injection.
    - Step execution stays focused on the plan instead of being dragged along by past conversation.
  - **Cons:**
    - Delegation quality depends entirely on the single `context` string the delegator LLM writes.
    - Results come back only as strings, which makes structured aggregation (merging, voting, conflict detection) hard.
    - The 2000-character truncation can lose information from long earlier turns.
  - **Best for:** Crew setups where agents with distinct roles hand work back and forth in a manager → worker hierarchy.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - `agent_executor.py` L0198-L0201: *"The turns are data, not instructions ... so no turn can form a ## Task section or close the fence. Steps and the observer never get this block"*
    - `agent_executor.py` L0187-L0189: The planner sees the request as text rather than a message list, so earlier turns are appended and *"Capped"*.
    - `agent_executor.py` L0256-L0257: Without the app data block, *"a plan could not use what the state kept and did the work again"*. In other words, the comment records the problem that, without the block, the planner was unaware of results already in state and repeated the same work.
    - The collected PR/Issue data contains no explicit mention of the delegation pattern itself.
  - 🧠 **AI Code Inference:**
    - **Injecting context differently per role** (planner, steps, observer, synthesis) appears designed to achieve subtask isolation and token savings at the same time.
    - Modeling delegation as an ordinary tool call lets it reuse the existing tool loop, hooks, and events as-is. The trade-off is that the delegation protocol stays free text.
    - Choosing "keep head and tail" truncation at the 25,000-token budget is inferred to rest on the assumption that a dataset's header (schema or context) and tail (latest state) matter more than its middle.

---

### Approach C. Deep Agents — The `task` tool plus two context modes, `isolated` / `fork`, to control handoff scope declaratively

- **Flow:**
  `The parent calls task(description, subagent_type)` → `isolated (default): build the subagent's initial state from a HumanMessage containing only the task description` / `fork: copy the parent's messages via _fork_messages, then exclude _FORK_EXCLUDED_STATE_KEYS to build the state` → `fork mode keeps the system prompt identical to the parent's and puts the subagent's instructions, via _FORK_INSTRUCTIONS_KEY, into the task message after the history` → `after execution, if structured_response exists it is JSON-serialized; otherwise the last AIMessage text is extracted` → `if the subagent calls task again, _FORKED_CONTEXT_KEY is detected and _FORK_RECURSION_REFUSAL is returned`

- **Key implementation details:**
  - **`_FORK_EXCLUDED_STATE_KEYS`:** `{structured_response, async_tasks, pinned_skills, SUMMARIZATION_EVENT_KEY, SUMMARIZATION_SESSION_ID_KEY, _SKILL_TOOLS_DISCLOSED_KEY, rubric}`. This list keeps parent-only state from leaking into the fork. Excluding the prior `structured_response` in particular prevents a structured response the parent held from being mistaken for the fork's result.
  - **`_FORK_INSTRUCTIONS_KEY = '_deepagents_fork_instructions'`:** Changing the system message would put the difference *ahead of* the history and break the prompt-cache prefix. So the instructions are appended *after* the history.
  - **`_FORKED_CONTEXT_KEY = '_deepagents_forked_context'` and `_FORK_RECURSION_REFUSAL = 'You are a subagent and cannot delegate to another subagent.'`:** These hard-block recursive delegation. The refusal message is returned as a tool result, so the run does not crash.
  - **Required-middleware protection:** `_REQUIRED_MIDDLEWARE` designates `FilesystemMiddleware` and `SubAgentMiddleware` as mandatory. Removing either raises a `ValueError`.
  - **`SubAgent` declaration spec:** `mode`, `permissions`, `response_format`, and `system_prompt` are specified declaratively, and the docstring documents fork-mode behavior in detail.

- **Implementation code:**
  - [subagents.py (L54-L93)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/subagents.py#L54-L93): the four fork-related constants
  - [subagents.py (L122-L275)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/subagents.py#L122-L275): the `SubAgent` declaration spec
  - [graph.py (L283-L310)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/graph.py#L283-L310): the `_REQUIRED_MIDDLEWARE` family

- **Pros / Cons / When to use:**
  - **Pros:**
    - isolated mode completely blocks context contamination.
    - fork mode leaves the system prompt unchanged, so it reuses the parent's cache prefix.
    - Recursive delegation is blocked at the source.
    - `structured_response` lets a subagent return typed results.
  - **Cons:**
    - fork mode copies the parent history wholesale, so the subagent's context gets bloated.
    - A declarative fork cannot start async tasks, so it cannot be combined with `AsyncSubAgentMiddleware`.
    - In isolated mode, the task description alone may not carry enough information.
  - **Best for:**
    - isolated, when handing independent tasks to specialized subagents.
    - fork, when continuing deeper work that builds on context the parent has accumulated.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - `subagents.py` L65-73 comment: *"The summarization event is folded into the fork's messages instead. Dropping the session ID lets the subagent generate its own, and dropping a prior structured response ensures it cannot be mistaken for the fork's result."*
    - `subagents.py` L82-89 comment: *"create_deep_agent gives a fork the parent's system prompt unchanged and moves the fork's own instructions here ... Changing the system message would put the difference ahead of the history and stop the fork from reusing the parent's cached prompt prefix."*
    - PR #6853 (async subagent status notifications) is covered in detail in Chapter 3.
  - 🧠 **AI Code Inference:**
    - The top motivation behind the fork design appears to be **cost and latency savings through prompt-cache reuse**.
    - The `_REQUIRED_MIDDLEWARE` protection is inferred to exist because the `task` tool handler depends on both middlewares, and permissions enforcement (security) must go through FilesystemMiddleware.
    - The "history copy + state-key blacklist" structure follows a policy of **copy by default, strip only the dangerous parts**. That creates a maintenance burden: the blacklist must be updated every time a new state key is added.

---

### Approach D. GPT Researcher — LangGraph newsroom graph nodes + bounded human / fact-check revision loops + shared `visited_urls`

- **Flow:**
  `browser(run_initial_research)` → `planner(editor.plan_research)` → `human(review_plan)` → `_route_human_feedback: on 'revise', return to planner; once max_plan_revisions is exceeded, force 'accept'` → `researcher(editor.run_parallel_research) runs per-section research in parallel` → `writer` → `fact_checker` → `_route_fact_check: on 'revise', return to writer; once max_fact_check_revisions is exceeded, force progress to visualizer` → `visualizer` → `publisher` → `END`

- **Key implementation details:**
  - **Delegation structure:** `ChiefEditorAgent` registers Researcher, Editor, Writer, FactChecker, Visualizer, Publisher, and Human as **nodes** of a `StateGraph(ResearchState)`. Information moves between agents through the **shared state `ResearchState`**, not through tool results. The order and branching of delegation are decided by code (conditional edges), not by the LLM.
  - **Cap handling:** Caps come from `DEFAULT_MAX_PLAN_REVISIONS` and `DEFAULT_MAX_FACT_CHECK_REVISIONS`, plus `max_plan_revisions` in the task config (example value 3). When a cap is exceeded, the exception is caught and converted to 'accept', so the run does not die on LangGraph's default `recursion_limit`. The checkpoint thread is `thread_id=task_id`.
  - **Hierarchical delegation on the detailed-report path:** The parent `GPTResearcher` passes only two things to child researchers:
    - `parent_query`: used in the prompt to compose the task in the form `parent_query - question`.
    - The shared `visited_urls` set: deliberately not reset in `conduct_research`, so already-scraped URLs are not fetched again.

- **Implementation code:**
  - [orchestrator.py (L65-L105)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py#L65-L105): node registration and conditional edges
  - [orchestrator.py (L107-L135)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py#L107-L135): `_route_human_feedback` / `_route_fact_check`
  - [agent.py (L3-L17)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agent.py#L3-L17): examples of `max_sections`, `max_plan_revisions`, and `guidelines`
  - [researcher.py (L147-L151)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py#L147-L151): where `visited_urls` is deliberately not reset
  - [prompts.py (L231-L237)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/prompts.py#L231-L237): `parent_query` concatenation

- **Pros / Cons / When to use:**
  - **Pros:**
    - The flow is fixed as a graph, which makes visualization, node swapping, and debugging easy.
    - Both the replanning loop and the verification loop have caps, which prevents infinite loops and crashes.
    - Sharing `visited_urls` eliminates duplicate collection.
  - **Cons:**
    - On reaching a cap, the pipeline proceeds even with a failed fact check, which weakens quality guarantees.
    - Because it is built on shared state, per-agent context isolation is not explicitly addressed.
    - The decomposition structure is fixed and does not adapt flexibly to the question.
  - **Best for:** Long-form report pipelines that need section-level parallel research, human plan approval, and mandatory fact-checking.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - `orchestrator.py` L108-112 docstring: when a cap is exceeded, the exception is treated as accept, so the run does not die on LangGraph's default recursion_limit and research continues.
    - `researcher.py` L147-150 comment: a detailed report passes the accumulated URLs to each sub-topic researcher, so `visited_urls` is not cleared, to avoid re-fetching URLs that were already scraped.
    - PR #1668: a proposal to normalize MCP dict contexts and string contexts before deduplicating (see Chapter 3).
  - 🧠 **AI Code Inference:**
    - Treating a revision-loop cap as "accept" rather than "failure" looks like a trade-off that **prioritizes producing output over completeness**.
    - Passing child researchers only `parent_query` and the URL set, instead of the full context, keeps child contexts light. The cost is that fine-grained details of the parent context are lost.
    - Concurrently running child researchers mutate the shared mutable set, which leaves room for race conditions.

---

## 3. Tracing Issue · PR Decision-Making

### 3-1. Deep Agents PR #6853 — "How to tell" the parent about async subagent results

```mermaid
flowchart LR
  A["Problem: parent is not notified when async tasks complete, fail, or pause"] --> B["Prior limitation: user must ask for status manually"]
  B --> C["Alternative: parent polls unfinished tasks in parallel before a run, before a model call, and after the final answer (5s timeout)"]
  C --> D["Adopted PR #6853: notifier middleware auto-attached, multitask_strategy='reject'"]
  D --> E["Remaining limits: remote subagents can only use pull; a failed threads.get is mis-recorded as success"]
```

- 🔗 [PR #6853 — feat(sdk): tell the main agent about async subagent status updates](https://github.com/langchain-ai/deepagents/pull/6853)
- 📌 **Developer Evidence:**
  - **Problem:** Completed, failed, and paused async tasks were not reported to the parent agent, so users could only learn their status by asking directly.
  - **Decision:** The parent **polls unfinished tasks in parallel (5-second timeout)** before each run starts, before model calls, and after the final answer. `create_deep_agent` automatically attaches an internal notifier middleware that starts a new run on the parent thread when a subagent finishes. `multitask_strategy='reject'` wakes only a parent that is idle or in an error state.
  - **Remaining limits (comment by injuly0):**
    - A remotely deployed subagent receives only the parent thread ID, so only the pull approach is possible.
    - If `runs.get` succeeds but `threads.get` fails, the task is recorded as "success / no output" and may be excluded from later automatic checks.
- 🧠 **AI Code Inference:**
  - In synchronous delegation (Approaches A, B, and C), the "result aggregation point" is obvious: it is when the tool call returns. In asynchronous delegation, **the parent becoming aware that a result has arrived is itself a separate design problem**.
  - The `reject` strategy looks like a conservative choice that prevents overlapping concurrent runs, and the state races they cause, when the parent is already running.
  - The second remaining limit is a classic distributed-systems failure mode: **recording a partial failure as success**. The result-aggregation layer appears to need defensive logic that treats "no output" as suspected failure.

### 3-2. GPT Researcher PR #1668 — Format conflicts when aggregating child-researcher results upward

```mermaid
flowchart LR
  A["Issue #1667: deduplication error in Detailed Report"] --> B["Cause: MCP dict contexts mixed with string contexts"]
  B --> C["Alternative: normalize to hashable strings before deduplication"]
  C --> D["PR #1668: conflicts resolved, maintainer reviewed positively"]
  D --> E["Remaining limit: may recur when a new retriever format is added"]
```

- 🔗 [PR #1668 — Fix: Add context normalization for dict and string formats](https://github.com/assafelovic/gpt-researcher/pull/1668)
- 📌 **Developer Evidence:**
  - **Problem:** When generating a Detailed Report, dict contexts from MCP got mixed with string contexts from other paths, which broke deduplication (#1667).
  - **Decision:** The PR normalizes both formats into consistent hashable strings before deduplicating. After the conflicts were resolved, a maintainer reviewed it positively.
- 🧠 **AI Code Inference:**
  - **Without a schema contract** at the aggregation step, the upper-level merge logic breaks every time a subagent or retriever is added.
  - This is the key point of differentiation from CrewAI's "results are strings" approach and Deep Agents' `structured_response` JSON serialization. Normalization is an after-the-fact remedy; a structured response schema is a before-the-fact remedy.

### 3-3. Open Deep Research PR #134 — Transition to the v2 architecture

```mermaid
flowchart LR
  A["Before: Workflow and Multi-Agent approaches coexisted"] --> B["PR #134: both approaches moved to legacy"]
  B --> C["v2 Deep Research agent added"]
  C --> D["Limit: PR body has no concrete design discussion"]
```

- 🔗 [PR #134 — Add V2 Deep Research Agent](https://github.com/langchain-ai/open_deep_research/pull/134)
- 📌 **Developer Evidence:** Per the PR body, the two existing approaches were moved to a legacy folder and the v2 agent was added. The body does not state why the design changed.
- 🧠 **AI Code Inference:** The current v2 structure has the supervisor delegating via tool calls, subgraphs running in parallel, and compressed results coming back. From this, v2 looks like a compromise between the predictability of a fixed Workflow and the flexibility of Multi-Agent, using "tool-style delegation + code caps". This is inference, not PR-backed evidence.

### 3-4. CrewAI

- 📌 **Developer Evidence:** The collected PR/Issue data has no explicit mention of delegation or result aggregation. The code comments (Section 2, Approach B) are the only evidence.
- **Suggested keywords for further research:**
  - `DelegateWorkTool context missing`
  - `hierarchical process manager delegation loop`
  - `allow_delegation infinite`
  - `_earlier_turns_block prompt injection`
  - `state_token_budget`

---

## 4. Technical Comparison and Selection Criteria

| Comparison item | Open Deep Research | CrewAI | Deep Agents | GPT Researcher |
|---|---|---|---|---|
| Core mechanism | `ConductResearch` tool → parallel fan-out to `researcher_subgraph` | `DelegateWorkTool` (task / context / coworker) handoff | `task` tool + `isolated` / `fork` modes | `StateGraph` nodes + conditional-edge revision loops |
| Delegation interface | Tool (LLM decomposes) | Tool (LLM picks the target) | Tool (LLM specifies `subagent_type`) | Graph Node (code fixes the order) |
| Context handoff scope | One-paragraph `research_topic` (standalone) | `context` string written by the delegator | isolated: task only / fork: parent history copy − excluded keys | Shared `ResearchState`; children get `parent_query` + `visited_urls` |
| Decision criterion / trigger | Supervisor LLM tool calls, `<Scaling Rules>` | LLM judgment of an agent with delegation permission (`allow_delegation=True`) | Parent LLM judgment; mode fixed by the `SubAgent` declaration | `_route_human_feedback` / `_route_fact_check` branches |
| Processing timing | Per supervisor iteration, synchronous wait via `asyncio.gather` | Synchronous execution on tool call | Sync (`SubAgentMiddleware`) + async (`AsyncSubAgentMiddleware` + notifier polling) | Per graph step; researcher node runs sections in parallel |
| Result aggregation format | `compressed_research` → `ToolMessage(tool_call_id)` | String | `structured_response` JSON or last AIMessage text | State field updates (contexts deduplicated after normalization) |
| Can the original be re-referenced? | No (only the compressed version goes upward) | No (only summarized context and string results pass through) | fork can access the parent original; only the final response is returned | Shared state, so upper nodes can reference it |
| Runaway defense | `max_concurrent_research_units = 5` (1–20), hard iteration limits | 20 earlier turns × 2000 chars, 25,000-token budget | Recursion blocked by `_FORK_RECURSION_REFUSAL` | `max_plan_revisions` / `max_fact_check_revisions` → forced accept |
| Extra LLM call cost | N subagents + compression calls + supervisor re-reasoning | One coworker run per delegation + delegator re-reasoning | isolated is cheap; fork adds input tokens proportional to history (partly offset by cache) | Number of nodes × revision-loop count (within the cap) |
| Expected risks / failure modes | Rate limits, duplicate research, tail latency, unexecuted overflow | Premise misreading from missing context; no structured aggregation | Sensitive-info leakage via fork, missing permissions, mis-recorded async completion | Forced accept makes an unverified report look successful; shared-set race condition |

**Architecture selection guide (If-Then):**

1. **Does the decomposition structure change from question to question?**
   - If yes (comparative or exploratory research), choose **tool-style delegation** (Open Deep Research, Deep Agents isolated). Always pair it with a code-level concurrency cap.
   - If no (a fixed procedure such as report sections → writing → verification), choose **Graph Node style** (GPT Researcher). It offers higher auditability and reproducibility.
2. **Must the subagent know the context the parent has built up (codebase exploration results, user preferences, earlier decisions, etc.)?**
   - If yes, choose Deep Agents' **fork mode**. Do not change the system prompt; append instructions after the history to preserve the cache prefix. Block parent-only state with an exclusion-key list, and set up a process to update the list whenever a new state key is added.
   - If no, choose **isolated mode** or Open Deep Research-style **standalone delegation messages**. Enforce a writing requirement such as "standalone, at least one paragraph" in the delegation schema's field description.
3. **Does the upper level need to merge, vote on, or detect conflicts in results mechanically?**
   - If yes, set a **response schema as an upfront contract**, as Deep Agents' `structured_response` does. After-the-fact normalization like GPT Researcher PR #1668 breaks again each time a new format appears.
   - If no, that is, if it is enough for a human or the supervisor LLM to read and judge, then **compressed text + ToolMessage return** (Open Deep Research) is the simplest.
4. **Does subagent execution take minutes or more, or need to run alongside the parent conversation?**
   - If yes, choose **async delegation + completion notification** (Deep Agents PR #6853). In that case, you must add defensive logic that classifies "no output" as **suspected failure**, not success.
   - If no, synchronous `gather` is enough. Add a per-subagent timeout to cut off tail latency.
5. **Is it acceptable to emit an unverified result when a revision loop hits its cap?**
   - If output matters most (drafts, internal reports), use a **forced accept** like GPT Researcher, but leave an "unverified" flag on the output.
   - If quality is mandatory (customer-facing, regulated documents), treat hitting the cap as an **explicit failure or a human escalation**.
6. **Do you re-inject earlier conversation or app data into the delegator?**
   - If yes, guarantee structurally that "data is not instructions" through **quoting + escaping + fencing**, as CrewAI does, and set caps on message count, character count, and token budget as well.

---

## 5. Applying It to Your Project (Experiment Design)

### 5-1. Real-world domain scenario: an internal outage root-cause analysis (RCA) agent

We take the example from Section 1, "Find the cause of this outage in the logs, the metrics, and the deploy history," as the experiment target.

- **Input:** One outage ticket (alert time, affected service, symptom description)
- **Tools:** Log search API, metrics query API (time series), deploy history lookup API, runbook search
- **Output:** Top-3 root-cause hypotheses, the evidence for each hypothesis (cited log lines, metric intervals, deploy IDs), and recommended actions
- **Evaluation set:** 60 past outages with written postmortems. The confirmed cause in each postmortem serves as the ground-truth label.
- **Why this domain makes a good experiment target:**
  - The sub-investigations (logs / metrics / deploys) are relatively cleanly separated, which makes the fan-out effect easy to measure.
  - Conversely, many cases such as "error rate spikes right after a deploy" **only reveal their cause when sub-results are cross-referenced**, so the side effects of context isolation show up too.
  - Raw logs are very long, so a single context easily hits the token limit.

### 5-2. Experiment groups

| Group | Setup | Reference pattern |
|---|---|---|
| **A. Baseline** | A single ReAct agent calls all tools directly. When the context limit is exceeded, the oldest tool results are truncated first | — |
| **B. Tool-style fan-out + compressed return** | A supervisor dynamically spawns subagents via an `Investigate(topic, scope)` tool. Concurrency cap of 3; each subagent investigates in an isolated context and returns only a compressed summary as a ToolMessage | Open Deep Research, Deep Agents isolated |
| **C. Graph Node-style fixed pipeline** | A fixed graph: `triage → (logs ∥ metrics ∥ deploys) → correlator → verifier → reporter`. Results accumulate in shared state; the verifier ↔ correlator revision loop is capped at 2 | GPT Researcher |
| **D. Hybrid** | Keep C's graph skeleton, but (1) allow B-style tool fan-out inside each investigation node (cap of 3, recursive delegation forbidden); (2) have every subagent return a **structured response schema**; (3) share a dedup set across investigation nodes (query hashes, log ranges); (4) give only the correlator fork mode, so it can access the full prior investigation history; (5) when a cap is reached, set an `unverified` flag instead of a forced accept | Combination of all four repos |

For D, assume the structured result a subagent returns follows a contract like the one below (an experimental design example, not code from any specific repo).

```python
from pydantic import BaseModel, Field
from typing import Literal

class Evidence(BaseModel):
    source: Literal["log", "metric", "deploy", "runbook"]
    ref: str = Field(description="A re-queryable reference: log query ID, metric panel + time range, deploy ID, etc.")
    excerpt: str = Field(max_length=500)

class Finding(BaseModel):
    hypothesis: str
    confidence: float = Field(ge=0, le=1)
    evidence: list[Evidence]
    status: Literal["ok", "partial", "no_output"]  # Prevents the PR #6853 mis-recording of 'no output = success'
```

- 🧠 **AI Code Inference:** The `ref` field is enforced because the compressed return in B and D has the weakness that "the original cannot be re-referenced" (the Section 4 comparison table). The compromise is to compress, but **keep a pointer back to the original**.

### 5-3. Metrics

| Category | Metric | How to measure |
|---|---|---|
| Quality | Top-1 / Top-3 cause accuracy | Match against the postmortem's confirmed cause (LLM-judge + sample review by two engineers) |
| Quality | Evidence precision | Share of cited `ref`s that actually support the claim when re-queried |
| Quality | Cross-cause detection rate | Accuracy on the subset of outages that require combining two or more sources, such as "deploy + metrics" |
| Cost | Total input/output tokens per outage, cached-token ratio | Aggregate LLM call logs |
| Latency | Wall-clock p50 / p95 | From traces. p95 is for checking the impact of tail latency |
| Stability | Number of rate-limit errors and crashes (recursion limit, etc.) | Error logs |
| Efficiency | Duplicate-query ratio | Identical query hashes / total tool calls |
| Control | Cap-hit rate, recursive-delegation attempts, `unverified` output ratio | Counters |

### 5-4. Hypotheses to verify

- **H1 (fan-out effect):** B will have higher Top-3 accuracy and lower p50 latency than A, but its p95 latency will be similar to or worse than A's. → The slowest investigation (a large log search) holds up the entire `gather` iteration.
- **H2 (side effect of isolation):** B will score lower than C and D on **cross-cause detection rate**. → Isolated subagents cannot see each other's findings, and the supervisor sees only the compressed versions.
- **H3 (structured contract):** D will have higher evidence precision than B, and parsing and duplication errors at the result-merge step will be close to zero. → The schema blocks format conflicts like the one in PR #1668 upfront.
- **H4 (dedup and cost):** Thanks to the shared dedup set, D will have a lower duplicate-query ratio and lower token cost than C. However, the correlator's fork increases input tokens, so if the cache hit rate falls below a certain level, the net gain may vanish.
- **H5 (cap policy):** Compared with C's forced accept, D's `unverified` flag approach will leave accuracy itself unchanged but lower the **rate of wrong answers reported with confidence** (the share of wrong Top-1 results that go out with `ok` status).

- **Decision rule:** Adopt D if it simultaneously achieves Top-3 accuracy at least 5 percentage points above B, token cost within +30%, and p95 latency within +20%. For an organization where cross-cause outages make up less than 20% of all outages, adopting the simpler B may be the reasonable choice.

---

## 6. Applicability Conditions and Remaining Limits

### 6-1. Edge cases

- **Where overflow delegations go:** Open Deep Research splits off `ConductResearch` calls that exceed the cap, but the provided code range does not show what happens to them afterward ([deep_researcher.py (L282-L309)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L282-L309)). When you implement this yourself, **return overflow explicitly as a "not executed" ToolMessage**. That way the supervisor does not mistake the topic for one that was researched. Some APIs reject the next LLM call outright if a tool call is left without a paired response.
- **Race conditions on shared mutable state:** GPT Researcher's `visited_urls` is shared intentionally ([researcher.py (L147-L151)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py#L147-L151)).
  - 🧠 **AI Code Inference:** Even in asyncio's single thread, in the "check then add" window across an `await`, two researchers can pass the same URL at once. If you scale out to multiple processes, the set is not shared at all. Distributed environments need atomic reservation such as Redis `SETNX`.
- **Fork blacklist leaks:** Deep Agents fork works by "copy, then exclude dangerous keys" ([subagents.py (L54-L93)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/subagents.py#L54-L93)). If a team adds a new state key (for example user PII or an auth token) and forgets to update the list, it propagates straight into the fork.
- **Silent failure from forced accept:** GPT Researcher's revision loop switches to accept once it exceeds the cap ([orchestrator.py (L107-L135)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py#L107-L135)). Looking only at the final output, you cannot tell it apart from one that passed the fact check.
- **Information loss in the delegation context:** CrewAI's `context` field is required, but nobody verifies that its content is sufficient ([delegate_work_tool.py (L8-L30)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/tools/agent_tools/delegate_work_tool.py#L8-L30)). If the delegator LLM omits a key constraint (for example, "the production DB is read-only"), the coworker has no way to know it.
- **Mis-recorded async results:** As the PR #6853 review pointed out, if a partial failure is recorded as "success / no output", it may be dropped from later automatic checks forever.

### 6-2. Production checklist

1. **[ ] Dual caps:** Is there a **code-level hard limit** on both fan-out count (concurrency) and loop count (iterations, revisions, recursion depth)? A prompt instruction like "prefer a single agent" is a bias, not a cap.
2. **[ ] A guaranteed response for every delegation call:** Do execution, refusal (recursion block), overflow, timeout, and failure all come back as a **result message matched to the original `tool_call_id`**? Refusals must also be returned as results, as with Deep Agents' `_FORK_RECURSION_REFUSAL`, so the run does not crash.
3. **[ ] Result contract and status field:** Do subagent results have a schema, and do they carry an explicit status such as `ok / partial / no_output / unverified`? Are "no output" and "accepted after hitting the cap" distinguished from success?
4. **[ ] Context-handoff allowlist:** When using fork or shared state, have you considered switching from a blacklist to an **allowlist**? If you keep a blacklist, is "update it when adding a new state key" part of your review checklist?
5. **[ ] Observability:** Do traces record the delegation tree (parent → child call relationships), per-subagent tokens and latency, cap-hit events, and duplicate-query rate? Without them, you cannot re-verify H1–H5 from Section 5 in production.

### 6-3. Remaining limits

- **No lateral communication between subagents:** In all four repos, information flows vertically, parent ↔ child, by default. None addresses a mechanism for sibling subagents to share findings while running (blackboard, message bus). GPT Researcher's `visited_urls` is only a minimal form of sharing for duplicate prevention.
- **No quality verification of compression:** Open Deep Research's `compressed_research` does not carry the raw material upward. The provided code shows no step that verifies whether key evidence was dropped during compression.
- 📌 **Developer Evidence:** For CrewAI's delegation pattern and the reason for Open Deep Research's v2 transition, we could not find design discussion in the collected PRs/Issues. We note again that this chapter's interpretation of those parts is inference based on code comments and structure.

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "Which would you make the default: modeling delegation as a tool call or as a graph node?"

- **Model line of thought:**
  1. **Identify the deciding variables:** First ask, "Does the decomposition structure vary per input?" and "How strong are the audit and reproducibility requirements?"
  2. **Lay out the trade-offs:** The tool style is flexible, but its execution path is probabilistic, so testing and cost prediction are hard. The graph style is predictable, but it forces the same structure whether there are 2 comparison targets or 7.
  3. **Propose a compromise:** The practical default is **"a graph skeleton + tool-style fan-out only inside specific nodes."** Code controls the macro flow (research → verify → report), and only the micro decomposition (what to investigate, and how many) is left to the LLM. This is the same philosophy as Open Deep Research's dual control: "decomposition by the LLM, caps by code slicing."
  4. **How to verify:** Close by saying you would decide by measuring accuracy, p95 latency, and cost together, as in the B / C / D comparison in the Section 5 experiment.

### Q2. "Passing the entire parent conversation to a subagent loses no information. Why isolate it anyway?"

- **Model line of thought:**
  1. **Cost:** Copying the parent history to N subagents multiplies input tokens by N. The reason Deep Agents fork leaves the system prompt unchanged and appends instructions after the history is to **offset this cost with the prompt cache**. This is stated directly in a comment. In other words, a full copy is economical only when the cache prefix can be preserved.
  2. **Quality:** The more irrelevant earlier tool results there are, the more the model gets pulled toward unrelated context. This is also why CrewAI withholds the earlier-turns block entirely from step execution and the observer.
  3. **Security:** PII or credentials in the parent history propagate to less-privileged subagents. Fork's exclusion-key list is the trace of that concern.
  4. **Conclusion:** I would default to isolated + a standalone delegation message, and use fork only when "the context the parent has built up is itself the work material" (for example, a correlator that synthesizes earlier investigation results). Even then, I would evaluate converting the exclusion list into an allowlist.

### Q3. "The writer ↔ fact_checker loop hit its cap. Is it right to force a pass or to fail it?"

- **Model line of thought:**
  1. **State up front that the right answer depends on the domain.** When the cap is exceeded, GPT Researcher switches to accept, avoiding a `recursion_limit` crash and prioritizing output.
  2. **Point out the hidden cost:** The real problem with forced accept is not the pass itself, but that **passed and unverified results become indistinguishable**. Downstream systems and users consume both with the same level of trust.
  3. **Propose a fix:** Separate loop termination from quality judgment. The loop must always end at the cap (to prevent crashes), but attach an `unverified` status and the remaining review comments to the result. For customer-facing deliverables, route that status to a human review queue.
  4. **Add another angle:** Monitor the cap-hit rate itself as a metric. When it rises, don't raise the cap; first suspect that the writer prompt or the fact_checker's judgment criteria have drifted.

### Q4. "Parallel subagents collect the same material twice. How would you prevent that, and what are the side effects of your approach?"

- **Model line of thought:**
  1. **Prevent upfront (decomposition stage):** Steer the supervisor prompt toward non-overlapping sub-topics. This is probabilistic, though, so it offers no guarantee.
  2. **Prevent during execution (shared state):** Share a visited-URL set, as GPT Researcher does. The effect is reliable, but it introduces a **race condition** (the `await` between check and add) and **no sharing across distributed environments**. Supplement it with atomic reservation (distributed lock, `SETNX`).
  3. **Remove after the fact (aggregation stage):** Deduplicate when merging results. But as GPT Researcher PR #1668 shows, deduplication itself breaks when result formats get mixed. A structured result schema is therefore a prerequisite.
  4. **Acknowledge the side effects:** Shared dedup raises **coupling** between subagents. If one subagent claims a URL and then fails, other subagents skip that material, and it may be missing from the results entirely. Showing senior-level depth means saying you would treat "claimed" and "collected" as separate states and use a **lease approach**, releasing the claim if it isn't completed within a set time.
