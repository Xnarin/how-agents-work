---
chapter: "04"
chapter_title: "Tool Calling"
problem_id: "04-01"
title: "When Tools and MCP Servers Grow into the Dozens, Selection Accuracy and Token Efficiency Collapse"
repos: [pydantic-ai, adk-python, swe-agent, openmanus]
tags: [tool-search, defer-loading, progressive-disclosure, mcp, prompt-cache, aci]
---

# Chapter 04. Tool Calling — Problem 01. When Tools and MCP Servers Grow into the Dozens, Selection Accuracy and Token Efficiency Collapse

> **Core question:** How do you pick the right tool out of dozens?

## 1. Problem Statement

A first agent usually starts with 5–10 tools. At that scale, putting every tool's JSON Schema into the `tools` field of each request causes no real trouble. The problems begin when the following conditions pile up.

- **Tool count grows with every MCP server you "plug in":** A single MCP server exposes 10–30 tools. Connect GitHub, Jira, Slack, a DB, and a browser server, and you pass 100 quickly. Once a feature like OpenManus PR #1061 lets you attach "local tools + multiple MCP servers" at the same time, the tool count effectively has no upper bound.
- **Huge server-generated schemas:** Hand-written schemas are short. Schemas auto-generated from OpenAPI and similar specs, however, nest `$ref`s and can reach tens of thousands of characters. A comment in Google ADK's `mcp_tool.py` records a real incident. Server-generated schemas reached about 70,000 characters, and Gemini expands each `$ref` when tokenizing. As a result, **just 18 such tools exceeded the 1,048,576-token input limit**. Tool definitions alone filled the context window.
- **Confusion between tools with similar names and descriptions:** Tools with overlapping names or similar meanings multiply, such as `search_issues` (GitHub) and `search_issues` (Jira), or `query` (Postgres) and `query` (BigQuery). The model picks the wrong tool or mixes up argument schemas.
- **Dynamically changing tool lists:** MCP servers can add or remove tools at runtime. If the tool list hard-coded in the system prompt drifts from reality, the model keeps calling tools that no longer exist.

**Failures that follow if you leave this unaddressed:**

| Symptom | Cause | Result |
|---|---|---|
| Input token explosion | Full schemas re-sent every turn | Higher cost; requests fail outright when the context limit is exceeded |
| Lower selection accuracy | Many candidates and confusingly similar tools | Wrong tool call → retry loop → step budget exhausted |
| Prompt cache collapse | Tool list changes every turn | Lower cache hit rate raises both cost and latency |
| Ghost tool calls | Model remembers removed tools | Repeated "tool not found" errors |

The four open-source projects in this chapter attack the problem at different layers.

- **PydanticAI:** Decides which tools to expose through runtime search.
- **Google ADK:** Lazy-loads at the skill level and caps the lifecycle.
- **SWE-agent:** Curates the exposed tools at configuration time.
- **OpenManus:** Keeps everything exposed, but notifies the model of changes.

## 2. Anatomy of Each Open-Source Approach

### Approach A. PydanticAI — Tool Search: expose `defer_loading` tools only after they are "discovered" via search

- **Execution flow:**
  `Register Tool(defer_loading=True)` → `ToolSearch capability auto-injected` → `Provider branch: if native support (Anthropic, OpenAI Responses), send defer_loading on the wire / otherwise expose a local search_tools function tool` → `Model searches by keyword` → `parse_discovered_tools parses discovered tool names` → `Add those tools to the tool defs of the next request` → `Model makes the actual tool call` → `RawToolArgs → wrap_tool_validate chain → ValidatedToolArgs → wrap_tool_execute chain`

- **Key implementation details:**
  - **Deferral is marked per tool.** A tool with `defer_loading=True` is left out of the initial context. Unmarked tools are always exposed. The result is two tiers: "always-visible core tools + long-tail tools you must search for."
  - **The search strategy is swappable.** The signature is `ToolSearch(strategy=callable | 'bm25' | 'regex')`. You can use the bm25/regex of Anthropic's native tool search, or plug in a custom callable such as embedding search.
  - **Dual path: native and local fallback.** The API (`defer_loading`) is the same either way. If the provider supports tool search, it is handled server-side. If not, PydanticAI injects an ordinary function tool called `search_tools` to emulate the same semantics.
  - **Realtime sessions use the same path.** `realtime/_session.py` reuses the same `ToolManager`, `gate_catalogs`, and `parse_discovered_tools`. Tool-discovery logic does not diverge between normal and realtime execution.
  - **Post-selection stages are intercepted through middleware.** Pre- and post-validation types are separated as `RawToolArgs = str | dict[str, Any]` and `ValidatedToolArgs = dict[str, Any]`. If validation fails, corrective feedback goes back via the `ModelRetry` path. Middleware order is topologically sorted by `CapabilityOrdering` (outermost/innermost, wraps/wrapped_by, requires).
  - **`tool_choice` forces the selection.** It is `'auto' | 'required' | 'none' | list[str]` and is normalized across providers by `resolve_tool_choice`. It applies only to function tools; output tools used for structured output are unaffected.

- **Implementation code:**
  - [abstract.py (L117-L127)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L117-L127) — `RawToolArgs` / `WrapToolValidateHandler` / `WrapToolExecuteHandler` types
  - [abstract.py (L191-L233)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L191-L233) — `CapabilityOrdering` topological sort
  - [_session.py (L136-L139)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/realtime/_session.py#L136-L139) — reuse of `ToolManager` / `gate_catalogs` / `parse_discovered_tools`
  - [toolset.py (L9-L20)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/toolset.py#L9-L20) — the `Toolset` wrapper that supplies a toolset as a capability
  - ※ The collected code links cover the area around capabilities and `ToolManager`. The lines containing the core search algorithm of `ToolSearch` are not in the input data, so its behavior is explained based on the PR #5143 description.

- **Strengths:**
  - Even with hundreds of tools, the initial context stays at roughly the core tools plus a single `search_tools`.
  - Application code (`defer_loading=True`) stays the same when you switch providers.
  - The search strategy is swappable, so for specialized domain vocabulary you can switch to regex or a custom callable.

- **Weaknesses:**
  - On the local fallback path, every discovery changes the tool definition prefix, which **invalidates the prompt cache**.
  - The extra search turn actually adds latency for simple tasks.
  - Search quality caps selection accuracy. A tool with a weak description never surfaces in search.

- **Good fit:** Agents with dozens of MCP servers and function tools or more, that must move across several LLM providers, and whose tools are mostly an "occasionally used long tail."

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - PR #5143 body: "agents with large toolsets can mark tools as defer_loading=True to keep them out of the model's initial context until they're discovered by keyword"
    - PR #5143 review comment (Wh1isper): the local fallback means "each discovery can change the tool-definition prefix ... invalidates the prompt cache"
    - PR #3611: "this only affects function tools ..., not output tools (used internally for structured output)"
    - `CapabilityOrdering` docstring: "the first capability in the list is the outermost layer, wrapping all others"
  - 🧠 **AI Code Inference:**
    - It solves tool selection as a "thin abstraction over provider features." If native tool search exists, it delegates to the server and preserves the cache; if not, it substitutes a local tool with equivalent semantics. Portability comes first and cache efficiency second.
    - `RawToolArgs` admitting `str` appears intended to let a pre-validation hook repair broken JSON strings. The more tools there are, the more arguments mix up schemas, so a post-selection correction path was designed alongside.

### Approach B. Google ADK (Python) — Skill-level lazy discovery (LAZY/EAGER) + active-skill lifecycle caps + MCP output schema size cap

- **Execution flow:**
  `Create SkillToolset (choose discovery mode)` → `LAZY: model calls list_skills/search_skills → load_skill` or `EAGER: skill catalog injected into the system instruction as XML` → `Record active skill name under state key _adk_activated_skill_{agent}` → `Record lifecycle metadata under a separate key _adk_skill_meta_{agent} (activated_in = invocation_id)` → `Each turn, _is_expired decides EPHEMERAL expiry` → `If BOUNDED skills exceed max_active_skills, evict the BOUNDED skill loaded longest ago → replace with _UNLOADED_SKILL_NOTICE`
  The MCP tool side is a separate path: `Serialize outputSchema → if length > _MAX_RESPONSE_JSON_SCHEMA_LENGTH, do not send response_json_schema → warnings deduplicated via LRU (max 1024)`

- **Key implementation details:**
  - **Two options in `SkillDiscoveryMode`:**
    - LAZY spends an extra model turn before the first `load_skill`, but keeps even skill names out of the system instruction.
    - EAGER shows the catalog up front. There is no discovery turn, but the prompt gets larger.
  - **Three lifetimes in `SkillLifecycleMode`:**
    - `PERSISTENT`: once loaded, stays loaded.
    - `BOUNDED`: capped by `max_active_skills`. The default is `_DEFAULT_MAX_ACTIVE_SKILLS = 5`; on overflow, the skill with the oldest load time is evicted first.
    - `EPHEMERAL`: expires when a different `invocation_id` looks it up. It does not expire in `run_live`, however.
  - **Expiry is based on invocation, not time.** Within one user turn (invocation), multiple model steps can keep using the same skill; when the next turn arrives, it is reclaimed.
  - **Eviction is announced explicitly.** The slot of an unloaded skill is replaced with the `_UNLOADED_SKILL_NOTICE` message. This reduces the mistake of the model continuing to call a vanished tool.
  - **`revalidate_skills = False` is the default.** When on, each active skill triggers a registry lookup every turn, and a re-stated skill breaks the prompt cache.
  - **The metadata key is separate.** `_adk_skill_meta_{agent}` is deliberately placed outside the `_adk_activated_skill_` prefix, because other consumers scan for that prefix.
  - **MCP output schemas are capped.** An outputSchema exceeding `_MAX_RESPONSE_JSON_SCHEMA_LENGTH = 16 * 1024` (16KB) is not sent to the model. The warning for the same tool is emitted only once, tracked by an LRU of `_MAX_WARNED_OUTPUT_SCHEMA_DROPS = 1024` entries.
  - Other safety limits: `_MAX_SKILL_PAYLOAD_BYTES = 16 MB`, `_DEFAULT_SCRIPT_TIMEOUT = 300`, `_MAX_GENERATED_ARTIFACT_BYTES = 5 MiB`, `_MAX_GENERATED_ARTIFACTS_COUNT = 50`.

- **Implementation code:**
  - [skill_toolset.py (L107-L156)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L107-L156) — active-skill state key, `SkillLifecycleMode` (PERSISTENT/BOUNDED/EPHEMERAL)
  - [skill_toolset.py (L159-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L159-L231) — `SkillLifecycleConfig`, `max_active_skills` validation, metadata key separation, `_is_expired`
  - [skill_toolset.py (L234-L251)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L234-L251) — `SkillDiscoveryMode` (LAZY/EAGER) trade-offs
  - [mcp_tool.py (L80-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_tool.py#L80-L93) — `_MAX_RESPONSE_JSON_SCHEMA_LENGTH` and the warning LRU

- **Strengths:**
  - You can choose between discovery cost (LAZY) and prompt cost (EAGER) based on the nature of the catalog.
  - The cap on active tools (BOUNDED) structurally prevents tools from piling up and eating the context in long sessions.
  - Active state lives in session state, so resuming a session restores the set of loaded tools.
  - A hard limit stops a single oversized schema from blowing up the entire request.

- **Weaknesses:**
  - LAZY needs one extra model turn before the first load.
  - BOUNDED eviction is based on load time, so a frequently used skill that was loaded early can be pushed out first.
  - When an output schema is dropped, the model must interpret results without knowing their structure.

- **Good fit:** Attaching dozens of skills and MCP servers to one agent where long sessions must protect both the context window and prompt cache efficiency.

- **Design intent, separated:**
  - 📌 **Developer Evidence:** (No explicit mention in the collected PR/Issue data. The following comes from code comments and docstrings.)
    - `mcp_tool.py` comment: "Server-generated schemas reach about 70,000 characters and Gemini expands each $ref when tokenizing, so eighteen such tools exceeded its 1,048,576-token input limit."
    - LAZY docstring: "Costs a model turn before the first load_skill, and keeps the system instruction free of skill names. Preferable for a large or changing catalog."
    - `revalidate_skills` description: "Off by default: a registry lookup per active skill per turn, and re-stating one invalidates the prompt cache."
    - `_skill_lifecycle_state_key` docstring: "Deliberately not under the _adk_activated_skill_ prefix: consumers elsewhere scan for that prefix"
  - 🧠 **AI Code Inference:**
    - It splits "what to expose" (discovery) and "how long to keep it" (lifecycle) into two orthogonal axes. Most frameworks address only the former; ADK uses the latter to handle active tools growing monotonically in long sessions.
    - Basing EPHEMERAL expiry on `invocation_id` looks like a balance point: preserve multi-step accuracy within a turn while reclaiming tokens at turn boundaries.
    - Turning `revalidate_skills` off by default reveals an operating philosophy that favors cache stability over consistency.

### Approach C. SWE-agent — "Configuration-time curation" instead of runtime search: YAML bundles + `hidden_tools` + schema and docs generated from a single definition

- **Execution flow:**
  `Collect ToolConfig.commands: add BASH_COMMAND if enable_bash_tool` → `From each Bundle (config.yaml) commands, exclude hidden_tools` → `On duplicate names, raise ValueError including the source file` → `Static validation via Command.validate_arguments` → `Parser branch: FunctionCallingParser → get_function_calling_tool() builds the OpenAI function schema / text parser → generate_command_docs injects command_docs into the system prompt` → `Before execution, blocklist / blocklist_standalone / block_unless_regex filters` → `On block, feedback via blocklist_error_template`

- **Key implementation details:**
  - **The primary way to reduce tool count is bundle composition.** Only the bundles needed for a task type go into `ToolConfig`, and even within a bundle, `hidden_tools` hides some commands from the model.
  - **Name collisions are handled fail-fast.** If bundles contain commands with the same name, loading fails **at configuration load time** with a `ValueError` carrying the source file paths. This blocks at the root the situation where the model confuses same-named tools at runtime.
  - **Schemas are statically validated.** `validate_arguments` checks whether required arguments come after optional ones, duplicate argument names, conformance to `ARGUMENT_NAME_PATTERN = r'[a-zA-Z_][a-zA-Z0-9_-]*'`, and whether `invoke_format` keys match the arguments.
  - **One definition produces two outputs.** From the same `Command`, it generates both a `{type: function, parameters: {properties, required, enum}}` schema and the text `command_docs`.
  - **It enforces a non-interactive environment (ACI).**
    - `blocklist = ['vim','vi','emacs','nano','nohup','gdb','less','tail -f','python -m venv','make']`
    - `blocklist_standalone = ['python','python3','ipython','bash','sh',...,'su']`
    - `block_unless_regex = {'radare2': ..., 'r2': ...}` (requires the `-c` option)
    - `env_variables = {PAGER: cat, MANPAGER: cat, GIT_PAGER: cat, LESS: -R, PIP_PROGRESS_BAR: off, TQDM_DISABLE: 1}`

- **Implementation code:**
  - [tools.py (L29-L72)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L29-L72) — `ToolFilterConfig` blocklists and regex exceptions
  - [tools.py (L94-L104)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L94-L104) — `env_variables` disabling pagers and progress bars
  - [tools.py (L167-L224)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L167-L224) — `commands` / `tools` / `model_post_init`: bundle collection, duplicate detection, schema and doc generation
  - [bundle.py (L17-L57)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/bundle.py#L17-L57) — `Bundle` config.yaml loading and `hidden_tools` filter
  - [commands.py (L133-L205)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L133-L205) — `get_function_calling_tool` / `validate_arguments`
  - [commands.py (L209-L223)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L209-L223) — default `BASH_COMMAND` definition

- **Strengths:**
  - The tool list is fixed throughout the run, so the prompt cache is the most stable of the four.
  - Faulty tool definitions and name collisions are caught before deployment.
  - It supports both function-calling models and text-parser models with the same tool set.

- **Weaknesses:**
  - With no dynamic search, a large bundle brings back the expose-everything problem.
  - A hidden tool cannot be brought back at runtime.
  - The blocklist is prefix-string based, so aliases or subshells can bypass it, and legitimate commands like `make` get blocked too.

- **Good fit:** Sandboxed coding agents whose task domain (code editing, repository exploration) is clear and whose required tool set a human can design in advance.

- **Design intent, separated:**
  - 📌 **Developer Evidence:** (No explicit mention in the collected PR/Issue data. The following comes from code docstrings and templates.)
    - `ToolFilterConfig` docstring: "Filter out commands that are blocked by the environment (for example interactive commands like `vim`)."
    - `parsing.py` module docstring: "If you do not use the FunctionCallingParser, you need to include documentation about the available tools in your system prompt ... {{command_docs}}" (the docstring cites #1130)
    - `command_cancelled_timeout_template`: "A common source of this error is if the command is interactive or requires user input"
  - 🧠 **AI Code Inference:**
    - SWE-agent does not solve "choosing among many tools" at runtime. It sidesteps it with an ACI philosophy: **expose only a small number of well-designed tools in the first place**. The pressure for tool count to grow is absorbed by `bash` alone; a general-purpose shell stands in for the long-tail tools.
    - Treating name collisions as exceptions rather than warnings suggests a judgment that confusion between similar tools is a failure that is very hard to debug at runtime.
    - Environment-variable tweaks like `PAGER=cat` normalize output without adding a tool wrapper. It is a low-cost improvement that does not grow the tool count.

### Approach D. OpenManus — Keep everything exposed, but diff the MCP schema every N steps and announce changes as system messages

- **Execution flow:**
  `initialize → connect_sse or connect_stdio(tool_name_prefix=...)` → `available_tools = mcp_clients` → `Run initial _refresh_tools, add 'Available MCP tools' and server instructions to the system message` → `think: FINISHED if there is no session or no tool_map` → `If current_step % _refresh_tools_interval == 0, run _refresh_tools and compute added/removed/changed` → `added/removed are added to memory as Message.system_message; changed is only logged` → `If tool_map is empty, treat it as server shutdown and terminate` → `Delegate to ToolCallAgent via super().think()` → `_should_finish_execution is True only when the name is 'terminate'`

- **Key implementation details:**
  - `_refresh_tools_interval = 5`: every 5 steps, it re-fetches schemas through a `list_tools` round trip. Between refreshes, stale information persists for up to 4 steps.
  - `MCPAgent.max_steps = 20`, and the default for `connection_type` is `'stdio'`.
  - The `tool_schemas` field tracks the previous schemas to compute the diff.
  - If all tools disappear, the server is considered shut down. The code comment reads "All tools removed indicates shutdown".
  - The `tool_name_prefix` option is a device for avoiding name collisions across multiple servers. `BrowserAgent` connects with `command='uvx'`, `args=['browser-use','--cli-mcp']`, `tool_name_prefix=False` and adds a `Terminate` tool.
  - **There is no tool filtering or search mechanism.** Every connected MCP tool is exposed on every call.

- **Implementation code:**
  - [mcp.py (L29-L37)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L29-L37) — `max_steps`, `tool_schemas`, `_refresh_tools_interval`, `special_tool_names`
  - [mcp.py (L39-L100)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L39-L100) — `initialize`: per-connection-type connect, tool list and server instructions injection
  - [mcp.py (L102-L147)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L102-L147) — `_refresh_tools`: schema diff and add/remove notifications
  - [mcp.py (L149-L172)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L149-L172) — `think` / `_should_finish_execution`
  - [browser.py (L83-L114)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/browser.py#L83-L114) — `BrowserAgent`'s prefix-free MCP connection and Terminate addition

- **Strengths:**
  - A tool set that changes at runtime is reflected without a restart.
  - Additions and removals are explicitly communicated to the LLM, reducing ghost tool calls.
  - It detects server shutdown and terminates cleanly.

- **Weaknesses:**
  - It has no countermeasure as tool count grows, so it suffers the token and accuracy problems head-on.
  - Schema changes (changed) are not announced to the LLM, so calls can fail against a changed argument schema.
  - Notification system messages keep accumulating in memory.

- **Good fit:** Agents connecting to a small number (1–3) of MCP servers whose tools are added and removed dynamically. In this chapter's experiment, it works well as the **Baseline**.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - `mcp.py` comments: "Track tool schemas to detect changes", "Refresh tools every N steps", "All tools removed indicates shutdown"
    - PR #1061: "mcp clients to support multiple mcp servers instead of one", "allow manus agent to connect to mcp servers whilst keeping the local tool set"
  - 🧠 **AI Code Inference:**
    - Refreshing every N steps rather than every step is a compromise between the `list_tools` round-trip cost and information freshness.
    - OpenManus prioritized "**whether the displayed list matches reality**" over "which tools to show." But PR #1061 enabled multi-server connections, setting only the preconditions for the tool-count problem; no countermeasure exists yet.
    - Setting `tool_name_prefix=False` in `BrowserAgent` is presumed to preserve original tool names such as `browser_exec` as written in the prompt. A prefix prevents collisions, but it hurts prompt engineering and name stability.

## 3. Tracing the Issue · PR Decision-Making

### 3-1. PydanticAI PR #5143 — Native Tool Search and the local fallback

```mermaid
flowchart LR
  A["Problem raised: large toolsets occupy the initial context (#4167, #4566, referenced in the PR body)"] --> B["Existing limit: every tool def sent on every request"]
  B --> C["Alternative: defer_loading marker + keyword discovery"]
  C --> D["Adopted PR #5143: native tool search (Anthropic bm25/regex, OpenAI Responses) + local search_tools fallback"]
  D --> E["Review finding: local path changes the tool-def prefix, invalidating the prompt cache"]
  E --> F["Decision: handle via documentation, split the proxy approach into a separate issue"]
```

- Link: [PR #5143](https://github.com/pydantic/pydantic-ai/pull/5143)
- 📌 **Developer Evidence:** The PR started from the problem that large toolsets occupy the initial context (#4167, #4566). The solution was to auto-inject a `ToolSearch` capability that handles `defer_loading` tools through native tool search and falls back to a local `search_tools` tool for unsupported providers. Reviewer Wh1isper pointed out that the local path means "each discovery can change the tool-definition prefix ... invalidates the prompt cache". Maintainer DouweM decided to document this and to discuss the proxy approach in a separate issue.
- 🧠 **AI Code Inference:** This decision puts "works on every provider" ahead of "optimal on every provider." That the proxy approach (keep tool definitions fixed and dispatch real tools through a single proxy tool) was pushed to a separate discussion means a cache-preserving fallback is still an open problem.
- **Remaining limitation:** Prompt cache invalidation on the local fallback path.

### 3-2. PydanticAI PR #3611 — Unifying `tool_choice`

```mermaid
flowchart LR
  A["Problem: users cannot control tool_choice, only per-provider extra_body workarounds"] --> B["Add ModelSettings.tool_choice + resolve_tool_choice normalization"]
  B --> C["Scope decision: apply to function tools only, keep output tools"]
  C --> D["Absorb provider differences: Bedrock 'none' handled silently via tool filtering, warnings kept where only a single tool can be forced"]
  D --> E["Remaining limit: with Anthropic thinking enabled, 'required' and forcing a specific tool are impossible; docs TODO"]
```

- Link: [PR #3611](https://github.com/pydantic/pydantic-ai/pull/3611)
- 📌 **Developer Evidence:** "this only affects function tools ..., not output tools (used internally for structured output)". For Bedrock's `'none'`, they chose to filter tools and handle it silently rather than emit a warning. The force-tool logic was split into a separate PR.
- 🧠 **AI Code Inference:** `tool_choice: list[str]` becomes a means of enforcing the candidate set narrowed by search as a **hard constraint**. Combining search (a soft filter) with `tool_choice` (a hard filter) can reduce the failure where a tool is discovered but the model picks an unrelated core tool anyway. The restriction that it cannot be used together with Anthropic thinking mode narrows the scope of this combination, however.

### 3-3. PydanticAI PR #3826 — Delivering multimodal tool results (for reference)

- Link: [PR #3826](https://github.com/pydantic/pydantic-ai/pull/3826)
- 📌 **Developer Evidence:** Splitting multimodal tool results into a `UserPromptPart` triggered the error "tool_use ids were found without tool_result blocks" on Bedrock/Anthropic. The fix was to leave the multimodal content in `ToolReturnPart.content` and let each model adapter handle it. Only OpenAI Chat splits it at the model layer.
- 🧠 **AI Code Inference:** This is not directly related to tool selection. It does teach a lesson, though: if the 1:1 pairing of tool calls and results is not kept in line with the provider protocol, protocol errors grow the more tools you use.

### 3-4. OpenManus PR #1061 — Multi-MCP-server support

```mermaid
flowchart LR
  A["Problem: MCP client supports only a single server, cannot use local tools and MCP tools together"] --> B["Adopted PR #1061: multiple servers + keep local tools + automatic config loading"]
  B --> C["Result: structural cap on tool count removed"]
  C --> D["Remaining limit: no countermeasure for selection accuracy as tool count grows"]
```

- Link: [PR #1061](https://github.com/FoundationAgents/OpenManus/pull/1061)
- 📌 **Developer Evidence:** "mcp clients to support multiple mcp servers instead of one", "allow manus agent to connect to mcp servers whilst keeping the local tool set". It was approved (LGTM).
- 🧠 **AI Code Inference:** It expands connectivity first and defers selectivity, an order common in early-stage frameworks. The `tool_name_prefix` option only prevents name collisions, so "no collisions, but far too many candidates" becomes the default state. As connected servers increase, the symptom table in Section 1 (input token explosion, lower selection accuracy) reproduces exactly.
- **Remaining limitation:** There is no tool search, filtering, or lifecycle management, and schema changes (changed) are not announced to the LLM.

### 3-5. Connecting the four projects' decisions in one line

```mermaid
flowchart LR
  A["OpenManus: secure connectivity (multi-MCP + change notification)"] --> B["SWE-agent: fix the exposed set at configuration time (curation + fail-fast)"]
  B --> C["PydanticAI: decide the exposed set via runtime search (defer_loading + ToolSearch)"]
  C --> D["Google ADK: manage exposure plus retention period (LAZY/EAGER + BOUNDED/EPHEMERAL + schema cap)"]
  D --> E["Open problem: cache-preserving dynamic exposure (proxy approach split out of the PR #5143 review)"]
```

- 🧠 **AI Code Inference:** This sequence is ordered not chronologically but by **the depth of the layer at which each project handles the problem**. The wall all four projects hit is that "changing the exposed set dynamically breaks the prompt cache." The problem recurs in three places:
  - The cache invalidation raised in the PydanticAI review
  - ADK's decision to default `revalidate_skills = False`
  - SWE-agent's static pinning strategy

  Ultimately, the essence of this problem is a **two-dimensional optimization of "selection accuracy vs. cache stability."**

## 4. Technical Comparison and Selection Criteria

| Criterion | PydanticAI (Tool Search) | Google ADK (Skill Lifecycle) | SWE-agent (Config-time curation) | OpenManus (Full exposure + notification) |
|---|---|---|---|---|
| When the exposed set is decided | Runtime (model searches by keyword) | Runtime (LAZY discovery or EAGER catalog) | Config load time (YAML bundles) | Connection time (all MCP tools) |
| Exposure-reduction mechanism | Per-tool `defer_loading=True` | Per-skill `load_skill` | Bundle selection + `hidden_tools` | None |
| Active tool lifecycle | Kept after discovery (no cap documented) | PERSISTENT / BOUNDED (default 5) / EPHEMERAL | Fixed for the whole run | Kept while the server provides it |
| Prompt cache stability | High on the native path; breaks on each discovery in the local fallback | High at the default (`revalidate_skills=False`); varies on eviction | Highest (list is immutable) | Varies only when tools change, but the prefix itself is huge |
| Extra turn cost | 1+ search turns | LAZY: 1 turn before first load; EAGER: 0 turns | 0 turns | 0 turns (`list_tools` round trip every 5 steps) |
| Name-collision handling | No documented dedicated mechanism (per input data) | Indirect separation via skill namespaces | Config-time `ValueError` (fail-fast) | `tool_name_prefix` option |
| Huge-schema defense | Indirect, via deferred loading | `_MAX_RESPONSE_JSON_SCHEMA_LENGTH` (16KB) hard limit | Short human-written schemas + static validation | None |
| Handling dynamic tool changes | Reflected in the next request's tool defs | Active set restored via session state | Unsupported (restart required) | N-step diff + system-message notification |
| Post-selection correction | `wrap_tool_validate` → `ModelRetry` | (Outside the input data) | Static `validate_arguments` + blocklist feedback | None |
| Provider portability | High (native/local dual path) | Gemini-centric | High (function calling / text parser) | OpenAI-compatible-centric |
| Implementation/operational complexity | Medium | High | Low | Low |

### If-Then Architecture Selection Guide

- **If** you have 20 or fewer tools and a fixed task domain,
  **Then** use SWE-agent-style static curation. There is no reason to pay the cost of search turns and cache churn. Instead, put duplicate-name fail-fast and static schema validation in CI.
- **If** you have dozens to hundreds of tools, most of them an occasionally used long tail, and need to support several providers,
  **Then** use PydanticAI-style `defer_loading` + Tool Search. Always expose core tools and defer only the long tail. Where possible, route preferentially to providers with native tool search to avoid cache invalidation.
- **If** active tools keep accumulating and eating the context in long sessions (dozens of turns or more),
  **Then** add ADK's lifecycle axis. Apply EPHEMERAL if the unit of work changes every turn, and BOUNDED if the number of skills used concurrently is limited to a few.
- **If** an external MCP server exposes OpenAPI auto-generated schemas,
  **Then** set a **hard schema-size limit** first, regardless of tool count. As in the ADK case, where 18 tools blew past the 1M-token limit, size blows up before count does.
- **If** tools are frequently added and removed at runtime,
  **Then** add OpenManus-style diff notification. But include changed (argument schema changes) among the notified events, and compress notification messages to the latest one to prevent memory accumulation.
- **If** you narrow candidates with search and the model still often picks an unrelated core tool,
  **Then** hard-constrain the candidate set with `tool_choice: list[str]`. Check, however, the PR #3611 constraint that this forcing is impossible in Anthropic thinking mode.

## 5. Applying It to Your Project (Experiment Design)

### 5-1. Real-world domain scenario

Assume an **internal engineering operations (DevOps / on-call) agent**. The connection targets and tool scale are as follows.

- **6 MCP servers:** GitHub (~30), Jira (~20), Slack (~10), Postgres (~8), BigQuery (~8), and an internal monitoring server (OpenAPI auto-generated, ~40)
- **Local function tools:** ~10
- **Total:** about **126**

User requests mix two types.

- **One-shot requests:** "Find yesterday's incident ticket and related PRs and summarize them in the Slack on-call channel"
- **Long-session requests:** A single session, such as an incident investigation, runs 30 turns or more.

This scenario deliberately includes tool pairs with high confusion risk.

- `search_issues` (GitHub ↔ Jira)
- `query` (Postgres ↔ BigQuery)

Some of the monitoring server's auto-generated schemas exceed 30KB per individual tool.

### 5-2. Experiment groups

| Group | Configuration | Reference implementation |
|---|---|---|
| **A. Baseline** | Expose all 126 tools on every request, tool-list diff notification every 5 steps, per-server name prefixes | OpenManus `MCPAgent` |
| **B. Runtime search** | Only 8 core tools always exposed, the rest `defer_loading=True`, BM25 search (natively supporting providers preferred) | PydanticAI `ToolSearch` |
| **C. Lazy skills + lifecycle** | Group skills by server with LAZY discovery, BOUNDED (`max_active_skills=3`), drop output schemas over 16KB | ADK `SkillToolset` |
| **D. Hybrid** | ① Config-time curation (duplicate-name fail-fast + static schema validation + size cap) ② Core always exposed + long tail via `defer_loading` search ③ BOUNDED lifecycle for active tools ④ Hard-constrain search results with `tool_choice: list[str]` ⑤ Notifications including schema changed | Combination of all four projects |

```mermaid
flowchart LR
  S["Config load: duplicate-name fail-fast + schema size cap"] --> C["Core tools always exposed"]
  S --> L["Long-tail tools defer_loading"]
  L --> Q["search_tools / native tool search"]
  Q --> K["Activate discovered tools (BOUNDED cap)"]
  K --> T["tool_choice hard constraint on candidate set"]
  T --> V["ModelRetry correction on validation failure"]
  M["MCP diff: added/removed/changed"] --> K
```

🧠 **AI Code Inference:** Each component of D is drawn from the mechanisms dissected in this chapter. However, the input data contains no case of a single framework providing this combination out of the box. D is therefore a **design that requires you to write the glue code yourself**. In particular, layering ③ (lifecycle) on top of PydanticAI requires implementing the eviction logic for discovered tools yourself.

### 5-3. Evaluation dataset and metrics

- **Dataset:** 300 tasks extracted from real on-call logs. Each task is labeled with a gold tool sequence.
  - 30% tasks that induce confusion pairs
  - 20% long sessions of 30+ turns
  - 10% tasks that inject MCP server tool additions/removals mid-run

| Metric | Definition | Purpose |
|---|---|---|
| Tool Selection Accuracy | Share of calls at each step that match the gold tool | Selection accuracy |
| Argument Validity Rate | Share of first calls that pass schema validation | Measures schema confusion |
| Task Success Rate | Share of tasks whose final result meets the judging criteria | End-to-end quality |
| Input Tokens / Task | Cumulative input tokens per task | Token efficiency |
| Prompt Cache Hit Rate | Share of input tokens served from cache | Cache stability |
| Turns / Task, p95 Latency | Including search and retry turns | Latency cost |
| Ghost Tool Call Rate | Share of calls to nonexistent or evicted tools | Handling of dynamic changes |

### 5-4. Hypotheses

- **H1 (tokens):** Input tokens per task for B, C, and D drop by 60% or more relative to A, because the monitoring server's huge schemas no longer sit in the always-exposed set.
- **H2 (accuracy):** On confusion-pair tasks, D's Selection Accuracy is higher than B's. The rationale is the `tool_choice` hard constraint and prefix-based name separation.
- **H3 (cache):** B's local fallback path **may show** a lower cache hit rate than A, because the prefix changes on each discovery (the PR #5143 review finding). On the native tool search path, this drop is not expected.
- **H4 (long sessions):** In sessions of 30+ turns, C and D keep the active tool count at or below the cap. Late-turn input tokens are therefore flatter than B's. In exchange, Turns/Task rises slightly because evicted tools must be reloaded.
- **H5 (dynamic changes):** D, which includes changed notifications, has a lower Ghost / schema-mismatch call rate than A, because A only logs changed.

**Rejection condition:** If, on one-shot tasks (1–2 tools used), p95 latency for B, C, and D rises by 30% or more over A with no success-rate gain, apply a routing rule for that segment: "static curation below a tool-count threshold."

## 6. Applicability and Remaining Limitations

### 6-1. Edge cases

- **Tools that search never surfaces:** Tools with short descriptions or only domain abbreviations get missed by BM25 search. In that case, the ceiling on selection accuracy is set not by the model but by **tool description quality**.
- **Eviction of frequently used tools that were loaded early:** ADK's BOUNDED evicts by load time, so a core skill loaded early in the session can be pushed out first. Whether to switch to LRU (by recent use) is your call.
- **Misinterpretation after an output schema is dropped:** When the 16KB cap removes `response_json_schema`, the model parses the response without knowing its structure. It may misread nested fields.
- **Stale lists between refresh intervals:** With OpenManus's 5-step interval, a removed tool can remain in the list for up to 4 steps. Call failures in this window must be absorbed by retries.
- **Thinking mode vs. hard constraints:** With Anthropic thinking enabled, `tool_choice`'s `'required'` and forcing a specific tool are impossible. Hybrid D's ④ is neutralized.

### 6-2. Production checklist

1. **[ ] Are tool definitions statically validated in CI?** Duplicate names, argument-name patterns, required/optional argument order, and the per-schema size cap must be caught fail-fast before deployment. See SWE-agent's `validate_arguments` and duplicate-name `ValueError`, and ADK's 16KB cap.
2. **[ ] Is the prompt cache hit rate on a dashboard alongside tool-configuration changes?** Introducing dynamic exposure can let a cache collapse offset the cost savings, so token counts and cache hit rate must be observed **together**.
3. **[ ] Is there a cap on active tools, and is eviction announced to the model?** In long sessions, leaving an eviction notice like `_UNLOADED_SKILL_NOTICE` is what prevents ghost tool calls.
4. **[ ] Are all MCP server tool changes (added/removed/changed) detected and announced?** If changed is only logged, argument schema mismatches show up as failures of unknown cause.
5. **[ ] Is there a correction path when selection fails?** Return validation failures as structured feedback such as `ModelRetry`, and cap the retry count to prevent loops that exhaust the step budget.

### 6-3. Remaining limitations

- **Cache-preserving dynamic exposure is still an open problem.** The proxy approach raised in the PR #5143 review was split off for separate discussion. This approach keeps tool definitions fixed and dispatches real tools through a single proxy tool.
- 📌 **Developer Evidence:** That the proxy approach was split into a separate issue is confirmed by the PR #5143 review decision.
- 🧠 **AI Code Inference:** The proxy approach preserves the cache but hides the real tools' argument schemas behind the proxy. It would also likely forfeit the benefit of the provider's native strict schema validation. As things stand, you must give up either "cache stability" or "schema precision."

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "With 100 tools, couldn't you just use embedding search and inject only the top-k? Why design it so elaborately?"

**Model line of reasoning:**
1. **Where to agree:** Top-k retrieval is effective for the token problem. PydanticAI can also plug in embedding search via `ToolSearch(strategy=callable)`.
2. **Missed cost ① Prompt cache:** If top-k changes with every user query, the tool definition prefix differs each time and the cache breaks. This is exactly the problem the PR #5143 review pointed out. Token count falls, but cache misses can actually raise cost and latency.
3. **Missed cost ② Recall failure:** If you search from the first query alone, you miss tools that become necessary midway through the task. That is why "a tool the model searches with when needed (`search_tools`)" is more robust for multi-step work than "upfront top-k injection."
4. **Conclusion:** Expose core tools in a fixed set to protect the cache. Let the model drive search only for the long tail, and prefer providers with native tool search. This is the compromise across the three axes of accuracy, tokens, and cache.

### Q2. "Why did ADK base active-skill expiry on `invocation_id` rather than time? What would you do?"

**Model line of reasoning:**
1. **Problem with time-based expiry:** Depending on how fast the user responds, the same task may or may not expire. Behavior becomes non-deterministic, making reproduction and testing hard.
2. **Advantage of invocation-based expiry:** Multiple steps within a single user turn can keep using the same skill, preserving accuracy. Tokens are reclaimed at the turn boundary. The lifetime matches the semantic unit of work.
3. **Limitation:** If a user continues the same task across turns with something like "do that thing again," reload costs arise. That is why ADK offers PERSISTENT and BOUNDED as well. It never expires in `run_live`, apparently because turn boundaries are ambiguous in realtime sessions.
4. **My choice:** Measure the domain's task patterns from logs. If the rate at which the same skill is reused on the next turn is high, combine BOUNDED with last-use-based eviction (LRU); if low, use EPHEMERAL. The decision should rest on data.

### Q3. "Which is better: SWE-agent's strategy of exposing few tools and delegating to `bash`, or having many dedicated tools and searching them?"

**Model line of reasoning:**
1. **Strengths of bash delegation:** The tool list is fixed, so the cache is the most stable. The selection problem shifts from "which tool" to "which command," and models have rich prior knowledge of shell commands.
2. **Costs of bash delegation:** Safety and observability suffer. SWE-agent's `blocklist`, `blocklist_standalone`, `block_unless_regex`, and even `PAGER=cat` are attempts to contain the risks of a general-purpose shell after the fact. Being prefix-string based, they can be bypassed with aliases or subshells. Structured argument validation and permission separation are also hard.
3. **Decision criterion:** For reversible work inside a sandbox (editing code, running tests), bash delegation wins. For work with side effects on external systems (payments, closing tickets, sending messages), dedicated tools must enforce schemas, permissions, and audit logs.
4. **Conclusion:** Split by "blast radius of side effects." A realistic design is two-tier: reversible areas go to general-purpose tools, irreversible areas to dedicated tools and search.

### Q4. "An MCP server changed a tool schema at runtime, and the model fails by calling with the old schema. Where do you start fixing it?"

**Model line of reasoning:**
1. **Detection layer:** OpenManus announces only added/removed to the model and merely logs changed. First, include changed among the notified events, then decide whether to shorten the refresh interval (5 steps) or switch to event-based notifications. Shortening the interval raises the `list_tools` round-trip cost, so weigh the trade-off.
2. **Exposure layer:** The changed schema must be reflected immediately in the next request's tool defs. Accept the cache break from the prefix change as the price of consistency. This is the opposite direction from ADK defaulting `revalidate_skills` to off, so choose the policy according to how often schemas change.
3. **Correction layer:** On validation failure, return a correction message containing the latest schema via a `ModelRetry`-style path. That recovers in one retry. Keep only the latest one so stale-schema warnings do not accumulate in memory.
4. **Root-cause fix:** On the server-contract side, require tool schemas to be versioned. Have breaking changes ship under a new tool name. Preventing the problem through the contract costs less to operate than handling it at runtime.
