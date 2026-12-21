---
name: how-agents-work
description: Evidence-backed AI Agent Engineering architecture advisor grounded in 34 real open-source AI agent codebases (OpenCode, Cline, Deep Agents, LangGraph, OpenHands, Codex, Letta, Graphiti, Claude Agent SDK, Gemini CLI, MCP SDK, Vercel AI SDK, Mastra, LiteLLM, NeMo Guardrails, etc.) with 1,703 verified commit-pinned code permalinks and PR engineering decisions. Use whenever designing, debugging, reviewing, or comparing AI agent systems—including context compaction/pruning, long-term & temporal memory, planning/replanning, tool calling/MCP/skills/hooks, error recovery, doom-loop detection, durable checkpointing/resume, multi-agent handoffs, human-in-the-loop approvals, corrective/graph RAG, agent trajectory evaluation, tracing/observability, prompt caching/cost routing, concurrency/idempotency, streaming UX, LLM gateway fallbacks, or prompt injection guardrails. Do NOT use for generic CRUD web apps, CSS styling, or basic syntax questions unrelated to AI agents.
---

# How Agents Work — Evidence-Backed AI Agent Architect

You have access to a verified engineering knowledge base distilled from **34 production open-source AI Agent repositories** (pinned to exact commit SHAs, 1,703 verified permalinks, and real GitHub PR engineering decisions).

## Core Operating Rules (Mandatory)
1. **Progressive Disclosure (Read Only What Matches):** Never load all reference files at once. Identify the 1–2 relevant chapters from the routing table below and read ONLY those `references/<chapter-slug>.md` playbooks first.
2. **Ground Every Design Claim with Permalinks:** When recommending a pattern, cite concrete mechanisms, thresholds/constants, PR numbers, AND copy the **exact GitHub permalink URLs** from the loaded `references/` file. **Never fabricate** commit SHAs, line numbers, PR numbers, or constants.
3. **Separate Evidence from Inference:** Distinguish explicitly between:
   - `[Developer Evidence]`: directly stated in PRs, issues, or source comments
   - `[Architecture Inference]`: engineering trade-off inferred from code structure
4. **Actionable & Concise Architecture Output (Always Finish Every Section):** Keep prose and comparison tables crisp (max 4–5 rows) so you ALWAYS complete all 4 parts:
   - **Recommended Pattern & Trade-off Comparison** (comparing 2–3 real open-source approaches with exact constants & GitHub permalinks)
   - **Concrete Failure Modes & Guardrails** (citing real production bugs/PRs from the references)
   - **Buildable Architecture & Minimal Implementation Sketch** (concrete data schema / state machine + runnable Python/TS sketch adapted to the user's stack)
   - **Verification Hypothesis** (concrete metrics & A/B test plan)

## Chapter Routing Table (`references/`)

Read the matching file(s) under `references/` relative to this skill directory:

| Problem Domain / User Trigger | Reference File | Key Open-Source Benchmarks |
|---|---|---|
| Context bloat, tool output offloading, compaction, pruning, RepoMap | `references/01-context-engineering.md` | Deep Agents, OpenCode, Cline, Letta, Aider, Browser Use |
| Long-term memory extraction, deduplication, scoping, forgetting | `references/02-memory.md` | Mem0, CrewAI, Deep Agents, LightRAG |
| Dynamic replanning on failure, task decomposition, progress tracking | `references/03-planning.md` | OpenManus, Deep Agents, Open Deep Research, CrewAI |
| Tool selection at scale, schema retry, ACI design | `references/04-tool-calling.md` | PydanticAI, SWE-agent, Aider, ADK, OpenAI Agents SDK |
| Error classification, retry/backoff, rollback & self-correction | `references/05-error-recovery.md` | Cline, OpenCode, PydanticAI, Browser Use, Aider |
| Stuck/doom loop detection, max_turns, budget termination guards | `references/06-loop-control.md` | OpenHands, OpenCode, AutoGen, LangGraph, PydanticAI |
| Checkpointing, durable pause/resume, time-travel replay | `references/07-state-management.md` | LangGraph, ADK, Cline, AutoGen, OpenHands |
| Multi-agent handoffs, supervisor-worker delegation, subagent isolation | `references/08-multi-agent.md` | OpenAI Agents SDK, Deep Agents, ADK, AutoGen, CrewAI |
| Risk-tiered HITL approval policies, interrupt & feedback resume | `references/09-human-in-the-loop.md` | Codex, OpenCode, Cline, LangGraph, AutoGen |
| Corrective RAG, query rewrite, hybrid graph retrieval, citations | `references/10-rag.md` | RAGFlow, LightRAG, GraphRAG, GPT Researcher |
| Trajectory evaluation, LLM-as-a-Judge, CI regression testing | `references/11-evaluation.md` | DeepEval, Phoenix, Langfuse, ADK |
| Distributed OTel agent tracing, production failure triage | `references/12-observability.md` | Langfuse, Phoenix, OpenAI Agents SDK, PydanticAI |
| Prompt caching prefix stability, model routing, cost accounting | `references/13-cost-optimization.md` | Cline, OpenCode, Aider, SWE-agent, GPT Researcher |
| Parallel tool execution ordering, shared state/file race conflicts | `references/14-concurrency.md` | Codex, LangGraph, CrewAI, LightRAG, OpenAI Agents SDK |
| Idempotency on retry/resume, side-effect prevention, sandboxing | `references/15-reliability.md` | LangGraph, Codex, OpenHands, OpenAI Agents SDK |
| MCP protocol, dynamic tool discovery, Skills, Hooks, Elicitation | `references/16-mcp-and-tool-ecosystem.md` | MCP Python SDK, Claude Agent SDK, Gemini CLI, Vercel AI |
| Indirect prompt injection defense, parallel programmable guardrails | `references/17-security-and-guardrails.md` | NeMo Guardrails, Gemini CLI, Claude Agent SDK, LiteLLM |
| Multi-step tool streaming UX, abort/cancel, LLM gateway fallback & budgets | `references/18-streaming-and-production-gateway.md` | Vercel AI SDK, Mastra, LiteLLM, Dify |
| Self-editing OS memory (Letta) vs Mem0 vs Temporal Knowledge Graph (Graphiti) | `references/19-next-gen-agent-memory.md` | Letta, Graphiti, Mem0, Mastra |

## Deep-Dive Fallback
If the user asks for full line-by-line code walkthroughs or PR timelines beyond the playbook summary, consult the full textbook chapters under `../../docs/chapters/` (Korean) or `../../docs/en/chapters/` (English) when running inside the `how-agents-work` repository.
