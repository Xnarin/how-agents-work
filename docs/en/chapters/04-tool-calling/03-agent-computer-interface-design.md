---
chapter: "04"
chapter_title: "Tool Calling"
problem_id: "04-03"
title: "How to Design Tool Interfaces (ACI) and Output Formats So the LLM Doesn't Make Mistakes"
repos: [aider, swe-agent, openmanus, adk-python]
tags: [ACI, edit-format, error-as-observation, tool-schema, lint-reflection, context-budget]
---

# Chapter 04. Tool Calling — Problem 03. How to Design Tool Interfaces (ACI) and Output Formats So the LLM Doesn't Make Mistakes

> **Core question:** How do you pick the right tool out of dozens?
> (Sub-question for this section: once the tool is chosen, how do you design the interface so the LLM **calls it correctly** and **doesn't misread the result**?)

## 1. Problem Statement

Even when tool selection (04-01) is correct, agents still fail often. The cause is usually not the tool itself but the **interface between the tool and the LLM**, the ACI (Agent-Computer Interface). If you expose a CLI or API built for humans as-is, the same failures keep recurring.

| Failure type | Trigger | Consequence if ignored |
|---|---|---|
| **Edit format collapse** | The LLM gets whitespace, fences, or markers slightly wrong in a unified diff or search/replace block, and the parser fails to recognize the block | Edit not applied → same edit retried → token cost rises, and the user feels "the AI talks but never fixes anything" |
| **Interactive process hang** | Running a command that waits for input: `vim`, `less`, `git log` (pager), a `python` REPL | A single step is blocked until the command timeout → consecutive timeouts end the episode |
| **Output noise flood** | `pip install` progress bars, `tqdm` output, stack traces thousands of lines long | Context window pollution, the key error line gets diluted, cost explodes |
| **Exception propagation from tool errors** | Malformed JSON arguments, nonexistent tool names, internal tool exceptions | The loop crashes, or the LLM repeats the same call without knowing why it failed (Doom Loop) |
| **Token explosion from the schema itself** | Huge auto-generated `outputSchema` from MCP servers, verbose tool descriptions | Attaching just a few tools exceeds the model's input limit → the request itself is rejected |
| **History imitation** | Output in a different format from an earlier turn remains in the conversation | The LLM disobeys the system prompt and imitates the old format → parse failure |

In short, ACI design has four axes to address:

- **Input axis:** call and edit formats that are easy for the LLM to generate
- **Environment axis:** an execution environment the agent can't get trapped in
- **Feedback axis:** returning failures in a form the LLM can fix
- **Budget axis:** caps that keep tool definitions and outputs from eating the context

Each of the four repos in this document emphasizes a different axis.

---

## 2. Anatomy of Each Open-Source Solution

### Approach A. Aider — "Per-model edit format polymorphism + a reflection loop with structured lint feedback"

Instead of native tool-calling JSON, Aider treats **text edit formats** (`whole`, `diff`, `diff-fenced`, `editor-diff`, `editor-diff-fenced`, etc.) as first-class ACI. After an edit is applied, lint results are fed back not as human-oriented logs but as **structured context the LLM can read easily**.

**Flow ① Selecting an edit format**

`Coder.create(edit_format)` → if `edit_format` is None, use `main_model.edit_format` → iterate over `coders.__all__` and instantiate the matching Coder subclass (otherwise `UnknownEditFormat(valid_formats)`) → if the format changed, summarize `done_messages` with `summarizer.summarize_all` → carry files, read-only files, commit hashes, cost, and token stats over to the new Coder

**Flow ② Lint reflection loop**

Apply edit → `Linter.lint(fname)` → detect language via `filename_to_lang` → for Python, `py_lint` = `basic_lint` (tree-sitter) + `lint_python_compile` + `flake8_lint` (fatal codes only) → extract `file:line` with `find_filenames_and_linenums` → render with `tree_context(..., loi_pad=3, mark_lois=True)` → re-query the LLM with the message `"# Fix any errors below, if possible."` (while `num_reflections < max_reflections`)

**Key implementation details**

- **Externalizing the per-model default format:** `ModelSettings.edit_format: str = 'whole'` is the default, and each model's best-followed format is specified in configuration. One format maps to one class, e.g. `EditBlockFencedCoder.edit_format = 'diff-fenced'`, `EditorEditBlockCoder.edit_format = 'editor-diff'`.
- **Automatic CLI/implementation sync:** `edit_format_choices` gathers argparse choices dynamically from the registered Coder classes. Adding a format doesn't require editing the CLI option list separately.
- **Fence tolerance:** `all_fences` accepts triple/quadruple backticks, `<source>`, `<code>`, `<pre>`, `<codeblock>`, and `<sourcecode>`. This is a **tolerant-receiver (Postel's law)** strategy: accept whatever fence the LLM uses.
- **History sanitization on format switch:** the `/model` and `/chat-mode` commands trigger the switch via a `SwitchCoder` exception. When the edit format doesn't change (e.g., `code`↔`ask`), summarization is skipped with `summarize_from_coder=False`. On a model change, if the user was using the default format, it follows the new model's default format.
- **Only fatal errors are fed back:** `fatal = 'E9,F821,F823,F831,F406,F407,F701,F702,F704,F706'`, i.e., only syntax errors and undefined-name families are sent. Style warnings are excluded, so the LLM doesn't wander into unnecessary refactoring.
- **Structured error display:** `TreeContext(loi_pad=3, mark_lois=True, line_number=True)` shows 3 lines above and below the error line plus the enclosing scopes (class and function headers), and marks the error line with █.
- **Per-language exceptions:** typescript is excluded from `basic_lint` due to a tree-sitter parser problem (#1132). External lint commands run via `run_cmd_subprocess`, and the result is ignored if the returncode is 0.
- **Limits:** `max_reflections = 3`, `auto_lint = True`, `auto_test = False`

**Implementation code**

- [base_coder.py (L77-L85)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L77-L85) — `all_fences`
- [base_coder.py (L97-L109)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L97-L109) — `num_reflections`, `max_reflections = 3`, `auto_lint`
- [base_coder.py (L124-L201)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L124-L201) — `Coder.create`
- [commands.py (L87-L112)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L87-L112) — `cmd_model`
- [commands.py (L191-L203)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L191-L203) — `cmd_chat_mode`
- [args.py (L43-L54)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L43-L54) — `edit_format_choices`
- [editblock_fenced_coder.py (L6-L10)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_fenced_coder.py#L6-L10) — `EditBlockFencedCoder`
- [linter.py (L82-L116)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L82-L116) — `Linter.lint`
- [linter.py (L118-L168)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L118-L168) — `py_lint` / `flake8_lint`
- [linter.py (L201-L269)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L201-L269) — `basic_lint` / `tree_context` / `traverse_tree`

**Pros / Cons / When it fits**

- **Pros:**
  - Choosing a format matched to model capability lowers the parse failure rate.
  - Blocks imitation of the old format when switching formats.
  - Only fatal errors with scope context are fed back, so fix accuracy is high.
  - The reflection cap prevents infinite loops.
- **Cons:**
  - Parsing is text-heuristic, so each format variant brings parser regressions (PR #3828 below).
  - Conversation details are lost in the format-switch summarization.
  - Line extraction fails if external linter output isn't in `file:line` form.
  - On deep ASTs, linting can be skipped due to `RecursionError`.
- **Good fit:** coding agents that must support multiple LLMs, including weak ones, where native tool-calling quality varies widely across models

**Separating design intent**

- 📌 **Developer Evidence:**
  - `base_coder.py` L156-159 comment: *"If the edit format changes, we can't leave old ASSISTANT messages in the chat history. The old edit format will confused the new LLM. It may try and imitate it, disobeying the system prompt."*
  - `base_coder.py` L79 comment: the quadruple-backtick fence is *"LLMs ignore and revert to triple-backtick, causing #2879"*
  - `args.py` L43-45 comment: *"Dynamically gather them from the registered coder classes so the list stays in sync if new formats are added."*
  - `linter.py` L202-204 docstring: *"Use tree-sitter to look for syntax errors, display them with tree context."*
  - `linter.py` L210 comment: *"Tree-sitter linter is not capable of working with typescript #1132"*
- 🧠 **AI Code Inference:**
  - Aider treats edit_format not as "prompt wording" but as a **swappable ACI module**. Per-model empirical results are externalized into configuration (`ModelSettings`), so tuning requires no code changes.
  - For compile tracebacks, frames before the `# USE TRACEBACK BELOW HERE` marker are cut off to hide aider's internal stack. This **curates the output** so the LLM sees only frames about the user's code.
  - Regardless of language or linter, feedback is normalized into "error text + structured code context," so the reflection prompt keeps a single format.
  - Because `SwitchCoder` is implemented as an exception, control can be handed back to the main loop immediately, even from deep inside command handling, to swap the Coder.

---

### Approach B. SWE-agent — "A shell environment you can't get trapped in + schemas and docs generated from a single definition"

SWE-agent **reshapes the environment itself to be agent-friendly**. Interactive commands are blocked before execution, and pagers and progress bars are neutralized with environment variables. Tools are defined in a single YAML bundle, from which both the function-calling schema and the text documentation are generated.

**Flow**

Collect `ToolConfig.commands` (add `BASH_COMMAND` if `enable_bash_tool` → exclude `hidden_tools` from each `Bundle.commands` → on duplicate names, raise a `ValueError` that includes the source file) → static validation with `Command.validate_arguments` → generate the OpenAI function schema via `get_function_calling_tool()` (if not a function-calling parser, build `{{command_docs}}` with `generate_command_docs` and inject it into the system prompt) → before executing an action, check `blocklist` / `blocklist_standalone` / `block_unless_regex` → if blocked, give "not supported" feedback via `blocklist_error_template`

**Key implementation details**

- **Prefix-match blocking:** `blocklist = ['vim','vi','emacs','nano','nohup','gdb','less','tail -f','python -m venv','make']`
- **Standalone-execution blocking:** `blocklist_standalone = ['python','python3','ipython','bash','sh',...,'su']`. `python script.py` is allowed, but a bare `python` (entering the REPL) is blocked.
- **Conditional allow:** `block_unless_regex = {'radare2': ..., 'r2': ...}`. Allowed only when run non-interactively with the `-c` option.
- **Cleaning output via env variables:** `env_variables = {PAGER: cat, MANPAGER: cat, LESS: -R, PIP_PROGRESS_BAR: off, TQDM_DISABLE: 1, GIT_PAGER: cat}`
- **Definition-time validation:** `validate_arguments` checks:
  - whether required arguments come after optional ones
  - duplicate argument names
  - a match against `ARGUMENT_NAME_PATTERN = r'[a-zA-Z_][a-zA-Z0-9_-]*'`
  - whether the keys in `invoke_format` match the argument list
- **Schema conversion:** converts to the form `{type: function, parameters: {properties, required, enum}}`, passing `enum` down into the schema.
- **Termination command:** `submit_command = 'submit'`

**Implementation code**

- [tools.py (L29-L72)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L29-L72) — `ToolFilterConfig`
- [tools.py (L94-L104)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L94-L104) — `ToolConfig.env_variables`
- [tools.py (L167-L224)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L167-L224) — `commands` / `tools` / `model_post_init`
- [bundle.py (L17-L57)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/bundle.py#L17-L57) — `Bundle`, `hidden_tools`
- [commands.py (L133-L205)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L133-L205) — `get_function_calling_tool` / `validate_arguments`
- [commands.py (L209-L223)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L209-L223) — `BASH_COMMAND`

**Pros / Cons / When it fits**

- **Pros:**
  - Blocks hangs and timeouts before execution.
  - Catches tool-definition bugs at config load time rather than at runtime.
  - Supports function-calling models and text-parser models with the same tool set.
  - `hidden_tools` reduces the number of exposed tools, saving tokens.
- **Cons:**
  - Prefix-string-based, so aliases or subshells (`sh -c "vim ..."`, `alias`) can bypass it.
  - Even legitimate build commands like `make` get blocked.
  - Exposes the entire static list with no dynamic tool search.
- **Good fit:** coding agents that explore and modify repositories through a shell in a sandboxed container

**Separating design intent**

- 📌 **Developer Evidence:**
  - `ToolFilterConfig` docstring: *"Filter out commands that are blocked by the environment (for example interactive commands like `vim`)."*
  - `parsing.py` module docstring: *"If you do not use the FunctionCallingParser, you need to include documentation about the available tools in your system prompt ... {{command_docs}}"* (the docstring references #1130)
  - `agents.py` `command_cancelled_timeout_template`: *"A common source of this error is if the command is interactive or requires user input"*. The developers recognized that interactive commands outside the blocklist cause timeouts, and put a cause hint in the error message.
  - The collected data contains no explicit mention of Issue/PR discussion for this mechanism.
- 🧠 **AI Code Inference:**
  - Injecting environment variables like `PAGER=cat` makes all git/man output non-interactive without building new tool wrappers. It is the **lowest-cost ACI improvement**.
  - Because both the schema and the docs are generated from a single `Command` definition, schema–description drift cannot arise structurally. This is the same philosophy as Aider's dynamic `edit_format_choices` collection: a **single source of truth**.
  - Returning a "not supported" message after a block turns the event into a signal to try a different approach, rather than breaking the loop with an exception. This is a feedback design.

---

### Approach C. OpenManus — "Self-correction by returning tool errors as Observation strings instead of exceptions"

Rather than fixing the environment, OpenManus changes **how failures are delivered**. Format errors, unknown tools, broken JSON, and internal tool exceptions are all converted into `Error: ...` strings and put into memory as tool messages. In the next think step, the LLM sees the error and fixes it on its own.

**Flow**

`act` → iterate over `self.tool_calls` and call `execute_tool(command)` sequentially → convert each error branch into a string
- Missing name: `'Error: Invalid command format'`
- Not in `tool_map`: `Error: Unknown tool`
- `JSONDecodeError` from `json.loads(arguments or '{}')`: an "Invalid JSON format" error string
- Tool execution exception: converted into an error string

→ on success, format as ``"Observed output of cmd `name` executed:"`` → truncate if `max_observe` is set → add to memory via `Message.tool_message(tool_call_id=...)` → `base64_image` is stored in `_current_base64_image` and later added in bulk as a user message

**Key implementation details**

- **Call-enforcement violations are exceptions:** if `tool_choices == REQUIRED` and there are no calls, it raises `ValueError(TOOL_CALL_REQUIRED)` (`TOOL_CALL_REQUIRED = 'Tool calls required but none provided'`). Not every error becomes an observation; **framework contract violations** remain exceptions.
- **Observation cap:** `max_observe: Optional[Union[int, bool]] = None` (unlimited by default)
- **Default tool choice:** `tool_choices = ToolChoice.AUTO`
- **Termination tool:** `special_tool_names = [Terminate().name]`
- **Schema-level ACI:** `SandboxBrowserTool.parameters` puts an `action` enum inside a single tool and spells out per-action required arguments via `dependencies`. At runtime, `execute` clearly returns missing per-action required arguments via `fail_response`.
- **Multimodal separation:** image results are inserted as a separate user message, not as a tool message. This works around an API constraint where tool messages can't carry images.

**Implementation code**

- [toolcall.py (L131-L172)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/toolcall.py#L131-L172) — `ToolCallAgent.act`
- [toolcall.py (L174-L216)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/toolcall.py#L174-L216) — `ToolCallAgent.execute_tool`
- [sb_browser_tool.py (L41-L127)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/sandbox/sb_browser_tool.py#L41-L127) — `SandboxBrowserTool.parameters`
- [sb_browser_tool.py (L313-L320)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/sandbox/sb_browser_tool.py#L313-L320) — `SandboxBrowserTool.execute` required-argument validation

**Pros / Cons / When it fits**

- **Pros:**
  - Tool failures become LLM feedback instead of breaking the loop.
  - Matching `tool_call_id` exactly preserves OpenAI message integrity.
  - The observation cap can prevent context floods.
  - Using enum and dependencies reduces the number of tools, narrowing the selection space.
- **Cons:**
  - JSON error messages carry no schema hint or expected format, so correction information is thin.
  - Transient infrastructure errors and logic errors share the same `Error:` prefix and aren't distinguished.
  - Multiple tool_calls are executed sequentially.
  - `max_observe` truncation can cut off the tail of an error (the most important last lines).
- **Good fit:** environments with strong tool-calling models that can fix themselves on the next turn even when they occasionally emit bad arguments

**Separating design intent**

- 📌 **Developer Evidence:**
  - `execute_tool` docstring: *"Execute a single tool call with robust error handling"*
  - `sb_browser_tool.py` description: *"Each action requires specific parameters as defined in the tool's dependencies"*
  - [PR #864](https://github.com/FoundationAgents/OpenManus/pull/864): *"the gpt4o and claude3 maybe max token desc this patch simple the prompt"*. The tool description could exceed the model's maximum tool-description length, so it was simplified.
- 🧠 **AI Code Inference:**
  - Passing errors down as observations rather than raising exceptions puts **ReAct loop continuity first** and delegates recovery decisions to the LLM.
  - If the same bad call repeats, only error observations pile up. In particular, when the assistant content is empty, there is a Doom Loop risk that even the duplicate-response-based `is_stuck` won't catch.
  - Bundling the action enum and `dependencies` into one tool shifts the "tool selection problem" into an "argument combination validation problem." That is why the validation logic (the check inside `execute`) moved into the tool.

---

### Approach D. Google ADK (Python) — "Tool context budget: lazy skill exposure, lifecycle caps, and an MCP schema size cap"

ADK addresses the **budget axis** of ACI. As tool definitions grow in number or size, the model gets confused, and in extreme cases the request itself exceeds the input limit. ADK manages this through exposure mode, lifecycle, and size caps.

**Flow**

1. **LAZY mode:** the model calls `list_skills`/`search_skills` → `load_skill` → the active skill name is recorded under the state key `_adk_activated_skill_{agent}`. Lifecycle metadata is stored under a separate key `_adk_skill_meta_{agent}` (`activated_in` = invocation_id)
2. **Expiry check:** `_is_expired` treats an EPHEMERAL skill as expired when a different invocation looks it up (no expiry in `run_live`).
3. **Cap eviction:** when BOUNDED skills exceed the cap, the earliest-loaded BOUNDED skill is evicted and its slot is replaced with `_UNLOADED_SKILL_NOTICE`.
4. **MCP schema cap:** if the serialized `outputSchema` exceeds `_MAX_RESPONSE_JSON_SCHEMA_LENGTH`, `response_json_schema` is not sent. Warnings are deduplicated with an LRU (max 1024 entries).

**Key implementation details**

- `_DEFAULT_MAX_ACTIVE_SKILLS = 5`, `_DEFAULT_SCRIPT_TIMEOUT = 300`
- `_MAX_SKILL_PAYLOAD_BYTES = 16 MB`, `_MAX_GENERATED_ARTIFACT_BYTES = 5 MiB`, `_MAX_GENERATED_ARTIFACTS_COUNT = 50`
- `_MAX_RESPONSE_JSON_SCHEMA_LENGTH = 16 * 1024` (16KB), `_MAX_WARNED_OUTPUT_SCHEMA_DROPS = 1024`
- `SkillLifecycleConfig.revalidate_skills = False` (default)
- **Choosing the exposure mode:** EAGER injects the catalog into the system instruction as XML; LAZY exposes it only via discovery tool calls.
- **Three lifecycles:** PERSISTENT (kept indefinitely), BOUNDED (LRU cap), EPHEMERAL (per invocation)

**Implementation code**

- [skill_toolset.py (L107-L156)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L107-L156) — `SkillLifecycleMode`
- [skill_toolset.py (L159-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L159-L231) — `SkillLifecycleConfig` / `_is_expired`
- [skill_toolset.py (L234-L251)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L234-L251) — `SkillDiscoveryMode`
- [mcp_tool.py (L80-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_tool.py#L80-L93) — `_MAX_RESPONSE_JSON_SCHEMA_LENGTH`

**Pros / Cons / When it fits**

- **Pros:**
  - You can trade discovery-turn cost (LAZY) against prompt token cost (EAGER) depending on the situation.
  - Replacing unloaded skills with an explicit notice reduces the mistake of the model continuing to call vanished tools.
  - The schema size cap prevents the fatal failure of exceeding the input limit.
- **Cons:**
  - LAZY mode needs one extra model turn before the first `load_skill`.
  - Enabling `revalidate_skills` causes a registry lookup every turn and invalidates the prompt cache.
  - Once a schema is dropped, the model doesn't know the output structure.
- **Good fit:** attaching dozens of skills and MCP servers to one agent while still maintaining context window and cache efficiency

**Separating design intent**

- 📌 **Developer Evidence:**
  - `mcp_tool.py` comment: *"Server-generated schemas reach about 70,000 characters and Gemini expands each $ref when tokenizing, so eighteen such tools exceeded its 1,048,576-token input limit."* This is direct evidence that the 16KB cap came from a real incident.
  - LAZY docstring: *"Costs a model turn before the first load_skill, and keeps the system instruction free of skill names. Preferable for a large or changing catalog."*
  - `revalidate_skills` description: *"Off by default: a registry lookup per active skill per turn, and re-stating one invalidates the prompt cache."*
  - `_skill_lifecycle_state_key` docstring: *"Deliberately not under the _adk_activated_skill_ prefix: consumers elsewhere scan for that prefix"*
  - The collected data contains no explicit mention of Issue/PR discussion.
- 🧠 **AI Code Inference:**
  - Because active skills are kept in session state, the loaded tool set is restored when a session resumes. This combines progressive disclosure with state management.
  - The EPHEMERAL expiry criterion is `invocation_id` rather than time. This lets multiple model steps within one user turn share the same skill, balancing accuracy against token reclamation.
  - `_UNLOADED_SKILL_NOTICE` turns "a tool silently disappears" into "the model is told the tool disappeared." It is an ACI device that reduces repeated calls (hallucinated calls) to vanished tools.

---

## 3. Tracing Issue · PR Decision-Making

Two real PRs were collected. One is about Aider's **output format parser**; the other is about OpenManus's **tool description length**. Both are cases where the "contract between the LLM and the tool" broke because of model or format changes.

```mermaid
flowchart LR
  A["Issues #3785 #3811 #3793: diff-fenced edit blocks misrecognized as commands"] --> B["Limitation: SEARCH marker checked only on the line right after the fence"]
  B --> C["Cause: in diff-fenced, the filename follows the fence, so the marker is two lines below"]
  C --> D["PR #3828: fix to check one more line"]
  D --> E["Remaining limitation: heuristic parser depends on per-format layout assumptions"]
  F["Issue #787: browser tool description exceeds max length"] --> G["Limitation: gpt4o/claude3 tool description length limit"]
  G --> H["PR #864: simplify description prompt, LGTM"]
  H --> I["Remaining limitation: tradeoff between description length and information"]
```

### Aider PR #3828 — Fixing edit block detection in diff-fenced mode

- Link: [Aider-AI/aider PR #3828](https://github.com/Aider-AI/aider/pull/3828)
- 📌 **Developer Evidence:**
  - Edit blocks being misrecognized as commands in diff-fenced mode was reported repeatedly as #3785, #3811, and #3793.
  - The cause was that the `<<<<<<< SEARCH` match only checked the line right after the fence, whereas in the diff-fenced format this marker sits two lines below the fence.
  - It was fixed by checking one more line.
- 🧠 **AI Code Inference:**
  - This bug shows the **structural cost of text-based ACI**. Each time a format is added, layout assumptions like "which line does the marker appear on" spread throughout the parser. The fact that the same problem arrived as three separate Issues also shows that parser failures looked like "unexplained odd behavior" to users.
  - The fundamental fix would be per-format fixture-based parser regression tests, but the collected data shows no discussion in that direction.
  - This context connects to the design of broadly tolerant `all_fences`, and to the problem of LLMs ignoring the quadruple-backtick fence and reverting to triple (#2879, code comment). **"A parser that accepts the format the LLM naturally produces" is more robust than "a format forced on the LLM"**; this appears to be the principle Aider learned from experience.

### OpenManus PR #864 — Simplifying the browser tool description

- Link: [FoundationAgents/OpenManus PR #864](https://github.com/FoundationAgents/OpenManus/pull/864)
- 📌 **Developer Evidence:** The browser tool description could exceed the maximum tool-description length for gpt4o/claude3 (#787). The PR body reads *"the gpt4o and claude3 maybe max token desc this patch simple the prompt"*, and it was approved with LGTM in the direction of simplifying the description.
- 🧠 **AI Code Inference:**
  - This is the same class of problem as ADK's 16KB MCP schema cap: tool metadata itself eats the budget.
  - However, OpenManus's response was **manual**, with a human shortening the description, whereas ADK **drops automatically** based on a size threshold.
  - Shortening the description removes per-action usage information, so the `dependencies` schema and `execute`'s required-argument validation (`fail_response`) end up compensating for that information loss with runtime feedback.

### SWE-agent / ADK — Additional research keywords where PR data is lacking

There is no collected Issue/PR evidence for SWE-agent's blocklist or ADK's skill lifecycle. We recommend further research with the following keywords.

- SWE-agent: `blocklist`, `interactive command timeout`, `PAGER`, `command_docs function calling`, `hidden_tools`
- ADK: `output schema too large`, `$ref token`, `max_active_skills`, `skill unload notice`, `prompt cache invalidation`

---

## 4. Technical Comparison and Selection Criteria

| Comparison item | Aider | SWE-agent | OpenManus | Google ADK |
|---|---|---|---|---|
| Core mechanism | Per-model edit_format polymorphism + tree-sitter/compile/flake8 lint fed back via TreeContext | Interactive-command blocklist + pager-neutralizing env + schema/docs generated from YAML bundles | All tool errors converted to `Error:` observation strings + enum/dependencies schema | LAZY/EAGER skill exposure, BOUNDED LRU eviction, 16KB MCP schema cap |
| Decision criteria / trigger | `ModelSettings.edit_format`, lint returncode/fatal codes, `num_reflections < 3` | Command prefix/standalone match, `block_unless_regex`, argument validation at config load | Missing name / not in `tool_map` / `JSONDecodeError` / execution exception | Active skills > `max_active_skills` (5), invocation_id change, schema length > 16KB |
| When it acts | **After** the edit (lint), **at** format switch (summarization) | **At** definition load (validation) + **before** execution (blocking) | **During/after** execution (exception capture) | **Before** prompt construction (exposure/drop) |
| Can the original be re-consulted? | Files recoverable via git commits. History summarized at format switch loses the original | Blocked commands never run, so an alternative command is needed | Original error text preserved. But the tail is lost when `max_observe` truncates | Evicted skills can be reloaded via `load_skill`. Dropped schemas are not delivered to the model |
| Extra LLM call cost | Up to 3 reflections + a summarization call on format switch | Nearly none (static blocking). 1 retry turn after block feedback | LLM retry turn after an error observation (no cap, Doom Loop risk) | LAZY mode: +1 discovery turn before the first `load_skill`. EAGER: 0 |
| Main ACI axis defended | Input axis (edit format) + feedback axis (lint) | Environment axis (hangs/noise) + input axis (preventing schema drift) | Feedback axis (observation-ization of errors) | Budget axis (tool definition/schema size) |
| Representative failure mode | Parser regressions relying on per-format layout assumptions (PR #3828) | Alias/subshell bypass, over-blocking legitimate commands like `make` | Repeated errors without correction hints, no distinction between transient and logic errors | Unknown output structure after schema drop, LAZY discovery-turn latency |
| Implementation complexity | High (Coder class + parser + prompt per format) | Medium (config-centric, few code changes) | Low (concentrated in one `execute_tool`) | Medium to high (state keys, lifecycle, expiry logic) |
| Model dependence | Covers even weak models (per-model format tuning) | Model-agnostic (environment level) | Favors strong tool-calling models | Model-agnostic. But sensitive to input limits and cache policy |

### If-Then Architecture Selection Guide

- **If** you must support multiple models and some of them frequently break native tool-calling JSON
  → **Then** adopt Aider-style **per-model edit format externalization** (`ModelSettings.edit_format`) first. Treat the format as a swappable module, not as prompt wording. Whenever you add a format, always add **fixture-based parser regression tests** alongside it (the lesson of PR #3828).
- **If** the agent runs arbitrary commands in a shell or container
  → **Then** apply SWE-agent-style **env variable neutralization** (`PAGER=cat`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1`) as top priority. It has the best return on cost. Keep the blocklist as the next line of defense, and since it can be bypassed, also put a **command timeout + cause-hint message** in place as the final line of defense.
- **If** the loop frequently crashes because of tool failures
  → **Then** apply OpenManus-style **observation-ization of errors**. But enrich the correction information by including in the error string ① an expected-schema summary ② an error classification (transient/logic/contract violation) ③ the count of repeated identical failures. Keep the boundary of leaving framework contract violations (e.g., `TOOL_CALL_REQUIRED`) as exceptions.
- **If** you need to attach dozens of MCP servers or skills and the catalog changes often
  → **Then** apply ADK-style **LAZY exposure + BOUNDED cap + schema size cap**. If the catalog is small and fixed and prompt cache hit rate matters, choose EAGER.
- **If** edit correctness is the key metric (code changes, config changes)
  → **Then** add Aider-style **fatal-errors-only + structural context** lint reflection, and always set a reflection cap (e.g., 3).
- **If** two or more of the above apply (most production environments)
  → **Then** choose a hybrid that stacks the four axes in layers. Apply them in the order **environment (SWE-agent) → input (Aider) → feedback (OpenManus + enhancements) → budget (ADK)**, starting with what is cheap and reliably effective.

---

## 5. Applying It to Your Project (Experiment Design)

### Practical domain scenario

Assume an **"internal monorepo bug-fixing agent."**

- Repository: mixed Python + TypeScript monorepo (about 50,000 files)
- Input: a Jira ticket (reproduction steps + expected behavior)
- Tools:
  - Shell (container sandbox)
  - File editing
  - 6 internal MCP servers (log search, feature flag lookup, deployment history, DB schema lookup, metrics dashboard, doc search). About 40 tools in total.
- Models: one top-tier commercial model (strong), one mid-size model (medium), one self-hosted open model (weak)
- Currently observed symptoms:
  - The weak model has a high rate of unapplied edits.
  - Timeouts occur from the `git log` pager and entering the `python` REPL.
  - The auto-generated `outputSchema` of the DB schema MCP tool is huge, so requests are intermittently rejected.

### Experimental group design

| Group | Configuration | Intent |
|---|---|---|
| **A. Baseline** | Native tool-calling JSON edits + raw shell + step failure on tool exceptions (raw error text as-is) + all 40 MCP tools exposed EAGER + unlimited schema | Reproduce the current state |
| **B. Environment/schema-focused (SWE-agent style)** | A + pager/progress-bar env neutralization + interactive-command blocklist + schema/docs generated from a single-definition YAML + "not supported, alternative: ..." feedback on block | Measure the environment axis effect in isolation |
| **C. Format/reflection-focused (Aider style)** | A + per-model edit format (strong: native JSON, medium: `diff`, weak: `whole` or `diff-fenced`) + tolerant fence parser + fatal-only lint fed back via TreeContext (`max_reflections=3`) | Measure the input/feedback axis effect in isolation |
| **D. Hybrid** | B + C + error observation-ization (including error classification, expected-schema summary, repeat count) + forced strategy-switch prompt after 3 identical failures + MCP LAZY exposure, BOUNDED (5), 16KB schema cap + **head+tail preservation** on observation truncation | Measure the interaction of the four axes combined |

### Experimental protocol

- **Task set:** Freeze 200 previously resolved tickets as reproducible container snapshots. The ground truth is hidden regression tests.
- **Repetitions:** 4 groups × 3 models × 3 seeds = 36 conditions, each running 200 tasks.
- **Equal budget:** Same maximum of 40 steps per episode, 60-second command timeout, and token cap.
- **Logging:** For each step, record `(tool_name, args_hash, outcome_class, tokens_in/out, latency)` in a structured log so failure causes can be classified afterward.

### Metrics

| Metric | Definition | Corresponding ACI axis |
|---|---|---|
| **Resolve Rate** | Share of tasks that pass the hidden regression tests | Overall |
| **Edit Apply Failure Rate** | Share of edit attempts the parser failed to recognize or that failed to apply | Input |
| **Hang/Timeout per Episode** | Number of command timeouts per episode | Environment |
| **Doom Loop Rate** | Share of episodes with 3 or more consecutive failures of the same `(tool_name, args_hash)` | Feedback |
| **Self-Correction Rate** | Share of cases that recover with a valid call within 1–2 turns after a tool error | Feedback |
| **Tool-Schema Token Share** | Share of input tokens taken by tool definitions/schemas | Budget |
| **Request Rejection Count** | Number of requests rejected for exceeding the input limit | Budget |
| **Cost per Resolved Task** | Total token cost per resolved task | Overall |

### Hypotheses to validate

- **H1 (environment axis):** B reduces Hang/Timeout per Episode by at least 70% versus A, and this effect appears **regardless of model strength**.
  - Rationale: env neutralization and the blocklist change the environment, not the model.
- **H2 (input axis):** C greatly reduces Edit Apply Failure Rate on the **weak model**. On the strong model, the difference from A is small.
  - Measurement: test whether the model strength × format interaction is significant.
- **H3 (feedback axis):** D's "enriched error observation" raises Self-Correction Rate and lowers Doom Loop Rate compared with OpenManus-style plain `Error:` strings.
  - Isolation: additionally run an ablation (D−) of D with only the error message enrichment turned off to separate the effect.
- **H4 (budget axis):** D brings Request Rejection Count to 0 and cuts Tool-Schema Token Share to half or less of A.
  - Measurement: also measure the latency added by extra LAZY discovery turns, and confirm that Cost per Resolved Task decreases on net.
- **H5 (interaction):** D's Resolve Rate gain may be smaller than the simple sum of B's and C's gains (overlapping effects).
  - Example: if environment improvements reduce timeouts, there are fewer errors for the reflection loop to fix in the first place. So compute the **marginal contribution** with per-axis ablations, and consider removing layers with poor cost-effectiveness.

---

## 6. Applicability Conditions and Remaining Limitations

### Edge cases

- **Blocklist bypass:**
  - Execution via `sh -c "vim file"`, `alias`, `env python`, `bash -lc`, or `xargs` slips past prefix string matching.
  - 🧠 **AI Code Inference:** SWE-agent's `blocklist_standalone` only blocks "bare execution without arguments," so wrapped execution isn't caught. In the end, a **command timeout + cause-hint message** (`command_cancelled_timeout_template`) is the final line of defense.
- **Tail loss from observation truncation:**
  - In Python tracebacks, the decisive information is on the **last line**.
  - 🧠 **AI Code Inference:** Truncating from the front, like OpenManus's `max_observe`, throws away exactly that line. Truncation should be "first N lines + `... (k lines omitted) ...` + last M lines."
- **History loss after a format switch:**
  - 📌 **Developer Evidence:** Aider replaces old assistant messages with a summary when the format changes (`base_coder.py` L156-159 comment).
  - 🧠 **AI Code Inference:** If details such as "approaches already tried and failed" are dropped from the summary, the new model can repeat the same failure.
- **Misreading output after a schema drop:**
  - 📌 **Developer Evidence:** ADK doesn't send an `outputSchema` larger than 16KB (`mcp_tool.py` comment).
  - 🧠 **AI Code Inference:** The model then interprets results without knowing the response field structure. On a drop, a compensating measure is needed: substitute a **condensed schema**, such as a list of top-level field names.
- **Per-language lint gaps:**
  - 📌 **Developer Evidence:** TypeScript is excluded from tree-sitter's default linting (#1132, `linter.py` L210 comment).
  - 🧠 **AI Code Inference:** In a mixed monorepo, reflection feedback for TS files can be empty. You need to wire in an external linter (such as `tsc --noEmit`) in `file:line` format.
- **Misclassification of transient errors:**
  - If transient errors like a network timeout or an MCP server 503 are passed along as `Error:` observations, the LLM misreads them as its own bad arguments and wastes effort changing arguments.
  - Transient errors should be **retried by the framework**; only logic errors should be handed to the LLM.

### Production checklist

1. **[Environment] Force non-interactivity:**
   - Have you injected `PAGER=cat`, `GIT_PAGER=cat`, `MANPAGER=cat`, `PIP_PROGRESS_BAR=off`, and `TQDM_DISABLE=1` into the container env?
   - Does the timeout message for commands outside the blocklist include a hint that "this may be an interactive command"?
2. **[Input] Single source of truth + parser regression tests:**
   - Are tool schemas, in-prompt tool docs, and CLI options generated from a single definition?
   - For each edit format, are you running parser regression tests with fixtures of "variant outputs the LLM actually produced"? (To prevent PR #3828-type regressions)
3. **[Feedback] Error classification and repetition blocking:**
   - Do error observations include an error classification (transient/logic/contract violation) and the expected argument format?
   - When the same `(tool, args_hash)` failure repeats N times, does strategy switching or loop termination kick in?
   - Does the reflection loop have a cap (e.g., `max_reflections = 3`)?
4. **[Budget] Tool metadata caps:**
   - Are there caps on tool description and schema length, with a condensed replacement on overflow and that fact recorded in a warning log?
   - Are you monitoring the share of input tokens taken by tool definitions on a dashboard?
5. **[Observability] Verify output curation:**
   - Does observation truncation preserve head and tail?
   - Is the framework's internal stack scrubbed so it isn't exposed to the LLM? (See Aider's `# USE TRACEBACK BELOW HERE` marker approach)

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "Today's models are good at native tool calling. Is there still a reason to maintain separate text edit formats like Aider does?"

**Model reasoning flow:**

1. **Break down the premise first.** "The model is good" holds for **top-tier models**. Real production mixes mid-size and open models because of cost, latency, and data residency requirements.
2. **Point out the trade-offs.**
   - With native JSON, code must be escaped as strings. That causes escaping errors and token growth in long code edits.
   - Text formats are closer to what LLMs naturally produce. In exchange, you take on the regression cost of parser heuristics (PR #3828: a marker-position assumption bug reported repeatedly across 3 Issues).
3. **Conclusion:** It's not a choice of one or the other. The better answer is a structure like Aider's, where **the format is externalized as per-model configuration** and chosen by experiment. The cost of maintaining format polymorphism is controlled with fixture-based regression tests.
4. **Bonus points:** Mention that leaving old-format history in place when switching formats makes the model imitate it (📌 `base_coder.py` comment). It helps to show the view that the format is a contract over **the entire conversation history**, not just the prompt.

### Q2. "Why not just return every tool error to the LLM as an observation string? What should remain an exception?"

**Model reasoning flow:**

1. **Set the criterion.** "Is this an error the LLM can fix by changing its next action?"
   - Fixable (wrong arguments, nonexistent tool name, broken JSON) → **pass as an observation**
   - Not fixable → passing it as an observation only causes wasted effort
2. **Divide into three categories.**
   - **Logic errors** → pass as observations, with an expected-schema summary attached.
   - **Transient infrastructure errors** (503, network) → the framework retries with backoff. If passed to the LLM, it wastes effort trying different arguments.
   - **Framework contract violations** (e.g., a missing required call, OpenManus's `TOOL_CALL_REQUIRED`) → handle as exceptions. They are bugs in the loop design itself, so they must not be hidden.
3. **Flag the risk.** If everything becomes an observation, the loop never breaks, but **the Doom Loop silently grows longer**. That is why a `(tool, args_hash)` repeat counter and a strategy-switch trigger are needed as a pair.
4. **Conclusion:** Observation-izing errors buys "loop continuity" at the price of the framework taking on "responsibility for failure detection." Introduced without repeat detection, it only increases cost.

### Q3. "An MCP server's schema is so large that requests get rejected. Besides dropping the schema, what options are there, and what does each one lose?"

**Model reasoning flow:**

1. **Quantify the size of the problem with a real case.** 📌 According to the ADK comment, a single server-generated schema was about 70,000 characters, and because of `$ref` expansion, just 18 tools exceeded the 1,048,576-token input limit.
2. **Compare the options.**

   | Option | What you gain | What you lose |
   |---|---|---|
   | Drop when the size cap is exceeded (ADK) | Prevents request rejection, simple to implement | The model doesn't know the output structure |
   | `$ref` flattening + condensed schema (field names and types only) | Keeps structural hints | Conversion logic to maintain, loss of nested information |
   | LAZY exposure (load only when needed) | Token savings in normal operation | +1 discovery turn, more latency |
   | Manual description shortening (OpenManus PR #864) | Can be applied immediately | Depends on human judgment, repeated work on recurrence |

3. **Conclusion:** Don't pick just one. Combine **LAZY exposure to reduce the number of simultaneously exposed tools + a condensed-schema replacement when the cap is exceeded + logging of drop events**. The key is not to create a situation where "the schema silently disappears." It follows the same principle as ADK's `_UNLOADED_SKILL_NOTICE`: a **design that explicitly announces absence**.

### Q4. "A blocklist can be bypassed. Why do you think SWE-agent chose it anyway? How would you strengthen it?"

**Model reasoning flow:**

1. **Redefine the purpose.** A blocklist is a **UX guardrail, not a security boundary**.
   - 🧠 **AI Code Inference:** LLMs don't bypass maliciously. They habitually type `vim` and `python`. So simply blocking the top few common mistakes at zero cost is already very effective.
   - Security isolation is the sandbox container's job.
2. **Answer with layered defense.**
   - **Layer 1:** env neutralization (`PAGER=cat`, etc.). It removes interactive behavior itself without blocking anything, and has the biggest effect.
   - **Layer 2:** blocklist + `block_unless_regex` to stop common mistakes.
   - **Layer 3:** close stdin to `/dev/null` and don't allocate a TTY. That way, even an interactive process that arrives via a wrapped bypass exits immediately instead of waiting for input.
   - **Layer 4:** timeout + cause-hint message (📌 `command_cancelled_timeout_template`) turns the last failure into learnable feedback.
3. **Mention the trade-offs.** The over-blocking of legitimate commands like `make` is solved with **conditional allow**, as in `block_unless_regex`. Including alternative commands in the block message (e.g., `make -n`, specifying a particular target) lowers the cost of false positives.
4. **Conclusion:** From an ACI standpoint, the goal is not "perfect blocking" but **"getting out quickly when trapped, and letting the LLM know why it got trapped."**
