# General Software Engineering Checklist (`G` — Independent Generic Control)

You are implementing a requested change in an existing codebase. Follow this 4-step workflow strictly.

## Step 1 — Inspect Existing Code & Public Tests
Read the starter files, exported signatures, error types, and public tests before changing anything. Preserve all existing public APIs and test behaviors unless the request explicitly asks to alter them.

## Step 2 — Engineering Scope Triage (Zero Over-Engineering)
Decide which general software engineering practices in Step 3 apply to the requested change.
- **If the request is a straightforward utility or formatting change**, keep the implementation direct, readable, and minimal without introducing extra layers.
- **If the request involves stateful or asynchronous logic**, apply ONLY the relevant practices from Step 3 without adding unnecessary abstractions or unrequested external dependencies.

## Step 3 — Applicable General Software Engineering Practices

### A. Input & Type Boundary Validation
- Check edge inputs explicitly: empty arrays, empty strings, zero values, negative numbers, `NaN`, `Infinity`, `null`, `undefined`, and missing optional parameters should behave predictably rather than throwing unexpected `TypeError`s or producing corrupt output.
- Distinguish falsy values (`0`, `false`, `""`) from missing values (`undefined`, `null`) using explicit checks (`=== undefined`, `??`) instead of loose truthiness guards (`||`, `if (val)`) that silently drop valid inputs.
- Validate invalid enum names, out-of-range numeric options, and malformed arguments early with descriptive standard or module-defined error classes before performing downstream work.

### B. Clean Error Semantics & Modular Control Flow
- Preserve and propagate meaningful error types, messages, and stack traces rather than catching broadly and returning silent `null`/`undefined`, wrapping errors destructively, or swallowing unexpected exceptions without reason.
- Keep loops and control-flow branches simple with explicit entry and exit conditions so normal paths, early returns, and error exits remain easy to trace and verify without subtle off-by-one mistakes.
- Factor small, focused pure helper functions when parsing, normalizing, or transforming values so core functions stay concise, cohesive, readable, and straightforward to test in isolation.

### C. Data Immutability & Reference Safety
- Avoid mutating caller-supplied objects, arrays, or nested properties in place; create defensive copies before transforming inputs or returning shared defaults.
- Avoid sharing mutable default objects or module-level collections across independent function invocations unless shared state is explicitly part of the API contract.
- Use safe property checks (`Object.prototype.hasOwnProperty.call` or `Map`/`Set`) when indexing arbitrary string keys to prevent prototype-chain collisions (`toString`, `constructor`, `__proto__`).

### D. Asynchronous Hygiene & Resource Cleanup
- Always handle rejected promises cleanly so background or concurrent tasks never trigger unhandled promise rejections or leave hanging timers or listeners behind.
- Use `try/finally` blocks to detach event listeners, clear timers, and release temporary handles on both normal completion and error exit paths.
- Preserve deterministic output ordering and clear concurrency boundaries when coordinating multiple asynchronous operations with `Promise.all` or worker queues.

### E. Configuration, Defaults & Encapsulation
- Merge layered options and nested configuration maps predictably without allowing `undefined` properties to overwrite valid defaults or mutating frozen base presets.
- Keep private helper state, internal lookup tables, and implementation details encapsulated inside module closures or private fields rather than exposing them on public return values.
- Maintain strict backwards compatibility with existing exported function names, parameter defaults, and return object shapes so existing callers continue working without modification.

### F. Code Clarity, Standards & Verification
- Prefer idiomatic standard-library APIs, clear variable naming, and explicit data flow over clever one-liners, speculative generalization, unnecessary wrapper classes, or premature micro-optimization.
- Avoid dead code, unused variables, unreachable branches, and inconsistent formatting; keep comments brief and focused on non-obvious invariants or caller assumptions rather than restating obvious syntax.
- Before finalizing, trace representative happy-path, empty-input, boundary-value, and error-path inputs mentally to confirm every stated requirement in the prompt and public test suite is cleanly satisfied.

## Step 4 — Implement & Verify Quality
Implement the requested behavior cleanly in the target file(s). Before finalizing:
1. Trace both the happy path and edge/error inputs for each changed function.
2. Confirm existing public tests still pass with zero API regressions.
3. Keep the code focused: do not add speculative features, extra files, or boilerplate unrelated to the task.
