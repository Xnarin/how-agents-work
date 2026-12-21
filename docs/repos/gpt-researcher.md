---
repo_id: "gpt-researcher"
title: "GPT Researcher"
github: "assafelovic/gpt-researcher"
commit_sha: "972de01cdb27dd5008f165d54cf813189b2a2d2e"
chapters: ["03", "08", "10", "13"]
---

# GPT Researcher 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [assafelovic/gpt-researcher](https://github.com/assafelovic/gpt-researcher)
- **분석 기준 커밋:** [`972de01cdb27`](https://github.com/assafelovic/gpt-researcher/tree/972de01cdb27dd5008f165d54cf813189b2a2d2e)

## 핵심 아키텍처 요약
GPT Researcher의 중심은 `GPTResearcher`입니다. 이 클래스가 `ResearchConductor`, `ContextManager`, `ReportGenerator`, `SourceCurator`, `DeepResearchSkill` 같은 스킬 객체를 조합해 리서치를 진행합니다. 기본 루프는 다음 순서로 돕니다. 첫 번째 retriever로 초기 웹 검색을 합니다. 그 결과를 컨텍스트로 넣어 strategic LLM이 sub-query를 분해합니다. 각 sub-query를 병렬로 검색하고 스크래핑합니다. 임베딩 필터나 BM25로 관련 청크만 압축합니다. 마지막으로 인용 의무 규칙이 들어간 프롬프트로 리포트를 작성합니다. 별도의 `multi_agents` 패키지는 LangGraph `StateGraph` 위에서 browser→planner→human→researcher→writer→fact_checker→visualizer→publisher 순으로 역할별 에이전트를 연결합니다. 사람 검토 루프와 팩트체크 루프는 수정 횟수 상한이 걸린 조건부 엣지로 구성됩니다. 모든 LLM 호출과 임베딩 호출은 `cost_callback=add_costs`로 비용을 누적하고, `step_costs`로 단계별 비용을 추적합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `GPTResearcher` | 최상위 오케스트레이터. 설정, retriever, 비용 누적(`research_costs`, `step_costs`), MCP 전략 결정, 스킬 컴포넌트 초기화를 담당 | [agent.py](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py) |
| `ResearchConductor` | 초기 검색, sub-query 계획(`plan_research`), 리서치 실행(`conduct_research`), MCP 결과 캐시 관리 | [researcher.py](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py) |
| `query_processing` | strategic LLM으로 sub-query를 생성. 실패 시 단계적 폴백을 거치고, 결과 정규화·중복 제거·개수 상한을 적용 | [query_processing.py](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/actions/query_processing.py) |
| `DeepResearchSkill` | breadth/depth 기반 재귀 심층 리서치. learnings·citations·followUpQuestions를 파싱하고 컨텍스트 단어 수를 제한 | [deep_research.py](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py) |
| `ContextCompressor / LexicalContextCompressor` | 스크랩한 페이지를 청크로 나눈 뒤 임베딩 유사도 또는 BM25로 관련 청크만 남겨 컨텍스트를 압축 | [compression.py](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py) |
| `ChiefEditorAgent` | LangGraph 기반 멀티에이전트 리포트 작성 워크플로 구성. 사람 검토 루프와 팩트체크 루프의 상한 관리 | [orchestrator.py](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py) |
| `MCPRetriever` | MCP 도구 중 관련 도구 최대 3개를 LLM으로 선택한 뒤 리서치를 수행하는 2단계 retriever. 실패 시 빈 결과를 반환 | [retriever.py](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/retrievers/mcp/retriever.py) |

## 추출된 핵심 메커니즘

### [Ch.03] 웹 검색으로 근거를 확보한 뒤 sub-query로 분해하고, 3단계 LLM 폴백으로 계획 실패를 막음
질문을 바로 분해하지 않습니다. 먼저 첫 번째 retriever로 초기 검색을 하고, 그 결과를 프롬프트 컨텍스트로 넣어 strategic LLM이 `max_iterations`개의 sub-query를 생성합니다. 이 호출이 실패하면 세 단계로 폴백합니다. `max_tokens=None` 호출 → `strategic_token_limit`으로 재시도 → smart LLM 순입니다. 응답은 어떤 형태든 `list[str]`로 정규화하고, 중복을 제거한 뒤 개수를 상한으로 자릅니다.

**동작 흐름:**
- `ResearchConductor.plan_research`에서 시작합니다. search_results가 없으면 `_get_initial_search_results`가 `retrievers[0]`로 `max_search_results_per_query`개를 검색합니다.
- → `plan_research_outline`: retriever가 MCP 하나뿐이면 sub-query 생성을 건너뛰고 `[query]`를 반환합니다.
- → `generate_sub_queries`: `generate_search_queries_prompt`에 초기 검색 결과를 context로 주입합니다. 검색 연산자(site:, OR 등)는 금지합니다.
- → strategic LLM 호출(`ReasoningEfforts.Medium`). 예외가 나면 `strategic_token_limit`으로 재시도하고, 그래도 실패하면 `smart_llm_model`로 폴백합니다.
- → `_normalize_sub_queries`가 응답을 정규화합니다. dict, str, None을 모두 list로 바꾸고, 결과가 비면 원 질문으로 대체합니다.
- → `dict.fromkeys`로 중복을 제거하고 `[:max(1, max_iterations or 3)]`로 자릅니다. 이어서 각 query마다 `query_planned` 이벤트를 발행합니다.

**핵심 파라미터/상수:** `cfg.max_iterations (기본 3)`, `cfg.strategic_token_limit`, `cfg.smart_token_limit`, `reasoning_effort=ReasoningEfforts.Medium.value`, `cfg.max_search_results_per_query`

**실제 구현 코드:**
- [researcher.py (L69-L134)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py#L69-L134) — `ResearchConductor._get_initial_search_results / plan_research`: 초기 검색 결과로 outline을 계획하고 query_planned 이벤트를 발행
- [query_processing.py (L12-L40)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/actions/query_processing.py#L12-L40) — `_normalize_sub_queries`: json_repair 결과를 list[str]로 방어적으로 정규화하고, 비면 원 질문으로 폴백
- [query_processing.py (L117-L159)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/actions/query_processing.py#L117-L159) — `generate_sub_queries`: strategic → 토큰 제한 재시도 → smart LLM 3단계 폴백과 개수 상한 적용
- [query_processing.py (L192-L205)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/actions/query_processing.py#L192-L205) — `plan_research_outline`: MCP 단독 retriever면 sub-query 생성을 생략
- [prompts.py (L239-L259)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/prompts.py#L239-L259) — `generate_search_queries_prompt`: 실시간 context 주입과 검색 연산자 사용 금지 지시

- 📌 **개발자 직접 근거:** query_processing.py L157-158 주석: 프롬프트는 max_iterations개를 요구하지만 모델이 더 많이 반환할 수 있고, 모든 query가 동시 검색이 되므로 여기서 설정 한도를 강제한다. / query_processing.py L15-18 docstring: json_repair가 list, dict, 문자열, None을 반환할 수 있어 호출자가 .append나 순회 중 크래시하므로 방어적으로 정규화한다. / prompts.py L250-252: site:, filetype:, OR 같은 연산자는 많은 검색 백엔드에서 지원되지 않아 빈 결과를 반환하므로 금지한다. / query_processing.py L130: strategic LLM 실패 시 issue #1022를 참조하도록 로그를 남긴다. / query_processing.py L200-201: MCP 단독 사용 시 추가 검색 반복을 막기 위해 원 질문만 반환한다.
- 🧠 **AI 코드 추론:** 계획을 '추론 모델 한 번 호출'로 단순화하고, 품질보다 가용성(항상 최소 1개 query 보장)을 우선한 설계로 보입니다. / sub-query 상한은 품질 문제라기보다 동시 검색 API 호출과 스크래핑 비용을 막는 비용 가드레일 역할을 합니다.

### [Ch.08] LangGraph 편집국 워크플로에 상한 있는 사람 검토·팩트체크 수정 루프를 결합
`ChiefEditorAgent`는 Researcher, Editor, Writer, FactChecker, Visualizer, Publisher, Human 에이전트를 `StateGraph(ResearchState)`의 노드로 등록합니다. 에이전트 간 정보는 공유 상태(ResearchState)를 통해 넘어갑니다. 계획 단계에서는 human의 피드백에 따라 planner로 되돌아가 다시 계획하고, 작성 단계에서는 fact_checker 결과에 따라 writer로 되돌아갑니다. 두 루프 모두 상한을 넘으면 예외를 잡아 'accept'로 강제 진행해, LangGraph recursion_limit에 걸려 실행이 죽는 일을 막습니다. 단일 에이전트 경로의 detailed report에서는 상위 리서처가 하위 리서처에게 `parent_query`와 `visited_urls`를 넘깁니다. 이로써 중복 스크래핑을 피하고 하위 주제를 상위 맥락에 묶어 둡니다.

**동작 흐름:**
- browser(`run_initial_research`)에서 시작합니다.
- → planner(`editor.plan_research`) → human(`review_plan`).
- → `_route_human_feedback`가 다음 노드를 정합니다. 'revise'면 planner로 돌아가 재계획하고, `max_plan_revisions`를 넘으면 'accept'로 강제합니다.
- → researcher(`editor.run_parallel_research`)가 섹션별 병렬 리서치를 수행하고, 이어서 writer로 넘어갑니다.
- → fact_checker 다음에는 `_route_fact_check`가 분기합니다. 'revise'면 writer로 돌아가고, `max_fact_check_revisions`를 넘으면 visualizer로 강제 진행합니다.
- → visualizer → publisher → END.
- detailed report 경로: 하위 GPTResearcher에 `parent_query`와 공유 `visited_urls` set을 전달하고, 프롬프트에서는 task를 `parent_query - question`으로 합성합니다.

**핵심 파라미터/상수:** `DEFAULT_MAX_PLAN_REVISIONS`, `DEFAULT_MAX_FACT_CHECK_REVISIONS`, `task.max_plan_revisions (예시 3)`, `task.max_sections (예시 3)`, `thread_id=task_id`

**실제 구현 코드:**
- [orchestrator.py (L65-L105)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py#L65-L105) — `ChiefEditorAgent._create_workflow / _add_workflow_edges`: 노드 등록과 human, fact_checker 조건부 엣지 구성
- [orchestrator.py (L107-L135)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agents/orchestrator.py#L107-L135) — `_route_human_feedback / _route_fact_check`: 수정 상한 초과 예외를 'accept'로 변환해 진행 보장
- [agent.py (L3-L17)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/multi_agents/agent.py#L3-L17) — `ChiefEditorAgent task 예시`: max_sections, max_plan_revisions, guidelines 설정 예
- [researcher.py (L147-L151)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py#L147-L151) — `conduct_research`: visited_urls를 상위와 공유하기 위해 의도적으로 초기화하지 않음
- [prompts.py (L231-L237)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/prompts.py#L231-L237) — `generate_search_queries_prompt`: Detailed/Subtopic 리포트에서 parent_query를 task에 결합

- 📌 **개발자 직접 근거:** orchestrator.py L108-112 docstring: 상한 초과 시 예외를 accept로 처리해, LangGraph 기본 recursion_limit에서 죽지 않고 리서치로 진행하게 한다. / researcher.py L147-150 주석: detailed 리포트는 누적된 URL을 각 하위 주제 리서처에 넘기므로, 이미 스크랩한 URL을 다시 가져오지 않도록 visited_urls를 지우지 않는다. / PR #1668: MCP의 dict 컨텍스트와 문자열 컨텍스트를 정규화한 뒤 중복을 제거하자는 제안.
- 🧠 **AI 코드 추론:** 수정 루프의 상한을 '실패'가 아니라 '수용'으로 처리한 것은 완전성보다 결과물 산출을 우선한 트레이드오프로 보입니다. / Handoff 시 전체 컨텍스트 대신 parent_query와 URL 집합만 넘겨 하위 에이전트의 컨텍스트를 가볍게 유지합니다. 반면 상위 맥락의 세부 정보는 손실됩니다.

### [Ch.10] Deep Research: learning마다 출처 URL을 붙이고 후속 질문으로 다음 깊이를 재검색
`DeepResearchSkill`은 `deep_research_breadth`(기본 4)와 `deep_research_depth`(기본 2)로 탐색 폭과 깊이를 정하고, `deep_research_concurrency`(기본 2)로 동시성을 제한합니다. 각 검색 결과에서 LLM이 learnings와 followUpQuestions를 추출합니다. learning마다 `sourceUrl`이나 `[citation]`을 매핑해 근거를 추적하고, 후속 질문은 부족한 부분을 메우는 재검색의 입력이 됩니다. 컨텍스트는 `MAX_CONTEXT_WORDS = 25000` 안에서 최신 항목 우선으로 잘라냅니다.

**동작 흐름:**
- `generate_search_queries`가 strategic LLM(temperature 0.4)으로 `{query, researchGoal}` JSON 배열을 생성합니다.
- → `parse_search_queries_response`가 json_repair로 파싱하고, 실패하면 `Query:`/`Goal:` 라인 정규식으로 폴백합니다. 공백뿐인 값은 거부합니다.
- → 검색과 처리 후 `parse_research_results_response`가 learnings와 citations dict, followUpQuestions를 추출합니다. 인용이 없으면 `URL_PATTERN`으로 본문에서 URL을 분리합니다.
- → followUpQuestions로 다음 depth의 탐색을 이어가고, `ResearchProgress`가 current_depth, breadth, completed_queries를 추적합니다.
- → `trim_context_to_word_limit`이 역순으로 누적해 최근 항목을 보존하고 25000단어를 넘지 않게 합니다.

**핵심 파라미터/상수:** `MAX_CONTEXT_WORDS = 25000`, `deep_research_breadth 기본 4`, `deep_research_depth 기본 2`, `deep_research_concurrency 기본 2 (1 미만이면 ValueError)`, `temperature=0.4`

**실제 구현 코드:**
- [deep_research.py (L86-L131)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L86-L131) — `parse_search_queries_response`: JSON 우선 파싱, 라인 정규식 폴백, 중복 제거와 개수 제한
- [deep_research.py (L165-L227)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L165-L227) — `parse_research_results_response`: learning-citation 매핑과 followUpQuestions 추출
- [deep_research.py (L235-L253)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L235-L253) — `trim_context_to_word_limit`: 최근 항목 우선으로 25000단어 상한 유지
- [deep_research.py (L255-L281)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L255-L281) — `ResearchProgress / DeepResearchSkill.__init__`: 깊이·폭·동시성 설정과 진행 상태 추적
- [prompts.py (L306-L312)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/prompts.py#L306-L312) — `generate_report_prompt`: 모든 주장에 인용을 요구하고, 제공되지 않은 출처는 인용하지 못하게 하는 규칙

- 📌 **개발자 직접 근거:** deep_research.py L17 주석: 안전 여유분을 두기 위해 컨텍스트 최대 단어를 25k로 둔다. / deep_research.py L101-102 주석: 공백뿐인 값이 통과한 뒤 빈 문자열로 잘리지 않도록, 검증 전에 정규화한다. / prompts.py L310: 모든 실질적 주장, 수치, 인용에는 출처 인용을 붙여야 하며, 제공된 정보에 없는 출처는 인용하지 말 것.
- 🧠 **AI 코드 추론:** 환각 방지를 별도 검증기가 아니라 '구조화 추출 + 프롬프트 인용 규칙'으로 해결하는 경량 접근입니다. / 동시성 기본값 2는 API 레이트리밋과 비용을 의식한 보수적 설정으로 보입니다.

### [Ch.10] 스크랩한 콘텐츠를 임베딩 필터 또는 의존성 없는 BM25로 압축하고, 작은 문서는 압축 자체를 건너뜀
스크랩한 페이지는 그대로 LLM에 넣지 않습니다. 1000자 청크(100자 overlap)로 나눈 뒤 관련 청크만 남깁니다. `ContextCompressor`는 임베딩 유사도 `SIMILARITY_THRESHOLD`(기본 0.35)로 거르고, 전체 글자 수가 `COMPRESSION_THRESHOLD`(8000) 미만이면 임베딩 없이 원문을 바로 씁니다. 임베딩 모델이 없을 때는 `LexicalContextCompressor`가 CJK bigram을 지원하는 BM25로 로컬에서 수 밀리초 안에 순위를 매기고, 최고점 대비 `relative_threshold` 미만인 청크를 버립니다.

**동작 흐름:**
- `ContextCompressor.async_get_context`가 total_chars를 계산합니다. 8000 미만이면서 문서 수가 max_results 이하이면 fast path로 원문 Document를 반환합니다.
- → 빈 페이지만 있으면 빈 결과를 반환합니다.
- → 그렇지 않으면 `RecursiveCharacterTextSplitter`와 `EmbeddingsFilter`를 `DocumentCompressorPipeline`으로 묶고, `estimate_embedding_cost`를 cost_callback으로 기록합니다.
- → `_invoke_with_timeout`이 `EMBEDDING_TIMEOUT`(120초) 안에 스레드로 실행합니다.
- Lexical 경로: `tokenize`(불용어 제거, 경량 stem, CJK bigram) → `bm25_scores(k1=1.5, b=0.75)` → 점수가 0이면 각 페이지 앞부분 청크로 폴백합니다.
- 작성 단계: `rank_written_sections`(relative_threshold 0.5)로 이미 작성한 섹션 중 관련 있는 것을 찾아 중복 서술을 피합니다.

**핵심 파라미터/상수:** `COMPRESSION_THRESHOLD = 8000 (env)`, `SIMILARITY_THRESHOLD = 0.35 (env)`, `DEFAULT_EMBEDDING_TIMEOUT = 120.0`, `_MAX_CONTENT_CHARS = 50000 (MAX_CONTENT_CHARS env)`, `chunk_size=1000, chunk_overlap=100`, `BM25 k1=1.5, b=0.75`

**실제 구현 코드:**
- [compression.py (L192-L240)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L192-L240) — `ContextCompressor.async_get_context`: fast path 생략, 임베딩 비용 기록, 타임아웃 있는 압축 실행
- [compression.py (L36-L74)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L36-L74) — `embedding_timeout / _invoke_with_timeout`: EMBEDDING_TIMEOUT 검증과 스레드 실행 시간 상한
- [lexical.py (L59-L125)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L59-L125) — `tokenize / bm25_scores / LexicalContextCompressor.select`: CJK bigram BM25 점수화, 상대 임계값 필터, 무매칭 시 폴백
- [lexical.py (L131-L154)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L131-L154) — `rank_written_sections`: 이미 작성한 섹션 중 관련 항목을 BM25로 검색
- [retriever.py (L9-L18)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/retriever.py#L9-L18) — `_MAX_CONTENT_CHARS / page_content_for_embedding`: 임베딩 API 토큰 한도를 넘지 않도록 문서당 글자 수 제한

- 📌 **개발자 직접 근거:** compression.py L195-196 docstring: 작은 문서 집합에서는 비싼 압축 파이프라인을 건너뛰고 문서를 그대로 쓴다. / retriever.py L10-12 주석: 스크랩한 PDF 같은 큰 문서는 임베딩 API 토큰 한도(예: OpenAI의 요청당 300000토큰)를 넘을 수 있어 기본 50000자로 제한한다. / lexical.py L3-6 docstring: API, 모델, 임베딩 없이 로컬에서 밀리초 단위로 동작하는 의존성 없는 필터다. / lexical.py L93-95: 관련 문단이 하나뿐인 페이지가 예산을 채우려고 잡다한 내용까지 끌어오지 않도록 relative_threshold를 둔다. / agent.py L199-200 주석: Jev 또는 no-op 필터를 쓰면 일반 리서치 실행에는 임베딩 모델이나 그 자격증명이 필요 없다.
- 🧠 **AI 코드 추론:** 압축 단계 자체를 비용 최적화 지점으로 보고, 임베딩을 '필요할 때만' 호출하도록 조건부로 만든 설계입니다. / `memory` 프로퍼티의 지연 초기화와 BM25 경로가 함께 임베딩 의존성을 선택 사항으로 만듭니다. 대신 의미 기반 재현율은 줄어듭니다.

### [Ch.13] strategic/smart 모델 역할 분리, 전 호출 비용 콜백 누적, MCP 실행 전략으로 비용 제어
계획과 질의 생성처럼 추론이 필요한 단계는 `strategic_llm_model`이 맡고, 폴백과 일반 작성은 `smart_llm_model`이 맡습니다. 모든 LLM 호출과 임베딩 호출에는 `cost_callback=researcher.add_costs`가 전달됩니다. 비용은 `research_costs` 총액과 `_current_step` 키별 `step_costs`로 누적됩니다. MCP는 `mcp_strategy`로 비용과 철저함을 고릅니다. 'fast'는 원 질문에 1회, 'deep'은 모든 sub-query에, 'disabled'는 사용하지 않음입니다. 도구 목록과 MCP 결과는 캐시해 중복 호출을 줄입니다.

**동작 흐름:**
- `GPTResearcher.__init__`에서 `research_costs = 0.0`, `step_costs = {}`, `_current_step = 'general'`로 초기화합니다.
- → `choose_agent`, `plan_research_outline`, `generate_search_queries` 등에 `cost_callback=add_costs`를 전달합니다.
- → `_resolve_mcp_strategy`의 우선순위는 인자 `mcp_strategy` → 레거시 `mcp_max_iterations`(0/1/-1 매핑) → `cfg.mcp_strategy` → 기본 'fast'입니다.
- → 전략이 'disabled'면 `_get_planning_retrievers`가 MCP를 제외합니다.
- → `ResearchConductor._mcp_results_cache`와 `asyncio.Lock`으로 동시 pass 간 MCP 결과를 재사용합니다.
- → `MCPRetriever._all_tools_cache`로 도구 목록을 캐시하고, `select_relevant_tools(max_tools=3)`로 도구 수를 제한합니다.

**핵심 파라미터/상수:** `cfg.strategic_llm_model / cfg.smart_llm_model`, `mcp_strategy: fast(기본) | deep | disabled`, `max_tools=3`, `step_costs: dict[str, float]`, `future.result(timeout=300)`

**실제 구현 코드:**
- [agent.py (L186-L188)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py#L186-L188) — `research_costs / step_costs / _current_step`: 총 비용과 단계별 비용 누적 구조
- [agent.py (L243-L307)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py#L243-L307) — `_resolve_mcp_strategy`: MCP 실행 전략 결정의 4단계 우선순위와 하위 호환 매핑
- [researcher.py (L44-L67)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py#L44-L67) — `ResearchConductor.__init__ / _get_planning_retrievers`: MCP 결과 캐시와 락, disabled 시 MCP 제외
- [retriever.py (L136-L160)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/retrievers/mcp/retriever.py#L136-L160) — `MCPRetriever.search_async`: 도구 목록 → 최대 3개 선택 → 선택 도구로 리서치, 결과 수 제한
- [retriever.py (L300-L316)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/retrievers/mcp/retriever.py#L300-L316) — `_get_all_tools`: MCP 도구 목록 캐시

- 📌 **개발자 직접 근거:** agent.py L142-145 docstring: 'fast'(기본)는 성능을 위해 원 질문으로 MCP를 1회 실행하고, 'deep'은 철저함을 위해 모든 sub-query에 실행한다. / researcher.py L44-47 주석: 중복 호출을 피하려고 MCP 결과를 캐시하고, 동시 pass에서의 캐시 채우기를 락으로 보호한다. / mcp/retriever.py L35-36 docstring: 모든 도구를 호출하는 것보다 효율적이고 더 표적화된 결과를 준다. / PR #1019: config의 retriever가 무시되어 Tavily API 한도를 초과했다는 보고.
- 🧠 **AI 코드 추론:** 비용 관리를 '차단'이 아니라 '관측 + 기본값을 보수적으로'로 접근해, 운영자 판단에 맡기는 설계입니다. / MCP 실패 시 예외 대신 빈 리스트를 반환해 웹 retriever만으로 계속 진행합니다. 비용과 가용성 측면의 graceful degradation입니다.
