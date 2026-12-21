---
chapter: "01"
chapter_title: "Context Engineering"
problem_id: "01-02"
title: "Conversation History Hits the Context Limit in Long-Running Tasks"
repos: ["letta", "deepagents", "browser-use", "cline"]
tags: ["context-compaction", "summarization", "sliding-window", "overflow-recovery", "history-offload", "token-budget"]
---

# Chapter 01. Context Engineering — Problem 02. Conversation History Hits the Context Limit in Long-Running Tasks

> **Core question:** How do you handle context explosion?

## 1. Problem Statement

On every turn, an agent resends "system prompt + tool definitions + the entire conversation so far + tool results" to the model. Conversation history therefore **grows monotonically with the number of turns**. When the three conditions below overlap, the context window fills up within a few dozen turns.

| Condition | Example |
|---|---|
| Large tool results | File reads, log queries, web page snapshots |
| Long-running work | Coding sessions, browser automation spanning hundreds of steps |
| Small or inconsistent model windows | Local models such as Ollama, BYOK environments |

The two naive fixes people usually reach for each fail in their own way.

- **Truncating the head (truncation)**
  - The goal the user gave in the first turn ("this migration must not break backward compatibility") is the first thing cut.
  - Design decisions agreed early on disappear with it.
  - As a result, the agent **loses its goal and acts myopically**, retrying approaches that were already rejected.
- **Blindly summarizing everything**
  - Specific evidence such as "the exact stack frame from the error log" or "the signature of the function we modified" gets smeared into a few lines of summary.
  - The agent falls into a **tool re-call loop**, re-querying facts it had already confirmed.
  - The summary is itself an LLM call, so it adds cost and latency.

Left unaddressed or handled badly, these are the failure modes:

1. **Hard failure:** The provider returns a `context window exceeded` error and the turn aborts. A naive retry resends the same input, so it fails forever.
2. **Silent corruption:** Some inference engines **truncate an oversized prompt from the front without raising an error.** The memory and persona in the system prompt never reach the model, and this is extremely hard to notice.
3. **Compaction infinite loop:** If compaction doesn't shrink the context, you get "compact → still over the limit → compact" repeatedly.
4. **Loss of the original:** If the compaction result overwrites the original history, auditing, rollback, and reproduction become impossible.
5. **Missing cost accounting:** If the cost of summarization calls is left out of usage totals, real cost is underestimated.

The four open-source projects compared in this chapter (Letta Code, Deep Agents, Browser Use, Cline) all share the same broad approach: "summarization-based compaction." They differ in how they answer four questions:

- **When** do they compact?
- **What** do they keep verbatim?
- **Where** do they preserve the original?
- **How** do they recover on failure?

---

## 2. Anatomy of Each Open-Source Solution

### Approach A. Letta Code — Preemptive pressure compaction + overflow retry + "progress guarantee" validation and a last-resort truncation fallback

**Flow**

1. `compactBeforeProviderCall`
2. Estimate token count with `estimateProviderContextTokens(input)`
3. `resolveAvailableLocalModelForTurn` → `resolvePiModelForAgent` to look up the model's `contextWindow`
4. Decide with `shouldCompactForContextPressure`
5. If triggered, run `LocalBackend.compactForContextPressure` (default `sliding_window` mode)
6. Verify that the context actually shrank with `assertLocalCompactionProgress`
7. Call the provider
8. On an overflow error, retry via `isOverflowError` → `compactAfterContextOverflow` → `inputAfterCompaction` (up to 3 times)
9. If even full compaction makes no progress, `finishLocalFullCompaction` truncates down to the latest user turn and emits a `system_alert`

**Key implementation details**

- **Four compaction modes**
  - Modes: `all`, `sliding_window`, `self_compact_all`, `self_compact_sliding_window`
  - Default: `LOCAL_DEFAULT_COMPACTION_MODE = 'sliding_window'`
  - With `LOCAL_DEFAULT_SLIDING_WINDOW_PERCENTAGE = 0.3`, **the most recent 30% is kept verbatim**.
  - Only the part before that is summarized, via `summarizeLocalMessagesSlidingWindow`.
- **Summary length caps**
  - Full mode: `ALL_WORD_LIMIT = 500`
  - Sliding mode: `SLIDING_WORD_LIMIT = 300`
  - A word-count limit forcibly prevents the summary from bloating again.
- **Handling overflow in the summarizer's input**
  - The transcript to be summarized may itself exceed the summarization model's window.
  - In that case, `TRANSCRIPT_FALLBACK_MAX_CHAR_STEPS` retries across **10 steps**, shrinking the transcript from 120,000 characters down to 2,000.
- **Progress-guarantee validation (`assertLocalCompactionProgress`)**
  - If neither the message count nor the estimated token count dropped after compaction, it throws a mode-specific error.
  - Full-mode error message: *"Irreducible context: full compaction would not reduce the message count or estimated tokens."*
  - `assertLocalPressureBudget` separately detects cases where the context still exceeds the budget after compaction.
- **Last-resort fallback (`finishLocalFullCompaction`)**
  - Condition: `assertLocalCompactionProgress(stats,'all')` fails and `trigger === 'context_window_overflow'`
  - Behavior: find the latest user turn, then **widen the cutoff one user-message boundary at a time**, dropping earlier messages until the rest fits within `context_window`.
  - The token estimate here is `(systemPrompt.length + packedWarning.length) / 4`.
  - The result is packaged with `packageLocalSummaryMessage` or as system_alert JSON, then saved via `persist(summary, packedSummary, remaining)`.
- **Retry limits**
  - `LOCAL_CONTEXT_OVERFLOW_MAX_COMPACTIONS = 3`
  - `LOCAL_PROVIDER_MAX_RETRIES = 3`
- **Prompt floor check (`assertPromptFloorFitsContextWindow`)**
  - If the system prompt and tool definitions alone exceed the window, compaction can't fix it, so it throws an **explicit error**.
  - `nextPowerOfTwoAtLeast` (starting at 8192, capped at 1,048,576) is used to suggest a recommended `OLLAMA_CONTEXT_LENGTH` to Ollama users.
- **UI transparency:** `emitCompactionChunks` streams `event_message(compaction)` and `summary_message` to the UI, so the user can see that compaction happened.

**Implementation code**

- [compaction.ts (L29-L64)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L29-L64) — Summary word limits, transcript fallback steps, compaction mode definitions
- [compaction.ts (L85-L129)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L85-L129) — `assertLocalPressureBudget`, `assertLocalCompactionProgress`
- [compaction.ts (L131-L214)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L131-L214) — The truncation fallback and persistence in `finishLocalFullCompaction`
- [pi-stream-adapter.ts (L58-L109)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts#L58-L109) — Retry constants and the pressure/overflow callback interface
- [pi-stream-adapter.ts (L151-L182)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts#L151-L182) — `assertPromptFloorFitsContextWindow`
- [pi-stream-adapter.ts (L246-L320)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts#L246-L320) — `isOverflowError`, `emitCompactionChunks`, `compactBeforeProviderCall`
- [local-backend.ts (L173-L196)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L173-L196) — Wiring the two compaction callbacks into the executor

**Pros / Cons / When to use**

- **Pros**
  - Progress validation structurally blocks the "compaction infinite loop."
  - Preemptive compaction (pressure) plus after-the-fact compaction (overflow) gives a **double safety net**.
  - Even when compaction is impossible, the latest user turn is always preserved.
  - The prompt floor check prevents the incident where memory is silently truncated.
- **Cons**
  - On the fallback path, older messages are dropped **without a summary**.
  - Character-count / 4 token estimation is quite inaccurate for Korean, code, and JSON.
  - The 300–500 word summary cap can lose detailed facts.
  - The compaction callbacks depend on a circular reference (`localBackendRef`), so if initialization order goes wrong, compaction can be silently skipped.
- **Best fit:** Long coding sessions mixing local and BYOK models whose context windows vary widely (8K–128K)

**Separating design intent**

- 📌 **Developer Evidence**
  - The fallback warning text in `compaction.ts` (within L131-214; L174-175 in the dataset): *"older messages were dropped because compaction could not reduce the context. The latest turn was kept."*
    → States explicitly that the purpose of the truncation fallback is **preserving the latest turn**.
  - The error message in `compaction.ts` (L122-123 in the dataset): *"Irreducible context: full compaction would not reduce the message count or estimated tokens."*
  - The error message in `pi-stream-adapter.ts` (L173 in the dataset): *"The engine would silently truncate the prompt, dropping memory and persona before the model sees them."*
    → Preventing silent truncation is the direct motivation for the floor check.
  - Issue/PR: No explicit mention in the collected PR/Issue data
- 🧠 **AI Code Inference**
  - Making `sliding_window` the default appears to prioritize "keep recent context verbatim rather than summarized."
  - The `self_compact_*` modes are presumably meant to have the same model summarize its own conversation, reusing the prompt cache and keeping the narrative consistent.
  - Splitting the no-progress error by mode appears to support a branch in the upstream logic that escalates from "sliding window failed" to full mode.
  - In Letta, memory blocks are compiled into the system prompt. The prompt floor check is therefore effectively a **core memory safeguard**.

---

### Approach B. Deep Agents — Fraction-based AND-trigger summarization + file offload of the original history + two-stage lightweight optimization

**Flow**

1. The `wrap_model_call` hook intercepts before every model call
2. Compute the current token count with `count_tokens_approximately`
3. Check the `trigger` condition (an **AND** combination of tokens / messages / fraction)
4. If satisfied, summarize messages before `keep` using `DEEPAGENTS_DEFAULT_SUMMARY_PROMPT`
5. Append the originals to `/conversation_history/{session_id}.md`
6. Store base64 media separately via `_offload_inline_media` and replace it with an XML reference tag
7. Record the summary HumanMessage in state as a `SummarizationEvent` and remove the old messages

**Key implementation details**

- **Trigger and retention range**
  - `trigger=('fraction', 0.85)`: compact when 85% of the model's context window is reached.
  - `keep=('fraction', 0.10)`: keep the most recent 10% verbatim.
  - `TriggerClause` lets you combine several conditions with AND. For example, "tokens ≥ X **and** messages ≥ N" means a handful of short-but-huge tool results alone won't trigger compaction.
- **Token budget constants**

  | Constant | Value | Meaning |
  |---|---|---|
  | `_INPUT_HEADROOM` | 0.95 | Use only up to 95% of the input limit |
  | `_OUTPUT_RESERVE_CAP_DIVISOR` | 4 | Denominator capping the output reservation |
  | `_SUMMARY_REPLY_FLOOR` | 8192 | Reserve at least 8,192 tokens for the reply on a summarization request |

  `_SUMMARY_REPLY_FLOOR` prevents the self-contradiction of "trying to summarize but having no room to write the summary."
- **Offloading the original**
  - Messages removed by summarization aren't discarded; they're appended as markdown sections to `/conversation_history/{session_id}.md`.
  - Inline base64 media is written separately under `<artifacts_root>/conversation_history/media/`, and the markdown keeps only a path reference. The history file therefore stays **text-only**.
  - `DEEPAGENTS_DEFAULT_SUMMARY_PROMPT` appends an instruction to the base summary prompt: "preserve media reference tags."
- **Two-stage compaction (`TruncateArgsSettings`)**
  - Fires first, at a **lower token threshold** than full summarization.
  - It shortens **only the args values** of `AIMessage.tool_calls` in messages before the `keep` window — values such as the file body in `write_file` or the patch in `edit_file`.
  - It's a pre-optimization that preserves the flow of the conversation (which tool was called and why) while cutting volume.
- **On-demand compaction:** With `SummarizationToolMiddleware`, the agent or a human can trigger compaction directly through the `compact_conversation` tool.

**Implementation code**

- [summarization.py (L1-L60)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L1-L60) — Module docstring: roles of the two middleware classes, storage path convention, media offload
- [summarization.py (L114-L131)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L114-L131) — Composition of `DEEPAGENTS_DEFAULT_SUMMARY_PROMPT`
- [summarization.py (L146-L169)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L146-L169) — `_OUTPUT_RESERVE_CAP_DIVISOR`, `_INPUT_HEADROOM`, `_SUMMARY_REPLY_FLOOR`
- [summarization.py (L189-L272)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L189-L272) — `SummarizationEvent`, `TriggerClause`, `TruncateArgsSettings`, `SummarizationState`

**Pros / Cons / When to use**

- **Pros**
  - Because the trigger is a fraction, you don't need to change settings when the model's window size changes.
  - Originals are saved to a file, so there's **a path back to detail the summary dropped**.
  - Compacting progressively (args truncation first, then full summarization) keeps cost low.
  - The agent or a human can trigger compaction directly.
- **Cons**
  - Every summarization adds an LLM call.
  - Appending to the same `session_id` file creates a risk of concurrent-session conflicts.
  - If the summarization LLM call fails, `file_path` is recorded as `None`, which can break the history recovery path.
- **Best fit:** Long-running agents that already have filesystem tools, especially coding and document-generation tasks where large `write_file`/`edit_file` arguments take up most of the context

**Separating design intent**

- 📌 **Developer Evidence**
  - `summarization.py` L44-51 docstring: *"Offloaded messages are stored as markdown at /conversation_history/{session_id}.md ... Base64 media in evicted messages is written separately under <artifacts_root>/conversation_history/media/ and referenced by path from the markdown, so the history file stays text-only"*
  - `summarization.py` L231-258 `TruncateArgsSettings` comment: *"This is a lightweight, pre-summarization optimization that fires at a lower token threshold than full conversation compaction. When triggered, only the args values on AIMessage.tool_calls in messages before the keep window are shortened"*
  - Issue/PR: No explicit mention in the collected PR/Issue data
- 🧠 **AI Code Inference**
  - The fraction trigger is designed to adapt automatically to each model's different window size, which is more maintainable than hardcoding absolute token counts.
  - Separating media and referencing it via XML tags is a trade-off: the summarization model only has to process text, yet the **location** of the media isn't lost.
  - The agent can re-read the offloaded file with Deep Agents' `FilesystemMiddleware` file tools. This can be viewed as a **tiered memory structure**: "the summary is the index, the original is the file."

---

### Approach C. Browser Use — "Delegate if the server compacts, otherwise a 75% checkpoint" + one forced compaction on overflow

**Flow**

1. If the provider supports server-side compaction, delegate to it (`OpenAICompaction` / `CompactionPart`)
2. Otherwise, compute `max_context_chars` (default: model context tokens × 4 characters)
3. If the conversation's character count exceeds 75% of that, call the summarizer and update `Session.checkpoint` and `covered`
4. Subsequent requests send the checkpoint instead of `messages[:covered]`
5. On `ModelContextWindowExceededError`, record `overflowed_step` and force compaction **only once** via `compact_on_retry`

**Key implementation details**

- **Unified into a single path:** The 0.x features `memory`, `message_compaction`, `max_history_items`, and `max_input_tokens` were removed, merging compaction into one path. This is documented in the `_MODULES['browser_use.agent.memory']` notice in `legacy.py` and the `REMOVED` entries in `service.py`.
- **Checkpoint structure:** The `Session` fields `checkpoint` / `covered` / `usage_after` have these meanings:
  - `covered`: an index indicating "how many messages from the front have been replaced by the checkpoint"
  - When building a request, it projects `[checkpoint] + messages[covered:]`.
- **Preventing duplicate compaction:** `overflowed_step` / `compact_on_retry` ensure that even when 429 retries happen several times, the same context-window error triggers compaction **only once**.
- **Cost accounting:** Thanks to `Session.summaries`, the summarizer's usage and cost are added into overall usage/cost.
- **Why the threshold is low:** 75% is earlier than Deep Agents (85%). Presumably this is because a single step's cell output in browser tasks can spike to 12,000 characters, so more headroom is needed.

**Implementation code**

- [loop.py (L154-L158)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L154-L158) — Compaction fields of `Session` (checkpoint, covered, overflowed_step, compact_on_retry)
- [loop.py (L166-L166)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L166-L166) — `Session.summaries` cost aggregation
- [service.py (L235-L237)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L235-L237) — `max_context_chars` docstring
- [service.py (L121-L122)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L121-L122) — Removal of 0.x `memory` / `max_input_tokens`
- [legacy.py (L78-L78)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/legacy.py#L78-L78) — Migration notice for the memory module

**Pros / Cons / When to use**

- **Pros**
  - With native server-side compaction, client-side summarization cost is zero.
  - The implementation is very simple, needing only a few state fields.
  - Overflow is treated as a recoverable event, while retry storms are still prevented.
  - Summarization cost isn't dropped from the totals.
- **Cons**
  - Estimation is character-based (4 characters per token), so it's inaccurate depending on language and content.
  - The collected data doesn't show any path for the model to re-read details dropped from the checkpoint.
  - If summary quality is poor, the agent forgets facts it already confirmed and repeats work.
- **Best fit:** Browser/RPA tasks spanning hundreds of steps, and environments that mainly use providers with server-side compaction, such as OpenAI Responses

**Separating design intent**

- 📌 **Developer Evidence**
  - `loop.py` L4 docstring: *"compaction (server-side, else a summary checkpoint)"*
  - `service.py` L235-237: *"past 75% of this many characters of conversation the agent compacts its history into a summary checkpoint (default 4 per token ... not used where the provider compacts server-side)"*
  - `loop.py` L158 comment: *"consume a context-window error only once, even across 429 retries"*
  - Issue/PR: No explicit mention in the collected PR/Issue data
- 🧠 **AI Code Inference**
  - Removing the separate memory module and making "the conversation itself the single source of truth" appears to be a simplification that **eliminates an entire class of state-inconsistency bugs** where memory and conversation drift apart.
  - `usage_after` separates measurements taken before and after the checkpoint. This keeps the next threshold decision right after compaction from being polluted by pre-compaction numbers.

---

### Approach D. Cline — Immutable original (messages.json) + derived compaction sidecar, with deterministic recovery enforced on overflow

**Flow**

1. Call `createContextCompactionPrepareTurn` every turn
2. Estimate current tokens with `createTokenEstimator`
3. Compare against the limit computed by `resolveEffectiveMaxInputTokens`
4. Compact if the estimate exceeds `COMPACTION_TRIGGER_RATIO` or `overflowRecovery === true`
5. Choose a strategy
   - If `overflowRecovery`, use `runBasicCompaction` (deterministic, no LLM)
   - Otherwise, use `runAgenticCompaction` (LLM-based) depending on configuration
6. Save the result to the compaction sidecar (`messages.json` is left untouched)
7. From the next turn, project the sidecar's working context into the model request

**Key implementation details**

- **Strategy registry:** `BUILTIN_COMPACTION_STRATEGIES` registers two strategies, basic and agentic.
- **Key constants**
  - `LONG_CONVERSATION_TARGET_RATIO = 0.5`: for long conversations, it sets a more aggressive compaction target of 50% of the limit.
  - `COMPACTION_TRIGGER_RATIO`: imported from `compaction-shared.ts`. The exact value isn't in the collected data.
  - `DEFAULT_MAX_INPUT_TOKENS`, `DEFAULT_PRESERVE_RECENT_TOKENS`, and `DEFAULT_TARGET_RATIO` are used the same way.
  - `MAX_INPUT_UNDERESTIMATE_FACTOR`: appears to be a coefficient that corrects for token estimates coming in lower than actual.
- **Separated storage layers**
  - `messages.json`: the append-only, full-fidelity original (canonical transcript)
  - Sidecar: stores the derived working context along with **source-prefix metadata**.
  - The sidecar is used only after verifying that the original's prefix matches what it was when the sidecar was created.
- **Manual compaction (`SdkCompactionCoordinator.compactTask`)**
  - Handles VSCode's `/compact` command.
  - It **acquires the session mutex** and then runs read → compact → persist, preventing races with a running turn.

**Implementation code**

- [compaction.ts (L37-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L37-L167) — `ContextPipelinePrepareTurnInput`, `createContextCompactionPrepareTurn`, the `overflowRecovery` flag and trigger logic
- [compaction.ts (L101-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L101-L167) — `BUILTIN_COMPACTION_STRATEGIES`, `LONG_CONVERSATION_TARGET_RATIO`
- [sdk-compaction-coordinator.ts (L1-L145)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-compaction-coordinator.ts#L1-L145) — Manual `/compact` mutex + read/compact/persist sequence

**Pros / Cons / When to use**

- **Pros**
  - The original survives compaction, enabling auditing, checkpoint restoration, and recompaction (regenerating after changing strategy).
  - Overflow recovery doesn't depend on an LLM, so there's no cascading failure where "the recovery request fails too."
- **Cons**
  - Prefix validation and stale-sidecar handling make the implementation complex.
  - Agentic compaction incurs LLM cost.
  - If the sidecar is stale or its hash mismatches, the compacted context is ignored and the full history may be sent — a risk of **regressing back into overflow**.
- **Best fit:** IDE coding agents that need rollback (Time Travel), auditing, and reproduction; internal enterprise agents with compliance requirements

**Separating design intent**

- 📌 **Developer Evidence**
  - PR [#10651](https://github.com/cline/cline/pull/10651) description: *"messages.json remains the canonical transcript: full-fidelity, append-only session history. The compaction sidecar stores derived working context plus source-prefix metadata."*
  - `sdk-compaction-coordinator.ts` L1-25 comment: *"Before this, the VSCode button sent the literal text /compact to the model, which the SDK does not treat as a runtime command, so the model improvised a fake Conversation Summary instead of compacting (CLINE-2503)."*
    → A real incident showing that **if you ask the model to compact via text, it fabricates a fake summary**.
- 🧠 **AI Code Inference**
  - The sidecar separation is directly tied to the checkpoint (Time Travel) feature. You can only roll back to a specific point if the original is preserved.
  - Forbidding the agentic strategy during `overflowRecovery` reflects the safety principle that "the recovery path must not depend on yet another probabilistic LLM request."

---

## 3. Tracing Issue and PR Decision-Making

Of the four repos, **only Cline has decision records (PRs) in the collected data**. For the other three, we organize the findings around the rationale left in code comments and docstrings.

### 3-1. Cline PR #10651 — "Compaction must not overwrite the original"

```mermaid
flowchart LR
  A["Problem: compaction overwrote canonical history, losing the original transcript"] --> B["Prior limitation: compaction result = stored history"]
  B --> C["Alternative: append-only original + separate derived sidecar"]
  C --> D["Adopted in PR #10651: messages.json is canonical, prepareTurn is request projection only"]
  D --> E["Remaining limitation: in compaction-off sessions, /compact writes only the sidecar and the runtime ignores it"]
  F["CLINE-2503: /compact sent to the model as text, producing a fake summary"] --> G["SdkCompactionCoordinator: mutex + read/compact/persist"]
  G --> D
```

- **PR:** [#10651 Preserve canonical session history during compaction ENG-1967](https://github.com/cline/cline/pull/10651)
  - 📌 **Developer Evidence**
    - **Problem statement:** Existing compaction overwrote or replaced the canonical session history, so the original transcript was lost.
    - **Decision:**
      - Keep `messages.json` append-only.
      - Store the compaction sidecar separately.
      - Limit `prepareTurn` to being "a projection used only when building the model request."
    - **Review comment (@saoudrizwan):** In a session with `--compaction off`, running `/compact` writes the sidecar but the runtime ignores it. The reviewer's point — that it should either emit a clear failure message or enable the projection path — is recorded as a remaining limitation.
  - 🧠 **AI Code Inference**
    - The key shift in this PR is a **paradigm change from "compaction = a storage operation" to "compaction = a read-time view (projection)."** In database terms, the original table stays as is and a materialized view is added.
    - The cost is a consistency problem — "is the view in sync with the original?" — which is why source-prefix metadata validation is necessary.
    - The reviewer's comment is a classic example of the **combinatorial-explosion bugs that appear when a configuration axis (compaction on/off) and a command axis (/compact) exist independently**.

### 3-2. Repos without PR data: evolution as seen through code traces

| Repo | Evolution traces left in code | 📌 Evidence | 🧠 Inference |
|---|---|---|---|
| Letta | No-progress error, fallback warning text, prompt floor error | Error/warning strings in compaction.ts and pi-stream-adapter.ts | Defensive code appears to have been added after actually hitting the failures "compacted but didn't shrink" and "Ollama silently truncated" on local models |
| Deep Agents | Added args-truncation stage, media separation | `TruncateArgsSettings` comment, module docstring | Full summarization cost appears to have been a burden, so a cheaper first stage was inserted ahead of it |
| Browser Use | Removal of 0.x memory/max_history_items | `service.py` REMOVED, `legacy.py` notice | Appears to be a refactor that dropped the complexity of multiple memory paths in favor of a single compaction path |

**Search keywords for further Issue/PR research**

- Letta Code: `"Irreducible context"`, `OLLAMA_CONTEXT_LENGTH`, `sliding_window compaction`, `compactAfterContextOverflow`
- Deep Agents: `TruncateArgsSettings`, `conversation_history offload`, `compact_conversation tool`, `SummarizationMiddleware fraction trigger`
- Browser Use: `compact_on_retry`, `max_context_chars`, `remove message_compaction`, `server-side compaction`
- Cline: `CLINE-2503`, `ENG-1967`, `overflowRecovery`, `compaction sidecar stale`

---

## 4. Technical Comparison and Selection Criteria

| Dimension | Letta Code | Deep Agents | Browser Use | Cline |
|---|---|---|---|---|
| Core mechanism | sliding_window summarization (latest 30% verbatim) + progress validation + user-boundary truncation fallback | fraction-triggered summarization + original md-file offload + args pre-truncation | Delegate to server compaction; otherwise a summary checkpoint replaces `messages[:covered]` | Immutable `messages.json` + derived sidecar, basic/agentic strategies |
| Decision criteria / trigger | `shouldCompactForContextPressure` (proactive estimate) + overflow error (reactive) | `trigger=('fraction',0.85)` AND combination; args truncation at a lower threshold | 75% of `max_context_chars`; once on overflow | Exceeding `COMPACTION_TRIGGER_RATIO` or `overflowRecovery` |
| When it runs | Right before the provider call + right after overflow (up to 3 times) | Before every `wrap_model_call` + on-demand tool | When building the request + one retry after overflow | Every turn in `prepareTurn` + manual `/compact` (mutex) |
| Can the original be re-read? | Transcript is persisted, but a path for the model to re-read compacted spans isn't confirmed in the collected data. On fallback, it's dropped without a summary | **Yes**: open `/conversation_history/{session_id}.md` and the media paths as files | No model re-read path confirmed in the collected data | **Original preserved** (for audit/rollback). No model re-read tool confirmed |
| Extra LLM call cost | One summarization (300–500 word cap). Fallback truncation costs 0 | One summarization. The args-truncation stage costs 0 | 0 on the client with server compaction; otherwise one summarization (cost aggregated) | 1 if agentic; 0 for basic (overflow recovery) |
| Expected risks / failure modes | Char/4 estimation error, unannounced truncation, compaction skipped due to circular-reference init failure | `file_path=None` on summarization failure, concurrent-session append conflicts | Repeated work when summary quality drops, char-based estimation error | Full history sent on stale sidecar or prefix mismatch, on/off combination bugs |

### Architecture selection guide (If-Then)

- **If** the model window is small (8K–32K) or the provider may silently truncate oversized input (Ollama, etc.),
  **Then** adopt Letta's **prompt floor check + progress validation** first. Before choosing a compaction strategy, you need to know when compaction has failed.
- **If** the agent already has file tools and often needs to find detailed evidence (log lines, original patches) later,
  **Then** use Deep Agents' **offload + path references in the summary**. The summary is the table of contents; the original is the file.
- **If** large tool arguments (such as `write_file` bodies) are the main driver of context growth,
  **Then** put a **zero-cost first stage** like `TruncateArgsSettings` ahead of full summarization.
- **If** your primary provider supports server-side compaction,
  **Then** **delegate by default**, as Browser Use does, and keep client-side summarization only as a fallback.
- **If** rollback, auditing, and reproduction are requirements (IDE agents, regulated domains),
  **Then** Cline's **immutable original + derived view** structure is a must. Rule out any design that overwrites the original with the compaction result from the start.
- **If** you're designing an overflow recovery path,
  **Then** whichever approach you use, the **recovery path must be deterministic** (Cline's basic, Letta's truncation fallback) and **retries must have a cap** (Letta 3, Browser Use 1).
- **Recommended hybrid:** Cline's immutable original + Deep Agents' original re-read path + Letta's progress validation and floor check + Browser Use's one-shot overflow flag and cost accounting

---

## 5. Applying This to Your Project (Experiment Design)

### Scenario: Internal incident RCA (Root Cause Analysis) agent

- **Task:** When an on-call engineer submits "payment API p99 latency spike," the agent repeats the following over 40–120 turns and reports a root cause.
  - Log search (3–15K tokens per turn)
  - Metric queries
  - Deployment history lookups
  - Code diff reading
- **Characteristics of this domain**
  - If **initial goal conditions** ("after 15:02 KST," "only the payment region ap-northeast-2") are lost, the analysis scope drifts.
  - If **decisive evidence strings** (specific error codes, trace IDs, commit SHAs) are smeared during summarization, the conclusion loses its basis.
- **Environment:** 128K-window models, plus some teams on 32K local models

### Experimental arms

| Arm | Configuration |
|---|---|
| **Baseline (A)** | Simple truncation starting from the oldest messages when the window exceeds 90% (system prompt retained) |
| **Candidate B (Deep Agents-style)** | `trigger=fraction 0.85`, `keep=fraction 0.10` summarization + offload removed originals to `/rca_history/{incident_id}.md` + pre-truncation of tool arguments |
| **Candidate C (Cline + Letta-style)** | Immutable original + sidecar projection. Agentic summarization in normal operation (sliding, latest 30% verbatim, 300-word cap), basic deterministic compaction on overflow. `assertCompactionProgress` progress validation, overflow retry cap of 3 |
| **Hybrid (D)** | C's immutable original, deterministic recovery, and progress validation + B's offload-file re-read tool + the three additions below |

Hybrid D adds the following:

1. **"Pinned facts" block:** The summarization prompt must extract evidence IDs (trace IDs, SHAs, timestamps) into a structured list, and this block is never re-summarized in later summaries.
2. **Browser Use-style one-shot overflow flag:** Regardless of 429 retries, the same overflow triggers compaction only once.
3. **Real-tokenizer-based estimation:** Measure with an actual tokenizer instead of char/4 estimation.

### Metrics

| Metric | How to measure |
|---|---|
| RCA accuracy | Use postmortem reports from 50 past incidents as ground truth; score whether the root-cause component and culprit commit match |
| Initial-constraint violation rate | Number of queries outside the time range or region constraint / total queries |
| Evidence retention rate | Share of evidence IDs cited in the final report that actually exist in the logs (detects hallucinated evidence) |
| Tool re-call rate | Share of duplicate executions of the same query (after normalization) |
| Token cost | Total cost including summarization calls (summarization cost must be included, as in Browser Use's `summaries` aggregation) |
| p95 turn latency | Measured separately for turns where compaction occurred and turns where it didn't |
| Hard-failure rate | Share of sessions terminated by overflow, and number of no-progress errors |

### Falsifiable hypotheses

- **H1:** A (simple truncation) has an initial-constraint violation rate **at least 2× higher** than B, C, and D in sessions of 60+ turns. If the difference is under 20%, reject this and conclude that "pinning the initial goal in the system prompt alone is enough."
- **H2:** B (offload + re-read) lowers the tool re-call rate by **30% or more** relative to C. Reject if the share of cases where the agent actually opened the offloaded file is under 10%. In that case the takeaway is that "a re-read path goes unused unless the prompt steers the agent toward it."
- **H3:** In the 32K local-model environment, C and D (deterministic overflow recovery + progress validation) achieve a hard-failure rate of **0%**, while B fails **5% or more** of the time due to summarization failure or re-overflow. If the opposite result occurs, re-examine the coverage of the progress-validation logic.
- **H4:** D's pinned facts block raises evidence retention by **10 percentage points or more** over C, with a token cost increase **within 15%**. If the cost increase exceeds 15%, rerun the experiment with a variant that caps the pinned block (e.g., 40 items).
- **H5:** Replacing char/4 estimation with a real tokenizer reduces the count of "unnecessary compactions + missed compactions" by **50% or more** in sessions mixed with Korean logs.

---

## 6. Applicability and Remaining Limitations

**Edge cases the open-source projects haven't fully solved**

- **Estimation error:** The char / 4 estimation in Letta and Browser Use is far off for CJK text, base64, and minified JSON. Cline's `MAX_INPUT_UNDERESTIMATE_FACTOR` tries to correct for it but isn't a fundamental fix.
- **Recursive degradation of summaries:** Summarizing a summary again dilutes early decisions at every step. None of the four repos shows a pinned-region policy such as "never re-summarize a previous summary" in the collected data.
- **Unannounced truncation:** Letta's fallback emits a system_alert, but there's no point where the user approves it (HITL).
- **Concurrency:** As with Deep Agents' append to a single session file and Cline's manual `/compact` racing a running turn (which Cline solves with a mutex), compaction is a **write operation and needs concurrency control**.
- **Configuration-combination bugs:** As the Cline PR #10651 review showed, combinations like compaction off + manual `/compact` are easy to miss in a test matrix.

**Production adoption checklist**

1. **Floor check:** Have you measured what percentage of the window the system prompt + tool definitions + pinned memory consume on their own, and does the system **fail explicitly** when they overflow? (No silent truncation.)
2. **Progress validation and limits:** Do you assert that tokens actually decreased after compaction, and do overflow retries have a cap (1–3) and a flag preventing duplicate consumption?
3. **Deterministic recovery path:** Can overflow recovery succeed without any LLM call? And does that path guarantee the latest user turn is kept?
4. **Original preservation and re-read:** Does compaction avoid overwriting the original? Does the summary retain a path (file, ID) that lets the model or an operator find the removed original text?
5. **Observability:** Do you emit compaction events (trigger cause, before/after tokens, strategy, cost) to the UI and logs, and add summarization cost into total cost?

---

## 7. Anticipated Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. "Why not just keep the most recent N messages? Why bother with a summarization LLM call?"**

- **Answer points**
  - Information importance depends on **role, not position (recency)**. Goals and constraints are at the very beginning, evidence is in the middle, and working state is recent.
  - Cutting to the latest N creates a paradox: it discards the most important "opening goal" first.
  - That said, summarization isn't free. It brings cost, latency, and loss of detail.
  - So a practical design splits into three tiers:
    - **Keep the recent span verbatim**, like Letta's 30% `sliding_window` and Deep Agents' `keep=0.10`
    - **Summarize only the older span**
    - **Offload the originals**
  - It's also worth mentioning a staged approach that **tries zero-cost structural truncation first**, like Deep Agents' `TruncateArgsSettings`.

**Q2. "Why not recover from overflow by summarizing with an LLM? Why does Cline allow only basic?"**

- **Answer points**
  - If the recovery path depends on a probabilistic component (an LLM), failure probabilities multiply. The summarization call itself can fail from a timeout, a 429, or overflow in its own input.
  - Letta's mechanism that shrinks the transcript from 120,000 to 2,000 characters in 10 steps is evidence that "the summarizer's input overflows too."
  - So **the last line of defense must be deterministic, and retries must have a cap**.
  - Trade-off: deterministic recovery loses a lot of information, so you need a two-layer structure in which preemptive compaction (pressure) makes overflow itself rare in normal operation.

**Q3. "Storing the compaction result in place of the original is simpler. Why did Cline accept the complexity of a sidecar?"**

- **Answer points**
  - Compaction is a **lossy transformation**, so once you overwrite the original, you can't undo it.
  - Things that are only possible if the original survives:
    - Rollback (checkpoints)
    - Auditing
    - Recompaction with a better strategy
    - Bug reproduction
  - PR #10651 separated "original = canonical, compaction = derived working context." The cost is the **view consistency problem**: you must detect staleness with source-prefix metadata and manage the failure mode where a mismatch regresses to the full history.
  - Explaining this by analogy to a database's base table and materialized view shows depth of thinking.
  - Bonus points for mentioning the compaction on/off + `/compact` combination bug raised in review.

**Q4. "How do you decide between a trigger at 85% and one at 75%?"**

- **Answer points**
  - Work backward from "**the maximum growth in a single turn + output reservation + headroom for the summarization call**."
  - Browser Use's earlier 75% can be presumed to come from the growth spikes of browser tasks, where cell output can jump to 12,000 characters.
  - Deep Agents uses 85%, but separately reserves room for the summary response with `_INPUT_HEADROOM = 0.95` and `_SUMMARY_REPLY_FLOOR = 8192`.
  - If the threshold is too low, compaction happens often, raising cost and latency and accumulating loss of detail. If it's too high, a single large tool result pushes you into the overflow path.
  - Conclusion: rather than a fixed value, **set it from data by measuring the p95 of the tool-result size distribution**, use a fraction instead of an absolute value so it holds up when you swap models, and **always keep a reactive overflow path as a safety net**.
