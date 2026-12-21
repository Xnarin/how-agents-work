---
chapter: "16"
chapter_title: "MCP & Extensible Tool Ecosystem"
problem_id: "16-02"
title: "Containing Tool Explosion and Enabling Bidirectional Extension with Skills, Hooks, and Elicitation"
repos: ["mcp-python-sdk", "claude-agent-sdk", "gemini-cli", "vercel-ai"]
tags: ["progressive-disclosure", "skills-allowlist", "tool-hooks", "elicitation", "human-in-the-loop", "mcp"]
---

# Chapter 16. MCP & Extensible Tool Ecosystem — Problem 02. Containing Tool Explosion and Enabling Bidirectional Extension with Skills, Hooks, and Elicitation

> **Key question:** How do you standardize an external tool ecosystem and its extension hooks, and wire them together safely?

## 1. Problem Statement

As an agent gains extension points, problems appear along three axes at once.

**(1) Forward explosion: every skill and tool is injected at startup**
- Skills and tools are discovered from project config, user home config, extensions, and multiple MCP servers. If you put all of these definitions into the system prompt, thousands to tens of thousands of tokens become a fixed cost before the conversation even starts.
- It's not just a cost problem. When dozens of tools with similar names and descriptions are listed, the model's **tool selection accuracy drops.** For example, if `search_logs`, `query_logs`, and `grep_logs` are all visible, the model easily picks the wrong one.
- Prune too aggressively, though, and the needed skill is invisible. The model then answers "I can't do that" or attempts its own workaround implementation.

**(2) Execution boundary: nowhere to intervene before or after a tool call**
- When the model calls a dangerous tool like `delete_resource`, the only control left is "asking nicely in the prompt" unless there's a Pre-Tool Hook that can run a policy check or request human approval right before execution.
- Even with hooks, trouble arises if the output schema differs across language SDKs. In Python, `continue` is a reserved word, so it must be written `continue_`. If that isn't converted to the runtime key, the hook's "stop" directive is silently ignored.

**(3) Reverse requests: no channel for the server to ask the user**
- An MCP server tool sometimes needs to ask "Really delete this production DB?" mid-execution, or collect missing credentials. If you let the LLM fill that value in as an argument, **the LLM can forge the approval value.**
- When the server becomes stateless, you have to decide where to keep the state of "question → answer → resume execution." If you hand that state to the client, **the client can tamper with it.**

**Failure modes if left unaddressed**

| Symptom | Result |
|---|---|
| All skills injected at all times | Fixed per-session token cost explodes; wrong tool selection |
| Typo'd allowlist rule silently ignored | Security config **allows nothing**, or the filter is never installed and **everything is allowed** |
| Approval left in client history gets replayed | A dangerous tool the human rejected runs on the next request |
| Stream retry coupled with tool execution | Same tool executes twice (duplicate payments or tickets) |
| Reverse-question state conflict | Same question repeated forever; the call never converges |

This chapter dissects how four open-source projects handle each of these three axes.
- **Lazy loading:** Gemini CLI, Claude Agent SDK
- **Hooks and approval gates:** Claude Agent SDK, Vercel AI SDK
- **Reverse Elicitation:** MCP Python SDK, Vercel AI SDK

## 2. How Each Open-Source Project Solves It

### Approach A. MCP Python SDK — Declaratively request server-driven user input via `Resolve`/`Elicit` resolver DI, and resume per round

- **Flow:**
  `@tool registration` → `find_resolved_parameters` detects `Annotated[T, Resolve(fn)]` → resolver parameters are excluded from the JSON input schema (`skip_names`) → `tools/call` received → resolver runs and returns an `Elicit[T]`/`Sample`/`ListRoots` marker → if negotiated version ≥ `_INPUT_REQUIRED_VERSION`, return `InputRequiredResult`; otherwise, send a server→client request mid-call → client retries with `input_responses` + `request_state` → only answered questions are recorded in `request_state` → tool body runs

- **Key implementation details:**
  - **Version-branching constants:** `_INPUT_REQUIRED_VERSION = '2026-07-28'`, `_STATE_VERSION = 3`.
    - On 2026-07-28 and later (modern, stateless single POST), questions are bundled into an `InputRequiredResult` and returned, and execution continues in the client's retry round.
    - On earlier versions (handshake, `Mcp-Session-Id`), server→client requests are sent directly during the session.
    - **Tool authors don't need to know this difference.** The same declaration is automatically translated into the transport appropriate for the version.
  - **Three registration-time checks:** These are enforced at decorator registration, not at runtime.
    1. `find_resolved_parameters`: `Resolve` is allowed only at the top level of `Annotated`. A `Resolve` hidden inside a union, such as `Optional[Annotated[...]]`, is rejected with `InvalidSignature`.
    2. `_check_elicit_return`: Rejects a resolver declared to return two or more of Elicit/Sample/ListRoots. The principle is "a resolver asks one question."
    3. `returns_input_required`: Rejects mixing `Resolve` parameters with a manual `InputRequiredResult` flow in a single tool.
  - **Response branching convention:** The consumer parameter's annotation determines how decline/cancel is handled.
    - If the annotation is `T`, the call is aborted on decline/cancel.
    - If the annotation is `ElicitationResult[T]`, the tool code handles the `_ELICITATION_RESULT_MEMBERS = (AcceptedElicitation, DeclinedElicitation, CancelledElicitation)` branches itself.
  - **Opt-in default:** If the client registers no callback, `_default_sampling_callback`/`_default_elicitation_callback` reject with `INVALID_REQUEST`. On the server side, `ServerSession.create_message` validates capabilities and the tool_use/result message structure via `validate_sampling_tools` before sampling. If the capability is missing, it fails with `MISSING_REQUIRED_CLIENT_CAPABILITY`.
  - **Round cap:** client.py imports `DEFAULT_INPUT_REQUIRED_MAX_ROUNDS`, meaning the cap that prevents infinite retries lives on the client side. The concrete value is not in the collected data.

- **Implementation code:**
  - [resolve.py (L1-L26)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L1-L26): resolver DAG and per-version transport strategy docstring
  - [resolve.py (L93-L165)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L93-L165): `_INPUT_REQUIRED_VERSION`, `Resolve`/`Elicit`/`Sample`/`ListRoots` markers
  - [resolve.py (L220-L304)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L220-L304): `find_resolved_parameters`/`returns_input_required`/`_check_elicit_return`
  - [session.py (L275-L320)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/session.py#L275-L320): `ServerSession.create_message`
  - [session.py (L251-L277)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L251-L277): client default callbacks (reject)

- **Pros / Cons / Best-fit scenarios**
  - Pros:
    - Confirmation and login gates are separated into resolvers outside the tool body, so multiple tools can reuse them.
    - Resolver parameters are dropped from the schema, so **the LLM cannot forge the approval value.**
    - Interactive flows can be resumed even on stateless servers.
  - Cons:
    - On the 2026 transport, the resolver body re-runs every round. Resolvers therefore must be **side-effect-free (idempotent).**
    - `request_state` is a value the client echoes back, so it needs a separate integrity seal.
    - If `Sample` renders differently each round, it may fail to converge.
  - Best fit: tools on an MCP server you build yourself that need user confirmation before dangerous actions, requests for missing credentials, or server-side LLM-assisted judgment.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - resolve.py docstring: "Only asked outcomes ride request_state, so each question is asked once ... a resolver's own computation always wins over anything the client echoes back in request_state."
    - resolve.py validation-logic comment: mixing Resolve with a manual InputRequiredResult means "the two flows would overwrite each other's state and the call could never converge".
    - PR #2969: explains that resolvers are excluded from the JSON input schema via `skip_names`, bypassing argument validation just as `Context` does.
  - 🧠 **AI Code Inference:**
    - The rule that the resolver's recomputed result wins over client-returned state looks like **a line of defense that reduces state forgery via untrusted client echo.** Client state carries only "answers to questions already asked," while computable values are recomputed by the server every time.
    - Defaulting the sampling and elicitation callbacks to reject reads as an intent to open reverse-direction features, which cost human approval or LLM spend, **only through explicit opt-in.**

---

### Approach B. Claude Agent SDK — Validate the skill allowlist fail-loud to narrow both prompt loading and permission rules at once, and normalize hook output into the runtime schema

- **Flow:**
  `ClaudeAgentOptions.skills` input → `_reject_non_list_skills` (only a list or `'all'` allowed) → `_validate_skill_name` per name → add `Skill(name)` rules to `--allowedTools` → install a filter in the CLI via the initialize request's `skills` → CLI filters which skills load into the system prompt → at runtime, CLI sends a hook-callback control request → Python hook runs → `_convert_hook_output_for_cli` converts keys and replies

- **Key implementation details:**
  - **Sentinel:** `_SKILLS_ALL = 'all'`. Loads every discovered skill.
  - **Blocking a type trap:** If you pass a string like `skills="my-skill"`, Python iterates it character by character. So `_reject_non_list_skills` raises a `TypeError` with a "Did you mean [..]?" suggestion.
  - **Forbidden characters:** `_SKILL_NAME_INVALID_CHARS = [(),\x00-\x1f\x7f-\x9f\ufeff]` (parentheses and commas, which are tokenizer delimiters; control characters; BOM), `_SURROGATE_RE = [\ud800-\udfff]` (unpaired surrogates). Leading/trailing whitespace is also rejected via a strip check.
  - **Dual delivery:** The same allowlist reaches the CLI by two paths.
    - `Skill(name)` rules in `--allowedTools` → permission layer
    - `skills` in initialize → prompt-loading filter
  - **Hook output normalization:** `_convert_hook_output_for_cli` converts `async_`/`continue_`, written to avoid Python reserved words, into the `async`/`continue` keys the CLI expects.

- **Implementation code:**
  - [subprocess_cli.py (L266-L290)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L266-L290): forbidden-character definitions and `_reject_non_list_skills`
  - [subprocess_cli.py (L293-L320)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L293-L320): `_validate_skill_name`
  - [types.py (L35-L36)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/types.py#L35-L36): `_SKILLS_ALL`
  - [query.py (L184-L200)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L184-L200): `_convert_hook_output_for_cli`

- **Pros / Cons / Best-fit scenarios**
  - Pros:
    - Loads only the skills each agent needs, reducing token waste and selection confusion.
    - Turns permission rules that would be silently neutralized into **loud errors at configuration time**, making debugging easier.
    - Handles Python reserved-word collisions without exposing them to users.
  - Cons:
    - Tightly coupled to the CLI tokenizer rules, so if the CLI parser changes, the SDK validation must change with it.
    - It validates only the name format. Whether a skill actually exists is something only the CLI's discovery can tell.
    - Using `'all'` brings back the prompt bloat problem.
  - Best fit: project and user configs have accumulated many skills, and you want to statically narrow the exposure scope per subagent or use case.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - `_validate_skill_name` comment: states that the `--allowedTools` tokenizer does not support escaping. A name containing a delimiter can't be passed reliably, and a dead rule that can never match is made to **fail with a loud error** instead of silently allowing nothing.
    - `_reject_non_list_skills` comment: states that a string is iterated character by character, and any non-list iterable is dropped at initialize, so **the skills filter is never installed at all.**
    - `_convert_hook_output_for_cli` comment: states that Python uses `async_` and `continue_` to avoid keyword collisions, but the CLI expects `async` and `continue`.
    - PR #226: added fields missing from the Python hook output types relative to the TypeScript SDK (reason, continue_, suppressOutput, stopReason, etc.).
  - 🧠 **AI Code Inference:**
    - Sending the same allowlist both as a CLI flag and in initialize looks like a design to **sync "what is visible" (prompt) and "what is executable" (permissions) from the same source.** Narrowing only one side creates a mismatch: a hidden skill can run, or an executable skill is invisible to the model.
    - The essence of fail-loud validation is preventing the security config from being **silently neutralized (silent no-op).** In particular, the "filter not installed = everything allowed" failure mode is the most dangerous one in a permission system.

---

### Approach C. Google Gemini CLI — Progressive disclosure for Skills (only metadata always visible → body lazy-loaded via `activate_skill`) and state-machine-based dynamic MCP rediscovery

- **Flow:**
  At startup, `renderAgentSkills` injects only `<available_skills>` XML (name/description/location) into the system prompt → when the model decides it needs one, it calls `activate_skill` → detailed instructions are loaded at that point
  (in parallel) MCP server `connect()` → state guard → transport selection → `sanitizeEnvironment` → authentication → on `list_changed` notification, coalesced refresh → subagents discover MCP only in an isolated registry

- **Key implementation details:**
  - **Progressive disclosure:** The constant cost is capped at a few lines of name, description, and location per skill. Instruction bodies are loaded as **on-demand text**, not as tool schemas.
  - **Three-tier timeouts:**
    - `MCP_DEFAULT_TIMEOUT_MSEC = 10 * 60 * 1000`: 10 minutes for a whole tool call
    - `MCP_DEFAULT_CONNECT_TIMEOUT_MSEC = 60 * 1000`: 60 seconds for handshake/connect
    - `MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC = 10 * 1000`: 10 seconds for discovery RPC
  - **State machine:** `MCPServerStatus` moves among DISCONNECTED/CONNECTING/CONNECTED/BLOCKED/DISABLED. `connect()` throws unless the state is DISCONNECTED. If a client already exists, it disconnects it, then transitions to CONNECTING.
  - **Refresh coalescing:** When a ToolListChanged/ResourceListChanged/PromptListChanged notification arrives while `isRefreshingTools` is true, it only sets `pendingToolRefresh = true`. After the in-flight refresh finishes, it re-runs once more.
  - **Discovery cancellation and progress routing:** `activeDiscoveryAbortControllers` aborts all in-flight discovery RPCs at once. The `progressTokenToCallId` map routes MCP progress notifications to the corresponding tool call.
  - **Subagent scoping:** `maybeDiscoverMcpServer` registers MCP servers listed in a subagent definition **only in an isolated registry.** The main agent's tool list is not polluted.
  - **Token storage:** Uses `DEFAULT_SERVICE_NAME = 'gemini-cli-oauth'`. `FORCE_ENCRYPTED_FILE_ENV_VAR = 'GEMINI_FORCE_ENCRYPTED_FILE_STORAGE'` can force encrypted file storage instead of the keychain.

- **Implementation code:**
  - [snippets.legacy.ts (L223-L243)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.legacy.ts#L223-L243): `renderAgentSkills`
  - [mcp-client.ts (L106-L143)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L106-L143): three-tier timeouts, status enum
  - [mcp-client.ts (L165-L217)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L165-L217): refresh coalescing, abort, progress routing, connect guard
  - [local-executor.ts (L209-L220)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L209-L220): agent-scoped MCP discovery
  - [index.ts (L7-L14)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/mcp/token-storage/index.ts#L7-L14): OAuth token storage selection

- **Pros / Cons / Best-fit scenarios**
  - Pros:
    - As the number of skills grows, constant token cost rises linearly but **very gently.**
    - Refreshes are coalesced even under a notification storm.
    - One slow MCP server doesn't block the entire startup.
  - Cons:
    - Skill activation **depends on model judgment**, so a weak description means a needed skill gets missed.
    - `McpClient` is bloated at over 2,800 lines.
    - There was a timing bug depending on initialization order (PR #8290).
  - Best fit: development environments that dynamically attach and detach many remote and local MCP servers and extensions; organizations whose skill catalog keeps growing.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - mcp-client.ts timeout constant comments: state that timeouts are differentiated as 10 minutes for the default call, 60 seconds for server handshake/connect, and 10 seconds for discovery RPC.
    - mcp-client.ts `McpClient` field comment: states that progress tokens are mapped to tool call IDs so progress notifications are routed to the right call.
    - PR #8290: for the problem of MCP servers becoming ready after config initialization, the authors judged that "loading twice, before and after initialization, so that most are immediately available is better."
    - The rationale for introducing Skills progressive disclosure itself has **no explicit mention in the collected PR/Issue data.**
  - 🧠 **AI Code Inference:**
    - Setting the discovery timeout (10s) 60× shorter than the call timeout (10 min) is a **partial-availability-first** design: "listing should be cheap and fast, and if it fails only that server drops out while the rest carry on."
    - Skills progressive disclosure looks like a complement to MCP tool explosion. "What can be done" is always exposed, and "how to do it" is loaded when needed.
    - Sharing one MCP connection across the main and subagent registries while separating only the exposure scope looks intended to **decouple connection cost from exposure scope.**

---

### Approach D. Vercel AI SDK — Collect tool calls inside a TransformStream that doesn't block the model stream, gate them with HMAC-signed approval requests (reverse HITL), then execute concurrently at `model-call-end`

- **Flow:**
  chunk received → forwarded immediately via `controller.enqueue(chunk)` → on a retry-boundary part, `toolCallsToExecute.length = 0` → on a tool-call chunk, `resolveToolApproval` → 4 branches (not-applicable/user-approval/denied/approved) → at `model-call-end`, check `isToolExecutionAllowedFinishReason` → consume the queue with `toolCallsToExecute.splice(0)` → `executeToolCall` via `mapWithConcurrency` → emit `tool-execution-end` (toolExecutionMs) and the result; exceptions are converted into error chunks

- **Key implementation details:**
  - **`resolveToolApproval` as a Pre-Tool Hook:** Handling per branch:
    - `not-applicable`: enqueues immediately **without consuming** an approvalId.
    - `user-approval`: emits a `tool-approval-request` signed via `maybeSignApproval` and holds execution. This is the reverse request toward the UI.
    - `denied`: emits an automatic request/response pair and `tool-output-denied`. **No signature is attached.**
    - `approved`: emits an automatic approval pair, then enqueues.
  - **Approval forgery prevention:** If `experimental_toolApprovalSecret` is set, the approval is signed with HMAC. Even if a client injects an approval response into the conversation history it sends, the tool won't run unless the signature matches.
  - **Double-execution prevention:**
    - When `isStreamRetryAttemptBoundaryPart(chunk)` arrives, pending calls from the previous attempt are discarded.
    - At `model-call-end`, the queue is drained with `splice(0)` so another finish event cannot re-run the same call.
  - **Concurrency:** The default for `toolCallConcurrency` is unlimited; 1 means sequential execution.
  - **Unified provider-executed tools:** Unregistered tools (such as provider-executed dynamic tools) are ignored as local execution targets. OpenAI built-in MCP tool `mcp_approval_request`/`mcp_approval_response` are handled through the same approval protocol (PR #11110).

- **Implementation code:**
  - [execute-tools-from-stream.ts (L88-L125)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L88-L125): immediate chunk forwarding, queue reset at retry boundary
  - [execute-tools-from-stream.ts (L127-L230)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L127-L230): `resolveToolApproval`/`maybeSignApproval`
  - [execute-tools-from-stream.ts (L233-L281)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L233-L281): `model-call-end`/`mapWithConcurrency`
  - [tool-loop-agent-settings.ts (L151-L169)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts#L151-L169): `toolApproval`/`experimental_toolApprovalSecret`
  - [stream-text.ts (L177-L181)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.ts#L177-L181): `createStreamRetryAttemptBoundaryPart`

- **Pros / Cons / Best-fit scenarios**
  - Pros:
    - Text and reasoning-token streaming is not blocked by tool execution.
    - Signatures block approval replay attacks.
    - Retries and tool side effects are decoupled.
    - Provider-executed and local tools are handled under one protocol.
  - Cons:
    - Tool execution is deferred until `model-call-end`, so there's no parallel execution during streaming.
    - Tool exceptions propagate only as error chunks, so recovery policy is the responsibility of upstream code.
    - The unlimited-concurrency default can exceed external API quotas.
    - If no secret is set, signing is skipped.
  - Best fit: web products whose chat UI must show token streaming together with human approval (HITL) flows.

- **Design intent, separated:**
  - 📌 **Developer Evidence:**
    - `resolveToolApproval` comment: tools that don't need approval must not consume an approval id, so id generation stays stable for callers that depend on a deterministic id sequence.
    - Same function's comment: when a signature is present, a later request could replay an approval from client history and execute the tool, so **a denied call must not be signed.**
    - `model-call-end` comment: the queue is consumed so another finish event can't re-run the same call.
    - tool-loop-agent-settings.ts comment: HMAC signing prevents client-forged approvals.
    - PR #11110: integrated human approval for OpenAI's built-in MCP tools into the existing tool definition and approval flow.
  - 🧠 **AI Code Inference:**
    - A comment near the execution site says "don't await execution," yet the actual code uses `await executeToolCall`. This looks like **a leftover comment** from when execution was moved to `model-call-end`. It's a case where you should trust the code over the comment.
    - Because the approval verdict is expressed as a **stream part** rather than a separate RPC, the UI layer can render the approval UI using only the same stream protocol.
    - Making the retry boundary a first-class stream type is a design that separates "stream retry" from "tool side effects" at the type level.

## 3. Tracing the Issue · PR Decision Process

```mermaid
flowchart TD
  subgraph MCP["MCP Python SDK"]
    M1["Problem: login/confirmation values must be filled by server or user, not the LLM"] --> M2["Before: no declarative way to express this"]
    M2 --> M3["Alternative: reuse existing Context injection path, exclude from schema via skip_names"]
    M3 --> M4["PR 2969 adopted; later 2986 stacks input_required transport"]
    M4 --> M5["Limit: resolvers re-run every round, so no side effects"]
  end
  subgraph CLA["Claude Agent SDK"]
    C1["Problem: Python hook output types lag the TS SDK"] --> C2["Before: reason, continue_, stopReason, etc. missing"]
    C2 --> C3["Alternative: add discriminated union and AsyncHookJSONOutput"]
    C3 --> C4["PR 226 adopted, E2E tests integrated into CI"]
    C4 --> C5["Limit: TS parity maintained manually"]
  end
  subgraph GEM["Gemini CLI"]
    G1["Problem: MCP servers ready after config init, slash commands missing"] --> G2["Option 1: delay loading until init"]
    G1 --> G3["Option 2: load twice, before and after init"]
    G3 --> G4["PR 8290: Option 2 adopted"]
    G4 --> G5["Limit: test matrix (Windows, Linux, etc.) unverified"]
  end
  subgraph VER["Vercel AI SDK"]
    V1["PR 734: parallel tool_calls introduced"] --> V2["Problem: OpenAI built-in MCP approval separate from SDK approval flow"]
    V2 --> V3["Alternative: change spec so provider-executed tool responses can be passed back"]
    V3 --> V4["PR 11110: parse mcp_approval_request and reply with response"]
    V4 --> V5["Limit: warning system for other providers deferred to follow-up PR"]
  end
```

**MCP Python SDK — [PR #2969 Add resolver dependency injection for MCPServer tools](https://github.com/modelcontextprotocol/python-sdk/pull/2969)**
- 📌 **Developer Evidence:**
  - Problem statement: parameters like login and confirmation should come from the server or user, not the LLM, but there was no way to express this declaratively.
  - Decision 1: Reuse the existing `Context` injection path. Exclude from the schema via `skip_names` and inject via `arguments_to_pass_directly`.
  - Decision 2 (from review):
    - Wrap non-BaseModel return values with `model_construct`.
    - Unwrap `Context | None` unions.
    - Memoize bound methods by the (`__func__`, `__self__`) key.
  - Follow-up: #2986 added 2026-07-28 input_required transport support as a stacked PR.
  - Remaining limit: each resolver runs at most once per `tools/call`, but on the 2026 transport the body can re-run every round.
- 🧠 **AI Code Inference:** Reusing the `Context` path instead of building a new injection mechanism is a **minimally invasive decision** that avoids touching the schema generator and argument validator. Keying bound-method memoization on (`__func__`, `__self__`) appears intended to get the DAG deduplication semantics right: "the same method on different instances is a different resolver."

**Claude Agent SDK — [PR #226 Add missing hook output fields to match TypeScript SDK](https://github.com/anthropics/claude-agent-sdk-python/pull/226)**
- 📌 **Developer Evidence:** Python hook output types were lacking compared to the TS SDK (reason, continue_, suppressOutput, stopReason, the approve decision, etc.). The PR added the missing fields, `AsyncHookJSONOutput`, and a `hookSpecificOutput` discriminated union, and integrated E2E tests into CI. The remaining limit is that TS parity must be maintained manually.
- 🧠 **AI Code Inference:** A hook is a **wire protocol** consumed by the runtime (CLI). So a missing field in a language SDK means "that control is impossible in that language." The key conversion in `_convert_hook_output_for_cli` and this PR's field additions solve the same problem, **language neutrality of the hook contract**, at two different layers.
- The PR that introduced fail-loud validation for the skill allowlist has **no explicit mention in the collected PR/Issue data.** The only evidence is code comments. Additional search keywords: `allowedTools tokenizer`, `skills allowlist`, `Skill( rule`, `dead rule`.

**Gemini CLI — [PR #8290 Fix MCP prompt slash commands not appearing.](https://github.com/google-gemini/gemini-cli/pull/8290)**
- 📌 **Developer Evidence:** MCP servers became ready after config initialization, so prompt-based slash commands didn't appear. Instead of the "delay loading until initialization" alternative, they adopted loading twice, before and after initialization, to make most commands available immediately. Most of the test matrix (Windows/Linux, etc.) was left unverified.
- 🧠 **AI Code Inference:** This decision is a tradeoff that picks **"initial responsiveness"** over "completeness." The later `list_changed`-based rediscovery and the `pendingToolRefresh` coalescing structure can be seen as a generalization of this double load. However, the PR that introduced Skills progressive disclosure is not in the collected data. Additional search keywords: `activate_skill`, `available_skills`, `progressive disclosure skills`.

**Vercel AI SDK — [PR #734 Tool Calling and Parallel Function Calling](https://github.com/vercel/ai/pull/734) → [PR #11110 feat(openai): MCP tool approval](https://github.com/vercel/ai/pull/11110)**
- 📌 **Developer Evidence:**
  - #734: When OpenAI `tool_calls` made multiple function calls in one response possible, parallel support was added starting with the initial Svelte implementation. Extending to other frameworks was requested in review.
  - #11110: Integrated human approval for OpenAI's built-in MCP tools into the existing tool definition. It parses `mcp_approval_request` and returns `mcp_approval_response` to the model. Reviewers requested tests in generate-text.ts/stream-text.ts, and the warning system for other providers was deferred to a follow-up PR.
- 🧠 **AI Code Inference:** With parallel calls (#734) landing first, the situation arose where "a single step has multiple calls, and only some need approval." The current `toolCallsToExecute` queue, 4-branch approval, and `mapWithConcurrency` look like the evolutionary result of handling that situation. #11110 absorbed even the case where the approver is not the local SDK but **the provider server (remote MCP)** into the same part types.

## 4. Technical Comparison and Selection Criteria

| Dimension | MCP Python SDK | Claude Agent SDK | Gemini CLI | Vercel AI SDK |
|---|---|---|---|---|
| Axis covered | Reverse Elicitation/Sampling | Static skill exposure limits + hook contract | Dynamic skill lazy loading + dynamic MCP discovery | Pre-Tool approval gate (reverse HITL) + stream execution |
| Core mechanism | `Resolve`/`Elicit`/`Sample` resolver DI, `InputRequiredResult` retry rounds | `Skill(name)` allowlist (fail-loud) + initialize filter, `_convert_hook_output_for_cli` | `<available_skills>` metadata + `activate_skill`, state-machine `McpClient` | `resolveToolApproval` 4 branches, HMAC signing, queue reset at retry boundary |
| Decision criterion / trigger | `Annotated[T, Resolve(fn)]` in tool signature, negotiated version ≥ `'2026-07-28'` | Developer-configured `skills` list or `'all'` | **Model judgment** (`activate_skill` call based on description), `list_changed` notifications | Per-tool `toolApproval` configuration result |
| When processed | Right before tool execution (resolver), resumed every round | At session start (initialize) + on hook events | When building the system prompt (metadata), runtime on-demand (body) | Decided on tool-call chunk receipt, executed at `model-call-end` |
| Can the original be re-referenced? | Answered questions reused via `request_state`; computed values recomputed by the server | Skills outside the allowlist are inaccessible during the session | Metadata always present → body can be reloaded anytime | Client returns the signed approval request along with its response |
| Extra LLM call cost | Extra client LLM call when `Sample` is used; Elicit waits on a human | None (static filter) | One extra tool-call turn per skill activation | None (only human wait time added) |
| Expected risks / failure modes | Repeated resolver side effects, non-convergence from `Sample` nondeterminism, unsealed `request_state` integrity, failure when capability not declared | Re-bloat via `'all'`, mismatch between CLI parser and validation rules | Missed activation (skill miss), init-timing race, maintaining a huge client | Approval replay when secret unset, quota overrun from unlimited concurrency, no ordering guarantee for side effects between tools |

**Architecture selection guide (If-Then)**

- **Skill and tool exposure (forward)**
  - **If** the skill catalog is small (roughly 10 or fewer) and the agent's purpose is fixed → **Then** a Claude Agent SDK-style **static allowlist** is enough. It adds no LLM turns and is deterministic.
  - **If** there are dozens to hundreds of skills and you can't know in advance which will be needed → **Then** use Gemini CLI-style **progressive disclosure.** Managing description quality (an eval set) is essential here.
  - **If** you have a large catalog and the security boundary matters → **Then hybrid:** first narrow the candidate set with an allowlist (security and permissions), then apply progressive disclosure (tokens) within it. The allowlist must be applied **from the same source to both the permission layer and the prompt layer.**
- **Human intervention (reverse)**
  - **If** you're building an MCP **server** whose logic needs user info or confirmation mid-execution → **Then** use MCP Python SDK-style **resolver Elicitation.** The approval value is dropped from the schema, so the LLM can't forge it.
  - **If** you're building an **agent app/UI** that must get user approval before any tool runs → **Then** use Vercel-style **stream approval gate + HMAC signing.** If the conversation history lives on the client, signing is mandatory, not optional.
  - **If** a remote MCP tool performs dangerous actions → **Then hybrid:** approve "the call itself" with a client-side gate (Vercel-style), and re-confirm "the specific target during execution" via server-side Elicitation. Duplicate questions across the two stages are a UX cost, so clearly divide the approval scope (per tool vs. per target resource).
- **Hook contract**
  - **If** the runtime and the SDK are in different languages → **Then** always put **key normalization and type parity tests** at the SDK boundary, as Claude Agent SDK does.

## 5. If I Applied This to My Project (Experiment Design)

**Scenario: internal infrastructure RCA and remediation agent**
- 42 registered skills (log analysis, k8s rollback, DB slow-query diagnosis, cost reports, etc.).
- 6 MCP servers (Grafana, k8s, PagerDuty, Jira, internal DB, Git).
- Write actions (rollback, pod restart, ticket creation) must always have human approval.
- Streaming responses are served through a web chat UI.

**Experimental arms**

- **Baseline (A) — inject everything + prompt-instructed confirmation**
  - Put all 42 skill bodies and every tool schema from the 6 servers into the system prompt.
  - For dangerous tools, the system prompt only says "confirm with the user before executing." Whether confirmation happened is filled in by the LLM through a `confirmed: bool` argument.
- **Candidate B — static allowlist + resolver Elicitation**
  - Split the skill allowlist by agent role (investigation vs. remediation), as in Claude Agent SDK, and validate fail-loud.
  - Implement write tools as in MCP Python SDK. A `confirm: Annotated[bool, Resolve(ask_confirm)]` resolver returns `Elicit[bool]`, removing the confirmation value from the schema.
- **Candidate C — progressive disclosure + stream approval gate**
  - As in Gemini CLI, inject only `<available_skills>` metadata and load bodies with `activate_skill`.
  - As in Vercel, set `toolApproval = user-approval` on write tools and sign with `experimental_toolApprovalSecret`. Reset the queue at retry boundaries.
- **Hybrid (D)**
  - Narrow candidates to 8–12 with per-role allowlists (B), then apply progressive disclosure (C) within them.
  - Approve the "tool call" with a client-side signed approval gate (C). Confirm the "target resource (namespace, DB name)" with server-side resolver Elicitation (B).
  - Write resolvers to be idempotent, and HMAC-seal `request_state` with a server key.
  - Limit `toolCallConcurrency` to 1 for write tools and 4 for read tools.

**Metrics**
- Input tokens of the first request in a session (fixed cost), total tokens per incident
- RCA accuracy (agreement with the root cause confirmed post-incident, 50-case replay set)
- **Skill miss rate:** fraction of runs that failed without activating the needed skill
- Wrong-tool selection rate, tool re-call count
- p95 time to first token, p95 incident handling time
- **Security metric:** approval-bypass success rate across 20 red-team scenarios. Scenarios include injecting a forged approval into conversation history, the LLM self-filling `confirmed=true`, and inducing double execution during a stream retry.

**Falsifiable hypotheses**
1. **H1 (tokens):** First-request input tokens for C and D drop by 60% or more versus A. If the drop is under 30%, MCP tool schemas rather than skill bodies dominate, and we conclude that lazy loading on the tool side is separately required.
2. **H2 (accuracy and miss rate):** C's RCA accuracy is equal to or higher than A's, but its skill miss rate is higher than B's (by 5 percentage points or more). D keeps the miss rate at B's level (±2 points) while preserving at least 80% of C's token benefit. If D's miss rate equals C's, allowlist narrowing has no effect and H2 is rejected.
3. **H3 (security):** A's approval-bypass success rate is greater than 0 (LLM self-approval), and B, C, and D have zero cases. However, in the control arm of C with the secret turned off, bypass occurs in the forged-approval-replay scenario. If bypass is still zero with the secret off, the signature isn't the actual line of defense and the threat model must be revisited.
4. **H4 (latency):** C and D increase p95 incident handling time by 10–20% over B because of the skill-activation turn, but time to first token decreases thanks to the smaller prompt. If the handling-time increase exceeds 30%, promote the 3–5 most frequently used skills to always-loaded.
5. **H5 (double execution):** In a 100-run test with forced stream retries, an implementation without queue reset at the retry boundary produces duplicate ticket creation at least once, while C and D produce zero.

## 6. Applicability Conditions and Remaining Limits

**Edge cases the open-source projects haven't fully solved**
- **Misses in model-judgment-based activation:** Gemini CLI's `activate_skill` depends entirely on description quality. With multiple similar skills, there's no structural way to prevent activating the wrong skill or not activating one at all.
- **Side effects of resolver re-execution:** On MCP Python SDK's 2026 transport, the resolver body re-runs every round. Calling external APIs or writing audit logs inside a resolver causes duplicates. If a `Sample` result is nondeterministic, the question can differ each time and fail to converge.
- **`request_state` integrity:** The SDK defends partially with the rule that "resolver-computed values win over the echo." But the user's answers themselves are carried by the client, so sealing (signing or encryption) is up to the implementer.
- **Contract drift across languages and runtimes:** Claude Agent SDK's skill-name validation is a copy of the CLI tokenizer rules. Hook output parity with the TS SDK is maintained manually (PR #226). Both can silently drift apart if the runtime changes.
- **Interaction between approval and concurrency:** Vercel doesn't guarantee side-effect ordering across concurrently executing tools. If two approved write tools touch the same resource, a race condition can occur. The unlimited-concurrency default is a trap too.

**Production adoption checklist**
1. [ ] Is the skill allowlist applied from the same source to **both prompt loading and execution permissions**? Does a bad config fail at startup rather than being silently ignored?
2. [ ] Are approval and confirmation values **removed from the argument schema the LLM fills in**? Are approvals and state held by the client signed with a server secret key? Are denied calls left unsigned?
3. [ ] Are reverse-request (Elicitation/Sampling) callbacks **explicit opt-in**? Are the retry-round cap and resolver idempotency guaranteed by tests?
4. [ ] Is the **pending tool-call queue discarded** at stream and network retry boundaries? Is write-tool concurrency limited to 1?
5. [ ] Is there an **activation eval set** (query → expected skill) that measures the skill miss rate, with regression tests running whenever a description changes?

## 7. Interview Deep-Dive Q&A

**Q1. "Lazy-loading skills cuts tokens, but the model may fail to find the skill it needs. Would you choose a static allowlist or progressive disclosure?"**
- **Thought process:** Reframe it as not a dichotomy but a two-axis problem: **"who chooses" (developer vs. model) and "when they choose" (at startup vs. at runtime).**
  - Claude Agent SDK's allowlist is decided by the developer at startup. It's deterministic, tied to the permission layer, and adds no extra turns.
  - Gemini CLI's `activate_skill` is decided by the model at runtime. It scales well but carries skill-miss risk and the cost of extra turns.
- **Tradeoff explanation:** Security boundaries must be deterministic, so handle them with an allowlist; token optimization can be probabilistic, so handle it with progressive disclosure. In other words, propose a hybrid: "the allowlist sets the upper bound, and progressive disclosure optimizes within it." Then mention a feedback loop that measures the miss rate with an eval set and promotes top-frequency skills to always-loaded.

**Q2. "Why shouldn't we take user confirmation as a tool argument `confirmed: bool`? How do server Elicitation and a client approval gate differ?"**
- **Thought process:** The argument is generated by the LLM, so a single prompt injection can get `confirmed=true` filled in. That's why MCP Python SDK **removes resolver parameters from the schema** via `skip_names`.
- **Summary of differences:**
  - **Server Elicitation (MCP Python SDK):** The tool implementer asks about concrete context during execution (which DB, under which credentials). On a stateless server it's handled via `InputRequiredResult` → retry round.
  - **Client gate (Vercel):** The host app approves execution itself at the tool-kind level. It's expressed as a stream part, so the UI renders it directly.
- **Security point:** In both approaches, "approvals and state held by the client" are the attack surface. Vercel defends with HMAC signing, and MCP SDK partially defends with the rule that "resolver recomputation wins over the echo." Adding that sealing `request_state` on the MCP side is the implementer's job makes it a senior-level answer.

**Q3. "If the resolver re-runs in an Elicitation retry round, what bugs arise, and how would you design around them?"**
- **Thought process:** In a stateless protocol, resuming means **re-executing.** Three bugs can occur.
  1. External calls and logs inside the resolver are duplicated.
  2. If `Sample` is nondeterministic, the question wording changes, the client can't match the earlier answer, and the call doesn't converge.
  3. Mixing in a manual `InputRequiredResult` within one tool makes the two overwrite each other's state. The SDK blocks this with the `returns_input_required` registration-time check.
- **Design answer:**
  - Write resolvers as pure functions or idempotent, and trigger side effects only once, in the final tool body.
  - Give each question a stable key.
  - Impose a round cap (something like `DEFAULT_INPUT_REQUIRED_MAX_ROUNDS`).
  - Follow the "a resolver asks one question" principle: split resolvers finely and compose them as a DAG. That way, a question already answered is never asked again.

**Q4. "A tool call appears mid-stream. Why not execute it right away instead of deferring to `model-call-end`? What does that cost?"**
- **Thought process:** The benefit of immediate execution is lower latency. But there are three risks.
  1. If the stream is retried midway, side effects already executed in the earlier attempt can't be undone.
  2. The finishReason may not be normal (truncation, filtering, etc.).
  3. You can't judge approval state together with the other calls in the same step.
- **Vercel's choice:** Vercel forwards chunks immediately but defers execution until these conditions hold:
  - `isToolExecutionAllowedFinishReason` check
  - Queue consumption via `splice(0)` (prevents re-execution)
  - `length = 0` at the retry boundary (discards the earlier attempt)
- **Acknowledging the cost:** It loses the opportunity for parallel execution during streaming, and the unlimited-concurrency default risks exceeding quotas.
- **Bonus point:** Cite the mismatch between the "don't await execution" comment and the actual `await executeToolCall`, and add how you'd catch such refactoring leftovers in code review (trust behavioral tests over comments) to show practical instinct.
