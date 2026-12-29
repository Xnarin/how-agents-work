# Multi-Turn Agent Skill Real-Use PoC Protocol (`multiturn_poc`, v2 Pre-API Hardening)

> **Lock & Revision Transparency:**  
> - **v1 Initial Pre-Lock (`f728aef`, `2026-12-29T08:09:44Z`, preserved verbatim in `skill_lock_v1_f728aef.json`):** Locked `A`/`G`/`S` prompts, `skill_provenance.json`, `tools_schema.mjs`, `protocol.md`, and `scoring_rules.mjs` **before** searching or selecting any OSS repository/PR.  
> - **v2 Pre-API Scoring & Protocol Hardening (`skill_lock.json`, prior to ANY live API calls):** Independent pre-API review caught 3 scoring/protocol defects (partial-suite regression checks, file-level Red→Green false positives & file-level Valid Regression Test exit codes, and per-run vs. global budget / `PROCEDURAL_ONLY_SIGNAL` / `M1` cost-gate inconsistencies). **ONLY `scoring_rules.mjs` and `protocol.md` were updated and relocked**; `skill_base.md`, `skill_generic_tdd.md`, `skill_agent_domain.md`, `skill_provenance.json`, `tools_schema.mjs`, and all 4 selected OSS tasks/hidden tests remain **byte-identical** to prior locks.  
> - **Separation from Phase 4A:** Phase 4A's **`NO_GO_PILOT_STOP`** verdict and [Case Study #4](../../docs/case-studies/04-build-time-guard-pilot.md) remain permanently unchanged.

---

## 1. Research Question

> **Does a procedural Agent Domain Skill (`S`) improve defect-fixing success rate (`Task PASS`), valid regression test authoring (`Valid Regression Test`), and test-driven self-repair in a realistic multi-turn Python development loop compared to both Agentic Base (`A`) and a procedure-/length-matched Generic TDD Control (`G`)?**

**Scope Boundary (Mandatory):** This is an **exploratory 4-task PoC** designed to observe concrete added value and failure/success trajectories in realistic multi-turn workflows—NOT to prove general or statistically significant superiority across software engineering tasks.

---

## 2. Experimental Setup & Strict Parity

- **Runtime & Isolation:** Python 3.12 + `pytest` inside offline Docker containers (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=64 --memory=512m`, `/work:ro` read-only workspace + dedicated writable `/report` outcome mount + `tmpfs /tmp`, `PYTHONDONTWRITEBYTECODE=1`, `pytest -p no:cacheprovider`). Dependencies are pinned and pre-installed during image build before any live run.
- **Model & Sampling:** `claude-sonnet-4-6`, `backend: 'api'` pinned (CLI bypass forbidden), `temperature: 0`, `max_tokens: 2560` per turn.
- **Identical Tool Surface (6 Tools — No Raw `bash`):** `list_files`, `read_file` (max 300 lines), `search_code` (max 50 hits), `edit_file`, `write_file` (max 64 KB), `run_tests` (max `6` invocations, `8 KB` clamped stdout/stderr returned to agent; Docker container timeout `90s` on Windows bind-mount host to avoid I/O flakes while scoring runs full regression suites with `180s` container timeout).
- **Identical Resource Caps:** Max **`12` turns**, max **`6` `run_tests` invocations**, **`$0.40` per-run hard cap**, **`$6.00` global PoC hard cap** (SQLite `SqliteBudgetGuard` atomic pre-turn reservation across full serialized `system + tools + messages`).
- **3-Arm Comparison:**
  - **`A` (Agentic Base):** Neutral coding-agent prompt; freely allowed to explore, write/edit tests, run pytest, and iterate.
  - **`G` (Generic TDD):** Identical 4-step verification workflow (`Inspect → Derive Failure Scenarios → Red Test First → Minimal Fix & Green Re-Verify`) and matched length (`wordDiff = 0.56%`, `byteDiff = 2.58%`) containing only domain-neutral Python engineering practices (`0` leaked domain terms).
  - **`S` (Agent Domain Skill):** Identical 4-step verification workflow and matched length, differentiated solely by runtime/agent contract failure modes distilled from the 19 repository playbooks (`skill_provenance.json`).

---

## 3. Pre-Lock Ordering, OSS Task Selection & Regression Scope Disclosure

### 3-1. Lock Sequence
1. **Stage 1 Pre-Lock (`skill_lock_v1_f728aef.json` → `skill_lock.json` v2):** `A`/`G`/`S` prompts, provenance, and `tools_schema.mjs` were locked in `f728aef` before any OSS candidate search; v2 relocked only `scoring_rules.mjs` and `protocol.md` before any live API call.
2. **Stage 2 Bundle Lock (`poc_bundle_lock.json`):** Locks task manifest, candidate log, hidden tests, Dockerfiles, harness code, and `.cache/` `T0`/`T1` directory tree SHA-256 digests before any live API call.

### 3-2. Exclusion Blacklist & Full Regression Scope (With Explicit Limits)
- **Blacklist (verified programmatically):** Excludes all **34 repositories** in `config/repos.json` and all **250 PRs** logged in `evals/review/manifest.jsonl` and `evals/review_v3/track_b_manifest.jsonl`. Every inspected candidate is logged in `candidates_log.jsonl`.
- **Anti-Leakage Isolation:** `.git/` is stripped via `git -c core.autocrlf=false checkout-index`; PR/issue numbers, commit SHAs, and solution file paths are excluded from `issuePrompt`; `T1` patches and hidden tests are never mounted into agent workspaces.
- **Post-Run Existing Regression Test Scope & Known Limits (Explicitly Disclosed):**
  - While the agent's interactive `run_tests` defaults to a fast task-local target (and the agent remains free to run `target: "tests"`), **independent post-run `Task PASS` scoring ALWAYS runs the full executable regression suite** for each repo:
    - **`M1` (`pytransitions/transitions#712`):** `pytest tests --ignore=tests/test_codestyle.py` (**1,422 passed**, 1,779 upstream `@skipIf` optional-graphviz skips). *Limit:* PEP-8/mypy linter file `tests/test_codestyle.py` is excluded so formatting style does not masquerade as a functional regression, and optional C-library `pygraphviz` diagram tests are skipped upstream.
    - **`M2` (`tkem/cachetools#489`):** `pytest tests` (**497 passed**, 0 excluded, 0 skipped — **100% full repo suite**).
    - **`M3` (`pypa/packaging#1638`):** `pytest tests --ignore=tests/property --ignore=tests/test_version.py` (**12,728 passed** across 17 of 18 unit test files, including all 2,113 `test_specifiers`, 5,424 `test_requirements`, 2,509 `test_markers`, 1,617 `test_ranges` tests; 3 Python 3.13 skips). *Limit:* `tests/property` (Hypothesis fuzzing requiring writable `.hypothesis` DB) and `tests/test_version.py` (`51,524` Cartesian-product tests taking >15 min in offline bind-mount Docker) are excluded; therefore regressions isolated solely inside `packaging/version.py` are outside automated detection scope.
    - **`M4` (`Kludex/starlette#3783`):** `pytest tests` (**1,422 passed**, 2 upstream `xfailed`, 0 excluded — **100% full repo suite**).

---

## 4. Execution-Based Evaluation Metrics (Structured Node-ID Grading, LLM Judge = 0)

All primary metrics are aggregated at the **task level (`N = 4`)**, never inflated by sub-assertion counts. Every `pytest` execution inside Docker runs with an injected `OutcomeCollector` plugin writing exact per-nodeid outcomes (`setup`, `call`, `teardown`, `wasxfail`, `callErrorType`, `collectionErrors`, `collectedNodeIds`) to `/report/outcomes.json` outside `/work:ro`:

1. **`Task PASS`:** Clean `T0` + agent `src_patch` ONLY (any edits to existing tests discarded) → full regression suite **PASS** (`0` failed/errored nodes, `0` collection errors) **AND** independent hidden tests **PASS** (`0` failed/errored nodes).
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
5. **Diagnostics:** SQLite actual cost (USD), turns used, `run_tests` calls, resource-limit-reached count, changed files/lines (`src.patch`, `test.patch`), existing test regressions, wall-clock latency, stop reason, and full trace/patch archives.

---

## 5. Pre-Registered Decision Gate (`scoring_rules.mjs` v2)

- **Run Completion vs. `INCONCLUSIVE` Policy (Explicitly Disambiguated):**
  - **Per-run resource boundary (`PER_RUN_BUDGET_CAP_REACHED` at `$0.40` or `MAX_TURNS_REACHED` at `12` turns):** Because every arm receives the exact equal per-run envelope (`$0.40`, `12` turns, `6` test runs), hitting the per-run cap terminates the loop cleanly (`status: 'COMPLETED_RESOURCE_LIMIT'`) and scores the resulting workspace normally (reported transparently in `resourceLimitReachedCount`; never hides per-run cost inefficiency behind `INCONCLUSIVE`).
  - **Experiment-level abort (`FAILED_INFRA` or `ABORTED_GLOBAL_BUDGET` at `$6.00`):** Any infrastructure failure (Docker daemon error, unrecovered API/network error) or global `$6.00` cap preventing all `12` primary runs from receiving their fair per-run envelope marks the run incomplete and yields **`INCONCLUSIVE`**.
- **Common Mandatory Gates for `S`:** `0` existing-test regressions across all 4 tasks, `M4` (`General Control`) **PASS**, and unrounded `BigInt` nanodollar cost **`rawCostS <= 2 * rawCostA`**.
- **`IMPLEMENTATION_SIGNAL`:** Common gates pass **AND** `S.taskPass >= A.taskPass + 1` **AND** `S.taskPass >= G.taskPass + 1` **AND** `S` passes every task passed by `A` and every task passed by `G`.
- **`TEST_QUALITY_SIGNAL`:** Common gates pass **AND** `S.taskPass >= max(A.taskPass, G.taskPass)` **AND** `S.validRegressionTasks >= A.validRegressionTasks + 2` **AND** `S.validRegressionTasks >= G.validRegressionTasks + 2` **AND** `S.verifiedRedGreenTasks >= 1`.
- **`IMPLEMENTATION_AND_TEST_SIGNAL`:** Both signals satisfied simultaneously.
- **`PROCEDURAL_ONLY_SIGNAL`:** Neither `S`-specific signal is met, yet both `G` and `S` improve over `A` (meeting safety/M4/cost bounds) **AND** `S` explicitly does NOT beat `G` on that improved dimension (`S.taskPass <= G.taskPass` for implementation improvement, or `S.validRegressionTasks <= G.validRegressionTasks` for test-quality improvement).
- **`NULL_OR_NO_VALUE`:** All `12` primary runs complete cleanly without triggering any signal above → terminate without task replacement, prompt tuning, or selective reruns.

---

## 6. Budget, Triggerable `M1` Cost Gate & Repeatability Protocol

- **Run Plan:** `12` primary runs (`4` tasks × `3` arms) + `3` pre-designated independent repeatability reruns on **`M1` × `3` arms** = **max `15` runs** (the `3` `M1` reruns are NEVER added to primary decision counts).
- **Hard Caps:** **`$0.40` / run** and **`$6.00` global PoC cap** enforced atomically by `SqliteBudgetGuard` in `data/budget_multiturn_poc.sqlite` with duplicate-run prevention (`MultiturnRunLedger`).
- **Triggerable `M1` 3-Arm Cost & Feasibility Gate (v2 Fix):**
  - Run `M1` across `A`, `G`, `S` (`3` runs) first.
  - Because `3 × $0.40 × 5 = $6.00` could never exceed `$6.00` without a buffer, the gate enforces **two genuinely triggerable stop conditions** before proceeding to `M2–M4`:
    1. **25% Safety-Buffer Overrun:** `projected15WithBufferUsd = ceil4(m1TotalUsd * 5 * 1.25) > globalCapUsd` (triggers whenever `m1TotalUsd > $0.96`, i.e., mean `> $0.32/run`, leaving insufficient margin for heavier tasks or retries).
    2. **Per-Run Cap Saturation:** `m1PerRunCapHits >= 2` (triggers if 2 or more of the 3 `M1` arms exhaust `$0.40/run` before finishing, indicating the per-run cap is too tight to evaluate cleanly).
  - Raw `projected15RawUsd = m1TotalUsd * 5` is also recorded as a diagnostic.
- **Anti-Cherry-Picking Rule:** Once any live API call runs, swapping tasks, editing `A`/`G`/`S`, or selectively re-running failed cells is strictly prohibited. All successful and failed runs are published verbatim.

---

## 7. Native IDE/CLI Agent Environments vs. API-Based PoC Differences

| Dimension | Native Claude Code / Cursor / Codex CLI | This Controlled API PoC |
|---|---|---|
| **Skill Activation** | Automatic frontmatter/description routing (`npx skills add`) with possible routing misses or partial loads | Deterministic fixed system-prompt injection (`100%` activation parity across `G` and `S`) |
| **Tooling & Environment** | Full shell (`bash`), git, LSP diagnostics, linters, web search, subagents | Fixed 6 workspace tools, no `bash`, `.git` stripped, offline `--network=none` Docker pytest only |
| **Horizon & Context** | Long multi-file sessions with automatic context compaction and user mid-run guidance | Hard cap of `12` turns, `6` test runs, `$0.40`/run, no human intervention |
| **Measurement Value** | Higher ecological validity, lower causal control (routing & harness noise) | High experimental control & reproducibility; tests skill content + TDD workflow under isolated multi-turn parity |
