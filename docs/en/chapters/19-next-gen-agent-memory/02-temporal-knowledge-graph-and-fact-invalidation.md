---
chapter: "19"
chapter_title: "Next-Gen Agent Memory"
problem_id: "19-02"
title: "Tracking Temporal Facts and Invalidating Outdated Ones"
repos: [graphiti, letta]
tags: [bi-temporal, temporal-knowledge-graph, fact-invalidation, self-editing-memory, optimistic-concurrency, git-memfs]
---

# Chapter 19. Next-Gen Agent Memory — Problem 02. Tracking Temporal Facts and Invalidating Outdated Ones

> **Core question:** How do self-editing memory and temporal knowledge graphs change long-term memory?

## 1. Problem Statement

Any agent with long-term memory will, almost without exception, run into a conversation like this:

- March: "The on-call owner for the payments service is Chulsoo Kim."
- June: "Starting this quarter, Younghee Park is on call for payments."
- September: "Payments API v2 is scheduled to be deprecated next month."

Ask a plain vector memory (fact sentences embedded and retrieved by top-k) "Who is on call for payments?" and both sentences come back with nearly identical similarity scores. They share the same semantic core: "payments," "on-call," "owner." What happens next depends on which sentence the LLM happens to pick.

**Failures that actually occur when this is left unaddressed**

| Symptom | Cause | Operational impact |
|---|---|---|
| **Contradictory answers** | Old and new facts enter the same context together | The incident-response agent pages a former employee or the previous owner |
| **Premature invalidation** | "Friday" in "I'll finish by Friday" is interpreted as the fact's end date | Commitments and plans vanish from memory once Friday passes |
| **Wrong timestamp on future facts** | `valid_at` for "will be deprecated next month" is recorded as next month | "Is there a deprecation planned right now?" gets the answer "No" |
| **Lost history** | Old facts are deleted by update-in-place overwrites | Point-in-time queries like "Who was on call during the June incident?" and audits become impossible |
| **Cost explosion** | All related facts are stuffed into context and the LLM is left to resolve contradictions | Tokens per turn grow linearly as memory accumulates |

In short, there are three problems to solve:

1. Record for each fact **"from when to when it was true"** (the event time axis).
2. Record for each fact **"when the system learned it and when it retired it"** (the record time axis).
3. When a new fact arrives, **determine which old facts it contradicts and close them out rather than delete them**.

This chapter compares **Graphiti** (a bi-temporal knowledge graph) that tackles this problem head-on with **Letta Code** (MemFS), which manages facts as self-editing memory files and replaces the time axes with **Git history and a "latest wins" rule**.

> ⚠️ Caveat before comparing: the collected Letta data contains no per-fact time fields such as `valid_at`/`invalid_at`. Letta's mechanism really belongs closer to 19-01 (self-editing memory). In this chapter, we analyze Letta as "a control group that handles fact changes through version control and overwrites, without explicit time axes."

---

## 2. Dissecting How Each Open-Source Project Solves It

### Approach A. Zep Graphiti — Edges with Event/Record Time Axes and Soft Invalidation via LLM Contradiction Judgment

Graphiti's solution splits into two mechanisms:

- **A-1:** Attaching accurate time information to a fact (EntityEdge)
- **A-2:** Letting a new fact terminate an old one

#### A-1. Bi-temporal Edges and Future-Tense Fact Normalization

- **Flow:**
  1. While extracting edges, the LLM emits `EdgeTimestamps` (ISO strings).
  2. `apply_extracted_timestamps` parses each value with `datetime.fromisoformat` and converts it to UTC with `ensure_utc`.
  3. `normalize_future_temporal_bounds` runs.
     - If `_FUTURE_ASSERTION_RE` matches, `valid_at` is clamped to at most `reference_time`.
     - If `invalid_at` is in the future, `_DEADLINE_RE` matches, and `_ONGOING_STATE_END_RE` does not match, it sets `invalid_at = None`.
  4. `_entity_edge_record` serializes the time fields as explicit fields.
  5. On read, `get_entity_edge_return_query` returns all four time fields.

- **Key implementation details:**
  - **Five time fields on EntityEdge**
    - `valid_at` / `invalid_at`: the interval during which the fact was true in the real world (event time axis)
    - `created_at` / `expired_at`: when the system recorded and retired the fact (record time axis)
    - `reference_time`: the reference timestamp of when the statement was made
  - **Division of labor among three regexes**
    - `_FUTURE_ASSERTION_RE`: detects future-tense statements such as `will`, `going to`, `plans to`, `scheduled to`, and `'ll`.
    - `_DEADLINE_RE`: detects deadline expressions such as `by`, `before`, `no later than`, `deadline`, `due by`, and `due on`.
    - `_ONGOING_STATE_END_RE`: detects state-ending expressions such as `until`, `through`, `expires`, `ends`, and `no longer`.
  - **Core discrimination logic:** the combination "a deadline expression is present but a state-ending expression is not." This tells two sentences apart:
    - "will complete by Friday" → Friday is the deadline for a commitment, not the end date of a fact, so `invalid_at` is removed.
    - "contract runs until Friday" → the state genuinely ends on Friday, so `invalid_at` is kept.
  - **Parse-failure handling:** if timestamp parsing fails, only a debug log is emitted and the value is dropped. No exception is thrown, so the ingestion pipeline never halts. The trade-off is that time information can silently disappear.
  - **Field protection:** `_entity_edge_record` controls merge order so that stale string versions of `reference_time` and similar fields left in the `attributes` dictionary cannot overwrite the explicit fields.

- **Implementation code:**
  - [temporal_edge_utils.py (L14-L36)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L14-L36): `_FUTURE_ASSERTION_RE` / `_DEADLINE_RE` / `_ONGOING_STATE_END_RE`
  - [temporal_edge_utils.py (L39-L71)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L39-L71): `normalize_future_temporal_bounds`
  - [temporal_edge_utils.py (L74-L96)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L74-L96): `apply_extracted_timestamps`
  - [bulk_utils.py (L172-L200)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/bulk_utils.py#L172-L200): `_entity_edge_record`
  - [edge_db_queries.py (L173-L187)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/models/edges/edge_db_queries.py#L173-L187): `get_entity_edge_return_query`

#### A-2. Duplicate/Contradiction Judgment Against Candidate Edges and `EndEdge` Soft Invalidation

- **Flow:**
  1. `gather_edge_candidates` / `same_pair_edges` collect **duplicate candidates** and **invalidation candidates** for the same node pair.
  2. `find_exact_duplicate_edge` handles exact matches first, without calling the LLM.
  3. For the rest, `decide_edge_against_candidates` makes a judgment through the LLM `resolve_edge` prompt.
  4. `ResolutionTrace.record_edge_candidates` records the candidate list seen at analysis time.
  5. `watch_stored_edges` keeps a snapshot of the pre-change state. The tracked fields are `episodes`, `attributes`, `invalid_at`, and `expired_at`.
  6. `apply_temporal_invalidation` generates an `EndEdge(invalid_at, expired_at, only_if_open)` operation.
  7. At commit time, `get_entity_edge_update_bulk_query` (MATCH-based) updates only existing edges.
  8. Results are tallied in the report counters `edge.ended` and `edge.deduplicated`.

- **Key implementation details:**
  - **Branching by judgment result**
    - If the new edge is a duplicate, `AddEpisodesToEdge` only appends the source episode. The fact stays as one edge while its evidence accumulates.
    - If it is a contradiction, `EndEdge` stamps the old edge with `invalid_at` (when it ended in reality) and `expired_at` (when the system retired it). The edge is not deleted.
  - **`EndEdge.only_if_open: bool = False`:** a flag that prevents overwriting the end time of an already-ended edge.
  - **`ChangeSet.edges_ended_by_candidate`:** records created edges whose end date is the start of a contradiction the analysis saw. This is kept distinct from end dates supplied directly by the episode.
  - **Preventing re-creation of deleted edges:** `get_entity_edge_update_bulk_query` is the standard save query with `MERGE` swapped for `MATCH`. If another writer deletes an edge during concurrent ingestion, the update operation is dropped instead of resurrecting the edge.
  - **Observability:** `REPORT_KEYS` includes `'edge.deduplicated'`, `'edge.ended'`, and `'repair.c6.edge_ended'`, so the number of invalidations is tallied per ingestion run.
  - **Default relation name:** `DEFAULT_EDGE_NAME = 'RELATES_TO'`

- **Implementation code:**
  - [change_set.py (L30-L74)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L30-L74): `AddEpisodesToEdge` / `EndEdge` / `SetEdgeAttributes` / `PatchNode`
  - [change_set.py (L88-L142)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L88-L142): `ChangeSet`
  - [change_set.py (L155-L217)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L155-L217): `ResolutionTrace`
  - [phases.py (L81-L87)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/phases.py#L81-L87): `apply_temporal_invalidation` import
  - [phases.py (L105-L127)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/phases.py#L105-L127): `REPORT_KEYS`
  - [edge_db_queries.py (L138-L148)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/models/edges/edge_db_queries.py#L138-L148): `get_entity_edge_update_bulk_query`

- **Strengths**
  - You can query both "what was true at the time" (`valid_at`/`invalid_at`) and "when did we learn it" (`created_at`/`expired_at`).
  - Old facts are never deleted, so history and audit trails are preserved.
  - The commonly LLM-botched "deadline = end date" interpretation is corrected by deterministic post-processing rules.
  - Duplicate candidates can also be judged as contradictions (PR #1224), so updating and merging are handled in a single call.

- **Weaknesses**
  - The regexes are **English-only**. Normalization does not apply to Korean statements such as "금요일까지 할게요" ("I'll do it by Friday") or "다음 주에 이전할 예정입니다" ("We plan to migrate next week").
  - Each edge needs an LLM judgment call. Exact matches are excluded, but ingestion cost still scales with the number of facts.
  - **A contradicting fact that falls outside the candidate search scope stays open forever.** If entity merging fails and "결제팀" and "Payments team" become different nodes, no invalidation occurs.
  - When time extraction fails, only a debug log is emitted, which makes it hard for operators to notice.

- **Best suited for:** domains such as user status, job titles, owners, contracts, and API specs, where **the value of the same subject-relation pair is replaced periodically**. It fits when you need to keep both "the latest fact + past history."

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - The `temporal_edge_utils.py` docstring (L47-51) states the following:
      - For plans, commitments, and scheduled future facts, `valid_at` is the **reference time of the statement**, not the future occurrence date.
      - A soft deadline such as 'will complete by Friday' is not an invalidation time.
    - The `bulk_utils.py` comment (L192-195): explains that `attributes` may contain stale string versions of typed fields such as `reference_time`, so the merge avoids overwriting explicit fields.
    - The `change_set.py` comment (L112-113): states that `edges_ended_by_candidate` holds created edges whose end date is the start of a contradiction the analysis saw, and does not include end dates supplied directly by the episode.
    - The `edge_db_queries.py` docstring (L139-143): explains that a MATCH query is used so that edges deleted by another writer during concurrent ingestion are not re-created.
    - PR #1224: "allow duplicate candidates to also be contradicted", "continuous indexing"
  - 🧠 **AI Code Inference:**
    - Because the event and record time axes are separated, "stamp `expired_at` instead of deleting" is possible. Had the two been merged into a single `timestamp`, "when it ended in reality" and "when the system retired it" would blur together, making point-in-time queries impossible.
    - Combining LLM extraction (probabilistic) with regex post-processing (deterministic) looks like a pragmatic hybrid design that **corrects only the specific patterns the LLM commonly gets wrong**.
    - Separating judgment (analysis) from application (commit), and recording the candidates and snapshots seen at analysis time, reads as **optimistic concurrency control**. The apparent intent is to detect conflicts at commit time by comparing the snapshot against the current state.
    - `only_if_open` appears to be an **idempotency device that preserves the first recorded end time** when the same contradiction is detected repeatedly across multiple episodes.

---

### Approach B. Letta Code (MemGPT) — Git Version Control + a "Newer Memory Wins" Rule Instead of Per-Fact Time Axes

- **Flow:**
  1. When an agent is created, `stampRootMemoryOnCreateBody` / `initializeLocalMemoryRepo` initialize the memory Git repository.
  2. The agent edits memory files directly with file and shell tools. For example, it **overwrites** "Payments on-call: Chulsoo Kim" with "Younghee Park."
  3. Only the changed files are staged by explicit path and committed.
  4. `getCommittedMemfsRevision` reads the commit revision.
  5. `compileLocalSystemPrompt` re-renders the core memory.
  6. `formatMidConversationMemoryUpdate` builds a `<memory_update>` block and injects it mid-conversation. The block carries the revision and the "newer memory wins" rule.

- **Key implementation details:**
  - **Capability declaration:** `LocalBackend.capabilities` declares `promptRecompile = true` and `localMemfs = true`. This means the path from memory change to system-prompt recompilation is an official feature of the local backend.
  - **Contradiction-resolution rule:** the injected block contains the following sentence:
    > "Treat the following freshly rendered memory context as authoritative from now on; where it conflicts with earlier memory context, this newer memory context wins."

    The earlier version of memory remains in the conversation history. Which one to trust is delegated to the LLM via a **prompt-level priority rule**.
  - **Read-only blocks:** `READ_ONLY_BLOCK_LABELS = ['memory_filesystem']` designates blocks the agent must not edit.
  - **Activation tag:** `GIT_MEMORY_ENABLED_TAG` marks whether Git memory is active.
  - **Where time information lives:** validity periods are not stored per fact. Time information exists only in **Git commit timestamps and diffs**. In other words, Git provides "when it was recorded/modified" (record time axis), but "from when to when it was true in reality" (event time axis) is not structurally represented. It survives only if the agent writes it into the file body in natural language.

- **Implementation code:**
  - [local-backend.ts (L126-L144)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L126-L144): `formatMidConversationMemoryUpdate`, `LocalBackend.capabilities`
  - [local-backend.ts (L1-L10)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L1-L10): `initializeLocalMemoryRepo`, `hasMemoryHead` dependencies
  - [memory-constants.ts (L1-L1)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/agent/memory-constants.ts#L1-L1): `READ_ONLY_BLOCK_LABELS`

- **Strengths**
  - Memory changes can be audited through Git history and rolled back with `revert`. You get the record time axis for free.
  - No infrastructure such as a graph DB, entity merging, or per-edge LLM judgment is needed. The agent just keeps "currently true facts" in files.
  - Memory changes are reflected mid-conversation without restarting the whole context.
  - The conflict-resolution rule (newest wins) is stated explicitly in the prompt, so behavior is predictable.

- **Weaknesses**
  - **There is no event time axis.** Asking for "the owner during the June incident" requires a tool call digging through `git log -p`, and even then you get "when it was edited," not "when it actually changed."
  - Old facts are invalidated **only when the agent edits the file**. If the agent adds a new fact without deleting the old line, the contradiction stays in the file.
  - The earlier memory context remains in the conversation, so tokens are duplicated. Compliance with "newest wins" also depends on model capability.
  - There is no deterministic rule for handling future-tense statements ("will be deprecated next month").

- **Best suited for:** personal agents where **only the "current value" matters and point-in-time queries are rare**, such as personas, user preferences, and project conventions. It fits well when the number of facts is in the tens to hundreds of lines, small enough for a human to read and fix.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - The wording at `local-backend.ts` L132: "Treat the following freshly rendered memory context as authoritative from now on; where it conflicts with earlier memory context, this newer memory context wins."
    - PR #5306: "Agents edit memory directly using the memory skills. The memory builtin remains available to the harness for automatic conflict and invalid-tree repair"
    - **The collected PR/Issue data contains no explicit mention of tracking per-fact validity periods (valid/invalid).**
  - 🧠 **AI Code Inference:**
    - This design reconstructs MemGPT's core memory blocks as "files + Git." Its philosophy appears to be handling fact changes over time through **snapshot overwrites + version history**. Where Graphiti keeps every fact and picks out only the "open" ones, Letta keeps only the "open" ones and pushes the closed ones down into Git.
    - Handling contradiction resolution through a **prompt rule ("newer wins")** rather than a data structure is a trade-off: it delegates part of consistency to model capability in exchange for infrastructure simplicity.

---

## 3. Tracing the Issue · PR Decision-Making Process

### 3-1. Graphiti — Unifying Duplicate and Contradiction Judgment (PR #1224)

```mermaid
flowchart LR
  A["Problem: duplicate and invalidation candidates indexed separately"] --> B["Limitation: duplicate candidates excluded from contradiction judgment"]
  B --> C["Decision: cross-check the two lists, dedupe, and use continuous indexing"]
  C --> D["PR #1224: unify resolve_edge under a contradicted_facts field"]
  D --> E["Remaining limitation: quality depends on a single LLM call"]
```

**[PR #1224 — feat: simplify extraction pipeline and add batch entity summarization](https://github.com/getzep/graphiti/pull/1224)**

- 📌 **Developer Evidence:**
  - **Problem raised:** edge duplicate candidates and invalidation candidates were indexed separately. As a result, an edge classified as a duplicate candidate could never be judged for contradiction.
  - **Decision:** invalidation candidates were cross-checked against duplicate candidates to remove overlapping entries, and **continuous indexing** was applied across both lists. The `resolve_edge` prompt was unified under a `contradicted_facts` field, enabling "allow duplicate candidates to also be contradicted."
  - **Remaining limitation:** judgment accuracy depends on the quality of a single LLM call.
- 🧠 **AI Code Inference:**
  - In the earlier structure, there appears to have been a blind spot where "same node pair, nearly identical sentence" was filed as a duplicate and so escaped the contradiction check. For example, "Alice works at Acme" and "Alice no longer works at Acme" have very close embeddings and are easily caught as duplicate candidates, yet they are in fact opposite facts.
  - Continuous indexing gives the LLM a single numbering scheme so it can answer in one pass, such as "idx 3 is both a duplicate and a contradiction." With separate numbering, the LLM could have confused indices between the two lists.

### 3-2. Letta — Back-and-Forth Over Who Edits Memory (PR #4634 → PR #5306)

```mermaid
flowchart LR
  A["Problem: incidental memory requests delay the main task"] --> B["PR #4634: delegate incidental requests to a memory worker"]
  B --> C["Limitation: model-dependent policy compliance, persona impact before commit"]
  C --> D["PR #5306: hide the subagent, agent edits directly via skills"]
  D --> E["Remaining limitation: concurrent-writer warning removed, transcript-based correction accuracy"]
```

**[PR #4634 — feat(memory): route incidental memory upkeep to the background worker](https://github.com/letta-ai/letta-code/pull/4634)**

- 📌 **Developer Evidence:**
  - **Problem:** "remember this" requests that came up incidentally during a task delayed the main task.
  - **Decision:** incidental requests are delegated to the memory worker, while when memory is the primary request, the primary agent edits directly and stages and commits by explicit path. The dedicated `memory` / `memory_apply_patch` tools were removed from the default toolset.
  - **Remaining limitation:** policy compliance varies by model (`letta/auto` edits directly rather than delegating). A reviewer pointed out that persona changes could affect the current turn before they are committed.

**[PR #5306 — feat(memory): hide the memory subagent from agents; keep it for automatic repair](https://github.com/letta-ai/letta-code/pull/5306)**

- 📌 **Developer Evidence:**
  - **Problem:** the path of delegating to a memory subagent was needlessly complex.
  - **Decision:** agents edit directly through memory skills, and the memory builtin was hidden and reserved for automatic conflict and invalid-tree repair.
  - **Remaining limitation:** reviewers raised two questions. One was that the concurrent-writer warning text was removed. The other was whether user corrections ("No, that changed") can be reflected accurately through transcript inference alone.
- 🧠 **AI Code Inference:**
  - The back-and-forth between the two PRs is an exploration of the trade-off between **latency (background delegation) and consistency (immediate direct editing)**.
  - The point most relevant to this chapter is the reviewer's question of **"whether user corrections can be reflected through transcript inference alone."** It shows that fact invalidation is left to the agent's autonomous edits, without a structured judgment step like Graphiti's `resolve_edge`.
  - The concern about "removing the concurrent-writer warning" is a signal that conflicts when reflection, a repair worker, and the primary agent edit the same file simultaneously remain an open problem. This contrasts with Graphiti, which handles the issue with `ResolutionTrace` + MATCH-based updates.

### 3-3. Areas Requiring Further Investigation

- **Graphiti:** No Issue/PR was collected on what motivated introducing the `normalize_future_temporal_bounds` regexes. Suggested search keywords: `"invalid_at deadline"`, `"future tense valid_at"`, `"premature invalidation"`, `"temporal_edge_utils"`
- **Letta:** Policies for detecting contradictions inside memory files and for annotating validity periods were not collected. Suggested search keywords: `"stale memory"`, `"memory conflict"`, `"reflection outdated"`, `"memfs repair conflict"`

---

## 4. Technical Comparison and Selection Criteria

| Comparison item | Graphiti (bi-temporal KG) | Letta Code (Git MemFS) |
|---|---|---|
| Core mechanism | Stores `valid_at`/`invalid_at` (event) and `created_at`/`expired_at` (record) on EntityEdge; soft-invalidates with `EndEdge` on contradiction | Agent overwrites memory files and commits to Git; injects "newer wins" via `<memory_update>` |
| Decision criterion / trigger | On ingesting a new episode, the LLM `resolve_edge` judges against candidate edges of the same node pair; future tense and deadlines are post-processed by regex | When the agent (or worker) decides on its own that "this memory has changed" |
| When it runs | Inside the ingestion pipeline; analysis and commit are separated under concurrent ingestion | During a conversation turn (direct edit) or after a turn (reflection, repair worker) |
| Source re-referenceable | ✅ Old edges remain in the graph, and provenance down to the source episode (`AddEpisodesToEdge`) is traceable | △ Previous file versions can be restored from Git history, but event-time queries are structurally impossible |
| Point-in-time query ("Who in June?") | ✅ Directly supported by a `valid_at ≤ t < invalid_at` filter | ❌ Only an approximation based on commit timestamps |
| Extra LLM call cost | One judgment per edge (skipped for exact matches) plus timestamp extraction | No separate judgment call; instead, editing tokens within the agent turn and duplicated `<memory_update>` tokens |
| Infrastructure requirements | Graph DB (Neo4j, FalkorDB, Neptune, etc.) and entity merging | Local Git repository |
| Expected risks / failure modes | LLM misjudgment ends a valid fact early; contradictions stay open if candidate retrieval misses them; normalization not applied for non-English languages; wrong `reference_time` causes cascading misjudgments | Agent fails to delete old lines so contradictions linger in the file; LLM keeps referencing old memory in history; concurrent-writer conflicts |

**Architecture Selection Guide (If-Then)**

- **If** your requirements include queries asking "what was true back then" (incident RCA, audits, contract history)
  **→ Graphiti-style bi-temporal edges are essential.** Git history cannot reconstruct event time.
- **If** you have a few hundred facts or fewer, most only matter as "current values" (user preferences, coding style), and you need minimal infrastructure
  **→ Letta-style MemFS is enough.** The LLM judgment cost of a graph pipeline would be wasteful.
- **If** concurrent writers (multiple sessions, background workers) update the same fact
  **→ Look at concurrency mechanisms such as Graphiti's analysis/commit separation and MATCH-based updates.** In Letta, this remains an open question in the PR review.
- **If** your users are non-English speakers, such as Korean speakers
  **→ Even with Graphiti, you must add your own multilingual rules equivalent to `_FUTURE_ASSERTION_RE` / `_DEADLINE_RE`.** Without them, "금요일까지 할게요" ("I'll do it by Friday") may be invalidated on Friday.
- **If** you want accurate history and cheap per-turn context at the same time
  **→ A hybrid is recommended.** Keep a bi-temporal graph as the source of truth, and on each turn inject a **"current snapshot" block** that renders only open edges (`invalid_at IS NULL`), together with a Letta-style "newer wins" rule.

---

## 5. Applying This to Your Own Project (Experiment Design)

### Scenario: An Internal On-Call and Service-Ownership RCA Agent

Suppose you are building an agent that, when an incident occurs, reads Slack threads, handoff documents, and deployment notes, and answers "who currently owns this service, who owned it at the time, and which API version is involved." In this domain, ownership changes (every quarter), API deprecation announcements, and commitments like "I'll write the rollback script by this Friday" appear mixed together all the time.

**Evaluation dataset**

- About 2,000 episodes spanning 12 months, a mix of synthetic and real
- 300 queries
  - (a) 120 current-fact queries
  - (b) 100 point-in-time queries ("Payments on-call during the March incident")
  - (c) 80 future-tense/commitment queries ("Is a v2 deprecation planned?", "Who is writing the rollback script, and by when?")
- 70% of statements in Korean

### Experimental Arms

| Arm | Configuration |
|---|---|
| **Baseline (A)** | Fact sentences stored as vectors + top-k=8 retrieval. No time fields. Contradiction resolution delegated to the answering LLM |
| **Candidate B (Graphiti-style)** | Edges extracted from episodes, `valid_at`/`invalid_at`/`created_at`/`expired_at` stored, `EndEdge` via `resolve_edge` judgment. English-only regexes (as in the original) |
| **Candidate B' (Graphiti-style + Korean rules)** | B plus Korean rules for future tense (`~할 예정`, `~하겠`, `~ㄹ게요`), deadlines (`~까지`, `기한`, `마감`), and state end (`~부로 종료`, `더 이상 ~않`, `만료`) |
| **Candidate C (Letta-style)** | The agent directly edits per-service memory files (`services/payment.md`) + Git commit. A "newer wins" block is injected on change. Past queries are handled via a `git log -p` tool |
| **Hybrid (D)** | Uses B' as the source of truth. Each turn, only open edges with `invalid_at IS NULL AND expired_at IS NULL` are rendered into per-service snapshot files and injected with the "newer wins" rule. A graph time-filtered search tool is called only for point-in-time queries |

### Metrics

- **Stale Answer Rate:** the share of current-fact queries answered with an invalidated old fact
- **Point-in-time Accuracy:** accuracy on point-in-time queries
- **False Invalidation Rate:** the share of still-valid facts that were closed out (measured via graph audit)
- **Commitment Retention:** the share of commitments and plans correctly retained before and after the deadline passes
- **Ingestion LLM calls / tokens per episode**, **context tokens per query**, **p95 query latency**, **tool re-calls per query**

### Hypotheses (in Falsifiable Form)

1. **H1 (value of the time axes):** B reduces Stale Answer Rate by **at least 50% relative** to A.
   → If the reduction is under 20%, conclude that the answering LLM's own contradiction resolution is sufficient in this domain and reject H1.
2. **H2 (need for language rules):** On the Korean-statement subset, B' has Commitment Retention **at least 15 percentage points higher** than B.
   → If the gap is under 5 points, conclude that the LLM extraction step already handles Korean deadline expressions correctly and rule-based post-processing is unnecessary.
3. **H3 (Letta-style limits):** C's Point-in-time Accuracy is **at least 25 points lower** than B', and tool re-calls per past query are **at least 2x** higher.
   → If this is refuted, it means past queries are practical from Git history alone, so consider the simpler-infrastructure C first.
4. **H4 (hybrid efficiency):** D **cuts context tokens per query by 40% or more** versus B', while Stale Answer Rate and Point-in-time Accuracy **degrade by no more than 2 points** versus B'.
   → If accuracy degradation exceeds 5 points, conclude that snapshot rendering is trimming important context (recently ended facts), and re-run with a variant that adds "edges ended within the last N days" to the snapshot.
5. **H5 (cost boundary):** If B/B' average **more than 3** judgment calls per episode, ingestion cost exceeds answering cost at 10,000 episodes per day.
   → In that case, validate an optimization that extends the `find_exact_duplicate_edge` step into an embedding-similarity-based pre-filter.

---

## 6. Applicability Conditions and Remaining Limitations

**Edge cases the open-source projects have not fully solved**

- **Contradictions outside candidate retrieval:** Graphiti treats only candidates from the same node pair as targets for contradiction judgment.
  - If entity merging fails ("결제팀" vs. "Payments") and nodes split, the old fact stays open.
  - The same problem occurs when relation names differ ("OWNS" vs. "ON_CALL_FOR").
- **Partial contradictions and multi-valued facts:** For "Alice and Bob co-own this," if only Bob drops out, whether to end one edge or update both is left to the LLM's judgment.
- **`reference_time` contamination:** When bulk-importing (backfilling) past documents, problems arise if `reference_time` is set to the ingestion time rather than the document's authoring date. Future-tense normalization clamps `valid_at` to the wrong point in time, and the invalidation order gets inverted.
- **Silent time loss:** Timestamp parsing failures leave only debug logs, so operators can hardly notice when edges without time information accumulate.
- **Lingering contradictions in Letta's history:** `<memory_update>` does not erase the earlier memory context from the conversation; it overrides it with a "newer wins" rule. In long sessions, if the model misses the rule, it may cite old facts. Removal of the concurrent-writer warning text and the accuracy of transcript-based corrections remain open questions in the PR #5306 review.

**Production adoption checklist**

1. **Have you defined a `reference_time` contract?** For live conversation, backfilled documents, and reprocessing, have you specified the source of `reference_time` (message timestamp, document metadata, ingestion time) and added validation that rejects ingestion when it is missing?
2. **Do you have per-language time rules?** Have you added future-tense, deadline, and state-end regexes (or a classifier) for your service languages, and built test cases that distinguish whether "~까지" is a deadline or a state end?
3. **Have you secured invalidation observability?** Do counters like `edge.ended` and `edge.deduplicated` appear on a dashboard, and do you alert when the end rate per ingestion batch spikes? A spike signals LLM misjudgment.
4. **Is there a recovery path?** Do you have an operational tool to revive edges that were ended by mistake? For Graphiti, that means clearing `invalid_at`/`expired_at`; for Letta, `git revert`.
5. **Have you set a concurrent-writer policy?** Have you specified how conflicts are handled (optimistic commit, MATCH-based update, file locking) when multiple ingestion workers or background agents update the same fact?

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. Isn't a single `valid_at`/`invalid_at` pair enough? Why do you need two time axes, including `created_at`/`expired_at`?**

- **Key insight:** "When was it true?" and "When did we know it?" are different questions.
- **Example:** Suppose the owner changed on June 1, but the agent only learned of it on June 20. With event time alone, you cannot answer the audit question "Why did the agent page Chulsoo Kim during the June 10 incident?" The system's knowledge at that moment can only be reproduced through the record time axis.
- **Trade-off:** You add two fields and make query conditions more complex. In return, you get soft invalidation without deletion (just stamping `expired_at`) and reproducible audits.
- **Evidence in Graphiti:** `EndEdge` setting `invalid_at` and `expired_at` together, and `_entity_edge_record` protecting the time fields as explicit fields, are the mechanisms that enforce this separation at the storage layer.

**Q2. If you leave contradiction judgment to an LLM, it will misjudge sometimes. How would you draw the boundary between rules and the LLM?**

- **Key insight:** Correct only the "narrow patterns where the LLM is systematically wrong" with deterministic rules, and leave open-ended semantic judgment to the LLM.
- **Evidence in Graphiti:** The pattern of mistaking a deadline for an end date, and the pattern of stamping a future-tense `valid_at` in the future, are post-processed with regexes (`_DEADLINE_RE`, `_FUTURE_ASSERTION_RE`). Whether "Alice left Acme" contradicts "Alice works at Acme" is decided by the LLM `resolve_edge`. Also, `find_exact_duplicate_edge` filters exact matches first, cutting LLM calls themselves.
- **Additional point:** The cost of misjudgment is asymmetric. Ending a valid fact (False Invalidation) is riskier. It is worth noting that soft invalidation is a safety net that makes this risk recoverable.

**Q3. Between Letta's approach of overwriting memory and keeping history in Git, and Graphiti's bi-temporal graph, which would you choose for a personal coding agent?**

- **Key insight:** Decide based on query patterns and scale.
  - A coding agent's memory (conventions, preferences, project structure) mostly matters only as "current values," and at a few hundred lines it is small enough for a human to read and fix. In that case, a graph DB, entity merging, and per-edge LLM judgment are over-engineering.
  - But you should also point out the weaknesses of the Letta approach. If the agent doesn't delete old lines, contradictions linger, and since old memory remains in history, compliance with the "newer wins" rule depends on the model.
- **Example conclusion:** "I'd default to MemFS, and promote to a graph the moment point-in-time queries or multi-writer requirements appear. I'd set the promotion trigger on the frequency of concurrent-writer conflicts and failed correction handling, as flagged in the PR #5306 review."

**Q4. How should you handle multiple episodes being ingested concurrently that try to end the same edge, or a case where one side deletes the edge?**

- **Key insight:** Separate judgment (slow, LLM calls) from application (fast, DB writes), and use optimistic concurrency control that records what was observed at judgment time and validates it at commit.
- **Evidence in Graphiti:**
  - `ResolutionTrace` holds the candidates seen (`seen_duplicate_candidates`, `seen_invalidation_candidates`) and the stored-edge snapshots (`watch_stored_edges`).
  - Commits are applied as `ChangeSet` operations (`EndEdge`, `AddEpisodesToEdge`).
  - `get_entity_edge_update_bulk_query` uses MATCH instead of MERGE, so it does not resurrect edges deleted by another writer.
  - `EndEdge.only_if_open` provides idempotency by not overwriting the end time of an already-ended edge.
- **Trade-off:** MATCH-based updates implement a "deletion wins" policy, so under concurrent commits an update operation can be silently dropped. A senior-level answer would also propose countermeasures: tally dropped operations in reports and, if necessary, route them to a re-analysis queue.
