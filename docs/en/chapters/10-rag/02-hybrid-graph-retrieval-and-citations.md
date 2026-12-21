---
chapter: "10"
chapter_title: "RAG"
problem_id: "10-02"
title: "Graph/Hybrid Retrieval and Evidence Verification for Global Context and Hallucination Prevention"
repos: [graphrag, ragflow, gpt-researcher, deepeval]
tags: [GraphRAG, HybridSearch, RRF, Citation, Faithfulness, Hallucination]
---

# Chapter 10. RAG — Problem 02. Graph/Hybrid Retrieval and Evidence Verification for Global Context and Hallucination Prevention

> **Core question:** How do you respond when retrieval results are inaccurate?

## 1. Problem Statement

Chunk-level vector top-k retrieval works well for **local** questions like "Where is the log that shows the cause of this outage?" In production, though, three failures keep recurring.

1. **Global question failure**
   - "What root-cause themes recur across last year's postmortems?"
   - "What are the main risks across this whole bundle of contracts?"
   - The answers to these questions don't live in any single chunk. They are scattered across the entire corpus.
   - The fragments fetched with top-k=8 are biased toward a few cases, and the LLM generalizes that biased sample as if it were "the overall trend." This is **sample-bias hallucination**.

2. **Retrieval drift**
   - Rewriting steps such as query expansion, translation, and HyDE can strip proper nouns (clause numbers, employee IDs, service names) from the original question.
   - Chunks that are semantically similar but contain no real evidence then rise to the top.
   - In long-running conversation memory, a single hybrid query tends to **fill the candidate pool with rows from only the latest session**. RAGFlow recorded in a BEAM measurement that 49 of the 60 retrieved rows came from the last session.

3. **No evidence verification**
   - Even when an answer carries `[1]`, `[2]` citations, nobody checks whether passage 1 actually supports the claim.
   - The evidence may exist somewhere in the context, yet **misattributions** (wrong citation numbers) and **statements that contradict the context** reach the user untouched.

If left unaddressed, you get these failures:

- **Accuracy:** In executive research reports or legal RAG, "falsehoods that look sourced" destroy trust. They are more dangerous than a wrong answer with no citations.
- **Cost:** Blindly raising top-k or running map over every document to answer global questions makes LLM call count explode in proportion to document count.
- **Undiagnosable errors:** When an answer is wrong, you have no way to separate whether retrieval failed or generation failed. You end up in an unproductive loop of endlessly tweaking prompts.

This chapter dissects how four repos each attack the problem at a different layer.

| Layer | Repo | Problem addressed |
|---|---|---|
| Index structure | GraphRAG | Global context |
| Ranking correction | RAGFlow | Drift and bias |
| Citation enforcement at generation | GPT Researcher | Evidence tracking |
| Post-hoc verification | DeepEval | Measuring hallucination and misattribution |

---

## 2. Open-Source Solutions Dissected

### Approach A. Microsoft GraphRAG — "Answer global questions with community-summary map-reduce, and drill down to source evidence with DRIFT"

GraphRAG does the following ahead of time, at indexing:

1. Splits documents into token chunks (size 1200, overlap 100).
2. Extracts entities, relationships, and claims with an LLM to build a graph.
3. Clusters the graph into hierarchical communities (max_cluster_size 10).
4. Generates a summary report for each community.

In other words, the "material for answering global questions" is built by **prepaying LLM cost at indexing time rather than at query time**.

#### A-1. Global Search: community-report map-reduce + dynamic community selection

- **Flow:** `global_search_streaming` → `read_indexer_reports(community_level, dynamic_community_selection)` → `get_global_search_engine(map/reduce/knowledge prompts)` → `GlobalCommunityContext.build_context` → `conversation_history.build_context` (user turns only) → (optional) `dynamic_community_selection.select(query)` → `build_community_context(shuffle_data=True, single_batch=False, max_context_tokens)` → per-batch map → reduce

- **Key implementation details:**
  - **Batch splitting:** Reports are shuffled with `shuffle_data=True`, then split into **multiple batches** (`single_batch=False`) of `max_context_tokens = 12_000`. Each batch gets a conversation-history prefix and is fed to the map stage.
  - **Output length caps:** Map output is capped at `map_max_length = 1000`, reduce output at `reduce_max_length = 2000`.
  - **Reproducibility:** The shuffle's `random_state = 86` is fixed by default.
  - **Dynamic selection:** With `dynamic_community_selection` on, the LLM rates the relevance of each community report.
    - Only reports at `dynamic_search_threshold = 1` or above are kept.
    - The number of rating repeats is `dynamic_search_num_repeats = 1`.
    - When no relevant community is found, the maximum hierarchy level to descend to is `dynamic_search_max_level = 2`.
    - Defaults are `dynamic_search_keep_parent = False` and `dynamic_search_use_summary = False`.
  - **Cost accounting:** The `llm_calls`, `prompt_tokens`, and `output_tokens` spent on selection are **added** to the search result's cost totals.

- **Implementation code:**
  - [community_context.py (L96-L147)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/global_search/community_context.py#L96-L147) — dynamic selection, cost accumulation, multi-batch context construction
  - [global_search_config.py (L47-L67)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/models/global_search_config.py#L47-L67) — dynamic selection config fields
  - [query.py (L127-L187)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/api/query.py#L127-L187) — report loading and engine construction

- **Pros / Cons / When to use:**
  - Pros: Handles "main themes / trends" questions, which vector top-k structurally cannot answer, using material that summarizes the whole corpus. Dynamic selection cuts map calls on irrelevant communities, reducing both cost and noise.
  - Cons: In static mode it **maps every report** at the chosen level, so LLM call count scales linearly with report count. Dynamic selection also adds its own rating LLM calls, which increases latency.
  - When to use: Global summary questions such as "What are the main issues across the whole dataset?"

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - `api/query.py` docstring: *"Enable dynamic community selection instead of using all community reports at a fixed level. Note that you can still provide community_level cap the maximum level to search."*
    - `global_search_config.py` field descriptions: threshold is *"Rating threshold to include a community report"*, max_level is *"maximum level of community hierarchy to consider if none of the processed communities are relevant"*.
    - No PR/Issue discussing the Global Search design itself is explicitly mentioned in the collected data.
  - 🧠 **AI Code Inference:**
    - Judging from the `max_level` and `keep_parent` combination, the structure **descends the community hierarchy top-down, rating relevance as it goes**. The apparent intent is to find the right granularity at lower cost than scanning an entire fixed level.
    - Adding selection cost into the result is a **instrumentation design** that makes the claim "dynamic selection is actually cheaper" verifiable. It appears aimed at fair cost comparison across search modes.

#### A-2. DRIFT Search: community primer → follow-up queries → repeated local search

- **Flow:** `DRIFTSearch.search` → (if `query_state.graph` is empty) `context_builder.build_context(query)` → query embedding via `PrimerQueryProcessor` → `convert_reports_to_df` → `check_query_doc_encodings` → vectorized cosine similarity → `nlargest(drift_k_followups)` → `primer.search(top_k_reports)` → `_process_primer_results` → `DriftAction.from_primer_response` → `while epochs < n_depth:` `rank_incomplete_actions` → top-k `_search_step` (`tqdm_asyncio.gather`) → `add_action` / `add_all_follow_ups`

- **Key implementation details:**
  - **Primer stage:**
    - Picks the top `drift_k_followups = 20` reports by cosine similarity between the report embedding (`full_content_embedding`) and the query embedding.
    - Fails immediately with `ValueError` if embeddings are missing.
    - `primer_folds = 5`, `primer_llm_max_tokens = 12_000`.
  - **Primer result handling:**
    - Merges `intermediate_answer`, collects `follow_up_queries`, and builds the root action from the average score.
    - Raises `RuntimeError` if the response lacks either field.
  - **Iteration loop:**
    - For `n_depth = 3` epochs, incomplete actions are sorted by score.
    - The top `drift_k_followups` are run as LocalSearch in parallel with `concurrency = 32`.
    - Up to 20 local-search LLM calls occur per epoch.
  - **DRIFT-specific LocalSearch settings:**
    - `text_unit_prop = 0.9` heavily weights raw text units.
    - `response_format_json_object=True` forces JSON responses.
    - `local_search_temperature = 0`, `reduce_temperature = 0`.
    - `local_search_max_data_tokens = 12_000`.

- **Implementation code:**
  - [drift_context.py (L168-L229)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/drift_context.py#L168-L229) — primer embedding, compatibility check, cosine top-k
  - [search.py (L111-L157)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L111-L157) — `_process_primer_results`
  - [search.py (L219-L263)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L219-L263) — n_depth iteration loop
  - [search.py (L71-L109)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L71-L109) — `init_local_search` (text_unit_prop 0.9, forced JSON)

- **Pros / Cons / When to use:**
  - Pros: A **genuinely hybrid exploration**: global summaries set the direction, and source evidence fills in details. State is kept in `QueryState`, so warm starts are possible.
  - Cons: In the worst case, one primer call plus 3 epochs × 20 LocalSearch runs makes cost and latency high. A single malformed JSON response aborts the loop. Cost accounting is ambiguous: for example, `llm_call_offset` is computed as `len(actions) - drift_k_followups`, so negative values can accumulate.
  - When to use: Compound queries where a single search can't gather enough evidence and the question must be decomposed into sub-questions.

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - PR #1285: *"This PR adds a dynamic, graph reasoning module for performing GraphRAG queries."*
    - PR #1285: *"The QueryState and DRIFTAction objects were built to accommodate experimenting with different forms of reasoning chains."*
    - `drift_context.py` comment: *"Vectorized cosine similarity computation"*.
  - 🧠 **AI Code Inference:**
    - Ranking follow-up queries by score and expanding only the top k is a **beam-search-style exploration**. It bounds cost explosion along two axes: `drift_k_followups` (width) and `n_depth` (depth).
    - Raising `text_unit_prop` to 0.9 in local search seems intended to **reduce hallucination with raw-text evidence**, since the community summaries were already consumed in the primer. It guards against the information distortion that comes from re-reading summaries of summaries.

---

### Approach B. RAGFlow — "Correct ranking only, using lexical evidence from the original question; for memory, run four independent arms and fuse with RRF (fail-open)"

RAGFlow's Go backend has two paths:

- **Fixed pipeline:** `ChatPipelineService.AsyncChat` processes query refinement → hybrid search → rerank → child-chunk enrichment → citation prompt → LLM, in that order.
- **Agent path:** An eino ADK-based ReAct agent repeatedly calls the `search_chunks`/`grep_chunks`/`list_chunks` tools. The default cap is 120 calls.

We focus on **evidence correction in the retrieval layer** and **4-arm memory fusion**.

#### B-1. Evidence Rank: lexical evidence affects only the "ordering score"; similarity and threshold are untouched

- **Flow:** `RetrievalRequest.EvidenceQuery` (the original question before expansion; skipped if empty) → `evidenceTerms` → `evidenceText` → `evidenceIndex` → `evidenceRank` → (optional) `diversifyDatasets`

- **Key implementation details:**
  - **Term extraction (`evidenceTerms`):**
    - A question consisting only of digits is **treated as an identifier and used as-is**.
    - Otherwise, Chinese and English stopwords are removed.
    - Fills in up to **8** analyzer tokens, then tops up with raw-form words to a **total of 10**.
  - **What to compare against, per engine (`evidenceText`):**
    - ES/OpenSearch compare against stored analyzer-token fields (`content_ltks`/`title_tks`).
    - Infinity falls back to the raw text.
  - **Matching rules (`evidenceIndex`):**
    - Space-delimited languages require **word-boundary matches**.
    - Han, kana, and Hangul also allow **matches inside continuous text**.
  - **Scoring (`evidenceRank`):**
    - On a hit: `score + evidenceBoost(0.5) + mean(64 / (64 + pos))`. The earlier a term appears, the larger the weight.
    - **+3** if the whole question matches verbatim, **+1** if the most specific `#` heading label is contained in the question.
    - **Candidates without lexical evidence are not discarded; they keep their original score.**
  - **Dataset diversity:** When `DiversifyDatasets` is on, the first hit per `kb_id` is promoted to the front.
  - **Rerank headroom:** The agent adapter defaults to `topN = 8` and falls back to `TopN*4` when `KNNTopK` is absent, giving rerank room for candidates.

- **Implementation code:**
  - [retrieval.go (L68-L101)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L68-L101) — `RetrievalRequest` (EvidenceQuery, VectorSimilarityWeight, RerankCandidatesCount, VectorOnly)
  - [retrieval.go (L122-L165)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L122-L165) — `evidenceTerms`
  - [retrieval.go (L207-L265)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L207-L265) — `evidenceBoost` / `evidenceRank`
  - [retrieval_nlp.go (L27-L58)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agent/tool/retrieval_nlp.go#L27-L58) — agent request → hybrid search request conversion

- **Pros / Cons / When to use:**
  - Pros: **Re-anchors semantic drift** caused by query expansion or translation to the original question's vocabulary. Because the reported similarity and threshold don't change, existing filter behavior and UI scores don't regress. It also absorbs differences in how engines store tokens (stemmed vs. raw).
  - Cons: It's a lexical heuristic, so synonym or paraphrase evidence gets no boost. The stopword lists are hardcoded for Chinese and English and don't carry over to other languages. Korean still matches thanks to the CJK inner-match rule, but stopword removal isn't applied to it.
  - When to use: Knowledge bases such as internal policies or manuals, where the proper nouns and identifiers in the question appear verbatim in the answer chunk.

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - `retrieval.go` comments: *"evidenceBoost is applied only to the ordering score, never to the reported similarity or its threshold."*
    - *"Candidates with no lexical support keep their original score instead of being discarded."*, *"never let the majority gate remove a semantically relevant vector hit."*
    - `retrieval_nlp.go` comment: *"fallback KNNTopK=TopN\*4 so rerank has headroom"*
    - PR #23663 (Section 3 below): when introducing the figure-description child chunk, *"retaining its earliest valid evidence position"*. This explicitly treats evidence position as a signal that must be preserved.
  - 🧠 **AI Code Inference:**
    - A conservative design that uses evidence checking **only as a tie-breaker, not a filter**. It avoids regressions in threshold semantics, and it also avoids the recall loss that an aggressive "discard if lexically mismatched" rule would inflict on semantic hits.
    - The branch that preserves numeric questions as identifiers is presumably there to stop employee IDs or clause numbers from being corrupted by stemming and stopword handling.

#### B-2. Memory recall: four independent arms (semantic / bm25 / graph / temporal) → Go-side RRF (fail-open)

- **Flow:** `memoryArmSelection(params["arms"])` → `ValidateMemoryArms` (unknown arm name returns 400) → temporal gating → per-arm `searchMemoryArm` → failed arms go to `noteArmError` → RRF fusion → `orderSupersededLast` → pool truncation by `memoryFusionDepth` → reranker

- **Key implementation details:**
  - **Per-arm configuration:**

    | arm | Query | Weight / settings |
    |---|---|---|
    | semantic | `memoryMessageDenseExpr` | Weight 1 |
    | bm25 | `memoryMessageTextExpr` | Weight 0.5, `keywords_similarity_weight` default 0.7 |
    | graph | `memoryGraphArm` | Weight 1, starting entities `memoryGraphEntityLimit = 5` |
    | temporal | time-window query | `memoryTemporalArmWeight = 0.8` |

  - **Temporal gating:** Disabled unless explicitly requested or the question has a time window (`memoryQuestionWindow`). It gets a **vote** only when a time window exists.
  - **Candidate count:** `memoryArmCandidateCap = 120` (per arm, 480 candidates total), `similarity_threshold` default 0.2.
  - **Partial-failure handling:** A failed arm only logs a warning, bumps the attempted/succeeded counters, and execution continues.
  - **Invalidated facts:** `orderSupersededLast` sends rows with `invalid_at` (already invalidated) **to the back via a stable partition**.

- **Implementation code:**
  - [memory_retrieval.go (L17-L55)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L17-L55) — 4-arm design comment and constants
  - [memory_retrieval.go (L175-L194)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L175-L194) — `orderSupersededLast`
  - [memory_retrieval.go (L242-L317)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L242-L317) — `searchFactsWithArms` (gating, arm search, fail-open)

- **Pros / Cons / When to use:**
  - Pros: Adds graph and time-axis recall without requiring new engine features. The `arms` parameter enables per-arm ablation. Responses survive partial failures.
  - Cons: Engine queries grow with the number of arms, increasing latency and load. The code comments themselves admit that the graph arm's entity matching is lexical and therefore noisy.
  - When to use: Long-running multi-session conversation memory where facts must be recalled by person, entity, or time period.

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - Header comment: *"One hybrid query ... misses what a long conversation needs: a subject reached through the entity network, and a period reached through the time window."*
    - Cap comment: *"at 40 a single session's newest rows filled the whole arm ... (measured on BEAM: 49 of 60 retrieved rows came from the last session)"*
    - Temporal comment: *"Measured on BEAM, 42.9% of the rows it contributed carried the newest date"* → it gets a vote only when a time window exists.
    - *"one unavailable arm costs its own recall only, while every arm failing means the query could not run."*
    - No PR/Issue about this mechanism itself is explicitly mentioned in the collected data.
  - 🧠 **AI Code Inference:**
    - Choosing **Go-side RRF** over in-engine fusion seems aimed at guaranteeing identical behavior across engines such as ES and Infinity, and at making each arm's contribution observable.
    - Raising the cap from 40 to 120 is a **constant tuned from measurement (BEAM)**. That also means it needs re-measuring on other data distributions.

---

### Approach C. GPT Researcher — "Track each learning with its source URL, mandate citations via the prompt, and compress context conditionally"

#### C-1. Deep Research: learning–citation mapping + follow-up question re-search

- **Flow:** `generate_search_queries` (strategic LLM, temperature 0.4, `{query, researchGoal}` JSON) → `parse_search_queries_response` (json_repair; on failure, regex fallback on `Query:`/`Goal:`) → search and scrape → `parse_research_results_response` (learnings + citations dict + followUpQuestions; if no citations, split URLs out of the body with `URL_PATTERN`) → next depth from followUpQuestions → `ResearchProgress` tracking → `trim_context_to_word_limit` → write the report with the citation-mandatory prompt

- **Key implementation details:**
  - **Exploration scale:** `deep_research_breadth` defaults to 4, `deep_research_depth` to 2, `deep_research_concurrency` to 2. Concurrency below 1 raises `ValueError`.
  - **Input normalization:** Whitespace-only values are **normalized before validation** and rejected. This prevents the bug where an empty string passes validation and is then truncated.
  - **Context trimming:** `MAX_CONTEXT_WORDS = 25000`. `trim_context_to_word_limit` **accumulates in reverse** so the newest items are preserved.
  - **Citation rules:** `generate_report_prompt` requires a source for every substantive claim, figure, and quote, and **forbids citing sources not present in the provided information**.

- **Implementation code:**
  - [deep_research.py (L86-L131)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L86-L131) — `parse_search_queries_response`
  - [deep_research.py (L165-L227)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L165-L227) — `parse_research_results_response`
  - [deep_research.py (L235-L253)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L235-L253) — `trim_context_to_word_limit`
  - [deep_research.py (L255-L281)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L255-L281) — `ResearchProgress` / `__init__`
  - [prompts.py (L306-L312)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/prompts.py#L306-L312) — citation-mandatory rules

- **Pros / Cons / When to use:**
  - Pros: URLs are mapped per learning, so evidence in the final report can be traced back. Dual parsing (JSON + regex) is robust to variation in LLM output format.
  - Cons: It does not verify **citation authenticity** (whether the URL content actually supports the claim). Word-count-based trimming drops older items regardless of relevance. Cost grows multiplicatively with breadth × depth.
  - When to use: Exploratory deep research that needs a multi-step chain of questions.

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - `deep_research.py` L17 comment: the max context is set to 25k words to leave a safety margin.
    - L101-102 comment: values are normalized before validation so whitespace-only input isn't truncated into an empty string after passing.
    - `prompts.py` L310: requires a source citation on every substantive claim, figure, and quote, and forbids citing sources not in the provided information.
    - No PR/Issue is explicitly mentioned in the collected data.
  - 🧠 **AI Code Inference:**
    - A lightweight approach that tackles hallucination without a separate verifier, using **"structured extraction + prompt citation rules."** The weight falls on prevention at generation time.
    - The concurrency default of 2 looks like a conservative setting made with API rate limits and cost in mind.

#### C-2. Context compression: embedding filter ↔ BM25, skip compression for small document sets

- **Flow:**
  - **Embedding path:** `async_get_context` computes `total_chars`. If it's under 8000 and the document count is at most `max_results`, the fast path returns the raw text. If there are only empty pages, it returns an empty result. Otherwise it wraps `RecursiveCharacterTextSplitter` + `EmbeddingsFilter` in a `DocumentCompressorPipeline`, records `estimate_embedding_cost`, and runs under `_invoke_with_timeout` (120 seconds).
  - **Lexical path:** `tokenize` (stopword removal, light stemming, CJK bigrams) → `bm25_scores(k1=1.5, b=0.75)` → relative-threshold filter → if all scores are 0, fall back to the leading chunk of each page.
  - **Writing stage:** `rank_written_sections` (relative_threshold 0.5) finds already-written sections that are relevant, to avoid duplicate content.

- **Key implementation details:**
  - `COMPRESSION_THRESHOLD = 8000`, `SIMILARITY_THRESHOLD = 0.35` (overridable via env)
  - `chunk_size=1000`, `chunk_overlap=100`
  - `DEFAULT_EMBEDDING_TIMEOUT = 120.0`
  - `_MAX_CONTENT_CHARS = 50000` — prevents exceeding the per-request token limit of the embedding API.

- **Implementation code:**
  - [compression.py (L192-L240)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L192-L240) — fast path, cost recording, timeout-wrapped compression
  - [compression.py (L36-L74)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L36-L74) — `embedding_timeout` / `_invoke_with_timeout`
  - [lexical.py (L59-L125)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L59-L125) — `tokenize` / `bm25_scores` / `select`
  - [lexical.py (L131-L154)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L131-L154) — `rank_written_sections`
  - [retriever.py (L9-L18)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/retriever.py#L9-L18) — `_MAX_CONTENT_CHARS`

- **Pros / Cons / When to use:**
  - Pros: Skips embedding calls entirely for small document sets. The BM25 path works with no API, model, or credentials, and supports Chinese, Japanese, and Korean documents.
  - Cons: Embedding and BM25 are **mutually exclusive**, so this isn't true hybrid ranking like RAGFlow's. Even after a timeout, the background thread keeps running and may keep incurring cost. The fixed 0.35 threshold has a different distribution for each embedding model, causing under- or over-filtering.
  - When to use: When you scrape many web pages and must fit only the essentials into a limited context window.

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - `compression.py` docstring: for small document sets, skip the expensive compression pipeline and use the documents as-is.
    - `retriever.py` comment: large documents such as scraped PDFs can exceed an embedding API's token limit (e.g., OpenAI's 300000 tokens per request), so content is capped at 50000 characters by default.
    - `lexical.py` docstring: a dependency-free filter that runs locally in milliseconds, with no API, model, or embeddings.
    - `lexical.py` L93-95: `relative_threshold` exists so that a page with only one relevant paragraph doesn't pull in miscellaneous content just to fill the budget.
  - 🧠 **AI Code Inference:**
    - A design that treats the compression stage as a **cost-optimization point** and calls embeddings "only when needed."
    - `relative_threshold` is a **ratio against the page's top score** rather than an absolute score, so it reduces noise chunks leaking into the context from pages with thin evidence, indirectly suppressing hallucination.

---

### Approach D. DeepEval — "Measure hallucination and misattribution after the fact, with claim-level decomposition and numbered-citation cross-checking"

DeepEval doesn't improve retrieval. Instead, it serves as the verification layer that **measures whether the answers produced by A–C are actually grounded in evidence**. Each metric follows this flow:

1. `prepare_measure` validates the required parameters.
2. The scoring path is chosen according to `eval_mode` (LLM / HYBRID / SYSTEM_ONE, etc.).
3. Pass/fail is decided by `threshold` and `strict_mode`.

#### D-1. FaithfulnessMetric: decompose into truths/claims, then judge contradictions per claim

- **Flow:** `prepare_measure` (INPUT / ACTUAL_OUTPUT / RETRIEVAL_CONTEXT) → return immediately if `a_run_system_one_eval` handles it → `retrieval_context_to_strings` → `asyncio.gather(_a_generate_truths, _a_generate_claims)` → `_a_generate_verdicts` → `_calculate_score` → `_a_generate_reason` → `success = score >= threshold`

- **Key implementation details:**
  - **Two concurrent extractions:**
    - From `retrieval_context`, it extracts **truths** (the list of facts the evidence asserts).
    - From `actual_output`, it extracts **claims** (the list of facts the answer asserts).
    - The two extractions are independent, so they run in parallel via `asyncio.gather`, and latency converges to the longer of the two calls.
  - **Per-claim verdicts:** Each claim gets a verdict (`yes` / `no` / `idk`) from comparison against the truths. **`no` means "contradicts the context"**, and `idk` means "cannot be confirmed from the context."
  - **Score calculation:** The score is the proportion of verdicts that are not `no`. By default, `idk` **counts as a pass**. To penalize ambiguous claims, you must turn on the `penalize_ambiguous_claims` option.
  - **strict_mode:** When on, it effectively behaves as threshold 1, so a single contradiction fails the test.
  - **Reason generation:** Produces a human-readable explanation based on the score and contradiction verdicts. This explanation is the starting point for root-causing a bad answer.

- **Implementation code:**
  - The collected data contains no commit-pinned permalinks for DeepEval, so we reference function names instead of links. The referenced targets are `FaithfulnessMetric`'s `_a_generate_truths`, `_a_generate_claims`, `_a_generate_verdicts`, and `_calculate_score`.

- **Pros / Cons / When to use:**
  - Pros: Rather than grading the whole answer right/wrong at once, it **decomposes by claim**, so you can pinpoint which sentence is hallucinated. It's independent of the retrieval layer, so it attaches to any of the A–C pipelines.
  - Cons: The criterion is **contradiction**, not "support." A claim that invents content absent from the context is classified as `idk` and passes under default settings. Sample-bias hallucination ("the overall trend is X") isn't caught as long as no individual fact is contradicted. The judge makes at least 3 LLM calls, which is expensive for an online gate.
  - When to use: Offline regression evaluation, before/after comparisons of prompt or retrieval config changes, and sampling-based production monitoring.

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - No PR/Issue discussing the Faithfulness metric's judging criteria or its `idk` handling policy is explicitly mentioned in the collected data.
  - 🧠 **AI Code Inference:**
    - Extracting truths and claims **separately and then cross-checking** them seems designed to reduce the attention dilution that a judge LLM suffers when comparing "the whole long context vs. the whole long answer" in one shot.
    - Defaulting `idk` to pass is presumably a **false-positive suppression** choice, so that common-sense statements and connective sentences typically found in answers aren't branded as hallucination. Conversely, in domains like legal or medical, where "unsupported claim = risk," this default must be flipped.

#### D-2. Numbered-citation cross-check and separating retrieval from generation responsibility

- **Flow:** Parse `[n]` markers from the answer → cross-check each claim against `retrieval_context[n-1]` → (on mismatch) re-check whether another passage supports it → classify as misattribution / unsupported → measure retrieval quality separately with Contextual-family metrics

- **Key implementation details:**
  - **Misattribution judgment:** If a claim is not supported by the **cited passage** but is supported by a **different passage**, it is classified as a misattribution: "evidence exists, but the number is wrong." If no passage supports it, it's an unsupported claim. The two must be distinguished because the remedy differs (misattribution → citation prompt/post-processing; unsupported → retrieval or generation suppression).
  - **Retrieval/generation separation:** DeepEval's Contextual-family metrics (Precision / Recall / Relevancy) score the quality of `retrieval_context` itself.
    - If Contextual Recall is low, **retrieval failed to fetch the evidence**.
    - If Contextual Recall is high but Faithfulness is low, **generation ignored the evidence**.
    - This 2×2 split precisely solves the "undiagnosable" problem from Section 1.

- **Implementation code:**
  - For the same reason as D-1, no new permalinks are added.

- **Pros / Cons / When to use:**
  - Pros: The only layer that can quantify "falsehoods that look sourced." It post-verifies whether the citation rules GPT Researcher (C-1) enforces via prompt are actually followed.
  - Cons: Passage numbering must be in **exactly the same order** in the generation prompt and the evaluation input. If rerank or child-chunk enrichment reorders passages, the entire judgment becomes meaningless.
  - When to use: Any product where citations are shown to users (research reports, legal and policy QA).

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - No PR/Issue or comments about the citation cross-check judging logic are explicitly mentioned in the collected data.
  - 🧠 **AI Code Inference:**
    - DeepEval's metric design favors **a combination of scores decomposed by cause** over a single aggregate score. This reads as a signal to use evaluation as a **debugging tool**, not a pass/fail gate.

---

## 3. Tracing Issue and PR Decision-Making

The decision records of all four repos share a common pattern: **decisions that start from measurement, not intuition.** However, in some cases the rationale is recorded in a PR and in others only in code comments, so we trace the sources separately.

### 3-1. GraphRAG: filling the gap between Global and Local with DRIFT (PR #1285)

- **Problem recognition:** Global Search is strong on global themes but weak on source evidence; Local Search is strong on source evidence but has a narrow field of view. Compound queries need both.
- **Decision:** Use community reports as a **primer** to set direction, then introduce an iterative structure that descends to source text via Local Search for each follow-up query.
- 📌 **Developer Evidence:**
  - PR #1285: *"This PR adds a dynamic, graph reasoning module for performing GraphRAG queries."*
  - PR #1285: *"The QueryState and DRIFTAction objects were built to accommodate experimenting with different forms of reasoning chains."*
- 🧠 **AI Code Inference:**
  - The word "experimenting" and the separation of `QueryState` mean DRIFT was designed as **an experimentation platform, not a finished algorithm**. That's why exploration axes like `n_depth` and `drift_k_followups` are all exposed as settings.
  - The ambiguity in the `llm_call_offset` calculation noted in Section 2 also looks like a remnant of an early design that prioritized experimenting with exploration structure over instrumentation.

### 3-2. RAGFlow: BEAM measurements determine constants and gating

- **Problem recognition 1 — latest-session bias:** With a per-arm candidate cap of 40, rows from the last session filled the entire arm.
  - 📌 **Developer Evidence:** *"at 40 a single session's newest rows filled the whole arm ... (measured on BEAM: 49 of 60 retrieved rows came from the last session)"*
  - **Decision:** Raise `memoryArmCandidateCap` to 120.
- **Problem recognition 2 — temporal arm's newest-date bias:** 42.9% of the rows the temporal arm contributed carried the newest date.
  - 📌 **Developer Evidence:** *"Measured on BEAM, 42.9% of the rows it contributed carried the newest date"*
  - **Decision:** Grant the temporal arm a vote only when the question contains a time window (gating).
- **Problem recognition 3 — regression where lexical evidence kills semantic hits:**
  - 📌 **Developer Evidence:** *"evidenceBoost is applied only to the ordering score, never to the reported similarity or its threshold."*, *"never let the majority gate remove a semantically relevant vector hit."*
  - **Decision:** The evidence score feeds only the ordering score, not a filter.
- **Problem recognition 4 — loss of evidence position during child-chunk enrichment (PR #23663):**
  - 📌 **Developer Evidence:** When introducing the figure-description child chunk, *"retaining its earliest valid evidence position"*.
  - 🧠 **AI Code Inference:** `evidenceRank` uses **appearance position** in its score via `64 / (64 + pos)`, so if position information is lost when chunks are merged or enriched, ordering silently breaks. PR #23663 was a decision made with awareness of this coupling, explicitly preserving the position.

### 3-3. GPT Researcher: defensive constants derived backward from production failures

- 📌 **Developer Evidence:**
  - `retriever.py` comment: large documents such as scraped PDFs can exceed the embedding API token limit (e.g., 300000 tokens per request), so content is capped at 50000 characters.
  - `deep_research.py` L101-102 comment: values are normalized before validation to prevent whitespace-only input from passing validation and then being truncated to an empty string.
  - No PR/Issue numbers tied to these decisions are explicitly mentioned in the collected data.
- 🧠 **AI Code Inference:** Both constants are defensive code derived backward from "inputs that actually blew up." Notably, the investment went less into hallucination-prevention logic than into **preventing the pipeline from silently proceeding with an empty context midway**. An answer generated from an empty context is hallucination in its purest form.

### 3-4. Decision flow summary

```mermaid
flowchart LR
    P1["Global question failure<br/>(sample bias)"] --> D1["GraphRAG<br/>community-summary map-reduce"]
    D1 --> G1["Insufficient source evidence"]
    G1 --> D2["PR #1285<br/>DRIFT: primer + Local iteration"]

    P2["Retrieval drift<br/>(proper nouns lost)"] --> D3["RAGFlow<br/>EvidenceQuery ranking correction"]
    D3 --> G2["Risk of losing semantic hits"]
    G2 --> D4["Boost affects ordering only<br/>threshold unchanged"]
    D4 --> D5["PR #23663<br/>preserve evidence position"]

    P3["Memory recency bias"] --> M1["BEAM measurement<br/>49/60, 42.9%"]
    M1 --> D6["cap 40→120<br/>temporal gating"]

    P4["No evidence verification"] --> D7["GPT Researcher<br/>citation-mandatory prompt"]
    D7 --> G3["Citation authenticity unverified"]
    G3 --> D8["DeepEval<br/>claim decomposition + citation cross-check"]
```

---

## 4. Technical Comparison and Selection Criteria

| Criterion | GraphRAG Global | GraphRAG DRIFT | RAGFlow Evidence Rank + 4-arm RRF | GPT Researcher | DeepEval |
|---|---|---|---|---|---|
| Layer of operation | Index structure + query | Index structure + iterative query | Ranking correction | Citation enforcement at generation + compression | Post-hoc verification |
| Global question handling | Strong (map-reduce over all communities) | Strong (primer) + detailed evidence | Weak (top-k based) | Medium (breadth × depth exploration) | N/A (measurement only) |
| Retrieval drift handling | N/A | Partial, via follow-up queries | Strong (re-ranks using original-question vocabulary) | Weak | Detected via Contextual metrics |
| Evidence tracking unit | Community report | Report + text unit | Chunk + evidence position | learning ↔ URL | claim ↔ passage |
| Indexing cost | Very high (entity extraction and summarization LLM) | Very high (same index) | Low (reuses existing index) | None (live web search) | None |
| LLM calls per query | Report batch count + reduce (plus rating calls with dynamic selection) | primer + up to 3 × 20 Local | 0 (excluding rerank model) | Proportional to breadth × depth | About 3 per metric |
| Typical failure mode | Information distortion in summarization, cost explosion | Loop aborts on JSON parse failure | Synonym evidence not boosted; no stopword support beyond Chinese/English | Citation authenticity unverified; old learnings lost | `idk` passes; judge LLM bias |
| Reproducibility mechanism | `random_state = 86` | temperature 0 | Deterministic ordering | Low (temperature 0.4) | Judge model and prompt must be pinned |
| Observability | Aggregated selection-cost instrumentation | Ambiguous cost accounting | Per-arm attempted/succeeded, `arms` ablation | Embedding cost estimate recorded | Per-claim verdict + reason |
| Partial-failure handling | N/A | Aborts with exception | Fail-open (per arm) | 120-second timeout (background thread lingers) | N/A |

### If-Then architecture selection guide

- **If** 30% or more of your questions are "overall trend / main themes / risk summary" type and the corpus doesn't change often
  **Then** build a GraphRAG index and make Global Search (dynamic selection ON) the default path. First work out whether indexing cost amortizes over query volume.

- **If** the question is global but the answer also requires **source quotations** (e.g., audit reports)
  **Then** use DRIFT, starting with `n_depth` and `drift_k_followups` reduced, and add a wrapper that falls back to a single Local Search run on JSON failure.

- **If** you use query rewriting (translation, expansion, HyDE) and questions often contain identifiers such as clause numbers, employee IDs, or service names
  **Then** adopt RAGFlow-style Evidence Rank, but apply it to the **ordering score only**. The moment you touch the threshold, existing filter behavior and dashboard metrics regress.

- **If** entity or time-period questions like "When did that person say what?" fail in long-running conversation memory
  **Then** switch to independent per-arm search + RRF, and start by measuring per-arm ablation with the `arms` parameter. Re-measure constants like the cap on your own data.

- **If** your source is the live web and you can't build an index in advance
  **Then** use GPT Researcher-style learning–URL mapping + a citation-mandatory prompt, and always sample-verify citation authenticity with the DeepEval layer.

- **If** an answer is wrong and you don't know whether retrieval or generation is at fault
  **Then** before any retrieval improvement, attach DeepEval's Contextual Recall × Faithfulness 2×2 diagnosis. Fixing without measuring is the "unproductive loop" from Section 1.

- **If** you're in a domain like legal or medical, where an "unsupported claim" is effectively an incident
  **Then** turn on `penalize_ambiguous_claims` and gate with strict_mode. The default `idk`-passes policy is not acceptable in this domain.

---

## 5. Applying This to Your Project (Experiment Design)

### 5-1. Real-world domain scenario

**An internal SRE knowledge assistant.** The corpus is:

- About 1,200 outage postmortems spanning 3 years
- About 400 per-service runbooks
- On-call Slack summary threads

Questions fall into three types.

| Type | Example | Expected share |
|---|---|---|
| Local | "What's the rollback procedure for the payment-gateway 502 outage?" | 55% |
| Identifier | "What's the root cause of INC-2024-0817?" | 25% |
| Global | "What are the top 5 recurring root-cause themes in the past year?" | 20% |

The current system is a BM25 + vector hybrid top-8 with a citation prompt attached. On-call engineers report two issues:

- Identifier questions get answers mixed with content from **similar but different outages**.
- Global questions get **conclusions drawn from only the few most recent incidents**.

### 5-2. Experiment groups

| Group | Configuration | What it validates |
|---|---|---|
| **A (Baseline)** | Hybrid top-8 + citation-mandatory prompt (GPT Researcher C-1 level) | Current performance baseline |
| **B (Retrieval correction)** | A + Evidence Rank based on the original question before query rewriting (ordering score only), rerank candidates `TopN*4` | Reduced drift and identifier confusion |
| **C (Graph)** | GraphRAG index + Global Search (dynamic selection ON) / Local Search for local questions | Eliminating sample bias in global questions |
| **D (Hybrid)** | Question-type router → B for local and identifier, C for global (DRIFT if needed) + DeepEval citation cross-check gate (regenerate once on misattribution) | Accuracy–cost balance point |

### 5-3. Evaluation set composition

- 300 questions balanced by type (local 120 / identifier 90 / global 90).
- The ground truth for global questions is a **theme list** agreed upon by two SRE leads after reviewing all the postmortems.
- Use a **judge model from a different family** than the generation model, and pin the judge prompt and version.
- Fix GraphRAG's shuffle seed (`random_state`) and the generation temperature to reduce variation between experiments. Run each group 3 times and report mean and variance.

### 5-4. Metrics

| Category | Metric | How to measure |
|---|---|---|
| Retrieval | Recall@8, MRR (local, identifier) | Against ground-truth chunk labels |
| Retrieval | Contextual Recall | DeepEval |
| Global coverage | Theme Recall / Precision | Answer themes vs. the agreed theme list |
| Groundedness | Faithfulness (both `penalize_ambiguous_claims` ON and OFF) | DeepEval |
| Citation | Misattribution rate, unsupported-claim rate | Citation cross-check as in D-2 |
| Cost | LLM calls and tokens per query, one-time indexing cost | GraphRAG cost aggregation + gateway logs |
| Latency | p50 / p95 response time | APM |

### 5-5. Hypotheses

- **H1 (B vs A):** MRR on identifier questions rises significantly, and Recall@8 on local questions **does not drop**. Since only the ordering score changes, there should be no threshold-based regression. If it does drop, that signals evidence-term extraction is mis-segmenting Korean service names.
- **H2 (C vs A):** Theme Recall on global questions improves substantially, while LLM calls per query grow several-fold or more. Dynamic selection ON should reduce call count versus OFF with only a small loss in theme Recall.
- **H3 (D vs B, C):** D approaches the best performance of B and C on every type while spending graph cost only on global questions, so **average cost is much lower than C**. Router misclassification rate is the key variable for this hypothesis, so measure it separately.
- **H4 (Citation gate):** Regenerating once on misattribution lowers the misattribution rate but increases p95 latency. If misattribution persists after regeneration, the cause is likely not generation but a **passage-numbering order mismatch** (reordering after rerank).
- **H5 (Faithfulness policy):** If Faithfulness that looks high with `penalize_ambiguous_claims` OFF drops sharply with it ON, the system's main hallucination form isn't "contradiction" but **"unsupported additions."**

---

## 6. Preconditions and Remaining Limitations

### 6-1. Edge cases

- **Incremental corpus updates:** If postmortems are added weekly, GraphRAG's community structure and reports go stale. A new kind of **temporal-bias hallucination** appears: global questions get answered with "the overall trend, minus recent incidents." Reindexing cadence and cost must be part of the operations plan.
- **Distortion from summaries of summaries:** Global Search runs map-reduce again over community reports (which are already LLM summaries). That's content two steps removed from the source, so when evaluating Faithfulness, the meaning of the score changes completely depending on whether `retrieval_context` is the reports or the source text.
- **Korean lexical handling:** RAGFlow Evidence Rank supports CJK inner matching, but its stopword lists are hardcoded for Chinese and English. High-frequency Korean words like "관련" (related), "문제" (problem), and "방법" (method) can enter as evidence terms and dilute the boost.
- **Judge model bias:** If the judge LLM is from the same family as the generation LLM, they err in the same direction. For global-theme questions in particular, the judge also tends to let "plausible generalizations" pass.
- **Invalidated facts:** RAGFlow only pushes rows with `invalid_at` to the back; it doesn't remove them. With few candidates, invalidated facts go straight into the context, so the generation prompt must expose the invalidation marker.

### 6-2. Production checklist

1. **[ ] Is a retrieval-vs-generation diagnosis on your dashboard?** Unless you record Contextual Recall and Faithfulness together, you can't separate the cause of wrong answers.
2. **[ ] Does the evidence correction leave the threshold alone?** Regression-test that the filter pass count and reported similarity distribution are identical before and after introducing boost or rerank.
3. **[ ] Does passage numbering match between generation and evaluation?** Confirm that the **final order** after rerank, child-chunk enrichment, and dedup is passed identically to the generation prompt and the evaluation input.
4. **[ ] Do expensive paths have caps and fallbacks?** Put caps on DRIFT's `n_depth` and `drift_k_followups`, Deep Research's breadth and depth, and the embedding timeout, and add fallbacks that drop to a simple path on JSON failure or timeout.
5. **[ ] Have you re-measured tuned constants on your own data?** Values like `memoryArmCandidateCap = 120` and `SIMILARITY_THRESHOLD = 0.35` were measured on each repo's own data. Don't copy them as-is; re-derive them with your own evaluation set.

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "GraphRAG's indexing cost is huge. Why not just raise top-k to 50?"

**Model line of thinking:**
- First, distinguish the **nature of the problem**. Raising top-k fixes the recall problem for local questions, where "the answer chunk falls outside the ranking." The problem with global questions, however, isn't ranking but **sample bias**. Even if you fetch 50, the top 50 by similarity are still clustered in similar groups of cases and don't represent the whole corpus.
- GraphRAG uses community clustering to create **summary units that cover the entire corpus**, and the map stage sweeps all of those units (or a dynamically selected subset). In other words, it solves "how evenly," not "how many."
- Close with the trade-off. Indexing cost must be amortized over the share of global questions and the corpus change frequency. If global questions are rare or the corpus changes daily, a lightweight alternative that clusters documents at query time and maps only the cluster representatives may be more reasonable.

### Q2. "Why does RAGFlow use original-question lexical evidence only for the ordering score, not as a filter? Wouldn't discarding chunks without evidence be better for preventing hallucination?"

**Model line of thinking:**
- As a filter, it becomes a trade that **sacrifices recall to buy precision**. An answer chunk written with a paraphrase or synonyms has no lexical evidence and gets discarded. The code comment *"never let the majority gate remove a semantically relevant vector hit."* points at exactly this risk.
- There's also an operational regression. If the threshold's meaning changes, existing filter behavior, UI scores, and monitoring metrics all shift. Applying it only to the ordering score **isolates the change scope to ordering alone**, which makes rollback and A/B testing easy.
- Hallucination prevention shouldn't end at a single retrieval layer; it should be **defense in depth**: the generation prompt (citation mandate) and post-hoc verification (Faithfulness). Limiting the retrieval layer to "putting the right evidence first" gives a clean separation of responsibilities.

### Q3. "Faithfulness is 0.95, but users say the answer is made up. How do you explain it and respond?"

**Model line of thinking:**
- First, question the metric's **judging criterion**. Faithfulness checks whether a claim **contradicts** the context. Content not in the context is classified as `idk` and passes under default settings. So "additions that don't contradict but have no support" get a high score.
- The response has three steps:
  1. Turn on `penalize_ambiguous_claims` and re-score, then use the score difference to measure how much of the hallucination is unsupported additions.
  2. Use the citation cross-check to classify misattribution versus unsupported. Misattribution is a numbering-order problem; unsupported is a generation-suppression problem.
  3. Sample-bias hallucination ("overall, X is common") can be wrong even when no individual claim is contradicted, so evaluate global questions separately with **set-level metrics** such as theme Recall.
- Mention the trade-off too. Strict mode increases false positives and fails even normal connective sentences, so set the policy according to the domain's risk level.

### Q4. "In memory recall, why fuse the four arms with RRF instead of a weighted sum of scores, and isn't fail-open risky?"

**Model line of thinking:**
- **Score-scale problem:** Cosine similarity, BM25 scores, graph-hop-based scores, and time-window scores all have different distributions and ranges. A weighted sum needs per-arm normalization, and that normalization must be re-tuned whenever the data distribution changes. RRF uses **only ranks**, so it's robust to scale differences and behaves the same even if the engine (ES/Infinity) changes. The cost is that it discards information such as "the top result scored overwhelmingly higher."
- **Weights still exist:** RAGFlow still sets per-arm weights, such as bm25 0.5 and temporal 0.8, and gives temporal a vote only when a time window exists. The bias found in measurement (BEAM 42.9%) is corrected within rank fusion.
- **The risk of fail-open:** The upside is the availability expressed by *"one unavailable arm costs its own recall only"*. The risk is **silent quality degradation**. Even if the graph arm has been failing for days, responses still come back, so nobody notices. So the answer is that fail-open must **always be paired with observability**: wire per-arm attempted/succeeded counts to alerts, and when the number of successful arms falls below a threshold, attach a "reduced recall scope" signal to the response.
