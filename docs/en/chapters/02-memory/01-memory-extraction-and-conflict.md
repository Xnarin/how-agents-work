---
chapter: "02"
chapter_title: "Memory"
problem_id: "02-01"
title: "How to Extract Reusable Memories Across Sessions and Resolve Conflicts"
repos: [mem0, crewai, lightrag, deepagents]
tags: [memory-extraction, conflict-resolution, consolidation, add-only, composite-scoring, knowledge-graph-merge]
---

# Chapter 02. Memory — Problem 01. How to Extract Reusable Memories Across Sessions and Resolve Conflicts

> **Core question:** What should an agent remember, and when should it forget?

## 1. Problem Statement

An agent with long-term memory repeats three steps: pick out information worth remembering from a conversation, compare it against existing memories, and write it to storage. Most problems show up in the second step.

**Typical triggering conditions**

| Situation | Example | Consequence if left unaddressed |
|---|---|---|
| Preference change | 3 weeks ago: "likes cheese pizza" → today: "I've cut out cheese lately" | Both facts get retrieved. The LLM decides differently each time which one to trust, so responses become non-deterministic. |
| Project rule revision | "Tests use Jest" → after migration, "Standardize on Vitest" | The agent generates code against the retired rule. Reviewers keep making the same comment. |
| Duplicate failure lessons | The lesson "check the DB migration before deploying" is saved again on every retry | Top-k slots fill up with the same lesson. Other important memories get pushed out of context. |
| Speaker mix-up | The assistant says "I prefer Python" | "Prefers Python" is wrongly recorded in the user profile. Every later session is contaminated. |
| Retries / at-least-once storage | The same lesson is saved twice on the human-feedback resume path | Without deduplication, storage grows linearly. |

**How this turns into failures**
- **Accuracy degradation:** Conflicting facts enter the same context. The model either picks one or blends the two into a hallucination.
- **Cost blow-up:** If every write hands conflict resolution to an LLM, each message costs one extraction call plus one resolution call, so at least 2 LLM calls. Leaving duplicates in place also inflates retrieval-context tokens.
- **Permanent loss:** If the conflict-resolution LLM wrongly issues a DELETE, there is nothing to recover from. Without an audit history, you can't even tell what disappeared.

At its core, this problem is a design choice: **"Do you perform destructive writes (overwrite/delete) at write time, or defer them to read time or asynchronous cleanup?"** The four open-source projects below each picked a different point on this axis.

---

## 2. Anatomy of Each Open-Source Approach

### Approach A. Mem0 — Atomic fact extraction + LLM ADD/UPDATE/DELETE/NONE decisions, then a shift to ADD-only

Mem0 popularized the "textbook two-stage pipeline" for this problem. It is also instructive that it is now moving away from that pipeline.

- **Flow (legacy two-stage):**
  `messages → parse_messages → select per-speaker extraction prompt (USER_/AGENT_MEMORY_EXTRACTION_PROMPT) → parse {"facts": [...]} (remove_code_blocks / extract_json) → search similar existing memories → map to integer IDs and inject into DEFAULT_UPDATE_MEMORY_PROMPT → LLM returns a per-item event (ADD/UPDATE/DELETE/NONE) → vector store insert/update/delete → add_history records old/new`
- **Flow (V3, after PR #4811):**
  `messages → additive-only extraction via ADDITIVE_EXTRACTION_PROMPT (generate_additive_extraction_prompt) → entity linking via extract_entities → store (ADD events only) → at search time, combine BM25 + entity + vector scores via score_and_rank`

- **Key implementation details:**
  1. **A storage filter at the extraction stage.** `FACT_RETRIEVAL_PROMPT` casts the LLM as a "Personal Information Organizer." It restricts output to 7 categories (preferences, personal details, plans, health, occupation, etc.) and fixes the output schema to `{"facts": [list of strings]}`. Few-shot examples teach it to return an empty list `[]` for greetings and general knowledge ("There are branches in trees"). In other words, **"what to remember" is solved by a prompt-level classifier**.
  2. **Speaker separation.** `USER_MEMORY_EXTRACTION_PROMPT` forces facts to be generated from user messages only. It states explicitly that mixing in assistant or system messages is "PENALIZED". The agent's own traits and capabilities are extracted by a separate `AGENT_MEMORY_EXTRACTION_PROMPT`.
  3. **Conflict resolution rules.** The rules in `DEFAULT_UPDATE_MEMORY_PROMPT` are:
     - For semantically equivalent facts, keep the one with "the most information." UPDATE only when the new one carries more information.
     - On UPDATE, "keep the same ID." The rule "do not generate any new ID" blocks ID hallucination.
     - In the prompt examples, existing memory IDs are shown as integers like `'0'` and `'1'`.
  4. **Audit history.** Every change is recorded in a SQLite `history` table. Columns are `memory_id, old_memory, new_memory, event, is_deleted, actor_id, role`. `get_history(memory_id)` replays the change history in `created_at ASC` order. If the schema differs, `_migrate_history_table` renames the old table and copies only the intersecting columns inside a transaction.
  5. **The boundary between short-term buffer and long-term memory.** For each session scope, `save_messages` immediately DELETEs rows that fall outside `ORDER BY created_at DESC LIMIT 10`, in the same transaction. Long-term memory lives in the vector store; the 10 most recent messages live in the SQLite `messages` table.
  6. **No forgetting (decay) in OSS.** When it detects repeated or bulk deletion patterns, a notice hook such as `detect_decay_usage_from_delete` merely points users to a platform feature.

- **Implementation code:**
  - Extraction: [prompts.py (L15-L60)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L15-L60) · [prompts.py (L63-L121)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L63-L121) · [prompts.py (L124-L174)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L124-L174) · [enums.py (L4-L7)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/enums.py#L4-L7)
  - Conflict resolution / V3 transition: [prompts.py (L176-L234)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L176-L234) · [main.py (L17-L24)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L17-L24) · [main.py (L61-L61)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L61-L61)
  - Audit history, short-term buffer, decay notice: [storage.py (L20-L100)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L20-L100) · [storage.py (L150-L225)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L150-L225) · [storage.py (L257-L296)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L257-L296) · [storage.py (L298-L320)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L298-L320) · [main.py (L28-L50)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L28-L50)

- **Pros**
  - Storing atomic facts keeps retrieval units small and duplicate comparison easy.
  - Speaker separation blocks, at the prompt stage, incidents where assistant utterances contaminate the user profile.
  - The `history` table provides a consistent audit and recovery trail regardless of vector store type (15+ adapters).
  - ADD-only mode eliminates, at the write path, the risk of an LLM misjudgment wrongly deleting existing memories.
- **Cons**
  - The legacy approach needs extraction plus resolution on every write, so at least 2 LLM calls.
  - "Keep the one with more information" is a subjective criterion, so verdicts can wobble on identical input.
  - Under ADD-only, conflicting facts accumulate. Responsibility for resolving contradictions shifts to the retrieval/ranking stage and to a separate consolidation step.
  - According to the analysis data, the date in the extraction prompt is baked in via an f-string at module load time. In a long-running process, the date can become stale.
  - The short-term buffer size of 10 is hardcoded, and the default `db_path` is `':memory:'`, so history disappears on restart.
- **Where it fits:**
  - **Legacy UPDATE approach:** personalized assistants where preferences change often and "one latest state" matters
  - **ADD-only approach:** environments where memory loss is fatal and long-term history must be preserved

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - prompts.py L67-68: "GENERATE FACTS SOLELY BASED ON THE USER'S MESSAGES ... YOU WILL BE PENALIZED IF YOU INCLUDE INFORMATION FROM ASSISTANT OR SYSTEM MESSAGES"
    - prompts.py L62: "Enhanced version based on platform implementation"
    - prompts.py L217: "keep the fact which has the most information."
    - prompts.py L221-222: "while updating you have to keep the same ID ... do not generate any new ID."
    - storage.py L279-281: "Evict old messages beyond the most recent 10 for this scope. Wrapped in a derived table to force SQLite to materialize the ORDER BY before the outer NOT IN evaluates it."
    - PR #4811 adopts "ADD-only extraction, entity linking, multi-signal retrieval" and lists "ADD-only events" as an OSS breaking change.
    - PR #5494 added a "decay usage notice for repeated deletes / bulk deletes."
  - 🧠 **AI Code Inference:**
    - Showing integer IDs (`'0'`, `'1'`) instead of real UUIDs appears intended to reduce LLM ID hallucination and token waste.
    - Splitting prompts by speaker appears designed to make "whose memory is this?" unambiguous in multi-agent and role-play settings.
    - The ADD-only switch reads as a **trade-off that removes destructive writes from the write path**. Contradiction resolution is deferred to read-time multi-signal ranking and asynchronous consolidation (`/mem0-dream`).
    - Evicting the short-term buffer at write time is the simplest way to guarantee an upper bound without a separate GC job.

---

### Approach B. CrewAI — Unified Memory with LLM analysis on save + near-duplicate consolidation at similarity ≥ 0.85 + composite-score recall

In PR #4420, CrewAI merged its four memory types (ShortTerm/LongTerm/Entity/External) into a single `Memory` class. It resolves conflicts by **"picking only near neighbors before saving and merging them with an LLM"**, and handles forgetting through **"recency-score decay instead of deletion."**

- **Flow:**
  `remember() → extract_memories_from_content (LLM infers scope/category/importance) → nest scope under root_scope (e.g. '/crew/research/<inferred_scope>') → compare against up to consolidation_limit (5) existing records with similarity ≥ consolidation_threshold (0.85) and merge/update/delete (ConsolidationFlow) → submit via _submit_save to a max_workers=1 background pool (contextvars copied)`
  `recall() → compute_composite_score → if confidence < confidence_threshold_low (0.5), run deeper exploration up to exploration_budget (1) (RecallFlow)`

- **Key implementation details:**
  1. **Composite score.** The weights are `semantic_weight = 0.5`, `recency_weight = 0.3`, `importance_weight = 0.2`. Recency is exponential decay with `recency_half_life_days = 30`. Conceptually, you can read it as:
     `score ≈ 0.5·sim + 0.3·0.5^(age_days/30) + 0.2·importance`
     The exact formula shape is AI inference; the weights and half-life values were confirmed from the code fields.
  2. **Consolidation trigger.** Only records with similarity ≥ `consolidation_threshold = 0.85` become candidates, capped at `consolidation_limit = 5`. That is, the LLM decides merge/update/delete **only over the 5 nearest neighbors, not the entire memory**.
  3. **Recall confidence branching.** Adaptive deep recall is controlled by `confidence_threshold_high = 0.8`, `confidence_threshold_low = 0.5`, `complex_query_threshold = 0.7`, `query_analysis_threshold = 200`, and `exploration_budget = 1`.
  4. **Isolation mechanisms.**
     - `root_scope` forces LLM-inferred scopes under a per-crew prefix.
     - `read_only` mode blocks saving and access-time updates.
     - `model_post_init` bundles the fields into `MemoryConfig` and resolves the storage backend (lancedb / qdrant-edge / custom).
  5. **Tolerate duplicates, merge afterward.** PR #8142 saves human-feedback lessons *before* review is finalized, choosing at-least-once delivery. Duplicates produced by retries are delegated to consolidation.

- **Implementation code:** [unified_memory.py (L76-L164)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L76-L164) · [unified_memory.py (L211-L256)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L211-L256)

- **Pros**
  - A single remember/recall/forget API removes the design burden of deciding "which memory type does this go into."
  - Thanks to recency decay, even when conflicting facts coexist, **recent facts naturally rise to the top.** A "de facto update" happens without explicit deletion.
  - The 0.85 threshold and limit of 5 narrow the consolidation scope and bound the LLM input size.
  - Pairing at-least-once with consolidation keeps the write path simple.
- **Cons**
  - Both saving (analysis + consolidation) and recall (deep exploration) depend on LLM calls.
  - Score decay doesn't delete data, so storage keeps accumulating.
  - **Sentences with opposite meanings may have embedding similarity below 0.85.** For example, "likes cheese" and "quit cheese" may fail to become consolidation candidates and coexist.
  - The default LLM/embedder is tied to OpenAI, so initialization fails without a key.
- **Where it fits:** Multi-agent crews/flows that reuse lessons and preferences across runs without a dedicated schema. Especially suited to environments with many retry/resume paths where duplicate writes are unavoidable.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - PR #4420: results are ranked by a "composite score blending semantic similarity, recency, and importance -- not just vector distance". ConsolidationFlow "detects near-duplicate records and merges/updates/deletes them automatically".
    - PR #8142: "delivery is at least once ... and memory consolidation normally merges the repeat"
    - unified_memory.py field comment (within L76-L164): "Recency score halves every N days (exponential decay)"
  - 🧠 **AI Code Inference:**
    - Implementing forgetting as score decay rather than deletion avoids the risk of data loss. The price is storage growth and recall noise, and the design accepts both.
    - `root_scope` is **a device that draws a trust boundary with a structural prefix**, so that LLM-inferred scopes don't contaminate another crew's area.
    - `_non_streaming_analysis_llm`, which copies the analysis LLM with `stream=False`, appears intended to keep the agent's streaming settings from leaking into internal JSON analysis.
    - The PR wording "normally merges" is the developers themselves acknowledging that merging is probabilistic.

---

### Approach C. LightRAG — Entity-level incremental merging + LLM summarization with dual triggers (fragment count / tokens) + source_id cap (KEEP/FIFO)

LightRAG is not conversational memory; it is a **document knowledge graph**. But it solves the same problem — "how do you merge, and what do you discard, when new information about the same subject keeps arriving?" — at the level of entity/relation keys. Unlike Mem0 and CrewAI, it doesn't "adjudicate" conflicts; it **"accumulates and summarizes at a threshold."**

- **Flow:**
  `extract entities/relations from a new document → merge with existing nodes/edges under the same key (concatenate descriptions with GRAPH_FIELD_SEP='<SEP>') → if fragment count ≥ DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE (8) or tokens > DEFAULT_SUMMARY_MAX_TOKENS (1200), run LLM summarization (input cap DEFAULT_SUMMARY_CONTEXT_SIZE=12000, recommended length 600) → if source_id count > 200, truncate per the KEEP policy → store at most 75 file_path entries and replace the rest with a 'truncated' placeholder → apply_relation_weight_floor corrects weight to ≥ number of unique evidence sources`
  Deletion follows the order `graph commit → delete chunk-tracking rows and commit → vector flush` (PR #3836).

- **Key implementation details:**
  1. **Dual summarization triggers.**
     - `DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE = 8` is the fragment-count criterion.
     - `DEFAULT_SUMMARY_MAX_TOKENS = 1200` is the token criterion.
     - Exceeding either one fires LLM summarization. The summarization input is capped at `DEFAULT_SUMMARY_CONTEXT_SIZE = 12000` tokens, and the recommended output length is `DEFAULT_SUMMARY_LENGTH_RECOMMENDED = 600`.
  2. **Source-forgetting policy.** `DEFAULT_MAX_SOURCE_IDS_PER_ENTITY = 200`, `DEFAULT_MAX_SOURCE_IDS_PER_RELATION = 200`, `DEFAULT_SOURCE_IDS_LIMIT_METHOD = 'KEEP'`. KEEP retains the oldest sources. Choosing FIFO keeps the newest.
  3. **Evidence-based weight floor.** `relation_evidence_source_ids` counts unique evidence sources, excluding placeholders. `apply_relation_weight_floor` adjusts the relation weight to be at least that count. Negative weights are always invalid.
  4. **Durable ordering for deletion.** If you delete the tracking rows first, a transient backend failure leaves an object with no tracking rows. That can then cause entities referenced by other documents to be deleted too. So a three-step order is enforced.
  5. **Immutable constant.** `GRAPH_FIELD_SEP` cannot be changed after data has been loaded.

- **Implementation code:** [constants.py (L39-L59)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L39-L59) · [constants.py (L87-L107)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L87-L107) · [utils_graph.py (L173-L239)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L173-L239)

- **Pros**
  - No LLM adjudication on every write. It accumulates plain strings and summarizes **only when a threshold is exceeded**, so LLM calls are batched.
  - Merging by entity key makes duplicate detection deterministic. The same name means the same node.
  - The evidence-count weight floor keeps manual edits from distorting the evidence.
  - Cleaning up source tracking on deletion prevents "deleted memories resurrecting on re-insert."
- **Cons**
  - Summarization can smear conflicting information into one paragraph. For example, "A uses X" and "A deprecated X" can end up in the same summary.
  - The KEEP default discards evidence from the newest documents. **There is no "latest information wins" rule.**
  - If entity name normalization fails, the same subject splits into separate nodes.
- **Where it fits:** Long-lived knowledge bases such as internal wikis, runbooks, and incident reports, where documents keep accumulating and "what is the evidence" matters more than "what is the latest."

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - constants.py comments: KEEP retains the oldest entries and involves less merge work, so it is faster. The file_path field is for display only and does not affect query performance.
    - utils_graph.py docstring: a relation's weight is the evidence count plus an optional manual boost, and negative weights are always invalid.
    - PR #3836: under the previous order, a transient backend failure could leave a live object with no tracking rows, which could delete entities referenced by other documents.
  - 🧠 **AI Code Inference:**
    - Defaulting to KEEP rather than FIFO is a trade-off that prioritizes reduced write amplification over information freshness.
    - Using two axes for the summarization trigger — fragment count (8) and tokens (1200) — seems meant to catch both cases: many short fragments piling up, and a few long fragments piling up.
    - This design **delegates conflicts in bulk to the summarization LLM instead of adjudicating them one by one**. Adjudication cost drops, but contradiction-handling quality becomes dependent on the summarization prompt.

---

### Approach D. Deep Agents — "Last one wins" source layering for procedural memory (Skills) + revealing tools only after reading

> ⚠️ **Scope note:** Deep Agents' loading mechanism is not a device for *extracting* facts from conversations. It loads **procedural long-term memory** — human-authored SKILL.md files — and controls their disclosure. Its only point of contact with this problem is that **"when memories with the same name conflict across multiple sources, they are resolved by deterministic priority."** It is included in the comparison only from that angle.

- **Flow:**
  `load SKILL.md from sources paths in order (base → user → project → team) → skills with the same name are overridden by later sources → only names/descriptions are exposed in the system prompt → when the agent calls a skill-read tool, _find_skill_reads detects it → _plan_disclosure via metadata.include_tools → _acall_resolver/_call_resolver (SkillToolResolver) obtains the actual tools → tools included in the next model call`
- **Key implementation details:**
  - Conflict resolution is **deterministic by source priority**, with no LLM adjudication. The rule is "later sources overriding earlier ones (last one wins)".
  - The load-time defensive constants are:
    - `MAX_SKILL_FILE_SIZE = 10 * 1024 * 1024` (10MB, DoS prevention)
    - `MAX_SKILL_NAME_LENGTH = 64`
    - `MAX_SKILL_DESCRIPTION_LENGTH = 1024`
    - `MAX_SKILLS_LOAD_WARNINGS = 20`
    - `MAX_SKILL_LOAD_WARNING_LENGTH = 1000`
- **Implementation code:** [skills.py (L1-L98)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L1-L98) · [skills.py (L160-L202)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L160-L202) · [skills.py (L286-L320)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L286-L320)
- **Pros:**
  - Conflict resolution is fully deterministic and costs nothing (no LLM calls).
  - Governance can be expressed structurally, e.g. team rules overriding user rules.
  - Tools aren't exposed before the skill is read, which saves initial context.
- **Cons:**
  - Replacement is **whole-skill by name**, so partial conflicts inside a skill (where only some rules changed) aren't handled.
  - It only handles human-authored memory and doesn't automatically extract or update from conversations.
  - The resolver runs on every model call, so there is latency without caching. If the returned tools change, the prompt cache breaks.
- **Where it fits:** When **human-curated procedural memory** such as project rules and runbooks needs base/project/team priority layering.
- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - skills.py L8-13: "Sources are loaded in order, with later sources overriding earlier ones when skills have the same name (last one wins). This enables layering: base -> user -> project -> team skills."
    - skills.py L160-161: "# Security: Maximum size for SKILL.md files to prevent DoS attacks (10MB)"
    - PR #6552: reveals the `metadata.include_tools` tools only after the skill has been read.
  - 🧠 **AI Code Inference:**
    - Unlike automatically extracted memory (Mem0, CrewAI), this reads as a design judgment that **for high-trust, human-authored memory, deterministic priority is a better fit than LLM adjudication**.
    - Progressive disclosure also helps reduce confusion in tool selection.

---

## 3. Tracing the Issue · PR Decision Process

### 3-1. Mem0: "Write-time LLM adjudication" → "ADD-only + read-time ranking + asynchronous dream"

```mermaid
flowchart LR
  A["Legacy: LLM decides ADD/UPDATE/DELETE/NONE"] --> B["Limitation: a wrong DELETE means permanent loss, plus an extra LLM call per write"]
  B --> C["PR #4811: ADD-only extraction + entity linking + multi-signal retrieval"]
  C --> D["Contradiction resolution moves to read-time score_and_rank"]
  D --> E["PR #5459: /mem0-dream plugin consolidation"]
  E --> F["Remaining limitation: dream exists only in the TS plugin, not implemented in core"]
  B --> G["PR #5494: Notice for missing OSS decay"]
```

- **[PR #4811 — docs: new algorithm migration guides + memory evaluation](https://github.com/mem0ai/mem0/pull/4811)**
  - 📌 **Developer Evidence:**
    - The new algorithm adopts ADD-only extraction, entity linking, multi-signal retrieval, and a `score_breakdown` response.
    - It lists "ADD-only events," `top_k → limit`, and changed threshold/rerank defaults as OSS breaking changes.
    - Existing users must adapt to the changed event semantics and score semantics, and need a separate rollback procedure.
  - 🧠 **AI Code Inference:** The code importing `ADDITIVE_EXTRACTION_PROMPT`, `generate_additive_extraction_prompt`, and `extract_entities` ([main.py (L17-L24)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L17-L24), [main.py (L61-L61)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L61-L61)) supports this transition. Once UPDATE/DELETE events disappear, most old→new records in the `history` table also become ADDs. As a result, **the meaning of the audit history shifts from "change tracking" to "append log."**
- **[PR #5459 — feat: add @mem0/pi-agent-plugin for Pi Agent memory](https://github.com/mem0ai/mem0/pull/5459)**
  - 📌 **Developer Evidence:** The `/mem0-dream` command performs "merge duplicates, prune stale, resolve contradictions." It is implemented at the plugin (TS) level.
  - 🧠 **AI Code Inference:** The responsibility for cleaning up contradictions accumulated under ADD-only has moved to an **offline batch that the user explicitly invokes**. Other integrations (such as the Python SDK) would have to reimplement the same cleanup.
- **[PR #5494 — feat(memory): add OSS-to-Platform notices](https://github.com/mem0ai/mem0/pull/5494)**
  - 📌 **Developer Evidence:** Users had been bypassing decay with repeated deletions. In response, a "decay usage notice for repeated deletes / bulk deletes" was added, along with a posthog >= 7.14.0 dependency.
  - 🧠 **AI Code Inference:** The fact that OSS doesn't solve "when to forget" and only detects it through user-behavior signals shows an **unresolved point** in this problem area.
- **[PR #910 — [Improvement] Use SQLite for chat memory](https://github.com/mem0ai/mem0/pull/910)**
  - 📌 **Developer Evidence:** From the embedchain era, this change stored chat history in local SQLite so that earlier Q&A could serve as context. It is a separate lineage from the current 10-message limit policy.

### 3-2. CrewAI: Four separate memories → Unified Memory + consolidation, and the duplicate-tolerance policy

```mermaid
flowchart LR
  A["Four separate memories, vector-distance-centric retrieval"] --> B["PR #4420: single Memory + composite score + ConsolidationFlow"]
  B --> C["Before saving, merge with 5 neighbors at similarity ≥ 0.85"]
  C --> D["PR #8142: resumed-feedback lessons not being learned"]
  D --> E["Save before finalization, adopt at-least-once"]
  E --> F["Delegate duplicates to consolidation: normally merges"]
```

- **[PR #4420 — New Unified Memory System](https://github.com/crewAIInc/crewAI/pull/4420)**
  - 📌 **Developer Evidence:**
    - Replaced the four memory types with a single `Memory`. On save, the LLM infers scope/category/importance; RecallFlow handles adaptive deep recall, and ConsolidationFlow handles merging/updating/deleting near-duplicates.
    - Introduced hierarchical scopes (MemoryScope, MemorySlice).
    - Remaining limitations are recorded as dependence on LLM analysis and an added textual core dependency.
  - 🧠 **AI Code Inference:** Narrowing the conflict-resolution scope with `consolidation_threshold = 0.85` and `consolidation_limit = 5` controls cost better than Mem0's legacy approach of "putting all similar memories into the prompt." The trade-off is that it can miss **low-similarity contradictions (sentences with opposite meanings)**.
- **[PR #8142 — fix(flow): learn from resumed human feedback and keep the reviewed output's type](https://github.com/crewAIInc/crewAI/pull/8142)**
  - 📌 **Developer Evidence:** "delivery is at least once ... and memory consolidation normally merges the repeat"
  - 🧠 **AI Code Inference:** A decision to give up exactly-once guarantees on the write path and push idempotency down to the memory layer's consolidation. It applies the distributed-systems "at-least-once + idempotent consumer" pattern to memory.

### 3-3. LightRAG: A deletion-order bug and source tracking

```mermaid
flowchart LR
  A["Chunk-tracking rows remain after entity deletion"] --> B["On re-insert, chunks from the deleted generation resurface as sources"]
  B --> C["Deleting tracking rows first risks wrongly deleting other documents' entities on partial failure"]
  C --> D["PR #3836: graph commit → delete tracking rows and commit → vector flush"]
  D --> E["Remaining limitation: without tracking rows, relies on KEEP-truncated source_id"]
```

- **[PR #3836 — fix: clear chunk tracking on entity and relation deletion](https://github.com/HKUDS/LightRAG/pull/3836)**
  - 📌 **Developer Evidence:**
    - Chunk-tracking rows remained even after entities and relations were deleted. So when the same subject was inserted again, chunks from the already-deleted generation came back to life as sources.
    - The fix also addressed an ordering problem. Under the order that deletes tracking rows first, a transient backend failure leaves a live object with no tracking rows. That can then cause entities referenced by other documents to be deleted as well.
    - The final order is `graph commit → delete chunk-tracking rows and commit → vector flush`.
  - 🧠 **AI Code Inference:**
    - The key point of this PR is that **"forgetting is also a write."** A delete operation is a distributed write across several stores (graph, tracking table, vector). Without atomicity, you have to choose the order by asking *which side failing first is less dangerous*.
    - LightRAG judged "an object remaining without reference information" to be more dangerous than "reference information remaining." Leftover reference information converges on retry, whereas an object left without references can spread into wrongly deleting other documents' entities.
    - The evidence-count weight floor in [utils_graph.py (L173-L239)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L173-L239) is in the same vein. Accurate source tracking is what makes the weight-floor calculation accurate.

### 3-4. Deep Agents: Layering progressive disclosure on top of deterministic layering

```mermaid
flowchart LR
  A["Load SKILL.md in order base → user → project → team"] --> B["Same name: deterministic replacement via last one wins"]
  B --> C["System prompt exposes only names and descriptions"]
  C --> D["PR #6552: reveal include_tools only after the skill is read"]
  D --> E["Remaining limitation: resolver runs on every call; prompt cache invalidated when tool set changes"]
```

- **PR #6552 — Reveal tools after a skill is read**
  - 📌 **Developer Evidence:** Tools declared in `metadata.include_tools` are revealed only after the skill has been read. The layering rule is stated in the skills.py L8-13 comment "later sources overriding earlier ones ... (last one wins)" ([skills.py (L1-L98)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L1-L98)).
  - 🧠 **AI Code Inference:** This is a design that **separates conflict resolution (which memory wins) from disclosure scope (when that memory enters the context) into distinct stages**. The separation carries over directly to conversational memory. For example, the storage layer decides "which facts are valid," and the recall layer decides "whether to show that fact right now."

### 3-5. The common trajectory of the four projects

Put side by side, the four projects point in one direction.

```mermaid
flowchart LR
  W["Write-time destructive adjudication (Mem0 legacy)"] --> N["Scope-narrowed adjudication (CrewAI: 0.85 / 5 items)"]
  N --> L["Accumulate, then summarize at a threshold (LightRAG: 8 fragments / 1200 tokens)"]
  L --> R["ADD-only + read-time ranking (Mem0 V3)"]
  R --> O["Offline consolidation (mem0-dream)"]
  W -.->|"Human-authored memory"| DET["Deterministic priority (Deep Agents)"]
```

🧠 **AI Code Inference:** Automatically extracted memory is converging on **"removing destruction from the write path and pushing cleanup to read time and asynchronous batches."** Human-authored, high-trust memory, on the other hand, doesn't use LLM adjudication at all. The difference between the two boils down to the principle that **"you pick the conflict-resolution mechanism according to the trustworthiness of the memory's source."**

---

## 4. Technical Comparison and Selection Criteria

| Criterion | Mem0 legacy (ADD/UPDATE/DELETE/NONE) | Mem0 V3 (ADD-only) | CrewAI Unified Memory | LightRAG entity merging | Deep Agents Skill layering |
|---|---|---|---|---|---|
| Memory unit | Atomic fact string | Atomic fact + entity links | Record with LLM-inferred scope, category, and importance | Description fragments of entity/relation nodes | SKILL.md file (by name) |
| Deciding "what to remember" | Extraction prompt (7 categories, few-shot empty list) | Additive-only extraction prompt | LLM analysis on save | Entity/relation extraction from documents | Written by humans |
| When conflicts are resolved | Write time (synchronous) | Read-time ranking + offline dream | Write time (near neighbors only) + read-time decay | On threshold excess, summarization (batch) | Load time |
| How conflicts are resolved | LLM event adjudication | No destruction, score_and_rank | Similarity ≥ 0.85, LLM merge of up to 5 | `<SEP>` accumulation → LLM summary when exceeding 8 fragments/1200 tokens | last one wins (deterministic) |
| LLM calls per write | Extraction 1 + adjudication 1 (at least 2) | Extraction 1 (+ entity extraction) | Analysis 1 + consolidation when candidates exist | Extraction 1; summarization only at thresholds | 0 |
| Risk of wrongful deletion | High (LLM misjudgment → DELETE) | None on the write path | Medium (consolidation can delete) | Low (though summarization can smear content) | None (replacement only) |
| Detecting contradictions between opposite sentences | Possible if caught by similarity search | Not resolved (delegated to ranking) | Missed if similarity < 0.85 | Same entity means both land in the summary | Not applicable |
| Forgetting mechanism | DELETE event | None (dream / platform decay) | Recency decay with 30-day half-life | source_id cap of 200 (KEEP/FIFO) | Replacement by higher layer |
| Audit/recovery | SQLite `history` (old/new) | `history` is effectively an append log | Not verifiable from the code evidence in scope | Source-tracking rows | Relies on file version control (Git, etc.) |
| Storage growth | Suppressed | Linear growth | Linear growth + near-duplicate merging | Proportional to entity count; sources capped | Almost none |
| Determinism | Low | High for writes; ranking is score-based | Low (LLM merge) | High for merge keys; low for summarization | Fully deterministic |

🧠 **AI Code Inference:** The "LLM calls per write" row is inferred from the structure of each code path. It can vary with implementation version and configuration (e.g., whether consolidation candidates exist, whether entity extraction is enabled).

### If-Then Architecture Selection Guide

- **If** memory loss translates directly into regulatory or trust problems (medical history, customer contract terms)
  → **Then** use ADD-only (the Mem0 V3 approach) and handle contradiction resolution with read-time ranking. Perform destructive cleanup only in offline batches gated by human approval.
- **If** the information is slot-like, where only "one current state" is meaningful (residence, default language, the test framework in use)
  → **Then** do a deterministic upsert keyed by `(subject, attribute)` instead of LLM adjudication. Soft-delete the previous value by stamping `valid_to`. This combines LightRAG's key-level merging with Mem0's `history`.
- **If** retry/resume paths are numerous and duplicate writes are structurally unavoidable
  → **Then** accept at-least-once as CrewAI does, and put near-duplicate consolidation in the role of idempotent consumer. But run hash-based exact deduplication first to cut LLM calls.
- **If** the information source is documents and "what is the evidence" is the core concern
  → **Then** use LightRAG-style entity accumulation + threshold summarization. If recency matters, consider switching `DEFAULT_SOURCE_IDS_LIMIT_METHOD` to FIFO.
- **If** the memory consists of human-curated rules and runbooks
  → **Then** don't use LLM adjudication; resolve deterministically with Deep Agents-style layered priority (base → user → project → team).
- **If** the write-latency budget is strict (e.g., p95 < 300ms per conversation turn)
  → **Then** keep only extraction on the synchronous path and send adjudication and consolidation to a background queue. A single ordered worker, like CrewAI's `max_workers=1` background pool, is a reasonable starting point.

---

## 5. Applying This to Your Project (Experiment Design)

### 5-1. Scenario: Long-term memory for an internal coding agent

Suppose there is an internal coding agent used by hundreds of developers. The agent must reuse three kinds of memory across sessions.

| Memory type | Example | Conflict characteristics |
|---|---|---|
| Personal preference | "Write comments in Korean," "prefers functional style" | Changes often; the latest value is the correct one |
| Project rule | "Tests use Jest" → "Standardize on Vitest" | When it changes, the previous value is clearly retired |
| Failure lesson | "Check the DB migration before deploying" | Duplicates pile up through retries; merging is needed more than deletion |

The risks in this scenario are the same as in the table in Section 1: generating code against a retired rule (stale fact), the same lesson occupying the top-k (duplicate crowding), and assistant utterances being recorded as user preferences (speaker leakage).

### 5-2. Experiment groups

| Group | Setup | Reference implementation |
|---|---|---|
| **A. Baseline** | Embed and append every user message with no extraction. Retrieval is plain cosine top-k | None (control) |
| **B. Write-time LLM adjudication** | Speaker-separated extraction → map similar memories to integer IDs → LLM decides ADD/UPDATE/DELETE/NONE → record in `history` | Mem0 legacy ([prompts.py (L176-L234)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L176-L234)) |
| **C. ADD-only + composite score** | Speaker-separated extraction → store ADD only → rank by `0.5·sim + 0.3·recency (30-day half-life) + 0.2·importance`, with near-duplicate (≥ 0.85, up to 5) consolidation | Mem0 V3 + CrewAI ([unified_memory.py (L76-L164)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L76-L164)) |
| **D. Hybrid (proposed)** | Split the path by memory type. Details below | Combination of the four projects |

**Detailed design of D. Hybrid**

1. **Project rules → deterministic layer.** Load human-authored rule files such as `CLAUDE.md` in `org → team → repo` order, as Deep Agents does, and resolve with last one wins. When a rule change is detected in conversation, don't write automatically; instead **propose a PR that edits the rule file**.
2. **Personal preferences → slot-style deterministic upsert.** At extraction time, have the LLM output `(attribute, value)` pairs. When the same attribute arrives, stamp `valid_to` on the previous record and insert the new one. The audit history borrows the structure of Mem0's `history` table.
3. **Failure lessons → ADD-only + two-stage deduplication.** Stage 1 removes exact duplicates using a normalized-text hash (0 LLM calls). Stage 2 runs LLM consolidation against neighbors with similarity ≥ 0.85 in an asynchronous queue.
4. **Reinforced contradiction detection.** Similarity-based candidates alone miss opposite-meaning sentences. So include records that share the same attribute or the same entity as candidates **regardless of similarity**. This borrows the entity-key merging idea from LightRAG.
5. **Destructive cleanup only offline.** A weekly dream batch produces "merge proposals," and deletions below a confidence threshold go to a human approval queue.

### 5-3. Metrics

| Metric | Definition | Collection method |
|---|---|---|
| Stale Fact Rate | Fraction of queries whose retrieved context contains an already-retired fact | Golden set of rule/preference-change scenarios (before/after pairs) |
| Contradiction-in-Context Rate | Fraction where two mutually contradictory memories both appear in the top-k | NLI classifier + manual review of samples |
| Wrong Deletion Rate | Fraction of valid memories lost through deletion or merging | Replay the `history` log and compare against the golden set |
| Duplicate Crowding | Fraction of top-k items that are semantic duplicates | Measure after clustering |
| Speaker Leakage | Fraction of assistant utterances stored as user memories | Inject synthetic conversations with speaker tags |
| LLM Calls / Write | Average LLM calls per write | Tracing |
| Write p95 Latency | From end of user turn to save completion (synchronous path) | APM |
| Storage Growth | Growth rate of records per user (30 days) | Store metrics |

### 5-4. Hypotheses to validate

- **H1 (where adjudication happens):** B will substantially lower Stale Fact Rate compared with A. However, Wrong Deletion Rate will become nonzero and LLM Calls/Write will roughly double.
- **H2 (limits of decay):** C will have a lower Wrong Deletion Rate than B (no destruction on the write path). But **in the window right after a recent change**, its Stale Fact Rate will be higher than B's. A 30-day half-life decay doesn't separate the scores of two memories that are only days apart by enough.
- **H3 (opposite sentences):** C's consolidation will fail to catch a substantial share of opposite pairs like "likes cheese / quit cheese." D's attribute- and entity-key candidate expansion, on the other hand, will catch them. Validate this hypothesis by first measuring the actual embedding-similarity distribution of the opposite-pair golden set.
- **H4 (cost):** Thanks to hash deduplication and deterministic paths, D will have lower LLM Calls/Write than B, and its synchronous-path p95 will be similar to C's.
- **H5 (speaker separation):** B, C, and D, which use speaker-separated prompts, will significantly reduce Speaker Leakage compared with A. However, cases where the user quotes an assistant utterance ("I'll use Python, like you said") will be the main source of residual errors.

🧠 **AI Code Inference:** The directions of the hypotheses above are derived from the structural characteristics of each implementation. Effect sizes can't be known before running the experiment. H2 and H3 in particular depend heavily on the embedding model and domain vocabulary, so they must be measured on your own data.

---

## 6. Preconditions and Remaining Limitations

### 6-1. Edge cases

- **Relativity of time expressions.** "I'm moving next week" must be normalized to an absolute date relative to the save time. Per the analysis data, if Mem0's extraction-prompt date is fixed at module load time, the normalized date can drift in a long-running process (🧠 AI Code Inference). Inject the date at every request.
- **Conditional or scope-limited facts.** "Vitest on company projects, Jest on personal projects" is not a contradiction. If stored without scope, an UPDATE decision will erase one side. You need structural separation like CrewAI's hierarchical scopes and `root_scope`.
- **Temporary state vs. lasting preference.** If "I'm tired today, keep answers short" is stored as a long-term preference, every later session is contaminated. The extraction stage needs a "persistence" judgment, but none of the four implementations handles this as an explicit field.
- **Entity normalization failure.** If "PG," "Postgres," and "PostgreSQL" split into separate nodes, even LightRAG-style key merging misses the duplicates. As a result, contradictions hide in different nodes.
- **Propagating deletion requests.** When a user asks "forget my address," clearing only the vector store isn't enough. `history`, summary nodes, and source tracking must be cleared too. As LightRAG PR #3836 shows, getting the order wrong lets a partial failure delete other data by mistake. In an ADD-only system, if `history` preserves the original text, it conflicts with personal-data deletion requirements.

### 6-2. Production checklist

1. **[ ] Can every destructive write be undone?** Every UPDATE/DELETE/merge result needs a history table that keeps old/new. It must be stored on a persistent path, like Mem0's `history`. Using the default `db_path` of `':memory:'` as-is means it vanishes on restart.
2. **[ ] Does conflict-candidate selection rely on similarity alone?** Besides a similarity threshold (e.g., 0.85), check that records sharing the same attribute or entity key are also included as candidates. Measure candidate recall with an opposite-sentence golden set.
3. **[ ] Where is write-path idempotency guaranteed?** If you chose at-least-once, you need a two-stage defense: hash-based exact deduplication, then LLM consolidation. The probabilistic guarantee of "normally merges" alone is not enough.
4. **[ ] Are storage caps and the forgetting policy explicit?** If there is only decay and no deletion, set a per-user record cap, a source-count cap (like LightRAG's 200), and an offline cleanup cadence. Route bulk deletions through an approval process.
5. **[ ] Are paths separated by source trustworthiness?** Handle human-authored rules with deterministic priority, and facts auto-extracted from conversation with LLM adjudication or ranking. Set a trust boundary so that auto-extracted memory cannot overwrite human-authored rules.

### 6-3. Remaining limitations

- **"When to forget" is still unsolved.** 📌 Mem0 PR #5494 only detects, via a notice, that users work around the lack of decay in OSS by repeatedly deleting. CrewAI's decay only lowers ranking, and LightRAG's cap only trims sources. **None of the four projects has, as a core feature, an implementation that accurately determines semantic-level forgetting (this fact is no longer true).**
- **The quality of contradiction resolution ultimately depends on the LLM prompt.** Write-time adjudication (Mem0 legacy), near-neighbor merging (CrewAI), summarization (LightRAG), and the dream batch (Mem0 plugin) all leave the final judgment to an LLM. To get reproducible adjudication, pin the adjudication model and prompt versions and run a regression golden set.

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "Why do you think Mem0 abandoned its well-working UPDATE/DELETE adjudication and went ADD-only? Then who resolves the contradictions?"

**Model thought process**
1. **Reframe the problem:** The failure costs of write-time adjudication are asymmetric. A wrong ADD adds one piece of noise, but a wrong DELETE is an unrecoverable loss. And a probabilistic LLM makes that call on every write.
2. **Cite the evidence:** 📌 PR #4811 lists "ADD-only events" as an OSS breaking change and introduces multi-signal retrieval and `score_breakdown` together. 📌 PR #5459 assigns "merge duplicates, prune stale, resolve contradictions" to `/mem0-dream`.
3. **Trade-offs:** What was gained is write-path safety and one fewer LLM call. What was lost is linear storage growth, the possibility of contradictions surfacing at read time, and a weakened audit history. `history` changes from "change tracking" to "append log."
4. **My judgment:** Contradiction resolution splits into three layers. Read-time ranking first lifts the latest and most relevant memories; offline dream cleans up second; human approval controls destructive deletion third. But the fact that dream exists only in a TS plugin and not in core is a gap that other integrations must fill by reimplementing it.

### Q2. "If you lower CrewAI's consolidation_threshold from 0.85 to 0.7, wouldn't contradiction detection get better?"

**Model thought process**
1. **Sanity-check the intuition:** Lowering the threshold raises candidate recall. But two costs grow with it. One is LLM input size and call frequency; the other is **the risk of mis-merging, where related but distinct memories get merged or deleted**.
2. **Identify the root cause:** The problem isn't the threshold but **the kind of signal**. Embedding similarity measures topical proximity, not logical contradiction. The similarity between "likes cheese" and "quit cheese" could be high because the topic is the same, or low because the phrasing differs. You have to measure to know.
3. **Alternative:** Switch candidate selection to multiple signals. Anything matching the same attribute key, the same entity, or above a certain similarity becomes a candidate. For judgment, filter first with a lightweight NLI classifier instead of an LLM, and pass only pairs judged contradictory to the LLM merge. 📌 Keep a cap like `consolidation_limit = 5` to control cost.
4. **Validation:** On a golden set made up of opposite pairs, conditional pairs, and unrelated pairs, measure candidate recall and mis-merge rate together. You need both metrics at once to judge the effect of threshold tuning.

### Q3. "Why did LightRAG choose KEEP rather than FIFO as the default for the source_id cap policy? Would you change it?"

**Model thought process**
1. **Evidence:** 📌 The constants.py comment explains that KEEP retains the oldest entries and involves less merge work, so it is faster ([constants.py (L87-L107)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L87-L107)).
2. **Interpretation:** 🧠 When a new source arrives at an entity that has hit the cap, KEEP leaves the existing list untouched. FIFO has to rewrite the list every time. So it's a trade-off of **write amplification vs. information freshness**, and the default chose bulk-ingestion throughput.
3. **Domain-dependent judgment:** For scholarly literature, where the original sources matter, KEEP is right. For incident reports and runbooks, where the latest evidence matters, FIFO is right. Even so, switching to FIFO doesn't guarantee content freshness, because **the description summary already has older information melted into it**; only the source list gets refreshed.
4. **Mitigations:** Attach timestamps to sources. State "prefer the latest source on conflict" in the summarization prompt. Flag entities that hit the cap as targets for offline re-summarization.

### Q4. "When auto-extracted memory and a human-authored rule conflict, which should win? How would you enforce that in the system?"

**Model thought process**
1. **Principle:** The higher-trust source should win. A rule that a human reviewed and committed has a higher trust level than a fact the LLM inferred from conversation. 📌 Deep Agents making the same judgment — using "last one wins" layering with no LLM adjudication for human-authored skills — reflects this ([skills.py (L1-L98)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L1-L98)).
2. **Structural enforcement:** Physically separate the two stores, and always pin human-authored rules to the top section when assembling context. The auto-extraction path gets no write permission to the rule store. This is the same idea as CrewAI's `root_scope` and `read_only`: drawing the trust boundary in code structure.
3. **Exception handling:** When a rule-change signal like "we switched to Vitest now" is detected in conversation, don't let automatic memory overwrite the rule. Instead, generate a proposal (PR) to edit the rule file. That way the change is promoted to the high-trust layer through human approval.
4. **Trade-off:** Changes take effect more slowly. In exchange, the non-determinism of "the agent wavering between the retired rule and the new one" disappears, and the change history lives in version control. The larger the team, the more worthwhile it is to accept this loss of speed.
