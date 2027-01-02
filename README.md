<div align="center">

<a href="https://xnarin.github.io/how-agents-work/en/">
  <img src="./docs/public/banner.jpg" alt="How Agents Work — Dissecting 34 Real Open-Source AI Agent Codebases" width="100%" />
</a>

<br />

# How Agents Work

**A free bilingual web textbook dissecting 34 real open-source AI agents at code level (19 chapters · 19 playbooks · 100 interview Q&As), a `$0` local Stream & Tool-Call Reliability Chaos Lab, and 6 empirical case studies testing whether Agent Skills actually improve bug-finding and test generation.**

<p>
  <a href="https://xnarin.github.io/how-agents-work/en/">
    <img src="https://img.shields.io/badge/Live_Textbook-EN_%2F_KO-0EA5E9?style=for-the-badge&logo=bookstack&logoColor=white" alt="Live Textbook" />
  </a>
  <a href="./config/repos.json">
    <img src="https://img.shields.io/badge/OSS_Agents-34_Repos-6366F1?style=for-the-badge&logo=github&logoColor=white" alt="34 OSS Agents" />
  </a>
  <a href="./data/verify_report.json">
    <img src="https://img.shields.io/badge/Checked_Permalinks-2%2C629-10B981?style=for-the-badge&logo=checkmarx&logoColor=white" alt="2,629 Checked Permalinks" />
  </a>
  <a href="https://github.com/Xnarin/how-agents-work/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/Xnarin/how-agents-work/ci.yml?style=for-the-badge&logo=githubactions&logoColor=white&label=CI" alt="CI Workflow Status" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-334155?style=for-the-badge" alt="MIT License" />
  </a>
</p>

**English** · [한국어 README](./README.ko.md) · [Web Textbook (EN)](https://xnarin.github.io/how-agents-work/en/) · [Case Study #1](./docs/case-studies/01-stream-tool-reliability.md) · [Case Study #2](./docs/case-studies/02-review-evaluation.md) · [Case Study #3](./docs/case-studies/03-static-review-sunset-and-audit.md) · [Case Study #4](./docs/case-studies/04-build-time-guard-pilot.md) · [Case Study #5 (Multi-Turn PoC)](./docs/case-studies/05-multiturn-skill-poc.md) · [Case Study #6 (Test Skill Value)](./docs/case-studies/06-skill-value-falsification.md) · [v4 Benchmark](./docs/benchmark.md)

</div>

---

## What You Can Use Right Away

| Looking for... | What's Ready to Use | Key Proof & Artifacts |
|---|---|---|
| **1. AI Agent Architecture Textbook & Design Reference**<br/>*(Zero Setup)* | Bilingual [Web Textbook](https://xnarin.github.io/how-agents-work/en/) (19 chapters · 41 problems), 19 design playbooks, 100 interview Q&As, 34 repo cards | `2,629` commit-pinned permalinks path/line checked · `[Developer Evidence]` vs. `[AI Code Inference]` separated |
| **2. Hands-On Runtime Reliability Lab**<br/>*(Case Study #1 · `$0`)* | Zero-API-cost local HTTP SSE fault injection & 5-OS-process `child_process.fork()` contention lab (JSONL vs. SQLite) | `8 → 0` duplicate side effects · `4/4` payload conflicts detected · Point A/B/C hard-kill recovery · [Case Study #1](./docs/case-studies/01-stream-tool-reliability.md) |
| **3. Design Advisor & Mock Interview Agent Skills**<br/>*(Claude Code · Cursor · Codex)* | [`how-agents-work`](./skills/how-agents-work/SKILL.md) (design & learning reference) · [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) (mock interviewer) | `~87%` token reduction (`108.8K → ~14K`) · Fixed real bugs in this repo's own [`llm.mjs`](./harness/lib/llm.mjs) · [v4 Ablation](./docs/benchmark.md) |
| **4. "Do Agent Skills Actually Catch More Bugs?" Empirical Report**<br/>*(Case Studies #2–#6)* | 45-PR review (`#2`) · static review self-audit (`#3`) · Docker build pilot (`#4`) · 4-OSS multi-turn PoC (`#5`) · 40 mutants + 14 real OSS bugs (`#6`) | All 5 follow-up evals missed pre-registered gates (`NO_GO` / `NULL_OR_NO_VALUE`; 14 real bugs `11/10/8` → stopped) — **honestly positioned as design/learning reference, not an automated bug-finder** · [Case Study #6](./docs/case-studies/06-skill-value-falsification.md) |

---

## Quick Start

### 1. Read the Web Textbook *(Zero Setup — Fastest Start)*
Open **[xnarin.github.io/how-agents-work/en/](https://xnarin.github.io/how-agents-work/en/)** and press `Ctrl+K` (`Cmd+K`) to search all **19 chapters · 41 problems · 19 playbooks · 100 interview Q&As · 34 repo cards**.
- **Designing an agent:** Compare real trade-offs across `Claude Code`, `OpenHands`, `LangGraph`, `Cline`, and 30 more OSS codebases across 19 playbooks.
- **Preparing for interviews:** Drill 100 targeted AI Agent architecture Q&As backed by commit-pinned source links.

### 2. Run the `$0` Stream & Tool Reliability Lab in 5 Seconds *(No API Key)*
Reproduce mid-stream disconnects, truncated tool JSON, and 5-process payment race conditions locally — and watch how a SQLite idempotency ledger stops duplicate side effects:
```bash
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install

npm run lab:reliability      # 8 deterministic SSE/tool fault scenarios + 100-run seeded benchmark (~5s)
npm run lab:multiprocess     # 5-OS-process JSONL vs. SQLite benchmark (12 scenarios, 10 metrics)
```

<details>
<summary><strong>Expand Full Local Regression Test Commands (<code>$0</code>)</strong></summary>

```bash
npm run test:harness         # 18 harness stream/JSON/CRLF/retry & SQLite budget-guard tests
npm run test:review          # 20 45-PR + Exp 3 review eval leakage, scoring & post-hoc audit tests
npm run test:build-v1        # 10 Phase 4A build-time pilot lock, sandbox, calibration & boundary tests
npm run test:multiturn-poc   # 16 multi-turn PoC lock, tool cap, nodeid scoring & telemetry tests
npm run test:reliability     # 46 single-process Chaos Lab tests (9 suites)
npm run test:multiprocess    # 4 multi-process SQLite & Point A/B/C hard-kill recovery tests
```

</details>

### 3. Install as an Agent Skill *(Claude Code · Codex · Cursor · Antigravity)*
```bash
# Install all skills (recommended)
npx skills add Xnarin/how-agents-work

# Or install individually
npx skills add Xnarin/how-agents-work --skill how-agents-work
npx skills add Xnarin/how-agents-work --skill agent-interview-drill
```

| Skill | Best Used For | Do Not Expect | Measured Context Load ([Claude Tokenizer](./evals/token_budget.json)) |
|---|---|---|---|
| [`how-agents-work`](./skills/how-agents-work/SKILL.md) | **Architecture design comparison, trade-off lookup & learning** backed by 34 OSS agents | **Not an automated PR bug-finder or test/codegen lift tool** *(incremental lift not confirmed across Case Studies #2–#6)* | **251 tok** idle · **~8.1K** (1 playbook) · **~14K** (2 playbooks, ~7% of 200K window) |
| [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) | **Standalone AI Agent mock interviewer** with 100 bundled Q&As (`references/`) | General coding or debugging assistant | Loads 1 selected track on demand |

> [!TIP]
> **Progressive Disclosure & Language:** Loading all 19 playbooks costs **108.8K tokens**; dynamic routing loads 2 playbooks on average (**~14.1K tokens**, **~87% reduction**). While the 19 textbook chapters are bilingual (EN/KO) and `SKILL.md` is English, the 19 bundled `references/*.md` playbooks are currently written in Korean (frontier models read them cross-lingually and reply in your prompt's language).

---

## Featured: Case Study #1 — Stream & Tool-Call Reliability Lab

Prompted by external developer feedback on our Dogfooding stream fix — *"success = explicit stop reason + valid parse, never just 'the stream ended'"* — we built a **zero-API-cost local fault-injection harness** ([`labs/01-stream-tool-reliability/`](./labs/01-stream-tool-reliability/)) to reproduce real streaming cuts, payload conflicts, and multi-process race conditions, then reflected the verified patterns back into [Playbook 15](./docs/playbooks/15-reliability.md) & [Playbook 18](./docs/playbooks/18-streaming-and-production-gateway.md).

### Multi-Process Contention Benchmark: JSONL vs. SQLite
*5 forked OS processes (`child_process.fork()` + start barrier) · independent central HTTP mock tool server · 12 scenarios (`45` total requests) including idempotent & non-idempotent tools and deterministic Point A/B/C hard kills.*

| Metric | JSONL (`DurableLedger`) | SQLite (`SqliteLedger`, `node:sqlite`) | Delta / Outcome |
|---|---:|---:|---|
| **External Call Attempts** | `40` | **`17`** | **`-57.5%`** wasted external calls |
| **Real Side Effects** *(expected: 15)* | `27` | **`15`** | Eliminated runaway executions |
| **Duplicate Side Effects** | `8` | **`0`** | **`8 → 0`** under 5-process race |
| **Payload Conflicts Detected** *(4 injected)* | `0 / 4` | **`4 / 4`** | Rejects same-ID payload mismatch (`IDEMPOTENCY_CONFLICT`) |
| **Incorrect Replays** | `0` | **`0`** | Never replays a mismatched result |
| **Normal Control Completion** | `5 / 5` (100%) | **`5 / 5` (100%)** | Zero false blocks on healthy traffic |
| **Crash Recovery (Point A / B / C)** | `3 / 3` (100%) | **`3 / 3` (100%)** | Deterministic IPC-gated hard kills |
| **Manual Reconciliation Halts** *(non-idempotent Point B)* | `2` | **`2`** | Fail-closed (`UNKNOWN_OUTCOME_HALT`) |
| **Total Execution Latency** | `9,871 ms` | **`9,452 ms`** | Comparable end-to-end latency |

### Single-Process Chaos Lab Summary

| Benchmark Suite | Naive Baseline | Hardened Runner | Scope |
|---|---|---|---|
| **Deterministic Fault Scenarios (`S1`–`S6`)** | `0 / 8` passed | **`8 / 8` passed** | TCP cut, truncated JSON, crash before commit, regenerated IDs, divergent retry, dup chunks |
| **Seeded Fault Benchmark (`100` runs, `seed=42`)** | `100 / 100` invariant violations | **`0 / 100` invariant violations** | Simulated `81` single-fault + `19` compound-fault runs *(not a production failure rate)* |
| **Boundary & Regression Suite (`test:reliability`)** | — | **`46` tests (`9` suites)** | Event-boundary exhaustive + 65 sampled byte cuts, `IDEMPOTENCY_CONFLICT`, WAL torn-write, Saga pre-flight, JSONL 2-instance limitation baseline |

<details>
<summary><strong>Expand Full S1–S6 Fault Scenario Breakdown</strong></summary>

| Scenario | Fault Injected | Naive Baseline (`0/8`) | Hardened Architecture (`8/8`) |
|---|---|---|---|
| **S1** | Mid-text TCP cut & missing `stop_reason` | Saved truncated text as final answer | Rejected (`STREAM_READ_ERROR` / `MISSING_STOP_REASON`), `savedFinalAnswer = null` |
| **S2** | Truncated tool-call JSON (`amount: 50` vs `5000`) | Executed partial args (`charge_card(50)`) | Rejected before execution (`0` side effects) |
| **S3a / S3b** | Post-exec crash before commit (same vs. **new `tool_call_id`**) | Double-charged (`2x`) — `tool_call_id`-only ledger also missed new ID | `1x` via disk WAL `PENDING` + dual key (`executionKey` + `semanticKey`) |
| **S3c** | Two Generals boundary (`UNSAFE_WRITE` email crash before commit) | Auto-retried non-idempotent email (`2` sent) | Halted safely (`UNKNOWN_OUTCOME_HALT` for reconciliation, `1` sent) |
| **S4** | Tool ran & saved, model never saw result | Re-executed tool (`2` duplicate tickets) | Replayed stored result (`REPLAYED_STORED_RESULT`, `1` ticket) |
| **S5** | Divergent retry (Attempt 1: `A1` → Attempt 2: `B2`) | Orphan side effect (`[A1, B2]` both active) | Explicit policies verified: `replay-first` (`[A1]`), `compensate` (`[B2]`, 1 cancel), `halt` |
| **S6** | Duplicate / late SSE chunks after reconnect | Corrupted text & broken tool JSON | Dropped 3 duplicate/late chunks by `event_id`; intact text & JSON |

</details>

> **Deep Dives:** [Full 7-Section Case Study](./docs/case-studies/01-stream-tool-reliability.md) · [12-Concept CS Study Guide & 5 ADRs (KO)](./docs/case-studies/01-stream-tool-reliability-study-guide.md) · [Single-Process JSON](./evals/reliability_lab_results.json) · [Multi-Process JSON](./evals/multiprocess_reliability_results.json)

---

## Featured: Case Study #2 — 45-PR Code Review Skill Evaluation

To test whether `how-agents-work`'s 19 design playbooks genuinely improve **real open-source bug detection** (beyond `N=6` open-ended design QA), we pre-registered a **3-stage paired pre/post benchmark of `45` real merged OSS fix PRs** (`5` Pilot + `20` Main + `20` Holdout, plus `80` rejected candidates logged in [`manifest.jsonl`](./evals/review/manifest.jsonl)) under strict anti-leakage controls, an atomic `node:sqlite` budget guard ([`budget.mjs`](./harness/lib/budget.mjs)), and **hybrid blind rubric judging** (`claude-haiku-4-5` 2-pass + Pilot human calibration `98.15%`, `κ = 0.9615`).

### Stage-by-Stage Measured Results (`claude-sonnet-4-6`, [`summary.json`](./evals/review/summary.json))

| Stage | Scale | Arms Compared | Pre-Fix Detection | Routing Hit (Any) | Mean Cost / Review | Pre-Registered Gate |
|---|---:|---|---:|---:|---:|---|
| **1. Pilot** | `5` PRs (`30` rev) | `A` / `B` / `C` | `40%` / `40%` / `40%` | `100%` (`5/5`) | `$0.014` / `$0.018` / `$0.057` | **PASSED** (`100%` format, `κ=0.9615`) |
| **2. Main** | `20` PRs (`120` rev) | `A` / `B` / `C` | `15%` / `20%` / `20%` | `55%` (`11/20`) | `$0.017` / `$0.017` / `$0.043` | **NOT PASSED** (`+5%p` vs A, `p=1.0`) |
| **3. Holdout** *(1-shot fix)* | `20` PRs (`120` rev) | `A` / `C_before` / `C_after` | `5%` / `0%` / `5%` | `30% → 60%` (**2×**) | `$0.013` / `$0.037` / `$0.038` | **NOT PASSED** (`+5%p` vs `C_before`, `p=1.0`) |

### Key Empirical Findings *(Honest Null Result + Engineering Insights)*
- **Stage-Separated & `$0` Post-Mortem Audit (`N=40`):** Main (`C` vs `A`: `+5.0%p`, `2.63×` cost) and Holdout (`C_after` vs `A`: `0.0%p`, `2.87×` cost) both fell short of pre-registered gates (all paired McNemar `p = 1.0`; descriptive pooled sum across the two versions: `+2.5%p` at `2.74×` cost). A `$0` 3-axis audit ([`phase0_audit.md`](./evals/review_v3/phase0_audit.md)) revealed that **33/40 cases were pre-selected code slices (7 full files)**, did **not support** 3-slot-cap saturation as the primary failure cause (`P(3 slots full | missed) = 13.6%`), and traced the bottleneck to **65.0% (`26/40`) missing playbook rules** and **22.5% (`9/40`) cross-file/external observability gaps** (only `5/40` were both locally provable and playbook-covered).
- **1-Shot Routing Fix & Prompt-Cache Trade-Off:** Removing the literal `"15-reliability.md"` router anchor (`95%` Main collapse) + stripping Section 3 toy code (`extractReviewLens`) **doubled Holdout routing accuracy (`30% → 60%`)**, cut total input tokens **`-22.3%`**, and reduced `p95` latency **`-11.7%`** — yet USD cost stayed flat (`$0.0372 → $0.0382`) because diversifying across 9 playbooks cut prompt-cache read tokens **`-48.7%`** (`293.9K → 150.9K`), empirically reproducing [Chapter 13](./docs/playbooks/13-cost-optimization.md).
- **Eval Pipeline Self-Audit:** Caught and fixed 3 evaluation-harness bugs across stages (Pilot `max_tokens` truncation, Pilot `#44` anti-fix FP, and Main `"ALREADY-APPLIED"` judge wording that hid 4 true positives), settling **`2,014 / 2,014` live calls** for **`$11.71`** under the `$25.00` global hard cap (`0` uncertain holds).

> **Deep Dives:** [Full Case Study #2 Report (KO)](./docs/case-studies/02-review-evaluation.md) · [Pre-Registered Protocol](./evals/review/protocol.md) · [45-PR Manifest & 80 Rejected Log](./evals/review/manifest.jsonl) · [Aggregate Summary JSON](./evals/review/summary.json)

---

## Featured: Case Studies #3 & #4 — Static Review Sunset & Build-Time Guard Pilot (`NO_GO_PILOT_STOP`)

Following Case Study #2, we ran two pre-registered falsification experiments to test whether delivering our 19 playbooks as compressed rules or a procedural build-time guard produces measurable gains over Base (`A`) and matched generic checklists (`G`).

### 1. Case Study #3 — Fixed-Prefix Static Review Sunset & Post-Hoc Self-Audit (`$4.36`)
- Fixed-prefix caching (`0.91×` Pure Warm cost vs. Base) and raising `max_tokens=1800` (`0` truncations on `R`) eliminated Experiment 2's cost and truncation bottlenecks, yet all three arms (`A/G/R`) scored `0` strict hits (`0/19` valid + `1` unobservable per arm) on `track_b_v1` (`105/105 SETTLED`), triggering **`SUNSET_STATIC_REVIEW_INJECTION`**.
- A subsequent source-level self-audit ([`phase2_posthoc_audit.json`](./evals/review_v3/phase2_posthoc_audit.json)) caught and corrected dataset label errors (`7` pre-existing `T0` bugs, `4` truncated diffs), disclosed AI-agent (non-human) initial grading, and retracted broad claims about a general static-review ceiling due to floor effect ([Case Study #3](./docs/case-studies/03-static-review-sunset-and-audit.md)).

### 2. Case Study #4 — Build-Time Implementation Guard Pilot (`Phase 4A`, Docker-Isolated, `$0.3023`)
To remove subjective LLM judging, we built an **execution-based automated grading pilot (`node --test`) inside real Docker isolation (`--network=none --read-only --cap-drop=ALL`, `node:24-alpine`)** comparing Base (`A`) vs. an independent Generic Engineering Checklist (`G` v2) vs. our 19-playbook Build Guard (`S`) across 5 calibrated tasks (`15/15 SETTLED`, `backend: api` pinned, SQLite ledger total **`$0.302294`** / `$2.00` hard cap).

| Task (`N = 5` · Public + Hidden Tests) | `A` (Base) | `G` (Generic v2*) | `S` (Agent Build) | Failure Diagnosis |
|---|---|---|---|---|
| `T1` Tool retry & idempotency (`S` B) | **FAIL** *(1/6)* | **FAIL** *(1/6)* | **FAIL** *(3/6)* | `S` implemented store + `AmbiguousOutcomeError` (3/6), but missed canonical JSON key order, `toolName` check & in-flight concurrency |
| `T2` Parallel worker usage (`S` C·F) | **PASS** *(4/4)* | **FAIL** *(3/4)* | **PASS** *(4/4)* | `A` & `S` passed; `G` dropped usage from throwing workers |
| `T3` Checkpoint & resume (`S` D) | **FAIL** *(2/4)* | **FAIL** *(2/4)* | **FAIL** *(2/4)* | All 3 called `checkpointStore.clear(runId)` on completion & mutated `initialState` |
| `T4` Tool-pair history trimmer (`S` absent) | **FAIL** *(2/4)* | **FAIL** *(2/4)* | **FAIL** *(2/4)* | All 3 used reverse FIFO leaving orphan `tool` messages (`A`, `G`, and `S` all noted the risk in `unverifiedRisks` without fixing it) |
| `T5` Plain config presets (Normal Control) | **PASS** *(3/3)* | **PASS** *(3/3)* | **PASS** *(3/3)* | All arms passed public and hidden tests |
| **Total `Task PASS` / Raw Cost** | **`2/5`** (`$0.0891`) | **`1/5`** (`$0.1002`) | **`2/5`** (`$0.1130`, **`1.2676×`**) | **Missed 3 of 6 gates (`S>=4/5`, `S-A>=+2`, `S-G>=+2`) → `NO_GO_PILOT_STOP`** |

> **Conclusion & Limits (Pre-Registered Decision):**  
> **Because this pilot did not confirm incremental value from the dedicated Skill, further development investment was terminated under pre-registered criteria.** (`A` and `S` passed the exact same tasks `T2·T5`; Phase 4B is not entered, with zero task replacement or Skill retuning.)
> - **`G` v2 Post-Task Relock Caveat:** `S` and `protocol.md` were SHA-256 locked prior to task authoring (`06d4162`, preserved in [`skill_lock_v1_06d4162.json`](./evals/build_v1/skill_lock_v1_06d4162.json)), whereas `G` v2 was redesigned and relocked *after* `T1..T5` authoring (prior to live API calls) to remove `S`-paraphrase leakage caught in pre-API review.
> - **Small Sample Generalization Limit (`N = 5`):** This 5-task synthetic-module single-model pilot is an exploratory Go/No-Go gate, not general proof that domain skills cannot work in larger repos or multi-turn agentic loops.
> - **Positioning of the 19 Playbooks:** Maintained strictly as **design, learning, and architecture reference material** grounded in 34 open-source codebases — not marketed as an automated PR bug-finder or build-time codegen booster.

> **Deep Dives:** [Case Study #3 (KO)](./docs/case-studies/03-static-review-sunset-and-audit.md) · [Case Study #4 (KO)](./docs/case-studies/04-build-time-guard-pilot.md) · [Phase 4A Summary JSON](./evals/build_v1/phase4a_summary.json) · [Phase 4A Report](./evals/build_v1/phase4a_report.md)

---

## Featured: Case Study #5 — Multi-Turn Agent Skill Real-Use PoC (`NULL_OR_NO_VALUE`)

Because Phase 4A (`NO_GO_PILOT_STOP`, preserved unchanged) effectively ran as a single-turn generation benchmark, we built a separate **offline Docker multi-turn Python OSS PoC (`M1–M4`)** comparing Agentic Base (`A`), length-/procedure-matched Generic TDD (`G`), and our 19-playbook Agent Domain Skill (`S`) with SHA-256 pre-locks and per-`nodeid` execution grading (`OutcomeCollector`).

- **PoC v1 Abort & PoC v2 Resource Redesign:** The initial `poc_v1` (`6293e6d`) spent `$0.463210` (`28/28 SETTLED`, `$0.148–$0.162/arm`) on `M1`, but full-history worst-case reservations on each arm's last successful call (`A` turn 10 `$0.2487`, `G` turn 9 `$0.2536`, `S` turn 9 `$0.2544`) reached `$0.249–$0.254`, saturating the `$0.40/run` cap and cleanly triggering the pre-registered M1 gate (**`INCONCLUSIVE`**, permanently archived in [`poc_v1_inconclusive_summary.json`](./evals/multiturn_poc/poc_v1_inconclusive_summary.json)). Keeping the worst-case reservation guard and all `A`/`G`/`S` prompts, tasks, and scoring thresholds **byte-identical**, we ran one strictly bounded rerun (`poc_v2`) adjusting only arm-neutral resources (`$0.40 → $0.70/run`, `$6.00` global cap, `12 → 16` turns, `read_file` default `300 → 100L` / max `150L`, tighter search/list/test output caps) plus per-turn telemetry — completing all `15/15` runs (`225/225 SETTLED`, **`$2.525778`**, `0` budget-cap hits).

| Slice | Arms (`A` / `G` / `S`) | `Task PASS` | `Valid Regression` | `Verified Red→Green` | `Self-Repair` | `run_tests` | 16-Turn Cap Hits | Raw Cost (vs. `A`) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **Primary 4 Tasks** *(prior-exposed `M1` + prior-unused `M2–M4`)* | `A` / `G` / `S` | **`3/4` · `2/4` · `3/4`** | **`2/4` · `2/4` · `2/4`** | **`0/4` · `2/4` · `2/4`** | `0/4 · 0/4 · 0/4` | `3 · 9 · 10` | `9/12` | `$0.5887` · `$0.6299` (`1.0700×`) · **`$0.6475` (`1.0998×`)** |
| **Prior-Unused `M2–M4`** *(excluding `M1`)* | `A` / `G` / `S` | **`3/3` · `2/3` · `3/3`** | **`2/3` · `2/3` · `2/3`** | **`0/3` · `2/3` · `2/3`** | `0/3 · 0/3 · 0/3` | `3 · 9 · 10` | `6/9` | `$0.3789` · `$0.4268` (`1.1264×`) · **`$0.4347` (`1.1472×`)** |
| **`M1` Repeatability (`3` runs, excluded from gate)** | `A` / `G` / `S` | **`0/3` passed** *(3/3 failed, consistent)* | `0/3` *(consistent)* | `0/3` | `0/3` | `1 · 0 · 0` | `3/3` | `$0.6597` (`$0.1971` · `$0.2447` · `$0.2179`) |

- **Verdict (`NULL_OR_NO_VALUE`):** Higher verification activity was observed in `G` and `S` (`Verified Red→Green` `0/4 → 2/4` with 9 verified nodes each, `run_tests` `3 → 9–10`; recorded strictly as an observed difference, distinct from mid-run implementation `Self-Repair` which remained **`0/4`** across all arms), **yet incremental value from domain knowledge (`S`) and final implementation quality improvement over Base (`A`) were not confirmed.**
- **Key Failure & Limit Analysis:**
  - **`9/12` primary runs hit the 16-turn cap:** Only `M4` ended via `end_turn`; all 3 arms on prior-exposed `M1` (742L/799L) exhausted 16 turns reading in 100–150L chunks with `0` source edits (`0/3` passed, `3/3` failed), and `M2/G` hit turn 16 while refining its Red test before editing source code.
  - **`M2/S` inverted-test failure:** On `M2` (`cachetools#489`), `S` produced an implementation passing all 497 existing + hidden tests (`Task PASS = true`), but its earlier 5 authored tests asserted the *opposite* expiration contract and therefore failed even against official upstream `T1` (`failed_on_official_t1`) before turn 16 ended.
  - **Generalization Limits:** Small prior-unused sample (`N = 3`, where Base `A` hit a `3/3` ceiling; exclusion from model training data cannot be guaranteed), single model (`claude-sonnet-4-6`), and a controlled 6-tool API harness without `bash`/LSP. With zero further experiments, retuning, or paid calls, this closes the empirical evaluation series while preserving Phase 4A (`NO_GO_PILOT_STOP`) and PoC v1 (`INCONCLUSIVE`) verdicts unchanged.

> **Deep Dives:** [Case Study #5 Full Report (KO)](./docs/case-studies/05-multiturn-skill-poc.md) · [PoC v2 Protocol](./evals/multiturn_poc/protocol.md) · [PoC v2 Summary JSON](./evals/multiturn_poc/poc_v2_summary.json) · [Archived PoC v1 INCONCLUSIVE JSON](./evals/multiturn_poc/poc_v1_inconclusive_summary.json) · [Simulation JSON](./evals/multiturn_poc/poc_v2_simulation.json)

---

## Featured: Case Study #6 — Does an Agent Test Skill Catch More Bugs?

Two further experiments asked whether a skill carrying agent-runtime knowledge (`S`) helps a model write tests that catch more bugs than a generic test skill (`G`) or no skill at all (`A`).

| Bugs caught | `A` no skill | `G` generic | `S` domain | Outcome |
|---|---:|---:|---:|---|
| 40 synthetic mutants | 11 | 14 | 19 | `NULL_OR_NO_VALUE`: `G` and `S` tied `2/9` on the mutants the skill targets |
| 14 real open-source bugs | 11 | 10 | 8 | Missed the preset bar, so the holdout run was cancelled |

- **Conclusion:** no added value from the domain skill was observed. The sample is small, with one run per bug and a single model, so this does not show that the skill is harmful.
- **Process:** 48 practice bugs were reproduced in Docker, decision rules were written before each paid run, and the 137 holdout bugs remain unopened.

> **Deep Dives:** [Case Study #6 Full Report (KO)](./docs/case-studies/06-skill-value-falsification.md) · [Run Summary JSON](./evals/bugset_v1/pilot_summary.json)

---

## Dogfooding — Catching Real Bugs in This Repo's Own Harness

Before publishing the skill, we ran `how-agents-work` (`Review` mode) on this repository's own [`harness/lib/llm.mjs`](./harness/lib/llm.mjs) & [`harness/02_pass1.mjs`](./harness/02_pass1.mjs), found **6 concrete defects** ([full report](./docs/review-demo.md)), fixed the core runtime bugs directly in `llm.mjs`, and locked them alongside atomic SQLite budget guards in [`tests/test_llm_harness.mjs`](./tests/test_llm_harness.mjs) (`18/18` passing):

| Finding | Before (Buggy Harness) | After (Fixed in `harness/lib/llm.mjs`) | OSS Precedent |
|---|---|---|---|
| **Finding 1 — Silent stream truncation & billing gap** | Missing `message_stop`/`stop_reason` returned truncated text as success; mid-stream `overloaded_error` skipped cost log | Requires `message_stop` + valid `stop_reason`, rejects malformed SSE JSON, deduplicates `id:`, logs partial usage, enforces idle/total timeouts | `browser-use` (`$1.84` billed vs. `$0.0074` logged), OpenCode, Gemini CLI |
| **Finding 4 — Nested code-fence JSON crash** | Non-greedy regex matched ```` ``` ```` inside a JSON string value → parse failure | String-aware balanced-brace `extractJsonObject` ignoring fences inside string literals | Verified in `tests/test_llm_harness.mjs` |
| **Finding 5 — Unbounded `retry-after` & 501 retries** | Waited arbitrarily long on `retry-after`; retried non-retryable `501/505` | Caps `retry-after` at `60s` + jitter; excludes `501/505` (`isRetryableStatus`) | Vercel AI SDK, OpenCode |

---

## Skill Evaluation (v4 — Current `SKILL.md` v2.1)

Transparent ablation and routing measurements with caveats recorded upfront ([full benchmark report](./docs/benchmark.md) · [v4 JSON](./evals/results_v4_ablation.json) · [v3 JSON](./evals/results_v3_ablation.json) · [tokenizer JSON](./evals/token_budget.json)):

| Evaluation Dimension | Result | Notes |
|---|---|---|
| **Progressive Disclosure Token Budget** | `108.8K → ~14.1K tok` (**-87%**) | `251` tok idle frontmatter · `13,823` median / `14,134` mean across 14 routed cases (`claude-sonnet-4-6`) |
| **LLM Routing Simulation (`18` cases)** | Trigger **`18/18`** · Mode **`14/14`** · Recall **`14/14`** | Exact playbook set `9/14` (remaining 5 added 1 related playbook); API simulation, small negative set (`4`) |
| **v4 Ablation: Full Skill (Arm C) vs. Baseline (Arm A)** | **`6/6` wins** · `30.17 → 35.25` (**`+5.08`**) | Excluding evidence axis: **`25.33 → 26.83 (+1.50, 6/6)`** · Permalinks `0 → 28` · PRs `0 → 33` |
| **v4 Ablation: Full Skill (Arm C) vs. Instructions Only (Arm B)** | **`6/6` wins** · `29.25 → 35.00` (**`+5.75`**) | Excluding evidence axis: **`25.00 → 26.75 (+1.75)`** — isolates playbook data contribution |
| **v3 → v4 Edge-Case Defense Regression Fix** | **`-1.42` (v3) → `0.00` (v4)** (`8.83` vs `8.83`) | Fixed anchoring & word-cap truncation via `Independent Failure-Mode Review` in `SKILL.md` v2.1 |

<details>
<summary><strong>Expand Before/After Example & Methodology Caveats</strong></summary>

#### Example Prompt
> *"Design context management & overflow recovery for an RCA agent where log tool outputs blow past 150K tokens and summarization itself can fail."*

- **Without Skill (Baseline):** Generic advice (*"summarize older turns, truncate logs, add retries"*), **0** code links or PR references, often misses recovery-loop traps.
- **With `how-agents-work` Skill:** Compares **Deep Agents** (`fraction=0.85`, `keep=0.10`, `TruncateArgsSettings`), **Cline** (`PR #10651` sidecar + deterministic `overflowRecovery` banning LLM calls), **OpenCode** (`PRECOMPUTE_LEAD=60,000`), and **Letta**, citing 3–6 commit-pinned permalinks plus a verification plan.

#### Transparent Methodology Caveats (`SKILL.md` SHA-256: `1360c6b450a0...`)
- Small evaluation sample (`N=6` Design scenarios, `max_tokens=32768`, all `18/18` runs `end_turn`) graded by a single judge model (`opus-5-5`) with A/B position swapping.
- Pairwise grading runs `(A vs C)` and `(B vs C)` independently, which is why Arm C averages `35.25` vs. A and `35.00` vs. B.
- Arm C produces longer responses (~15.3K vs. ~10.0K chars) and is the only arm with GitHub permalinks, so blinding is imperfect and length bias cannot be fully ruled out. Raw v4 response texts were not archived (future runs support `--save-outputs`).

</details>

---

## Inside the 34-Repo Knowledge Base

### Selected Engineering Findings
- **Cline ([`PR #10651`](https://github.com/cline/cline/pull/10651)):** Keeps `messages.json` append-only with compacted working context in a sidecar; during `overflowRecovery=true`, **LLM summarization is forbidden** to prevent recursive recovery failures.
- **OpenCode:** Starts background compaction `PRECOMPUTE_LEAD = 60,000` tokens ahead of the ceiling (based on p99 step growth `~22K`) with progressive `SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35]`.
- **Deep Agents:** Two-stage context defense (`FilesystemMiddleware` offload + `TruncateArgsSettings` trim) while keeping forked subagent system prompts intact to preserve **prompt cache prefixes**.
- **CrewAI ([`PR #4420`](https://github.com/crewAIInc/crewAI/pull/4420), [`PR #8142`](https://github.com/crewAIInc/crewAI/pull/8142)):** Unified 4 memory classes into `Memory` + `ConsolidationFlow` (`threshold=0.85`) using deliberate **at-least-once writes** with consolidation-side deduplication.
- **Zep Graphiti vs. Letta vs. Mem0:** Bi-temporal fact invalidation (`valid_at` / `invalid_at`) vs. OS-style self-editing memory blocks vs. external fact extraction.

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

## Architecture Pipeline & Verification Scope

```mermaid
flowchart LR
  A["01_collect.mjs (Free)<br/>Shallow Clone + Pin SHA<br/>Line-Numbered Slicing"] --> B["02_pass1 / 03_pass2<br/>34 Repos · 170 Mechanisms<br/>19 Chapters · 19 Playbooks"]
  B --> C["04_verify.mjs (Free)<br/>2,629 / 2,629 Permalinks<br/>Structure & Skill Sync"]
  C --> D["Agent Skill + Dogfooding<br/>Fixed llm.mjs Bugs<br/>v4 3-Arm Ablation"]
  D --> E["Case Study #1 Chaos Lab<br/>SSE Faults + 5-Proc SQLite<br/>50 Chaos/SQLite Tests (125 Project Total)"]
  D --> F["Case Studies #2–#5 Skill Evals<br/>45 PRs + 35 PRs + 5-Task + Multi-Turn PoC<br/>NO_GO / NULL_OR_NO_VALUE → Design/Learning Ref"]
  E -. "Hardened patterns fed back" .-> B
```

### Verification Commands (`125` Project-Wide Automated Tests)

| Command | What It Checks | Cost |
|---|---|---|
| `npm run test:harness` | 18 `llm.mjs` stream, JSON, CRLF, retry & SQLite budget-guard tests | `$0` |
| `npm run test:review` | 20 45-PR + Exp 3 review eval leakage, scoring, McNemar/κ & post-hoc audit tests | `$0` |
| `npm run test:build-v1` | 10 Phase 4A build-time pilot lock, Docker/Node sandbox, calibration & boundary tests | `$0` |
| `npm run test:multiturn-poc` | 16 multi-turn PoC lock, tool output cap, per-nodeid scoring & telemetry tests | `$0` |
| `npm run test:reliability` | 46 single-process Chaos Lab tests across 9 suites | `$0` |
| `npm run test:multiprocess` | 4 SQLite & 5-process contention / Point A·B·C hard-kill tests | `$0` |
| `python tests/test_playbook_01.py` | 11 Playbook-01 Python context edge-case tests *(runs in CI)* | `$0` |
| `npm run verify:ci` | CI-safe doc structure (`149` docs), code-fence, interview-count & skill-sync checks | `$0` |
| `npm run verify` | Full local check of all `2,629` SHA-pinned permalinks against cloned repos | `$0` |
| `npm run docs:dev` / `npm run docs:build` | Run or build the VitePress searchable textbook | `$0` |
| `npm run eval:review:dry` | Dry-run leakage check & cost estimate for the 45-PR review benchmark | `$0` |
| `npm run eval:skill` | Re-run v4 routing & 3-Arm Ablation *(requires `ANTHROPIC_API_KEY`)* | `~$3–4` |

> [!NOTE]
> **Verification Scope & Honest Limits:**
> - **Permalinks (`04_verify.mjs`):** Validates file existence, line-range bounds, code fences, and playbook-to-skill sync across 149 docs (`2,629` links total, `115` inside skill playbooks) — it does **not** automatically verify semantic equivalence between prose claims and code behavior.
> - **Evidence vs. Inference:** All chapters explicitly separate `[Developer Evidence]` (PRs/issues/comments) from `[AI Code Inference]`.
> - **Reliability Scope:** `SqliteLedger` solves **single-host multi-process** contention (`node:sqlite` WAL + `BEGIN IMMEDIATE`); multi-node deployments require a network DB (`PostgresLedger`). Non-idempotent external APIs cannot achieve true end-to-end exactly-once delivery without provider support (Two Generals boundary).
> - **Skill Empirical Eval Scope (`#2–#5`):** Across 45-PR fix review (`#2`), 35-PR fixed-prefix review & post-hoc audit (`#3`), a Docker-isolated 5-task build-time guard pilot (`#4`: `NO_GO_PILOT_STOP`), and a Docker-isolated 4-OSS multi-turn PoC (`#5`: `PoC v1 INCONCLUSIVE` → `PoC v2 NULL_OR_NO_VALUE`; primary `3/4·2/4·3/4`, prior-unused `M2–M4` `3/3·2/3·3/3`), pre-registered gates did not confirm incremental Skill value and the evaluation project is formally closed. The 19 playbooks remain positioned as design, learning, and architecture reference material. External `.cache/` source files and raw run logs are gitignored and never committed.

---

## License

[MIT](./LICENSE) © 2026 [Xnarin](https://github.com/Xnarin)
