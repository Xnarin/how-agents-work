# Multi-Turn Agent Skill Real-Use PoC Protocol (`multiturn_poc`, v3 / PoC v2 Resource Calibration)

> **Lock, Archive & Revision Transparency:**  
> - **v1 Initial Pre-Lock (`f728aef`, `2026-12-29T08:09:44Z`, preserved verbatim in `skill_lock_v1_f728aef.json`):** Locked `A`/`G`/`S` prompts, `skill_provenance.json`, `tools_schema.mjs`, `protocol.md`, and `scoring_rules.mjs` **before** searching or selecting any OSS repository/PR.  
> - **v2 Pre-API Scoring & Protocol Hardening (`6293e6d`, preserved verbatim in `skill_lock_v2_6293e6d.json` and `poc_bundle_lock_v1_6293e6d.json`):** Fixed 3 pre-API scoring/protocol flaws (`scoring_rules.mjs` + `protocol.md` only) before any live API calls.  
> - **PoC v1 Live Execution (`poc_v1`, `6293e6d`, permanently archived in `poc_v1_inconclusive_summary.json`, `runs/poc_v1/`, and `data/budget_multiturn_poc.sqlite`):** Executed 3 runs on `M1` (`28/28 SETTLED`, total actual spend **`$0.463210`**) and halted cleanly at the pre-registered `M1` cost/feasibility gate (`INCONCLUSIVE`, `M1_COST_CALIBRATION_ABORT: m1PerRunCapHits 3 > max allowed 1`). Actual spend was only `$0.148–$0.162/arm`, but full-history worst-case pre-turn reservations reached `$0.249–$0.254` against the `$0.40/run` cap before `G`/`S` could enter Steps 3–4. `poc_v1` is permanently preserved and never overwritten or retried under `poc_v1`.  
> - **v3 / PoC v2 Single Bounded Rerun Pre-Registration (`poc_v2`, locked prior to ANY `poc_v2` live API calls):** Adjusts **ONLY execution resources & arm-neutral tool output limits** (`$0.40 → $0.70/run`, `$6.00` global cap unchanged, worst-case reservation guard strictly unchanged, `maxTurns 12 → 16`, `maxTestRuns = 6`, `read_file` default `300 → 100` / max `150`, `search_code` max `25` hits / `160` chars / `4 KB`, `list_files` max `120` entries / `4 KB`, `run_tests` output `8 KB → 4 KB`) and adds per-turn budget/context/stop-reason telemetry. **`A`/`G`/`S` prompts (`f728aef`), `skill_provenance.json` (`f728aef`), `scoring_rules.mjs` (`6293e6d`), `manifest.json`, all 4 OSS tasks/hidden tests, and cached `T0`/`T1` snapshots remain 100% byte-identical.**  
> - **Single-Rerun Limit:** PoC v2 is strictly limited to **this one bounded rerun (`poc_v2`)**. Regardless of outcome (`IMPLEMENTATION_SIGNAL`, `TEST_QUALITY_SIGNAL`, `PROCEDURAL_ONLY_SIGNAL`, `NULL_OR_NO_VALUE`, or `INCONCLUSIVE`), no further retries, task replacements, or prompt tuning will be performed to chase a positive result.  
> - **`M1` Prior-Exposure Disclosure (Mandatory):** Because `M1` (`pytransitions/transitions#712`) had 9–10 aborted turns observed in `poc_v1` (and is already marked `contaminationRisk: "possible_pre_cutoff"` in `manifest.json`), **`M1` MUST NOT be claimed as a new unseen independent evaluation** in PoC v2 reporting. `M2` (`tkem/cachetools#489`), `M3` (`pypa/packaging#1638`), and `M4` (`Kludex/starlette#3783`) remain strictly unseen (`0` prior live API calls, all post-cutoff).  
> - **Separation from Phase 4A:** Phase 4A's **`NO_GO_PILOT_STOP`** verdict and [Case Study #4](../../docs/case-studies/04-build-time-guard-pilot.md) remain permanently unchanged.

---

## 1. Research Question

> **Does a procedural Agent Domain Skill (`S`) improve defect-fixing success rate (`Task PASS`), valid regression test authoring (`Valid Regression Test`), and test-driven self-repair in a realistic multi-turn Python development loop compared to both Agentic Base (`A`) and a procedure-/length-matched Generic TDD Control (`G`)?**

**Scope Boundary (Mandatory):** This is an **exploratory 4-task PoC** (`3` strictly unseen post-cutoff tasks `M2–M4` + `1` previously exposed calibration-exposed task `M1`) designed to observe concrete added value and failure/success trajectories in realistic multi-turn workflows—NOT to prove general or statistically significant superiority across software engineering tasks.

---

## 2. Experimental Setup & Strict Parity (PoC v2)

- **Runtime & Isolation:** Python 3.12 + `pytest` inside offline Docker containers (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=64 --memory=512m`, `/work:ro` read-only workspace + dedicated writable `/report` outcome mount + `tmpfs /tmp`, `PYTHONDONTWRITEBYTECODE=1`, `pytest -p no:cacheprovider`). Dependencies are pinned and pre-installed during image build before any live run.
- **Model & Sampling:** `claude-sonnet-4-6`, `backend: 'api'` pinned (CLI bypass forbidden), `temperature: 0`, `max_tokens: 2560` per turn.
- **Identical Tool Surface (6 Tools — No Raw `bash`, Identical Across `A`/`G`/`S`):**
  - `list_files`: max `120` entries, `4 KB` output cap (with total entry count footer when truncated).
  - `read_file`: **default `100` lines** when `end_line` is omitted, **max `150` lines** and `8 KB` per call (with remaining line count footer).
  - `search_code`: max `25` matching lines, `160` chars/line, `4 KB` output cap (with total match count footer when truncated).
  - `edit_file`: targeted substring replacement inside workspace.
  - `write_file`: max `64 KB`.
  - `run_tests`: max `6` invocations, `30s` per-invocation timeout (`90s` Docker bind-mount container timeout; `180s` for post-run full regression scoring), **`4 KB`** clamped stdout/stderr returned to agent.
- **Identical Resource Caps & Unweakened Budget Safety:**
  - Max **`16` turns**, max **`6` `run_tests` invocations**, **`$0.70` per-run hard cap**, **`$6.00` global PoC v2 hard cap** (`poc_v2:global`, separate from permanently preserved `poc_v1:global` `$0.463210`).
  - **Worst-Case Pre-Turn Reservation Guard Unchanged:** `estimateMultiTurnWorstCaseCostUsd()` in `harness/lib/agent_llm.mjs` is NOT weakened (`0.65 tok/byte` across full serialized `system + tools + messages`, `1.25×` full cache-write multiplier, plus full `max_tokens × output_price` reserved atomically via `SqliteBudgetGuard` before every API attempt).
  - **Per-Turn Telemetry:** Every turn (including any pre-call budget-blocked or infra-aborted turn) logs `reservedUsd`, `costUsd`, `cumulativeRunCostUsd`, `remainingRunBudgetUsd`, `cumulativeGlobalCostUsd`, `remainingGlobalBudgetUsd`, `contextPayloadBytes`, `estimatedWorstCaseInputTokens`, `actualTotalInputTokens`, `usage`, `stopReason`, and `runStopReason` into `result.json` and `trace.json`.
- **3-Arm Comparison (Byte-Identical to `f728aef`):**
  - **`A` (Agentic Base):** Neutral coding-agent prompt; freely allowed to explore, write/edit tests, run pytest, and iterate.
  - **`G` (Generic TDD):** Identical 4-step verification workflow (`Inspect → Derive Failure Scenarios → Red Test First → Minimal Fix & Green Re-Verify`) and matched length (`wordDiff = 0.56%`, `byteDiff = 2.58%`) containing only domain-neutral Python engineering practices (`0` leaked domain terms).
  - **`S` (Agent Domain Skill):** Identical 4-step verification workflow and matched length, differentiated solely by runtime/agent contract failure modes distilled from the 19 repository playbooks (`skill_provenance.json`).

---

## 3. Pre-Lock Ordering, OSS Task Selection & Regression Scope Disclosure

### 3-1. Lock Sequence
1. **Stage 1 Pre-Lock (`skill_lock_v1_f728aef.json`):** Locked `A`/`G`/`S` prompts, `skill_provenance.json`, `tools_schema.mjs`, `protocol.md`, and `scoring_rules.mjs` in `f728aef` before any OSS candidate search.
2. **Stage 2 v2 Lock (`skill_lock_v2_6293e6d.json` & `poc_bundle_lock_v1_6293e6d.json`):** Pre-API scoring/protocol hardening prior to `poc_v1`.
3. **Stage 3 PoC v2 Lock (`skill_lock.json` v3 & `poc_bundle_lock.json` v3):** Relocks ONLY `tools_schema.mjs`, `protocol.md`, and harness telemetry/resource handling while cryptographically enforcing byte-identity of `A`/`G`/`S` prompts & `skill_provenance.json` against `f728aef`, `scoring_rules.mjs` against `6293e6d`, and `manifest.json` / `candidates_log.jsonl` / `tasks/**` / cached `T0`/`T1` trees against `poc_bundle_lock_v1_6293e6d.json`.

### 3-2. Exclusion Blacklist & Full Regression Scope (With Explicit Limits)
- **Blacklist (verified programmatically):** Excludes all **34 repositories** in `config/repos.json` and all **250 PRs** logged in `evals/review/manifest.jsonl` and `evals/review_v3/track_b_manifest.jsonl`. Every inspected candidate is logged in `candidates_log.jsonl`.
- **Anti-Leakage Isolation:** `.git/` is stripped via `git -c core.autocrlf=false checkout-index`; PR/issue numbers, commit SHAs, and solution file paths are excluded from `issuePrompt`; `T1` patches and hidden tests are never mounted into agent workspaces.
- **Post-Run Existing Regression Test Scope & Known Limits (Explicitly Disclosed):**
  - While the agent's interactive `run_tests` defaults to a fast task-local target (and the agent remains free to run `target: "tests"`), **independent post-run `Task PASS` scoring ALWAYS runs the full executable regression suite** for each repo:
    - **`M1` (`pytransitions/transitions#712`, previously exposed in `poc_v1`):** `pytest tests --ignore=tests/test_codestyle.py` (**1,422 passed**, 1,779 upstream `@skipIf` optional-graphviz skips). *Limit:* PEP-8/mypy linter file `tests/test_codestyle.py` is excluded so formatting style does not masquerade as a functional regression, and optional C-library `pygraphviz` diagram tests are skipped upstream.
    - **`M2` (`tkem/cachetools#489`, unseen post-cutoff):** `pytest tests` (**497 passed**, 0 excluded, 0 skipped — **100% full repo suite**).
    - **`M3` (`pypa/packaging#1638`, unseen post-cutoff):** `pytest tests --ignore=tests/property --ignore=tests/test_version.py` (**12,728 passed** across 17 of 18 unit test files, including all 2,113 `test_specifiers`, 5,424 `test_requirements`, 2,509 `test_markers`, 1,617 `test_ranges` tests; 3 Python 3.13 skips). *Limit:* `tests/property` (Hypothesis fuzzing requiring writable `.hypothesis` DB) and `tests/test_version.py` (`51,524` Cartesian-product tests taking >15 min in offline bind-mount Docker) are excluded; therefore regressions isolated solely inside `packaging/version.py` are outside automated detection scope.
    - **`M4` (`Kludex/starlette#3783`, unseen post-cutoff):** `pytest tests` (**1,422 passed**, 2 upstream `xfailed`, 0 excluded — **100% full repo suite**).

---

## 4. Execution-Based Evaluation Metrics (Structured Node-ID Grading, LLM Judge = 0)

All primary metrics are aggregated at the **task level (`N = 4`)**, never inflated by sub-assertion counts. Every `pytest` execution inside Docker runs with an injected `OutcomeCollector` plugin writing exact per-nodeid outcomes (`setup`, `call`, `teardown`, `wasxfail`, `callErrorType`, `collectionErrors`, `collectedNodeIds`) to `/report/outcomes.json` outside `/work:ro`:

1. **`Task PASS`:** Clean `T0` + agent `src_patch` ONLY (any edits to existing tests discarded) → full regression suite **PASS** (`0` failed/errored nodes, `0` collection errors, matching calibrated baseline) **AND** independent hidden tests **PASS** (`0` failed/errored nodes, every expected calibrated nodeid clean PASS).
2. **`Valid Regression Test` (Per-Test-Node Cross-Validation):**
   - Identify exact newly added test nodeids (for new test files: all collected nodeids; for modified existing test files: set difference `collectedNodeIds(agentModifiedFile) - collectedNodeIds(cleanT0File)`, eliminating `-k` substring collisions).
   - Run those test file(s) across 3 clean containers (`T0`, official `T1`, and `Agent` patched repo) and evaluate **each individual nodeid** separately.
   - A task earns `Valid Regression Test = true` iff **at least one individual new test nodeid** satisfies ALL of the following on that **exact same `nodeid`** with zero collection errors:
     - **`T0`:** `setup === 'passed'`, `call === 'failed'`, `teardown !== 'failed'`, `!wasxfail`, and `callErrorType` is NOT `SyntaxError`/`IndentationError`/`ImportError`/`ModuleNotFoundError` (excludes setup errors, skips, xfails, and broken test imports).
     - **`T1` (official upstream fix):** `setup === 'passed'`, `call === 'passed'`, `teardown !== 'failed'`, `!wasxfail`.
     - **`Agent` (`T0 + src_patch`):** `setup === 'passed'`, `call === 'passed'`, `teardown !== 'failed'`, `!wasxfail`.
3. **`Verified Red→Green` (Node-ID + Content-Hash Verified):**
   - Programmatically verified from tool trace using structured `outcomes` AND SHA-256 `testFileHashes` captured at each `run_tests` call:
     1. Agent writes/edits test file `F`.
     2. `run_tests` observes an authentic call failure (`setup='passed'`, `call='failed'`, no collection/syntax/import error) on a specific `nodeid` in `F`, recording `contentHash = sha256(F)`.
     3. Any subsequent edit/write to `F` before Green **invalidates** prior Red records on `F` (prevents weakening/deleting assertions to fake Green).
     4. Agent edits at least one non-test source file.
     5. A subsequent `run_tests` call observes a clean PASS on the **exact same `nodeid`** with **byte-identical `testFileHashes[F] === contentHash`** and zero collection errors.
4. **`Mid-Run Self-Repair`:** Source edit → subsequent `run_tests` fails → subsequent source edit → subsequent `run_tests` passes cleanly (`0` failed/errored nodes).
5. **Separate `M2–M4` Unseen-Task Aggregation:** Because `M1` was previously exposed in `poc_v1` (and marked `possible_pre_cutoff`), `poc_v2_summary.json` records an independent **`unseenM2ToM4`** breakdown aggregating ONLY `M2`, `M3`, and `M4` alongside the locked 4-task `gate` (without altering `scoring_rules.mjs`).
6. **Diagnostics:** Per-turn and run-level SQLite actual cost (USD), worst-case reserved USD, remaining run/global budget, context payload bytes, estimated worst-case & actual input tokens, turns used, `run_tests` calls, resource-limit-reached count, changed files/lines (`src.patch`, `test.patch`), existing test regressions, wall-clock latency, stop reason, and full trace/patch archives.

---

## 5. Pre-Registered Decision Gate (`scoring_rules.mjs`, Byte-Identical to `6293e6d`)

- **Run Completion vs. `INCONCLUSIVE` Policy (Explicitly Disambiguated):**
  - **Per-run resource boundary (`PER_RUN_BUDGET_CAP_REACHED` at `$0.70` or `MAX_TURNS_REACHED` at `16` turns):** Because every arm receives the exact equal per-run envelope (`$0.70`, `16` turns, `6` test runs), hitting the per-run cap terminates the loop cleanly (`status: 'COMPLETED_RESOURCE_LIMIT'`) and scores the resulting workspace normally (reported transparently in `resourceLimitReachedCount`; never hides per-run cost inefficiency behind `INCONCLUSIVE`).
  - **Experiment-level abort (`FAILED_INFRA` or `ABORTED_GLOBAL_BUDGET` at `$6.00`):** Any infrastructure failure (Docker daemon error, unrecovered API/network error, missing/corrupt pytest outcome report) or global `$6.00` cap preventing all `12` primary runs from receiving their fair per-run envelope halts follow-up calls immediately and yields **`INCONCLUSIVE`**.
- **Common Mandatory Gates for `S`:** `0` existing-test regressions across all 4 tasks, `M4` (`General Control`) **PASS**, and unrounded `BigInt` nanodollar cost **`rawCostS <= 2 * rawCostA`**.
- **`IMPLEMENTATION_SIGNAL`:** Common gates pass **AND** `S.taskPass >= A.taskPass + 1` **AND** `S.taskPass >= G.taskPass + 1` **AND** `S` passes every task passed by `A` and every task passed by `G`.
- **`TEST_QUALITY_SIGNAL`:** Common gates pass **AND** `S.taskPass >= max(A.taskPass, G.taskPass)` **AND** `S.validRegressionTasks >= A.validRegressionTasks + 2` **AND** `S.validRegressionTasks >= G.validRegressionTasks + 2` **AND** `S.verifiedRedGreenTasks >= 1`.
- **`IMPLEMENTATION_AND_TEST_SIGNAL`:** Both signals satisfied simultaneously.
- **`PROCEDURAL_ONLY_SIGNAL`:** Neither `S`-specific signal is met, yet both `G` and `S` improve over `A` (meeting safety/M4/cost bounds) **AND** `S` explicitly does NOT beat `G` on that improved dimension (`S.taskPass <= G.taskPass` for implementation improvement, or `S.validRegressionTasks <= G.validRegressionTasks` for test-quality improvement).
- **`NULL_OR_NO_VALUE`:** All `12` primary runs complete cleanly without triggering any signal above → terminate permanently without task replacement, prompt tuning, or selective reruns.

---

## 6. Budget, Log-Based 15-Run Feasibility Simulation & Triggerable `M1` Cost Gate

- **Run Plan:** `12` primary runs (`4` tasks × `3` arms) + `3` pre-designated independent repeatability reruns on **`M1` × `3` arms** = **max `15` runs** (the `3` `M1` reruns are NEVER added to primary decision counts).
- **Hard Caps:** **`$0.70` / run** and **`$6.00` global PoC v2 cap** enforced atomically by `SqliteBudgetGuard` in `data/budget_multiturn_poc.sqlite` (`poc_v2:global`) with duplicate-run prevention (`MultiturnRunLedger`). `poc_v1` (`$0.463210`) remains permanently preserved in the same ledger under `poc_v1:global` and is protected against overwrite.
- **`$0` Log-Based 15-Run Feasibility Simulation (Reproducible Estimate — NOT a Completion Guarantee):**
  - Reproducible code & explicit assumptions are archived in `harness/17c_simulate_poc_v2.mjs` and `evals/multiturn_poc/poc_v2_simulation.json`.
  - Direct replay of `poc_v1` `M1:S` actual tool calls through the live PoC v2 `createWorkspaceToolExecutor` on clean `M1/t0` (including truncation footers and byte clamps: `read_file` default `100L` / max `150L`, `search_code` max `25` hits / `160` chars / `4 KB`, `list_files` max `120` entries / `4 KB`, `run_tests` `4 KB`) reduces tool output bytes from **`71,048 B` to `39,887 B` (`43.86%` reduction)**.
  - Scenario estimates under the **unchanged** worst-case reservation guard (`$0.70/run`, `16` turns, `$6.00` global cap; **assumption-dependent estimates only, NOT guarantees of 15-run completion**):
    - **Realistic task mix (`6×M1_OptTools + 3×M2_Medium + 3×M3_Heavy + 3×M4_Light`):** estimated actual spend **`~$2.47`**, estimated final-turn global check **`~$2.69 <= $6.00`** (estimated `M1` `1.25×` gate: `~$3.26 <= $6.00`).
    - **Task mix + 2 full mid-run cache misses:** estimated actual spend **`~$2.68`**, estimated final-turn global check **`~$2.89 <= $6.00`**.
    - **Stress estimate — all 15 runs at unreduced `poc_v1` `M1` volume (`72 KB`, `15` turns):** estimated actual spend **`~$3.69`**, estimated final-turn global check **`~$3.99 <= $6.00`** (estimated `M1` `1.25×` gate: `~$4.62 <= $6.00`).
    - **Stress estimate — all 15 runs at heavy `M3` (`60 KB`, `16` turns):** estimated actual spend **`~$3.44`**, estimated final-turn global check **`~$3.71 <= $6.00`**.
    - **Non-Guarantee Boundary:** Actual agent behavior, retries, or cache misses may exceed these estimates, and `15 × $0.70 = $10.50 > $6.00`. Live spend is bounded strictly by the M1 `1.25×` buffer gate (`mean > $0.32/run` aborts after `M1`) and the atomic `$6.00` SQLite hard cap.
- **Triggerable `M1` 3-Arm Cost & Feasibility Gate (Unchanged):**
  - Run `M1` across `A`, `G`, `S` (`3` runs) first.
  - Enforces **three fail-closed stop conditions** before proceeding to `M2–M4`:
    1. **Zero Infrastructure/Global Aborts:** `m1FailedInfraArms.length === 0`.
    2. **25% Safety-Buffer Overrun:** `projected15WithBufferUsd = ceil4(m1TotalUsd * 5 * 1.25) <= globalCapUsd` (triggers whenever `m1TotalUsd > $0.96`, i.e., mean `> $0.32/run`, leaving `>= $1.20` margin for heavier tasks and final-turn worst-case reservation).
    3. **Per-Run Cap Saturation:** `m1PerRunCapHits <= 1` (aborts if `>= 2` of the 3 `M1` arms saturate `$0.70/run`).
- **Anti-Cherry-Picking Rule:** Once any `poc_v2` live API call runs, swapping tasks, editing `A`/`G`/`S`, or selectively re-running failed cells is strictly prohibited. All `poc_v1` and `poc_v2` results (successes, failures, and aborts) are published verbatim.

---

## 7. Native IDE/CLI Agent Environments vs. API-Based PoC Differences

| Dimension | Native Claude Code / Cursor / Codex CLI | This Controlled API PoC |
|---|---|---|
| **Skill Activation** | Automatic frontmatter/description routing (`npx skills add`) with possible routing misses or partial loads | Deterministic fixed system-prompt injection (`100%` activation parity across `G` and `S`) |
| **Tooling & Environment** | Full shell (`bash`), git, LSP diagnostics, linters, web search, subagents | Fixed 6 workspace tools, no `bash`, `.git` stripped, offline `--network=none` Docker pytest only |
| **Horizon & Context** | Long multi-file sessions with automatic context compaction and user mid-run guidance | Hard cap of `16` turns, `6` test runs, `$0.70`/run, `$6.00` global cap, no human intervention |
| **Measurement Value** | Higher ecological validity, lower causal control (routing & harness noise) | High experimental control & reproducibility; tests skill content + TDD workflow under isolated multi-turn parity |
