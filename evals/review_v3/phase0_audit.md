# Phase 0 — $0 Post-Mortem & 3-Axis Audit of Experiment 2 (40 Cases)

> **API Cost:** `$0.00` (100% local deterministic analysis of existing `main_v1` & `holdout_v1` artifacts + manual playbook evidence mapping)

## 1. Input Scope Reality Check (`before_slices`)
- **Full files:** `7 / 40` (`17.5%`)
- **Pre-selected slices:** `33 / 40` (`82.5%`, range `2%–71%` of file lines)
- **Implication:** Experiment 2 was **NOT** pure whole-file review; 33/40 cases already gave partial hunk-neighborhood localization. Experiment 3 must use **Introducing PR Diffs** (or explicitly separate `Snapshot Audit` vs `Oracle Localization`).

## 2. Slot-Cap Saturation Check (`$0`) — Not Supported as Primary Failure Cause
| Metric (Pre-Fix `before`, format-valid) | Main v1 (`n=58`) | Holdout v1 (`n=58`) | Combined (`n=116`) |
|---|---:|---:|---:|
| `P(3 slots full \| gold missed)` | `9/47` (`19.1%`) | `5/56` (`8.9%`) | **`14/103` (`13.6%`)** |
| `P(empty slot left \| gold missed)` | `38/47` (`80.8%`) | `51/56` (`91.1%`) | **`89/103` (`86.4%`)** |
| `P(0 findings \| gold missed)` | `0/47` (`0.0%`) | `7/56` (`12.5%`) | `7/103` |
| `unrelated_valid` raw → unique `(case, fn)` | `192 → 64` | `159 → 43` | **`351 → 107`** |

- **Conclusion:** `86.4%` (`89/103`) of missed pre-fix reviews still had **1–3 empty slots** left. These counts **do not support 3-slot-cap saturation as the primary cause of missed defects** (while noting that 3 slots filled in `13.6%` of misses and slot counts alone cannot rule out attention-crowding).

## 3. Three-Axis Breakdown (`Domain × Observability × Knowledge Coverage`)
- **By Domain:** `agent_contract = 21` · `general = 19`
- **By Observability:** `local = 25` · `cross_file = 11` · `external = 4`
- **By Playbook Rule Coverage:** `exact = 4` · `partial = 10` · `absent = 26`

### Critical Phase 0 Finding
- **`26 / 40 (65.0%)`** had **`Knowledge Coverage = absent`** (no matching rule existed in our 19 playbooks at all).
- **`9 / 40 (22.5%)`** had `exact`/`partial` playbook coverage BUT **`Observability = cross_file / external`** — the single-file slice omitted the caller/consumer code needed to prove the violation!
- **Only `5 / 40 (12.5%)`** (`main-02, main-04, main-07, main-18, holdout-09`, of which **only `2`** — `main-04, main-07` — were `exact + local`) actually had BOTH local provability AND playbook coverage!

## 4. Complete 40-Case Evidence Table

| ID | Repo | Input | A / C | Domain | Observability | Coverage | Playbook Evidence |
|---|---|---|---:|---|---|---|---|
| `main-01` | `huggingface/smolagents#3593` | 20% | X/X | `general` | `local` | `absent` | — |
| `main-02` | `huggingface/smolagents#3495` | 6% | O/O | `agent_contract` | `local` | `partial` | 06-loop-control.md:L21 (increment counter BEFORE step/resume) |
| `main-03` | `jlowin/fastmcp#7837` | 17% | X/X | `general` | `local` | `absent` | — |
| `main-04` | `livekit/agents#9422` | 10% | X/X | `agent_contract` | `local` | `exact` | 14-concurrency.md:L30,L46 (wrap shared async operation in asyncio.shield to prevent outer cancel corruption) |
| `main-05` | `livekit/agents#9424` | FULL | X/X | `general` | `local` | `absent` | — |
| `main-06` | `stanfordnlp/dspy#11239` | FULL | O/O | `agent_contract` | `local` | `absent` | — |
| `main-07` | `stanfordnlp/dspy#11309` | FULL | X/O | `agent_contract` | `local` | `exact` | 14-concurrency.md:L26,L139 (collect/align tool_results strictly by call_id order regardless of arrival order) |
| `main-08` | `langchain-ai/langchain#42617` | 37% | X/X | `agent_contract` | `cross_file` | `partial` | 16-mcp-and-tool-ecosystem.md:L138, 18-streaming-and-production-gateway.md:L189 (abort/cancel in-flight RPCs cleanly) |
| `main-09` | `langchain-ai/langchain#39916` | 6% | O/O | `agent_contract` | `local` | `absent` | — |
| `main-10` | `modelcontextprotocol/typescript-sdk#3384` | FULL | X/X | `general` | `local` | `absent` | — |
| `main-11` | `temporalio/sdk-python#2201` | 4% | X/X | `general` | `local` | `absent` | — |
| `main-12` | `agronholm/anyio#1481` | 13% | X/X | `general` | `local` | `absent` | — |
| `main-13` | `redis/redis-py#4751` | 6% | X/X | `general` | `local` | `absent` | — |
| `main-14` | `pydantic/pydantic-ai#20585` | 26% | X/X | `agent_contract` | `cross_file` | `partial` | 18-streaming-and-production-gateway.md:L27,L105 (never eagerly parse/execute incomplete streaming tool JSON deltas) |
| `main-15` | `openai/openai-agents-python#7046` | 19% | X/X | `agent_contract` | `cross_file` | `absent` | — |
| `main-16` | `openai/openai-agents-python#7038` | 10% | X/X | `general` | `local` | `absent` | — |
| `main-17` | `anthropics/claude-agent-sdk-python#1633` | 11% | X/X | `general` | `local` | `absent` | — |
| `main-18` | `anthropics/claude-agent-sdk-python#1635` | 10% | X/X | `agent_contract` | `local` | `partial` | 18-streaming-and-production-gateway.md:L189 (clean stream disconnect & cancel handling) |
| `main-19` | `vercel/ai#26848` | 8% | X/X | `agent_contract` | `cross_file` | `exact` | 09-human-in-the-loop.md:L10,L15,L130 (deny-by-default; missing/ambiguous config must fail-closed, never fail-open) |
| `main-20` | `BerriAI/litellm#62003` | 69% | X/X | `agent_contract` | `cross_file` | `partial` | 13-cost-optimization.md:L139, 18-streaming-and-production-gateway.md:L23 (consistent session budget identity & enforcement) |
| `holdout-01` | `huggingface/smolagents#3574` | 18% | X/X | `agent_contract` | `local` | `absent` | — |
| `holdout-02` | `livekit/agents#9499` | 21% | X/X | `agent_contract` | `cross_file` | `absent` | — |
| `holdout-03` | `stanfordnlp/dspy#11292` | 12% | X/X | `general` | `cross_file` | `absent` | — |
| `holdout-04` | `langchain-ai/langchain#42593` | 22% | X/X | `agent_contract` | `local` | `absent` | — |
| `holdout-05` | `modelcontextprotocol/typescript-sdk#3383` | 71% | O/O | `general` | `local` | `absent` | — |
| `holdout-06` | `modelcontextprotocol/typescript-sdk#3370` | 9% | X/X | `agent_contract` | `cross_file` | `partial` | 16-mcp-and-tool-ecosystem.md:L15,L137 (MCP connect/discover handshake lifecycle ordering) |
| `holdout-07` | `openai/openai-python#4532` | 19% | X/X | `general` | `cross_file` | `absent` | — |
| `holdout-08` | `agno-agi/agno#12610` | FULL | X/X | `general` | `external` | `absent` | — |
| `holdout-09` | `temporalio/sdk-python#2214` | 16% | X/X | `general` | `local` | `partial` | 14-concurrency.md:L30,L141 (cancellation propagation hygiene) |
| `holdout-10` | `agronholm/anyio#1501` | 3% | X/X | `general` | `local` | `absent` | — |
| `holdout-11` | `redis/redis-py#4780` | 28% | X/X | `general` | `local` | `absent` | — |
| `holdout-12` | `redis/redis-py#4748` | 2% | X/X | `general` | `local` | `absent` | — |
| `holdout-13` | `celery/celery#11222` | 41% | X/X | `general` | `local` | `absent` | — |
| `holdout-14` | `langchain-ai/langgraph#10276` | FULL | X/X | `agent_contract` | `external` | `absent` | — |
| `holdout-15` | `pydantic/pydantic-ai#20516` | 10% | X/X | `general` | `local` | `absent` | — |
| `holdout-16` | `openai/openai-agents-python#7047` | 2% | X/X | `agent_contract` | `cross_file` | `partial` | 08-multi-agent.md:L9,L165 (subagent internal state/tool logs must be isolated from caller/user views) |
| `holdout-17` | `anthropics/claude-agent-sdk-python#1504` | 10% | X/X | `agent_contract` | `local` | `absent` | — |
| `holdout-18` | `vercel/ai#26772` | FULL | X/X | `agent_contract` | `external` | `partial` | 15-reliability.md:L23, 17-security-and-guardrails.md:L112 (sandbox/approval allow-deny completeness) |
| `holdout-19` | `BerriAI/litellm#62004` | 21% | X/X | `agent_contract` | `external` | `partial` | 01-context-engineering.md:L197, 13-cost-optimization.md:L15 (strip ephemeral cache_control markers cleanly across turns/compaction) |
| `holdout-20` | `BerriAI/litellm#61369` | 23% | X/X | `agent_contract` | `cross_file` | `exact` | 17-security-and-guardrails.md:L20,L113 (multi-endpoint guardrail extraction parity; no silent bypass across endpoints/hooks) |
