---
chapter: "08"
chapter_title: "Multi-Agent"
problem_id: "08-02"
title: "오케스트레이터가 서브에이전트에게 작업을 위임하고 결과를 통합하는 패턴"
repos: [open-deep-research, crewai, deepagents, gpt-researcher]
tags: [orchestrator, delegation, fan-out, subagent, context-isolation, result-aggregation]
---

# Chapter 08. Multi-Agent — 문제 02. 오케스트레이터가 서브에이전트에게 작업을 위임하고 결과를 통합하는 패턴

> **핵심 질문:** 에이전트 간 정보를 어떻게 공유하는가?

## 1. 발생 상황 (Problem Statement)

단일 에이전트로 다음과 같은 작업을 처리하면 한계가 금방 드러납니다.

- "A, B, C 세 벡터DB의 운영 비용과 성능을 비교해줘"
- "이 장애의 원인을 로그, 메트릭, 배포 이력에서 각각 찾아줘"

한 컨텍스트 창 안에서 하위 주제마다 검색, 스크래핑, 도구 결과가 계속 쌓이기 때문입니다. 그래서 여러 전문 서브에이전트로 일을 쪼개게 되는데, 쪼개는 순간 엔지니어는 아래 네 가지를 동시에 결정해야 합니다.

1. **위임 인터페이스:** 위임을 LLM이 호출하는 **도구(Tool)**로 모델링할지, 개발자가 미리 그려둔 **그래프 노드(Graph Node)**로 모델링할지 정해야 합니다. 도구 방식에서는 하위 작업의 개수와 분해 방식을 LLM이 정합니다. 그래프 방식에서는 코드가 정합니다.
2. **컨텍스트 이양 범위:** 서브에이전트에게 무엇을 넘길지 정해야 합니다. 태스크 설명 한 줄, 위임자가 요약한 context 문자열, 부모 대화 전체 복사, 공유 상태(State) 객체 중 하나를 고르게 됩니다.
3. **결과 통합 형식:** 서브에이전트가 돌려주는 결과를 자유 텍스트, 압축된 요약, 구조화된 JSON 중 어떤 형태로 받아 상위 히스토리에 합칠지 정해야 합니다.
4. **종료와 충돌 조정:** 재위임, 재작성, 검증 루프를 언제 멈출지, 그리고 서브에이전트끼리 같은 자료를 중복 수집하는 문제를 어떻게 막을지 정해야 합니다.

이 결정을 방치하면 다음과 같은 장애가 실제로 발생합니다.

| 방치된 결정 | 장애 양상 |
|---|---|
| 동시성 상한 없음 | 팬아웃이 수십 개로 늘어나 검색 API·LLM API 레이트 리밋에 걸리고 리소스가 고갈됨 |
| 컨텍스트 과다 이양 | 부모 히스토리 전체를 넘겨 서브에이전트마다 토큰 비용이 N배로 증가하고, 민감 정보가 유출됨 |
| 컨텍스트 과소 이양 | 태스크 한 줄만 받은 서브에이전트가 전제를 오해해 엉뚱한 조사를 수행함 |
| 재귀 위임 허용 | 서브에이전트가 또 위임하고, 그 서브에이전트가 또 위임하는 무한 체인이 생김 |
| 수정 루프 상한 없음 | writer ↔ fact_checker 루프가 LangGraph `recursion_limit`에 걸려 실행 전체가 크래시함 |
| 중복 수집 방치 | 병렬 서브에이전트들이 같은 URL을 반복 스크래핑해 비용이 낭비되고 결과에 중복이 섞임 |

이번 장에서는 네 레포가 위 결정을 각각 어떻게 내렸는지 실제 코드로 해부합니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Open Deep Research — `ConductResearch` 도구 호출을 서브그래프로 병렬 팬아웃하고, 결과를 ToolMessage로 회수

- **동작 흐름:**
  `supervisor LLM이 bind_tools([ConductResearch, ResearchComplete, think_tool])로 호출됨 (research_iterations += 1)` → `supervisor_tools가 tool_calls 중 name == 'ConductResearch'만 필터링` → `conduct_research_calls[:max_concurrent_research_units]는 실행, 나머지는 overflow로 분리` → `각 research_topic을 HumanMessage로 감싸 researcher_subgraph.ainvoke 생성` → `asyncio.gather로 병렬 실행` → `zip(tool_results, allowed_conduct_research_calls)로 tool_call_id와 짝지어 ToolMessage 생성` → `supervisor 루프로 복귀`

- **핵심 구현 디테일:**
  - **위임 스키마:** `state.py`에 Pydantic 도구 스키마로 `ConductResearch`와 `ResearchComplete`를 정의합니다. 이 중 `ConductResearch.research_topic`은 필드 설명에서 "at least a paragraph" 분량의 상세 지시를 요구합니다. 서브에이전트가 부모 컨텍스트를 전혀 보지 못하기 때문에, 위임 메시지 자체가 자기완결적(standalone)이어야 하기 때문입니다.
  - **동시성 가드:** `max_concurrent_research_units`의 기본값은 `5`이고 허용 범위는 `1`부터 `20`까지입니다. LLM이 ConductResearch를 8번 호출하더라도 앞의 5개만 실행되고 나머지 3개는 overflow로 분리됩니다. 다만 overflow가 이후 어떻게 처리되는지는 제공된 코드 범위에서 확인되지 않습니다.
  - **결과 통합:** 서브그래프 결과는 원래 호출의 `tool_call_id`를 가진 `ToolMessage`로 supervisor 히스토리에 다시 들어갑니다. 따라서 supervisor 입장에서 서브에이전트는 "응답이 긴 도구"와 같습니다. 아키텍처 요약에 따르면 서브에이전트는 종료할 때 compress 프롬프트로 정제한 `compressed_research`만 반환합니다. 즉 원문은 상위로 올라오지 않습니다.
  - **루프 종료:** `research_iterations` 카운터와 하드 리밋(`max_researcher_iterations`, `max_react_tool_calls`), `think_tool` 기반 반성, `ResearchComplete` 도구 호출이 함께 종료를 통제합니다.
  - **분해 가이드:** `lead_researcher_prompt`의 `<Scaling Rules>`가 질문 유형별 서브에이전트 수를 안내합니다.

- **실제 구현 코드:**
  - [deep_researcher.py (L178-L223)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L178-L223): supervisor의 도구 바인딩과 `research_iterations` 증가
  - [deep_researcher.py (L282-L309)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L282-L309): 필터링, 상한 슬라이싱, `asyncio.gather`, ToolMessage 생성
  - [state.py (L15-L22)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/state.py#L15-L22): `ConductResearch` / `ResearchComplete` 스키마
  - [prompts.py (L123-L136)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/prompts.py#L123-L136): `<Scaling Rules>`

- **장점 / 단점 / 적용하기 좋은 상황:**
  - **장점:**
    - 하위 작업의 수와 분해 방식을 LLM이 동적으로 결정합니다.
    - 비교형 질문(A vs B vs C)을 병렬로 처리해 벽시계 시간을 줄입니다.
    - 코드 레벨 상한이 레이트 리밋을 방어합니다.
  - **단점:**
    - `gather` 특성상 가장 느린 서브에이전트가 한 반복 전체의 지연을 결정합니다(tail latency).
    - 서브에이전트끼리 서로의 작업을 볼 수 없어 중복 조사가 생길 수 있습니다.
    - overflow 호출은 즉시 실행되지 않습니다.
  - **적합한 상황:** 질문을 서로 겹치지 않는 하위 주제로 명확히 쪼갤 수 있는 비교·다면 분석형 리서치.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `deep_researcher.py` L0290 주석: *"Limit concurrent research units to prevent resource exhaustion"*
    - `configuration.py` L0073: *"with more concurrency, you may run into rate limits."*
    - `prompts.py` L0105: *"Bias towards single agent - Use single agent for simplicity unless the user request has clear opportunity for parallelization"*
    - PR #134는 기존 Workflow 방식과 Multi-Agent 방식을 legacy로 옮기고 v2 agent를 추가했습니다. 다만 PR 본문에 구체적인 설계 논의는 없습니다.
  - 🧠 **AI 코드 추론:**
    - "몇 개로, 어떻게 쪼갤지"는 LLM(확률적 판단)에 맡기고 "최대 몇 개까지 실행할지"는 코드 슬라이싱(결정적 가드)에 맡기는 **이중 통제 구조**로 보입니다.
    - 프롬프트로 단일 에이전트 쪽에 편향을 거는 것은 불필요한 팬아웃 비용을 억제하려는 비용·품질 트레이드오프로 추론됩니다.
    - 결과를 ToolMessage로 되돌리는 선택 덕분에 supervisor가 기존 ReAct 루프 그대로 결과를 읽고 재위임할 수 있습니다. 위임 메커니즘을 위한 별도 통합 로직이 필요 없습니다.

---

### 해결 방식 B. CrewAI — `task / context / coworker` 3필드의 명시적 핸드오프와 역할별로 차등화된 컨텍스트 주입

- **동작 흐름:**
  `allow_delegation=True인 에이전트에 AgentTools가 위임 도구 제공` → `LLM이 'Delegate work to coworker'를 호출(task, context, coworker)` → `_get_coworker로 대상 에이전트 해석` → `_execute로 실행 후 문자열 결과 반환` → `실행기는 track_delegation_if_needed로 위임 추적` → `실행기 내부에서 플래너와 최종 합성 단계만 이전 턴 인용 블록을 받고, 개별 단계와 observer는 요청과 계획만 받음`

- **핵심 구현 디테일:**
  - **위임 스키마:** `DelegateWorkToolSchema`는 `task`, `context`, `coworker` 세 필드를 모두 필수로 요구합니다. 서브에이전트(coworker)가 받는 정보는 위임자 LLM이 직접 작성한 `context` 문자열이 전부입니다. 부모의 전체 대화는 넘어가지 않습니다.
  - **플래너 전용 이전 턴 블록 (`_earlier_turns_block`):**
    - `_PLANNING_HISTORY_MESSAGES = 20`: 최근 20개 메시지만 포함합니다.
    - `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`: 메시지당 2000자로 자릅니다.
    - 각 줄을 `> `로 인용하고 `<`를 이스케이프한 뒤 `<conversation_history>` 펜스로 감쌉니다.
    - 이렇게 하면 과거 턴 안에 "## Task" 같은 가짜 헤더가 들어 있어도 지시문으로 해석되지 않습니다.
  - **앱 데이터 블록 (`_application_data_block`):** 앱이 첨부한 데이터를 `DEFAULT_STATE_TOKEN_BUDGET`(docstring 기준 25,000 tokens) 안에 맞춥니다. 예산을 넘으면 **앞과 뒤만 남기고** 가운데를 잘라 인용합니다.
  - **계층 프로세스:** `Crew.manager_llm` / `manager_agent`를 설정하면 hierarchical 프로세스에서 매니저가 위임을 담당합니다.

- **실제 구현 코드:**
  - [delegate_work_tool.py (L8-L30)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/tools/agent_tools/delegate_work_tool.py#L8-L30): `DelegateWorkToolSchema` / `DelegateWorkTool._run`
  - [agent_executor.py (L187-L224)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L187-L224): `_earlier_turns_block`
  - [agent_executor.py (L248-L287)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L248-L287): `_application_data_block`
  - [crew.py (L278-L286)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/crew.py#L278-L286): `manager_llm` / `manager_agent`

- **장점 / 단점 / 적용하기 좋은 상황:**
  - **장점:**
    - 서브에이전트 컨텍스트가 위임자가 요약한 context로만 구성되어 깨끗하게 유지됩니다.
    - 인용과 펜싱으로 프롬프트 인젝션을 구조적으로 차단합니다.
    - 단계 실행이 과거 대화에 끌려가지 않고 계획에 집중합니다.
  - **단점:**
    - 위임 품질이 위임자 LLM이 쓴 `context` 문자열 하나에 전적으로 달려 있습니다.
    - 결과가 문자열로만 반환되어 구조화된 통합(병합, 투표, 충돌 검출)이 어렵습니다.
    - 2000자 절단으로 긴 이전 턴의 정보가 손실될 수 있습니다.
  - **적합한 상황:** 역할이 뚜렷한 에이전트들이 매니저 → 작업자 계층으로 작업을 주고받는 크루 구성.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `agent_executor.py` L0198-L0201: *"The turns are data, not instructions ... so no turn can form a ## Task section or close the fence. Steps and the observer never get this block"*
    - `agent_executor.py` L0187-L0189: 플래너는 요청을 메시지 리스트가 아닌 텍스트로 보기 때문에 이전 턴을 추가하되 *"Capped"* 처리합니다.
    - `agent_executor.py` L0256-L0257: 앱 데이터 블록이 없으면 *"a plan could not use what the state kept and did the work again"*. 즉 블록이 없을 때 플래너가 이미 상태에 있는 결과를 몰라 같은 작업을 반복했다는 문제 인식이 주석에 남아 있습니다.
    - 위임 패턴 자체에 대한 Issue/PR은 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - 플래너, 단계, observer, 합성 단계에 컨텍스트를 **역할별로 차등 주입**하는 것은 서브태스크 격리와 토큰 절약을 동시에 노린 설계로 보입니다.
    - 위임을 일반 도구 호출로 모델링하면 기존 도구 루프, 훅, 이벤트를 그대로 재사용할 수 있습니다. 그 대가로 위임 프로토콜이 자유 텍스트에 머무는 트레이드오프가 생깁니다.
    - 25,000 토큰 예산에서 "앞뒤 보존" 절단을 택한 것은, 데이터의 헤더(스키마나 맥락)와 꼬리(최신 상태)가 가운데보다 중요하다는 가정으로 추론됩니다.

---

### 해결 방식 C. Deep Agents — `task` 도구 + `isolated` / `fork` 두 가지 컨텍스트 모드로 이양 범위를 선언적으로 제어

- **동작 흐름:**
  `부모가 task(description, subagent_type) 호출` → `isolated(기본값): 태스크 설명만 담은 HumanMessage로 서브에이전트 초기 상태 구성` / `fork: _fork_messages로 부모 메시지 복사 후 _FORK_EXCLUDED_STATE_KEYS를 제외해 상태 구성` → `fork 모드는 시스템 프롬프트를 부모와 동일하게 유지하고, 서브에이전트 지시는 _FORK_INSTRUCTIONS_KEY로 히스토리 뒤 태스크 메시지에 포함` → `실행 완료 후 structured_response가 있으면 JSON 직렬화, 없으면 마지막 AIMessage 텍스트 추출` → `서브에이전트 안에서 task를 다시 호출하면 _FORKED_CONTEXT_KEY를 감지해 _FORK_RECURSION_REFUSAL 반환`

- **핵심 구현 디테일:**
  - **`_FORK_EXCLUDED_STATE_KEYS`:** `{structured_response, async_tasks, pinned_skills, SUMMARIZATION_EVENT_KEY, SUMMARIZATION_SESSION_ID_KEY, _SKILL_TOOLS_DISCLOSED_KEY, rubric}`. 부모 전용 상태가 fork로 새어 들어가지 않도록 막는 목록입니다. 특히 이전 `structured_response`를 빼는 이유는, 부모가 갖고 있던 구조화 응답이 fork의 결과로 오인되는 것을 막기 위해서입니다.
  - **`_FORK_INSTRUCTIONS_KEY = '_deepagents_fork_instructions'`:** 시스템 메시지를 바꾸면 그 차이가 히스토리 *앞*에 위치하게 되어 프롬프트 캐시 프리픽스가 깨집니다. 그래서 지시를 히스토리 *뒤*에 붙입니다.
  - **`_FORKED_CONTEXT_KEY = '_deepagents_forked_context'`와 `_FORK_RECURSION_REFUSAL = 'You are a subagent and cannot delegate to another subagent.'`:** 재귀 위임을 하드 차단합니다. 거부 메시지를 도구 결과로 반환하기 때문에 실행이 크래시하지 않습니다.
  - **필수 미들웨어 보호:** `_REQUIRED_MIDDLEWARE`가 `FilesystemMiddleware`와 `SubAgentMiddleware`를 필수로 지정합니다. 이 둘을 제거하면 `ValueError`가 발생합니다.
  - **`SubAgent` 선언 스펙:** `mode`, `permissions`, `response_format`, `system_prompt`를 선언적으로 지정하며, fork 모드에서의 동작이 docstring에 상세히 문서화되어 있습니다.

- **실제 구현 코드:**
  - [subagents.py (L54-L93)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/subagents.py#L54-L93): fork 관련 상수 4종
  - [subagents.py (L122-L275)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/subagents.py#L122-L275): `SubAgent` 선언 스펙
  - [graph.py (L283-L310)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/graph.py#L283-L310): `_REQUIRED_MIDDLEWARE` 계열

- **장점 / 단점 / 적용하기 좋은 상황:**
  - **장점:**
    - isolated 모드로 컨텍스트 오염을 완전히 차단합니다.
    - fork 모드에서 시스템 프롬프트를 바꾸지 않아 부모의 캐시 프리픽스를 재사용합니다.
    - 재귀 위임을 원천 차단합니다.
    - `structured_response`로 타입이 있는 결과를 반환할 수 있습니다.
  - **단점:**
    - fork 모드는 부모 히스토리를 통째로 복사하므로 서브에이전트 컨텍스트가 비대해집니다.
    - 선언적 fork로는 비동기 태스크를 시작할 수 없어 `AsyncSubAgentMiddleware`와 함께 쓸 수 없습니다.
    - isolated 모드에서는 태스크 설명만으로 정보가 부족할 수 있습니다.
  - **적합한 상황:**
    - 독립 태스크를 전문 서브에이전트에 맡길 때는 isolated.
    - 부모가 쌓은 맥락을 이어받아 심화 작업을 할 때는 fork.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `subagents.py` L65-73 주석: *"The summarization event is folded into the fork's messages instead. Dropping the session ID lets the subagent generate its own, and dropping a prior structured response ensures it cannot be mistaken for the fork's result."*
    - `subagents.py` L82-89 주석: *"create_deep_agent gives a fork the parent's system prompt unchanged and moves the fork's own instructions here ... Changing the system message would put the difference ahead of the history and stop the fork from reusing the parent's cached prompt prefix."*
    - PR #6853(비동기 서브에이전트 상태 통지)는 3장에서 자세히 다룹니다.
  - 🧠 **AI 코드 추론:**
    - fork 설계의 최우선 동기는 **프롬프트 캐시 재사용을 통한 비용과 지연 절감**으로 보입니다.
    - `_REQUIRED_MIDDLEWARE` 보호는 `task` 도구 핸들러가 두 미들웨어에 의존하고, permissions 강제(보안)가 FilesystemMiddleware를 거쳐야 하기 때문으로 추론됩니다.
    - "fork는 히스토리 복사 + 상태 키 블랙리스트"라는 구조는 **기본은 복사하고 위험한 것만 뺀다**는 방침입니다. 따라서 새 상태 키가 추가될 때마다 블랙리스트를 갱신해야 하는 유지보수 부담이 생깁니다.

---

### 해결 방식 D. GPT Researcher — LangGraph 편집국 그래프 노드 + 상한 있는 human / fact-check 수정 루프 + 공유 `visited_urls`

- **동작 흐름:**
  `browser(run_initial_research)` → `planner(editor.plan_research)` → `human(review_plan)` → `_route_human_feedback: 'revise'면 planner로 복귀, max_plan_revisions 초과 시 'accept' 강제` → `researcher(editor.run_parallel_research)가 섹션별 병렬 리서치` → `writer` → `fact_checker` → `_route_fact_check: 'revise'면 writer로 복귀, max_fact_check_revisions 초과 시 visualizer로 강제 진행` → `visualizer` → `publisher` → `END`

- **핵심 구현 디테일:**
  - **위임 구조:** `ChiefEditorAgent`가 Researcher, Editor, Writer, FactChecker, Visualizer, Publisher, Human을 `StateGraph(ResearchState)`의 **노드**로 등록합니다. 에이전트 사이의 정보 전달은 도구 결과가 아니라 **공유 상태 `ResearchState`**를 통해 이뤄집니다. 위임의 순서와 분기는 LLM이 아니라 코드(조건부 엣지)가 결정합니다.
  - **상한 처리:** `DEFAULT_MAX_PLAN_REVISIONS`와 `DEFAULT_MAX_FACT_CHECK_REVISIONS`, 그리고 task 설정의 `max_plan_revisions`(예시 값 3)로 상한을 둡니다. 상한을 넘으면 예외를 잡아 'accept'로 변환하므로 LangGraph 기본 `recursion_limit`에 걸려 죽지 않습니다. 체크포인트 스레드는 `thread_id=task_id`입니다.
  - **detailed report 경로의 계층 위임:** 상위 `GPTResearcher`가 하위 리서처에게 넘기는 것은 두 가지뿐입니다.
    - `parent_query`: 프롬프트에서 task를 `parent_query - question` 형태로 합성하는 데 쓰입니다.
    - 공유 `visited_urls` set: `conduct_research`에서 일부러 초기화하지 않아, 이미 스크랩한 URL을 다시 가져오지 않습니다.

- **실제 구현 코드:**
  - [orchestrator.py (L65-L105)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py#L65-L105): 노드 등록과 조건부 엣지
  - [orchestrator.py (L107-L135)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py#L107-L135): `_route_human_feedback` / `_route_fact_check`
  - [agent.py (L3-L17)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agent.py#L3-L17): `max_sections`, `max_plan_revisions`, `guidelines` 예시
  - [researcher.py (L147-L151)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py#L147-L151): `visited_urls`를 초기화하지 않는 부분
  - [prompts.py (L231-L237)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/prompts.py#L231-L237): `parent_query` 결합

- **장점 / 단점 / 적용하기 좋은 상황:**
  - **장점:**
    - 흐름이 그래프로 고정되어 시각화, 노드 교체, 디버깅이 쉽습니다.
    - 재계획 루프와 검증 루프가 모두 상한을 가져 무한 루프와 크래시를 방지합니다.
    - `visited_urls` 공유로 중복 수집을 제거합니다.
  - **단점:**
    - 상한에 도달하면 팩트체크에 실패한 상태로도 진행하므로 품질 보장이 약해집니다.
    - 공유 상태 기반이라 에이전트별 컨텍스트 격리가 명시적으로 다뤄지지 않습니다.
    - 분해 구조가 고정되어 질문에 따라 유연하게 바뀌지 않습니다.
  - **적합한 상황:** 섹션 단위 병렬 리서치, 사람의 계획 승인, 팩트체크가 필수인 장문 리포트 파이프라인.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `orchestrator.py` L108-112 docstring: 상한을 넘으면 예외를 accept로 처리해 LangGraph 기본 recursion_limit에서 죽지 않고 리서치를 계속 진행하게 합니다.
    - `researcher.py` L147-150 주석: detailed 리포트는 누적된 URL을 각 하위 주제 리서처에 넘기므로, 이미 스크랩한 URL을 다시 가져오지 않도록 `visited_urls`를 지우지 않습니다.
    - PR #1668: MCP의 dict 컨텍스트와 문자열 컨텍스트를 정규화한 뒤 중복을 제거하자는 제안입니다(3장 참조).
  - 🧠 **AI 코드 추론:**
    - 수정 루프의 상한을 '실패'가 아닌 '수용'으로 처리한 것은 **완전성보다 결과물 산출을 우선**한 트레이드오프로 보입니다.
    - 하위 리서처에게 전체 컨텍스트 대신 `parent_query`와 URL 집합만 넘겨 하위 컨텍스트를 가볍게 유지합니다. 대신 상위 맥락의 세부 정보는 손실됩니다.
    - 공유 mutable set을 동시에 실행되는 하위 리서처가 변경하므로 경쟁 조건의 여지가 있습니다.

---

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Deep Agents PR #6853 — 비동기 서브에이전트 결과를 부모에게 "어떻게 알릴 것인가"

```mermaid
flowchart LR
  A["문제: 비동기 태스크 완료·실패·일시정지가 부모에 통지 안 됨"] --> B["기존 한계: 사용자가 직접 상태를 물어봐야 앎"]
  B --> C["대안: 부모가 실행 전·모델 호출 전·최종 답변 후 미완료 태스크 병렬 폴링 (5초 타임아웃)"]
  C --> D["채택 PR #6853: notifier 미들웨어 자동 부착, multitask_strategy='reject'"]
  D --> E["남은 한계: 원격 서브에이전트는 풀 방식만 가능, threads.get 실패 시 success로 오기록"]
```

- 🔗 [PR #6853 — feat(sdk): tell the main agent about async subagent status updates](https://github.com/langchain-ai/deepagents/pull/6853)
- 📌 **개발자 직접 근거:**
  - **문제:** 완료, 실패, 일시정지된 비동기 태스크가 부모 에이전트에 통지되지 않아 사용자가 직접 상태를 물어봐야만 알 수 있었습니다.
  - **결정:** 부모가 각 실행 시작 전, 모델 호출 전, 최종 답변 후에 미완료 태스크를 **병렬 폴링(5초 타임아웃)**합니다. 서브에이전트가 완료되면 부모 스레드에서 새 실행을 시작하는 내부 notifier 미들웨어를 `create_deep_agent`에 자동으로 부착합니다. `multitask_strategy='reject'`로 유휴 또는 오류 상태인 부모만 깨웁니다.
  - **남은 한계(injuly0 코멘트):**
    - 원격 배포된 서브에이전트는 부모 스레드 ID만 받기 때문에 풀(pull) 방식만 가능합니다.
    - `runs.get`은 성공했는데 `threads.get`이 실패하면 "success / 출력 없음"으로 기록되어 이후 자동 체크에서 제외될 수 있습니다.
- 🧠 **AI 코드 추론:**
  - 동기 위임(A·B·C 방식)에서는 "결과 통합 시점"이 도구 호출 반환 시점이라 자명합니다. 반면 비동기 위임에서는 **결과 도착을 부모가 인지하는 것 자체가 별도의 설계 문제**가 됩니다.
  - `reject` 전략은 부모가 이미 실행 중일 때 동시 실행이 겹쳐 상태가 경합하는 것을 막는 보수적인 선택으로 보입니다.
  - 남은 한계 두 번째 항목은 **"부분 실패를 성공으로 오기록"**하는 전형적인 분산 시스템 실패 모드입니다. 결과 통합 계층에서 "출력 없음 = 실패 의심"으로 다루는 방어 로직이 필요해 보입니다.

### 3-2. GPT Researcher PR #1668 — 하위 리서처 결과를 상위로 통합할 때의 형식 충돌

```mermaid
flowchart LR
  A["Issue #1667: Detailed Report에서 중복 제거 오류"] --> B["원인: MCP의 dict 컨텍스트와 문자열 컨텍스트 혼재"]
  B --> C["대안: 중복 제거 전 hashable 문자열로 정규화"]
  C --> D["PR #1668 충돌 해결 후 메인테이너 긍정 검토"]
  D --> E["남은 한계: 새 retriever 형식 추가 시 재발 가능"]
```

- 🔗 [PR #1668 — Fix: Add context normalization for dict and string formats](https://github.com/assafelovic/gpt-researcher/pull/1668)
- 📌 **개발자 직접 근거:**
  - **문제:** Detailed Report를 생성할 때 MCP에서 온 dict 컨텍스트와 다른 경로의 문자열 컨텍스트가 섞여 중복 제거가 깨졌습니다(#1667).
  - **결정:** 중복 제거 전에 두 형식을 일관된 hashable 문자열로 정규화하는 방식을 채택했습니다. 충돌을 해결한 뒤 메인테이너가 긍정적으로 검토했습니다.
- 🧠 **AI 코드 추론:**
  - 결과 통합 단계에 **스키마 계약이 없으면**, 서브에이전트나 retriever가 하나 추가될 때마다 상위 병합 로직이 깨집니다.
  - 이는 CrewAI의 "결과는 문자열" 방식, Deep Agents의 `structured_response` JSON 직렬화 방식과 비교할 때 핵심 차별 지점입니다. 정규화는 사후 처방이고, 구조화된 응답 스키마는 사전 처방입니다.

### 3-3. Open Deep Research PR #134 — v2 아키텍처 전환

```mermaid
flowchart LR
  A["기존: Workflow 방식과 Multi-Agent 방식 병존"] --> B["PR #134: 두 방식을 legacy로 이동"]
  B --> C["v2 Deep Research agent 추가"]
  C --> D["한계: PR 본문에 구체적 설계 논의 없음"]
```

- 🔗 [PR #134 — Add V2 Deep Research Agent](https://github.com/langchain-ai/open_deep_research/pull/134)
- 📌 **개발자 직접 근거:** 기존 두 접근을 legacy 폴더로 옮기고 v2 agent를 추가했습니다(PR 본문 기준). 설계를 바꾼 이유는 본문에 명시되어 있지 않습니다.
- 🧠 **AI 코드 추론:** 현재 v2의 구조는 supervisor가 도구 호출로 위임하고 서브그래프가 병렬 실행되며 결과가 압축되어 돌아오는 형태입니다. 이로 미루어 v2는 고정 Workflow의 예측 가능성과 Multi-Agent의 유연성을 "도구형 위임 + 코드 상한"으로 절충한 결과로 보입니다. 다만 이는 PR 근거가 아닌 추론입니다.

### 3-4. CrewAI

- 📌 **개발자 직접 근거:** 위임과 결과 통합에 대해서는 수집된 PR/Issue 데이터에 명시적 언급이 없습니다. 코드 주석(2장 B)이 유일한 근거입니다.
- **추가 조사 키워드 제안:**
  - `DelegateWorkTool context missing`
  - `hierarchical process manager delegation loop`
  - `allow_delegation infinite`
  - `_earlier_turns_block prompt injection`
  - `state_token_budget`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Open Deep Research | CrewAI | Deep Agents | GPT Researcher |
|---|---|---|---|---|
| 핵심 메커니즘 | `ConductResearch` 도구 → `researcher_subgraph` 병렬 팬아웃 | `DelegateWorkTool`(task / context / coworker) 핸드오프 | `task` 도구 + `isolated` / `fork` 모드 | `StateGraph` 노드 + 조건부 엣지 수정 루프 |
| 위임 인터페이스 | Tool (LLM이 분해) | Tool (LLM이 대상 지정) | Tool (LLM이 `subagent_type` 지정) | Graph Node (코드가 순서 고정) |
| 컨텍스트 이양 범위 | `research_topic` 한 문단 (standalone) | 위임자가 쓴 `context` 문자열 | isolated: 태스크만 / fork: 부모 히스토리 복사 − 제외 키 | 공유 `ResearchState`, 하위는 `parent_query` + `visited_urls` |
| 판단 기준 / 트리거 | supervisor LLM의 도구 호출, `<Scaling Rules>` | 위임 권한(`allow_delegation=True`)이 있는 에이전트의 LLM 판단 | 부모 LLM 판단, 모드는 `SubAgent` 선언으로 고정 | `_route_human_feedback` / `_route_fact_check` 분기 |
| 처리 시점 | supervisor 반복마다, `asyncio.gather`로 동기 대기 | 도구 호출 시 동기 실행 | 동기(`SubAgentMiddleware`) + 비동기(`AsyncSubAgentMiddleware` + notifier 폴링) | 그래프 단계별, researcher 노드는 섹션 병렬 |
| 결과 통합 형식 | `compressed_research` → `ToolMessage(tool_call_id)` | 문자열 | `structured_response` JSON 또는 마지막 AIMessage 텍스트 | 상태 필드 갱신 (컨텍스트는 정규화 후 중복 제거) |
| 원본 재참조 가능 여부 | 불가 (압축본만 상위에 전달) | 불가 (요약 context와 문자열 결과만 전달) | fork는 부모 원본 접근 가능, 결과는 최종 응답만 전달 | 공유 상태라 상위 노드가 참조 가능 |
| 폭주 방어 | `max_concurrent_research_units = 5`(1–20), 반복 하드 리밋 | 이전 턴 20개 × 2000자, 25,000 토큰 예산 | `_FORK_RECURSION_REFUSAL`로 재귀 차단 | `max_plan_revisions` / `max_fact_check_revisions` → 강제 accept |
| 추가 LLM 호출 비용 | 서브에이전트 N개 + 압축 호출 + supervisor 재추론 | 위임 1회당 coworker 실행 1회 + 위임자 재추론 | isolated는 저비용, fork는 히스토리만큼 입력 토큰 증가(캐시로 일부 상쇄) | 노드 수 × 수정 루프 횟수 (상한 내) |
| 예상 위험 / 실패 모드 | 레이트 리밋, 중복 조사, tail latency, overflow 미실행 | context 누락에 따른 전제 오해, 구조화 통합 불가 | fork를 통한 민감 정보 유출, 권한 누락, 비동기 완료의 오기록 | 강제 accept로 미검증 리포트가 성공처럼 보임, 공유 set 경쟁 조건 |

**아키텍처 선택 가이드 (If-Then):**

1. **질문마다 분해 구조가 달라지는가?**
   - Yes(비교형, 탐색형 리서치)라면 **Tool형 위임**(Open Deep Research, Deep Agents isolated)을 택합니다. 반드시 코드 레벨 동시성 상한을 함께 둡니다.
   - No(리포트 섹션 → 작성 → 검증처럼 절차가 고정)라면 **Graph Node형**(GPT Researcher)을 택합니다. 감사 가능성과 재현성이 높습니다.
2. **서브에이전트가 부모가 쌓은 맥락(코드 베이스 탐색 결과, 사용자 선호, 이전 결정 등)을 반드시 알아야 하는가?**
   - Yes라면 Deep Agents의 **fork 모드**를 택합니다. 이때 시스템 프롬프트를 바꾸지 말고 지시를 히스토리 뒤에 붙여 캐시 프리픽스를 보존합니다. 부모 전용 상태는 제외 키 목록으로 차단하되, 새 상태 키가 추가될 때 목록을 함께 갱신하는 절차를 둡니다.
   - No라면 **isolated 모드**나 Open Deep Research식 **standalone 위임 메시지**를 택합니다. 위임 스키마의 필드 설명에 "자기완결적으로, 최소 한 문단"과 같은 작성 요건을 강제합니다.
3. **상위에서 결과를 기계적으로 병합, 투표, 충돌 검출해야 하는가?**
   - Yes라면 Deep Agents의 `structured_response`처럼 **응답 스키마를 사전 계약**으로 둡니다. GPT Researcher PR #1668과 같은 사후 정규화는 형식이 하나 늘 때마다 다시 깨집니다.
   - No라면, 즉 사람이나 supervisor LLM이 읽고 판단하는 것으로 충분하다면 **압축 텍스트 + ToolMessage 회수**(Open Deep Research)가 가장 단순합니다.
4. **서브에이전트 실행이 수 분 이상 걸리거나 부모 대화와 병행되어야 하는가?**
   - Yes라면 **비동기 위임 + 완료 통지**(Deep Agents PR #6853)를 택합니다. 이 경우 "출력 없음"을 성공이 아니라 **실패 의심**으로 분류하는 방어 로직을 반드시 추가합니다.
   - No라면 동기 `gather`로 충분합니다. 대신 서브에이전트별 타임아웃을 두어 tail latency를 끊습니다.
5. **수정 루프가 상한에 도달했을 때 미검증 결과를 내보내도 되는가?**
   - 산출 우선(초안, 내부 리포트)이라면 GPT Researcher처럼 **강제 accept**를 쓰되, 결과물에 "검증 미완료" 플래그를 남깁니다.
   - 품질 필수(고객 대면, 규제 문서)라면 상한 도달을 **명시적 실패 또는 사람 에스컬레이션**으로 처리합니다.
6. **위임자에게 이전 대화나 앱 데이터를 다시 주입하는가?**
   - Yes라면 CrewAI처럼 **인용 + 이스케이프 + 펜싱**으로 "데이터는 지시가 아니다"를 구조적으로 보장하고, 메시지 수·문자 수·토큰 예산 상한을 함께 둡니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오: 사내 장애 원인 분석(RCA) 에이전트

1장에서 예로 든 "이 장애의 원인을 로그, 메트릭, 배포 이력에서 각각 찾아줘"를 그대로 실험 대상으로 삼습니다.

- **입력:** 장애 티켓 1건(알림 시각, 영향 서비스, 증상 설명)
- **도구:** 로그 검색 API, 메트릭 쿼리 API(시계열), 배포 이력 조회 API, 런북 검색
- **출력:** 근본 원인 가설 Top-3, 각 가설의 근거(로그 라인·메트릭 구간·배포 ID 인용), 권장 조치
- **평가셋:** 과거 포스트모템이 작성된 장애 60건. 포스트모템의 확정 원인을 정답 레이블로 사용합니다.
- **이 도메인이 좋은 실험 대상인 이유:**
  - 하위 조사(로그 / 메트릭 / 배포)가 비교적 명확히 분리되어 팬아웃 효과를 측정하기 좋습니다.
  - 반대로 "배포 직후 에러율 급증"처럼 **하위 결과끼리 교차해야 원인이 드러나는** 사례가 많아, 컨텍스트 격리의 부작용도 함께 드러납니다.
  - 로그 원문이 매우 길어 단일 컨텍스트로는 토큰 한도에 걸리기 쉽습니다.

### 5-2. 실험군 설계

| 실험군 | 구성 | 참조 패턴 |
|---|---|---|
| **A. Baseline** | 단일 ReAct 에이전트가 모든 도구를 직접 호출. 컨텍스트 한도 초과 시 오래된 도구 결과부터 절단 | — |
| **B. Tool형 팬아웃 + 압축 회수** | supervisor가 `Investigate(topic, scope)` 도구로 서브에이전트를 동적 생성. 동시성 상한 3, 각 서브에이전트는 isolated 컨텍스트에서 조사 후 압축 요약만 ToolMessage로 반환 | Open Deep Research, Deep Agents isolated |
| **C. Graph Node형 고정 파이프라인** | `triage → (logs ∥ metrics ∥ deploys) → correlator → verifier → reporter` 고정 그래프. 공유 상태에 결과 축적, verifier ↔ correlator 수정 루프 상한 2회 | GPT Researcher |
| **D. 하이브리드** | C의 그래프 골격을 유지하되 ① 각 조사 노드 내부에서 B식 도구형 팬아웃 허용(상한 3, 재귀 위임 금지) ② 모든 서브에이전트가 **구조화 응답 스키마**로 반환 ③ 조사 노드 간 공유 dedup 집합(쿼리 해시·로그 구간) ④ correlator만 fork 모드로 앞선 조사 히스토리 전체 접근 ⑤ 상한 도달 시 강제 accept 대신 `unverified` 플래그 | 네 레포 조합 |

D에서 서브에이전트가 반환하는 구조화 결과는 아래와 같은 계약을 가정합니다(실험용 설계 예시이며 특정 레포 코드가 아닙니다).

```python
from pydantic import BaseModel, Field
from typing import Literal

class Evidence(BaseModel):
    source: Literal["log", "metric", "deploy", "runbook"]
    ref: str = Field(description="로그 쿼리 ID, 메트릭 패널+시간 구간, 배포 ID 등 재조회 가능한 참조")
    excerpt: str = Field(max_length=500)

class Finding(BaseModel):
    hypothesis: str
    confidence: float = Field(ge=0, le=1)
    evidence: list[Evidence]
    status: Literal["ok", "partial", "no_output"]  # PR #6853의 '출력 없음=성공' 오기록을 방지
```

- 🧠 **AI 코드 추론:** `ref` 필드를 강제하는 이유는 B·D의 압축 회수가 "원본 재참조 불가"라는 약점(4장 비교표)을 갖기 때문입니다. 압축은 하되 **원본으로 돌아갈 포인터는 남긴다**는 절충입니다.

### 5-3. 측정 지표

| 범주 | 지표 | 측정 방법 |
|---|---|---|
| 품질 | Top-1 / Top-3 원인 정확도 | 포스트모템 확정 원인과 일치 여부(LLM-judge + 엔지니어 2인 샘플 검수) |
| 품질 | 근거 정밀도 | 인용된 `ref`를 재조회했을 때 실제로 주장을 뒷받침하는 비율 |
| 품질 | 교차 원인 탐지율 | "배포 + 메트릭" 등 두 소스 이상을 결합해야 하는 장애 부분집합에서의 정확도 |
| 비용 | 장애 1건당 총 입력/출력 토큰, 캐시 적중 토큰 비율 | LLM 호출 로그 집계 |
| 지연 | 벽시계 시간 p50 / p95 | 트레이스 기준. p95는 tail latency 영향 확인용 |
| 안정성 | 레이트 리밋 오류 수, 크래시(recursion limit 등) 수 | 오류 로그 |
| 효율 | 중복 조회 비율 | 동일 쿼리 해시 / 전체 도구 호출 |
| 통제 | 상한 도달률, 재귀 위임 시도 횟수, `unverified` 출력 비율 | 카운터 |

### 5-4. 검증 가설

- **H1 (팬아웃 효과):** B는 A 대비 Top-3 정확도가 높고 p50 지연이 짧지만, p95 지연은 A와 비슷하거나 더 나쁠 것이다. → 가장 느린 조사(대형 로그 검색)가 `gather` 반복 전체를 붙잡기 때문입니다.
- **H2 (격리의 부작용):** B는 **교차 원인 탐지율**에서 C·D보다 낮을 것이다. → isolated 서브에이전트는 서로의 발견을 보지 못하고, supervisor는 압축본만 보기 때문입니다.
- **H3 (구조화 계약):** D는 B 대비 근거 정밀도가 높고, 결과 병합 단계의 파싱·중복 오류가 0에 가까울 것이다. → PR #1668과 같은 형식 충돌을 스키마로 사전 차단하기 때문입니다.
- **H4 (dedup과 비용):** D는 공유 dedup 집합 덕분에 C 대비 중복 조회 비율과 토큰 비용이 낮을 것이다. 다만 correlator의 fork는 입력 토큰을 늘리므로, 캐시 적중률이 일정 수준 이하이면 순이득이 사라질 수 있다.
- **H5 (상한 정책):** C의 강제 accept 대비 D의 `unverified` 플래그 방식은 정확도 자체는 같지만, **오답이 확신 있게 보고되는 비율**(잘못된 Top-1이 `ok` 상태로 나간 비율)을 낮출 것이다.

- **판정 규칙:** D가 B 대비 Top-3 정확도 +5%p 이상, 토큰 비용 +30% 이내, p95 지연 +20% 이내를 동시에 만족하면 D를 채택합니다. 교차 원인이 전체 장애의 20% 미만인 조직이라면 더 단순한 B를 채택하는 것이 합리적일 수 있습니다.

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **overflow 위임의 행방:** Open Deep Research는 상한을 넘은 `ConductResearch` 호출을 분리하지만, 제공된 코드 범위에서는 이후 처리가 확인되지 않습니다([deep_researcher.py (L282-L309)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L282-L309)). 직접 구현할 때는 overflow를 **"실행되지 않음"이라는 ToolMessage로 명시 반환**해야 합니다. 그래야 supervisor가 해당 주제가 조사된 것으로 착각하지 않습니다. 도구 호출에 짝지어진 응답이 누락되면 다음 LLM 호출 자체가 거부되는 API도 있습니다.
- **공유 mutable 상태의 경쟁 조건:** GPT Researcher의 `visited_urls`는 의도적으로 공유됩니다([researcher.py (L147-L151)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py#L147-L151)).
  - 🧠 **AI 코드 추론:** asyncio 단일 스레드에서는 `await` 사이의 "확인 후 추가" 구간에서 두 리서처가 같은 URL을 동시에 통과할 수 있습니다. 멀티 프로세스로 확장하면 아예 공유되지 않습니다. 분산 환경에서는 Redis `SETNX` 같은 원자적 예약이 필요합니다.
- **fork 블랙리스트 누수:** Deep Agents fork는 "복사 후 위험 키 제외" 방식입니다([subagents.py (L54-L93)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/subagents.py#L54-L93)). 팀이 새 상태 키(예: 사용자 PII, 인증 토큰)를 추가하고 목록 갱신을 잊으면 그대로 fork에 전파됩니다.
- **강제 accept의 침묵 실패:** GPT Researcher의 수정 루프는 상한을 넘으면 accept로 바뀝니다([orchestrator.py (L107-L135)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py#L107-L135)). 최종 산출물만 보면 팩트체크 통과본과 구분되지 않습니다.
- **위임 context의 정보 손실:** CrewAI의 `context` 필드는 필수지만, 그 내용이 충분한지는 아무도 검증하지 않습니다([delegate_work_tool.py (L8-L30)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/tools/agent_tools/delegate_work_tool.py#L8-L30)). 위임자 LLM이 핵심 제약(예: "프로덕션 DB는 읽기 전용")을 빠뜨리면 coworker는 이를 알 방법이 없습니다.
- **비동기 결과의 오기록:** PR #6853 리뷰에서 지적된 대로, 부분 실패가 "success / 출력 없음"으로 기록되면 이후 자동 체크에서 영원히 빠질 수 있습니다.

### 6-2. 프로덕션 체크리스트

1. **[ ] 이중 상한:** 팬아웃 개수(동시성)와 루프 횟수(반복·수정·재귀 깊이) 모두에 **코드 레벨 하드 리밋**이 있는가? 프롬프트의 "가급적 단일 에이전트로" 같은 지침은 상한이 아니라 편향일 뿐입니다.
2. **[ ] 모든 위임 호출에 응답 보장:** 실행, 거부(재귀 차단), 초과(overflow), 타임아웃, 실패 모두가 **원래 `tool_call_id`에 대응하는 결과 메시지**로 반환되는가? Deep Agents의 `_FORK_RECURSION_REFUSAL`처럼 거부도 결과로 돌려줘야 실행이 크래시하지 않습니다.
3. **[ ] 결과 계약과 상태 필드:** 서브에이전트 결과에 스키마가 있고, `ok / partial / no_output / unverified` 같은 상태가 명시되는가? "출력 없음"과 "상한 도달 후 수용"이 성공과 구분되는가?
4. **[ ] 컨텍스트 이양 허용 목록:** fork나 공유 상태를 쓸 때 **블랙리스트가 아닌 허용 목록**으로 전환할 수 있는지 검토했는가? 블랙리스트를 유지한다면 새 상태 키 추가 시 리뷰 체크 항목에 포함되어 있는가?
5. **[ ] 관측성:** 위임 트리(부모 → 자식 호출 관계), 서브에이전트별 토큰·지연, 상한 도달 이벤트, 중복 조회율이 트레이스에 남는가? 이것이 없으면 5장의 H1~H5를 운영 중에 재검증할 수 없습니다.

### 6-3. 남은 한계

- **서브에이전트 간 수평 통신 부재:** 네 레포 모두 정보 흐름이 기본적으로 부모 ↔ 자식의 수직 방향입니다. 형제 서브에이전트가 실행 중에 서로의 발견을 공유하는 메커니즘(블랙보드, 메시지 버스)은 다루지 않습니다. GPT Researcher의 `visited_urls`는 중복 방지용 최소한의 공유일 뿐입니다.
- **압축의 품질 검증 부재:** Open Deep Research의 `compressed_research`는 원문을 상위로 올리지 않습니다. 압축 과정에서 핵심 근거가 누락되었는지 검증하는 단계는 제공된 코드에서 확인되지 않습니다.
- 📌 **개발자 직접 근거:** CrewAI의 위임 패턴, Open Deep Research v2 전환 이유에 대해서는 수집된 PR/Issue에서 설계 논의를 찾을 수 없었습니다. 이 장의 해당 부분 해석은 코드 주석과 구조에 근거한 추론임을 다시 밝혀 둡니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "위임을 도구 호출로 모델링하는 것과 그래프 노드로 모델링하는 것, 둘 중 무엇을 기본값으로 삼겠습니까?"

- **모범 사고 흐름:**
  1. **결정 변수 확인:** "분해 구조가 입력마다 달라지는가"와 "감사·재현성 요구가 얼마나 강한가"를 먼저 묻습니다.
  2. **트레이드오프 정리:** 도구형은 유연하지만 실행 경로가 확률적이라 테스트와 비용 예측이 어렵습니다. 그래프형은 예측 가능하지만, 비교 대상이 2개일 때와 7개일 때 같은 구조를 강제합니다.
  3. **절충안 제시:** 실무 기본값은 **"그래프 골격 + 특정 노드 내부만 도구형 팬아웃"**입니다. 거시 흐름(조사 → 검증 → 보고)은 코드가 통제하고, 미시 분해(무엇을 몇 개 조사할지)만 LLM에 맡깁니다. Open Deep Research가 "분해는 LLM, 상한은 코드 슬라이싱"으로 이중 통제하는 것과 같은 철학입니다.
  4. **검증 방법:** 5장 실험의 B / C / D 비교처럼 정확도·p95 지연·비용을 함께 측정해 결정하겠다고 마무리합니다.

### Q2. "서브에이전트에게 부모 대화 전체를 넘기면 정보 손실이 없는데, 왜 굳이 격리합니까?"

- **모범 사고 흐름:**
  1. **비용:** N개 서브에이전트에 부모 히스토리를 복사하면 입력 토큰이 N배가 됩니다. Deep Agents fork가 시스템 프롬프트를 바꾸지 않고 지시를 히스토리 뒤에 붙이는 이유는 이 비용을 **프롬프트 캐시로 상쇄**하기 위해서입니다. 이는 주석에 직접 명시되어 있습니다. 즉 전체 복사는 캐시 프리픽스를 보존할 수 있을 때에만 경제적입니다.
  2. **품질:** 관련 없는 이전 도구 결과가 많을수록 모델이 무관한 맥락에 끌려갑니다. CrewAI가 단계 실행과 observer에게 이전 턴 블록을 아예 주지 않는 것도 같은 이유입니다.
  3. **보안:** 부모 히스토리에 있는 PII나 자격 증명이 권한이 낮은 서브에이전트에 전파됩니다. fork의 제외 키 목록이 그 흔적입니다.
  4. **결론:** 기본은 isolated + 자기완결적 위임 메시지로 두고, "부모가 쌓은 맥락이 곧 작업 대상"인 경우(예: 앞선 조사 결과를 종합하는 correlator)에만 fork를 쓰겠습니다. 이때 제외 목록은 허용 목록으로의 전환을 검토합니다.

### Q3. "writer ↔ fact_checker 루프가 상한에 도달했습니다. 강제로 통과시키는 것과 실패시키는 것 중 무엇이 맞습니까?"

- **모범 사고 흐름:**
  1. **정답은 도메인에 따라 다르다는 것을 먼저 명시합니다.** GPT Researcher는 상한을 넘으면 accept로 바꿔 `recursion_limit` 크래시를 피하고 결과물 산출을 우선합니다.
  2. **숨은 비용 지적:** 강제 accept의 진짜 문제는 통과 자체가 아니라 **통과본과 미검증본이 구분되지 않는 것**입니다. 하류 시스템이나 사용자는 둘을 같은 신뢰도로 소비합니다.
  3. **제안:** 루프 종료와 품질 판정을 분리합니다. 루프는 상한에서 반드시 끝내되(크래시 방지), 결과에 `unverified` 상태와 남은 지적 사항을 첨부합니다. 고객 대면 산출물이라면 이 상태를 사람 리뷰 큐로 라우팅합니다.
  4. **추가 관점:** 상한 도달률 자체를 지표로 모니터링합니다. 도달률이 높아지면 상한을 올리는 것이 아니라 writer 프롬프트나 fact_checker의 판정 기준이 어긋났는지를 먼저 의심해야 합니다.

### Q4. "병렬 서브에이전트들이 같은 자료를 중복 수집합니다. 어떻게 막겠습니까? 그리고 그 방법의 부작용은?"

- **모범 사고 흐름:**
  1. **사전 방지(분해 단계):** supervisor 프롬프트에서 하위 주제가 겹치지 않도록 분해를 유도합니다. 다만 이는 확률적이라 보장이 없습니다.
  2. **실행 중 방지(공유 상태):** GPT Researcher처럼 방문 URL 집합을 공유합니다. 효과는 확실하지만 **경쟁 조건**(확인과 추가 사이의 `await`)과 **분산 환경에서의 공유 불가** 문제가 생깁니다. 원자적 예약(분산 락, `SETNX`)으로 보완합니다.
  3. **사후 제거(통합 단계):** 결과를 병합할 때 중복을 제거합니다. 그러나 GPT Researcher PR #1668에서 보듯 결과 형식이 섞이면 중복 제거 자체가 깨집니다. 따라서 구조화된 결과 스키마가 전제되어야 합니다.
  4. **부작용 인정:** 공유 dedup은 서브에이전트 간 **결합도**를 높입니다. 한 서브에이전트가 URL을 선점한 뒤 실패하면, 다른 서브에이전트는 그 자료를 건너뛰어 결과에서 아예 빠질 수 있습니다. "선점"과 "수집 완료"를 별도 상태로 두고, 선점 후 일정 시간 내 완료되지 않으면 선점을 해제하는 **임대(lease) 방식**을 쓰겠다고 답하면 시니어 수준의 깊이를 보여 줄 수 있습니다.
