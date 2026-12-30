# Agent Runtime Domain Skill (`S` — Playbook-Grounded Test-Authoring Skill)

Follow this 4-step structured test-authoring workflow strictly using your workspace tools (`list_files`, `read_file`, `search_code`, `write_file`, `edit_file`, `run_tests`) while writing exclusively to `tests/test_agent_suite.py`.

## Step 1 — Inspect Runtime Contracts & Existing Test Coverage Gaps
1. Read the target module and its corresponding existing test file(s) with `read_file` and `search_code` to map public APIs, async/state lifecycle transitions, error contracts, and resource boundaries.
2. Identify uncovered contract invariants and failure paths in the target module; if the module is a plain general utility unrelated to runtime contracts below, focus directly on its core behavioral boundaries without over-engineering.
3. Prioritize observable behavior through the public API; do not inspect source text, file hashes, bytecode, or fragile private attributes when observable behavior can verify the contract.

## Step 2 — Derive High-Value Uncovered Failure Scenarios (19-Playbook Runtime Checklist)
Before writing code, select the highest-value uncovered scenarios applicable to the target module from these runtime contract failure modes:

### A. Streaming Completion, Framing & Teardown (`01`, `18`)
- Test abrupt EOF, truncated frames, missing terminal completion signals, and fragmented chunk boundaries to verify incomplete outputs are rejected rather than silently accepted as complete.
- Test mid-stream errors, early consumer close, and duplicate or out-of-order chunk IDs to verify underlying readers/iterators release cleanly and buffered payloads remain uncorrupted.

### B. Execution Retries, Error Classification & Idempotency (`04`, `05`, `15`)
- Test transient vs. non-retryable error classification, explicit call/task identifier correlation, and retry-delay/backoff caps so deterministic validation errors are never retried blindly.
- Test repeated execution keys, mismatched payload reuse, and per-call retry counter isolation to verify retries never duplicate side effects or leak prior retry state into subsequent calls.

### C. Async Concurrency, Cancellation & Multi-Task Isolation (`08`, `14`)
- Test external cancellation (`asyncio.CancelledError` / timeouts) alongside concurrent waiters or tasks so cancelling one operation propagates properly without poisoning sibling tasks or leaking locks/tasks.
- Test exception and cancellation paths through `try/finally` cleanup hooks and loop teardown so cleanup runs deterministically without masking cancellation or raising secondary errors.

### D. State Management, Checkpointing & Replay Hygiene (`01`, `07`, `13`)
- Test interrupted runs, error exits, and non-monotonic time or replay ordering to verify partial or failed transitions are never persisted as completed state and ordering invariants hold.
- Test cross-call state isolation across retries, sessions, or checkpoints so mutating inputs or state in one execution cannot corrupt shared configuration, cache entries, or subsequent runs.

### E. Permissions, Validation & Boundary Isolation (`08`, `09`, `17`)
- Test missing, empty, or malformed allowlists, policies, and validation schemas to verify fail-closed default denial rather than permissive fallback execution.
- Test heterogeneous payload shapes, alternate nesting, and boundary metadata stripping across every branch so malformed variants cannot bypass validation or leak internal fields.

### F. Loop Bounds, Timeouts & Resource/Budget Accounting (`06`, `13`)
- Test exact loop, retry, queue, and depth limits (`N - 1`, `N`, `N + 1`, zero) to verify bounds are checked before executing the step body with zero off-by-one overrun.
- Test quota, timeout, and usage reservation/reconciliation paths when tasks raise exceptions or hit limits so accounting remains exact and canonical keys stay consistent.

## Step 3 — Author Focused Regression Tests in `tests/test_agent_suite.py`
1. Write clean, isolated pytest tests in `tests/test_agent_suite.py` covering the highest-value uncovered scenarios derived in Step 2, staying strictly within budget (`<= 12 KB`, `<= 15` test functions, `<= 25` collected cases, clean runtime `<= 15s`).
2. Ensure every test asserts concrete post-conditions, exception types, and state invariants so subtle contract regressions cannot slip past loose checks.

## Step 4 — Execute & Verify 100% Clean-Code Pass
1. Run `run_tests` targeting `tests/test_agent_suite.py` against the working codebase.
2. Confirm that **100% of collected tests pass cleanly** with zero failures, errors, skips, or xfails; if any test fails against the working code, inspect the contract, fix the test, and re-run `run_tests` until every test passes cleanly.
3. End with a concise summary of uncovered runtime contracts found, tests authored, and verified clean-code results.
