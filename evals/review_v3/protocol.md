# Experiment 3 Protocol — `/agent-review` Contract Rules vs. Generic Checklist

> **Status:** Phase 0 Complete (`$0` Audit) · Pre-Registered Prior to Any Phase 1/2/3 Paid Call  
> **Branch:** `feat/agent-review-v3`  
> **Total Paid Budget Cap:** **`$15.00`** (`Phase 0: $0` · `Phase 1: <= $2` · `Phase 2: <= $7` · `Phase 3: <= $3` · `Reserve: $3`)

---

## 1. Core Questions (Red-Team Hardened)

Experiment 2 showed that injecting raw Korean architecture playbooks via dynamic LLM routing added `+5%p` on Main and `0%p` on Holdout vs. Base (`p = 1.0`) at `2.63–2.87×` cost. Phase 0 `$0` auditing ([`phase0_audit.md`](./phase0_audit.md)) further established that `33/40` cases were pre-selected slices, `86.4%` of misses still had empty slots (falsifying slot competition), `65.0%` had no matching playbook rule, and `22.5%` lacked cross-file evidence.

Before building any complex delivery system (AST routers, MCP servers, Knowledge Graphs, or Hooks), Experiment 3 answers **three foundational product questions**:

1. **Domain Value over Structure (`R` vs. `G`):** Do **16 evidence-driven Agent Contract Rules (`R`)** distilled from our 34 open-source repos detect more real agent-runtime bugs than a **length-, format-, and language-matched Generic Structured Checklist (`G`)** and **Base (`A`)**?
2. **Real-World Review Validity & Warning Fatigue:** Does any gain hold on **real Introducing PR Diffs (`T0 → T1`)** without future-fix location leakage, AND without inflating ungrounded warnings on **Normal (non-target) PRs**?
3. **Cost Realism & Go/Pivot Decision:** What is the real **Cold / Warm / Native** cost per valid warning, and does the measured delta justify continuing investment in Review mode vs. focusing on Design/Pre-Implementation Contract Checks?

---

## 2. Experimental Arms (Strict Parity Between `G` and `R`)

| Arm | Prompt Contents | Purpose |
|---|---|---|
| **`A` (Base)** | Common evidence-backed review system prompt + code/diff input | Base model baseline (`claude-sonnet-4-6`) |
| **`G` (Generic Control)** | Arm A + [`rules_generic_control.md`](./rules_generic_control.md) (`16` general SE rules, fixed prefix) | Isolates generic structured-checklist & abstention-prompting effect |
| **`R` (Agent Contract Rules)** | Arm A + [`rules_agent_contracts.md`](./rules_agent_contracts.md) (`16` agent contract rules, fixed prefix) | Tests incremental value of 34-repo agent contract knowledge |
| **`O` (Oracle-Rule)** *(Phase 1 only)* | Arm A + single exact matching rule from `R` | Diagnostic ceiling separating rule-selection noise from utilization |

### Mandatory Parity Constraints (`tests/test_review_v3_rules.mjs`)
- `R` and `G` MUST match on:
  - Language (`English`)
  - Rule count (`16` vs. `16`)
  - Schema per rule (`When` / `Verify` / `Do not flag` / `Evidence required` / `Abstain if`)
  - Total token/character length within **`±5%`**
  - Zero PR numbers, GitHub URLs, or repo names inside runtime rule prompts (citations stored out-of-band in [`rules_provenance.json`](./rules_provenance.json))
  - Identical output format (evidence-backed contract violation + failure sequence + minimal regression test idea + explicit `abstain` permission when evidence is insufficient).

---

## 3. Phased Execution Plan & Budget Caps

### Phase 0 — `$0` Pre-Audit (COMPLETE)
- Audited all 40 Experiment 2 cases in [`phase0_audit.json`](./phase0_audit.json) and [`phase0_audit.md`](./phase0_audit.md).
- Corrected Experiment 2 reporting in `docs/case-studies/02-review-evaluation.md` and `README*.md`.
- Drafted `R` (`16` rules), `G` (`16` rules), and `rules_provenance.json`, locked via parity tests.

### Phase 1 — Track A Development & Utilization Diagnostic (`Cap <= $2.00`)
- **Role:** Development & utilization diagnostic ONLY — **NEVER** reported as independent generalization performance (researcher already observed Experiment 2 failures).
- **Target Subset:** Cases from `phase0_audit.json` with `knowledgeCoverage ∈ {exact, partial}` (`5` local-observable cases: `main-02, 04, 07, 18, holdout-09`; plus optional 1-hop caller-augmented check on up to `7` `cross_file` cases: `main-08, 14, 19, 20, holdout-06, 16, 20`).
- **Arms:** `A` vs. `R` (Fixed-Prefix) vs. `O` (Oracle-Rule) — max `<= 42` review calls.
- **Gate:** If even `O` (Oracle-Rule) fails to improve detection on `exact/partial + local` cases, **halt rule-injection expansion immediately** and pivot to code-evidence exploration or Design mode.
- **Lock Point:** After Phase 1 adjustments (if any), commit and freeze `rules_agent_contracts.md`, `rules_generic_control.md`, `review_prompt`, `selection_criteria`, `context_builder`, `scoring_rubric`, and `model_config` BEFORE curating or running Track B!

### Phase 2 — Track B Independent Exploratory Evaluation (`Cap <= $7.00`)
- **Dataset (`35` PRs total):**
  - **`20` New Agent-Contract Defect PRs:** Selected strictly by `Domain = agent_contract` (time-ordered or fixed random seed from eligible merged PRs — **NEVER cherry-picked for "can our 16 rules catch this?"**; bugs absent from our 16 rules MUST be included to prevent selection bias).
    - **Input Policy (No Future-Fix Location Leakage):** Use **Introducing PR Diff (`T0 → T1`)** + `T1`-accessible 1-hop direct caller/callee context whenever verifiable (`T0 PASS → T1 FAIL → T2 PASS`, recording `introducing_commit_confidence`). Any case where introducing commit cannot be reliably identified is separated and labeled **`Snapshot Audit`** (using fix-independent static selection), never mislabeled as PR Review.
  - **`15` Normal Change PRs (Warning-Fatigue Control):** Ordinary merged PRs from the same agent repositories with no known target contract defect (treated as a natural sample without known target defect, NOT claimed 100% bug-free).
- **Arms (`105` review calls):** `A` vs. `G` vs. `R` (randomized arm order, independent single-turn sessions, identical code evidence & output cap).
- **Grading Discipline:**
  - Strip arm labels and rule IDs before grading.
  - **100% blind human review** of all `gold_match` items and all cross-arm disagreement cases, plus random audit sample of `gold_miss` items.
  - Report raw automated counts AND blind human-audited counts side-by-side.
- **Cost & Noise Metrics:**
  - Report **Cold** (isolated single review), **Warm** (sequential cached reviews), and **Native** (note that installed Skill hosts control cache placement outside direct API harness) separately.
  - Report: `Both Pass / Only R / Only G / Both Fail`, exact two-sided McNemar p-value, per-repo breakdown, ungrounded warnings/PR, manual-review warnings/PR, and USD per valid warning.

### Phase 3 — Optional Minimal Executable Verification (`Cap <= $3.00`)
- **Strict Scope:** **Python only · `pytest` · `2` repositories · `4–6` executable defects total**, fully offline (`mock/fake` LLM, isolated container/venv without host credentials).
- **Two-Stage Separation:**
  - **H5a (Test Authoring):** Give identical defect description to `A` vs. `R` → measure valid Fail-to-Pass test authoring (`before` fails for target defect, `after` passes, repeated for determinism).
  - **H5b (End-to-End):** No defect description → detect + generate Fail-to-Pass test; log full funnel `P(detect) × P(valid test | detect) × P(repro | valid test)`.
- Log every failed environment setup as an explicit exclusion; never generalize from `4–6` cases as statistical proof.

---

## 4. Pre-Registered Product Stop / Go Decision Table

*(Product investment gates — distinct from statistical significance thresholds on `N = 20`)*

| Observed Outcome | Product Decision |
|---|---|
| `Oracle-Rule (O)` shows no gain in Phase 1 | **Stop** rule-injection optimization; investigate 1-hop code-evidence retrieval or Design-mode pivot |
| `O` improves, but `R` (Fixed-Prefix) does not | Diagnose rule noise / interference within the 16-rule set before adding any router |
| `R` beats `A`, but `R ≈ G` (no net gain over Generic Checklist) | **Do not claim** 34-repo knowledge advantage in Review mode; simplify to lightweight checklist or focus 34-repo brand on Design mode |
| `R` beats `G` by **net `>= +3` detections** on Track B (`20` PRs) without warning-fatigue explosion on Normal PRs | **Go:** Ship explicit `/agent-review` v3 Skill and plan larger independent evaluation |
| Detection improves, but Normal-PR ungrounded warnings spike | **Keep opt-in only** (explicit `/agent-review`, never auto-hook); tighten `Do not flag` / `Abstain if` |
| Cold cost exceeds acceptable budget threshold | Trim rule count further or evaluate `$0` local signal filter only after `R > G` is proven |
| Only Phase 3 test generation delivers clear utility | **Pivot** `/agent-review` into an agent regression-test designer |
| No incremental value on Track B (`R <= G` and `R <= A`) | **Sunset** Review-mode investment and keep 19 playbooks focused on Design / Explain / Pre-Implementation Contract Check |
