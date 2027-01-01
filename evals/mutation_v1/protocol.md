# Experiment 6 Protocol: Mutation Testing Agent Skill Evaluation (`mutation_v1`, Stage-1 Pre-Locked)

> **Pre-Lock Guarantee & Scope Boundary:**  
> - **Stage 1 Pre-Lock (`skill_lock_v1.json`):** The original lock preceded OSS search. The intermediate query amendment is preserved in `skill_lock_query_amendment.json`. The current `skill_lock.json` records re-registration after selection and before paid calls. Its `lockedAt` is the actual amendment time.
> - **Query scope:** M2 replaced "state machine", "rate limit", "circuit breaker", "token bucket", and ttlcache with ratelimit, limiter, breaker, statemachine, fifo, and lru. M4 removed uri. Both changes affect candidate pools. The initial query amendment described these as syntax fixes.
> - **Selection evidence:** Retrospective reconstruction from surviving records cannot establish contemporaneous search order, complete candidate coverage or absence of selection bias. Missing, unresolved or inconsistent evidence blocks the bundle and paid execution.
> - **M3 concentration:** All three S2a mutants exercise FLT-D6 in retrying. One removes jitter and two remove the lower bound on negative wait times. This concentration can favor tests targeting that behavior and limits inference about streaming and timeouts.
> - **Calibration scope:** Each module uses only the single existing pytest file named in the manifest. Survival applies to that file and its recorded node IDs. Repository-wide regression coverage is outside this experiment.
> - **Separation from Case Studies #1–#5:** Phase 4A (`NO_GO_PILOT_STOP`), PoC v1 (`INCONCLUSIVE`), and PoC v2 (`NULL_OR_NO_VALUE`) remain permanently unchanged and separate from this experiment.  
> - **Synthetic-Mutant Non-Generalization Notice (Mandatory):** Mutation Score measures detection rate on pre-defined synthetic AST & semantic mutants across 5 isolated Python OSS modules. It **MUST NOT be generalized as a real-world production bug detection rate** or universal Skill superiority.

---

## 1. Research Question & Single-Shot Rule

> **Does providing a playbook-grounded Agent Domain Skill (`S`) enable a coding agent inspecting clean, working Python OSS modules to author regression tests that detect more valid surviving mutants than both Agentic Base (`A`) and a procedure-/length-matched Generic Test-Design Control (`G`)?**

- **Single Bounded Run (`mutation_v1`):** Strictly limited to **1 live execution** under pre-registered rules. Once any paid API call runs, swapping modules/mutants, retuning prompts, or selectively re-running failed cells is strictly prohibited.
- **Prior-Use Disclosure:** All 5 selected modules exclude the 34 analyzed repos (`config/repos.json`), 250 review PRs (`evals/review*`), and 4 multi-turn PoC repos (`pytransitions/transitions`, `tkem/cachetools`, `pypa/packaging`, `Kludex/starlette`). Exclusion from prior experiments does **not** prove exclusion from frontier model training corpora.

---

## 2. Bias-Controlled Module & Mutant Selection (`mutant_generation_spec.json`)

### 2-1. Deterministic OSS Module Collection Order & Eligibility
- Each of the 5 slots (`M1`, `M2`, `M3` runtime domains; `M4` out-of-skill domain; `M5` general control) uses the registered GitHub query (M2 and M4 amended after search) sorted by `stars:desc` (`language:python stars:>500 archived:false`, max `15` candidates inspected sequentially in exact rank order with zero skipping ahead).
- The surviving candidate records are stored in `evals/mutation_v1/candidates_log.jsonl`.
- **Eligibility:** License in `{MIT, BSD-2-Clause, BSD-3-Clause, Apache-2.0, ISC}`, non-blacklisted repo, clean offline Python 3.12 Docker execution of the paired test file (`<= 60s`), target module **`150–500` LOC**, paired existing test file **`<= 600` LOC**. Eligible modules within a repo are sorted lexicographically by relative path; the first module meeting the mutant floor (`>= 6` valid mutants) is selected.

The retrospective mutant_selection_log.jsonl records manifest selections and unknown historical decisions with replay evidence. It cannot recover original rejection codes. See selection_audit.md.

### 2-2. Two-Stratum Hybrid Mutants, Fixed Seeds, Deduplication & Skill Isolation
- **Mutant Counts (Exact Arithmetic Consistency):**
  - **Target:** `40` valid mutants (`8`/module: `4` Stratum 1 + `4` Stratum 2 → `20` Stratum 1 + `9` Stratum 2a [`M1–M3` × `3`] + `11` Stratum 2b [`M1–M3` × `1` + `M4` × `4` + `M5` × `4`]).
  - **Minimum Floor (`15 + 6 + 9 = 30` exact match):** Per module **`>= 6`** (`Stratum 1 >= 3` + `Stratum 2 >= 3`; `M1–M3`: `2a >= 2`, `2b >= 1`; `M4–M5`: `2b >= 3`); total across 5 modules **`>= 30`** (`Stratum 1 >= 15`, `Stratum 2a >= 6`, `Stratum 2b >= 9`); max `10`/module.
- **Selected set:** 38 mutants. Stratum 1 contributes 20/38 and Stratum 2 contributes 18/38 (9 each in 2a and 2b). The 50% allocation was the target.
- **Stratum 1:** Mechanical AST enumeration uses OP-01..OP-07, excluding docstrings, annotations, __repr__/__str__ and logging. The original procedure filtered survivors before sorting and shuffling. The reconstructed procedure shuffles all enumerated candidates first, then checks duplicates and survival against the registered test file in rank order. This can change which survivors are selected.
- **Stratum 2:** FLT-D1..D6 (2a) and FLT-G1..G6 (2b) sites are enumerated by harness/18b_generate_mutants.mjs without reading skills or playbooks. Each pool uses the fixed seed mutation_v1_seed_42:<slotId>:<stratum> with SHA-256. The audit replays ranks through the last selected candidate in each pool.
  - **Transparent Limitation Disclosure:** Because the same engineering workflow locked Stage 1 and subsequently calibrated Stratum 2 Witness tests, single-session author awareness cannot be ruled out; structural skill-file isolation, code-driven AST enumeration, fixed-seed reconstruction, 20/38 automated Stratum 1, and separate Stratum `1 / 2a / 2b` reporting mitigate and expose any bias.
- **Deduplication Rule:** Any candidate whose normalized unified diff matches an already-accepted mutant OR whose mutated line span overlaps an already-accepted mutant's AST statement in the same module is rejected as **`REJECT_DUPLICATE_MUTANT`**.
- **Original 8-Code Candidate Taxonomy:**
  - `ACCEPTED_VALID`: Passes `$0` Docker 3-gate calibration (`T_existing(clean)=PASS`, `T_existing(mutant)=PASS`, public-API `W(clean)=2/2 PASS` & `W(mutant)=2/2 authentic FAIL < 30s`).
  - `REJECT_UNEXECUTABLE`, `REJECT_KILLED_BY_EXISTING_TESTS`, `REJECT_TRIVIAL_NON_BEHAVIORAL`, `REJECT_DUPLICATE_MUTANT`, `REJECT_PROVEN_EQUIVALENT` *(formal equivalence proof required)*, `REJECT_WITNESS_UNRESOLVED` *(bounded Witness attempt failed without formal equivalence proof — never mislabeled as proven equivalent!)*, `REJECT_UNOBSERVABLE_PUBLIC_API`.

---

## 3. Fair 3-Arm Parity, Scoring Rules & Anti-Cheat Controls

### 3-1. Identical Resources & Test-Authoring Budget (`A` / `G` / `S`)
- **Model & Caps:** `claude-sonnet-4-6`, `temperature: 0`, `backend: api`, `max_tokens: 2560`, max **`12` turns**, max **`5` `run_tests` calls**, **`$0.55`/run** and **`$4.00` global** hard caps (unweakened `0.65 tok/byte × 1.25 + maxTokens` worst-case reservation via `SqliteBudgetGuard` in `data/budget_mutation_v1.sqlite`).
- **Tools:** Read-only on ALL production files and pre-existing tests; `write_file`/`edit_file` allowed **ONLY** on `tests/test_agent_suite.py`; `read_file` default `150L` / max `250L` (`12 KB`), `search_code` `30` hits (`4 KB`), `list_files` `120` entries (`4 KB`), `run_tests` `4 KB` clamped output.
- **Equal Test-Suite Budget:** `tests/test_agent_suite.py` `<= 12 KB` (`12,288 B`), `<= 15` test functions, `<= 25` collected pytest `nodeid`s (after `@pytest.mark.parametrize`), clean runtime `<= 15s`.
- **Static Anti-Cheat Blocker (`validateTestSuiteStaticIntegrity`):** Any test inspecting source text, file hashes, AST, bytecode, `__file__`, raw `.py` file opens, `inspect.getsource*`, `dis`, `linecache`, `hashlib`, `subprocess`, `hypothesis`, or `eval`/`exec`/`compile` is **automatically disqualified (`0.0`)**.

### 3-2. Fail-Closed Clean-Suite Validity & Kill Scoring (Identical Denominator, ZERO Post-Hoc Test Deletion)
1. **Identical Frozen Denominator (`|M_i|`):** All 3 arms are scored against the exact same locked valid mutant set `M_i` (`6 <= |M_i| <= 10`). Scoring-time infra errors trigger immediate `FAILED_INFRA → INCONCLUSIVE` rather than shrinking `|M_i|`.
2. **Strict Clean-Suite Validity (`2/2` Clean Runs — NO Post-Hoc Deletion of Failing Tests):**
   - `tests/test_agent_suite.py` runs twice consecutively on Clean `HEAD` in offline Docker.
   - Suite is valid iff `staticCheck.ok`, `1 <= collected <= 25`, `collectionErrors === 0`, identical collected sets across both runs, `durationMs <= 15s`, and **100% of collected nodes cleanly PASS (`0` fail/error/skip/xfail/flaky) on BOTH runs**.
   - If **even 1 test fails, errors, skips, flakes, or violates test budget/anti-cheat rules on Clean `HEAD`**, the **entire suite is INVALID and scores `0.0` (`0 / |M_i|`)**. Stripping failing tests post-hoc to boost Mutation Score is strictly prohibited.
3. **Strict Mutant Kill Verification (Timeout Excluded from Primary Score):**
   - Each mutant `m ∈ M_i` runs in its own isolated `--network=none --read-only` Docker container (`30s` timeout).
   - **Timeouts are EXCLUDED from Primary Mutation Score** (`killedPrimary = false`, recorded strictly as diagnostic `killedByTimeout = true`).
   - Clean vs. Mutant `collectedNodeIds` parity is checked: missing nodes, `collectionErrors`, `setup === 'failed'`, `skipped`, `wasxfail`, and non-target errors (`SyntaxError`/`IndentationError`/`ImportError`/`ModuleNotFoundError`/`FixtureLookupError`) **NEVER count as kills**.
   - **2/2 Deterministic Kill Confirmation:** Whenever run 1 observes an authentic `call`-body kill (`setup === 'passed' && call === 'failed'`), the mutant is re-run once more in a fresh container; `killedPrimary = true` requires an authentic `call`-body failure on the **exact same `nodeid ∈ expectedCleanNodeIds`** in **both runs** (blocks mutant-only flaky false kills!).

---

## 4. Aggregation Formulas, Cost Estimates, Go/No-Go Gate & Stop Conditions

### 4-1. Exact Aggregation Definitions
- **Primary Metric (`Mean Module Mutation Score`):**
  $$\text{Mean Module Mutation Score} = \frac{1}{5} \sum_{i=1}^{5} \frac{\text{KilledPrimary}_i}{|M_i|}$$
- **Domain-Specific Score (`Stratum 2a`, Separate Aggregation):** Macro-average across the **3 domain modules (`M1`, `M2`, `M3`)** using identical frozen denominators `|M_{i, 2a}| >= 2`:
  $$\text{Domain-Specific Score}_{2a} = \frac{1}{3} \sum_{i \in \{M1, M2, M3\}} \frac{\text{KilledPrimary}_{i, 2a}}{|M_{i, 2a}|}$$
- **General / Out-of-Skill Score (`Stratum 1 + Stratum 2b`, Separate Aggregation):** Macro-average across all `5` modules over `M_{i, general} = M_{i, 1} ∪ M_{i, 2b}` (with `Stratum 1` and `Stratum 2b` also reported separately, plus pooled raw ratios as diagnostics).

### 4-2. Cost Estimate (Non-Guarantee) & Hard Caps
- Based on `poc_v2` measured rates (`claude-sonnet-4-6`: `A $0.00965/t`, `G $0.01086/t`, `S $0.01116/t`), `15` primary + `3` repeatability runs (`18` runs total) are estimated at **`~$1.86–$2.88`** (estimate only, NOT a completion guarantee; `18 × $0.55 = $9.90 > $4.00`).
- **Per-run resource exhaustion (`$0.55` or `12` turns):** Terminates cleanly as **`COMPLETED_RESOURCE_LIMIT`** and scores `tests/test_agent_suite.py` normally under identical Clean-Suite Validity rules (NOT `INCONCLUSIVE`).
- **Experiment-level aborts:** `FAILED_INFRA` or `ABORTED_GLOBAL_BUDGET` (`$4.00`) during primary `15` runs halts immediately (`0` follow-up calls) → **`INCONCLUSIVE`**. If it occurs **only during Stage-3 `M1` repeatability** after all `15/15` primary runs completed cleanly, remaining repeatability calls halt immediately, `repeatabilityStatus = 'INCOMPLETE_INFRA_OR_BUDGET'` is recorded transparently, and the completed `15/15` primary gate decision is preserved.

### 4-3. Pre-Registered Go / No-Go Decision Gate (`scoring_rules.mjs`)
- **Common Mandatory Gates (`sCommonOk` for `S`, symmetric `gCommonOk` for `G`):**
  1. All `15/15` primary runs completed with `0` infra/global aborts and identical denominators across `A`/`G`/`S`.
  2. Clean-Suite Pass Rate **`>= 4/5` (`80%`)** **AND** **`>= A` Clean-Suite Pass Rate**.
  3. General Control `M5` non-degradation: **`Score(M5) >= A(M5) - 10%p`**.
  4. Unrounded `BigInt` nanodollar cost: **`2 * rawCost <= 3 * rawCostA` (`<= 1.5 × A`)**.
- **`DOMAIN_SKILL_SIGNAL` (Go):** `sCommonOk` **AND** `S >= A + 15%p` **AND** `S >= G + 10%p` **AND** `S >= A` on `>= 4/5` modules **AND** `S > G` on `>= 3/5` modules **AND** `Domain-Specific Score (Stratum 2a): S - G >= +15%p`.
- **`PROCEDURAL_ONLY_SIGNAL`:** `!DOMAIN_SKILL_SIGNAL` **AND** **`gCommonOk` AND `sCommonOk`** **AND** `G >= A + 15%p` **AND** `S >= A + 15%p` **AND** `S - G < +10%p`.
- **`NULL_OR_NO_VALUE` (No-Go):** Neither signal met → terminate permanently.

### 4-4. Fail-Closed Stop Conditions
1. **Pre-API Calibration (`$0`):** Any module `< 6` valid mutants (`Stratum 1 < 3` or `Stratum 2 < 3`), total `< 30` (`S1 < 15`, `S2a < 6`, `S2b < 9`), Witness failure, existing-test flake, or lock/blacklist/parity failure blocks live execution.
2. **Stage-1 `M1` 3-Arm Cost & Feasibility Gate (after `M1 × A/G/S`):** Halt immediately as `INCONCLUSIVE` if ANY holds:
   - `m1FailedInfraArms.length > 0`
   - `ceil4(m1TotalUsd * 6 * 1.20) > $4.00` (`m1TotalUsd > $0.555`, mean `> $0.185/run`)
   - `m1PerRunCapHits >= 2`
   - `m1TurnCapHits >= 2`
   - `m1InvalidCleanSuiteArms >= 2`
3. **Runtime Abort:** Any `FAILED_INFRA` (Docker error, missing/corrupt `/report/outcomes.json`, `ENOSPC`, unrecovered stream/API error) or `ABORTED_GLOBAL_BUDGET` halts all subsequent paid API calls immediately.
