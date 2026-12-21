---
chapter: "13"
chapter_title: "Cost Optimization"
problem_id: "13-02"
title: "Route Lightweight and High-Performance Models by Task Stage and Track Costs in Real Time"
repos: [gpt-researcher, aider, graphrag, langfuse]
tags: [model-routing, cost-tracking, token-accounting, prompt-caching, llm-cache, observability]
---

# Chapter 13. Cost Optimization — Problem 02. Route Lightweight and High-Performance Models by Task Stage and Track Costs in Real Time

> **Core question:** How do you decide on model selection and caching?

## 1. Problem Statement

A single agent usually mixes several kinds of LLM calls.

- **Research agent:** planning → search query generation → scraping dozens of pages → compression → report writing
- **Coding agent:** edit planning → actual diff generation → commit message writing → chat history summarization
- **GraphRAG indexing:** entity extraction for every one of thousands of chunks → community report generation → embedding

If you run every one of these calls on a single top-tier model, problems cascade.

1. **Cost explosion:** Calls that need almost no reasoning, such as commit messages or chat summaries, make up a large share of total call volume. Each of them is still billed at frontier-model prices.
2. **Cost as a black box:** If you only see the total and not which stage is expensive, you can't pick what to optimize. You may assume "the writing stage is expensive" when in fact tool calls or embeddings repeated for every sub-query dominate.
3. **Metering error:** Once prompt caching is in play, input tokens split into regular input, cache writes (5-minute/1-hour TTL, etc.), and cache reads, each with a different unit price. If you compute cost as "input_tokens × unit price" without distinguishing them, you over- or under-estimate cache ROI. Double-billing aggregation, where cache writes are counted once in the aggregate value and again in the detailed values, is also a common mistake.
4. **Billing incidents from misconfiguration:** If a default points at a paid API, users can burn through an API quota they never intended to use, even after configuring a different provider. A real case is GPT Researcher PR #1019.

So this problem isn't about "swapping in a cheaper model." It's about designing three things together:

- **Per-role model separation (routing)**
- **Per-call cost metering (accumulation and breakdown)**
- **Accurate unit pricing that accounts for caching**

---

## 2. Open-Source Approaches Dissected

### Approach A. GPT Researcher — "strategic/smart role separation + cost_callback on every call + conditional embedding"

- **Execution flow:** `GPTResearcher.__init__ (research_costs=0.0, step_costs={}, _current_step='general')` → `cost_callback=add_costs passed to choose_agent / plan_research_outline / generate_search_queries` → `strategic_llm_model handles planning and sub-query decomposition; smart_llm_model handles fallback and general writing` → `_resolve_mcp_strategy decides the MCP execution scope` → `ContextCompressor.async_get_context conditionally decides whether to call embeddings + records estimate_embedding_cost through cost_callback` → `accumulate total research_costs + per-step step_costs`

- **Key implementation details:**
  - **Cost accumulation structure:** It maintains both `research_costs` (a float total) and `step_costs: dict[str, float]`. The key is `_current_step`, which defaults to `'general'`. Both LLM calls and embedding calls pass through the same `add_costs` callback, so the cost ledger converges in one place.
  - **Model routing:** `cfg.strategic_llm_model` and `cfg.smart_llm_model` are separated in config. This is a **static per-stage assignment**, not runtime judgment of reasoning difficulty.
  - **The MCP cost dial `mcp_strategy`:** It takes three values.
    - `fast` (default): run once on the original question
    - `deep`: run on every sub-query
    - `disabled`: exclude MCP entirely in `_get_planning_retrievers`
  - **MCP strategy resolution priority:** four levels, in order: the `mcp_strategy` argument → legacy `mcp_max_iterations` (mapped from 0/1/-1) → `cfg.mcp_strategy` → default `'fast'`.
  - **Duplicate-call suppression:**
    - `ResearchConductor._mcp_results_cache` is guarded by an `asyncio.Lock`, so concurrent passes reuse the same MCP results.
    - `MCPRetriever._all_tools_cache` caches the tool-list lookup.
    - `select_relevant_tools(max_tools=3)` caps the number of tools invoked.
  - **Conditional embedding cost:**
    - If the content is under `COMPRESSION_THRESHOLD = 8000` characters and the document count is at most `max_results`, the fast path returns the raw text. Zero embedding calls in that case.
    - Otherwise it runs `EmbeddingsFilter` (`SIMILARITY_THRESHOLD = 0.35`, chunk 1000/overlap 100). `EMBEDDING_TIMEOUT` defaults to 120 seconds as the upper bound.
    - Each document is truncated to `_MAX_CONTENT_CHARS = 50000` characters to avoid exceeding provider token limits.
    - If no embedding model is configured, `LexicalContextCompressor` ranks with BM25 (`k1=1.5, b=0.75`, CJK bigram) at no API cost.

- **Implementation code:**
  - [agent.py (L186-L188)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py#L186-L188) — `research_costs / step_costs / _current_step`
  - [agent.py (L243-L307)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py#L243-L307) — `_resolve_mcp_strategy`
  - [researcher.py (L44-L67)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py#L44-L67) — MCP result cache and lock, exclusion when disabled
  - [retriever.py (L136-L160)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/retrievers/mcp/retriever.py#L136-L160) — `MCPRetriever.search_async`, selects up to 3 tools
  - [retriever.py (L300-L316)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/retrievers/mcp/retriever.py#L300-L316) — `_get_all_tools` tool-list cache
  - [compression.py (L192-L240)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L192-L240) — fast path, `estimate_embedding_cost` recording
  - [compression.py (L36-L74)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L36-L74) — `_invoke_with_timeout`
  - [lexical.py (L59-L125)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L59-L125) — zero-cost BM25 path
  - [lexical.py (L131-L154)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L131-L154) — `rank_written_sections`
  - [retriever.py (L9-L18)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/retriever.py#L9-L18) — `_MAX_CONTENT_CHARS`

- **Strengths:**
  - Per-stage cost breakdown lets you see "which stage eats the money" right away.
  - Expensive paths (MCP deep, embeddings) are off by default or conditional.
  - Legacy parameter mapping keeps config migration cost low.
- **Weaknesses:**
  - **It tracks but doesn't block.** The excerpted code has no logic that halts execution on a budget cap.
  - Routing is static, so the strategic model is always called even for easy questions.
  - After an embedding timeout, the background thread keeps running and may still incur cost.
  - Cost estimation is based on `OPENAI_EMBEDDING_MODEL`, so it's inaccurate for other providers.
- **Good fit:** Batch research pipelines that mix multiple search APIs and LLM providers, and cases that need a per-stage cost report for each run.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - agent.py L142-145 docstring: "'fast' (default) runs MCP once with the original query for performance, while 'deep' runs it on every sub-query for thoroughness."
    - researcher.py L44-47 comment: "Cache MCP results to avoid duplicate calls, and protect cache population during concurrent passes with a lock."
    - mcp/retriever.py L35-36 docstring: "More efficient than calling every tool, and gives more targeted results."
    - compression.py L195-196 docstring: skip the expensive compression pipeline for small document sets.
    - retriever.py L10-12 comment: limited to 50000 characters by default because of embedding API limits such as OpenAI's 300000 tokens per request.
    - agent.py L199-200 comment: no embedding credentials are needed when using Jev or a no-op filter.
  - 🧠 **AI Code Inference:**
    - Cost control is designed as "observation + conservative defaults," not "blocking." The `fast` default, the fast path, and the BM25 fallback are all aligned in the direction of "no money leaves unless you turn it on."
    - Returning an empty list on MCP failure and continuing with the web retriever, instead of raising, is graceful degradation that puts availability ahead of cost and quality.
    - Routing embedding cost through the same `add_costs` matters. Many agents count only LLM cost and miss embedding cost; this structure prevents that omission.

---

### Approach B. Aider — "main / weak / editor three-model split + prompt cache warming + session-cumulative cost"

- **Execution flow:** `--weak-model / --editor-model options assign models by role` → `weak model handles commit messages and chat summarization; editor model (+editor_edit_format) handles the actual edits in architect mode; main model handles reasoning` → `--cache-prompts or main_model.caches_by_default enables add_cache_headers` → `with --cache-keepalive-pings N, cache_warming_thread pings at 5-minute intervals up to N times` → `on Coder.create(from_coder=...), the previous Coder's ok_to_warm_cache=False` → `total_cost, total_tokens_sent/received carry over across Coder switches` → `ModelInfoManager reuses the litellm price JSON in ~/.aider/caches for CACHE_TTL (24h)`

- **Key implementation details:**
  - **`ModelSettings` is the per-model routing table.** It defines `weak_model_name`, `editor_model_name`, `cache_control: bool = False`, and `caches_by_default: bool = False` for each model. Picking a main model therefore brings its paired weak/editor models along by default.
  - **`MODEL_ALIASES`:** aliases such as `'sonnet'`, `'haiku'`, and `'opus'` lower the cost of swapping models.
  - **Anthropic caching:** uses `ANTHROPIC_BETA_HEADER = 'prompt-caching-2024-07-31,pdfs-2024-09-25'`.
  - **`--cache-keepalive-pings` default=0:** no pings are sent by default. It's opt-in because a ping is itself a billable request.
  - **Cost state:** `Coder` holds `message_cost`, `add_cache_headers`, and `cache_warming_thread`, and passes accumulated cost along on a switch so session-wide cost is preserved.
  - **Handling price-metadata fetch failures:** on failure it writes `'{}'` so a network timeout isn't repeated on every run. The trade-off is that an empty price table can persist for 24 hours.

- **Implementation code:**
  - [models.py (L31-L31)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L31-L31) — `ANTHROPIC_BETA_HEADER`
  - [models.py (L127-L150)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L127-L150) — `ModelSettings`
  - [models.py (L161-L247)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L161-L247) — `ModelInfoManager` 24h price cache and failure fallback
  - [args.py (L184-L205)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L184-L205) — `--weak-model / --editor-model`
  - [args.py (L231-L243)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L231-L243) — `--cache-prompts`, `--cache-keepalive-pings`
  - [base_coder.py (L113-L116)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L113-L116) — `message_cost / add_cache_headers / cache_warming_thread`

- **Strengths:**
  - Reliably offloads clearly scoped, low-cost tasks (commit messages, summaries) to the weak model.
  - Caches the large repo map and file prefix to cut input cost.
  - Keepalive mitigates cache expiry while the user is thinking.
- **Weaknesses:**
  - Keepalive pings incur extra charges.
  - If the prefix changes through a repo map refresh or file edits, the cache hit rate drops.
  - Without cache unit-price metadata, as with OpenRouter, cost calculation is wrong.
- **Good fit:** Anthropic-family setups where a long interactive session on the same repository repeatedly sends a large fixed context.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - args.py L189-190 help: the weak model is used for "commit messages and chat history summarization"
    - args.py L242 help: "Number of times to ping at 5min intervals to keep prompt cache warm"
    - PR #1397 body: states that `cache_creation_input_token_cost` and `cache_read_input_token_cost` metadata are required for correct cost calculation
  - 🧠 **AI Code Inference:**
    - Setting `ok_to_warm_cache=False` on a Coder switch appears to prevent "zombie warming," where ping costs keep accruing for a prefix that's no longer used.
    - Writing `'{}'` is a trade-off that picks offline tolerance over cost accuracy.
    - Binding routing to the model settings table looks like UX-driven design: the user picks only a main model, and a sensible weak/editor pairing follows.

---

### Approach C. Microsoft GraphRAG — "per-stage completion_model_id separation + deterministic context sorting for LLM cache hits + per-category token metering"

- **Execution flow:** `graphrag index/update --cache (default True)` → `GraphRagConfig.cache = CacheConfig(**asdict(CacheDefaults))` (type Json, base_dir 'cache', database_name 'cache.db') → `community report context sorted deterministically via sort_context / parallel_sort_context_batch → same input = same cache key` → `each stage (extract_graph, community_reporting, extract_claims, text_embedding, etc.) assigns its model via model_instance_name/completion_model_id` → `at query time, LocalSearch.search aggregates llm_calls / prompt_tokens / output_tokens separately for build_context and response, and returns them as SearchResult's *_categories`

- **Key implementation details:**
  - **Default models:** `DEFAULT_COMPLETION_MODEL = 'gpt-4.1'`, `DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-large'`.
  - **Routing is only a "slot."** Per-stage Defaults (`ExtractClaimsDefaults`, `ExtractGraphDefaults`) have model assignment points, but by default every stage shares the same `DEFAULT_COMPLETION_MODEL_ID`. The operator has to configure any lightweight/high-performance split.
  - **Cost-related constants:**
    - `ExtractGraphDefaults.max_gleanings = 1`: extraction retry count = call-count multiplier
    - `EmbedTextDefaults.batch_size = 16`, `batch_max_tokens = 8191`
  - **Cache:** default is `CacheType.Json`. PR #2570 added a WAL-mode SQLite cache.
  - **Nature of the metering:** `LocalSearch`'s `prompt_tokens` is an **estimate**, recomputed from the system prompt with a local Tokenizer. It can differ from actual API billing.

- **Implementation code:**
  - [defaults.py (L244-L257)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py#L244-L257) — `CacheStorageDefaults / CacheDefaults`
  - [graph_rag_config.py (L147-L151)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/models/graph_rag_config.py#L147-L151) — `GraphRagConfig.cache`
  - [main.py (L172-L193)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/cli/main.py#L172-L193) — `--cache/--no-cache`
  - [search.py (L114-L131)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/search.py#L114-L131) — `LocalSearch.search` category aggregation
  - [defaults.py (L128-L152)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py#L128-L152) — per-stage `completion_model_id`, `model_instance_name`

- **Strengths:**
  - Reuses identical-prompt calls across large indexing reruns and incremental updates. Indexing involves thousands to tens of thousands of calls, so the payoff is large.
  - Metering `build_context` and `response` separately lets you compare cost across search modes (Global/Local/DRIFT).
- **Weaknesses:**
  - The cache key depends on prompt content, so even a small change in ordering or prompt invalidates it.
  - Token metering is an estimate.
  - With default settings, routing has zero effect.
- **Good fit:** Batch pipelines that repeatedly index the same corpus while varying prompts or parameters, and incremental environments where documents are added gradually.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - PR #1456: "Stabilize cache entries by sorting the report context every time it is created"
    - PR #2570: "WAL mode and short-lived connections for safe concurrent access", "Automatic removal of corrupted cache entries"
    - cli/main.py help: "Use LLM cache."
  - 🧠 **AI Code Inference:**
    - Making context assembly deterministic is a practical fix that directly addresses the classic pitfall of prompt-based caching: nondeterministic input ordering.
    - Providing a `completion_model_id` slot per stage appears intended to let you do routing like "lightweight for extraction, high-performance for reports" through configuration alone, with no code changes. Defaulting to a shared model is a conservative choice to avoid quality regressions.

---

### Approach D. Langfuse — "Split cache-write tokens by TTL and subtract them from the aggregate for precise cost calculation without double billing"

- **Execution flow:** `receive LLM response usage → parse with OpenAICompletionUsageSchema or RawUsageDetails Zod` → `splitAnthropicCacheCreation(): cache_creation.ephemeral_5m_input_tokens → 'input_cache_creation_5m', ephemeral_1h_input_tokens → 'input_cache_creation_1h'` → `splitOpenAICacheWriteDetails(): ttl_30m_tokens → 'input_cache_write_30m_tokens', ttl_12h_tokens → 'input_cache_write_12h_tokens'` → `subtract the split token counts from the aggregate key (cache_creation_input_tokens / input_cache_write_tokens)` → `calculateModelUsageCosts() → matchPricingTier() → apply per-TTL unit prices` → `store in ClickHouse provided_usage_details / cost_details map columns → aggregate with sumMapValuesWhereKeyContains()`

- **Key implementation details:**
  - **The "unattributed remainder" accounting model is the core.** The aggregate key keeps only what hasn't been attributed to a TTL. Both the detail sum and the total sum therefore stay correct, and the same write tokens never get priced twice.
  - **The OpenAI side subtracts more broadly.** The split tokens are also subtracted from the input token count.
  - **Cost source marker:** `AI_GATEWAY_COST_SOURCE_METADATA_KEY = 'langfuse.gateway.cost.source'` with the value `AI_GATEWAY_COST_SOURCE_CALCULATED = 'calculated'` marks a cost that the AI gateway calculated from the model price table. Ingestion uses it to decide whether to trust that cost.
  - **Defensive parsing:** `OpenAITokenDetailsSchema` is loosely defined as `z.record(z.string(), z.unknown())`, so parsing doesn't break when future fields are added.
  - **Where this approach sits:** it isn't routing itself. It's the **metering layer (ground truth)** that validates routing decisions.

- **Implementation code:**
  - [types.ts (L118-L152)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L118-L152) — `splitAnthropicCacheCreation`
  - [types.ts (L154-L192)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L154-L192) — `splitOpenAICacheWriteDetails`
  - [OtelIngestionProcessor.ts (L72-L88)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/otel/OtelIngestionProcessor.ts#L72-L88) — gateway cost source marker

- **Strengths:**
  - Separating cache-write cost by TTL lets you decide with data whether "a 5-minute TTL or a 1-hour TTL is the better deal."
  - Unifies Anthropic's and OpenAI's different schemas into a single cost view.
- **Weaknesses:**
  - If a provider changes its TTL structure, the split functions must be updated by hand. New TTL tiers aren't handled automatically.
  - Comparison with historical data can become harder.
  - It doesn't control routing inside the agent.
- **Good fit:** Production deployments that use Claude or GPT-4o-class models at scale and lean heavily on prompt caching, and teams that need to see costs from multiple providers on one dashboard.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - types.ts L118-L123 comment: "The 5-minute and 1-hour writes are priced differently, so they are stored as input_cache_creation_5m / input_cache_creation_1h; the aggregate cache_creation_input_tokens keeps only the unattributed remainder so no write is priced twice"
    - types.ts L154-L158 comment: "...the aggregate input_cache_write_tokens keeps only the unattributed remainder so no write is counted or priced twice"
    - The collected PR/Issue data contains no explicit mention of this decision.
  - 🧠 **AI Code Inference:**
    - Splitting by TTL goes beyond simple tracking: it's designed to make cache-strategy optimization (short TTL vs. long TTL) data-driven.
    - The loose `z.unknown()`-based schema is defensive parsing against provider API changes. The principle appears to be "preserve unknown fields rather than discard them."

---

## 3. Tracing Issue · PR Decision-Making

```mermaid
flowchart LR
  subgraph GPTR["GPT Researcher"]
    A1["PR #726: single-retriever limitation"] --> A2["Adopt comma-separated RETRIEVER list"]
    A2 --> A3["Search cost grows with retriever count"]
    A4["PR #1019: config ignored, tavily default exhausts API quota"] --> A5["Fix: env first, config second, tavily last"]
    A5 --> A6["Risk of multi-layer priority confusion remains"]
  end
  subgraph AID["Aider"]
    B1["PR #1397: OpenRouter Sonnet caching disabled"] --> B2["Enable caching + remove unnecessary beta header"]
    B3["cache_creation/read unit-price metadata must be user-supplied"]
    B2 --> B3
  end
  subgraph GR["GraphRAG"]
    C1["PR #1456: unstable report context order causes cache misses"] --> C2["Sort on every creation to stabilize cache keys"]
    C3["PR #2153: split cache into separate package"] --> C4["PR #2570: add WAL SQLite cache"]
    C4 --> C5["Default is still Json cache"]
  end
```

### GPT Researcher — PR #1019 "Default to the retriever set in config rather than just tavily"
Link: [PR #1019](https://github.com/assafelovic/gpt-researcher/pull/1019)

- 📌 **Developer Evidence:**
  - **Problem raised:** When the `RETRIEVER` environment variable was absent, the code ignored the config setting and defaulted to tavily. Even when users configured Bing/Google, their Tavily API quota was exhausted.
  - **Decision:** `os.environ.get('RETRIEVER', config.get('RETRIEVER', 'tavily'))` places the config value at middle priority, and the fix shipped in a new release.
- 🧠 **AI Code Inference:**
  - The cost incident came from the **order in which settings are resolved**, not from model unit prices.
  - It's reasonable to see the same repo's `_resolve_mcp_strategy`, which pulls its four-level priority into an explicit function, as consistent with an effort not to repeat this kind of "implicit default" incident. However, no evidence draws that link directly.

### GPT Researcher — PR #726 "Add Support for Multiple Retrievers in GPTR"
Link: [PR #726](https://github.com/assafelovic/gpt-researcher/pull/726)

- 📌 **Developer Evidence:** Instead of creating a separate `RETRIEVERS` variable, the maintainer proposed a simpler approach: auto-recognize a comma-separated list such as `RETRIEVER=tavily, bing, local`.
- 🧠 **AI Code Inference:** This choice avoids widening the configuration surface. In exchange, search API cost grows linearly as retrievers are added, and this PR contains no mechanism to cap it.

### Aider — PR #1397 "Enable prompt caching for OpenRouter"
Link: [PR #1397](https://github.com/Aider-AI/aider/pull/1397)

- 📌 **Developer Evidence:**
  - Enabled caching for Sonnet-3.5 via OpenRouter.
  - Removed the beta header for the 8k output feature, which had gone GA, and the OpenRouter-specific header.
  - Stated that accurate cost calculation requires a `.aider.model.metadata.json` containing `cache_creation`/`cache_read` unit prices.
- 🧠 **AI Code Inference:** A case showing that "turning caching on" and "counting caching cost accurately" are separate problems. It's the same concern that led Langfuse to split unit prices by TTL.

### GraphRAG — PR #1456 / #2153 / #2570
Links: [PR #1456](https://github.com/microsoft/graphrag/pull/1456) · [PR #2153](https://github.com/microsoft/graphrag/pull/2153) · [PR #2570](https://github.com/microsoft/graphrag/pull/2570)

- 📌 **Developer Evidence:**
  - **#1456:** "Stabilize cache entries by sorting the report context every time it is created"
  - **#2153:** Split out the `graphrag_cache` package. The PR body has no detailed explanation.
  - **#2570:** Added a SQLite cache. Key points:
    - WAL mode and short-lived connections for safe concurrent access
    - Atomic insert/update
    - Child cache namespaces within a shared DB
    - Same JSON serialization as JsonCache
    - Automatic removal of corrupted entries
  - The reviewer approved conditional on addressing the copilot comments.
- 🧠 **AI Code Inference:** What determines real cost is not whether a cache exists but its **hit rate** and **concurrency safety**. That likely explains the evolution order: key stabilization (#1456) → packaging (#2153) → concurrent backend (#2570).

### Langfuse
- The collected PR/Issue data has no explicit mention. Only the code comments (Approach D above) were used as evidence.
- **Suggested follow-up search keywords:** `cache_creation ephemeral_1h`, `input_cache_write_tokens`, `cost_details double counting`, `matchPricingTier`, `gateway cost source`

---

## 4. Technical Comparison and Selection Criteria

| Comparison | GPT Researcher | Aider | GraphRAG | Langfuse |
|---|---|---|---|---|
| Core mechanism | Static strategic/smart role split + `add_costs` callback on every call + `step_costs` breakdown | main/weak/editor three models + Anthropic prompt cache + keepalive ping | Per-stage `completion_model_id` slot + deterministically sorted LLM cache + per-category token aggregation | Per-TTL cache-token split + aggregate subtraction + pricing-tier matching |
| Decision criterion / trigger | Pipeline stage (planning/queries = strategic), `mcp_strategy`, `COMPRESSION_THRESHOLD=8000` | Task type (commit/summary = weak, edits = editor), `--cache-prompts`, `--cache-keepalive-pings` | Indexing-stage config, `--cache` flag, prompt-content identity | Presence of TTL fields in the usage payload |
| When it runs | Synchronous at run time (accumulates right after each call) | Synchronous at run time + background warming thread | At indexing (cache), at query response (aggregation) | Asynchronous after the fact (ingestion pipeline) |
| Can the raw data be re-referenced? | Keeps only the total and per-step floats. No per-call ledger | Centered on session-cumulative values. Per-call history is limited | Prompt-response pairs remain in the cache for reuse | Raw usage map preserved in `provided_usage_details`, recalculation possible |
| Extra LLM call cost | None (callbacks are local). Choosing `deep` multiplies MCP calls by the sub-query count | Keepalive pings are extra billable requests | None (the cache reduces calls). Extraction calls multiply by `max_gleanings` | None (observation only) |
| Expected risks / failure modes | No budget cap, so runaway spend isn't blocked; multi-layer config confusion (#1019); provider bias in embedding cost estimates | Cache misses plus wasted pings when the prefix changes; empty price table for 24h if price fetch fails | Stale cache after prompt tuning; hit rate collapses with nondeterministic assembly; token estimate error | Key mismatch when a provider changes its TTL schema; new TTL tiers must be added manually |

### If-Then Architecture Selection Guide

- **If** your pipeline stages are clearly divided (planning → search → compression → writing) and you first need to know "which stage is expensive"
  → **Then** adopt GPT Researcher's **stage-keyed cost ledger** (`step_costs`) first. Metering comes before routing. If you swap models without measuring, you can't prove the savings.
- **If** your calls split sharply into "calls that need reasoning" and "calls closer to format conversion" (commit messages, summaries, classification)
  → **Then** Aider's **role-based static routing** (main/weak/editor) is the cheapest and safest option. There's no need to build a runtime difficulty classifier.
- **If** identical or near-identical prompts run repeatedly (re-indexing, incremental updates, parameter sweeps)
  → **Then** apply GraphRAG's **deterministic context assembly + response cache** first. Here, eliminating the call itself pays off more than downgrading the model.
- **If** a long chat session repeatedly sends a large fixed prefix (system prompt, repo map, document bundle)
  → **Then** turn on the **provider prompt cache**. Enable keepalive pings only as an opt-in, after you've checked the distribution of user think time.
- **If** you rely heavily on prompt caching and mix multiple providers
  → **Then** you need Langfuse-style **TTL separation + aggregate-subtraction accounting**. Otherwise the cache ROI calculation itself will be wrong.
- **If** runaway cost is an immediate business risk (multi-tenant SaaS, per-user billing)
  → **Then** you must add a **budget cap (blocking layer)** yourself, since none of the four repos provides one out of the box. Observation alone won't prevent incidents.

> 🧠 **AI Code Inference:** The four repos each cover a different layer: "routing (Aider)," "per-stage metering (GPT Researcher)," "call elimination (GraphRAG)," and "precise accounting (Langfuse)." In practice you don't pick one. The usual maturity path is to stack the layers in this order: **metering → call elimination → routing → blocking**.

---

## 5. Applying It to Your Project (Experiment Design)

### Real-world domain scenario: an internal "regulation and contract research agent"

Suppose that when a legal/compliance team asks a question, the agent operates in this order:

1. Decompose the question into 3–6 sub-queries (planning).
2. Run internal document search and external web search.
3. Compress the search results and extract the relevant clauses.
4. Write the final memo with cited evidence.
5. Summarize the chat history and generate a session title.

This domain has the following characteristics:

- **The fixed prefix is large.** An internal regulation summary and output-format instructions repeat on every call. This structure benefits heavily from prompt caching.
- **The quality floor is strict.** Citation errors become legal risk. You can't just drop to a lightweight model across the board.
- **The monthly budget is fixed.** The team-level limit must not be exceeded, so a blocking layer is needed.

### Experimental groups

| Group | Configuration | Reference repos |
|---|---|---|
| **A. Baseline** | Every stage handled by a single frontier model. No cache. Cost known only from the invoice total | — |
| **B. Role-based static routing** | Planning and final writing = high-performance / clause extraction, summarization, titles = lightweight. Add a stage-keyed cost ledger | GPT Researcher, Aider |
| **C. Cache-first** | Same models as A. Sort search results deterministically (by document ID), apply the provider prompt cache to the fixed prefix, apply a response cache to identical inputs | GraphRAG, Aider |
| **D. Hybrid** | B + C + TTL-separated accounting + per-stage/per-session budget cap + compression fast path (skip embeddings for small document sets) | Combination of all four repos |

Here is a minimal sketch of group D's core, "ledger + blocking." This code isn't from any particular repo. It's a design example combining patterns observed in the repos above.

```python
from dataclasses import dataclass, field

@dataclass
class UsageRecord:
    step: str
    model: str
    input_tokens: int          # regular input unrelated to caching (remainder)
    cache_read_tokens: int
    cache_write_5m_tokens: int
    cache_write_1h_tokens: int
    output_tokens: int

@dataclass
class CostLedger:
    budget_usd: float
    records: list[UsageRecord] = field(default_factory=list)
    step_costs: dict[str, float] = field(default_factory=dict)
    total: float = 0.0

    def price(self, r: UsageRecord, p: dict) -> float:
        # Langfuse-style: bill each detailed TTL bucket and the remainder exactly once
        return (r.input_tokens * p["input"]
                + r.cache_read_tokens * p["cache_read"]
                + r.cache_write_5m_tokens * p["cache_write_5m"]
                + r.cache_write_1h_tokens * p["cache_write_1h"]
                + r.output_tokens * p["output"])

    def add(self, r: UsageRecord, p: dict) -> None:
        cost = self.price(r, p)
        self.records.append(r)                    # keep a per-call ledger (recalculation possible)
        self.step_costs[r.step] = self.step_costs.get(r.step, 0.0) + cost
        self.total += cost

    def guard(self, est_next_cost: float) -> None:
        # The "blocking" layer GPT Researcher lacks: check against estimated cost before the call
        if self.total + est_next_cost > self.budget_usd:
            raise BudgetExceeded(self.total, self.budget_usd)

class BudgetExceeded(Exception):
    pass
```

### Metrics

| Metric | Definition | How to collect |
|---|---|---|
| **Cost per task** | USD until one question completes | Ledger `total` |
| **Per-stage cost share** | `step_costs[step] / total` | Ledger `step_costs` |
| **Metering error rate** | `\|ledger total − provider billed amount\| / billed amount` | Reconcile against the month-end invoice |
| **Cache hit rate** | `cache_read_tokens / (input + cache_read + cache_write)` | Usage fields |
| **Cache net benefit** | (input cost without cache) − (actual cost of cache reads + writes) | TTL-separated accounting |
| **Quality** | Citation accuracy (share of cited clauses that actually exist in the documents), blind evaluation score from legal reviewers | Golden set of 50–100 cases |
| **Latency** | p50 / p95 end-to-end latency | Tracing |
| **Block rate** | Share of sessions halted or downgraded by the budget cap | Ledger exception logs |

### Hypotheses to validate

- **H1 (routing):** B meaningfully reduces cost per task relative to A, while the drop in citation accuracy stays within a pre-set tolerance (e.g., 2 percentage points).
  - Rationale: summarization, title, and extraction calls account for a large share of call volume but have low reasoning demands. It's the same logic by which Aider limits the weak model to "commit messages and chat history summarization."
  - Falsification condition: if citation accuracy drops sharply when the clause-extraction stage moves to a lightweight model, return extraction to the high-performance model and keep only summarization and titles on the lightweight one.
- **H2 (cache):** C substantially reduces input token cost relative to A, but the control group C′, which doesn't sort search results deterministically, shows a markedly lower hit rate.
  - Rationale: GraphRAG PR #1456 is a case of stabilizing cache keys through sorting.
- **H3 (accounting accuracy):** Naive "input_tokens × unit price" metering has a higher metering error rate than TTL-separated accounting. The error grows especially early in sessions with many cache writes.
- **H4 (hybrid):** D has a lower cost per task than either B or C alone, and thanks to the budget cap, the tail of the cost distribution (p99 cost) shrinks substantially. However, if the block rate exceeds a certain level, the cap value or downgrade policy must be re-tuned.

### Experiment operating rules

- Run the same golden-set questions through all four groups, randomizing order to control for cache contamination. Measure warm-cache and cold-cache conditions separately for C and D.
- If the prompt changes by even one character, treat cache-based metrics as a new experiment.
- Freeze the price table as a snapshot at experiment start. To avoid the situation where a price fetch fails and calculation proceeds on an empty price table, as with Aider's `ModelInfoManager`, don't start the experiment if the price table is empty.

---

## 6. Applicability Conditions and Remaining Limits

### Edge cases

- **Blind spots of static routing:** Even among calls classified as "easy stages," hard inputs occasionally arrive. A summary of a long multilingual conversation is one example. Both GPT Researcher and Aider use static stage- or role-based assignment, so neither has an escalation path that upgrades the model based on input difficulty.
  - 🧠 **AI Code Inference:** A realistic remedy is "validation-based escalation": if format validation of the lightweight model's output fails (JSON schema, length, presence of citations), retry once on the high-performance model. Record the retry cost in the ledger under the same stage key, or the savings will be overstated.
- **Phantom cost after a timeout:** GPT Researcher's `_invoke_with_timeout` ([compression.py L36-L74](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L36-L74)) returns the timeout to the caller, but if the background task keeps running, the cost is incurred regardless. You get a cost that appears on the invoice but not in the ledger.
- **Sessions that write the cache but never read it:** Cache-write unit prices are higher than regular input. If the prefix changes every turn or the session is short, the cache is a net loss. That's especially true for workloads with frequent prefix-changing events, like Aider's repo map refresh.
- **Stale response cache:** A GraphRAG-style response cache returns the previous response whenever the prompt is the same. Even after a model version bump or a change in external facts, the old answer is reused as long as the prompt matches. Include the model ID and prompt-template version in the cache key.
- **Provider schema changes:** Langfuse's split functions ([types.ts L118-L152](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L118-L152), [L154-L192](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L154-L192)) split out only known TTL fields. If a new TTL tier appears, it falls into the aggregate remainder and may be billed at the wrong unit price.
  - 📌 **Developer Evidence:** The comments state that the aggregate key keeps only the "unattributed remainder." In other words, tokens that aren't split out are priced at the aggregate unit price.

### Production checklist

1. **[ ] Do all billable paths converge into a single ledger?**
   Not just LLM calls but also embeddings, retries, keepalive pings, and search API calls must pass through the same callback. GPT Researcher's structure of routing embedding cost through `add_costs` ([compression.py L192-L240](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L192-L240)) is the reference point. Reconcile the ledger total against the invoice once a month and track the metering error rate.
2. **[ ] Is config priority stated explicitly in a single function?**
   This is the lesson of PR #1019. Don't scatter the env → config → default resolution. Decide it in one function, as `_resolve_mcp_strategy` does ([agent.py L243-L307](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py#L243-L307)), and log the result at startup. Defaults for paid paths should lean toward the most conservative setting (off or minimal execution).
3. **[ ] Are cache keys deterministic and versioned?**
   Fix the context assembly order by sorting (GraphRAG PR #1456), and put the model ID and template version into the key. Expose the cache hit rate as a dashboard metric, and alert when it plunges after a deployment.
4. **[ ] Are cache tokens split by TTL, with double counting prevented?**
   Add a unit test that verifies no query sums the detailed buckets and the aggregate together. For models whose price metadata lacks `cache_creation`/`cache_read` unit prices, report cost as "unknown" rather than treating it as zero (the lesson of Aider PR #1397).
5. **[ ] Is there a blocking layer beyond observation?**
   Check the budget against estimated cost before each call, and define a policy for overruns in this order: "downgrade to a lightweight model → return a partial result → halt." None of the four repos ships this layer by default, so you have to implement it yourself.

### Remaining limits

- **Automatic judgment of the quality-cost trade-off is still unsolved.** In every approach in this chapter, a human decides "which model to use at which stage." Learned routers (classifiers that choose a model per input) bring their own cost, latency, and misclassification risk.
- **Gap between local token estimates and actual billing:** As with GraphRAG `LocalSearch`'s token metering ([search.py L114-L131](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/search.py#L114-L131)), values based on a local Tokenizer are useful for relative comparison but insufficient as the basis for billed amounts. Where possible, use the usage in the provider response as ground truth.

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. Everyone says "just run commit messages and summaries on a lightweight model." How would you prove that decision was right?

**Model line of reasoning:**

1. **Proving the cost side:** You need a stage-keyed ledger. Present how much `step_costs['summarize']` dropped before and after routing, together with what percentage of total cost that stage originally was. If you optimized a stage with a small share of the total, even a large savings rate has little impact on the bottom line.
2. **Proving the quality side:** Degradation in summary quality isn't visible immediately. It shows up **downstream**. When history summaries get worse, the main model's response quality drops a few turns later. So instead of scoring the summary itself, measure "the task success rate of the next turn that receives the summary as input."
3. **Checking for hidden costs:** If failures of the lightweight model increase retries or user re-asks, attribute that cost to the same stage. Only then do you get the true savings.

**Trade-off point:** Static routing is simple and predictable, but quality breaks on hard inputs. A dynamic router compensates, but adds the router's own latency, cost, and debugging difficulty. "Escalate to a higher model only when format validation fails" is the middle ground between the two.

### Q2. After turning on prompt caching, cost actually went up. How would you diagnose the cause?

**Model line of reasoning:**

1. **Suspect the accounting first.** Check whether cache-write tokens are being summed twice, once in the aggregate and once in the TTL detail buckets. This double billing is exactly why Langfuse leaves only the "unattributed remainder" in the aggregate. First separate whether real cost went up or only the metering is wrong.
2. **If it really went up, look at the hit rate.** Cache writes cost more than regular input, so if they aren't recouped through reads, it's a net loss. Candidate causes of a low hit rate:
   - Variable elements such as timestamps or request IDs are mixed into the prefix
   - Search results or context assembly order are nondeterministic (the GraphRAG PR #1456 type)
   - User think time exceeds the TTL, so the cache expires every time
3. **Weigh the profit and loss of keepalive.** Aider's keepalive ping prevents TTL expiry, but the ping itself is billed. Compare "ping cost × count" against "rewrite cost after expiry × expiry probability." That's why Aider defaults it to 0 (opt-in).

**Trade-off point:** A longer TTL reduces expiry risk but has a higher write unit price. Only by metering cost separately per TTL can you decide with data whether "5-minute TTL + rewrite" or "1-hour TTL" is cheaper.

### Q3. GPT Researcher only tracks cost and doesn't block it. If you added a budget cap yourself, where would you put it and with what policy?

**Model line of reasoning:**

1. **Location:** Accumulating only **after** the call is too late. A single large final call can overshoot the budget by a wide margin. You need a guard that estimates an upper-bound cost **before** the call, from the input token count and `max_tokens`, and checks it. Since every call already passes through the `add_costs` callback, attaching a pre-call guard at the same point applies it without gaps.
2. **Policy:** Halting immediately sinks all the cost already spent. Staged downgrade is better.
   - Stage 1: turn off the expensive options (`mcp_strategy` from `deep` → `fast`, embedding compression → BM25 path).
   - Stage 2: downgrade the writing model to a lightweight one.
   - Stage 3: return a partial report based on the evidence gathered so far and stop.
3. **Scope:** Set multi-layer budgets: per request, per user, and per tenant per month. Tenant-level budgets need atomic deduction (reserve → settle) to avoid race conditions under concurrent execution.

**Trade-off point:** A strict cap prevents cost incidents but produces "a degraded answer to an important question." Any response that hit the cap must be marked as downgraded, so users can judge how far to trust the result.

### Q4. A response cache (GraphRAG) and a provider prompt cache (Aider/Anthropic) are both "caches." If you could pick only one, how would you decide?

**Model line of reasoning:**

1. **The essential difference:**
   - A **response cache** eliminates the call itself. Savings can reach 100%. But it only hits when the **entire** prompt is identical, and it carries stale-response risk.
   - A **prompt cache** still makes the call but lowers only the unit price of the **prefix** input. Output cost doesn't shrink. In exchange, you get a fresh response every time, so there's no freshness problem.
2. **Decision criteria:**
   - Batch or re-indexing workloads where the same input repeats → response cache
   - Conversational workloads where the prefix is the same and the tail (the user's question) differs each time → prompt cache
3. **The determinism requirement:** Both approaches presuppose deterministic assembly. For a response cache the entire prompt must be deterministic; for a prompt cache, the prefix. So whichever you choose, prompt-structure design comes first: put what changes at the back and what doesn't at the front.

**Trade-off point:** A response cache saves a lot, but if you get the invalidation strategy (model version, template version, data refresh) wrong, it silently produces wrong answers. That's a correctness problem, not a cost problem. A prompt cache, by contrast, carries no correctness risk, but its savings are limited to input cost. For workloads where output tokens make up most of the cost (long report writing), the prompt cache has little effect. Check this first with the per-stage cost breakdown before deciding.
