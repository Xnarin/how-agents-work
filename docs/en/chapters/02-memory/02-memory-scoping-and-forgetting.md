---
chapter: "02"
chapter_title: "Memory"
problem_id: "02-02"
title: "How Do You Design the Boundaries Between Short-Term, Working, and Long-Term Memory, and the Criteria for Forgetting?"
repos: ["mem0", "crewai", "deepagents", "lightrag"]
tags: ["memory-scope", "forgetting-policy", "recency-decay", "consolidation", "multi-tenant-isolation", "source-cap"]
---

# Chapter 02. Memory — Problem 02. How Do You Design the Boundaries Between Short-Term, Working, and Long-Term Memory, and the Criteria for Forgetting?

> **Core question:** What should an agent remember, and when should it forget?

## 1. Problem Statement

The easiest way to build a first agent is "put every conversation into a vector DB and pull out the top-k." The demo works fine. After a few weeks in production, the following failures show up, roughly in this order.

| Symptom | Trigger | Consequence |
|---|---|---|
| **Scope leakage (cross-tenant leakage)** | Everything is stored in one collection with no user/agent/run separation. Or callers can put `user_id` directly into free-form `metadata`. | User A's preferences or secrets show up in User B's responses. This becomes a security incident. |
| **Stale recall** | "The server is in us-east-1" is stored, then the service migrates. Both the new and old facts remain, and both score high on vector similarity. | The agent acts on information that has already been retired. An RCA agent investigates the wrong region. |
| **Near-duplicate accumulation** | Retries or at-least-once writes store the same fact N times. | Duplicates occupy top-k slots and crowd out other evidence. Retrieval diversity collapses. |
| **Unbounded short-term buffer** | Session messages have no cap. | Storage and prompt tokens grow together. Cost explodes and latency rises. |
| **Bloated long-term knowledge fields** | Every new document about an entity appends to its description and sources. | A single entity's description grows to tens of thousands of tokens. Summarization gets expensive and tracking metadata blows up. |
| **Over-exposure of procedural knowledge** | Every tool and skill description goes into the system prompt from the start. | Context is wasted. Tool selection gets confused and unnecessary tool calls appear. |

The problem breaks down into three design decisions.

1. **Boundary (Scope):** Who owns this information, and how long is it valid? (session/run, user, app/organization)
2. **Forgetting mechanism:** Do you delete physically (eviction, truncation), push it down in the ranking (decay), or merge it (consolidation, summarization)?
3. **Forgetting trigger:** Do you act at write time, at read time, or when a threshold is crossed?

The four open-source projects in this chapter pick different points along these three axes.

---

## 2. Dissecting How Each Open-Source Project Solves It

### Approach A. Mem0 — Physically separate short- and long-term at the storage level, and enforce entity scope as a hard filter

Mem0 runs two mechanisms side by side: (1) a SQLite-based short-term buffer with an audit history, and (2) `user_id`/`agent_id`/`run_id` scope isolation.

- **Flow (short-term buffer):**
  `save_messages(messages, session_scope)` → in the same transaction, DELETE rows outside `ORDER BY created_at DESC LIMIT 10` → `get_last_messages(limit=10)` picks the latest N in DESC order, then re-sorts ASC before returning

- **Flow (scope isolation):**
  `_reject_top_level_entity_params` (rejects top-level entity kwargs, forces use of `filters`) → `_validate_and_trim_entity_id` (int→str, trims leading/trailing whitespace, rejects internal whitespace) → `_build_filters_and_metadata` (builds `base_metadata_template` for storage and `effective_query_filters` for queries separately) → `_strip_identity_keys` (removes identity keys from metadata; warns if a value changed) → Qdrant `_create_filter_indexes` (creates keyword indexes on scope fields)

- **Key implementation details:**
  - **The short-term buffer cap is a hardcoded 10.** There is no separate GC job. Eviction happens immediately on the write path, so every scope is guaranteed at most 10 rows at any moment. According to the comment, the DELETE subquery is wrapped once in a derived table. This forces SQLite to materialize `ORDER BY ... LIMIT` before evaluating the outer `NOT IN`. SQLite may not evaluate `ORDER BY`/`LIMIT` in a subquery as expected, so this defends against that at the query-planner level.
  - **Audit history:** The `history` table records every change with the columns `id, memory_id, old_memory, new_memory, event, created_at, updated_at, is_deleted, actor_id, role`. `get_history(memory_id)` returns rows in `created_at ASC` order. Bulk writes use `batch_add_history` (executemany). Full deletion is processed in batches of `DELETE_ALL_BATCH_SIZE = 1000`.
  - **Schema evolution:** `_migrate_history_table` renames the old table, then copies **only the intersecting columns**. This runs inside a transaction.
  - **Identity key set:** `ENTITY_PARAMS = {'user_id', 'agent_id', 'run_id'}`, `_IDENTITY_KEYS = ENTITY_PARAMS | {'actor_id'}`. The actor filter checks the explicit `actor_id` first, then falls back to `filters['actor_id']`.
  - **Default `db_path = ':memory:'`.** If you don't specify a persistent path, all history is lost on restart.
  - **Time-based forgetting for long-term memory is absent from the OSS version.** The top of `main.py` imports notice hooks such as `detect_decay_usage_from_delete`. When it detects users imitating decay through repeated or bulk deletes, it points them to the platform feature.

- **Implementation code:**
  [storage.py (L257-L296)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L257-L296) · [storage.py (L298-L320)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L298-L320) · [storage.py (L150-L225)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L150-L225) · [storage.py (L20-L100)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L20-L100) · [main.py (L28-L50)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L28-L50) · [main.py (L134-L172)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L134-L172) · [main.py (L175-L201)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L175-L201) · [main.py (L314-L355)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L314-L355) · [qdrant.py (L183-L201)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/vector_stores/qdrant.py#L183-L201)

- **Strengths:**
  - The short-term buffer size is structurally bounded. Even if an operator forgets GC, storage can't grow without limit.
  - The old→new audit log leaves evidence for tracing and recovering UPDATE/DELETE decisions the LLM got wrong.
  - Identity keys are stripped "on both the creation and update paths." Scope escape via free-form metadata is blocked at the source.
- **Weaknesses:**
  - The 10-message window is not configurable. In a long debugging session, early context is lost.
  - Long-term memory forgetting doesn't exist in the OSS version. The long-term layer only accumulates.
  - A single SQLite connection plus `threading.Lock` limits multi-process scaling. Local Qdrant doesn't create payload indexes, so filter performance suffers.
  - Scope is expressed with only 3–4 fixed fields. If you need hierarchical scopes like org/team, you have to map them yourself.
- **Good fit:** Multi-tenant services where many users and agents share one memory backend, or single-node embedded agents that need auditing.

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - `storage.py` L279-281 comment: *"Evict old messages beyond the most recent 10 for this scope. Wrapped in a derived table to force SQLite to materialize the ORDER BY before the outer NOT IN evaluates it."*
    - `main.py` L138-139 comment: *"Tenant-scoping fields that caller-supplied metadata must never set, on either the creation or the update path (issues #4490, #6277, #6655)."* The comment records that scope leakage was **reported repeatedly in three separate issues**.
    - `main.py` L330-332 docstring: *"identity keys in input_metadata are dropped, so freeform metadata cannot place a memory into an unrequested scope."*
    - PR #5494: *"decay usage notice for repeated deletes / bulk deletes"*. It reflects the maintainers' recognition that OSS users were working around the lack of decay with repeated deletes.
  - 🧠 **AI Code Inference:**
    - Evicting immediately at write time trades code simplicity for a guaranteed cap. It eliminates the failure mode where a background job fails or lags.
    - The `history` table likely lives in its own SQLite store, separate from the vector store, so auditing behaves identically across the 15+ vector store adapters.
    - The intent appears to be `run_id` for task (working) memory and `user_id` for the long-term memory boundary. But there is no logic for per-scope forgetting policies (e.g., run scope expires after N days). The boundaries exist; the per-boundary lifetime policy is left to the user.
    - Handling identity-key stripping as a warning rather than an exception is probably for backward compatibility. The cost is that caller mistakes can be silently ignored.

---

### Approach B. CrewAI — Unify the tiers, and implement forgetting as "score decay + merging" rather than deletion

- **Flow:**
  `remember()` → `extract_memories_from_content` (LLM infers scope/category/importance) → if `root_scope` is set, nest the inferred scope beneath it (e.g., `/crew/research/<inferred_scope>`) → compare against up to `consolidation_limit` existing records with similarity ≥ `consolidation_threshold`, then merge/update/delete → `_submit_save` writes through a `max_workers=1` background pool (contextvars copied) → `recall()` → `compute_composite_score` → if confidence < `confidence_threshold_low`, run deeper exploration up to `exploration_budget`

- **Key implementation details:**
  - **Composite score weights:** `semantic_weight = 0.5`, `recency_weight = 0.3`, `importance_weight = 0.2`.
  - **Half-life:** `recency_half_life_days = 30`. The recency score halves every 30 days. Working through the weighted sum as the PR describes it: a memory stored today contributes 0.3 from recency, 0.15 after 30 days, and about 0.0375 after 90 days. The most an old memory can lose is **0.3**. An old memory with high semantic similarity (0.5 weight) can still rank near the top. In other words, **forgetting here is probabilistic down-ranking, not exclusion.**
  - **Consolidation:** `consolidation_threshold = 0.85`, `consolidation_limit = 5`. Before saving, it compares against up to 5 near-duplicates and the LLM decides whether to merge, update, or delete. This handles conflict resolution at write time.
  - **Adaptive recall:** `confidence_threshold_high = 0.8`, `confidence_threshold_low = 0.5`, `complex_query_threshold = 0.7`, `exploration_budget = 1`, `query_analysis_threshold = 200`. It runs one extra exploration pass only when confidence is low, which caps cost.
  - **`read_only` mode:** Blocks both saves and access-time updates. Use it when running shared memory as read-only; it also keeps recency scores from being polluted by reads alone.
  - **Storage resolution:** `model_post_init` bundles fields into a `MemoryConfig` and selects lancedb / qdrant-edge / a custom backend.

- **Implementation code:**
  [unified_memory.py (L76-L164)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L76-L164) · [unified_memory.py (L211-L256)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L211-L256)

- **Strengths:**
  - A single `remember/recall/forget` API. Developers don't have to agonize over "is this short-term or entity memory?"
  - Data isn't actually deleted, so there's no irreversible loss from mistaken forgetting.
  - Consolidation cleans up duplicates at write time, which lets upper layers simplify things like at-least-once delivery. (See PR #8142.)
- **Weaknesses:**
  - Both storing (inference, merging) and recall (deeper exploration) depend on LLM calls, so cost and latency are high.
  - With no physical deletion, storage and candidate sets keep growing.
  - The default LLM and embedder are tied to OpenAI, so initialization fails without a key.
  - Because an LLM infers scope, **the boundary itself is probabilistic**.
- **Good fit:** Crews/flows that need to reuse facts and preferences accumulated across many runs without designing a separate schema. Single-organization environments where a scope misclassification won't become a security incident.

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - PR #4420: Results are ranked by a *"composite score blending semantic similarity, recency, and importance -- not just vector distance"*.
    - PR #4420: ConsolidationFlow *"detects near-duplicate records and merges/updates/deletes them automatically"*.
    - PR #8142: *"delivery is at least once ... and memory consolidation normally merges the repeat"*.
    - `unified_memory.py` L112-115 comment: *"Recency score halves every N days (exponential decay)"*.
  - 🧠 **AI Code Inference:**
    - Implementing forgetting as decay rather than deletion avoids data-loss risk. The price is storage growth and recall noise.
    - `root_scope` is a **safeguard that wraps the LLM-inferred scope in a deterministic prefix**, so it can't contaminate another crew's area. It layers a deterministic boundary on top of probabilistic classification.
    - `_non_streaming_analysis_llm`, which copies the analysis LLM and sets `stream=False`, appears intended to keep the agent's streaming settings from leaking into the internal analysis path.
    - `exploration_budget = 1` looks like a cost guard: it keeps the benefits of adaptive recall while fixing the worst-case number of LLM calls.

---

### Approach C. Deep Agents — Layer long-term "procedural memory" (skills) and expose only what has been read to the working context

> This Deep Agents mechanism doesn't address remembering and forgetting conversational facts. It addresses a boundary problem: **when does long-term stored procedural knowledge (SKILL.md + linked tools) get promoted into the working context?** Read it as a case of designing **lazy loading**, the flip side of forgetting, from the perspective of "what should we keep out of context?"

- **Flow:**
  Load SKILL.md from the `sources` paths (base → user → project → team; for the same name, later sources override) → expose only skill names and descriptions in the system prompt (tools are not exposed) → when the agent calls the skill-read tool, `_find_skill_reads` detects it → build a `_plan_disclosure` from the read skill's `metadata.include_tools` → obtain actual tool instances via `_acall_resolver`/`_call_resolver` → include the disclosed tools in the next model call request

- **Key implementation details:**
  - **Scope layering:** Overrides apply in base → user → project → team order (last one wins). If Mem0's user/agent/run are "data ownership" scopes, this structure is a "policy precedence" scope.
  - **Input-defense constants:** `MAX_SKILL_FILE_SIZE = 10 * 1024 * 1024` (10MB, DoS protection), `MAX_SKILL_NAME_LENGTH = 64`, `MAX_SKILL_DESCRIPTION_LENGTH = 1024`, `MAX_SKILLS_LOAD_WARNINGS = 20`, `MAX_SKILL_LOAD_WARNING_LENGTH = 1000`. Only names and descriptions are always in the system prompt, so the 1024-character description limit effectively caps the "always-on exposure cost."
  - **`SkillToolResolver`:** Supports cases like MCP servers where tool names are only known at runtime. The resolver may run on every model call.

- **Implementation code:**
  [skills.py (L1-L98)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L1-L98) · [skills.py (L160-L202)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L160-L202) · [skills.py (L286-L320)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L286-L320)

- **Strengths:**
  - Initial context contains only the skill list, not tool schemas. This pays off in environments with dozens to hundreds of tools.
  - Policy overrides in org → team → project → individual order map naturally onto file layers.
  - Tools appear only after the skill is read, which reduces context-free tool calls.
- **Weaknesses:**
  - If the agent never notices a skill exists, its tools are never disclosed. Description quality is recall quality.
  - If resolver results aren't cached, every call may hit an external API.
  - If the resolver returns a different tool set within the same thread, the prompt cache breaks.
  - **"When do you hide a disclosed tool again?"** is a forgetting criterion that the collected data doesn't cover.
- **Good fit:** Internal operations agents with many tools and runbooks. Enterprise environments where team-level customization sits on top of org-wide common skills.

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - `skills.py` L8-13: *"Sources are loaded in order, with later sources overriding earlier ones when skills have the same name (last one wins). This enables layering: base -> user -> project -> team skills."*
    - `skills.py` L160-161: *"# Security: Maximum size for SKILL.md files to prevent DoS attacks (10MB)"*
    - PR #6552: Raised the problem that all tools linked to a skill were exposed from the start, wasting context and causing unnecessary tool calls → tools are declared via `metadata.include_tools` and disclosed only after the skill is read.
  - 🧠 **AI Code Inference:**
    - This pattern ties the "long-term memory → working memory" promotion to **an explicit agent action (reading the skill)**. It yields fewer false retrievals than similarity-based auto-injection, and the reason for each promotion is easy to trace.
    - The 64-character name and 1024-character description limits serve security, and also bound "the size of the always-exposed index."

---

### Approach D. LightRAG — Forget in long-term knowledge nodes through "size-threshold summarization" and "source-count caps (KEEP/FIFO)"

- **Flow:**
  Merge entities/relations extracted from a new document into existing nodes/edges (descriptions joined with `GRAPH_FIELD_SEP`) → if fragment count ≥ `DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE` or tokens > `DEFAULT_SUMMARY_MAX_TOKENS`, run LLM summarization (input cap `DEFAULT_SUMMARY_CONTEXT_SIZE`) → if the number of source_ids exceeds the limit, truncate by `DEFAULT_SOURCE_IDS_LIMIT_METHOD` → store file_path only up to `DEFAULT_MAX_FILE_PATHS` entries and mark the rest with a 'truncated' placeholder → `apply_relation_weight_floor` corrects weight to be no lower than the number of unique evidence items → on deletion: graph commit → delete tracking rows and commit → vector flush

- **Key implementation details:**
  - **Summarization triggers (two axes):** `DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE = 8` (fragment count), `DEFAULT_SUMMARY_MAX_TOKENS = 1200` (tokens). The summary target is `DEFAULT_SUMMARY_LENGTH_RECOMMENDED = 600`, and the summarization LLM's input cap is `DEFAULT_SUMMARY_CONTEXT_SIZE = 12000`.
  - **Source-forgetting caps:** `DEFAULT_MAX_SOURCE_IDS_PER_ENTITY = 200`, `DEFAULT_MAX_SOURCE_IDS_PER_RELATION = 200`, `DEFAULT_SOURCE_IDS_LIMIT_METHOD = 'KEEP'`. KEEP **retains the oldest**. New sources arriving after the cap is reached are discarded. FIFO does the opposite and pushes out the oldest sources.
  - **Display-field cap:** `DEFAULT_MAX_FILE_PATHS = 75`. Anything beyond is replaced with a 'truncated' placeholder.
  - **Delimiter:** `GRAPH_FIELD_SEP = '<SEP>'`. It can't be changed after data has been ingested.
  - **Evidence-based weight floor:** `relation_evidence_source_ids` counts unique evidence items, excluding placeholders. `apply_relation_weight_floor` keeps weight from dropping below that count.

- **Implementation code:**
  [constants.py (L39-L59)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L39-L59) · [constants.py (L87-L107)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L87-L107) · [utils_graph.py (L173-L239)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L173-L239)

- **Strengths:**
  - Incremental merging works without full re-indexing, and node size is bounded by thresholds.
  - Two trigger axes catch both the "many short fragments" and "few long fragments" patterns.
  - The evidence-count floor keeps manual edits from distorting the evidence trail.
- **Weaknesses:**
  - With the default KEEP, sources from the latest documents can be dropped. That's risky in freshness-sensitive domains.
  - LLM summarization can lose detail or blur conflicting information. Summarization is irreversible compression.
  - The delimiter can't be changed, so schema evolution is inflexible.
- **Good fit:** Long-running knowledge graphs where documents keep accumulating (internal wikis, postmortem archives, etc.).

- **Design-intent separation:**
  - 📌 **Developer Evidence:**
    - `constants.py` comment: KEEP retains the oldest entries, with fewer merge operations and faster performance.
    - `constants.py` comment: the file_path field is display-only and does not affect query performance.
    - `utils_graph.py` docstring: relation weight is the evidence count plus an optional manual boost, and negative weights are always invalid.
    - PR #3836: Under the previous ordering, a transient backend failure could leave a live object with no tracking rows, and as a result an entity referenced by other documents could be deleted.
  - 🧠 **AI Code Inference:**
    - Defaulting to KEEP is a trade-off that prioritizes **reduced write amplification** over freshness. A node at the cap rarely needs its source list updated again.
    - Forgetting applies differently to "facts" (description) and "sources" (source_id). Facts are compressed by summarization; sources are truncated by count. This asymmetry can produce unsupported claims: "still present in the summary, but the source is gone."

---

## 3. Tracing the Issue · PR Decision Process

### 3-1. Decision flow around forgetting mechanisms

```mermaid
flowchart LR
  subgraph Mem0
    M1["PR #910: store local SQLite chat history"] --> M2["messages table: immediately evict all but the latest 10 per scope"]
    M2 --> M3["No long-term memory decay → users work around it with repeated deletes"]
    M3 --> M4["PR #5494: add decay notice, OSS only points to the platform"]
  end
  subgraph CrewAI
    C1["Four separate memory types + vector-distance-centric search"] --> C2["PR #4420: single Memory + composite score + ConsolidationFlow"]
    C2 --> C3["PR #8142: lessons saved at-least-once, duplicates delegated to consolidation"]
    C3 --> C4["Limitation: no guarantee beyond 'normally merges'"]
  end
  subgraph LightRAG
    L1["Chunk tracking rows remain after entity/relation deletion"] --> L2["On re-insert, sources from the deleted generation resurface"]
    L2 --> L3["PR #3836: three steps: graph commit → delete tracking rows → vector flush"]
    L3 --> L4["Limitation: without tracking rows, relies on source_ids truncated by KEEP"]
  end
```

### 3-2. Decision flow around boundaries (Scope)

```mermaid
flowchart LR
  S1["Mem0: repeated scope-leak reports (comment cites #4490, #6277, #6655)"] --> S2["_strip_identity_keys: strip identity keys on both creation and update paths"]
  S2 --> S3["_reject_top_level_entity_params: force use of filters"]
  D1["Deep Agents: all skill tools exposed up front, wasting context"] --> D2["PR #6552: include_tools + disclose after read"]
  D2 --> D3["Review comment: possible misbehavior in deferred-tool identity comparison"]
```

#### Mem0 — PR [#910](https://github.com/mem0ai/mem0/pull/910) "[Improvement] Use SQLite for chat memory"
- 📌 **Developer Evidence:** The app needed local persistent storage for chat history, so the change refactored it onto SQLite. The goal was to use earlier Q&A as context in later questions. According to the input data, this change dates from the embedchain era and is a separate history from the current 10-row limit policy on the `messages` table.
- 🧠 **AI Code Inference:** The storage split of "short-term context in a local relational store, long-term facts in a vector store" appears to have continued from this point. However, the collected PR/Issue data says nothing explicit about when, or after what discussion, the 10-row cap was decided.

#### Mem0 — PR [#5494](https://github.com/mem0ai/mem0/pull/5494) "feat(memory): add OSS-to-Platform notices"
- 📌 **Developer Evidence:** The OSS version has no decay/temporal features, so users were working around this with repeated deletes. The PR added *"decay usage notice for repeated deletes / bulk deletes"* and a decay feature-error notice. A posthog >= 7.14.0 dependency was added.
- 🧠 **AI Code Inference:** This is a case where user behavior (repeated deletes) was read as **a signal of unmet forgetting needs**. From an engineering standpoint, long-term memory forgetting in OSS is a deliberately empty area. Teams adopting this library must implement TTL/decay themselves.

#### CrewAI — PR [#4420](https://github.com/crewAIInc/crewAI/pull/4420) "New Unified Memory System"
- 📌 **Developer Evidence:** The problem was the four-way split into ShortTerm/LongTerm/Entity/External and retrieval centered on vector distance. The PR replaced them with a single Memory, RecallFlow (adaptive deep recall), ConsolidationFlow (merge/update/delete of near-duplicates), and hierarchical scopes (MemoryScope, MemorySlice), and simplified `Crew.memory` to a single field. The remaining limitations are the dependence on LLM analysis and a new textual core dependency.
- 🧠 **AI Code Inference:** The paradigm shifted from "separate storage per tier" to "single storage + hierarchical scope paths + score-based forgetting." The boundary moved from physical tables to logical path prefixes.

#### CrewAI — PR [#8142](https://github.com/crewAIInc/crewAI/pull/8142) "fix(flow): learn from resumed human feedback and keep the reviewed output's type"
- 📌 **Developer Evidence:** Fixed a bug where lessons weren't learned from resumed human feedback. Lessons are saved before review is finalized, which makes delivery at-least-once, and duplicate handling is delegated with *"memory consolidation normally merges the repeat"*.
- 🧠 **AI Code Inference:** A case of **the memory tier's forgetting/merging being used to simplify the delivery-guarantee design of the upper workflow**. Conversely, if consolidation fails (for example, a rephrasing that scores below 0.85 similarity), the duplicate stays forever. The word choice "normally" itself acknowledges this uncertainty.

#### Deep Agents — PR [#6552](https://github.com/langchain-ai/deepagents/pull/6552) "feat(sdk): load a skill's tools only when the skill is read"
- 📌 **Developer Evidence:** To fix the context waste and unnecessary tool calls caused by exposing skill tools up front, the PR introduced a `metadata.include_tools` declaration and post-read disclosure. Combined with ProviderToolSearchMiddleware, deferred tools can also be disclosed without a search. A review (richardscarrott) pointed out that the resolver could misbehave when classifying already-bound deferred tools by identity comparison.
- 🧠 **AI Code Inference:** It defines the moment of promotion from long-term storage into working context by "explicit read action" instead of "similarity." This is another axis of memory-boundary design.

#### LightRAG — PR [#3836](https://github.com/HKUDS/LightRAG/pull/3836) "fix: clear chunk tracking on entity and relation deletion"
- 📌 **Developer Evidence:** After deletion, chunk tracking rows remained, so on re-insert the chunks of the deleted generation were reattached as sources. Under the previous ordering, a transient backend failure could leave a live object with no tracking rows, allowing an entity referenced by other documents to be deleted. Because each backend has different durability timing, the PR enforced the order graph commit → delete tracking rows and commit → vector flush.
- 🧠 **AI Code Inference:** It teaches that **"forgetting is not a single operation but a multi-store transaction."** If the order across graph, tracking table, and vectors goes wrong at any point, knowledge you thought was forgotten comes back like a zombie.

**Suggested search keywords for further research:** `mem0 run_id expiration`, `mem0 issue 4490 metadata user_id`, `crewai consolidation_threshold false merge`, `crewai recency_half_life`, `deepagents skill tool unload`, `lightrag SOURCE_IDS_LIMIT `_METHOD FIFO`, `lightrag force_llm_summary_on_merge`, `lightrag deletion tracking zombie entity`

---

## 4. Technical Comparison and Selection Criteria

### 4-1. Axis-by-axis comparison of the four designs

| Dimension | Mem0 | CrewAI | Deep Agents | LightRAG |
|---|---|---|---|---|
| **Primary tier addressed** | Short-term (session messages) + long-term (fact memory) | Short- to long-term unified (single Memory) | Long-term procedural knowledge → working-context promotion | Long-term knowledge graph (entities/relations) |
| **How boundaries are expressed** | Fixed fields `user_id`/`agent_id`/`run_id` (+`actor_id`) | Hierarchical scope paths (`root_scope` prefix + LLM-inferred sub-path) | File source layers (base → user → project → team) | Per document/chunk source (source_id) |
| **Who decides the boundary** | Caller specifies explicitly (deterministic); metadata path blocked | LLM inference (probabilistic) + `root_scope` (deterministic) | Configured sources order (deterministic) | Indexing pipeline (deterministic) |
| **Forgetting mechanism** | Physical deletion (short-term buffer eviction); long-term not provided in OSS | Score decay (30-day half-life) + LLM merging | Lazy loading (not exposed until read) | LLM summary compression + source-count truncation (KEEP/FIFO) |
| **Forgetting trigger** | Write time (same transaction) | Write time (consolidation) + read time (recency score) | Agent's explicit skill read | Merge-time thresholds (8 fragments / 1200 tokens / 200 sources) |
| **Reversibility** | Short-term eviction is irreversible; long-term changes traceable via history | Decay is reversible (data preserved); LLM merge/delete is irreversible | Fully reversible (original files kept) | Summarization and truncation are both irreversible |
| **LLM dependence** | Low (no LLM in boundaries or eviction) | High (extraction, scope inference, merging, deep recall) | Low (disclosure decision is rule-based) | Medium (only at summarization time) |
| **Typical failure modes** | Long-session context lost to the 10-message window; history lost via `:memory:` default | Boundary misclassification, false merge, unbounded storage growth | Tools never disclosed if skill descriptions are poor | Latest sources dropped by KEEP, facts blurred in summaries, zombie knowledge from wrong deletion order |
| **Auditability** | High (old/new/event/actor history) | No separate audit log found in the collected data | High (traceable via file diffs) | Medium (tracking-row based; some original sources lost after truncation) |
| **Multi-tenant suitability** | High (hard filter + payload index) | Low to medium (risky without `root_scope`) | N/A (policy-layer tool) | Low (document-source-centric rather than tenant-centric) |

### 4-2. If-Then architecture selection guide

- **If** multiple customers or users share one memory backend, and a leak is a security incident,
  **Then** the boundary must be deterministic. Enforce fixed identity fields as hard filters the Mem0 way, and strip identity keys from free-form metadata. Use LLM scope inference only for sub-classification **inside** the boundary, never to set the boundary itself.

- **If** you're in a domain where facts change often (infrastructure config, pricing, owners),
  **Then** recency decay alone isn't enough. By CrewAI's math, recency can subtract at most 0.3 from the score, so a stale fact with high semantic similarity keeps ranking near the top. Add write-time consolidation (update/delete) or explicit supersede links.

- **If** the cost of wrongly forgetting exceeds the cost of wrongly remembering (legal, medical records, audit response),
  **Then** default to score decay or soft delete instead of physical deletion, and always attach a history table to irreversible operations (LLM merges, summarization). Mem0's `history` structure is a good reference model.

- **If** regulation requires that data actually be erased on a deletion request (GDPR right to be forgotten, etc.),
  **Then** decay-based forgetting alone cannot meet the requirement. Provide a separate physical-deletion path, and specify the multi-store deletion order of graph → tracking rows → vectors, as in LightRAG PR #3836.

- **If** you have dozens of tools and runbooks and the prompt is bloating,
  **Then** apply Deep Agents-style lazy disclosure. Keep only names and descriptions (capped at 1024 characters) always exposed, and disclose tools when the skill is read. You'll have to design your own policy for hiding disclosed tools again.

- **If** you run a long-lived knowledge base where documents keep accumulating on the same entities,
  **Then** trigger summarization with LightRAG-style two-axis thresholds (fragment count + tokens). If freshness matters, choose `FIFO` over `KEEP`, and add a step that verifies the claims remaining in the summary still match the source list.

- **If** your LLM call budget is tight,
  **Then** take the LLM off the write path. A short-term buffer with rule-based eviction (Mem0) plus a long-term tier that summarizes only when a threshold is crossed (LightRAG) is easier to cost-forecast than CrewAI-style LLM analysis on every write.

---

## 5. Applying It to Your Project (Experiment Design)

### 5-1. Realistic domain scenario

Assume an **internal SRE incident-response (RCA) agent**.

- Users: 8 teams including payments, search, and infrastructure. Each team runs different services and runbooks.
- Memory requirements:
  - **Short-term:** The current incident chat thread (average 40–120 turns).
  - **Working:** Hypotheses confirmed in this incident, causes ruled out, and commands executed (per `run_id`; summarized after the incident closes and promoted to the long-term tier).
  - **Long-term:** Per-team infrastructure facts ("the payments DB is in ap-northeast-2"), past postmortem knowledge, recurring failure patterns.
  - **Procedural:** Per-team runbooks and roughly 120 linked diagnostic tools.
- Representative failure scenarios: The payments DB migrated regions three weeks ago, but the agent still investigates the old region (stale recall). During a search-team incident, a payments-team internal endpoint appears in the response (scope leakage).

### 5-2. Experiment groups

| Group | Configuration | Reference design |
|---|---|---|
| **A. Baseline** | Store all messages and facts in a single vector collection and recall via semantic-similarity top-k (k=8). No scope filter, no forgetting, no deduplication. All 120 tools are exposed in the system prompt. | The "put every conversation in a vector DB" approach |
| **B. Hard scope + rule-based forgetting** | Enforce `team_id` (acting as the user scope) and `run_id` as hard filters, and strip identity keys from metadata. The short-term buffer immediately evicts all but the most recent N per scope (N parameter-swept over 10/30/60). Record every long-term change in a history table. | Mem0 |
| **C. Unified memory + decay/merge** | Wrap a single store with `root_scope=/team/<team_id>` and let the LLM infer sub-scopes. Apply the composite score (0.5/0.3/0.2, 30-day half-life) and consolidation (threshold 0.85, limit 5). | CrewAI |
| **D. Hybrid** | ① Boundary: B's deterministic hard scope. ② Short-term: the most recent N per scope, with overflow compressed into one summary. ③ Working: `run_id` memory is summarized by an LLM at incident close and promoted to the long-term tier, with originals on a 14-day TTL. ④ Long-term facts: consolidation, plus on update tag the previous fact with `superseded_by` and hard-exclude it from recall candidates (exclusion, not decay). ⑤ Long-term knowledge graph: summarization triggers at 8 fragments / 1200 tokens, FIFO source cap. ⑥ Procedural: disclose tools after skill read, reset the disclosed list at incident close. All irreversible operations are recorded in history. | Mem0 + CrewAI + LightRAG + Deep Agents |

### 5-3. Metrics

| Category | Metric | How to measure |
|---|---|---|
| Security | **Cross-scope leakage rate** | Plant a unique canary string (a fake endpoint) per team in long-term memory, and count how often it appears in other teams' session responses and recalled contexts. Target is zero. |
| Accuracy | **Stale recall rate** | Inject 50 "fact update events" (region migrations, owner changes, etc.), then measure the fraction of related queries whose top-k includes the retired fact. |
| Accuracy | **Golden recall@k / evidence consistency** | Over 200 golden queries drawn from past postmortems, measure the recovery rate of the correct evidence, and the fraction of summary claims not backed by sources. |
| Diversity | **Top-k duplicate ratio** | After deliberately injecting at-least-once retries, measure the fraction of near-duplicates (cosine ≥ 0.95) within top-k. |
| Forgetting quality | **False merge rate / wrongful forgetting rate** | Of the items removed by consolidation or eviction, the fraction a human reviewer judges as "information that was needed." |
| Cost | **Prompt tokens per turn, LLM calls per write** | Recorded broken down by short-term buffer, tool schemas, and recalled context. |
| Performance | **Recall p95 latency, storage growth rate** | Daily row count and byte growth over a 30-day replay. |
| Task outcome | **RCA accuracy, number of unnecessary tool calls** | Root-cause identification accuracy and the number of irrelevant diagnostic tool calls in a replay of past incidents. |

### 5-4. Hypotheses

- **H1 (Boundary):** B and D will show zero leakage, A will show measurable leakage, and C will have near-zero cross-team leakage thanks to `root_scope`, but will still show within-team sub-scope misclassification.
  - 🧠 **AI Code Inference:** In C, the prefix is deterministic and the sub-path is probabilistic. Cross-team leakage is blocked, but we expect misclassification to still hurt in-team recall quality.
- **H2 (Stale facts):** C will have lower stale recall than A, but retired facts will still stay near the top for queries with high semantic similarity. D will cut stale recall to half or less of C's through supersede exclusion.
  - Basis: the calculation that decay can subtract at most 0.3 from the score (Chapter 2, Approach B).
- **H3 (Duplicates):** C and D will have significantly lower top-k duplicate ratios than A and B, but duplicates phrased differently (similarity < 0.85) will remain.
  - 📌 **Developer Evidence:** The wording *"normally merges"* in PR #8142 suggests this is not a guarantee.
- **H4 (Cost):** D will cut per-turn tokens substantially versus A thanks to lazy tool disclosure, and will use fewer LLM calls per write than C (because short-term buffer eviction and graph summarization are threshold-based).
- **H5 (Trade-off):** In B, N=10 will lower RCA accuracy in long incidents (100+ turns), and D's "eviction + summary" combination will recover that loss.

> **Experiment tip:** Replay 30 days of real incident logs in chronological order, and deliberately inject fact-update events. Forgetting quality can't be measured with a static benchmark; it only shows up in a **replay with a time axis**.

---

## 6. Applicability and Remaining Limitations

### 6-1. Edge cases

- **Decay is not deletion.** If you rely only on CrewAI-style score decay, you can't satisfy regulatory deletion requests. The data stays as is, and any other query can bring it back to the top at any time.
- **False merges in consolidation.** Different facts that look alike on the surface, such as "the payments DB is in ap-northeast-2" and "the payments cache is in ap-northeast-2," can be merged into one if similarity exceeds 0.85. If the LLM decides to delete, there's nothing to roll back to.
  - 🧠 **AI Code Inference:** Within the CrewAI code we collected, we couldn't find any audit mechanism that records state before and after a merge. It's safer to bolt on a separate layer that records old/new, like Mem0's `history`.
- **The freshness paradox of KEEP.** Under LightRAG's default `KEEP`, the more "popular" an entity is (more than 200 sources), the less its latest documents are reflected in sources. The most frequently referenced knowledge ends up updated the latest.
- **Boundaries exist, but per-boundary lifetime policies don't.** Mem0 distinguishes `run_id` but provides no run-scope expiry logic. To keep working memory from piling up forever like long-term memory, you have to write your own TTL job.
- **Default-value traps.** Mem0's `db_path = ':memory:'` loses the audit history on restart. CrewAI's default LLM/embedder fails to initialize without an OpenAI key. Explicitly override all defaults before a production deployment.
- **One-way tool disclosure.** The collected data has no criterion for when Deep Agents hides a previously disclosed tool again. In a long session, eventually every tool may be disclosed and the benefit of lazy loading disappears. If the resolver returns a different set on each call, the prompt cache also breaks.

### 6-2. Production checklist

1. **[Boundary] Are identity keys injected by the authentication layer, not by the caller?**
   Extract `user_id`/`team_id` from the request token and enforce them as hard filters, and strip identity keys from free-form metadata on **both** the creation and update paths. Confirm you've created vector-store payload indexes on scope fields. Remember also that local Qdrant doesn't create them.
2. **[Forgetting] Is "cap + trigger + reversibility" documented per tier?**
   Define it in a table: short-term (N items, write time, irreversible), working (TTL, at close, promote after summarization), long-term (decay/supersede, read time, reversible), knowledge graph (thresholds, merge time, irreversible). Any tier with "no cap" is a candidate for a cost blow-up.
3. **[Audit] Does every irreversible operation (LLM merge, delete, summarize) leave old/new history?**
   Put the history store on a persistent path, and prepare a migration strategy that copies the intersecting columns inside a transaction, like Mem0's `_migrate_history_table`.
4. **[Deletion consistency] Is the multi-store deletion order fixed, and is retry idempotent on mid-way failure?**
   As LightRAG PR #3836 teaches, specify the order across stores with different durability timing, such as "graph commit → delete tracking rows and commit → vector flush." Add a regression test that deletes and then re-inserts, to make sure zombie knowledge doesn't come back.
5. **[Observability] Are you continuously measuring forgetting quality?**
   Run dashboards for canary-based leakage checks, stale-recall sampling after fact-update events, and periodic human review of consolidation merge results. Monitor users' repeated-delete patterns as a signal of "unmet forgetting needs," as in Mem0 PR #5494.

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "How would you decide between physical deletion and score decay for forgetting?"

**Model line of reasoning:**
1. **Define the cost asymmetry first.** Ask which is larger: the cost of wrongly forgetting or the cost of wrongly remembering. If wrongly forgetting costs more, use decay (reversible); if wrongly remembering costs more, deletion or exclusion is right.
2. **Point out the mathematical limit of decay.** In a weighted-sum structure, there's a ceiling on how much score recency can subtract (at most 0.3 in CrewAI). So decay only "down-ranks" and cannot **exclude** a retired fact. When a fact is explicitly updated, you need supersede-based hard exclusion.
3. **Check regulatory requirements.** If you must honor deletion requests, a physical deletion path is required, separate from decay.
4. **Conclusion:** Say you'd **separate mechanisms by trigger**: "decay by default, supersede exclusion for explicit updates, multi-store physical deletion for regulatory requests." A design that tries to handle all forgetting with one mechanism is the riskiest.

### Q2. "Letting an LLM infer memory scope improves developer experience, but can you use it in a multi-tenant environment?"

**Model line of reasoning:**
1. **Distinguish the determinism requirements of the boundary.** A tenant boundary is a security boundary, so it must not be probabilistic. Even at 99.9% LLM classification accuracy, the remaining 0.1% is a leak.
2. **Compromise with layering.** As with CrewAI's `root_scope`, enforce the outer boundary with a deterministic prefix, and allow LLM inference only for sub-classification inside it (topic, category). Even when misclassification happens, the damage is limited to recall quality within the tenant.
3. **Close the input paths.** Citing the case where Mem0 went through three issues (#4490, #6277, #6655) before adding identity-key stripping to both the creation and update paths, argue that you must audit every path through which identifiers can enter (metadata, top-level kwargs).
4. **Trade-off:** A deterministic boundary gives up schema flexibility (you must map hierarchical scopes like org/team yourself). For a security boundary, that cost is worth paying.

### Q3. "Is it fine to delegate deduplication to consolidation and have upper layers save at-least-once?"

**Model line of reasoning:**
1. **Acknowledge the upside.** As in CrewAI PR #8142, it simplifies the delivery-guarantee design of the upper workflow. Implementing exactly-once in a distributed environment is very expensive.
2. **Be precise about the level of guarantee.** Consolidation depends on a similarity threshold (0.85) and an LLM judgment, so it's probabilistic. Repeats with different phrasing remain, and different facts with similar phrasing can be wrongly merged. The developers themselves wrote "normally."
3. **Offer mitigations.** Remove exact duplicates first with rules, using a deterministic idempotency key at save time (e.g., `run_id + step_id + content_hash`), and leave only semantic near-duplicates to consolidation. Keep merge results in history so false merges can be recovered.
4. **Conclusion:** The key is a **separation of responsibility**: "semantic duplicates go to the LLM, mechanical duplicates go to a deterministic key."

### Q4. "How would you manage entities in a long-term knowledge graph whose sources keep growing? KEEP or FIFO?"

**Model line of reasoning:**
1. **Compare the cost structure of the two policies.** KEEP rarely updates the source list once the cap is reached, so write amplification is small and it's fast (per the LightRAG comment). FIFO preserves freshness but has to rewrite the list on every merge.
2. **Map them to the domain.** FIFO suits domains where the latest is the right answer, like infrastructure config or policy documents; KEEP suits domains where early evidence matters, like academic citations. For an RCA agent, I'd pick FIFO.
3. **Point out the asymmetric forgetting problem.** The description is compressed by summarization while source_ids are truncated by count, so you can get unsupported claims: "still in the summary, but the source is gone." Propose a verification step at summarization time that checks each claim against the remaining sources, or archiving truncated sources to cold storage.
4. **Connect it to deletion consistency.** Once sources are truncated, reference decisions at deletion time depend more on tracking rows. Close by citing LightRAG PR #3836's fixed deletion order and stressing that "forgetting is not a single operation but a multi-store transaction."

> **Interview takeaway:** A senior interview doesn't want "which library is best." It wants you to decompose the problem along three axes: **boundary (deterministic vs. probabilistic), forgetting mechanism (deletion vs. decay vs. compression vs. lazy loading), and trigger (write vs. read vs. threshold)**, and to explain what each choice trades away among cost, accuracy, reversibility, and security.
