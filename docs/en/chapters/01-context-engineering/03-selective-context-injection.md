---
chapter: "01"
chapter_title: "Context Engineering"
problem_id: "01-03"
title: "Put Only the Information You Actually Need into Context, Out of a Huge Codebase, DOM, or Document Corpus"
repos: [graphrag, aider, deepagents, browser-use]
tags: [context-selection, token-budget, repo-map, hierarchical-summarization, tool-output-offload, dom-extraction]
---

# Chapter 01. Context Engineering — Problem 03. Put Only the Information You Actually Need into Context, Out of a Huge Codebase, DOM, or Document Corpus

> **Core question:** How do you keep context from blowing up?

## 1. Problem Statement

The raw data an agent works with is almost always far larger than the context window. In practice, the problem surfaces under three conditions.

1. **Codebase scale:** Given a request like "fix this bug" in a monorepo with thousands of files, the agent first has to figure out which files to open. Putting every file into context is not an option. Aider's `Coder.get_announcements` recommends using `--subtree-only` and `.aiderignore` for repositories with more than 1,000 files. That recommendation is itself evidence that the problem is ever-present.
2. **Web DOM scale:** The DOM of a modern web app contains 10k–20k elements. According to browser-use PR #4587, DOM capture in 0.x ran in O(n²) and took hundreds of seconds on a 20k-element page. When a capture timed out, the "5 consecutive failures" rule kicked in and the agent was **terminated**. The system collapsed in the serialization step, before anything even reached the context.
3. **Document corpus scale:** Global questions such as "What are the main themes across this whole dataset?" cannot be answered with a handful of vector top-k chunks. Stuffing in the entire corpus is also impossible.

Left unaddressed, this leads to the following failures:

- **Cost explosion:** A huge context is resent on every turn, so input-token cost grows in proportion to the number of turns.
- **Accuracy degradation:** As Aider's warning puts it: `"Too much irrelevant code can confuse LLMs."` Irrelevant information is not merely wasteful; it actively induces wrong answers.
- **Hard failures:** Exceeding the context limit produces API errors, and slow serialization triggers cascading timeouts that terminate the agent.
- **Monopolization:** A single long document or one giant tool output can consume the entire budget, pushing out other essential information (entity relationships, instructions).

The four repos in this chapter answer the same problem differently along one axis: **"when, by whom, and by what criteria is the selection made?"**

| | When selection happens | Who selects |
|---|---|---|
| GraphRAG | Pre-structuring at index time + ratio allocation at query time | Pipeline (embeddings / LLM evaluation) |
| Aider | Structural summary right before each request | Static analysis (tree-sitter) + ranking |
| Deep Agents | Right after a tool result is returned | Middleware (threshold) → then the model (pagination) |
| browser-use 1.0 | During each step's execution | The model itself (Python code) |

---

## 2. Anatomy of How Each Open-Source Project Solves It

### Approach A. Microsoft GraphRAG — Pre-built hierarchical summaries + per-source token ratio splits to assemble a "mixed-evidence context"

GraphRAG tackles this problem at three points: (A-1) ratio allocation in Local Search at query time, (A-2) hierarchical summary substitution at index time, and (A-3) map-reduce plus dynamic community selection in Global Search.

#### A-1. Local Search: Splitting the token budget across communities, entities, and source text by ratio

- **Flow:** `enter build_context → (ValueError if community_prop + text_unit_prop > 1) → append the last N user questions to the query → map_query_to_entities(k=top_k_mapped_entities, oversample_scaler=2) → insert history context, then subtract its token count from max_context_tokens → community (ratio) → local (remaining ratio) → text_unit (ratio) → join with '\n\n' and return ContextBuilderResult`
- **Key implementation details:**
  - `LocalSearchDefaults.max_context_tokens = 12_000`, `community_prop = 0.15`, `text_unit_prop = 0.5`, and `local_prop = 1 - community_prop - text_unit_prop = 0.35`.
  - With no history, the budget splits into 1,800 tokens for community reports / 4,200 for entity-relationship-covariate tables / 6,000 for source text units. If history consumes 1,000 tokens, the remaining 11,000 are split at the same ratios: 1,650 / 3,850 / 5,500.
  - `conversation_history_max_turns = 5`, and history is built with `include_user_turns_only=True`, so **only user questions** go in. Prior questions are also appended to the query used for entity mapping.
  - `top_k_entities = 10`, `top_k_relationships = 10`, `oversample_scaler = 2`. It pulls twice as many entity candidates as needed, then prunes.
  - DRIFT Search reuses the same builder with `local_search_text_unit_prop = 0.9` and `local_search_community_prop = 0.1`. In that case local_prop becomes 0.
- **Implementation code:**
  [mixed_context.py (L125-L172)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/mixed_context.py#L125-L172) · [mixed_context.py (L174-L217)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/mixed_context.py#L174-L217) · [defaults.py (L260-L272)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py#L260-L272)

#### A-2. Indexing: Replacing over-budget communities with sub-community reports

- **Flow:** `build_local_context(max_context_tokens=16_000) → per-level _prepare_reports_at_level → parallel_sort_context_batch produces context strings + CONTEXT_EXCEED_FLAG → build_level_context(level) splits valid/invalid → (if lowest level) _sort_and_trim_context → (otherwise) _get_subcontext_df(level + 1) gathers sub-reports → _get_community_df builds a mixed context → trim whatever remains → recompute CONTEXT_SIZE and set flag to False`
- **Key implementation details:**
  - When a community's raw context (nodes/edges/claims) exceeds 16,000 tokens, GraphRAG does not simply discard the raw text. It swaps in the **summary reports of already-generated level+1 sub-communities**. Per the docstring, replacement iterates "starting from the biggest sub-community."
  - Relevant constants: `CommunityReportDefaults.max_input_length = 8000`, `max_length = 2000`, `ClusterGraphDefaults.max_cluster_size = 10`.
  - The graph-based path and the text-unit-based path (which uses `build_mixed_context`) share the same replacement strategy.
- **Implementation code:**
  [graph_context/context_builder.py (L196-L266)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/graph_context/context_builder.py#L196-L266) · [graph_context/context_builder.py (L38-L60)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/graph_context/context_builder.py#L38-L60) · [text_unit_context/context_builder.py (L86-L237)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/text_unit_context/context_builder.py#L86-L237)

#### A-3. Global Search: Community-report map-reduce + dynamic community selection

- **Flow:** `global_search_streaming → read_indexer_reports(community_level, dynamic_community_selection) → GlobalCommunityContext.build_context → (dynamic mode) dynamic_community_selection.select(query) keeps only relevant reports and accumulates llm_calls/prompt_tokens/output_tokens → build_community_context(shuffle_data=True, single_batch=False) → attach history prefix to each batch → map → reduce`
- **Key implementation details:** Reports are split into multiple batches in units of `max_context_tokens = 12_000`. `map_max_length = 1000`, `reduce_max_length = 2000`, `random_state = 86`. Dynamic-selection settings: `dynamic_search_threshold = 1`, `dynamic_search_max_level = 2`, `dynamic_search_keep_parent = False`, `dynamic_search_use_summary = False`.
- **Implementation code:**
  [community_context.py (L96-L147)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/global_search/community_context.py#L96-L147) · [global_search_config.py (L47-L67)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/models/global_search_config.py#L47-L67) · [query.py (L127-L187)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/api/query.py#L127-L187)

- **Strengths:**
  - Per-section token caps keep long source text from pushing out entity-relationship tables.
  - High-level summaries (communities) and low-level evidence (source text) sit together in a single prompt.
  - The hierarchical summary tree keeps input within the cap no matter how large a top-level community grows.
  - Dynamic selection cuts map calls for irrelevant communities.
- **Weaknesses:**
  - Ratios are fixed, so summary-style and fact-style questions get the same allocation.
  - History includes only user questions, so context from prior answers is lost.
  - Substituting sub-reports loses fine-grained detail from the source.
  - Indexing itself is LLM-call-intensive.
- **Good fit:** Analysis/research agents over document corpora that don't change much and receive both "entity-centric questions" and "global theme questions."
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - mixed_context.py L119 docstring: *"Build a context by combining community reports and entity/relationship/covariate tables, and text units using a predefined ratio"*
    - mixed_context.py L132 comment: *"if there is conversation history, attached the previous user questions to the current query"*
    - graph_context/context_builder.py L207-L209 docstring: *"If local context exceeds the limit, iteratively replace local context with sub-community reports, starting from the biggest sub-community"*
    - L224-L225 comment: the case where there are no reports to substitute *"should only happen at the bottom level of the community hierarchy"*
    - L253-L254 comment: leftover items that cannot be substituted are *"rare"* and are handled by trimming.
    - api/query.py L87 docstring: *"Enable dynamic community selection instead of using all community reports at a fixed level..."*
    - global_search_config.py: threshold is described as *"Rating threshold to include a community report"*.
    - PR #2051: Switched token counting to a per-model-provider Tokenizer factory. This is the foundation for all ratio-based allocation.
  - 🧠 **AI Code Inference:**
    - Per-section caps appear designed to "prevent any single source from monopolizing the budget."
    - Mixing prior user questions into entity mapping looks like a low-cost choice to resolve pronouns in follow-ups ("what about that company?") using embedding search alone, without an extra query-rewriting LLM call.
    - Hierarchical substitution treats the community tree as a **bottom-up map-reduce compression tree**. Deferring trim to a last resort reads as an effort to preserve coverage.
    - Adding the dynamic-selection cost to the result's token totals looks like instrumentation designed to compare costs fairly across search modes.
    - On the text_unit_context path, L148/L152 use `is False/True` identity comparisons on a pandas Series. This may behave differently from the intended element-wise filtering, so watch out.

---

### Approach B. Aider — Build a "skeleton map" of the repo from tree-sitter symbol tags and expand it dynamically within a token budget

- **Flow:** `get_repo_map(chat_files, other_files, mentioned_fnames, mentioned_idents) → (exit if max_map_tokens <= 0 or there are no other_files) → (if chat_files is empty) target = min(max_map_tokens * map_mul_no_files, max_context_window - 4096) → get_ranked_tags_map builds the ranked map → (on RecursionError, permanently disable with max_map_tokens = 0) → get_tags decides cache hit/miss by comparing mtime → prepend repo_content_prefix and return`
- **Key implementation details:**
  - **The unit of selection is the "symbol tag," not the "file."** It ranks definition/reference tags from files not added to the chat and packs them into a `map_tokens=1024` budget. Files in the chat are included in full; the rest of the repo appears only as a skeleton.
  - **Dynamic field of view:** Early in a task, when there are zero chat files, the budget is multiplied by `map_mul_no_files`. The default differs by entry point: 8 in the RepoMap constructor, 2 in the CLI `--map-multiplier-no-files`. The ceiling is `max_context_window - padding(4096)`. The principle: "look wide when you don't know where to look; narrow down once you've picked an edit target."
  - **Token-count approximation:** For text of 200+ characters, `token_count` samples roughly 100 lines and extrapolates proportionally.
  - **Cache:** Tags are stored in a diskcache (SQLite) in the `.aider.tags.cache.v{CACHE_VERSION}` directory, keyed by file mtime. `CACHE_VERSION = 3`, or 4 when `USING_TSL_PACK`. On a SQLite error, it recreates the cache directory; if that also fails, it falls back to an in-memory dict cache.
  - **Guardrails:** At startup it prints a warning if `map_tokens` exceeds twice the recommended value. `--map-refresh` takes one of `auto/always/files/manual`.
- **Implementation code:**
  [repomap.py (L103-L167)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L103-L167) · [repomap.py (L89-L101)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L89-L101) · [repomap.py (L177-L222)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L177-L222) · [repomap.py (L233-L264)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L233-L264) · [base_coder.py (L264-L279)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L264-L279)
- **Strengths:**
  - Selection uses static analysis only, with no LLM calls, so the extra cost is zero.
  - The mtime cache means unchanged files are never re-parsed.
  - Symbol signatures alone carry enough information to decide "which file should I open?"
- **Weaknesses:**
  - Each language needs its own `tags.scm` query, so extending language support is manual work.
  - Token counts are approximate.
  - On very large repositories, a RecursionError turns the repo map off **silently**.
  - It cannot be applied directly to non-code content such as documents or the DOM.
- **Good fit:** Coding agents working in multilingual repositories with thousands of files, where the LLM must find the files to edit on its own.
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - repomap.py L122 comment: *"With no files in the chat, give a bigger view of the entire repo"*
    - repomap.py L178 docstring: *"Handle SQLite errors by trying to recreate cache, falling back to dict if needed"*
    - base_coder.py L273-274: *"Too much irrelevant code can confuse LLMs."*
    - base_coder.py L258: Recommends `--subtree-only` and `.aiderignore` when there are more than 1,000 files.
    - PRs #5132, #3633, and #3679 added per-language tags support (see Section 3).
  - 🧠 **AI Code Inference:**
    - The `token_count` sampling looks like an accuracy-for-speed trade-off, cutting the cost of repeated token counting while searching for a map size that fits the budget.
    - Embedding `CACHE_VERSION` in the directory name is a mechanism to automatically isolate caches when the parser backend changes.
    - The tag cache is a performance optimization, not a correctness requirement, so it appears designed to keep working on a memory cache rather than throw an exception when it fails.
    - Guarding against "more is better" with a warning reflects a philosophy of precision over recall.

---

### Approach C. Deep Agents — Offload over-threshold tool results to files, then "re-read only the span you need" via preview stub + pagination

- **Flow:** `tool runs → measure result size in tokens (NUM_CHARS_PER_TOKEN ratio) → if over threshold, _offload_tool_result saves the full output to a backend file → _create_content_preview builds a head/tail preview (showing the number of omitted lines) → replace the ToolMessage with the _TOO_LARGE_TOOL_MSG template (path + preview) → the model re-fetches only the span it needs via read_file(file_path, offset=N, limit=M)`
- **Key implementation details:**
  - **It defers "selection" rather than doing it up front.** If a result is large, push it out first; the model decides what it needs after looking at the preview. The exact threshold value that triggers offloading was not included in the collected data.
  - `_offload_history_messages` is also imported, meaning the same offload pattern is used for history messages, not just tool results.
  - **Model-specific tuning:** The Nemotron harness profile uses `_DEFAULT_READ_LIMIT = 500`. `ReadFileContinuationNoticeMiddleware` automatically appends a notice to continue reading with `offset={offset + limit}` when the number of lines in a `read_file` result **exactly** reaches the limit. `_MAX_READ_NOTICE_LINES = 2`.
  - **Multimodal:** Video is sampled as frames at `_VIDEO_SAMPLING_RATE = 0.5`-second intervals, and if the model rejects the media, it is removed via `_replace_rejected_file_content`.
  - **Safeguard:** `_parallel_file_mutation_error` blocks parallel writes/edits to the same path.
- **Implementation code:**
  [filesystem.py (L99-L118)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L99-L118) · [filesystem.py (L126-L151)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L126-L151) · [filesystem.py (L220-L246)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L220-L246) · [filesystem.py (L305-L333)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L305-L333) · [_nvidia_nemotron_3_ultra.py (L148-L208)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/profiles/harness/_nvidia_nemotron_3_ultra.py#L148-L208)
- **Strengths:**
  - The original is preserved losslessly and can be consulted again at any time.
  - It applies generically, regardless of tool type (grep, execute, file reads).
  - One layer of middleware solves it, with no extra LLM calls.
- **Weaknesses:**
  - More `read_file` round trips increase latency and turn count.
  - The model may wrongly conclude "not needed" from the preview alone.
  - A storage failure loses the result.
- **Good fit:** Codebase-exploration agents with many tools whose output size is unpredictable, such as grep or test runners.
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - filesystem.py L126-135 legacy message: *"You can read the result from the filesystem by using the read_file tool, but make sure to only read part of the result at a time. You can do this by specifying an offset and limit in the read_file tool call."*
    - _nvidia_nemotron_3_ultra.py L202-207: *"The file likely continues past this window. To read further, call read_file again with offset={offset + limit}"*
    - No explicit mention of Issue/PR discussion about this mechanism in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - Putting the continuation notice in a model-specific harness profile rather than the general middleware appears intended as a **model-specific** fix for a problem where one model (Nemotron) mistakes output truncated at the limit for the end of the file.
    - Head/tail previews seem to reflect the shape of logs and stack traces: "context up front, conclusion/error at the end."

---

### Approach D. Browser Use 1.0 — Scrap the DOM serialization layer entirely; the model extracts via Python, and output is truncated at 12,000 characters

- **Flow:** `the model calls the python(code) tool → repl.call('exec', ...) runs the cell in a worker subprocess → stdout/stderr are written to a per-cell file → clip(text, path) cuts anything past 12,000 characters and appends '[Truncated. Full captured output: {path}]' → loop.python() attaches any errors to the output and returns it as the tool result`
- **Key implementation details:**
  - **Paradigm shift:** 0.x serialized the entire DOM and then showed a portion of it. 1.0 removes the `browser_use.dom` module (mapped to `_IN_PYTHON` in `legacy.py`). Now the model uses `js()` or raw CDP to `print` **only the fields it needs**. The selection logic moves from framework code to code the model writes.
  - **Truncation constants:**
    - `MAX_OUTPUT_CHARS = 12_000`: the per-cell output cap, a simple head truncation.
    - `MAX_IMAGES_PER_CELL = 4`, `MAX_IMAGE_SIDE = 2048`
    - `MAX_IPC_REQUEST = 65_536 - 128`
  - **Where truncation happens:** In the **worker**, not the parent process. `_head` reads only the beginning of the file, even if a hung cell had printed gigabytes.
  - The full output remains in a file on disk, so in the next cell the model can grep or slice it with Python.
- **Implementation code:**
  [session.py (L42-L42)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L42-L42) · [session.py (L208-L219)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L208-L219) · [worker.py (L63-L64)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L63-L64) · [legacy.py (L23-L23)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/legacy.py#L23-L23) · [loop.py (L209-L211)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L209-L211)
- **Strengths:**
  - The cost of serializing a huge DOM (O(n²) capture, timeouts) disappears at the root.
  - Even when page structures vary wildly, the model extracts precisely for each situation.
  - The full truncated output survives as a file, so the original can be consulted again.
- **Weaknesses:**
  - Extraction quality depends entirely on the model's ability to write code.
  - Because truncation is head-only, important information at the end of the output only becomes visible if the file is re-read.
  - If the model develops a `print(document.body.outerHTML)` habit, 12,000 characters accumulate every step.
- **Good fit:** Tasks that use a frontier model with strong coding ability and need precise extraction from web pages with inconsistent structure.
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - session.py L42 comment: *"per cell, cut in the worker so a huge print never crosses the channel"*
    - session.py L214 `_head` docstring: *"a cell may have printed gigabytes before it hung"*
    - worker.py L64 comment: *"full-page captures exceeded OpenAI's 30k-patch limit (bub2-002)"*
    - legacy.py L76: `browser_use.dom` → `_IN_PYTHON`
    - PRs #4587 and #5541 document improvements to the 0.x DOM serializer (see Section 3).
  - 🧠 **AI Code Inference:**
    - Rather than keep patching the performance and accuracy problems of large-DOM serialization, as in PR #4587, the team appears to have handed extraction responsibility to model-written code and **eliminated the layer itself**.
    - Truncating in the worker is a design that blocks IPC bandwidth blowups and parent-process memory blowups at the source.

---

## 3. Tracing the Issue/PR Decision-Making Process

### 3-1. browser-use: "Fix DOM serialization" → "Eliminate DOM serialization"

```mermaid
flowchart LR
  A["PR #4587: DOM capture on 20k-element pages is O(n²), hundreds of seconds"] --> B["5 consecutive capture failures terminate the agent"]
  B --> C["Patch: convert to set, _MAX_RECTS=5000, skip listener detection above 10k, 2s network wait"]
  C --> D["PR #5541: image-only clickable elements indistinguishable → expose alt/title/aria-label, capped at 3 images, 100 nodes, 100 chars"]
  D --> E["1.0: remove browser_use.dom, model extracts directly via Python/CDP"]
  E --> F["Remaining limits: extraction quality depends on model coding ability, head truncation"]
```

- **[PR #4587 — perf: fix O(n²) bottlenecks in DOM capture for heavy pages](https://github.com/browser-use/browser-use/pull/4587)**
  - 📌 **Developer Evidence:** On a 20k-element page, capture took hundreds of seconds and timed out, and five consecutive failures terminated the agent. The fixes were:
    - Convert the `isClickable` list to a set
    - Cap `RectUnionPure` with `_MAX_RECTS = 5000`
    - Skip JS listener detection when elements exceed 10k
    - Add a 2-second timeout to the pending-network-request check
  - 🧠 **AI Code Inference:** Every fix takes the form "set a cap, and give up information beyond it." As the page scale the serializer must cover kept growing, the patches took on a stopgap character, which appears to be the motivation for the structural shift in 1.0.
- **[PR #5541 — fix(dom): expose image context for clickable elements](https://github.com/browser-use/browser-use/pull/5541)**
  - 📌 **Developer Evidence:** Image-only clickable elements with no text were indistinguishable from one another in the serialized output. The PR exposed the alt, title, aria-label, and filename of child images on the parent element, limited to 3 images, 100 traversed nodes, and 100 characters per value.
  - 🧠 **AI Code Inference:** A serialization approach requires the framework to decide up front "what to keep," so a new rule is needed every time a new UI pattern appears. This PR is a textbook case. 1.0 delegates that judgment to the model, eliminating the burden of adding rules, at the cost of accepting variable quality.

### 3-2. Aider: Selection quality = language coverage

```mermaid
flowchart LR
  A["Issue #3578: Scala missing from repo map"] --> B["PR #3633: adopt official tree-sitter-scala tags.scm"]
  B --> C["PR #3679: add OCaml .ml/.mli, propose preferring .mli"]
  C --> D["PR #5132: write bash-tags.scm, verify provenance and license"]
  D --> E["Remaining limits: queries maintained in duplicate, .mli preference logic unimplemented, test failures reported"]
```

- **[PR #3633 — feat: add repomap support for Scala](https://github.com/Aider-AI/aider/pull/3633)**
  - 📌 **Developer Evidence:** The trigger was Scala files missing from the repo map (#3578). The maintainer checked the scm's provenance and license, and the answer was that it came from the tags.scm in the official tree-sitter-scala repository.
- **[PR #3679 — feat: add repomap support for ocaml/ocaml_interface](https://github.com/Aider-AI/aider/pull/3679)**
  - 📌 **Developer Evidence:** The author proposed that "when a .mli exists, it's better to use only the .mli tags, since it's the external interface," but this was not implemented. After merge, a failing ocaml_interface test was reported.
  - 🧠 **AI Code Inference:** This idea is a selection optimization: "of duplicate representations of the same symbol, keep only the one with higher information density." It is an unresolved problem that generalizes to C/C++, where headers and implementations are separate.
- **[PR #5132 — feat: add bash tree-sitter tags for repomap support](https://github.com/Aider-AI/aider/pull/5132)**
  - 📌 **Developer Evidence:** It captured `function_definition` and `variable_assignment` as definitions and `command` as a reference. `grep_ast` already mapped .sh/.bash/.zsh to the bash parser, so only the tags file was missing. A remaining limitation is that the query has to be maintained in duplicate across two directories, tree-sitter-language-pack and tree-sitter-languages.
  - 🧠 **AI Code Inference:** RepoMap's selection algorithm is language-neutral, but the tags it takes as input depend on manual per-language work. Files in a language without tags **can't even enter the ranking competition.** This means systematic bias can arise in multilingual repositories.

### 3-3. GraphRAG: Token-budget accuracy and cache stability

```mermaid
flowchart LR
  A["Direct tiktoken calls make token counts inaccurate for non-OpenAI models"] --> B["PR #2051: Tokenizer interface + factory"]
  C["Community report context order differed run to run, destabilizing the cache"] --> D["PR #1456: sort every time context is built"]
  B --> E["Remaining limit: unifying chunking encoding_model deferred to v3"]
  D --> E
```

- **[PR #2051 — Tokenizer](https://github.com/microsoft/graphrag/pull/2051)**
  - 📌 **Developer Evidence:** GraphRAG called tiktoken directly, so token counts for other models supported by litellm were inaccurate. The PR introduced a Tokenizer interface and factory so that provider-specific encoders/decoders are used, while keeping manual `encoding_model` specification. Chunking still uses the `encoding_model` from `ChunkingConfig`. Unifying that would be a breaking change, so it was deferred to v3.
  - 🧠 **AI Code Inference:** Ratio allocation like `max_context_tokens * community_prop` only makes sense if token counting is accurate. With a mismatched tokenizer, a "12,000-token budget" can actually be overshot or undershot.
- **[PR #1456 — Refactor Create Final Community reports to simplify code](https://github.com/microsoft/graphrag/pull/1456)**
  - 📌 **Developer Evidence:** The order of report context differed from run to run, making cache entries unstable. So the context is now sorted every time it is generated. The PR body contains no related issue or detailed change list.
  - 🧠 **AI Code Inference:** The **order of the selected context must also be deterministic** for the LLM cache (and prompt cache) to hit. The lesson: "in what order to include it" matters for cost just as much as "what to include."

### 3-4. Deep Agents

- No explicit mention in the collected PR/Issue data.
- Suggested follow-up search keywords: `offload tool result`, `TOO_LARGE_TOOL_MSG`, `read_file offset limit`, `content preview head tail`, `Nemotron read_file continuation`, `token limit before evict`

---

## 4. Technical Comparison and Selection Criteria

| Comparison | GraphRAG | Aider | Deep Agents | browser-use 1.0 |
|---|---|---|---|---|
| Core mechanism | Pre-built graph/community summaries + per-source token ratio split | Rank tree-sitter symbol tags → skeleton map within budget | Offload over-threshold results to files + head/tail preview | Drop DOM serialization; model extracts via code + 12,000-char truncation |
| Decision criteria / trigger | Query embedding → entity top-k, `community_prop=0.15`/`text_unit_prop=0.5`, `CONTEXT_EXCEED_FLAG` when a community overflows | `map_tokens=1024`; with 0 chat files, expand by `map_mul_no_files` (ceiling window-4096) | Result token count exceeds threshold | `MAX_OUTPUT_CHARS=12_000`, 4 images / 2048px |
| When it runs | Indexing (offline) + right before query | Right before each request (mtime cache) | Right after the tool result returns | During cell execution (inside the worker) |
| Can the original be re-consulted? | Partially. Text units are raw source, but upper-level communities are replaced by summaries, with loss | Yes. Adding a file to the chat gives its full text | Yes. `read_file` pagination | Yes. Full-output file path is provided |
| Extra LLM call cost | High. Indexing extraction/summarization, dynamic-selection evaluation calls | 0. Static analysis | 0. But re-fetch turns increase | 0. But turns are needed to write extraction code |
| Expected risks / failure modes | Fixed ratios are a poor fit, sub-summary hallucinations propagate, excess history shrinks evidence, too high a threshold drops content | RecursionError silently disables the map, unsupported languages excluded, excessive map_tokens causes confusion | Misjudging from the preview alone, loss on storage failure, offset errors cause duplicates/gaps | Model habit of printing full HTML, head truncation hides tail information |

**Architecture selection guide (If-Then):**

- **If** your data is a relatively static document corpus and "global theme" questions matter → use **GraphRAG**-style pre-built hierarchical summaries. Only when you can afford the indexing cost and manage a re-indexing cadence.
- **If** questions are entity-centric and you need to show both summaries and evidence → use GraphRAG Local Search-style **per-section token ratio splits**. If fact-style questions dominate, raise `text_unit_prop` up to 0.9 as DRIFT does.
- **If** the target is a codebase and the agent must find edit locations on its own → use an **Aider RepoMap**-style symbol skeleton map. It provides structural visibility at no LLM cost.
- **If** you can't predict tool output sizes (grep, test logs, API responses) → whichever selection strategy you use, **always add Deep Agents-style offloading as a safety net.**
- **If** the target structure differs every time (web pages) and you can use a strong code model → use **browser-use 1.0**-style model-driven extraction. With a weaker model, 0.x-style serialization (with caps) is more stable.
- **Hybrid is the default.** In practice, you put both a pre-selection layer (RepoMap or GraphRAG ratio allocation) and a post-hoc safety-net layer (offload + truncation + full-output file path) **together**. Pre-selection lowers average cost; the safety net prevents the worst case. The two layers' roles do not overlap.

---

## 5. Applying It to Your Own Project (Experiment Design)

**Scenario:** An **incident RCA agent** over an internal monorepo (about 5,000 files, mixed Python/TypeScript/Bash) and operations runbook documents (about 2,000 pages). When an alert fires, it finds the relevant code paths and runbook procedures and proposes root-cause hypotheses and fix locations.

**Experimental arms:**

- **Baseline (A) — plain RAG + unbounded tool output:**
  - Inject the top-20 code/doc chunks by query embedding as-is.
  - Return grep and log-query results verbatim (truncating from the front if the context limit is exceeded).
- **Candidate B — Aider-style RepoMap:**
  - Pass the filenames and identifiers mentioned in the alert's stack trace as `mentioned_fnames`/`mentioned_idents`.
  - Inject a tree-sitter tag skeleton map at `map_tokens=1024`, applying the expansion multiplier in early turns.
  - Runbooks use the same RAG as Baseline.
- **Candidate C — Deep Agents-style offload:**
  - Same RAG as Baseline, but offload tool output to a file when it exceeds a threshold (e.g., 2,000 tokens).
  - Leave only a head/tail preview in context, and provide `read_file(offset, limit)` plus a continuation notice.
- **Hybrid (D):**
  - Assemble context from RepoMap (code skeleton) + GraphRAG-style section ratios (e.g., 25% code skeleton / 15% runbook summaries / 60% source evidence).
  - Apply the offload safety net to all tool output.
  - Sort deterministically (the PR #1456 lesson) to aim for prompt-cache hits.

**Metrics:**

- RCA accuracy: judged by whether it matches the actual root-cause file and function from the postmortem.
- Correct-file recall@context: whether the correct file appears in the initial context.
- Also measure total input tokens per session, p95 session latency, number of tool re-calls (`read_file`), and prompt-cache hit rate.

**Falsifiable hypotheses:**

1. **H1:** B raises correct-file recall by at least 15 percentage points over A while cutting session input tokens by at least 30%.
   - Falsification condition: If the recall gain is under 5 points, stack-trace-based identifier mentions alone are sufficient, and RepoMap's value is limited.
2. **H2:** C cuts p95 session input tokens by at least 50% versus A, but p95 latency rises by at least 20% because of `read_file` re-calls.
   - Falsification condition: If the latency increase is under 5%, previews alone settle most decisions, and there is room to lower the threshold further.
3. **H3:** D matches or beats the better of B and C on RCA accuracy while using fewer tokens. Thanks to deterministic ordering, its cache hit rate is at least 2x that of A.
   - Falsification condition: If D's accuracy is lower than B's, fixed section ratios are starving the source evidence. Re-verify with a variant that raises the source-text ratio to 0.9 (the DRIFT setting).
4. **H4 (failure-mode check):** On alert cases with a 50,000-token test log, A hits a context-overflow error or misses the key error lines in 30% or more of cases, while C and D do so in under 5%.

---

## 6. Applicability Conditions and Remaining Limits

**Edge cases the open-source projects have not fully solved:**

- **No adaptive budget allocation:** GraphRAG's ratios are fixed. There is no logic anywhere to vary ratios by question type (summary vs. fact-style); it relies on the user manually choosing a search mode.
- **Silent failures:** On a RecursionError, Aider turns off the map with `max_map_tokens = 0`. In GraphRAG, a large history token count shrinks the source-evidence budget. Both are quality degradations that users will not notice.
- **Truncation-position blind spots:** browser-use's head truncation and Deep Agents' previews are weak on output where "the important information is in the middle" (e.g., a specific field in a large JSON response). Semantic truncation or summarization is not implemented.
- **Summary error propagation:** GraphRAG's sub-report substitution can accumulate hallucinations from lower-level summaries upward. The collected code has no step that verifies this.
- **Language/structure coverage bias:** Languages without an Aider tags.scm are excluded from the ranking competition. De-duplication such as preferring `.mli` is also unimplemented.

**Production adoption checklist:**

1. **Verify tokenizer match:** Confirm the tokenizer used for budget calculation is the same as the one for the actual serving model (GraphRAG PR #2051). If you use approximate counting (Aider's sampling), leave a safety margin (padding).
2. **A post-hoc safety net is mandatory:** No matter how good pre-selection is, put separate caps and offloading on unpredictable tool output. Perform truncation on the worker/tool side (the browser-use lesson).
3. **Observability for disabled selection:** Expose events such as repo map disablement, offload failure, and a section budget of 0 through metrics and logs.
4. **Deterministic order:** Sort selection results to guarantee prompt/LLM cache hits. If you use shuffling, fix `random_state`.
5. **State the re-access path explicitly:** If you truncate, always tell the model where the full output lives and how to read more. Evaluate whether a continuation hint is needed for your model (the Nemotron case).

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. Which is better: splitting tokens by fixed per-section ratios as GraphRAG does, or ranking all candidates by a single relevance score and filling until the budget runs out?**
- **Points to think through:**
  - Single-score ranking is theoretically optimal, but there is no guarantee that scores from heterogeneous sources (summaries, relationship tables, source text) are on the same scale.
  - If long source text monopolizes the budget through high similarity, structural information gets left out.
  - Fixed ratios guarantee "minimum representation for each source" at the expense of per-question optimality.
- **Explaining the trade-offs:** A good answer follows this order:
  1. If cross-source score calibration is hard, ratio splitting is more robust.
  2. As a next step, propose picking a ratio preset with a query-type classifier (like DRIFT's 0.9 setting).
  3. On top of that, add rollover that passes unused budget to other sections.

**Q2. Why did browser-use abandon its painstakingly built DOM serializer? What do you lose by dropping it?**
- **Points to think through:**
  - PRs #4587 and #5541 show that a serialization approach forces the framework to decide up front "what to keep," and that caps and rules must be added every time page scale or UI patterns grow.
  - Model-driven extraction moves that judgment to the model at execution time.
- **Explaining the trade-offs:**
  - What you gain: no serialization cost or timeouts, page-specific precise extraction
  - What you lose: determinism and reproducibility, stability with weaker models, standardized observation such as the accessibility tree
  - You should be able to say this was "a decision made at the point where model capability can replace harness complexity," and that the realistic answer is to support both modes depending on model tier.

**Q3. After adopting Deep Agents-style offloading, the agent draws wrong conclusions from previews alone. How do you diagnose and fix it?**
- **Points to think through:** Separate the failure into three kinds:
  1. Preview composition problem: the key content isn't in the head/tail
  2. Model's willingness to re-fetch: it mistakes the preview for the end of the file
  3. Threshold problem: too aggressive
- **Explaining the trade-offs:**
  - Fix (2) with model-specific hints, like the Nemotron profile's `ReadFileContinuationNoticeMiddleware`.
  - For (1), use per-tool-type preview strategies. For example, show ERROR lines first for logs and the key list for JSON.
  - For (3), lowering the threshold cuts tokens but increases round trips and misjudgments, so set it by measuring that curve empirically.
  - On metrics, say you would track both the "read_file call rate after offload" and the "accuracy of offloaded sessions."

**Q4. Aider RepoMap expands its budget when there are no chat files. Conversely, is it right to shrink the map as files accumulate? And how would you handle the problem of the map silently turning off in large repos?**
- **Points to think through:**
  - In the exploration phase, field of view (recall) matters; in the editing phase, focus (precision) matters. Whether chat files exist is a cheap proxy for distinguishing the phases.
  - However, as chat files grow, those files themselves consume the budget. So the map must also be capped relative to the "remaining window" (a `max_context_window - 4096` ceiling already exists).
- **Explaining the trade-offs:**
  - Disabling on RecursionError is an availability-first choice: "keep working even if it fails."
  - But since the quality drop is invisible, in production you would expose it via warnings and metrics, and design a staged fallback that narrows scope with `--subtree-only` or `.aiderignore` and retries.
  - This is the same principle as the tag cache falling back to a dict. The key distinction, though, is that unlike a cache fallback, disabling the map affects correctness, so it should be reported much more loudly.
