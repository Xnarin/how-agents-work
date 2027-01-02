---
layout: home

hero:
  name: "How Agents Work"
  text: "AI Agent Architecture, Read Directly from Source Code"
  tagline: "19 chapters dissecting 34 production open-source AI agent repositories and their merged PR decisions — OpenCode, Cline, Deep Agents, LangGraph, Letta, Graphiti, and more."
  actions:
    - theme: brand
      text: Troubleshoot & Tests
      link: /troubleshoot
    - theme: brand
      text: Interactive Chaos Lab
      link: /chaos-lab
    - theme: alt
      text: Start Reading (Ch.01)
      link: /en/chapters/01-context-engineering/01-tool-output-bloat
    - theme: alt
      text: Full TOC (41 Problems)
      link: /en/README
    - theme: alt
      text: 한국어
      link: /

features:
  - title: "2,629 Commit-Pinned Links (Path & Line Checked)"
    details: "Every file path and line range across 145 EN/KO docs (115 links inside the 19 skill playbooks) is checked automatically against local git clones."
  - title: "Developer Evidence vs. Code Inference"
    details: "Direct GitHub PR/Issue reasoning ([Developer Evidence]) is explicitly separated from code-structure inference ([AI Code Inference]) in every chapter."
  - title: "Interactive Chaos Lab & Troubleshoot Hub"
    details: "Simulate 8 streaming/tool-call failures in the browser (Naive vs. Hardened) and copy zero-API-cost Python/TypeScript regression tests directly into your project."
  - title: "Reproducible Harness & Executable Tests"
    details: "Includes the zero-dependency collection, 2-pass synthesis, link checker, ablation eval scripts, and runnable regression tests."
---

---

## Featured Chapters to Start With

| Chapter | Core Engineering Problem | Repositories Compared |
|---|---|---|
| [Ch.01 Context Engineering](/en/chapters/01-context-engineering/01-tool-output-bloat) | Tool output bloat, compaction & deterministic overflow recovery | Deep Agents · Cline · OpenCode · Letta |
| [Ch.06 Loop Control](/en/chapters/06-loop-control/01-stuck-and-doom-loop-detection) | Doom-loop & oscillation detection and graceful termination | OpenHands · OpenCode · AutoGen · Cline |
| [Ch.08 Multi-Agent](/en/chapters/08-multi-agent/03-subagent-isolation-and-boundaries) | Subagent isolation without breaking prompt-cache prefixes | Deep Agents · ADK · OpenAI Agents SDK · AutoGen |
| [Ch.16 MCP & Ecosystem](/en/chapters/16-mcp-and-tool-ecosystem/01-mcp-protocol-and-session-lifecycle) | Dynamic tool discovery, Skills, Hooks & Elicitation | MCP SDK · Claude Agent SDK · Gemini CLI · Vercel AI |
| [Ch.17 Security & Guardrails](/en/chapters/17-security-and-guardrails/01-prompt-injection-and-tool-abuse-defense) | Indirect prompt injection defense & parallel guardrails | NeMo Guardrails · Gemini CLI · Claude SDK · LiteLLM |
| [Ch.19 Next-Gen Memory](/en/chapters/19-next-gen-agent-memory/02-temporal-knowledge-graph-and-fact-invalidation) | Self-editing OS memory vs. bi-temporal fact invalidation | Letta · Graphiti · Mem0 · Mastra |

## Install as an Agent Skill

```bash
npx skills add Xnarin/how-agents-work
```

Browse all 19 chapters (41 problems) in the [Table of Contents](/en/README), explore the $0 local fault-injection experiments in [Case Study #1](/case-studies/01-stream-tool-reliability), or inspect the [3-Arm Ablation Benchmark](/benchmark).
