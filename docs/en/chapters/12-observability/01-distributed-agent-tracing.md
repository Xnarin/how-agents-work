---
chapter: "12"
chapter_title: "Observability"
problem_id: "12-01"
title: "Tracing Nested LLM, Tool, and Sub-Agent Calls as a Single Trace Tree"
repos: [phoenix, pydantic-ai, langfuse, adk-python]
tags: [OpenTelemetry, GenAI-semconv, trace-tree, context-propagation, baggage, span-ingestion]
---

# Chapter 12. Observability — Problem 01. Tracing Nested LLM, Tool, and Sub-Agent Calls as a Single Trace Tree

> **Key question:** How do you trace the root cause of a failure?

## 1. Problem Statement

A single agent run usually nests several kinds of calls:

```
agent run (root)
 ├─ model request #1  (prompt v3, temperature 0.2)
 ├─ tool: search_logs  → 40KB result
 ├─ sub-agent run: "summarizer"
 │    ├─ model request #2
 │    └─ tool: fetch_doc
 └─ model request #3  → final wrong answer
```

When a user reports "the answer was wrong," the engineer has to answer one question: **which step's input and output produced the wrong answer?** Answering it requires all three of the following conditions:

1. **Parent-child relationships must be correct.** The tree must show that model request #3 received the summarizer's output.
2. **Each node must carry attributes useful for root-cause analysis.** That means model name, configuration, tokens, provider request-id, and (if consent was given) the prompt and tool results.
3. **The format must be a standard.** Spans from many languages and frameworks must be mergeable in one backend. OTel and the GenAI semconv fill this role.

In production, these conditions break in the following situations:

| Trigger | Symptom | Failure if left unfixed |
|---|---|---|
| An async generator `yield`s events in a streaming loop while an OTel context is attached | The detach runs in a different Context and fails. Later spans attach as **children of an already-ended span** | The tree is wired incorrectly, and RCA points to the wrong step |
| The server creates its own APM spans and LLM observability spans in the same process | HTTP handler and DB query spans get mixed into agent traces | Noise in the trace UI; cost and latency aggregates are polluted |
| A sub-agent runs under a separate conversation ID, or the parent span is lost at a durable engine (Temporal) activity boundary | Sub-traces become orphans, and spans are duplicated on every replay | Multi-agent failures cannot be traced end to end |
| A long conversation history exceeds the span attribute limit (OTel default: 128) | Attributes are silently evicted | The very message at issue disappears from the trace |
| Content-capture policy is managed only by a global flag | After an interrupted stream, another request's policy gets applied | A PII leak incident |
| The ingestion pipeline is synchronous and keeps no raw data | A transformation bug causes permanent span loss | The trace of the failing request does not exist |

This chapter compares **which point of the tree each of the four open-source projects protects**:

- **Phoenix:** Separating planes inside the server, and buffered persistence
- **PydanticAI:** Baggage propagation inside the framework, and a fail-closed policy
- **Langfuse:** An ingestion-side pipeline and an immutable span model
- **ADK:** Context hygiene at async generator boundaries

---

## 2. Dissecting Each Open-Source Solution

### Solution A. Arize Phoenix — "Cut the ambient context, buffer in memory, then write the whole trace tree to the DB"

Phoenix is an observability server that receives external spans over OTLP. It also has **paths where the server itself calls LLMs**: the playground, experiments, and LLM-as-judge evaluators. The latter is the focus of this chapter: how to store the server's own LLM calls as one clean tree, without mixing them with the server's own APM.

#### A-1. Buffered `Tracer` + `detached_otel_context`

- **Flow:**
  Create `Tracer(span_cost_calculator=...)` (dedicated TracerProvider, `SpanLimits(max_span_attributes=100_000)`)
  → `detached_otel_context(parent_context)` attaches an empty Context or an explicit parent Context
  → `llm_client.chat_completion_create(tracer=tracer, otel_context=...)` creates spans
  → completed spans accumulate in `_BufferedSpanExporter.export`
  → `tracer.get_db_traces(project_id)` builds trace, span, and span_cost models
  → `session.add_all(db_traces)` → emits `SpanInsertEvent`
  → at query time, `SpanCostSummaryByExperimentDataLoader` SUMs cost and tokens via the join `ExperimentRun.trace_id = Trace.trace_id`

- **Key implementation details:**
  - **Context severing:** `detached_otel_context` ignores the ambient Context on the current event loop (e.g., the server APM's HTTP request span). New spans start only under an empty Context or a parent explicitly supplied by the caller. `extract_otel_context` extracts the W3C `traceparent` to explicitly attach a parent that arrived from outside.
  - **Buffered exporter:** `_BufferedSpanExporter` only appends completed spans to a lock-protected in-memory list. There is no network export, so it never goes through the OTLP ingestion path (BulkInserter).
  - **Dedicated provider setup:** It puts `PROJECT_NAME` in the resource, raises the attribute limit **from 128 to `100_000`**, and sets `shutdown_on_exit=False` so the provider isn't registered with the process-exit hook. This is because it is a throwaway provider created per unit of work.
  - **Per-repetition unit:** `_stream_single_chat_completion` creates a new `Tracer` for each repetition. When the stream ends, it saves the trace to the DB and returns the Span result.
  - **Two OTel planes:** `server/telemetry.py` runs the server APM plane (`_SERVICE_NAME = 'arize-phoenix-server'`) and an in-process OpenInference plane on the same event loop. `_ProviderSpanRegistry` **precomputes the set of ancestor span_ids** at `on_start`, so it can answer "is this span a descendant of an OpenInference run?" in O(1) (`is_descendant`). A related constant, `_MAX_DB_QUERY_TEXT_LENGTH = 8192`, appears to be an upper bound on APM-side DB query text length (inference). External export is configured via `PHOENIX_AGENTS_COLLECTOR_ENDPOINT / PHOENIX_AGENTS_COLLECTOR_API_KEY`.

- **Implementation code:**
  [tracers.py (L65-L80)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L65-L80) · [tracers.py (L83-L105)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L83-L105) · [tracers.py (L133-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L133-L185) · [telemetry.py (L1-L20)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L1-L20) · [telemetry.py (L149-L201)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L149-L201) · [subscriptions.py (L112-L169)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/subscriptions.py#L112-L169) · [span_cost_summary_by_experiment.py (L21-L57)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/api/dataloaders/span_cost_summary_by_experiment.py#L21-L57)

#### A-2. `ReadableSpan.__init__` Reference-Counted Monkey Patch (Client-Side Experiments)

- **Flow:**
  Enter `capture_spans(resource)` → create `SpanModifier(resource)`
  → `_monkey_patch_span_init`: under `_SPAN_INIT_MONKEY_PATCH_LOCK`, when the count reaches 1, replace `ReadableSpan.__init__` with `_patched_span_init`
  → `_ACTIVE_MODIFIER.set(modifier)` (ContextVar)
  → on span creation, `modify_resource` runs `span._resource.merge(resource)`. Spans with `INVALID_SPAN_ID` are skipped
  → on exit, reset the ContextVar; when the count drops to 0, restore the original `__init__`

- **Key implementation details:** Regardless of which TracerProvider the user uses, it merges the experiment project's resource at the span **constructor** level. So even an already-instrumented agent, run as a dataset experiment from a notebook, has its per-run traces attributed to the experiment project. The client-side default timeout is `DEFAULT_TIMEOUT_IN_SECONDS = 60`.
- **Implementation code:** [experiments/\_\_init\_\_.py (L93-L125)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L93-L125) · [experiments/\_\_init\_\_.py (L128-L166)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L128-L166)

- **Pros:**
  - Internal LLM calls are stored immediately as a trace tree plus `span_cost`, with no OTLP round trip.
  - The APM plane and the OpenInference plane are separated, so server-internal spans don't leak into agent traces.
  - Cost is stored per span, so it can be re-aggregated per experiment, example, or trace.
  - (A-2) Links runs to traces without modifying the user's instrumentation code.
- **Cons:**
  - Cumulative counts are buffer-scoped, so splitting one trace across multiple `get_db_traces` calls skews the aggregates.
  - Creating a TracerProvider per job has a cost.
  - If a stream is cut mid-way, spans accumulated in the buffer may never be recorded.
  - (A-2) Depends on OTel SDK private attributes (`_resource`, `_context`), and while the patch is active it affects span creation process-wide.
- **Good fit:** When an observability server or platform calls LLMs itself (playground, experiments, judges) and must show those results in the same UI and schema as external agent traces.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - The `telemetry.py` docstring explains why upstream `BaseInstrumentor` is not used. `BaseInstrumentor` is a process-wide singleton, so `uninstrument()` removes listeners globally, which breaks embedded `launch_app` sessions and multi-engine setups.
    - The same docstring states that the two planes run on the same event loop, and that `detached_otel_context()` replaces the ambient Context while OpenInference runs.
    - The comment in the `Tracer` setup (the L133-L185 range above) explains that the default limit of 128 was raised so that attributes aren't evicted when the full message history of a long multi-step conversation is recorded on an LLM span.
    - The `Tracer` docstring warns not to split a trace across multiple `get_db_traces` calls, because cumulative counts are buffer-scoped.
    - The `_monkey_patch_span_init` comment states that the first caller installs the patch and the last caller restores the original.
  - 🧠 **AI Code Inference:**
    - Because the buffer-then-batch-save approach bypasses BulkInserter, it is easy to link the experiment run record and the trace **within the same DB session context**. With asynchronous ingestion, you would have to handle the race condition of "the run exists but its trace doesn't yet."
    - The `WeakKeyDictionary`-based ancestor registry in `_ProviderSpanRegistry` looks like a defensive choice to prevent memory leaks even if `end()` is never called.
    - A-2 hooks the constructor instead of replacing the global TracerProvider. This looks like a choice to coexist with providers users have already configured (Logfire, Datadog, etc.).

---

### Solution B. PydanticAI — "Make instrumentation a capability, and copy run identifiers to child spans via baggage"

- **Flow:**
  Register `Agent(instrument=...)` or `capabilities=[Instrumentation(...)]`
  → at run start, `_agent_run_baggage` sets `gen_ai.agent.name` / `gen_ai.agent.call.id` / `gen_ai.conversation.id` in OTel baggage
  → the model request span records settings such as `gen_ai.system`, `gen_ai.request.model`, and temperature, plus the `x-request-id`/`request-id` response header (`pydantic_ai.provider.request_id`)
  → tool spans are bound under the run span via `bind_tool_call_span`
  → when a nested run (such as a sub-agent) has a different conversation ID, `pydantic_ai.root_conversation_id` links it to the top-level conversation
  → the `pydantic_ai.cache.collapse` event is emitted only when the cache collapse reason is `'unexpected'`

- **Key implementation details:**
  - **Pinned instrumentation version:** `DEFAULT_INSTRUMENTATION_VERSION = 5`. Schema changes are managed through versioning.
  - **Baggage keys use GenAI semconv as-is:** `AGENT_NAME_BAGGAGE_KEY = 'gen_ai.agent.name'`, `RUN_ID_BAGGAGE_KEY = 'gen_ai.agent.call.id'`, `CONVERSATION_ID_BAGGAGE_KEY = 'gen_ai.conversation.id'`.
  - **Token histogram:** `TOKEN_HISTOGRAM_BOUNDARIES = (1, 4, 16, ..., 67108864)`. Exponential buckets in powers of 4 cover from 1 token up to about 67 million tokens. The TTFC (time-to-first-chunk) buckets are spec advisory values.
  - **Cache health:** `_conversation_cache_marks` keeps a per-conversation hit_ratio process-wide. Since `_CACHE_COLLAPSE_EVENT_REASONS = {'unexpected'}`, expected collapses (e.g., an intentional prompt change) don't produce events.
  - **Fail-closed `ContentPolicy`:** `open_model_request_span` sets `ContentPolicy(span, include_content, tracer)` on `include_content_ctx: ContextVar[ContentPolicy | None]` (default `None`). `span_include_content(span)` returns True **only when the policy's span ID matches the current span and `include_content` is True**. If the span has already ended or the trace differs, no content is emitted.
  - **Child span policy inheritance:** Internal child spans, such as the FallbackModel decision model (`decide`), check `is_recording()` and the trace_id in `open_request_policy()`, then open the span with **the same tracer carried in the policy**.
  - **Durable boundaries:** `request_policy_scope(policy)` reinstalls the policy in a different Context, and restoration uses a plain set rather than a reset.
  - **Temporal replay:** `ReplaySafeSDKTracerProvider.get_tracer` delegates to the replay-safe provider but shares the span processor. As a result, spans are suppressed during replay while the `logfire.force_flush()` path still works. `Instrumentation` is `safe_at_runtime=True` in durable engines.

- **Implementation code:**
  [instrumentation.py (L124-L132)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L124-L132) · [instrumentation.py (L167-L196)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L167-L196) · [instrumentation.py (L116-L121)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L116-L121) · [\_instrumentation.py (L62-L112)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L62-L112) · [\_instrumentation.py (L122-L168)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L122-L168) · [\_instrumentation.py (L171-L218)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L171-L218) · [\_replay\_safe\_tracer\_provider.py (L10-L46)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/durable_exec/temporal/_replay_safe_tracer_provider.py#L10-L46)

- **Pros:**
  - Follows standard GenAI semconv, so you can export to any OTel backend, not just Logfire.
  - Thanks to baggage, even sub-agent and tool spans can be filtered by run ID.
  - With `pydantic_ai.provider.request_id`, "was it an OpenAI-side outage?" can be checked directly against a vendor support ticket.
  - Even if an interrupted stream tangles the Context, another request's content policy isn't applied by mistake.
  - No duplicate spans on Temporal replay.
- **Cons:**
  - Parts of GenAI semconv are at 'Development' stability, so attribute names and buckets may change.
  - `_conversation_cache_marks` is process-wide, so it isn't shared across processes or replicas.
  - Debugging requires understanding how ContextVar and OTel Context interact.
  - `ReplaySafeSDKTracerProvider` depends on SDK private fields (`_active_span_processor`, `_span_limits`).
- **Good fit:** Production environments with nested agents and multiple providers, where PII control and durable execution must both be handled.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - `Instrumentation` docstring: *"Other capabilities can add attributes to these spans using the OpenTelemetry API"*
    - `_agent_run_baggage` docstring: *"so the model request and tool spans started inside the run can copy them as attributes"*
    - `_conversation_cache_marks` comment: *"Process-wide, because the Instrumentation capability can't carry the marks across runs"*
    - TTFC bucket comment: spec advisory, and *"users can override it by configuring a View"*
    - `ContentPolicy` docstring: *"Naming the span means a reader can only honour a policy set for the span in front of it, and anything else fails closed."*
    - Restoration comment: *"Restoring it is a plain set rather than a reset (an interrupted streamed run finalizes the context manager in a different Context, where reset raises)"*
    - `_replay_safe_tracer_provider.py`: *"installing Temporal's provider there directly would make logfire.force_flush() silently skip span export"*
    - PR [#4640](https://github.com/pydantic/pydantic-ai/pull/4640) introduced the Capability abstraction, and instrumentation is built on top of it. However, the collected PR text contains no detailed discussion of instrumentation.
  - 🧠 **AI Code Inference:**
    - Because instrumentation is a **capability** rather than a separate layer, it gets `CapabilityOrdering`'s topological sort and the durable rule (`safe_at_runtime`) just like any other middleware. Users can replace or extend instrumentation.
    - Baggage appears to be used so that, even when parent-child links break (durable activity, separate process), spans can be **rejoined through attributes**. It is a double safeguard: tree links plus identifier attributes.
    - The tracer is carried inside `ContentPolicy` apparently to prevent child spans from leaking to a different provider and splitting the tree when a non-global TracerProvider is used.
    - The observability default is set to "content may be dropped, but must never leak."

---

### Solution C. Langfuse — "Preserve raw OTLP in S3 on the ingestion side, then store append-only as a parent_observation_id tree via a queue"

- **Flow:**
  OTLP POST → `OtelIngestionProcessor.publishToOtelIngestionQueue()` **stores the raw payload in S3**, then publishes to the Redis `OtelIngestionQueue`
  → a worker converts `ResourceSpan` into `IngestionEventType[]` via `prepareOtelBatch()`
  → `IngestionService.mergeAndWrite()` branches on eventType (trace/observation/score) → `ClickhouseWriter.addToQueue()`
  → append-only writes to ClickHouse. Nesting is expressed via `parent_observation_id`
  → at query time, `getObservationsForTrace()` checks `shouldSkipObservationsFinal(projectId)`, and for OTel projects omits the dedup `ORDER BY` / `LIMIT 1 BY id`

- **Key implementation details:**
  - **Write-path branching:** `checkHeaderBasedDirectWrite` looks at the SDK version (python `>=4.0.0`, javascript `>=5.0.0`) or an `ingestion-version >= 4` header to decide whether to write directly to the new events table. There is a dual-write period in which both the legacy table and the events table are written.
  - **Immutable field protection:** `immutableEntityKeys` for Traces is `['id','project_id','timestamp','created_at','environment']`. Even if a late-arriving event with the same id is merged, these fields cannot be overwritten.
  - **Size guard:** Below `SKIP_TRACE_SIZE_CHECK_BELOW_BYTES = 16_000_000`, the size check is skipped. `LANGFUSE_API_TRACE_OBSERVATIONS_SIZE_LIMIT_BYTES` limits the trace observation payload, and `TRACE_TO_OBSERVATIONS_INTERVAL` sets the timestamp-based observation query range.
  - **Evaluation loop isolation:** Internal LLM-as-judge traces are isolated with the `'langfuse-'` environment prefix. Otherwise you get an infinite loop where evaluation traces become evaluation targets themselves.

- **Implementation code:**
  [otelIngestionQueue.ts (L62-L126)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/queues/otelIngestionQueue.ts#L62-L126) · [observations.ts (L164-L216)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/repositories/observations.ts#L164-L216) · [IngestionService/index.ts (L127-L176)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/services/IngestionService/index.ts#L127-L176)

- **Pros:**
  - Accepts standard OTLP, so it is immediately compatible with instrumentation libraries from any language or framework.
  - Raw S3 data remains, so even if the transformation logic has a bug, you can **replay** the data.
  - OTel projects treat spans as immutable, which eliminates the cost of dedup queries.
- **Cons:**
  - Going through S3 and a Redis queue adds a delay of several seconds to tens of seconds before data shows up in the UI.
  - Operational complexity rises during the dual-write migration period.
  - Tree **correctness ultimately depends on the parent span ID the client sent.** The ingestion side cannot repair a wrongly linked tree.
- **Good fit:** Multi-agent organizations that must consolidate LLM calls from multiple teams and languages into a single trace store.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - The inline comment in `getObservationsForTrace` (L175) reads *"OTel projects use immutable spans - no need for deduplication"*.
    - The comment in the `checkHeaderBasedDirectWrite` range (L77-L84) explains: *"Legacy media processing follows legacy persistence, independently of whether the same batch also qualifies for a direct events-table write"*.
    - PR [#13033](https://github.com/langfuse/langfuse/pull/13033) consolidated trace download into a backend endpoint. When the observation count exceeds 350, large fields are omitted (`TRACE_DOWNLOAD_OMIT_LARGE_FIELDS_THRESHOLD=350`).
  - 🧠 **AI Code Inference:**
    - The combination of append-only storage and `LIMIT 1 BY id` lets you reconstruct the latest state even when distributed ingestion doesn't guarantee event ordering. It is a CRDT-like design. Since an OTel span is exported only once, at its end, the judgment that this merge is unnecessary appears to have led to `shouldSkipObservationsFinal`.
    - The dual-write and SDK-version/header gating look like a gradual rollout strategy for a zero-downtime schema migration.

---

### Solution D. Google ADK (Python) — "Wrap OTel context in an attach/detach pair on every `__anext__` of an async generator"

- **Flow:**
  On scope creation, the OTel context is **held only as a value** (not attached)
  → `stream_in_scope._drive(step)`: `attach(active_ctx)` → `await` one step of the inner generator → update `active_ctx` to the current context at that point → `detach`
  → exceptions thrown from the consumer side are held in `pending` and delivered to the inner handler via `athrow` on the next drive
  → in `finally`, `closing.__aexit__` also runs inside the scope context, so nested scope teardown and the `after_agent` callback span stay in the same trace
  → `_recording_span`: on exception, `record_exception` → `ERROR_TYPE` attribute → `StatusCode.ERROR` → `span.end()`

- **Key implementation details:**
  - **The core problem:** If you hold an attach token across a yield, the consumer may pull the next value, or close the generator, from a different Context. At that point `context_api.detach` doesn't raise; it only logs "Failed to detach context". The scope's span then stays attached to the consumer Context **permanently**, and every subsequent span becomes a child of an already-ended span. It is a silent failure, so tests rarely catch it.
  - **Separate privacy controls:** `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` can turn off PII attribute recording, and `ADK_CAPTURE_MCP_HTTP_BODIES` is off by default. The two decisions are independent.
  - **MCP instrumentation:** `create_mcp_http_client` instruments the MCP HTTP client with OTel when httpx instrumentation is available. Sessions are identified by `mcp.session.id`. Experimental events are isolated in the `adk.experimental.mcp.http.client.response.end` namespace. Session management uses `_SESSION_IDLE_TTL_SECONDS = 900.0`, and it warns when pin usage exceeds `4 * TTL`.
  - **Tracing scope principle:** What the framework records focuses on higher-level components the SDK cannot observe (agents, sub-agent routing, tool dispatch).

- **Implementation code:**
  [\_instrumentation.py (L72-L111)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L72-L111) · [\_instrumentation.py (L117-L189)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L117-L189) · [tracing.py (L15-L22)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L15-L22) · [tracing.py (L121-L158)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/tracing.py#L121-L158) · [mcp\_session\_manager.py (L159-L184)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_session_manager.py#L159-L184)

- **Pros:**
  - Nested calls through agent, LLM, tool, and sub-agent stay in a single tree **even during streaming**.
  - Exceptions are recorded as span status and `ERROR_TYPE`, so you can immediately filter for "which node blew up."
  - Prompt-recording consent and HTTP-body export consent are kept separate.
- **Cons:**
  - If a custom agent calls `context.attach` directly, the same problem returns. The framework cannot enforce against this.
  - With MCP SDK 2.x (httpx2), HTTP calls are not traced.
  - With default settings, some spans may contain PII.
- **Good fit:** When a multi-agent runtime that yields event streams must export to an OTel backend such as Cloud Trace. It is especially effective with Gemini-like setups where the SDK's own instrumentation already creates LLM call spans and the framework only needs to own the agent and tool routing layer above them.

- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - The comments in the scope implementation of `_instrumentation.py` (the L72-L111 and L117-L189 ranges) explain that keeping attach state across a yield makes detach fail in the consumer Context, and that this failure surfaces only as a log, not an exception. That is why they chose a structure that "holds the context as a value and attaches/detaches on every step."
    - A comment in the same range gives the reason for running `closing.__aexit__` inside the scope context: so that nested scope teardown and the `after_agent` callback span stay in the same trace.
    - The top of the `tracing.py` module (L15-L22) defines the scope of framework tracing: focus on recording higher-level components that the SDK cannot see.
  - 🧠 **AI Code Inference:**
    - If the context is carried as a "snapshot value" rather than left attached, then no matter which Task or Context the generator resumes in, every step is a self-contained attach/detach pair. This absorbs, at the framework boundary, the mismatch between the asyncio execution model and OTel's token-based Context management.
    - Consumer exceptions are put in `pending` and forwarded via `athrow` apparently so that the inner generator's `try/finally` runs **inside the scope Context**. That way, spans created during cleanup also get the correct parent.
    - Putting MCP HTTP body export behind a separate flag that is off by default implies that consent to record prompts and consent to record external-system payloads are viewed as legally and operationally distinct risks.

---

## 3. Tracing the Issue · PR Decision-Making Process

The four projects solve the same problem differently because they differ on **"where do they think the tree breaks?"** Public PR text offers limited evidence, so this section reconstructs decisions mainly from the records left in code comments and docstrings.

### 3-1. Decision Flow Overview

```mermaid
flowchart LR
    P["Problem: nested call tree<br/>is broken or polluted"] --> Q{"Where does the<br/>tree break?"}

    Q -->|"Inside the server:<br/>APM and LLM spans mixed"| A1["Phoenix:<br/>detached_otel_context +<br/>dedicated TracerProvider"]
    A1 --> A2["Reject BaseInstrumentor global singleton<br/>(protect launch_app and multi-engine)"]
    A2 --> A3["Buffered exporter links<br/>run↔trace directly in the DB session"]

    Q -->|"Inside the framework:<br/>run identity, content policy"| B1["PydanticAI:<br/>Instrumentation capability<br/>(built on PR #4640)"]
    B1 --> B2["Copy run/conversation IDs via baggage<br/>(rejoin by attributes even if links break)"]
    B2 --> B3["Fail-closed ContentPolicy +<br/>ReplaySafe provider"]

    Q -->|"Ingestion side:<br/>loss, duplication, schema migration"| C1["Langfuse:<br/>S3 raw preservation + queue"]
    C1 --> C2["Append-only +<br/>immutable OTel spans → skip dedup"]
    C2 --> C3["SDK version/header gating<br/>dual-write migration"]

    Q -->|"Runtime boundary:<br/>async generator yield"| D1["ADK:<br/>hold context as a value"]
    D1 --> D2["attach/detach pair<br/>per __anext__"]
    D2 --> D3["Exceptions via pending→athrow,<br/>cleanup inside scope Context"]
```

### 3-2. Decision Points by Project

**(1) Phoenix — "Don't use a global instrumentor"**

- 📌 **Developer Evidence:** The `telemetry.py` docstring ([L1-L20](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/telemetry.py#L1-L20)) explicitly gives the reason for rejecting upstream `BaseInstrumentor`: it is a process-wide singleton, so `uninstrument()` removes listeners globally, which breaks embedded `launch_app` sessions and multi-engine setups.
- 📌 **Developer Evidence:** The comment in the `Tracer` setup ([L133-L185](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/tracers.py#L133-L185)) explains that the limit was raised from 128 to 100,000 to prevent attribute eviction in long conversation histories.
- 🧠 **AI Code Inference:** The decision sequence appears to be "convenient standard instrumentor → discover global-state conflicts → build a registry-based implementation in-house." An observability server sits in an unusual position, **observing itself while also observing others**, so a global singleton that would be harmless in an ordinary application becomes a bug here.

**(2) PydanticAI — "Instrumentation is just another capability"**

- 📌 **Developer Evidence:** PR [#4640](https://github.com/pydantic/pydantic-ai/pull/4640) introduced the Capability abstraction, and `Instrumentation` is built on top of it ([instrumentation.py L124-L132](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/instrumentation.py#L124-L132)). Note, however, that the collected PR text has no detailed discussion of instrumentation design.
- 📌 **Developer Evidence:** The restoration comment (within [\_instrumentation.py L171-L218](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_instrumentation.py#L171-L218)) states that an interrupted streaming run **may be finalized in a different Context**, where `reset` would raise, so a plain set is used. In effect, this is the same root problem ADK tried to solve, met at a different layer.
- 📌 **Developer Evidence:** The comment in `_replay_safe_tracer_provider.py` ([L10-L46](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/durable_exec/temporal/_replay_safe_tracer_provider.py#L10-L46)) warns that installing Temporal's provider directly makes `logfire.force_flush()` silently skip span export.
- 🧠 **AI Code Inference:** As "silently failing" paths kept turning up, the design principle appears to have converged on **fail-closed**: if the policy doesn't exactly match the current span, no content is emitted; the provider is delegated to rather than replaced; and set is used instead of reset.

**(3) Langfuse — "The ingestion side is responsible for preservation and reprocessing, not correction"**

- 📌 **Developer Evidence:** The `getObservationsForTrace` comment (L175 within [observations.ts L164-L216](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/repositories/observations.ts#L164-L216)) reads *"OTel projects use immutable spans - no need for deduplication"*.
- 📌 **Developer Evidence:** PR [#13033](https://github.com/langfuse/langfuse/pull/13033) moved trace download to the backend and omits large fields when observations exceed 350. This is evidence that as trees grow, a trade-off is needed between the need to "view the whole tree at once" and payload size.
- 🧠 **AI Code Inference:** Langfuse starts from the premise that it **cannot guarantee** the correctness of client-built trees. So it invests not in "fixing wrong trees" but in "never losing the raw data (S3)" and "never stopping writes during schema migration (dual-write)."

**(4) ADK — "Problems that arise at the generator boundary are stopped at the generator boundary"**

- 📌 **Developer Evidence:** The comments in the scope implementation ([\_instrumentation.py L72-L111](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L72-L111), [L117-L189](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/telemetry/_instrumentation.py#L117-L189)) explain that detach failure is a silent failure that only logs, and that subsequent spans then become children of an already-ended span.
- 🧠 **AI Code Inference:** This bug rarely shows up in unit tests, because it doesn't reproduce when the consumer iterates to the end within the same Task. It appears only under production conditions, such as a web server cutting a stream mid-way or handing it to a different Task, so the fix looks like one traced back from real incident reports.

### 3-3. Common Lessons

| Lesson | Projects supporting it |
|---|---|
| OTel Context is **token-based**, so execution models that break the invariant "you must close in the Context you opened" (async generators, interrupted streams, durable replay) will inevitably break it | ADK, PydanticAI |
| Global state (global providers, global instrumentors, global flags) is the most common source of contamination in observability code | Phoenix, PydanticAI |
| Don't rely on tree links alone; **add redundancy with identifier attributes** | PydanticAI (baggage), Phoenix (trace_id join) |
| The ingestion side cannot repair trees, so prepare raw preservation and a reprocessing path | Langfuse |

---

## 4. Technical Comparison and Selection Criteria

| Dimension | Phoenix (A) | PydanticAI (B) | Langfuse (C) | ADK (D) |
|---|---|---|---|---|
| Tree point protected | Separating server-internal LLM calls from APM | Connecting runs, tools, and sub-agents inside the framework | Ingestion and storage pipeline | Async generator streaming boundary |
| Context propagation | Block ambient via `detached_otel_context` + explicit `traceparent` extraction | OTel parent link + baggage (`gen_ai.agent.call.id`, etc.) redundancy | Stores client-sent parent span ID as `parent_observation_id` | Attach/detach a context snapshot at every step |
| Standards compliance | OpenInference conventions | GenAI semconv (partly Development stage) | OTLP ingestion (format-agnostic) | OTel + GenAI-family attributes |
| Storage/transport | In-memory buffer → direct DB save | User-configured exporter (Logfire, etc.) | S3 raw → Redis queue → ClickHouse append-only | User-configured exporter (Cloud Trace, etc.) |
| Content (PII) control | Per project | Fail-closed `ContentPolicy` allowing content only on span match | Ingestion-side policy | `ADK_CAPTURE_MESSAGE_CONTENT_IN_SPANS` / separate MCP body flag |
| Durable/replay handling | N/A (synchronous save) | `ReplaySafeSDKTracerProvider` | Reprocessable from S3 | No dedicated mechanism |
| Attribute limit handling | Raised limit to 100,000 | Default SDK settings | Payload size limit; field omission on download | Default SDK settings |
| Visibility latency | Immediate (same transaction) | Exporter batch interval | Several to tens of seconds | Exporter batch interval |
| Main risks | Dependence on SDK private attributes; buffer loss on stream interruption | Process-wide cache marks; semconv changes | Wrong parents can't be corrected; dual-write complexity | Cannot stop direct `attach` in user code |

### If-Then Architecture Selection Guide

- **If** your service is *itself an observability platform* and the platform calls LLMs directly (playground, judges, etc.) → **Then** choose Phoenix-style **dedicated TracerProvider + ambient Context blocking + synchronous storage**. Physically separating platform APM from customer traces matters most.
- **If** your agent is an async generator structure that `yield`s streaming events → **Then**, whatever framework you use, put an ADK-style **"snapshot holding + per-step attach/detach"** wrapper at the runtime boundary. Without it, no backend improvement will help; the tree is already wrong at the client.
- **If** sub-agents may cross into other processes, queues, or durable activities and lose the parent link → **Then** adopt PydanticAI-style **baggage-based identifier redundancy** (`gen_ai.agent.call.id`, root conversation ID). Even if links break, you can reconstruct the tree through attribute joins.
- **If** you are in a regulated industry or PII leakage would be catastrophic → **Then** replace the global content-capture flag with a **span-bound fail-closed policy**.
- **If** you must gather traces from multiple languages and teams in one place and loss is unacceptable → **Then** choose a Langfuse-style **raw preservation → queue → append-only storage** pipeline. In exchange, you give up real-time visibility.
- **If** two or more of the above apply (most production systems) → **Then** combine them in layers. **D+B on the client** (tree correctness, identifiers, policy) and **C for ingestion** (preservation, reprocessing) is the usual right answer.

---

## 5. Applying It to My Project (Experiment Design)

### 5-1. Scenario: Fintech Customer-Support Multi-Agent

- **Setup:** A router agent receives user questions and branches to `account_agent` (account lookup tools), `policy_agent` (terms-and-conditions RAG), and `escalation_agent` (handoff to a human agent). `policy_agent` in turn calls a `summarizer` sub-agent.
- **Runtime environment:** Tokens are streamed over FastAPI SSE. Long-running work (dispute filing) runs in Temporal activities.
- **Current problem:** Assume that in about 30% of wrong-answer reports the trace tree is broken, or HTTP handler and DB spans are mixed in, so RCA takes 40+ minutes on average. An audit also found cases where account numbers remained in spans.

### 5-2. Experiment Groups

| Group | Configuration | Intent |
|---|---|---|
| **A (Baseline)** | OTel auto-instrumentation only (FastAPI, httpx, LLM SDK). One global TracerProvider, global content-capture flag on | Reproduce the current state |
| **B (Runtime boundary hardening)** | A + ADK-style `stream_in_scope` wrapper on every agent event generator + Phoenix-style separation of the LLM plane into its own provider and detached context | Measure the effect of improving only client-side tree correctness |
| **C (Identifier/policy hardening)** | A + PydanticAI-style baggage propagation (`gen_ai.agent.call.id`, `gen_ai.conversation.id`, root conversation ID) + span-bound fail-closed content policy + Temporal replay-safe provider | Measure whether attributes can restore broken links, and the PII control effect |
| **D (Hybrid)** | B + C + Langfuse-style ingestion pipeline (store raw OTLP in object storage → queue → append-only storage, reprocessing job) | Target production architecture |

### 5-3. Metrics

| Metric | Definition | Collection method |
|---|---|---|
| **Orphan Span Rate** | Share of spans whose parent span ID exists but whose parent cannot be found in the same trace | Self-join query on storage |
| **Wrong-Parent Rate** | Share of spans whose parent has already passed its `end_time` and whose own `start_time` is after the parent's end | Time-inversion check query (directly measures the symptom ADK prevents) |
| **Foreign Span Contamination** | Number of HTTP handler and DB query spans mixed into agent traces | Filter by span name and instrumentation scope |
| **Reattach Success Rate** | Share of sub-traces with broken parent links that were rejoined to the root run via baggage identifiers | Join on `gen_ai.agent.call.id` |
| **PII Leak Count** | Number of PII patterns detected in spans of requests whose content policy is off | DLP scanner batch |
| **Replay Duplicate Rate** | Share of spans duplicated by Temporal replay | Compare span counts for the same activity attempt |
| **Span Loss Rate** | Stored span count relative to spans exported by the client | Compare client counter with storage count |
| **Ingest-to-Visible p95** | Delay from export time until the trace is viewable in the UI | Inject synthetic traces |
| **RCA MTTR** | Time from wrong-answer report to identifying the root-cause node | Blind experiment with on-call engineers (same 20 incidents) |
| **Overhead** | Increase in agent request p99 latency and CPU | Load test |

### 5-4. Hypotheses to Validate

- **H1:** B reduces Wrong-Parent Rate by **90% or more** versus A. The difference should be largest when stream-interruption (client disconnect) scenarios are deliberately injected.
- **H2:** C cannot reduce Orphan Spans themselves at Temporal activity boundaries, but it raises Reattach Success Rate to **95% or more**, shortening RCA MTTR. That is, "tree links" and "identifier joins" are complements, not substitutes.
- **H3:** C's fail-closed policy brings PII leaks on the request following an SSE interruption to **zero**. The price is that content may be missing from some spans (under 5%) that should have recorded it, and this omission rate is reported alongside.
- **H4:** D keeps Span Loss Rate lowest but increases Ingest-to-Visible p95 by several seconds or more versus A. For on-call RCA, this delay has no meaningful effect on MTTR (reports arrive minutes after the incident).
- **H5:** In every group, the p99 request latency increase is **under 3%**. If it exceeds that, the likely cause is the path that records the entire conversation history as attributes, so instead of raising the attribute limit, consider switching to events or external storage references.

### 5-5. Experiment Operation Notes

- Fix the fault-injection set. The baseline set is client disconnect, tool timeout, sub-agent exception, Temporal worker restart, and a long conversation of 200+ turns.
- For RCA MTTR, cross-assign engineers across groups so that the same engineer never sees the same incident twice; otherwise learning effects contaminate the results.

---

## 6. Applicability and Remaining Limitations

### 6-1. Edge Cases

- **Direct `context.attach` in user code:** An ADK-style wrapper protects only generators owned by the framework. If a custom tool or agent keeps an attach across a yield, the same problem returns. Supplement with lint rules or a code review checklist.
- **Tools that move to thread or process pools:** For tools run via `run_in_executor` or multiprocessing, contextvars may not propagate automatically (especially across process boundaries). Explicit `traceparent` and baggage serialization are required.
- **Buffer loss on stream interruption:** A Phoenix-style in-memory buffer may fail to record the spans collected so far if a stream is cut mid-way. The paradox is that "interrupted requests" are the ones that most need debugging. You need `finally` handling that flushes on the cancellation path too.
- **Process-wide state and horizontal scaling:** Observability state held process-wide, like PydanticAI's cache marks, is not shared across replicas. Without sticky sessions, per-conversation metrics are fragmented across as many pieces as there are replicas.
- **semconv changes:** Development-stage GenAI semconv attributes may be renamed. If dashboards and alerts hard-code attribute names, they silently break on upgrade.
- **No correction on the ingestion side:** A Langfuse-style pipeline only preserves raw data; it cannot fix a parent the client wired incorrectly. Reprocessing can fix only transformation bugs, not instrumentation bugs.

### 6-2. Production Checklist

1. **Have you defined a tree-integrity SLO?** Keep Orphan Span Rate and Wrong-Parent Rate on a standing dashboard, and alert when a post-deploy threshold (e.g., 0.5%) is exceeded. Broken trees are mostly silent failures.
2. **Are the LLM observability plane and the service APM plane separated?** If you run both in the same process, explicitly separate the provider, resource attributes, and ambient Context handling.
3. **Is content capture fail-closed per request (span)?** If you manage it with only a global flag, run a leak test using a stream-interruption scenario. Separate external payloads, such as MCP and HTTP bodies, under their own consent flag.
4. **Can you recover when links break?** Copy the run ID and root conversation ID onto every span as attributes, and if you use a durable engine, verify span suppression during replay.
5. **Do you preserve raw data and have a reprocessing path?** When deploying ingestion transformation logic, confirm you can reprocess from the raw data, and that no attributes are being evicted by the attribute limit (default 128).

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "Why is it a problem to yield while an OTel context is attached in an async generator? Can't you just wrap it in `with tracer.start_as_current_span()`?"

**Model line of reasoning:**
1. **Mechanism:** OTel's `attach` returns a contextvars token, and `detach` must reset that token **in the Context that created it**. A generator pauses at yield and is resumed or closed in the consumer's Context. So the `with` block's `__exit__` may run in a different Context.
2. **Symptom:** When detach fails, it doesn't raise; it only logs. The result is that an already-ended span stays as the consumer's current span, and every later span attaches beneath it. The tree exists but is **wrong**, which is more dangerous than having no tree at all.
3. **Solution and trade-offs:** Hold the context as a value and wrap each `__anext__` step in an attach/detach pair. The cost is extra contextvar operations per step, which is negligible compared with LLM call latency. The bigger cost is the **implementation complexity** of applying the same rule to exception delivery (`athrow`) and shutdown (`aclose`).
4. **Acknowledge the limit:** Mentioning that user code outside the framework can still attach directly, and that this cannot be prevented, makes the answer sound senior.

### Q2. "If you already have parent-child links, why copy the run ID again via baggage? Isn't that redundant?"

**Model line of reasoning:**
1. **A link is a single point of failure.** Passing through just one of a durable activity, a queue, a separate process, or an uninstrumented third-party library can sever the parent span ID.
2. **Attributes are an independent recovery path.** If every span carries `gen_ai.agent.call.id` and the root conversation ID, you can gather "all spans belonging to this run" by join even when links are broken. You may lose some of the tree's shape, but you don't lose **membership**.
3. **Trade-offs:** Baggage is also propagated in HTTP headers of downstream calls, so you must manage its size and **external leakage**. For calls that cross trust boundaries, strip baggage or filter it through an allowlist. Also, extra attributes per span slightly increase storage cost.
4. **Conclusion:** Links carry "structure" and attributes carry "membership"; they are different contracts, so this is redundancy, not duplication.

### Q3. "Why design content capture as fail-closed? If the prompt needed for debugging is missing, doesn't RCA get harder?"

**Model line of reasoning:**
1. **Asymmetric cost:** Missing content makes debugging somewhat more inconvenient, but a leak leads to regulatory violations and loss of trust, and cannot be undone. When costs are asymmetric, set the default on the side of the cheaper failure.
2. **Why a global flag isn't enough:** If an interrupted stream tangles the Context, a previous request's "capture allowed" policy can be applied to the next request's spans. If you bind the policy to a span ID, only "the policy set for the span in front of me" is honored.
3. **RCA compensation:** Always recording hashes, lengths, token counts, and provider request-ids makes most root-cause analysis possible. If needed, keep the content encrypted in a separate secure store and audit access to it.
4. **Measurement:** In the experiment, report "omission rate" and "zero leaks" together, and show with data whether the trade-off is actually tolerable.

### Q4. "If you build the ingestion pipeline as S3 → queue → append-only like Langfuse, you lose real-time visibility. Would you still do it?"

**Model line of reasoning:**
1. **Separate the requirements:** Observability data has two consumers: real-time alerting (latency, error rate) and post-hoc RCA (browsing trace trees). Handle the former through the metrics path; the trace store can prioritize **completeness**.
2. **The value of raw preservation:** If a transformation bug loses spans, the trace for exactly the failing request is missing. With the raw data, you can fix the transformation and reprocess. That value outweighs a few seconds of delay.
3. **Append-only and immutability:** An OTel span is immutable data exported once at its end, so you can get write throughput and cut query cost without upserts or dedup. Conversely, in a legacy event model where the same id is updated many times, you have to accept merge costs like `LIMIT 1 BY id`.
4. **Exception conditions:** If the platform itself calls LLMs and must show results immediately on the same screen (playground, experiments), synchronous storage like Phoenix's is right. So the answer is not "always a queue" but splitting paths based on **who views that trace, and when**.
5. **State the limit:** Add that no ingestion pipeline can correct a parent the client wired incorrectly, so investment in tree correctness must come first at the client runtime boundary, and the answer is complete.
