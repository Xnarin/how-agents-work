---
chapter: "12"
chapter_title: "Observability"
problem_id: "12-02"
title: "Diagnosing Latency, Errors, and Per-Prompt-Version Quality Regressions in Production Agents"
repos: ["phoenix", "langfuse", "adk-python", "openai-agents-python"]
tags: ["OpenTelemetry", "span-query-DSL", "online-evaluation", "trace-integrity", "ingestion-latency", "cost-attribution"]
---

# Chapter 12. Observability — Problem 02. Diagnosing Latency, Errors, and Per-Prompt-Version Quality Regressions in Production Agents

> **Key question:** How do you trace the cause of a failure?

## 1. Problem Statement

Once a production agent accumulates thousands to tens of thousands of runs per day, the first question in incident response shifts from "what failed?" to "**which population got worse, and since when?**" These are the questions you actually face:

- **Latency:** p95 response time has doubled. Is the LLM call slower, is a specific tool (such as an MCP server) slower, or is a subagent handoff stuck in a loop?
- **Errors:** Does the same tool-argument pattern fail repeatedly? You also need to tell whether an error ends at a single span or fails the entire trace.
- **Per-version quality regression:** User complaints rose after prompt v12 shipped, yet error codes are unchanged. Output-quality degradation is only visible if you attach an evaluation signal such as LLM-as-judge.

Left unaddressed, the failure modes compound:

1. **Corrupted trace trees:** If context leaks in async streaming, later spans get attached as children of spans that have already ended. Even if you find the "slow span," the latency is attributed to the wrong parent and you end up fixing the wrong cause.
2. **Observation lag:** If the ingestion pipeline runs minutes behind, the data is not yet visible when you make the rollback decision.
3. **Unfilterable data:** If you only have span-level search and no **trace-level query** such as "traces with at least 2 error spans and total cost above $0.5," you are left scanning thousands of traces by eye.
4. **No quality signal:** Quality regressions that are not errors stay invisible unless you run evaluations separately. Even then, if you cannot observe "why this session was not evaluated," coverage erodes silently.

The four open-source projects in this chapter solve **different layers** of this problem.

| Repo | Layer it covers |
|---|---|
| Phoenix | Storage, querying, online evaluation |
| Langfuse | Ingestion latency |
| Google ADK | Tree integrity at instrumentation time |
| OpenAI Agents SDK | Framework-built-in span hierarchy |

## 2. Dissecting How Each Open-Source Project Solves It

### Approach A. Arize Phoenix — "Persist spans in SQL, and make quality regressions queryable with a trace-level DSL and quiet-period online evaluation"

Phoenix covers the broadest part of this problem. We break it into three sub-mechanisms below.

#### A-1. Buffered `Tracer` + detached OTel context → persisting traces and costs of internal LLM calls

- **Flow:** Create `Tracer(span_cost_calculator=...)` → attach a clean Context via `detached_otel_context(parent_context)` → `llm_client.chat_completion_create(tracer=tracer, otel_context=...)` creates spans → they accumulate in `_BufferedSpanExporter.export` → `tracer.get_db_traces(project_id)` → `session.add_all(db_traces)` → emit `SpanInsertEvent` → `SpanCostSummaryByExperimentDataLoader` aggregates cost per experiment
- **Key implementation details:**
  - Each job gets a dedicated `TracerProvider` configured with `SpanLimits(max_span_attributes=100_000)`. With OTel's default limit of 128, the message-history attributes of a long multi-step conversation would be **evicted**.
  - `shutdown_on_exit=False` keeps process-exit hooks from touching the per-job providers.
  - `_BufferedSpanExporter` accumulates finished spans in a lock-protected in-memory list. It skips the OTLP → BulkInserter ingestion path, building trace, span, and span_cost models directly and writing them to the DB in one go.
  - It separates the server APM plane (`_SERVICE_NAME = 'arize-phoenix-server'`) from the OpenInference plane. `_ProviderSpanRegistry` precomputes the set of ancestor span_ids in `on_start`, so `is_descendant` is answered in O(1).
  - `SpanCostSummaryByExperimentDataLoader._load_fn` joins on `ExperimentRun.trace_id = Trace.trace_id` and SUMs SpanCost cost and tokens. This lets you re-aggregate **cost per experiment (= prompt/model variant)** after the fact.
- **Implementation code:**
  - [tracers.py (L65-L80)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L65-L80) — `detached_otel_context` / `extract_otel_context`
  - [tracers.py (L83-L105)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L83-L105) — `_BufferedSpanExporter`
  - [tracers.py (L133-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L133-L185) — `Tracer`
  - [telemetry.py (L1-L20)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L1-L20) — two-plane design docstring
  - [telemetry.py (L149-L201)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L149-L201) — `_ProviderSpanRegistry`
  - [subscriptions.py (L112-L169)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/subscriptions.py#L112-L169) — `_stream_single_chat_completion`
  - [span_cost_summary_by_experiment.py (L21-L57)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/dataloaders/span_cost_summary_by_experiment.py#L21-L57) — per-experiment cost summation

#### A-2. Span/trace expression filter DSL

- **Flow:** The user enters a Python expression → it is compiled to SQL → filtering runs on DB-computed fields such as `latency_ms` and on cast custom attributes → trace-level aggregates (`error_count`, `total_cost`, `tool_span_count`) and hierarchical quantifiers (`any(s.parent_span ...)`) apply
- **Key implementation details:** Two PRs built the backbone of this feature (details in Section 3).
  - PR #2911 turned `latency_ms` into a DB-computed field and introduced `str()/float()/int()` casts for custom attributes.
  - PR #14973 extended the same grammar to trace fields.
  - With this DSL, a repeated-failure pattern like "**traces that have errors and more than 5 tool spans**" can be filtered in a single line.

#### A-3. Span- and session-level online evaluation queue (quality-regression detection)

- **Flow:** Ingest spans → update `project_sessions.last_span_ingested_at` once per batch, monotonically increasing → `SpanEvaluationProducer` / `SessionEvaluationProducer` create idempotent jobs keyed on eligible criteria and a configuration fingerprint → for sessions, schedule only after `evaluationDelaySeconds` has elapsed and `content_complete` is confirmed → `EvaluationConsumer` claims the job → session hydration (first root span per trace, up to 1,000 traces) → run the evaluator → publish the result as a session annotation → close the evaluate-once key
- **Key implementation details:**
  - `DEFAULT_EVALUATION_DELAY_SECONDS = 300`, `MINIMUM_EVALUATION_DELAY_SECONDS = 10`. Spans are evaluated as soon as they arrive, so a delay value of 0 is stored for them.
  - `EvalWorkStatus` has 10 states: `PENDING/RUNNING/DONE/ERROR/FAILED/EXPIRED/DROPPED/CONTENT_LOST/FILTERED_OUT/SAMPLED_OUT`. **Even the reason a job was not evaluated is recorded as a state.**
  - The implementation version of builtin evaluators is part of the fingerprint, so changing an evaluator's implementation automatically schedules re-evaluation.
  - Concurrency is controlled by `PHOENIX_ONLINE_EVAL_MAX_EVALUATOR_CONCURRENCY`, and session evaluation is enabled with `PHOENIX_ONLINE_EVAL_SESSION_ENABLED`.
- **Implementation code:**
  - [models.py (L222-L243)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/db/models.py#L222-L243) — `EvalWorkStatus` / `EvaluationTarget` / delay constants
  - [app.py (L175-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/app.py#L175-L185) — wiring producers and consumers
- **Strengths:**
  - Latency (`latency_ms`), errors (`error_count`), cost (`total_cost`), and quality (annotations) all live in the **same SQL store**, enabling cross-queries.
  - Per-experiment cost aggregation enables comparison across prompt/model variants.
  - Reasons for skipped evaluation (`SAMPLED_OUT`, `CONTENT_LOST`) are observable.
- **Weaknesses:**
  - Because it is buffer-based, splitting a trace across multiple `get_db_traces` calls corrupts the cumulative counts.
  - If a stream is cut mid-way, spans accumulated in the buffer may never be written.
  - Sessions are evaluate-once, so later activity does not trigger re-evaluation (deferred to #14903).
  - Evaluation of TRACE targets is not yet supported.
  - SQLite and PostgreSQL differ in `LIKE` case handling and latency values.
- **Best fit:** When you need to tie dataset-based experiments and production online evaluation together in the same UI and DB, and answer "which variant got worse in quality or cost?" with a query.
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - telemetry.py docstring: The upstream `BaseInstrumentor` is a process-global singleton. Calling `uninstrument()` therefore removes listeners globally, which breaks embedded `launch_app` sessions and multi-engine setups. It runs two planes, server APM and in-process OpenInference, on the same event loop, and the docstring also notes that `detached_otel_context()` swaps the ambient Context while OpenInference is running.
    - tracers.py comment (around L176-179): States that the default limit of 128 was raised so the full message history of a long multi-step conversation is not evicted.
    - `Tracer` docstring: Warns against splitting a trace across multiple `get_db_traces` calls, since cumulative counts are based on the buffer.
    - models.py comment (L238-239): States that traces and sessions get a quiet period, while spans are evaluated on arrival and store 0.
    - The decisions in PR #14460 / #14467 / #14501 are summarized in Section 3.
  - 🧠 **AI Code Inference:**
    - Buffering in memory and saving in one batch bypasses the BulkInserter. As a result, it is easier to link experiment runs and traces within the same transaction context, and the `ExperimentRun.trace_id` join holds deterministically.
    - The WeakKeyDictionary in `_ProviderSpanRegistry` looks like a defensive choice so memory does not leak even if an `end()` call is missed.
    - For conversational agents with no session-end signal, the heuristic "if it's quiet for 300 seconds, it's over" is a pragmatic compromise.
    - Refining `EvalWorkStatus` is a design that makes **evaluation coverage itself an observable**.

### Approach B. Langfuse — "Route the ingestion path by signal to eliminate observation lag (~10 minutes)"

- **Flow:** Receive an OTLP batch → `checkHeaderBasedDirectWrite()` → (if not satisfied) `isOtelDirectWriteOrgCutoffConfigured()` → `batchContainsLangfuseScope()` → `isProjectOrgPastOtelDirectWriteCutoff()` looks up `orgCreatedAtCache` (on a miss, an indexed read from Postgres) → if `orgCreatedAt >= cutoff` in `isOrgPastOtelDirectWriteCutoff()`, select the `direct_org_cutoff` path
- **Key implementation details:**
  - There are five write paths: `OtelWritePath = 'dual' | 'direct_header' | 'direct_env' | 'direct_scope' | 'direct_org_cutoff'`. On `dual` (writing to both the legacy path and the events table), data appears in the events table **up to ~10 minutes late**.
  - The header condition is `x-langfuse-ingestion-version >= 4`, or an SDK version of python>=4.0.0 / javascript>=5.0.0.
  - `batchContainsLangfuseScope` scans the `scopeSpans` of every `resourceSpan` in the batch. This identifies batches forwarded by a collector that mix SDK traffic with generic OTel traffic; if a Langfuse SDK scope is present, the existing path is kept.
  - `ORG_CREATED_AT_CACHE_TTL_MS = 60 * 60 * 1000` (1 hour), `orgCreatedAtCache max = 10_000`. If date parsing fails, the NaN comparison evaluates to false and the code **safely falls back to the existing path**.
  - The cutoff date is set via `LANGFUSE_MIGRATION_V4_OTEL_DIRECT_WRITE_ORG_CREATED_CUTOFF` (ISO date, Cloud only).
  - Architectural context: the overall flow is OTel ingestion → Redis queue → ClickHouse append-only, with the latest event merged via `LIMIT 1 BY id`. LLM-as-a-Judge evaluation traces are isolated under a `langfuse-` environment prefix, which prevents the infinite loop of evaluations spawning evaluations.
- **Implementation code:**
  - [otelIngestionQueue.ts (L172-L190)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L172-L190) — `batchContainsLangfuseScope`
  - [otelIngestionQueue.ts (L213-L263)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L213-L263) — `isOrgPastOtelDirectWriteCutoff`
  - [otelIngestionQueue.ts (L230-L242)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L230-L242) — `orgCreatedAtCache`
- **Strengths:**
  - New users who rely only on the standard OTel SDK see their data immediately.
  - Existing users keep their path unchanged, so the migration has zero downtime.
  - The routing decision is a local cache lookup, so overhead is negligible.
- **Weaknesses:**
  - Cohorts are split by signup date alone rather than by an organization column, which limits precision.
  - A stale cache can send traffic down the other path for up to 1 hour.
  - Self-hosted deployments can only switch per deployment, via `LANGFUSE_MIGRATION_V4_NATIVE_OTEL_BEHAVIOUR`.
- **Best fit:** SaaS observability platforms that must run old and new paths in parallel during a storage-schema migration, and where the observability gap of **"my data doesn't show up right after deployment"** is fatal.
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - otelIngestionQueue.ts comment (around L192-211): "Organizations created after the cutoff are force-enabled for the v4 preview and read only from the events table. Taking the dual-write path without the `x-langfuse-ingestion-version: 4` header shows up with up to ~10 minutes of delay — a broken first experience."
    - Cache comment (L230-235): "An organization's signup date does not change, and the project → organization mapping changes only through the rare `projects.transfer`. Stale entries self-correct within the TTL, and since this is a routing hint where data reaches both destinations, it is acceptable."
    - The collected PR/Issue data contains no explicit mention.
  - 🧠 **AI Code Inference:**
    - The priority order of header → scope → organization date is a gradual-migration strategy that protects the user experience even in the transition period when SDK adoption is low.
    - Because of the invariant that "the data reaches its destination on either path," the code can give up cache accuracy in favor of availability. From a diagnostics perspective, this reads as **a case of treating data freshness as an SLO**.

### Approach C. Google ADK (Python) — "Pair attach/detach at every async-generator boundary to preserve trace-tree integrity"

- **Flow:** On scope creation, hold the OTel context **only as a value** (no attach) → `stream_in_scope._drive(step)`: `attach(active_ctx)` → await → save the current context back to `active_ctx` → `detach` → exceptions from the consumer side are stored in `pending` and delivered via `athrow` on the next drive → in `finally`, `closing.__aexit__` also runs inside the scope's context → on exception, `_recording_span` records `record_exception`, `ERROR_TYPE`, and `StatusCode.ERROR`, then calls `span.end()`
- **Key implementation details:**
  - The core pitfall: if you hold an attach token across a yield, detach runs in a different context. In that case `context_api.detach` does not raise; it only logs "Failed to detach context." As a result, **every subsequent span hangs under a span that has already ended.** In latency diagnosis this shows up as "the slow span has the wrong parent," which makes it the hardest to find.
  - The fix: pair attach/detach once per `__anext__`. The teardown path (`closing.__aexit__`) also runs inside the scope, so nested scope exits and `after_agent` callback spans stay in the same trace.
  - Privacy controls are split in two. `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` is the switch that turns off recording of PII attributes, and `ADK_CAPTURE_MCP_HTTP_BODIES` is the switch for capturing MCP HTTP bodies, off by default.
  - MCP-related: `MCP_SESSION_ID = 'mcp.session.id'`, experimental event `adk.experimental.mcp.http.client.response.end`, session `_SESSION_IDLE_TTL_SECONDS = 900.0`, `_SESSION_USE_PIN_WARN_SECONDS = 4 * TTL`.
- **Implementation code:**
  - [_instrumentation.py (L72-L111)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L72-L111) — `_using` / `_recording_span`
  - [_instrumentation.py (L117-L189)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L117-L189) — `stream_in_scope`
  - [tracing.py (L15-L22)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L15-L22) — principle of focusing on higher-level components
  - [tracing.py (L121-L158)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L121-L158) — PII/HTTP-body opt-in constants
  - [mcp_session_manager.py (L159-L184)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_session_manager.py#L159-L184) — `create_mcp_http_client`
- **Strengths:**
  - Even while streaming, agent → LLM → tool → subagent stays in a single tree, so latency attribution is accurate.
  - Exceptions are recorded consistently as span status.
  - Consent for content capture and consent for HTTP payloads are separate.
- **Weaknesses:**
  - If users attach context directly in a custom agent, the same bug comes back.
  - HTTP calls in MCP SDK 2.x (httpx2) combinations are not traced.
  - Storage, querying, and evaluation are left to an external backend (Cloud Trace, etc.).
- **Best fit:** Multi-agent systems that stream responses, are debugged through an OTel backend, and suffer from traces that "sometimes attach strangely."
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `stream_in_scope` docstring: "context_api.detach does not raise on that; it logs Failed to detach context and carries on, leaving the scope's span attached to the consumer's context for good, so everything traced there afterwards is parented to a span that has already ended."
    - tracing.py NOTE: States that what ADK records should focus on "higher-level framework components that the SDK cannot observe."
    - tracing.py comment: "agreeing to record prompt content is not the same decision as agreeing to export raw HTTP payloads."
    - mcp_session_manager.py: "Until an httpx2 instrumentor exists, 2.x goes untraced rather than broken."
    - The collected PR/Issue data contains no explicit mention.
  - 🧠 **AI Code Inference:**
    - Carrying the context as a value instead of holding an attach token is a decision that accounts even for asyncio generator finalizer paths. It prioritizes **tree integrity** over the cost of attaching/detaching on every drive.
    - "Untraced rather than broken" is the principle that observability must never break the execution path.
    - The `adk.experimental.*` namespace leaves room to swap in the standard semconv later without breaking changes.

### Approach D. OpenAI Agents SDK — "Build the agent/task/turn/function/handoff span hierarchy into the Runner and attach usage and errors to spans"

- **Flow:** Start the run trace with `TraceCtxManager` + `create_trace_for_run` → if `include_task_and_turn_spans(config)` is True, create `task_span` and `turn_span` → model calls use `response_span`, tools use `function_span`, guardrails use `guardrail_span`, handoffs use `handoff_span` → errors are attached via `SpanError` / `_error_tracing`, usage via `attach_usage_to_span` → in debug logs, `_tools_for_logging` masks MCP `authorization`/`headers` as `'[REDACTED]'`
- **Key implementation details:**
  - The default limit of the turn loop is `DEFAULT_MAX_TURNS = 10`. With `turn_span`, you can see directly from spans "on which turn latency or tokens blew up."
  - `TracingConfig.include_task_and_turn_spans` is True when omitted.
  - `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA` defaults to `'true'`, so you must explicitly turn it off in production.
  - Handling of large fields: the Codex extension truncates fields matching `SPAN_TRIM_KEYS = ('arguments','command','output','result','error','text','changes','items')` to `span_data_max_chars = 8192`.
- **Implementation code:**
  - [config.py (L6-L18)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/tracing/config.py#L6-L18) — `TracingConfig`
  - [run_config.py (L53-L56)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L53-L56) — `_default_trace_include_sensitive_data`
  - [run.py (L199-L211)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run.py#L199-L211) — span-creator imports
  - [openai_responses.py (L190-L200)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/models/openai_responses.py#L190-L200) — `_tools_for_logging`
  - [codex_tool.py (L63-L72)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/extensions/experimental/codex/codex_tool.py#L63-L72) — `SPAN_TRIM_KEYS`
- **Strengths:**
  - The framework enforces spans at semantic boundaries (turns, handoffs, guardrails), so failure points show up in the tree without users writing any instrumentation code.
  - Usage is attached to spans, enabling per-turn cost diagnosis.
- **Weaknesses:**
  - The sensitive-data default is true.
  - Automatic parent linking to the application's OTel context is deferred, so traces do not automatically connect to upstream web-server traces.
  - There is no storage, query, or evaluation layer.
- **Best fit:** Production environments with complex handoff, guardrail, and tool chains in multi-agent systems, where you need to see quickly "which step failed."
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - openai_responses.py L191 docstring: "Leave wire payloads intact when redacting hosted MCP credentials for debug logs."
    - PR #5513: "Processor failures report delivery loss while preserving agent results. Credentials stay out of lifecycle records and saved Session state."
  - 🧠 **AI Code Inference:**
    - Making `turn_span` optional is a trade-off between the overhead of a larger span count and fine-grained diagnosis.
    - Reporting processor failures only as "delivery loss" isolates the observability path from the execution path. It is the same philosophy as ADK's "untraced rather than broken."

## 3. Tracing the Issue and PR Decision Process

### 3-1. Phoenix: Evolution of the filter DSL (span → SQL → trace)

```mermaid
flowchart LR
  A["PR #1235: introduce span streaming/filtering/export"] --> B["PR #2911: move DSL to the SQL persistence layer"]
  B --> C["Limits: inconsistent JSON paths, DB dialect differences"]
  C --> D["latency_ms computed field + str/float/int casts"]
  D --> E["PR #14973: trace-level DSL - error_count, total_cost, any quantifier"]
  E --> F["Remaining limits: ambiguous annotations target, SQLite LIKE case handling"]
```

- [PR #1235](https://github.com/Arize-ai/phoenix/pull/1235) — feat(trace): span streaming, filtering, and exporting
  - 📌 **Developer Evidence:** Bundled the requests in #1234, #1242, and #1198 to introduce span streaming, filtering, and export. The body contains no detailed design explanation.
  - 🧠 **AI Code Inference:** Early on, "filtering and pulling out collected spans" appears to have been the smallest unit of diagnosis.
- [PR #2911](https://github.com/Arize-ai/phoenix/pull/2911) — feat(persistence): span query DSL with SQL
  - 📌 **Developer Evidence:** Moving filtering to the SQL layer exposed inconsistent attribute JSON paths and differences between DB dialects. In response, they turned `latency_ms` into a DB-computed field and introduced `str()/float()/int()` casts. The remaining limitations they listed were subtle differences in SQLite latency values, case-insensitivity of `LIKE`, and unresolved special-character escaping.
  - 🧠 **AI Code Inference:** Moving from in-memory filtering to SQL filtering lets DB indexes handle "top N slowest spans" across thousands to millions of spans. The cost is that **the same query can return different results on different backends**.
- [PR #14973](https://github.com/Arize-ai/phoenix/pull/14973) — feat(traces): expression filter DSL
  - 📌 **Developer Evidence:** Span and session filters existed, but trace-level queries did not. The same Python expression grammar was compiled against trace fields, supporting the `error_count`, `total_cost`, and `tool_span_count` aggregates and the `any(s.parent_span ...)` hierarchical quantifier. In review, a naming concern was raised that `annotations` is ambiguous between trace annotations and span annotations.
  - 🧠 **AI Code Inference:** "Repeated failure patterns" usually show up not in a single span but in the **shape of a trace** (too many tool calls, retry loops after errors). That is why the trace-aggregation DSL looks like the step that most improves diagnostic productivity.

### 3-2. Phoenix: Session online evaluation (quality-regression detection pipeline)

```mermaid
flowchart LR
  A["Problem: online evaluation has no durable coordination mechanism"] --> B["PR #14460: leased cursor + idempotent jobs + fingerprint"]
  B --> C["PR #14467: 300s quiet delay + content_complete + evaluate-once"]
  C --> D["PR #14501: shared claim-to-terminal execution for SPAN/SESSION"]
  D --> E["Remaining limits: re-evaluation deferred to #14903, TRACE target unsupported"]
```

- [PR #14460](https://github.com/Arize-ai/phoenix/pull/14460) — feat(online-eval): session eval queue
  - 📌 **Developer Evidence:** Introduced a leased-cursor watermark and an idempotent unit of work, and included the builtin implementation version in the fingerprint. Session liveness writes are isolated with a savepoint, so a failure does not roll back already-inserted spans. `evaluation_delay_seconds` and the session job table were split out into #14467.
  - 🧠 **AI Code Inference:** This is fault isolation that keeps a failure in an evaluation add-on from turning into loss of primary data (spans).
- [PR #14467](https://github.com/Arize-ai/phoenix/pull/14467) — feat(online-eval): session evaluation sweep and evaluation-delay API
  - 📌 **Developer Evidence:** Adopted a default 300-second / minimum 10-second quiet delay, the `content_complete` condition, and the evaluate-once contract. After review, they reworked it into a `last_activity_at` and `evaluated_through` watermark structure, and benchmarked the ingestion cost at **about 1% in the worst case**. Re-evaluation and revision fencing were deferred to #14903, and sessions governed by filters or sampling were excluded from the sweep.
  - 🧠 **AI Code Inference:** Because the change adds writes to the ingestion hot path, they proved the performance regression with numbers before merging. In effect, they observed the overhead of the observability feature itself.
- [PR #14501](https://github.com/Arize-ai/phoenix/pull/14501) — feat(online-eval): execute session evaluations
  - 📌 **Developer Evidence:** Unified SPAN and SESSION so they share the same claim-to-terminal execution path. A session job is claimed, goes through hydration (first root span per trace, up to 1,000 traces), runs the evaluator, publishes the result as a session annotation, and closes the evaluate-once key, progressing to a terminal state in that order. Failures remain as separate states such as `ERROR`/`FAILED`, and content loss as `CONTENT_LOST`.
  - 🧠 **AI Code Inference:** Building a separate executor per target type easily produces an asymmetry where "span evaluations are retried but session evaluations silently vanish." A shared claim-to-terminal contract enforces the invariant that **every job must end in some terminal state**. Thanks to this invariant, you can detect a collapse in evaluation coverage just by looking at the `EvalWorkStatus` distribution. The missing TRACE target is presumably because no agreement has yet been reached on the quiet-period rule that decides when a trace "ends."

### 3-3. Cross-repo convergence: "Observability must not break execution"

The four repos cover different layers, but when you lay their decision rationales side by side, they converge on the same principle.

```mermaid
flowchart LR
  A["Risk: observability failure spreads into execution failure"] --> B["ADK: httpx2 is untraced rather than broken"]
  A --> C["OpenAI SDK PR #5513: processor failures reported only as delivery loss"]
  A --> D["Phoenix PR #14460: liveness writes isolated by savepoint"]
  A --> E["Langfuse: data reaches both paths even if cache is stale"]
  B --> F["Shared principle: isolate observability-path failures from primary data and results"]
  C --> F
  D --> F
  E --> F
  F --> G["Cost: observability gaps appear silently → coverage and freshness must be observed as separate metrics"]
```

- 📌 **Developer Evidence:** ADK's mcp_session_manager.py comment ("2.x goes untraced rather than broken"), OpenAI Agents SDK PR #5513 ("Processor failures report delivery loss while preserving agent results"), Phoenix PR #14460 (savepoint isolation), and Langfuse's cache comment ("since this is a routing hint where data reaches both destinations, it is acceptable") each state this principle explicitly.
- 🧠 **AI Code Inference:** This principle has a cost: observability failures **become silent**. That is why mature systems also introduce "observability of observability." Examples include Phoenix's `SAMPLED_OUT`/`CONTENT_LOST` states, Langfuse's decision to define the ~10-minute lag as an incident, and treating ADK's "Failed to detach context" log as an alert target. In practice, you should promote these three into **evaluation-coverage, ingestion-freshness, and tree-integrity metrics**.

## 4. Technical Comparison and Selection Criteria

| Comparison item | Phoenix | Langfuse | Google ADK | OpenAI Agents SDK |
|---|---|---|---|---|
| Layer covered | Storage, querying, online evaluation | Ingestion pipeline routing | Context integrity at instrumentation time | Framework-built-in span hierarchy |
| Latency diagnosis | SQL filtering and sorting on the `latency_ms` computed field | Eliminates ingestion lag (freshness) itself | Ensures latency is attributed to the correct parent span | Per-turn latency via `turn_span` |
| Error diagnosis | Trace DSL `error_count`, `any(...)` quantifier | (outside the scope of this chapter) | `_recording_span` records `StatusCode.ERROR` and `ERROR_TYPE` | Attaches `SpanError`/`_error_tracing` |
| Quality per prompt/version | Per-experiment cost aggregation + span and session online evaluation | LLM-as-a-Judge (evaluation traces isolated under the `langfuse-` environment) | None (delegated to external backend) | None (delegated to external backend) |
| Cost attribution | SUM of SpanCost via `ExperimentRun.trace_id` join | (outside the scope of this chapter) | None | Attaches usage to spans via `attach_usage_to_span` |
| Tree-integrity guarantee | Plane separation via `detached_otel_context` | N/A | Per-drive attach/detach in `stream_in_scope` | Runner enforces the span hierarchy; automatic linking to the parent app context is deferred |
| Privacy defaults | (outside the scope of this chapter) | (outside the scope of this chapter) | MCP HTTP bodies off by default; content-capture switch separated | `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA` defaults to `'true'` |
| Handling observability failures | Savepoint isolation; unevaluated reasons recorded as states | Tolerates stale cache; falls back to the existing path on NaN | "untraced rather than broken" | Reports processor failures only as delivery loss |
| Main limitations | No splitting buffers, no session re-evaluation, no TRACE target, DB dialect differences | Signup-date-based cohorts, up to 1 hour stale | Recurs with user-written custom attach, httpx2 untraced | No storage/query/evaluation, sensitive data exposed by default |

**If-Then Architecture Selection Guide**

- **If** you see symptoms like "the trace tree sometimes attaches strangely" or "the slow span's parent is an already-ended span" → **Then** apply the ADK `stream_in_scope` pattern (carry context as a value, attach/detach per `__anext__`) before changing backends. On a corrupted tree, any query DSL gives wrong answers.
- **If** handoff, guardrail, and tool chains are complex and you lack the capacity to write instrumentation yourself → **Then** use the OpenAI Agents SDK's built-in span hierarchy as is. Just be sure to turn off `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA` and connect an external backend.
- **If** you need **trace-level queries** like "traces with 2 or more error spans and cost above $0.5," plus per-prompt-variant quality and cost comparison → **Then** adopt Phoenix's SQL storage + trace DSL + online evaluation.
- **If** you operate an observability platform yourself and must run old and new paths in parallel during a schema migration → **Then** build Langfuse-style signal-priority routing (header → scope → organization attribute) and the "data reaches its destination on either path" invariant into the design.
- **If** rollback decisions must be made within 5 minutes of deployment → **Then** define ingestion freshness (freshness p95) as an SLO, and check that the session-evaluation quiet delay (default 300 seconds) is not longer than the decision window. If it is, use immediate per-span evaluation as the first signal.
- **If** you need all three → **Then** split the layers and combine them as "instrumentation integrity (ADK pattern) + framework spans (SDK) + storage and evaluation (Phoenix)." Experiment group D in Section 5 is this configuration.

## 5. Applying This to Your Project (Experiment Design)

### 5-1. Real-world domain scenario

Assume an **e-commerce customer-support multi-agent system**.
- Setup: A router agent hands off to (order lookup / refund / product recommendation) subagents. Each subagent calls MCP servers (order DB, payment gateway) as tools, and responses are delivered by streaming.
- Traffic: about 20,000 sessions per day, averaging 4 turns per session.
- Incident: After prompt v12 (a wording change to the refund policy) is deployed, the following three symptoms appear at the same time:
  1. p95 latency doubles
  2. The refund subagent's payment MCP tool intermittently errors
  3. Error codes are unchanged, but complaints about incorrect "refund not possible" answers increase

The goal of this experiment is to compare **how well each setup separates and attributes the three causes**.

### 5-2. Fault injection design

For a reproducible comparison, inject the following faults into staging simultaneously.
- **F1 (latency):** Add +2 seconds of latency to the payment MCP tool with a random 30% probability.
- **F2 (error pattern):** Raise a tool exception for arguments matching a specific order-ID pattern.
- **F3 (quality):** Deploy prompt v12. v12 includes wording that causes the refund eligibility conditions to be misread.
- **F4 (tree corruption trigger):** Cut some client connections mid-stream, and have a custom middleware attach context across a yield boundary.

### 5-3. Experiment groups

| Group | Configuration | Intent |
|---|---|---|
| **A (Baseline)** | OpenAI Agents SDK default tracing (default settings as is) + application logs + general-purpose APM dashboard | The starting point for most teams today |
| **B (Instrumentation-integrity focus)** | A + ADK `stream_in_scope` pattern applied at custom streaming boundaries + a standard OTel backend | Measure how much attribution accuracy improves from tree integrity alone |
| **C (Storage/evaluation focus)** | A + export to Phoenix, trace DSL queries, immediate span evaluation + session evaluation (300-second delay), prompt version tagged as experiment/attribute | Measure the effect of query and evaluation capabilities |
| **D (Hybrid)** | B's context hygiene + C's storage and evaluation + `include_task_and_turn_spans=True` + sensitive data off + a separate dashboard for ingestion freshness, evaluation coverage, and orphan-span ratio | Measure the effect of combining per-layer solutions |

### 5-4. Metrics

- **Diagnostic accuracy**
  - Cause-attribution accuracy: share of F1–F3 each attributed to the correct span/version
  - Misattribution rate: share of latency attributed to the wrong parent span
- **Tree integrity**
  - Orphan/misparented span ratio: spans started under an already-ended parent ÷ total spans
  - Count of "Failed to detach context" log occurrences
- **Time**
  - MTTD: from injection to anomaly detection
  - MTTR-diagnose: from detection to confirmed root cause (blind-measured by 3 on-call engineers)
- **Freshness and coverage**
  - Ingestion freshness p50/p95: from span end to the point it becomes queryable
  - Evaluation coverage: `DONE` ÷ all eligible. Also look at the distribution of `SAMPLED_OUT`/`CONTENT_LOST`/`EXPIRED`.
- **Overhead**
  - Increase in agent p95 latency
  - CPU of the ingestion path
  - Evaluation LLM cost (per session)

### 5-5. Hypotheses to validate

- **H1:** B reduces the orphan-span ratio by 90% or more versus A under F4 conditions. As a result, F1 attribution accuracy rises significantly. However, F3 (quality) is not detected by B alone.
- **H2:** C cuts F2's MTTR-diagnose to half or less versus A using the trace DSL (queries like `error_count >= 1 and tool_span_count > 5`). On the other hand, under F4 conditions, F1 attribution errors remain because of the corrupted tree. This hypothesis tests the point that "a good query tool cannot fix bad data."
- **H3:** Online evaluation is essential for detecting F3. Session-evaluation MTTD has a floor set by the quiet delay (300 seconds), so immediate span evaluation produces the first signal for F3 sooner.
- **H4:** D has the highest attribution accuracy across all faults. Its agent p95 overhead stays within 5%, and the extra ingestion-side cost does not greatly exceed the worst-case ~1% reported in Phoenix PR #14467.
- **H5 (falsification condition):** Suppose D's `turn_span` and full evaluation raise span count and evaluation cost so that per-session evaluation cost exceeds 20% of agent execution cost. In that case sampling must be introduced, and the `SAMPLED_OUT` ratio must be reported alongside the coverage metrics.

## 6. Applicability and Remaining Limits

### 6-1. Edge cases

- **No session-end signal:** If a user thinks for more than 300 seconds and then continues the conversation, the later part of an already-evaluated session goes unevaluated because of the evaluate-once contract (re-evaluation is deferred to #14903). In long-consultation domains, quality regressions are systematically undercounted.
- **Interrupted streams:** If a client disconnects mid-stream, two problems arise. Phoenix's buffered `Tracer` may fail to record the accumulated spans. In custom generators outside the ADK pattern, finalizers may run in a different context and corrupt the tree. The failure cases that most need diagnosis end up being the ones with the weakest observability.
- **DB dialect differences:** The same DSL query can produce different results on SQLite and PostgreSQL (`LIKE` case handling, subtle latency differences). Local reproduction results can diverge from production dashboards.
- **Broken parent traces:** In the OpenAI Agents SDK, automatic parent linking to the application's OTel context is deferred. As a result, web-gateway latency and in-agent latency split into separate traces. You must propagate trace_id manually or add a correlation key.
- **Untraced paths:** MCP SDK 2.x (httpx2) combinations are handled by ADK as "untraced rather than broken." Tool latency is not broken down into HTTP units inside the tool span, so you need to supplement with instrumentation on the MCP server side.

### 6-2. Production checklist

1. **Audit sensitive-data defaults:** Explicitly set `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA` to `false`. Document ADK's `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` and `ADK_CAPTURE_MCP_HTTP_BODIES` as **separate consent decisions**.
2. **Tree-integrity alerts:** Register the "Failed to detach context" log and the misparented-span ratio as alerting metrics. For custom streaming code, add a code-review rule against holding an attach token across a yield.
3. **Observability-of-observability dashboard:** Put ingestion freshness p95, evaluation coverage (`EvalWorkStatus` distribution), and exporter delivery loss on one dashboard. Treat freshness p95 exceeding the rollback decision window as an incident.
4. **Enforce version tagging:** Attach prompt version, model, and evaluator version as attributes on every trace. Cost and quality aggregation per experiment/version must be possible after the fact. Account in your cost planning for the fact that changing an evaluator implementation changes the fingerprint and triggers re-evaluation.
5. **Attribute limits and truncation policy:** Verify that long conversation histories are not evicted by OTel's default attribute limit (128). Set the truncation length for large fields (tool arguments and outputs; e.g., `span_data_max_chars = 8192`) using two criteria: "is it enough for diagnosis?" and "is it safe for cost and PII?"

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. Explain how the trace tree gets corrupted in a streaming agent, and why does this bug show up "silently" rather than as an exception?**

- **Model line of reasoning:**
  - When an async generator yields, control passes to the consumer. If you are holding an attach token at that point, the next resumption or the finalizer may run in a different Context.
  - Calling `context_api.detach` in that state makes OTel log instead of raising. The scope span stays permanently attached to the consumer's context, and every later span becomes a child of an already-ended span.
  - The fix is to carry the context **as a value** and pair attach/detach on every `__anext__`. The teardown path (`aclose`/`__aexit__`) also runs inside the same scope.
  - **Trade-off:** You pay attach/detach cost on every drive. In return, you get tree integrity.
  - Senior-level addition: OTel not raising is a consequence of the principle that "observability must not break execution." So to catch this failure, tie it back to the need for log-based alerts and a misparented-span metric.

**Q2. Why does session online evaluation use a 300-second quiet delay and evaluate-once, and what blind spots does this create for quality-regression detection?**

- **Model line of reasoning:**
  - Conversational agents have no explicit session-end signal. So the evaluation moment is determined by the heuristic "if it's quiet for a while, it's over" plus a `content_complete` check.
  - Evaluate-once makes evaluation cost predictable and prevents duplicate annotations.
  - **Cost 1 — detection floor:** Detection MTTD is delayed by at least the delay.
  - **Cost 2 — undercounting:** The later part of a session that sees further activity is not evaluated (re-evaluation #14903 deferred).
  - **Mitigation:** Catch the fast first signal with immediate span evaluation. Split the roles so session evaluation is for confirming accuracy. Monitor reasons for non-evaluation (`SAMPLED_OUT`, `CONTENT_LOST`, `EXPIRED`) as coverage metrics.
  - Added perspective: Phoenix proved, with a benchmark, the cost of a change that adds writes to the ingestion hot path (worst case ~1%) before merging. Mention that the habit of measuring the overhead of the observability feature itself matters.

**Q3. What differs in diagnostic productivity between a system with only span-level filters and one with a trace-level DSL? And what does moving to SQL cost?**

- **Model line of reasoning:**
  - Repeated failures usually show up not in a single span but in the **shape of a trace**: too many tool calls, retry loops after errors, cost spikes.
  - With trace aggregates (`error_count`, `total_cost`, `tool_span_count`) and hierarchical quantifiers (`any(s.parent_span ...)`), you can turn such patterns into a population with a one-line query.
  - Moving to SQL makes large-scale queries possible via indexes. In exchange, you take on JSON-path inconsistencies, the need for type casts, and per-DB-dialect result differences (`LIKE` case handling, subtle latency differences).
  - There is also an API-design cost: naming ambiguities such as whether `annotations` refers to the trace's or the span's.
  - Conclusion: query expressiveness is only valuable on top of data consistency. So wrap up by saying you should invest in the order tree integrity → querying → evaluation.

**Q4. During an observability-pipeline migration, only new users hit the problem of "data shows up 10 minutes late." How would you design the fix?**

- **Model line of reasoning:**
  - First, define this not as a functional bug but as a **freshness-SLO violation**. If data doesn't show up on the first experience, users conclude the instrumentation is broken.
  - Route by the most reliable signal first, as Langfuse does: explicit header/SDK version → batch scope → organization signup-date cutoff. Mixed batches (forwarded by a collector) are conservatively kept on the existing path.
  - Finish the decision with a local cache (TTL 1 hour, max 10,000 entries) to eliminate hot-path overhead. On a parse failure (NaN), fall back to the existing path.
  - The justification for tolerating a stale cache is the invariant that "the data eventually reaches its destination on either path." Without that invariant, you would have to choose synchronous lookups for accuracy.
  - **Trade-off:** Signup-date-based cohorts have low precision and up to 1 hour of misclassification. In return, you get a zero-downtime migration and low latency. Answer that you would measure freshness per path separately to confirm whether misclassification translates into real user impact.

💡 **Ollanta Cloud Tip:** If you use this chapter as study material in Ollanta Cloud's AI workspace, paste in the metric definitions for experiment groups A–D from Section 5 as is, and refine draft dashboard queries tailored to your team's situation. Always verify paths and line numbers against the permalinks in the text.
