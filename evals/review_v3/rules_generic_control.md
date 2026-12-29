# Generic Structured Code Review Rules (`G` — Matched Control, 16 Rules)

Apply ONLY rules whose `When` trigger and `Evidence required` appear directly in the provided code.
If required evidence is missing, **abstain** rather than speculating.

## A. Defensive Access & Boundary Correctness

### [GC-01] Missing Key & Null Dereference
- **When:** Code indexes a dict, array, or optional object (`obj[key]`, `arr[0]`, `x.attr`).
- **Verify:** Absent keys, empty arrays, or `None`/`undefined` values are guarded before lookup.
- **Do not flag:** Accesses guaranteed by prior validation, length checks, or invariants.
- **Evidence required:** Unchecked access and reachable absent path.
- **Abstain if:** Upstream validation guarantees are not visible.

### [GC-02] Empty-Collection & Falsy Conflation
- **When:** Code tests optional inputs via truthiness (`if x:`, `x or default`).
- **Verify:** Valid falsy values (`0`, `""`, `False`, `[]`) stay distinct from `None`/`undefined` when semantics differ.
- **Do not flag:** Paths where empty and `None` intentionally behave identically.
- **Evidence required:** Truthiness branch and distinct empty vs. omitted semantics.
- **Abstain if:** Caller semantics for empty vs. omitted values are unclear.

### [GC-03] Off-by-One Bounds & Negative Indexing
- **When:** Code enforces numeric limits, slice bounds (`s[:n]`, `s[-n:]`), or `<`/`<=` checks.
- **Verify:** Edge inputs (`0`, negatives, exact limit, empty) yield the intended slice/count without overrun.
- **Do not flag:** Functions rejecting non-positive inputs before computing bounds.
- **Evidence required:** Bound/slice arithmetic and concrete violating edge value.
- **Abstain if:** Intended boundary contract is ambiguous.

## B. Type Safety & Error Handling

### [GC-04] Asymmetric Type Guards & Mixed-Type Ops
- **When:** Code merges or transforms mixed types via compound checks (`isinstance(a, T) or isinstance(b, T)`).
- **Verify:** Every branch upholds type preconditions so mixed scalar/container inputs cannot fail.
- **Do not flag:** Branches normalizing both operands to compatible types beforehand.
- **Evidence required:** Type-dispatch branch and incompatible mixed-type operation.
- **Abstain if:** Runtime types are guaranteed identical by unseen callers.

### [GC-05] Unhandled or Over-Broad Exception Paths
- **When:** Persistent loops or callbacks invoke fallible I/O, parsing, or user hooks.
- **Verify:** Per-item errors are isolated without killing the loop, while critical failures are not silently swallowed.
- **Do not flag:** Fail-fast startup paths or catches that log and re-raise.
- **Evidence required:** Fallible call in a loop or catch hiding critical errors.
- **Abstain if:** Recovery is enforced by an unseen supervisor.

### [GC-06] Non-Atomic Mutation Before Fallible Steps
- **When:** Code mutates shared state or flips flags before validation or fallible I/O.
- **Verify:** On failure, no partial command, half-mutated collection, or stale flag remains.
- **Do not flag:** Functions staging local temporaries or rolling back in `except`.
- **Evidence required:** State mutation before fallible call without rollback.
- **Abstain if:** Callers discard the object on exception.

## C. Resource Lifecycle & Concurrency

### [GC-07] Shared Mutable Alias & In-Place Mutation
- **When:** Code mutates a passed-in dict/list, class default, or cached object (`opts[k] = v`).
- **Verify:** In-place writes cannot bleed state across callers, retries, or shared references.
- **Do not flag:** Documented in-place mutators or writes to a defensive `.copy()`.
- **Evidence required:** Shared reference and uncopied in-place write.
- **Abstain if:** Ownership of the argument is not visible.

### [GC-08] Resource, Handle & Callback Leak
- **When:** Code opens connections, files, async generators, or registers event-loop callbacks.
- **Verify:** Every exit path (early return, timeout, error) closes handles and unregisters callbacks.
- **Do not flag:** Resources wrapped in `with`/`async with` or `try/finally`.
- **Evidence required:** Acquisition/registration site and exit path bypassing cleanup.
- **Abstain if:** Cleanup transfers to an unseen caller.

### [GC-09] Unsynchronized Concurrent Read-Modify-Write
- **When:** Concurrent workers read shared state and write back across an `await` or lock gap.
- **Verify:** Check-then-act paths are synchronized so concurrent callers cannot overwrite or duplicate state.
- **Do not flag:** Synchronous blocks without suspension or explicit lock/transaction guards.
- **Evidence required:** Shared state and split check-then-write across concurrency.
- **Abstain if:** Concurrency model or external locking is not shown.

## D. Caching, Memory & Input Boundaries

### [GC-10] Unbounded Cache Growth & Stale Entries
- **When:** Code caches compiled objects, validators, or sessions in a long-lived dict or global.
- **Verify:** Entries use bounded eviction, weak references, or invalidation keys to prevent leaks or staleness.
- **Do not flag:** Bounded LRU caches, `WeakMap`/`WeakKeyDictionary`, or finite static sets.
- **Evidence required:** Unbounded long-lived insertion with dynamic key space.
- **Abstain if:** Key cardinality is bounded by an unseen caller.

### [GC-11] Missing Escaping at Command or Wire Boundaries
- **When:** Code interpolates variables into shell commands, regexes, SQL/templates, or wire frames.
- **Verify:** Untrusted values are escaped/parameterized and arg lists are never coerced into raw strings.
- **Do not flag:** Constants or values validated against a strict allowlist.
- **Evidence required:** Unescaped interpolation or coercion into a command/wire sink.
- **Abstain if:** Sanitization lives in an unseen upstream layer.

### [GC-12] Encoding, Line-Splitting & Delimiter Edge Cases
- **When:** Code parses text or binary buffers (configs, logs, records, buffers) via manual split/slice/len.
- **Verify:** Parsing handles line endings, escaped delimiters, and byte vs. element length without corruption.
- **Do not flag:** Standard library parsers or normalized ASCII inputs.
- **Evidence required:** Manual parse call and valid input breaking its assumption.
- **Abstain if:** Format invariants are enforced outside the shown code.

## E. Control Flow, Configuration & Contracts

### [GC-13] Asymmetric Fallback & Config Precedence
- **When:** Two related paths (check vs. execute, read vs. write) resolve the same option independently.
- **Verify:** Both paths share fallback precedence and nesting so toggling one flag never skips required logic.
- **Do not flag:** Independent config scopes documented with distinct precedence.
- **Evidence required:** Both resolution branches or the misplaced conditional block.
- **Abstain if:** The second code path is absent from the shown code.

### [GC-14] Silent Error Conversion & Misleading Returns
- **When:** Code catches errors, formats API/CLI responses, or falls back on invalid inputs.
- **Verify:** Errors never turn into misleading success payloads, blank diagnostics, or mixed-format outputs.
- **Do not flag:** Best-effort helpers whose callers inspect a status/error field.
- **Evidence required:** Error/formatting branch and silent fallback or unraised error.
- **Abstain if:** Caller error contract is not visible.

### [GC-15] Unbounded Traversal & Missing Early Exit
- **When:** Code runs recursive traversal, graph walking, or polling loops without bounds or cycle tracking.
- **Verify:** Cycles, persistent errors, or handled branches exit cleanly via visited sets, retry caps, or early `return`.
- **Do not flag:** Acyclic inputs or loops bounded by finite input length.
- **Evidence required:** Traversal/loop missing termination guard or early exit.
- **Abstain if:** Bounds are enforced by an unseen wrapper.

### [GC-16] Branch Ordering & Duplicate Execution
- **When:** Code chains `if`/`elif` branches, `except` clauses, or fallback handlers.
- **Verify:** Specific subtypes/conditions precede broader checks, and mutually exclusive branches use `elif`/`return`.
- **Do not flag:** Independent sequential `if` blocks intentionally accumulating effects.
- **Evidence required:** Ordered conditional/`except` chain shadowing or falling through.
- **Abstain if:** Subtype relations cannot be established from the shown code.
