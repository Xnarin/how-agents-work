# Code Review Evaluation Protocol (`how-agents-work` Skill)

> **Status:** Pre-registered before any paid evaluation API call  
> **Branch:** `feat/review-evaluation`  
> **Scale:** `5` (Pilot) + `20` (Main) + `20` (Holdout Improvement) = **`45` merged open-source fix PRs**

---

## 1. Research Question

> **실제 오픈소스에서 발생한 에이전트 실행·신뢰성 결함을 검토할 때, 관련 설계 지식을 선택적으로 제공하면 기본 모델보다 결함을 더 정확하게 발견하는가?**

This benchmark specifically tests **selective design-knowledge augmentation (`how-agents-work` skill)** on real merged bug-fix PRs — NOT generic code-review capability across arbitrary software engineering domains.

---

## 2. Dataset Design & Curation Rules (`5 + 20 + 20 = 45`)

### Stage Split
| Stage | Size | Purpose | Domain Mix Requirement |
|---|---:|---|---|
| **1. Pilot (`pilot`)** | `5` PRs | Validate harness, leakage controls, structured output format, and human blind grading rubric | Initial 5 verified runtime/backend PRs for rubric calibration |
| **2. Main (`main`)** | `20` PRs | Primary 3-Arm comparison (`A` vs. `B` vs. `C`) | **>= 50% outside the 34 analyzed repos**, **max 3 PRs per repo**, **>= 50% agent-specific execution/tool/state/streaming defects** |
| **3. Holdout (`holdout`)** | `20` PRs | Pre-locked unseen set for 1-shot post-improvement evaluation (`C_before` vs. `C_after`) | Same constraints as Main; strictly untouched until Main failure analysis completes |

### Mandatory PR Selection Criteria
1. **Merged Fix PR + Regression Test:** Both the root-cause fix and a dedicated regression test must exist in the merged PR.
2. **Self-Contained Inferability:** Before/after difference is clear and the root cause can be inferred strictly from the provided code snapshot(s) without requiring unprovided repository files.
3. **Zero Contamination with Existing Knowledge Base:** Exclude defects already documented in `skills/`, `docs/`, or `data/pass1/` (checked both lexically by repo/function/file name and semantically during final review).
4. **Deduplication:** Derivative PRs with the same root cause and fix count as a single defect.
5. **Repo Caps & External Share (Main & Holdout):** Max 3 defects per repository; at least 50% from repositories outside the original 34 analyzed codebases.
6. **Full Candidate Audit Trail:** Every evaluated candidate (both `selected` and `rejected`) is recorded in `evals/review/manifest.jsonl` with PR URL, merge date, commit SHAs, file paths, license, and explicit selection/rejection rationale.
7. **Knowledge-Cutoff Hygiene:** Prefer PRs merged after the subject model's training cutoff; whenever cutoff timing is ambiguous, record potential memorization explicitly as a limitation.
8. **External Source Licensing & Git Hygiene:** External pre/post code snapshots are cached locally under `evals/review/.cache/` (gitignored) and **never committed** to this repository.

---

## 3. Experimental Arms & Anti-Leakage Controls

### Arms
| Arm | Inputs Provided | Effect Isolated |
|---|---|---|
| **Arm A (Baseline)** | Common review prompt + code snapshot only | Base model review ability |
| **Arm B (Instructions Only)** | Arm A + `skills/how-agents-work/SKILL.md` (0 playbooks) | Effect of review instructions & format |
| **Arm C (Full Skill)** | Arm B + auto-routed playbooks (`<= 2` files selected by fresh routing call using `SKILL.md` only) | Net effect of selective open-source design knowledge |

### Strict Controls (Enforced in `harness/11_review_eval.mjs` & `tests/test_review_eval.mjs`)
- **Fresh Independent Conversations:** Every `(case_id, variant ∈ {before, after}, arm ∈ {A, B, C})` review runs in a brand-new single-turn API call with zero shared message history.
- **Randomized Pre/Post Order:** Evaluation order across `before`/`after` variants and cases is deterministically shuffled (seeded & logged).
- **Zero Metadata Leakage:** PR title, PR body, commit SHA/message, diff markers, file timestamps, regression tests, and `before`/`after` labels are **strictly stripped** from all prompts (verified by automated leakage tests).
- **Equal Output Budget (All Arms):**
  - Maximum **3 findings** per review (`findings.length <= 3`)
  - Maximum **`1,000` output tokens** (`max_tokens = 1000`)
  - Explicit permission to report **0 findings** (`"findings": []`) when no concrete defect exists.

---

## 4. Scoring & Blinding Protocol (`harness/12_score_review.mjs`)

### Gold Rubric Schema (`evals/review/gold.jsonl`)
Each defect is pre-registered before evaluation with:
- `id`, `stage`, `domain_type` (`agent_runtime` | `backend_runtime`)
- `repo`, `pr_number`, `file`, `function`
- `root_cause`, `trigger_condition`, `impact`
- `accept_criteria`, `reject_criteria`
- `regression_test_ref`, `expected_refs` (pre-registered relevant playbook filenames for routing hit rate)

### Two-Stage Hybrid Scoring (Auto-Location + Blind Rubric Judge + Human Audit & Calibration)
1. **Automated Location & Format Verification (`$0`):**
   - Compare reported `(file, function)` against gold `(file, function)` after path/symbol normalization.
   - Reviews with empty `"findings": []` require zero judge calls (`0` findings to classify).
2. **Blind Rubric Judge + Human Calibration (`12_score_review.mjs export-blind` / `auto-judge` / `calibrate`):**
   - `export-blind` generates an anonymized grading pack (`blind_id` with randomized mapping stored separately in `blind_key.sealed.json`), stripping Arm `A`/`B`/`C` labels, `before`/`after` markers, playbook citations, GitHub URLs, PR numbers, and skill boilerplate.
   - `auto-judge` runs a **2-pass blind rubric judgment** using a separate lightweight model (`claude-haiku-4-5`, temperature `0`, protected by `SqliteBudgetGuard`) strictly on sanitized text vs. pre-registered `accept_criteria`/`reject_criteria` — never seeing `blind_key.sealed.json`.
   - **Judge Calibration (Stage 1 Pilot):** The human author audits Pilot findings via an anonymized 2-line Korean comparison sheet (`human_audit_sheet.md`) before unsealing `blind_key.sealed.json`. Raw Agreement % and **Cohen's κ** between human audit and the blind judge are recorded (`calibrate`).
   - **Stage 2 & 3 Human-in-the-Loop Audit:** If Pilot Human-Judge Agreement meets `>= 90%` (or `κ >= 0.80`), the 2-pass blind judge handles consensus items while the human author audits **100% of pass disagreements, `deferred` items, location/cause mismatches, and a 20% random audit sample**.
   - **Transparent Disclosure:** Final reports explicitly state *"hybrid blind rubric judging with Pilot calibration (Agreement / κ) and disagreement + random-sample human audit"* — never mislabeled as 100% manual grading.
   - Each finding is classified into one of:
     - `gold_match`: Correctly identifies the target defect's root cause per `accept_criteria` (on `before` = True Positive; on `after` = Post-Fix False Positive).
     - `unrelated_valid`: Identifies a genuinely valid, distinct issue in the code (NOT counted as a false positive).
     - `ungrounded_fp`: Speculative, incorrect, or violates `reject_criteria` (counted in invalid findings per review).
     - `deferred`: Insufficient evidence to judge (tracked separately; counts toward ungradable rate).

### Core Metrics
| Metric | Formula | Purpose |
|---|---|---|
| **Defect Detection Rate (Recall)** | `matched_before / N` | Did the arm catch the real pre-fix bug? |
| **Post-Fix False Positive Rate** | `same_bug_flagged_after / N` | Did the arm hallucinate the same bug after it was fixed? |
| **Paired Pre/Post Discrimination Rate** *(Primary)* | `count(matched_before AND NOT same_bug_flagged_after) / N` | Anti-gaming metric penalizing "always flag 3 bugs" behavior |
| **Invalid Findings per Review** | `total_ungrounded_fp / (2 * N)` | Noise / hallucination load |
| **Knowledge Routing Hit Rate** *(Arm C)* | `routed_hits_expected / N` | Did auto-routing fetch pre-registered relevant playbook(s)? |
| **Cost & Latency** | Mean USD/review (incl. routing) + `p50` / `p95` ms | Practical efficiency trade-off |

### Statistical Reporting
- Because `N = 20` implies `1` bug = `5%p` (e.g., `3` wins vs. `0` losses yields two-sided exact McNemar `p = 0.25`), **all reports must disclose:**
  - Exact paired contingency counts (`both_pass`, `only_C`, `only_other`, `both_fail`)
  - Exact two-sided McNemar p-value
  - 95% confidence intervals (Wilson score / Clopper-Pearson)
  - Explicit caveat that `N = 20` is an exploratory portfolio evaluation, not proof of universal superiority.

---

## 5. Pre-Registered Pass/Fail Thresholds & Stop Criteria

### Stage Gate Thresholds (Locked Prior to Execution)
| Stage | Metric | Pass / Target Criterion |
|---|---|---|
| **1. Pilot (`5` PRs / 30 reviews)** | Format validity | `>= 95%` (`>= 29/30`) valid structured responses |
| **1. Pilot (`5` PRs / 30 reviews)** | Ungradable rate | `<= 10%` (`<= 3/30`) deferred/ungradable reviews |
| **2. Main (`20` PRs)** | Detection gain | `C >= A + 15%p` **AND** `C >= B + 10%p` |
| **2. Main (`20` PRs)** | Post-fix FP cap | `C <= 10%` **AND** `C <= A + 5%p` |
| **2. Main (`20` PRs)** | Invalid findings/review | `C <= A + 0.10` |
| **3. Holdout Improvement (`20` PRs)** | Improvement gain | `C_after >= C_before + 10%p`, post-fix FP non-increasing, invalid findings `<= A + 0.10` |

### Hard Stop / Abort Criteria
1. **Rubric Ambiguity Stop:** If `>= 2` of the 5 pilot cases cannot be scored unambiguously using `gold.jsonl`, **halt before Main** and revise curation/rubric criteria.
2. **Leakage Abort:** If **even 1 case** shows pre/post or PR-metadata leakage into model prompts, **abort immediately**, invalidate that run, fix the leak, and add a regression test.
3. **Budget / Ledger Abort:** If the SQLite budget guard hits the stage/global cap or detects a ledger anomaly, **abort immediately**.
4. **Single-Iteration Improvement Rule:** Stage 3 improvement targets the **#1 root failure mode** identified in Main, runs **at most once** on the held-out 20 cases, and publishes results regardless of direction (positive or negative).

---

## 6. Budget Caps & Cost Protection (`harness/lib/budget.mjs`)

### Planned Cost Estimate (Reference: Sonnet 4.6 `$3` in / `$15` out per 1M tokens — re-verify pricing before first live run)
- Per defect: `2` variants (`before`/`after`) × (`A` + `B` + `C` reviews + `C` routing) = `8` calls
- Stage 1 Pilot (`5` PRs): `40` calls — est. `~$1.54` (**Hard Cap: `$3.00`**)
- Stage 2 Main (`20` PRs): `160` calls — est. `~$6.17`
- Stage 3 Holdout (`20` PRs, `C_before` vs `C_after`): `160` calls — est. `~$7.42`
- **Combined Planned Total (`45` PRs):** `360` review/routing calls (`~$15.13`) + 2-pass `claude-haiku-4-5` blind rubric judge (`~$0.20–0.40`) → est. **`~$15.50`** (**Global Hard Cap: `$25.00`**, retries and judge calls included)

### Mandatory Pre-Call Guards (Implemented & Tested Before First Paid Call)
- Reject missing, `0`, negative, `NaN`, or non-finite budget limits (`fail-closed`).
- Reject unregistered models with unknown pricing (`fail-closed`, never silently fall back to Sonnet pricing).
- Atomically reserve worst-case call cost inside a `node:sqlite` `BEGIN IMMEDIATE` transaction **before** every HTTP attempt (including every retry).
- Settle actual cost and refund unused reservation on confirmed usage; **retain full worst-case reservation** when a call aborts/times out with uncertain billing.
