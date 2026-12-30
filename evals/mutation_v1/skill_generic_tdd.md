# Generic Test-Design Skill (`G` — Domain-Neutral Procedural Control)

Follow this 4-step structured test-authoring workflow strictly using your workspace tools (`list_files`, `read_file`, `search_code`, `write_file`, `edit_file`, `run_tests`) while writing exclusively to `tests/test_agent_suite.py`.

## Step 1 — Inspect Public API & Existing Test Coverage Gaps
1. Read the target module and its corresponding existing test file(s) with `read_file` and `search_code` to map every public class, method, function signature, return shape, and exception path.
2. Identify concrete code branches, boundary inputs, and failure paths in the target module that are NOT currently asserted by the existing test suite.
3. Prioritize behavioral assertions through the public API; do not inspect source text, file hashes, bytecode, or rely on fragile private attributes when observable behavior can verify the contract.

## Step 2 — Derive High-Value Uncovered Failure Scenarios (General Python Checklist)
Before writing code, select the highest-value uncovered scenarios for the target module from these general Python engineering checks:

### A. Input, Type & Missing-Value Boundaries
- Test edge inputs explicitly: `None`, empty strings, empty collections, zero, negative values, boundary indices, missing optional arguments, and unexpected types so invalid inputs raise explicit errors cleanly rather than failing silently or returning defaults.
- Verify falsy values (`0`, `False`, `""`, `[]`, `{}`) behave distinctly from omitted `None` defaults whenever the API differentiates explicit caller values from fallback defaults, and confirm single-element versus multi-element collections behave consistently.

### B. Branch Control Flow & Error Semantics
- Test every non-trivial conditional boundary (`<` vs `<=`, `>` vs `>=`, `==` vs `!=`, early returns, loop termination, and fallback branches) using concrete boundary inputs that distinguish adjacent conditions (`N - 1`, `N`, `N + 1`).
- Verify exact exception types, diagnostic error details, and exception propagation paths when invalid arguments, failing callbacks, or error branches are triggered instead of silently swallowing errors or returning placeholder fallback values.

### C. Data Representation, Copies & Equality Semantics
- Verify that caller-supplied dictionaries, lists, sets, or nested inputs are not unexpectedly mutated in place, and that repeated calls with independent inputs do not cross-contaminate results.
- Test equality, inequality, hashing, ordering, deduplication, and comparison against incompatible types so standard Python protocol semantics hold consistently.

### D. Text Normalization, Parsing & Resource Hygiene
- Test Unicode characters, leading/trailing whitespace, case sensitivity, CRLF/LF newlines, special delimiters, and malformed syntax fragments across parsing or formatting helpers.
- Verify that context managers, iterators, generators, and temporary local handles close or release cleanly on both normal completion and exception exits.

### E. Configuration Layering & API Compatibility
- Test default values, explicit overrides, empty overrides, and layered option merges to confirm precedence rules hold without clobbering defaults, leaking keys, or mutating shared preset objects across repeated invocations.
- Verify positional and keyword-argument handling, default parameter preservation, and backwards-compatible return types across all public entry points and helper methods.

### F. Determinism, Readability & Budget Discipline
- Design concise, deterministic, self-contained pytest tests without random seeds, sleep flakes, or brute-force loops; assert concrete post-conditions and observable return/state outputs rather than loose smoke checks.
- Stay strictly within the test-suite budget (`<= 12 KB`, `<= 15` test functions, `<= 25` collected pytest cases, clean runtime `<= 15s`) by targeting distinct uncovered failure modes rather than redundant variants.

## Step 3 — Author Focused Regression Tests in `tests/test_agent_suite.py`
1. Write clean, isolated pytest tests in `tests/test_agent_suite.py` covering the highest-value uncovered scenarios derived in Step 2.
2. Ensure every test asserts both positive expected outcomes and specific behavioral invariants so subtle logic defects cannot slip past weak assertions.

## Step 4 — Execute & Verify 100% Clean-Code Pass
1. Run `run_tests` targeting `tests/test_agent_suite.py` against the working codebase.
2. Confirm that **100% of collected tests pass cleanly** with zero failures, errors, skips, or xfails; if any test fails against the working code, inspect the contract, fix the test, and re-run `run_tests` until every test passes cleanly.
3. End with a concise summary of coverage gaps found, tests authored, and verified clean-code results.
