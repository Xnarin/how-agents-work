---
chapter: "04"
chapter_title: "Tool Calling"
problem_id: "04-02"
title: "How Do Agents Recover When an LLM Calls a Tool with Bad Arguments or Malformed JSON?"
repos: [pydantic-ai, swe-agent, aider, openai-agents-python]
tags: [tool-call-validation, self-correction, retry-budget, format-error, error-feedback-loop, aci]
---

# Chapter 04. Tool Calling — Problem 02. How Do Agents Recover When an LLM Calls a Tool with Bad Arguments or Malformed JSON?

> **Core question:** How do you pick the right tool out of dozens?
> This problem narrows that question one step further: **"When the model has picked the right tool but gets the call format wrong, how should you design the feedback loop so the model fixes itself instead of killing the agent?"**

---

## 1. Problem Statement

Once an agent has dozens of tools, the model may still choose *which* tool to use correctly, yet increasingly fail at *how* to call it. The failure types below show up repeatedly in production.

| Failure type | Concrete example | Typical conditions |
|---|---|---|
| **Malformed JSON / format violation** | Missing closing brace, JSON wrapped in a string, mismatched XML tags | Open models with weak native function calling; long arguments (e.g., code patches) |
| **Missing required parameter** | `query_logs(service="api")` without `time_range` | Large schemas with many optional arguments |
| **Disallowed argument / type mismatch** | A string like `view_range="10-20"` where a list is expected | Models trained on another framework's tool conventions |
| **Nonexistent tool name** | `execute_bash`, `finish`, i.e. names seen in training data | Models trained on data from other agent scaffolds (SWE-gym, etc.) |
| **Valid format, but the result is a definitive failure** | Nonexistent resource ID, permission denied (403) | Tools that wrap external APIs |

**Failures that occur if you leave this unhandled:**

1. **Immediate crash:** If a parse exception propagates out of the loop, the whole task terminates. You also lose the results of tool calls already made (including their side effects).
2. **Endless correction loops and cost blowup:** If you only return the error message and set no cap, the model repeats the same mistake and burns tokens.
3. **Pointless retries:** If you tell the model to "try again" on a failure that no argument fix can resolve (e.g., "resource not found"), it repeats the same call and exhausts the retry budget. It then has no budget left to route around the problem with another tool.
4. **History pollution:** When malformed assistant messages accumulate in history, the model imitates that format, and format compliance on later calls drops further.
5. **Information leakage:** Returning the raw exception (stack trace, DB connection string, etc.) to the model leaks sensitive data into the context and logs.

The design space for this problem therefore comes down to four axes. **① Where do you catch the failure (parsing / validation / execution)? ② What do you return to the model (how specific is the error message)? ③ How many attempts do you allow (budget)? ④ Do you distinguish fixable failures from unfixable ones?**

---

## 2. How Each Open-Source Project Solves It

### Approach A. PydanticAI — Exception types separate "correctable failure (ModelRetry)" from "terminal failure (ToolFailed)", and validation stages are opened up as middleware

- **Flow:**
  `model tool call` → `RawToolArgs(str | dict)` → `wrap_tool_validate chain` → `ValidatedToolArgs(dict)` → `wrap_tool_execute chain` → (on failure) `ModelRetry` or `ToolFailed` branch → `ModelRetry`: attach correction instructions + decrement the per-tool retry budget → on budget exhaustion, `ToolRetriesExceeded` / `ToolFailed`: pass only the failure result, no budget decrement → repetition is bounded at the run level by `UsageLimits` (default `request_limit=50`)

- **Key implementation details:**
  - **Two kinds of failure signal.** Tool functions, args validators, and capability hooks such as `after_tool_execute` all report failure through one of two exceptions.
    - `ModelRetry(message)`: sends the model feedback with retry/correction instructions appended and decrements that tool's retry budget. When the budget runs out, the run ends with `ToolRetriesExceeded`.
    - `ToolFailed(message)`: passes only a "failed tool result" with no retry instructions, and leaves the retry budget untouched.
  - **Serializable exceptions.** Both implement `__get_pydantic_core_schema__` to (de)serialize with kinds `'model-retry'` / `'tool-failed'`. The semantics ("retry request" vs. "terminal failure") survive crossing the activity boundary of a durable execution engine such as Temporal.
  - **Message-based equality.** `__eq__`/`__hash__` are defined on the message. `ModelRetry` also has an internal field, `_pydantic_ai_held_to: tuple[str, Authority] | None`. Its exact purpose cannot be determined from the collected data alone.
  - **An intervention point at the raw-argument stage.** Types are split into `RawToolArgs = str | dict[str, Any]` and `ValidatedToolArgs = dict[str, Any]`. As a result, hooks can receive **malformed JSON still in string form** before validation, and either repair or block it.
  - **Guaranteed middleware ordering.** So that repair, blocking, and observability hooks don't tangle when mixed, `CapabilityOrdering` topologically sorts them using the `outermost`/`innermost`, `wraps`/`wrapped_by`, and `requires` constraints.
  - **Exception taxonomy.** Infrastructure-class exceptions such as `ModelRateLimitError`, `ModelTimeoutError`, and `ModelServerError` are exposed separately in `__all__` from logic-class exceptions such as `ToolRetriesExceeded` and `OutputRetriesExceeded`.

- **Implementation code:**
  - [exceptions.py (L95-L138)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L95-L138) — `ModelRetry`
  - [exceptions.py (L141-L188)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L141-L188) — `ToolFailed`
  - [exceptions.py (L36-L92)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L36-L92) — exception taxonomy (`__all__`)
  - [abstract.py (L117-L127)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L117-L127) — `RawToolArgs` / `WrapToolValidateHandler` / `WrapToolExecuteHandler`
  - [abstract.py (L191-L233)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L191-L233) — `CapabilityOrdering`
  - [toolset.py (L9-L20)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/toolset.py#L9-L20) — `Toolset` capability wrapper
  - [_session.py (L136-L139)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/realtime/_session.py#L136-L139) — the realtime session reuses the same `ToolManager`

- **Pros:**
  - Tool authors can **state explicitly in code** which failures are fixed by correcting arguments and which are not fixed by calling again.
  - Because `ToolFailed` doesn't consume the retry budget, the model keeps room to adapt to another tool or path.
  - Exception semantics are preserved across durable-engine boundaries.
  - The two-stage raw/validated hooks let you slot in JSON repair logic without modifying the framework.
- **Cons:**
  - Which exception to raise is entirely up to the tool author. Without a team convention, consistency falls apart.
  - Repeated `ToolFailed` is not stopped by the retry budget. Without `UsageLimits`, you are effectively unprotected.
- **Good fit:** Agents with many external-API and resource-lookup tools, where "argument correction failures" and "definitive upstream failures" are mixed. Especially durable execution environments such as Temporal.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `ModelRetry` docstring: *"For a terminal failure the model should see but not retry, raise ToolFailed instead."*
    - `ToolFailed` docstring: *"unlike ModelRetry it does not prepend retry/correction instructions and does not consume the tool's retry budget. Bound repeated failures with UsageLimits at the run level instead."*
    - `CapabilityOrdering` docstring: *"the first capability in the list is the outermost layer, wrapping all others"*
    - The collected data contains no explicit Issue/PR discussion about the exception split relevant to this problem (04-02). All evidence above comes from code docstrings.
  - 🧠 **AI Code Inference:**
    - Infrastructure errors (the `ModelHTTPError` family) are model-layer exceptions, while tool logic failures are split into `ModelRetry`/`ToolFailed`. This looks like a design that **encodes in the type hierarchy** the question "who can fix this failure?" (infrastructure retry / model correction / nobody).
    - Opening `RawToolArgs` to `str | dict` appears intended to let hooks see not only dicts the provider already parsed but also malformed JSON strings. In other words, it is an ACI design that lets repair sit in front of validation.
    - The message-based `__eq__`/`__hash__` is presumably a mechanism for comparing exception identity in replay or tests.

---

### Approach B. SWE-agent — Per-error-code correction templates + lenient parsing + a `max_requeries = 3` requery cap

- **Flow:**
  `model response` → `parse_function(model_response, commands)` → (XML parser) `FN_REGEX_PATTERN` match → tool-name alias normalization → required/allowed argument validation → `view_range` regex validation, then `json.loads` → (on failure) `FormatError`/`FunctionCallingFormatError(error_code)` → render `format_error_template` and requery → (bash syntax error) feed back the `bash -n` result via `shell_check_error_template` / (blocked command) blocklist template → terminate when `max_requeries` is exceeded

- **Key implementation details:**
  - **Regex-based XML function-call parsing:**
    - `FN_REGEX_PATTERN = r'<function=([^>]+)>\n(.*?)</function>'`
    - `FN_PARAM_REGEX_PATTERN = r'<parameter=([^>]+)>(.*?)</parameter>'`

    Even models with unreliable native function calling can express a call through tags in plain text.
  - **Error code taxonomy:** `error_code ∈ {'missing', 'multiple', 'incorrect_args', 'invalid_json', 'invalid_command', 'missing_arg', 'unexpected_arg'}`. This code, exposed through the exception's extra_info, becomes the branch condition in the Jinja templates, so **each kind of error renders different correction guidance**.
  - **Lenient normalization (lenient parsing):**
    - Tool-name aliases: `execute_bash → bash`, `finish → submit`
    - If the model puts `end_name` inside the arguments, it is ignored rather than treated as an error.
  - **Strict validation:** A missing required argument returns `'Required argument(s) missing'`; a disallowed argument returns `'Unexpected argument(s)'`. `view_range` must first pass the `'[x, y]'` regex before `json.loads` is attempted.
  - **Pre-execution blocking:** Bash commands are checked for syntax only with `bash -n`. On error, the agent returns the *"Your bash command contained syntax errors and was NOT executed..."* template. This stops the problem before the environment is polluted.
  - **A single budget:** Format errors, blocked actions, and bash syntax errors all share **the same `max_requeries = 3` budget**.
  - **ThoughtActionParser:** When running without native function calling, it treats the **last non-nested code block** as the action.

- **Implementation code:**
  - [parsing.py (L225-L320)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/parsing.py#L225-L320) — `XMLFunctionCallingParser`: error codes, alias normalization, argument validation
  - [parsing.py (L109-L165)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/parsing.py#L109-L165) — `ThoughtActionParser`
  - [exceptions.py (L6-L24)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/exceptions.py#L6-L24) — `FormatError` / `FunctionCallingFormatError`
  - [agents.py (L102-L120)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py#L102-L120) — `shell_check_error_template` / `command_cancelled_timeout_template`
  - [agents.py (L158-L161)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py#L158-L161) — `DefaultAgentConfig.max_requeries`

- **Pros:**
  - Specific fix instructions per error type give a high self-correction success rate.
  - It absorbs other scaffolds' tool-name conventions, reducing "nonexistent tool name" errors in the first place.
  - Syntactically broken commands are filtered out before execution, so container state stays clean.
- **Cons:**
  - Each requery adds LLM call cost.
  - Once the 3 attempts are used up, **the entire task terminates**. The budget is agent-global, not per-tool.
  - `ThoughtActionParser` can misread responses with multiple code blocks.
  - Overly lenient aliases (`finish → submit`) can trigger unintended submissions.
- **Good fit:** Running open-weight models that lack native function calling or follow formats unreliably. Shell or code-execution environments where side effects are costly.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `max_requeries` docstring: *"Maximum number of times to requery the model after an error, such as a formatting error, a blocked action, or a bash syntax error."*
    - `XMLFunctionCallingParser` comment: *"Handle different names in SWE-agent vs. SWE-gym"*
    - Comment: *"sometimes the model will include the end_name in the arguments - just ignore it"*
    - PR #682: fixed handling of `CostLimitExceeded` occurring during a requery (see Section 3).
  - 🧠 **AI Code Inference:**
    - Errors are standardized into the `FormatError` hierarchy and the messages are split out into templates. You can swap parsers (`ThoughtActionParser`, `XMLFunctionCallingParser`, etc.) and **reuse the requery loop unchanged**.
    - Branching templates on `error_code` implements "per-error-type correction strategy" **at the prompt level** rather than in code. You can tune the correction wording through YAML config alone, with no code deploy.
    - The normalization (aliases, ignoring `end_name`) reads as the principle: "silently fix mistakes the model makes often and that are semantically harmless; send back only the ones whose meaning is ambiguous."

---

### Approach C. Aider — Instead of "fixing broken calls," "pick a format that won't break": per-model `edit_format` polymorphism and history sanitization on format switch

- **Flow:**
  `Coder.create(edit_format)` → if `edit_format` is None, use `main_model.edit_format` → iterate `coders.__all__` and instantiate the matching class (`UnknownEditFormat(valid_formats)` if none match) → if the format changed, summarize `done_messages` with `summarizer.summarize_all` (on failure, keep the original + warn) → carry over files, commit hashes, cost, and token stats → (after an edit) a reflection loop that feeds Linter results back to the LLM (`max_reflections = 3`)

- **Key implementation details:**
  - **Choosing not to use JSON tool calls.** File edits are not taken as JSON arguments. Instead, **text edit formats** such as `diff`, `diff-fenced`, `whole`, `editor-diff`, and `editor-diff-fenced` are implemented as Coder subclasses. For example, `EditBlockFencedCoder.edit_format = 'diff-fenced'`. Since escaping long code into a JSON string is itself a major cause of "malformed JSON," this is a prevention-side solution.
  - **Per-model default format.** `ModelSettings.edit_format` (default `'whole'`) is externalized into model settings, so each model uses the format it follows best by default. When you switch models with `/model`, if the user was on the default format, it switches to the new model's default format as well.
  - **Fence variants accepted.** `all_fences` supports triple/quadruple backticks, `<source>`, `<code>`, `<pre>`, `<codeblock>`, and `<sourcecode>`. It accepts a wide range so the model's fence is recognized even if it rewrites it into another form.
  - **Preventing history pollution.** When the format changes, previous assistant messages are summarized rather than left as they are. However, switching between `code`/`ask` skips summarization via `summarize_from_coder=False`.
  - **Rejection with a list of valid options.** An unknown format is rejected with `UnknownEditFormat(valid_formats)`, **together with the list of valid choices**. The CLI's argparse choices are also generated dynamically from the registered Coder classes.
  - **Post-hoc correction loop.** After an edit is applied, errors from a tree-sitter, compile, and flake8-based `Linter` are fed back to the LLM, capped at `max_reflections = 3`. The collected data has no code link for this loop, so it is mentioned only at the architecture-summary level.

- **Implementation code:**
  - [base_coder.py (L77-L85)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L77-L85) — `all_fences`
  - [base_coder.py (L124-L201)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L124-L201) — `Coder.create`: format selection, history summarization, state carry-over
  - [commands.py (L87-L112)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L87-L112) — `cmd_model`
  - [commands.py (L191-L203)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L191-L203) — `cmd_chat_mode`
  - [args.py (L43-L54)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L43-L54) — `edit_format_choices`
  - [editblock_fenced_coder.py (L6-L10)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_fenced_coder.py#L6-L10) — `EditBlockFencedCoder`

- **Pros:**
  - Using a format matched to model capability **lowers the parse failure rate itself**. It cuts failures before any recovery cost is incurred.
  - Switching formats doesn't leave history that teaches the model to imitate the old format.
  - The format list stays in sync between code and CLI.
- **Cons:**
  - Text-block parsing is a heuristic that depends on assumptions about format layout, so each format picks up its own parser bugs (PR #3828).
  - Summarization loses detail from earlier conversation.
  - If the model ignores the specified fence, block recognition fails (#2879).
- **Good fit:** Coding/editing agents that must support many LLMs, including weak ones, where native tool-calling quality varies widely across models. Tools whose arguments contain hundreds of lines of code.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `base_coder.py` L156-159 comment: *"If the edit format changes, we can't leave old ASSISTANT messages in the chat history. The old edit format will confused the new LLM. It may try and imitate it, disobeying the system prompt."*
    - `base_coder.py` L79 comment: the quadruple-backtick fence is *"LLMs ignore and revert to triple-backtick, causing #2879"*
    - `args.py` L43-45 comment: *"Dynamically gather them from the registered coder classes so the list stays in sync if new formats are added."*
    - PR #3828: fixed misrecognition of edit blocks in diff-fenced mode (see Section 3).
  - 🧠 **AI Code Inference:**
    - Aider reframes this problem as **"choosing, per model, an interface with a low failure rate (ACI)"** rather than "recovering after failure." Per-model empirical results are externalized into config files, so you can tune without code changes.
    - History summarization addresses the flip side of recovery: **"keeping past wrong or outdated formats from ruining future calls."** It is an easy point to miss when designing a correction loop.
    - Implementing `SwitchCoder` as an exception appears intended to hand control back to the main loop immediately, even from deep inside command handling, so the Coder can be swapped.

---

### Approach D. OpenAI Agents SDK — Return missing tools and exceptions to the model as "policy types," and preserve completed results on partial failure in parallel execution

- **Flow:**
  `function calls in the model response` → collect the `ToolRunFunction` list → run concurrently according to `max_function_tool_concurrency` (`gather_with_cancel`) → (missing tool) `ToolNotFoundBehavior` branch: `'raise_error'` or `'return_error_to_model'` → (tool exception / approval rejection) convert to a model-facing message via `tool_error_formatter(ToolErrorFormatterArgs.kind)` → when a sibling fails, already-accepted call/output pairs are preserved in Session history and `RunState` → `DEFAULT_MAX_TURNS = 10` guarantees overall termination

- **Key implementation details:**
  - **Missing-tool policy.** `ToolNotFoundBehavior = 'raise_error' | 'return_error_to_model'`. A configuration option chooses whether a call to a nonexistent tool name crashes the run or is turned into an error message returned to the model.
  - **A single point for error formatting.** `ToolErrorFormatterArgs.kind = 'approval_rejected' | 'tool_not_found' | 'tool_exception'`. All three failure types pass through one formatter on their way to becoming model input, and the formatter branches on `kind`.
  - **Defending sensitive information.** `run_config.py` L105-108 states that the raw exception may contain sensitive data, so the application should return only information it has approved.
  - **Partial failure in parallel execution.** By default, all calls in a turn start concurrently (`max_function_tool_concurrency=None`). A value below 1 raises `ValueError`. Since PR #5332, accepted call/output pairs are preserved even if one sibling tool fails, so resuming doesn't have to re-run calls that already succeeded.
  - **When "accepted" is decided.** After the tool output guardrail and provider conversion **pass**, and **before** custom-data extraction and the end hook. Rejected input or output is not published.

- **Implementation code:**
  - [run_config.py (L78-L112)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L78-L112) — `ToolNotFoundBehavior` / `ToolErrorFormatterArgs`
  - [run_config.py (L142-L165)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L142-L165) — `ToolExecutionConfig`
  - [tool_execution.py (L113-L119)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/tool_execution.py#L113-L119) — imports of parallel-execution utilities such as `gather_with_cancel`

- **Pros:**
  - Distinct failures (missing tool, tool exception, approval rejection) are handled consistently through **one formatter interface**.
  - Crash vs. return-to-model is a configuration choice, so you can run fail-fast during development and self-correction in production.
  - If one parallel call fails, the results of side effects that already happened don't vanish.
- **Cons:**
  - Based on the collected data, no SDK-specific error-code scheme for "argument validation failure" and no per-tool retry budget could be confirmed. Repetition appears to be bounded only at the `max_turns` level.
  - The concurrency cap is separate from the provider-side `parallel_tool_calls`, so it doesn't control how many calls the model generates.
  - According to PR #5332, optional metadata on accepted outputs may be left incomplete.
- **Good fit:** Agents that call several independent lookup tools in parallel within one turn. Workflows that need approval (human-in-the-loop) and resumption.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `run_config.py` L147-150 docstring: *"Set to None to preserve the default behavior, which starts all function tool calls emitted in a turn. This does not change provider-side parallel_tool_calls behavior."*
    - `run_config.py` L105-108: states that the raw exception may contain sensitive data, so the application should return only information it has approved.
    - PR #5332: *"The run still reports the failure, and rejected input or tool output is not published."*
    - The collected data contains no explicit PR/Issue covering the motivation for introducing `ToolNotFoundBehavior`.
  - 🧠 **AI Code Inference:**
    - Opening a **path that returns errors to the model as input** rather than as exceptions, and exposing it as a policy type, appears intended to give the LLM a chance to correct a wrong tool name or arguments itself.
    - The per-`kind` formatter is the minimal structure that lets the model tell "what failed." It is the same idea as SWE-agent's `error_code`, at a coarser granularity.
    - Preserving results on parallel failure is a precondition for any correction loop. If a retry re-runs calls that already succeeded, side effects get duplicated.

---

## 3. Tracing Issue · PR Decision-Making

The PRs directly tied to this problem are SWE-agent #682, Aider #3828, and OpenAI Agents SDK #5332. PydanticAI's #5143, #3611, and #3826 are decisions in the tool selection/delivery layer, but they border on the failure modes of the correction loop, so we trace them as well.

### 3-1. SWE-agent: When another termination condition fires inside the requery loop

```mermaid
flowchart LR
  A["Issue #681: Cost limit hit during requery after format error / blocked action"] --> B["Prior limitation: requery path did not handle CostLimitExceeded"]
  B --> C["Alternative: catch the cost-limit exception in the requery path too"]
  C --> D["PR #682 adopted: Catch CostLimitExceeded in retry"]
  D --> E["Remaining limitation: exact handling not verifiable from collected data"]
```

- 🔗 [PR #682 — Important fix: Catch CostLimitExceeded in retry because of format/block](https://github.com/SWE-agent/SWE-agent/pull/682)
- 📌 **Developer Evidence:** `CostLimitExceeded` occurring in the middle of a requery triggered by a format error or blocked action was not handled properly (#681), and the fix catches it on the requery path too. The PR body contains only "Closes #681," so the specific handling cannot be verified.
- 🧠 **AI Code Inference:** The correction loop is a **nested loop** inside the main loop. Because of this, the path taken when an outer-loop termination condition (cost limit, call-count limit, timeout) fires inside the inner loop is easy to miss. The lesson can be read as: "when you add a correction loop, verify that every upstream termination exception is propagated or handled inside that loop too."

### 3-2. Aider: Regressions in per-format heuristic parsers

```mermaid
flowchart LR
  A["Issue #3785 · #3811 · #3793: diff-fenced edit blocks misrecognized as commands"] --> B["Prior limitation: SEARCH marker checked only on the line right after the fence"]
  B --> C["Root cause: in diff-fenced, the marker sits two lines below the fence"]
  C --> D["PR #3828 adopted: check one more line"]
  D --> E["Remaining limitation: layout-assumption-based parsing remains"]
```

- 🔗 [PR #3828 — fix: correctly detect edit blocks in diff-fenced mode](https://github.com/Aider-AI/aider/pull/3828)
- 📌 **Developer Evidence:** The `'<<<<<<< SEARCH'` match only checked the line immediately after the fence, but in the diff-fenced format the marker sits two lines below the fence. The fix checks one more line. Also, the `base_coder.py` L79 comment records that LLMs ignore the 4-backtick fence and revert to 3 backticks, which caused #2879.
- 🧠 **AI Code Inference:** This is a case where, before ruling that "the model is wrong," **the parser may be wrong**. A correction feedback loop can mistake a parser bug for a model error and requery a valid response with "your format is wrong." Cost goes up and the model gets confused. Parser regression tests are part of correction-loop quality.

### 3-3. OpenAI Agents SDK: What to preserve on partial failure

```mermaid
flowchart LR
  A["Problem: when a sibling tool in the same turn fails, completed outputs are lost too"] --> B["Prior limitation: successful calls re-run on resume, risking duplicate side effects"]
  B --> C["Design discussion: separate the accepted decision point from the recovery snapshot"]
  C --> D["PR #5332 adopted: record accepted after guardrail and provider conversion, detached snapshot"]
  D --> E["Remaining limitation: recovery from on_llm_end pre-exception and server-managed conversations deferred"]
```

- 🔗 [PR #5332 — fix: preserve completed tool outputs when a sibling fails](https://github.com/openai/openai-agents-python/pull/5332)
- 📌 **Developer Evidence:** Accepted call/output pairs, required reasoning, and replay ancestry are preserved in Session history, error details, stream results, and `RunState` recovery. Accepted records are written after the tool output guardrail and provider conversion, and before custom-data extraction and the end hook. A detached recovery snapshot is used so that late-running callbacks cannot mutate published history. *"The run still reports the failure, and rejected input or tool output is not published."* The case where `on_llm_end` throws before tool execution, and recovery of server-managed conversations, were deliberately deferred.
- 🧠 **AI Code Inference:** This is **"separating failure reporting from result preservation"**: the failure is not hidden (the run reports it), but the successful parts are preserved. To guarantee that a correction loop "only redoes the failed call," this layer has to exist first.

### 3-4. PydanticAI: How tool exposure/delivery-layer decisions affect the correction loop

```mermaid
flowchart LR
  A["#4167 · #4566: large toolsets occupy the initial context"] --> B["Prior limitation: the more tools exposed, the more tool-name/argument confusion"]
  B --> C["Design direction: adjust exposure scope in the tool selection/delivery layer"]
  C --> D["Related decisions: #5143 · #3611 · #3826"]
  D --> E["Remaining limitation: direct link to the correction loop not verifiable from collected data"]
```

- 📌 **Developer Evidence:** What the collected scope confirms is that #4167 and #4566 raised the problem of large toolsets occupying context, and that #5143, #3611, and #3826 are classified as decisions in the tool selection/delivery layer. No body text in these PRs directly mentions the `ModelRetry`/`ToolFailed` correction loop.
- 🧠 **AI Code Inference:** The "nonexistent tool name" and "missing required parameter" failures from Section 1 tend to grow **in proportion to the number of exposed tools and schema size**. Decisions that shrink the exposure scope are an **upstream remedy** that reduces the volume of failures entering the correction loop in the first place. It is in the same family as Aider's "pick a format that won't break." Conversely, introducing lazy exposure (showing tools only when needed) creates a new failure mode: "calling a tool that hasn't been exposed yet." In that case you need a path like the OpenAI SDK's `return_error_to_model` that **returns the fact that "the tool doesn't exist" along with a list of available alternatives**.

### 3-5. Pulling the four repositories' decisions together

```mermaid
flowchart LR
  P["Prevention: choose format and exposure scope (Aider, PydanticAI exposure layer)"] --> R["Repair: lenient normalization, raw-argument hooks (SWE-agent, PydanticAI)"]
  R --> V["Validation + structured feedback: error_code / ModelRetry / kind formatter"]
  V --> B["Budget: per-tool retry · global requery · max_turns · UsageLimits"]
  B --> S["Preservation: keep partial-failure results · history sanitization (OpenAI SDK, Aider)"]
```

- 🧠 **AI Code Inference:** The four repositories each put particular care into **a different stage** of the same pipeline. Rather than picking one repository's approach, a real system is safer when it covers all five stages and chooses an implementation for each.

---

## 4. Technical Comparison and Selection Criteria

| Dimension | PydanticAI | SWE-agent | Aider | OpenAI Agents SDK |
|---|---|---|---|---|
| **Core philosophy** | Type-level split of failures into "correctable / terminal" | Per-error-code correction guidance + lenient normalization | Choose a format per model that won't break | Return failures to the model as policy types, preserve partial results |
| **Where failures are caught** | raw args → validate → execute hook chain | parser (regex) → argument validation → `bash -n` pre-check | edit-block parser, post-hoc Linter | tool lookup (missing) · execution exceptions · approval rejection |
| **What is returned to the model** | `ModelRetry` message + correction instructions / `ToolFailed` returns the result only | Jinja template per `error_code` | Linter errors (reflection), list of valid formats | message built by `tool_error_formatter(kind)` |
| **Retry budget scope** | per-tool retry + run-level `UsageLimits` | agent-global `max_requeries = 3` | `max_reflections = 3` | run-global `DEFAULT_MAX_TURNS = 10` |
| **Distinguishes unfixable failures** | ✅ `ToolFailed` (no budget decrement) | ❌ single shared budget | △ lists valid options on format rejection | △ distinguishes only the kind via `kind` |
| **Malformed-JSON handling** | repairable via raw-stage hook | `invalid_json` code + regex pre-check | avoids JSON altogether (text edit formats) | no dedicated handling found in collected data |
| **History pollution handling** | not verified | not verified | ✅ summarize on format switch | ✅ publish accepted pairs only, rejected output not published |
| **Parallel partial failure** | not verified | N/A (single action) | N/A | ✅ completed results preserved via PR #5332 |
| **Sensitive-information defense** | tool author controls the message | template controls the output | N/A | ✅ explicitly says to return only approved information |
| **Main cost** | convention dependence (which exception to raise) | an LLM call per requery | per-format parser maintenance | no per-tool budget |

### If-Then Architecture Selection Guide

- **If** you have many external-API lookup tools and definitive failures like 404/403 are common → **Then** adopt the PydanticAI-style `ModelRetry`/`ToolFailed` split first. Keep definitive failures from eating the retry budget, and cap repetition with a run-level limit.
- **If** you use open-weight models with unreliable native function calling → **Then** use SWE-agent-style text-tag parsing + per-`error_code` templates + alias normalization. Keep correction wording in config files so you can tune it without a code deploy.
- **If** tool arguments carry hundreds of lines of code or long text → **Then** drop JSON arguments as Aider does and consider a diff/block format. "Not breaking" is cheaper than "fixing."
- **If** you call multiple side-effecting tools in parallel within one turn → **Then** implement OpenAI SDK-style accepted-result preservation, and never re-running successful calls on resume, **before** the correction loop.
- **If** you swap models at runtime, or the format or exposed tool set changes → **Then** summarize or remove old-format assistant messages to prevent history pollution.
- **If** you nest the correction loop inside the main loop → **Then** pin down with tests that outer termination conditions (cost, turns, timeout) propagate through the inner loop too (the lesson of SWE-agent #682).

---

## 5. Applying This to My Project (Experiment Design)

### 5-1. Real-world domain scenario

Assume an **SRE incident-response agent**. It has about 30 tools, including:

- `query_logs(service, time_range, filter)`
- `get_metrics(service, metric, window)`
- `describe_deployment(deploy_id)`
- `rollback(deploy_id)` — has side effects, requires approval
- `run_diagnostic(cmd)` — shell execution

This environment exhibits every failure type from Section 1: a missing `time_range`, a nonexistent `deploy_id` (definitive failure), a shell command syntax error, and a timeout in some of the parallel lookups. Evaluate with one commercial model and one open-weight model.

### 5-2. Experiment groups

| Group | Configuration | Source repository |
|---|---|---|
| **A. Baseline** | Return every failure to the model as the raw exception string. Termination uses only `max_turns=10` | (common default in industry) |
| **B. Error-code templates** | Classify parse/validation failures with codes such as `missing_arg`, `unexpected_arg`, `invalid_json`, `unknown_tool`, then return a per-code correction template + tool-name alias normalization + pre-execution shell syntax check + global requery budget of 3 | SWE-agent |
| **C. Failure-semantics split** | Argument validation failures use `ModelRetry` (per-tool budget 2); definitive failures like 404/403 use `ToolFailed` (no budget decrement) + a run-level request limit | PydanticAI |
| **D. Hybrid** | ① Narrow exposed tools by incident type (prevention) ② Attempt JSON repair at the raw-argument stage (repair) ③ B's error-code templates + C's failure-semantics split (feedback) ④ Dual budgets: per-tool + run-global (budget) ⑤ Preserve accepted results of parallel calls, compress failed assistant messages after successful correction, whitelist-filter error messages (preservation and defense) | Synthesis of all four repositories |

### 5-3. Metrics

| Metric | Definition | Purpose |
|---|---|---|
| **Task success rate** | Share of correct root-cause diagnoses (on labeled incident scenarios) | Final quality |
| **Single-attempt correction success rate** | Share that recover to a valid call on the next call after a format/argument failure | Feedback message quality |
| **Wasted retry rate** | Number of re-calls with identical arguments after a definitive failure / total definitive failures | Effect of the failure-semantics split |
| **Tokens and LLM calls per task** | Correction-related tokens counted separately | Cost |
| **Duplicate side-effect count** | Number of times the same `rollback`/shell command ran two or more times because of resume or retry | Effect of result preservation |
| **Crash rate** | Share of runs terminated by an exception propagating out of the loop | Stability |
| **Sensitive-data exposure count** | Number of cases where model input contained stack traces, connection strings, etc. | Security |
| **Subsequent format-error rate** | Share of format errors that recur in the same session after the first one | History pollution |

### 5-4. Hypotheses to validate

- **H1:** B has a higher single-attempt correction success rate than A, with a larger gap on the open-weight model. (Effect of structured correction guidance)
- **H2:** C has a lower wasted-retry rate than B and a higher task success rate within the same budget. (Because definitive failures don't consume budget, there is room left to explore workaround paths)
- **H3:** D's reduction of exposed tools cuts entries into the correction loop itself, lowering tokens per task below B and C.
- **H4:** D's result preservation and message whitelist bring duplicate side effects and sensitive-data exposure close to zero. In A, by contrast, exposure is observed through raw-exception returns.
- **H5 (falsification condition):** If compressing failed assistant messages does not lower the subsequent format-error rate, we reject the history-pollution hypothesis in this domain and drop the compression cost.

**Experiment operations note:** Split each scenario into a version with deliberately injected failures (blurring the required argument in the schema description, injecting invalid IDs) and a natural version. Run the four groups repeatedly with the same seed and scenario set, and log correction-related events per `error_code`/exception type so groups can be compared.

---

## 6. Applicability Conditions and Remaining Limitations

### 6-1. Edge cases

- **Mistaking parser bugs for model errors:** As in Aider PR #3828, if the parser can't read a valid response, the correction loop keeps telling the model it is "wrong." You need an alert that flags a suspected parser regression when the same response pattern fails repeatedly.
- **Semantic distortion from lenient normalization:** Aliases like `finish → submit` absorb harmless mistakes, but applied to side-effecting tools (`rollback`, submission) they cause unintended execution. Limit aliases to read-only tools or cases where the meaning is unambiguous.
- **"Plausible wrong answers" from JSON repair:** Auto-repairing malformed JSON may pass parsing yet truncate or alter values (e.g., a truncated code string). Mark repaired calls, and for side-effecting tools prefer requerying over repair.
- **`ToolFailed` loops:** Definitive failures don't consume the per-tool budget, so if the model keeps triggering the same one, nothing but the run-level limit stops it (which is why the PydanticAI docstring calls for `UsageLimits`).
- **Missed termination in nested loops:** The path taken when a cost limit or timeout fires inside the correction loop is easy to leave out (SWE-agent #681/#682).
- **Metadata gaps on parallel partial failure:** Results are preserved, but optional metadata may be incomplete (PR #5332). Post-processing that depends on that metadata can break.

### 6-2. Production checklist

1. **[ ] Is failure-semantics classification enforced in code?** Distinguish correctable (argument errors) from terminal (definitive failures) by exception type or error code, and keep it consistent with a team-convention doc and lint/review rules.
2. **[ ] Are there at least two budget tiers?** Set both a per-tool (or per-error-type) retry cap and a run-global cap (turns, tokens, cost), and pin down with tests that the global cap propagates inside nested loops.
3. **[ ] Do errors returned to the model pass through a whitelist?** Don't return the raw exception; include only what the fix needs (missing argument names, allowed values, the list of valid tools).
4. **[ ] Do retries and resumes avoid re-running side-effecting calls that already succeeded?** Preserve accepted results, and attach idempotency keys to side-effecting tools.
5. **[ ] Is there a history hygiene policy?** Decide whether to summarize or compress malformed messages when the format or model changes, and after a successful correction, and measure the effect via the subsequent format-error rate.

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "Why not just return the error message to the model when a tool call fails? Why split exceptions into two kinds?"

**Model line of reasoning:**
1. **Reframe the problem:** Not every failure is fixed by correcting arguments. For a nonexistent resource or a permission denial, calling again gives the same result.
2. **Cost of uniform handling:** If you handle both under the same retry budget and the same "try again" instruction, the model repeats the definitive failure and exhausts the budget. It loses the chance to route around via another tool.
3. **Cite evidence:** PydanticAI separates `ModelRetry` (correction instructions + budget decrement) from `ToolFailed` (result only, no budget decrement), and the docstring says to bound repetition with `UsageLimits`.
4. **Trade-off:** The price of the split is the burden of judgment on tool authors and dependence on convention. And since `ToolFailed` sits outside the per-tool budget, a run-level limit becomes mandatory.
5. **Conclusion:** Answer that you adopt "failure-semantics split + two-tier budget" as a pair.

### Q2. "Should the retry budget be per-tool or agent-global?"

**Model line of reasoning:**
1. **Global budget (SWE-agent `max_requeries = 3`):** Simple to implement, with a clear cost ceiling. But one tool's repeated failures steal correction chances from other tools, and when it runs out the whole task terminates.
2. **Per-tool budget (PydanticAI):** Localizes failures, but with many tools the ceiling on total retries grows to "number of tools × budget."
3. **Conclusion:** Not either/or — **use both**. Use the per-tool budget as a signal that "the model isn't learning on this tool," and the global budget as a cost safeguard.
4. **Follow-up prep:** Mentioning that the global-budget exception can be missed in nested loops (SWE-agent #682) shows depth.

### Q3. "Is it better to auto-repair malformed JSON, or requery the model?"

**Model line of reasoning:**
1. **Pro of repair:** No extra LLM call, so latency and cost are near zero. Raw-stage hooks like PydanticAI's `RawToolArgs = str | dict` serve as the intervention point.
2. **Risk of repair:** You can get "plausible wrong answers" that parse but have truncated or altered values. Fatal for side-effecting tools.
3. **Pros and costs of requery:** The model re-expresses its intent, so meaning is reliably preserved, but each call costs money and consumes budget.
4. **Decision criteria:** Repair for read-only tools and unambiguous syntax errors (trailing commas, missing quotes). Requery for side-effecting tools or truncated content. Log repair events to track frequency per model.
5. **Upstream remedy:** If long arguments frequently break the JSON, also offer the option of changing the format itself, as Aider does. "Not breaking beats fixing."

### Q4. "How do you design retries when one of several parallel tool calls fails?"

**Model line of reasoning:**
1. **Core risk:** Re-running everything duplicates side-effecting calls that already succeeded (e.g., rollback, payment).
2. **Cite evidence:** OpenAI Agents SDK PR #5332 preserves accepted call/output pairs in history and `RunState` even when a sibling tool fails. The run reports the failure but does not publish rejected output. That is, it "separates failure reporting from result preservation."
3. **What the accepted decision point means:** Record as accepted only after the guardrail and provider conversion pass, so unvalidated output never pollutes history.
4. **Trade-off:** The preservation layer adds state-management complexity, and metadata may be left incomplete. Also point out that the concurrency cap (`max_function_tool_concurrency`) is separate from provider-side `parallel_tool_calls`, so it can't control how many calls the model generates.
5. **Conclusion:** Summarize as "a correction loop should make only the failed call retry, and its prerequisites are a result-preservation layer and idempotency keys on side-effecting tools."
