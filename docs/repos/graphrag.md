---
repo_id: "graphrag"
title: "Microsoft GraphRAG"
github: "microsoft/graphrag"
commit_sha: "9f837908c0cac04e3673f52db5f64800ac1cadb9"
chapters: ["01", "10", "13"]
---

# Microsoft GraphRAG 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [microsoft/graphrag](https://github.com/microsoft/graphrag)
- **분석 기준 커밋:** [`9f837908c0ca`](https://github.com/microsoft/graphrag/tree/9f837908c0cac04e3673f52db5f64800ac1cadb9)

## 핵심 아키텍처 요약
GraphRAG는 인덱싱과 쿼리 두 단계로 구성됩니다. 인덱싱 단계는 문서를 토큰 단위로 청킹(size 1200, overlap 100)하고, LLM으로 엔티티·관계·클레임을 추출해 그래프를 만듭니다. 이어서 그래프를 계층적 커뮤니티로 클러스터링(max_cluster_size 10)하고 커뮤니티마다 요약 리포트를 생성합니다. 쿼리 단계는 세 가지 검색기를 제공합니다. 커뮤니티 리포트를 배치로 map-reduce하는 Global Search, 쿼리 임베딩으로 엔티티를 매핑해 커뮤니티·엔티티/관계·텍스트유닛을 토큰 비율로 섞는 Local Search, 그리고 둘을 결합해 primer 답변과 후속 질의를 n_depth만큼 반복 탐색하는 DRIFT Search입니다. 모든 단계는 Tokenizer 기반 토큰 예산 안에서 컨텍스트를 조립하고, 인덱싱 LLM 호출은 JSON/SQLite 등 플러그형 캐시로 재사용해 대규모 인덱싱 비용을 줄입니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `LocalSearchMixedContext` | 쿼리를 엔티티에 매핑한 뒤 대화 히스토리, 커뮤니티 리포트, 엔티티/관계/공변량 테이블, 텍스트유닛을 토큰 비율(community_prop, text_unit_prop)로 나눠 단일 컨텍스트 창을 조립 | [mixed_context.py](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/mixed_context.py) |
| `GlobalCommunityContext` | 커뮤니티 리포트를 여러 배치(single_batch=False)로 나눠 Global Search map 단계에 공급. 선택적으로 DynamicCommunitySelection으로 관련 커뮤니티만 선별 | [community_context.py](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/global_search/community_context.py) |
| `DRIFTSearchContextBuilder` | 쿼리 임베딩과 커뮤니티 리포트 full_content_embedding의 코사인 유사도로 top-k(drift_k_followups) 리포트를 골라 primer 입력을 구성 | [drift_context.py](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/drift_context.py) |
| `DRIFTSearch` | primer 결과에서 중간 답변과 follow_up_queries를 추출해 QueryState에 저장하고, n_depth 에폭 동안 상위 액션을 LocalSearch로 병렬 실행하는 반복 탐색 루프 | [search.py](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py) |
| `LocalSearch` | 컨텍스트 빌더 결과로 시스템 프롬프트를 만들고 스트리밍 응답을 생성. 단계별 llm_calls, prompt_tokens, output_tokens를 카테고리별로 집계 | [search.py](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/search.py) |
| `graph_context.build_level_context` | 커뮤니티 리포트 생성 시 로컬 컨텍스트가 토큰 한도를 넘으면 하위 커뮤니티 리포트로 대체하고, 그래도 넘으면 정렬 후 잘라냄 | [context_builder.py](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/graph_context/context_builder.py) |
| `Config Defaults` | 청킹, 검색, 캐시, 커뮤니티 리포트, DRIFT 등 모든 단계의 토큰 예산·모델 ID·캐시 타입 기본값 정의 | [defaults.py](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py) |

## 추출된 핵심 메커니즘

### [Ch.01] 토큰 예산을 커뮤니티·엔티티·원문 비율로 분할하는 혼합 컨텍스트
Local Search는 쿼리(필요하면 이전 사용자 질문 포함)를 임베딩해 상위 엔티티를 고릅니다. 이 엔티티를 기준으로 커뮤니티 리포트, 엔티티/관계/공변량 테이블, 원문 텍스트유닛을 각각 정해진 토큰 비율 안에서 채웁니다. 대화 히스토리는 최근 N턴의 사용자 질문만 넣고, 히스토리가 쓴 토큰만큼 나머지 예산을 줄입니다.

**동작 흐름:**
- build_context 진입 → community_prop + text_unit_prop > 1이면 ValueError
- conversation_history.get_user_turns(conversation_history_max_turns)로 이전 사용자 질문을 query에 덧붙임
- map_query_to_entities(k=top_k_mapped_entities, oversample_scaler=2)로 엔티티 선택
- conversation_history.build_context(include_user_turns_only=True) 결과를 넣고, 그 토큰 수만큼 max_context_tokens 차감
- community_tokens = max_context_tokens * community_prop → _build_community_context
- local_prop = 1 - community_prop - text_unit_prop → _build_local_context
- text_unit_tokens = max_context_tokens * text_unit_prop → _build_text_unit_context → 결과를 '\n\n'으로 합쳐 ContextBuilderResult 반환

**핵심 파라미터/상수:** `LocalSearchDefaults.max_context_tokens = 12_000`, `LocalSearchDefaults.text_unit_prop = 0.5`, `LocalSearchDefaults.community_prop = 0.15`, `LocalSearchDefaults.conversation_history_max_turns = 5`, `top_k_entities = 10, top_k_relationships = 10`, `oversample_scaler = 2`, `DRIFT local_search_text_unit_prop = 0.9, local_search_community_prop = 0.1`

**실제 구현 코드:**
- [mixed_context.py (L125-L172)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/mixed_context.py#L125-L172) — `LocalSearchMixedContext.build_context`: 비율 합 검증, 이전 사용자 질문 덧붙이기, 엔티티 매핑, 히스토리 토큰만큼 예산 차감
- [mixed_context.py (L174-L217)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/mixed_context.py#L174-L217) — `LocalSearchMixedContext.build_context`: community/local/text_unit 세 섹션에 토큰 예산을 비율로 분할해 순차 조립
- [defaults.py (L260-L272)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py#L260-L272) — `LocalSearchDefaults`: Local Search 토큰 비율과 히스토리 턴 기본값

- 📌 **개발자 직접 근거:** mixed_context.py L0119 docstring: 'Build a context by combining community reports and entity/relationship/covariate tables, and text units using a predefined ratio' / mixed_context.py L0132 주석: 'if there is conversation history, attached the previous user questions to the current query' / PR #2051: 모델 프로바이더에 맞는 Tokenizer를 팩토리로 선택하도록 변경. 토큰 예산 계산의 기반
- 🧠 **AI 코드 추론:** 섹션마다 토큰 상한을 따로 두어, 한 소스(예: 긴 원문)가 컨텍스트를 독점하지 못하게 하려는 설계로 보임 / 엔티티 매핑에 이전 사용자 질문을 섞은 것은, 후속 질문의 대명사나 생략된 주어를 별도 쿼리 재작성 LLM 호출 없이 임베딩 검색으로 해소하려는 저비용 선택으로 추정됨

### [Ch.01] 토큰 초과 커뮤니티를 하위 커뮤니티 리포트로 대체하는 계층적 요약 컨텍스트
인덱싱 단계에서 커뮤니티 리포트를 만들 때, 각 커뮤니티의 로컬 컨텍스트(노드/엣지/클레임 또는 텍스트유닛)가 max_context_tokens를 넘으면 CONTEXT_EXCEED_FLAG가 켜집니다. 이 경우 바로 아래 레벨(level+1) 하위 커뮤니티의 이미 생성된 리포트로 원문 컨텍스트를 대체합니다. 대체할 수 없으면 정렬 후 잘라내기(_sort_and_trim_context / sort_context)로 한도에 맞춥니다.

**동작 흐름:**
- build_local_context → 레벨별 _prepare_reports_at_level → parallel_sort_context_batch로 커뮤니티 컨텍스트 문자열과 초과 플래그 생성
- build_level_context(level) → CONTEXT_EXCEED_FLAG 기준으로 valid/invalid 분리
- report_df가 비어 있음(최하위 레벨) → invalid 항목을 _sort_and_trim_context로 잘라냄
- 그 외 → _get_subcontext_df(level + 1)로 하위 커뮤니티 리포트 수집 → _get_community_df로 혼합 컨텍스트 구성
- 그래도 남은 항목 → _sort_and_trim_context → CONTEXT_SIZE 재계산 후 플래그를 False로 설정

**핵심 파라미터/상수:** `build_local_context max_context_tokens = 16_000`, `CommunityReportDefaults.max_input_length = 8000`, `CommunityReportDefaults.max_length = 2000`, `ClusterGraphDefaults.max_cluster_size = 10`

**실제 구현 코드:**
- [context_builder.py (L196-L266)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/graph_context/context_builder.py#L196-L266) — `build_level_context`: 초과 컨텍스트를 하위 커뮤니티 리포트로 대체하거나 trim하는 핵심 로직
- [context_builder.py (L38-L60)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/graph_context/context_builder.py#L38-L60) — `build_local_context`: 레벨별 로컬 컨텍스트 생성(기본 16_000 토큰)
- [context_builder.py (L86-L237)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/text_unit_context/context_builder.py#L86-L237) — `build_level_context`: 텍스트유닛 기반 경로의 동일한 하위 리포트 대체 전략(build_mixed_context 사용)

- 📌 **개발자 직접 근거:** graph_context/context_builder.py L0207-L0209 docstring: 'If local context exceeds the limit, iteratively replace local context with sub-community reports, starting from the biggest sub-community' / graph_context/context_builder.py L0224-L0225 주석: 대체할 리포트가 없는 경우는 'should only happen at the bottom level of the community hierarchy' / L0253-L0254 주석: 대체 불가 잔여 항목은 'rare'하며 trim으로 처리
- 🧠 **AI 코드 추론:** 계층 커뮤니티 구조를 요약 압축 트리로 활용해, 상위 노드 요약 시 원문 대신 이미 압축된 하위 요약을 쓰는 bottom-up map-reduce로 해석됨 / trim은 최후 수단으로만 두어 정보 손실을 줄이고, 대체를 우선해 커버리지를 유지하려는 트레이드오프

### [Ch.10] 커뮤니티 리포트 map-reduce 글로벌 검색과 동적 커뮤니티 선별
Global Search는 커뮤니티 리포트를 shuffle 후 max_context_tokens 단위의 여러 배치로 나누고, 각 배치를 map 단계에 넣습니다. 이를 통해 전체 코퍼스 수준의 '글로벌' 질문에 답합니다. dynamic_community_selection을 켜면 LLM이 커뮤니티 리포트의 관련도를 평가해 임계값 이상만 남기므로 불필요한 map 호출이 줄어듭니다. 선별에 쓴 LLM 호출과 토큰도 결과에 합산됩니다.

**동작 흐름:**
- global_search_streaming → read_indexer_reports(community_level, dynamic_community_selection)
- get_global_search_engine(map/reduce/knowledge 프롬프트) → stream_search
- GlobalCommunityContext.build_context → conversation_history.build_context(user turns only)
- dynamic_community_selection.select(query) → 관련 리포트만 남기고 llm_calls, prompt_tokens, output_tokens 누적
- build_community_context(shuffle_data=True, single_batch=False, max_context_tokens) → 배치마다 히스토리 prefix 부착

**핵심 파라미터/상수:** `GlobalSearchDefaults.max_context_tokens = 12_000, data_max_tokens = 12_000`, `map_max_length = 1000, reduce_max_length = 2000`, `dynamic_search_threshold = 1`, `dynamic_search_num_repeats = 1`, `dynamic_search_max_level = 2`, `dynamic_search_keep_parent = False, dynamic_search_use_summary = False`, `random_state = 86`

**실제 구현 코드:**
- [community_context.py (L96-L147)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/global_search/community_context.py#L96-L147) — `GlobalCommunityContext.build_context`: 동적 커뮤니티 선별, 비용 누적, 다중 배치 컨텍스트 생성
- [global_search_config.py (L47-L67)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/models/global_search_config.py#L47-L67) — `GlobalSearchConfig`: 동적 커뮤니티 선별 설정과 필드 설명
- [query.py (L127-L187)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/api/query.py#L127-L187) — `global_search_streaming`: community_level과 dynamic_community_selection에 따라 리포트를 로드하고 검색 엔진 생성

- 📌 **개발자 직접 근거:** api/query.py L0087 docstring: 'Enable dynamic community selection instead of using all community reports at a fixed level. Note that you can still provide community_level cap the maximum level to search.' / global_search_config.py L0049, L0065: threshold는 'Rating threshold to include a community report', max_level은 'maximum level of community hierarchy to consider if none of the processed communities are relevant'
- 🧠 **AI 코드 추론:** 커뮤니티 계층을 위에서 아래로 내려가며 관련도를 평가하는 구조(max_level, keep_parent)로 보아, 고정 레벨 전체 스캔보다 적은 비용으로 적절한 세분화 수준을 찾으려는 의도로 추정됨 / 선별 단계의 토큰을 결과에 합산하는 것은 검색 모드 간 비용을 공정하게 비교하기 위한 계측 설계

### [Ch.10] DRIFT: 커뮤니티 primer와 후속 질의를 반복하는 동적 그래프 탐색
DRIFT는 먼저 쿼리 임베딩과 커뮤니티 리포트 임베딩의 코사인 유사도로 top-k 리포트를 고르고, primer가 중간 답변과 follow_up_queries를 생성합니다. 이후 QueryState에서 미완료 액션을 점수 순으로 정렬해 상위 drift_k_followups개를 LocalSearch로 병렬 실행합니다. 이렇게 새로 얻은 후속 질의로 n_depth 에폭까지 반복하며 초기 검색의 부족한 부분을 보완합니다.

**동작 흐름:**
- DRIFTSearch.search → query_state.graph가 비어 있으면 context_builder.build_context(query)
- PrimerQueryProcessor(query) → query_embedding → convert_reports_to_df(full_content_embedding 누락 시 ValueError) → check_query_doc_encodings
- 벡터화된 cosine similarity → nlargest(drift_k_followups) → primer.search(top_k_reports)
- _process_primer_results → intermediate_answer 병합, follow_up_queries 수집, 평균 score → DriftAction.from_primer_response
- while epochs < n_depth: rank_incomplete_actions → 상위 drift_k_followups개 → _search_step(tqdm_asyncio.gather) → add_action / add_all_follow_ups
- LocalSearch는 drift_query와 k_followups를 프롬프트에 주입하고 response_format_json_object=True로 응답

**핵심 파라미터/상수:** `drift_k_followups = 20`, `n_depth = 3`, `primer_folds = 5`, `primer_llm_max_tokens = 12_000`, `concurrency = 32`, `local_search_max_data_tokens = 12_000`, `local_search_temperature = 0, reduce_temperature = 0`

**실제 구현 코드:**
- [drift_context.py (L168-L229)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/drift_context.py#L168-L229) — `DRIFTSearchContextBuilder.build_context`: primer 쿼리 임베딩, 호환성 검사, 벡터화된 코사인 유사도 기반 top-k 리포트 선택
- [search.py (L111-L157)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L111-L157) — `DRIFTSearch._process_primer_results`: 중간 답변, 후속 질의, 평균 점수를 추출해 DriftAction 생성
- [search.py (L219-L263)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L219-L263) — `DRIFTSearch.search`: primer 실행과 n_depth 반복 루프(액션 랭킹, 병렬 로컬 검색, 상태 갱신)
- [search.py (L71-L109)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L71-L109) — `DRIFTSearch.init_local_search`: DRIFT 전용 로컬 검색 파라미터(text_unit_prop 0.9, JSON 응답 강제)

- 📌 **개발자 직접 근거:** PR #1285: 'This PR adds a dynamic, graph reasoning module for performing GraphRAG queries.' / PR #1285: 'The QueryState and DRIFTAction objects were built to accommodate experimenting with different forms of reasoning chains.' / drift_context.py L0216 주석: 'Vectorized cosine similarity computation'
- 🧠 **AI 코드 추론:** follow-up을 점수로 랭킹해 상위 k개만 확장하는 방식은 beam search형 탐색으로, 비용 폭증을 drift_k_followups와 n_depth 두 축으로 제한함 / DRIFT의 로컬 검색에서 text_unit_prop을 0.9로 높인 것은, 커뮤니티 요약은 이미 primer에서 소비했으니 후속 단계에서는 원문 근거로 환각을 줄이려는 의도로 보임

### [Ch.13] 플러그형 LLM 캐시와 정렬 기반 캐시 키 안정화, 단계별 토큰 계측
인덱싱 LLM 호출은 CacheConfig(기본 Json, base_dir 'cache')로 캐싱되며, CLI의 --cache/--no-cache로 켜고 끌 수 있습니다. PR #2570은 WAL 모드 SQLite 캐시를 추가했고, PR #1456은 리포트 컨텍스트를 매번 정렬해 동일 입력이 같은 캐시 키를 갖도록 했습니다. 쿼리 측에서는 build_context, response 등 단계별로 llm_calls와 토큰을 카테고리로 집계합니다. 각 단계는 completion_model_id와 model_instance_name으로 모델을 분리할 수 있습니다.

**동작 흐름:**
- graphrag index/update --cache(기본 True) → index_cli(cache=cache)
- GraphRagConfig.cache = CacheConfig(**asdict(CacheDefaults)) → type Json, storage base_dir 'cache', database_name 'cache.db'
- 커뮤니티 리포트 컨텍스트 sort_context / parallel_sort_context_batch로 결정적 순서 보장 → 캐시 적중
- 쿼리: LocalSearch.search → llm_calls/prompt_tokens/output_tokens를 build_context와 response로 분리 집계 → SearchResult의 *_categories로 반환
- 단계별 모델: extract_graph, community_reporting, extract_claims, text_embedding 등 model_instance_name과 completion_model_id로 라우팅

**핵심 파라미터/상수:** `CacheDefaults.type = CacheType.Json`, `DEFAULT_CACHE_BASE_DIR = 'cache'`, `CacheDefaults.database_name = 'cache.db'`, `DEFAULT_COMPLETION_MODEL = 'gpt-4.1'`, `DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-large'`, `EmbedTextDefaults.batch_size = 16, batch_max_tokens = 8191`, `ExtractGraphDefaults.max_gleanings = 1`

**실제 구현 코드:**
- [defaults.py (L244-L257)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py#L244-L257) — `CacheStorageDefaults / CacheDefaults`: 캐시 타입, 저장 경로, DB 이름 기본값
- [graph_rag_config.py (L147-L151)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/models/graph_rag_config.py#L147-L151) — `GraphRagConfig.cache`: 기본 캐시 설정 주입
- [main.py (L172-L193)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/cli/main.py#L172-L193) — `_index_cli`: --cache/--no-cache 옵션으로 LLM 캐시 사용 제어
- [search.py (L114-L131)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/search.py#L114-L131) — `LocalSearch.search`: 단계별 llm_calls, prompt_tokens, output_tokens 카테고리 집계
- [defaults.py (L128-L152)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py#L128-L152) — `ExtractClaimsDefaults / ExtractGraphDefaults`: 단계별 completion_model_id와 model_instance_name 분리(단계별 모델 라우팅 지점)

- 📌 **개발자 직접 근거:** PR #1456: 'Stabilize cache entries by sorting the report context every time it is created' / PR #2570: 'WAL mode and short-lived connections for safe concurrent access', 'Automatic removal of corrupted cache entries' / cli/main.py L0175 help: 'Use LLM cache.'
- 🧠 **AI 코드 추론:** 캐시 키 안정화를 위해 컨텍스트 조립을 결정적으로 만드는 것은, 프롬프트 기반 캐시의 대표적 무효화 함정(입력 순서 비결정성)을 피하는 실무적 해법 / 단계마다 completion_model_id를 분리해 둔 구조는, 예컨대 그래프 추출에는 경량 모델, 커뮤니티 리포트에는 고성능 모델처럼 단계별 라우팅을 설정만으로 가능하게 하려는 의도로 보임. 다만 기본값은 모든 단계가 DEFAULT_COMPLETION_MODEL_ID를 공유함
