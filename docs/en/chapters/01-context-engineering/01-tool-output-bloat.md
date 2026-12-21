---
chapter: "01"
chapter_title: "Context Engineering"
problem_id: "01-01"
title: "Accumulating Tool Results Cause Token Explosion"
repos: ["deepagents", "browser-use", "cline", "opencode"]
tags: ["context-engineering", "tool-output-offloading", "compaction", "summarization", "prompt-caching", "token-budget"]
---

# Chapter 01. Context Engineering — Problem 01. Accumulating Tool Results Cause Token Explosion

> **Core question:** How do you stop context from exploding?

## 1. Problem Statement

An agent loop runs as `model call → tool_call → append ToolMessage → model call again`. In this structure, **once a tool result enters the history, it is re-sent with every subsequent request.** Token explosions mostly occur under four conditions:

| Condition | Real-world example | Accumulation pattern |
|---|---|---|
| Tools whose output size is unrelated to input size | `grep -r`, `kubectl logs`, `cat` on a large file, a web page DOM dump | Tens of thousands of tokens in a single call |
| Repeated-observation tools | Browser screenshots, status polling | Small per call, but accumulates over N calls |
| Exploratory tasks | RCA, codebase exploration | Dozens of calls to the same kind of tool |
| Long-running sessions | Coding sessions with tens to hundreds of steps | Results that are already useless keep getting re-sent |

Left unchecked, failures cascade in this order:

1. **Quadratic cost growth.** The input tokens at step k are the sum of all accumulated results, so total input tokens per session grow roughly quadratically with step count. The OpenCode developers explain why they cap the working window of Claude 1M models at 432k: *"a session left to grow to the usual 850k pays for about twice the context per step"*
2. **Prompt cache collapse.** If you frequently edit past messages to free up space, the prefix changes and you get cache misses. Browser Use recorded the following measurement: *705 steps, 27.8M input, 1.6M cached*. That works out to a cache hit rate of about 5.8% (AI calculation).
3. **Degraded reasoning quality.** The one clue you actually need gets buried in tens of thousands of irrelevant log lines.
4. **Hard failure.** Exceeding the context window makes the request itself fail with an overflow error. If you then try to "recover by summarizing with an LLM," the summarization request can fail for the same reason.

The solutions fall into two layers. The four repos combine these layers differently.

- **Source-level:** Truncate tool results, or move them out to files, *before* they enter the history.
- **History-level:** Summarize or remove the already-accumulated history *after the fact*.

---

## 2. Dissecting How Each Open-Source Project Solves It

### Approach A. Deep Agents — Two-layer defense: "offload large results to files and leave a stub" + "fraction-triggered summarization"

Deep Agents implements both layers in its middleware stack.

- `FilesystemMiddleware` handles the **source level** via the `wrap_tool_call` hook.
- `SummarizationMiddleware` handles the **history level** via the `wrap_model_call` hook.

#### A-1. Offloading large tool results (FilesystemMiddleware)

- **Flow:** `Tool executes → measure result size in tokens → if over threshold, save the full result to a backend file via _offload_tool_result → build a head/tail preview with _create_content_preview (showing the number of omitted middle lines) → replace the ToolMessage with a "file path + preview" template → the agent re-reads only the needed range via read_file(file_path, offset=N, limit=M)`
- **Key implementation details:**
  - Token estimation uses the `NUM_CHARS_PER_TOKEN` ratio (character-count based). The input data does not give a concrete value for the offload threshold.
  - The legacy template `_LEGACY_TOO_LARGE_TOOL_MSG` explicitly instructs the agent to "read only part at a time, specifying offset and limit." In other words, **the stub itself is a prompt that teaches the agent how to re-read.**
  - The Nemotron model-specific harness profile uses `_DEFAULT_READ_LIMIT = 500` lines and `_MAX_READ_NOTICE_LINES = 2`. In addition, `ReadFileContinuationNoticeMiddleware` appends a notice to read the next page with `offset={offset + limit}` when a result hits the limit *exactly*.
  - Video is returned as frames sampled every `_VIDEO_SAMPLING_RATE = 0.5` seconds. The raw binary is never inserted.
  - `_parallel_file_mutation_error` blocks conflicting parallel write/edit calls to the same path. This safeguard is necessary because offloaded files and working files share the same backend.
- **Implementation code:**
  - [filesystem.py (L99-L118)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L99-L118): entry points `_offload_tool_result`, `_offload_history_messages`, `_create_content_preview`
  - [filesystem.py (L126-L151)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L126-L151): `_LEGACY_TOO_LARGE_TOOL_MSG` / `_LEGACY_TOO_LARGE_HUMAN_MSG`
  - [filesystem.py (L220-L246)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L220-L246): `_parallel_file_mutation_error`
  - [filesystem.py (L305-L333)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L305-L333): `_handle_video_read`
  - [_nvidia_nemotron_3_ultra.py (L148-L208)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/profiles/harness/_nvidia_nemotron_3_ultra.py#L148-L208): `ReadFileContinuationNoticeMiddleware`

#### A-2. Token-threshold conversation compaction (SummarizationMiddleware)

- **Flow:** `Enter wrap_model_call → compute current tokens with count_tokens_approximately → check trigger conditions (AND combination of tokens/messages/fraction) → (at a lower threshold) shrink only old tool_call arguments via TruncateArgsSettings → when the main threshold is met, summarize messages before the keep window with an LLM using DEEPAGENTS_DEFAULT_SUMMARY_PROMPT → append the originals to /conversation_history/{session_id}.md → save base64 media under media/ via _offload_inline_media and replace it with XML reference tags → record a SummarizationEvent in state and evict the old messages`
- **Key implementation details:**
  - The default trigger is `trigger=('fraction', 0.85)`: compaction happens at 85% of the context window. Recent messages are kept verbatim up to `keep=('fraction', 0.10)`.
  - The budget for the summarization request itself is managed by three constants:
    - `_INPUT_HEADROOM = 0.95`: use at most 95% of the input limit
    - `_OUTPUT_RESERVE_CAP_DIVISOR = 4`: divisor for the output reservation cap
    - `_SUMMARY_REPLY_FLOOR = 8192`: guarantees at least 8,192 tokens for the summary reply
  - `TruncateArgsSettings` is a **lightweight pre-optimization that fires at a lower threshold than full compaction.** It shrinks only the args values of `AIMessage.tool_calls` before the keep window. The targets are large arguments the model *wrote*, such as `write_file` contents or `edit_file` patches.
  - When `SummarizationToolMiddleware` is also used, the agent can call the `compact_conversation` tool directly to compact at a moment of its choosing.
- **Implementation code:**
  - [summarization.py (L1-L60)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L1-L60): module docstring (storage path conventions, media offloading)
  - [summarization.py (L114-L131)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L114-L131): `DEEPAGENTS_DEFAULT_SUMMARY_PROMPT` (instructions for preserving media reference tags)
  - [summarization.py (L146-L169)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L146-L169): token budget constants
  - [summarization.py (L189-L272)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L189-L272): `SummarizationEvent`, `TriggerClause`, `TruncateArgsSettings`, `SummarizationState`
- **Pros:**
  - Combines source-level and history-level defenses for layered protection.
  - The fraction trigger automatically adapts to each model's window size.
  - Originals remain on file, so they can be consulted again after summarization.
- **Cons:**
  - More `read_file` round trips.
  - Every summarization adds an LLM call.
  - Appending to a single `session_id` file means concurrent sessions can collide.
  - If the summarization call fails, `file_path` is recorded as None and the history cannot be recovered.
- **Best suited for:** codebase-exploration agents with many large-output tools such as grep/execute, and long-running tasks.
- **Design intent:**
  - 📌 **Developer Evidence:**
    - summarization.py L44-51 docstring: *"Offloaded messages are stored as markdown at /conversation_history/{session_id}.md ... Base64 media in evicted messages is written separately under <artifacts_root>/conversation_history/media/ and referenced by path from the markdown, so the history file stays text-only"*
    - L231-258 `TruncateArgsSettings` comment: *"lightweight, pre-summarization optimization that fires at a lower token threshold than full conversation compaction"*
    - filesystem.py L126-135: *"make sure to only read part of the result at a time ... specifying an offset and limit"*
    - Nemotron harness L202-207: *"The file likely continues past this window. To read further, call read_file again with offset={offset + limit}"*
    - No explicit mention of the Issue/PR that introduced this design in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - The two-stage structure of argument truncation followed by full summarization is a cost-ladder strategy: "use the cheap measures that need no LLM call first."
    - Isolating `ReadFileContinuationNoticeMiddleware` in a model-specific harness appears to address one model's failure mode: mistaking a result that hit the limit exactly for the end of the file. The fix avoids polluting the general-purpose logic.
    - This is evidence that the developers are aware of **the weakness of the offload approach: it depends on the model's "willingness to re-read."**

---

### Approach B. Browser Use — "Remove the serialization layer and let the model extract directly" + worker-side 12,000-character truncation + cache-friendly batch screenshot pruning

Browser Use 1.0 changed the approach at its root. In 0.x, the DOM tree was serialized and put into the context at every step. 1.0 drops that and has the model **print only the values it needs** from a persistent Python REPL cell, using `js()` or raw CDP. In other words, it eliminates the "dump-style tool" that causes token explosions in the first place.

#### B-1. Cell output truncation + preserving the full text in a file

- **Flow:** `Model calls the python(code) tool → repl.call('exec', ...) runs the cell in a worker subprocess, writing stdout/stderr to per-cell files → clip(text, path) cuts anything over MAX_OUTPUT_CHARS and appends "[Truncated. Full captured output: {path}]" → loop.python() appends any error message and returns it as a ToolMessage`
- **Key implementation details:**
  - `MAX_OUTPUT_CHARS = 12_000` is applied **in the worker, not in the parent process**. A huge print therefore never crosses the IPC channel (`MAX_IPC_REQUEST = 65_536 - 128`).
  - `_head` reads only the *beginning* of the file. Even if a cell printed gigabytes before hanging, memory does not blow up.
  - Images are limited to `MAX_IMAGES_PER_CELL = 4` and a maximum side length of `MAX_IMAGE_SIDE = 2048` px.
- **Implementation code:**
  - [session.py (L42-L42)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L42-L42): `MAX_OUTPUT_CHARS`
  - [session.py (L208-L219)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L208-L219): `clip` / `_head`
  - [worker.py (L63-L64)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L63-L64): `MAX_IMAGES_PER_CELL` / `MAX_IMAGE_SIDE`
  - [legacy.py (L23-L23)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/legacy.py#L23-L23): `_IN_PYTHON` (no DOM/Page/Element API)
  - [loop.py (L209-L211)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L209-L211): `python` tool return

#### B-2. Batch screenshot pruning that respects the prompt cache

- **Flow:** `screenshot() attaches a native image to the tool result → count tool results carrying images → when PRUNE_IMAGES_AT (20) is reached, remove all images except the latest KEEP_IMAGE_RESULTS (2) in one pass → from the next request onward, the cache rebuilds on the new prefix`
- **Key implementation details:**
  - The core of this design is **hysteresis**. Nothing is touched up to 20 images; at 20, it drops to 2 in one shot.
  - Deleting old images on every screenshot would change past messages and cause a cache miss on every request.
  - Conversely, never deleting them runs into Anthropic's limit of 100 images per request.
  - With `use_vision=False`, no images are sent at all (`Session.vision`).
- **Implementation code:**
  - [loop.py (L88-L93)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L88-L93): `PRUNE_IMAGES_AT` / `KEEP_IMAGE_RESULTS` and the rationale comment
  - [loop.py (L142-L142)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L142-L142): `Session.vision`

#### Evaluation and design intent

- **Pros:**
  - Huge DOMs no longer flow in at every step.
  - The truncated full text stays on disk, so later cells can re-read it.
  - The balance between cache hit rate and image tokens is tuned with measured data.
- **Cons:**
  - What gets extracted depends entirely on the model's ability to write code.
  - The 12,000-character cut is a plain head truncation, so information at the tail, such as error stacks, gets cut off.
  - Just before pruning, you carry the image-token cost of up to 20 images.
  - Old visual evidence is gone permanently.
- **Best suited for:**
  - Precisely extracting data from web pages of inconsistent structure with a model that is strong at coding
  - Long browser sessions that take screenshots frequently
- **Design intent:**
  - 📌 **Developer Evidence:**
    - session.py L42 comment: *"per cell, cut in the worker so a huge print never crosses the channel"*
    - L214 `_head` docstring: *"a cell may have printed gigabytes before it hung"*
    - worker.py L64 comment: *"full-page captures exceeded OpenAI's 30k-patch limit (bub2-002)"*
    - loop.py L88-91 comment: measured cache misses when pruning on every screenshot (*"BU Bench 1.0.3: 705 steps, 27.8M input, 1.6M cached"*), *"Not never: Anthropic rejects a request with more than 100 images."*
    - legacy.py L76: `browser_use.dom` → `_IN_PYTHON` mapping
    - PR [#4587](https://github.com/browser-use/browser-use/pull/4587), [#5541](https://github.com/browser-use/browser-use/pull/5541) (covered in detail in Section 3)
  - 🧠 **AI Code Inference:**
    - A series of patches to the performance and expressiveness of DOM serialization (PRs #4587 and #5541) appears to have ended in **"removing the serialization layer altogether."**
    - The pruning policy prioritizes **cache-prefix stability** over token savings. The design minimizes not "token count" but "billed tokens" (those not covered by cache).

---

### Approach C. Cline — "Never overwrite the original": immutable messages.json + compaction sidecar + deterministic overflow recovery

Cline cares less about "how much you shrink" than about **"whether you still have the original after shrinking."**

- **Flow:** `At the start of each turn, call createContextCompactionPrepareTurn → estimate tokens with createTokenEstimator and compare against resolveEffectiveMaxInputTokens → compact if COMPACTION_TRIGGER_RATIO is exceeded or overflowRecovery=true → if overflowRecovery=true, runBasicCompaction (deterministic); otherwise runAgenticCompaction (LLM) depending on settings → save the result in the compaction sidecar (messages.json stays immutable) → from the next turn, project the sidecar's working context into the request`
- **Key implementation details:**
  - `COMPACTION_TRIGGER_RATIO` is imported from `compaction-shared.ts`. Its concrete value is not in the input data.
  - `DEFAULT_MAX_INPUT_TOKENS`, `DEFAULT_PRESERVE_RECENT_TOKENS`, `DEFAULT_TARGET_RATIO`, `MAX_INPUT_UNDERESTIMATE_FACTOR`, and `LONG_CONVERSATION_TARGET_RATIO = 0.5` determine the target compaction size.
  - From the name `MAX_INPUT_UNDERESTIMATE_FACTOR`, we can tell there is a coefficient that corrects for underestimated token counts.
  - `BUILTIN_COMPACTION_STRATEGIES` contains two strategies, basic and agentic. When an actual overflow occurs, **only the basic strategy, which does not depend on an LLM, is allowed.**
  - The sidecar stores the derived working context together with source-prefix metadata. It is used to verify which prefix of the original a compaction result corresponds to.
  - For manual `/compact`, `SdkCompactionCoordinator.compactTask` acquires the session mutex and then processes read → compact → persist in order.
- **Implementation code:**
  - [compaction.ts (L37-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L37-L167): `ContextPipelinePrepareTurnInput` / `createContextCompactionPrepareTurn`
  - [compaction.ts (L101-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L101-L167): `BUILTIN_COMPACTION_STRATEGIES` / `LONG_CONVERSATION_TARGET_RATIO`
  - [sdk-compaction-coordinator.ts (L1-L145)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-compaction-coordinator.ts#L1-L145): `SdkCompactionCoordinator.compactTask`
- **Pros:**
  - The original transcript stays intact after compaction, enabling checkpoint restoration and auditing.
  - Overflow recovery is deterministic, so a second failure during recovery is structurally ruled out.
- **Cons:**
  - Verifying that the sidecar matches the original's prefix adds implementation complexity.
  - Using the agentic strategy adds LLM call costs.
  - **The input data shows no mechanism for capping the size of each individual tool result at the source.** It is an approach focused on the history level.
- **Best suited for:** coding sessions that run tens of turns or more, and IDE agents where rollback, auditing, and reproducibility matter.
- **Design intent:**
  - 📌 **Developer Evidence:**
    - PR [#10651](https://github.com/cline/cline/pull/10651) description: *"messages.json remains the canonical transcript: full-fidelity, append-only session history. The compaction sidecar stores derived working context plus source-prefix metadata."*
    - sdk-compaction-coordinator.ts L1-25 comment: *"Before this, the VSCode button sent the literal text /compact to the model, which the SDK does not treat as a runtime command, so the model improvised a fake Conversation Summary instead of compacting (CLINE-2503)."*
  - 🧠 **AI Code Inference:**
    - The sidecar separation appears to be a prerequisite for the checkpoint (Time Travel) feature, since overwriting the original would make it impossible to roll back to a specific point.
    - Forbidding the agentic strategy during overflow reflects the safety principle that **"a recovery path must not depend on yet another LLM request."**
    - The CLINE-2503 case is a lesson that "asking the model to compact via text" fails. Compaction must be a runtime command.

---

### Approach D. OpenCode — "Compact ahead of time": background pre-summarization via PRECOMPUTE_LEAD + structured template + multi-stage SHRINK fallback

OpenCode confronts head-on the fact that summarization is *slow* (30–60 seconds). So it builds the summary in advance in a background Fiber, **60,000 tokens before** the limit is reached.

- **Flow:** `Estimate prompt size with estimatePrompt() (measured value + CHARS_PER_TOKEN=4 character-based estimate) → when ceiling - PRECOMPUTE_LEAD (60,000) is reached, precompute() starts a background Fiber → store a SUMMARY_TEMPLATE-format summary in a Precomputed struct → on receiving compact(trigger: auto | overflow | manual), check whether a Precomputed exists → if it exists and the tail is within PRECOMPUTED_TAIL_SHARE (0.4), swap it in immediately, preserving recent raw text up to the keep token count → on failure, retry with progressively smaller targets in SHRINK_STEPS [0.85, 0.7, 0.5, 0.35] → if the background summary fails PRECOMPUTE_MAX_FAILURES (2) times, stop pre-compaction`
- **Key implementation details:**
  - **The lead size is a fixed value.** `PRECOMPUTE_LEAD = 60,000` is not a ratio of the window size. It was back-calculated from data measured in real sessions ("a single step grows by about 22k tokens at p99") and from how much the conversation grows while a summary is being written (30–60 s).
  - The headroom before automatic compaction is set by `RESERVE_SHARE = 0.15` and `RESERVE_MIN = 16,000`. The summary output is guaranteed at least `SUMMARY_OUTPUT_FLOOR = 32,000` tokens.
  - **It is synchronized with the cache.** `CACHE_LIFETIME = 5 * 60,000` ms (5 minutes) and `CACHE_MARGIN = 30,000` ms (30 seconds) coordinate when the background summary starts.
  - `SUMMARY_TEMPLATE` enforces the following 7 sections. In update mode, it merges into and refreshes the existing checkpoint.
    - Objective / Requirements / Decisions / Work State / Next Move / Relevant Files / Important Context
  - **There is also a fallback for when the summarization input itself is too large.** `TRANSCRIPT_LEVELS([0, OUTPUTS_CLIPPED, OUTPUTS_REMOVED, USER_ONLY, OMITTED])` progressively strips tool outputs from the transcript that goes into the summary.
  - Token estimation uses `CHARS_PER_TOKEN = 4`, with an error margin of `ESTIMATE_ERROR = 0.15`.
- **Implementation code:**
  - [compaction.ts (L55-L120)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L55-L120): `Estimate`, `Trigger`, `Outcome`, `Precomputed`, `Background`
  - [compaction.ts (L122-L173)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L122-L173): `SHRINK_STEPS`, `RESERVE_MIN`, `RESERVE_SHARE`, `PRECOMPUTE_LEAD`, `CACHE_LIFETIME`, `PRECOMPUTED_TAIL_SHARE`
  - [compaction.ts (L175-L248)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L175-L248): `buildPrompt`, `SUMMARY_TEMPLATE`, `SUMMARY_RULES`
  - [token.ts (L1-L6)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/util/token.ts#L1-L6): `estimate`, `CHARS_PER_TOKEN`
- **Pros:**
  - Almost no user-visible latency at compaction time.
  - Thanks to the structured template, the information needed to resume work (decisions, next action, relevant files) is unlikely to be dropped.
  - Even if overflow occurs, it recovers automatically through the SHRINK stages.
- **Cons:**
  - If the conversation grows sharply during summarization (about 25k at p99), the tail exceeds `PRECOMPUTED_TAIL_SHARE` and the summary has to be redone from scratch.
  - The 4 chars/token estimate has large error on dense text such as code.
  - If background summarization fails twice, the synchronous delay returns at the next compaction.
- **Best suited for:** long coding sessions with repeated large file reads and tool outputs, and interactive agents where compaction latency hurts the UX.
- **Design intent:**
  - 📌 **Developer Evidence:**
    - compaction.ts L127-132: *"Single steps grew by up to ~22k tokens at p99 in real sessions. How far ahead to start depends on that growth, not on the window, so the lead is fixed."*
    - L155-164: *"Writing one takes 30-60 s, and in that time the conversation grows by a few thousand tokens at the median but by 25k or more one time in twenty"*
    - claude-context-caps.ts L6-10: the reason for capping 1M models at 432k (*"a session left to grow to the usual 850k pays for about twice the context per step"*)
    - PR [#8465](https://github.com/anomalyco/opencode/pull/8465)
  - 🧠 **AI Code Inference:**
    - The `CACHE_LIFETIME`/`CACHE_MARGIN` combination appears designed to send the summarization request while the prompt cache is still alive, so that **the summarization call's own input cost gets a cache discount.**
    - `TRANSCRIPT_LEVELS` guards against the secondary failure where the summarization request itself overflows. The concern is the same as Cline's forced basic strategy, but OpenCode chose to keep LLM summarization and trim its input instead.

---

## 3. Tracing the Decision-Making in Issues and PRs

### 3-1. Browser Use: "From patching the serialization layer to removing it"

```mermaid
flowchart LR
  A["0.x DOM serialization has O(n²) latency on large pages"] --> B["PR 4587: set conversion, _MAX_RECTS=5000, skip listener detection above 10k elements"]
  B --> C["PR 5541: image-only clickable elements indistinguishable → expose alt/title (limits: 3 images / 100 nodes / 100 chars)"]
  C --> D["1.0: browser_use.dom removed, model extracts directly via Python/CDP"]
  D --> E["Remaining limits: extraction quality depends on the model's coding ability, 12,000-char head truncation"]
```

**[PR #4587](https://github.com/browser-use/browser-use/pull/4587) — perf: fix O(n²) bottlenecks in DOM capture for heavy pages**

- 📌 **Developer Evidence:**
  - Problem: With 20k elements, DOM capture took hundreds of seconds and timed out; five consecutive failures terminated the agent.
  - Fixes:
    - Convert the isClickable list to a set
    - Cap `RectUnionPure` at `_MAX_RECTS = 5000`
    - Skip JS listener detection on pages with more than 10k elements
    - 2-second timeout when checking pending network requests
  - In the current commit, that DOM engine has been removed entirely.

**[PR #5541](https://github.com/browser-use/browser-use/pull/5541) — fix(dom): expose image context for clickable elements**

- 📌 **Developer Evidence:**
  - Problem: Image-only clickable elements with no text were indistinguishable from one another in the serialized output.
  - Fix: Exposed the alt/title/aria-label/filename of child images on the parent element, limited to 3 images, 100 traversed nodes, and 100 characters per value. This too is an improvement to the 0.x serializer.
- 🧠 **AI Code Inference:**
  - The two PRs show the **"speed vs. expressiveness" dilemma** facing the serializer.
    - Adding caps for performance (#4587) reduces information.
    - Adding more information (#5541) increases tokens and processing cost.
  - 1.0 sidestepped this dilemma with "task-specific extraction (code the model writes)" instead of "general-purpose serialization."
  - This is a case of **solving the token explosion not by compression but by "fetching less in the first place."**

### 3-2. Cline: "Compaction was destroying the original"

```mermaid
flowchart LR
  A["Old compaction overwrote canonical history, losing the original"] --> B["CLINE-2503: /compact was sent to the model as text, producing a fake summary"]
  B --> C["PR 10651: append-only messages.json + separate compaction sidecar"]
  C --> D["prepareTurn only does request projection; SdkCompactionCoordinator does mutex-based manual compaction"]
  D --> E["Remaining limit: /compact results are ignored in compaction-off sessions"]
```

**[PR #10651](https://github.com/cline/cline/pull/10651) — Preserve canonical session history during compaction ENG-1967**

- 📌 **Developer Evidence:**
  - The old compaction replaced the canonical session history, so the original transcript was lost.
  - The fix keeps messages.json append-only, stores the compaction sidecar separately, and restricts prepareTurn to request projection only.
  - Reviewer @saoudrizwan's point: running `/compact` with `--compaction off` writes the sidecar, but the runtime ignores it. It should either emit a clear failure message or enable the projection path.
  - Coordinator comment (CLINE-2503): The VSCode button sent `/compact` as literal text, so the model invented a fake Conversation Summary.
- 🧠 **AI Code Inference:**
  - Separating the "original (storage)" from the "view sent to the model (projection)" mirrors the database pattern of **event sourcing + materialized views.**
  - The reviewer's point shows the typical side effect of this separation: "configuration mismatch between the write path and the read path."

### 3-3. OpenCode: "Model metadata was blocking the compaction trigger"

```mermaid
flowchart LR
  A["models.dev input limit not reflected"] --> B["Auto-compaction doesn't fire for Codex 5.2 and others"]
  B --> C["PR 8465: use optional input limit in threshold calculation"]
  C --> D["Out of scope: force auto-compaction when the next message itself exceeds the limit"]
  D --> E["Follow-up: overflow trigger + SHRINK_STEPS + precompaction structure"]
```

**[PR #8465](https://github.com/anomalyco/opencode/pull/8465) — fix(opencode): add input limit for compaction**

- 📌 **Developer Evidence:**
  - The input limit from models.dev was not reflected in the compaction trigger, so auto-compaction did not work for some models.
  - Fixed by reading the optional input limit and using it in the threshold calculation.
  - The case where "the next outgoing message exceeds the limit" is a problem of integrating force auto-compaction into `SessionRetry.retryable`, and was left outside the scope of this PR.
- 🧠 **AI Code Inference:**
  - The current commit's `Trigger` type has a separate `overflow` value, along with the `SHRINK_STEPS` fallback. These look like traces of the work this PR left open being reflected in later structure. However, the collected data contains no directly linked follow-up PR.
  - Lesson: **the "context window" and the "input limit" are different values.** Confusing them in the trigger calculation means compaction never fires at all.

### 3-4. Deep Agents

- 📌 **Developer Evidence:** No explicit mention in the collected PR/Issue data. The only evidence is the code docstrings and comments (see Section 2).
- 🔎 **Suggested search keywords for further research:**
  - `deepagents "TruncateArgsSettings"`
  - `deepagents "conversation_history" offload`
  - `deepagents "too large" tool result read_file offset`
  - `deepagents "ReadFileContinuationNotice" nemotron`
  - `deepagents summarization "file_path" None`

---

## 4. Technical Comparison and Selection Criteria

| Criterion | Deep Agents | Browser Use | Cline | OpenCode |
|---|---|---|---|---|
| Core mechanism | Large-result file offload + head/tail stub, fraction-triggered LLM summarization, argument-truncation pre-optimization | Remove dump-style tools (model extracts directly), worker-side 12,000-char head truncation, batch screenshot pruning 20→2 | Immutable messages.json + compaction sidecar projection, basic/agentic strategies | Background pre-summarization + 7-section SUMMARY_TEMPLATE + SHRINK_STEPS fallback |
| Decision criterion / trigger | Result token size (`NUM_CHARS_PER_TOKEN` estimate), `('fraction', 0.85)`, args truncation at a lower threshold | `MAX_OUTPUT_CHARS = 12_000`, `PRUNE_IMAGES_AT = 20` | `COMPACTION_TRIGGER_RATIO`, `overflowRecovery` flag | `ceiling - PRECOMPUTE_LEAD(60,000)`, trigger = auto/overflow/manual |
| When it runs | Right after tool execution (source) + right before the model call (history) | Inside the worker process (source) + when the image-count threshold is reached | Every turn in `prepareTurn` | Prepared in the background before the 60k threshold; swapped in immediately at the threshold |
| Original re-accessible? | Yes: paginated `read_file` on the offloaded file, `/conversation_history/{session_id}.md` | Text: yes (full-text file path). Pruned screenshots: no | Yes: messages.json preserves the full original | No evidence of separate original preservation in the input data (only summary + keep tail confirmed) |
| Extra LLM call cost | On summarization; offload and args truncation cost 0 | Truncation and pruning cost 0 | basic: 0; agentic: incurred | Incurred (in the background). Runs within the cache lifetime, intending a discount |
| Expected risks / failure modes | Misjudging from the preview alone, more `read_file` round trips, `file_path=None` on summarization failure, file collisions across concurrent sessions | If the model prints the whole HTML, 12k accumulates every step; tail information lost to head truncation; past screens lost | Full history sent on stale sidecar or prefix mismatch; compaction off + `/compact` ignored | Re-summarization on rapid tail growth, 4 chars/token estimate error, synchronous delay after 2 failures |

### Architecture Selection Guide (If-Then)

1. **If your tools are "dump-style" (logs, grep, files, DOM) and output can grow large regardless of input**
   → Put a source-level defense (Deep Agents' offload or Browser Use's truncation) in **first**. History compaction alone cannot prevent a single result from blowing out the window.
2. **If your model is strong at writing code and your data structures vary**
   → Do as Browser Use does: remove the "general-purpose serialization tool" and replace it with a "tool where the model writes the query" (SQL, jq, Python). This is the most fundamental solution.
3. **If auditing, rollback, and reproducibility are mandatory** (in-house code agents, regulated domains)
   → Use Cline's immutable original + projection structure. Compaction should be a "view," not a "store."
4. **If compaction latency (30–60 seconds) hurts perceived quality**
   → Use OpenCode's pre-summarization. Set the lead size not as a window ratio but as the **"p95–p99 growth during summary-writing time."**
5. **If prompt caching is a large share of your cost** (Anthropic/OpenAI cache discounts)
   → Don't edit the history frequently; apply Browser Use–style hysteresis (clean up in one pass after N accumulate).
6. **If overflow has actually occurred**
   → The recovery path must be deterministic and independent of the LLM. Cline's forced basic strategy and OpenCode's `TRANSCRIPT_LEVELS` input reduction are examples.
7. **Recommended hybrid baseline:** `Source offload/truncation (0 LLM calls) → shrink old tool args/outputs (0 LLM calls) → background structured summary before the threshold (1 LLM call, within cache lifetime) → keep the original in immutable storage → deterministic fallback on overflow`

---

## 5. Applying This to Your Own Project (Experiment Design)

### Scenario: A production-incident RCA agent

On receiving an incident alert, the agent repeatedly calls the following tools to find the root cause:

- `query_logs(service, time_range)`: thousands to tens of thousands of lines of results
- `get_metrics(...)`
- `read_runbook(...)`
- `git_log(...)`
- `search_incidents(...)`

It takes 25–40 steps on average, and a single log query returns 5k–50k tokens.

### Experiment groups

| Group | Configuration | Repo source |
|---|---|---|
| **Baseline (A)** | Accumulate tool results as-is. When the window is exceeded, simply delete the oldest messages first. | — |
| **Candidate B: source offload** | If a result exceeds N tokens (e.g., 4k), save the whole thing to `/artifacts/{call_id}.log`. Leave only 40 head lines, 40 tail lines, the omitted-line count, and a `read_file(path, offset, limit)` hint in the context. The hard cap on cell output is 12,000 characters. | Deep Agents FilesystemMiddleware + Browser Use clip |
| **Candidate C: history compaction** | At 85% of the window, summarize with a 7-section template (Objective/Decisions/Work State/Next Move/Relevant Files, etc.), and keep the most recent 10% verbatim. Preserve the original in append-only storage. | Deep Agents SummarizationMiddleware + OpenCode SUMMARY_TEMPLATE + Cline sidecar |
| **Hybrid (D)** | B + C, plus: ① shrink old tool args/outputs (no LLM) ② background pre-summarization at `ceiling - lead` (lead = measured p99 step growth × number of steps during the summarization time) ③ deterministic fallback on overflow | Combination of all 4 repos |

### Metrics

- **Accuracy:** RCA correctness on 50 labeled past incidents (both the root-cause service and the cause type must match)
- **Cost:** total input tokens per session, uncached input tokens, number of summarization LLM calls and their tokens
- **Latency:** p50/p95 latency per step, p95 latency on steps where compaction occurred
- **Behavioral metrics:** number of `read_file` re-reads, number of duplicate re-calls of the same tool with the same arguments, number of overflow errors

### Falsifiable hypotheses

- **H1 (B vs A):** B reduces total input tokens per session by **50% or more** versus A while keeping the RCA accuracy drop within **3 percentage points**.
  - Falsified if: accuracy drops by more than 3 pp, or the share of wrong answers that concluded from the preview alone exceeds 10%.
- **H2 (B's failure mode):** In cases where the answer clue was *outside* the preview range of an offloaded result, the rate at which the agent re-reads via `read_file` is **below 70%**.
  - If this hypothesis holds, the stub wording or continuation notice needs improvement (the Deep Agents Nemotron case).
- **H3 (C vs A):** C brings overflow errors to zero, but the p95 latency of compaction steps increases by **30 seconds or more**.
- **H4 (D vs C):** D reduces the p95 latency of compaction steps by **80% or more** versus C, and reduces uncached input tokens by **20% or more** versus C.
  - Falsified if: the discard rate of pre-summaries (tail exceeded) goes above 30%, making summarization LLM cost higher than C.
- **H5 (cache hysteresis):** Changing old-tool-output cleanup from "every step" to "in batch after N accumulate" **lowers billed cost**, even if total tokens increase.
  - This experiment reproduces Browser Use's measurement (1.6M cached of 27.8M input) in your own domain.

---

## 6. Applicability Conditions and Remaining Limits

### Edge cases the open-source projects have not fully solved

- **The "preview misjudgment" problem.** Both Deep Agents and Browser Use show only the head (or head/tail). If the answer line in a log is in the middle, the model may reach a conclusion without re-reading. The very existence of a Nemotron-specific continuation notice is evidence that this problem is real.
- **Token estimation error.** OpenCode uses `CHARS_PER_TOKEN = 4` and `ESTIMATE_ERROR = 0.15`; Cline has `MAX_INPUT_UNDERESTIMATE_FACTOR`. All are approximations. For code, JSON, and multilingual text, underestimation can cause overflow.
- **Confusing input limit with context window.** As OpenCode PR #8465 shows, if model metadata is wrong or missing, the trigger never fires.
- **Original preservation and concurrency.** Deep Agents appends to a single `session_id` file, and Cline has the sidecar-stale or prefix-mismatch problem. In both, integrity can break under concurrent sessions or configuration mismatches.
- **Loss of visual evidence.** Browser Use's pruning irreversibly deletes past screenshots. Unlike text, there is no "save to file, then re-reference" path.

### Production adoption checklist

1. [ ] Is there a **hard cap on a single tool result** that exists *separately* from history compaction? (source-level defense)
2. [ ] Do offload or truncation stubs state the **full-text location and how to re-read** (offset/limit)? Do you monitor the re-read rate?
3. [ ] Does the compaction trigger accurately reflect each model's **input limit**? Have you applied a safety factor (10–15%) to token estimates?
4. [ ] Does the overflow recovery path work **without any LLM call**? If summarization fails, is the original still safe from loss?
5. [ ] Are the frequency of compaction and pruning designed with **prompt cache lifetime and prefix stability** in mind? Do you measure cost in "uncached tokens" rather than "total tokens"?

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. "Why not just summarize? Why do you need tool-result offloading as a separate mechanism?"**

- **Key insight:** The two layers prevent different failures.
  - History summarization deals with *accumulation*. But when **a single result exceeds the window**, the request fails before it even becomes a summarization target.
  - Summarization is an LLM call, so it is expensive, slow (30–60 seconds per OpenCode), and lossy. Offloading uses 0 LLM calls and preserves the original.
- **Trade-off:** Offloading has a behavioral dependency: the model must realize it needs to "read again." That is why Deep Agents ships `ReadFileContinuationNoticeMiddleware` per model.
- **Conclusion:** Put low-cost deterministic measures first and LLM summarization last.

**Q2. "Isn't deleting old images or tool outputs immediately at every step token-optimal? Why does Browser Use let them pile up to 20?"**

- **Key insight:** The cost function is not "token count" but "uncached tokens × unit price + cached tokens × discounted price."
  - Modifying the past at every step changes the prefix and causes a cache miss every time (the measurement: 1.6M cached out of 27.8M input over 705 steps).
- **Trade-off:** Hysteresis (20→2) buys cache hit rate at the cost of a larger image-token burden just before cleanup.
  - The cap of 20 was chosen within hard constraints such as Anthropic's 100-image limit.
  - If a model's or provider's pricing structure changes, the threshold must be re-measured.

**Q3. "Cline forbids agentic (LLM) compaction on overflow. Why give up higher-quality LLM summaries?"**

- **Key insight:** Overflow means the request has *already* exceeded the limit. Calling an LLM summarizer at that point can make the summarization request itself fail for the same reason, or cascade the failure.
  - The reliability of the recovery path takes priority over quality.
- **Alternative comparison:** OpenCode took a different route. It progressively trims the summarization *input* with `TRANSCRIPT_LEVELS` and retries with smaller targets via `SHRINK_STEPS`. In other words, it keeps LLM summarization but lowers the probability of failure.
- **Key takeaway:** A dual principle: "quality first on the normal path, determinism first on the failure-recovery path."

**Q4. "OpenCode fixes the pre-summarization lead at 60,000 tokens rather than as a window ratio. Deep Agents uses fraction 0.85. Which is right?"**

- **Key insight:** The two values govern different things.
  - Deep Agents' `fraction 0.85` determines "when to compact" (a capacity question that scales with window size).
  - OpenCode's lead determines "how early to *start preparing*." That value is set by the growth during summary-writing time, i.e., the measured p99 of about 22k–25k tokens. As the developer comment puts it: *"depends on that growth, not on the window."*
- **Key takeaway:**
  - It is reasonable to set the trigger threshold as a ratio and the advance-preparation lead from the workload's growth distribution (p95/p99).
  - In your own domain, first measure the per-step token growth distribution and the summarization latency.
  - Monitor the rate at which pre-summaries are discarded because the tail exceeded `PRECOMPUTED_TAIL_SHARE = 0.4`, and adjust the lead accordingly.
