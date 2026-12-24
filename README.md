<div align="center">

<a href="https://xnarin.github.io/how-agents-work/en/">
  <img src="./docs/public/banner.jpg" alt="How Agents Work — Dissecting 34 Real Open-Source AI Agent Codebases" width="100%" />
</a>

<br />

# How Agents Work

**Dissecting 34 production open-source AI agent codebases & merged PRs into a searchable bilingual textbook, 19 code playbooks, 100 interview Q&As, and an ablation-evaluated Agent Skill.**

<p>
  <a href="https://xnarin.github.io/how-agents-work/en/">
    <img src="https://img.shields.io/badge/Live_Textbook-EN_%2F_KO-0EA5E9?style=for-the-badge&logo=bookstack&logoColor=white" alt="Live Textbook" />
  </a>
  <a href="./config/repos.json">
    <img src="https://img.shields.io/badge/Open_Source_Agents-34_Repos-6366F1?style=for-the-badge&logo=github&logoColor=white" alt="34 OSS Agents" />
  </a>
  <a href="./data/verify_report.json">
    <img src="https://img.shields.io/badge/Path_%26_Line_Checked-2%2C629_Links-10B981?style=for-the-badge&logo=checkmarx&logoColor=white" alt="2,629 Path and Line Checked Permalinks" />
  </a>
  <a href="https://github.com/Xnarin/how-agents-work/actions/workflows/ci.yml">
    <img src="https://github.com/Xnarin/how-agents-work/actions/workflows/ci.yml/badge.svg" alt="CI Workflow" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-334155?style=for-the-badge" alt="MIT License" />
  </a>
</p>

**English** · [한국어 README](./README.ko.md) · [Online Textbook (EN)](https://xnarin.github.io/how-agents-work/en/) · [웹 교과서 (KO)](https://xnarin.github.io/how-agents-work/) · [A/B Benchmark](./docs/benchmark.md)

</div>

---

## Why This Exists

Vibe coding makes building an AI agent prototype fast. **Designing one that survives production** — context bloat, doom loops, overflow recovery failures, memory contradictions, 90+ MCP tools, indirect prompt injection — requires real engineering trade-offs.

Instead of vague advice, **How Agents Work** extracts how **34 real open-source AI agent teams** solved these exact problems in actual source code and GitHub PR discussions.

> [!IMPORTANT]
> **Verification Scope (What Is & Isn't Automatically Checked):**
> 1. **Path & line-range checks (`harness/04_verify.mjs`):** All **2,629 GitHub permalinks** across the 145 EN/KO docs (**115 links** bundled inside the 19 skill playbooks) are pinned to local commit SHAs and checked locally (`npm run verify`); CI runs structure, code-fence, interview-count, and skill-sync checks (`npm run verify:ci`) without requiring external repo clones. *Note: automated checks validate file paths and line bounds, not semantic equivalence between prose claims and code behavior.*
> 2. **Evidence vs. Inference separated:** Every section distinguishes `[Developer Evidence]` (quoted from PRs, issues, or source comments) from `[AI Code Inference]`.
> 3. **Executable regression tests (74 passing):** 11 Playbook-01 context edge cases ([`tests/test_playbook_01.py`](./tests/test_playbook_01.py)), 13 harness stream/JSON/CRLF/retry tests (`npm run test:harness`), 46 single-process Chaos Lab tests across 9 suites (`npm run test:reliability` — 45 safety assertions + 1 explicit JSONL 2-instance limitation baseline), and 4 **multi-process SQLite (`node:sqlite`) reliability tests** (`npm run test:multiprocess`) comparing JSONL vs. SQLite across 5 forked OS processes + deterministic hard-kill points A/B/C (\$0, local HTTP tool server).

---

## Quick Start

### Option A — Read the Web Textbook (Zero Setup)
Open **[xnarin.github.io/how-agents-work/en/](https://xnarin.github.io/how-agents-work/en/)** and press `Ctrl+K` (or `Cmd+K`) to search across **19 chapters · 41 problems · 19 playbooks · 100 interview Q&As · 34 repo cards**.

### Option B — Install as an Agent Skill (Claude Code · Codex · Cursor · Antigravity)
Works out of the box with the universal [`npx skills`](https://github.com/vercel-labs/skills) CLI:

```bash
# Install all skills (recommended)
npx skills add Xnarin/how-agents-work

# Or install a single skill
npx skills add Xnarin/how-agents-work --skill how-agents-work
npx skills add Xnarin/how-agents-work --skill agent-interview-drill
```

| Skill | What It Does | Context Footprint ([Measured via Claude Tokenizer](./evals/token_budget.json)) |
|---|---|---|
| [`how-agents-work`](./skills/how-agents-work/SKILL.md) | 5-mode AI agent advisor & **code reviewer** (`Explain` · `Design` · `Review` · `Debug` · `Implement`) backed by 19 bundled playbooks | **251 tok idle** (frontmatter) · **~8.1K** (1 playbook) / **~14K tok** (2 playbooks; `13,935` median across all 171 pairs, `13,823` median / `14,134` mean across 14 routed cases on `claude-sonnet-4-6`, ~7% of 200K window) |
| [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) | Standalone interactive AI Agent system-design mock interviewer with **100 bundled Q&As** (`references/`) | Loads 1 track on demand |

> [!TIP]
> **Progressive Disclosure & Language Note:**
> - Loading all 19 playbooks at once costs **108.8K tokens**; in our 14 positive routing cases all 14 selected 2 playbooks, averaging **~14K tokens** (`SKILL.md` 2,516 tok + 2 playbooks) — still reducing context load by **~87%** (~\$0.04 uncached, ~\$0.004 cached).
> - **Playbook language:** While the 19 textbook chapters (41 problems) are bilingual (EN/KO) and `SKILL.md` is in English, the **19 bundled `references/*.md` playbooks are currently written in Korean** (which uses more tokens than equivalent English text; frontier models read them cross-lingually and reply in your prompt's language).

### Option C — Run the Searchable Site Locally
```bash
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install
npm run docs:dev
```

---

## Real Bug Catches — Dogfooding `Review` Mode on This Repo's Own Harness

Before asking anyone to install the skill, we ran `how-agents-work` (`Review` mode) on **this repository's own [`harness/lib/llm.mjs`](./harness/lib/llm.mjs) & [`harness/02_pass1.mjs`](./harness/02_pass1.mjs)** ([full 6-finding report](./docs/review-demo.md)), then **applied the fixes directly in [`harness/lib/llm.mjs`](./harness/lib/llm.mjs)** and locked them with [`tests/test_llm_harness.mjs`](./tests/test_llm_harness.mjs) (`npm run test:harness`, 13/13 passing):

| Real Bug Found by the Skill | Before (Original Code) | After (Applied in `harness/lib/llm.mjs`) | Open-Source Precedent |
|---|---|---|---|
| **Finding 4 — Nested code-fence JSON crash** | Regex matched the first closing ```` ``` ```` inside a JSON string value → parse crash on nested code blocks | String-aware balanced-brace `extractJsonObject` ignoring fences inside string literals → **passes nested & wrapped JSON** | Verified via `tests/test_llm_harness.mjs` |
| **Finding 1 — Silent stream truncation & mid-stream error billing gap** | Missing `message_stop` / `stop_reason` returned truncated text as success; malformed SSE JSON silently skipped; mid-stream `overloaded_error` skipped cost logging | Enforce `message_stop` + explicit valid `stop_reason` (`STREAM_TRUNCATED` / `STREAM_NO_STOP_REASON`), fail on malformed SSE JSON, deduplicate SSE `id:`, record partial usage, enforce idle + total timeouts | `browser-use` (\$1.84 billed vs. \$0.0074 logged incident), OpenCode, Gemini CLI |
| **Finding 5 — Unbounded `retry-after` & 501 retries** | Followed arbitrary `retry-after` delays and retried non-retryable `501/505` | Cap `retry-after` hints at 60s with jitter and exclude `501/505` (`isRetryableStatus`, `computeRetryDelayMs`) | Vercel AI SDK, OpenCode |

---

## Case Study #1 — Streaming & Tool-Call Reliability Chaos Lab ($0 Local Fault Injection)

Prompted by external developer feedback (*"success = explicit stop reason + valid parse, never just 'the stream ended'"*), we built a **zero-API-cost local HTTP SSE fault-injection lab** ([`labs/01-stream-tool-reliability/`](./labs/01-stream-tool-reliability/) · [full case study](./docs/case-studies/01-stream-tool-reliability.md) · [JSON report](./evals/reliability_lab_results.json)) that injects real TCP `socket.destroy()`, truncated tool-call JSON, post-execution crashes before ledger commit, regenerated `tool_call_id`s, divergent retries, and duplicate SSE chunks:

```bash
npm run lab:reliability    # 8 deterministic scenarios (0/8 vs 8/8) + 100-run seeded fault benchmark (81 single + 19 compound, ~5s, $0)
npm run test:reliability   # 46 isolated tests across 9 suites (incl. IDEMPOTENCY_CONFLICT, event-boundary + sampled byte cuts, JSONL 2-instance limitation)
npm run lab:multiprocess   # Fair 5-OS-process fork()+barrier comparison: JSONL vs. SQLite across 12 scenarios & 10 metrics ($0)
npm run test:multiprocess  # SqliteLedger WAL/partial-UNIQUE/fencing + 5-process contention & Point A/B/C hard-kill recovery tests
```

| Scenario | Fault Injected | Naive Baseline (`0/8`) | Hardened Architecture (`8/8`) |
|---|---|---|---|
| **S1** | Mid-text TCP cut & missing `stop_reason` | Saved truncated text as final answer | Rejected (`STREAM_READ_ERROR` / `MISSING_STOP_REASON`), `savedFinalAnswer = null` |
| **S2** | Truncated tool-call JSON (`amount: 50` vs `5000`) | Executed partial args (`charge_card(50)`) | Rejected before execution (`0` side effects) |
| **S3a / S3b** | Post-exec crash before commit (same vs. **regenerated `tool_call_id`**) | Double-charged (`2x`) — even `tool_call_id`-only ledger missed new ID | `1x` side effect via disk WAL `PENDING` + dual key (`executionKey` + `semanticKey`) |
| **S3c** | Two Generals boundary (`UNSAFE_WRITE` email crash before commit) | Auto-retried non-idempotent email (`2` sent) | Halted safely (`UNKNOWN_OUTCOME_HALT` for reconciliation, `1` sent) |
| **S4** | Tool ran & saved, model never saw result | Re-executed tool (`2` duplicate tickets) | Replayed stored result from ledger (`REPLAYED_STORED_RESULT`, `1` ticket) |
| **S5** | Divergent retry (Attempt 1: `A1` → Attempt 2: `B2`) | Orphan side effect (`[A1, B2]` both active) | Explicit policy verified: `replay-first` (`[A1]`), `compensate` (`[B2]`, 1 cancel), `halt` |
| **S6** | Duplicate / late SSE chunks after reconnect | Corrupted text & broken tool JSON | Dropped 3 duplicate/late chunks by `event_id`; intact text & JSON |
| **Seeded Fault Benchmark (`100` runs, `seed=42`)** | Simulated 81 single-fault + 19 compound-fault runs *(not a production failure rate)* | **100 / 100 invariant violations** *(falseSaves=26, partialToolExec=13, dup=22, orphans=7, corrupted=32)* | **0 / 100 invariant violations** in defined benchmark (+ event-boundary exhaustive & 65 sampled byte cuts, `IDEMPOTENCY_CONFLICT`, WAL torn-write, Saga pre-flight check, in-process 5-worker race) |
| **Multi-Process Benchmark (`5` OS processes × `12` scenarios)** | `child_process.fork()` barrier + independent HTTP tool server + Point A/B/C OS hard kills ([JSON report](./evals/multiprocess_reliability_results.json) · [12-concept CS study guide (KO)](./docs/case-studies/01-stream-tool-reliability-study-guide.md)) | **JSONL (`DurableLedger`)**: `40` ext calls, **`8` duplicate side effects**, **`0` conflicts detected** (missed 4/4), normal control `5/5` | **SQLite (`SqliteLedger`, `node:sqlite`)**: `17` ext calls (-57.5%), **`0` duplicate side effects**, **`4/4` conflicts detected**, **`0` incorrect replays**, normal control `5/5`, recovery `3/3`, manual reconciliation `2` |

---

## Before vs. After — What the Skill Actually Changes

> **Prompt:** *"Design context management & overflow recovery for an RCA agent where log tool outputs blow past 150K tokens and summarization itself can fail."*

| Without Skill (Baseline) | **With `how-agents-work` Skill** |
|---|---|
| Generic advice: *"summarize older turns, truncate logs, add retries"* | Compares **Deep Agents** (`fraction=0.85`, `keep=0.10`, `TruncateArgsSettings`), **Cline** (`PR #10651` sidecar + deterministic `overflowRecovery` banning LLM calls), **OpenCode** (`PRECOMPUTE_LEAD=60,000`), and **Letta** |
| **0** real code links or PR references | Cites **3–6 commit-pinned GitHub permalinks** (avg 4.7/scenario in v4) & real production bug PRs |
| Often misses subtle failure loops | Flags **recovery-loop traps**, prompt-cache prefix invalidation, and ships a runnable sketch + A/B verification plan |

### Skill Benchmark & 3-Arm Ablation (v4 — Current `SKILL.md` v2.1)

We ran transparent evaluations with limitations and `SKILL.md` SHA-256 provenance recorded upfront ([full report](./docs/benchmark.md) · [v4 ablation & routing JSON](./evals/results_v4_ablation.json) · [previous v3 JSON](./evals/results_v3_ablation.json) · [tokenizer measurements](./evals/token_budget.json) · [Review-mode dogfooding demo](./docs/review-demo.md)):

1. **LLM Routing Simulation (`18` cases: `14` positive across all 5 modes incl. `Implement` + `4` negative):**
   - Trigger Classification: **18 / 18** (`14/14` positive recall, `4/4` negative specificity — note small negative sample) · 5-Mode Classification: **14 / 14 (100%)** · All-Expected Playbooks Included: **14 / 14 (100%)** · Exact Set Match: **9 / 14 (64.3%)** *(remaining 5 added 1 related companion playbook; API simulation, not live CLI runtime)*.
2. **v4 3-Arm Ablation (`N=6` Design scenarios, self-routed, `max_tokens=32768`, all `18/18` runs `end_turn`, Blind `opus-5-5` Judge, `SKILL.md` SHA-256 `1360c6b450a0...`):**
   - **Full Skill v2.1 (Arm C) vs. Baseline (Arm A):** **6 / 6 wins** · Total **30.17 → 35.25 (+5.08)** · *Excluding evidence axis:* **25.33 → 26.83 (+1.50, won all 6/6)** · Edge-Case Defense recovered from **-1.42 (v3)** to **8.83 vs. 8.83 (0.00)** after adding `Independent Failure-Mode Review` and removing fixed word caps · Permalinks **0 → 28** · Real PRs **0 → 33**.
   - **Full Skill v2.1 (Arm C) vs. Instructions Only (Arm B):** **6 / 6 wins** · Total **29.25 → 35.00 (+5.75)** · *Excluding evidence axis:* **25.00 → 26.75 (+1.75)** — suggesting the gain comes primarily from the distilled open-source playbooks rather than prompt phrasing alone.
   - *Scoring & methodology caveats:* Pairwise judging grades `(Arm A vs Arm C)` and `(Arm B vs Arm C)` independently with A/B position swapping, which is why Arm C averages **35.25** in C-vs-A and **35.00** in C-vs-B. Also note: small sample (`N=6`), single judge model, longer Arm C outputs (~15.3K vs. ~10.0K chars), imperfect blinding (only Arm C includes GitHub permalinks, so the judge can infer which side used the skill), and raw v4 response texts were not archived (future runs support `--save-outputs`).
3. **Real Code Review Demo (Dogfooding):** See what `how-agents-work` catches when reviewing this repository's own [`harness/lib/llm.mjs`](./harness/lib/llm.mjs) & [`harness/02_pass1.mjs`](./harness/02_pass1.mjs) in **[`docs/review-demo.md`](./docs/review-demo.md)**.

---

## Real Engineering Findings Inside

- **Cline ([`PR #10651`](https://github.com/cline/cline/pull/10651), `CLINE-2503`):** Keeps `messages.json` append-only and writes compacted working context to a prefix-hashed sidecar. During `overflowRecovery=true`, **LLM summarization is forbidden** — recovery must be deterministic so it never depends on another failing LLM call.
- **OpenCode:** Starts background compaction `PRECOMPUTE_LEAD = 60,000` tokens before the ceiling (derived from observed p99 step growth of **~22,000 tokens**) and retries with progressive `SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35]`.
- **Deep Agents:** Two-stage context defense — `FilesystemMiddleware` offloads oversized tool outputs to files while `TruncateArgsSettings` trims old tool-call arguments before full `SummarizationMiddleware` runs. Forked subagents keep the system prompt untouched so **prompt cache prefixes stay hot**.
- **CrewAI ([`PR #4420`](https://github.com/crewAIInc/crewAI/pull/4420), [`PR #8142`](https://github.com/crewAIInc/crewAI/pull/8142)):** Replaced 4 separate memory classes with unified `Memory` + `ConsolidationFlow` (`threshold = 0.85`, `limit = 5`) and deliberately chose **at-least-once writes**, delegating deduplication to consolidation.
- **Zep Graphiti vs. Letta vs. Mem0:** Bi-temporal fact invalidation (`valid_at` / `invalid_at`) vs. OS-style self-editing memory blocks vs. external fact extraction.

---

## Explore the Knowledge Base

<details>
<summary><strong>19 Chapters · 41 Production Problems (EN & KO)</strong> — Click to expand</summary>

| # | Chapter | Key Problems Covered | Playbook |
|---|---|---|---|
| 01 | **Context Engineering** | Tool output offloading, long-horizon compaction, RepoMap/DOM injection | [Playbook](./docs/playbooks/01-context-engineering.md) |
| 02 | **Memory** | Fact extraction & conflict resolution, memory scoping & forgetting | [Playbook](./docs/playbooks/02-memory.md) |
| 03 | **Planning** | Dynamic replanning on failure, task decomposition & progress tracking | [Playbook](./docs/playbooks/03-planning.md) |
| 04 | **Tool Calling** | Scaling to 90+ tools/MCP, malformed JSON retry, ACI design | [Playbook](./docs/playbooks/04-tool-calling.md) |
| 05 | **Error Recovery** | Infra vs. logic failure classification, rollback & self-correction | [Playbook](./docs/playbooks/05-error-recovery.md) |
| 06 | **Loop Control** | Doom-loop / oscillation detection, multi-axis budget termination | [Playbook](./docs/playbooks/06-loop-control.md) |
| 07 | **State Management** | Durable checkpointing & resume, time-travel branching & replay | [Playbook](./docs/playbooks/07-state-management.md) |
| 08 | **Multi-Agent** | Handoffs, supervisor-worker delegation, subagent isolation & cache sharing | [Playbook](./docs/playbooks/08-multi-agent.md) |
| 09 | **Human in the Loop** | Risk-tiered approval policies, interrupt/edit/resume flows | [Playbook](./docs/playbooks/09-human-in-the-loop.md) |
| 10 | **RAG** | Corrective retrieval & query rewrite, hybrid graph RAG & citations | [Playbook](./docs/playbooks/10-rag.md) |
| 11 | **Evaluation** | Trajectory & tool-use grading, LLM-as-a-Judge CI regression | [Playbook](./docs/playbooks/11-evaluation.md) |
| 12 | **Observability** | OpenTelemetry distributed tracing, production failure triage | [Playbook](./docs/playbooks/12-observability.md) |
| 13 | **Cost Optimization** | Prompt caching prefix stability, model routing & cost accounting | [Playbook](./docs/playbooks/13-cost-optimization.md) |
| 14 | **Concurrency** | Parallel tool ordering, shared state & file race prevention | [Playbook](./docs/playbooks/14-concurrency.md) |
| 15 | **Reliability** | Idempotency on retry/resume, sandboxing & safety boundaries | [Playbook](./docs/playbooks/15-reliability.md) |
| 16 | **MCP & Tool Ecosystem** | Protocol lifecycle/transports, Skills · Hooks · Elicitation | [Playbook](./docs/playbooks/16-mcp-and-tool-ecosystem.md) |
| 17 | **Security & Guardrails** | Indirect prompt injection defense, parallel programmable rails | [Playbook](./docs/playbooks/17-security-and-guardrails.md) |
| 18 | **Streaming & Gateway** | Multi-step tool streaming & abort UX, gateway fallbacks & budgets | [Playbook](./docs/playbooks/18-streaming-and-production-gateway.md) |
| 19 | **Next-Gen Memory** | Self-editing OS memory (Letta) vs. Mem0 vs. Mastra, temporal graphs (Graphiti) | [Playbook](./docs/playbooks/19-next-gen-agent-memory.md) |

</details>

<details>
<summary><strong>34 Analyzed Open-Source Repositories</strong> — Click to expand</summary>

- **Coding Agents (6):** OpenCode · OpenAI Codex CLI · Cline · Aider · SWE-agent · Google Gemini CLI
- **General & Web Agents (3):** OpenHands · OpenManus · Browser Use
- **Frameworks & Production SDKs (11):** LangGraph · CrewAI · AutoGen · OpenAI Agents SDK · PydanticAI · Deep Agents · Google ADK · Claude Agent SDK · Vercel AI SDK · Mastra · Dify
- **Research & RAG (5):** GPT Researcher · Open Deep Research · LightRAG · RAGFlow · Microsoft GraphRAG
- **Memory Specialists (3):** Letta (`letta-code`) · Zep Graphiti · Mem0
- **Protocol, Security & Gateway (3):** MCP Python SDK · NVIDIA NeMo Guardrails · LiteLLM
- **Observability & Evaluation (3):** Langfuse · Arize Phoenix · DeepEval

</details>

---

## How It Was Built (Verified-Citation Pipeline)

```mermaid
flowchart LR
  A["01_collect.mjs (Free)<br/>Shallow Clone + Pin SHA<br/>Line-Numbered Slicing + PR Dump"] --> B["02_pass1.mjs<br/>34 Repo Extractions<br/>170 Mechanisms"]
  B --> C["03_pass2.mjs<br/>19 Chapters · 41 Problems<br/>4-Repo Cross Comparison"]
  C --> D["04_verify.mjs (Free)<br/>2,629 / 2,629 Permalinks<br/>Path, Line & Fence Checked"]
  D --> E["19 Playbooks + EN/KO Docs<br/>100 Interview Q&As<br/>v4 3-Arm Ablation (6/6, N=6)"]
```

All pipeline scripts live in [`harness/`](./harness/) (zero-dependency Node.js ESM) so anyone can extend this textbook to new open-source repositories or re-verify every citation:

```bash
npm run verify             # Check all 2,629 permalinks & code fences against local clones (free)
npm run verify:ci          # CI-safe document structure, code-fence & skill-sync check (free)
npm run test:harness       # Run 13 harness JSON/stream/CRLF/retry regression tests (free)
npm run test:reliability   # Run 46 single-process Chaos Lab tests across 9 suites (free)
npm run test:multiprocess  # Run 5-OS-process JSONL vs. SQLite & Point A/B/C hard-kill tests (free)
npm run eval:skill         # Re-run v4 routing & 3-Arm Ablation (requires ANTHROPIC_API_KEY; incurs ~$3–4 API cost)
npm run docs:build         # Build static VitePress site
```

---

## License

[MIT](./LICENSE) © 2026 [Xnarin](https://github.com/Xnarin)
