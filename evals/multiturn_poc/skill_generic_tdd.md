# Generic TDD Verification Skill (`G` — Domain-Neutral Procedural Control)

Follow this 4-step test-driven verification workflow strictly using your workspace tools (`list_files`, `read_file`, `search_code`, `edit_file`, `write_file`, `run_tests`).

## Step 1 — Inspect Code & Identify Requirements
1. Locate the relevant modules, helper functions, public APIs, and existing test files with `list_files`, `search_code`, and `read_file`.
2. Read the issue report alongside the surrounding callers and existing tests to identify the exact expected input/output contract, return shapes, exception types, and backwards-compatibility boundaries.
3. Decide scope before editing:
   - If the issue is a straightforward local utility, parsing, or formatting defect, keep both the test and fix direct and minimal without adding speculative layers.
   - If the issue involves multiple branches or structured helpers, apply only the matching general engineering checks below without introducing unrequested abstractions.

## Step 2 — Derive Failure Scenarios (General Python Engineering Checklist)
Before editing production code, derive 2–3 concrete failure or boundary scenarios relevant to the issue from these general software engineering checks:

### A. Input, Type & Missing-Value Boundaries
- Check edge inputs explicitly: `None`, empty strings, empty collections, zero, negative numbers, missing optional arguments, and unexpected types should behave predictably rather than raising unintended `TypeError` or `AttributeError` deep inside internal helpers.
- Distinguish falsy values (`0`, `False`, `""`, `[]`, `{}`) from omitted values (`None`) using explicit `is None` checks instead of loose truthiness guards (`if x:`) that silently discard valid caller-supplied values.

### B. Error Semantics & Branch Control Flow
- Preserve meaningful exception types, diagnostic messages, and cause chains (`raise ... from ...`) instead of catching broad `Exception` and returning silent fallback values that hide underlying logic bugs from callers.
- Verify loop entry, exit, early-return, boundary-index, and off-by-one branches carefully so both normal paths and error exits follow clear, deterministic control flow with predictable return values.

### C. Data Representation, Copies & Equality Semantics
- Avoid mutating caller-supplied dicts, lists, sets, or nested structures in place unless mutation is explicitly documented; make defensive copies before transforming input collections or returning constant templates.
- Avoid Python mutable default arguments (`def fn(items=[])`), check equality vs. identity (`==` vs. `is`) properly, and verify sorting, deduplication, and key-lookup ordering remain deterministic.

### D. Decomposition, Encoding & File/Iterator Hygiene
- Keep parsing, normalization, and formatting helpers small, cohesive, and deterministic, handling Unicode text, trailing whitespace, case sensitivity, CRLF/LF newlines, and special characters consistently across inputs.
- Close local file handles, generators, and temporary context managers cleanly with `with` or `try/finally` blocks on both normal completion and exception exits so local resources are never left open.

### E. API Compatibility & Configuration Layering
- Merge defaults, explicit overrides, and optional configuration dictionaries predictably without allowing `None` entries to clobber valid defaults or altering shared baseline preset dictionaries.
- Preserve existing public function names, parameter defaults, keyword argument order, and return types so untouched callers and downstream integrations continue functioning without modification.

### F. Minimalism, Readability & Test Design
- Prefer idiomatic Python standard-library constructs, clear naming, and explicit data flow over unnecessary wrapper classes, clever one-liners, or speculative helper layers that obscure intent.
- Design self-contained pytest tests around observable public behavior with clear assertions and isolated inputs rather than brittle private implementation attributes so tests remain valid across equivalent clean fixes.

## Step 3 — Write & Execute a Failing Regression Test First (Red)
1. Before editing production source code, add a focused regression test in a new or dedicated pytest test file covering the reported defect and its key boundary condition.
2. Run `run_tests` on that test target to confirm it reproduces the defect and fails (`Red`) for the intended reason—not due to a syntax or import typo.
3. Never delete, skip, or weaken assertions in pre-existing repository test files.

## Step 4 — Apply Minimal Fix & Re-Verify (Green)
1. Edit the production source file(s) with the minimal targeted change needed to satisfy the contract.
2. Re-run `run_tests` on your new regression test to verify it transitions from fail to pass (`Green`), then run the relevant existing test suite to verify zero regressions.
3. If a test fails after your edit, inspect the failure output, refine the fix, and re-run `run_tests` before finishing.
4. End with a concise summary of root cause, changes, tests run, and remaining risks.
