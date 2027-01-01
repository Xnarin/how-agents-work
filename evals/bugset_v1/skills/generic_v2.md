# General Python Test Skill (`G` v2)

Write tests exclusively in `tests/test_agent_suite.py`, following these steps.

## Step 1 — Read and list contracts
1. Read the target module, focus area first, then its existing tests. Learn how they build fakes and fixtures.
2. For each function in focus, write down: what it promises, which values select its branches, what it returns for each kind of input, and what a caller sees when it fails.
3. Pick the recipes below that match the code. Skip those that do not. If none match, test the plain behavioral boundaries of the focus area.

## Step 2 — Recipes for common Python failures
Each recipe is a concrete setup and the assertion that exposes the failure. Use hand-written fakes with a call log.

### Inputs
- **Empty versus missing.** Pass `None`, `""`, `0`, `False`, `[]` and `{}`, and also omit the argument. Assert falsy values are not silently replaced by the default unless that is documented.
- **One, many, duplicate.** Run collections with zero, one, two and repeated items. Assert the count, the order and what happens to duplicates in the result.
- **Text variety.** Send surrounding whitespace, mixed case, non-ASCII characters, CRLF line endings and the delimiter itself inside a value. Assert the parsed or formatted result exactly.
- **Wrong type.** Pass a string where a list is expected and a number as text. Assert a clear early error instead of a strange result later.

### Branches and boundaries
- **Around the limit.** For each comparison use the value just below, equal to and just above the limit. Assert which side the equal case falls on and the exact output for all three.
- **Every branch value.** For each constant or enum the code compares against, run every listed value plus one that is not listed. Assert the result for each, including the fallback.
- **Combined conditions.** For `a and b` or `a or b`, run all four truth combinations. Assert the result changes only where it should.
- **Loop exits.** Make a loop end by exhaustion, by early exit on the first item and by early exit on the last item. Assert the returned value and how many items were consumed.

### Data and return values
- **Call it twice.** Call a function twice with different inputs. Assert the second result is independent of the first and no default argument or shared object has changed.
- **Leave inputs alone.** Keep a deep copy of dictionaries and lists passed in. Assert they are equal to the copy after the call, including nested parts.
- **Round trip.** Serialize then parse, or write then read. Assert equality with the original, including optional fields, empty values and unusual characters.
- **Whole result.** Compare the complete returned structure, not one field. Assert there are no missing, extra or reordered entries and that types are as documented.

### Errors and resources
- **Failing dependency.** Make each injected callable or file operation raise. Assert the exact exception type, a useful message, and that the original error is not swallowed.
- **Cleanup on error.** Raise inside a context manager or between open and close. Assert files and handles are closed and temporary items are removed.

### Configuration and interfaces
- **Layered options.** Set a value by default, by configuration and by explicit argument, in every combination. Assert the most specific one wins and unrelated keys survive.
- **Every accepted form.** Pass each documented form of an argument: path or string, positional or keyword, object or function. Assert equal results.
- **Unknown names.** Give an unknown key, option or file name. Assert it is rejected or ignored exactly as documented, without affecting the rest.
- **Dates and numbers.** Use leap days, negative numbers, large values, rounding halves and timezone-free dates. Assert the exact computed value.

## Step 3 — Write
Put the focus area first and spend most tests there. Assert exact values, call counts and returned data; "does not raise" is not enough. Control time with fakes, never sleeps. Stay within the stated budget.

## Step 4 — Verify
Run the suite until 100% passes on the current code. A failing test means your reading of the contract was wrong: fix the test. Finish with a short summary.
