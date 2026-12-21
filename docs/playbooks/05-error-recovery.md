---
chapter: "05"
title: "Error Recovery — 실전 설계 플레이북"
repos: [browser-use, cline, opencode, pydantic-ai, aider, openmanus]
---

# Chapter 05. Error Recovery — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** **"누가 고칠 수 있는 실패인가"**에 따라 복구 책임을 배치하십시오.
> - 일시적 인프라 오류(429/5xx/연결 끊김)는 **런타임**이 맡습니다. 실패한 단위만, 단일 예산으로 재시도합니다.
> - 논리 실패는 **모델**에게 넘깁니다. 이때 교정 가능(Correctable)한 실패와 종결(Terminal) 실패를 구분합니다.
> - 결정적 실패(Deterministic: overflow, filter, 403, 501)는 재시도하지 않습니다. **입력을 바꾸거나, 중단하고 사용자에게 안내**합니다.
> - 실행 상태가 오염되면 **영속(Durable) / 휘발(Volatile) 경계**를 기준으로 휘발 쪽만 버립니다. 그래도 수렴하지 않으면 스냅샷으로 복원한 뒤 다른 접근을 시도합니다.

### 실패 4분류 (Failure Taxonomy) — 모든 설계의 출발점
| 분류 | 예시 | 처리 주체 | 처리 |
|---|---|---|---|
| `TRANSIENT` | 429, 408, 5xx(501 제외), `overloaded`, fetch `TypeError`, HTTP 200 본문 안의 failed 코드 | Runtime | 백오프 후 **동일 요청** 재시도. 모델에는 노출하지 않음 |
| `CORRECTABLE` | 잘못된 인자, 문법 오류, F821(정의되지 않은 이름) | Model | 교정 지시와 함께 피드백. 도구별 retry 예산 차감 |
| `TERMINAL` | 리소스 없음, 403, 확정적 업스트림 오류 | Model | 사실만 전달하고 재시도 지시는 붙이지 않음. 예산 미소모. run 수준 상한으로 제한 |
| `STRUCTURAL` | context overflow, content filter, auth, quota 소진 | Runtime + User | 입력 변형(압축) 또는 터미널 메시지로 안내 |

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)
| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 레이트 리밋이 잦은 게이트웨이에서 수십 분짜리 장기 작업을 돌리고, 브라우저 세션 등 비싼 상태를 잃으면 안 된다 | **Per-Inference Retry Budget**: 추론당 11회, 성공 시 리셋. 첫 시도 이후 SDK 재시도 off | browser-use `RATE_LIMIT_ATTEMPTS=11`, PR #6710 ("Keep the browser session and tool history intact") | SDK 재시도와 루프 재시도를 중첩(3×11 retry amplification), **턴 전체 재시도**로 부수효과 도구가 중복 실행 |
| **If** 사람이 화면 앞에서 기다리는 IDE/채팅형 제품이고 여러 프로바이더를 지원한다 | **Retryability Whitelist + 3-way Routing**: 재시도 / 입력 변형 후 재시도 / 터미널 메시지 | Cline `PROVIDER_ERROR_MAX_RETRIES=3`, 1s~15s 백오프, `ContextWindowOverflowError` → 압축 경로 | 빈 응답과 필터 차단을 같은 메시지로 처리(필요한 사용자 행동이 정반대), overflow를 그대로 재시도 |
| **If** 도구가 원격 MCP 서버이고 배포·재시작으로 수시로 흔들린다 | **Transport-level `isTransient()` + Connection-aware 재해석**: 연결 이후의 404/410은 "세션을 잊은 재시작"으로 판단 | OpenCode: 408/429/5xx 재시도, **501 제외**, `connected` 플래그, `STARTUP_GRACE_MS=2000` | 상태 코드만으로 분류. 재시작으로 생긴 404가 모델에게 "리소스 없음"으로 새어 정상 도구를 회피하게 됨 |
| **If** 도구가 많고, 인자만 고치면 되는 실패와 절대 안 되는 실패가 섞여 있다 | **Typed Failure Contract**: `ModelRetry`(교정, 예산 소모) vs `ToolFailed`(종결, 예산 미소모) + `UsageLimits` | PydanticAI docstring: "does not consume the tool's retry budget. Bound repeated failures with UsageLimits" | 일시적 오류를 `ToolFailed`로 던짐(정상 도구가 "망가진 도구"로 인식됨), `UsageLimits` 없이 `ToolFailed` 반복 루프 방치 |
| **If** LLM 편집 직후 문법·이름 오류가 자주 난다 | **Fatal-only Lint Reflection**: 치명적 오류만 골라 상위 스코프 맥락과 함께 최대 3회 반성 | Aider `max_reflections=3`, flake8 `E9,F821,F823,F831,F406,F407,F701,F702,F704,F706`, `TreeContext(loi_pad=3)` | 스타일 경고까지 반성시켜 새 오염 유발, 라인 번호만 전달, 한도 초과 상태 그대로 커밋 |
| **If** 실행 셀이 행(hang)할 수 있고 외부 상태가 비싸다 | **Surgical Kill-and-Restart**: 프로세스 트리 SIGKILL(Windows는 job object) + `RESTARTED` 계약 메시지 | browser-use session.py "files and the browser survive" | 워커만 kill해 자식 프로세스가 좀비로 남음, 재시작 사실을 모델에 통지하지 않음(사라진 변수 참조 → `NameError`) |
| **If** 동등한 대체 구현이 있는 **멱등 읽기 도구**다 | **In-tool Fallback Chain** + 실패를 구조화된 응답으로 반환(`error_class` 포함) | OpenManus PR #772: 엔진 폴백, `retry_delay=60`, `max_retries=3` | 상태 변경 도구에 내부 폴백 적용(부분 적용 위에 이중 쓰기), "결과 없음"을 인프라 장애로 취급해 60초 쿨다운 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)
- **browser-use (L1 모델 요청):** `RATE_LIMIT_ATTEMPTS=11`(0.13.14의 "1 initial + 10 retries" 복원력을 되살린 값), `TRANSIENT_FAILED_CODES={server_error, overloaded, request_timeout, upstream_stream_failed, model_request_failed}`.
  - 타임아웃은 `MODEL_TIMEOUT_S=300`, `STREAM_TIMEOUT_S=930`으로 분리되어 있습니다. 300초 일괄 컷이 스트리밍 턴을 끊어 **$1.84 billed vs cost_usd $0.0074** 사고가 났기 때문입니다.
  - PR #6710 교훈: 첫 시도 이후 SDK 재시도를 끄고 예산을 한 곳(`rate_limit_attempts`)에서만 셉니다. quota 오류와 프로바이더 지연 요청을 존중하며, 요청 대기가 60초를 넘거나 delivery 마감까지 1초 미만이면 중단합니다.
  - [loop.py L106-L127](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L106-L127)
- **browser-use (실행 격리):** `_kill_tree / _end_worker / kill_workers`로 프로세스 그룹 전체를 종료합니다. `_head(path)`로 부분 출력을 회수하고 `RESTARTED` 메시지로 무엇을 잃었는지 통지합니다.
  - 교훈: 이 방식은 **행(hang) 복구이지 파일 오염 롤백이 아닙니다.** 반쯤 쓴 파일도 함께 살아남습니다.
  - [session.py L222-L258](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L222-L258)
- **Cline:** `PROVIDER_ERROR_MAX_RETRIES=3`, `BASE_DELAY_MS=1_000`, `MAX_DELAY_MS=15_000`. auth·context-overflow·client error는 "never" 재시도합니다.
  - `CONTENT_FILTER_EMPTY_TURN_MESSAGE`를 빈 응답 메시지와 분리합니다("an empty response is worth retrying, a filtered one reproduces every time").
  - [agent-runtime.ts L61-L133](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L133)
- **OpenCode (L2 MCP 전송):** 408/429/5xx는 재시도하고 **501은 "will never support"로 보아 제외**합니다. fetch `TypeError`는 네트워크 장애로 처리합니다.
  - 타임아웃 상수: `DEFAULT_STARTUP_TIMEOUT=30s`, `ATTACHED_EXECUTION_TIMEOUT=10min`, `DEFAULT_EXECUTION_TIMEOUT=12h`(지나치게 길어 주의).
  - [client.ts L79-L111](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/client.ts#L79-L111)
- **PydanticAI (L3 도구 의미):** `ModelRetry` 예산이 소진되면 `ToolRetriesExceeded`가 발생합니다. `ToolFailed`는 예산을 쓰지 않으므로 `UsageLimits`(기본 `request_limit=50`)가 필수입니다.
  - pydantic core schema(`kind: 'model-retry' / 'tool-failed'`)로 직렬화되므로 Temporal 경계를 넘어도 의미가 보존됩니다.
  - [exceptions.py L141-L188](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L141-L188)
- **Aider (편집 오염 감지):** 세 겹의 감지기(tree-sitter ERROR 노드 + `compile()` + flake8 fatal)를 씁니다. `auto_lint=True`, **`auto_test=False`**가 기본값입니다.
  - TypeScript는 tree-sitter 린트에서 제외되어 있습니다(#1132 주석).
  - `RecursionError`가 나면 린트를 건너뜁니다. 즉 "검사 안 함"과 "오류 없음"이 구분되지 않습니다.
  - [linter.py L201-L269](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L201-L269)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)
browser-use의 L1 예산, Cline의 분류, OpenCode의 501 제외와 `connected` 재해석, PydanticAI의 타입 계약, Aider의 반성 루프를 하나로 결합한 패턴입니다. 스냅샷 롤백은 수집 데이터에 검증된 구현이 없으므로 **자체 검증이 필요한 제안**입니다.

```python
import time, random
from enum import Enum

class Kind(Enum): TRANSIENT=1; CORRECTABLE=2; TERMINAL=3; STRUCTURAL=4
TRANSIENT_CODES = {"server_error","overloaded","request_timeout","upstream_stream_failed","model_request_failed"}
UNCLASSIFIED = []  # 미분류 코드를 관측해 화이트리스트 노후화를 감지

def classify(status, body_code=None, connected=False, quota=False) -> Kind:
    if quota: return Kind.STRUCTURAL                   # 같은 429여도 월간 quota 소진은 영구적
    if status == 200 and body_code in TRANSIENT_CODES: return Kind.TRANSIENT  # 게이트웨이 본문 실패 코드
    if status in (408, 429) or (500 <= status < 600 and status != 501): return Kind.TRANSIENT
    if status in (404, 410) and connected: return Kind.TRANSIENT  # 세션을 잊은 재시작. 재연결 후에도 404면 TERMINAL
    if status in (401, 403, 501) or body_code in ("context_overflow", "content_filter"): return Kind.STRUCTURAL
    UNCLASSIFIED.append((status, body_code)); return Kind.TERMINAL  # 안전한 기본값: 재시도 안 함

class Budget:  # 추론 단위 예산 + 실행 전체 시간 예산(곱셈 폭증 방지)
    def __init__(self, attempts=11, wall_s=300, deadline=None):
        self.attempts, self.wall_s, self.deadline, self.waited = attempts, wall_s, deadline, 0.0

def infer_with_retry(call, budget: Budget):
    for n in range(budget.attempts):                   # n=0 시도에 SDK 초기 시도 포함
        try:
            return call(sdk_retries=0 if n else None)  # 첫 시도 이후 SDK 재시도 off: 재시도 주체는 하나
        except ProviderError as e:
            if classify(e.status, e.code, quota=e.is_quota) is not Kind.TRANSIENT: raise
            delay = e.retry_after or min(15, 2 ** n) + random.random()
            left = (budget.deadline - time.time()) if budget.deadline else 1e9
            if delay > 60 or left < 1 or budget.waited + delay > budget.wall_s:
                raise                                  # 재시도 때문에 최종 결과 전달 기회를 잃지 않게 함
            budget.waited += delay; time.sleep(delay)
    raise RetriesExhausted()                           # 성공하면 호출자가 새 Budget을 생성(연속 실패만 치명적)

def call_tool(tool, args, connected):
    if not tool.idempotent:                            # 비멱등(rollback/결제)은 전송 계층 재시도 금지
        return tool.run(args, idempotency_key=args.get("key"))
    for i in range(3):                                 # MCP 서버 재시작은 보통 1초 내 회복 → 짧은 스케줄
        try: return tool.run(args)
        except HttpError as e:
            if classify(e.status, connected=connected) is not Kind.TRANSIENT or i == 2:
                return {"status": "error", "error_class": classify(e.status, connected=connected).name,
                        "detail": str(e)}             # 원인을 뭉개지 않고 구조화해 모델에 전달
            time.sleep(0.5 * 2 ** i)

def edit_with_recovery(llm, repo, max_reflections=3):
    snap = repo.snapshot()                             # [제안] git stash/worktree. 편집 세트 단위(다중 파일 원자성)
    for _ in range(max_reflections):
        repo.apply(llm.edit())
        lint = repo.lint(fatal_only=True)              # passed/failed/skipped 3상태. skipped면 테스트 의무화
        if lint.state == "passed" and repo.test(rerun_on_fail=1).ok: return "ok"  # 1회 재실행으로 flaky 판별
        llm.feedback(lint.errors_with_scope_context()) # 오류 라인 ±3 + 상위 함수/클래스 헤더
    repo.restore(snap)                                 # 한도 소진 시 오염 상태로 커밋 금지
    llm.feedback("RESTORED: 이전 접근 실패 요약=..., 다른 접근으로 1회 재시도")  # 모델의 세계 모델 갱신
    return "restored"
```

## 4. 프로덕션 체크리스트 (Ship Checklist)
- [ ] **재시도 주체가 계층마다 하나인가?** SDK와 루프 재시도가 동시에 켜져 있지 않아야 합니다(PR #6710).
  - 대시보드에서 **증폭 계수**(실제 HTTP 요청 수 ÷ 논리 요청 수)를 추적합니다.
- [ ] **추론당 횟수 예산과 별도로 실행 전체의 시간 예산·delivery deadline이 강제되는가?**
  - 스트리밍 타임아웃을 일반 타임아웃과 분리해 "실패했는데 전액 과금"되는 사고($1.84 사례)를 막습니다.
- [ ] **비멱등 도구가 전송 계층 재시도에서 빠져 있거나 idempotency key로 보호되는가?**
  - 도구 메타데이터에 `idempotent: bool`을 두고 재시도기가 이를 읽게 합니다.
  - 내부 폴백 체인은 멱등 읽기 도구에만 허용합니다.
- [ ] **논리 실패가 `CORRECTABLE`/`TERMINAL`로 타입화되어 있는가?**
  - `TERMINAL` 반복은 run 수준 `UsageLimits`로 막습니다.
  - 동일 `(tool, args, error)` 해시가 반복되면 루프를 조기 중단합니다.
- [ ] **복구 후 모델에게 계약 메시지를 보내는가?**
  - 재시작·복원·경로 변경 뒤에는 `RESTARTED`/`RESTORED`로 "보존된 것 / 사라진 것 / 실패한 접근"을 알립니다.
  - 최근 N초 안에 수정된 파일 목록도 포함합니다.
- [ ] **반성 한도를 넘긴 오염 상태가 커밋되지 않는가?**
  - 편집 세트 단위로 스냅샷을 복원하거나, 최소한 `dirty` 플래그와 마지막 diff를 사람에게 넘깁니다.
  - 파일 쓰기는 임시 파일 작성 후 rename하는 원자적 방식으로 강제합니다.
- [ ] **감지기 실패와 미분류 오류가 관측되는가?**
  - 린트 결과를 `skipped`(RecursionError, TS 미지원)와 `passed`로 구분합니다.
  - 분류기가 기본값으로 떨어뜨린 오류 코드는 `UNCLASSIFIED` 메트릭으로 수집합니다.
- [ ] **재시도 상수를 복사하지 않고 실측했는가?**
  - 11회(browser-use)와 3회(Cline)는 전제 환경이 다릅니다.
  - 자기 게이트웨이와 MCP 서버의 회복 시간 분포를 장애 주입(429 0/10/30%, 서버 재시작)으로 측정해 예산을 정합니다.
