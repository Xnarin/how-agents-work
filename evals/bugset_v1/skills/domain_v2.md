# Agent Runtime Test Skill (`S` v2)

Write tests exclusively in `tests/test_agent_suite.py`, following these steps.

## Step 1 — Read and list contracts
1. Read the target module, focus area first, then its existing tests. Learn how they build fakes and fixtures.
2. For each function in focus, write down: what it promises, which values select its branches, what it stores between calls, and what a caller sees when it fails.
3. Pick the recipes below that match the code. Skip those that do not. If none match, test the plain behavioral boundaries of the focus area.

## Step 2 — Recipes for agent runtime failures
Each recipe is a concrete setup and the assertion that exposes the failure. Use hand-written fakes with a call log.

### Streams
- **Fail after partial output.** Fake stream yields one delta, then errors. Assert the caller receives that delta exactly once and the producer is not called again in a way that replays it. Repeat with the error before any delta: there a retry is allowed.
- **Every way to end.** Run the same stream with each terminal value (`stop`, `length`, `tool_calls`, `content_filter`, `None`, abrupt end). Assert usage, final text and completion status for each, not only for `stop`.
- **Unusual chunks.** Send an empty `choices` list, a usage-only chunk, a tool-call delta with arguments but no name, two interleaved tool calls, and a multi-byte character split across chunks. Assert the assembled result.
- **Promptness.** Producer sends one item and then blocks. Assert the consumer gets that item before the producer continues.

### Retries and calls to a model or service
- **Count attempts.** Script a sequence such as `[transient, ok]`, `[permanent]`, `[transient] * many`. Assert the exact number of calls, the final result, and that permanent failures are tried once.
- **Classify real shapes.** Feed each error family the code names (codes, exception types, message text) plus one neighbor it does not name. Assert retryable or not.
- **Odd replies.** Return no text, only a tool call when no tools were offered, or the same answer as before. Assert the documented fallback and that it happens at most once.
- **Retry hints.** Give a delay as seconds, as each legal date form with and without a timezone, as a past date, and as garbage. Assert the computed delay.

### State across calls, sessions and resumes
- **Call it twice.** Use one instance for two calls with different amounts. Assert the second call adds only its own tokens, cost, messages or counters.
- **Stale copy.** Load the same saved session into two objects. Finish or cancel it through the first, then continue the second. Assert the saved record still says what the first wrote.
- **Failed turn.** Raise in the middle of a turn. Assert history, checkpoint and counters match the state before the turn or an explicitly marked failure.
- **Replay stays frozen.** Resume or replay from saved data. Assert nothing is fetched, enriched or executed a second time.

### Cancellation and concurrency
- **Cancel at an await.** Start the task, wait on an `asyncio.Event` until it is inside the dependency, cancel, and await it. Assert `CancelledError` propagates, children and handles are closed, and state is not saved as complete.
- **Overlap on one key.** Hold two operations on the same key inside a fake with a barrier, then release both. Assert both succeed and neither deletes or overwrites the other's work.

### Permissions, guards and cleanup
- **Both spellings present.** Where code reads one key or its alternative, supply both with the dangerous value in the second. Assert it is still caught.
- **Every accepted form.** Pass a handler as object, plain function, async function and wrong type. Assert the first three work at the moment they are used and the last fails early.
- **Hostile content.** Put attribute access, path traversal or template syntax in untrusted input. Assert refusal and that no internals leak.
- **Delete is not create.** Exercise teardown on an existing item. Assert it passes only what teardown needs and starts nothing new.

## Step 3 — Write
Put the focus area first and spend most tests there. Assert exact values, call counts and stored state; "does not raise" is not enough. Control time with fakes, never sleeps. Stay within the stated budget.

## Step 4 — Verify
Run the suite until 100% passes on the current code. A failing test means your reading of the contract was wrong: fix the test. Finish with a short summary.
