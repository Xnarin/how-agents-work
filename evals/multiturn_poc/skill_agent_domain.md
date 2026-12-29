# Agent Runtime Domain Skill (`S` — Playbook-Grounded Procedural Skill)

Follow this 4-step test-driven verification workflow strictly using your workspace tools (`list_files`, `read_file`, `search_code`, `edit_file`, `write_file`, `run_tests`).

## Step 1 — Inspect Code & Identify Runtime Contracts
1. Locate the relevant modules, async/state lifecycle paths, public APIs, and existing test files with `list_files`, `search_code`, and `read_file`.
2. Read the issue report alongside surrounding callers and existing tests to identify the exact runtime invariants, lifecycle transitions, error contracts, and backwards-compatibility boundaries.
3. Decide scope before editing (zero over-engineering):
   - If the issue is a plain formatting, config, or general utility defect unrelated to the runtime contracts below, skip the domain checklist and apply the simplest minimal test and fix.
   - If the issue touches any runtime contract below, apply ONLY the matching domains without introducing speculative abstractions or extra dependencies.

## Step 2 — Derive Failure Scenarios (Agent & Runtime Contract Checklist)
Before editing production code, derive 2–3 concrete failure or boundary scenarios relevant to the issue from these 19-playbook runtime contracts:

### A. Streaming Completion, Framing & Teardown (`01`, `18`)
- Require an explicit terminal completion event or valid finish signal before treating streamed output as complete; never treat bare EOF, truncation, or abrupt close as success.
- Buffer fragmented stream payloads completely before parsing or acting on them, and release underlying readers, iterators, or connections cleanly on mid-stream abort or close.

### B. Execution Retries, Error Classification & Idempotency (`04`, `05`, `15`)
- Correlate results strictly by explicit call or task identifier rather than arrival order, and classify transient failures separately from deterministic validation or configuration errors.
- Guard retries against duplicate side effects and shared retry-counter corruption: isolate per-call retry state, reject mismatched payloads reusing an execution key, and fail closed on uncertain non-idempotent outcomes.

### C. Async Concurrency, Cancellation & Multi-Task Isolation (`08`, `14`)
- Isolate cancellation across concurrent waiters or tasks so cancelling one caller does not poison shared operations, drop pending results, or leave background tasks and locks leaked.
- Handle `asyncio.CancelledError` and event-loop teardown races explicitly in `try/finally` paths so cleanup runs deterministically without masking cancellation or raising secondary errors on closed loops.

### D. State Management, Checkpointing & Replay Hygiene (`01`, `07`, `13`)
- Never persist or cache errors, partial executions, or interrupted runs as completed replayable state, and persist completed transitions before advancing state pointers.
- Prevent cross-call mutable state leakage across retries, sessions, or checkpoints: isolate per-execution state copies and avoid mutating shared configuration, history, or context containers in place.

### E. Permissions, Validation & Boundary Isolation (`08`, `09`, `17`)
- Fail closed (default deny) whenever an allowlist, permission policy, or validation rule is missing, empty, or malformed rather than falling back to permissive execution.
- Normalize heterogeneous message or event payload shapes consistently across every branch so alternate structures cannot bypass checks, and strip internal metadata at external boundaries.

### F. Loop Bounds, Timeouts & Resource/Budget Accounting (`06`, `13`)
- Check and update loop iteration, retry, or depth bounds BEFORE executing the step body so a limit of `N` executes at most `N` times with zero off-by-one overrun.
- Reserve and reconcile quota, timeout, or usage counters consistently using one canonical key across pre-check and post-record paths, preserving usage accounting even when tasks raise exceptions.

## Step 3 — Write & Execute a Failing Regression Test First (Red)
1. Before editing production source code, add a focused regression test in a new or dedicated pytest test file covering the reported defect and its key contract failure scenario.
2. Run `run_tests` on that test target to confirm it reproduces the defect and fails (`Red`) for the intended reason—not due to a syntax or import typo.
3. Never delete, skip, or weaken assertions in pre-existing repository test files.

## Step 4 — Apply Minimal Fix & Re-Verify (Green)
1. Edit the production source file(s) with the minimal targeted change needed to satisfy the contract.
2. Re-run `run_tests` on your new regression test to verify it transitions from fail to pass (`Green`), then run the relevant existing test suite to verify zero regressions.
3. If a test fails after your edit, inspect the failure output, refine the fix, and re-run `run_tests` before finishing.
4. End with a concise summary of root cause, changes, tests run, and remaining risks.
