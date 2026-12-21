---
chapter: "13"
chapter_title: "Cost Optimization"
problem_id: "13-01"
title: "Maximize Prompt Cache Hit Rate and Avoid Cache Invalidation Traps"
repos: [aider, lightrag, opencode, swe-agent]
tags: [prompt-caching, cache-breakpoint, cache-invalidation, anthropic, cache-ttl, cost-optimization]
---

# Chapter 13. Cost Optimization — Problem 01. Maximize Prompt Cache Hit Rate and Avoid Cache Invalidation Traps

> **Core question:** How do you decide on model selection and caching?

## 1. Problem Statement

Prompt caching only hits when a **byte-for-byte identical prefix** repeats. An agent loop resends "system prompt + tool definitions + fixed context (repo map, documents) + accumulated history + new observation" on every turn. If even one byte changes early in the prefix, everything after that point is a cache miss, and you pay the cache-write cost again.

These are the typical conditions that break the cache in production:

| Condition | Real-world example | Result |
|---|---|---|
| **Prefix drift** | The system prompt includes the current time, a session ID, or random examples | Full-prefix cache miss every turn |
| **History compaction mutates the head** | A sliding window such as "keep only the last N observations" shifts its boundary by one slot every turn | The entire history is re-written to the cache every time |
| **TTL expiry** | The user spends more than 5 minutes reviewing a diff before coming back | The next request is a cold start |
| **Misplaced breakpoints** | Another processor modifies content after `cache_control` has been applied, or the breakpoint count exceeds the provider's limit | Cache mismatch or request rejection |
| **Fragmented cache locality** | A batch run round-robins across API keys | Each key builds its own cache, so the hit rate drops |
| **Stale application-level answer cache** | Documents were added or deleted, but the cached query answers remain | Costs go down, but you serve **wrong answers** |

Left unchecked, this causes two kinds of failure. First, costs explode. If you send hundreds of thousands of tokens of fixed context without caching on every turn, input costs rise several-fold, up to 10x compared with cache hits. Second, correctness collapses. If you hold the cache aggressively and miss an invalidation, stale results get served.

The four repos compared in this chapter attack the problem at different layers:

- **SWE-agent:** *Where* to place breakpoints
- **Aider:** *How long* to keep the cache alive
- **OpenCode:** *When* to compact so the cache breaks less
- **LightRAG:** *How to invalidate* the application cache *safely*

## 2. Dissecting How Each Open-Source Project Solves It

### Approach A. SWE-agent — Rolling ephemeral breakpoints on the last N user/tool messages + thread-pinned API keys

- **Flow:**
  `Run the history_processors chain right before the query → CacheControlHistoryProcessor.__call__ → iterate over reversed(history) → _clear_cache_control on every entry → _set_cache_control only on the last last_n_messages entries that satisfy the conditions → (in batch runs) choose_api_key pins a key per thread`

- **Key implementation details:**
  - **Stateless re-marking:** On every query, existing `cache_control` is **removed** from both the content-list items and the entry itself. Then, iterating in reverse, `{'type': 'ephemeral'}` is attached only when all three of these conditions hold:
    - `n_tagged < last_n_messages`
    - `role ∈ tagged_roles(['user', 'tool'])`
    - `i_entry >= last_n_messages_offset`
  - **Default and recommended values:** The default is `last_n_messages = 2`. Up to the breakpoint placed in the previous turn is a cache read, and the new breakpoint writes the cache for the next turn. In this way two breakpoints roll forward. For resampling or concurrent runs, 1 is recommended.
  - **Format conversion and tool workaround:** `_set_cache_control` converts string content into a `[{'type':'text', ..., 'cache_control'}]` list. When `role == 'tool'`, it applies a workaround that moves the marking to the entry level.
  - **`LastNObservations.polling = 1`:** The observation-elision boundary moves only every `polling` steps, not on every step. As a result, the number of retained observations oscillates between n and n+polling. This reduces how often compaction changes the head of the history.
  - **`choose_api_key_by_thread = True`:** Registers `threading.current_thread().name` in `_THREADS_THAT_USED_API_KEYS` and pins the key with `thread_idx % len(api_keys)`.

- **Implementation code:**
  - [history_processors.py (L46-L67)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L46-L67) — `_clear_cache_control` / `_set_cache_control`
  - [history_processors.py (L261-L302)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L261-L302) — `CacheControlHistoryProcessor`
  - [history_processors.py (L117-L122)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L117-L122) — `LastNObservations.polling`
  - [models.py (L119-L123)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L119-L123) — `choose_api_key_by_thread`
  - [models.py (L172-L190)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L172-L190) — `choose_api_key`

- **Pros:**
  - Rolling two breakpoints lets you reuse the entire prefix up to the previous turn.
  - Compaction (`LastNObservations`) and cache marking coexist in the same processor chain.
  - Cache locality per thread is guaranteed even in multi-key batch environments.

- **Cons:**
  - It is specialized for Anthropic-style manual marking.
  - Workarounds like the tool-role special case are fragile against provider behavior changes.
  - If you don't tune `polling` when combining with `LastNObservations`, the cache keeps breaking.
  - If the number of keys or threads changes, the key mapping is reshuffled.

- **Best fit:** Running long multi-turn sessions on Claude-family models in parallel with `run-batch`.

- **Design intent:**
  - 📌 **Developer Evidence:** There is no explicit mention in the collected PR/Issue data. However, the code docstrings provide the following evidence.
    - `CacheControlHistoryProcessor`: *"Use this when running with anthropic claude."*
    - `last_n_messages`: *"In most cases this should be set to 2 (caching for multi-turn conversations). When resampling and running concurrent instances, you want to set it to 1."*
    - `polling`: *"This is useful for caching, as we want to remove more and more messages, but every time we change the history, we need to cache everything again."*
    - `choose_api_key_by_thread`: *"This ensures that with run-batch, we use the same API key within a single-thread so that prompt caching still works."*
  - 🧠 **AI Code Inference:**
    - Thanks to the idempotent "wipe everything, then re-apply" design, the breakpoint count never exceeds `last_n_messages` no matter how upstream processors transform the history. There is also no need to track earlier marking state.
    - `polling` exposes the compaction-vs-hit-rate trade-off as a single integer. A larger `polling` makes boundary moves rarer, so the cache lasts longer, but the context gets longer on average.
    - The reason for recommending 1 under resampling or concurrent runs seems to be that multiple branches fork from the same prefix at the same time. In that case, the cache write at the second breakpoint is likely wasted because other branches can't reuse it.

### Approach B. Aider — Opt-in cache headers + 5-minute keepalive pings for cache warming to prevent TTL expiry

- **Flow:**
  `--cache-prompts or main_model.caches_by_default → enable add_cache_headers → (optional) --cache-keepalive-pings N → cache_warming_thread pings every 5 minutes up to N times → on Coder switch, from_coder.ok_to_warm_cache = False stops the previous warming → total_cost / total_tokens are carried over and accumulated`

- **Key implementation details:**
  - **Per-model caching policy:** `ModelSettings` has `cache_control: bool = False` and `caches_by_default: bool = False` fields, so each model declares whether it supports caching.
  - **Beta header:** For Anthropic, it sends `ANTHROPIC_BETA_HEADER = 'prompt-caching-2024-07-31,pdfs-2024-09-25'`.
  - **Keepalive:** `--cache-keepalive-pings` defaults to 0 (off). When enabled, it periodically sends pings so the cache TTL (5 minutes) doesn't expire while the user reads or thinks.
  - **Warming handoff:** When you change the edit format or mode via `Coder.create(from_coder=...)`, the previous Coder's `ok_to_warm_cache` is turned off. This keeps ping costs from leaking onto a prefix that is no longer used.
  - **Cost-metering infrastructure:** `ModelInfoManager` reuses the litellm pricing JSON in `~/.aider/caches` for `CACHE_TTL = 60 * 60 * 24` (24 hours). If the fetch fails, it writes `'{}'`. `OpenRouterModelManager.CACHE_TTL` is also 24 hours.
  - **Model separation:** `weak_model` handles commit messages and chat summarization, and `editor_model` handles edits in architect mode. This also keeps ancillary work from polluting the expensive main model's cached prefix.

- **Implementation code:**
  - [models.py (L31-L31)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L31-L31) — `ANTHROPIC_BETA_HEADER`
  - [models.py (L127-L150)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L127-L150) — `ModelSettings`
  - [models.py (L161-L247)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L161-L247) — `ModelInfoManager`
  - [args.py (L231-L243)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L231-L243) — `--cache-prompts`, `--cache-keepalive-pings`
  - [args.py (L184-L205)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L184-L205) — `--weak-model` / `--editor-model`
  - [base_coder.py (L113-L116)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L113-L116) — `message_cost` / `add_cache_headers` / `cache_warming_thread`

- **Pros:**
  - Caches large, repeated prefixes such as the repo map and chat files, reducing input cost.
  - Keepalive pings mitigate cache expiry during the user's think time.
  - Offloads low-cost tasks to the weak model.

- **Cons:**
  - The pings themselves are extra request costs.
  - If the prefix changes through a repo-map refresh or a file edit, the warmed cache becomes useless.
  - Without per-provider cache pricing metadata, cost calculation is inaccurate.
  - If the pricing fetch fails, an empty cache (`'{}'`) can persist for 24 hours.

- **Best fit:** Anthropic-family usage in long interactive sessions on the same repository, repeatedly sending a large fixed context. It suits interactive environments where a human often pauses for long stretches.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `args.py` L242 help: *"Number of times to ping at 5min intervals to keep prompt cache warm"*
    - `args.py` L189-190 help: the weak model is used for *"commit messages and chat history summarization"*
    - [PR #1397](https://github.com/Aider-AI/aider/pull/1397): states that `cache_creation_input_token_cost` and `cache_read_input_token_cost` metadata are required for correct cost calculation
  - 🧠 **AI Code Inference:**
    - Turning off warming on a Coder switch appears to prevent a leak where ping costs keep accruing on an unused prefix.
    - The `'{}'` fallback is a trade-off to avoid repeating network timeouts on every run in offline environments.
    - Defaulting keepalive to 0 is best read as handing the decision to the user: ping cost is a certain expense, while the benefit is probabilistic and depends on whether the user returns.

### Approach C. OpenCode — Scheduling compaction by cache lifetime + 432k cap on Claude's 1M window

- **Flow:**
  `ClaudeContextCapsPlugin: for Claude-family models whose window exceeds 432k, override limit.context = 432,000 → outputLimit(limit, inputTokens) computes an output limit from the remaining window → background compaction starts only while at least CACHE_MARGIN of the latest response's cache lifetime remains → rebuild the context from the summary + recent raw messages`

- **Key implementation details:**
  - **Cache-lifetime-based scheduling:** `CACHE_LIFETIME = 5 * 60,000 ms` (5 minutes) and `CACHE_MARGIN = 30,000 ms` (30 seconds). Unless the model specifies `cache.ttl`, the cache is assumed to expire 5 minutes after last use. A background summary starts only while at least 30 seconds of the latest response's cache lifetime remain.
  - **Window cap:** `context = 432_000`. If a session is left to grow to 850k, it pays about 2x the context cost per step compared with one compacted near 367k.
  - **Dynamic output limit:** `outputLimit()` picks the smaller of `min(catalog_limit, OUTPUT_TOKEN_MAX = 256,000)` and the remaining window space.
    - Remaining window = `floor(context * (1 - WINDOW_HEADROOM)) - measured - ceil(estimated * 1.15)`
    - Related constants: `WINDOW_HEADROOM = 0.01`, `ESTIMATE_ERROR = 0.15`, `OUTPUT_TOKEN_MIN = 1,024`, `OUTPUT_TOKEN_FALLBACK = 32,000`

- **Implementation code:**
  - [claude-context-caps.ts (L1-L29)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/plugin/provider/claude-context-caps.ts#L1-L29) — `ClaudeContextCapsPlugin`
  - [model-request.ts (L53-L113)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/model-request.ts#L53-L113) — `outputLimit`, `WINDOW_HEADROOM`, `OUTPUT_TOKEN_MAX`, `ESTIMATE_ERROR`
  - [compaction.ts (L161-L164)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L161-L164) — `CACHE_LIFETIME`, `CACHE_MARGIN`

- **Pros:**
  - Ties compaction (the event that breaks the cache the most) to cache lifetime, avoiding unnecessary invalidation.
  - The 432k cap roughly halves per-step context cost (per the developer comment).

- **Cons:**
  - 432k is hardcoded, so it must be updated manually if Anthropic changes its default compaction threshold.
  - If the estimation error exceeds the 15% `ESTIMATE_ERROR`, the output-limit calculation can be wrong.
  - If the 1% `WINDOW_HEADROOM` is too small, strict providers may reject requests for input+output > window.

- **Best fit:** Long Claude sessions where you must optimize compaction and cache hits at the same time.

- **Design intent:**
  - 📌 **Developer Evidence:** There is no explicit mention in the collected PR/Issue data. The code comments provide the following evidence.
    - `claude-context-caps.ts` L6-L10: *"a session left to grow to the usual 850k pays for about twice the context per step as one compacted near 367k. Anthropic's default for these models is to compact at 367k: a 400k working window, less 20k for the reply and a 13k buffer."*
    - `compaction.ts` L161-L164: *"Prompt caches expire this long after their last use unless the model sets cache.ttl. A background summary starts only while this much of the latest response's cache lifetime is left."*
  - 🧠 **AI Code Inference:**
    - 432k appears to be back-calculated so that, with OpenCode's `RESERVE_SHARE` (15%), compaction starts at 367.2k (432k × 0.85).
    - The reason to start summarization while the cache is alive is that the summarization request itself uses the existing history prefix as input. Running the summary on a warm cache means the summarization cost is also billed at the cache-read rate.
    - It separates `measured` (the exact value reported by the provider) from `estimated` (the estimate for new messages) and multiplies only the latter by 1.15. This treats two numbers of different reliability differently.

### Approach D. LightRAG — Put a corpus version token in the cache key for O(1) invalidation, and record the reference first for the extraction cache

> Note: LightRAG deals not with provider prompt caching but with an **application-level LLM response cache**. It's included in this chapter for the "cache invalidation trap" angle. It shows how correctness is preserved when the design principle of maximizing prompt caching extends to response caching.

- **Flow:**
  `kg_query/naive_query calls read_corpus_version() before retrieval → include the token in the query cache key (if the read fails, bypass the answer cache) → after an insert batch / document deletion / clear, write_corpus_version() records a new uuid4 token → existing keys become unreachable`
  - Extraction path: `upsert and commit the cache key into the chunk's llm_cache_list first → then write the cache row with save_to_cache`

- **Key implementation details:**
  - **Version token:** `<workspace>/corpus_version` is stored in `CONFIG_KEY_REGISTRY` as `{token: uuid4 hex}`.
  - **Selective versioning:** The keywords cache is not versioned. Keyword-extraction results continue to be reused even when the corpus changes.
  - **Key normalization:** The `response_type_not_blank` validator rejects only whitespace-only strings and returns valid values **as-is**. This is so REST and the SDK produce the same cache key. It prevents the subtle cache miss that arises when input normalization changes the key.
  - **Cost rationale:** Since `DEFAULT_MAX_GLEANING = 1`, the extra upsert cost from reversing the write order is small.

- **Implementation code:**
  - [query_routes.py (L211-L220)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/api/routers/query_routes.py#L211-L220) — `QueryRequest.response_type_not_blank`
  - [constants.py (L25-L27)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L25-L27) — `DEFAULT_MAX_GLEANING`

- **Pros:**
  - Invalidation costs O(1). There's no need to scan or delete cache rows.
  - The keywords cache, which depends only on the query, keeps hitting.
  - Changing the write order eliminates the window in which orphan rows can arise.

- **Cons:**
  - Any insert invalidates the answer cache for the whole workspace (coarse granularity).
  - Rows that have become unreachable keep piling up in storage.
  - Each extraction path incurs one additional upsert per chunk.
  - If the version write fails, stale answers may continue to be served.

- **Best fit:** Services where documents are frequently added and deleted but identical queries repeat.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - [PR #4875](https://github.com/HKUDS/LightRAG/pull/4875): makes old answers unreachable instead of scanning and deleting them on the ingestion path
    - [PR #3916](https://github.com/HKUDS/LightRAG/pull/3916): the leftover state changes from "unreachable rows (harmful)" to "dangling reference (harmless)"
    - `query_routes.py` comment: non-blank values are returned as-is so REST and the SDK produce the same answer-cache key and existing entries keep hitting
  - 🧠 **AI Code Inference:**
    - The version-token approach turns invalidation from a "deletion" problem into a "key-space switch" problem. Even on distributed backends (Mongo, PostgreSQL, etc.), a single key write gives you atomicity.
    - Excluding the keywords cache from versioning is the result of designing keys around "what does this cache entry actually depend on?" Caches with fewer dependencies are left out of the invalidation scope to protect the hit rate.

## 3. Tracing the Issue · PR Decision-Making

### 3-1. LightRAG: Answer cache invalidation (PR #4875)

```mermaid
flowchart LR
  A["Problem: answer cache key has no corpus information"] --> B["Limitation: stale answers still hit after insert/delete"]
  B --> C["Alternatives: scan/delete cache on the ingestion path vs. version token"]
  C --> D["Adopted PR #4875: include per-workspace corpus_version in the key"]
  D --> E["Remaining limitation: on version-write failure, ERROR + manual clear; workspace drop doesn't touch rows"]
```

- **[PR #4875 — Invalidate query-answer cache with a per-workspace corpus version](https://github.com/HKUDS/LightRAG/pull/4875)**
  - 📌 **Developer Evidence:**
    - Problem: The answer cache key had no corpus information, so cached answers stayed alive even after inserts or deletions.
    - Decision: Instead of scanning and deleting, include a version token in the key and replace it on change. Keywords rows are not versioned.
    - Limitation: A version-write failure doesn't change the operation's outcome; it only leaves an ERROR log and a manual-clear notice. A workspace drop doesn't touch those rows.
  - 🧠 **AI Code Inference:** Not treating a version-write failure as an operation failure is a priority choice: "ingestion availability > cache freshness." In production, you should wire this ERROR to an alert.

### 3-2. LightRAG: Extraction cache write order (PR #3916)

```mermaid
flowchart LR
  A["Problem: cache row written first, reference attached later"] --> B["Limitation: orphan rows on exception/forced kill, remain even after delete_llm_cache"]
  B --> C["Alternative discussed: order reversal deferred in #3833 over cost concerns"]
  C --> D["Adopted PR #3916: upsert and commit reference first, then write the row"]
  D --> E["Remaining limitation: dangling references remain, but all readers tolerate them"]
```

- **[PR #3916 — fix(extraction): attach a cache key to its chunk before writing the row](https://github.com/HKUDS/LightRAG/pull/3916)**
  - 📌 **Developer Evidence:**
    - Problem: When a sibling chunk raised an exception, the process was force-killed, or the attach failed, orphan rows remained, so part of a document survived even after `delete_llm_cache`.
    - Decision: Changed the invariant to "always write the reference first and commit it first." It had been deferred earlier in #3833 over cost concerns, but was adopted because `MAX_GLEANING=1` makes the additional cost small.
  - 🧠 **AI Code Inference:** This is a write-order design that turns the state left behind by a failed two-step write from "harmful" into "harmless." It is a classic technique for getting consistency without transactions, and the cost rationale is tied to a constant (`DEFAULT_MAX_GLEANING`). So if that constant is raised, the decision must be revisited.

### 3-3. Aider: Enabling OpenRouter caching (PR #1397)

```mermaid
flowchart LR
  A["Problem: OpenRouter Sonnet-3.5 caching disabled + unnecessary beta header"] --> B["Limitation: same model, different cost depending on route"]
  B --> C["Decision: enable OpenRouter caching, remove the beta header for the now-GA 8k output"]
  C --> D["Adopted PR #1397"]
  D --> E["Remaining limitation: users must supply cache_creation/cache_read pricing metadata for accurate cost calculation"]
```

- **[PR #1397 — Enable prompt caching for OpenRouter](https://github.com/Aider-AI/aider/pull/1397)**
  - 📌 **Developer Evidence:** Enabled caching for OpenRouter Sonnet-3.5, and removed the 8k-output beta header (now GA) and the OpenRouter-specific header. It stated that accurate cost calculation requires `cache_creation_input_token_cost` and `cache_read_input_token_cost` in `.aider.model.metadata.json`.
  - 🧠 **AI Code Inference:** "Turning on" caching and "measuring" its effect are separate problems. Without pricing metadata, you can't verify hit-rate improvements through cost metrics.

### 3-4. SWE-agent / OpenCode: Insufficient PR data

There is no explicit mention in the collected PR/Issue data. For these two repos, the docstrings and comments above are all the evidence available. Suggested keywords for further investigation:

- **SWE-agent:** `cache_control`, `CacheControlHistoryProcessor`, `polling`, `api key thread`, `tool role cache bug`
- **OpenCode:** `claude-context-caps`, `432k`, `CACHE_MARGIN`, `background compaction`, `cache.ttl`, `WINDOW_HEADROOM`

## 4. Technical Comparison and Selection Criteria

| Criterion | SWE-agent | Aider | OpenCode | LightRAG |
|---|---|---|---|---|
| Core mechanism | Rolling ephemeral breakpoints on the last N user/tool messages, per-thread key pinning | Opt-in cache headers + keepalive ping | Cache-lifetime-based compaction scheduling + window cap | Version-token key + reference-first write |
| Decision criterion / trigger | On every query: `last_n_messages=2`, `tagged_roles`, `polling` | `--cache-keepalive-pings N`, 5-minute interval | Remaining cache lifetime ≥ `CACHE_MARGIN` (30s), window > 432k | insert/delete/clear events |
| When it runs | Right before the query (history processor) | While the session is idle (background thread) | When deciding to start compaction | Right after writes / key generation at query time |
| Original re-referenceable | Original history kept; only markings change | Original resent as-is | After summarization, only part of the original is kept | Old cache rows remain but are unreachable |
| Extra LLM call cost | None (only the added cache-write surcharge) | Request cost per ping | One summarization call (on a warm cache) | None; one extra DB upsert during extraction |
| Expected risk / failure mode | Processor-order errors, reliance on the tool workaround, remapping when key/thread counts change | Wasted pings, prefix change from map-refresh, pricing `'{}'` stuck for 24h | Stale hardcoded cap, estimation error, insufficient 1% headroom | Stale answers on version-write failure, coarse invalidation granularity, garbage-row buildup |

**Architecture selection guide (If-Then):**

1. **If** the agent runs turns quickly in an automated loop and history grows monotonically,
   **Then** the SWE-agent approach (two rolling breakpoints) is the default. If you also use compaction, always pair it with a boundary-move delay mechanism like `polling`.

2. **If** a human is in the loop, turn gaps often exceed the TTL (5 minutes), and the fixed prefix (repo map, documents) is large,
   **Then** consider Aider-style keepalive. Enable it only when the following condition holds:
   - (ping cost × expected number of pings) < (prefix size × cache-write re-spend × probability of return)

3. **If** sessions are long and compaction is unavoidable,
   **Then** run compaction only while the cache is warm, as OpenCode does. Right after compaction, the new prefix pays for a cache write once, so account for that cost and minimize compaction frequency.

4. **If** you keep an application response cache separate from the provider cache,
   **Then** put the version of the dependent data into the key, as LightRAG does. Exclude caches with no such dependency (keywords) from versioning.

5. **Hybrid:** For most production agents, the following combination fits:
   - Layer 1: Pin the static prefix (remove dynamic values from the system prompt and tool definitions)
   - Layer 2: SWE-agent-style rolling breakpoints
   - Layer 3: OpenCode-style cache-aware compaction
   - Layer 4: For multi-key batches, pin keys per thread/session
   - Layer 5: Version keys for the response cache

## 5. If You Apply It to Your Project (Experiment Design)

**Scenario: RCA (root cause analysis) agent**

- The fixed prefix is the system prompt (about 3k tokens), tool definitions, and the service topology and runbook documents (about 40k tokens).
- Tool observations such as log searches and metric queries then accumulate, averaging 25 turns per session.
- At night, a batch re-analyzes 300 past incidents in parallel using multiple API keys.
- During the day, on-call engineers read intermediate results, so turn gaps are 3 to 10 minutes.

**Experimental groups:**

| Group | Configuration |
|---|---|
| **Baseline (A)** | No caching. Existing implementation with `Current time: {now}` in the system prompt. API keys round-robin. |
| **Candidate B (SWE-agent-style)** | Remove dynamic values from the system prompt and move them to the last user message. Rolling ephemeral breakpoints on the last 2 user/tool messages. `polling=5` for observation compaction. Batch pins keys per thread. |
| **Candidate C (Aider + OpenCode-style)** | A single breakpoint on the fixed prefix (runbook). Up to 3 keepalive pings in interactive sessions. Compaction only when remaining cache lifetime ≥ 30s. |
| **Hybrid (D)** | B + C, plus a response cache for repeat queries on the same incident ID, keyed on the runbook document version token (LightRAG-style). |

**Metrics:**

- `cache_read_tokens / total_input_tokens` (cache hit rate)
- Cumulative `cache_creation_tokens` (rewrite waste)
- Cost per session (computed with cache pricing metadata, which must be provided)
- p95 time-to-first-token
- RCA accuracy (agreement with the cause confirmed post-incident)
- Stale responses served (old answers returned after a runbook revision)

**Hypotheses (falsifiable form):**

| Hypothesis | Statement | Falsification condition |
|---|---|---|
| **H1** | In batch mode, B's cache hit rate is at least 60 percentage points higher than A, and cost per session is at least 50% lower. | Rejected if the hit-rate improvement is under 30pp. In that case, prefix drift (leftover dynamic values) is the dominant factor rather than breakpoint placement, so trace the cause with prefix diff logging. |
| **H2** | `polling=5` reduces `cache_creation_tokens` by at least 40% versus `polling=1`, with an RCA accuracy drop within 2pp. | Rejected if accuracy drops by more than 2pp. |
| **H3** | In interactive mode, C's keepalive reduces cost for sessions with "turn gap > 5 minutes." | Rejected if total ping cost exceeds the savings from avoided cache rewrites. In that case, lower the max ping count to 1 or turn it off. |
| **H4** | D's version-keyed response cache maintains zero stale responses after a runbook revision. | Rejected if even one stale response appears in a chaos test that injects version-write failures. On rejection, add logic that bypasses the cache on failure (bypass, not fail-open). |
| **H5** | In multi-key batches, turning off thread pinning makes the hit rate drop in inverse proportion to the number of keys (k). | If there is no difference, conclude that the provider shares the cache at the organization level, not per key. In that case, remove the key-pinning logic and prioritize load balancing. |

**Experiment operating principles:**

- **Fixed identical input:** All four groups replay the same 300 incidents in the same order. Interactive mode replays the turn-gap distribution (3–10 minutes) extracted from real on-call logs to reproduce human think time.
- **Prefix hash logging:** For every request, log a hash of the "serialized bytes up to the breakpoint." On a cache miss, you must be able to tell whether the hash changed (prefix drift) or stayed the same and still missed (TTL expiry or key fragmentation); that is how you interpret why H1 and H5 were rejected.
- **Compute cost only from pricing metadata:** As 📌 Aider [PR #1397](https://github.com/Aider-AI/aider/pull/1397) points out, without `cache_creation_input_token_cost` and `cache_read_input_token_cost`, hit-rate improvements don't show up in cost metrics. Lock the pricing table before the experiment starts, and if prices change during the experiment, separate that period.
- **Quality guardrails first:** Any group whose RCA accuracy drops by more than 2pp versus Baseline is excluded from adoption candidates, regardless of cost savings.

## 6. Applicability Conditions and Remaining Limitations

### 6-1. Edge cases

**① Breakpoints colliding in a hybrid setup**

- 🧠 **AI Code Inference:** SWE-agent's [`_clear_cache_control`](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L46-L67) removes markings from **every entry** in the history. Placing a separate breakpoint on a fixed prefix such as a runbook (as in candidates C/D) is risky: if that marking lives inside a history entry, the rolling processor erases it every turn. Even if the fixed-prefix marking disappears, the rolling breakpoint covers the prefix, so the hit rate holds for now. But once the history grows long enough that the prefix is pushed outside the range reusable in one pass, the safety net that keeps the fixed prefix alive on its own is gone.
- Conversely, if you keep the fixed breakpoint, the two rolling ones, and the tool-definition marking all alive, you may exceed the provider's breakpoint limit. The "request rejection" case in the Chapter 1 table applies here.
- **Mitigation:** Put the fixed marking in a layer the rolling processor doesn't touch (the system block or tools), and separate it from the rolling target roles (`tagged_roles`) so they don't overlap. Add an assert that counts the total breakpoints right before the request.

**② "Invisible" prefix drift from serialization nondeterminism**

- 🧠 **AI Code Inference:** Even if the content is identical as a string, differences such as JSON key order in tool definitions, tool-list order driven by plugin load order, or the sort criterion of file lists (mtime vs. name) change the bytes. If H1 is rejected even after you've removed dynamic values (time, session ID), this is the first place to suspect.
- LightRAG's [`response_type_not_blank`](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/api/routers/query_routes.py#L211-L220) returning valid values **as-is** is the response-cache version of the same problem. 📌 The developer comment states that REST and the SDK must produce the same key for existing entries to keep hitting. The moment you change a single normalization step, the entire existing cache is effectively invalidated.

**③ Cache contention on simultaneously started requests**

- 🧠 **AI Code Inference:** It's dangerous when many requests sharing the same prefix launch at the same time in a batch. The first request's cache write hasn't landed yet, so all of them miss and all pay the cache-write cost. SWE-agent's recommendation of `last_n_messages=1` for concurrent runs (📌 docstring) also reduces breakpoints in a branching situation. But it doesn't solve the warming of the first request itself.
- **Mitigation:** For tasks sharing a common prefix, add a "priming request" stage: send the first one alone to write the cache, then fan out the rest.

**④ Stale TTL assumptions**

- OpenCode's [`CACHE_LIFETIME`](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L161-L164) assumes 5 minutes unless the model specifies `cache.ttl`. Aider's ping interval is also tied to 5 minutes (📌 `args.py` help).
- 🧠 **AI Code Inference:** Consider the case where you use a longer-TTL option or the provider changes its default TTL. The 5-minute assumption then either sends unnecessary pings or judges the cache "warm" even though it has already expired, so the summary runs on a cold cache. TTL should be treated as model metadata, not a constant.

**⑤ Re-warming cost after compaction, and coarse invalidation of the response cache**

- Compaction builds a new prefix, so the first request after it necessarily pays for a cache write. OpenCode made the compaction *start* time cache-aware, but the rewrite cost *after* compaction is unavoidable.
- With the LightRAG approach, per 📌 [PR #4875](https://github.com/HKUDS/LightRAG/pull/4875), a single workspace-level version invalidates all answers. In the RCA scenario, fixing one runbook page can wipe out the answer cache of unrelated services too. To make the granularity finer, you'd have to split versions by document collection or service, but then you take on the burden of tracking precisely "which collection does this answer depend on?"

### 6-2. Production checklist

| # | Check | Pass criterion | Basis |
|---|---|---|---|
| 1 | **Prefix stability regression test** | Serializing the request twice from the same session state yields an identical byte hash up to the breakpoint. Runs automatically in CI whenever the system prompt or tool definitions change | 🧠 6-1 ②, Chapter 1 "prefix drift" |
| 2 | **Breakpoint count/position assert** | Total `cache_control` count right before the request ≤ provider limit, and no processor modifies content after marking (the marking processor is last in the chain) | 📌 SWE-agent [`CacheControlHistoryProcessor`](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L261-L302) docstring, 🧠 6-1 ① |
| 3 | **Cache metrics convertible to cost** | `cache_read`/`cache_creation` tokens are logged per request, and per-model cache pricing metadata is non-empty. Warn when a pricing fetch fails (`'{}'`) | 📌 Aider [PR #1397](https://github.com/Aider-AI/aider/pull/1397), [`ModelInfoManager`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L161-L247) |
| 4 | **Multi-key locality** | In batches, the mapping between session (or thread) and API key stays fixed during the run. When the worker count changes, verify the remapping blast radius via logs | 📌 SWE-agent [`choose_api_key`](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L172-L190) |
| 5 | **Alerting on response-cache invalidation failures** | A version-token write failure doesn't end at an ERROR log but is wired to an alert. A tested guarantee that the answer cache is bypassed when a version read fails | 📌 LightRAG [PR #4875](https://github.com/HKUDS/LightRAG/pull/4875) limitations, 🧠 H4 |

## 7. Anticipated Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "Why does SWE-agent wipe all breakpoints and re-apply them every turn? Wouldn't it be more efficient to remember the previous turn's markings and just add the new position?"

**Model reasoning flow:**

1. **Reframe the cost dimension:** Clearing and applying markings is a local CPU operation linear in history length, negligible compared with LLM call cost. What's actually expensive is **the cache miss or request rejection caused by a wrong marking**.
2. **Failure modes of the stateful approach:** If an upstream processor (such as `LastNObservations`) truncates or modifies the history, the "previous marking position" no longer points to the same message. Markings then accumulate past the limit, or end up pointing at a deleted message.
3. **Benefits of the idempotent design:** 🧠 By wiping everything and re-applying only `last_n_messages` markings in reverse each time, the output satisfies the same rule whatever the input history is. Tests only need to verify "the count and position of markings in the output."
4. **Summarize the trade-offs:** The cost is an **ordering dependency**: this processor must be last in the chain. It also erases markings placed for other purposes (such as a fixed prefix) (6-1 ①). Answering that it gained "deterministic output + simple verification" and gave up "separate ownership of markings" makes for a senior-level answer.

### Q2. "When does a keepalive ping save money, and when does it waste it? Explain why it isn't on by default."

**Model reasoning flow:**

1. **Formalize the break-even:** The savings are roughly `P(return | no return within TTL) × prefix tokens × (cache-write rate − cache-read rate)`, and the cost is `number of pings actually sent × cost per ping`. A ping also resends the prefix as a cache read, so it isn't free.
2. **A random variable is involved:** If the user doesn't return, or returns and edits a file, or the repo map refreshes, the warmed prefix is useless. The ping cost is then a total loss.
3. **Design rationale:** 📌 Aider defaults `--cache-keepalive-pings` to 0, and the help text says only "ping N times at 5-minute intervals." 🧠 This is best read as handing the judgment between a certain expense and a probabilistic benefit to the user, who knows their usage pattern. Turning off the previous warming via `ok_to_warm_cache = False` on a Coder switch is likewise a mechanism to cut losses on a "prefix that is definitely no longer used."
4. **Follow-up handling:** To "what if we want to enable it automatically?", answer that you'd measure per-session return rate and average idle time, and set the ping count adaptively only for users who clear the break-even. H3 is exactly this validation.

### Q3. "History compaction and prompt caching inherently conflict. Would you choose SWE-agent's `polling` or OpenCode's cache-aware scheduling?"

**Model reasoning flow:**

1. **The nature of the conflict:** Compaction changes the prefix, and everything after the changed point needs a cache rewrite. So the question boils down to "how often" and "when."
2. **The two approaches work on different axes:**
   - SWE-agent's `polling` controls **frequency**. By moving the boundary only every `polling` steps, it cuts invalidations to 1/polling, at the price of a longer average context (📌 docstring: *"every time we change the history, we need to cache everything again"*).
   - OpenCode's `CACHE_MARGIN` controls **timing**. It ensures the compaction request itself runs on a warm cache and is billed at the cache-read rate (📌 `compaction.ts` comment).
3. **Conclusion:** They aren't mutually exclusive, so use both. In fast automated loops, turn gaps are short and the timing constraint is almost always satisfied, so `polling` dominates. In human-in-the-loop flows, TTL expiry is frequent, so the timing constraint matters more.
4. **Point out the pitfall:** 🧠 The logic that "lowering the compaction threshold reduces per-step cost," as in OpenCode's 432k cap (📌 `claude-context-caps.ts` comment: an 850k session costs about twice as much per step as one compacted near 367k), is only complete when you also account for post-compaction re-warming cost and summary quality loss. Set the threshold too low and compaction becomes frequent, so cache writes repeat, and information loss lowers accuracy. Say you'd need an experiment like H2 that guards cost and quality together.

### Q4. "Would you invalidate an application response cache with TTL, version tokens, or precise dependency tracking? And what if the version write fails?"

**Model reasoning flow:**

1. **The axes of the three strategies:**
   - **TTL:** The easiest to implement, but it's probabilistic consistency that tolerates stale answers within the TTL.
   - **Version token:** Invalidation is an O(1) single-key write, so it is atomic even on distributed backends. The trade-off is coarse granularity, which wipes out unrelated answers too.
   - **Precise dependency tracking:** Records the documents each answer depends on and invalidates only that answer. It has the highest hit rate, but any missed dependency record becomes a correctness bug.
2. **LightRAG's choice:** 📌 [PR #4875](https://github.com/HKUDS/LightRAG/pull/4875) made existing keys unreachable via a version token instead of scanning and deleting on the ingestion path. It excluded the dependency-free keywords cache from versioning. 🧠 It's a compromise: "guarantee correctness with versions, partially recover the hit rate with dependency analysis."
3. **Failure-handling priorities:** 📌 A version-write failure doesn't fail the operation; it only leaves an ERROR and a manual-clear notice. 🧠 This prioritizes ingestion availability over cache freshness. For correctness-critical domains (RCA, healthcare, finance), say you'd change it to **bypass that workspace's answer cache** on failure, so that even if costs rise temporarily, wrong answers aren't served. Since a path that bypasses the answer cache on version *read* failure already exists, you can reuse the same path on write failure, for example with a flag that "forces the next read to fail."
4. **Preparing for the follow-up:** For "what about write order?", cite 📌 [PR #3916](https://github.com/HKUDS/LightRAG/pull/3916). If the reference is committed first, the state left behind on failure is a harmless dangling reference rather than a harmful orphan row. Going on to note that the cost rationale for this decision is tied to the constant `DEFAULT_MAX_GLEANING = 1`, so raising it means revisiting the decision, shows you traced the trade-off all the way through.
