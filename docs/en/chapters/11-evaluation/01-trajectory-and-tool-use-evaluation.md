---
chapter: "11"
chapter_title: "Evaluation"
problem_id: "11-01"
title: "Evaluate an Agent's Tool Selection and Intermediate Trajectory, Not Just the Final Answer"
repos: [deepeval, phoenix, adk-python, langfuse]
tags: [trajectory-evaluation, span-level-eval, loop-detection, agent-as-a-judge, online-evaluation, llm-as-judge]
---

# Chapter 11. Evaluation — Problem 01. Evaluate an Agent's Tool Selection and Intermediate Trajectory, Not Just the Final Answer

> **Core question:** How do you evaluate what an agent does along the way?

## 1. Problem Statement

Evaluation setups that grade only the final answer (`final_response == expected`, or an LLM judge asking "does the answer fit the question?") have a structural blind spot. In production, the following situations keep recurring.

- **Lucky success:** An incident-analysis agent calls `search_logs(query="timeout")` 15 times with identical arguments. Then it lands on the right answer from a single log line left at the end of its context. The final-answer score is 1.0, but the token cost is 5–10x that of a healthy path, and on the next deploy the same loop may end in a timeout.
- **Right answer, wrong evidence:** A RAG agent retrieves three irrelevant documents, then writes the correct answer from the model's prior knowledge. The final-answer evaluation passes. But unless you look at per-document relevance on the retriever span, you miss the fact that the retrieval pipeline is broken.
- **Intermediate actions invisible to the judge:** The agent prints a plan such as "1) check logs → 2) check metrics → 3) conclude" as text *before* its tool calls. The judge, however, receives only the last text. A rubric like "did the agent present a plan?" therefore always fails. ADK PR #5316 is exactly this case.
- **Multi-turn / multi-agent boundaries:** After a handoff to a sub-agent via `transfer_to_agent`, you can't cleanly tell which turn or which agent owns the subsequent behavior. In a chat session where you can't tell when the conversation has "ended," even the evaluation time is undefined.

Leaving this unaddressed causes three failures. ① **Cost blow-up:** tool loops ship through regression tests. ② **Illusory accuracy:** unsupported correct answers pile up, then collapse the moment the data distribution shifts. ③ **Untraceable regressions:** when the score drops, you can't tell which step is responsible. You need a system that breaks the unit of evaluation down into **answer → span (step) → trace (trajectory) → session (multi-turn)**.

This chapter dissects how four open-source projects attack this problem at different layers.
- **DeepEval:** provides *algorithms that score* trajectories.
- **Phoenix:** provides *the data model and operational queue* that attach evaluation results to span/session keys.
- **ADK:** *generates trajectories through the same path as production*.
- **Langfuse:** handles *isolation and observability of the evaluation pipeline itself*.

---

## 2. How Each Open-Source Project Solves It

### Approach A. DeepEval — A loop-detection metric that analyzes traces deterministically, and an Agent-as-a-judge that picks its own evaluators

DeepEval ships two mechanisms. **(A-1)** `AgentLoopDetectionMetric` catches "unnecessary repetition" from the trace alone, with no LLM. **(A-2)** `AgentJudge` is an agent that selects the trajectory evaluators themselves.

#### A-1. `AgentLoopDetectionMetric` — Trajectory-degradation monitoring at 0 cost and 0 ms

- **Execution flow:**
  Enter `_calculate_metric` → if `_trace_dict` is `None`, immediately return score `0.0` with reason `'No trace data found'` → `_extract_all_spans` recursively walks the `children` tree and splits spans into `type=='tool'` / `type=='llm'` → `_score_tool_repetition` → `_score_reasoning_stagnation` → `_score_call_graph_cycles` → record `score_breakdown` → weighted combination via `_combine_scores` → in `strict_mode`, return `0.0` if below threshold → build `reason` from only the signals scoring below 1.0

- **Key implementation details:**
  - **Signal 1 — tool repetition:** Counts calls to the same `(name, args)` tool. Per the docstring, the signal scores 0.5 at `repetition_threshold = 3` and 0.0 at twice that (6 calls). The "same tool called 15 times" case from Section 1 drops this signal straight to 0.0.
  - **Signal 2 — reasoning stagnation:** Between consecutive LLM outputs, it computes both **bigram Jaccard** and **`SequenceMatcher`** similarity and takes the *maximum*. Jaccard catches stagnation where only word order changed; SequenceMatcher catches string-level repetition. `similarity_threshold = 0.85`, and `_STOP_WORDS` are removed before computing. This keeps boilerplate like "Let me check…" or "I will now…" from inflating similarity.
  - **Signal 3 — call-graph cycles:** Labels each span `type:name:input_hash` and detects cycles with DFS.
  - Each of the three signals can be turned off individually via `check_tool_repetition` / `check_reasoning_stagnation` / `check_call_graph_cycles` (all default to `True`). The metric's pass threshold is `threshold = 0.5`.
  - `evaluator_info` declares `eval_modes=[EvaluatorEvalMode.DETERMINISTIC]`, `requires_trace = True`, and the target as TRAJECTORY. That's why it's found as a "deterministic evaluator for trajectories" in A-2's Agent Judge catalog.

- **Implementation code:**
  - [agent_loop_detection.py (L21-L69)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L21-L69) — `_STOP_WORDS`
  - [agent_loop_detection.py (L72-L119)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L72-L119) — docstring covering the three signals, design decisions, and limitations
  - [agent_loop_detection.py (L121-L171)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L121-L171) — `evaluator_info`, `__init__` defaults
  - [agent_loop_detection.py (L235-L316)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L235-L316) — `_calculate_metric`, `_extract_all_spans`

- **Pros / Cons / When to use:**
  - Pros: Runs on every CI and production pipeline pass with no API key, cost, or latency. The same trace always yields the same score, which suits regression comparison. `score_breakdown` immediately tells you whether the problem is "tool repetition" or "reasoning stagnation."
  - Cons: Misses outputs that mean the same thing but are worded very differently (paraphrase loops). Because it identifies nodes by `type:name:input_hash` with no span UUID, it can falsely flag *different* spans that share a label as a cycle.
  - When to use: As a cheap first gate that blocks "same tool repeated" and "same thought repeated" degradation on every deploy.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - Docstring (L99-L101): *"Fully deterministic — no LLM / API key required. This is intentional: the metric is designed to run in production pipelines at zero cost and zero latency."*
    - Docstring (L84-L88): States that taking the max of Jaccard and SequenceMatcher catches stagnation where only word order changed, and that stop words prevent boilerplate from inflating the score.
    - Docstring (L109-L118): Acknowledges cycle false positives caused by the lack of span UUIDs and missed detection of semantic stagnation as limitations, and mentions an LLM-judge mode as a future option.
    - Issue/PR: No explicit mention in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - Making the three signals individually toggleable looks like a way to reduce false positives for agents with *legitimate repetition*, such as polling.
    - Scoring zero when there's no trace is a conservative choice that treats "missing instrumentation" as failure too. The flip side is diagnostic ambiguity: a missing trace and a real loop both show up as the same 0.

#### A-2. `AgentJudge` — A judge agent that picks trajectory evaluators from a natural-language request

- **Execution flow:**
  Determine the test-case type (`ConversationalTestCase` → MULTI_TURN, `LLMTestCase` with an attached trace → TRAJECTORY, anything else → SINGLE_TURN) → the agent searches the `deepeval.semantic_layer.evaluator` catalog via `list_evaluators` / `describe_evaluator` → build `CatalogEntry(evaluator_class, eval_mode, arguments)` → if several modes are runnable, choose in `_MODE_PREFERENCE` order → truncate tool results and accumulate them into the prompt → final verdict via the `give_verdict` tool (`_FORCE_VERDICT`) → record `score`, `reason`, `steps`, and `checks` in `AgentJudgeRun`

- **Key implementation details:**
  - Mode priority `_MODE_PREFERENCE`: `DETERMINISTIC → LLM → HYBRID → SYSTEM_ONE → DECISION_MODEL`. Evaluators that need no model are used first.
  - `_JUDGE_SET_ARGUMENTS` (`model`, `threshold`, `strict_mode`, etc.) are set by the judge itself, not decided by the agent.
  - Caps to prevent context blow-up: `_MAX_RESULT_CHARS = 6000`, `_MAX_FIELD_CHARS = 2000`, `_MAX_PAGE_CHARS = 4500`, `_MAX_QUERY_ROWS = 25`, `_MAX_FLAGGED = 20`.
  - Query operators for trace lookup are restricted to `_QUERY_OPS = ['=', '!=', '<', '<=', '>', '>=', 'contains']`.
  - If the model doesn't support native tool calling, each step falls back to a structured-output call.

- **Implementation code:**
  - [agent_judge.py (L1-L20)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L1-L20) — module docstring
  - [agent_judge.py (L108-L176)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L108-L176) — cap constants, `_JUDGE_SET_ARGUMENTS`, `_TARGET_DESCRIPTIONS`, `_MODE_PREFERENCE`
  - [agent_judge.py (L179-L222)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L179-L222) — `JudgeTool`, `ArgumentSpec`, `CatalogEntry`, `AgentJudgeRun`

- **Pros / Cons / When to use:**
  - Pros: You can start evaluating without knowing the metrics. Preferring deterministic modes reduces cost and nondeterminism. The tool schema stays the same size no matter how many evaluators exist.
  - Cons: Evaluator *selection* depends on an LLM, so different combinations can come out on different runs. The result cap (6,000 chars) can truncate details of long trajectories.
  - When to use: An exploratory stage where evaluation criteria aren't yet formalized. To use it as a regression gate, you must freeze the selected combination.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - Docstring (L1-L20): *"It is a higher-level way to evaluate than picking metrics yourself"*, *"The agent works through a small, fixed set of tools rather than one tool per evaluator"*
    - Comment (L128-L129): *"Keep each tool result ... small enough that a long run still fits in the judge's prompt."*
    - Comment (L168-L169): *"the judge prefers the one the user set globally, then this order: no model first, then the judge's own LLM."*
    - Issue/PR: No explicit mention in the collected PR/Issue data.
  - 🧠 **AI Code Inference:**
    - Hiding threshold and strict_mode from the judge agent appears intended to keep the judge from manipulating its own pass criteria, preserving gate consistency.
    - The catalog-search tool design seems chosen to avoid the prompt growth of "N evaluators = N tools."

---

### Approach B. Arize Phoenix — Attach evaluation results to `span_id`, document position, and session keys; evaluate online trajectories through a DB work queue

Phoenix focuses less on "how to score" and more on **"where on the trajectory to attach evaluation results, and when to evaluate."**

#### B-1. `SpanEvaluations` / `DocumentEvaluations` — Containers for step-level evaluation

- **Execution flow:**
  Input an evaluation-result DataFrame → `_clean_dataframe` auto-sets the index via `find_valid_index_names` → `is_valid_result_columns` validates result-column dtypes → normalize the alias `span_id` to `context.span_id` (unalias) and keep only result columns → `to_pyarrow_table` writes `b'arize'` metadata (eval_id, eval_name, eval_type) → `save` stores to `evaluations-{id}.parquet`

- **Key implementation details:**
  - `NeedsResultColumns` validates that `score` is numeric and `label` / `explanation` are strings.
  - Index schema: `SpanEvaluations` uses `('context.span_id', 'span_id')`; `DocumentEvaluations` adds `('document_position', 'position')`. This lets you record down to the level of **"the 3rd document of this retriever span is irrelevant"** on the trajectory.
  - The column prefix is `EVAL_NAME_COLUMN_PREFIX = 'eval.'` and the filename convention is `EVAL_PARQUET_FILE_NAME = 'evaluations-{id}.parquet'`.

- **Implementation code:**
  - [span_evaluations.py (L61-L81)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py#L61-L81) — `NeedsResultColumns`
  - [span_evaluations.py (L125-L156)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py#L125-L156) — `Evaluations._clean_dataframe`
  - [span_evaluations.py (L252-L319)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py#L252-L319) — `SpanEvaluations` / `DocumentEvaluations`

- **Design intent:**
  - 📌 **Developer Evidence:** The `SpanEvaluations` docstring describes the class as a per-span annotation for a single evaluation task such as toxicity or hallucination, and states that it can be attached to `TraceDatasets` and joined and analyzed alongside spans. The `DocumentEvaluations` docstring states it is a container for document-level evaluations such as relevance. Issue/PR: no explicit mention in the collected data.
  - 🧠 **AI Code Inference:** `__init_subclass__` injects the index schema declaratively, making it easy to extend the unit of evaluation. Aligning evaluation results to the **same key system as traces (`context.span_id`)** is what makes it possible to query "which step on the trajectory was wrong."

#### B-2. Span- and session-level online evaluation queue with quiet-period scheduling

- **Execution flow:**
  Ingest spans → update `project_sessions.last_span_ingested_at` monotonically once per batch → `SpanEvaluationProducer` / `SessionEvaluationProducer` create **idempotent work items** keyed by eligible criteria and a config fingerprint → for sessions, check that `evaluationDelaySeconds` has elapsed and `content_complete` holds, then schedule → `EvaluationConsumer` claims → session hydration (first root span per trace, building a User/Assistant transcript from up to 1,000 traces) → run LLM/CODE/BUILTIN evaluators → publish as session annotations → close the evaluate-once key

- **Key implementation details:**
  - `EvaluationTarget` is SPAN / TRACE / SESSION. Spans are evaluated on arrival (delay 0); a session is treated as a "finished trajectory" when no new spans arrive for `DEFAULT_EVALUATION_DELAY_SECONDS = 300`. The floor is `MINIMUM_EVALUATION_DELAY_SECONDS = 10`.
  - `EvalWorkStatus` is broken down into `PENDING / RUNNING / DONE / ERROR / FAILED / EXPIRED / DROPPED / CONTENT_LOST / FILTERED_OUT / SAMPLED_OUT`, so it records even **"why something wasn't evaluated."**
  - The evaluator implementation version goes into the fingerprint, so when a builtin evaluator's implementation changes, re-evaluation is scheduled automatically.
  - Operational toggles: `PHOENIX_ONLINE_EVAL_SESSION_ENABLED`, `PHOENIX_ONLINE_EVAL_MAX_EVALUATOR_CONCURRENCY`.

- **Implementation code:**
  - [models.py (L222-L243)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/db/models.py#L222-L243) — `EvalWorkStatus` / `EvaluationTarget` / `DEFAULT_EVALUATION_DELAY_SECONDS`
  - [app.py (L175-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/app.py#L175-L185) — server wiring of producers, consumers, and concurrency metrics

- **Pros / Cons / When to use:**
  - Pros: Can evaluate an entire multi-turn session as a single trajectory. DB-time-based claims and retries keep it safe with multiple replicas. Step-level evaluations join precisely to traces.
  - Cons: v1 is evaluate-once per session, so later activity does not trigger re-evaluation (deferred to #14903). TRACE-target execution is not yet supported. The B-1 containers are pandas/pyarrow batch-style, with one object per eval_name, so carrying multiple metrics means creating multiple objects.
  - When to use: Continuously monitoring production chat/agent sessions with LLM-as-judge, and tracking RAG document relevance at the step level.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - models.py comment (L238-L239): States that traces and sessions get a quiet period before evaluation, while spans are evaluated on arrival and store 0.
    - PR #14501: States that transient provider failures do not consume an attempt, and that stale configs are expired before execution.
    - PR #14460: States that liveness-write failures are isolated with a savepoint so they don't roll back already-inserted spans.
  - 🧠 **AI Code Inference:** Conversational agents have no explicit "session end" signal. This looks like a pragmatic compromise that defines a "completed trajectory" with a *delay-based heuristic*. Splitting statuses finely, as with `SAMPLED_OUT` and `CONTENT_LOST`, appears intended to make evaluation coverage itself an observable metric.

---

### Approach C. Google ADK (Python) — Generate trajectories by layering an eval plugin on the same Runner/App as production, and pass even intermediate text to the judge

ADK starts from the question, "How must a trajectory be *produced* for evaluation to be meaningful?" If the evaluation harness runs with different settings than production, the resulting trajectory isn't a production trajectory.

- **Execution flow:**
  `_get_or_create_eval_session`: if a pinned `session_id` exists, reuse it via `get_session`; otherwise `create_session`, then deep-copy `initial_session.events`, `mark_restored`, and append → `_build_eval_runner_kwargs`: if an app exists, `app.model_copy(plugins + internal_eval_plugins, root_agent=target)`; otherwise wrap with `App.model_construct` → during execution, determine turn boundaries with `_TURN_ENDING_FUNCTION_CALLS` and split the trajectory → `InferenceStatus.FAILURE` is stored as a not-evaluated result → if `include_intermediate_responses_in_final` is on, text before tool calls is included in the judge prompt

- **Key implementation details:**
  - `_TURN_ENDING_FUNCTION_CALLS = {'finish_task', 'transfer_to_agent', 'task_completed'}`: Because a multi-agent handoff (`transfer_to_agent`) is treated as the end of a turn, behavior after the handoff to a sub-agent doesn't bleed into the previous agent's trajectory.
  - Swapping in the evaluation target via `root_agent=target` enables **evaluating a sub-agent in isolation**.
  - The default app/user is `('EvaluationGenerator', 'test_user_id')`, and Live (audio) evaluation processes in `_AUDIO_CHUNK_BYTES = 16000` units.
  - `include_intermediate_responses_in_final: bool = False`: first added to `RubricsBasedCriterion` (#5316), then promoted to `BaseCriterion` (#5698).
  - The server (`fast_api.py`) has built-in EvalSets / EvalSetResults managers.

- **Implementation code:**
  - [evaluation_generator.py (L86-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L86-L93) — `_TURN_ENDING_FUNCTION_CALLS`
  - [evaluation_generator.py (L151-L181)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L151-L181) — `_get_or_create_eval_session`
  - [evaluation_generator.py (L190-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L190-L231) — `_build_eval_runner_kwargs`
  - [fast_api.py (L252-L265)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/cli/fast_api.py#L252-L265) — `create_eval_managers`

- **Pros / Cons / When to use:**
  - Pros: Evaluation and production share one execution path, reducing false regressions caused by differences in context-cache or resumability settings. Being copy-based, it has no side effects on the user's App instance. User simulators and Live drivers cover multi-turn trajectories too.
  - Cons: LLM-as-judge metrics are nondeterministic and depend on threshold settings. Because including intermediate responses is off by default, users must understand exactly what a metric is looking at.
  - When to use: When you change prompts or models and need to regression-test tool trajectories and final responses per sub-agent.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - `_build_eval_runner_kwargs` docstring: *"the App's context_cache_config, resumability_config, and any other application-wide configuration participate in the eval run. The copy leaves the caller's App instance untouched"*
    - Comment: *"A pinned id may name a session the caller prepared, so reuse it instead of replacing it"*
    - PR #5316: *"From the user's perspective this is one continuous response. But the rubric evaluator only judges step 3."*
    - PR #3805: Handles, defense-in-depth style, the exception (#2729) caused by accessing `inferences=None` when inference fails.
  - 🧠 **AI Code Inference:** By implementing evaluation as **plugin injection** rather than a separate harness, ADK makes its callback/plugin system the shared extension point for both observability and evaluation. Treating `transfer_to_agent` as a turn end appears designed to cut multi-agent handoff trajectories precisely at evaluation-unit boundaries.

---

### Approach D. Langfuse — A dual pipeline that runs LLM-as-a-Judge and code evaluation in an isolated internal environment

Langfuse is less about *trajectory-scoring algorithms* and more about **safely operating trace-level evaluation as an asynchronous pipeline**. The key is preventing the "evaluation triggers evaluation" recursion that appears the moment you attach trajectory evaluation to production.

- **Execution flow:**
  Trace ingestion completes → publish to TraceUpsertQueue → call `createEvalJobs()` (unifies three sources: TraceQueue / DatasetRunItemUpsert / CreateEvalQueue) → `isInternalEvalEnvironment()` check: environments with the `langfuse-` prefix are blocked from eval-job creation → branch on `EvalTemplateType`: LLM goes to `executeLlmEvaluator()`, CODE goes to the code-eval dispatcher (Local/Lambda) → `completeEvalExecution()` → validate with `scoreRecordInsertSchema` → write to the ClickHouse scores table → the trace of the evaluation run itself flows through `createAiSdkTelemetryCapture()` → `publishInternalOtelSpans()` → the same ingestion pipeline

- **Key implementation details:**
  - Uses the internal-environment enum `LangfuseInternalTraceEnvironment.LLMJudge` / `.CodeEval`. `isLangfuseInternal: true` is propagated in queue messages so the consumer parses with the internal ingestion schema and preserves the reserved `langfuse-` prefix.
  - `JobTimeScope: 'NEW' | 'EXISTING'` distinguishes live-trace evaluation from batch evaluation of historical traces. When you introduce a new trajectory metric, you can apply it retroactively to past trajectories.
  - The UI uses `isEvaluatorExecution` to show an evaluator link on LLMJudge/CodeEval-environment observations, distinguishing evaluation-run traces from user traces.

- **Implementation code:**
  - [evalService.ts (L105-L156)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/features/evaluation/evalService.ts#L105-L156) — `createEvalJobs`
  - [telemetry.ts (L90-L128)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/llm/ai-sdk/telemetry.ts#L90-L128) — `createAiSdkTelemetryCapture`
  - [ObservationDetailViewHeader.tsx (L115-L127)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/traces/components/ObservationDetailView/components/ObservationDetailViewHeader/ObservationDetailViewHeader.tsx#L115-L127) — `isEvaluatorExecution`

- **Pros / Cons / When to use:**
  - Pros: Judge-run traces are observed through the same pipeline, so *evaluation cost and latency* are tracked. LLM and CODE evaluations share score storage and retry paths. Loop prevention is enforced at the environment-schema level.
  - Cons: Execution is asynchronous after TraceQueue, so real-time result checks lag. The Lambda dispatcher's cold starts affect throughput. Trajectory-specific metrics (e.g., loop detection) must be built by users as templates.
  - When to use: Production pipelines that need automatic regression detection on prompt or model changes, and dataset-based experiments.

- **Design intent:**
  - 📌 **Developer Evidence:**
    - telemetry.ts L102-L104 comment: *"Safeguard: All internal traces must use LangfuseInternalTraceEnvironment enum values / This prevents infinite eval loops (user trace → eval → eval trace → another eval)"*
    - OtelIngestionProcessorConfig comment (L136-L142): *"Marks Langfuse-internal telemetry (e.g. LLM-as-a-judge / prompt-experiment executions). Propagated through the ingestion queue … preserving the reserved langfuse- environment prefix"*
    - PR #13685: Adds CODE templates because an LLM judge alone cannot evaluate deterministic logic (regex, JSON schema validation).
  - 🧠 **AI Code Inference:** This is a *self-referential observability* pattern: the evaluation infrastructure itself is monitored with the same observability tool. Propagating the `isLangfuseInternal` flag resembles the metadata propagation approach of W3C TraceContext.

---

## 3. Tracing the Issue · PR Decision Process

### 3-1. Phoenix: From "evaluate spans immediately" to "evaluate session trajectories"

```mermaid
flowchart LR
  A["Problem: online span evaluation lacks durable coordination, session activity time untracked"] --> B["PR #14460: leased cursor watermark and idempotent work units, builtin version in fingerprint"]
  B --> C["PR #14467: quiet delay 300s/10s, content_complete, evaluate-once"]
  C --> D["After review: reworked with last_activity_at and evaluated_through watermarks, ingestion cost ~1% worst case"]
  D --> E["PR #14501: shared claim-to-terminal for SPAN/SESSION, root-span transcript up to 1,000 traces"]
  E --> F["Remaining limits: re-evaluation and revision fencing in #14903, TRACE target unsupported"]
```

- [PR #14460 — feat(online-eval): session eval queue](https://github.com/Arize-ai/phoenix/pull/14460)
  - 📌 **Developer Evidence:** Introduced a leased cursor watermark and idempotent work units. Included the builtin implementation version in the fingerprint. Session liveness updates are isolated with a savepoint, so a failure doesn't roll back span insertion. `evaluation_delay_seconds` and the session work table were split out into #14467.
  - 🧠 **AI Code Inference:** The principle is "don't let evaluation failures spread into ingestion failures." It reveals the priority that the evaluation layer must not harm the availability of the observability layer.
- [PR #14467 — session evaluation sweep and evaluation-delay API](https://github.com/Arize-ai/phoenix/pull/14467)
  - 📌 **Developer Evidence:** Session-level evaluation must determine when a session has ended, and must not evaluate partially deleted sessions. To that end, it adopted a default 300 s / minimum 10 s quiet delay, `content_complete`, and an evaluate-once contract. After review it was reworked into a `last_activity_at` and `evaluated_through` watermark structure, and ingestion cost was benchmarked at roughly 1% in the worst case. Session criteria with filters or sampling were excluded from the sweep.
  - 🧠 **AI Code Inference:** Adopting the session-activity update on the ingestion path only after quantifying its cost (~1%) is a case of resolving, with data, the concern that trajectory evaluation burdens the hot path.
- [PR #14501 — execute session evaluations](https://github.com/Arize-ai/phoenix/pull/14501)
  - 📌 **Developer Evidence:** SPAN and SESSION share the same claim-to-terminal lifecycle. Transient provider errors do not consume an attempt. Statuses such as `TRANSCRIPT_TOO_LARGE` are treated as deterministic states that aren't counted.
  - 🧠 **AI Code Inference:** It classifies "judge-model outage" and "defect in the evaluated target" as different failures. Even if the judge provider wobbles, trajectory-evaluation coverage doesn't collapse.

### 3-2. ADK: Two fixes around "what the judge sees"

```mermaid
flowchart LR
  A["Issue #2729: exception accessing None inferences on inference failure"] --> B["PR #3805: FAILURE filter and not-evaluated result storage"]
  C["Problem: pre-tool-call plan text never reaches the judge"] --> D["PR #5316: include_intermediate_responses_in_final on RubricsBasedCriterion"]
  D --> E["Review: get_text_from_content generalized to accept Invocation"]
  E --> F["PR #5698: flag has no effect in final_response_match_v2, promoted to BaseCriterion"]
  F --> G["Remaining limits: default is false, no retry for failed cases"]
```

- [PR #3805 — Handle None inferences in eval results for issue #2729](https://github.com/google/adk-python/pull/3805)
  - 📌 **Developer Evidence:** `evaluate()` filters out FAILURE, logs a warning, and stores a template `eval_case_result`. It adds one more safeguard through `_build_not_evaluated_eval_case_result`, a defense-in-depth approach, and was streamlined after review. Failed cases are recorded only as "not evaluated" and are not retried.
  - 🧠 **AI Code Inference:** This decision separates "trajectory generation failure" from "bad trajectory (score 0)." If cases where inference failed are tallied as 0, a provider outage looks like a quality regression. Conversely, if failures are silently dropped, the loss of coverage stays hidden. Leaving a separate not-evaluated result avoids both errors. It's the same line of judgment as Phoenix separating the `CONTENT_LOST` and `ERROR` statuses.

- PR #5316 — Add `include_intermediate_responses_in_final` to `RubricsBasedCriterion`
  - 📌 **Developer Evidence:**
    - PR body: *"From the user's perspective this is one continuous response. But the rubric evaluator only judges step 3."*
    - During review, `get_text_from_content` was generalized to accept `Invocation`-level input. This lets final and intermediate responses be extracted through the same path.
  - 🧠 **AI Code Inference:**
    - Defaulting to `False` looks like a choice to preserve backward compatibility with existing evaluation results.
    - The cost is that users with process-oriented rubrics like "present a plan" must turn this flag on explicitly. If they don't, the rubric keeps failing.
- PR #5698 — Promote the flag to `BaseCriterion`
  - 📌 **Developer Evidence:** The flag had no effect on other metrics such as `final_response_match_v2`. To fix this, it was lifted up to `BaseCriterion`.
  - 🧠 **AI Code Inference:** It turns "how far into the trajectory the judge looks" from a per-metric option into a **common contract of the evaluation criteria**. Any LLM-based metrics added later inherit the same visibility setting.

### 3-3. Langfuse: Blocking "evaluation triggers evaluation" recursion and adding CODE evaluation

```mermaid
flowchart LR
  A["Problem: judge runs are also ingested as traces and become evaluation targets again"] --> B["Enforce LangfuseInternalTraceEnvironment enum, reserve langfuse- prefix"]
  B --> C["Propagate isLangfuseInternal flag through the ingestion queue"]
  C --> D["createEvalJobs blocks job creation via isInternalEvalEnvironment check"]
  E["Problem: LLM judge cannot do deterministic checks like regex/JSON schema"] --> F["PR #13685: CODE evaluation template, Local/Lambda dispatchers"]
  D --> G["LLM and CODE share completeEvalExecution and the score-storage path"]
  F --> G
  G --> H["Remaining limits: async latency, Lambda cold start, trajectory-specific metrics are user-defined"]
```

- PR #13685 — Introduce the CODE evaluation template
  - 📌 **Developer Evidence:** The stated motivation is that an LLM judge alone cannot evaluate deterministic logic such as regex or JSON schema validation.
  - 🧠 **AI Code Inference:** This is the same direction as DeepEval preferring deterministic modes *inside* a metric. Langfuse solved it as an execution type at the *pipeline level*. As a result, users can implement trajectory rules such as loop detection themselves as CODE evaluators and accumulate results in the same score store.
- telemetry.ts safeguard comment
  - 📌 **Developer Evidence:** *"This prevents infinite eval loops (user trace → eval → eval trace → another eval)"* — [telemetry.ts (L90-L128)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/llm/ai-sdk/telemetry.ts#L90-L128)
  - 🧠 **AI Code Inference:** Recursion prevention isn't left to a single runtime `if`. It's enforced in two layers: an **environment-name schema (enum + reserved prefix)** and a queue-message flag. The structure makes it hard for a developer adding a new internal execution type to accidentally create a loop.

### 3-4. The decision pattern running through all four projects

```mermaid
flowchart LR
  A["Trajectory generation (ADK: production-identical Runner/App)"] --> B["Deterministic first gate (DeepEval LoopDetection, Langfuse CODE)"]
  B --> C["Step/document-level LLM evaluation (Phoenix Span/DocumentEvaluations)"]
  C --> D["Online session-trajectory evaluation (Phoenix quiet period)"]
  D --> E["Observing and isolating the evaluation pipeline itself (Langfuse internal env)"]
  E -.Feedback on regression-causing step.-> A
```

- 🧠 **AI Code Inference:** Three shared principles show up across the four projects' PR histories.
  - ① **Finer failure classification:** not-evaluated, `CONTENT_LOST`, and non-consuming transient errors. They distinguish "couldn't evaluate" from "bad."
  - ② **Determinism first:** `_MODE_PREFERENCE` and the CODE template.
  - ③ **Isolation so the evaluation layer doesn't harm the observability and execution layers:** savepoints, copy-based App, internal environment.

---

## 4. Technical Comparison and Selection Criteria

| Dimension | DeepEval | Arize Phoenix | Google ADK (Python) | Langfuse |
|---|---|---|---|---|
| Layer it addresses | Trajectory **scoring algorithms** | **Attachment point (keys) and online scheduling** of evaluation results | **Generation path** of evaluation trajectories | **Operation, isolation, and observability** of the evaluation pipeline |
| Evaluation unit | Trace (TRAJECTORY), single-turn, multi-turn | SPAN, document position, SESSION (TRACE execution unsupported) | Invocation (turn), sub-agent, multi-turn simulation | Trace, dataset run item |
| Deterministic evaluation | `AgentLoopDetectionMetric` (no LLM needed) | CODE/BUILTIN evaluators | Mix of tool-trajectory-matching metrics + LLM metrics | CODE template (PR #13685) |
| LLM judge visibility control | `AgentJudge` selects evaluators from a catalog, 6,000-char result cap | Session hydration (root-span-based transcript, up to 1,000 traces) | `include_intermediate_responses_in_final` (default False) | Defined by users via template variable mapping |
| Definition of "trajectory complete" | The entire input trace | Quiet period 300 s (min 10 s) + `content_complete` | `_TURN_ENDING_FUNCTION_CALLS` | Queue after trace ingestion completes |
| Failure classification | No trace → 0.0 (missing instrumentation and loop get the same score) | 10 `EvalWorkStatus` values | FAILURE → not-evaluated | Internal-environment blocking, shared retry path |
| Cost / latency | Deterministic metrics near 0 cost and 0 ms; AgentJudge makes multi-step LLM calls | Ingestion-path overhead ~1% worst case; sessions have a minimum delay | Evaluation = real agent execution, so same cost as production | Async, Lambda cold start |
| Reproducibility | Deterministic metrics fully reproducible; AgentJudge's selected combination varies | Config changes detected via fingerprint, evaluate-once | LLM metrics depend on threshold | Template versions and score history |
| Representative limitation | Misses paraphrase loops; cycle false positives from label collisions | No session re-evaluation (#14903) | Intermediate responses off by default, no retry on failure | Trajectory-specific metrics are user-implemented |
| Best-fit stage | CI regression gate, exploratory evaluation | Production monitoring, RAG step diagnosis | In-development regression tests, sub-agent-level validation | Running automated production evaluation, experiment management |

### If-Then Architecture Selection Guide

- **If** you want to block "same tool repeated / same thought repeated" degradation on every PR at no cost,
  **Then** put DeepEval `AgentLoopDetectionMetric` in CI as the first gate. For agents with legitimate repetition such as polling, turn off `check_tool_repetition` or separate those tools out of instrumentation.
- **If** you need to catch cases where the answer is right but the retrieval evidence is garbage,
  **Then** record `(span_id, document_position)`-level relevance with Phoenix `DocumentEvaluations`. Build a separate alert for "final answer correct ∧ retrieval relevance low."
- **If** trajectories pass in the evaluation harness but break only in production,
  **Then** follow ADK's `_build_eval_runner_kwargs` pattern. Have evaluation runs use the production App's settings (context cache, resumability, plugins) as-is, and only *inject* the evaluation plugin.
- **If** your rubric has items that ask about *process*, such as "did it present a plan first?",
  **Then** include intermediate responses in the judge input. In ADK, that's `include_intermediate_responses_in_final=True`. Verify with a test that the flag actually applies to the metric in question (the no-op problem before #5698).
- **If** you need to evaluate an entire conversational session online as a single trajectory,
  **Then** use Phoenix-style quiet-period session evaluation. Set the delay longer than the distribution of real user turn gaps (e.g., p95).
- **If** you're attaching an LLM judge automatically to production traffic,
  **Then** isolate judge-run traces in a reserved environment, as Langfuse does. Block internal environments at the evaluation-job-creation step to prevent recursive evaluation.
- **If** you don't yet know which trajectory metrics you need,
  **Then** explore with DeepEval `AgentJudge`. Once you find an effective combination, **freeze it into a fixed metric list** and put that in the gate. Don't use a setup where evaluator selection changes on every run as a gate.

---

## 5. Applying It to Your Project (Experiment Design)

### 5-1. Real-world domain scenario

**SRE incident-analysis agent:** On receiving an alert, the agent combines the tools `search_logs`, `query_metrics`, `get_deploy_history`, and `search_runbook` (RAG) to produce a root-cause hypothesis and remediation. Assume the symptoms from Section 1 have actually been observed.
- The final-answer accuracy dashboard is steady at 85%.
- Yet monthly LLM cost is up 40%.
- "Timed out with no answer" cases have increased over the last two deploys.
- No one knows whether the runbook search results were actually used in the answers.

The evaluation dataset consists of 300 past incident tickets. For each, humans label the correct root cause, the correct tool path (minimal path), and the correct runbook document IDs. Separately, two weeks of production sessions serve as the online-evaluation target.

### 5-2. Experiment groups

| Group | Setup | Intent |
|---|---|---|
| **A (Baseline)** | Score only the final answer with an LLM judge (does it match the correct root cause?) | Current state. Uses no trajectory information |
| **B (Deterministic trajectory gate)** | A + DeepEval `AgentLoopDetectionMetric` (default `threshold=0.5`, `repetition_threshold=3`, `similarity_threshold=0.85`) + ratio of step count to the golden tool path | Can we catch loops and inefficiency with no added LLM cost? |
| **C (Step-level LLM evaluation)** | A + Phoenix `SpanEvaluations` (tool-selection appropriateness) / `DocumentEvaluations` (runbook relevance) + a rubric judge that includes intermediate responses | Can we catch "right answer on wrong evidence" and "wrong tool selection"? |
| **D (Hybrid)** | Generate trajectories via an ADK-style production-identical execution path → run B as the first gate (skip LLM evaluation on failure) → run C's step-level judge only on cases that pass → in production, session quiet-period online evaluation + isolate judge traces in an internal environment (Langfuse pattern) | Maximize detection power per unit cost while ensuring operational safety |

### 5-3. Metrics

- **Lucky-success detection rate:** Among cases where the final answer is correct but humans labeled the trajectory "bad," the fraction each group judges as failed. A bad trajectory means loops, missing evidence, or unnecessary tool calls.
- **False Positive Rate:** The fraction of cases humans labeled "normal trajectory" that were judged as failed. Separately tally polling-style re-queries (repeating `query_metrics` with only the time range changed).
- **Cost per Correct Answer:** Sum of agent execution cost and evaluation cost. Measure evaluation cost separately by isolating judge traces into an internal environment.
- **MTTL (Mean Time To Localize):** The time an engineer takes to trace an intentionally injected regression to its root-cause step. Injected regressions include deleting the runbook-search instruction from the prompt or making a tool description vague.
- **Evaluation reproducibility:** The fraction of pass/fail verdicts that change when the same 300 cases are evaluated 3 times.
- **Online evaluation coverage:** DONE ratio over all sessions. Also look at the distribution of `SAMPLED_OUT` / `CONTENT_LOST` / `ERROR`.

### 5-4. Hypotheses

- **H1:** B substantially raises lucky-success detection over A, especially for tool-repetition cases, the cause of the cost blow-up. Added evaluation cost is effectively zero, and reproducibility is 100%.
  - Refutation condition: If the false-positive rate on legitimate polling-style repetition exceeds 10%, B cannot be used as a standalone gate.
- **H2:** C beats B at detecting "unsupported correct answers" (low runbook relevance ∧ correct final answer). In exchange, evaluation cost rises to a substantial fraction of agent execution cost, and reproducibility drops.
- **H3:** D reduces the number of LLM judge calls by filtering out obvious failures with the B gate first. As a result, it achieves detection comparable to C at lower evaluation cost. MTTL drops substantially versus A thanks to span-key-based lookup.
- **H4:** Aligning the evaluation execution path with production (D's ADK pattern) reduces "passes in evaluation, fails in production" mismatches. The control is a separate harness.
- **Decision rule:** First priority is the balance (F1) between lucky-success detection rate and false-positive rate. Second is cost per correct answer, third is MTTL. Adopt D if it meaningfully reduces cost while losing no more than 5 percentage points of F1 versus C.

---

## 6. Conditions and Remaining Limitations

### 6-1. Edge cases

- **Legitimate repetition vs. loops:** Deploy-status polling, pagination, and retries can look like repeats of the same `(name, args)`. DeepEval Signal 1 cannot tell them apart. You need to turn the signal off, or instrument so that tool arguments include a cursor or timestamp so these don't become the "same call."
  - 🧠 **AI Code Inference:** The existence of per-signal on/off flags suggests the premise that such legitimate repetition really occurs.
- **Confusing missing instrumentation with real failure:** With no trace, `AgentLoopDetectionMetric` returns 0.0. If traces go missing due to an instrumentation SDK upgrade or sampling, it can be mistaken for a quality regression.
  - 📌 **Developer Evidence:** The reason string `'No trace data found'`.
  - Mitigation: Tally this reason separately at the gate.
- **Sessions that never end / sessions that resume:** If a user comes back after the quiet period and continues the conversation, Phoenix v1's evaluate-once policy means the later trajectory goes unevaluated.
  - 📌 **Developer Evidence:** Re-evaluation and revision fencing were deferred to #14903.
- **Truncation of long trajectories:** Because of AgentJudge's result cap (6,000 chars), Phoenix's session-transcript trace cap (1,000), and the `TRANSCRIPT_TOO_LARGE` status, the later portion of a long-running agent can be pushed outside the judge's view. "Loops that appear late" become the easiest pattern to miss.
- **Responsibility at multi-agent boundaries:** ADK treats `transfer_to_agent` as a turn end. So if a sub-agent performs badly, splitting that into "wrong delegation" (parent's responsibility) and "wrong execution" (child's responsibility) requires evaluating both trajectories. You must design that linkage yourself.

### 6-2. Production checklist

1. **Separate failure classes:** Does your evaluation-result schema store "could not evaluate" and "evaluated, bad result" separately? "Could not evaluate" includes missing traces, judge-provider errors, and transcript overflow. Exclude not-evaluable cases from the denominator of dashboard quality metrics and expose them separately as a coverage metric.
2. **Execution-path parity:** During evaluation, does the agent use the same App settings as production (plugins, cache, resumability), with only the evaluation-specific plugin additionally injected? If you use a separate harness, check the config diff in CI.
3. **Judge-visibility spec:** Have you documented and tested *what input* each LLM metric receives? Decide whether it gets only the final text, includes intermediate responses, or includes tool results. If a rubric is process-oriented but intermediate responses are missing, that metric is a fake signal that always fails.
4. **Recursive-evaluation blocking:** Are judge/evaluator run traces ingested under a separate environment or tag and excluded at the evaluation-job-creation step? Do you track evaluation cost separately using these isolated traces?
5. **Gate stability:** Are the evaluator combination and thresholds in the CI regression gate version-pinned? Use dynamic selectors like AgentJudge only for exploration. Also manage, via a fingerprint or version tag, whether results remain comparable with past ones when an evaluator implementation changes.

---

## 7. Likely Interview Follow-Ups (Deep-Dive Q&A)

### Q1. "If trajectory evaluation matters, can't we just compare against a golden tool path with exact match?"

- **Model line of reasoning:**
  - Exact match clearly has advantages: high reproducibility and zero cost. But agent paths have **legitimate diversity**. Checking logs first or metrics first can both be reasonable. Exact match falsely flags such paths as regressions and blocks model improvement.
  - So layer by "what can we say is definitely wrong?"
    - ① Obvious degradation (repeated identical calls, cycles, reasoning stagnation) can be caught deterministically without any golden path. DeepEval loop detection fits here.
    - ② Whether required tools were included or forbidden tools were avoided can be checked with set/order constraints.
    - ③ Only parts that require judgment, such as the *appropriateness* of a path, go to the LLM judge.
  - Trade-off: raising golden strictness improves reproducibility but increases false positives; lowering it does the opposite. I would use exact match only for *high-risk paths where order is directly tied to safety*, such as payment or deletion.

### Q2. "Wouldn't feeding the LLM judge the entire trajectory be the most accurate? Why bother slicing it?"

- **Model line of reasoning:**
  - Feeding the whole trajectory causes three problems.
    - Cost scales with trajectory length.
    - The judge's attention gets diluted over long contexts.
    - Hitting the context limit causes *silent* truncation or failure.
  - That's why DeepEval AgentJudge caps result sizes. Phoenix builds the transcript centered on root spans and, when it overflows, leaves an *explicit status*, `TRANSCRIPT_TOO_LARGE`. The key is making truncation itself observable.
  - The opposite failure also exists: showing too little. ADK #5316 is that case. If you show only the final text, process-oriented rubrics fail systematically.
  - Conclusion: the judge's input must **match exactly the scope the rubric asks about**. Evaluate step appropriateness per span, session goal achievement over a summarized transcript, and evidence quality per document position. Designing so each can be joined on the same key (`span_id`, etc.) gets you both accuracy and cost.

### Q3. "In online session evaluation, how do you decide a session has ended? Why not set the quiet period short?"

- **Model line of reasoning:**
  - Conversational agents mostly have no explicit end signal. So Phoenix uses the heuristic "complete if no new spans for a set time." The default is 300 s and the floor is 10 s.
  - Setting it short yields results faster, but you end up evaluating incomplete trajectories. Combined with the evaluate-once policy, that leaves a *permanently wrong score*. Setting it long improves accuracy but delays feedback and grows the number of pending work items.
  - Practical decisions:
    - Choose the delay from an upper quantile of the real user turn-gap distribution.
    - If there's an explicit end event (a turn-ending call such as ADK's `finish_task` or `task_completed`, or a UI "resolved" button), use that as the primary signal.
    - Keep the quiet period as a fallback.
  - One more thing: you must measure the cost of putting session-activity updates on the ingestion path (hot path). That's why Phoenix adopted it only after benchmarking roughly 1% worst-case overhead; if evaluation harms observability availability, it defeats the purpose.

### Q4. "Can you afford running LLM-as-judge over all production traffic? How would you design it?"

- **Model line of reasoning:**
  - For most services, exhaustive LLM evaluation becomes a burden comparable to agent execution cost. So use a **cascade design**.
    - ① Run deterministic evaluations on everything. Loop detection, schema validation, and forbidden-tool checks belong here, with near-zero cost like Langfuse CODE evaluators or DeepEval deterministic metrics.
    - ② Send only cases flagged as suspicious in stage 1, plus a random sample, to the LLM judge.
    - ③ Leave cases excluded by sampling with a status like `SAMPLED_OUT`, so statistical representativeness can be computed.
  - Operational safeguards:
    - Isolate judge-run traces in an internal environment to prevent the recursion of evaluating evaluations. This also lets you tally evaluation cost separately (the Langfuse pattern).
    - Classify transient judge-provider outages so they don't eat into the retry budget (Phoenix #14501).
  - Trade-off: suspicion-based routing lowers coverage for "failures that deterministic signals don't catch" (paraphrase loops, unsupported correct answers). That's why you never set the random-sample rate to zero. Build a feedback loop that promotes new failure types found in samples into deterministic rules. Over the long run, this loop is what lowers evaluation cost while widening detection coverage.
