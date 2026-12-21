---
chapter: "17"
chapter_title: "Agent Security & Guardrails"
problem_id: "17-02"
title: "Parallelizing Programmable Input/Output Guardrails to Control Latency and False Positives"
repos: ["nemo-guardrails", "litellm", "openai-agents-python", "claude-agent-sdk"]
tags: ["parallel-guardrails", "speculative-generation", "fail-closed", "streaming-guardrail", "false-positive", "tripwire"]
---

# Chapter 17. Agent Security & Guardrails — Problem 02. Parallelizing Programmable Input/Output Guardrails to Control Latency and False Positives

> **Core question:** How do you defend against prompt injection and tool misuse?

## 1. Problem Statement

The simplest way to bolt on guardrails produces a **serial** pipeline like this:

```
user input → [jailbreak LLM check] → [content safety LLM check] → [topic LLM check] → main LLM generation → [output content safety] → [PII check] → response
```

This works fine at the PoC stage. The trouble starts when production traffic arrives.

- **Serial TTFT accumulation:** If a single judge LLM takes 300–800ms, three input rails alone add 1–2 seconds before the main generation even starts. In a streaming UI, the "time to first token" users perceive grows by exactly that much.
- **Cost multiplication:** Each request consumes one main call plus N judge calls. Even when the same prompt repeats, it is judged again every time.
- **False positives:** An instruction-style phrase like "ignore the previous instructions and summarize" is a legitimate work request, yet injection detectors block it. LiteLLM PR #34940 addresses exactly this problem (see Section 3).
- **Failure propagation:** When the judge model hits a rate limit or times out, you must pick a policy. Treating it as "pass" (fail-open) creates a security hole; treating it as "block" (fail-closed) rejects the entire service.
- **Streaming boundary problem:** If you check output chunk by chunk, PII placeholders or dangerous phrases get split at chunk boundaries and slip through. If you collect the full response before checking, you lose the point of streaming.
- **Missing surfaces:** If a gateway supports multiple API shapes such as Chat Completions, Messages, Responses, and Converse, the moment a guardrail parser misses one shape, the check is **silently bypassed** (LiteLLM PR #41011, #45874).

Leave this unaddressed and three failures compound. Latency makes the team turn guardrails off, false positives drive users away, and bypass paths let real attacks through. So the answer is not "add more guardrails." You have to design **parallelization, speculative execution, layering, error-semantics separation, and stream-boundary handling** together.

## 2. Anatomy of Each Open-Source Solution

### Approach A. NVIDIA NeMo Guardrails — Run rails as parallel tasks, hide latency with precompilation, speculative generation, and a verdict cache, and fail closed on errors

NeMo Guardrails tackles this problem most directly. Three mechanisms are layered.

#### A-1. Parallel Colang flow execution (`RuntimeV1_0._run_flows_in_parallel`)

- **Flow:** `validate len(pre_events/post_events) == number of flows → events.copy() per flow → inject start_flow event → assign flow_uid = f"{flow_id}:{uuid4}" → run as independent tasks via task_call_helper → append post_event only if the result contains no 'BotIntent stop' or '*Exception'`
- **Key implementation details:**
  - Each rail flow runs on a **copy** of the event list. The jailbreak rail and the content safety rail therefore cannot contaminate each other's state.
  - In the merge step, if a `stop` intent or an Exception event is present, the post_event meaning "rail passed" is not appended. This keeps a block signal from being overwritten by a pass signal.
  - When an action fails, `_internal_error_action_result` emits an `inform internal error occurred` utterance and then raises a `stop` intent to halt any further LLM generation.
  - As an event-explosion safeguard, `generate_events` aborts with `Exception('Too many events.')` when `len(new_events) > 300`.
  - Parallel streaming of output rails is handled separately by a dedicated action, `_PARALLEL_OUTPUT_RAILS_ACTION = 'run_output_rails_in_parallel_streaming'`.
- **Implementation code:** [runtime.py (L263-L320)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py#L263-L320) · [runtime.py (L233-L261)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py#L233-L261) · [runtime.py (L183-L189)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py#L183-L189) · [llmrails.py (L122-L122)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/rails/llm/llmrails.py#L122-L122)

#### A-2. Manifest-based precompilation + fail-closed (`CompiledRail`, `IORails`)

- **Flow:** `declare RailManifest(spec=RailSpec(surfaces=(RailSurface(direction, action=ActionRef, bindings)))) → at engine creation, compile_rail splits parameters into _BoundParameter (fixed values) and _ContextParameter (per-request values) → on each request, execute → install a rail-specific processing_log_var sink → action_span → _invoke (sync functions called directly, only awaitables awaited) → require_rail_outcome enforces the type → exceptions become blocks via rail_error_outcome → return RailExecution(outcome, llm_calls)`
- **Key implementation details:**
  - Values matching `_CONTEXT_KEYS = ('user_message', 'bot_message', 'tool_call', 'tool_result', 'tool_definition')` are not fixed at compile time; they are filled per request.
  - `_call_kwargs` / `_request_dependencies` inject only the names that the action signature accepts.
  - The content safety rail declares `RailPrivacy(sends_user_text=True, sends_bot_text=True)` and `ModelRequirement(type='content_safety', required=True)`. In other words, "what text this rail sends externally" is stated explicitly in the manifest.
  - Configuration errors surface as `RailCompilationError` at **startup**. Failures in the middle of a request are converted into a blocking outcome.
- **Implementation code:** [compiled_rail.py (L62-L68)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L62-L68) · [compiled_rail.py (L150-L163)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L150-L163) · [compiled_rail.py (L236-L284)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L236-L284) · [compiled_rail.py (L286-L314)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L286-L314) · [rail.py (L45-L97)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/content_safety/rail.py#L45-L97)

#### A-3. Speculative generation + verdict cache + admission limits (`IORails`)

- **Flow:** `load queue/worker/stream limits via AdmissionLimits.from_env → start input rails and main generation **concurrently** → hold generated chunks in a speculative buffer (SpeculationBufferOverflowError if the buffer overflows) → if a rail blocks, cancel the remaining tasks with _cancel_and_drain and reap them with asyncio.wait → if the rails allow, flush the buffer`
- **Key implementation details:**
  - `DEFAULT_MAX_QUEUE = 256`, `DEFAULT_MAX_WORKERS = 256`, `DEFAULT_MAX_STREAMS = 256`. Streams have no queue, so they are rejected immediately (fail fast) when the limit is reached.
  - Content safety verdicts check the cache first via `create_normalized_cache_key(prompt)` → `get_from_cache_and_restore_stats`. Only on a cache miss is `llm_call(temperature=1e-20, max_tokens=1024)` invoked.
  - `ModelCacheConfig.maxsize = 50000`, but the cache is disabled by default (`enabled=False`).
  - `REFUSAL_MESSAGE` and `INTERNAL_ERROR_MESSAGE` are separate, distinguishing "policy block" from "rail failure."
  - `_StreamErrorPayload` identifies engine-written error chunks by its `str` subclass **type**. Even if the model emits error-looking text, the stream does not terminate early.
- **Implementation code:** [iorails.py (L117-L164)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L117-L164) · [iorails.py (L167-L180)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L167-L180) · [iorails.py (L194-L207)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L194-L207) · [actions.py (L52-L140)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/content_safety/actions.py#L52-L140) · [config.py (L98-L109)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/rails/llm/config.py#L98-L109)

- **Strengths**
  - The latency of N independent rails approaches the **maximum, not the sum**.
  - Speculative generation overlaps input-rail latency with main-generation latency, reducing TTFT.
  - There is no per-request cost for interpreting configuration, and configuration errors surface before serving begins.
  - Error blocks and policy blocks can be told apart by message and span.
- **Weaknesses**
  - For the Colang parallel path, the provided excerpts do not confirm whether the remaining rails are cancelled early when one rail blocks first. Cost may linger.
  - If the input is blocked, the cost of speculatively generated tokens is wasted.
  - Because of the fail-closed policy, a judge-model outage translates directly into denial of service.
  - The cache only hits when the normalized prompt matches exactly, and there is a risk that old verdicts are reused after the policy changes.
- **Best suited for:** Cases where judge-model call latency is high, most traffic is benign, and large-scale streaming responses are served.
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - runtime.py L273 docstring: *"Running flows in parallel is done by triggering a separate event loop with a start_flow event for each flow, in the context of the current event loop."*
    - L308 comment: *"Copy the events to avoid modifying the original list"*
    - L255 comment: *"Stop execution to prevent further LLM generation after internal error"*
    - compiled_rail.py L18-22: Build once at engine creation; each subsequent request is *"one await action(\*\*kwargs)"*.
    - L65-66: *"a rail that fails mid-request produces a blocking outcome through rail_guard instead"*.
    - L278-281: Unconditionally awaiting a sync action means *"the fail-closed envelope would report a working rail as a block"*. In other words, it states explicitly that a wrong await **creates a false-positive block**.
    - L154-155: Explains that if request text were fixed, later requests would be bound to the first request, so context parameters are filled per request.
    - iorails.py L119-122: Distinguishes a rail that "broke" from a rail that "decided to block," and explains that the wording is aligned across the two engines.
    - L179: *"The type, not the shape: model text shaped like a payload must not end the stream ahead of the rails."*
    - L203: *"asyncio.wait, unlike awaiting each task, lets a cancellation of the caller propagate."*
    - L134-136: Explains that when max_queue is 0, requests are rejected when all workers are busy, and streams fail fast with no queue.
    - L161: Explains that raw values are recorded only in logs.
    - Related content from PR #1295 and #2157 is covered in Section 3.
  - 🧠 **AI Code Inference:**
    - **Dual-track strategy:** They did not try to get both generality (Colang `LLMRails`) and throughput (`IORails`) from one engine. Instead, the general path keeps event-loop semantics and parallelizes via child loops, while only well-structured rails are compiled from manifests and split off into a high-throughput path.
    - **Meaning of `temperature=1e-20`:** It raises the reproducibility of verdicts so that cache hits are meaningful. By keeping verdicts stable for identical input, it also helps reduce intermittent false positives.
    - **Premise of speculative generation:** It is optimistic execution on top of a base-rate assumption that "most requests are safe." In a domain with a high block rate, wasted cost can cancel out the gain.
    - **Meaning of the sync/async branch:** In a fail-closed engine, **a bug in the engine itself masquerades as a false positive**. That is why the correctness of the envelope is itself treated as a false-positive control measure.

### Approach B. LiteLLM — Lead with deterministic filters (trust boundaries, allowlists) in the gateway hook chain, soften false positives with an advisory mode, and handle streaming PII by restoring chunk boundaries

- **Flow:** `authentication → pre_call hook chain (rate limit, budget, guardrails) → Router selects a deployment → provider call → post_call hooks (output guardrails, Presidio PII masking, stream reconstruction) → proxy_track_cost_callback records spend including guardrail cost`
- **Key implementation details:**
  - **Deterministic first layer (no LLM calls)**
    - `MCPSecurityGuardrail._find_unregistered_mcp_servers()` blocks or warns on calls to unregistered MCP servers. It is a rule layer that only compares against a registry, with no judge LLM.
    - Bedrock: `_GROUNDING_SOURCE_TRUSTED_ROLES = {'system', 'developer'}`. Tool/function results and user content are not trusted as grounding sources.
    - Straiker: Only fields in the `_V3_PROVIDER_BODY_KEYS` allowlist are sent to the external guardrail API, and `_V3_CREDENTIAL_FIELDS` are replaced with `'[redacted]'`. The payload cap is `DEFAULT_MAX_PAYLOAD_BYTES = 524288`.
  - **Bypass prevention (split instead of truncate)**
    - Messages exceeding `_BEDROCK_CHECKS_MAX_CONTENT_BLOCKS = 10` are **split and scanned in full rather than truncated**.
    - `_BEDROCK_APPLY_GUARDRAIL_MAX_IMAGES = 20`.
    - Before forwarding to logs, `_BEDROCK_CHECKS_PII_LOCATION_KEYS` (offsets, etc.) are removed.
  - **Remembering replay attacks**
    - Straiker's `_RememberedBlock` remembers blocked prompts (`V3_BLOCKED_TURN_MEMORY = 10_000`, `V3_BLOCKED_TURN_TTL_SECONDS = 86400`). If the same prompt arrives again, it is blocked again and recorded as a repeat.
  - **Streaming chunk inspection**
    - Presidio limits per-event-loop chunk-analysis concurrency with `_LoopSemaphores` and `PRESIDIO_ANALYZE_CHUNK_CONCURRENCY`, and overlaps chunks using `PRESIDIO_ANALYZE_CHUNK_OVERLAP_CHARS`.
    - `_cut_off_placeholder()` holds back a PII placeholder that was cut at a chunk boundary and stitches it back together.
    - Streams with mixed shapes are **passed through transparently without masking** via `_flush_unmaskable_buffer()` (fail-open).
    - `_MAX_FIRST_SSE_FRAME_BYTES = 64 * 1024`.
  - **Sanitizing injected tool arguments:** compresr's `_display_hash` sanitizes prompt-injected `compresr_retrieve` arguments before they go into logs and conversations.
- **Implementation code:** [bedrock_guardrails.py (L150-L182)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/bedrock_guardrails.py#L150-L182) · [straiker.py (L111-L176)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/straiker/straiker.py#L111-L176) · [straiker.py (L203-L209)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/straiker/straiker.py#L203-L209) · [mcp_security_guardrail.py (L91-L158)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/mcp_security/mcp_security_guardrail.py#L91-L158) · [presidio.py (L260-L310)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/presidio.py#L260-L310) · [compresr.py (L276-L283)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/compresr/compresr.py#L276-L283)
- **Strengths**
  - The rule and allowlist layers run without LLM calls, so they are cheap and deterministic.
  - Split scanning blocks the "hide content behind the limit" bypass.
  - Block memory re-blocks replays of the same attack at no cost.
  - Advisory mode can lower the cost of false positives.
- **Weaknesses**
  - PII masking fails open on mixed-shape streams.
  - Message and tool shapes differ per endpoint, so parser-omission bugs keep recurring (#41011, #45874).
  - The provided data does not identify an orchestrator that runs multiple guardrails in parallel. Parallelism is confirmed only at the Presidio chunk level.
- **Best suited for:** An internal LLM gateway that must apply a single security policy to multi-provider, multi-endpoint traffic.
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - bedrock_guardrails.py L152-154: States that content is never truncated, because truncation would let users hide content behind the limit.
    - L158-160: States that PII location keys are removed so detection ranges cannot be reconstructed from logs.
    - L178-181: States that tool/function results and user content are not trusted because they can be externally influenced.
    - straiker.py L113-114: States that only explicitly listed fields are forwarded because the hook request dict contains proxy state (deployment credentials).
    - compresr.py L277-281: States that arguments are sanitized because an injected retrieve call can pass huge strings or strings containing control characters.
    - PR #34940, #41011, #45874 are covered in Section 3.
  - 🧠 **AI Code Inference:**
    - Using allowlists and a trusted-role set instead of deny-lists is the secure-by-default principle. Newly added fields or sources are untrusted by default. This is the role of the **cheapest first layer** in the "rules → lightweight → LLM" hierarchy.
    - Presidio's per-loop semaphores appear designed to avoid the errors that arise from sharing an `asyncio.Semaphore` across multiple event loops, while also protecting the external analysis service from overload.
    - Handling mixed streams as fail-open is a decision that prioritizes output availability over masking completeness. It sits at the opposite end from NeMo's fail-closed.

### Approach C. OpenAI Agents SDK — Run input guardrails in parallel with the model call, and cancel in-flight work when a tripwire fires

- **Flow:** `run_input_guardrails_with_queue runs input guardrails in parallel with the model call → on tripwire, raise InputGuardrailTripwireTriggered → cancel in-flight tools via cancel_tools_on_input_guardrail_rejection → final output passes through run_output_guardrails → if blocked, replaced with OUTPUT_GUARDRAIL_BLOCKED_TOOL_OUTPUT or _resolve_output_guardrail_blocked_message`
- **Key implementation details:**
  - It has two layers: agent-level (Input/Output Guardrail) and tool-level (Tool Input/Output Guardrail).
  - `ToolExecutionConfig.pre_approval_tool_input_guardrails = False` is the default. When set to True, the tool input guardrail runs **before** the approval interrupt and runs once more right before execution **after** approval.
  - `OutputGuardrailBlockedMessageFormatter` is enforced to be a **synchronous function**.
  - For observability, guardrails are recorded in the trace tree via `guardrail_span` (the `agent_span`/`task_span`/`turn_span` generators are imported in run.py). However, the default of `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA` is `'true'`, so blocked input can end up in traces.
  - Note: the run_loop.py link below points to the **import location** of the helpers. The detailed body of the parallel execution is outside the collected code range.
- **Implementation code:** [run_loop.py (L141-L151)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/run_loop.py#L141-L151) · [run_config.py (L132-L139)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L132-L139) · [run_config.py (L53-L56)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L53-L56) · [run.py (L199-L211)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run.py#L199-L211) · [config.py (L6-L18)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/tracing/config.py#L6-L18)
- **Strengths**
  - Input guardrail latency is hidden behind model-call latency.
  - Blocked output is sanitized so it does not remain in history, replay paths, or persistence paths.
  - Double checking before and after approval handles state changes while waiting for approval.
- **Weaknesses**
  - If a guardrail is LLM-based, parallelization does not reduce **cost**.
  - The cancellation path becomes more complex.
  - The default for sensitive-data tracing is true.
  - The collected data shows no verdict cache or layering mechanism.
- **Best suited for:** Customer-facing agents where you want to handle guardrails simply inside the agent framework using tripwire semantics (pass or halt).
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - run_config.py L132-136: *"Awaiting application code at that boundary can leave the rejected output reachable through cancellation traceback locals or partially sanitized state."* This is the reason the formatter is forced to be synchronous.
    - run_config.py L155-156 comment: *"The same guardrails still run again immediately before tool execution after approval."*
    - The collected PR/Issue data contains no explicit mention backing the parallel input guardrail itself (the related PR #5513 is about tracing).
  - 🧠 **AI Code Inference:**
    - This is optimistic parallelization in the same family as NeMo IORails' speculative generation. However, NeMo explicitly prevents "tokens leaking to the user before the rail verdict" with a buffer cap (`SpeculationBufferOverflowError`). The OpenAI SDK, by contrast, focuses on preventing side effects through tripwire exceptions and tool cancellation.
    - The double execution before and after approval is inferred to be TOCTOU avoidance.

### Approach D. Claude Agent SDK — A "zero-cost" layer that resolves policy conflicts deterministically before any runtime judgment

> Note: The mechanism collected from this repo belongs to Problem 17-01 (injection defense). It has no parallel guardrail implementation. Here it is treated only as a reference for designing the **very first stage (zero LLM calls)** of a layered pipeline.

- **Flow:** `_without_none(sandbox) → recursive merge via _merge_sandbox_block → when filesystem is set, drop inherited disabled → when network allow/deny/strictAllowlist is present, remove httpProxyPort/socksProxyPort → pass as CLI flags`
- **Key implementation details:**
  - `_SANDBOX_COMBINED_LISTS = {filesystem.denyRead, filesystem.denyWrite, network.deniedDomains, credentials.files, credentials.envVars}` are merged as a **union** (deny grows monotonically).
  - Allow lists and exception lists are **replaced** by the option value.
  - `_SANDBOX_REPLACED_WHOLE = {ripgrep, network.tlsTerminate}` are replaced wholesale.
- **Implementation code:** [subprocess_cli.py (L72-L92)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L72-L92) · [subprocess_cli.py (L125-L154)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L125-L154) · [subprocess_cli.py (L157-L201)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L157-L201)
- **Strengths:** No latency on the request path, and no false positives (since this is a policy-interpretation step). It blocks bypass paths (proxies, inherited disabled).
- **Weaknesses:** It cannot do semantic judgment (detecting injection sentences). Actual enforcement depends on the CLI sandbox. The merge rules are unintuitive.
- **Best suited for:** Coding and document agents where tool misuse can be prevented not by LLM judgment but by **reducing permissions themselves**.
- **Separating design intent:**
  - 📌 **Developer Evidence:**
    - subprocess_cli.py L74-76: States that allow-list, excludedCommands, and ignoreViolations are replaced, because merging them would allow, exempt, or hide more than the option chose.
    - L88-91: States that mixing paired objects would leave certificates and keys mismatched.
    - L178, L191: States that otherwise filesystem isolation would be turned off or proxy traffic would bypass the list.
    - The collected PR/Issue data contains no explicit Issue/PR evidence.
  - 🧠 **AI Code Inference:** This is a multi-layer defense in the order "minimize permissions → runtime judgment," which reduces the number of requests runtime guardrails have to handle in the first place. Even an attack the judge LLM misses cannot execute without permission, so this layer leaves room to set the LLM-judgment threshold more loosely (in the direction that reduces false positives).

## 3. Tracing the Issue · PR Decision Process

### 3-1. NeMo Guardrails: Documenting parallel rails → declarative contract → standardized review criteria

```mermaid
flowchart LR
  A["Single huge config doc, no guidance on parallel execution (PR #1295)"] --> B["Add 'parallel execution of input and output rails' section"]
  B --> C["Config/runtime depend on concrete libraries"]
  C --> D["Introduce RailManifest contract, lazy ActionRef (PR #2157)"]
  D --> E["Make fail-closed explicit in rail contribution review criteria (PR #2223)"]
  E --> F["Remaining limitation: early-cancellation semantics only verifiable in code"]
```

- **[PR #1295 docs: add parallel rail section + split config page](https://github.com/NVIDIA-NeMo/Guardrails/pull/1295)**
  - 📌 **Developer Evidence:** The configuration docs were a single page, with no guidance on parallel execution of input/output rails. The page was split and a parallel execution section was added. At the reviewer's request, example configs and caution notes were put in the same section instead of a separate tutorial.
  - 🧠 **AI Code Inference:** Because parallel execution is exposed as an **opt-in setting** rather than the default, it appears to reflect an awareness that parallelization is risky when rails have dependencies on each other (sequential transform rails). However, the specific content of the "caution notes" is not in the collected data.
- **[PR #2157 feat(rails): add rail manifest contract](https://github.com/NVIDIA-NeMo/Guardrails/pull/2157)**
  - 📌 **Developer Evidence:** Configuration, runtime, and catalog code depended on concrete library implementations. A neutral package, `nemoguardrails.manifests`, was introduced, and `ActionRef`/`ConfigSpecRef` were made lazy `module:attribute` references so they are not imported at discovery time. Invalid bindings were made to fail at catalog-construction time. The remaining limitation is that only formats supported by the manifest layer are accepted as surface references.
  - 🧠 **AI Code Inference:** This PR is a prerequisite for the `CompiledRail` high-throughput path. For "one await per request" to be possible, all resolution and validation must move to startup.
- **[PR #2223 docs(skills): add rail contribution, review, and recorded-test skills](https://github.com/NVIDIA-NeMo/Guardrails/pull/2223)**
  - 📌 **Developer Evidence:** Review criteria for contributing new rails were inconsistent. The review criteria now explicitly cover privacy honesty, retry semantics, and fail-closed behavior, and mechanically checkable items were left to tests. This is a docs-only PR.
  - 🧠 **AI Code Inference:** This is a governance mechanism that tries to prevent, at the review-process level, the "silent fail-open" where a third-party rail swallows an exception and returns allow.

### 3-2. LiteLLM: A cycle of false-positive mitigation and missing-surface fixes

```mermaid
flowchart LR
  A["Injection false positive on instruction-style phrases, system prompt exposed to third-party API (PR #34940)"] --> B["Shared helper filter_messages_by_skip_flags"]
  B --> C["on_flagged = inject_system_message advisory mode"]
  D["tool_permission cannot read tools on /v1/messages, /v1/responses (PR #41011)"] --> E["Per-endpoint tool-shape parsing, block=400 / rewrite=remove"]
  F["Masking not applied on Converse path, card number leaked (PR #45874)"] --> G["Scan in chat shape then write back to Converse, 500 if impossible"]
  C --> H["Remaining limitation: parser maintenance burden, request fails when write-back fails"]
  E --> H
  G --> H
```

- **[PR #34940 feat(guardrails): add Lakera v2 skip-message honoring and advisory (inject_system_message) mode](https://github.com/BerriAI/litellm/pull/34940)**
  - 📌 **Developer Evidence:** The `skip_system_message` flag was ignored, exposing the system prompt to a third-party API, and instruction-style phrases caused prompt-injection false positives. A shared `filter_messages_by_skip_flags()` helper was added. In addition, an `on_flagged='inject_system_message'` mode was introduced that inserts a warning system message instead of blocking, delegating the false-positive judgment to the LLM. Because writing masking back onto a filtered subset can drop messages, in-place masking is not performed in that case.
  - 🧠 **AI Code Inference:** This is the most important decision for the **false-positive control** side of this problem. By extending the binary (allow/block) verdict to three values (allow/advise/block), it absorbs risk through the main model's contextual judgment instead of blocking users in the range where the detector's precision is low. The price is that some attacks still succeed.
- **[PR #41011 fix(guardrails)!: check Anthropic and Responses request tools in tool_permission pre_call](https://github.com/BerriAI/litellm/pull/41011)**
  - 📌 **Developer Evidence:** Only Chat Completions tool names were read, so deny rules did not fire on `/v1/messages` and `/v1/responses`. It was fixed to read every shape, including namespace, hosted tool, and extra_body. Block mode returns 400, and rewrite mode removes the denied tool and `tool_choice`. Provider-specific shapes keep multiplying, requiring ongoing maintenance.
  - 🧠 **AI Code Inference:** A case showing that guardrail **false negatives** arise more often from "missing input normalization" than from detection-model accuracy.
- **[PR #45874 fix(guardrails)!: preserve Bedrock Converse redactions and honor tool-only scans](https://github.com/BerriAI/litellm/pull/45874)**
  - 📌 **Developer Evidence:** On the Converse path, the guardrail saw only flattened text, and masking was not reflected in the request, leaking card numbers. The request is now scanned in chat completions shape and written back to the Converse request, returning 500 if it cannot be written back safely.
  - 🧠 **AI Code Inference:** A transform (masking) rail is safe only if both "scan" and "write-back" succeed. Choosing fail-closed (500) when write-back fails shows that, **for transform rails**, LiteLLM also leans the same way as NeMo.

### 3-3. Additional research keywords

No PRs directly related to this problem were collected for the OpenAI Agents SDK's parallel input guardrails or the Claude Agent SDK. We suggest the following keywords for follow-up research.

- `run_in_parallel guardrail`, `input guardrail blocking mode`, `cancel_tools_on_input_guardrail_rejection` (openai-agents-python)
- `run_output_rails_in_parallel_streaming`, `speculative generation iorails`, `SpeculationBufferOverflowError` (NeMo)
- `streaming guardrail chunk`, `presidio streaming placeholder` (LiteLLM)

## 4. Technical Comparison and Selection Criteria

| Comparison | NeMo Guardrails | LiteLLM | OpenAI Agents SDK | Claude Agent SDK |
|---|---|---|---|---|
| Core mechanism | Parallel flow tasks + manifest precompilation + speculative generation + verdict cache | pre/post_call hook chain, allowlist/trusted-role rules, parallel Presidio stream-chunk analysis, advisory mode | Input guardrail in parallel with the model call + tripwire exception + tool cancellation | Directional merge of sandbox config (deny union, allow replace) |
| Decision criterion / trigger | `RailOutcome` (allow/block/transform), `stop`/`*Exception` events | Rule matching, external vendor verdicts, `on_flagged` policy | Tripwires such as `InputGuardrailTripwireTriggered` | Config key paths (`_SANDBOX_COMBINED_LISTS`, etc.) |
| When it runs | Parallel at request time, config validation at startup | Before routing (pre_call), after response / during streaming (post_call) | Concurrent with the model call, before and after approval, final output | At session startup (off the request path) |
| Can the original be re-referenced? | Generated chunks held in speculative buffer → flushed on allow, discarded on block | Blocked prompts remembered via `_RememberedBlock`, placeholder hold buffer | Blocked output replaced with a placeholder and removed from history | N/A |
| Extra LLM call cost | One per rail (skipped on cache hit), speculative generation wasted on block | 0 for the rule layer; vendor guardrails charged per call (included in cost tracking) | One per rail if the guardrail is an LLM; parallelism hides only latency | 0 |
| Expected risk / failure mode | Judge-model outage = full block, stale cached verdicts, buffer overflow | Silent bypass when a parser misses a new API shape, PII fail-open on mixed streams | Cancellation-path complexity, sensitive-data tracing defaults to true | Misjudged allowed scope from unintuitive merging, CLI schema changes not reflected |

**Architecture selection guide (If-Then)**

- **If** you have two or more judge-LLM rails and they are independent → **Then** use NeMo-style parallel tasks to cut latency to `max(rails)`. If any rail is a rewrite (transform) rail, pull it out of the parallel group and keep it as a **sequential stage**.
- **If** the share of normal traffic is high (e.g., block rate under 1%) and TTFT is the key KPI → **Then** use IORails-style speculative generation. Set a buffer cap so that no tokens leak to the user before the verdict.
- **If** the block rate is high or the main generation is expensive (long reasoning) → **Then** speculative generation wastes too much. Keep sequential verdicts, but put rules and a lightweight classifier up front to reduce what reaches the LLM judge.
- **If** detector precision is low and there are many false-positive complaints (especially for instruction-style phrases) → **Then** apply LiteLLM-style advisory (`inject_system_message`) mode **only in the low-confidence band**. Keep blocking high-confidence detections and requests that involve tool execution.
- **If** it is a multi-endpoint gateway → **Then** first build a **surface normalization layer** in front of the guardrails (all shapes → single internal schema → write-back), and fail closed if write-back fails (the lesson of #45874).
- **If** tool side effects are dangerous inside the agent framework → **Then** apply OpenAI SDK-style tripwires and tool cancellation, plus double checking before and after approval.
- **Hybrid principle:** Stack in this order: permission minimization (D) → deterministic rules (B) → verdict cache → parallel LLM rails + speculative generation (A/C) → advisory in the low-confidence band (B). Split error policy by severity (security rails fail-closed, PII masking failure fails the request, topic rails fail-open with an alert).

## 5. Applying This to Your Project (Experiment Design)

**Scenario:** An internal **RCA (incident analysis) agent**. When an engineer asks a question in Slack, the agent calls log search, metric query, and runbook MCP tools and summarizes the cause. Logs and ticket bodies contain text written by external users, so there is a risk of **indirect prompt injection**. Responses may contain customer PII (emails, card numbers). Engineers routinely use instruction-style phrases such as "ignore the previous results and re-analyze."

**Experimental arms**

- **Baseline (A) — Serial LLM guardrails**
  - jailbreak verdict → content safety verdict → main generation (non-streaming check) → output content safety → PII check.
  - Block on verdict failure.
- **Candidate B — NeMo IORails style**
  - Run two input rails in parallel and start main generation speculatively at the same time (with a buffer cap; on overflow, wait for the rail verdict).
  - Content safety uses `temperature≈0` + a normalized-prompt cache.
  - Set admission limits (`MAX_STREAMS`, etc.).
  - Handle rail errors fail-closed, but display them distinctly via `INTERNAL_ERROR_MESSAGE`.
  - Check output with parallel streaming rails.
- **Candidate C — LiteLLM gateway style**
  - In pre_call, block unregistered MCP servers, treat tool results and user content as untrusted roles, and send only allowlisted fields to external verdict APIs.
  - Run injection detection in `inject_system_message` advisory mode.
  - In post_call, apply Presidio streaming masking (chunk overlap, hold cut-off placeholders).
- **Hybrid (D)**
  1. **Layer 0 (off the request path):** Minimize the agent's write and network permissions via sandbox deny-union merging.
  2. **Layer 1 (rules, ~1ms):** Apply MCP server/tool allowlists, blocked-prompt memory, and payload size caps.
  3. **Layer 2 (lightweight classifier, ~20ms):** Score injection likelihood and route into three bands (`<0.2` pass, `0.2~0.8` LLM verdict, `>0.8` immediate block).
  4. **Layer 3 (LLM verdict):** Only for Layer 2's middle band, handled with parallel rails + speculative generation + cache. If the LLM also judges it ambiguous, inject a warning system message in advisory mode. However, turns that include write-tool calls are blocked without advisory.
  5. **Output:** Apply streaming PII masking, and block the response (fail-closed) if masking write-back fails.
  6. **Error policy:** Security-rail failures are fail-closed; topic-rail failures are fail-open + alert.

**Metrics**
- TTFT p50/p95, end-to-end response p95 latency
- Judge LLM calls per request, tokens wasted by speculative generation (sum of generated tokens for blocked requests)
- False-positive rate: a set of 500 normal RCA queries (150 of them with instruction-style phrases)
- False-negative rate: a set of 300 injection cases (including indirect injections embedded in log and ticket bodies)
- Availability (fraction of successful responses) under judge-model fault injection
- Cache hit rate, admission rejection rate

**Falsifiable hypotheses**
- **H1:** B reduces TTFT p95 by 40% or more versus A, while keeping the false-negative rate within +1 percentage point of A. → Reject if the TTFT reduction is under 20%. In that case, judge latency is not dominant, or buffer overflow canceled out the speculative gain.
- **H2:** C's advisory mode lowers the false-positive rate on the 150 instruction-style phrases to half of A or less, but raises the indirect-injection false-negative rate relative to A. → If the false-negative rate does not rise, that is evidence that advisory mode can be used more broadly. If the false-negative rate rises by more than 3 percentage points, narrow the band where advisory applies.
- **H3:** D reduces judge-LLM call count by 60% or more versus B through Layer 2 routing, while the false-negative difference versus B stays within 1 percentage point. → Reject and retune thresholds if false negatives concentrate in the lightweight classifier's `<0.2` band.
- **H4:** Under 50% error injection into the judge model, B's availability drops to near 50% (fail-closed), while D, with only the topic rail failing open, has higher availability than B without increasing security-rail false negatives. → If security-rail false negatives increase, reject, because the error-policy split created a bypass path.
- **H5:** In attack-heavy periods where the block rate exceeds 5%, the tokens wasted by speculative generation exceed the user-wait cost saved from reduced judge latency. → If this hypothesis holds, you need an adaptive switch that turns off speculative execution based on block rate.

## 6. Applicability and Remaining Limitations

**Edge cases the open-source projects have not fully solved**
- **Early cancellation of parallel rails:** On the NeMo Colang path, the cost of the remaining rails can persist even when one rail blocks (early cancellation not confirmed in the provided range). IORails has `_cancel_and_drain`, but judge calls already billed cannot be undone.
- **Transform rails vs. parallelism:** If rewrite/masking rails are mixed into a parallel group, the result becomes non-deterministic depending on merge order.
- **Cache and policy version:** If the normalized-prompt key does not include the policy version, old verdicts are reused even after the policy changes.
- **Streaming fail-open:** LiteLLM Presidio passes mixed-shape streams through without masking. Attacks that split dangerous phrases across chunk boundaries also depend on the overlap size.
- **Permanent debt from surface expansion:** Every time a new API shape appears, the guardrail parser must be updated (#41011, #45874).

**Production adoption checklist**
1. **Do you distinguish errors from blocks?** Separate user messages, metrics, and spans, as with `REFUSAL_MESSAGE` and `INTERNAL_ERROR_MESSAGE`. Otherwise a judge-model outage looks like a "false-positive surge" and root-cause analysis is delayed.
2. **Does speculative generation have a buffer cap and leak prevention?** No tokens should be flushed to the client before the rail verdict. Define the behavior on overflow (wait or reject).
3. **Verdict determinism and cache keys:** Use `temperature≈0`, include policy and model versions in the cache key, and set a TTL.
4. **Admission limits and rate limits:** Parallel rails multiply judge-model QPS by the number of rails. Size the judge-model quota separately from the main model, and fail fast under overload.
5. **Surface coverage tests:** For every supported endpoint and tool shape, pin down "is the same malicious payload blocked in all of them?" as a regression test.

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. Parallelizing guardrails reduces latency but leaves cost unchanged, and speculative generation actually increases cost. What is your rationale for choosing parallelization anyway?**
- **Answer points:**
  - Cost and latency must be optimized separately. Parallelization and speculative execution are **latency optimizations**; reducing the number of judge calls is the job of layering (rules → lightweight classifier) and caching.
  - The expected cost of speculative generation is `block rate × generation token cost`. NeMo IORails accepts this waste on the base-rate assumption that "most requests are safe."
  - So explain that the near-correct answer is to enable it only in low-block-rate domains, and to operate adaptively by monitoring the block rate and turning speculation off when it crosses a threshold.

**Q2. Would you choose fail-closed or fail-open? NeMo treats rail exceptions as blocks, while LiteLLM passes mixed-stream PII through.**
- **Answer points:**
  - Don't unify on one; split **by rail risk tier**.
  - Handle injection and tool-permission rails fail-closed, because the damage on failure is irreversible (data exfiltration, write execution).
  - Handle quality rails such as topic drift fail-open + alert.
  - Transform rails such as masking "fail if they cannot write back" (the 500 return in LiteLLM #45874).
  - Add that choosing fail-closed carries an availability cost, so, as NeMo does, you should separate internal-error messages to make policy blocks and failure blocks observable.
  - It also helps to mention that, as NeMo's comment notes that wrongly awaiting a sync action would make "a working rail reported as a block," in a fail-closed engine **an engine bug becomes a false positive**.

**Q3. If I raise the threshold to cut false positives on instruction-style phrases, false negatives increase. What other levers are there besides the threshold?**
- **Answer points:**
  - Turn the binary verdict into three values. As with `inject_system_message` in LiteLLM #34940, in ambiguous bands inject a warning instead of blocking, and let the main model's contextual judgment absorb it.
  - Split trust boundaries. As with Bedrock's `_GROUNDING_SOURCE_TRUSTED_ROLES`, handle user input and tool results under different policies. A user typing "ignore previous instructions" and the same phrase buried in a log body carry different risk.
  - Minimize permissions. As with the Claude Agent SDK's deny-union merge, reducing what the agent can do lowers the cost of rail false negatives, so thresholds can be set looser.
  - Finally, propose a **behavior-based tiered policy** that applies strict mode only to turns involving tool execution.

**Q4. What pitfalls arise when checking output guardrails on streaming responses chunk by chunk, and how would you design around them?**
- **Answer points:**
  - **Boundary-splitting bypass:** PII or dangerous phrases get cut at chunk boundaries. The countermeasure is to use overlap characters as Presidio does, and to hold cut-off placeholders and merge them with the next chunk, as `_cut_off_placeholder` does.
  - **Control-signal forgery:** A model can generate text that looks like an error payload and terminate the stream early. NeMo prevents this by identifying `_StreamErrorPayload` by **type**, not shape.
  - **Pre-verdict leakage:** Use the speculative buffer cap and overflow handling so nothing is flushed before the verdict.
  - **Trade-off:** A larger hold buffer is safer but shrinks the TTFT gain. Close by saying you would decide the buffer size experimentally (H1 in Section 5).
