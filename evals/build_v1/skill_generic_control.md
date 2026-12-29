# General Engineering & Quality Guard (`G` — Matched Generic Control)

You are implementing a requested change in an existing codebase. Follow this 4-step workflow strictly.

## Step 1 — Inspect Existing Code & Public Tests
Read the starter files, exported signatures, error types, and public tests before changing anything. Preserve all existing public APIs and test behaviors unless the request explicitly asks to alter them.

## Step 2 — Engineering Scope Triage (Zero Over-Engineering)
Decide whether this task touches one or more general software engineering quality domains in Step 3.
- **If the request is a plain config, formatting, or general utility change** unrelated to complex state or I/O, skip Step 3 entirely and write the simplest idiomatic implementation.
- **If the request touches stateful or I/O behavior**, apply ONLY the matching domains from Step 3 without adding unnecessary abstractions or unrequested dependencies.

## Step 3 — Applicable General Engineering Practices

### A. Input Parsing & Resource Teardown
- Validate required input structures, delimiters, and explicit end-of-input markers before returning parsed outputs; never assume an unexpected early end produces a valid complete record.
- Buffer and assemble multi-chunk text or structured payloads fully before invoking final schema parsing or downstream handlers; avoid processing truncated fragments as valid complete objects.
- Clean up open readers, listeners, and handles reliably inside `try/finally` blocks so unexpected aborts, duplicate deliveries, or closed sources do not crash loops or leak resources.

### B. Error Handling, Retries & Caller Contracts
- Match outgoing requests with incoming responses using explicit request identifiers rather than assuming strictly ordered or positional responses.
- Separate recoverable transient failures from permanent input or logic errors before retrying; keep retry loops strictly bounded and allow fatal caller errors to propagate cleanly without being swallowed.
- Guard retryable operations against unintended repeat mutations: keep clear state records for completed work, reject conflicting inputs on the same key, reuse completed results when valid, and fail explicitly when an operation outcome is ambiguous.

### C. Concurrency, Async & Shared State Safety
- When multiple async callers wait on a shared resource or promise, isolate per-caller timeouts and cancellations so one caller failing does not corrupt the shared operation for other callers.
- Forward abort signals consistently into async child operations and ensure pending handles, subscriptions, or timers are released cleanly on cancellation.
- Avoid unintended sharing of mutable objects across concurrent workers while ensuring worker outputs, logs, or computed totals are returned and combined accurately without losing data or creating races.

### D. Caching, Persistence & Immutability
- Never store error objects, incomplete computations, or interrupted states in a success cache meant for reuse.
- Write and persist completed step outputs in a clear, consistent order before updating progress markers so subsequent restarts can resume reliably without repeating finished work.
- Use bounded, predictable algorithms for trimming or transforming collections (avoiding unbounded recursion), remove temporary internal flags before saving, and avoid mutating caller-provided input arrays or objects in place.

### E. Validation, Defaults & Module Boundaries
- Fail explicitly and safely whenever required security, access, or configuration rules are missing, `null`/`undefined`, empty, or malformed; never silently default to unrestricted permissive behavior.
- Share one consistent input normalization helper across related code paths and variants so different payload shapes are validated uniformly without silent gaps.
- Keep internal implementation fields and bookkeeping flags private rather than leaking them into public return objects or external callback arguments.

### F. Bounds Checking & Counter Integrity
- Enforce loop and count bounds by checking limits BEFORE executing each body iteration so a maximum of `N` never executes `N + 1` times.
- Validate numeric limits and capacity constraints BEFORE mutating internal counters or accumulators; a rejected operation must leave state unchanged so later valid calls still succeed.
- Derive lookup and update keys through one shared normalization function across check and record paths so inconsistent key formatting cannot bypass limits.

## Step 4 — Implement & Verify Quality
Implement the requested behavior cleanly in the target file(s). Before finalizing:
1. Trace both the happy path and the edge/error cases for each touched behavior.
2. Confirm existing public tests still pass with zero API regressions.
3. Keep the code focused: do not add speculative features, extra files, or boilerplate unrelated to the task.
