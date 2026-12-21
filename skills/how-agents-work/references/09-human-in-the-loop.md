---
chapter: "09"
title: "Human in the Loop — 실전 설계 플레이북"
repos: [cline, codex, langgraph, opencode, crewai, autogen]
---

# Chapter 09. Human in the Loop — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** HITL은 "승인 버튼"이 아닙니다. 네 축을 함께 설계해야 합니다.
> 1. **분류(Classify):** deny-by-default로 위험한 호출을 가려냅니다.
> 2. **라우팅(Route):** 판정 주체를 정합니다. 시점(`when`)과 판정자(`who`)는 분리합니다.
> 3. **상태(Persist):** 승인 대기 상태는 수명 guard나 체크포인트로 보존합니다.
> 4. **피드백(Feedback):** 거부는 예외가 아니라 관측(observation)으로 돌려줍니다.
>
> 이 모든 실패 경로는 **fail-closed**로 수렴해야 합니다. 재개(resume) 시 중복 실행은 LLM에 맡기지 말고 **결정론적 멱등성 가드(idempotency guard)**로 막습니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** IDE형이고 사용자가 수 초 안에 응답하며, 도구 종류가 고정됨 | **Then** `'*'` 기본값은 수동 승인, 읽기 도구만 `autoApprove` override (Wildcard + Per-tool Policy) | **Cline** `resolveToolPolicy`. 의존 도구가 비활성화되면 상위 도구도 비활성화됨 | 모든 호출에 승인 요구 → 승인 피로(approval fatigue) → rubber-stamp |
| **If** 같은 도구 안에서 위험도 편차가 큼 (`execute_command`로 `ls`와 `rm -rf` 모두 실행) | **Then** 도구 이름 정책 위에 `action × resources` 트리플렛 또는 내용 기반 리뷰를 한 층 더 얹음 | **OpenCode** `permission.assert({action, resources, save})`, **Codex** guardian | 도구 이름 단위 정책만으로 끝내기 |
| **If** 무인·장기 실행이고 승인 피로가 핵심 문제 | **Then** `approval_policy`(when)와 `approvals_reviewer`(who)를 2축으로 분리하고, 회색 지대만 LLM 리뷰어로 보냄. 리뷰어는 read-only, 재귀 금지, fail-closed | **Codex** PR #13692/#13860, `risk_score < 80` | 리뷰어 timeout을 "허용"으로 처리. `approval_policy=guardian` 같은 N×M 모드 폭발 |
| **If** 승인자가 타인(on-call)이고 응답에 수 시간이 걸리며, 그사이 재시작이나 배포가 있을 수 있음 | **Then** 체크포인트 영속 중단(Persistent Interrupt)과 `Command(resume=…)` 사용. `interrupt()` 앞에는 부작용을 두지 않음 | **LangGraph** `INTERRUPT`/`RESUME` 채널, `CONFIG_KEY_STRICT_RESUME` | 메모리 대기 (배포 한 번이면 유실). `interrupt()` 이전 외부 호출 (재개 시 재실행) |
| **If** 셸 명령 안의 네트워크 호출을 정적으로 알 수 없음 | **Then** egress 프록시에서 실제 연결 시점에 가로채 `HostApprovalKey(env, host, protocol, port)` 단위로 승인. host는 소문자로 정규화 | **Codex** PR #8442: *"denylist wins; wildcard support"* | 명령 문자열 정규식으로 네트워크 위험 판정 (`bash -c "$(base64 -d)"`에 우회됨) |
| **If** 멀티에이전트 팀이고 사람 응답 후 재개해야 함 | **Then** 종료-재개(Terminate-Resume). 메시지 스레드와 **라우팅 커서**를 원자적으로 함께 직렬화 | **AutoGen** `SwarmManagerState(message_thread, current_turn, current_speaker)` | 스레드만 복원 → 엉뚱한 발화자, `max_turns` 리셋 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **Codex: guardian 리뷰어와 승인 수명 관리**
  - 상수: 리뷰어는 `risk_score < 80`일 때만 자동 승인. 리뷰어 자체는 read-only sandbox, `approval_policy = never`, exec-policy 비상속.
  - 교훈 (PR #13692 / #13860 / #8442): timeout, startup failure, malformed output은 모두 거부로 처리합니다. 대기 항목은 RAII guard인 `NetworkApprovalRegistration`이 Drop될 때 맵에서 제거됩니다 (*"The map never owns this guard"*). 결정 전에 취소되면 `ABANDONED_NETWORK_APPROVAL_MESSAGE`와 함께 `ToolError`로 끝나고, 거부 사유는 `REASON_NOT_ALLOWED = 'not_allowed'`입니다.
  - [코드 링크](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/tools/network_approval.rs#L60-L110)
- **Cline: 정책 병합과 거부 관측**
  - 상수: `'*'` 정책 + 도구별 정책 병합, `TOOL_REJECTION_SUFFIX`, `QUEUE_COMMAND_TIMEOUT_MS = 30_000`.
  - 교훈 (PR #13799): 클라우드 세션은 *"automatic tool approval and never fall back to Local"*입니다. 위험 통제 책임을 승인 게이트에서 샌드박스 격리로 옮긴 결정입니다. 따라서 "로컬로 폴백하지 않음" 불변식을 코드로 보장해야 합니다.
  - [코드 링크](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L216-L234)
- **OpenCode: 단일 진입점과 타입화된 거부 에러**
  - 상수: `ExecuteError = Tool.Error | Permission.DeclinedError | Permission.CancelledError`. 정책 거부(Declined)와 사용자 취소(Cancelled)를 타입으로 구분합니다.
  - 교훈 (PR #24482): frontmatter 키가 `tools: false`에서 `permissions: 'deny'`로 바뀌는 과정에서 생성 경로와 해석 경로가 어긋났고, deny 규칙이 *"silently ignored at runtime"* 되었습니다. 알 수 없는 키는 기동 실패로 처리해야 합니다.
  - [코드 링크](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/model-request.ts#L74-L76)
- **LangGraph: 영속 중단 채널**
  - 상수: `INTERRUPT = '__interrupt__'`, `RESUME = '__resume__'`, `CONFIG_KEY_RESUMING`, `CONFIG_KEY_STRICT_RESUME`, `CONFIG_KEY_RESUME_MAP`.
  - 교훈: 재개 시 중단된 노드는 처음부터 재실행됩니다. `Durability='async'`이면 크래시 타이밍에 따라 대기 상태가 유실될 수 있습니다.
  - [코드 링크](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/serde/types.py#L11-L15)
- **CrewAI: 재개 턴 컨텍스트 주입**
  - 상수: `_PLANNING_HISTORY_MESSAGES = 20`, `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`. 긴 메시지는 `_both_ends`로 앞뒤를 모두 보존합니다 (인자는 앞, 승인 결과는 뒤에 있기 때문). `_passthrough_exceptions = (ToolExecutionFailedError, HookAborted)`는 재시도 루프가 사람의 중단을 삼키지 못하게 합니다.
  - 교훈 (PR #8142): in-run 피드백과 resume 피드백이 하나의 `_store_feedback_lessons`를 공유하도록 바꿨습니다. strict 증류에 실패하면 리뷰를 pending으로 유지하고 기록된 응답을 되돌립니다. 재개 경로의 비대칭이 버그의 근원이었습니다.
  - [코드 링크](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L290-L320)
- **AutoGen: 버전 태그 상태 직렬화**
  - 상수: `BaseState.version = '1.0.0'` (type/version 필드). 매니저별 커서로 `next_speaker_index`, `previous_speaker`, `current_speaker`를 저장하고, MagenticOne은 `n_rounds`/`n_stalls`까지 저장합니다.
  - 교훈 (PR #4005): AgentState를 영속 서비스로 분리했습니다. 다만 version 필드만 있고 마이그레이션 로직은 없으므로 직접 구현해야 합니다.
  - [코드 링크](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L100-L112)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
# Hybrid HITL Gate: OpenCode triplet + Codex guardian(fail-closed) + LangGraph persistent interrupt + idempotency ledger
import hashlib, json
from dataclasses import dataclass
from enum import Enum

class Risk(Enum): READ=0; LOCAL=1; EXTERNAL=2; DESTRUCTIVE=3
class Decision(Enum): ALLOW="allow"; DECLINED="declined"; CANCELLED="cancelled"; PENDING="pending"

ALLOWED_KEYS = {"permissions", "default", "guardian_threshold"}   # strict schema

def load_policy(cfg: dict) -> dict:
    unknown = set(cfg) - ALLOWED_KEYS        # PR #24482 교훈: 무음 무시 금지
    if unknown: raise SystemExit(f"unknown permission keys: {unknown}")  # fail-closed at boot
    cfg.setdefault("default", "ask")         # deny-by-default
    return cfg

@dataclass
class Call:
    call_id: str; action: str; resource: str; args: dict
    def key(self) -> str:                     # (name, args_hash): 거절 호출 재제안 차단용
        return hashlib.sha256(json.dumps([self.action, self.resource, self.args], sort_keys=True).encode()).hexdigest()

class Gate:
    def __init__(self, policy, ledger, store, classify, guardian, notify_human):
        self.p, self.ledger, self.store = policy, ledger, store   # ledger/store = durable DB
        self.classify, self.guardian, self.notify = classify, guardian, notify_human

    def check(self, c: Call) -> Decision:
        prev = self.ledger.get(c.key())
        if prev == "rejected": return Decision.DECLINED   # LLM이 재제안해도 실행기가 차단
        if prev == "executed": return Decision.DECLINED   # 재개 시 중복 부작용 차단
        rule = self.p["permissions"].get(c.action, self.p["default"])
        if rule == "deny": return Decision.DECLINED
        if rule == "allow" and self.classify(c) == Risk.READ: return Decision.ALLOW
        if self.classify(c) == Risk.DESTRUCTIVE:          # 비가역: 모델이 모델을 승인하지 않음
            return self._persist_and_wait(c)
        try:                                              # 회색 지대만 guardian (read-only, no recursion)
            score = self.guardian(c, timeout=30)
            if isinstance(score, (int, float)) and score < self.p.get("guardian_threshold", 80):
                return Decision.ALLOW
        except Exception:
            pass                                          # timeout/parse error → 허용 분기 없음
        return self._persist_and_wait(c)

    def _persist_and_wait(self, c: Call) -> Decision:
        # 메모리 대기 금지: 체크포인트에 기록 후 실행 종료. 재시작 후 resume()으로 재진입
        self.store.put(c.call_id, {"call": c.__dict__, "status": "pending", "ttl_s": 3600})
        self.notify(c)                                    # Slack 등. 표시한 대상 = 실행 대상 스냅샷
        return Decision.PENDING

    def resume(self, call_id, verdict: str, edited_args: dict | None = None):
        rec = self.store.get(call_id)
        if not rec or rec["status"] != "pending": raise ValueError("stale/duplicate resume")  # strict resume
        c = Call(**rec["call"])
        if edited_args: c.args = edited_args              # 구조적 인자 수정 (LLM 재해석 없음)
        self.store.update(call_id, status=verdict)        # TTL 만료 건은 별도 sweeper가 rejected 처리
        if verdict != "approved":
            self.ledger.set(c.key(), "rejected")
            return {"observation": f"[REJECTED by human] {c.action} on {c.resource}. Do not retry; propose alternative."}
        return c                                          # 호출부: execute_once(c)

def execute_once(ledger, c: Call, run):
    if ledger.get(c.key()) in ("executed", "in_flight"):  # in_flight 잔존 = 크래시 구간 → 외부 상태 조회로 판정
        return {"observation": "already executed or in doubt; verify external state"}
    ledger.set(c.key(), "in_flight")                      # 실행 '직전' 기록
    out = run(c.action, c.resource, c.args, idempotency_key=c.call_id)
    ledger.set(c.key(), "executed")
    return out
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **Deny-by-default + 설정 fail-closed:** 알 수 없는 키, 폐기된 키, 타입 불일치가 있으면 기동을 실패시킵니다. CI에 "생성 → 로드 → deny 도구 호출 → `DeclinedError`" 왕복 테스트를 둡니다. (OpenCode PR #24482의 무음 무력화 방어)
- [ ] **모든 판정 경로는 fail-closed:** guardian의 timeout, 파싱 실패, 승인 UI 브리지 끊김이 모두 거부로 수렴해야 합니다. 리뷰어는 read-only + `approval_policy=never`로 고정하고, DESTRUCTIVE 등급은 리뷰어 점수와 무관하게 사람에게 보냅니다.
- [ ] **대기 항목 수명 소유권:** 메모리 대기라면 RAII guard로 취소나 패닉 시 자동 정리합니다. 영속 대기라면 TTL을 두고 만료 시 거부 처리합니다. 고아 승인 항목 수와 재시작 후 재개 성공률을 메트릭으로 노출합니다.
- [ ] **재개 시 중복 및 재제안 차단:** `interrupt()` 앞에는 읽기 동작만 둡니다. 실행 직전에 `call_id`/`args_hash`를 `in_flight`로 기록하고, `rejected`인 호출은 실행기가 결정론적으로 차단합니다. "승인 직후 SIGKILL" 카오스 테스트로 검증하며, 실행 횟수는 목(mock) API 측 로그로 셉니다.
- [ ] **상태 무결성:** 체크포인트에 `version`을 두고 마이그레이션 함수를 갖춥니다. 멀티에이전트라면 스레드와 커서를 원자적으로 저장합니다. 재개 경로와 in-run 경로의 대칭성 테스트를 둡니다 (CrewAI PR #8142). 동시 재개 경쟁은 체크포인트 ID 비교(낙관적 동시성)로 막습니다.
- [ ] **TOCTOU 방어와 감사 로그:** 실행 직전에 승인 당시 표시한 대상(클러스터 컨텍스트, 파일 해시, 브랜치)을 재검증합니다. 감사 레코드에는 승인자, 시각, 원본 인자와 수정 인자의 diff, 실행 결과를 하나로 남깁니다.
