---
chapter: "16"
chapter_title: "MCP & Extensible Tool Ecosystem"
problem_id: "16-01"
title: "How to Design Dynamic Tool Discovery, Session Lifecycle, and Transport for the MCP Protocol"
repos: ["mcp-python-sdk", "claude-agent-sdk", "gemini-cli"]
tags: ["MCP", "Streamable HTTP", "세션 수명주기", "프로토콜 버전 협상", "동적 도구 발견", "OAuth"]
---

# Chapter 16. MCP & Extensible Tool Ecosystem — Problem 01. How to Design Dynamic Tool Discovery, Session Lifecycle, and Transport for the MCP Protocol

> **Core question:** How do you standardize an external tool ecosystem and its extension hooks, and connect them safely?

## 1. Problem Statement

Connecting an agent host to a single external MCP server rarely causes trouble. Production environments usually stack up several of these conditions at once:

- **Heterogeneous transports coexist.** Local `stdio` servers (filesystem, git, internal CLI wrappers), legacy SSE servers, and remote Streamable HTTP servers behind load balancers all live in the same session.
- **Spec versions differ.** Some servers are older and keep state through the `initialize` handshake and `Mcp-Session-Id`. Others are stateless ("modern") and expect metadata stamped on every request. The client has to deal with both eras.
- **Tool lists change at runtime.** When a server fires `tools/list_changed` notifications back to back, the client issues duplicate rediscovery RPCs, and in the meantime the model calls tools with stale schemas.
- **Networks and auth are unreliable.** Proxy idle timeouts, SSE stream drops, and OAuth token expiry hit in the middle of long-running tool calls.

Left unaddressed, these problems fail in the following ways:

| Unaddressed problem | Actual failure |
|---|---|
| No separate timeout for discovery | A single slow server blocks the entire agent startup (cold-start delay) |
| `list_changed` refreshes are not coalesced | A burst of notifications causes a `tools/list` RPC storm and race conditions leave the tool catalog inconsistent |
| No rule for same-named tools across servers | Common names like `search` are silently overwritten and calls get routed to the wrong server |
| No reconnection limit or auth-wait strategy | Infinite reconnect loops, or the stream is permanently abandoned during a token-refresh race |
| Version-specific fields are not separated | On an older-version session, newer-only fields (e.g. `ttlMs`) get parsed, producing wrong caching and constraint behavior |
| No input-parsing defense | Deeply nested JSON triggers a cascade of validation errors (parser DoS) |

This chapter dissects three open-source projects that attack the problem at different layers: **the protocol SDK itself (MCP Python SDK)**, **a harness wrapping an agent runtime (Claude Agent SDK)**, and **a full-fledged coding-agent host (Gemini CLI)**.

## 2. How Each Open-Source Project Solves It

### Approach A. MCP Python SDK (1) — Dual-era protocol negotiation (handshake sessions plus per-request `_meta` stamps) with a bounded-reconnect transport

- **Flow:**
  `Client(mode=...)` decides the ConnectMode → a per-era stamp closure is bound to the session → the stamp is applied to every request (header or `_meta`) → `_later_revision_fields` separates out-of-contract fields in the response → the Streamable HTTP SSE stream resumes via `Last-Event-ID`, with up to 2 reconnection attempts

- **Key implementation details:**
  1. **Three-way connect mode (`ConnectMode = Literal['legacy','auto'] | str`)**
     - `'legacy'`: performs the traditional `initialize` handshake.
     - `'auto'`: tries `server/discover` first and falls back to `initialize` on failure. The discover wait is capped by `DISCOVER_TIMEOUT_SECONDS = 10.0`.
     - Modern version string (e.g. `2026-07-28`): adopts that version immediately and skips the handshake.
  2. **In-process connections follow the same branching.** In legacy mode, `_connect_inproc` runs a stream loop over `InMemoryTransport` + `JSONRPCDispatcher`. In any other mode it uses `create_direct_dispatcher_pair`, connecting directly with no streams, no JSON-RPC framing, and no initialize.
  3. **Separate stamp functions**
     - `_make_handshake_stamp`: attaches only the `MCP_PROTOCOL_VERSION_HEADER` header, since session state is already carried by `Mcp-Session-Id`.
     - `_make_modern_stamp`: puts `PROTOCOL_VERSION_META_KEY`, `CLIENT_INFO_META_KEY`, and `CLIENT_CAPABILITIES_META_KEY` into `_meta` on every request, and fills `LOG_LEVEL_META_KEY` via `setdefault`. It also sends the `Mcp-Method` header.
  4. **Negotiation methods are never cancelled.** `initialize` and `server/discover` are set with `cancel_on_abandon=False`. Even if the caller gives up waiting, no cancellation signal is sent.
  5. **Revision-boundary handling in responses.** Response models are version-independent types that hold the fields of every revision. So `_later_revision_fields(method, version)` computes keys that exist only in revisions later than the negotiated version and strips them. A negative `ttlMs` is clamped to 0 by `_clamp_inbound_ttl`.
  6. **Streamable HTTP client reconnection (`handle_get_stream`)**
     - Constants: `DEFAULT_RECONNECTION_DELAY_MS = 1000`, `MAX_RECONNECTION_ATTEMPTS = 2`, `DEFAULT_MAX_SSE_EVENT_SIZE = 1024 * 1024`
     - `sse_within_origin` restricts connections to the same origin.
     - A 405 response is treated as "GET stream unsupported" and ends the attempt. Redirects are not retried, and HTTPS→HTTP downgrades are rejected by `_unfollowed_redirect`.
     - Each event updates `last_event_id` and `retry_interval_ms`. A priming event with empty `data` is consumed by `_handle_sse_event` purely as a resumption token.
     - When the attempt limit is reached because of a `PerRequestError` that looks like an auth failure, the client uses `_post_succeeded.wait()` to **wait until a POST succeeds and confirms authorization, then restarts once**.
  7. **Modern server-side single exchange (`_streamable_http_modern.py`)**
     - `_SingleExchangeDispatchContext.send_raw_request` raises `NoBackChannelError`, meaning the path for the server to send requests to the client is structurally closed. Notifications go out only through the SSE sink.
     - The response commit is deferred until the handler emits a notification or 15 seconds (`_SSE_PING_INTERVAL = 15.0`) elapse. This preserves HTTP status-code semantics.
     - An id-less POST (a notification) is accepted with 202 by `_acknowledge_notification`. If the `Mcp-Method` header and the actual method differ, the request is not dispatched.
     - The shutdown grace period is `_TERMINATION_GRACE_SECONDS = 5`.

- **Implementation code:**
  - [session.py (L99-L117)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L99-L117) — `_later_revision_fields`
  - [session.py (L131-L192)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L131-L192) — `_preconnect_stamp` / `_make_handshake_stamp` / `_make_modern_stamp`
  - [client.py (L89-L92)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/client.py#L89-L92) — `ConnectMode`
  - [client.py (L151-L168)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/client.py#L151-L168) — `_connect_inproc`
  - [streamable_http.py (L62-L93)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/streamable_http.py#L62-L93) — reconnection constants / `_unfollowed_redirect`
  - [streamable_http.py (L192-L304)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/streamable_http.py#L192-L304) — `_handle_sse_event` / `handle_get_stream`
  - [_streamable_http_modern.py (L1-L20)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L1-L20) — single-exchange design docstring
  - [_streamable_http_modern.py (L89-L127)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L89-L127) — `_SingleExchangeDispatchContext`
  - [_streamable_http_modern.py (L238-L287)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L238-L287) — `_acknowledge_notification`

- **Strengths:**
  - Supports legacy handshake servers and stateless modern servers behind a single `Client` API.
  - The modern path carries everything needed in each request. Servers can scale horizontally with no session state, and no load-balancer sticky sessions are required.
  - Event-level stream resumption, a 1 MiB SSE event cap, origin restriction, and HTTPS-downgrade rejection shrink the transport attack surface.
- **Weaknesses:**
  - The modern path resends clientInfo and capabilities on every request, which inflates payloads.
  - Branching for the two eras is spread across session, transport, and server code, which raises maintenance complexity.
  - The 2-attempt reconnection limit may be too short on unstable networks.
  - On the modern path, server-initiated requests (elicitation, sampling) must be converted into `InputRequiredResult` retry rounds.
- **Best suited for:** Coexisting with many MCP servers on different spec versions while moving remote servers toward serverless or stateless deployments behind load balancers.

- **Design Intent:**
  - 📌 **Developer Evidence:**
    - `session.py` L101-106 docstring: version-independent result types carry the fields of every revision. So on an older-version session, keys like 2026-07-28's `ttlMs`/`cacheScope` can be parsed even though they fall outside the negotiated contract, and can trigger constraints from a later revision.
    - `session.py` L173-187 comment: 2026 logging is a per-request opt-in. In streamable-HTTP, aborting the POST is the cancellation signal rather than `notifications/cancelled`, and the spec explicitly forbids cancelling negotiation methods.
    - `client.py` L152-154 docstring: *"legacy mode drives the stream loop ... any other mode drives the modern per-request path through a DirectDispatcher peer pair (no streams, no JSON-RPC framing, no initialize handshake)"*
    - `_streamable_http_modern.py` L253-255: handling `notifications/cancelled` by a client-chosen request id *"would let one anonymous caller cancel another's work"*.
    - `_streamable_http_modern.py` L278: *"A gateway may have allowed this POST because of the method in the header."* This is why a mismatch between header and body method is rejected.
    - `streamable_http.py` L287: *"A traceback could contain tokens."* This is the rationale for not logging tracebacks on auth errors.
    - PR #4170: uses `pydantic_core.from_json()` instead of `json.loads` so excessive nesting is rejected before model validation (see Section 3).
  - 🧠 **AI Code Inference:**
    - Stamps are built as closures and bound once at session creation, so the request path calls the same interface with no version branching. This looks like a design that removes `if version >= ...` branches from the hot path.
    - Since `_later_revision_fields` is wrapped in `@cache`, the cost of version comparison scales with the number of (method, version) combinations, not the number of requests.
    - The back-channel is closed through a runtime exception (`NoBackChannelError`) rather than through types. The same handler code runs unchanged on both eras' transports, with only the capabilities restricted.
    - Waiting for a POST success after an auth failure seems intended to prevent the GET stream from being permanently abandoned during a token-refresh race. Even after reconnection attempts are exhausted, the client gets one more chance once authorization recovers.

---

### Approach B. MCP Python SDK (2) — Aggregating multi-server tools with `ClientSessionGroup` and resolving name collisions through a hook

- **Flow:**
  Create `ClientSessionGroup(component_name_hook=...)` → `connect_to_server` / `connect_with_session` creates a per-server `AsyncExitStack` → tools/resources/prompts are aggregated into single dicts, and a per-server reverse index of names is stored in `_ComponentNames` → `call_tool(name)` finds the session via `_tool_to_session[name]` and delegates using the original name → `disconnect_from_server` removes only that session's entries and closes its exit stack

- **Key implementation details:**
  - **Name-collision hook:** `component_name_hook(name, server_info)` decides the aggregated key. For example, you can apply a namespace such as `f"{server_info.name}.{name}"`.
  - **Dual naming scheme:** the aggregated name is what is exposed to the model, while `self.tools[name].name` retains the original name. `call_tool` finds the session by aggregated name, then delegates to `session.call_tool` with the original name. The input_required options are passed through as-is.
  - **Lifecycle isolation:** each session gets its own `AsyncExitStack`. Detaching one server leaves other sessions' context-manager chains untouched.
  - **Default timeouts per transport:**

    | Transport | Parameter | Default |
    |---|---|---|
    | Streamable HTTP | `StreamableHttpParameters.timeout` | 30.0 |
    | Streamable HTTP | `sse_read_timeout` | 300.0 |
    | Streamable HTTP | `terminate_on_close` | True |
    | Legacy SSE | `SseServerParameters.timeout` | 5.0 |

- **Implementation code:**
  - [session_group.py (L92-L155)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L92-L155) — `ClientSessionGroup.__init__` / `_ComponentNameHook`
  - [session_group.py (L228-L257)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L228-L257) — `call_tool`
  - [session_group.py (L259-L292)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L259-L292) — `disconnect_from_server`

- **Strengths:** Servers can be attached and detached dynamically at runtime. Same-name tool collisions across servers can be resolved with user-defined rules.
- **Weaknesses:**
  - Without a hook, same-named tools can be overwritten.
  - It exposes the entire aggregate with no filtering, so it does nothing about selection accuracy or token efficiency when the tool count is large.
- **Best suited for:** Host applications that combine multiple MCP servers into a single agent tool catalog.
- **Risks:** If one session dies abnormally, the aggregate dicts can drift from actual connection state. As servers multiply, the tool definitions entering the context grow sharply.

- **Design Intent:**
  - 📌 **Developer Evidence:**
    - `session_group.py` L6: *"This abstraction can handle naming collisions using a custom user-provided hook."*
    - `session_group.py` L129-131 comment: states that the `(component_name, server_info)` hook exists to mitigate name collisions across servers.
    - The collected PR/Issue data contains no explicit discussion of this mechanism.
  - 🧠 **AI Code Inference:**
    - The per-session exit stack is a lifecycle-isolation device so that "the failure or detachment of one server doesn't bring down the whole group."
    - It only aggregates, with no tool filtering or search. Handling tool explosion appears to be deliberately left to the host layer above the SDK.

---

### Approach C. Claude Agent SDK — Bridging in-process SDK MCP servers over the official mcp in-memory transport

- **Flow:**
  `create_sdk_mcp_server` creates a `McpSdkServerConfig['instance']` wrapping a real `mcp.server.Server` instance → `Query(sdk_mcp_servers=...)` creates an `SdkMcpBridge` per server → on the first message, it opens `create_client_server_memory_streams()` and starts `server.run(...)` → each `mcp_message` from the CLI is forwarded to the client stream and the response is returned → at query end, `aclose()` cancels in-flight calls and cleans up within the grace budget

- **Key implementation details:**
  - **Structure:** this SDK does not implement the agent loop itself. It spawns the Claude Code CLI as a subprocess (`SubprocessCLITransport`) and talks to it over a bidirectional control protocol (`Query`) carried as stdin/stdout JSON. MCP messages are also tunneled as `mcp_message` over this control channel.
  - **Session lifetime = query lifetime:** one MCP session per server is kept until the query ends. The memory streams are created lazily when the first message arrives.
  - **Initialization timeout:** the `Query` constructor default is `initialize_timeout = 60.0`.
  - **Delegating dispatch upstream:** it drops a hand-written JSON-RPC method switch and uses the mcp library's own in-memory transport. Major-version differences are absorbed by the `_mcp_compat` compatibility layer.
  - **External MCP config:** the `mcp_servers` option accepts file paths as well as dicts (PR #114). Config validation is delegated to the CLI.

- **Implementation code:**
  - [query.py (L34-L37)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L34-L37) — `SdkMcpBridge` import
  - [query.py (L259-L290)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L259-L290) — `Query.__init__` (`sdk_mcp_servers`, `initialize_timeout`)
  - [__init__.py (L28-L40)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/__init__.py#L28-L40) — `build_tool_server` and jsonschema / mcp.types dependencies

- **Strengths:**
  - Exposes Python functions in the same process (DB clients, access to in-app state) through the MCP standard, with no extra process or network.
  - Because it uses mcp's own dispatch, argument validation, exception→error-result mapping, and fields like `isError`/`mimeType` are not lost.
- **Weaknesses:**
  - A server that dies after a successful handshake is not recovered for the duration of that query.
  - The mcp 1.x/2.x compatibility layer must be maintained continuously.
- **Best suited for:** Attaching custom tools to an agent when they need direct access to objects inside the application.
- **Risks:** A blocking tool handler delays the entire query stream. If shutdown exceeds the grace budget, pending calls are failed.

- **Design Intent:**
  - 📌 **Developer Evidence:**
    - PR #1218: explains that patching field reads one at a time leaves two dispatch paths that behave differently across major versions, and that 2.x would lose argument validation and exception→error-result mapping.
    - PR #1218 comment: the docs were revised so they don't overstate recovery ability, and state explicitly that a server that dies after a healthy handshake is not recovered for the duration of the query.
    - PR #114: fixes the problem that the CLI's `--mcp-config` accepts both JSON files and strings while the SDK option did not.
  - 🧠 **AI Code Inference:**
    - By not owning the protocol implementation and delegating to the upstream transport, it reduces both the compatibility burden and result re-encoding loss. It draws the boundary that "the protocol library owns the protocol, not the SDK."
    - Aligning query lifetime with MCP session lifetime greatly reduces session-management complexity. The price is that the unit of failure recovery becomes the whole query.

---

### Approach D. Google Gemini CLI — Explicit state-machine MCP client + refresh coalescing + three-tier timeouts + progressive disclosure of Skills

- **Flow:**
  `connect()` state guard (throws unless DISCONNECTED) → if a client already exists, disconnect and transition to `CONNECTING` → choose a transport among Stdio/SSE/StreamableHTTP → `sanitizeEnvironment` cleans the child process's environment variables → connect an auth provider (OAuth / Google / SA impersonation) → tool discovery → on `list_changed` notification, coalesced refresh → `progressTokenToCallId` routes progress notifications

- **Key implementation details:**
  - **Server status enum (`MCPServerStatus`):** DISCONNECTED / CONNECTING / CONNECTED / BLOCKED / DISABLED. Discovery progress is tracked separately by `MCPDiscoveryState`.
  - **Three-tier timeouts:**

    | Constant | Value | Purpose |
    |---|---|---|
    | `MCP_DEFAULT_TIMEOUT_MSEC` | 10 * 60 * 1000 (10 min) | Whole tool call |
    | `MCP_DEFAULT_CONNECT_TIMEOUT_MSEC` | 60 * 1000 (60 s) | Handshake / connect |
    | `MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC` | 10 * 1000 (10 s) | Discovery RPC |

  - **Refresh coalescing:** when a ToolListChanged / ResourceListChanged / PromptListChanged notification arrives while `isRefreshingTools` is true, it only sets `pendingToolRefresh = true`. When the in-flight refresh finishes, it runs once more. No matter how many notifications arrive, there are at most 2 actual rediscoveries.
  - **Discovery cancellation:** `activeDiscoveryAbortControllers` aborts all in-flight discovery RPCs at once, so no orphan requests remain on reconnect or shutdown.
  - **Progress notification routing:** the `progressTokenToCallId` map ties MCP progress notifications to the corresponding tool call ID.
  - **Policy integration:** `validateMcpPolicyToolNames` validates MCP tool names written in PolicyEngine rules.
  - **Subagent scope:** `maybeDiscoverMcpServer` discovers and registers MCP servers declared in a subagent definition only in that subagent's isolated registry.
  - **OAuth token storage:** `DEFAULT_SERVICE_NAME = 'gemini-cli-oauth'`. It chooses among keychain, hybrid, and encrypted-file storage, and the `GEMINI_FORCE_ENCRYPTED_FILE_STORAGE` environment variable can force encrypted files.
  - **Progressive disclosure of Skills:** `renderAgentSkills` puts only name / description / location into the `<available_skills>` XML. Detailed instructions load when the model calls `activate_skill`.

- **Implementation code:**
  - [mcp-client.ts (L106-L143)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L106-L143) — three-tier timeouts / `MCPServerStatus` / `MCPDiscoveryState`
  - [mcp-client.ts (L165-L217)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L165-L217) — `McpClient` coalescing flags, discovery abort, progress routing, connect guard
  - [local-executor.ts (L209-L220)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L209-L220) — agent-scoped `maybeDiscoverMcpServer`
  - [snippets.legacy.ts (L223-L243)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.legacy.ts#L223-L243) — `renderAgentSkills`
  - [token-storage/index.ts (L7-L14)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/mcp/token-storage/index.ts#L7-L14) — `DEFAULT_SERVICE_NAME` / `FORCE_ENCRYPTED_FILE_ENV_VAR`

- **Strengths:**
  - The explicit state machine prevents duplicate connections and race conditions.
  - The pending flag coalesces refreshes during notification bursts.
  - The short discovery timeout keeps a slow server from holding startup hostage.
  - Skills expose only metadata at all times, which saves system-prompt tokens.
- **Weaknesses:**
  - The many transport and auth combinations have bloated `McpClient` to over 2,800 lines.
  - Skill activation is left to the model's judgment, so it can miss a needed skill.
- **Best suited for:** Developer-facing agent hosts that dynamically attach and detach many remote/local MCP servers and extensions.
- **Risks:** A timing problem where MCP servers aren't ready before initialization causes prompts or commands to go missing (PR #8290). The risk of environment-variable leakage to third-party servers is mitigated by `sanitizeEnvironment`.

- **Design Intent:**
  - 📌 **Developer Evidence:**
    - `mcp-client.ts` L106-108 comment: states that timeouts are split into a 10-minute default call, a 60-second server handshake/connect, and a 10-second discovery RPC.
    - `mcp-client.ts` L185-188 comment: states that progress tokens are mapped to tool call IDs so progress notifications are routed to the correct call.
    - PR #8290: judged it better to load slash commands twice, before and after initialization, so most are available immediately.
  - 🧠 **AI Code Inference:**
    - Setting the discovery timeout (10 s) 60× shorter than the call timeout (10 min) is meant to keep one slow server from blocking the entire CLI startup. It encodes an asymmetric judgment: discovery is "nice to have," while a call is something you must wait on to the end.
    - Registering per RegistrySet (`registeredRegistries`) appears intended to share one MCP connection between main and subagent registries while keeping their exposure scopes separate.
    - Progressive disclosure of Skills complements MCP tool explosion by delivering guidance as on-demand text instead of tool schemas.

---

> **Note — Repo excluded from comparison:** Mastra's Pass 1 data covers Chapter 11 mechanisms (scorers and evaluation trajectories), which don't directly map to this problem's core (negotiation, sessions, transport), so it is excluded from this comparison. That said, `SpanType` does define `MCP_TOOL_CALL` as a span distinct from model steps and the general `TOOL_CALL` ([tracing.ts (L44-L136)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/observability/types/tracing.ts#L44-L136)). It can serve as a reference for the idea of observing MCP call latency and failures as a separate axis in the Chapter 5 experiments.

## 3. Tracing the Issue · PR Decision Process

### 3-1. Python SDK PR #4170 — Parser DoS defense on the modern path

```mermaid
flowchart LR
  A["Problem: json.loads allows deep nesting"] --> B["Limitation: tens of thousands of cascading validation errors in the recursive clientCapabilities.extensions field"]
  B --> C["Alternative: use the same parser as the legacy transport"]
  C --> D["Adopted PR #4170: reject at the Rust stage via pydantic_core.from_json"]
  D --> E["Remaining limitation: fix covers only the modern server path"]
```

- Link: [PR #4170 — Decode modern Streamable HTTP bodies with pydantic_core.from_json()](https://github.com/modelcontextprotocol/python-sdk/pull/4170)
- 📌 **Developer Evidence:**
  - `json.loads()` accepts nesting beyond pydantic_core's recursion limit (255). As a result, recursive fields such as `clientCapabilities.extensions` triggered a cascade of tens of thousands of validation errors.
  - As with the legacy transport, they chose to use `from_json()` so excessive nesting is rejected at the Rust stage. On PARSE_ERROR, `recover_request_id(body)` recovers the request id so the response can be correlated.
- 🧠 **AI Code Inference:** The modern path carries capabilities in `_meta` on every request, so **recursive structures sent by an untrusted client pass through the parser on every request**. The stateless design widened the parsing attack surface, and this is a case of closing it with a parser-level defense. The lesson for designing stateless protocols: "per-request metadata = per-request attack surface."

### 3-2. Claude Agent SDK PR #1218 / #114 — "Don't own the protocol yourself"

```mermaid
flowchart LR
  A["Problem: mcp 2.x removed decorators, made the handler table private, switched to snake_case"] --> B["Limitation: server creation fails, isError/mimeType/maxResultSizeChars silently lost"]
  B --> C["Alt 1: field-level patching - two version-specific dispatch paths remain"]
  B --> D["Alt 2: delete the hand-written method switch and delegate to mcp's in-memory transport"]
  D --> E["Adopted PR #1218: create_client_server_memory_streams + server.run, aclose cancels in-flight calls"]
  E --> F["Remaining limitation: a server that dies after a healthy handshake can't be recovered during the query"]
```

- Links: [PR #1218 — Support mcp 2.x alongside 1.x for in-process SDK MCP servers](https://github.com/anthropics/claude-agent-sdk-python/pull/1218) · [PR #114 — teach ClaudeCodeOptions.mcp_servers to accept a filepath](https://github.com/anthropics/claude-agent-sdk-python/pull/114)
- 📌 **Developer Evidence:**
  - Field-level patching was rejected because it would leave two dispatch paths across major versions and, on 2.x, lose argument validation and exception→error-result mapping.
  - After review, they strengthened `aclose` to cancel in-flight calls, and made cancellation use the same grace budget.
  - They revised the docs so they don't overstate recovery ability. Only a failed handshake is recovered through the CLI's per-turn initialize retry.
  - PR #114 closes the feature gap with the CLI's `--mcp-config` (file-path support), and delegates config validation to the CLI.
- 🧠 **AI Code Inference:** The essence of this decision is **"minimizing the surface area of the compatibility layer."** If the SDK keeps its own method switch, then every spec change forces it to reimplement protocol semantics (validation, error mapping). If it only wires up the transport and leaves dispatch to upstream, the compatibility layer only needs to absorb constructor- and import-level differences. Documenting "not recoverable" honestly is also a choice: rather than implementing session reconnection, it states the limitation as part of the contract.

### 3-3. Gemini CLI PR #8290 — Timing race between async MCP readiness and UI initialization

```mermaid
flowchart LR
  A["Problem: MCP servers become ready after config initialization, so prompt slash commands go missing"] --> B["Limitation: a single load point can't guarantee async discovery has finished"]
  B --> C["Alt 1: delay command loading until config initialization completes"]
  B --> D["Alt 2: load twice, before and after initialization"]
  D --> E["Adopted PR #8290: most commands available immediately"]
  E --> F["Remaining limitation: most of the test matrix (Windows/Linux etc.) unverified"]
```

- Link: [PR #8290 — Fix MCP prompt slash commands not appearing.](https://github.com/google-gemini/gemini-cli/pull/8290)
- 📌 **Developer Evidence:** Instead of deferring command loading until config initialization, they judged it better to load twice, before and after initialization, so most commands are available immediately. They explicitly noted that many environments such as Windows/Linux were not verified.
- 🧠 **AI Code Inference:** Faced with "wait until every server is ready (correctness first)" versus "show what's ready now (responsiveness first)," they chose the latter, which is the same philosophy as the 10-second discovery timeout. However, loading twice is not a fundamental event-driven fix (server discovery-complete event → command registry update). A server that becomes ready late can still be missed.

### 3-4. Additional Research Keywords

The collected data provides no direct evidence for the following, so further research with these keywords is recommended.

- The PR that introduced Python SDK's `ConnectMode='auto'`, and the rationale for the value `MAX_RECONNECTION_ATTEMPTS = 2` → search terms: `"server/discover" fallback`, `Last-Event-ID resumption`, `reconnection attempts`
- Background for Gemini CLI's `pendingToolRefresh` → `"ToolListChanged" race`, `"tools/list_changed" duplicate refresh`
- Rationale for Gemini CLI's MCP OAuth token storage choices → `"keychain" "encrypted file" mcp oauth`

## 4. Technical Comparison and Selection Criteria

| Dimension | MCP Python SDK (A+B) | Claude Agent SDK (C) | Gemini CLI (D) |
|---|---|---|---|
| Core mechanism | Dual-era version negotiation (handshake vs per-request `_meta`), SSE resumption, `ClientSessionGroup` aggregation | Bridges an in-process `mcp.server.Server` over the official in-memory streams, tunneled through the CLI control channel | Per-server state machine + `list_changed` coalesced refresh + three-tier timeouts + lazy-loaded Skills |
| Decision criteria / trigger | `ConnectMode` ('legacy'/'auto'/version string), fallback on discover failure, `PerRequestError`, 405/redirect | Session starts on first `mcp_message`, `aclose` on query end | `MCPServerStatus` transition guards, `isRefreshingTools`/`pendingToolRefresh`, timeouts of 10 s / 60 s / 10 min |
| When it runs | Mode decided at connect → stamp closure bound at session creation → stamp applied per request | Query start to end (session lifetime = query lifetime) | Discovery at startup, rediscovery on each runtime notification, scoped discovery at subagent launch |
| Re-reference to origin (resume/reconnect) | Event-level resumption via `Last-Event-ID`, max 2 reconnects, one restart after authorization is confirmed | Only failed handshakes are retried per CLI turn. If it dies after a healthy handshake, it can't recover during the query | State machine disconnect → reconnect, in-flight discovery RPCs aborted together |
| Extra LLM call cost | None. But the modern path adds `_meta` bytes per request | None (in-process, so no network cost either) | None for tools. Skills incur one extra turn for an `activate_skill` call |
| Expected risks / failure modes | Connection delay from auto fallback (up to 10 s), fields silently dropped on `SERVER_RESULTS` version-table mismatch, name overwrites without a hook | A blocking handler delays the whole query stream, pending calls fail past the grace budget, burden of the mcp major-version compat layer | 2,800+ line client bloat, initialization timing race (PR #8290), missed skill activation |

**Architecture selection guide (If-Then):**

- **If** you are building an MCP client/server library yourself, or operating remote servers with mixed spec versions in a horizontally scaled environment
  → use the **A (Python SDK dual-era negotiation)** pattern. Three points are key: push version branching into a closure bound at session creation rather than the request hot path, forbid cancellation of negotiation methods, and separate newer-version fields from the contract.
- **If** you must merge tools from dozens of servers into one catalog
  → take **B (`ClientSessionGroup`)**'s name hook + reverse index + per-session exit stack as the baseline. But don't expose the aggregate to the model as-is; always add a filtering or search layer on top.
- **If** tools need direct access to objects inside your application process (DB connection pool, cache, auth context)
  → use **C (in-process bridging)**. Don't implement protocol dispatch yourself; delegate to the official transport. First confirm that you can tolerate query-level restarts on session failure.
- **If** users attach and detach servers at runtime, servers emit `list_changed` frequently, and you run an interactive host sensitive to startup latency
  → adopt **D (Gemini state machine)**'s three-tier timeouts and refresh coalescing.
- **Hybrid recommendation:** for most production hosts, this combination is realistic:
  - Protocol/transport layer: A
  - Multi-server aggregation: B
  - Connection lifecycle and discovery policy: D (state machine, three-tier timeouts, coalesced refresh)
  - Internal tools: attached in-process, as in C

  The key is to draw the boundary where **"the standard SDK owns the protocol, and the host owns only lifecycle policy."**

## 5. If I Applied This to My Project (Experiment Design)

**Scenario:** an internal **incident root-cause analysis (RCA) agent**. It connects to the following servers:

- 6 local stdio servers: log file reader, git blame, kubectl wrapper, etc.
- 14 remote Streamable HTTP servers: metrics queries, deployment history, ticketing system, internal wiki search, etc.
  - 5 of these require OAuth
  - 3 are older, handshake-era servers
  - 2 emit `tools/list_changed` repeatedly on every deployment

**Experimental arms:**

| Arm | Configuration |
|---|---|
| **Baseline (A)** | Sequential `initialize` against all 20 servers at startup. Single 60 s timeout. Tools aggregated in a flat dict, with later servers overwriting on name collision. `tools/list` immediately on every `list_changed`. No reconnection. |
| **Candidate B (Python SDK style)** | `ConnectMode='auto'` (discover 10 s → initialize fallback). `ClientSessionGroup` + `component_name_hook` for a `{server}.{tool}` namespace. Streamable HTTP uses `Last-Event-ID` resumption, 2 reconnects, and on auth failure waits for a POST success then restarts once. |
| **Candidate C (Gemini CLI style)** | Per-server state machine (DISCONNECTED→CONNECTING→CONNECTED/BLOCKED). Three-tier timeouts (discovery 10 s / connect 60 s / call 10 min). `isRefreshing`/`pendingRefresh` coalesced refresh. Bulk abort of discovery RPCs. Servers connected in parallel. |
| **Hybrid (D)** | Protocol/transport from B. Lifecycle from C's state machine + three-tier timeouts + coalesced refresh. High-frequency internal tools such as the log reader move to in-process servers, as in C. A progressive catalog that exposes tools from ready servers first (the PR #8290 philosophy). MCP calls observed as separate spans. |

**Metrics:**

1. **Cold start p95**: time until the agent can accept its first query
2. **Discovery completion rate**: share of servers reflected in the catalog 30 seconds after startup
3. **Refresh RPC amplification**: number of `tools/list` calls ÷ number of `list_changed` notifications
4. **Stale tool call rate**: share of calls that failed because they used a schema version different from the server's
5. **Recovery rate after fault injection**: share of long-running tool calls that still obtained a result after injecting SSE drops, proxy idle disconnects, and OAuth token expiry
6. **Routing error rate**: share of same-named tools (e.g. `search` in the wiki and the ticketing system) routed to the wrong server
7. **Tool-definition tokens per turn**

**Hypotheses (falsifiable):**

- **H1:** C and D cut cold start p95 by **50% or more** versus Baseline. (Rationale: 10 s discovery cap + parallel connection)
  - *Falsification condition:* if the p95 gap is under 10% in an environment with no slow servers, conclude that the three-tier timeouts only help when failing servers are present.
- **H2:** When a deployment emits `list_changed` 10 times in a row, the Refresh RPC amplification is **≤ 0.3** for C and D and **≈ 1.0** for Baseline.
  - *Falsification condition:* if the Stale tool call rate ends up higher than Baseline's after coalescing, coalescing is sacrificing freshness, so switch to a design that forces a trailing refresh.
- **H3:** In the OAuth token-expiry scenario, B and D's recovery rate is **30 percentage points or more** higher than Baseline's. (Rationale: restart after waiting for POST success)
  - *Falsification condition:* if the 2-reconnect limit keeps the recovery rate under 80%, add an experiment replacing the limit with a time budget based on exponential backoff.
- **H4:** Applying the namespace hook drives the routing error rate toward 0, but longer tool names increase per-turn tokens by **5–10%**.
  - *Falsification condition:* if renaming actually lowers the model's tool-selection accuracy, consider description-based disambiguation or a tool-search layer instead of prefixes.

## 6. Applicability Conditions and Remaining Limitations

**Edge cases the open-source projects have not fully solved:**

- **Session death after a healthy handshake:** Claude Agent SDK states explicitly that it does not recover during the query (PR #1218). Python SDK's `ClientSessionGroup` can likewise drift from actual connection state when a session dies abnormally. The collected data shows no implementation that provides a closed loop of health check → automatic reconnect → catalog resync.
- **Tool explosion:** all three repos take responsibility only up to aggregation or discovery. The Python SDK exposes everything without filtering, and Gemini CLI lazy-loads only guidance via Skills. Dynamic selection of the MCP **tool schemas themselves** is outside the scope of this data.
- **Spec version-table mismatch:** if the `SERVER_RESULTS` version table diverges from real server implementations, fields are filtered **silently**. Since it isn't an error, it's hard to detect.
- **Proxy idle timeout:** if a proxy's idle timeout is shorter than `_SSE_PING_INTERVAL = 15.0`, the connection drops during a long call.
- **Initialization timing race:** PR #8290's load-twice approach cannot in principle guarantee servers that become ready late, and it has not been verified across many OS environments.

**Production adoption checklist:**

1. **Are timeouts split into at least three tiers?** Separate discovery (short, e.g. 10 s), connect/handshake (medium, e.g. 60 s), and tool calls (long, e.g. 10 min). Treat negotiation methods (`initialize`, `server/discover`) as non-cancellable.
2. **Are `list_changed` refreshes coalesced, and can in-flight discovery RPCs be aborted?** Include a notification-burst load test in CI.
3. **Is the multi-server name-collision rule explicit?** Namespace by default so overwrites can't happen without a hook, and integrate with the policy engine's tool-name validation (like `validateMcpPolicyToolNames`).
4. **Do you have secure transport defaults?**
   - SSE event size cap (1 MiB)
   - Origin restriction, rejecting HTTPS→HTTP redirects
   - Verifying that the header method matches the body method
   - Blocking anonymous callers from cancelling other requests
   - Rejecting deeply nested JSON (PR #4170)
   - Not exposing auth-error tracebacks
   - Sanitizing child-process environment variables
5. **Does it handle OAuth token storage and refresh races?** Use keychain or encrypted-file storage, and provide a "restart after authorization is confirmed" path so streams aren't permanently abandoned during token refresh.

## 7. Likely Interview Follow-Up Questions (Deep-Dive Q&A)

**Q1. Isn't it wasteful to resend clientInfo and capabilities in `_meta` on every request, as the modern era does? Why abandon the session-ID approach?**
- **Thinking points:** compare byte cost against operational cost.
  - The session-ID approach requires the server to hold state. That creates operational problems such as load-balancer sticky sessions, a shared session store, and session loss on server restart.
  - If you send a few hundred more bytes per request and the server becomes stateless, serverless and horizontal scaling come naturally.
- **Costs you must mention:**
  - Untrusted client metadata passes through the parser on every request, so parser DoS defense (PR #4170) becomes mandatory.
  - The server→client back-channel disappears, so elicitation and sampling must be converted into `InputRequiredResult` rounds.
- **Design detail:** it helps to add that version branching is decided once at session creation via a closure stamp, which eliminates hot-path branching cost.

**Q2. Isn't a 2-attempt reconnection limit too aggressive? Wouldn't unlimited retries be safer?**
- **Thinking points:** unlimited retries cause resource leaks, log floods, and delayed failure awareness in upper layers when a server is down for a long time. Setting a limit is a layering decision: "surface failure quickly and hand the judgment to the upper lifecycle manager (e.g. a Gemini-style state machine)."
- **Trade-off:** it can be too short on unstable networks. The Python SDK compensates by honoring the `retry` value the server provides. And for auth failures, it waits for a POST success and restarts once more. In other words: "a count limit + a context-based exception path."
- **Improvement:** use a time budget + exponential backoff instead of a count, and when the budget is exceeded, transition the state machine to `DISCONNECTED` and surface it to the user.

**Q3. Why did Claude Agent SDK discard its hand-written JSON-RPC routing? Wouldn't writing it yourself make you less vulnerable to dependency version changes?**
- **Thinking points:** it's the opposite of intuition. Implementing it yourself means the SDK must also reimplement **protocol semantics (argument validation, exception→error-result mapping, `isError`/`mimeType`/`maxResultSizeChars` fields)**. So every spec change produces silent field loss (the actual symptom in PR #1218).
- **Key answer:** if you delegate to the upstream transport (`create_client_server_memory_streams` + `server.run`), the differences the compatibility layer must absorb shrink to the level of the construction API. Over the long term, "not owning duplicate semantics" is more stable than "being less shaken by dependencies."
- **Cost:** because session lifetime is tied to query lifetime, a server that dies after a healthy handshake isn't recovered. Documenting this limitation honestly is part of the design too.

**Q4. After attaching dozens of MCP servers, agent startup is slow and the tool list wobbles on every deployment. Where do you start fixing?**
- **Thinking points (in priority order):**
  1. Separate the discovery timeout from the call timeout and keep it short (Gemini: 10 s vs 10 min). Then expose servers to the catalog progressively as they become ready (the responsiveness-first philosophy of PR #8290).
  2. Coalesce `list_changed` with `isRefreshing`/`pending` flags to prevent RPC amplification, and abort in-flight discovery on reconnect.
  3. Manage connection state with an explicit state machine to block duplicate-connect races.
  4. Finally, if the tool count itself is the problem, layer filtering, search, and Skills-style progressive disclosure on top of the aggregation layer (`ClientSessionGroup`).
- **Trade-off:** progressive exposure has a correctness cost: "the tool you need may not be there yet at the time of the first query." You also need a policy at the query-routing stage that recognizes servers that aren't ready and either waits or informs the user.
