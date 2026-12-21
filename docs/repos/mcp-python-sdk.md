---
repo_id: "mcp-python-sdk"
title: "MCP Python SDK"
github: "modelcontextprotocol/python-sdk"
commit_sha: "8472c8a24364fe3015cae5948de5f58904edd708"
chapters: ["16", "09", "04"]
---

# MCP Python SDK 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [modelcontextprotocol/python-sdk](https://github.com/modelcontextprotocol/python-sdk)
- **분석 기준 커밋:** [`8472c8a24364`](https://github.com/modelcontextprotocol/python-sdk/tree/8472c8a24364fe3015cae5948de5f58904edd708)

## 핵심 아키텍처 요약
MCP Python SDK는 고수준 `Client`가 저수준 `ClientSession`을 감싸고, URL·`StdioServerParameters`·임의 `Transport`·in-process `Server` 중 무엇이 주어졌는지에 따라 Dispatcher를 고르는 구조입니다. 프로토콜 버전은 두 시대로 나뉩니다. 2026-07-28 이전(handshake) 버전은 `initialize`와 `Mcp-Session-Id`로 세션을 유지합니다. 2026-07-28(modern)부터는 모든 요청 `_meta`에 버전·clientInfo·capabilities를 찍어 보내는 무상태 단일 POST 방식입니다. 서버 측 `MCPServer`는 데코레이터로 Python 함수를 tool/resource/prompt로 등록합니다. `Resolve`/`Elicit`/`Sample` 리졸버 DI를 쓰면 사람 입력이나 LLM 샘플링이 필요한 지점을 선언적으로 표현할 수 있고, 협상된 버전에 따라 `InputRequiredResult` 재시도 라운드 또는 호출 중 server-to-client 요청으로 자동 변환됩니다. 다중 서버 환경에서는 `ClientSessionGroup`이 여러 세션의 도구를 하나로 모으고, 이름 충돌은 훅으로 해결합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `ClientSession` | JSON-RPC 요청/응답을 처리하는 저수준 클라이언트 세션. 버전별 stamp(handshake/modern) 적용, sampling·elicitation·roots 콜백 라우팅, tool 결과 검증을 담당 | [session.py](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py) |
| `Client` | Transport 관리, 연결 모드(legacy/auto/modern) 협상, 확장(Extension) 병합, 응답 캐시를 묶은 고수준 클라이언트 | [client.py](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/client.py) |
| `ClientSessionGroup` | 여러 MCP 서버 세션을 동시에 관리하고 tools/resources/prompts를 하나의 네임스페이스로 집계 | [session_group.py](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py) |
| `ServerSession` | 요청 단위 프록시. request-scoped 채널과 connection standalone 채널을 구분해 elicit, sampling, 로그, 알림을 클라이언트로 보냄 | [session.py](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/session.py) |
| `MCPServer` | Python 함수를 tool/resource/prompt로 등록하는 고수준 서버. OAuth, transport security, Streamable HTTP 앱 생성을 포함 | [server.py](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/server.py) |
| `resolve (Resolve/Elicit/Sample/ListRoots)` | LLM 인자가 아닌 서버 측 리졸버 DAG로 tool 파라미터를 채우는 의존성 주입. 사람 입력과 LLM 샘플링을 선언적으로 요청 | [resolve.py](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py) |
| `StreamableHTTPTransport` | 클라이언트 측 Streamable HTTP. POST/SSE 처리, GET 스트림 재연결, Last-Event-ID 기반 재개, modern 취소(POST 중단)를 담당 | [streamable_http.py](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/streamable_http.py) |
| `_streamable_http_modern` | 2026-07-28용 서버 측 단일 교환 HTTP 처리. handshake와 세션 ID 없이 요청 하나에 응답 하나를 돌려줌 | [_streamable_http_modern.py](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py) |

## 추출된 핵심 메커니즘

### [Ch.16] handshake 세션과 per-request `_meta` stamp를 병행하는 이중 시대 프로토콜 협상
클라이언트는 협상된 버전에 따라 서로 다른 stamp 함수를 요청마다 적용합니다. handshake 버전은 `MCP-Protocol-Version` 헤더만 붙입니다. modern 버전은 `_meta`에 protocolVersion, clientInfo, capabilities를 매번 넣고 `Mcp-Method` 헤더도 함께 보냅니다. 응답 모델은 버전과 무관하게 모든 revision의 필드를 담고 있으므로, 협상 버전보다 나중 revision에만 있는 키는 `_later_revision_fields`로 계산해 계약 밖 필드로 분리합니다.

**동작 흐름:**
- `Client(mode=...)` 지정 → `ConnectMode`가 'legacy'(initialize), 'auto'(discover 시도 후 initialize로 fallback), modern 버전 문자열(즉시 채택) 중 하나로 결정
- `_connect_inproc`: legacy면 `InMemoryTransport`와 `JSONRPCDispatcher`, 그 외에는 `create_direct_dispatcher_pair`로 스트림과 handshake 없이 연결
- handshake 버전 → `_make_handshake_stamp`가 헤더에 `MCP_PROTOCOL_VERSION_HEADER`만 추가
- modern 버전 → `_make_modern_stamp`가 `_meta`에 `PROTOCOL_VERSION_META_KEY`, `CLIENT_INFO_META_KEY`, `CLIENT_CAPABILITIES_META_KEY`를 넣고 `LOG_LEVEL_META_KEY`는 setdefault로 설정
- `initialize`와 `server/discover` 요청에는 `cancel_on_abandon=False`를 설정해 취소를 금지
- 응답 수신 → `_later_revision_fields(method, version)`로 더 새로운 revision 전용 키를 식별하고, `_clamp_inbound_ttl`로 음수 `ttlMs`를 0으로 보정

**핵심 파라미터/상수:** `DISCOVER_TIMEOUT_SECONDS = 10.0`, `_NOTIFICATION_QUEUE_SIZE = 256`, `DEFAULT_CLIENT_INFO = Implementation(name='mcp', version='0.1.0')`, `ConnectMode = Literal['legacy','auto'] | str`

**실제 구현 코드:**
- [session.py (L99-L117)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L99-L117) — `_later_revision_fields`: 협상 버전 이후 revision에만 선언된 결과 키 집합을 계산
- [session.py (L131-L192)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L131-L192) — `_preconnect_stamp / _make_handshake_stamp / _make_modern_stamp`: 버전 시대별 요청 stamp와 협상 메서드의 취소 금지 처리
- [client.py (L89-L92)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/client.py#L89-L92) — `ConnectMode`: legacy, auto, modern 연결 모드 정의
- [client.py (L151-L168)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/client.py#L151-L168) — `_connect_inproc`: in-process 서버에 대해 legacy는 스트림 루프, modern은 DirectDispatcher로 연결

- 📌 **개발자 직접 근거:** session.py L0101-0106 docstring: 버전 독립 결과 타입은 모든 revision 필드를 담기 때문에, 구버전 세션에서 2026-07-28의 `ttlMs`/`cacheScope` 같은 키가 협상된 계약 밖인데도 파싱되어 나중 revision의 제약을 발동시킬 수 있다고 설명 / session.py L0173-0187 주석: 2026 logging은 요청 단위 opt-in이며, streamable-HTTP에서는 `notifications/cancelled` 대신 해당 POST 중단이 취소 신호이고, spec이 협상 메서드의 취소를 금지한다고 명시 / client.py L0152-0154 docstring: 'legacy mode drives the stream loop ... any other mode drives the modern per-request path through a DirectDispatcher peer pair (no streams, no JSON-RPC framing, no initialize handshake)'
- 🧠 **AI 코드 추론:** stamp를 클로저로 만들어 세션 생성 시 한 번만 바인딩하므로, 요청 경로에서는 버전 분기 없이 동일 인터페이스로 호출됨 / `@cache`로 revision 필드 차이를 메모이즈해, 버전 비교 비용이 요청 수가 아니라 (method, version) 조합 수에 비례하도록 함

### [Ch.09] Resolve/Elicit 리졸버 DI로 사람 입력과 LLM 샘플링을 선언적으로 요청하고 라운드 단위로 재개
tool 파라미터를 `Annotated[T, Resolve(fn)]`로 선언하면 LLM 인자 대신 서버 측 리졸버가 값을 채웁니다. 리졸버는 `Elicit[T]`(사용자 질문), `Sample`(클라이언트 LLM 호출), `ListRoots` 중 하나의 마커를 반환할 수 있습니다. 2026-07-28 이상에서는 이 요청들이 `InputRequiredResult`로 묶여 반환되고, 클라이언트가 `input_responses`/`request_state`를 담아 재시도하면 이어서 실행됩니다. 이전 버전에서는 호출 중에 server-to-client 요청을 직접 보냅니다.

**동작 흐름:**
- `find_resolved_parameters`: 등록 시점에 `Annotated` 최상위의 `Resolve`를 찾고, union 안에 숨은 `Resolve`는 `InvalidSignature`로 거부
- `_check_elicit_return`: 리졸버 하나가 Elicit/Sample/ListRoots 중 2개 이상을 반환하도록 선언하면 거부('a resolver asks one question')
- `returns_input_required`: `Resolve` 파라미터와 수동 `InputRequiredResult` 흐름을 함께 쓰면 거부(같은 state 채널 충돌 방지)
- 실행 시 버전이 `_INPUT_REQUIRED_VERSION` 이상이면 질문을 `InputRequiredResult`로 묶어 반환 → 클라이언트가 재시도 → 답한 결과만 `request_state`에 기록해 같은 질문을 다시 묻지 않음
- 소비자 annotation이 `T`이면 decline/cancel 시 호출을 중단하고, `ElicitationResult[T]`이면 accept/decline/cancel 분기를 소비자에게 맡김

**핵심 파라미터/상수:** `_INPUT_REQUIRED_VERSION = '2026-07-28'`, `_STATE_VERSION = 3`, `_ELICITATION_RESULT_MEMBERS = (AcceptedElicitation, DeclinedElicitation, CancelledElicitation)`, `DEFAULT_INPUT_REQUIRED_MAX_ROUNDS (client.py import)`

**실제 구현 코드:**
- [resolve.py (L1-L26)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L1-L26) — `module docstring`: 리졸버 DAG, 마커, 버전별 transport 전략 설명
- [resolve.py (L93-L165)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L93-L165) — `_INPUT_REQUIRED_VERSION / Resolve / Elicit / Sample / ListRoots`: 요청 마커 정의와 상태 버전 상수
- [resolve.py (L220-L304)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L220-L304) — `find_resolved_parameters / returns_input_required / _check_elicit_return`: 등록 시점 시그니처 검증 규칙
- [session.py (L275-L320)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/session.py#L275-L320) — `ServerSession.create_message`: sampling 요청 전 `validate_sampling_tools`로 capability를 확인하고 tool_use/result 메시지 구조를 검증
- [session.py (L251-L277)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L251-L277) — `_default_sampling_callback / _default_elicitation_callback`: 콜백 미등록 시 기본값은 INVALID_REQUEST로 거부(opt-in)

- 📌 **개발자 직접 근거:** resolve.py L0013-0016: 'Only asked outcomes ride request_state, so each question is asked once ... a resolver's own computation always wins over anything the client echoes back in request_state.' / resolve.py L0250-0253: Resolve와 수동 InputRequiredResult를 섞으면 'the two flows would overwrite each other's state and the call could never converge' / PR #2969: 리졸버는 skip_names로 JSON input schema에서 제외되어 Context처럼 인자 검증을 우회한다고 설명
- 🧠 **AI 코드 추론:** 클라이언트가 되돌려 보낸 state보다 리졸버의 재계산 결과를 우선하는 설계는, 신뢰할 수 없는 클라이언트 echo로 인한 상태 위조를 줄이기 위한 방어로 보임 / sampling과 elicitation 기본 콜백을 거부로 둔 것은 사람 승인이나 LLM 비용이 발생하는 기능을 명시적 opt-in으로만 열기 위한 것

### [Ch.16] ClientSessionGroup으로 다중 서버 도구를 집계하고 이름 충돌을 훅으로 해결
여러 MCP 서버 세션을 서버별 `AsyncExitStack`으로 독립 관리하면서 tools, resources, prompts를 단일 dict로 집계합니다. `component_name_hook(name, server_info)`으로 서버 접두어 같은 네임스페이스를 붙여 이름 충돌을 피할 수 있습니다. `_tool_to_session` 역인덱스로 집계된 이름에서 원래 세션과 원래 도구 이름을 찾아 호출합니다.

**동작 흐름:**
- `ClientSessionGroup(component_name_hook=...)` 생성
- `connect_to_server` / `connect_with_session` → 서버 컴포넌트를 집계하고 `_ComponentNames`에 서버별 이름을 역인덱스로 저장
- `call_tool(name)` → `_tool_to_session[name]`으로 세션을 찾고, `self.tools[name].name`(원본 이름)으로 `session.call_tool` 위임
- `disconnect_from_server` → 해당 세션의 prompts, resources, tools, `_tool_to_session` 항목을 제거한 뒤 세션 전용 exit stack을 닫음

**핵심 파라미터/상수:** `StreamableHttpParameters.timeout = 30.0`, `sse_read_timeout = 300.0`, `SseServerParameters.timeout = 5.0`, `terminate_on_close = True`

**실제 구현 코드:**
- [session_group.py (L92-L155)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L92-L155) — `ClientSessionGroup.__init__ / _ComponentNameHook`: 집계 dict, 역인덱스, 이름 충돌 훅 정의
- [session_group.py (L228-L257)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L228-L257) — `call_tool`: 집계 이름에서 원본 세션과 도구 이름으로 라우팅하고 input_required 옵션을 전달
- [session_group.py (L259-L292)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L259-L292) — `disconnect_from_server`: 세션별 컴포넌트 정리와 exit stack 종료

- 📌 **개발자 직접 근거:** session_group.py L0006: 'This abstraction can handle naming collisions using a custom user-provided hook.' / session_group.py L0129-0131 주석: 서버 간 이름 충돌을 완화하기 위한 (component_name, server_info) 훅
- 🧠 **AI 코드 추론:** 세션마다 별도 exit stack을 두어 서버 하나를 떼어낼 때 다른 세션에 영향을 주지 않도록 수명주기를 격리함 / 도구 필터링이나 검색 없이 단순 집계만 하므로, 도구 폭증 대응은 상위 호스트 계층의 책임으로 남겨둔 설계로 보임

### [Ch.16] Streamable HTTP: SSE 재개, 제한된 재연결, modern 단일 교환 서버
클라이언트 transport는 SSE 이벤트 id를 `Last-Event-ID`로 기억하고 서버가 준 `retry` 값을 존중하며, 재연결은 최대 2회로 제한합니다. 인증 실패로 보이는 오류(`PerRequestError`)가 나면 POST 성공으로 인가가 확인될 때까지 기다렸다가 한 번 재시작합니다. 서버 측 modern 경로는 요청 하나에 응답 하나를 돌려주며, 서버가 클라이언트로 요청을 보내는 back-channel이 구조적으로 막혀 있습니다. 응답 커밋은 handler가 알림을 보내거나 15초가 지날 때까지 미뤄 HTTP 상태 코드 규칙을 지킵니다.

**동작 흐름:**
- `handle_get_stream`: `MAX_RECONNECTION_ATTEMPTS`까지 반복 → `sse_within_origin`으로 연결 → 405면 GET 스트림을 지원하지 않는 것으로 보고 종료, 리다이렉트면 재시도하지 않음
- 이벤트마다 `last_event_id`와 `retry_interval_ms`를 갱신 → `_handle_sse_event`가 빈 data의 priming 이벤트는 resumption 토큰으로만 처리
- `PerRequestError`로 시도 한도에 도달하면 `_post_succeeded.wait()` 후 1회 재시작
- 서버 측 `_SingleExchangeDispatchContext.send_raw_request` → `NoBackChannelError`. 알림은 SSE sink로만 전송
- id 없는 POST → `_acknowledge_notification`이 202로 응답. `Mcp-Method` 헤더와 실제 메서드가 다르면 dispatch하지 않음

**핵심 파라미터/상수:** `DEFAULT_RECONNECTION_DELAY_MS = 1000`, `MAX_RECONNECTION_ATTEMPTS = 2`, `DEFAULT_MAX_SSE_EVENT_SIZE = 1024 * 1024`, `_TERMINATION_GRACE_SECONDS = 5`, `_SSE_PING_INTERVAL = 15.0`

**실제 구현 코드:**
- [streamable_http.py (L62-L93)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/streamable_http.py#L62-L93) — `reconnection constants / _unfollowed_redirect`: 재연결 상수와 HTTPS 다운그레이드 리다이렉트 거부
- [streamable_http.py (L192-L304)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/streamable_http.py#L192-L304) — `_handle_sse_event / handle_get_stream`: priming 이벤트 처리, Last-Event-ID 추적, 제한된 재연결과 인증 대기 후 재시작
- [_streamable_http_modern.py (L1-L20)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L1-L20) — `module docstring`: 2026-07-28 단일 교환 HTTP 설계와 SSE 커밋 지연 전략
- [_streamable_http_modern.py (L89-L127)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L89-L127) — `_SingleExchangeDispatchContext`: back-channel이 구조적으로 닫힌 dispatch 컨텍스트
- [_streamable_http_modern.py (L238-L287)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L238-L287) — `_acknowledge_notification`: 클라이언트 알림을 202로 수락하되, 다른 호출자의 요청 id로 취소하는 경로를 차단

- 📌 **개발자 직접 근거:** _streamable_http_modern.py L0253-0255: 클라이언트가 정한 request id로 `notifications/cancelled`를 처리하면 'would let one anonymous caller cancel another's work' / _streamable_http_modern.py L0278 주석: 'A gateway may have allowed this POST because of the method in the header.' / streamable_http.py L0287 주석: 'A traceback could contain tokens.' / PR #4170: json.loads 대신 from_json을 써서 과도한 중첩을 모델 검증 전에 거부
- 🧠 **AI 코드 추론:** back-channel을 타입 수준이 아니라 런타임 예외(`NoBackChannelError`)로 닫아, 같은 handler 코드가 두 시대 transport에서 그대로 동작하면서 기능만 제한되도록 함 / 인증 실패 뒤 POST 성공을 기다리는 설계는 토큰 갱신 경쟁 상황에서 GET 스트림이 영구 포기되는 것을 막기 위한 것으로 보임

### [Ch.04] 광고된 inputSchema로 인자를 검증하고 outputSchema를 버전별로 정규화
modern HTTP 서버는 tool 호출 인자를 검증할 때 서버 자신의 `tools/list` handler를 다시 실행해, 이 호출자에게 실제로 광고된 inputSchema를 사용합니다. 출력 쪽에서는 2026-07-28 이전 연결에 객체가 아닌 outputSchema를 보내야 할 때 `{result: ...}` 객체로 감쌉니다. 클라이언트는 outputSchema 변경을 JSON 정규 직렬화로 비교해, 오래된 validator가 남지 않도록 합니다.

**동작 흐름:**
- `_tool_input_schema` → `_meta`를 구성하고 `serve_one`으로 tools/list 실행(페이지는 최대 `_MCP_PARAM_LIST_PAGE_CAP`) → 해당 도구가 광고되지 않았으면 None을 반환하고 검증 생략
- `_is_handler_error`: 봉투(envelope)가 정상인데 handler가 INVALID_PARAMS 등을 반환하면 400 대신 200으로 응답
- 서버 출력: `_needs_result_wrapper` 판정 → `_wrap_output_schema`가 `$schema`, `$id`, `$defs`는 루트에 남기고 나머지를 `properties.result`로 감쌈
- 클라이언트: `_same_schema`로 `json.dumps(sort_keys=True)` 비교 → 다르면 validator 재컴파일. jsonschema는 실제 검증할 때만 lazy import
- HEADER_MISMATCH 발생 시 `_RELIST_PAGE_CAP`까지만 tools/list를 다시 순회

**핵심 파라미터/상수:** `_MCP_PARAM_LIST_PAGE_CAP = 100`, `_RELIST_PAGE_CAP = 100`, `_MAX_COMPLETION_VALUES = 100`

**실제 구현 코드:**
- [_streamable_http_modern.py (L177-L192)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L177-L192) — `_is_handler_error`: 봉투 오류와 handler 오류를 구분해 HTTP 상태 결정
- [_streamable_http_modern.py (L290-L320)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/_streamable_http_modern.py#L290-L320) — `_MCP_PARAM_LIST_PAGE_CAP / _tool_input_schema`: 호출자에게 광고된 tools/list에서 inputSchema를 찾음
- [server.py (L159-L186)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/server.py#L159-L186) — `_needs_result_wrapper / _wrap_output_schema / _truncate_completion`: 구버전용 outputSchema 래핑과 completion 값 개수 제한
- [session.py (L120-L128)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L120-L128) — `_same_schema`: outputSchema 변경 여부를 JSON 정규 직렬화로 판정
- [client.py (L94-L95)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/client.py#L94-L95) — `_RELIST_PAGE_CAP`: HEADER_MISMATCH 이후 tools/list 재순회 페이지 상한

- 📌 **개발자 직접 근거:** _streamable_http_modern.py L0306-0308: 'a visibility-scoped catalog yields exactly what this caller was advertised. Returns None (caller skips validation) when the listing fails...' / _streamable_http_modern.py L0293: 'a buggy paginator degrades to a logged skip, not a hang.' / server.py L0162: 'Before 2026-07-28 structured output has to be an object, and a RootModel can be any JSON value.' / session.py L0123-0126: Python == 비교는 JSON equality가 아니며, 판정이 'changed' 쪽으로 틀려도 'only costs a recompile, never a stale validator'
- 🧠 **AI 코드 추론:** 오류 판정을 항상 '안전한 쪽'(재컴파일, 검증 생략 후 handler 검증)으로 기울여, 가용성과 정확성 사이에서 hang이나 stale 상태를 피하는 쪽을 우선함 / jsonschema lazy import(session.py L0068-0069 주석)는 검증을 쓰지 않는 다수 클라이언트의 시작 비용을 줄이기 위한 선택
