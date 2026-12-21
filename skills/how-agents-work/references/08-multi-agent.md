---
chapter: "08"
title: "Multi-Agent — 실전 설계 플레이북"
repos: [autogen, adk-python, crewai, openai-agents-python, open-deep-research, deepagents, gpt-researcher]
---

# Chapter 08. Multi-Agent — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 원본은 불변 로그에 보존하고, 각 에이전트에는 **필터링된 뷰(View)** 만 넘깁니다. 권한은 넘기지 않고 매번 다시 증명합니다.
> *Context is filtered per view, permission is re-proven per execution.*

**세 축을 각각 다른 레이어에서 강제합니다.**

| 축 | 질문 | 강제 레이어 |
|---|---|---|
| ① 무엇을 넘길지 | 구조화된 핸드오프 스키마 | 프로토콜 |
| ② 얼마나 넘길지 | 필터, 예산, 절단 | 뷰 계산 |
| ③ 누구 뷰에 넣을지 | 스코프 태그, 토픽 네임스페이스 | 라우팅 |
| +권한 | 어떤 도구를 쓸 수 있는지 | 도구 allowlist + 실행 직전 재승인 |

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 에이전트가 직접 "다음은 환불 담당"이라고 지목하는 소수(3~5명) 명시적 위임이고, 라우팅 LLM 비용을 0으로 만들고 싶다 | **Shared Thread + Handoff Delta**: 최신 `HandoffMessage.target`을 역순 탐색하고, 직전 도구 호출/결과만 `context`에 싣습니다 | AutoGen Swarm `select_speaker`. 주석 "Do not look past the latest handoff message" | `parallel_tool_calls`를 켠 채 운영하기(첫 핸드오프만 실행됨). A→B→A 핑퐁을 상한 없이 방치하기 |
| **If** 서브에이전트 작업 중에 사용자가 끼어들어 여러 턴 대화한다 | **Scope-tagged View Isolation**: 단일 세션 로그에서 미종료 최신 `isolation_scope`로 사용자 입력을 귀속합니다 | ADK `_find_active_task_scope`. 종료 키는 `(scope, invocation_id)`이고, `'error'` 응답이면 스코프를 유지해 재시도합니다 | `finish_task`에만 의존해 스코프가 고착되는 것. 사용자 입력이 코디네이터로 오배송되는 것 |
| **If** 하위 작업이 독립적이고 입출력이 명확하며, 프롬프트 인젝션이 우려된다 | **Isolated Delegation + Fenced History**: standalone task만 넘기고, 과거 턴은 플래너에게만 인용/펜스 처리해 줍니다 | CrewAI `task/context/coworker`, `_earlier_turns_block`. Deep Agents `isolated` | 부모 히스토리 전체 복사. 자유 텍스트 `context: str`만으로 필수 정보 전달하기 |
| **If** 분해 개수가 질문마다 달라지는 비교/탐색형 리서치다 | **Tool-based Fan-out + Code Cap**: 분해는 LLM이, 상한은 코드 슬라이싱이 맡고 결과는 `ToolMessage(tool_call_id)`로 회수합니다 | Open Deep Research `ConductResearch` + `asyncio.gather` | 프롬프트의 "가급적 단일 에이전트"를 상한으로 착각하기. overflow 호출에 응답을 누락하기 |
| **If** 절차가 고정되어 있다(계획 → 리서치 → 작성 → 팩트체크) | **Graph Node + Bounded Revision Loop**: 조건부 엣지와 수정 횟수 상한을 둡니다 | GPT Researcher `_route_fact_check`. 상한 초과 시 강제 accept로 `recursion_limit` 크래시를 회피합니다 | 강제 accept된 결과를 검증 통과본과 구분 없이 내보내기(→ `unverified` 플래그 필요) |
| **If** 부모 맥락 연속성이 필수이고 캐시 비용이 지배적이다 / HITL 쓰기 도구가 있다 | **Fork + Cache Prefix 보존** / **Handoff Input Filter + Approval Re-validation** | Deep Agents `_FORK_INSTRUCTIONS_KEY`(지시를 히스토리 꼬리에 붙임). OpenAI PR #5954(승인은 데이터로만 이월) | 시스템 프롬프트를 변경해 캐시를 깨뜨리기. 복원/이양된 세션이 과거 승인을 재사용하기 |

**하이브리드 기본값 (대부분의 프로덕션)**
1. 원본은 append-only 단일 로그에 보존합니다.
2. 핸드오프는 필수 필드 스키마 + 직전 도구 결과로 구성합니다.
3. 수신 측 뷰는 필터 함수로 계산합니다.
4. 사용자 후속 입력은 스코프로 귀속합니다.
5. 권한은 서브에이전트별 allowlist와 실행 직전 재승인으로 강제합니다.

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **AutoGen (Swarm):**
  - 라우터 상태는 `SwarmManagerState.current_speaker` 문자열 하나뿐입니다.
  - 초기 발화자는 `_participant_names[0]`입니다.
  - 런타임에서 잘못된 target은 `assert`, 재개 시 잘못된 입력은 `ValueError`로 처리합니다.
  - 교훈: 한 응답에 핸드오프가 여러 개 있으면 첫 번째만 실행됩니다. 따라서 parallel tool calls를 끄십시오.
  - [코드 링크](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/teams/_group_chat/_swarm_group_chat.py#L82-L98)
- **Google ADK:**
  - 스코프 키: FC 위임은 `fc.id`, 워크플로 노드는 `'<node_name>@<run_id>'`입니다.
  - 스코프 이벤트가 없으면 fast path로 `None`을 반환하고, 역순 스캔 시 compaction 이벤트는 건너뜁니다.
  - `_stamp_event_branch_context`가 FunctionResponse에 짝 FunctionCall의 스코프를 상속시켜 고아 응답을 방지합니다.
  - 교훈: 격리는 세션 분리가 아니라 "저장소는 하나, 뷰는 여럿"으로 구현합니다.
  - [코드 링크](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L90-L132)
- **CrewAI:**
  - `_PLANNING_HISTORY_MESSAGES = 20`, `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`
  - 각 줄에 `'> '`를 붙이고 `'<'`를 이스케이프한 뒤 `<conversation_history>` 펜스로 감쌉니다.
  - `DEFAULT_STATE_TOKEN_BUDGET`은 25,000 tokens이며, 초과 시 앞뒤만 남기고 가운데를 잘라냅니다.
  - Steps와 observer에게는 이 히스토리 블록을 주지 않습니다.
  - 교훈: 상태를 넘기지 않으면 *"did the work again"*, 즉 작업이 중복됩니다.
  - [코드 링크](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L187-L224)
- **Open Deep Research:**
  - `max_concurrent_research_units` 기본값은 `5`(허용 범위 1~20)이고, `[:max]`로 슬라이싱한 나머지는 overflow로 분리합니다.
  - `research_topic`은 "at least a paragraph" 분량의 standalone 지시여야 합니다.
  - 결과는 `compressed_research`만 상위로 올라옵니다.
  - PR #134에서 v2(도구형 위임)로 전환했습니다.
  - [코드 링크](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L282-L309)
- **Deep Agents:**
  - `_FORK_EXCLUDED_STATE_KEYS = {structured_response, async_tasks, pinned_skills, SUMMARIZATION_EVENT_KEY, SUMMARIZATION_SESSION_ID_KEY, _SKILL_TOOLS_DISCLOSED_KEY, rubric}`
  - `_FORK_RECURSION_REFUSAL = 'You are a subagent and cannot delegate to another subagent.'`
  - `_REQUIRED_MIDDLEWARE`(Filesystem, SubAgent)를 제거하면 `ValueError`가 발생합니다.
  - PR [#6853](https://github.com/langchain-ai/deepagents/pull/6853): 비동기 서브에이전트 상태를 5초 타임아웃 병렬 폴링으로 확인하고, `multitask_strategy='reject'`를 씁니다. 리뷰에서 "success/출력없음" 오기록 문제가 지적됐습니다.
  - [코드 링크](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/subagents.py#L54-L93)
- **GPT Researcher / OpenAI Agents SDK:**
  - GPT Researcher:
    - `max_plan_revisions`/`max_fact_check_revisions`를 초과하면 강제 accept합니다.
    - `visited_urls`를 의도적으로 공유해 중복 스크랩을 막습니다.
    - PR #1668: dict/str 컨텍스트를 정규화한 뒤 dedup합니다.
  - OpenAI Agents SDK:
    - PR [#5954](https://github.com/openai/openai-agents-python/pull/5954): *"session keeps the original history"*, *"restored session still needs current approval"*
    - `DEFAULT_MAX_TURNS = 10`이라 핑퐁이 비용을 소모한 뒤에야 멈춥니다.
  - [코드 링크](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py#L107-L135)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
import asyncio
from dataclasses import dataclass, field
from typing import Literal, Awaitable, Callable

MAX_CONCURRENT = 5                       # ODR max_concurrent_research_units 기본값 (1~20)
HISTORY_MSGS, HISTORY_CHARS = 20, 2000   # CrewAI _earlier_turns_block 상한
RECURSION_REFUSAL = "You are a subagent and cannot delegate to another subagent."
REQUIRED_FIELDS = ("incident_time", "service", "error_code")  # 도메인 필수 키 (앱 책임)
SUB_TIMEOUT_S = 120                      # 예시값: tail latency 차단용

@dataclass
class Handoff:
    call_id: str
    task: str                                   # standalone 지시 (최소 한 문단)
    fields: dict
    tools: frozenset[str]                       # allowlist, deny-by-default
    prior_tool_results: list[str] = field(default_factory=list)  # AutoGen HandoffMessage.context
    needs_history: bool = False                 # 플래너/합성 단계만 True

Status = Literal["ok", "partial", "no_output", "rejected", "overflow", "error"]

@dataclass
class Result:
    call_id: str
    status: Status
    payload: dict | None = None

def fence_history(msgs: list[str]) -> str:
    # 과거 턴은 '지시'가 아니라 '데이터': 가짜 '## Task' 헤더나 펜스 닫기를 차단
    lines = []
    for m in msgs[-HISTORY_MSGS:]:
        lines += ["> " + ln for ln in m[:HISTORY_CHARS].replace("<", "&lt;").splitlines()]
    return "<conversation_history>\n" + "\n".join(lines) + "\n</conversation_history>"

def build_view(h: Handoff, history: list[str]) -> list[dict]:
    # 원본 로그는 수정하지 않고 '모델 입력 뷰'만 계산 (PR #5954 원칙)
    parts = [fence_history(history)] if h.needs_history else []
    parts += [f"## Task\n{h.task}", *(f"{k}: {h.fields[k]}" for k in REQUIRED_FIELDS)]
    parts += h.prior_tool_results               # LLM 요약이 아니라 코드가 결정적으로 복사
    return [{"role": "user", "content": "\n\n".join(parts)}]

async def delegate_all(calls: list[Handoff], history: list[str],
                       run_sub: Callable[..., Awaitable[dict | None]],
                       *, is_subagent: bool) -> list[Result]:
    if is_subagent:  # 재귀 위임은 예외 대신 '결과'로 거부해 루프 크래시를 방지
        return [Result(c.call_id, "rejected", {"msg": RECURSION_REFUSAL}) for c in calls]
    results, runnable = [], []
    for c in calls:
        missing = [k for k in REQUIRED_FIELDS if not c.fields.get(k)]
        if missing:  # 스키마 누락 → 송신 LLM이 재작성하도록 error 반환 (재시도 허용)
            results.append(Result(c.call_id, "error", {"missing": missing}))
        else:
            runnable.append(c)
    run, overflow = runnable[:MAX_CONCURRENT], runnable[MAX_CONCURRENT:]
    # overflow도 반드시 응답: 누락 시 supervisor가 '조사됨'으로 착각하거나 API가 거부
    results += [Result(c.call_id, "overflow", {"msg": "not executed; re-delegate"}) for c in overflow]

    async def one(c: Handoff) -> Result:
        try:
            out = await asyncio.wait_for(run_sub(build_view(c, history), c.tools), SUB_TIMEOUT_S)
        except Exception as e:  # 타임아웃/실패도 tool_call_id에 짝지어 반환
            return Result(c.call_id, "error", {"err": repr(e)})
        if not out:             # 출력 없음 ≠ 성공 (PR #6853 오기록 방지)
            return Result(c.call_id, "no_output")
        return Result(c.call_id, out.get("status", "ok"), out)

    results += await asyncio.gather(*(one(c) for c in run))
    return results  # 불변식: 입력 call_id 하나당 정확히 1개 Result

def guard_tool(name: str, allow: frozenset[str], write_tools: set[str],
               approve_now: Callable[[str], bool]) -> None:
    # 권한은 프롬프트가 아니라 레이어로 강제. 이월된 승인은 '기록'일 뿐이며 실행 직전에 재검증
    if name not in allow:
        raise PermissionError(f"{name} not in subagent allowlist")
    if name in write_tools and not approve_now(name):
        raise PermissionError(f"{name} requires current approval")
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **원본 불변 + 뷰 분리:** 모든 핸드오프 필터와 압축은 읽기 전용 뷰만 생성합니다. 필터 정책을 변경하면 과거 세션을 replay해 회귀 테스트합니다. 서브에이전트 내부 도구 호출 원본은 사람/운영 도구만 접근할 수 있는 감사 로그에 보존합니다.
- [ ] **이중 하드 리밋 + 응답 보장:** 팬아웃 동시성, 반복/수정 횟수, 위임 깊이(재귀 = 0), 같은 에이전트 쌍 간 핸드오프 횟수에 모두 코드 레벨 상한을 둡니다. 실행, 거부, overflow, 타임아웃이 모두 원래 `tool_call_id`에 대응하는 결과로 반환되어야 합니다.
- [ ] **결과 계약과 상태 구분:** 서브에이전트 출력은 스키마(`response_format`/`structured_response`)로 받고, 재조회 가능한 `ref` 포인터를 포함시킵니다. `ok / partial / no_output / unverified`를 구분해, 강제 accept나 출력 없음이 성공처럼 보이지 않게 합니다.
- [ ] **권한은 deny-by-default + 재승인:** 서브에이전트별 도구 allowlist를 런타임에서 집행하고, 그 레이어는 사용자 설정으로 제거할 수 없게 합니다(`_REQUIRED_MIDDLEWARE`처럼). 체크포인트 복원, Handoff, fork 시점마다 쓰기 도구는 현재 승인을 다시 받습니다. 목표 지표는 "승인 재사용 실행 = 0"입니다.
- [ ] **스코프·fork 누수 방어 + 관측성:**
  - 스코프에는 턴/시간 상한과 코디네이터 복귀 탈출 경로를 둡니다.
  - fork 상태 전달은 블랙리스트 대신 allowlist로 관리하고, 신규 상태 키의 기본값은 "제외"로 둡니다.
  - span에 송신자, 수신자, 전달 토큰, 필터 정책 버전, 스코프 ID를 기록합니다.
  - "핸드오프 직후 중복 도구 호출"과 "상한 도달률"에 알람을 겁니다.
