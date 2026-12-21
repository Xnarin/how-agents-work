---
title: "How Agents Work — Agent Skill A/B Benchmark (Skill OFF vs Skill ON)"
---

# How Agents Work — Agent Skill 정량 벤치마크 (Skill OFF vs Skill ON)

> *"이 스킬이 실제로 에이전트 설계 품질을 유의미하게 올리는가?"*를 검증하기 위해 **12개 프로덕션 AI Agent 설계 시나리오**에 대해 **Blind A/B 평가(응답 순서 무작위화 + `claude-opus-5-5` Judge)**를 실행한 결과입니다.

## 1. 핵심 요약 (Executive Summary)

| 평가 지표 | Baseline (Skill OFF) | **How Agents Work Skill ON** | 개선폭 |
|---|---:|---:|---:|
| **승률 (Blind Judge)** | 1 / 12 (8.3%) | **11 / 12 (91.7%)** | **+83.3%p** (무승부 0) |
| **총점 평균 (40점 만점)** | 31.63 | **34.13** | **+2.50점 (+7.9%)** |
| ① 구체적 메커니즘 (10점) | 8.96 | **8.38** | -0.58 |
| ② 엣지 케이스 방어 (10점) | 8.79 | **8.29** | -0.50 |
| ③ 오픈소스 근거성 (10점) | 5.71 | **8.92** | +3.21 |
| ④ 실행 가능성 (10점) | 8.17 | **8.54** | +0.38 |
| **검증된 Commit 퍼머링크 인용 (총합)** | 0개 | **80개** | **+80개** |
| **실제 PR/Issue 근거 인용 (총합)** | 1회 | **72회** | **+71회** |

## 2. 평가 방법론 (Methodology)
- **생성 모델 (동일 조건):** `claude-sonnet-5-5`
  - **Baseline (Skill OFF):** 일반 시니어 AI 엔지니어 시스템 프롬프트만 제공
  - **How Agents Work Skill ON:** `skills/how-agents-work/SKILL.md` + 해당 시나리오에 라우팅된 1~2개 `references/*.md` 플레이북만 Progressive Disclosure 방식으로 로드
- **심사 모델 (Blind Judge):** `claude-opus-5-5` — 위치 편향(Position Bias)을 제거하기 위해 시나리오마다 A/B 배치를 교차(짝수/홀수 스왑)해 블라인드 채점
- **실행 일시:** `2026-12-21T13:49:41.060Z`

## 3. 시나리오별 상세 점수

| ID | 도메인 | Skill OFF (/40) | Skill ON (/40) | 점수차 | 승자 | Skill 퍼머링크 수 |
|---|---|---:|---:|---:|:---:|---:|
| eval-01 | Context Engineering | 28.5 | **33.5** | +5.0 | SKILL | 6 |
| eval-02 | Next-Gen Memory | 32.0 | **34.5** | +2.5 | SKILL | 9 |
| eval-03 | Tool Calling & ACI | 31.0 | **34.0** | +3.0 | SKILL | 10 |
| eval-04 | Loop Control & Error Recovery | 30.5 | **35.5** | +5.0 | SKILL | 6 |
| eval-05 | Durable State & HITL | 32.0 | **32.5** | +0.5 | SKILL | 8 |
| eval-06 | Multi-Agent Isolation | 32.0 | **34.5** | +2.5 | SKILL | 4 |
| eval-07 | RAG & Citation Integrity | 32.0 | **34.0** | +2.0 | SKILL | 5 |
| eval-08 | Evaluation & Observability | 31.5 | **35.0** | +3.5 | SKILL | 8 |
| eval-09 | Cost Optimization & Gateway | 31.0 | **33.5** | +2.5 | SKILL | 8 |
| eval-10 | Concurrency & Reliability | 33.0 | **34.0** | +1.0 | SKILL | 6 |
| eval-11 | Security & Prompt Injection | 34.5 | **33.5** | -1.0 | BASELINE | 5 |
| eval-12 | Streaming UX | 31.5 | **35.0** | +3.5 | SKILL | 5 |

## 4. Judge 핵심 심사 코멘트 발췌
- **eval-01 (Context Engineering) — 승자: SKILL:** B has the richer set of mechanisms: a Green-to-Black usage-zone ladder, Drain3-style log clustering, atomic ctx_version swaps, tool_use/tool_result pair integrity, a two-generation limit on recursive summaries, and failure handling broken out by error type. However, it cites no open-source references, has no code or verification plan, and cuts off mid-table. A ties each threshold to specific repos and PRs (Deep Agents, Cline, Letta, OpenCode) and gives an explicit trade-off table. It also provides a runnable Python sketch that writes the transcript before summarizing and makes the overflow path use zero LLM calls. A further includes a fault-injection replay benchmark with adoption criteria, which makes it more grounded and more immediately usable.
- **eval-02 (Next-Gen Memory) — 승자: SKILL:** A has the stronger production design. It specifies a bitemporal Postgres schema, a predicate registry with cardinality and authority rules, 0.92/0.80 dedup thresholds, advisory locks, and broad edge-case coverage including GDPR, PII, entity resolution and scope precedence. However, it cites MemGPT, Mem0 and Graphiti only generically, and its verification section is cut off. B grounds its choices in specific commits and PRs, such as Graphiti's MERGE→MATCH change that prevents edge resurrection, EndEdge only_if_open idempotency, CrewAI's 0.85 threshold missing antonym pairs, and Mem0's in-memory history default. It also adds subtle Korean deadline-versus-end-date normalization, runnable code and an A/B verification plan, though it defers prompt-injection defense to a separate review.
- **eval-03 (Tool Calling & ACI) — 승자: SKILL:** A grounds nearly every decision in specific open-source code with file and line links. Examples include ADK MAX_ACTIVE_SKILLS=5 and the 16KB schema cap, PydanticAI ModelRetry vs ToolFailed and PR #5143's cache regression, the Gemini CLI refresh coalescing, the Claude SDK string-iteration allowlist bug, and SWE-agent #682. It pairs these with a runnable catalog/validation/elicitation sketch and per-metric A/B checks. B has broader edge-case and Elicitation coverage, such as pausable AWAITING_INPUT state, bindTo direct merge that bypasses the LLM, tool poisoning, compaction re-injection and partial failures in parallel calls. However, B's design is mostly reasoned from first principles with few verifiable references, and it is cut off in the verification section.
- **eval-04 (Loop Control & Error Recovery) — 승자: SKILL:** A has the more detailed mechanisms: a differential probe that separates infra failures from logic failures, a lexicographic progress score, state-hash cycle detection, a tool-layer ban list, shadow-GIT_DIR checkpoints, and detector-state persistence across restarts. However, it is truncated at section 6.3, cites no real open-source sources, and offers no measurable verification plan. B grounds its design in commit-pinned code from Aider, Cline, browser-use, AutoGen and PydanticAI, and labels which parts are unverified proposals. It also names concrete production traps from those projects: Cline's counter-reset semantics, 3×11 retry amplification, streaming-timeout billing, and AutoGen's inability to block A↔B oscillation. B adds an A/B ablation with fault injection and target metrics, which makes it more actionable and better evidenced, despite minor sketch weaknesses such as accepting a flaky pass as success.
- **eval-05 (Durable State & HITL) — 승자: SKILL:** B has the deeper production mechanisms: a write-ahead intent log, fencing tokens against zombie workers, outbox-atomic Slack delivery, per-tool reconcile verifiers (including CREATE INDEX CONCURRENTLY), a Slack field allowlist with payload distrust, Vault-referenced secrets, and graph_version pinning. However, B cites no concrete open-source PRs or source links, and it is truncated mid-section with no measurable verification plan. A grounds nearly every guardrail in specific PRs and source links (LangGraph #8548, OpenCode #24482, Codex #13692, CrewAI #8142) and ends with a chaos-test metric suite plus an A/B plan, which narrowly gives it the edge.
- **eval-06 (Multi-Agent Isolation) — 승자: SKILL:** A is the deeper engineering design. It has byte-identical fork prefixes, staggered cache warming to avoid 3× cache writes, an AST-based shell gateway, L1–L4 read-only layers with post-hoc tree-hash checks, and blob_sha evidence validation. However, it cites no open-source implementations or PRs, and its verification section is truncated. B grounds each choice in specific code and PRs: Deep Agents' _FORK_INSTRUCTIONS_KEY and recursion refusal, ODR's overflow slicing, CrewAI fencing, and Agents SDK PR #5954. It also turns these into subtle invariants (one Result per call_id, no_output ≠ success, an allowlist instead of a blacklist for fork state keys) plus a runnable sketch and A/B hypotheses, so it scores higher on evidence grounding and wins overall despite A's stronger sandbox and cache-contention depth.
