---
chapter: "06"
title: "Loop Control — 실전 설계 플레이북"
repos: [autogen, browser-use, cline, opencode, langgraph, openai-agents-python, pydantic-ai]
---

# Chapter 06. Loop Control — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 한도(Limit)는 루프를 **끝낼** 뿐 **알아차리지** 못합니다. 세 가지를 설계해야 합니다.
> 1. 횟수·비용·시간 세 축의 **하드 상한(OR)**
> 2. "진전(progress)"을 정의하는 **리셋 조건(Reset Semantics)**
> 3. 한도 도달 시 결과를 반드시 제출하는 **예약된 우아한 종료(Reserved Graceful Stop)**

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 멀티에이전트 대화이고 종료 기준이 도메인 이벤트("APPROVE" 텍스트, 특정 발화자, 외부 신호)다 | **Composable Delta TerminationCondition** + 하드 `max_turns` OR 결합. 발화 즉시 `reset()` | AutoGen: 매 응답의 delta만 평가하고 종료 후 reset. 기본값 `termination_condition=None`, `max_turns=None`은 무제한. PR #4123 `AgentNameTermination` | 기본값 그대로 배포(무한 실행). `CancellationToken` 하드 취소(팀 상태 불일치) |
| **If** 최우선 목표가 "어떤 경우에도 결과 제출 + SLA 준수"다 | **Budget Reservation + Delivery-only Turn**. `delivery_at = T - max(0.1T, min(30, 0.5T))`, repair는 1회만 | browser-use: `timeout=25`에서 "the run ended empty"를 겪고 하한을 보정. `DELIVERY_TOOLS=['finish_from_repl','finish']` | 10% 규칙만 사용(짧은 예산에서 2.5초만 남음). 셀 타임아웃이 delivery 시간을 잠식하도록 방치 |
| **If** 원인이 명확한 특정 실패 모드(출력 절단, 스키마 오류)가 반복된다 | **Per-failure Consecutive Counter + Cause Nudge**. 연속 실패만 센다 | Cline: `MAX_TOKENS_RECOVERY_LIMIT = 3`. 도구 호출 생성 시 리셋 | 리셋 조건을 "도구 호출 생성"으로 둠. 실패하는 호출도 카운터를 0으로 되돌려 무력화됨 |
| **If** 장시간 서버형 세션이고 프로세스 크래시(SIGKILL)가 가능하다 | **Durable Per-turn Restart Counter**. 재개 *이전*에 증가하고, 터미널 이벤트에서만 리셋 | OpenCode: `DEFAULT_MAX_ATTEMPTS = 10`, SQLite `countResume()`, 합성 "Continue after restart" | 인메모리 카운터(크래시와 함께 소멸). 쓰기 도구에 멱등성 키 없음(at-least-once 부작용 중복) |
| **If** 외부 API·LLM 대기로 "스텝은 그대로인데 시간만 흐른다" | **Dual Timeout (run + idle)** + 취소 후 guarded write 차단 | LangGraph: `recursion_limit` 기본 25(슈퍼스텝 단위), `TimeoutPolicy(run_timeout, idle_timeout, refresh_on)` | idle만 사용(느린 스트림은 영원히 안 끊김). sync 노드에 timeout 기대(미지원) |
| **If** 서브에이전트 위임이 있고 비용·시간 SLA가 계약이다 | **Always-on UsageLimits + Monotonic Deadline 상속** + 예산을 `RunContext`로 노출 | PydanticAI: 기본 `request_limit=50`. 자식 `timeout=`은 "can only make it earlier". OpenAI SDK는 `DEFAULT_MAX_TURNS = 10` + `RunErrorHandlers` | 상대 timeout 전달(레벨마다 시계 리셋). 자식마다 독립 한도(비용이 한도의 곱으로 증가) |

**하이브리드 기본형 (대부분의 프로덕션):**
- 결정론적 지문(fingerprint) 탐지 → nudge 1회 → 차단 → LLM 재계획 1회 → 예약 delivery → 영속 크래시 카운터
- ⚠️ 지문 기반 동일 실패 탐지는 **분석한 레포 어디에도 없습니다.** 실험으로 검증해야 하는 설계 제안입니다. browser-use는 0.x의 휴리스틱 루프 탐지를 오히려 `REMOVED` 처리했습니다.

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **browser-use**
  - 상수: `timeout_s=1700`, `max_steps=1000`, `cell_timeout_s=120`
  - 기본 예산에서 170초를 예약하고 1530초 시점에 delivery-only 턴을 시작합니다.
  - 셀 타임아웃은 `min(cell_timeout_s + grace, max(left, 1.0))`로 클램프합니다.
  - 교훈: 탐지 대신 **제출 시간을 하네스가 예약**합니다. 단, 루프가 생기면 예산 끝까지 비용을 태웁니다.
  - [loop.py (L169-L184)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L169-L184)
- **Cline**
  - 상수: `MAX_TOKENS_RECOVERY_LIMIT = 3`, `MAX_TOKENS_RECOVERY_NUDGE`(대화 메시지로 원인 피드백)
  - 교훈: "a single over-long response recovers, while a model that keeps overflowing still ends." 다만 **리셋 이벤트가 곧 카운터의 의미**를 결정합니다.
  - [agent-runtime.ts (L61-L75)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L75)
- **OpenCode**
  - 상수: `DEFAULT_MAX_ATTEMPTS = 10`
  - 초과 시 `RESUME_EXHAUSTED`를 내고 `store.release()`와 `SessionDoorbell.silence()`를 함께 수행합니다.
  - 예산 단위는 세션이 아니라 **턴(per-turn)**입니다.
  - 교훈: "Recovery is at-least-once." 루프 제어만으로는 외부 부작용 중복을 막지 못합니다.
  - [restart.ts (L159-L183)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L159-L183)
- **AutoGen**
  - 상수: `max_tool_iterations` 기본 1(ge=1), `_max_json_retries = 10`(Ledger 파싱), `max_stalls`, `max_selector_attempts`
  - PR #688: `allow_repeat_speaker`로 독백형 루프(A→A)를 구조적으로 차단합니다. A↔B 진동은 막지 못합니다.
  - 교훈: 외부에서 중단할 때는 `ExternalTermination`을 쓰십시오.
  - [_base_group_chat.py (L254-L263)](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_base_group_chat.py#L254-L263)
- **LangGraph**
  - `step >= stop`이면 `GraphRecursionError`, 시간 초과는 `NodeTimeoutError` → `RetryPolicy.max_attempts`
  - 교훈: "Guarded writes are serialized with close() so cancelled background tasks cannot persist writes past the timeout boundary." 끊는 것보다 **끊긴 뒤 상태**가 더 어렵습니다.
  - [_retry.py (L124-L219)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_retry.py#L124-L219)
- **PydanticAI**
  - 기본 `UsageLimits()`는 항상 강제(`request_limit=50`)되고, 한도 접근 시 `RequestLimitApproachingWarning`을 냅니다.
  - `AgentRetries={tools, output}`로 카테고리를 분리합니다. `ModelRetry`는 예산을 소모하고 `ToolFailed`는 소모하지 않습니다.
  - deadline은 단조 감소로만 상속됩니다.
  - 교훈: 한도를 사후 차단기가 아니라 **에이전트가 읽는 예산**으로 만듭니다.
  - [_run_context.py (L297-L320)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/_run_context.py#L297-L320)

**⚠️ 단위 불일치 주의:** 같은 숫자 10이라도 세는 대상이 다릅니다. 프레임워크를 옮기거나 조합할 때 숫자를 그대로 복사하지 마십시오.

| 한도 | 세는 대상 |
|---|---|
| LangGraph `recursion_limit` | 슈퍼스텝 |
| OpenAI SDK `max_turns` | 모델 턴 |
| PydanticAI `request_limit` | 모델 요청 |
| AutoGen `max_turns` | 팀 발화 턴 |

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
import hashlib, json, re, time
from dataclasses import dataclass, field

def _norm_err(msg: str) -> str:
    # 에러 비결정성 방어: UUID/숫자 마스킹 (과정규화 시 서로 다른 실패가 합쳐지는 오탐 주의)
    msg = re.sub(r"[0-9a-f]{8}-[0-9a-f-]{27}", "<uuid>", msg)
    return re.sub(r"\d+", "<n>", msg)

def fingerprint(tool: str, args: dict, result: str) -> str:
    # 결과 해시 포함 → 상태가 바뀌는 폴링(get_job_status)은 자연히 제외 (설계 제안, 레포 미검증)
    raw = f"{tool}|{json.dumps(args, sort_keys=True)}|{_norm_err(result)}"
    return hashlib.sha256(raw.encode()).hexdigest()[:16]

@dataclass
class LoopGuard:
    timeout_s: float = 90.0
    max_requests: int = 30            # 횟수 축 (PydanticAI request_limit 아이디어)
    max_tokens: int = 200_000         # 비용 축
    soft_ratio: float = 0.75          # 소프트 예산 신호 지점
    parent_deadline: float | None = None
    window: int = 6
    t0: float = field(default_factory=time.monotonic)
    requests: int = 0
    tokens: int = 0
    recent: list = field(default_factory=list)
    seen_obs: set = field(default_factory=set)
    consecutive_fail: int = 0
    delivered_checked: bool = False   # browser-use checked_delivery: repair는 1회만

    def __post_init__(self):
        own = self.t0 + self.timeout_s
        # 단조 감소 deadline: 자식은 부모보다 앞당기기만 가능 (PydanticAI)
        self.deadline = min(own, self.parent_deadline) if self.parent_deadline else own
        T = self.deadline - self.t0
        # browser-use 예약 공식: 짧은 예산에서도 delivery 시간을 확보
        self.delivery_at = self.t0 + T - max(0.1 * T, min(30.0, 0.5 * T))

    def phase(self) -> str:
        now = time.monotonic()
        if now >= self.delivery_at or self.requests >= self.max_requests or self.tokens >= self.max_tokens:
            return "DELIVER"          # 이후 일반 도구 차단, finish 계열만 허용
        used = max(self.requests / self.max_requests, (now - self.t0) / (self.delivery_at - self.t0))
        return "WRAP_UP" if used >= self.soft_ratio else "RUN"   # 75%: "결론 정리" 주입

    def step_timeout(self, per_call: float) -> float:
        # 도구 타임아웃을 delivery 예약선으로 클램프 (최소 1초 보장)
        return min(per_call, max(self.delivery_at - time.monotonic(), 1.0))

    def record(self, tool: str, args: dict, result: str, ok: bool, idempotent_poll=False) -> str | None:
        self.requests += 1
        fp = fingerprint(tool, args, result)
        obs = hashlib.sha256(result.encode()).hexdigest()
        # 리셋 = "새 관측 해시 + 성공". Cline식 '도구 호출 생성' 리셋의 허점을 보완
        if ok and obs not in self.seen_obs:
            self.consecutive_fail = 0
        elif not ok:
            self.consecutive_fail += 1
        self.seen_obs.add(obs)
        self.recent = (self.recent + [fp])[-self.window:]
        if idempotent_poll:
            return None               # 정상 폴링/백오프는 탐지 대상에서 제외
        n = self.recent.count(fp)
        r = self.recent
        if n >= 3 or self.consecutive_fail > 3:
            return "BLOCK"            # 해당 지문 차단 → 1회 재계획, 그래도 지속 시 DELIVER
        if len(r) >= 4 and r[-1] == r[-3] and r[-2] == r[-4] and r[-1] != r[-2]:
            return "OSCILLATION"      # A↔B 주기 2 진동 (allow_repeated_speaker로는 못 막음)
        if n == 2:
            return f"NUDGE: already tried {tool}({args}) -> {result[:200]}"
        return None
```

**DELIVER 단계 처리 규칙:**
- 검증된 결과가 없으면 `delivered_checked`를 True로 바꾸고 repair를 **1회만** 수행합니다.
- 그 뒤에도 결과가 없으면 partial 결과와 종료 사유를 반환합니다.

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **무제한 기본값 제거**
  - 팀·에이전트·선택기·도구 루프 전 계층에 하드 상한을 둡니다.
  - AutoGen에서 `termination_condition`과 `max_turns`가 모두 `None`이면 배포를 차단하는 팩토리 가드나 린트를 둡니다.
- [ ] **세 축 OR 적용 + 위임 상속**
  - 횟수(턴·요청), 비용(토큰), 시간(절대 deadline + 도구별 run/idle)을 OR로 겁니다.
  - 서브에이전트는 절대 시각 deadline과 공유 사용량 객체를 상속하며, 한도를 줄이기만 할 수 있습니다.
  - sync 블로킹 I/O는 프로세스 격리나 소켓 타임아웃으로 보완합니다.
- [ ] **카운터별 증가/리셋 표 문서화**
  - 리셋은 "실패 모드가 해소됐다는 증거"여야 합니다. 기본값은 "성공 + 새 관측 해시"입니다.
  - 정상 재시도 오탐률 SLO를 정합니다(예: 5% 이하). 폴링 도구에는 `idempotent_poll` 플래그를 둡니다.
- [ ] **우아한 종료 보장**
  - delivery 시간을 예약하고, delivery/repair 단계에 1회 제한을 겁니다.
  - 사용자에게는 예외 스택이 아니라 **부분 결과 + 종료 사유**(`natural`, `turn_limit`, `request_limit`, `deadline`, `idle_timeout`, `dedup_block`)를 반환합니다.
  - 핸들러 출력도 정상 출력과 같은 스키마 검증을 통과해야 합니다.
- [ ] **상태 일관성 & 크래시 루프 방어**
  - 취소 후 부분 write를 차단하고, 재실행 전에 종료 조건을 reset합니다. 하드 취소 대신 `ExternalTermination`을 씁니다.
  - 프로세스 경계를 넘는 카운터는 재개 *이전*에 영속 저장소에 증가시킵니다.
  - 쓰기 도구에는 멱등성 키를 붙입니다.
  - 한도 초과 후 사람이 재개하는 수동 resume API를 제공합니다.
  - 모든 탐지·차단 이벤트를 텔레메트리로 남겨 한도 값(3, 10 등)을 데이터로 재조정합니다.
