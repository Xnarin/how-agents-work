---
chapter: "18"
chapter_title: "Streaming UX & Production Gateway"
problem_id: "18-02"
title: "Failover, Cooldown, and Per-Tenant Rate Limits and Budget Control in a Multi-Model Gateway"
repos: [vercel-ai, litellm, mastra, dify]
tags: [retry-after, exponential-backoff, model-fallback, multi-tenant-rate-limit, budget-control, durable-execution]
---

# Chapter 18. Streaming UX & Production Gateway — Problem 02. Failover, Cooldown, and Per-Tenant Rate Limits and Budget Control in a Multi-Model Gateway

> **Core question:** How do you reliably serve real-time multi-step streaming and large-scale multi-model traffic?

## 1. Problem Statement

Multi-model gateway failures rarely look like "one model goes down." In practice, three axes of failure show up tangled together.

**① Transient provider failures (429 / 529 / 5xx / overloaded)**
- At peak hours, a provider returns `429 Too Many Requests` with a `retry-after` header. Anthropic-style providers send an `overloaded` error **in the middle of a stream**.
- Error formats differ per provider. Some nest JSON like `response.error` or `outer.error`; others put the status code only inside the message string. If you can't decide retryability consistently, you end up in one of two failure modes:
  - **Retrying permanent errors (400, 401).** This adds cost and latency for nothing.
  - **Failing immediately on transient errors (503).** This lowers availability.
- If you ignore `retry-after` and retry at a fixed interval, hundreds of workers hit the provider at the same moment, causing a **retry storm (thundering herd)**. You end up keeping an already rate-limited provider blocked for even longer.

**② Fallback and timeout problems in multi-step agent loops**
- A single agent run consists of 10–20 LLM calls. When the primary model times out at step 7, the system has to make three decisions:
  - Retry the same model, or fall back to the next one?
  - If the total execution-time budget is already exceeded, fail the run itself?
  - If the process making these decisions dies from a deploy or crash, can the restarted worker continue with the **same fallback policy**?
- If you retry after partial output has already gone to the client over the stream, the screen renders **duplicate tokens**.

**③ Per-tenant rate limits and budget overruns**
- Multiple teams and virtual keys share the TPM/RPM of a single provider account. When one team monopolizes TPM with a batch job, other teams' real-time requests receive 429s (noisy neighbor).
- Conversely, if you hard-partition fixed quotas per team, nobody can use the spare capacity at 3 a.m.
- When a member exhausts the budget for an expensive model, hard-rejecting the request halts their work. Routing to a cheaper model creates a different problem: the fallback model needs its own budget and access-permission checks.

**Failure scenarios if left unaddressed**

| Symptom | Cause |
|---|---|
| Cost explosion | Retrying permanent errors, no budget control, no budget check on the fallback model |
| p95 latency spike | Accumulated backoff, waiting on `retry-after` values over 60 seconds |
| Reduced availability | No fallback chain; in-flight agent runs lost on process crash |
| Security incident | Virtual keys (Bearer tokens) persisted in logs while recording retry/fallback history |

> ⚠️ **Data scope notice:** The Pass 1 input did not collect any code reference that directly implements "deployment-level cooldown" (excluding a deployment from routing for N seconds after a certain number of failures). The closest evidence to cooldown is the Vercel AI SDK's `retry-after`-respecting logic and Mastra's fallback based on `modelList.enabled` / `maxRetries`. Deployment cooldown is covered in Section 6 as an "area for further investigation."

## 2. Anatomy of Each Open-Source Solution

The four repos handle **different layers** of the same problem.

| Layer | Repo |
|---|---|
| SDK call layer (retry) | Vercel AI SDK |
| Gateway policy layer (tenant limits and budgets) | LiteLLM |
| Agent runtime layer (persisting fallback policy) | Mastra |
| Observability/UI layer (representing retry attempts and protecting secrets) | Dify |

### Approach A. Vercel AI SDK — Normalize errors into "retryability" and use exponential backoff that respects `retry-after`

- **Flow:**
  `Model call fails / in-stream error received` → `normalizeStreamProviderError` extracts message, type, code, and statusCode from the nested payload → retryability determined in the order `explicit flag → message pattern → status code` → `isRetryableError` makes the final decision → `getRetryDelayInMs` computes the delay in the order `retry-after-ms` → `retry-after` → exponential backoff → `retryWithExponentialBackoff` repeats up to `maxRetries` → if all attempts fail, wraps the error in `RetryError` and throws

- **Key implementation details:**
  - **Retry decision (`isRetryableError`)**
    - It only looks at the `isRetryable === true` flag on `APICallError` or `GatewayError`.
    - Application-domain errors can be added to the decision via the `additionalRetryableError` hook.
  - **Stream error normalization (`normalizeStreamProviderError`)**
    - The decision order is:
      1. `explicitRetryability`
      2. `inferExactMessageMetadata`: maps a message of `overloaded` to 503 and `internal server error` to 500
      3. `isRetryableStatusCode`: **408, 409, 429, ≥500** are retryable
    - It only converts well-formed provider errors. Values that are already an `Error`, or are malformed, are left untouched.
  - **Delay calculation (`getRetryDelayInMs`)**
    - For a `GatewayError`, it digs into the response headers on `cause`.
    - It checks `retry-after-ms` first; if absent, it parses `retry-after` as either a number of seconds or an HTTP date.
    - The acceptance condition is `value ≥ 0 && (value < 60_000ms || value < exponential backoff delay)`. If the condition fails, it falls back to exponential backoff.
  - **Defaults**
    - `DEFAULT_INITIAL_RETRY_DELAY_IN_MS = 2000`, `DEFAULT_RETRY_BACKOFF_FACTOR = 2`, `maxRetries = 2`
    - So with no headers, the worst-case extra wait is about 2s + 4s = 6s.
  - **Stream retry**
    - `streamText` hands the retry decision to the user via the `streamRetries` option and returning `{ retry: true }` from the `onError` callback.

- **Implementation code:**
  - [retry-with-exponential-backoff.ts (L10-L66)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/util/retry-with-exponential-backoff.ts#L10-L66): `getRetryDelayInMs`, header parsing and the 0–60s sanity check
  - [retry-with-exponential-backoff.ts (L68-L115)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/util/retry-with-exponential-backoff.ts#L68-L115): `isRetryableError` / `retryWithExponentialBackoffRespectingRetryHeaders`
  - [normalize-stream-provider-error.ts (L9-L94)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/prompt/normalize-stream-provider-error.ts#L9-L94): normalizing nested error payloads
  - [stream-text.test-d.ts (L113-L176)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.test-d.ts#L113-L176): type contract for `streamRetries` + `onError → { retry: true }`

- **Strengths**
  - Absorbs per-provider error formats into a single `StreamProviderError`, so the retry policy is managed in one place.
  - Follows the wait time the server specifies on a 429, which reduces retry storms.
  - Even when routed through the AI Gateway, it traces `cause` headers so the original provider's delay signal isn't lost.
- **Weaknesses**
  - It relies on **exact string matching** such as `overloaded`, so the decision breaks if a provider changes its wording.
  - A `retry-after` over 60 seconds (a long-cooldown signal) is ignored and replaced by backoff. Even if the provider says "come back in 5 minutes," the SDK may knock again a few seconds later.
  - **This layer has no fallback to a different model.** It is limited to retrying the same model.
  - It classifies 409 as retryable, so non-idempotent requests risk being processed twice.
- **Best fit:** When an app server calls multiple providers or the AI Gateway directly and wants to absorb **transient, seconds-scale failures** such as 429s and 5xxs without extra infrastructure.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - Comment at `retry-with-exponential-backoff.ts` L35: *"retry-ms is more precise than retry-after and used by e.g. OpenAI"*. This is the rationale for prioritizing `retry-after-ms`.
    - L68-72 docstring: states that the design makes failures at the **start** of a model call and retryable errors from a "response stream that **has not yet produced output**" share the same definition.
    - L82-84 docstring: rate limit headers are respected only when provided and within a reasonable range (0–60 seconds).
    - `normalize-stream-provider-error.ts` L5-8: only well-formed provider errors are normalized; existing Errors and malformed values are left unchanged.
    - Same file, L96 comment: an Error created in a different JavaScript realm won't be caught by `instanceof`, so a `toString` check is used alongside it.
    - No explicit mention in the collected PR/Issue data (Issue/PR evidence is empty).
  - 🧠 **AI Code Inference:**
    - Limiting retries to "streams with no output yet" appears to be a boundary that prevents **duplicate output** from retrying after partial tokens have reached the client.
    - The three-step "explicit flag → message → status code" inference is a design that **minimizes misjudgment conservatively**: it trusts the signal the provider gave directly and uses inference only as a last resort.
    - The 60-second cap seems to reflect "the practical limit of how long the SDK call layer can hold a request thread while waiting." It implies a division of responsibility: longer cooldowns belong to a higher layer (gateway/router).

### Approach B. LiteLLM — Key > team > model-group limit inheritance, with idle-capacity borrowing applied only at saturation

- **Flow:**
  `Request arrives` → `RateLimitedModel(requested, group).limit_in()`: the requested model name's limit takes priority, otherwise the model group's limit → `inherited_team_model_limit()`: `None` if the key has its own limit, otherwise inherit the team's per-model limit → `borrowing_team_model_limits()` / `borrowing_key_model_limits()`: check whether `'team'`/`'key'` is registered in `priority_reservation_settings.model_limit_borrowing_entities` → `dynamic_rate_limiter_covers()`: check that the group in the router registry has tpm/rpm and that `NativeDynamicRateLimiter` is in `litellm.callbacks` → validate `_max_borrow_multiple()` → `BorrowingTeamModelLimits.borrow_ceiling()` yields the borrowing ceiling = `tpm × multiple`, `rpm × multiple`

- **Key implementation details:**
  - **Limit resolution order**
    - It looks up the model name first, then the model group.
    - On the tenant axis, the rule is "if a key has its own limit, it does not inherit the team's limit." As a result, **the limit of the most specific principal wins.**
  - **Switching to borrowing mode**
    - When borrowing is enabled, the **dynamic limiter enforces the inherited limit at saturation**, not the regular limiter. This means a team can exceed its own limit while spare capacity exists.
  - **Borrowing ceiling**
    - `max_borrow_multiple` is specified through the metadata key `MODEL_LIMIT_MAX_BORROW_MULTIPLE`.
    - It is validated with pydantic to the range `1 ~ MAX_BORROW_MULTIPLE_CEILING(= 1_000_000)`; on failure it **warns and ignores the value rather than raising an exception**.
    - If the ceiling is `None`, it is interpreted as "may borrow up to the model's own limit."
  - **Safe defaults**
    - If any condition fails, it falls back to `NO_BORROWING = BorrowingTeamModelLimits(tpm=None, rpm=None)`.
    - The borrower kinds are `BORROWER_KINDS = ('team', 'key', 'customer_org')`.
  - **Distributed state**
    - According to the architecture summary, rate-limit counters are shared across instances via `DualCache` (in-memory + Redis) and Rust bridge state.
    - Post-hoc cost aggregation is recorded per key, team, and customer by `proxy_track_cost_callback`.

- **Implementation code:**
  - [parallel_request_limiter_v3.py (L1-L5)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L1-L5): Envoy-based, states it is in development
  - [parallel_request_limiter_v3.py (L156-L201)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L156-L201): `RateLimitedModel` / `dynamic_rate_limiter_covers` / `inherited_team_model_limit`
  - [parallel_request_limiter_v3.py (L204-L263)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L204-L263): `BorrowingTeamModelLimits` / `ModelLimitBorrower` / `_max_borrow_multiple`
  - [parallel_request_limiter_v3.py (L274-L314)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L274-L314): `borrowing_team_model_limits` / `borrowing_key_model_limits`

- **Strengths**
  - Limit inheritance rules are explicit, and limit objects are immutable (frozen dataclass), so they are easy to reason about in concurrent environments.
  - Limits are enforced only at saturation, so **idle capacity isn't wasted.**
  - Configuration mistakes don't escalate into outages (fail-soft).
- **Weaknesses**
  - The module docstring itself says *"not yet ready for production"*.
  - For borrowing to actually turn on, the priority settings, tpm/rpm in the router registry, and dynamic limiter callback registration must **all line up**. The configuration surface is wide.
  - A large borrow multiple lets one team monopolize capacity just before saturation.
  - If the callback is missing, it is **silently downgraded** to `NO_BORROWING`, so the operator's intended policy and actual behavior can diverge.
- **Best fit:** A **multi-tenant enterprise gateway** where multiple teams, virtual keys, and customer orgs share the TPM of a single provider account.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - L1-5: *"This is a rate limiter implementation based on a similar one by Envoy proxy. This is currently in development and not yet ready for production."*
    - L213 docstring: *"Inherited team per-model limits the dynamic rate limiter enforces at saturation instead of the regular limiter."*
    - L223 docstring: *"The most the team may use while borrowing, or None when it may borrow up to the model's own limit."*
    - PR #43887: a request that exceeds its budget follows `router_settings.fallbacks`, and **all budget and access rules are re-checked on the fallback model** (details in Section 3).
  - 🧠 **AI Code Inference:**
    - Making limit objects frozen/slots dataclasses seems intended to keep per-request limit values from being shared or mutated across async handlers.
    - Coupling borrowing to the "existence of a dynamic limiter" reads as a safety mechanism. **Without something to measure saturation**, borrowing effectively degrades into unlimited usage.
    - Handling an invalid multiple with a warning instead of an exception is an availability-first choice, avoiding "one gateway config mistake making all traffic return 500."

### Approach C. Mastra — Persist the model fallback chain and timeout budget in a durable snapshot so a run resumes with the same policy after a crash

- **Flow:**
  Inject a `shouldPersistSnapshot` policy into `DurableAgent.createWorkflow` → store `messageListState`, `modelConfig`, `modelList`, `scorers`, `agentVersionId`, and `requestContextEntries` JSON-safely in `durableAgenticInputSchema` → on each step execution, `defaultShouldPersistSnapshot` persists state up to and including `running` → crash → on restart, `recoverActiveRuns` resumes orphaned RUNNING runs, pinning to the version at start time via `agentVersionId` → the `llm-execution` step falls back according to each `modelList` entry's `maxRetries`/`enabled` → on a step timeout, move to the next model; on a total timeout, fail the run via `resolveTotalTimeoutAbort`

- **Key implementation details:**
  - **Persistence policy**
    - `defaultShouldPersistSnapshot` persists all of `workflowStatus ∈ {pending, paused, suspended, running}`.
    - `recovery.durableAgents: 'auto'` turns on recovery at boot.
  - **Fallback chain entry (`SerializableModelListEntry`)**
    - Composed of `{ id, config, maxRetries, enabled }`.
    - "How many times to retry on this model before moving on" and "whether it is disabled" are defined per entry. `enabled: false` can be used like a static manual cooldown switch.
  - **Three-level timeout budget (`SerializableModelSettings.timeout`)**
    - `{ stepMs, totalMs, firstChunkMs }`
    - Exceeding `stepMs` → **fall back to the next model** (a retryable, local failure)
    - Exceeding `totalMs` → **fail the run with no retry or fallback** (global budget exhausted)
  - **Secret separation**
    - `headers` (which can include provider API keys and virtual keys) are **intentionally excluded** from the snapshot and kept only in the in-process `RunRegistryEntry`.
  - **Preventing duplicate execution**
    - Lease and fencing based on `claimWorkflowRunOwnership` and `WORKFLOW_RUN_LEASE_TTL_MS` prevent multiple workers from resuming the same run concurrently.

- **Implementation code:**
  - [durable-loop-builder.ts (L157-L179)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L157-L179): `defaultShouldPersistSnapshot`
  - [durable-loop-builder.ts (L185-L214)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L185-L214): `durableAgenticInputSchema`
  - [types.ts (L117-L129)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L117-L129): `SerializableModelListEntry`
  - [types.ts (L205-L231)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L205-L231): `SerializableModelSettings` (headers excluded, timeout stored)
  - [llm-execution.ts (L132-L147)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/steps/llm-execution.ts#L132-L147): `resolveTotalTimeoutAbort`
  - [workflow.ts (L104-L112)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/workflow.ts#L104-L112): `claimWorkflowRunOwnership` / `WORKFLOW_RUN_LEASE_TTL_MS`

- **Strengths**
  - Multi-step runs interrupted by a deploy or crash resume **from the middle step**. You don't pay again for the tokens of steps 1–6.
  - The fallback chain and timeout budget live in the snapshot, so even when a different worker resumes the run, **the same policy** applies.
  - It semantically distinguishes a step failure from global budget exhaustion, which prevents infinite fallback loops.
- **Weaknesses**
  - Persisting the `running` state at every step increases storage write load.
  - Elements that can't be serialized, such as a toolset's `execute` closures, can't be reconstructed in another process, so they fail explicitly.
  - **This mechanism has no notion of tenant-level rate limits or budgets.**
- **Best fit:** Production agents that mix long-running tool calls, human-approval waits, and multi-worker rolling deployments, where "the process disappearing mid-run" is routine.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - Comment in `durable-loop-builder.ts`: the persistent snapshot supports both `resumeStream()` after a suspend and **boot-time recovery of orphaned RUNNING runs after a process restart**. For the latter, it says the row must actually be recorded as `running` during loop execution (with a comment referencing issue #19056).
    - Comment in the same file: `persistStepUpdate` does not overwrite a suspended/paused snapshot with a later running update, so returning true for running is safe.
    - Comment in `types.ts`: headers are intentionally excluded and stored in the in-process `RunRegistryEntry` so they never touch durable storage.
    - Comment in `llm-execution.ts`: a total timeout must **surface as a run failure**, not a clean abort, and is not subject to retry or fallback. The step budget falls back to the next model.
    - `agentVersionId` is marked in the input data as introduced by #22128.
  - 🧠 **AI Code Inference:**
    - The agent loop sits on top of the workflow engine rather than a separate runtime. This appears designed to reuse persistence, resumption, and distributed execution in one engine, and as a result **the fallback policy itself becomes part of the state**.
    - Separating step and total timeouts encodes the principle "absorb local failures through alternate paths; fail fast on global budget overrun and tell the upstream system (queue, user)."
    - Excluding headers is interpreted as preventing virtual keys or provider keys from lingering in long-term storage, **remaining a leak surface even after key rotation**.

### Approach D. Dify — Project retries and parallel attempts as independent activity snapshots and mask Bearer tokens in persistent records (an adjacent observability-layer solution)

> **Scope note:** Dify's collected mechanism was originally gathered for 18-01 (streaming UX) and does not directly implement gateway fallback or rate limiting. It is covered here only as an operational-observability complement: **"how to tell the attempts apart once a fallback or retry has happened, and how to avoid leaving secrets behind."**

- **Flow:**
  Parse backend tool-stream events into `_ToolStreamPart` (allowlisted fields only) → update `_ToolCallState` (STARTED / RUNNING / SUCCEEDED / FAILED / CANCELLED / NOT_EXECUTED), recording elapsed_time via `stop_clock` on termination → live display uses `_bounded_text` / `_clip`, persistence uses `_PersistenceSanitizer.value` + `_redact_text` → `_fit_text` binary-searches to fit the history byte budget

- **Key implementation details:**
  - **ID scheme:** The activity ID is `<run_id>:<tool_call_id>`. Parallel calls with the same name, or **retry attempts**, are not merged into one.
  - **Size limit:** `_TOOL_FIELD_LIMIT = 16 * 1024`. A call that ends without a result is labeled `_UNFINISHED_TOOL_ERROR = 'Tool call did not return a result.'`.
  - **Persistence sanitization:** `_PersistenceSanitizer` masks secret keys and Bearer tokens, and truncates to `'[truncated]'` at nesting depth ≥ 16.

- **Implementation code:**
  - [tool_activity.py (L108-L125)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L108-L125): `WorkflowAgentToolActivity`
  - [tool_activity.py (L228-L269)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L228-L269): `_PersistenceSanitizer`
  - [tool_activity.py (L307-L316)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L307-L316): `_fit_text`
  - [think_tags.py (L1-L65)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent/think_tags.py#L1-L65): `ThinkStreamState` (relevant to correcting reasoning-model output defects when a fallback switches the model)

- **Strengths**
  - Retries and parallel attempts can be tracked as separate items in the UI and history. You can count "how many fallbacks happened" after the fact.
  - Separating live events from persistent records gives you both real-time behavior and secret protection.
- **Weaknesses**
  - Regex-based masking can miss keys in non-standard formats.
  - It is a purely in-memory projection, so in-flight state is lost on crash. In this respect it is the opposite choice from Mastra.
- **Best fit:** Products where gateway fallbacks and retries are exposed in the user UI or audit logs, and both per-attempt visibility and key-leak prevention are required.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `tool_activity.py` L111-112 docstring: the id is `<backend run_id>:<tool_call_id>`, so parallel same-name calls and retry attempts are not merged.
    - Same file, L3-4: purely in-memory, persists no state, and reads only allowlisted fields.
    - `think_tags.py` L3-6: the problem where a tool call cuts off generation before `</think>`, so the final answer renders as thinking (with a comment linking issue #41558).
    - No explicit mention of gateway fallback or rate limiting in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - Keeping the projection layer purely functional seems intended to use the same logic for real-time events and history reconstruction.
    - From a gateway perspective, it can also be read as defensive normalization that absorbs, at the protocol layer, output-format defects that arise when **models of different families (reasoning ↔ general)** get mixed by fallback.

## 3. Tracing the Issue · PR Decision Process

The only PR in this input directly tied to this problem is **LiteLLM PR #43887**. Mastra PR #31481 deals with passing state between distributed workers. It is the foundation for durable fallback policy to behave consistently across multiple processes, so it is tracked here as a supporting thread.

```mermaid
flowchart LR
  A["Problem raised: cannot separate budgets per team member and per model (PR #43887)"] --> B["Existing limitation: hard rejection is the only option when an expensive model's budget is exhausted"]
  B --> C["Alternative: meter member × model with team_member_model_max_budget"]
  C --> D["Adopted: on budget overrun, move to router_settings.fallbacks + re-check budget and access rules on the fallback model"]
  D --> E["Remaining limitation: the fallback chain depends on router_settings configuration"]
  F["Problem raised: evented agent signals exist only in the calling process's memory (PR #31481)"] --> G["Adopted: MemoryStorage pending-signals contract"]
  G --> H["Remaining limitation: experimental, only in-memory/libsql/pg supported"]
```

**① LiteLLM — [PR #43887: feat(proxy): per-model team member budgets with router fallback](https://github.com/BerriAI/litellm/pull/43887)**
- 📌 **Developer Evidence:**
  - **Problem:** Budgets couldn't be assigned separately per team member and per model, and there was no way to route a member who had exhausted an expensive model's limit to a cheaper model.
  - **Decision:** Introduce `team_member_model_max_budget` to meter members per model within a team. A request that exceeds its budget moves along `router_settings.fallbacks`, and **all budget and access rules are checked again on the fallback model**.
  - **Remaining limitation:** The fallback chain depends on the `router_settings.fallbacks` configuration.
- 🧠 **AI Code Inference:**
  - The key judgment is to "treat a budget overrun as a **routing event, not an error**." Failure fallback (availability) and budget fallback (cost) end up sharing the same `fallbacks` path.
  - Re-checking on the fallback model seems to be an essential guard against bypass paths. Without it, you get "budget overrun → fallback → use of a model the user has no access to," or unbounded exhaustion of the fallback model's budget.
  - Combined with the v3 limiter's "borrowing at saturation," this yields a layering: **limits are flexible (borrowing), budgets are strict (re-check + fallback)**.

**② Mastra — [PR #31481: fix(core,libsql,pg): keep signals of running evented agents in memory storage](https://github.com/mastra-ai/mastra/pull/31481)**
- 📌 **Developer Evidence:**
  - **Problem:** A signal sent to a running evented agent lived only in the memory of the process that called `stream()`, so when a different worker ran the next step, it never saw the signal.
  - **Decision:** Added a pending-signals contract to `MemoryStorage`, including `enqueuePendingSignal` and `claimPendingSignals`. Signals are stored as message rows under the reserved thread id `'mastra-queue:pending:...'`, so wherever the next step runs, it can pick them up.
  - **Remaining limitation:** It is experimental, and only in-memory, libsql, and pg are implemented.
- 🧠 **AI Code Inference:** From the gateway-fallback perspective, this PR teaches one lesson: **"Run state (fallback chain, timeout budget, user-intervention signals) must live in shared storage, not process memory."** When a crash or autoscaling hands a step to a different worker, any policy or signal that existed only in memory silently disappears.

**③ Repos without PR evidence (Vercel AI SDK, Dify)**
- The Vercel AI SDK's retry logic has no Issue/PR evidence in the input. The code comments (L35, L68-72, L82-84) are the only developer evidence.
- Keywords recommended for further investigation:
  - `retry-after-ms`
  - `isRetryable GatewayError`
  - `streamRetries`
  - `normalizeStreamProviderError overloaded`
  - `retry-after 60 seconds cap`
- Deployment cooldown has no code evidence in the input. We suggest tracing Router-related Issues/PRs in the LiteLLM repo using the keywords `cooldown`, `allowed_fails`, `cooldown_time`, and `deployment_cooldown`.

## 4. Technical Comparison and Selection Criteria

| Comparison | Vercel AI SDK | LiteLLM | Mastra | Dify (observability complement) |
|---|---|---|---|---|
| Core mechanism | Error normalization + exponential backoff respecting `retry-after` | Key > team > group limit inheritance + borrowing at saturation, router fallback on budget overrun (PR #43887) | `modelList` fallback chain + three-level timeout persisted in a durable snapshot | Per-attempt `run_id:tool_call_id` snapshots + secret masking on persistence |
| Decision criteria / trigger | `isRetryable` flag → messages like `overloaded` → 408/409/429/≥500 | Model/group tpm/rpm, `model_limit_borrowing_entities`, presence of `NativeDynamicRateLimiter`, `max_borrow_multiple` | `maxRetries` exhausted, `enabled`, `stepMs` exceeded → fallback / `totalMs` exceeded → fail | Tool event state transitions |
| When it runs | Right after a call fails; on stream errors before any output | Request-entry pre_call hook (before routing), post-hoc cost callback | During each LLM step + recovery at boot | On stream receipt and persistence |
| Can it re-reference the original | Resends the same request (stateless) | Reroutes the same request to the fallback model, re-checks budget | Resumes from the middle step via the snapshot's `messageListState` | No (in-memory, truncated at 16KB) |
| Extra LLM call cost | Up to `maxRetries` (default 2) re-calls | One or more fallback model calls; the limiter itself costs nothing | Calls the next model on fallback. On crash recovery, earlier steps aren't re-called, saving cost | None |
| Expected risks / failure modes | Decision failure on wording changes, ignores cooldowns over 60s, 409 duplicate processing, accumulated backoff latency | Silent downgrade to `NO_BORROWING` if the callback is missing, capacity monopolization with large multiples, "not ready for production" | Storage write load, schema version compatibility, duplicate execution or interruption on lease expiry | Masking misses, activity loss on crash |

**Architecture selection guide (If-Then)**

1. **If** a single app server calls providers directly and most failures are seconds-scale 429/503s,
   **Then** start with SDK-layer retry alone, Vercel AI SDK style.
   - However, for non-idempotent calls, consider a custom decision via `additionalRetryableError` that excludes 409.
2. **If** multiple teams and virtual keys share one provider quota and noisy neighbors are the problem,
   **Then** you need LiteLLM-style **gateway-layer limit inheritance + budget fallback**.
   - Turn on borrowing only when the saturation-measuring component (the dynamic limiter) is definitely registered.
   - **Expose limiter downgrades as metrics.**
3. **If** agent runs take several minutes or more and workers disappear through rolling deployments or autoscaling,
   **Then** you need Mastra-style **persistence of the fallback policy**.
   - No matter how smart the gateway is, the policy is meaningless if the process holding the run dies.
4. **If** you observe a `retry-after` over 60 seconds or repeated deployment failures,
   **Then** don't rely on SDK retries; use a **router-layer cooldown** (outside the scope of the input data) to exclude that deployment from routing for a period. Dynamically toggling Mastra's `enabled` is also an alternative.
5. **Hybrid (recommended production setup):**
   - SDK layer: Vercel-style short retries (≤ 60s, only before output)
   - Gateway layer: LiteLLM-style tenant limits and budgets + fallback re-checks
   - Runtime layer: Mastra-style step/total timeout separation + snapshots
   - Observability layer: Dify-style per-attempt IDs and key masking
   - **Multiplying each layer's retry count gives the worst-case call count.** Example: SDK 3 × gateway fallback 2 models × runtime `maxRetries` 2 = 12 calls. Always cap it with the upper layer's `totalMs`.

## 5. If I Applied This to My Project (Experiment Design)

**Scenario: an internal multi-tenant RCA (root cause analysis) agent**

| Item | Details |
|---|---|
| Users | SRE team (real-time incident response), data team (overnight batch reports), about 200 individual dev-team virtual keys |
| Model setup | Tier 1: expensive reasoning model → Tier 2: mid-priced model → Tier 3: low-cost model |
| Run characteristics | Average 12 steps, tool calls for log search and metric queries, average run time 3 minutes |
| Fault injection | ① Tier 1 provider returns 429 + `retry-after: 5` with 30% probability ② 10 minutes of continuous 529/overloaded ③ data-team batch occupies 90% of TPM ④ worker SIGKILL mid-run |

**Experimental groups**

- **Baseline (A):** Single model, 3 retries at a fixed 1-second interval, global rate limit with no tenant distinction, run state in memory.
- **Candidate B (Vercel-style SDK retry):**
  - `isRetryableError` + `normalizeStreamProviderError` normalization
  - Respect `retry-after-ms` / `retry-after` (0–60s), `DEFAULT_INITIAL_RETRY_DELAY_IN_MS = 2000`, factor 2, `maxRetries = 2`
  - Retry only on stream errors before output
- **Candidate C (LiteLLM-style gateway policy):**
  - Key > team > model-group tpm/rpm inheritance
  - SRE team allowed to borrow (`max_borrow_multiple = 2`), data team not allowed
  - On member × model budget overrun, move to Tier 2 via `fallbacks` + re-check budget
- **Hybrid (D):**
  - B's SDK retry + C's gateway policy
  - Mastra-style `modelList` (`maxRetries` 1, `stepMs = 30s`, `totalMs = 300s`) with durable snapshot + lease
  - On receiving a `retry-after` over 60 seconds, switch that model entry to `enabled: false` for N minutes (custom-built cooldown)
  - Dify-style per-attempt ID logging + Bearer masking

**Metrics**
- Run success rate
- RCA accuracy (based on 50 pre-labeled incidents)
- Per-tenant p95 latency
- Total LLM calls and token cost per run
- Number of 429 responses sent to the provider (retry-storm indicator)
- Tokens re-consumed on resume after a crash
- Number of key exposures in logs

**Hypotheses (falsifiable)**

- **H1 (respecting retry-after):** Under fault injection ①, B reduces retry requests sent to the provider by **at least 40%** compared to A, while keeping run success rate at or above A's.
  - **Falsification condition:** Reject if the reduction in retry requests is under 20%, or the success rate falls below A's.
- **H2 (limits of the 60-second cap):** Under fault injection ② (10 minutes of continuous failure), B's run success rate shows **no significant difference** from A's (±5 percentage points), and D achieves **90% or higher** thanks to fallback.
  - **Falsification condition:** If B alone reaches 85% or more, revisit the premise that "SDK retries can't ride out prolonged outages."
- **H3 (tenant isolation):** Under fault injection ③, the SRE team's p95 latency in C/D stays **within 1.3×** of the no-load baseline, while A degrades to **3× or more**.
  - **Falsification condition:** If C also exceeds 1.5×, conclude that the borrowing policy fails to protect real-time tenants. In that case, first check for a `NO_BORROWING` downgrade.
- **H4 (quality cost of budget fallback):** The drop in RCA accuracy for runs handled by the Tier 2 model via budget fallback is **within 10 percentage points**.
  - **Falsification condition:** If the drop exceeds 10 percentage points, offer the SRE team a separate "queue and wait for the Tier 1 model" option instead of fallback.
- **H5 (durable recovery):** Under fault injection ④, D's resumed runs consume **at least 60% fewer** re-consumed tokens than A, which reruns from scratch, and there are **zero** duplicate executions caused by leases.
  - **Falsification condition:** If even one duplicate execution occurs, redesign the relationship between `WORKFLOW_RUN_LEASE_TTL_MS` and the maximum step execution time.

## 6. Applicability Conditions and Remaining Limitations

**Edge cases the open-source projects haven't fully solved**

- **Failures after partial output:**
  - The Vercel AI SDK defines only "streams that have not yet produced output" as retryable.
  - If the connection drops after 300 tokens have already reached the user's screen, the input data contains no standard solution for whether to continue the output or regenerate it entirely.
- **Long cooldown signals:**
  - A `retry-after` over 60 seconds is replaced by backoff at the SDK layer.
  - The collected code contains no path for passing this signal up to a higher-level router's deployment cooldown.
- **Silent policy downgrade:**
  - LiteLLM borrowing falls back to `NO_BORROWING` if any one condition is missing, and an invalid multiple only leaves a warning.
  - This is good for availability, but operators have a hard time noticing the policy mismatch.
- **Multiplicative blow-up across retry layers:** If SDK retries, gateway fallback, and runtime `maxRetries` each operate independently, the worst-case call count and cost multiply. Without a global budget (`totalMs`, a per-run cost cap), costs explode during an outage.
- **Output compatibility between fallback models:** Mixing reasoning and general models changes output formats such as `<think>` tags and tool-call formats. Corrections like Dify's `ThinkStreamState` are needed, but they can't absorb every format difference.

**Production adoption checklist**

1. **Is the retry decision table explicit?**
   - Verify that 408/429/5xx/overloaded are fixed as retry and 400/401/403 as fail-fast.
   - Verify that idempotency-sensitive codes such as 409 are excluded appropriately for your domain.
   - For message-string matching rules, verify there is a regression test that detects provider wording changes.
2. **Have you computed the product of per-layer retry caps and set a per-run global cap smaller than it?**
   - You need a cap like Mastra's `totalMs` that "fails without fallback when exceeded."
3. **Does the fallback path re-check budgets and access permissions?**
   - As in PR #43887, the fallback model must pass all rules again.
4. **Do you expose the actual active state of limiters and borrowing policy as metrics?**
   - Examples: per-tenant `effective_limit`, `borrowing_active`, a `NO_BORROWING` downgrade counter.
5. **Do secrets never reach the persistence layer?**
   - Verify that headers are excluded from snapshots, as in Mastra.
   - Verify that Bearer/key masking is applied when persisting logs and history, as in Dify, and that a scanner exists to detect masking misses.

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. You said to respect the `retry-after` header, so why does the Vercel AI SDK ignore values over 60 seconds? Isn't that defying the provider's signal?**
- **Thinking point:** Answer in terms of "which layer is responsible for waiting."
  - SDK retries wait while holding the request handler (the user's HTTP connection, the stream). Block for more than 60 seconds and you hit client timeouts, connection exhaustion, and user drop-off first.
  - So the SDK should absorb only short transient failures, and long cooldowns are better respected by **the router layer excluding the deployment**.
- **Trade-off:**
  - With only a 60-second cap and no upper-layer cooldown, you may keep hammering the provider and prolong the block.
  - It's good to add that you need to design an "event that propagates over-cap `retry-after` values upward."

**Q2. Is falling back to a cheaper model instead of rejecting a user who exceeded budget (LiteLLM PR #43887) always the right call?**
- **Thinking point:** Spell out the trade-off between availability and quality/cost control.
  - Fallback preserves business continuity, but in **domains where quality is the product**, such as RCA or legal work, a low-quality answer can be worse than a rejection.
  - If you **don't re-check** budget and access rules on the fallback model, the budget policy is neutralized.
- **Answer structure:**
  - Make a `fallback | queue | reject` policy selectable per tenant and task type.
  - Expose the "fallback model" in response metadata.
  - Track quality metrics for fallback responses separately (H4 in Section 5).

**Q3. If you choose "borrowing that enforces only at saturation" instead of a fixed per-team split, what new failures appear?**
- **Thinking point:** It is a trade-off between idle-capacity utilization and isolation guarantees.
  - Borrowing eliminates wasted capacity in the early hours, but it depends heavily on the **component that measures** saturation.
  - This is why LiteLLM ties borrowing to the presence of `NativeDynamicRateLimiter`. Without a measuring component, borrowing becomes unlimited usage.
- **Failure mode examples:**
  - During the delay in detecting saturation, the borrowing team grabs capacity in a burst, and the real-time team gets 429s.
  - A missing callback silently downgrades to `NO_BORROWING`.
- **Mitigations:**
  - Set `max_borrow_multiple` conservatively.
  - Give the real-time team a minimum guaranteed reservation.
  - Monitor downgrades and borrowing-active state with metrics.

**Q4. The gateway already has fallback. Do we really need to persist `modelList` fallback and timeouts in the agent runtime like Mastra? Isn't that redundant?**
- **Thinking point:** The two fallbacks differ in the **scope of state**.
  - Gateway fallback is scoped to a **single HTTP request**.
  - An agent run is **long-lived state**: 12 steps, 3 minutes. The gateway doesn't know "which step this run is on and how much of the total budget remains."
  - The distinction between `stepMs` (fall back to the next model) and `totalMs` (fail the run with no fallback) is a judgment that can only be made at the run level.
  - When the process dies, the fallback policy in memory dies with it, so snapshot persistence is needed. This is the same reason PR #31481 moved signals into shared storage.
- **Trade-off:**
  - A `running` snapshot at every step increases storage write load and creates a burden of managing schema version compatibility.
  - A misconfigured lease TTL causes duplicate execution.
  - So it helps to offer a **run-cost-based criterion**: "if runs are short and cheap to re-execute, gateway fallback alone is enough; if runs are long and expensive, you need runtime persistence."
  - If you use both layers, also stress that the product of retry counts must be capped by `totalMs` and a per-run cost cap.
