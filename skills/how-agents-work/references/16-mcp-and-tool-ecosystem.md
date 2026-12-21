---
chapter: "16"
title: "MCP & Extensible Tool Ecosystem — 실전 설계 플레이북"
repos: ["mcp-python-sdk", "claude-agent-sdk", "gemini-cli", "vercel-ai"]
---

# Chapter 16. MCP & Extensible Tool Ecosystem — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 프로토콜 의미론(dispatch·검증·에러 매핑)은 표준 SDK가 소유하고, 호스트는 **수명주기 정책**(상태 머신·3단 타임아웃·갱신 병합)과 **노출 정책**(허용목록·점진적 공개·서명 승인)만 소유하게 하십시오. LLM이 채우는 인자에는 승인 값을 절대 두지 마십시오.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** spec 버전이 섞인 원격 서버를 LB·서버리스 뒤에서 수평 확장 | **Dual-Era Negotiation**: `ConnectMode='auto'`로 `server/discover`(10s)를 먼저 시도하고 실패 시 `initialize`로 fallback. 버전 분기는 세션 생성 시 stamp 클로저로 1회만 바인딩 | MCP Python SDK. `_make_modern_stamp`가 요청마다 `_meta`를 붙임. `_later_revision_fields`로 계약 밖 신버전 필드(`ttlMs` 등)를 분리 | 핫패스마다 `if version >= ...` 분기, sticky session 의존, 협상 메서드 취소 |
| **If** N개 서버 도구를 하나의 카탈로그로 집계 | **Namespaced Aggregation**: `component_name_hook`으로 `{server}.{tool}` 키 생성 + 역인덱스 + 서버별 `AsyncExitStack` | `ClientSessionGroup.call_tool`이 집계 이름으로 세션을 찾고 **원본 이름**으로 위임 | 훅 없이 flat dict를 써서 동명 `search`가 조용히 덮어써짐 |
| **If** `list_changed`가 폭주하고 시작 지연에 민감한 대화형 호스트 | **State Machine + Coalescing + 3-tier Timeout**: discovery 10s / connect 60s / call 10min. `isRefreshing`·`pending` 플래그 사용 | Gemini CLI `McpClient`. `connect()`는 DISCONNECTED에서만 허용. `activeDiscoveryAbortControllers`로 발견 RPC 일괄 abort | 단일 60s 타임아웃 + 순차 연결, 알림마다 즉시 `tools/list` |
| **If** 도구가 앱 프로세스 내부 객체(DB 풀, 캐시)에 직접 접근 | **In-process Bridge**: 공식 `create_client_server_memory_streams()` + `server.run()`에 위임. 세션 수명 = 쿼리 수명 | Claude Agent SDK `SdkMcpBridge` (PR #1218) | 직접 짠 JSON-RPC method switch. `isError`/`mimeType`이 조용히 유실됨 |
| **If** 스킬이 수십~수백 개이고 보안 경계도 필요 | **Allowlist ⊃ Progressive Disclosure**: 허용목록으로 상한을 정하고(권한+프롬프트 **동일 원천**), 그 안에서 메타데이터만 노출 → `activate_skill` | Claude SDK `Skill(name)` → `--allowedTools` + initialize `skills`. Gemini `<available_skills>` | 전부 상시 주입, `skills="my-skill"` 문자열 전달(문자 단위 순회 → 필터 미설치 = 전부 허용) |
| **If** 위험 도구에 사람 승인이 필요하거나 서버가 실행 중 되물어야 함 | **클라이언트 게이트**: HMAC 서명 승인 + 재시도 경계 큐 폐기. **서버 측**: `Annotated[T, Resolve(fn)]` → `Elicit[T]`로 schema에서 제외 | Vercel `resolveToolApproval` 4분기. MCP SDK 리졸버 DI (PR #2969, #2986) | `confirmed: bool` 인자를 LLM이 채움, 거부 호출에도 서명, 시크릿 미설정 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **MCP Python SDK (Transport)**
  - 상수: `DEFAULT_RECONNECTION_DELAY_MS = 1000`, `MAX_RECONNECTION_ATTEMPTS = 2`, `DEFAULT_MAX_SSE_EVENT_SIZE = 1MiB`, `_SSE_PING_INTERVAL = 15.0`, `_TERMINATION_GRACE_SECONDS = 5`.
  - 동작: `Last-Event-ID`로 스트림을 재개합니다. HTTPS→HTTP 리다이렉트는 거부합니다. 인증 실패로 한도에 도달하면 `_post_succeeded.wait()` 이후 1회 재시작합니다.
  - PR #4170: `json.loads` 대신 `pydantic_core.from_json()`을 써서 깊은 중첩을 Rust 단계에서 거부합니다. 교훈은 "요청당 메타데이터 = 요청당 공격면"입니다.
  - [코드 링크](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/streamable_http.py#L62-L93)
- **MCP Python SDK (Aggregation)**
  - 기본 타임아웃: Streamable HTTP `timeout=30.0`, `sse_read_timeout=300.0`, `terminate_on_close=True`. 레거시 SSE `timeout=5.0`.
  - 교훈: 이름 훅이 없으면 동명 도구가 덮어써집니다. 필터링이나 검색은 상위 호스트가 책임져야 합니다.
  - [코드 링크](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session_group.py#L228-L257)
- **MCP Python SDK (Elicitation)**
  - 상수: `_INPUT_REQUIRED_VERSION = '2026-07-28'`, `_STATE_VERSION = 3`.
  - 등록 시점 검증: union 안에 숨은 `Resolve`, 리졸버 하나가 여러 질문을 반환하는 경우, `Resolve`와 수동 `InputRequiredResult`를 혼용하는 경우를 모두 거부합니다.
  - 기본 콜백은 `INVALID_REQUEST`로 거부합니다(opt-in).
  - 교훈: 2026 transport에서는 라운드마다 리졸버가 재실행되므로 **idempotent 필수**입니다. `request_state` 봉인은 구현자 몫입니다.
  - [코드 링크](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L220-L304)
- **Claude Agent SDK**
  - 상수: `_SKILLS_ALL = 'all'`, `initialize_timeout = 60.0`.
  - 금지 문자: `[(),\x00-\x1f\x7f-\x9f\ufeff]` 및 짝 없는 서로게이트. 매칭 불가능한 죽은 규칙은 silent no-op 대신 **fail-loud**로 처리합니다.
  - `_convert_hook_output_for_cli`가 `continue_`/`async_`를 `continue`/`async`로 바꿉니다. PR #226은 TS 패리티 필드를 보강했습니다.
  - PR #1218: 프로토콜을 직접 소유하지 않습니다. 정상 핸드셰이크 이후 죽은 서버는 쿼리 동안 복구되지 않으며, 이를 문서에 명시했습니다.
  - [코드 링크](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L293-L320)
- **Gemini CLI**
  - 상수: `MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC = 10*1000`, `MCP_DEFAULT_CONNECT_TIMEOUT_MSEC = 60*1000`, `MCP_DEFAULT_TIMEOUT_MSEC = 10*60*1000`.
  - `pendingToolRefresh` 병합으로 N개 알림이 와도 재발견은 최대 2회입니다. `progressTokenToCallId`로 진행 알림을 라우팅합니다.
  - PR #8290: 초기화 전후로 두 번 로드합니다. 응답성을 우선했지만 늦게 준비되는 서버는 보장하지 못합니다.
  - [코드 링크](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L165-L217)
- **Vercel AI SDK**
  - 승인 4분기: `not-applicable`은 approvalId를 소비하지 않습니다. `user-approval`은 서명된 request를 방출합니다. `denied`는 **서명하지 않습니다**. `approved`는 큐에 넣습니다.
  - 실행: `model-call-end`에서 `splice(0)`로 큐를 소비하고, 재시도 경계에서 `length = 0`으로 비웁니다. `toolCallConcurrency` 기본값은 무제한입니다.
  - PR #11110: OpenAI 내장 MCP의 `mcp_approval_request`를 같은 승인 프로토콜로 흡수했습니다.
  - [코드 링크](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L127-L230)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

Gemini의 상태 머신·병합 갱신·3단 타임아웃, Python SDK의 네임스페이스 집계, Vercel의 서명 승인·재시도 경계 큐를 하나로 결합한 패턴입니다.

```python
import asyncio, hmac, hashlib, json
from enum import Enum

DISCOVERY_T, CONNECT_T, CALL_T = 10.0, 60.0, 600.0  # Gemini 3-tier: 발견 ≪ 연결 ≪ 호출

class Status(Enum): DISCONNECTED = 0; CONNECTING = 1; CONNECTED = 2; BLOCKED = 3

class McpHost:
    def __init__(self, secret: bytes):
        self.secret = secret                         # 미설정 시 승인 재생 공격에 노출됨
        self.status: dict[str, Status] = {}
        self.tools: dict[str, tuple[str, str]] = {}  # exposed_name -> (server, original_name)
        self._refreshing: set[str] = set(); self._pending: set[str] = set()

    async def connect(self, name: str, session) -> None:
        if self.status.get(name, Status.DISCONNECTED) is not Status.DISCONNECTED:
            raise RuntimeError(f"{name}: connect() only from DISCONNECTED")  # 중복 connect 경쟁 차단
        self.status[name] = Status.CONNECTING
        try:
            await asyncio.wait_for(session.initialize(), CONNECT_T)  # 협상 메서드는 중간 취소 금지 대상
            self.status[name] = Status.CONNECTED
            await self.refresh(name, session)
        except Exception:
            self.status[name] = Status.DISCONNECTED  # 부분 가용성: 이 서버만 빠짐
            raise

    async def refresh(self, name: str, session) -> None:  # tools/list_changed 핸들러
        if name in self._refreshing:
            self._pending.add(name); return              # 알림 N개 → 재발견 최대 2회
        self._refreshing.add(name)
        try:
            while True:
                self._pending.discard(name)
                try:
                    listed = await asyncio.wait_for(session.list_tools(), DISCOVERY_T)
                except asyncio.TimeoutError:
                    break                                # 느린 서버가 시작 전체를 막지 않음
                self.tools = {k: v for k, v in self.tools.items() if v[0] != name}  # stale 제거
                for t in listed.tools:
                    self.tools[f"{name}__{t.name}"] = (name, t.name)  # namespace → 덮어쓰기 0
                if name not in self._pending: break      # trailing refresh로 최신성 보장
        finally:
            self._refreshing.discard(name)

    def _sign(self, c: dict) -> str:
        msg = json.dumps([c["id"], c["tool"], c["args"]], sort_keys=True).encode()
        return hmac.new(self.secret, msg, hashlib.sha256).hexdigest()

    def verify(self, c: dict, sig: str) -> bool:         # 클라이언트 이력에 끼운 위조 승인 차단
        return hmac.compare_digest(sig, self._sign(c))

    async def run_stream(self, chunks, sessions, policy, emit) -> None:
        queue: list[dict] = []
        async for ch in chunks:
            await emit(ch)                               # 텍스트 스트림은 도구 실행에 막히지 않음
            if ch["type"] == "retry-boundary":
                queue.clear()                            # 이전 시도의 호출 폐기 → 이중 실행 방지
            elif ch["type"] == "tool-call":
                d = policy(ch["tool"])                   # Pre-Tool Hook
                if d == "user-approval":
                    await emit({"type": "approval-request", **ch, "sig": self._sign(ch)})
                elif d == "denied":
                    await emit({"type": "denied", "id": ch["id"]})  # 거부엔 서명 금지(replay 방지)
                else:
                    queue.append(ch)                     # approved / not-applicable
            elif ch["type"] == "model-call-end" and ch.get("finish") == "tool-calls":
                todo, queue[:] = queue[:], []            # splice(0): 다른 finish가 재실행 못 함
                for c in todo:                           # 쓰기 도구는 순차(동시성 1)
                    if c["tool"] not in self.tools: continue  # 미등록/provider-executed는 무시
                    srv, orig = self.tools[c["tool"]]
                    res = await asyncio.wait_for(sessions[srv].call_tool(orig, c["args"]), CALL_T)
                    await emit({"type": "tool-result", "id": c["id"], "result": res})
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **타임아웃 3단 분리**: discovery(10s), connect(60s), call(10min)을 나눴는가? `initialize`·`server/discover`는 취소 금지로 처리하는가? 재연결은 횟수 한도(2회)를 둔 뒤 상태 머신 `DISCONNECTED`로 전이하고, 인증 실패 시 "인가 확인 후 1회 재시작" 경로가 있는가?
- [ ] **갱신 병합과 이름 충돌**: `list_changed` 폭주 부하 테스트(Refresh RPC 증폭률 ≤ 0.3)가 CI에 있는가? 진행 중 발견 RPC를 abort할 수 있는가? 동명 도구는 기본적으로 네임스페이스화하고 정책 엔진의 도구명 검증(`validateMcpPolicyToolNames` 류)과 연동했는가?
- [ ] **Transport 보안 기본값**: SSE 이벤트 1MiB 상한, origin 제한, HTTPS→HTTP 리다이렉트 거부를 갖췄는가? 헤더 `Mcp-Method`와 본문 메서드의 일치를 검증하는가? 익명 호출자가 다른 요청을 취소하지 못하게 막았는가? 깊은 중첩 JSON을 거부하는가(PR #4170)? 인증 오류 traceback을 비노출하고 자식 프로세스 환경변수를 정제(`sanitizeEnvironment`)하는가?
- [ ] **스킬 노출 fail-loud**: 허용목록이 `--allowedTools` 권한과 프롬프트 로딩 필터 **양쪽에 같은 원천**으로 적용되는가? 문자열이나 잘못된 문자는 시작 시점에 `TypeError`로 실패하는가? 질의→기대 스킬 평가셋으로 스킬 미스율 회귀 테스트를 돌리는가?
- [ ] **승인·Elicitation 무결성**: 승인 값이 LLM 인자 schema에서 빠져 있는가(`Resolve`/`skip_names`)? 승인은 HMAC으로 서명하고 거부에는 서명하지 않는가? `request_state`를 서버 키로 봉인하는가? 리졸버는 idempotent이고 라운드 상한이 있는가? sampling/elicitation 콜백은 opt-in인가? 스트림 재시도 경계에서 큐를 폐기하고 쓰기 도구 동시성을 1로 제한하는가?
