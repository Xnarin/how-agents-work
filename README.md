<div align="center">

<a href="https://xnarin.github.io/how-agents-work/en/">
  <img src="./docs/public/banner.jpg" alt="How Agents Work — Dissecting 34 Real Open-Source AI Agent Codebases" width="100%" />
</a>

<br />

# How Agents Work

**Dissecting 34 production open-source AI agent codebases & merged PRs into a searchable bilingual textbook, 19 code playbooks, 100 interview Q&As, and a benchmark-verified Agent Skill.**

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
  <a href="./docs/benchmark.md">
    <img src="https://img.shields.io/badge/LLM_Routing_Sim-18%2F18_Trigger-F59E0B?style=for-the-badge&logo=target&logoColor=white" alt="LLM Routing Simulation 18/18" />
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
> 1. **Path & line-range checks (`harness/04_verify.mjs`):** All **2,629 GitHub permalinks** across the 143 EN/KO docs (**115 links** bundled inside the 19 skill playbooks) are pinned to local commit SHAs and checked for file existence, valid `#Lstart-Lend` bounds, balanced code fences, and 100/100 interview Q&A completeness. *Note: automated checks validate file paths and line bounds, not semantic equivalence between prose claims and code behavior.*
> 2. **Evidence vs. Inference separated:** Every section distinguishes `[Developer Evidence]` (quoted from PRs, issues, or source comments) from `[AI Code Inference]`.
> 3. **Executable playbook tests:** 9 boundary edge cases (single-line 20KB log offloading, 16K forced overflow, tight prompt floor, oversized summary fallback, cross-session artifact isolation) are covered by [`tests/test_playbook_01.py`](./tests/test_playbook_01.py).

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

| Skill | What It Does | Context Footprint |
|---|---|---|
| [`how-agents-work`](./skills/how-agents-work/SKILL.md) | 5-mode AI agent advisor & **code reviewer** (`Explain` · `Design` · `Review` · `Debug` · `Implement`) backed by 19 bundled playbooks | ~100 tok idle · **~5K tok when triggered** (2.5% of 200K window) |
| [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) | Standalone interactive AI Agent system-design mock interviewer with **100 bundled Q&As** (`references/`) | Loads 1 track on demand |

> [!TIP]
> **Progressive Disclosure:** `how-agents-work` never dumps the 5 MB textbook into context. It reads a lightweight routing table and loads **only the 1–2 matching chapter playbooks** (`references/*.md`) per question — costing ~\$0.01 per trigger (~\$0.001 cached).

### Option C — Run the Searchable Site Locally
```bash
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install
npm run docs:dev
```

---

## Real Bug Catches — Dogfooding `Review` Mode on This Repo's Own Harness

Before asking anyone to install the skill, we ran `how-agents-work` (`Review` mode) on **this repository's own [`harness/lib/llm.mjs`](./harness/lib/llm.mjs) & [`harness/02_pass1.mjs`](./harness/02_pass1.mjs)** ([full 6-finding report](./docs/review-demo.md)). Two independently reproduced catches:

| Real Bug Found by the Skill | Before (Our Original Code) | After (Skill's Proposed Fix) | Open-Source Precedent |
|---|---|---|---|
| **Finding 4 — Nested code-fence JSON crash** (`llm.mjs:L282`) | Regex matched the first closing ```` ``` ```` inside a JSON string value → parse crash on nested code blocks | Balanced JSON extraction ignoring fences inside string literals → **passes both nested & wrapped JSON** | Verified directly via reproduction tests |
| **Finding 1 — Silent stream truncation & missed billing** (`llm.mjs:L109`) | Stream ending without `message_stop` returned truncated partial text as success & skipped ledger cost logging | Verify `message_stop`, classify mid-stream `overloaded_error` as retryable, separate idle vs. total timeouts | `browser-use` (\$1.84 billed vs. \$0.0074 logged incident), OpenCode, Gemini CLI |

---

## Before vs. After — What the Skill Actually Changes

> **Prompt:** *"Design context management & overflow recovery for an RCA agent where log tool outputs blow past 150K tokens and summarization itself can fail."*

| Without Skill (Baseline) | **With `how-agents-work` Skill** |
|---|---|
| Generic advice: *"summarize older turns, truncate logs, add retries"* | Compares **Deep Agents** (`fraction=0.85`, `keep=0.10`, `TruncateArgsSettings`), **Cline** (`PR #10651` sidecar + deterministic `overflowRecovery` banning LLM calls), **OpenCode** (`PRECOMPUTE_LEAD=60,000`), and **Letta** |
| **0** real code links or PR references | Cites **6–10 commit-pinned GitHub permalinks** & real production bug PRs |
| Often misses subtle failure loops | Flags **recovery-loop traps**, prompt-cache prefix invalidation, and ships a runnable sketch + A/B verification plan |

### Skill Benchmark & 3-Arm Ablation

We ran transparent evaluations with limitations documented upfront ([full report](./docs/benchmark.md) · [18-case routing JSON](./evals/routing_simulation_18cases.json) · [v3 ablation JSON](./evals/results_v3_ablation.json) · [real Review-mode dogfooding demo](./docs/review-demo.md)):

1. **LLM Routing Simulation (18 cases — 14 positive across all 5 modes incl. `Implement` + 4 negative):**
   - Trigger Classification: **18 / 18 (100%)** (0/4 false positives) · 5-Mode Classification: **14 / 14 (100%)** · All-Expected Playbooks Included: **14 / 14 (100%)** · Exact Set Match: **9 / 14 (64.3%)** *(remaining 5 added 1 related companion playbook; API simulation, not live CLI runtime)*.
2. **v3 3-Arm Ablation (6 Design scenarios, self-routed, `max_tokens=16384`, Blind `opus-5-5` Judge):**
   - **Full Skill v2 vs. Instructions Only:** **6 / 6 wins (100%)** · Total **29.42 → 34.33 (+4.92)** · *Excluding evidence axis:* **25.25 → 26.00 (+0.75)** — proving the gain comes from the distilled open-source playbooks, not prompt phrasing alone.
   - **Full Skill v2 vs. Baseline:** **4 / 6 wins (66.7%)** · Total **31.83 → 33.25 (+1.42)** · Evidence Grounding **5.33 → 8.42 (+3.08)** · Permalinks **0 → 30** · Real PRs **1 → 31**. *Honest caveat:* excluding the evidence axis, Baseline averaged **26.50 vs. 24.83** across all 6 scenarios — we added an `Independent Failure-Mode Review` rule and removed fixed word caps in `SKILL.md` to counter anchoring.
3. **Real Code Review Demo (Dogfooding):** See what `how-agents-work` catches when reviewing this repository's own [`harness/lib/llm.mjs`](./harness/lib/llm.mjs) & [`harness/02_pass1.mjs`](./harness/02_pass1.mjs) in **[`docs/review-demo.md`](./docs/review-demo.md)**.

---

## Real Engineering Findings Inside

- **Cline ([`PR #10651`](https://github.com/cline/cline/pull/10651), `CLINE-2503`):** Keeps `messages.json` append-only and writes compacted working context to a prefix-hashed sidecar. During `overflowRecovery=true`, **LLM summarization is forbidden** — recovery must be deterministic so it never depends on another failing LLM call.
- **OpenCode:** Starts background compaction `PRECOMPUTE_LEAD = 60,000` tokens before the ceiling (observing p99 step growth of ~25,000 tokens) and retries with progressive `SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35]`.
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

## How It Was Built (Zero-Hallucination Pipeline)

```mermaid
flowchart LR
  A["01_collect.mjs (Free)<br/>Shallow Clone + Pin SHA<br/>Line-Numbered Slicing + PR Dump"] --> B["02_pass1.mjs<br/>34 Repo Extractions<br/>170 Mechanisms"]
  B --> C["03_pass2.mjs<br/>19 Chapters · 41 Problems<br/>4-Repo Cross Comparison"]
  C --> D["04_verify.mjs (Free)<br/>2,621 / 2,621 Permalinks<br/>100% Verified vs Local Git"]
  D --> E["Playbooks + EN Edition<br/>100 Interview Q&As<br/>Skill A/B Eval (91.7%)"]
```

All pipeline scripts live in [`harness/`](./harness/) (zero-dependency Node.js ESM) so anyone can extend this textbook to new open-source repositories or re-verify every citation:

```bash
npm run verify       # Verify all 2,621 permalinks against local clones
npm run eval:skill   # Re-run the Blind A/B Skill benchmark
npm run docs:build   # Build static VitePress site
```

---

## License

[MIT](./LICENSE) © 2026 [Xnarin](https://github.com/Xnarin)
