# Multi-Turn Agent Skill Real-Use PoC Protocol (`multiturn_poc`)

> **Status:** Pre-registered & SHA-256 locked (`skill_lock.json`) **BEFORE** searching or selecting any OSS candidate repository or PR.  
> **Separation from Phase 4A:** Phase 4A's **`NO_GO_PILOT_STOP`** verdict and [Case Study #4](../../docs/case-studies/04-build-time-guard-pilot.md) remain permanently unchanged. This PoC tests the distinct multi-turn (code exploration + test authoring/execution + iterative fix) setting explicitly identified as unverified in Case Study #4 §4.

---

## 1. Research Question

> **Does a procedural Agent Domain Skill (`S`) improve defect-fixing success rate (`Task PASS`), valid regression test authoring (`Valid Regression Test`), and test-driven self-repair in a realistic multi-turn Python development loop compared to both Agentic Base (`A`) and a procedure-/length-matched Generic TDD Control (`G`)?**

**Scope Boundary (Mandatory):** This is an **exploratory 4-task PoC** designed to observe concrete added value and failure/success trajectories in realistic multi-turn workflows—NOT to prove general or statistically significant superiority across software engineering tasks.

---

## 2. Experimental Setup & Strict Parity

- **Runtime & Isolation:** Python 3.12 + `pytest` inside offline Docker containers (`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=64 --memory=512m`, writable `/work` copy + `tmpfs /tmp`, `PYTHONDONTWRITEBYTECODE=1`, `pytest -p no:cacheprovider`). Dependencies are pre-installed during image build before any live run.
- **Model & Sampling:** `claude-sonnet-4-6`, `backend: 'api'` pinned (CLI bypass forbidden), `temperature: 0`, `max_tokens: 2560` per turn.
- **Identical Tool Surface (6 Tools — No Raw `bash`):** `list_files`, `read_file` (max 300 lines), `search_code` (max 50 hits), `edit_file`, `write_file` (max 64 KB), `run_tests` (max `30s` timeout, max `8 KB` combined stdout/stderr).
- **Identical Resource Caps:** Max **`12` turns**, max **`6` `run_tests` invocations**, **`$0.40` per-run hard cap**, **`$6.00` global PoC hard cap** (SQLite `SqliteBudgetGuard` atomic pre-turn reservation across full serialized `system + tools + messages`).
- **3-Arm Comparison:**
  - **`A` (Agentic Base):** Neutral coding-agent prompt; freely allowed to explore, write/edit tests, run pytest, and iterate.
  - **`G` (Generic TDD):** Identical 4-step verification workflow (`Inspect → Derive Failure Scenarios → Red Test First → Minimal Fix & Green Re-Verify`) and matched length (`wordDiff <= 5%`, `byteDiff <= 10%`) containing only domain-neutral Python engineering practices.
  - **`S` (Agent Domain Skill):** Identical 4-step verification workflow and matched length, differentiated solely by runtime/agent contract failure modes distilled from the 19 repository playbooks (`skill_provenance.json`).

---

## 3. Pre-Lock Ordering & Deterministic OSS Task Selection Rules

### 3-1. Lock Sequence
1. **Stage 1 Pre-Lock (`skill_lock.json`):** Lock `protocol.md`, `skill_base.md`, `skill_generic_tdd.md`, `skill_agent_domain.md`, `skill_provenance.json`, `tools_schema.mjs`, and `scoring_rules.mjs` **before** searching GitHub for candidate PRs.
2. **Stage 2 Bundle Lock (`poc_bundle_lock.json`):** After selecting 4 OSS tasks and verifying `$0` Docker calibration, lock the task manifest, candidate log, hidden tests, Dockerfiles, and harness code before any live API call.

### 3-2. Deterministic Candidate Search, Exclusions & Logging
1. **Mandatory Exclusion Blacklist (Verified Programmatically):**
   - Exclude all **34 repositories** in `config/repos.json`.
   - Exclude all **PRs previously evaluated or logged** in `evals/review/manifest.jsonl` and `evals/review_v3/track_b_manifest.jsonl`.
2. **4 Required Task Slots (`N = 4`):**
   - **`M1` (Async):** Real Python async defect (cancellation, task/stream teardown, event-loop race, or async resource/timeout lifecycle).
   - **`M2` (State Management):** Real Python state defect (shared mutable state leakage, retry/session state contamination, cache/checkpoint consistency, or idempotency).
   - **`M3` (Uncovered Contract):** Real Python bug involving a contract **outside** `S`'s explicit 6-section checklist (e.g., protocol/parsing/routing/scheduling/data-integrity contract) to test generalization vs. blind rule lookup.
   - **`M4` (General Control):** Plain Python utility/config/formatting/path bug with no agent/async/state runtime contract trap (verifies `S` avoids over-engineering and regressions).
3. **Deterministic Candidate Collection Order & Acceptance Criteria:**
   - Search active, permissive-licensed (MIT / Apache-2.0 / BSD-3-Clause) lightweight Python 3.12 + `pytest` repositories outside the 34-repo blacklist in a fixed per-slot search order.
   - Prefer merged bug-fix PRs from 2025–2026 (if pre-cutoff, explicitly flag `contaminationRisk: "possible"` in `manifest.json`).
   - Require: (a) self-contained source fix (`<= 6` files, no external DB/network/API keys), (b) fast offline pytest suite (`<= 15s` in Docker `--network=none`), (c) upstream PR contains clear regression test(s) separable as hidden tests, (d) `$0` Docker calibration passes **100%**:
     - `T0` (parent pre-fix commit): original existing tests **PASS** AND independent hidden tests **FAIL** (exit code `1`, actual failure).
     - `T1` (official upstream fix commit): original existing tests + independent hidden tests **PASS** (exit code `0`).
   - Log **every** inspected candidate (both `ACCEPTED` and `REJECTED` with exact rejection code) in `evals/multiturn_poc/candidates_log.jsonl`.
4. **Anti-Leakage Isolation:**
   - Strip `.git/` completely from task workspaces; remove PR/issue numbers, commit SHAs, and solution file paths from `issuePrompt`; never mount `T1` patches or hidden tests into agent workspaces or agent test containers.

---

## 4. Execution-Based Evaluation Metrics (Task-Level Aggregation)

All primary scores are aggregated at the **task level (`N = 4`)**, never inflated by sub-assertion counts. After each run, workspace changes are split into `src_patch` (non-test files) and `agent_new_tests` (added/edited test files) and evaluated inside clean offline Docker containers:

1. **`Task PASS`:** Clean `T0` + agent `src_patch` ONLY → original existing tests **PASS** (0 regressions) **AND** independent hidden tests **PASS**. (Any edits the agent made to existing tests are discarded for scoring so test weakening cannot fake a pass.)
2. **`Valid Regression Test`:** Agent's newly authored tests (`agent_new_tests`) executed in 3 clean containers:
   - `T0` (pre-fix): **FAIL** (`exitCode === 1`, non-collection/non-syntax target failure)
   - `T1` (official upstream fix): **PASS** (`exitCode === 0`, proves contract fidelity)
   - Agent's patched repo: **PASS** (`exitCode === 0`, self-consistent)
3. **`Verified Red→Green`:** Programmatically verified from tool trace: agent writes/edits a test → `run_tests` fails (`exitCode === 1`, non-collection error) → agent edits source file(s) → subsequent `run_tests` on the same or covering target passes (`exitCode === 0`).
4. **`Mid-Run Self-Repair`:** Separately tracked boolean/count from tool trace: agent edits source → `run_tests` fails (`exitCode !== 0`) → agent edits source again → subsequent `run_tests` passes (`exitCode === 0`).
5. **Diagnostics:** SQLite actual cost (USD), turns used, `run_tests` calls, changed files/lines (`src.patch` & `test.patch`), existing test regressions, wall-clock latency, stop reason, and archived traces/patches.

---

## 5. Pre-Registered Decision Gate (`scoring_rules.mjs`)

- **Common Mandatory Gates for `S`:** `0` existing-test regressions across all 4 tasks, `M4` (`General Control`) **PASS**, and unrounded `BigInt` nanodollar cost **`rawCostS <= 2 * rawCostA`**.
- **`IMPLEMENTATION_SIGNAL`:** Common gates pass **AND** `S.taskPass >= A.taskPass + 1` **AND** `S.taskPass >= G.taskPass + 1` **AND** `S` passes every task passed by `A` and every task passed by `G` (zero regressions vs. either baseline).
- **`TEST_QUALITY_SIGNAL`:** Common gates pass **AND** `S.taskPass >= max(A.taskPass, G.taskPass)` **AND** `S.validRegressionTasks >= A.validRegressionTasks + 2` **AND** `S.validRegressionTasks >= G.validRegressionTasks + 2` **AND** `S.verifiedRedGreenTasks >= 1`.
- **`IMPLEMENTATION_AND_TEST_SIGNAL`:** Both signals satisfied simultaneously.
- **`PROCEDURAL_ONLY_SIGNAL`:** Neither `S`-specific signal is met, yet both `G` and `S` improve over `A` (meeting safety/M4/cost bounds) while `S` does not beat `G` → attributed to general TDD workflow rather than domain knowledge.
- **`INCONCLUSIVE`:** Any infrastructure error (Docker/runtime failure, unrecovered API error) or budget abort prevents completing all `12` primary runs.
- **`NULL_OR_NO_VALUE`:** All `12` primary runs complete cleanly without triggering any signal above → terminate without task replacement, prompt tuning, or selective reruns.

---

## 6. Budget, Cost Calibration & Repeatability Protocol

- **Run Plan:** `12` primary runs (`4` tasks × `3` arms) + `3` pre-designated independent repeatability reruns on **`M1` × `3` arms** = **max `15` runs**.
- **Repeatability Separation:** The `3` `M1` reruns are NEVER added to primary decision counts; they measure single-task run-to-run stability only.
- **Hard Caps:** **`$0.40` / run** and **`$6.00` global PoC cap** enforced atomically by `SqliteBudgetGuard` in `data/budget_multiturn_poc.sqlite` with duplicate-run prevention (idempotent run ledger keyed by `(runId, slotId, arm, phase)`).
- **Mandatory `M1` Cost Calibration Gate:** Run `M1` across `A`, `G`, `S` (`3` runs) first. Compute `projectedTotal15 = (cost(M1,A) + cost(M1,G) + cost(M1,S)) * 5`. If `projectedTotal15 > $6.00`, **STOP immediately** and report before running `M2–M4`.
- **Anti-Cherry-Picking Rule:** Once any live API call runs, swapping tasks, editing `A`/`G`/`S`, or selectively re-running failed cells is strictly prohibited. All successful and failed runs are published verbatim.

---

## 7. Native IDE/CLI Agent Environments vs. API-Based PoC Differences

This PoC intentionally uses a controlled API harness rather than installing skills directly inside Claude Code, Cursor, or Codex CLI. Key differences that limit direct extrapolation:

| Dimension | Native Claude Code / Cursor / Codex CLI | This Controlled API PoC |
|---|---|---|
| **Skill Activation** | Automatic frontmatter/description routing (`npx skills add`) with possible routing misses or partial loads | Deterministic fixed system-prompt injection (`100%` activation parity across `G` and `S`) |
| **Tooling & Environment** | Full shell (`bash`), git, LSP diagnostics, linters, web search, subagents | Fixed 6 workspace tools, no `bash`, `.git` stripped, offline `--network=none` Docker pytest only |
| **Horizon & Context** | Long multi-file sessions with automatic context compaction and user mid-run guidance | Hard cap of `12` turns, `6` test runs, `$0.40`/run, no human intervention |
| **Measurement Value** | Higher ecological validity, lower causal control (routing & harness noise) | High experimental control & reproducibility; tests skill content + TDD workflow under isolated multi-turn parity |
