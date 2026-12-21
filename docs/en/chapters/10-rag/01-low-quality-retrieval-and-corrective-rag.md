---
chapter: "10"
chapter_title: "RAG"
problem_id: "10-01"
title: "How to Correct and Re-Retrieve When Initial Retrieval Results Are Inaccurate or Insufficient"
repos: [ragflow, gpt-researcher, graphrag, lightrag]
tags: [hybrid-search, evidence-rerank, iterative-retrieval, query-decomposition, RRF, retrieval-diagnostics]
---

# Chapter 10. RAG — Problem 01. How to Correct and Re-Retrieve When Initial Retrieval Results Are Inaccurate or Insufficient

> **Core question:** How do you respond when retrieval results are inaccurate?

## 1. Problem Statement

Plain top-K vector search often fails under four conditions.

| Failure condition | Concrete example | Result |
|---|---|---|
| **Identifier / technical-term queries** | "Clause 3.2.1", "Employee ID 20231145", "ERR_CONN_RESET" | Embeddings compress meaning only, so chunks on a similar topic rank above the chunk that contains the exact string. |
| **Compound queries** | "The config B team changed during the A service outage, and whether it recurred afterward" | One question hides several sub-questions, so a single query vector cannot be close to every evidence document at once. |
| **Semantic drift after query expansion or translation** | The system rewrites or translates the question | The expanded query dilutes the key proper nouns of the original question. |
| **"Found but never read"** | The answer chunk is retrieved, but a fixed-length snippet is cut off right before the answer sentence | The model answers without evidence or hallucinates. A RAGFlow code comment records this as *"the document surfaced as a snippet, but the paragraph carrying the answer was never read"*. |

Left unaddressed, these failures lead to the following problems.

- **Lower accuracy:** Unsupported answers ship with plausible-looking citations, and users come to trust wrong answers.
- **Cost blowup:** If the only remedies are "bigger K" and "longer context", token cost grows linearly while accuracy does not improve.
- **Wasted agent loops:** A re-search loop with no termination condition or cap repeats the same query. If the cap is too low, the loop ends with insufficient evidence.
- **Undebuggable failures:** You can't tell whether the answer disappeared at the retrieval, rerank, or token-truncation stage, so tuning comes down to guesswork.

The four open-source projects compared in this chapter attack the problem at different layers.

- **RAGFlow:** Corrects ranking within a single retrieval pass (evidence rerank, multi-arm RRF, snippet shaping).
- **GPT Researcher:** Has an LLM generate follow-up questions and runs a re-search loop.
- **GraphRAG:** Starts from a graph community primer and expands follow-up queries beam-style.
- **LightRAG:** Adds stage-by-stage diagnostics to dual-keyword graph/vector hybrid retrieval.

---

## 2. How Each Open-Source Project Solves It

### Approach A. RAGFlow — "Correct only the ranking using the original question's lexical evidence, and expose found evidence without truncating it"

RAGFlow layers three mechanisms. The shared principle is: **correct, but never break the existing score semantics or recall.**

#### A-1. Evidence Rank: boost only the ordering score using the pre-expansion original question's vocabulary

- **Flow:**
  `Set the pre-expansion question in RetrievalRequest.EvidenceQuery (skipped if empty)` → `Extract evidence terms with evidenceTerms` → `Compare against per-engine token fields with evidenceText` → `Apply language-specific boundary rules with evidenceIndex` → `Add to the ordering score with evidenceRank` → `(optional) Promote the first hit per kb_id with diversifyDatasets`
- **Key implementation details:**
  - **Evidence-term extraction (`evidenceTerms`)**
    - If the question is purely numeric, it is **treated as an identifier** and used as-is.
    - Otherwise, Chinese and English stopwords are removed. Analyzer tokens fill up to **8 terms**, then raw-form words top it up to **10 in total**.
  - **Per-engine comparison target (`evidenceText`)**
    - ES/OpenSearch compare against the stored analyzer token fields `content_ltks`/`title_tks`.
    - Infinity falls back to the raw text.
    - This step absorbs the fact that each engine stores stemmed vs. raw text differently.
  - **Boundary rules (`evidenceIndex`)**
    - For space-delimited languages, word boundaries must match.
    - For Han, kana, and Hangul, partial matches inside continuous text are also allowed.
  - **Score calculation (`evidenceRank`)**
    - On a hit, it applies `score + evidenceBoost(0.5) + average(64/(64+pos))`. The earlier an evidence term appears in the chunk, the larger the weight.
    - It adds **+3** if the whole question matches verbatim, and **+1** if the most specific `#` heading label is contained in the question.
  - **Principle:** The boost goes **only into the ordering score**. The reported `similarity` and the threshold are untouched. Semantic hits with no lexical support are not discarded and keep their original score.
  - **Agent path (`NLPRetrievalAdapter`)**
    - Default `topN = 8`.
    - If `KNNTopK` is unspecified, it fetches candidates widely at `TopN*4` (=32), leaving headroom for rerank to choose from.
- **Implementation code:**
  - [retrieval.go (L68-L101)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L68-L101): `RetrievalRequest` definition (`EvidenceQuery`, `VectorSimilarityWeight`, `RerankCandidatesCount`, `VectorOnly`)
  - [retrieval.go (L122-L165)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L122-L165): `evidenceTerms`
  - [retrieval.go (L207-L265)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L207-L265): `evidenceBoost` / `evidenceRank`
  - [retrieval_nlp.go (L27-L58)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agent/tool/retrieval_nlp.go#L27-L58): `NLPRetrievalAdapter` conversion rules
- **Strengths:**
  - Re-anchors drift caused by query expansion or translation to the original question's vocabulary.
  - Threshold and UI score semantics stay intact, so existing filter behavior doesn't regress.
  - Zero additional LLM calls.
- **Weaknesses:**
  - Evidence expressed as synonyms or paraphrases gets no boost.
  - The stopword lists are hardcoded for Chinese and English, so other languages such as Korean depend on analyzer quality.
- **Best suited for:** Knowledge bases such as internal policies, manuals, and runbooks, where the question's proper nouns and identifiers appear verbatim in the answer chunk.
- **Separation of design intent:**
  - 📌 **Developer Evidence:**
    - `retrieval.go` comment: *"evidenceBoost is applied only to the ordering score, never to the reported similarity or its threshold."*
    - `retrieval.go` comment: *"Candidates with no lexical support keep their original score instead of being discarded."*, *"never let the majority gate remove a semantically relevant vector hit."*
    - `retrieval_nlp.go` comment: *"fallback KNNTopK=TopN*4 so rerank has headroom"*
    - PR [#23663](https://github.com/infiniflow/ragflow/pull/23663): *"a visible passage now uses the highest similarity and corresponding vector across its own hit and eligible description hits while retaining its earliest valid evidence position."*
  - 🧠 **AI Code Inference:**
    - This looks like a conservative design: it separates the rerank model score from the lexical evidence score and uses evidence verification **only as an ordering tie-breaker**. That avoids regressions where threshold semantics change.
    - The branch that preserves numeric questions as identifiers is presumably there to keep exact-match queries such as employee IDs or clause numbers from being corrupted by stemming.

#### A-2. Memory recall: four independent arms (semantic/bm25/graph/temporal) + Go-side RRF (fail-open)

- **Flow:**
  `memoryArmSelection(params["arms"])` → `ValidateMemoryArms (unknown arm names return a 400 error)` → `temporal gating` → `run searchMemoryArm per arm` → `failed arms call noteArmError (warn log)` → `RRF fusion` → `orderSupersededLast` → `truncate the rerank pool with memoryFusionDepth` → `call the reranker`
- **Key implementation details:**
  - **Per-arm configuration**

    | arm | Expression / input | Weight |
    |---|---|---|
    | semantic | `memoryMessageDenseExpr` | 1 |
    | bm25 | `memoryMessageTextExpr` | 0.5 (+ `keywords_similarity_weight`, default 0.7) |
    | graph | `memoryGraphArm`, starting entities `memoryGraphEntityLimit = 5` | 1 |
    | temporal | time-window based | `memoryTemporalArmWeight = 0.8` |

  - **Temporal gating:** If it isn't explicitly requested and `memoryQuestionWindow` (a time window within the question) is absent, the temporal arm drops out of the vote.
  - **Candidate cap:** `memoryArmCandidateCap = 120` per arm, up to 480 candidates in total.
  - **Fail-open:** A failed arm only leaves attempted/succeeded counts behind, and processing continues. A partial arm failure costs only that arm's recall; the query fails only when every arm fails.
  - **`orderSupersededLast`:** Uses a stable partition to push facts closed by `invalid_at` (no longer valid) to the back.
- **Implementation code:**
  - [memory_retrieval.go (L17-L55)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L17-L55): design-intent comments and constants
  - [memory_retrieval.go (L175-L194)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L175-L194): `orderSupersededLast`
  - [memory_retrieval.go (L242-L317)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L242-L317): `searchFactsWithArms`
- **Strengths:**
  - Adds graph and time-axis recall without requiring new features from the search engine.
  - The `arms` parameter enables per-arm ablation, which makes offline evaluation easy.
  - Keeps responding during partial failures.
- **Weaknesses:**
  - Engine queries grow with the number of arms, increasing latency and load.
  - The graph arm's entity matching is lexical and therefore noisy (the code comment acknowledges this).
- **Best suited for:** Long-running multi-session conversational memory, where facts must be recalled by person, entity, or time period.
- **Separation of design intent:**
  - 📌 **Developer Evidence:**
    - Header comment: *"One hybrid query ... misses what a long conversation needs: a subject reached through the entity network, and a period reached through the time window."*
    - Cap comment: *"at 40 a single session's newest rows filled the whole arm ... (measured on BEAM: 49 of 60 retrieved rows came from the last session)"*. The rationale for raising the cap from 40 to 120 is a measured value.
    - Temporal comment: In the BEAM measurement, 42.9% of the rows contributed by the temporal arm carried the newest date. That is why the arm gets a vote only when a time window is present.
    - Comment: *"one unavailable arm costs its own recall only, while every arm failing means the query could not run."*
    - PR/Issue data: The collected PR/Issue data contains no explicit mention of this mechanism (the rationale lives in code comments).
  - 🧠 **AI Code Inference:**
    - Choosing Go-side RRF over in-engine fusion appears aimed at guaranteeing identical behavior across engines such as ES and Infinity, and at observing each arm's contribution.
    - Distinguishing explicit `arms` requests from default activation appears intended to keep production gating and ablation experiments on a single code path.

#### A-3. Snippet Shaping: expand to paragraph and sentence boundaries so the answer sentence isn't cut off

- **Flow:**
  `snippetForMatches(content, start, end)` → `return the whole chunk if it is ≤ 600 runes` → `if the distance between hits is > 1200 (whole chunk if ≤ 3000, otherwise the first cluster + a truncated marker)` → `if the paragraph found by paragraphBounds fits within 1200, return the whole paragraph` → `otherwise at least 240 runes on each side + snapToWordStart/alignToSentenceStart (tolerance 240)` → `BM25 hits with no literal match use previewForChunk`
- **Key implementation details:**
  - **Constants:** `snippetWholeChunkRunes = 600`, `snippetSpanWholeChunkRunes = 3000`, `snippetMaxRunes = 1200`, `snippetMinContextRunes = 240`, `snippetAlignTolerance = 240`, `snippetWholeCollapseRatio = 0.9`
  - **Scope:** The three locate tools `grep_chunks`, `search_bm25_chunks`, and `search_chunks` share **a single rule set**.
  - **Behavioral signal:** The `truncated`/`preview` flags tell the model that "this chunk needs a deep read" as its next action. On the agent path, the default tool-call cap is 120, and deep/shallow-read chunks are recorded in a ledger.
- **Implementation code:**
  - [helper.go (L198-L225)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L198-L225): constants and rationale comments
  - [helper.go (L237-L252)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L237-L252): `previewForChunk`
  - [helper.go (L254-L320)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L254-L320): `snippetForMatches`
- **Strengths:**
  - Guarantees that the keyword span is always contained in the fragment.
  - Reduces the "surfaced but never read" failure mode.
- **Weaknesses:**
  - Relies on the assumption that markdown paragraphs are separated by blank lines.
  - The send-whole-chunk rules can increase context token usage.
- **Best suited for:** Two-stage exploratory RAG, where an agent skims candidates with locate tools and then selectively deep-reads.
- **Separation of design intent:**
  - 📌 **Developer Evidence:**
    - Comment: *"a fixed byte window ends mid-sentence and hides the sentence right after the keyword — observed as the document surfaced as a snippet, but the paragraph carrying the answer was never read"*
    - Comment: *"A hard cap that cuts mid-sentence is worse than a few dozen extra runes: the cut sentence is exactly where the answer tends to sit."*
    - `previewForChunk` comment: *"Shipping an empty snippet left the model holding a chunk_id and no text, which is how a document ends up surfaced but never read"*
  - 🧠 **AI Code Inference:**
    - The distinguishing feature is that it extends retrieval quality from "which chunk was found" to "which part of the found chunk was shown". This is an easy layer to miss when defining the problem.
    - Counting in runes appears intended to avoid byte-truncation errors in CJK text.

---

### Approach B. GPT Researcher — "The LLM extracts learnings and follow-up questions, then re-searches one depth level at a time"

- **Flow:**
  `generate_search_queries (strategic LLM, temperature 0.4) produces an array of {query, researchGoal}` → `parse_search_queries_response (json_repair parsing, falling back to a Query:/Goal: regex on failure)` → `parallel search and scraping` → `parse_research_results_response extracts learnings, citations, followUpQuestions` → `followUpQuestions drive the next depth` → `trim_context_to_word_limit (25000 words)`
- **Key implementation details:**
  - **Exploration parameters:** `deep_research_breadth` defaults to 4, `deep_research_depth` to 2, and `deep_research_concurrency` to 2 (`ValueError` if below 1).
  - **Progress state:** `ResearchProgress` tracks `current_depth`, `breadth`, and `completed_queries`.
  - **Source mapping:** Each learning gets a `sourceUrl` or `[citation]`. When there is no citation, `URL_PATTERN` splits URLs out of the body text.
  - **Input normalization:** Values are normalized before validation so that whitespace-only values can't pass validation and then be stripped to an empty string.
  - **Context trimming:** `MAX_CONTEXT_WORDS = 25000`. The list is accumulated in reverse order, so **the most recent items are preserved first**.
  - **Report prompt:** `generate_report_prompt` requires citations for every substantive claim and forbids citing sources that weren't provided.
- **Implementation code:**
  - [deep_research.py (L86-L131)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L86-L131): `parse_search_queries_response`
  - [deep_research.py (L165-L227)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L165-L227): `parse_research_results_response`
  - [deep_research.py (L235-L253)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L235-L253): `trim_context_to_word_limit`
  - [deep_research.py (L255-L281)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L255-L281): `ResearchProgress` / `DeepResearchSkill.__init__`
  - [prompts.py (L306-L312)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/prompts.py#L306-L312): mandatory citation rules
- **Strengths:**
  - The LLM makes gaps in the initial retrieval explicit as "what it doesn't know" (followUpQuestions) and feeds them into the next search. Query decomposition and re-retrieval are bound into a single loop.
  - The dual path of JSON parsing and regex line parsing makes it resilient to variation in LLM output format.
  - Per-learning source mapping lets you trace evidence in the final report.
- **Weaknesses:**
  - It doesn't verify whether the URL's content actually matches the claim.
  - Word-count-based trimming discards older items regardless of relevance, so key evidence gathered at early depths can disappear first.
- **Best suited for:** Exploratory deep research over open corpora such as the web, where multi-step question chains are needed.
- **Separation of design intent:**
  - 📌 **Developer Evidence:**
    - `deep_research.py` L17 comment: the maximum context words is set to 25k to leave a safety margin.
    - L101-102 comment: values are normalized before validation so whitespace-only values can't pass and then be stripped to an empty string.
    - `prompts.py` L310: attach sources to every substantive claim, figure, and citation, and do not cite sources absent from the provided information.
    - The collected PR/Issue data contains no explicit mention.
  - 🧠 **AI Code Inference:**
    - A lightweight approach that handles hallucination through "structured extraction + prompt citation rules" rather than a separate verifier.
    - The default concurrency of 2 looks like a conservative setting chosen with API rate limits and cost in mind.
    - Breadth and depth act multiplicatively, so even a simple upper-bound calculation shows call counts can grow exponentially with depth. This presumably explains why the default stops at depth 2.

---

### Approach C. Microsoft GraphRAG (DRIFT) — "Orient with a community primer, then expand only the top-scoring follow-up queries, beam-style"

- **Flow:**
  `DRIFTSearch.search` → `if query_state.graph is empty, context_builder.build_context(query)` → `PrimerQueryProcessor generates query_embedding` → `convert_reports_to_df (ValueError if full_content_embedding is missing)` → `check_query_doc_encodings` → `vectorized cosine similarity → nlargest(drift_k_followups)` → `primer.search(top_k_reports)` → `_process_primer_results (intermediate_answer, follow_up_queries, mean score → DriftAction.from_primer_response)` → `while epochs < n_depth: rank_incomplete_actions → top drift_k_followups → _search_step (tqdm_asyncio.gather) → add_action / add_all_follow_ups`
- **Key implementation details:**
  - **Defaults:** `drift_k_followups = 20`, `n_depth = 3`, `primer_folds = 5`, `primer_llm_max_tokens = 12_000`, `concurrency = 32`, `local_search_max_data_tokens = 12_000`, `local_search_temperature = 0`, `reduce_temperature = 0`
  - **DRIFT-specific LocalSearch (`init_local_search`):**
    - Sets `text_unit_prop` to 0.9, giving more weight to raw text units.
    - Injects `drift_query` and `k_followups` into the prompt and receives the response with `response_format_json_object=True`.
  - **Failure condition:** If the primer response lacks `intermediate_answer` or `follow_up_queries`, it fails with a `RuntimeError`.
  - **State management:** `QueryState` maintains the action graph, which enables warm start and serialization.
- **Implementation code:**
  - [drift_context.py (L168-L229)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/drift_context.py#L168-L229): `DRIFTSearchContextBuilder.build_context`
  - [search.py (L111-L157)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L111-L157): `_process_primer_results`
  - [search.py (L219-L263)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L219-L263): `DRIFTSearch.search` iteration loop
  - [search.py (L71-L109)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L71-L109): `init_local_search`
- **Strengths:**
  - Sets the broad direction with a global summary (the primer), then reinforces detailed evidence with local search.
  - Explicitly bounds exploration on two axes: breadth via `drift_k_followups`, depth via `n_depth`.
  - `QueryState` enables iterative expansion and warm start.
- **Weaknesses:**
  - Up to 20 LocalSearch LLM calls per epoch make cost and latency high.
  - A malformed JSON response halts the whole loop.
  - Every report must have `full_content_embedding`, so a missing indexing setting translates directly into query failure.
- **Best suited for:** Compound queries where a graph index is already built and a single retrieval gives insufficient evidence, so the query must be decomposed and explored through multiple sub-questions.
- **Separation of design intent:**
  - 📌 **Developer Evidence:**
    - PR [#1285](https://github.com/microsoft/graphrag/pull/1285): *"This PR adds a dynamic, graph reasoning module for performing GraphRAG queries."*
    - PR #1285: *"The QueryState and DRIFTAction objects were built to accommodate experimenting with different forms of reasoning chains."*
    - `drift_context.py` comment: *"Vectorized cosine similarity computation"*
  - 🧠 **AI Code Inference:**
    - Ranking follow-up queries by score and expanding only the top k is a beam-search-style exploration.
    - `text_unit_prop = 0.9` appears intended to reduce hallucination by grounding later steps in raw text, since community summaries were already consumed in the primer.
    - The same `drift_k_followups` is used both for the primer's top-k report selection (`nlargest`) and for the per-epoch expansion width, so the two axes can't be tuned independently.
    - `llm_call_offset` is computed as `len(actions) - drift_k_followups`, which can accumulate negative values and make cost-accounting ambiguous.

---

### Approach D. LightRAG — "Hit the graph and vectors simultaneously with high-level and low-level keywords, and trace where candidates drop out with stage-by-stage diagnostics"

- **Flow:**
  `Validate QueryRequest (validate_rag_query, keywords_length_check)` → `to_query_params() builds QueryParam` → `if hl_keywords/ll_keywords are both empty, extract keywords with the LLM` → `local searches entities, global searches relations by top_k` → `mix mode merges chunk vector search (chunk_top_k)` → `rerank if enable_rerank is on` → `truncate by max_entity_tokens / max_relation_tokens / max_total_tokens` → `(optional) record per-stage chunk IDs with include_retrieval_diagnostics`
- **Key implementation details:**
  - **Search modes:** `QueryParam.mode` has six values—local/global/hybrid/naive/mix/bypass—and defaults to `mix`.
  - **Default constants:** `DEFAULT_TOP_K = 40`, `DEFAULT_CHUNK_TOP_K = 20`, `DEFAULT_COSINE_THRESHOLD = 0.2`, `DEFAULT_RELATED_CHUNK_NUMBER = 5`, `DEFAULT_KG_CHUNK_PICK_METHOD = "VECTOR"`, `DEFAULT_MIN_RERANK_SCORE = 0.0`
  - **Per-section token budgets:** `DEFAULT_MAX_ENTITY_TOKENS = 6000`, `DEFAULT_MAX_RELATION_TOKENS = 8000`, `DEFAULT_MAX_TOTAL_TOKENS = 30000`
  - **Back-derived relation-candidate cap:** Local search reads at most `max(RELATION_CANDIDATE_LIMIT_FLOOR(2000), RELATION_CANDIDATE_LIMIT_MULTIPLIER(4) * max_relation_tokens // MIN_RECORD_TOKENS)` relations. This assumes no relation record is shorter than 16 tokens.
  - **Diagnostic stages:** Chunk IDs are recorded in the order `merged → after_rerank → after_top_k → after_token_truncation → final_context`, with no extra retrieval or LLM calls.
  - **Known limitation:** Even when `doc_ids` restricts the document scope, entity and relation descriptions themselves are not filtered.
- **Implementation code:**
  - [base.py (L95-L157)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/base.py#L95-L157): `QueryParam` (mode, top_k, budgets, hl/ll keywords)
  - [base.py (L181-L231)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/base.py#L181-L231): `enable_rerank` / `include_retrieval_diagnostics` / `doc_ids`
  - [constants.py (L66-L85)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L66-L85): defaults and the relation-candidate cap formula
  - [query_routes.py (L41-L122)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/api/routers/query_routes.py#L41-L122): REST-level validation
- **Strengths:**
  - Handles entity-centric (local) and topic-centric (global) queries through a single interface.
  - Per-section budgets keep relation context from monopolizing the whole window.
  - The diagnostics feature tells you "where the answer disappeared" for free.
- **Weaknesses:**
  - Keyword extraction depends on the LLM, so extraction quality determines retrieval quality.
  - Many mode and budget parameters make tuning a burden.
  - Running with `enable_rerank` at its default of True but without a rerank model only logs a warning and has no actual correcting effect.
- **Best suited for:** Knowledge-base QA that must ask about cross-document relations and global themes together, especially in the early stage when you need to instrument and tune the retrieval pipeline.
- **Separation of design intent:**
  - 📌 **Developer Evidence:**
    - `base.py` docstring: `local` is for context-dependent information, `global` for global knowledge, and `mix` integrates knowledge-graph and vector retrieval.
    - Docstring: if neither keyword list has usable keywords, the LLM extracts both from the query.
    - `constants.py` comment: the relation-candidate cap formula and "no relation record is shorter than 16 tokens".
    - Docstring: diagnostics come from the very query that is answering, with no extra retrieval or LLM calls.
    - The collected PR/Issue data contains no explicit mention.
  - 🧠 **AI Code Inference:**
    - Back-deriving the relation-candidate cap from the token budget looks like a cost optimization: "don't read candidates that would be discarded by the budget anyway".
    - Defaulting to `mix` is presumably meant to compensate with vector chunks for the original-text evidence a graph-only search would miss.
    - LightRAG itself has no re-search loop. Its practical value is that the diagnostic data makes a good signal source for triggering re-search from an external agent loop.

---

## 3. Tracing Issue · PR Decision-Making

The collected PRs are two: RAGFlow #23663 and GraphRAG #1285. The rest of the judgments rest on **measured data in code comments** (such as the BEAM figures), so below we keep PR-based evidence and comment-based evidence separate.

### 3-1. RAGFlow PR #23663 — Splitting figure descriptions into independent retrieval units

```mermaid
flowchart LR
  A["Problem: VLM figure descriptions are appended to context_below"] --> B["Limitation: they compete with the passage embedding for text budget, and cannot be retrieved on their own"]
  B --> C["Alternative: create a searchable child chunk per description"]
  C --> D["Adopted: a passage uses the highest similarity among its own hit and description hits, and keeps the earliest evidence position"]
  D --> E["Applicability: owner visibility filter before rerank and pagination"]
  E --> F["Remaining limitation: OpenGauss/Vastbase parent projection gap tracked separately in #23868"]
```

- Link: [infiniflow/ragflow#23663](https://github.com/infiniflow/ragflow/pull/23663)
- 📌 **Developer Evidence:**
  - The PR raised the problem that figure descriptions compete with the passage for the same embedding budget and so cannot be retrieved on their own.
  - The solution: *"a visible passage now uses the highest similarity and corresponding vector across its own hit and eligible description hits while retaining its earliest valid evidence position."*
  - Description hits are filtered by owner visibility before remote rerank and pagination.
  - The parent query for the OpenGauss/Vastbase engines was not changed in this PR.
- 🧠 **AI Code Inference:**
  - This PR diagnoses the cause of the retrieval failure as the design of the indexing unit. Query-side correction (evidence rank) alone couldn't fix it, so they changed the indexing unit.
  - "Keep the earliest evidence position" appears to be a safeguard so that A-1's `64/(64+pos)` position weight isn't distorted by the introduction of child chunks. It shows that query-side and index-side corrections depend on each other.

### 3-2. GraphRAG PR #1285 — Introducing DRIFT Search

```mermaid
flowchart LR
  A["Problem: GraphRAG queries lack a dynamic graph-reasoning module"] --> B["Limitation: Global gives only summaries, Local is single-shot retrieval"]
  B --> C["Design: primer plus iterative follow-up queries and a DRIFT-specific context builder"]
  C --> D["Adopted: BaseSearch made a generic context builder, with state-saving, serialization, and warm-start utilities added"]
  D --> E["Remaining limitation: docs and unit tests unfinished, QueryState/DRIFTAction are experimental structures"]
```

- Link: [microsoft/graphrag#1285](https://github.com/microsoft/graphrag/pull/1285)
- 📌 **Developer Evidence:**
  - *"This PR adds a dynamic, graph reasoning module for performing GraphRAG queries."*
  - Alongside adding the DRIFT context builder, `BaseSearch` was changed to a generic context-builder type, and state-saving, serialization, and warm-start utilities were added.
  - *"The QueryState and DRIFTAction objects were built to accommodate experimenting with different forms of reasoning chains."* As this sentence says, the two objects are experimental structures not fixed to any specific reasoning chain.
  - Documentation and unit tests were left as follow-up work.
- 🧠 **AI Code Inference:**
  - Making `BaseSearch` generic appears to be a preparatory refactor so that contexts different from Global/Local (a primer-report DataFrame and an action graph) can fit the same search interface.
  - The phrase "experimental structures" signals that the dual use of `drift_k_followups` and the `llm_call_offset` accounting ambiguity noted in Approach C may not be the intended final design. In production, you will likely need to separate and instrument these parameters yourself.

### 3-3. A measurement-based decision recorded in code comments, not a PR (RAGFlow memory recall)

It isn't in the PR/Issue data, but the `memory_retrieval.go` comments keep the measurements alongside the decisions, so the decision flow can be reconstructed.

```mermaid
flowchart LR
  A["Problem: a single hybrid query misses facts reachable via the entity path or the time window"] --> B["Alternative: four independent arms (semantic/bm25/graph/temporal) + Go-side RRF"]
  B --> C["Measurement 1: with an arm cap of 40, 49 of 60 rows came from the last session"]
  C --> D["Decision 1: raise memoryArmCandidateCap to 120"]
  B --> E["Measurement 2: 42.9% of rows contributed by temporal had the newest date"]
  E --> F["Decision 2: temporal votes only when a time window exists or it is explicitly requested"]
  D --> G["Operating principle: arm failure is fail-open, and the query fails only when all arms fail"]
  F --> G
```

- 📌 **Developer Evidence:**
  - *"at 40 a single session's newest rows filled the whole arm ... (measured on BEAM: 49 of 60 retrieved rows came from the last session)"*
  - The BEAM measurement that 42.9% of rows contributed by the temporal arm carried the newest date is left in a comment as the rationale for gating.
  - *"one unavailable arm costs its own recall only, while every arm failing means the query could not run."*
- 🧠 **AI Code Inference:**
  - Both decisions go in the direction of fixing **recency bias**. They read as a diagnosis that in long-term memory retrieval, the main cause of "inaccurate results" is the most recent session monopolizing the candidate pool, rather than semantic mismatch.
  - The fact that the numeric evidence lives in a code comment rather than a PR is itself a practical lesson. If you leave the measurement next to a tuning constant, whoever later wants to change that constant can judge whether it would regress.

### 3-4. Synthesis: the common direction the four projects' decisions point to

```mermaid
flowchart LR
  A["Initial retrieval inaccurate/insufficient"] --> B{"Diagnose failure layer"}
  B -->|"Ranking problem"| C["RAGFlow evidence rank, multi-arm RRF"]
  B -->|"Exposure problem"| D["RAGFlow snippet shaping"]
  B -->|"Indexing-unit problem"| E["RAGFlow PR #23663 child chunk"]
  B -->|"Query-decomposition problem"| F["GPT Researcher follow-up, GraphRAG DRIFT"]
  B -->|"Cause unknown"| G["LightRAG retrieval diagnostics"]
  G --> B
```

- 🧠 **AI Code Inference:** "Re-search" is only one remedy, and the most expensive one. Looking at the four projects together, the sensible order is to first **diagnose the failure layer** and then apply the cheapest correction that fits that layer. This is also the cost order: diagnostics and ranking correction need no LLM calls, exposure correction adds a few tokens, and query-decomposition re-search multiplies LLM calls.

---

## 4. Technical Comparison Table and Selection Criteria

| Comparison item | RAGFlow (Evidence Rank · Multi-arm · Snippet) | GPT Researcher (Deep Research) | GraphRAG (DRIFT) | LightRAG (Dual-keyword · Diagnostics) |
|---|---|---|---|---|
| **Correction layer** | Ranking and exposure correction within a single retrieval | Query decomposition + iterative re-search | Primer-based query decomposition + beam expansion | Search-mode selection + token budgets + diagnostics |
| **Re-search loop** | None (done indirectly via tool calls on the agent path) | Yes (breadth × depth) | Yes (`n_depth` epochs, `drift_k_followups` width) | None (signal source for an external loop) |
| **Extra LLM calls for correction** | 0 (excluding the rerank model) | Query generation + result extraction, repeated per depth | Primer + up to 20 LocalSearch per epoch | One extraction if keywords aren't provided |
| **Termination condition** | N/A / tool-call cap of 120 | Depth cap (default 2) | Epoch cap (default 3) | N/A |
| **Identifier / exact-match queries** | Strong (numeric query preservation, original-question vocabulary boost) | Weak (depends on search-engine performance) | Weak (goes through community summaries) | Medium (entity matching via ll_keywords) |
| **Compound queries** | Medium (multi-arm recall) | Strong | Strong | Medium (simultaneous local+global search) |
| **Partial-failure handling** | Per-arm fail-open | Dual parsing path (JSON → regex) | `RuntimeError` on JSON format mismatch | Rejected at the validation stage |
| **Observability** | arm attempted/succeeded, ledger | `ResearchProgress` | `QueryState` action graph | Per-stage chunk ID diagnostics |
| **Indexing prerequisites** | analyzer token fields | None (web search) | Community reports + `full_content_embedding` | Entity-relation graph |
| **Main risks** | Paraphrased evidence not corrected, token growth | Claim-evidence mismatch unverified, oldest evidence dropped first | Cost/latency blowup, coupled parameters | Depends on LLM keyword quality, tuning burden |

### If-Then Architecture Selection Guide

- **If** questions often contain identifiers such as clause numbers, error codes, or employee IDs, and you use query expansion or translation
  **Then** introduce **original-question vocabulary-based ranking correction** (RAGFlow A-1) before a re-search loop. Apply the correction only to the ordering score and keep the threshold semantics.
- **If** Recall@K is high but answers still miss the evidence
  **Then** the problem is the **exposure stage**, not retrieval. Add sentence/paragraph-boundary snippet shaping (A-3) and a `truncated` signal.
- **If** recent data monopolizes the candidate pool, as in long conversations or event logs
  **Then** use per-arm independent candidate caps and RRF (A-2), and let the temporal arm vote only when the question has a time window.
- **If** the question must be decomposed into several sub-questions and the corpus is the open web
  **Then** use a GPT Researcher-style follow-up loop, but set a depth cap and add a claim-evidence verification step.
- **If** you already run a graph index and need to ask about global themes and detailed evidence together
  **Then** consider DRIFT. But separate the primer top-k from the per-epoch expansion width, and instrument the LLM call count yourself.
- **If** you don't know where the answer disappears
  **Then** before adding any correction, attach LightRAG-style **stage-by-stage diagnostics** (merged → rerank → top_k → truncation → final).
- **If** your latency budget is strict, such as p95 under 2 seconds
  **Then** take iterative re-search off the default path and use a hybrid setup that runs it conditionally, only when the diagnostic signal says "insufficient".

---

## 5. Applying This to Your Own Project (Experiment Design)

### 5-1. Real-World Domain Scenario

Assume an **internal IT operations knowledge-base Q&A agent**. The corpus consists of runbooks, postmortems, configuration change histories, and internal policies.

- Tag queries into three types.
  - **T1 identifier type:** "First-line response when ERR_CONN_RESET occurs", "Exception conditions of policy 4.2.3"
  - **T2 compound type:** "The timeout setting the infrastructure team changed during the last payment outage, and whether it recurred afterward"
  - **T3 temporal type:** "Deployment approval procedure changes since March"
- Assume an environment where Korean queries are mixed with English documents, so **drift from query translation and expansion** is already observed.
- The evaluation set consists of 300 queries (100 per type). For each query, label the answer chunk ID and the **answer-sentence span**. Span labels are needed to measure "found but never read".

### 5-2. Experiment Groups

| Group | Configuration | Referenced mechanism |
|---|---|---|
| **A (Baseline)** | Query translation → dense top-8 → fixed 300-character snippet → generation | Typical plain RAG |
| **B (Single-pass correction)** | dense + BM25 hybrid, candidates `TopN*4` → rerank → original-question vocabulary evidence boost (ordering score only) → sentence/paragraph-boundary snippet | RAGFlow A-1, A-3 |
| **C (Iterative re-search)** | A's retriever + LLM follow-up question generation, breadth 3 × depth 2, per-learning source mapping | GPT Researcher, GraphRAG DRIFT |
| **D (Hybrid)** | Run B as the default path → stage-by-stage diagnostics + sufficiency judgment → run C's loop at max depth 1 only when "insufficient" | B + LightRAG diagnostics + C |

- Sufficiency-judgment signals for D (prefer no LLM calls):
  - None of the original question's evidence terms appear in the final context
  - Top post-rerank score is below the threshold
  - A top chunk is `truncated` but was not deep-read
  - For a query classified as T2, some of the sub-entities are missing from the context

### 5-3. Metrics

| Metric | Definition | Purpose |
|---|---|---|
| **Recall@K (chunk)** | Fraction of queries whose answer chunk is in the final K | Retrieval-stage quality |
| **Evidence-in-Context Rate** | Fraction of queries whose answer **sentence span** is actually included in the context delivered to the model | Exposure-stage quality (measures "surfaced but never read") |
| **Stage Drop Rate** | Fraction of answer chunks dropped at each diagnostic stage (merged → rerank → top_k → truncation) | Pinpointing the failure layer |
| **Faithfulness / Citation Precision** | Fraction of answer claims supported by the cited evidence | Hallucination measurement |
| **LLM Calls / Query, Tokens / Query** | LLM calls and input tokens per query | Cost |
| **p50 / p95 Latency** | End-to-end latency | User experience |
| **Re-search Trigger Rate (D only)** | Fraction of queries where D's iterative loop fires, and the accuracy gain when it fires | Gating accuracy |

### 5-4. Hypotheses

- **H1:** On T1 (identifier type), B will raise Recall@8 substantially over A, while C will improve over A only slightly. Identifier drift is a lexical-correction problem, not a query-decomposition problem.
- **H2:** B's gain in Evidence-in-Context Rate will exceed its gain in Recall@8. If A's fixed snippet was already cutting off answers that had been retrieved, this gap is the size of the exposure-stage loss.
- **H3:** On T2 (compound type), C will have higher Faithfulness than B, but its LLM call count will grow several-fold or more.
- **H4:** D will match or exceed C on overall average accuracy while having far lower LLM calls per query and p95 latency than C. The hypothesis is supported if re-search triggers concentrate on T2 and stay low on T1.
- **Falsification condition:** If D's re-search trigger rate is high regardless of type, the sufficiency signals are noise. In that case, re-set the signal thresholds, or weigh the cost of adding an LLM judge to decide when to trigger the loop.

### 5-5. Experiment Operating Principles

- Record Stage Drop Rate in every group, so you can decompose **at which stage** an improvement came from.
- Toggle B's evidence boost with an ablation flag. As with RAGFlow's `arms` parameter, keep the production path and the experiment path in the same code.
- When you change a tuning constant, leave the measurement in a comment next to it (the BEAM-comment approach from Section 3-3).

---

## 6. Applicability Conditions and Remaining Limitations

### 6-1. Edge Cases

- **Paraphrased evidence:** Evidence rank responds only to lexical matches. Evidence phrased differently, such as "termination" vs. "contract end", gets no boost and relies solely on the semantic search score.
- **Dependence on the Korean analyzer:** RAGFlow's stopword lists are centered on Chinese and English. For Korean, evidence-term extraction can be shaky depending on morphological-analyzer quality, so verify whether tokens with attached particles become evidence terms as-is.
- **Evidence forgetting in re-search:** GPT Researcher's most-recent-first trimming can discard the key early evidence first as depth grows. This is a case where the iterative loop actually lowers accuracy.
- **Propagation of structured-output failures:** DRIFT fails the entire loop if the primer response lacks a required field. In an iterative re-search structure, a single format error can spread into a whole-query failure.
- **Leakage in document-scope filtering:** LightRAG's `doc_ids` restriction doesn't filter entity and relation descriptions. In environments where permission boundaries matter, out-of-scope information can leak into the context.
- **Rerank configured without a reranker:** If `enable_rerank` is on but no model is connected, it only logs a warning and no correction happens. If group B underperforms in offline evaluation, check this first.

### 6-2. Production Checklist

1. **Are correction and judgment scores separated?** Confirm with regression tests that ranking correction (boost) doesn't change the user-visible similarity or the threshold.
2. **Does the re-search loop have dual caps?** Set depth and breadth (or epochs and expansion width) caps as **independent parameters**, and instrument LLM calls and tokens per query yourself. Don't trust only a framework's built-in metrics.
3. **Is the partial-failure policy explicit?** Decide whether each search arm, parser, and follow-up query stage is fail-open or fail-closed, and export failure counts as metrics.
4. **Do you collect stage-by-stage diagnostics continuously?** Sample and store chunk IDs per stage (merged → rerank → top_k → truncation → final), so you can immediately pinpoint at which layer an accuracy drop originated.
5. **Do you evaluate the exposure stage?** Include not just chunk Recall but also whether the answer-sentence span made it into the final context (Evidence-in-Context Rate) in your regression metrics.

---

## 7. Anticipated Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "If retrieval results are inaccurate, can't you just increase K or re-search? Why do a separate ranking correction?"

- **Model line of reasoning:**
  1. **Distinguish the failure layer first.** If the answer isn't among the candidates, it's a recall problem; if it's among them but pushed down, a ranking problem; if it's near the top but cut off, an exposure problem.
  2. **Explain the trade-off of raising K.** Raising K increases recall, but token cost grows linearly, and more noisy chunks can actually degrade generation quality.
  3. **Compare the cost of re-search.** Solving a ranking problem by re-searching multiplies LLM calls. As RAGFlow does, fetching candidates widely at `TopN*4` and correcting only the ordering with the original question's vocabulary solves the same problem with no extra LLM calls.
  4. **Conclusion:** Apply the cheapest correction that fits the layer first, and use re-search conditionally, only when query decomposition is actually needed.

### Q2. "Why not just add the evidence boost to the similarity score? Why only the ordering score?"

- **Model line of reasoning:**
  1. **Pin down what the score means.** Similarity is a value with defined semantics, used for threshold filtering and UI display. Adding a boost to it makes the same threshold mean something different.
  2. **Name the regression risk.** A boosted noisy chunk could newly cross the threshold, or the thresholds operators had already tuned become meaningless.
  3. **Cite the evidence.** The RAGFlow comment states the boost is *"applied only to the ordering score, never to the reported similarity or its threshold"*, and semantic hits with no lexical support aren't discarded.
  4. **Trade-off:** This approach is conservative, so the boost's effect shows up only within the ranking. It can't rescue an answer sitting just under the threshold. For that case you need to adjust the candidate width (`KNNTopK`) or the threshold itself.

### Q3. "How do you design termination conditions for an iterative re-search loop? Is a fixed depth enough?"

- **Model line of reasoning:**
  1. **Pros and cons of fixed depth:** The advantage is a predictable cost ceiling. The downside is that it runs the loop to the end even on simple questions, while hard questions end with insufficient evidence.
  2. **Work out the call-count structure.** GPT Researcher grows as breadth × depth, and DRIFT attaches up to `drift_k_followups` LocalSearch calls per epoch. With only adaptive termination and no cap, you can't guarantee worst-case cost.
  3. **Recommended design:** Use **hard caps (depth, total LLM calls, token budget)** together with **early-exit signals (new-evidence gain near zero, passing the sufficiency check)**.
  4. **Mention the pitfall.** When one parameter decides both the primer top-k and the expansion width, as in DRIFT, independent tuning is hard. So it's better to expose the termination and width parameters separately.

### Q4. "We got a report that accuracy suddenly dropped. Where do you start?"

- **Model line of reasoning:**
  1. **Instrument before guessing.** As with LightRAG's diagnostics, check where the answer chunk dropped out across merged → after_rerank → after_top_k → after_token_truncation → final_context.
  2. **Form a hypothesis for each drop-out point.**
     - Missing from merged: an indexing or query problem (analyzer change, query-translation drift, an indexing-unit problem like RAGFlow #23663).
     - Dropped at rerank: the rerank model may have been disabled or swapped.
     - Dropped at truncation: possibly because the token budget or section budgets changed.
     - Present in final but the answer is wrong: a snippet-truncation or generation-stage problem.
  3. **Check for partial failure.** In a multi-arm structure, because of fail-open, one arm's recall may have vanished without any error. Look at the per-arm succeeded counts.
  4. **Trade-off:** Persisting diagnostic data continuously brings storage cost and privacy concerns. So also propose sampled collection and recording only chunk IDs (no raw text).

💬 Building on the Q&A and experiment design above, start by measuring the T1/T2/T3 type ratios in your own project's query logs. That ratio determines whether to invest in B, C, or D.
