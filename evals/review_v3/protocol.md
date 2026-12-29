# Experiment 3 Protocol — `/agent-review` Contract Rules vs. Generic Checklist

> **Status:** Phase 0 Complete (`$0` Audit) · Protocol Amended Prior to Any Phase 1/2/3 Paid Call  
> **Branch:** `feat/agent-review-v3`  
> **Total Paid Budget Cap:** **`$15.00`** (`Phase 0: $0` · `Phase 1: <= $2` · `Phase 2: <= $7` · `Phase 3: <= $3` · `Reserve: $3`)

---

## 1. Core Questions (Red-Team Hardened)

Experiment 2 showed that injecting raw Korean architecture playbooks via dynamic LLM routing added `+5%p` on Main and `0%p` on Holdout vs. Base (`p = 1.0`) at `2.63–2.87×` cost. Phase 0 `$0` auditing ([`phase0_audit.md`](./phase0_audit.md)) further established that `33/40` cases were pre-selected slices, `86.4%` (`89/103`) of missed pre-fix reviews still had empty slots (which does **not support** 3-slot-cap saturation as the primary failure cause), `65.0%` had no matching playbook rule, and `22.5%` lacked cross-file/external evidence.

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
| **`O` (Oracle-Rule)** *(Phase 1 only)* | Arm A + **single exact verbatim rule card extracted directly from `rules_agent_contracts.md`** (never rewritten to fit gold answers) | Exploratory diagnostic separating rule-selection noise from rule utilization |

### Mandatory Parity Constraints (`tests/test_review_v3_rules.mjs`)
- `R` and `G` MUST match on:
  - Language (`English`)
  - Rule count (`16` vs. `16`)
  - Schema per rule (`When` / `Verify` / `Do not flag` / `Evidence required` / `Abstain if`)
  - Total token/character length within **`±5%`** (verified: `R = 1,182` words / `8,683` chars / `~2,171` tok vs. `G = 1,171` words / `8,316` chars / `~2,079` tok; word diff `0.93%`, char diff `4.23%`)
  - Zero PR numbers, GitHub URLs, or repo names inside runtime rule prompts (citations stored out-of-band in [`rules_provenance.json`](./rules_provenance.json))
  - Identical output format (evidence-backed contract violation + failure sequence + minimal regression test idea + explicit `abstain` permission when evidence is insufficient).

---

## 3. Phased Execution Plan & Budget Caps

### Phase 0 — `$0` Pre-Audit (COMPLETE)
- Audited all 40 Experiment 2 cases in [`phase0_audit.json`](./phase0_audit.json) and [`phase0_audit.md`](./phase0_audit.md).
- Corrected Experiment 2 reporting in `docs/case-studies/02-review-evaluation.md` and `README*.md`.
- Drafted `R` (`16` rules), `G` (`16` rules), and `rules_provenance.json`, locked via parity tests.

### Phase 1 — Track A Exploratory Diagnostic (`Cap <= $2.00`)
- **Role — Exploratory Diagnostic ONLY (No Automatic Product Stop Gate):**
  - Track A cases were already inspected during Experiment 2 post-mortem; results are **NEVER** reported as independent generalization performance AND **NEVER** used to automatically abort/sunset the product direction (an `N = 2` Exact sample has negligible statistical power).
  - Purpose is strictly diagnostic: verify output schema & `abstain` behavior across `A / G / R / O`, compare rule utilization vs. 1-hop context effects qualitatively, and catch any prompt/formatting bugs before locking Phase 2.
  - **All product adoption / sunset decisions are deferred to Phase 2 Track B.**
- **Arms (`4`):** `A` (Base), `G` (Generic Control), `R` (Fixed-Prefix 16 Rules), and `O` (Verbatim Oracle Rule extracted programmatically from `rules_agent_contracts.md` — **strictly zero rewriting**).
- **Stratified Design & Pre-Run Rule Sufficiency Check:**
  - **Stratum 1 — `Exact + Local` (`2` cases, original slice):** Analyzed **separately** from `Partial`.
  - **Stratum 2 — `Partial + Local` (`3` cases, original slice):** Analyzed **separately** from `Exact`, with pre-run rule sufficiency explicitly documented below.
  - **Stratum 3 — `Same-File 1-Hop Cross-Slice` (`4` cases, PAIRED `original_slice` vs. `augmented_1hop`):** Every case runs **BOTH** before (`original_slice`) AND after (`augmented_1hop`) 1-hop context augmentation, with **all 4 arms (`A, G, R, O`) receiving the EXACT SAME code snapshot at each context level** so context effects (`original → 1hop`) and rule effects (`A vs G vs R vs O`) are cleanly separated without confounding.
  - **Out-of-Cache Cross-File Exclusions (`3` cases):** `main-08`, `main-20`, `holdout-06` require separate repository files absent from `.cache/` and are explicitly excluded from Phase 1 rather than mixing partial/unverified context.

#### Pre-Run Rule Sufficiency & Stratum Table (`9` Diagnostic Cases · `52` Calls)

| Stratum | Case ID | Playbook Coverage | Verbatim Oracle Rule (`O`) | Pre-Run Sufficiency Check (Does verbatim `AC-xx` specify the defect mechanism?) | Prior Exp 2 (`A / C`) | Phase 1 Contexts (`× 4 Arms`) |
|---|---|---|---|---|---|---|
| **1. Exact + Local** | `main-04` | `exact` | `AC-07` | **Sufficient:** `AC-07` explicitly checks unshielded `await` on shared `Future` (`asyncio.shield`). | `X / X` | `original_slice` (`4` calls) |
| **1. Exact + Local** | `main-07` | `exact` | `AC-04` | **Sufficient:** `AC-04` explicitly checks `tool_call_results` pairing by `call_id` vs. positional order. | `X / O` | `original_slice` (`4` calls) |
| **2. Partial + Local** | `main-02` | `partial` | `AC-16` | **Sufficient in `R` (Track A adapted):** `AC-16` explicitly requires pre-body iteration increment/check *(already caught by Base in Exp 2)*. | `O / O` | `original_slice` (`4` calls) |
| **2. Partial + Local** | `main-18` | `partial` | `AC-03` | **Sufficient in `R` (Track A adapted):** `AC-03` explicitly requires handling both EOF and closed-resource exceptions on concurrent disconnect. | `X / X` | `original_slice` (`4` calls) |
| **2. Partial + Local** | `holdout-09` | `partial` | `AC-08` | **Sufficient in `R` (Track A adapted, `domain=general`):** `AC-08` explicitly flags bare `except CancelledError` swallowing outer cancellation. | `X / X` | `original_slice` (`4` calls) |
| **3. Cross-Slice 1-Hop (Paired)** | `main-14` | `partial` | `AC-02` | **Sufficient with 1-hop:** `_map_stop` (`L189–285`) exposes `JSON_OBJECT.validate_json` consumer of `_map_arguments`. | `X / X` | `original_slice` + `augmented_1hop` (`8` calls) |
| **3. Cross-Slice 1-Hop (Paired)** | `main-19` | `exact` | `AC-13` | **Sufficient with 1-hop:** `L2630–2685, 4020–4050, 4090–4115` expose `activeBuiltinToolNames !== undefined` allow-all semantics. | `X / X` | `original_slice` + `augmented_1hop` (`8` calls) |
| **3. Cross-Slice 1-Hop (Paired)** | `holdout-16` | `partial` | `AC-15` | **Sufficient with 1-hop:** `L260–295, 3360–3395` expose `_maybe_finalize_from_tool_results` caller and `get_agent_tool_resume_state` sibling contract. | `X / X` | `original_slice` + `augmented_1hop` (`8` calls) |
| **3. Cross-Slice 1-Hop (Paired)** | `holdout-20` | `exact` | `AC-14` | **Sufficient with 1-hop:** `L209–245, 776–825` expose `get_supported_event_hooks` (`logging_only`) and sibling `async_pre_call_hook`. | `X / X` | `original_slice` + `augmented_1hop` (`8` calls) |

- **Lock Point:** After Phase 1 diagnostic review (and any prompt/schema adjustment), commit and freeze `rules_agent_contracts.md`, `rules_generic_control.md`, `review_prompt`, `selection_criteria`, `context_builder`, `scoring_rubric`, and `model_config` BEFORE curating or running Track B!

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

## 4. Pre-Registered Product Stop / Go Decision Table (Evaluated at Phase 2 Track B)

*(Product investment gates — evaluated strictly on independent Phase 2 Track B data, NOT on Phase 1 Track A diagnostics; distinct from statistical significance thresholds on `N = 20`)*

| Observed Outcome (Phase 2 Track B) | Product Decision |
|---|---|
| `R` beats `A`, but `R ≈ G` (no net gain over Generic Checklist) | **Do not claim** 34-repo knowledge advantage in Review mode; simplify to lightweight checklist or focus 34-repo brand on Design mode |
| `R` beats `G` by **net `>= +3` detections** on Track B (`20` PRs) without warning-fatigue explosion on Normal PRs | **Go:** Ship explicit `/agent-review` v3 Skill and plan larger independent evaluation |
| Detection improves, but Normal-PR ungrounded warnings spike | **Keep opt-in only** (explicit `/agent-review`, never auto-hook); tighten `Do not flag` / `Abstain if` |
| Cold cost exceeds acceptable budget threshold | Trim rule count further or evaluate `$0` local signal filter only after `R > G` is proven |
| Only Phase 3 test generation delivers clear utility | **Pivot** `/agent-review` into an agent regression-test designer |
| No incremental value on Track B (`R <= G` and `R <= A`) | **Sunset** Review-mode investment and keep 19 playbooks focused on Design / Explain / Pre-Implementation Contract Check |
