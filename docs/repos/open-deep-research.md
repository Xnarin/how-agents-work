---
repo_id: "open-deep-research"
title: "Open Deep Research"
github: "langchain-ai/open_deep_research"
commit_sha: "1b7d2e80db9faa586165c60e09096dbbfd483a64"
chapters: ["08", "01", "03", "10"]
---

# Open Deep Research 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [langchain-ai/open_deep_research](https://github.com/langchain-ai/open_deep_research)
- **분석 기준 커밋:** [`1b7d2e80db9f`](https://github.com/langchain-ai/open_deep_research/tree/1b7d2e80db9faa586165c60e09096dbbfd483a64)

## 핵심 아키텍처 요약
LangGraph StateGraph 기반의 3계층 리서치 에이전트입니다. 실행 흐름은 clarify_with_user(범위 확인) → write_research_brief(구조화된 리서치 브리프 생성) → research_supervisor 루프 → 최종 보고서 생성 순서입니다. supervisor는 ConductResearch, ResearchComplete, think_tool 세 도구만 가집니다. ConductResearch 호출은 독립 컨텍스트를 가진 researcher_subgraph로 위임되며, asyncio.gather로 최대 max_concurrent_research_units개까지 병렬 실행됩니다. 컨텍스트는 두 단계로 압축됩니다. 먼저 검색 단계에서 웹페이지별 요약 모델이 원문을 줄이고, 다음으로 서브에이전트 종료 시 compress 프롬프트로 정제된 compressed_research만 supervisor에 반환합니다. 루프 전반에는 think_tool 기반 반성(Reflection)과 반복 횟수 하드 리밋(max_researcher_iterations, max_react_tool_calls)이 함께 적용되어 재검색과 종료를 통제합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `deep_researcher (supervisor / supervisor_tools)` | 리서치 브리프를 받아 하위 주제로 분해합니다. ConductResearch 호출을 서브 리서처 그래프에 병렬 위임하고, 종료 조건을 판정하는 오케스트레이터입니다. | [deep_researcher.py](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py) |
| `state (SupervisorState / ResearcherState / override_reducer)` | supervisor와 researcher의 메시지 공간을 분리하는 상태 스키마입니다. override_reducer로 메시지 히스토리를 교체할 수 있습니다. | [state.py](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/state.py) |
| `utils (tavily_search / summarize_webpage / think_tool)` | 검색 결과를 URL 기준으로 중복 제거하고 페이지별 LLM 요약을 병렬 수행하는 검색 도구입니다. 반성 기록용 think_tool도 이 모듈에 있습니다. | [utils.py](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/utils.py) |
| `prompts` | supervisor 위임 규칙, researcher 검색 예산, 압축(compress) 및 최종 보고서 인용 규칙을 정의합니다. | [prompts.py](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/prompts.py) |
| `Configuration` | 동시성, 반복 횟수, 단계별 모델과 토큰 한도, 콘텐츠 길이 등 런타임 파라미터를 관리합니다. 환경변수 값이 configurable 값보다 우선합니다. | [configuration.py](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/configuration.py) |

## 추출된 핵심 메커니즘

### [Ch.08] 도구 호출형 위임: ConductResearch를 서브그래프로 병렬 팬아웃
supervisor는 ConductResearch를 도구로 호출해 연구 주제를 위임합니다. supervisor_tools는 호출 목록을 max_concurrent_research_units 기준으로 잘라 researcher_subgraph.ainvoke를 asyncio.gather로 동시에 실행합니다. 각 서브에이전트의 결과는 해당 tool_call_id를 가진 ToolMessage로 supervisor 히스토리에 다시 통합됩니다.

**동작 흐름:**
- supervisor가 bind_tools([ConductResearch, ResearchComplete, think_tool])로 LLM을 호출하고 research_iterations를 +1 증가
- supervisor_tools에서 tool_calls 중 name이 'ConductResearch'인 호출만 필터링
- conduct_research_calls[:max_concurrent_research_units]는 실행 대상으로, 나머지는 overflow로 분리
- 각 research_topic을 HumanMessage로 감싸 researcher_subgraph.ainvoke 호출을 생성한 뒤 asyncio.gather로 병렬 실행
- zip(tool_results, allowed_conduct_research_calls)로 결과와 호출을 짝지어 ToolMessage 생성 → supervisor 루프로 복귀

**핵심 파라미터/상수:** `max_concurrent_research_units = 5 (min 1, max 20)`, `ConductResearch.research_topic: 'at least a paragraph' 분량의 상세 설명 요구`, `lead_researcher_tools = [ConductResearch, ResearchComplete, think_tool]`

**실제 구현 코드:**
- [deep_researcher.py (L178-L223)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L178-L223) — `supervisor`: 세 가지 도구를 바인딩한 supervisor LLM 호출과 research_iterations 증가
- [deep_researcher.py (L282-L309)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L282-L309) — `supervisor_tools`: ConductResearch 필터링, 동시성 상한 슬라이싱, researcher_subgraph 병렬 실행 및 ToolMessage 생성
- [state.py (L15-L22)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/state.py#L15-L22) — `ConductResearch / ResearchComplete`: 위임 및 완료 신호를 Pydantic 도구 스키마로 정의
- [prompts.py (L123-L136)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/prompts.py#L123-L136) — `lead_researcher_prompt <Scaling Rules>`: 질문 유형별 서브에이전트 수 가이드와 독립(standalone) 지시 요구

- 📌 **개발자 직접 근거:** deep_researcher.py L0290 주석: 'Limit concurrent research units to prevent resource exhaustion' / configuration.py L0073: 'with more concurrency, you may run into rate limits.' / prompts.py L0105: 'Bias towards single agent - Use single agent for simplicity unless the user request has clear opportunity for parallelization'
- 🧠 **AI 코드 추론:** 위임 대상과 개수의 결정은 LLM에 맡기고, 상한 슬라이싱이라는 결정적 가드는 코드가 담당하는 이중 통제 구조로 보입니다. / 프롬프트로 단일 에이전트 쪽에 편향시켜 불필요한 팬아웃 비용을 억제하는 비용·품질 트레이드오프를 선택한 것으로 추론됩니다.

### [Ch.08] 서브에이전트 컨텍스트 격리와 압축 결과만 반환하는 핸드오프
researcher는 supervisor와 별도의 researcher_messages 공간에서 research_topic 하나만 받아 시작합니다. 종료 시에는 ResearcherOutputState(compressed_research, raw_notes)만 출력하므로, 검색 원문과 도구 호출 히스토리가 supervisor 컨텍스트로 넘어가지 않습니다. 압축 프롬프트는 요약이 아니라 출처를 보존한 정제를 요구해, 이후 병합 단계에서 인용 정보가 손실되지 않도록 합니다.

**동작 흐름:**
- write_research_brief가 supervisor_messages를 {'type': 'override'}로 [SystemMessage(lead_researcher_prompt), HumanMessage(research_brief)]로 초기화
- supervisor_tools가 researcher_subgraph에 researcher_messages=[HumanMessage(research_topic)]만 전달
- researcher는 독립 상태 ResearcherState(researcher_messages, tool_call_iterations)에서 루프 수행
- compress_research_system_prompt와 compress_research_simple_human_message로 결과를 정제한 뒤 compressed_research로 반환
- supervisor 종료 시 get_notes_from_tool_calls(supervisor_messages)로 notes를 추출해 상위 그래프에 전달

**핵심 파라미터/상수:** `override_reducer: new_value가 {'type': 'override'}이면 교체, 아니면 operator.add로 누적`, `compression_model = 'openai:gpt-4.1', compression_model_max_tokens = 8192`, `ResearcherOutputState 필드: compressed_research, raw_notes`

**실제 구현 코드:**
- [state.py (L55-L96)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/state.py#L55-L96) — `override_reducer / SupervisorState / ResearcherState / ResearcherOutputState`: 교체 가능한 리듀서와 supervisor·researcher 상태 분리, 압축 결과 전용 출력 스키마
- [deep_researcher.py (L156-L175)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L156-L175) — `write_research_brief`: override 방식으로 supervisor 히스토리를 브리프 중심으로 재설정
- [deep_researcher.py (L294-L305)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L294-L305) — `supervisor_tools`: 서브그래프에는 research_topic 하나만 전달 (최소 컨텍스트 핸드오프)
- [prompts.py (L186-L226)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/prompts.py#L186-L226) — `compress_research_system_prompt / compress_research_simple_human_message`: 요약 금지, 정제와 출처 보존을 요구하는 압축 지침

- 📌 **개발자 직접 근거:** prompts.py L0134: 'provide complete standalone instructions - sub-agents can't see other agents' work' / prompts.py L0202: 'A later LLM will be used to merge this report with others, so having all of the sources is critical.' / prompts.py L0191: 'The purpose of this step is just to remove any obviously irrelevant or duplicative information.'
- 🧠 **AI 코드 추론:** 입력은 최소 컨텍스트(주제 1개), 출력은 압축본만 넘기는 비대칭 핸드오프로 08-01 문제를 해결합니다. 대신 서브에이전트 간 협업은 포기한 설계입니다. / '요약하지 말라'는 반복 강조는 압축 단계에서 사실과 출처가 손실되는 것이 품질 저하의 주원인이라고 판단했기 때문으로 보입니다.

### [Ch.01] 검색 도구 내부에서 URL 중복 제거와 페이지별 병렬 요약
tavily_search는 raw_content를 포함해 검색한 뒤 URL 기준으로 중복을 제거합니다. 이어 각 페이지 원문을 max_content_length로 자르고, 별도 요약 모델(Summary: summary + key_excerpts)로 병렬 요약합니다. 요약이 60초를 넘기거나 실패하면 원문으로 폴백합니다. 결과적으로 researcher의 도구 결과 토큰이 크게 줄어듭니다.

**동작 흐름:**
- tavily_search_async로 여러 쿼리를 asyncio.gather 병렬 검색 (include_raw_content=True)
- unique_results dict로 URL 중복 제거
- raw_content[:max_char_to_include]로 자른 뒤 summarize_webpage 호출 (원문이 없으면 noop)
- asyncio.wait_for(timeout=60.0)로 요약하고, TimeoutError나 Exception 발생 시 webpage_content 반환
- '--- SOURCE i: title --- / URL / SUMMARY' 형식으로 결합해 반환

**핵심 파라미터/상수:** `max_content_length = 50000 (min 1000, max 200000)`, `summarization_model = 'openai:gpt-4.1-mini'`, `summarization_model_max_tokens = 8192`, `timeout = 60.0초`, `max_results = 5 (InjectedToolArg)`

**실제 구현 코드:**
- [utils.py (L43-L136)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/utils.py#L43-L136) — `tavily_search`: 검색 → URL 중복 제거 → 절단 → 병렬 요약 → 포맷팅 전체 흐름
- [utils.py (L175-L213)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/utils.py#L175-L213) — `summarize_webpage`: 60초 타임아웃과 실패 시 원문 폴백
- [configuration.py (L121-L152)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/configuration.py#L121-L152) — `summarization_model / max_content_length`: 요약 모델과 콘텐츠 길이 한도 설정
- [state.py (L24-L28)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/state.py#L24-L28) — `Summary`: summary와 key_excerpts 2필드 구조화 출력

- 📌 **개발자 직접 근거:** utils.py L0070 주석: 'Deduplicate results by URL to avoid processing the same content multiple times' / utils.py L0081 주석: 'Character limit to stay within model token limits (configurable)' / utils.py L0192 주석: 'Execute summarization with timeout to prevent hanging'
- 🧠 **AI 코드 추론:** 압축을 도구 내부에 캡슐화해 에이전트 루프 코드는 결과 크기를 신경 쓰지 않게 만든 설계입니다. / key_excerpts 필드를 따로 둔 것은 요약 과정의 의역 손실을 원문 발췌로 보완하려는 의도로 추론됩니다.

### [Ch.03] think_tool 반성 루프와 반복 예산 기반 동적 재계획
supervisor는 고정된 계획 없이 매 반복마다 think_tool로 진척과 공백을 평가합니다. 그 결과에 따라 ConductResearch로 추가 위임하거나 ResearchComplete로 종료합니다. think_tool 자체는 'Reflection recorded'만 반환하는 무동작 도구이며, 반성 내용을 히스토리에 남겨 다음 결정의 근거로 삼습니다. 종료는 반복 초과, 도구 호출 없음, ResearchComplete 호출 중 하나가 충족되면 강제됩니다.

**동작 흐름:**
- supervisor 호출마다 research_iterations += 1
- supervisor_tools가 exceeded_allowed_iterations, no_tool_calls, research_complete_tool_call 조건을 검사
- 조건 충족 시 get_notes_from_tool_calls로 notes를 모으고 END로 이동
- 미충족 시 think_tool 호출을 'Reflection recorded: ...' ToolMessage로 기록
- ConductResearch 결과를 합쳐 supervisor로 복귀하고, 공백이 남아 있으면 재위임

**핵심 파라미터/상수:** `max_researcher_iterations = 6 (min 1, max 10)`, `종료 조건: research_iterations > max_researcher_iterations`, `max_structured_output_retries = 3`

**실제 구현 코드:**
- [deep_researcher.py (L240-L280)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/deep_researcher.py#L240-L280) — `supervisor_tools`: 종료 조건 판정과 think_tool 반성 ToolMessage 기록
- [utils.py (L219-L244)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/utils.py#L219-L244) — `think_tool`: 반성 항목(분석, 공백, 품질, 결정)을 docstring으로 유도하는 무동작 도구
- [prompts.py (L92-L121)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/prompts.py#L92-L121) — `lead_researcher_prompt`: ConductResearch 전후 think_tool 사용 강제, Hard Limits, 진척 평가 질문
- [configuration.py (L94-L106)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/configuration.py#L94-L106) — `max_researcher_iterations`: supervisor 반성 및 후속 질문 반복 상한

- 📌 **개발자 직접 근거:** utils.py L0224 docstring: 'This creates a deliberate pause in the research workflow for quality decision-making.' / configuration.py L0103: 'This is the number of times the Research Supervisor will reflect on the research and ask follow-up questions.' / prompts.py L0092: 'Use think_tool before calling ConductResearch to plan your approach, and after each ConductResearch to assess progress.'
- 🧠 **AI 코드 추론:** 반성을 별도 노드가 아닌 '도구'로 구현해 ReAct 루프 안에서 자연스럽게 사고 기록을 남기게 한 저비용 설계입니다. 별도의 critic 모델 없이 자기 평가에 의존합니다. / 명시적 재계획 로직 대신 '매 반복 재평가'와 '하드 리밋'의 조합으로 적응성과 안정성을 동시에 확보하려는 트레이드오프로 보입니다.

### [Ch.10] 광역 → 협소 검색과 정지 조건을 명시한 재검색 프로토콜
researcher 프롬프트는 넓은 쿼리로 시작해 매 검색 후 think_tool로 공백을 평가하고, 더 좁은 쿼리로 빈 곳을 채우도록 지시합니다. 과잉 검색은 정량 예산과 정지 조건으로 막습니다. 예산은 단순 질의 2~3회, 복잡 질의 최대 5회이며, 정지 조건은 '3개 이상의 출처 확보' 또는 '직전 2회 검색 결과 유사'입니다. 코드 레벨에서는 max_react_tool_calls가 상한 역할을 합니다.

**동작 흐름:**
- research_topic 수신 → broad 쿼리로 tavily_search (queries: List[str], 다중 쿼리 병렬)
- think_tool로 '무엇을 찾았고 무엇이 빠졌는가' 반성
- 공백 영역에 대해 narrower 검색 수행
- 정지 조건(포괄적 답변 가능, 3+ 출처, 최근 2회 결과 유사) 또는 검색 예산 도달 시 종료
- 결과가 비면 'No valid search results found. Please try different search queries...'로 쿼리 변경을 유도

**핵심 파라미터/상수:** `Simple queries: 2-3 search tool calls / Complex: up to 5`, `max_react_tool_calls = 10 (min 1, max 30)`, `정지 조건: 3+ relevant sources, last 2 searches similar`

**실제 구현 코드:**
- [prompts.py (L138-L183)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/prompts.py#L138-L183) — `research_system_prompt`: 광역 → 협소 검색 지침, Tool Call Budgets, Stop Immediately When 조건
- [configuration.py (L107-L119)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/configuration.py#L107-L119) — `max_react_tool_calls`: researcher 단일 단계의 도구 호출 반복 상한
- [utils.py (L125-L136)](https://github.com/langchain-ai/open_deep_research/blob/1b7d2e80db9faa586165c60e09096dbbfd483a64/src/open_deep_research/utils.py#L125-L136) — `tavily_search`: 빈 결과 시 쿼리 변경을 유도하는 메시지 반환

- 📌 **개발자 직접 근거:** prompts.py L0165: 'Tool Call Budgets (Prevent excessive searching)' / prompts.py L0151: 'Use think_tool after each search to reflect on results and plan next steps.'
- 🧠 **AI 코드 추론:** 재검색 정책을 코드가 아닌 프롬프트에 두고, 코드는 max_react_tool_calls라는 안전망만 제공하는 소프트/하드 이중 제어 구조입니다. / 평가 벤치마크(PR #154)와 함께 프롬프트를 튜닝한 이력으로 보아, 검색 예산 수치는 경험적으로 조정된 값일 가능성이 높습니다.
