# How Agents Work — Dissecting 34 Real Open-Source AI Agent Codebases

> **English** | [한국어 (README.ko.md)](./README.ko.md) | [Live Web Textbook (GitHub Pages)](https://xnarin.github.io/how-agents-work/en/)

**Stop guessing how production AI agents solve context bloat, doom loops, memory conflicts, MCP scaling, and prompt injection.**  
**How Agents Work** dissects **34 production open-source AI agent repositories** (pinned to exact commit SHAs) and their **merged GitHub PRs/Issues** into a searchable bilingual textbook, 19 actionable code playbooks, 100 interview Q&As, and a benchmark-verified **Agent Skill**.

| Metric | Verified Result |
|---|---|
| Open-source codebases analyzed | **34 repositories** (Coding, General, Frameworks, Memory, RAG, MCP, Security, Gateway, Eval/Obs) |
| Engineering chapters & problems | **19 chapters · 41 production problems** (Full English + Korean Edition, 35,500+ lines) |
| Commit-pinned code permalinks | **2,621 / 2,621 verified (100% pass, 0 hallucinations)** against local git clones |
| Evidence discipline | Strict separation of `📌 Developer Evidence` (PR/Issue/Comments) vs `🧠 AI Code Inference` |
| Agent Skill Blind A/B Eval (`opus-5-5` Judge) | **11 / 12 wins (91.7%)** · Verified permalinks **0 → 80** · Real PR citations **1 → 72** |

---

## Quick Start

### 1. Read Online or Run the Local Searchable Textbook (VitePress + Mermaid)
- **Live Site (EN / KO):** https://xnarin.github.io/how-agents-work/en/
- **Run Locally:**
```bash
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install
npm run docs:dev
```
Press `Ctrl+K` (or `Cmd+K`) to search across all **19 chapters, 41 problems, 19 playbooks, 100 interview Q&As, and 34 architecture cards**.

### 2. Install as an Agent Skill (Claude Code · Codex · Cursor · Antigravity)
```bash
npx skills add Xnarin/how-agents-work
```
Included progressive-disclosure skills under [`skills/`](./skills/):
- **`how-agents-work`** ([`SKILL.md`](./skills/how-agents-work/SKILL.md)): Evidence-backed AI agent architecture advisor. Loads only the 1–2 relevant chapter playbooks (~5K tokens, ~2.5% of a 200K context window) per query.
- **`agent-interview-drill`** ([`SKILL.md`](./skills/agent-interview-drill/SKILL.md)): Interactive AI Agent system-design mock interviewer backed by 100 open-source-grounded Q&As.

---

## Skill OFF vs Skill ON — Blind A/B Benchmark

To verify whether the Agent Skill genuinely improves architecture output rather than being generic prompt fluff, we ran a **12-scenario Blind A/B evaluation** (`claude-sonnet-5-5` subject, `claude-opus-5-5` Judge with randomized A/B position swapping).  
Full report: [`docs/benchmark.md`](./docs/benchmark.md) · Raw JSON: [`evals/results.json`](./evals/results.json).

| Metric | Baseline (Skill OFF) | **How Agents Work Skill ON** | Delta |
|---|---:|---:|---:|
| **Blind Judge Win Rate** | 1 / 12 (8.3%) | **11 / 12 (91.7%)** | **+83.3%p** |
| **Mean Total Score (/40)** | 31.63 | **34.13** | **+2.50 (+7.9%)** |
| **Open-Source Evidence Grounding (/10)** | 5.71 | **8.92** | **+3.21 (+56.2%)** |
| **Actionability (/10)** | 8.17 | **8.54** | **+0.38** |
| **Verified Commit Permalinks Cited** | 0 | **80** | **+80** |
| **Real PR / Issue Citations** | 1 | **72** | **+71** |

---

## Highlights — Real Engineering Findings Inside

- **Cline (`PR #10651`, `CLINE-2503`):** Keeps `messages.json` append-only and stores compacted context in a separate sidecar with prefix-hash validation — and forbids LLM summarization during `overflowRecovery=true` so recovery never depends on another failing LLM call.
- **OpenCode:** Starts background compaction precomputation `PRECOMPUTE_LEAD = 60,000` tokens ahead of the ceiling (observing p99 step growth of ~25,000 tokens) and retries with progressive `SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35]`.
- **Deep Agents:** Two-stage context defense — `FilesystemMiddleware` offloads oversized tool results immediately, while `TruncateArgsSettings` trims old tool-call arguments before triggering full `SummarizationMiddleware` (`fraction = 0.85`, `keep = 0.10`), plus `fork` subagents preserve prompt cache prefixes by keeping the system prompt untouched.
- **CrewAI (`PR #4420`, `PR #8142`):** Replaced 4 separate memory classes with unified `Memory` + `ConsolidationFlow` (`consolidation_threshold = 0.85`, `consolidation_limit = 5`) and deliberately chose at-least-once writes delegating dedup to consolidation.
- **Zep Graphiti vs Letta vs Mem0:** Bi-temporal fact invalidation (`valid_at` / `invalid_at`) vs OS-style self-editing memory blocks vs external fact extraction.

---

## What's Inside (19 Chapters · 34 Open-Source Repositories)

<details>
<summary><strong>19 Chapters (41 Production Problems) — Click to expand</strong></summary>

1. **Context Engineering** — Tool output offloading, long-horizon compaction, selective RepoMap/DOM injection
2. **Memory** — Long-term fact extraction & conflict resolution, scoping & forgetting
3. **Planning** — Dynamic replanning on failed assumptions, task decomposition & progress tracking
4. **Tool Calling** — Selection at 90+ tools/MCP scale, malformed JSON recovery, Agent-Computer Interface (ACI)
5. **Error Recovery** — Infra vs logic failure classification, rollback & self-correction
6. **Loop Control** — Doom-loop / oscillation detection, multi-axis termination & budget guards
7. **State Management** — Durable checkpointing & pause/resume, time-travel branching & replay
8. **Multi-Agent** — Context handoffs, supervisor-worker delegation, subagent isolation & cache sharing
9. **Human in the Loop** — Risk-tiered approval policies, interrupt/edit/resume flows
10. **RAG** — Corrective retrieval & query rewriting, hybrid graph retrieval & citation integrity
11. **Evaluation** — Trajectory & tool-use grading, LLM-as-a-Judge CI regression testing
12. **Observability** — OpenTelemetry distributed agent tracing, production failure triage
13. **Cost Optimization** — Prompt caching prefix stability, model routing & cost accounting
14. **Concurrency** — Parallel tool execution ordering, shared state & file race prevention
15. **Reliability** — Idempotency on retry/resume, sandboxing & safety boundaries
16. **MCP & Extensible Tool Ecosystem** — Protocol lifecycle/transports, Skills · Hooks · Elicitation
17. **Agent Security & Guardrails** — Indirect prompt injection defense, parallel programmable guardrails
18. **Streaming UX & Production Gateway** — Multi-step tool streaming & cancellation, LLM gateway fallbacks & budgets
19. **Next-Gen Agent Memory** — Self-editing OS memory (Letta) vs Mem0 vs Mastra, bi-temporal knowledge graphs (Graphiti)

</details>

<details>
<summary><strong>34 Analyzed Open-Source Repositories — Click to expand</strong></summary>

- **Coding Agents:** OpenCode, OpenAI Codex CLI, Cline, Aider, SWE-agent, Google Gemini CLI
- **General & Web Agents:** OpenHands, OpenManus, Browser Use
- **Agent Frameworks & Production SDKs:** LangGraph, CrewAI, AutoGen, OpenAI Agents SDK, PydanticAI, Deep Agents, Google ADK, Claude Agent SDK, Vercel AI SDK, Mastra, Dify
- **Research & RAG:** GPT Researcher, Open Deep Research, LightRAG, RAGFlow, Microsoft GraphRAG
- **Memory Specialists:** Letta (`letta-code`), Zep Graphiti, Mem0
- **Protocol, Security & Gateway:** MCP Python SDK, NVIDIA NeMo Guardrails, LiteLLM
- **Observability & Evaluation:** Langfuse, Arize Phoenix, DeepEval

</details>

---

## Reproducible Open-Source Analysis Harness (`harness/`)

Zero-dependency Node.js (v22+/v24) pipeline designed to prevent LLM hallucinations:

```text
01_collect.mjs (free)      → git clone --depth 1 + pin exact Commit SHA + line-numbered slicing + GitHub PR dump
02_pass1.mjs               → Repo-centric mechanism extraction (JSON + docs/repos/*.md)
03_pass2.mjs               → Problem-centric 4-repo cross-comparison textbook (docs/chapters/*.md)
04_verify.mjs (free)       → Verify EVERY GitHub permalink file path & line range against local git clones
05_build_playbooks.mjs     → Distill 19 high-density decision & code playbooks (docs/playbooks/ & skill refs)
06_translate_en.mjs        → Generate full English Edition preserving 100% of permalinks
07_build_interview.mjs     → Generate 100 open-source-grounded AI Agent interview Q&As
08_eval_skill.mjs          → Run Blind A/B benchmark (Skill OFF vs Skill ON)
```

```bash
npm run verify       # Verify all 2,621+ permalinks against local cloned repositories
npm run eval:skill   # Re-run the Blind A/B Skill benchmark
npm run docs:build   # Build static VitePress site
```

---

## License

[MIT](./LICENSE) © 2026 Xnarin
