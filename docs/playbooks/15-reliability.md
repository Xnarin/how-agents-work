---
chapter: "15"
title: "Reliability — 실전 설계 플레이북"
repos: ["openai/codex", "langchain-ai/langgraph", "OpenHands/OpenHands", "openai/openai-agents-python"]
---

# Chapter 15. Reliability — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 신뢰성은 세 축으로 나뉩니다.
> - 샌드박스(Sandbox): *할 수 있는 것*을 막습니다.
> - 가드레일(Guardrail): *하려는 것*을 검사합니다.
> - 멱등성(Idempotency)·재시도 범위: *몇 번 하는지*를 통제합니다.
>
> 세 축은 서로를 대체하지 못합니다. 결정적 권한 경계를 바닥에 깔고, 그 위에 확률적 판정과 부작용 통제를 쌓으십시오. 목표는 "재실행을 막는 것"이 아니라 **"재실행해도 안전한 것과 안전하지 않은 것을 구분하는 것"**입니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 도구 서버(서드파티 MCP·레거시 API)의 멱등성을 통제할 수 없다 | **Read-only Retry Only**<br>- 쓰기 실패는 `unknown_outcome`으로 모델·사용자에게 보고<br>- 확인 조회(reconciliation) 후 판단 | **Codex PR #25147**<br>- `initialize`(transport 재생성)와 `tools/list`만 재시도<br>- `tools/call`은 *"would risk replaying side-effecting tool calls"*로 기각 | 모든 도구에 지수 백오프 3회 재시도<br>(백오프는 부하 대책일 뿐, 의미론적 안전성을 보장하지 않음) |
| **If** 단일 사용(one-time) 자원을 여러 프로세스가 공유한다<br>(refresh token, 결제 승인 코드, 예약 슬롯) | **Single-flight + Distributed Lock + Re-read under Lock + CAS Write** | **OpenHands**<br>- `refreshing` Map → `withGrantLock` → `readGrant()` 재확인<br>- `updateGrant(..., {replacing})`로 CAS 저장 | 잠금만 걸고 잠금 전에 읽은 값으로 진행<br>→ 이미 소비된 토큰을 재사용해 세션 전체가 revoke됨 |
| **If** 비싼 읽기·LLM 노드가 재개·재시도 때마다 다시 실행된다 | **Node Result Cache**<br>- 성공 결과만 캐시<br>- `key_func`로 타임스탬프 등 비결정 필드 제거 | **LangGraph PR #4486**<br>- `CachePolicy(ttl)`<br>- `_cacheable()`이 `INTERRUPT`/`ERROR` writes를 제외 | 쓰기 노드에 캐시를 걸고 멱등성 장치로 착각<br>(호출 후 `cache.set()` 전에 크래시하면 재실행됨) |
| **If** 에이전트가 셸·파일 쓰기를 하고 호스트에 비밀키가 있다 | **Permission Profile Sandbox**<br>- 기본 read-only<br>- grant는 *권한만* 상향, 경로·백엔드는 환경이 소유<br>- 모든 FS 접근은 단일 `fs_accessor` 경유 | **Codex** `TurnEnvironment::sandbox_context`<br>- `SandboxOverride::NoOverride`<br>- `BUILT_IN_READ_ONLY_PROFILE` | `cwd`를 레포 루트로 지정하고 격리됐다고 가정<br>(SDK docstring: *"does not confine the run to cwd"*) |
| **If** 외부 텍스트(이슈·웹·고객 메시지)를 읽고 행동한다<br>(간접 프롬프트 인젝션 노출) | **샌드박스 위에 Tool/Output Guardrail**<br>- 차단된 출력을 히스토리·로그·영속화 경로에서 sanitize | **Agents SDK**<br>- tripwire<br>- `OutputGuardrailBlockedMessageFormatter`는 **동기 함수**로 강제 | 가드레일만 단독 사용<br>(LLM 판정이 한 번 우회되면 호스트가 노출됨) |
| **If** HITL 승인 대기가 길다(분 단위)<br>(TOCTOU 위험) | **Pre-approval Check + 실행 직전 재검사**<br>- 승인 시점의 인자·대상 해시와 비교 | **Agents SDK**<br>- `pre_approval_tool_input_guardrails=True` (기본값 `False`)<br>- *"run again immediately before tool execution after approval"* | 승인 1회로 실행 확정<br>(승인 이후 대상이 바뀌거나 이미 롤백된 상태여도 그대로 실행) |

**보조 규칙**
- **콜드 스타트·재전송:** OpenHands `HeldMessage` 큐에 **서버 측 idempotency key**를 함께 적용합니다. 클라이언트 큐는 메모리에 있으므로 탭을 닫으면 유실됩니다.
- **이중 키 원장 (LLM `tool_call_id` 재생성 방어):** 워커 재개는 `run_id:tool_call_id`(`executionKey`)로 막을 수 있지만, LLM 턴 재시도에서는 모델이 **새 `tool_call_id`**를 발급합니다. 따라서 비즈니스 의미 키(`biz_key`)를 원장에 함께 인덱싱해야 중복 부수효과를 차단할 수 있습니다(검증: `labs/01-stream-tool-reliability/` `S3b`).
- **분기 재시도(Divergent Retry) 보상 정책:** Attempt 1에서 도구 A가 이미 커밋됐는데 모델이 결과를 못 보고 Attempt 2에서 다른 도구 B를 호출하면 `tool_call_id`·`biz_key` dedupe가 모두 우회됩니다. 기본값은 **Replay-First**(Attempt 1의 `(tool_call, tool_result)`를 먼저 이력에 주입)로 두고, Attempt 1을 폐기해야 한다면 원장의 커밋 내역을 조회해 보상 가능한 작업은 **Compensate(Saga)**, 보상 불가능한 비가역 작업은 **Halt(HITL)**로 명시 처리합니다(검증: `S5`).
- **중단·fork:** Codex `ForkSnapshot::Interrupted`는 실제 interrupt와 **동일한** `<turn_aborted>` 마커를 붙입니다. 모델이 미완료 도구 호출을 완료됨 또는 미실행으로 오해하는 것을 막습니다.

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **OpenHands**
  - 상수: `REFRESH_EARLY_MS = 60_000`(만료 60초 전 선제 갱신), `UNSAVED_RETRY_MS = 10_000`
  - 교훈: 저장에 실패해도 새 토큰을 버리지 않고 `keepUnsaved()`로 보관합니다. 이미 소비된 refresh token은 되살릴 수 없기 때문입니다.
  - 근거: L207-210 주석 *"re-reads the grant under it, so a refresh token is spent once"*
  - [mars-tunnel-bridge.mjs (L212-L272)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/scripts/mars-tunnel-bridge.mjs#L212-L272)
- **LangGraph** (PR #4486 "Cache nodes/tasks")
  - 기본 캐시 키는 pickle 해시이고, `key_func`로 오버라이드할 수 있습니다.
  - `InMemoryCache`는 `RLock`과 TTL을 쓰며, 프로세스를 재시작하면 소실됩니다. `RedisCache`는 아직 TODO입니다.
  - 교훈: *"a cached error would skip it without raising"*. 캐시 히트는 노드를 *건너뛰므로* 오류와 인터럽트(승인 게이트)는 절대 캐시하지 않습니다.
  - 리뷰 지적: 캐시가 통계 회귀 테스트의 분산을 평탄화합니다.
  - [_loop.py (L169-L172)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L169-L172)
- **Codex** (권한 경계)
  - 원칙: *"Grant-adjusted permissions take precedence...; paths and sandbox backend settings remain environment-owned."*
  - 셸 스냅샷 캐시 키에 `sandbox.cache_key()`를 포함해 권한이 다른 실행끼리 공유하지 않습니다.
  - 빌드는 `for _ in 0..2`로 brokerage가 변경된 경우에만 재시도합니다.
  - 캐시가 **32개 이상**이 되면 전체를 clear합니다.
  - [turn_context.rs (L266-L310)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn_context.rs#L266-L310)
- **Codex** (중단·재개, PR #25147)
  - 입력을 락 획득 *전에* park합니다.
  - 같은 락 아래에서 `Arc::ptr_eq`로 턴의 정체성을 확인하고, *"Only the winner records the input"* 규칙으로 입력 유실과 중복을 동시에 막습니다.
  - [turn.rs (L183-L219)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L183-L219)
- **Agents SDK** (리소스 한도)
  - 상수: `DEFAULT_MAX_ARCHIVE_INPUT_BYTES = 1 GiB`, `..._EXTRACTED_BYTES = 4 GiB`, `..._MEMBERS = 100_000`, `DEFAULT_MAX_MANIFEST_ENTRY_CONCURRENCY = 4`
  - 함정: `SandboxArchiveLimits`의 기본값은 `None`이므로 **opt-in**입니다. 명시적으로 켜지 않으면 zip bomb 방어가 없습니다.
  - [run_config.py (L191-L222)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L191-L222)
- **Agents SDK** (cwd)
  - `SandboxRunConfig.cwd`는 상대경로의 해석 기준만 바꿉니다. 격리 경계가 아닙니다.
  - [run_config.py (L261-L272)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L261-L272)
- **OpenHands** (콜드 스타트)
  - `CREATE_CONVERSATION_TIMEOUT_MS`를 5분으로 늘렸습니다. 기본 60초로는 `uvx` 캐시 워밍을 감당하지 못하고, 짧은 타임아웃이 사용자 재전송을 유도해 중복을 만듭니다.

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
# Hybrid: Codex(read-only retry) + OpenHands(lock + re-read + CAS)
#         + LangGraph(no error cache) + Agents SDK(guardrail before write)
import hashlib
from enum import Enum


class Kind(Enum):
    READ = "read"
    IDEMPOTENT_WRITE = "idem_write"   # 서버가 idempotency key를 지원
    UNSAFE_WRITE = "unsafe_write"     # 키 미지원 → 자동 재시도 금지 (at-most-once)


class UnknownOutcome(Exception):
    """응답 유실: 성공/실패 판별 불가. 추정 금지, reconciliation 필요."""


def biz_key(incident_id: str, action: str, target: str) -> str:
    # LLM이 재생성하는 tool_call_id가 아니라 '비즈니스 의미 단위'로 키를 만든다.
    # 타임스탬프나 랜덤값을 섞으면 중복 제거가 조용히 무력화된다.
    return hashlib.sha256(f"{incident_id}|{action}|{target}".encode()).hexdigest()


def run_tool(tool, args, *, key, ledger, lock, guardrail, cache, max_retry=3):
    # (1) 쓰기는 guardrail 통과 후에만 시작한다.
    #     병렬 guardrail의 '취소'는 롤백이 아니기 때문이다.
    if tool.kind is not Kind.READ and not guardrail(tool, args):  # 승인 후 재검사 포함
        raise PermissionError("tripwire: blocked before execution")

    if tool.kind is Kind.READ:
        if (hit := cache.get(key)) is not None:
            return hit
        for attempt in range(max_retry):           # 재시도는 READ에만 허용
            try:
                out = tool.call(args)
                cache.set(key, out)                # 성공 결과만 캐시 (ERROR/INTERRUPT 제외)
                return out
            except TimeoutError:
                if attempt == max_retry - 1:
                    raise

    # (2) 잠금 범위는 외부 호출 1회로 최소화한다 (LLM 분석은 잠금 밖에서).
    #     lock TTL은 외부 호출 p99 타임아웃보다 길게 잡는다.
    with lock(key):
        rec = ledger.get(key)                      # 잠금 안에서 재확인 (double-checked)
        if rec and rec.state == "done":
            return rec.result
        if rec and rec.state in ("pending", "unknown"):
            raise UnknownOutcome(key)              # 재개 시 '완료/미실행'으로 추정 금지
        ledger.put(key, "pending", expect=None)    # CAS: 호출 '전에' 영속 선기록
        try:
            extra = {"idempotency_key": key} if tool.kind is Kind.IDEMPOTENT_WRITE else {}
            out = tool.call(args, **extra)         # UNSAFE_WRITE는 정확히 1회만 호출
        except (TimeoutError, ConnectionError):
            ledger.put(key, "unknown", expect="pending")  # Two Generals: 판별 불가 상태 기록
            raise UnknownOutcome(key)
        except Exception:
            ledger.delete(key, expect="pending")   # 명확한 실패는 done으로 굳히지 않음
            raise
        ledger.put(key, "done", result=out, expect="pending")  # CAS: 늦은 응답의 덮어쓰기 방지
        return out


def assert_boot_config(cfg):
    # opt-in 보호가 꺼진 채 배포되는 것을 막는 부팅 검사
    assert cfg.default_profile == "read-only" and not cfg.network_default
    assert cfg.pre_approval_tool_input_guardrails is True
    assert cfg.archive_limits is not None          # SandboxArchiveLimits 기본값은 None
    assert cfg.cwd_is_not_isolation_ack            # 격리는 FS deny 규칙이나 커널 샌드박스로
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **도구 분류표(Tool Kind Map)**
  - 모든 도구를 `read` / `idempotent-write` / `non-idempotent-write`로 분류했는가?
  - 자동 재시도는 `read`와 키를 지원하는 쓰기에만 허용하는가? (Codex PR #25147)
  - 실패 모드 방어: 응답 유실 후 재전송으로 인한 결제 2회, 티켓 중복
- [ ] **원장 선기록(Ledger-before-Call) & 분기 재시도 정책**
  - 비가역 호출 *전에* `pending`을 디스크 원장에 영속 기록(fsync)하는가?
  - `executionKey(run_id:tool_call_id)`와 `semanticKey(biz_key)`를 함께 인덱싱해 LLM의 `tool_call_id` 재생성을 막고, 동일 키에 다른 도구/인자가 오면 `IDEMPOTENCY_CONFLICT`로 차단하는가?
  - 재개 시 `done`이면 저장 결과를 **Replay**하고, `pending`은 `IDEMPOTENT_WRITE`(외부 API 멱등성 키 지원)만 회수하며 `UNSAFE_WRITE`는 `UNKNOWN_OUTCOME`으로 멈추는가?
  - Attempt 2가 Attempt 1과 다른 도구를 요청(Divergent Retry)할 때 `replay-first` / `compensate`(사전 보상 가능성 검사 + 보상 실패 시 재시도/DLQ 고려) / `halt` 중 명시적 정책이 적용되는가?
  - 잠금 안에서 재확인하고 CAS(`replacing`)로 저장하는가?
  - 실패 모드 방어: 체크포인트 재개로 인한 이중 실행, 다중 워커 경합, 늦은 응답의 덮어쓰기, 고아 부수효과(orphan side effects)
- [ ] **격리 바닥(Least-Privilege Floor)**
  - 기본 프로필이 read-only이고 네트워크가 기본 차단인가?
  - grant는 권한만 바꾸고 경로·백엔드는 바꾸지 못하는가?
  - 단일 `fs_accessor` 사용을 lint로 강제하는가?
  - 캐시 키(셸 스냅샷, 노드 캐시)에 sandbox·권한 식별자가 포함되는가?
  - 실패 모드 방어: `../`나 절대경로를 통한 탈출, 권한이 다른 실행 간 자격증명 누설
- [ ] **opt-in 부팅 단언(Boot Assert) + TOCTOU 재검사**
  - `pre_approval_tool_input_guardrails`가 `False`이거나 `SandboxArchiveLimits`가 `None`이면 기동이 실패하는가?
  - 승인 시점의 인자·대상 해시와 실행 직전 해시를 비교하는가?
  - 실패 모드 방어: zip bomb, 승인 후 바뀐 명령의 실행
- [ ] **카오스 + 카나리 회귀(Chaos & Canary CI)**
  - 다음 장애를 정기적으로 주입하는가?
    - 응답 직전 연결 종료
    - 쓰기 직후, 체크포인트 저장 전 kill
    - 승인 대기 중 상태 변경
    - 두 워커의 동시 처리
    - 콜드 스타트 중 재전송
  - 카나리 토큰이 응답·로그·트레이스·히스토리 어디에서 발견되거나 중복 부작용이 1건이라도 나오면 배포를 차단하는가?
  - 측정할 때 캐시를 끄는가? (PR #4486 리뷰 지적)
