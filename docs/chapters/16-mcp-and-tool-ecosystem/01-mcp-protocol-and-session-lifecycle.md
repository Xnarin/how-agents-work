---
chapter: "16"
chapter_title: "MCP & Extensible Tool Ecosystem"
problem_id: "16-01"
title: "MCP 프로토콜의 동적 도구 발견, 세션 수명주기, Transport를 어떻게 설계하는가"
repos: ["mcp-python-sdk", "claude-agent-sdk", "gemini-cli"]
tags: ["MCP", "Streamable HTTP", "세션 수명주기", "프로토콜 버전 협상", "동적 도구 발견", "OAuth"]
---

# Chapter 16. MCP & Extensible Tool Ecosystem — 문제 01. MCP 프로토콜의 동적 도구 발견, 세션 수명주기, Transport를 어떻게 설계하는가

> **핵심 질문:** 외부 도구 생태계와 확장 훅을 어떻게 표준화하고 안전하게 연결하는가?

## 1. 발생 상황 (Problem Statement)

에이전트 호스트가 외부 MCP 서버 하나에 붙을 때는 거의 문제가 없습니다. 운영 환경에서는 보통 아래 조건들이 겹칩니다.

- **이질적인 Transport가 섞입니다.** 로컬 `stdio` 서버(파일 시스템, git, 사내 CLI 래퍼), 레거시 SSE 서버, 로드밸런서 뒤의 원격 Streamable HTTP 서버가 한 세션 안에 공존합니다.
- **스펙 버전이 서로 다릅니다.** 어떤 서버는 `initialize` 핸드셰이크와 `Mcp-Session-Id`로 상태를 유지하는 구버전입니다. 어떤 서버는 요청마다 메타데이터를 찍어 보내는 무상태(modern) 방식입니다. 클라이언트는 두 시대를 모두 상대해야 합니다.
- **도구 목록이 런타임에 바뀝니다.** 서버가 `tools/list_changed` 알림을 연속으로 보내면 클라이언트는 재발견 RPC를 중복으로 날리고, 그 사이 모델은 오래된 스키마로 도구를 호출합니다.
- **네트워크와 인증이 불안정합니다.** 프록시 idle timeout, SSE 스트림 단절, OAuth 토큰 만료가 장시간 도구 호출 도중에 발생합니다.

이 문제들을 방치했을 때의 장애 양상은 다음과 같습니다.

| 방치된 문제 | 실제 장애 |
|---|---|
| 발견(discovery)에 별도 타임아웃이 없음 | 느린 서버 하나가 에이전트 시작 전체를 블로킹함 (cold start 지연) |
| `list_changed` 갱신을 병합하지 않음 | 알림 폭주 시 `tools/list` RPC 폭증, 경쟁 상태로 도구 카탈로그 불일치 |
| 다중 서버의 동명 도구 처리 규칙이 없음 | `search` 같은 흔한 이름이 조용히 덮어써져 엉뚱한 서버로 호출 라우팅 |
| 재연결 한도·인증 대기 전략이 없음 | 무한 재연결 루프 또는 토큰 갱신 경쟁 중 스트림을 영구 포기 |
| 버전별 필드를 분리하지 않음 | 구버전 세션에서 신버전 전용 필드(`ttlMs` 등)가 파싱되어 잘못된 캐시·제약 동작 발생 |
| 입력 파싱 방어가 없음 | 깊게 중첩된 JSON으로 검증 오류가 연쇄 폭발 (파서 DoS) |

이 장에서는 이 문제를 서로 다른 층위에서 푼 세 오픈소스를 해부합니다. **프로토콜 SDK 자체(MCP Python SDK)**, **에이전트 런타임을 감싼 하네스(Claude Agent SDK)**, **완성형 코딩 에이전트 호스트(Gemini CLI)** 입니다.

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. MCP Python SDK (1) — handshake 세션과 per-request `_meta` stamp를 병행하는 이중 시대 프로토콜 협상 + 제한된 재연결 Transport

- **동작 흐름:**
  `Client(mode=...)`로 ConnectMode 결정 → 버전 시대별 stamp 클로저를 세션에 바인딩 → 요청마다 stamp 적용 (헤더 또는 `_meta`) → 응답에서 `_later_revision_fields`로 계약 밖 필드 분리 → Streamable HTTP의 SSE 스트림은 `Last-Event-ID`로 재개하고 재연결은 최대 2회까지 시도

- **핵심 구현 디테일:**
  1. **연결 모드 3분기 (`ConnectMode = Literal['legacy','auto'] | str`)**
     - `'legacy'`: 전통적인 `initialize` 핸드셰이크를 수행합니다.
     - `'auto'`: `server/discover`를 먼저 시도하고, 실패하면 `initialize`로 fallback합니다. discover 대기 상한은 `DISCOVER_TIMEOUT_SECONDS = 10.0`입니다.
     - modern 버전 문자열(예: `2026-07-28`): 해당 버전을 즉시 채택하고 핸드셰이크를 생략합니다.
  2. **in-process 연결도 같은 분기를 따릅니다.** `_connect_inproc`은 legacy일 때 `InMemoryTransport` + `JSONRPCDispatcher`로 스트림 루프를 돌립니다. 그 외 모드에서는 `create_direct_dispatcher_pair`를 써서 스트림도, JSON-RPC 프레이밍도, initialize도 없이 직접 연결합니다.
  3. **Stamp 함수 분리**
     - `_make_handshake_stamp`: `MCP_PROTOCOL_VERSION_HEADER` 헤더만 붙입니다. 세션 정보는 이미 `Mcp-Session-Id`로 유지되고 있기 때문입니다.
     - `_make_modern_stamp`: 매 요청 `_meta`에 `PROTOCOL_VERSION_META_KEY`, `CLIENT_INFO_META_KEY`, `CLIENT_CAPABILITIES_META_KEY`를 넣고, `LOG_LEVEL_META_KEY`는 `setdefault`로 채웁니다. `Mcp-Method` 헤더도 함께 보냅니다.
  4. **협상 메서드는 취소 금지.** `initialize`와 `server/discover`에는 `cancel_on_abandon=False`를 설정합니다. 호출자가 대기를 포기해도 취소 신호를 보내지 않습니다.
  5. **응답의 revision 경계 처리.** 응답 모델은 모든 revision의 필드를 담는 버전 독립 타입입니다. 그래서 `_later_revision_fields(method, version)`로 협상 버전보다 나중 revision에만 있는 키를 계산해 분리합니다. 음수 `ttlMs`는 `_clamp_inbound_ttl`이 0으로 보정합니다.
  6. **Streamable HTTP 클라이언트 재연결 (`handle_get_stream`)**
     - 상수: `DEFAULT_RECONNECTION_DELAY_MS = 1000`, `MAX_RECONNECTION_ATTEMPTS = 2`, `DEFAULT_MAX_SSE_EVENT_SIZE = 1024 * 1024`
     - `sse_within_origin`으로 origin 안에서만 연결합니다.
     - 405 응답은 "GET 스트림 미지원"으로 보고 종료합니다. 리다이렉트는 재시도하지 않으며, HTTPS→HTTP 다운그레이드는 `_unfollowed_redirect`로 거부합니다.
     - 이벤트마다 `last_event_id`와 `retry_interval_ms`를 갱신합니다. `data`가 빈 priming 이벤트는 `_handle_sse_event`가 resumption 토큰으로만 소비합니다.
     - 인증 실패로 보이는 `PerRequestError`로 시도 한도에 도달하면 `_post_succeeded.wait()`로 **POST가 성공해 인가가 확인될 때까지 기다린 뒤 한 번 재시작**합니다.
  7. **modern 서버 측 단일 교환 (`_streamable_http_modern.py`)**
     - `_SingleExchangeDispatchContext.send_raw_request`는 `NoBackChannelError`를 던집니다. 서버가 클라이언트에 요청을 보내는 경로가 구조적으로 닫혀 있다는 뜻입니다. 알림은 SSE sink로만 내보냅니다.
     - 응답 커밋은 handler가 알림을 보내거나 15초(`_SSE_PING_INTERVAL = 15.0`)가 지날 때까지 미룹니다. 이렇게 해서 HTTP 상태 코드 규칙을 지킵니다.
     - id 없는 POST(알림)는 `_acknowledge_notification`이 202로 수락합니다. `Mcp-Method` 헤더와 실제 메서드가 다르면 dispatch하지 않습니다.
     - 종료 유예는 `_TERMINATION_GRACE_SECONDS = 5`입니다.

- **실제 구현 코드:**
  - [session.py (L99-L117)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L99-L117) — `_later_revision_fields`
  - [session.py (L131-L192)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L131-L192) — `_preconnect_stamp` / `_make_handshake_stamp` / `_make_modern_stamp`
  - [client.py (L89-L92)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/client.py#L89-L92) — `ConnectMode`
  - [client.py (L151-L168)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/client.py#L151-L168) — `_connect_inproc`
  - [streamable_http.py (L62-L93)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/streamable_http.py#L62-L93) — 재연결 상수 / `_unfollowed_redirect`
  - [streamable_http.py (L192-L304)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/streamable_http.py#L192-L304) — `_handle_sse_event` / `handle_get_stream`
  - [_streamable_http_modern.py (L1-L20)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L1-L20) — 단일 교환 설계 docstring
  - [_streamable_http_modern.py (L89-L127)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L89-L127) — `_SingleExchangeDispatchContext`
  - [_streamable_http_modern.py (L238-L287)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L238-L287) — `_acknowledge_notification`

- **장점:**
  - 구버전 handshake 서버와 무상태 modern 서버를 하나의 `Client` API로 함께 지원합니다.
  - modern 경로는 요청 하나에 필요한 정보가 다 들어 있습니다. 그래서 서버가 세션 상태 없이 수평 확장할 수 있고, 로드밸런서 sticky session이 필요 없습니다.
  - 이벤트 단위 스트림 재개, SSE 이벤트 1MiB 상한, origin 제한, HTTPS 다운그레이드 거부로 transport 공격면을 줄입니다.
- **단점:**
  - modern 경로는 요청마다 clientInfo와 capabilities를 반복 전송하므로 페이로드가 커집니다.
  - 두 시대의 분기가 session, transport, server 전반에 퍼져 있어 유지보수 복잡도가 높습니다.
  - 재연결 2회 한도는 불안정한 네트워크에서는 짧을 수 있습니다.
  - modern 경로에서는 서버 주도 요청(elicitation, sampling)을 `InputRequiredResult` 재시도 라운드로 바꿔야 합니다.
- **적용하기 좋은 상황:** 서로 다른 spec 버전을 쓰는 다수의 MCP 서버와 공존하면서, 원격 서버를 서버리스나 로드밸런서 뒤 무상태 배포로 옮겨가려는 경우.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `session.py` L101-106 docstring: 버전 독립 결과 타입은 모든 revision 필드를 담습니다. 그래서 구버전 세션에서 2026-07-28의 `ttlMs`/`cacheScope` 같은 키가 협상된 계약 밖인데도 파싱되어 나중 revision의 제약을 발동시킬 수 있다고 설명합니다.
    - `session.py` L173-187 주석: 2026 logging은 요청 단위 opt-in입니다. streamable-HTTP에서는 `notifications/cancelled` 대신 해당 POST를 중단하는 것이 취소 신호이며, spec이 협상 메서드의 취소를 금지한다고 명시합니다.
    - `client.py` L152-154 docstring: *"legacy mode drives the stream loop ... any other mode drives the modern per-request path through a DirectDispatcher peer pair (no streams, no JSON-RPC framing, no initialize handshake)"*
    - `_streamable_http_modern.py` L253-255: 클라이언트가 정한 request id로 `notifications/cancelled`를 처리하면 *"would let one anonymous caller cancel another's work"*.
    - `_streamable_http_modern.py` L278: *"A gateway may have allowed this POST because of the method in the header."* 헤더와 본문 메서드 불일치를 거부하는 이유입니다.
    - `streamable_http.py` L287: *"A traceback could contain tokens."* 인증 오류를 로깅할 때 traceback을 남기지 않는 근거입니다.
    - PR #4170: `json.loads` 대신 `pydantic_core.from_json()`을 써서 과도한 중첩을 모델 검증 전에 거부합니다 (3장 참조).
  - 🧠 **AI 코드 추론:**
    - stamp를 클로저로 만들어 세션 생성 시 한 번만 바인딩합니다. 따라서 요청 경로에서는 버전 분기 없이 같은 인터페이스로 호출됩니다. 핫패스에서 `if version >= ...` 분기를 제거한 설계로 보입니다.
    - `_later_revision_fields`에 `@cache`를 적용했으므로, 버전 비교 비용은 요청 수가 아니라 (method, version) 조합 수에 비례합니다.
    - back-channel을 타입이 아니라 런타임 예외(`NoBackChannelError`)로 닫았습니다. 같은 handler 코드가 두 시대 transport에서 그대로 동작하고, 기능만 제한됩니다.
    - 인증 실패 후 POST 성공을 기다리는 설계는 토큰 갱신 경쟁 중에 GET 스트림이 영구 포기되는 것을 막으려는 의도로 보입니다. 재연결 횟수를 소진했더라도 인가가 회복되면 한 번 더 기회를 줍니다.

---

### 해결 방식 B. MCP Python SDK (2) — `ClientSessionGroup`으로 다중 서버 도구를 집계하고 이름 충돌을 훅으로 해결

- **동작 흐름:**
  `ClientSessionGroup(component_name_hook=...)` 생성 → `connect_to_server` / `connect_with_session`으로 서버별 `AsyncExitStack` 생성 → tools/resources/prompts를 단일 dict로 집계하고 `_ComponentNames`에 서버별 이름 역인덱스 저장 → `call_tool(name)`이 `_tool_to_session[name]`으로 세션을 찾아 원본 이름으로 위임 → `disconnect_from_server`가 해당 세션 항목만 제거하고 exit stack 종료

- **핵심 구현 디테일:**
  - **이름 충돌 훅:** `component_name_hook(name, server_info)`이 집계 키를 결정합니다. 예를 들어 `f"{server_info.name}.{name}"` 같은 네임스페이스를 붙일 수 있습니다.
  - **이중 이름 체계:** 집계 이름은 모델에 노출하는 이름이고, `self.tools[name].name`에는 원본 이름이 남아 있습니다. `call_tool`은 집계 이름으로 세션을 찾은 뒤 원본 이름으로 `session.call_tool`에 위임합니다. input_required 옵션도 그대로 전달합니다.
  - **수명주기 격리:** 세션마다 전용 `AsyncExitStack`을 둡니다. 서버 하나를 떼어도 다른 세션의 컨텍스트 매니저 체인에 영향이 없습니다.
  - **Transport별 기본 타임아웃:**

    | Transport | 파라미터 | 기본값 |
    |---|---|---|
    | Streamable HTTP | `StreamableHttpParameters.timeout` | 30.0 |
    | Streamable HTTP | `sse_read_timeout` | 300.0 |
    | Streamable HTTP | `terminate_on_close` | True |
    | 레거시 SSE | `SseServerParameters.timeout` | 5.0 |

- **실제 구현 코드:**
  - [session_group.py (L92-L155)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L92-L155) — `ClientSessionGroup.__init__` / `_ComponentNameHook`
  - [session_group.py (L228-L257)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L228-L257) — `call_tool`
  - [session_group.py (L259-L292)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L259-L292) — `disconnect_from_server`

- **장점:** 서버를 런타임에 동적으로 붙이고 뗄 수 있습니다. 서버 간 동명 도구 충돌을 사용자 정의 규칙으로 해결할 수 있습니다.
- **단점:**
  - 훅이 없으면 동명 도구가 덮어써질 수 있습니다.
  - 집계 결과를 필터링 없이 전부 노출하므로, 도구 수가 많을 때의 선택 정확도와 토큰 효율 문제는 해결하지 않습니다.
- **적용하기 좋은 상황:** 여러 MCP 서버를 하나의 에이전트 도구 카탈로그로 묶는 호스트 애플리케이션.
- **위험:** 세션 하나가 비정상 종료되면 집계 dict와 실제 연결 상태가 어긋날 수 있습니다. 서버가 늘수록 컨텍스트에 들어가는 도구 정의가 급증합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `session_group.py` L6: *"This abstraction can handle naming collisions using a custom user-provided hook."*
    - `session_group.py` L129-131 주석: 서버 간 이름 충돌을 완화하기 위한 `(component_name, server_info)` 훅이라고 명시합니다.
    - 이 메커니즘에 대한 PR/Issue 논의는 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - 세션별 exit stack은 "서버 하나의 실패나 분리가 전체 그룹을 무너뜨리지 않게" 하는 수명주기 격리 장치입니다.
    - 도구 필터링이나 검색 없이 단순 집계만 합니다. 도구 폭증 대응은 SDK가 아니라 상위 호스트 계층의 책임으로 의도적으로 남겨둔 것으로 보입니다.

---

### 해결 방식 C. Claude Agent SDK — in-process SDK MCP 서버를 mcp 공식 메모리 전송으로 브리징

- **동작 흐름:**
  `create_sdk_mcp_server`로 실제 `mcp.server.Server` 인스턴스를 담은 `McpSdkServerConfig['instance']` 생성 → `Query(sdk_mcp_servers=...)`에서 서버별 `SdkMcpBridge` 생성 → 첫 메시지 수신 시 `create_client_server_memory_streams()`를 열고 `server.run(...)` 시작 → CLI가 보낸 각 `mcp_message`를 클라이언트 스트림으로 전달하고 응답 회신 → query 종료 시 `aclose()`가 진행 중 호출을 취소하고 grace 예산 안에서 정리

- **핵심 구현 디테일:**
  - **구조:** 이 SDK는 에이전트 루프를 직접 구현하지 않습니다. Claude Code CLI를 서브프로세스(`SubprocessCLITransport`)로 띄우고, stdin/stdout JSON 위의 양방향 제어 프로토콜(`Query`)로 CLI와 대화합니다. MCP 메시지도 이 제어 채널의 `mcp_message`로 터널링됩니다.
  - **세션 수명 = 쿼리 수명:** 서버당 하나의 MCP 세션을 쿼리가 끝날 때까지 유지합니다. 메모리 스트림은 첫 메시지가 올 때 지연 생성됩니다.
  - **초기화 타임아웃:** `Query` 생성자 기본값은 `initialize_timeout = 60.0`입니다.
  - **업스트림 dispatch 위임:** 직접 짠 JSON-RPC method switch를 버리고 mcp 라이브러리 자체 in-memory transport를 씁니다. 메이저 버전 차이는 `_mcp_compat` 호환 계층이 흡수합니다.
  - **외부 MCP 설정:** `mcp_servers` 옵션은 dict뿐 아니라 파일 경로도 받습니다 (PR #114). 설정 검증은 CLI에 위임합니다.

- **실제 구현 코드:**
  - [query.py (L34-L37)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L34-L37) — `SdkMcpBridge` import
  - [query.py (L259-L290)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L259-L290) — `Query.__init__` (`sdk_mcp_servers`, `initialize_timeout`)
  - [__init__.py (L28-L40)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/__init__.py#L28-L40) — `build_tool_server` 및 jsonschema / mcp.types 의존성

- **장점:**
  - 프로세스나 네트워크 없이 같은 프로세스 안의 Python 함수(DB 클라이언트, 앱 내부 상태 접근)를 MCP 표준으로 노출합니다.
  - mcp 자체 dispatch를 쓰므로 인자 검증, 예외→에러 결과 매핑, `isError`/`mimeType` 같은 필드가 유실되지 않습니다.
- **단점:**
  - 핸드셰이크가 정상 완료된 뒤 죽은 서버는 해당 쿼리 동안 복구되지 않습니다.
  - mcp 1.x/2.x 호환 계층을 계속 유지해야 합니다.
- **적용하기 좋은 상황:** 애플리케이션 내부 객체에 직접 접근해야 하는 커스텀 도구를 에이전트에 붙일 때.
- **위험:** 도구 핸들러가 블로킹되면 쿼리 전체 스트림이 지연됩니다. 종료 시 grace 예산을 넘기면 대기 중인 호출이 실패 처리됩니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #1218: 필드 읽기를 하나씩 패치하면 메이저 버전마다 다르게 동작하는 dispatch 경로가 둘 남고, 2.x에서는 인자 검증과 예외→에러 결과 매핑을 잃게 된다고 설명합니다.
    - PR #1218 코멘트: 문서가 복구 능력을 과장하지 않도록 수정했으며, 정상 핸드셰이크 후 죽은 서버는 쿼리 동안 복구되지 않는다고 명시합니다.
    - PR #114: CLI의 `--mcp-config`는 JSON 파일과 문자열을 모두 받는데 SDK 옵션은 그렇지 않았다는 문제를 해결합니다.
  - 🧠 **AI 코드 추론:**
    - 프로토콜 구현을 직접 소유하지 않고 업스트림 transport에 위임해, 호환성 부담과 결과 재인코딩 손실을 함께 줄였습니다. "프로토콜은 SDK가 아니라 프로토콜 라이브러리가 소유한다"는 경계 설정입니다.
    - 쿼리 수명과 MCP 세션 수명을 일치시켜 세션 관리 복잡도를 크게 줄였습니다. 대가로 장애 복구 단위가 쿼리 전체가 됩니다.

---

### 해결 방식 D. Google Gemini CLI — 명시적 상태 머신 MCP 클라이언트 + 갱신 병합 + 3단 타임아웃 + Skills 점진적 공개

- **동작 흐름:**
  `connect()` 상태 가드 (DISCONNECTED가 아니면 throw) → 기존 client가 있으면 disconnect 후 `CONNECTING` 전이 → Stdio/SSE/StreamableHTTP 중 transport 선택 → `sanitizeEnvironment`로 자식 프로세스 환경변수 정제 → OAuth / Google / SA impersonation 인증 제공자 연결 → 도구 발견 → `list_changed` 알림 수신 시 병합 갱신 → `progressTokenToCallId`로 진행 알림 라우팅

- **핵심 구현 디테일:**
  - **서버 상태 enum (`MCPServerStatus`):** DISCONNECTED / CONNECTING / CONNECTED / BLOCKED / DISABLED. 발견 진행 상태는 `MCPDiscoveryState`로 따로 관리합니다.
  - **3단 타임아웃:**

    | 상수 | 값 | 용도 |
    |---|---|---|
    | `MCP_DEFAULT_TIMEOUT_MSEC` | 10 * 60 * 1000 (10분) | 도구 호출 전체 |
    | `MCP_DEFAULT_CONNECT_TIMEOUT_MSEC` | 60 * 1000 (60초) | handshake / connect |
    | `MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC` | 10 * 1000 (10초) | 발견 RPC |

  - **갱신 병합(coalescing):** ToolListChanged / ResourceListChanged / PromptListChanged 알림이 왔을 때 `isRefreshingTools`가 true면 `pendingToolRefresh = true`로 표시만 합니다. 진행 중인 갱신이 끝나면 한 번 더 실행합니다. N개의 알림이 와도 실제 재발견은 최대 2회입니다.
  - **발견 취소:** `activeDiscoveryAbortControllers`로 진행 중인 발견 RPC를 한꺼번에 abort합니다. 재연결이나 종료 시 고아 요청을 남기지 않기 위함입니다.
  - **진행 알림 라우팅:** `progressTokenToCallId` 맵으로 MCP progress 알림을 해당 도구 호출 ID에 연결합니다.
  - **정책 연동:** `validateMcpPolicyToolNames`로 PolicyEngine 규칙에 적힌 MCP 도구명을 검증합니다.
  - **서브에이전트 스코프:** `maybeDiscoverMcpServer`는 서브에이전트 정의에 있는 MCP 서버를 해당 서브에이전트의 격리 레지스트리에만 발견·등록합니다.
  - **OAuth 토큰 저장소:** `DEFAULT_SERVICE_NAME = 'gemini-cli-oauth'`. 키체인, 하이브리드, 암호화 파일 저장소 중에서 선택하며, `GEMINI_FORCE_ENCRYPTED_FILE_STORAGE` 환경변수로 암호화 파일을 강제할 수 있습니다.
  - **Skills 점진적 공개:** `renderAgentSkills`는 `<available_skills>` XML에 name / description / location만 넣습니다. 상세 지침은 모델이 `activate_skill`을 호출할 때 로드합니다.

- **실제 구현 코드:**
  - [mcp-client.ts (L106-L143)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L106-L143) — 3단 타임아웃 / `MCPServerStatus` / `MCPDiscoveryState`
  - [mcp-client.ts (L165-L217)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L165-L217) — `McpClient` 병합 플래그, 발견 abort, progress 라우팅, connect 가드
  - [local-executor.ts (L209-L220)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L209-L220) — agent-scoped `maybeDiscoverMcpServer`
  - [snippets.legacy.ts (L223-L243)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.legacy.ts#L223-L243) — `renderAgentSkills`
  - [token-storage/index.ts (L7-L14)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/mcp/token-storage/index.ts#L7-L14) — `DEFAULT_SERVICE_NAME` / `FORCE_ENCRYPTED_FILE_ENV_VAR`

- **장점:**
  - 명시적 상태 머신으로 중복 연결과 경쟁 상태를 막습니다.
  - pending 플래그로 알림 폭주 시 갱신을 병합합니다.
  - 발견 타임아웃이 짧아 느린 서버가 시작을 붙잡지 못합니다.
  - Skills는 메타데이터만 상시 노출하므로 시스템 프롬프트 토큰이 절감됩니다.
- **단점:**
  - transport와 인증 조합이 많아 `McpClient`가 2800줄 이상으로 비대합니다.
  - Skill 활성화를 모델 판단에 맡기므로 필요한 skill을 놓칠 수 있습니다.
- **적용하기 좋은 상황:** 여러 원격/로컬 MCP 서버와 확장(extension)을 동적으로 붙였다 떼는 개발자용 에이전트 호스트.
- **위험:** 초기화 전에 MCP 서버가 준비되지 않아 프롬프트나 명령이 누락되는 타이밍 문제가 있습니다 (PR #8290). 서드파티 서버로의 환경변수 누출 위험은 `sanitizeEnvironment`로 완화됩니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `mcp-client.ts` L106-108 주석: 기본 호출 10분, 서버 handshake/connect 60초, discovery RPC 10초로 타임아웃을 구분한다고 명시합니다.
    - `mcp-client.ts` L185-188 주석: progress 토큰과 도구 호출 ID를 매핑해 진행 알림을 올바른 호출로 라우팅한다고 명시합니다.
    - PR #8290: 슬래시 명령을 초기화 전후 두 번 로드해 대부분을 즉시 사용 가능하게 하는 편이 낫다고 판단했습니다.
  - 🧠 **AI 코드 추론:**
    - 발견 타임아웃(10초)을 호출 타임아웃(10분)보다 60배 짧게 둔 것은, 느린 서버 하나가 CLI 시작 전체를 막지 않게 하려는 설계입니다. 발견은 "있으면 좋은 것"이고 호출은 "끝까지 기다려야 하는 것"이라는 비대칭 판단입니다.
    - RegistrySet 단위 등록(`registeredRegistries`)은 하나의 MCP 연결을 메인/서브에이전트 레지스트리에 공유하면서 노출 범위를 분리하기 위한 것으로 보입니다.
    - Skills의 점진적 공개는 MCP 도구 폭증에 대한 보완책입니다. 지침을 도구 스키마가 아닌 온디맨드 텍스트로 제공합니다.

---

> **참고 — 비교에서 제외한 레포:** Mastra의 Pass 1 데이터는 Chapter 11(스코어러·평가 궤적) 메커니즘이라 이 문제의 핵심(협상, 세션, transport)과 직접 대응하지 않아 본 비교에서 제외했습니다. 다만 `SpanType`에 `MCP_TOOL_CALL`이 모델 step이나 일반 `TOOL_CALL`과 구분된 span으로 정의되어 있습니다 ([tracing.ts (L44-L136)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/observability/types/tracing.ts#L44-L136)). 5장 실험에서 MCP 호출 지연과 실패를 별도 축으로 관측하는 아이디어로 참고할 수 있습니다.

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Python SDK PR #4170 — modern 경로의 파서 DoS 방어

```mermaid
flowchart LR
  A["문제: json.loads가 깊은 중첩 허용"] --> B["한계: clientCapabilities.extensions 재귀 필드에서 수만 개 검증 오류 연쇄"]
  B --> C["대안: legacy transport와 동일한 파서 사용"]
  C --> D["채택 PR #4170: pydantic_core.from_json으로 Rust 단계 거부"]
  D --> E["남은 한계: modern 서버 경로 한정 수정"]
```

- 링크: [PR #4170 — Decode modern Streamable HTTP bodies with pydantic_core.from_json()](https://github.com/modelcontextprotocol/python-sdk/pull/4170)
- 📌 **개발자 직접 근거:**
  - `json.loads()`는 pydantic_core의 재귀 한도(255)를 넘는 중첩을 허용합니다. 그 결과 `clientCapabilities.extensions` 같은 재귀 필드에서 수만 개의 검증 오류가 연쇄적으로 발생했습니다.
  - legacy transport와 마찬가지로 `from_json()`을 써서 과도한 중첩을 Rust 단계에서 거부하기로 했습니다. PARSE_ERROR가 나면 `recover_request_id(body)`로 요청 id를 복구해 응답을 상관(correlate)시킵니다.
- 🧠 **AI 코드 추론:** modern 경로는 요청마다 capabilities를 `_meta`에 실어 보냅니다. 그래서 **신뢰할 수 없는 클라이언트가 보내는 재귀 구조가 매 요청 파서를 통과**합니다. 무상태 설계가 파싱 공격면을 넓혔고, 이를 파서 단계 방어로 막은 사례입니다. 무상태 프로토콜을 설계할 때 "요청당 메타데이터 = 요청당 공격면"이라는 교훈을 줍니다.

### 3-2. Claude Agent SDK PR #1218 / #114 — "프로토콜을 직접 소유하지 말 것"

```mermaid
flowchart LR
  A["문제: mcp 2.x에서 데코레이터 제거, handler 테이블 private화, snake_case 전환"] --> B["한계: 서버 생성 실패, isError/mimeType/maxResultSizeChars 조용히 유실"]
  B --> C["대안1: 필드 단위 패치 - 버전별 dispatch 경로 2개 잔존"]
  B --> D["대안2: 수작업 method switch 삭제 후 mcp in-memory transport 위임"]
  D --> E["채택 PR #1218: create_client_server_memory_streams + server.run, aclose가 in-flight 취소"]
  E --> F["남은 한계: 정상 핸드셰이크 후 죽은 서버는 쿼리 동안 복구 불가"]
```

- 링크: [PR #1218 — Support mcp 2.x alongside 1.x for in-process SDK MCP servers](https://github.com/anthropics/claude-agent-sdk-python/pull/1218) · [PR #114 — teach ClaudeCodeOptions.mcp_servers to accept a filepath](https://github.com/anthropics/claude-agent-sdk-python/pull/114)
- 📌 **개발자 직접 근거:**
  - 필드 단위 패치는 메이저 버전마다 dispatch 경로를 둘로 남기고, 2.x에서는 인자 검증과 예외→에러 결과 매핑을 잃는다는 이유로 기각했습니다.
  - 리뷰 후 `aclose`가 in-flight 호출을 취소하도록 보강했고, 취소도 같은 grace 예산을 쓰게 했습니다.
  - 문서가 복구 능력을 과장하지 않도록 수정했습니다. 실패한 핸드셰이크만 CLI의 턴별 initialize 재시도로 복구됩니다.
  - PR #114는 CLI `--mcp-config`와의 기능 격차(파일 경로 지원)를 메운 변경이며, 설정 검증은 CLI에 위임합니다.
- 🧠 **AI 코드 추론:** 이 결정의 본질은 **"호환 계층의 표면적을 최소화"** 하는 것입니다. method switch를 직접 들고 있으면 스펙이 바뀔 때마다 SDK가 프로토콜의 의미론(검증, 에러 매핑)까지 재구현해야 합니다. transport만 연결하고 dispatch를 업스트림에 맡기면 호환 계층은 생성자와 import 수준의 차이만 흡수하면 됩니다. 또한 "복구 불가"를 문서에 정직하게 적은 것은, 세션 재연결을 구현하지 않는 대신 그 한계를 계약으로 명시한 선택입니다.

### 3-3. Gemini CLI PR #8290 — 비동기 MCP 준비와 UI 초기화의 타이밍 경합

```mermaid
flowchart LR
  A["문제: MCP 서버가 config 초기화 이후 준비되어 프롬프트 슬래시 명령 누락"] --> B["한계: 단일 로드 시점은 비동기 발견 완료를 보장 못 함"]
  B --> C["대안1: config 초기화 완료까지 명령 로딩 지연"]
  B --> D["대안2: 초기화 전후로 두 번 로드"]
  D --> E["채택 PR #8290: 대부분 명령을 즉시 제공"]
  E --> F["남은 한계: Windows/Linux 등 테스트 매트릭스 대부분 미검증"]
```

- 링크: [PR #8290 — Fix MCP prompt slash commands not appearing.](https://github.com/google-gemini/gemini-cli/pull/8290)
- 📌 **개발자 직접 근거:** config 초기화까지 명령 로딩을 미루는 대안 대신, 초기화 전후로 두 번 로드해 대부분의 명령을 즉시 제공하는 쪽이 낫다고 판단했습니다. Windows/Linux 등 다수 환경은 검증하지 않았다고 명시했습니다.
- 🧠 **AI 코드 추론:** "모든 서버가 준비될 때까지 기다린다(정확성 우선)"와 "준비된 만큼 먼저 보여준다(응답성 우선)" 사이에서 후자를 고른 결정입니다. 이는 10초 discovery 타임아웃과 같은 철학입니다. 다만 두 번 로드하는 방식은 근본적인 이벤트 기반 해결(서버 발견 완료 이벤트 → 명령 레지스트리 갱신)이 아닙니다. 늦게 준비되는 서버가 있으면 여전히 누락될 여지가 있습니다.

### 3-4. 추가 조사 키워드

수집 데이터에 직접 근거가 없어 다음 키워드로 추가 조사를 권장합니다.

- Python SDK의 `ConnectMode='auto'` 도입 PR, `MAX_RECONNECTION_ATTEMPTS = 2`라는 값의 결정 근거 → 검색어: `"server/discover" fallback`, `Last-Event-ID resumption`, `reconnection attempts`
- Gemini CLI의 `pendingToolRefresh` 도입 배경 → `"ToolListChanged" race`, `"tools/list_changed" duplicate refresh`
- Gemini CLI의 MCP OAuth 토큰 저장소 선택 근거 → `"keychain" "encrypted file" mcp oauth`

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | MCP Python SDK (A+B) | Claude Agent SDK (C) | Gemini CLI (D) |
|---|---|---|---|
| 핵심 메커니즘 | 이중 시대 버전 협상(handshake vs per-request `_meta`), SSE 재개, `ClientSessionGroup` 집계 | in-process `mcp.server.Server`를 공식 in-memory 스트림으로 브리징, CLI 제어 채널로 터널링 | 서버별 상태 머신 + `list_changed` 병합 갱신 + 3단 타임아웃 + Skills 지연 로드 |
| 판단 기준 / 트리거 | `ConnectMode`('legacy'/'auto'/버전 문자열), discover 실패 시 fallback, `PerRequestError`, 405/리다이렉트 | 첫 `mcp_message` 수신 시 세션 시작, query 종료 시 `aclose` | `MCPServerStatus` 전이 가드, `isRefreshingTools`/`pendingToolRefresh`, 타임아웃 10초/60초/10분 |
| 처리 시점 | 연결 시 모드 결정 → 세션 생성 시 stamp 클로저 바인딩 → 요청마다 stamp 적용 | 쿼리 시작~종료 (세션 수명 = 쿼리 수명) | 시작 시 발견, 런타임 알림마다 재발견, 서브에이전트 실행 시 스코프 발견 |
| 원본 재참조 (재개/재연결) | `Last-Event-ID` 기반 이벤트 단위 재개, 재연결 최대 2회, 인가 확인 후 1회 재시작 | 실패한 핸드셰이크만 CLI 턴별 재시도. 정상 핸드셰이크 후 죽으면 쿼리 동안 복구 불가 | 상태 머신으로 disconnect → 재connect, 진행 중 발견 RPC는 일괄 abort |
| 추가 LLM 호출 비용 | 없음. 단, modern 경로는 요청당 `_meta` 바이트 증가 | 없음 (in-process이므로 네트워크 비용도 없음) | 도구는 없음. Skills는 `activate_skill` 호출 1회 분의 추가 턴 발생 |
| 예상 위험 / 실패 모드 | auto fallback으로 연결 지연(최대 10초), `SERVER_RESULTS` 버전 표 불일치로 필드가 조용히 사라짐, 훅 없을 때 이름 덮어쓰기 | 블로킹 핸들러가 쿼리 스트림 전체를 지연, grace 초과 시 대기 호출 실패, mcp 메이저 버전 호환 계층 부담 | 2800줄+ 클라이언트 비대화, 초기화 타이밍 경합(PR #8290), skill 활성화 누락 |

**아키텍처 선택 가이드 (If-Then):**

- **If** 직접 MCP 클라이언트/서버 라이브러리를 만들거나, 스펙 버전이 섞인 원격 서버를 수평 확장 환경에서 운영해야 한다면
  → **A (Python SDK 이중 시대 협상)** 패턴을 씁니다. 핵심은 세 가지입니다. 버전 분기를 요청 핫패스가 아니라 세션 생성 시점의 클로저 바인딩으로 몰아넣고, 협상 메서드는 취소를 금지하고, 신버전 필드는 계약 밖으로 분리합니다.
- **If** 수십 개 서버의 도구를 하나의 카탈로그로 묶어야 한다면
  → **B (`ClientSessionGroup`)** 의 이름 훅 + 역인덱스 + 세션별 exit stack을 기본 골격으로 삼습니다. 다만 집계 결과를 모델에 그대로 노출하지 말고, 그 위에 필터링이나 검색 계층을 반드시 추가합니다.
- **If** 도구가 내 애플리케이션 프로세스 안의 객체(DB 커넥션 풀, 캐시, 인증 컨텍스트)에 직접 접근해야 한다면
  → **C (in-process 브리징)** 를 씁니다. 프로토콜 dispatch는 직접 구현하지 말고 공식 transport에 위임합니다. 세션 장애 시 쿼리 단위 재시작을 허용할 수 있는지 먼저 확인합니다.
- **If** 사용자가 서버를 런타임에 붙였다 떼고, 서버가 `list_changed`를 자주 보내며, 시작 지연에 민감한 대화형 호스트라면
  → **D (Gemini 상태 머신)** 의 3단 타임아웃과 갱신 병합을 도입합니다.
- **하이브리드 권장:** 대부분의 프로덕션 호스트는 다음 조합이 현실적입니다.
  - 프로토콜·transport 계층은 A
  - 다중 서버 집계는 B
  - 연결 수명주기·발견 정책은 D (상태 머신, 3단 타임아웃, 병합 갱신)
  - 내부 도구는 C처럼 in-process로 붙임

  즉 **"표준 SDK가 프로토콜을 소유하고, 호스트는 수명주기 정책만 소유한다"** 는 경계를 긋는 것이 핵심입니다.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오:** 사내 **장애 분석(RCA) 에이전트**. 다음 서버들에 연결합니다.

- 로컬 stdio 서버 6개: 로그 파일 리더, git blame, kubectl 래퍼 등
- 원격 Streamable HTTP 서버 14개: 메트릭 조회, 배포 이력, 티켓 시스템, 사내 위키 검색 등
  - 이 중 5개는 OAuth 필요
  - 3개는 handshake 시대 구버전
  - 2개는 배포 시마다 `tools/list_changed`를 연속으로 발행

**비교 실험군 설계:**

| 실험군 | 구성 |
|---|---|
| **Baseline (A)** | 시작 시 20개 서버에 순차로 `initialize`. 단일 타임아웃 60초. 도구는 flat dict로 집계하고 이름 충돌 시 나중 서버가 덮어씀. `list_changed`마다 즉시 `tools/list`. 재연결 없음. |
| **후보 B (Python SDK 방식)** | `ConnectMode='auto'`(discover 10초 → initialize fallback). `ClientSessionGroup` + `component_name_hook`으로 `{server}.{tool}` 네임스페이스. Streamable HTTP는 `Last-Event-ID` 재개, 재연결 2회, 인증 실패 시 POST 성공 대기 후 1회 재시작. |
| **후보 C (Gemini CLI 방식)** | 서버별 상태 머신(DISCONNECTED→CONNECTING→CONNECTED/BLOCKED). 3단 타임아웃(발견 10초 / 연결 60초 / 호출 10분). `isRefreshing`/`pendingRefresh` 병합 갱신. 발견 RPC 일괄 abort. 서버 병렬 연결. |
| **하이브리드 (D)** | 프로토콜·transport는 B. 수명주기는 C의 상태 머신 + 3단 타임아웃 + 병합 갱신. 로그 리더 같은 고빈도 내부 도구는 C처럼 in-process 서버로 이전. 준비된 서버의 도구부터 먼저 노출하는 점진적 카탈로그(PR #8290 철학) 적용. MCP 호출을 별도 span으로 관측. |

**측정 지표:**

1. **Cold start p95**: 에이전트가 첫 질의를 받을 수 있을 때까지의 시간
2. **Discovery 완결률**: 시작 후 30초 시점에 카탈로그에 반영된 서버 비율
3. **Refresh RPC 증폭률**: `tools/list` 호출 수 ÷ `list_changed` 알림 수
4. **Stale 도구 호출률**: 서버 측 스키마와 다른 버전의 스키마로 호출되어 실패한 비율
5. **장애 주입 후 회복률**: SSE 단절, 프록시 idle 끊김, OAuth 토큰 만료를 주입한 뒤 장기 도구 호출이 결과를 받아낸 비율
6. **라우팅 오류율**: 동명 도구(예: 위키와 티켓 시스템의 `search`)가 잘못된 서버로 간 비율
7. **턴당 도구 정의 토큰 수**

**검증 가설 (반증 가능):**

- **H1:** C와 D는 Baseline 대비 cold start p95를 **50% 이상** 줄인다. (근거: 발견 10초 상한 + 병렬 연결)
  - *반증 조건:* 느린 서버가 없는 환경에서 p95 차이가 10% 미만이면, 3단 타임아웃의 효과는 장애 서버가 있을 때만 나타난다고 결론짓는다.
- **H2:** 배포로 `list_changed` 10회를 연속 발행할 때, C와 D의 Refresh RPC 증폭률은 **≤ 0.3**이고 Baseline은 **≈ 1.0**이다.
  - *반증 조건:* 병합 갱신 후에도 Stale 도구 호출률이 Baseline보다 높아지면, 병합이 최신성을 희생하고 있다는 뜻이므로 trailing refresh를 강제하는 설계로 바꾼다.
- **H3:** OAuth 토큰 만료 주입 시나리오에서 B와 D의 회복률이 Baseline보다 **30%p 이상** 높다. (근거: POST 성공 대기 후 재시작)
  - *반증 조건:* 재연결 2회 한도 때문에 회복률이 80% 미만이면, 한도를 지수 백오프 기반 시간 예산으로 바꾸는 실험을 추가한다.
- **H4:** 네임스페이스 훅을 적용하면 라우팅 오류율은 0에 수렴한다. 다만 도구 이름이 길어져 턴당 토큰이 **5~10%** 증가한다.
  - *반증 조건:* 이름 변경으로 모델의 도구 선택 정확도가 오히려 떨어진다면, 접두어 대신 description 기반 구분이나 도구 검색 계층을 검토한다.

## 6. 적용 조건 및 남은 한계

**오픈소스들이 아직 완전히 해결하지 못한 엣지 케이스:**

- **정상 핸드셰이크 이후의 세션 사망:** Claude Agent SDK는 쿼리 동안 복구하지 않는다고 명시했습니다(PR #1218). Python SDK의 `ClientSessionGroup`도 세션이 비정상 종료되면 집계 dict와 실제 연결이 어긋날 수 있습니다. 헬스체크 → 자동 재연결 → 카탈로그 재동기화까지 닫힌 루프를 제공하는 구현은 수집된 데이터에서 확인되지 않습니다.
- **도구 폭증:** 세 레포 모두 집계나 발견까지만 책임집니다. Python SDK는 필터링 없이 전체를 노출하고, Gemini CLI는 Skills로 지침만 지연 로드합니다. MCP **도구 스키마 자체**의 동적 선택은 이 데이터 범위 밖입니다.
- **스펙 버전 표 불일치:** `SERVER_RESULTS` 버전 표가 실제 서버 구현과 어긋나면 필드가 **조용히** 걸러집니다. 에러가 아니므로 탐지가 어렵습니다.
- **프록시 idle timeout:** 프록시의 idle timeout이 `_SSE_PING_INTERVAL = 15.0`보다 짧으면 장시간 호출 중 연결이 끊깁니다.
- **초기화 타이밍 경합:** PR #8290의 두 번 로드 방식은 늦게 준비되는 서버를 원리적으로 보장하지 못하고, 다수 OS 환경에서 검증되지 않았습니다.

**프로덕션 도입 체크리스트:**

1. **타임아웃을 최소 3단으로 분리했는가?** 발견(짧게, 예: 10초), 연결/핸드셰이크(중간, 예: 60초), 도구 호출(길게, 예: 10분)을 나눕니다. 협상 메서드(`initialize`, `server/discover`)는 취소 금지로 처리합니다.
2. **`list_changed` 갱신이 병합(coalescing)되고, 진행 중 발견 RPC를 abort할 수 있는가?** 알림 폭주 부하 테스트를 CI에 포함합니다.
3. **다중 서버 이름 충돌 규칙이 명시적인가?** 훅 없이 덮어쓰기가 일어나지 않도록 기본값을 네임스페이스화하고, 정책 엔진의 도구명 검증(`validateMcpPolicyToolNames` 류)과 연동합니다.
4. **Transport 보안 기본값을 갖췄는가?**
   - SSE 이벤트 크기 상한 (1MiB)
   - origin 제한, HTTPS→HTTP 리다이렉트 거부
   - 헤더 메서드와 본문 메서드의 일치 검증
   - 익명 호출자의 타 요청 취소 차단
   - 깊은 중첩 JSON 거부 (PR #4170)
   - 인증 오류 traceback 비노출
   - 자식 프로세스 환경변수 정제
5. **OAuth 토큰 저장소와 갱신 경쟁을 다루는가?** 키체인 또는 암호화 파일 저장소를 쓰고, 토큰 갱신 중 스트림을 영구 포기하지 않도록 "인가 확인 후 재시작" 경로를 둡니다.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. modern 시대처럼 요청마다 `_meta`에 clientInfo와 capabilities를 반복 전송하면 낭비 아닌가요? 왜 세션 ID 방식을 버렸을까요?**
- **사고 포인트:** 바이트 비용과 운영 비용을 비교합니다.
  - 세션 ID 방식은 서버가 상태를 들고 있어야 합니다. 그러면 로드밸런서 sticky session, 세션 저장소 공유, 서버 재시작 시 세션 유실 같은 운영 문제가 생깁니다.
  - 요청당 수백 바이트를 더 보내는 대신 서버가 무상태가 되면, 서버리스와 수평 확장이 자연스러워집니다.
- **반드시 언급할 대가:**
  - 신뢰할 수 없는 클라이언트 메타데이터가 매 요청 파서를 통과하므로 파서 DoS 방어(PR #4170)가 필수가 됩니다.
  - 서버→클라이언트 back-channel이 사라져 elicitation과 sampling을 `InputRequiredResult` 라운드로 바꿔야 합니다.
- **설계 디테일:** 버전 분기를 클로저 stamp로 세션 생성 시점에 한 번만 결정해, 핫패스 분기 비용을 없앴다는 점을 덧붙이면 좋습니다.

**Q2. 재연결 한도를 2회로 둔 것은 너무 공격적이지 않나요? 무한 재시도가 더 안전하지 않나요?**
- **사고 포인트:** 무한 재시도는 서버가 장기간 다운되었을 때 리소스 누수, 로그 폭증, 상위 계층의 장애 인지 지연을 부릅니다. 한도를 두는 것은 "실패를 빨리 드러내 상위 수명주기 관리자(예: Gemini 식 상태 머신)에 판단을 넘기는" 계층 분리입니다.
- **트레이드오프:** 불안정 네트워크에서는 짧을 수 있습니다. Python SDK는 이를 보완하려고 서버가 준 `retry` 값을 존중합니다. 또 인증 실패의 경우 POST 성공을 기다렸다가 한 번 더 재시작합니다. 즉 "횟수 한도 + 상황 기반 예외 경로"입니다.
- **개선안:** 횟수 대신 시간 예산 + 지수 백오프를 쓰고, 한도를 넘기면 상태 머신을 `DISCONNECTED`로 전이시킨 뒤 사용자에게 노출합니다.

**Q3. Claude Agent SDK는 왜 직접 작성한 JSON-RPC 라우팅을 버렸나요? 직접 구현하면 의존성 버전에 덜 흔들리지 않나요?**
- **사고 포인트:** 직관과 반대입니다. 직접 구현하면 **프로토콜 의미론(인자 검증, 예외→에러 결과 매핑, `isError`/`mimeType`/`maxResultSizeChars` 필드)** 까지 SDK가 재구현해야 합니다. 그래서 스펙이 바뀔 때마다 조용한 필드 유실이 생깁니다 (PR #1218의 실제 증상).
- **핵심 답변:** 업스트림 transport(`create_client_server_memory_streams` + `server.run`)에 위임하면, 호환 계층이 흡수할 차이는 구성 API 수준으로 줄어듭니다. "의존성에 덜 흔들리는 것"보다 "의미론을 중복 소유하지 않는 것"이 장기적으로 안정적입니다.
- **대가:** 세션 수명을 쿼리 수명에 묶었기 때문에 정상 핸드셰이크 후 죽은 서버는 복구되지 않습니다. 이 한계를 문서에 정직하게 명시한 것도 설계의 일부입니다.

**Q4. 수십 개 MCP 서버를 붙였더니 에이전트 시작이 느리고, 배포 때마다 도구 목록이 흔들립니다. 어디부터 고치겠습니까?**
- **사고 포인트 (우선순위 순):**
  1. 발견 타임아웃을 호출 타임아웃에서 분리해 짧게 둡니다 (Gemini: 10초 vs 10분). 그리고 준비된 서버부터 점진적으로 카탈로그에 노출합니다 (PR #8290의 응답성 우선 철학).
  2. `list_changed`를 `isRefreshing`/`pending` 플래그로 병합해 RPC 증폭을 막고, 재연결 시 진행 중 발견을 abort합니다.
  3. 연결 상태를 명시적 상태 머신으로 관리해 중복 connect 경쟁을 차단합니다.
  4. 마지막으로 도구 수 자체가 문제라면 집계 계층(`ClientSessionGroup`) 위에 필터링, 검색, Skills식 점진적 공개를 얹습니다.
- **트레이드오프:** 점진적 노출은 "첫 질의 시점에 필요한 도구가 아직 없을 수 있음"이라는 정확성 비용이 있습니다. 질의 라우팅 단계에서 미준비 서버를 인지하고 대기하거나 안내하는 정책이 함께 필요합니다.
