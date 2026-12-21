---
chapter: "11"
chapter_title: "Evaluation"
problem_id: "11-02"
title: "Automatically Scoring Non-Deterministic Agent Output and Preventing Regressions on Prompt/Model Changes"
repos: ["phoenix", "langfuse", "deepeval", "adk-python"]
tags: ["LLM-as-a-Judge", "regression-testing", "dataset-experiment", "online-evaluation", "evaluator-versioning", "trajectory-evaluation"]
---

# Chapter 11. Evaluation — Problem 02. Automatically Scoring Non-Deterministic Agent Output and Preventing Regressions on Prompt/Model Changes

> **Core question:** How do you evaluate an agent's process, not just its output?

## 1. Problem Statement

Say you add one line to the system prompt: "Present a plan before answering." Plan quality may improve. But several other things can happen at the same time:

- Tool-call order changes, so the `final_response` of existing golden cases changes.
- The plan text lands in an intermediate response **before** the tool calls, so a rubric that only inspects the final response keeps failing. ADK PR #5316 addressed exactly this.
- Swapping the model shifts the judge's score distribution itself. It becomes hard to tell a "real regression" from "grader noise."

This problem blows up when four conditions overlap:

1. **Output is non-deterministic.** The same input yields different text and trajectories every time, which makes string-matching tests meaningless.
2. **The grader is also an LLM.** LLM-as-a-Judge is non-deterministic too. If the grader definition (prompt, model, threshold) changes mid-experiment, results can no longer be compared with earlier ones.
3. **The evaluation execution path differs from production.** If the eval harness omits context-cache or resumability settings, it produces "false regressions" that don't exist in production.
4. **The evaluation infrastructure itself causes failures.**
   - Running hundreds of dataset rows × N evaluators can hit rate limits and stall the whole experiment.
   - Accessing `inferences=None` on a case whose inference failed aborts the entire evaluation with an exception (ADK #2729).
   - An evaluation trace can trigger another evaluation, creating an infinite loop (Langfuse).

Left unchecked, you get a repeating cycle: "edit prompt → eyeball a few runs → deploy → discover the regression from user reports." Or judge cost explodes as dataset size × number of evaluators × retry count, yet you still can't drill down to which cases got worse.

This chapter dissects how four open-source projects attack the problem at different layers.

| Layer | Open source |
|---|---|
| Execution infrastructure | Phoenix |
| Pipeline isolation + comparison UI | Langfuse |
| Grader selection logic | DeepEval |
| Execution-path parity | ADK |

---

## 2. Dissecting Each Open-Source Solution

### Approach A. Arize Phoenix — "Eval-first scheduling + a DB-reconstructible experiment runner + a fingerprint-based online evaluation queue"

Phoenix prevents regressions along two axes.

- **Offline axis:** A server daemon (`ExperimentRunner`) runs dataset experiments reliably over long periods.
- **Online axis:** Production spans and sessions are evaluated continuously through a DB work queue (`SpanEvaluationProducer` / `SessionEvaluationProducer` / `EvaluationConsumer`).

#### A-1. The `ExperimentRunner` state machine (offline dataset experiments)

- **Flow:**
  `claim experiment row → create RunningExperiment → acquire global Semaphore slot → refill buffers → pick work in eval > retry > task order → _run_and_release (register cancel scope, run, release, return slot)`

- **Key implementation details:**
  - **The semaphore is acquired first.** The global concurrency slot is secured *before* picking work. This prevents grabbing work that can't run yet and parking it in a buffer.
  - **Work-selection priority is `eval queue > ready retries > task queue`.**
    - Evaluation results are user-facing feedback, so freshness takes priority.
    - Retries must honor their already-scheduled backoff times, so they go ahead of new tasks.
  - **Two-phase sequencing separates reconciliation from reactive production.**
    - Phase 1: `_ensure_eval_buffer` paginates by `experiment_run.id` and enqueues runs where "the task succeeded but the evaluation is missing" **until exhausted**.
    - Phase 2: only after that scan finishes does it move on to `_ensure_task_buffer` to generate tasks. From then on, `on_task_success` enqueues eval work reactively.
    - Splitting it this way keeps the reconciliation scan and the reactive producer from enqueuing the same run twice.
  - **Rate limits are isolated per key.**
    - `AutoCreateTokenBucketRegistry(maxsize=100)` auto-creates an `AdaptiveTokenBucket` per provider key, with LRU eviction.
    - When no token is available, it **skips instead of blocking**. So one experiment hitting a rate limit doesn't block the others.
  - **Retries use min-heap exponential backoff.** Retryable errors are registered in the heap as `RetryItem`s.
  - **Error messages are sanitized.** `_sanitize_error_message` exposes **only the exception class name** to users, to prevent leaking internal paths or API keys that can end up in third-party SDK error strings.
  - **The evaluator definition is pinned.** At experiment start, `EvaluatorRunSpec` fixes the evaluator input mapping, the output config, and the `evaluator_project_id` where evaluation traces are recorded.
  - Other constants: `_EXPERIMENT_STREAM_BUFFER_SIZE = 1000` and `EXPERIMENT_STALE_CLAIM_TIMEOUT` (the threshold for recovering stale claims).

- **Implementation code:**
  - [experiment_runner.py (L1-L72)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L1-L72) — dispatch model, two-phase sequencing, retry and completion rules
  - [experiment_runner.py (L202-L212)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L202-L212) — `_sanitize_error_message`
  - [experiment_runner.py (L253-L270)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L253-L270) — `EvaluatorRunSpec`
  - [experiment_runner.py (L279-L288)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L279-L288) — `AutoCreateTokenBucketRegistry`

#### A-2. The online evaluation queue (production regression monitoring)

- **Flow:**
  `span ingestion → monotonic update of project_sessions.last_span_ingested_at (once per batch) → Producer creates idempotent work keyed by eligible criteria + config fingerprint → sessions are scheduled after evaluationDelaySeconds elapses and content_complete is confirmed → EvaluationConsumer claim → session hydration → run evaluators → publish session annotations → close the evaluate-once key`

- **Key implementation details:**
  - **Evaluation timing depends on the target unit.**

    | Target | When it is evaluated |
    |---|---|
    | Span | Immediately on arrival (stored with a delay of 0) |
    | Trace / session | After the quiet period elapses |

    The quiet-period constants are `DEFAULT_EVALUATION_DELAY_SECONDS = 300` and `MINIMUM_EVALUATION_DELAY_SECONDS = 10`.
  - **Even "why something wasn't evaluated" is modeled as state.** `EvalWorkStatus` covers `PENDING/RUNNING/DONE/ERROR/FAILED/EXPIRED/DROPPED/CONTENT_LOST/FILTERED_OUT/SAMPLED_OUT`.
  - **The config fingerprint includes the builtin evaluator's implementation version.** So when an evaluator implementation changes, re-evaluation is scheduled automatically.
  - **Session hydration:** it picks the first root span of each trace and builds a User/Assistant transcript of **up to 1,000 traces**.
  - **Error-handling rules:**
    - Transient provider errors don't consume an attempt.
    - Deterministic states such as `TRANSCRIPT_TOO_LARGE` are not counted.
  - **Operational toggles:** `PHOENIX_ONLINE_EVAL_SESSION_ENABLED`, `PHOENIX_ONLINE_EVAL_MAX_EVALUATOR_CONCURRENCY`

- **Implementation code:**
  - [models.py (L222-L243)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/db/models.py#L222-L243) — `EvalWorkStatus` / `EvaluationTarget` / quiet-period constants
  - [app.py (L175-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/app.py#L175-L185) — producer/consumer server wiring

#### A-3. Trace attribution for client-side experiments (`capture_spans`)

- **Flow:**
  `enter capture_spans(resource) → create SpanModifier → _monkey_patch_span_init (replaces ReadableSpan.__init__ on the first call only) → set _ACTIVE_MODIFIER (ContextVar) → on span creation, span._resource.merge(resource) → on exit, reset the ContextVar and restore the original when the refcount hits 0`

- **Key implementation details:**
  - Patch install and removal are protected by `_SPAN_INIT_MONKEY_PATCH_LOCK` and a reference count.
  - Spans with `INVALID_SPAN_ID` are skipped.
  - Effect: whichever TracerProvider the user uses, task-execution spans are attributed to the experiment project. So you can drill straight from "the run whose score dropped" to "that run's actual trajectory."
  - A related constant is `DEFAULT_TIMEOUT_IN_SECONDS = 60`.

- **Implementation code:**
  - [experiments/\_\_init\_\_.py (L93-L125)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L93-L125) — `SpanModifier` / `_patched_span_init`
  - [experiments/\_\_init\_\_.py (L128-L166)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L128-L166) — `_monkey_patch_span_init` / `capture_spans`

#### Pros / Cons / Best-fit scenarios

- **Pros**
  - Queue state is reconstructed from the DB, so experiments resume after a server restart.
  - Rate limits are isolated across experiments.
  - When an evaluator implementation changes, the fingerprint triggers re-evaluation automatically.
  - Full multi-turn session trajectories can be evaluated.
- **Cons**
  - The in-memory queue is ephemeral, so in-flight retry state is lost on stop.
  - The DB status update in `on_done` is best-effort.
  - Sessions are evaluate-once in v1. Later activity does not trigger re-evaluation (deferred to #14903).
  - TRACE-target execution is not yet supported.
  - The monkey patch depends on private OTel SDK attributes (`_context`, `_resource`).
- **Best fit:** Running LLM tasks and many evaluators across an entire dataset server-side for long periods to check regressions, and attaching the same evaluators to production sessions for continuous monitoring.

#### Separating Design Intent

- 📌 **Developer Evidence:**
  - `experiment_runner.py` docstring:
    - States that the semaphore is acquired first so that global concurrency is bounded at selection time.
    - States that evaluation output is user-facing feedback and so is prioritized for freshness, and that retries go ahead of new tasks to honor backoff.
    - States that two-phase sequencing exists so the reconciliation phase and the reactive eval producer don't overlap.
  - `_sanitize_error_message` docstring: says it returns only the class name because SDK error strings can contain internal paths or API keys.
  - `models.py` comment (L238-239): says traces and sessions get a quiet period, while spans are evaluated immediately and stored with 0.
  - `_monkey_patch_span_init` comment: says the first caller installs the patch and the last caller restores the original.
  - The decisions in PR #14460 / #14467 / #14501 are covered in detail in Section 3.
- 🧠 **AI Code Inference:**
  - **Completion is determined from data.** It combines the queue, the retry heap, in-flight work, and DB-exhaustion flags. This looks like an eventually consistent model that tolerates distributed restarts.
  - **`EvaluatorRunSpec` acts as a snapshot.** Making it a frozen dataclass appears designed to guarantee that, even if the evaluator definition changes mid-experiment, that experiment's scores all came from a single grader version. That enforces a precondition of regression comparison at the infrastructure level.
  - **The quiet period is a pragmatic compromise.** It is a heuristic way to define a "completed trajectory" for conversational agents that have no session-end signal.
  - **It hooks into the constructor stage instead of replacing the `TracerProvider`.** This looks like a choice to coexist with whatever global provider the user has already configured.

---

### Approach B. Langfuse — "Isolate the dual LLM/CODE evaluation pipeline in an internal environment, and drill into regressions with a baseline-diff filter on the experiment table"

#### B-1. The dual evaluation pipeline and infinite-loop prevention

- **Flow:**
  `trace ingestion completes → publish to TraceUpsertQueue → createEvalJobs() → isInternalEvalEnvironment() check (block job creation for 'langfuse-' environments) → branch on EvalTemplateType (LLM → executeLlmEvaluator / CODE → Local·Lambda dispatcher) → completeEvalExecution() → scoreRecordInsertSchema validation → write to ClickHouse scores`

  Trace handling for the evaluation run itself follows a separate flow:
  `createAiSdkTelemetryCapture() → publishInternalOtelSpans() → the same ingestion pipeline`

- **Key implementation details:**
  - **Three event sources are unified.** `createEvalJobs()` handles `TraceQueue`, `DatasetRunItemUpsert`, and `CreateEvalQueue` from a single entry point. So "live trace evaluation" and "dataset experiment run evaluation" share the same job-creation logic.
  - **Live and historical batches are distinguished** by `JobTimeScope: 'NEW' | 'EXISTING'`.
  - **Internal evaluation traces must use a dedicated enum environment.** Only the `LangfuseInternalTraceEnvironment.LLMJudge` / `.CodeEval` values are allowed. And traces in an environment with the `'langfuse-'` prefix are excluded from evaluation job creation.
  - **An internal flag propagates through queue messages.** Consumers parse messages carrying `isLangfuseInternal: true` with the internal ingestion schema, which is what preserves the reserved `langfuse-` prefix.
  - **CODE evaluators share a storage path with LLM evaluators.** The CODE template added in PR #13685 uses a separate execution queue, but score storage and retries go through the same `completeEvalExecution()`.
  - **The UI also identifies evaluation-run traces.** `isEvaluatorExecution` shows an evaluator link on observations in the LLMJudge/CodeEval environments.

- **Implementation code:**
  - [evalService.ts (L105-L156)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/features/evaluation/evalService.ts#L105-L156) — `createEvalJobs` event-source unification
  - [telemetry.ts (L90-L128)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/llm/ai-sdk/telemetry.ts#L90-L128) — `createAiSdkTelemetryCapture`, infinite-eval-loop prevention
  - [ObservationDetailViewHeader.tsx (L115-L127)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/traces/components/ObservationDetailView/components/ObservationDetailViewHeader/ObservationDetailViewHeader.tsx#L115-L127) — `isEvaluatorExecution`

#### B-2. Regression filters on the experiment table

- **Flow:**
  `load experiment runs → collectPresentScoreKeys() (collect only score keys that actually exist) → createScoreColumns() (per-key LangfuseColumnDef + ScoreColumnHeaderSummary) → summariseScoreColumn() (per-column mean/distribution) → useScoreComparisonFilters() → rowPassesScoreComparisonFilters() (regression row filter) → computeScoreDiffs() + calculateNumericDiff() → DiffLabel (delta vs. baseline)`

- **Key implementation details:**
  - **Score columns are built dynamically.** Only score keys present in the actual data become columns. Adding or removing evaluators takes effect immediately, with no migration.
  - **Comparison filters are supported.** `COMPARISON_OPERATOR_PROPERTY` specifies the comparison operator, so you can keep only "rows whose score dropped versus the baseline."
  - **Display precision is uniform.** `formatScoreValue` uses `value.toFixed(2)` to format scores consistently across the table. Experiment inputs/outputs are truncated by `EXPERIMENT_IO_TRUNCATE_LENGTH`.

- **Implementation code:**
  - [ExperimentItemsTable.tsx (L86-L131)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/experiments/components/table/ExperimentItemsTable.tsx#L86-L131) — `collectPresentScoreKeys` / `useScoreComparisonFilters`
  - [formatScoreValue.ts (L1-L2)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/experiments/fns/formatScoreValue.ts#L1-L2)

#### Pros / Cons / Best-fit scenarios

- **Pros**
  - Judge executions flow into the same observability pipeline, so evaluation cost, latency, and errors are all tracked.
  - Deterministic checks (regex, JSON schema) and LLM judges share one score model.
  - The baseline-diff filter lets you instantly pick out the broken cases among hundreds.
- **Cons**
  - Evaluation runs asynchronously after TraceQueue processing, so results arrive with a delay.
  - With the Lambda dispatcher, cold starts affect throughput.
  - The regression filter centers on numeric scores. Categorical scores need separate handling.
  - The CODE template is internal-only until a public API contract is ready.
- **Best fit:** A/B experiment workflows comparing several prompt versions or models at once, and teams where humans must review "which evaluator got how much worse on which case."

#### Separating Design Intent

- 📌 **Developer Evidence:**
  - `telemetry.ts` L102-L104 comment:
    > "Safeguard: All internal traces must use LangfuseInternalTraceEnvironment enum values / This prevents infinite eval loops (user trace → eval → eval trace → another eval)"
  - `OtelIngestionProcessorConfig` comment (L136-L142): marks LLM-as-a-judge / prompt-experiment runs as Langfuse-internal telemetry. This marker propagates through the ingestion queue to preserve the reserved `langfuse-` environment prefix.
  - The decisions in PR #13685, #2743, and #2772 are covered in Section 3.
  - The design rationale for the experiment-table regression filter itself is **not explicitly mentioned in the collected PR/Issue data**.
- 🧠 **AI Code Inference:**
  - **This is a self-referential observability pattern.** By routing evaluation traces through the same OTel ingestion, the grader itself becomes an observed object.
  - **`isLangfuseInternal` propagation resembles W3C TraceContext.** It carries metadata across queue boundaries.
  - **`collectPresentScoreKeys()` is schema-on-read.** You don't have to define the evaluator schema up front.
  - **`DiffLabel` + the regression filter support an RCA-style workflow.** They let you move from the aggregate signal "average score dropped" down to case-level root-cause analysis.

---

### Approach C. DeepEval — "A metric catalog (semantic layer) + deterministic-first mode selection + an Agent-as-a-Judge with judge-private thresholds"

#### C-1. `AgentJudge`: selecting evaluators from a natural-language request

- **Flow:**
  `determine test-case type (ConversationalTestCase → MULTI_TURN / LLMTestCase with a trace → TRAJECTORY / otherwise → SINGLE_TURN) → search the catalog via list_evaluators / describe_evaluator → build CatalogEntry(evaluator_class, eval_mode, arguments) → choose eval mode in _MODE_PREFERENCE order → accumulate tool results truncated to length caps → final verdict via give_verdict(_FORCE_VERDICT) → record score/reason/steps/checks in AgentJudgeRun`

- **Key implementation details:**
  - **The tool set is fixed.** Instead of one tool per evaluator, it uses only a small fixed set of tools for "read, search, describe, run." Evaluator selection is handled by searching the `deepeval.semantic_layer.evaluator` catalog.
  - **Eval-mode priority is `DETERMINISTIC → LLM → HYBRID → SYSTEM_ONE → DECISION_MODEL`.** A mode the user set globally takes precedence. After that comes "modes that need no model → the judge's own LLM."
  - **Some arguments are off-limits to the judge.** `model`, `threshold`, `strict_mode`, and others in `_JUDGE_SET_ARGUMENTS` are set directly by the judge framework, not by the agent.
  - **The prompt budget is managed through constants.**

    | Constant | Value |
    |---|---|
    | `_MAX_RESULT_CHARS` | 6000 |
    | `_MAX_FIELD_CHARS` | 2000 |
    | `_MAX_PAGE_CHARS` | 4500 |
    | `_MAX_QUERY_ROWS` | 25 |
    | `_MAX_FLAGGED` | 20 |

    Query operators are restricted to `_QUERY_OPS = ['=', '!=', '<', '<=', '>', '>=', 'contains']`.
  - **There is a tool-calling fallback.** For models that don't support native tool calling, every step is replaced with a structured-output call.

- **Implementation code:**
  - [agent_judge.py (L1-L20)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L1-L20) — concept, fixed tool set, fallback
  - [agent_judge.py (L108-L176)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L108-L176) — size caps, `_JUDGE_SET_ARGUMENTS`, `_TARGET_DESCRIPTIONS`, `_MODE_PREFERENCE`
  - [agent_judge.py (L179-L222)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L179-L222) — `JudgeTool`, `ArgumentSpec`, `CatalogEntry`, `AgentJudgeRun`

#### C-2. `TurnFaithfulnessMetric`: multi-turn groundedness regression testing

- **Flow:**
  `prepare_measure (validate ROLE/CONTENT/RETRIEVAL_CONTEXT) → return immediately if the SYSTEM_ONE path handles it → get_unit_interactions(test_case.turns) → get_turns_in_sliding_window(unit_interactions, window_size) → run _a_get_faithfulness_scores tasks per window in parallel → _calculate_score(scores) averages → reason/verbose logs`

- **Key implementation details:**
  - Defaults: `window_size = 10`, `threshold = 0.5`, `truths_extraction_limit = None`, `penalize_ambiguous_claims = False`, `targets = [EvaluatorTarget.MULTI_TURN]`
  - It reuses the same truths/claims schema as single-turn Faithfulness.
  - `evaluator_info` includes an avoidance condition: "use faithfulness for a single input/output." This information becomes the AgentJudge catalog's selection criterion.

- **Implementation code:**
  - [turn_faithfulness.py (L66-L91)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py#L66-L91) — `evaluator_info`
  - [turn_faithfulness.py (L93-L135)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py#L93-L135) — `__init__`
  - [turn_faithfulness.py (L188-L221)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py#L188-L221) — `a_measure`

#### Pros / Cons / Best-fit scenarios

- **Pros**
  - You don't have to pick metrics yourself, which lowers the barrier to starting evaluation.
  - Preferring deterministic modes reduces cost and non-determinism.
  - It works with any `DeepEvalBaseLLM`.
  - Each metric returns `score`, `reason`, and `success` together, so you can read the cause directly when CI fails.
- **Cons**
  - **Evaluator selection itself depends on an LLM.** Different metric combinations may be chosen from run to run. That is fatal variability for a regression gate.
  - Long traces get truncated by the `_MAX_*_CHARS` caps.
  - TurnFaithfulness's average score dilutes severe hallucinations in a small number of turns.
- **Best fit:** Early exploration when evaluation criteria aren't yet formalized, and per-turn groundedness regression testing for RAG chatbots (assuming `window_size` is held fixed across experiments).

#### Separating Design Intent

- 📌 **Developer Evidence:**
  - `agent_judge.py` docstring (L1-L20):
    > "It is a higher-level way to evaluate than picking metrics yourself" / "The agent works through a small, fixed set of tools rather than one tool per evaluator"
  - Comment (L128-L129):
    > "Keep each tool result ... small enough that a long run still fits in the judge's prompt."
  - Comment (L168-L169):
    > "the judge prefers the one the user set globally, then this order: no model first, then the judge's own LLM."
  - `turn_faithfulness.py` `evaluator_info` (L73-L80): describes the metric as the proportion of response claims supported by retrieval_context, averaged across the whole conversation.
  - PR/Issue evidence: **not explicitly mentioned in the collected PR/Issue data**.
- 🧠 **AI Code Inference:**
  - **Catalog search keeps the tool-schema size at O(1).** The tool schema doesn't grow as the number of evaluators grows.
  - **Hiding `threshold`/`strict_mode` from the agent looks like a safeguard for the regression gate.** The likely intent is to prevent "self-grading manipulation," where the judging agent lowers its own pass bar.
  - **The sliding window is a compromise.** It includes some prior-turn context while bounding the judge prompt length.

---

### Approach D. Google ADK (Python) — "Inject an internal eval plugin into a copy of the production Runner/App to generate trajectories and score them"

- **Flow:**
  `_get_or_create_eval_session (reuse if a session_id is pinned; otherwise create, deep-copy initial_session.events, and append with mark_restored) → _build_eval_runner_kwargs (app.model_copy(plugins + internal_eval_plugins, root_agent=target) / App.model_construct if there is no app) → run → split turns by _TURN_ENDING_FUNCTION_CALLS → score (including intermediate text if needed) → store InferenceStatus.FAILURE as not-evaluated`

- **Key implementation details:**
  - **It evaluates a copy of the App.** `app.model_copy(...)` merges the internal eval plugins into a copy of the user's App. As a result, app-wide settings such as `context_cache_config` and `resumability_config` apply to the evaluation run as-is. The original App instance is left untouched. The evaluation target can be a sub-agent (`root_agent=target`).
  - **A turn's end is detected by a function call.** `_TURN_ENDING_FUNCTION_CALLS = {'finish_task', 'transfer_to_agent', 'task_completed'}`. In other words, when a multi-agent handoff occurs, the turn is considered over at that point.
  - **Default identifiers:** the default app/user is `('EvaluationGenerator', 'test_user_id')`.
  - **Live (audio) evaluation:** processed in `_AUDIO_CHUNK_BYTES = 16000` units.
  - **There is an option to include intermediate responses.** `include_intermediate_responses_in_final: bool = False` is a `BaseCriterion`-level flag (PR #5316 → #5698). When enabled, pre-tool-call text and legacy `intermediate_responses` are included in the judge input. Missing text is handled as an empty string instead of `None`.
  - **Inference failures are recorded safely.** `_build_not_evaluated_eval_case_result` stores failed cases as a template result.
  - **The server has built-in evaluation management.** `create_eval_managers` attaches EvalSets/EvalSetResults managers to the server.

- **Implementation code:**
  - [evaluation_generator.py (L86-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L86-L93) — `_TURN_ENDING_FUNCTION_CALLS`
  - [evaluation_generator.py (L151-L181)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L151-L181) — `_get_or_create_eval_session`
  - [evaluation_generator.py (L190-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L190-L231) — `_build_eval_runner_kwargs` (App copy + internal eval plugin injection)

#### Pros / Cons / Best-fit scenarios

- **Pros**
  - Evaluation runs share the same `App` configuration as production. This structurally reduces "false regressions" caused by omitting context-cache or resumability settings.
  - You can evaluate a sub-agent in isolation (`root_agent=target`). In a multi-agent system, you can narrow the regression cause down to the agent level.
  - An inference failure doesn't abort the whole evaluation. Failed cases are left as not-evaluated and kept out of the aggregates.
  - A pinned `session_id` and `initial_session.events` restoration let you reproduce regression cases that "start from mid-conversation state."
- **Cons**
  - Turn splitting depends on a fixed set of function names, `_TURN_ENDING_FUNCTION_CALLS`. If you use custom handoff tool names, turn boundaries can shift.
  - `include_intermediate_responses_in_final` defaults to `False`. For agents that output a plan first, users must explicitly turn this flag on for the rubric to work correctly.
  - **Execution-infrastructure** features such as grader snapshots and rate-limit isolation are shallower than Phoenix's. Large datasets need external orchestration.
- **Best fit:** Regression-testing agents built with ADK against golden eval sets in CI. Especially suitable when app-wide settings (cache, resumption, plugins) affect agent behavior.

#### Separating Design Intent

- 📌 **Developer Evidence:**
  - PR #5316 → #5698: addressed the problem of intermediate text emitted before tool calls being dropped from final-response rubrics. The fix is the `BaseCriterion`-level `include_intermediate_responses_in_final` flag.
  - Issue #2729: reported that accessing `inferences=None` on a case whose inference failed aborted the entire evaluation with an exception. The path that stores failed cases as not-evaluated results connects to this issue.
  - Beyond that, the reason for choosing the `app.model_copy(...)` approach is **not explicitly mentioned in the collected PR/Issue data**.
- 🧠 **AI Code Inference:**
  - **The principle is "evaluation harness = a copy of the production harness."** Copying the user's App instead of building a fresh `App.model_construct` looks like a choice to make evaluation results reflect the behavior of the real deployed configuration.
  - **Detecting turn ends via function calls looks like a way to split a multi-agent trajectory into "handoff-level sub-trajectories."** That lets trajectory evaluation align on turn boundaries.
  - **Handling missing text as an empty string instead of `None` looks like defensive code to keep judge prompt templates from breaking.**

---

## 3. Tracing the Issue · PR Decision Process

All four projects in this chapter revised their designs after experiencing "the ways evaluation fails." Below is the decision flow, organized from the collected PR/Issue data. Content confirmed directly in PR bodies is kept distinct from content inferred from code changes.

### 3-1. ADK: The "look only at the final response" assumption broke (#5316 → #5698)

- **Problem:** When an agent runs as "plan → tool call → final answer," the plan text falls into an intermediate response **before** the tool call. If only the final response goes to the judge, a rubric like "Did it present a plan?" always fails.
- **Decision:** Instead of special-casing individual metrics, the team lifted this into a `BaseCriterion`-level flag (`include_intermediate_responses_in_final`) so every criterion opts in the same way. The default is `False`, so scores on existing eval sets don't change.
- 📌 **Developer Evidence:** PR #5316 raised the problem and delivered a first implementation, and #5698 consolidated it into a criterion-wide flag (see Section 1 and Section 2, Approach D).
- 🧠 **AI Code Inference:** The `False` default looks like a judgment that **backward compatibility is regression prevention**. If the scoring input changes, you can no longer compare against past scores.

### 3-2. ADK: One failed inference killed the whole experiment (#2729)

- **Problem:** A case that failed during inference entered the scoring stage with `inferences=None`, raising an exception. That aborted evaluation of the remaining cases too.
- **Decision:** They added a path that stores failed cases via `InferenceStatus.FAILURE` → `_build_not_evaluated_eval_case_result`.
- 🧠 **AI Code Inference:** The key is recording "not-evaluated" rather than "score 0." If you record failures as 0, the average drops and an **inference-infrastructure outage masquerades as a quality regression**.

### 3-3. Langfuse: The infinite loop of evaluation triggering evaluation (#2743, #2772 → telemetry safeguard)

- **Problem:** LLM judge runs also produce traces. If those traces again meet the conditions for evaluation job creation, you get a `user trace → eval → eval trace → another eval` loop.
- **Decision:** Internal traces must use only `LangfuseInternalTraceEnvironment` enum values. Environments with the `'langfuse-'` prefix are excluded from job creation in `isInternalEvalEnvironment()`. When crossing queue boundaries, the `isLangfuseInternal` flag preserves this marking.
- 📌 **Developer Evidence:** The `telemetry.ts` L102-L104 comment explicitly states infinite-eval-loop prevention. PR #2743 / #2772 were collected as context for the initial evaluation pipeline and the environment-based separation decision.
- 🧠 **AI Code Inference:** Using **both** an enum and a queue flag, rather than relying on a single string prefix, looks designed to cover two cases: a user who happens to name an environment starting with `langfuse-`, and ingestion-schema validation rejecting the prefix.

### 3-4. Langfuse: Deterministic checks on the same score model as the judge (#13685)

- **Problem:** If you use an LLM judge even for items that can be judged without an LLM, such as JSON-schema compliance or forbidden-word presence, cost and non-determinism both rise.
- **Decision:** They added a CODE template. The execution queue is split off to Local/Lambda dispatchers, while storage and retries are shared with LLM evaluators through `completeEvalExecution()`.
- 📌 **Developer Evidence:** PR #13685 introduced the CODE template and also stated the restriction that it is internal-only until a public API contract is ready.

### 3-5. Phoenix: A server-side experiment runner and online evaluation queue (#14460 / #14467 / #14501 → #14903 deferred)

- **Problem:** Running experiments on the client stalls the whole experiment when the notebook session drops or a rate limit hits. Production sessions have no signal for "when they ended," so it's hard to decide when to evaluate.
- **Decision:**
  - Move experiment execution into a server daemon (`ExperimentRunner`) and make queue state reconstructible from the DB.
  - Spell out eval-first scheduling, per-key token buckets, and two-phase sequencing as design rules in the docstring.
  - Design online evaluation around fingerprint-based idempotent work plus a quiet period.
  - Drop session re-evaluation (when activity occurs after evaluate-once) from v1 scope and defer it to #14903.
- 📌 **Developer Evidence:** The `experiment_runner.py` docstring (L1-L72) and the `models.py` L238-239 comment directly describe these rules. The deferral of session re-evaluation is confirmed by #14903.
- 🧠 **AI Code Inference:** The three PRs read as a staged expansion: "execution infrastructure → online queue → session target." Choosing evaluate-once first looks like a conservative v1 choice to avoid **a re-evaluation storm that leaves judge cost uncontrolled**.

### 3-6. Decision-flow summary

```mermaid
flowchart LR
    P1["Symptom: mass rubric failures<br/>after a prompt change"] --> Q1{"Is the cause the agent<br/>or the scoring input?"}
    Q1 -- "Scoring input missing" --> D1["ADK #5316 → #5698<br/>include_intermediate_responses_in_final<br/>(default False for backward compatibility)"]
    Q1 -- "Execution-path difference" --> D2["ADK app.model_copy<br/>inherits production settings"]

    P2["Symptom: experiment halts / scores distorted"] --> Q2{"Infrastructure failure?"}
    Q2 -- "One failed inference" --> D3["ADK #2729<br/>stored separately as not-evaluated"]
    Q2 -- "Rate limit / restart" --> D4["Phoenix ExperimentRunner<br/>DB reconstruction + per-key token bucket"]

    P3["Symptom: judge cost explosion"] --> Q3{"Where is it leaking?"}
    Q3 -- "Evaluation triggers evaluation" --> D5["Langfuse internal env<br/>+ isLangfuseInternal propagation"]
    Q3 -- "LLM grading even deterministic items" --> D6["Langfuse #13685 CODE template<br/>DeepEval _MODE_PREFERENCE"]
    Q3 -- "Session re-evaluation storm risk" --> D7["Phoenix evaluate-once<br/>re-evaluation deferred to #14903"]

    D1 & D2 & D3 & D4 & D5 & D6 & D7 --> G["Preconditions for regression comparison:<br/>same grader · same execution path · failures separated"]
```

---

## 4. Technical Comparison and Selection Criteria

| Comparison item | Phoenix | Langfuse | DeepEval | ADK (Python) |
|---|---|---|---|---|
| **Layer addressed** | Execution infrastructure (scheduling, retries, rate limits) | Pipeline isolation + comparison UI | Grader selection logic, metric catalog | Production parity of the evaluation execution path |
| **Grader version pinning** | `EvaluatorRunSpec` frozen snapshot; online uses a config fingerprint | Per evaluator template (snapshot enforcement is outside what the code confirms) | Metric instance arguments pinned, but AgentJudge's selection itself is variable | Criterion settings managed together with the eval set |
| **Handling non-determinism** | Retry heap + failure-reason state separation | Dual LLM/CODE evaluation separates deterministic items | `DETERMINISTIC`-first mode selection, judge-private threshold | not-evaluated separation, option to include intermediate responses |
| **Online (production) evaluation** | ✅ Spans immediately / sessions after quiet period | ✅ Async via TraceQueue | ❌ (offline-test oriented) | ❌ (eval-set oriented) |
| **Multi-turn/trajectory evaluation** | Session hydration (up to 1,000 traces) | Per-trace | `TurnFaithfulnessMetric` sliding window, TRAJECTORY target | Function-call-based turn splitting |
| **Regression drill-down** | run → actual trajectory (`capture_spans`) | Baseline-diff filter + `DiffLabel` | Per-metric `reason` | eval case results + session events |
| **Infinite-loop / self-reference defense** | Evaluation traces separated via `evaluator_project_id` | internal env enum + queue flag | N/A | Internal eval plugin separation |
| **Main limitations** | In-memory retry state is volatile; session evaluate-once | Result latency; numeric-centric filters | Evaluator-selection variability; long-trace truncation | Fixed-function-name turn splitting; weak large-scale orchestration |

### If-Then Architecture Selection Guide

- **If** you need to run several evaluators over hundreds to thousands of dataset rows for long periods, and experiments must survive rate limits and server restarts,
  → **Then** build on a Phoenix-style server-side experiment runner (DB reconstruction + per-key token buckets + eval-first scheduling).
- **If** you need humans to review "which cases got worse" with several prompt/model versions side by side,
  → **Then** adopt Langfuse-style baseline-diff filters and dynamic score columns first.
- **If** you're in early exploration and evaluation criteria aren't settled,
  → **Then** use DeepEval's `AgentJudge` to explore candidate metrics. But once exploration is done, **pin the chosen metric combination in code** before using it as a CI gate.
- **If** agent behavior is affected by app-wide settings such as context cache, resumption, and plugins,
  → **Then** strictly follow ADK's "evaluate with a copy of the production App" principle. Even if your framework isn't ADK, the eval harness should call the production factory function as-is.
- **If** judge cost is over budget,
  → **Then** first split out items that can be judged deterministically (schema, forbidden words, whether a tool was called) into CODE evaluators. Use the LLM judge only for the remaining items.
- **If** the evaluation run itself is observed and shares the same observability pipeline,
  → **Then** propagate the internal-environment marker both as an enum and as queue metadata to prevent infinite evaluation loops.

---

## 5. If You Applied This to Your Project (Experiment Design)

### 5-1. A realistic domain scenario

Assume an **internal IT helpdesk agent**.

- Structure: a router agent that hands off to sub-agents (account unlock / VPN troubleshooting / equipment request)
- Tools: internal directory lookup, ticket creation, knowledge-base search (RAG)
- Change event: add "Explain the diagnostic plan to the user before calling tools" to the system prompt, and at the same time swap the router model for a cheaper one.
- Question: **Is it safe to ship these two changes? If things got worse, in which case of which sub-agent?**

The golden dataset is 300 cases extracted from production sessions (180 single-turn, 120 multi-turn), of which 40 are cases that "start from mid-conversation state."

### 5-2. Experiment groups

| Group | Setup | Intent |
|---|---|---|
| **A (Baseline)** | Score only the final response with one LLM judge. The eval harness creates the agent directly (some production settings omitted). Failed cases are scored 0. | The form many teams build first. Baseline for measuring the size of "false regressions." |
| **B (Execution-path parity)** | A + run evaluation through the production App factory (ADK-style copy), intermediate-response inclusion ON, inference failures separated as not-evaluated | Measures how much noise removal comes from fixing scoring-input and execution-path differences |
| **C (Grader separation and pinning)** | A + split deterministic checks (ticket schema, required tool calls, no PII exposure) into CODE evaluators; LLM judge uses a pinned snapshot (hash of prompt, model, threshold); majority vote over 3 judge samples | Measures the grader's own non-determinism and cost |
| **D (Hybrid)** | B + C + server-side experiment runner (per-key rate limits, eval-first scheduling) + baseline-diff filter + online evaluation of production sessions (300-second quiet period) | Connects the offline gate and online monitoring through the same grader snapshot |

### 5-3. Metrics

- **False Regression Rate:** The share of cases judged a "regression" when the same agent and same prompt are run twice. It should be close to 0.
- **Detection Recall:** Of 20 deliberately injected regressions (e.g., deleting a required confirmation step from a specific sub-agent's prompt), the share the gate catches.
- **Judge score variance:** The standard deviation of scores when the same case is graded 5 times.
- **Cost and runtime per evaluation:** Token cost, wall-clock time, and number of rate-limit-induced interruptions for 300 cases × number of evaluators.
- **Drill-down time:** Time from an "average score dropped" alert to finding the culprit cases and their trajectories (measured by humans).
- **Offline-online agreement:** The directional agreement between the offline gate's score change and the online evaluation score change over the week after deployment.

### 5-4. Hypotheses to validate

1. **H1:** B substantially reduces the false regression rate versus A. In particular, for the "explain the plan first" change, a large share of the regressions A reports will be due to missing intermediate responses and configuration differences.
2. **H2:** C lowers judge cost and score variance versus A. Moving deterministic items to CODE cuts LLM judge calls, and majority voting absorbs single-sample noise.
3. **H3:** A judge score-distribution shift caused by a model swap can be interpreted as an "agent regression" only in C/D, where the grader snapshot is pinned. In A, grader changes and agent changes are mixed and indistinguishable.
4. **H4:** D reduces drill-down time the most and has the highest offline-online agreement. However, its cost may exceed C's, so online evaluation needs a separately chosen sampling rate.

> **Example decision rule:** If any deterministic evaluator's pass rate falls below baseline, block immediately. For LLM judge evaluators, block only when "majority-vote score drop ≥ 0.1 and it also reproduces on re-running the same case."

---

## 6. Applicability Conditions and Remaining Limits

### 6-1. Edge cases

- **When the judge model and the evaluated model are from the same family:** Self-preference bias can arise. In a model-swap experiment, you can't rule out the judge giving higher scores to "prose similar to its own." None of the four projects in this chapter automatically corrects for this bias.
- **When a session resumes after the quiet period:** Phoenix v1 is evaluate-once, so it doesn't re-evaluate later activity (deferred to #14903). In long advisory-style sessions, a score reflecting "only the early part was evaluated" may remain.
- **Custom handoff tool names:** ADK's turn splitting depends on the `_TURN_ENDING_FUNCTION_CALLS` set. If you hand off through your own tool such as `escalate_to_human`, turn boundaries can shift.
- **Long-trace truncation:** DeepEval AgentJudge truncates tool results at the `_MAX_*_CHARS` caps. If a regression is hidden in the truncated portion, the judge won't see it.
- **Critical failures buried in averages:** If you average window scores, as `TurnFaithfulnessMetric` does, one severe hallucination in 20 turns gets diluted. Safety-related items should be judged by "minimum" or "number of failed turns," not by the average.

### 6-2. Production checklist

1. **[ ] Is the grader snapshot stored with the results?** Hashes of the judge prompt, model, threshold, and evaluator implementation version should be attached to every score record. Don't compare scores from two experiments with different hashes.
2. **[ ] Does the eval harness call the production factory as-is?** Verify by diff that cache, resumption, plugin, and tool-list settings haven't been dropped from evaluation.
3. **[ ] Are inference failures and quality failures aggregated separately?** If the not-evaluated rate exceeds a threshold, hold the quality verdict itself.
4. **[ ] Are evaluation traces excluded from evaluation targets?** Verify with an integration test that the internal-environment marker propagates across queue boundaries.
5. **[ ] Are rate limits and cost caps isolated per experiment?** One experiment's retry storm must not block other experiments or online evaluation. Also decide on a policy of downgrading to sampling, rather than halting, when the budget is exceeded.

---

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

### Q1. "LLM judges are non-deterministic too. If the judge score drops by 0.05, how do you decide whether it's a regression or noise?"

**Model line of reasoning:**
1. First confirm that **the grader is pinned**. If the prompt, model, and threshold hashes don't match, the comparison is invalid. Phoenix's `EvaluatorRunSpec` and online fingerprint serve this role.
2. Grade the same agent output with the judge multiple times to measure the **distribution of grading noise** first. A drop smaller than that distribution's width isn't treated as a regression.
3. Agent-side non-determinism must be separated too. Re-run the agent on the same inputs and keep only cases where the drop reproduces as regression candidates.
4. **Trade-off:** More majority-vote samples and re-runs raise confidence but cost grows linearly. So move deterministic items out to CODE evaluators and apply repeated sampling only to the items that truly need an LLM judge.

### Q2. "Letting the judge pick metrics itself, as DeepEval AgentJudge does, is convenient. Why shouldn't you use it as a CI gate?"

**Model line of reasoning:**
1. The premise of a regression gate is that **"both experiments were measured with the same ruler."** If metric selection is delegated to an LLM, the ruler itself can change from run to run.
2. DeepEval partly recognizes this risk. Binding `threshold` and `strict_mode` in `_JUDGE_SET_ARGUMENTS` so the judge agent can't touch them is evidence of that. But "which metrics to use" is still variable.
3. **Practical fix:** Use AgentJudge in the exploration phase to find candidate metrics, then pin the selected result (the `CatalogEntry`'s evaluator_class and arguments) in code and put that into CI.
4. **Trade-off:** Pinning can miss new kinds of failures. So run an "exploration track," separate from the gate, that periodically re-runs AgentJudge to refresh the metric set.

### Q3. "After we added online evaluation, judge cost exploded in proportion to traffic. How would you change the design?"

**Model line of reasoning:**
1. **Suspect a self-referential loop first.** If evaluation traces trigger evaluation again, cost grows exponentially. Internal traces must be structurally excluded, as with Langfuse's internal env enum + `isLangfuseInternal` propagation.
2. **Change the evaluation unit.** Instead of evaluating every span, group by session and evaluate once after the quiet period (Phoenix default 300 seconds) to cut the number of calls.
3. **Add idempotency and sampling.** Use the config fingerprint to prevent duplicate work, and record "why it wasn't evaluated" with states like `SAMPLED_OUT` and `FILTERED_OUT`. That lets you explain coverage later.
4. **Trade-off:** Evaluate-once and sampling control cost but miss late-session regressions and rare failures. A tiered policy is realistic: pull high-risk intents (payments, account-permission changes) out of sampling and evaluate them exhaustively.

### Q4. "It passed evaluation but regressed in production. What do you suspect first on the eval-harness side?"

**Model line of reasoning:**
1. Look at **execution-path differences** first. If the eval harness creates the agent separately, check whether it dropped context cache, resumption settings, or plugins. This is why ADK layers only the internal plugin on a copy of the production App via `app.model_copy(...)`.
2. Look for **missing scoring input.** If only the final response goes to the judge, it can't see problems that arose in the intermediate text before tool calls (wrong guidance, policy violations) (ADK #5316 → #5698).
3. Look at **dataset distribution gaps.** If the golden set is mostly single-turn, regressions in multi-turn and mid-state-resume cases go uncaught. Add "start from mid-conversation" cases using pinned sessions and event restoration.
4. **Trade-off:** Evaluating through exactly the same path as production creates side-effect risks such as external tool calls and state changes. So the key is a boundary where only the tool layer is swapped for a sandbox/mock while all other app settings are inherited as-is. Where you draw that boundary is precisely "the scope that the evaluation guarantees."
