---
chapter: "05"
chapter_title: "Error Recovery"
problem_id: "05-02"
title: "When a Code Edit or Execution Fails, Undo the Corrupted State and Recover Through an Alternative Path"
repos: ["aider", "browser-use", "cline", "openmanus"]
tags: ["self-correction", "lint-reflection", "state-isolation", "kill-and-restart", "error-classification", "fallback-path"]
---

# Chapter 05. Error Recovery — Problem 02. When a Code Edit or Execution Fails, Undo the Corrupted State and Recover Through an Alternative Path

> **Core question:** How do you recover from a failed tool execution?

## 1. Problem Statement

When a coding or execution agent fails, the story doesn't end at "it didn't run." The moment it fails, it has **already changed the state of the world.** That is what separates it from an ordinary API call failure.

**Typical triggers**
- **Edit corruption:** An LLM-generated diff or search-replace block is applied, but it is missing a closing parenthesis, references an undefined name (`F821`), or puts a `return` outside a function (`F706`). The file has already been written to disk, and the next turn's context is built from this broken file.
- **Execution corruption:** The agent runs code in a persistent REPL or subprocess and hangs on an infinite loop or blocking I/O. Killing the process also destroys every variable and intermediate state accumulated so far.
- **Blocked path:** Sometimes calling the same tool the same way again yields the same result. Deterministic failures (content-filter blocks, context overflow, queries with no results) fall into this category.

**Failures that follow if you ignore it**
| Symptom | Mechanism | Result |
|---|---|---|
| Cascading corruption | The next edit is stacked on top of a broken file | The root cause can't be traced; a human has to redo the fix from scratch |
| Infinite self-correction loop | "Fix it" → breaks again → "Fix it" | Token costs explode and the same error repeats |
| Whole-run death | One cell hangs → the entire process is killed | Tens of minutes of long-running progress lost |
| Pointless retries | A deterministic error is misclassified as transient | Cost and latency grow, but the result stays the same |
| Committing a partially successful state | Proceeding as-is after the reflection limit is exhausted | Broken code is left in the repository |

The problem breaks down into three sub-questions.
1. **Detection:** How do you know the state has been corrupted? (lint / compile / tests / timeout)
2. **Isolation and restoration:** How far does the corruption extend, and what do you discard versus preserve?
3. **Alternative path:** What decides whether to repeat the same attempt or route around it?

> ⚠️ **Honest note on data coverage:** The Pass 1 data collected from these four repos contains **no code evidence for snapshot-based rollback such as a shadow git.** Aider's architecture summary does say it "applies edits to files and then performs a git commit," but no code links for an undo/rollback path were collected. So this chapter dissects four axes using real code: **(1) forward-fix driven by lint feedback**, **(2) partial restart based on separating persistent from volatile state**, **(3) path selection based on error classification**, and **(4) alternative paths inside the tool.** Snapshot rollback appears only in the Chapter 5 hybrid design, as a "proposal that needs validation."

---

## 2. How Each Open-Source Project Solves It

### Approach A. Aider — A "3-Reflection Loop" That Feeds Back Only Fatal Errors, With Structural Context

- **Flow:**
  `Apply edit` → `Linter.lint(fname)` → detect language via `filename_to_lang` → choose among `all_lint_cmd` / per-language cmd / `basic_lint` → (for Python) merge results of `basic_lint` + `lint_python_compile` + `flake8_lint` → extract `file:line` via `find_filenames_and_linenums` → render the area around the error with `tree_context(...)` → generate the `"# Fix any errors below, if possible."` message → if `num_reflections < max_reflections`, re-request from the LLM

- **Key implementation details:**
  - **Three layers of detectors.** For Python, three checks run together: ① `traverse_tree`, which looks for `ERROR`/missing nodes in the tree-sitter parse tree; ② an actual `compile()` call; and ③ flake8. tree-sitter catches parser-level errors, `compile()` catches errors the interpreter actually rejects, and flake8 catches semantic errors (such as undefined names).
  - **Only fatal codes.** flake8 is restricted to `fatal = 'E9,F821,F823,F831,F406,F407,F701,F702,F704,F706'`. Only **errors that definitely break execution** are fed back: syntax errors (E9), undefined names (F821), reference before assignment (F823), duplicate arguments (F831), and misplaced `break`/`continue`/`yield`/`return` (F701–F706). Style warnings such as line length or import order are not passed along.
  - **Structural context rendering.** It doesn't just pass line numbers. `TreeContext(loi_pad=3, mark_lois=True, line_number=True)` shows three lines above and below the error line plus the enclosing parent scope (class/function headers), with the error line marked by a `█` marker.
  - **Interpreting external linter output.** If `run_cmd_subprocess` returns `returncode == 0`, it assumes no problem and ignores the output. Otherwise it extracts `file:line` patterns from the output with a regex to get line numbers.
  - **Loop cap.** The `Coder` class attributes are `max_reflections = 3`, `auto_lint = True`, `auto_test = False`. In other words, **by default only linting is automatic; testing is not.**
  - **Per-language exceptions.** TypeScript is explicitly excluded from `basic_lint` (see the #1132 comment).

- **Implementation code:**
  [linter.py (L82-L116)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L82-L116) · [linter.py (L118-L168)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L118-L168) · [linter.py (L201-L269)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L201-L269) · [base_coder.py (L97-L109)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L97-L109)

- **Pros / Cons / When to use it**
  - ✅ High signal-to-noise feedback. Because only fatal errors are passed, the LLM doesn't spend tokens on style fixes or introduce new bugs through unnecessary refactoring.
  - ✅ The scope context means the LLM doesn't have to re-infer "which function and which line." Local fixes become more accurate.
  - ✅ `max_reflections = 3` gives an explicit cost ceiling.
  - ❌ **It's a forward fix, not a restore.** If it can't fix the problem within 3 attempts, the corrupted state stays. The risks entry in the data says as much: "if not resolved within 3 reflections, the code may be committed with errors remaining."
  - ❌ On deeply nested ASTs, linting can be skipped because of `RecursionError` (detection failure = silent corruption).
  - ❌ If external linter output isn't in `file:line` format, line extraction fails and context rendering degrades.
  - 🎯 **Best fit:** Tasks where LLM edits often leave syntax or naming errors, and most failures are local enough to be fixed in 1–3 retries.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `linter.py` L202-204 docstring: *"Use tree-sitter to look for syntax errors, display them with tree context."* Showing errors together with tree context is an explicit design goal.
    - `linter.py` L210 comment: *"Tree-sitter linter is not capable of working with typescript #1132"*. This is a decision to drop languages with low parser reliability from the detector.
    - No Issue/PR in the collected data **explicitly explains** why the reflection cap is 3 or why those flake8 fatal codes were chosen.
  - 🧠 **AI Code Inference:**
    - The compile traceback is trimmed to drop frames before the `# USE TRACEBACK BELOW HERE` marker. Aider's internal call stack is noise the LLM can't fix, so this **keeps only frames belonging to user code**, apparently so the LLM doesn't edit the wrong location.
    - Results are normalized into a single format: "error text + structural code context." Whether the linter is tree-sitter, compile, flake8, or an external command, **the reflection prompt format is identical.** It's an adapter pattern that loosely couples the detector from the fixer (the LLM).
    - The `auto_test = False` default is presumably a conservative choice, given that running tests is costlier and slower than linting and the command differs per project.

---

### Approach B. Browser Use — "Surgical Kill-and-Restart" That Keeps Persistent State (Files, Browser) and Discards Only Volatile State (Python Variables), Plus a Separate Infrastructure Retry Budget

- **Flow:**
  - **Execution layer:** `Run cell` → timeout → `_kill_tree` SIGKILLs the entire worker process group (job object on Windows) → restart worker → recover partial output via `_head(path)` → send `RESTARTED` message to the model → model rebuilds the volatile state
  - **Model request layer:** `Request exception` → decide whether `isinstance(e, TRANSIENT)` or whether a `failed` code inside an HTTP 200 is in `TRANSIENT_FAILED_CODES` → accumulate `rate_limit_attempts` (including SDK retries, cap 11) → after the first attempt, turn off SDK retries and retry only the failed inference after backoff → on success, the next turn starts with a fresh budget

- **Key implementation details:**
  - **A dichotomy of state.** The `session.py` docstring reads *"Kill-and-restart on timeout; files and the browser survive."* The unit of recovery is not "the entire run" but **"the one worker process that was running the hung cell."** Files, checkpoints, and browser state live outside the worker, so they are unaffected.
  - **Termination by process tree.** If you kill only the worker, child processes it spawned (headless tools, subshells, and so on) can be orphaned and keep holding resources. So it terminates the whole tree via a process group on POSIX and a job object on Windows.
  - **A contract to inform the model after recovery.** The `RESTARTED` message explicitly tells the model what was preserved and what was lost. Seeing it, the model doesn't write code that assumes earlier variables still exist.
  - **Retry constants:** `RATE_LIMIT_ATTEMPTS = 11`, `TRANSIENT = (ModelRateLimitError, ModelUnavailableError, ModelServerError, ModelConnectionError)`, `TRANSIENT_FAILED_CODES = {server_error, overloaded, request_timeout, upstream_stream_failed, model_request_failed}`, `MODEL_TIMEOUT_S = 300`, `STREAM_TIMEOUT_S = 930`.
  - **Budget-tracking fields:** `Session` has `sdk_attempts`, `prior_attempts`, `rate_limit_attempts`, and `provider_retried` (one provider retry per run).
  - **No duplicate tool execution.** Only the "failed inference" is retried. Because the history of already-executed tool calls is kept, **tools with side effects are not run twice.**

- **Implementation code:**
  [loop.py (L106-L127)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L106-L127) · [loop.py (L159-L164)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L159-L164) · [session.py (L54-L54)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L54-L54) · [session.py (L222-L258)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L222-L258)

- **Pros / Cons / When to use it**
  - ✅ A single hung cell doesn't kill the entire run. Progress on long tasks (the logged-in browser session, downloaded files) is preserved.
  - ✅ Retry paths for infrastructure failures (429/5xx) and logic failures (cell exceptions) are separate, so they don't eat into each other's budgets.
  - ❌ **"Preserved" also means "the corruption is preserved."** If a hung cell died halfway through writing a file, that half-written file survives. This approach recovers from hangs; it is not a rollback for file corruption.
  - ❌ Because Python variables vanish, the model spends turns and tokens rebuilding state.
  - ❌ The lists of exception types and error codes are long, which makes them costly to maintain. If a provider introduces a new transient code, it will be classified as non-transient and the run may terminate early.
  - 🎯 **Best fit:** Long-running tasks that execute scripts on unstable web pages, gateway environments with frequent rate limits, and tasks that can't afford to lose expensive external state (such as a login session).

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `session.py` L1 docstring: *"Kill-and-restart on timeout; files and the browser survive."*
    - `loop.py` L106 comment: *"0.13.14: one initial request plus ten retries, including the SDK"*. The number 11 is chosen to match the recovery capability of the earlier version (0.13.14) without regression.
    - `loop.py` L111-114 comment: `request_timeout` and `upstream_stream_failed` inside an HTTP 200 are transient and **not billed.** That is the rationale for why retrying them carries low cost risk.
    - `loop.py` L119-122 comment: there was a case where a blanket 300-second cut severed a streaming turn that was billed in full (**$1.84 billed vs cost_usd $0.0074**). That is why it was split out as `STREAM_TIMEOUT_S = 930`.
    - PR #6710 body: *"Keep the browser session and tool history intact. A successful inference gives the next turn a fresh budget."*
  - 🧠 **AI Code Inference:**
    - It separates the **infrastructure layer** (model-request retries handled automatically by code) from the **logic layer** (cell failures, where the model decides for itself whether to retry within `max_steps`). This is in the same spirit as the removal of `max_failures` noted in the REMOVED notice in `service.py`.
    - Splitting state into a **persistent layer (files, browser)** and a **volatile layer (Python variables)** is a kind of implicit checkpoint strategy. The recovery boundary is drawn by asking, "what can we afford to lose because it's cheap to rebuild?"
    - Given that timeout values were adjusted after a cost incident, this team appears to be **tuning its recovery policy with billing data.**

---

### Approach C. Cline — Classifying Errors Three Ways: "Fixed by Retrying / Needs a Different Path / Reproduces No Matter What"

> This mechanism is tagged as Problem 05-01 in the input data. Here it serves as an example of the decision criteria for **"choosing an alternative path."** Detection and rollback of code-edit corruption itself are not part of the collected Cline data.

- **Flow:**
  `Model request fails` → `classifyProviderError` → branch:
  - (a) `isRetryableProviderError = true` (rate limit, 5xx, network): retry after exponential backoff, up to `PROVIDER_ERROR_MAX_RETRIES = 3`
  - (b) `ContextWindowOverflowError`: **does not retry the same request**; re-runs `prepareTurn` with `overflowRecovery = true` (compaction as the alternative path)
    - If there is no history to compact: `CONTEXT_WINDOW_OVERFLOW_NOTHING_TO_COMPACT_MESSAGE`
    - If it still fails after compaction: `CONTEXT_WINDOW_OVERFLOW_RECOVERY_FAILED_MESSAGE`
  - (c) Content-filter block: returns `CONTENT_FILTER_EMPTY_TURN_MESSAGE` (no retry guidance)

- **Key implementation details:**
  - `PROVIDER_ERROR_RETRY_BASE_DELAY_MS = 1_000`, `PROVIDER_ERROR_RETRY_MAX_DELAY_MS = 15_000`. The exponential backoff delay is capped at 15 seconds.
  - Auth errors, context overflow, and other client errors are **never eligible for retry.**
  - An empty response and a content-filter block look like the same "empty turn" on the surface, but are separated into different terminal messages.

- **Implementation code:**
  [agent-runtime.ts (L61-L133)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L133)

- **Pros / Cons / When to use it**
  - ✅ Doesn't spend retry budget on deterministic failures.
  - ✅ "Retry," "change path (compaction)," and "give up + guide the user" are separated at the code level.
  - ✅ Gives users the right guidance for their situation (retry if the response was empty, edit the prompt if it was filtered).
  - ❌ Classification accuracy depends on each provider's error format. If transient and permanent errors arrive in the same format, like OpenRouter's generic `"Provider returned error"`, they can be misclassified.
  - ❌ 3 retries and a 15-second delay cap are more conservative than browser-use (11 retries), so in gateways with long rate-limit windows it may give up too early.
  - 🎯 **Best fit:** Environments that support multiple LLM providers and have diverse failure causes. Also when you want to use error classification as a "next-action selector."

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `agent-runtime.ts` L77-86 comment: *"Retrying only transient errors — and never auth, context-overflow, or other client errors (see isRetryableProviderError) — keeps well-behaved providers on their existing single-request path"*
    - `agent-runtime.ts` L93-99 comment: *"...the two call for opposite user action: an empty response is worth retrying, a filtered one reproduces every time."*
    - There is **no explicit mention in the collected PR/Issue data** of related Issues/PRs.
  - 🧠 **AI Code Inference:**
    - `PROVIDER_ERROR_RETRY_MAX_DELAY_MS = 15_000` looks like a balance between the wait a user will tolerate inside an IDE and the time a rate limit needs to recover.
    - Classifying context overflow as "not retryable but recoverable" implements the principle that **the same input reproduces the same failure, so the input (the context) has to change.** Applied to code-edit failures, it becomes the rule: "don't make the agent fix the same file with the same prompt again; change the context or the approach."

---

### Approach D. OpenManus — Encapsulate the Alternative Path Inside the Tool, and Return Even the Final Failure as a Structured Response

> This mechanism is also tagged 05-01 in the input data. It is covered as a reference example of an implementation pattern for "recovering via an alternative path" (fallback chain + cooldown + turning failures into data).

- **Flow:**
  Load `config.search_config` (`retry_delay = 60`, `max_retries = 3`) → `for retry_count in range(max_retries + 1)` → `_try_all_engines` → try google/baidu/duckduckgo/bing in `_get_engine_order` order → if results are empty, move to the next engine; on success, return along with a `failed_engines` log → if all engines fail, `asyncio.sleep(retry_delay)` and retry the whole sequence → on final failure, return a `SearchResponse` with `error` populated → the `populate_output` validator normalizes it into LLM-friendly text

- **Key implementation details:**
  - The alternative path is defined as **a different implementation (engine) of the same capability.** The LLM does not choose the engine.
  - When all engines fail, a 60-second cooldown × up to 3 retries can block for several minutes in the worst case.
  - Content enrichment (`fetch_content=True`) is bounded by `timeout=10`, body `text[:10000]`, and a 1000-character preview.
  - It returns `SearchResponse(error=...)` instead of raising, so **the agent loop doesn't break.** The LLM receives the failure as an observation and decides what to do next.

- **Implementation code:**
  [web_search.py (L156-L199)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/web_search.py#L156-L199) · [web_search.py (L201-L288)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/web_search.py#L201-L288) · [web_search.py (L290-L320)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/web_search.py#L290-L320) · [web_search.py (L64-L103)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/web_search.py#L64-L103)

- **Pros / Cons / When to use it**
  - ✅ The LLM is unaware of infrastructure-level recovery. No tokens are spent on retry decisions.
  - ✅ Returning failures as data keeps the outer loop robust.
  - ❌ It doesn't distinguish failure causes (429, network, genuinely no results). **A query that truly has no results is also treated as an infrastructure outage and enters the 60-second cooldown.** This is exactly the "retrying deterministic failures" problem Cline tries to avoid.
  - ❌ It uses synchronous I/O, running `requests.get` in an executor.
  - 🎯 **Best fit:** Read-only (idempotent) tools with multiple equivalent alternative implementations and no state changes.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - PR #772: *"I have some long-running projects ... I need robust web search because they keep failing."*, *"Critical for addressing API rate limits and unstable network conditions"*
    - PR #549 maintainer comment (@mannaandpoem): *"No need for GoogleSearch and BaiduSearch two WebSearch tools. Just one WebSearch"*
    - Tool description: *"If the primary search engine fails, it automatically falls back to alternative engines."*
  - 🧠 **AI Code Inference:**
    - Hiding the alternative path inside the tool aims at two things at once: shrinking the tool-selection space (linked to 04-01) and reducing the LLM's cost of making retry decisions.
    - However, this pattern is safe **only for idempotent read tools.** If a state-changing tool like a file writer "retries with a different implementation," a second write can pile on top of a partially applied state. This is why it can't be carried over unchanged to a code-editing agent.

---

## 3. Tracing the Issue · PR Decision Process

The collected Issue/PR data consists of one browser-use item (#6710) and two OpenManus items (#549, #772). Design decisions for Aider and Cline can be confirmed only through code comments and docstrings.

### 3-1. Browser Use PR #6710 — "The run dies once SDK retries are exhausted"

```mermaid
flowchart LR
  A["Problem raised: 3 consecutive 429s exhaust default SDK retries → run terminates"] --> B["Regression confirmed: 0.13.14 recovered even from 10 consecutive 429s"]
  B --> C["Design: 11-attempt budget per inference (including SDK initial attempt)"]
  C --> D["Adopted: turn off SDK retries afterward, retry only the failed inference, keep session and tool history"]
  D --> E["Remaining limits: stops if wait exceeds 60s or delivery deadline has under 1s left; transport layers with their own retries are outside the budget"]
```

- Link: [PR #6710 — fix(agent): recover from transient HTTP 429s after SDK retries](https://github.com/browser-use/browser-use/pull/6710)
- 📌 **Developer Evidence:**
  - The problem was that "when 429 occurs three times in a row, the default SDK retries are exhausted and the run terminates." The earlier version 0.13.14 recovered from up to 10 consecutive 429s, so this was a **functional regression.**
  - The decision is an 11-attempt budget per inference, including the SDK's initial attempt. After that, SDK retries are turned off and only the failed inference is retried. It honors explicit retry opt-outs, quota errors, and provider-requested delays.
  - *"Keep the browser session and tool history intact. A successful inference gives the next turn a fresh budget."*
  - The remaining limits are that it stops if the requested wait exceeds 60 seconds or less than 1 second remains before the delivery deadline, and that transport layers with their own retry loops are left outside the budget.
- 🧠 **AI Code Inference:**
  - If SDK retries and app-level retries **nest on top of each other**, the real number of attempts multiplies. The reason for turning off SDK retries after the first attempt is to consolidate budget accounting in one place (`rate_limit_attempts`).
  - "A fresh budget on success" means the budget applies to **a streak of consecutive failures, not the whole run.** This prevents sporadic 429s in a long task from accumulating into an early termination.

### 3-2. OpenManus PR #549 → PR #772 — From "Add Engines" to "Engine Fallback Chain"

```mermaid
flowchart LR
  A["PR #549: request to add Baidu and DuckDuckGo engines"] --> B["Maintainer: don't expose multiple search tools, use a single WebSearch"]
  B --> C["Single-tool structure mapping engine strategies by key"]
  C --> D["PR #772: frequent 429s in long runs → fallback_engines + retry_delay 60 + max_retries 3"]
  D --> E["Remaining limits: failure types not distinguished, worst-case wait of several minutes, LLM can't control engines"]
```

- Links: [PR #549 — feat: add Baidu, DuckDuckGo search tool and optional config](https://github.com/FoundationAgents/OpenManus/pull/549) · [PR #772 — feat(search): Add configurable fallback engines and retry logic for robust web search](https://github.com/FoundationAgents/OpenManus/pull/772)
- 📌 **Developer Evidence:**
  - In #549 the maintainer asked: *"No need for GoogleSearch and BaiduSearch two WebSearch tools. Just one WebSearch"*. This is where the structure of not exposing alternative engines to the LLM was settled.
  - The problem in #772 was that web search failed often and 429s were frequent in long-running projects. Multi-engine failover and a full-sequence retry were adopted, and the maintainer approved after asking for conflict resolution.
- 🧠 **AI Code Inference:**
  - Across the two PRs, the question "who chooses the alternative path" moved **from the LLM to code inside the tool.** As a result, the LLM doesn't know the cause of failure and only receives an `error` string. The cost of this decision is a weakened channel for passing the failure cause upstream.

### 3-3. Aider / Cline — Little PR Data, So the Summary Is Code-Evidence-Driven

- **Aider:** No explicit mention in the collected PR/Issue data. The decision traces visible in the code are:
  - TypeScript excluded from tree-sitter linting (see the #1132 comment; the issue body was not collected)
  - flake8 restricted to fatal codes
  - `max_reflections = 3`
- **Cline:** No explicit mention in the collected PR/Issue data. The rationale for the retry and classification policy can be confirmed only from the comments at `agent-runtime.ts` L77-86 and L93-99.
- **Suggested follow-up search keywords:**
  - Aider: `"max_reflections"`, `"lint reflection loop"`, `"/undo"`, `"auto-commits dirty"`, `"test-cmd auto-test"`, `#1132 typescript tree-sitter`
  - Cline: `"checkpoint restore"`, `"shadow git"`, `"isRetryableProviderError"`, `"ContextWindowOverflowError"`, `"content filter empty turn"`
  - Common: `"rollback after failed edit"`, `"workspace snapshot"`, `"git stash agent"`

---

## 4. Technical Comparison and Selection Criteria

| Comparison item | Aider | Browser Use | Cline | OpenManus |
|---|---|---|---|---|
| Core mechanism | Lint result → `TreeContext` context → LLM reflection loop (forward fix) | Kill-and-restart only the hung worker, preserve persistent state + infrastructure retry budget of 11 | Three-way error classification (retry / change path / terminal) | In-tool engine fallback chain + cooldown retry |
| Decision criteria / trigger | tree-sitter ERROR nodes, `compile()` failure, flake8 fatal codes, external lint `returncode != 0` | Cell timeout, `isinstance(e, TRANSIENT)`, `TRANSIENT_FAILED_CODES` | `classifyProviderError`, `isRetryableProviderError`, `ContextWindowOverflowError` | Engine result is empty or an exception is raised |
| When it runs | Right after an edit is applied (coupled to the pre/post-commit flow) | On timeout during cell execution / on model request failure | On model request failure | Inside tool execution |
| Can pre-corruption state be restored? | No rollback in the collected code. Forward fix only (git commit is mentioned only in the architecture summary) | Volatile state (Python variables) is discarded; persistent state (files, browser) is **preserved as-is** (corruption included) | Original conversation (messages.json) is preserved immutably. Restoring code state is outside the collected data | Not applicable (idempotent read tool) |
| Extra LLM call cost | 1 per reflection, up to 3 | Retries only the failed inference (up to 11; some failed codes are not billed). Adds a state-reconstruction turn after restart | Up to 3 retries. A compaction call on overflow | 0 (handled inside the tool) |
| Expected risks / failure modes | Errors remain if unresolved within 3 attempts, detection missed due to RecursionError, TS unchecked | Partially written files remain, early termination from misclassifying new transient codes, billing accumulation | Misclassification with providers whose error formats are ambiguous, early give-up due to the 15s cap | Queries with no results still wait 60s×3, loss of cause information |

### Architecture Selection Guide (If-Then)

- **If** most failures are *local errors that can be detected statically right after an edit* (syntax, names)
  → **Then** use an Aider-style reflection loop as the first line of defense. Normalize the detector to "fatal errors only" and the feedback to "error + parent-scope context."
- **If** the execution unit *can hang or crash* and there is external state that is expensive to lose (a browser session, long-running computation results)
  → **Then** draw a persistent/volatile boundary the Browser Use way, restart only the volatile side, and explicitly tell the model what disappeared.
- **If** *deterministic failures* are mixed in, where repeating the same attempt won't change the result
  → **Then** put a Cline-style classifier up front. For deterministic failures, connect **an input change (context compaction, switching approach)** or **an immediate stop + user guidance** instead of a retry.
- **If** there are equivalent alternative implementations and the tool is *idempotent*
  → **Then** use an OpenManus-style internal fallback chain. But include the failure-cause code in `error` so the LLM can reason about it.
- **If** the tool *changes state* and the reflection loop can fail (= the typical situation for a coding agent)
  → **Then** none of the above is sufficient alone. You need a hybrid of **pre-edit snapshot + reflection loop + snapshot restore and a different approach when the limit is exceeded** (Chapter 5, Option D). No directly verified implementation of this rollback layer exists in the collected data, so it must be confirmed through your own experiments.

---

## 5. Applying It to Your Project (Experiment Design)

### Scenario: An internal backend service (Python, pytest) bug-fixing agent
An agent receives an incident ticket, finds the culprit file, and fixes it. It then runs the related tests and self-corrects if they fail. During the work, a local DB container and fixture data (persistent state) coexist with analysis objects the agent has loaded into its REPL (volatile state).

**Evaluation dataset:** Reproduce 120 real past bug-fix PRs (including ground-truth tests). Of these, 30 are deliberately built as trap cases (large files, deep nesting, multi-file renames) in which "the first edit is highly likely to produce a syntax or naming error."

### Experimental Groups

| Group | Configuration |
|---|---|
| **A (Baseline)** | Uses only an Aider-style lint reflection loop. Edit → detect fatal lint (E9/F8xx) → up to 3 reflections with `TreeContext` context → run tests once → if they fail, terminate in that state. Forward fix only, no rollback. |
| **B (Classification-based path selection)** | A plus a Cline-style error classifier. Failures are split into `transient (infrastructure)` / `deterministic — input change required (repeated same error signature, context overflow)` / `terminal (environment error, permissions, missing dependency)`. Deterministic failures are not retried with the same prompt. Instead, the agent is directed to expand context (add callers and test code) or switch approach. |
| **C (Execution isolation + partial restart)** | A plus Browser Use-style execution isolation. pytest and the REPL run in a separate worker process group. On timeout, the whole process tree is killed and the worker restarted. The DB container and fixtures are preserved. The model receives a `RESTARTED` message stating what was preserved and what was lost. |
| **D (Hybrid)** | Creates a working-tree snapshot right before the edit (git stash or temporary worktree; **a proposal with no evidence in the collected data, needs validation**). Then applies A's reflection loop, B's classifier, and C's execution isolation in sequence. If the reflection limit is exceeded or the failure is classified as deterministic, **restore from the snapshot**, put a failure summary (approach tried, error signature) into the context, and retry once with a different approach. A final failure is returned as an OpenManus-style structured response (`status`, `error_class`, `last_diff`, `restored=true`). |

```mermaid
flowchart LR
  S["Pre-edit snapshot"] --> E["Apply LLM edit"]
  E --> L{"Fatal lint passed?"}
  L -- "No, reflections < 3" --> R["Reflect on error + TreeContext"] --> E
  L -- "Yes" --> T["pytest in isolated worker"]
  T -- "Timeout" --> K["Kill tree → restart worker → send RESTARTED notice"] --> T
  T -- "Pass" --> C["Commit / return result"]
  T -- "Fail" --> CL{"Classify error"}
  L -- "No, reflection limit exhausted" --> RB
  CL -- "Transient" --> T
  CL -- "Deterministic" --> RB["Restore snapshot + inject failure summary"] --> E2["Retry once with a different approach"]
  CL -- "Terminal" --> F["Structured failure response + user guidance"]
```

### Metrics

| Metric | Definition | Why measure it |
|---|---|---|
| **Resolution rate** | Share of cases that pass the ground-truth test without breaking existing tests | Final quality |
| **Residual corruption rate** | Share of cases where, at the end of the task, a file fails `compile()` or there are newly broken tests compared with before the task | The core problem of this chapter: did it avoid wrecking the repository even when it failed? |
| **Pointless retry rate** | Reflections where the same error signature (file:line + error code) appeared 2+ times in a row / total reflections | Effect of the classifier (B, D) |
| **Hang recovery rate / progress loss** | Share of timeout cases where work continued, and turns spent rebuilding state after restart | Effect of execution isolation (C, D) |
| **Cost and latency** | Input/output tokens per case, LLM call count, wall-clock p50/p95 | Overhead added by the recovery layer |
| **Human intervention rate** | Share of cases where a person had to revert or fix manually | The ultimate proxy for operational burden |

### Hypotheses

- **H1 (Rollback effect):** D will substantially lower **residual corruption rate** compared with A (target: at most half on the 30 trap cases). Resolution rate will be equal or higher.
  - *Falsification condition:* If the retry after snapshot restore repeats the same error and the resolution rate doesn't improve, it means that "restore" works but the "alternative path" isn't a real alternative. In that case, revisit the failure-summary design in the retry prompt.
- **H2 (Classification effect):** B will lower **pointless retry rate** and reduce token cost compared with A. The drop in resolution rate will be within 2 percentage points.
  - *Falsification condition:* If the classifier misclassifies flaky tests as "deterministic" and early give-ups increase, resolution rate will drop. In that case, add a confirmation step that reruns the same test once before classifying.
- **H3 (Verifying the limits of isolation):** C will reduce progress loss in cases where a hang occurs. However, **its residual corruption rate will be similar to A's**, because partially written files and fixture changes are preserved together as "persistent state." If this hypothesis holds, it is evidence that C alone doesn't solve this problem and that D's snapshot layer is needed.
- **H4 (Cost justification):** D's per-case cost will be higher than A's, but the "added cost per 1-point resolution-rate gain" and the "added cost per human intervention avoided" will be lower than the cost of a human engineer's time. If that comparison doesn't hold, apply D selectively, only to trap-type (high-risk) cases.

> 🧠 **AI Code Inference:** The reason for setting up H3 separately is that Browser Use's docstring *"files and the browser survive"* states the scope of recovery precisely. This design is for **hang recovery**, not for **rolling back file corruption.** If you mix the two problems into a single metric, you will overestimate the effect of C.

---

## 6. Applicability Conditions and Remaining Limits

### Preconditions for These Designs to Work Well
- **A corruption detector must exist.** Aider-style reflection starts only when there is a "it's broken" signal. **Semantic errors** that lint or compilation can't catch (inverted logic, wrong constants) go undetected without tests. With the default `auto_test = False`, these errors pass straight through.
- **The persistent/volatile boundary must be clear.** Browser Use-style partial restart is safe only when the system and the model understand "what survives" to mean the same thing.
- **Error formats must be classifiable.** Cline-style classification is accurate only when providers and tools emit distinguishable error types or codes.
- **The alternative path must be idempotent.** An OpenManus-style fallback chain can be used as-is only for read tools.

### Edge Cases

| Edge case | What breaks | Mitigation |
|---|---|---|
| **Side effects outside the snapshot boundary** | If the agent ran a DB migration or sent a write to an external API, restoring the working tree doesn't revert the state of the world. | Mark tools with side effects as "irreversible." Put a confirmation gate before execution, or register a compensating transaction (down migration) alongside. |
| **Preserved partially written files** | When a worker is killed by a timeout, a half-written output file remains as "persistent state" (a structural limit of the Browser Use approach). | Enforce atomic writes: write to a temp file, then rename. Include a "list of files modified in the last N seconds" in the restart message. |
| **Failure of the detector itself** | On a deep AST, `RecursionError` causes linting to be skipped, and in languages excluded from tree-sitter linting such as TypeScript, **"no errors" and "not checked" are indistinguishable.** | Return lint results in three states: `passed / failed / skipped`. If `skipped`, require running tests. |
| **Flaky tests** | The same input gives different results, so the "deterministic vs. transient" classification wobbles. Rollback and retry may repeat pointlessly. | Rerun the failing test once to confirm reproducibility before classifying. Quarantine known-flaky tests from the verdict. |
| **Non-atomicity of multi-file edits** | If it fails when only 3 of 5 files have been applied, per-file reflection can't see the absence of the other 2 as an error. | Snapshot and restore per edit set. Adopt an "apply all or roll back all" policy. |

### Production Checklist
1. **[ ] Have you separated the recovery budget by layer?** Infrastructure retries (Browser Use 11 / Cline 3), logic reflection (Aider 3), and retry after snapshot restore (1) must not eat into each other's budgets. Also check that SDK retries and app-level retries don't nest and multiply the real attempt count.
   - 📌 **Developer Evidence:** PR #6710 turns off SDK retries after the first attempt and accounts for the budget in one place.
2. **[ ] Have you separated timeouts by task type?** If a single timeout cuts off a streaming response, you get the incident of "it failed but was billed in full."
   - 📌 **Developer Evidence:** The $1.84 billing case in the `loop.py` L119-122 comment and the split into `STREAM_TIMEOUT_S = 930`.
3. **[ ] On final failure, is the repository in its pre-task state or an explicitly marked state?** Don't commit the state as-is after exceeding the reflection limit. If you can't restore, at minimum hand a `dirty` flag and the last diff to a human.
4. **[ ] Do you notify the model of the recovery as a contract?** After a restart, restore, or path change, deliver a structured message saying "what was preserved, what was lost, and which approaches already failed." Otherwise the model acts on the assumption that vanished variables or rolled-back code still exist.
5. **[ ] Is the failure cause passed upward?** An in-tool fallback must not collapse the cause (429 / network / no results) into a single `error` string.
   - 🧠 **AI Code Inference:** In the OpenManus #549 → #772 flow, moving the choice inside the tool lost cause information. The way to compensate is to add an `error_class` field.

### Remaining Limits (An Honest Assessment)
- The collected data contains **no code evidence for a snapshot-based rollback implementation.** The restore layer in Chapter 5 Option D is a design proposal. Snapshot creation cost (large monorepos), conflicts with concurrent user edits during restore, and mismatches between IDE buffers and disk state must be verified through your own experiments.
- None of the four repos shows, in the collected data, logic that detects "whether the same error signature is repeating" to stop the reflection loop early. Aider limits the loop only with a count cap (3).

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "When an LLM edit introduces a syntax error, why not just revert with git? Why have a reflection loop?"

**Follow-up:** "Conversely, what's the problem if you have only a reflection loop and no rollback?"

**Model reasoning:**
1. **Start with the cost asymmetry.** Rollback throws away the entire edit. If the LLM's edit was 90% correct and only one parenthesis was wrong, regenerating after a rollback means rebuilding the correct 90% too, and it may introduce new errors elsewhere. Aider-style reflection, on the other hand, supplies only the error line and parent-scope context and asks for a **local fix**, which is much cheaper.
2. **Name the reflection loop's failure mode.** If local fixes don't converge, corruption remains after the 3-attempt cap. Each reflection stacks on the previous corruption, so the state drifts further from the original intent (cascading corruption).
3. **The conclusion is layering.** "Forward fix first (cheap, solves most cases); restore when the limit is exceeded (expensive but safe)." The trade-off is **the low cost of local fixes vs. the risk of accumulated corruption**, and you draw the boundary by reflection count or whether the same error signature repeats.
4. One more point: Aider restricting flake8 to fatal codes follows the same logic. If you make the LLM reflect on style warnings too, you open a path for it to **create new corruption** through unnecessary edits.

### Q2. "When a running cell hangs, killing the process wipes its state. How would you design around that?"

**Follow-up:** "Is preserving files a benefit or a risk?"

**Model reasoning:**
1. **Split state by reconstruction cost.** Browser Use drew its boundary with "files and the browser survive." Things that are expensive to rebuild, like a logged-in browser session, live outside the worker; only things the model can recreate, like Python variables, live inside it.
2. **Make the process tree the unit of termination.** Killing only the worker leaves child processes orphaned and holding resources, so terminate at the process group or job object level.
3. **Answer the follow-up: it's both.** Preservation saves progress, but **it also preserves the corruption.** A half-written file stays. So you need to state the scope precisely: this design is "hang recovery," not "corruption rollback." The remedies are atomic writes (temp file + rename) and including a list of recently modified files in the restart notice.
4. **Emphasize the contract with the model.** Without the `RESTARTED` message, the model rewrites code that references vanished variables and immediately hits a `NameError`. Recovery doesn't end with system behavior; it includes **updating the model's world model.**

### Q3. "How do you set a retry policy? How many attempts is right?"

**Follow-up:** "browser-use uses 11 and Cline uses 3. Which is correct?"

**Model reasoning:**
1. **Classification comes before count.** As the principle in the Cline comment says, deterministic failures such as auth errors, context overflow, and content filtering give the same result no matter how many times you retry. The retry count matters **only for transient failures.** For deterministic failures, connect a different path: "change the input (compaction)" or "stop + guide."
2. **Set the count from the environment and evidence.** browser-use's 11 is chosen to match the recovery capability of the earlier version (0.13.14) without regression. It presumes long runs and gateway environments with frequent rate limits. Cline's 3 retries and 15-second cap are presumably tuned to the latency a human will tolerate inside an IDE. **Both are right; their premises differ.**
3. **Scope the budget.** "A fresh budget on success" (PR #6710) applies the budget to a **streak of consecutive failures** rather than the entire run. It's a design that keeps sporadic failures in a long task from accumulating into early termination.
4. **Observe cost.** Tune the retry policy with billing data. Unbilled failure codes (`request_timeout`, `upstream_stream_failed`) can be retried aggressively, but cutting a stream with a timeout can still result in being billed in full for a failure.

### Q4. "Can the pattern of hiding the alternative path inside the tool, like in the search tool, be used for file-editing tools too?"

**Follow-up:** "If you leave the choice of alternative path to the LLM, what do you lose and what do you gain?"

**Model reasoning:**
1. **Idempotency is the key condition.** OpenManus's engine fallback is safe because it's a read tool. If a file-write tool internally does "diff application failed → retry with a whole-file write," the second write can overlap a state left by a partially applied first attempt. To use internal fallback in a state-changing tool, there must be **a step that restores the original state before each attempt.**
2. **What in-tool fallback gains:** The LLM's choice space and token cost shrink (the reason the maintainer in #549 asked for a single WebSearch).
3. **What in-tool fallback loses:** Failure-cause information. OpenManus treats even "a query that genuinely has no results" like an infrastructure outage with a 60-second cooldown. The LLM receives only an `error` string and can't conclude "I should change the query."
4. **Compromise:** Keep infrastructure-level alternatives (engine swaps, retries) inside the tool. **Leave semantic-level alternatives (changing the query, switching the editing approach) to the LLM**, but pass the cause via a structured `error_class`. In other words, assign recovery responsibility by "who can actually fix this failure." That is the common principle running through all four repos' designs. Aider trimmed internal traceback frames the LLM can't fix, and Browser Use split the work so that code handles infrastructure retries while the model handles cell failures.
