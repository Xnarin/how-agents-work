---
chapter: "03"
title: "Planning — 실전 설계 플레이북"
repos: ["crewai", "deepagents", "open-deep-research", "gpt-researcher", "openmanus"]
---

# Chapter 03. Planning — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 판단(재계획 여부, 무엇으로 바꿀지)은 LLM에 맡기고, **상태(State)·예산(Budget)·검증(Validation)은 코드가 소유**합니다. 재계획은 "전체 재생성"이 아니라 **pending만 원자적으로 교체(Atomic Partial Replan)** 하는 것입니다.

**4개 설계 축:** 생성(Generation) / 상태(State) / 적응(Adaptation) / 종료(Termination). 각 축은 서로 직교하므로 조합해서 씁니다.

| 축 | 대표 레포 | 역할 |
|---|---|---|
| 생성 | GPT Researcher | 근거 기반 분해, 정규화와 폴백 |
| 상태 | CrewAI | Todo DAG, pending 교체 |
| 적응 | Open Deep Research | think_tool 반성, 하드 리밋 |
| 종료 | Deep Agents | Rubric 그레이더 게이트 |

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 완료된 도구 호출에 부작용이 있어 재실행하면 안 됨 (배포·결제·파일 수정·티켓 생성) | **Todo DAG + `replace_pending_todos`**: completed/failed/running은 보존하고 pending만 교체. offset 재번호화, 해석 불가 의존성은 원자적 거부 | CrewAI `TodoItem(status, depends_on, result)`, 거부 시 `ValueError`로 목록을 변경하지 않음 | **Reset-Replan**: 처음부터 다시 계획해 완료 근거를 잃고 중복 실행 |
| **If** "틀린 결론이 최종 출력으로 나가는 것"이 최대 리스크이고, 완료 기준을 문장으로 쓸 수 있음 | **Rubric Grader = 종료 게이트(Termination Gate)**: `needs_revision`이면 `HumanMessage(name='rubric_grader')`로 피드백을 주입해 루프 재개 | Deep Agents `RubricMiddleware`, PR #3529, 트랜스크립트는 untrusted로 취급 | **Self-judged termination**: 에이전트 자기 판단으로 종료 |
| **If** 탐색 범위를 미리 정할 수 없고, 중간 발견이 다음 질문을 결정함 | **No-plan Reflection Loop**: 매 턴이 곧 재계획. `think_tool` 무동작 도구로 반성을 기록하고 코드 하드 리밋을 둠 | Open Deep Research `max_researcher_iterations = 6` (1~10), 3중 종료 조건 | 프롬프트 지시만 있고 코드 리밋이 없는 위임 루프 |
| **If** 하위 작업이 서로 독립적이고 병렬이며 1회성 리포트임 | **Evidence-first One-shot Decomposition**: 초기 검색 결과를 context로 넣고 sub-query 분해, 개수 상한, 정규화 폴백 | GPT Researcher `[:max(1, max_iterations or 3)]`, 결과가 비면 원 질문 1개로 대체 | 이 경우에 재계획 인프라를 도입하는 것(과잉 설계) |
| **If** 마일스톤 단위로 여러 전문 에이전트에 순차 위임하고, 전제 변동이 작음 | **Status Array Cursor**: 첫 미완료 스텝이 곧 실행 커서. `plan_id`는 코드가 강제 지정 | OpenManus `_get_current_step_info`, `_update_plan`이 미변경 스텝 상태 보존 | 클래스 수준 `plans` dict (세션 간 상태 혼선, 영속성 없음) |
| **If** 장기 작업이고 부작용이 있으며, 위 조건이 둘 이상 겹침 (대부분의 실무) | **3층 하이브리드**: 실행 중 = DAG 부분 재계획 + 반성, 종료 시 = Rubric 게이트, 전체 = 3중 하드 예산 | CrewAI + ODR + Deep Agents (+ GPT Researcher 폴백) | 단일 메커니즘으로 모든 축을 커버하려는 설계 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **CrewAI — 재번호화와 원자적 거부:** `offset = 보존 항목의 최대 step_number`로 새 번호를 `n + offset`으로 바꿉니다. 그 전에 중복 `step_number`를 검사합니다. 해석 불가능한 `depends_on`이 있으면 새 계획 전체를 거부합니다.
  - 교훈: 주석의 *"the new step would never leave pending and would run again on every pass"* 는 번호 충돌이 무한 재실행으로 이어진다는 경고입니다.
  - [planning_types.py L185-L228](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L185-L228)
- **CrewAI — 실패 의존성 정책:** `failed`도 terminal로 보고 의존성을 satisfied로 처리합니다. 데드락 방지가 정확성보다 우선입니다.
  - 책임 경계: *"The executor/observer is responsible for deciding whether to skip, replan, or continue"*
  - 플래너 입력 상한: `_PLANNING_HISTORY_MESSAGES = 20`, `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`
  - 관측 이벤트: `PlanReplanTriggeredEvent`, `GoalAchievedEarlyEvent`, `PlanStepBudgetExhaustedEvent`
  - [planning_types.py L112-L145](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L112-L145)
- **Deep Agents — 그레이더 비용 상한:** `_MAX_TRANSCRIPT_MESSAGES = 30`, `_MAX_TRANSCRIPT_CHARS_PER_MESSAGE = 4000`. 원본 사용자 프롬프트는 별도로 포함합니다.
  - 종료 집합: `_TERMINAL_RESULTS = {'satisfied','max_iterations_reached','failed','grader_error'}`
  - PR #3529 교훈: `KeyboardInterrupt`/`CancelledError`는 삼키지 않고 전파합니다.
  - 위험: `grader_error`가 terminal이므로 사실상 fail-open이 될 수 있습니다.
  - [rubric.py L100-L119](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/rubric.py#L100-L119)
- **Open Deep Research — 반복 예산:** `max_researcher_iterations = 6` (min 1, max 10), `max_structured_output_retries = 3`. 종료 조건은 `exceeded_allowed_iterations / no_tool_calls / research_complete_tool_call` 중 하나입니다.
  - PR #161 교훈: 응답 ToolMessage가 없는 tool_call은 OpenAI 400을 유발합니다. 종료 결정과 다른 행동이 같은 턴에 섞이면, 미처리 tool_call도 반드시 닫아야 합니다.
  - PR #163에서 `think_tool`이 도입되었습니다.
  - [deep_researcher.py L240-L280](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L240-L280)
- **GPT Researcher — 분해 가용성:** 3단계 LLM 폴백 체인입니다.
  1. strategic LLM, `max_tokens=None`
  2. `strategic_token_limit`으로 재시도
  3. `smart_llm_model`로 폴백 (issue #1022 로그)

  이후 `dict.fromkeys`로 중복을 제거하고 `[:max(1, max_iterations or 3)]`로 자릅니다. 프롬프트에서는 `site:`/`filetype:`/`OR` 연산자를 금지합니다.
  - 교훈: 폴백이 설정 오류를 숨기므로 메트릭으로 노출해야 합니다.
  - [query_processing.py L117-L159](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/actions/query_processing.py#L117-L159)
- **OpenManus — 상태 보존 update:** `PlanStepStatus = NOT_STARTED/IN_PROGRESS/COMPLETED/BLOCKED`. `_update_plan`은 *"Preserve existing step statuses for unchanged steps"* 를 따릅니다. 계획 생성에 실패하면 `['Analyze request','Execute task','Verify results']`로 폴백합니다.
  - 한계: 자동 재계획 트리거가 없습니다.
  - [tool/planning.py L120-L186](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/planning.py#L120-L186)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
from dataclasses import dataclass, field
from typing import Literal

Status = Literal["pending", "running", "completed", "failed", "skipped"]

@dataclass
class Todo:
    step: int
    desc: str
    depends_on: list[int] = field(default_factory=list)
    hard: bool = True                  # hard 의존이 실패하면 skipped (CrewAI의 failed→satisfied 공백 보완)
    status: Status = "pending"
    result: str | None = None          # 완료 근거는 불변 증거로 취급

class PlanRejected(ValueError): ...

@dataclass
class TodoList:
    items: list[Todo] = field(default_factory=list)
    version: int = 0                   # CAS: 플래너 스냅샷 이후 상태가 바뀌었으면 교체 거부
    replans: int = 0
    max_replans: int = 3               # 3중 예산 ① 재계획 횟수
    rejected: list[str] = field(default_factory=list)  # 기각 사유 → 다음 플래너 입력 (진동 방지)

    def ready(self) -> list[Todo]:
        done = {t.step: t for t in self.items if t.status in ("completed", "failed", "skipped")}
        out = []
        for t in self.items:
            if t.status != "pending" or not all(d in done for d in t.depends_on):
                continue
            if t.hard and any(done[d].status != "completed" for d in t.depends_on):
                t.status = "skipped"; self.version += 1   # 조용한 통과 대신 명시적으로 skip
                continue
            out.append(t)
        return out

    def mark(self, step: int, status: Status, result: str | None = None) -> None:
        t = next(x for x in self.items if x.step == step)
        t.status, t.result = status, result
        self.version += 1

    def replace_pending(self, new: list[Todo], seen_version: int) -> None:
        if self.replans >= self.max_replans:
            raise PlanRejected("budget_exhausted")        # graceful 종료 경로로 전환
        if seen_version != self.version:
            raise PlanRejected("stale_snapshot")          # 재계획 중 running 단계 상태 변경(race)
        nums = [t.step for t in new]
        if len(nums) != len(set(nums)):
            raise PlanRejected("duplicate_step_number")
        kept = [t for t in self.items if t.status != "pending"]   # completed/failed/running/skipped 보존
        kept_ids = {t.step for t in kept}
        offset = max(kept_ids, default=0)                 # LLM이 1번부터 다시 매기는 경우 대비
        remapped = []
        for t in new:
            deps = []
            for d in t.depends_on:
                if d in nums:
                    deps.append(d + offset)               # 새 계획 내부 참조
                elif d in kept_ids:
                    deps.append(d)                        # 보존된 단계 참조
                else:
                    # 원자적 거부: 기존 목록은 변경하지 않음
                    self.rejected.append(f"unresolvable dep {d}")
                    raise PlanRejected(f"unresolvable_dep:{d}")
            remapped.append(Todo(t.step + offset, t.desc, deps, t.hard))
        self.items = kept + remapped                      # 검증을 모두 통과한 뒤에만 교체
        self.replans += 1
        self.version += 1

def normalize_subqueries(raw, query: str, max_n: int = 3) -> list[str]:
    # GPT Researcher 방식: json_repair 결과(list/dict/str/None)를 모두 list[str]로 정규화
    items = raw if isinstance(raw, list) else list(raw.values()) if isinstance(raw, dict) else [raw] if raw else []
    qs = list(dict.fromkeys(str(q).strip() for q in items if q and str(q).strip()))
    return qs[: max(1, max_n)] or [query]   # 비면 원 질문으로 대체 (단, 폴백 메트릭은 별도로 기록)

def final_label(grader_result: str) -> dict:
    # 루프는 종료하되 라벨은 fail-closed: grader_error와 max_iterations_reached는 verified=False
    return {"verified": grader_result == "satisfied", "reason": grader_result}
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **상태 SSOT 외부화:** 진행 상태(status, result)를 LLM 컨텍스트 밖, 세션 스코프 저장소에 두고 영속화했는가? (OpenManus 클래스 수준 dict 금지. 컨텍스트 압축 후 ODR식 히스토리 기반 추적은 "이미 한 일"을 잃습니다.)
- [ ] **원자적 부분 재계획:** 중복 번호, 미해석 의존성, completed 회귀, stale snapshot(version CAS)을 거부하는 테스트가 있는가? 거부 사유와 기각된 가설을 다음 플래너 입력에 넣어 X→Y→X 진동을 막는가?
- [ ] **실패 의존성 정책 명시:** hard/soft 엣지 또는 `skipped` 상태로 "통과"와 "건너뜀"을 로그에서 구분하는가? failed 의존을 가진 단계 실행 전에 observer를 반드시 거치는 불변식을 테스트로 고정했는가?
- [ ] **3중 하드 예산과 graceful 종료:** 재계획 횟수, 도구 호출 수, 그레이더 반복 수에 각각 상한이 있는가? 소진 시 "확정 사실 / 기각 가설 / 미해결 질문"을 출력하는가? (`PlanStepBudgetExhaustedEvent`, `max_iterations_reached`)
- [ ] **Fail-closed 종료 게이트와 인젝션 방어:** `grader_error`일 때 `verified=False`로 라벨링하고, 배포·머지 같은 부작용 단계는 `satisfied`일 때만 허용하는가? 트랜스크립트와 도구 출력을 untrusted로 규정했는가? `CancelledError`/`KeyboardInterrupt`는 전파하는가? 종료 턴에 섞인 tool_call은 ToolMessage로 닫는가? (PR #161)
