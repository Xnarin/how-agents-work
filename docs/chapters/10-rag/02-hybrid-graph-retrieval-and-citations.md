---
chapter: "10"
chapter_title: "RAG"
problem_id: "10-02"
title: "글로벌 맥락 파악과 환각 방지를 위한 그래프/하이브리드 검색 및 근거 검증"
repos: [graphrag, ragflow, gpt-researcher, deepeval]
tags: [GraphRAG, HybridSearch, RRF, Citation, Faithfulness, Hallucination]
---

# Chapter 10. RAG — 문제 02. 글로벌 맥락 파악과 환각 방지를 위한 그래프/하이브리드 검색 및 근거 검증

> **핵심 질문:** 검색 결과가 부정확하면 어떻게 대응하는가?

## 1. 발생 상황 (Problem Statement)

chunk 단위 벡터 top-k 검색은 "이 장애의 원인 로그는 어디 있나?"처럼 **국소적(local)** 질문에는 잘 맞습니다. 하지만 실제 운영에서는 다음 세 가지 실패가 반복됩니다.

1. **글로벌 질문 실패**
   - "지난 1년 포스트모템에서 반복되는 근본 원인 테마는?"
   - "이 계약서 묶음 전체의 주요 리스크는?"
   - 이런 질문의 답은 특정 chunk 하나에 있지 않고 코퍼스 전체에 흩어져 있습니다.
   - top-k=8로 가져온 조각은 일부 사례에 편향되고, LLM은 그 편향된 표본을 "전체 경향"인 것처럼 일반화합니다. 이것이 **표본 편향형 환각**입니다.

2. **검색 drift**
   - 질의 확장, 번역, HyDE 같은 재작성을 거치면 원 질문의 고유명사(조항 번호, 사번, 서비스명)가 사라집니다.
   - 그러면 의미만 비슷하고 실제 근거는 없는 chunk가 상위에 올라옵니다.
   - 장기 대화 메모리에서는 단일 하이브리드 쿼리가 **최신 세션 행만으로 후보 풀을 채우는** 편향이 생깁니다. RAGFlow는 BEAM 측정에서 회수된 60개 행 중 49개가 마지막 세션에서 왔다고 기록했습니다.

3. **근거 검증 부재**
   - 답변에 `[1]`, `[2]` 인용이 붙어 있어도, 실제로 passage 1이 그 주장을 뒷받침하는지는 아무도 확인하지 않습니다.
   - 근거는 컨텍스트 어딘가에 있지만 **번호를 잘못 붙인 오귀속(misattribution)**, 그리고 컨텍스트와 **모순되는 서술**이 그대로 사용자에게 전달됩니다.

방치하면 생기는 장애는 다음과 같습니다.

- **정확도:** 경영진 보고용 리서치나 법무 RAG에서 "출처가 있는 것처럼 보이는 거짓"이 나와 신뢰가 무너집니다. 인용이 없는 오답보다 오히려 더 위험합니다.
- **비용:** 글로벌 질문을 풀려고 top-k를 무작정 키우거나 전체 문서를 map하면 LLM 호출 수가 문서 수에 비례해 폭증합니다.
- **진단 불가:** 오답이 나왔을 때 검색이 틀렸는지 생성이 틀렸는지 분리할 수단이 없습니다. 그래서 프롬프트만 계속 고치는 비생산적 루프에 빠집니다.

이 장에서는 네 레포가 각자 다른 층위에서 이 문제를 어떻게 다루는지 해부합니다.

| 층위 | 레포 | 다루는 문제 |
|---|---|---|
| 인덱스 구조 | GraphRAG | 글로벌 맥락 |
| 검색 순위 보정 | RAGFlow | drift·편향 |
| 생성 시 인용 강제 | GPT Researcher | 근거 추적 |
| 사후 검증 | DeepEval | 환각·오귀속 측정 |

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Microsoft GraphRAG — "커뮤니티 요약 map-reduce로 전역 질문에 답하고, DRIFT로 원문 근거까지 내려간다"

GraphRAG는 인덱싱 단계에서 다음 작업을 미리 해 둡니다.

1. 문서를 토큰 청킹합니다(size 1200, overlap 100).
2. LLM으로 엔티티·관계·클레임을 추출해 그래프를 만듭니다.
3. 그래프를 계층적 커뮤니티로 클러스터링합니다(max_cluster_size 10).
4. 커뮤니티마다 요약 리포트를 생성합니다.

즉 "전역 질문에 답할 재료"를 **쿼리 시점이 아니라 인덱싱 시점에 LLM 비용을 선지불해** 만들어 둡니다.

#### A-1. Global Search: 커뮤니티 리포트 map-reduce + 동적 커뮤니티 선별

- **동작 흐름:** `global_search_streaming` → `read_indexer_reports(community_level, dynamic_community_selection)` → `get_global_search_engine(map/reduce/knowledge 프롬프트)` → `GlobalCommunityContext.build_context` → `conversation_history.build_context`(user turn만) → (옵션) `dynamic_community_selection.select(query)` → `build_community_context(shuffle_data=True, single_batch=False, max_context_tokens)` → 배치별 map → reduce

- **핵심 구현 디테일:**
  - **배치 분할:** 리포트를 `shuffle_data=True`로 섞은 뒤 `max_context_tokens = 12_000` 단위의 **여러 배치**(`single_batch=False`)로 나눕니다. 배치마다 대화 히스토리 prefix를 붙여 map 단계에 넣습니다.
  - **출력 길이 상한:** map 출력은 `map_max_length = 1000`, reduce 출력은 `reduce_max_length = 2000`으로 제한합니다.
  - **재현성:** shuffle에 쓰는 `random_state = 86`이 기본값으로 고정되어 있습니다.
  - **동적 선별:** `dynamic_community_selection`을 켜면 LLM이 각 커뮤니티 리포트의 관련도를 평가합니다.
    - `dynamic_search_threshold = 1` 이상인 리포트만 남깁니다.
    - 반복 평가 횟수는 `dynamic_search_num_repeats = 1`입니다.
    - 관련 커뮤니티가 없을 때 내려갈 최대 계층은 `dynamic_search_max_level = 2`입니다.
    - `dynamic_search_keep_parent = False`, `dynamic_search_use_summary = False`가 기본값입니다.
  - **비용 계측:** 선별에 쓴 `llm_calls`, `prompt_tokens`, `output_tokens`를 검색 결과의 비용 집계에 **합산**합니다.

- **실제 구현 코드:**
  - [community_context.py (L96-L147)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/global_search/community_context.py#L96-L147) — 동적 선별, 비용 누적, 다중 배치 컨텍스트 생성
  - [global_search_config.py (L47-L67)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/models/global_search_config.py#L47-L67) — 동적 선별 설정 필드
  - [query.py (L127-L187)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/api/query.py#L127-L187) — 리포트 로드와 엔진 생성

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: 벡터 top-k가 구조적으로 답할 수 없는 "주요 테마·추세" 질문에 코퍼스 전체를 요약한 재료로 대응합니다. 동적 선별은 무관한 커뮤니티의 map 호출을 줄여 비용과 노이즈를 함께 줄입니다.
  - 단점: 정적 모드에서는 지정 레벨의 **모든 리포트를 map**하므로 LLM 호출 수가 리포트 수에 선형 비례합니다. 동적 선별도 평가용 LLM 호출이 따로 들어 지연이 늘어납니다.
  - 적용 상황: "데이터셋 전체의 주요 이슈는?" 같은 전역 요약형 질문.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `api/query.py` docstring: *"Enable dynamic community selection instead of using all community reports at a fixed level. Note that you can still provide community_level cap the maximum level to search."*
    - `global_search_config.py` 필드 설명: threshold는 *"Rating threshold to include a community report"*, max_level은 *"maximum level of community hierarchy to consider if none of the processed communities are relevant"*.
    - Global Search 설계 자체를 다룬 PR/Issue는 수집된 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - `max_level`과 `keep_parent` 조합으로 보아, 커뮤니티 계층을 **위에서 아래로 내려가며 관련도를 평가**하는 구조입니다. 고정 레벨 전체 스캔보다 적은 비용으로 적절한 세분화 수준을 찾으려는 의도로 추정됩니다.
    - 선별 비용을 결과에 합산하는 것은 "동적 선별이 정말 싸다"는 주장을 검증할 수 있게 만드는 **계측 설계**입니다. 검색 모드 간 비용을 공정하게 비교하려는 목적으로 보입니다.

#### A-2. DRIFT Search: 커뮤니티 primer → 후속 질의 → 로컬 검색 반복

- **동작 흐름:** `DRIFTSearch.search` → (`query_state.graph`가 비어 있으면) `context_builder.build_context(query)` → `PrimerQueryProcessor`로 쿼리 임베딩 → `convert_reports_to_df` → `check_query_doc_encodings` → 벡터화 코사인 유사도 → `nlargest(drift_k_followups)` → `primer.search(top_k_reports)` → `_process_primer_results` → `DriftAction.from_primer_response` → `while epochs < n_depth:` `rank_incomplete_actions` → 상위 k개 `_search_step`(`tqdm_asyncio.gather`) → `add_action` / `add_all_follow_ups`

- **핵심 구현 디테일:**
  - **primer 단계:**
    - 리포트 임베딩(`full_content_embedding`)과 쿼리 임베딩의 코사인 유사도로 상위 `drift_k_followups = 20`개 리포트를 고릅니다.
    - 임베딩이 누락되면 `ValueError`로 즉시 실패합니다.
    - `primer_folds = 5`, `primer_llm_max_tokens = 12_000`.
  - **primer 결과 처리:**
    - `intermediate_answer`를 병합하고 `follow_up_queries`를 모은 뒤, 평균 score로 루트 액션을 만듭니다.
    - 응답에 두 필드가 없으면 `RuntimeError`가 발생합니다.
  - **반복 루프:**
    - `n_depth = 3` 에폭 동안 미완료 액션을 점수 순으로 정렬합니다.
    - 상위 `drift_k_followups`개를 LocalSearch로 `concurrency = 32` 병렬 실행합니다.
    - 에폭당 최대 20회의 로컬 검색 LLM 호출이 일어납니다.
  - **DRIFT 전용 LocalSearch 설정:**
    - `text_unit_prop = 0.9`로 원문 텍스트 유닛 비중을 크게 높입니다.
    - `response_format_json_object=True`로 JSON 응답을 강제합니다.
    - `local_search_temperature = 0`, `reduce_temperature = 0`.
    - `local_search_max_data_tokens = 12_000`.

- **실제 구현 코드:**
  - [drift_context.py (L168-L229)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/drift_context.py#L168-L229) — primer 임베딩, 호환성 검사, 코사인 top-k
  - [search.py (L111-L157)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L111-L157) — `_process_primer_results`
  - [search.py (L219-L263)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L219-L263) — n_depth 반복 루프
  - [search.py (L71-L109)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L71-L109) — `init_local_search`(text_unit_prop 0.9, JSON 강제)

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: 글로벌 요약으로 방향을 잡고 원문 근거로 세부를 채우는 **진짜 하이브리드 탐색**입니다. `QueryState`로 상태를 유지하므로 warm start가 가능합니다.
  - 단점: 최악의 경우 primer 1회에 더해 3에폭 × 20개 LocalSearch가 실행되어 비용과 지연이 큽니다. JSON이 한 번만 깨져도 루프가 중단됩니다. `llm_call_offset`이 `len(actions) - drift_k_followups`로 계산되어 음수가 누적될 수 있는 등 비용 계측의 해석이 모호합니다.
  - 적용 상황: 단일 검색으로는 근거가 부족해 여러 하위 질문으로 분해해야 하는 복합 질의.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #1285: *"This PR adds a dynamic, graph reasoning module for performing GraphRAG queries."*
    - PR #1285: *"The QueryState and DRIFTAction objects were built to accommodate experimenting with different forms of reasoning chains."*
    - `drift_context.py` 주석: *"Vectorized cosine similarity computation"*.
  - 🧠 **AI 코드 추론:**
    - 후속 질의를 점수로 랭킹해 상위 k개만 확장하는 방식은 **beam search형 탐색**입니다. 비용 폭증을 `drift_k_followups`(폭)와 `n_depth`(깊이) 두 축으로 제한합니다.
    - 로컬 검색에서 `text_unit_prop`을 0.9로 높인 것은, 커뮤니티 요약은 primer에서 이미 소비했으니 후속 단계에서는 **원문 근거로 환각을 줄이려는** 의도로 보입니다. 요약의 요약을 다시 읽으며 생기는 정보 왜곡을 막는 장치입니다.

---

### 해결 방식 B. RAGFlow — "원 질문 어휘 근거로 순위만 보정하고, 메모리는 4-arm 독립 검색 후 RRF로 융합한다(fail-open)"

RAGFlow의 Go 백엔드에는 두 경로가 있습니다.

- **고정 파이프라인:** `ChatPipelineService.AsyncChat`이 질의 정제 → 하이브리드 검색 → rerank → child chunk 보강 → citation 프롬프트 → LLM 순서로 처리합니다.
- **에이전트 경로:** eino ADK 기반 ReAct 에이전트가 `search_chunks`/`grep_chunks`/`list_chunks` 도구를 반복 호출합니다. 기본 상한은 120회입니다.

여기서는 **검색 계층의 근거 보정**과 **메모리 4-arm 융합**에 집중합니다.

#### B-1. Evidence Rank: 어휘 근거는 "정렬 점수"에만, similarity와 threshold는 불변

- **동작 흐름:** `RetrievalRequest.EvidenceQuery`(확장 전 원 질문, 비어 있으면 생략) → `evidenceTerms` → `evidenceText` → `evidenceIndex` → `evidenceRank` → (옵션) `diversifyDatasets`

- **핵심 구현 디테일:**
  - **용어 추출 (`evidenceTerms`):**
    - 숫자만으로 된 질문은 **식별자로 보고 그대로** 씁니다.
    - 그 외에는 중국어·영어 불용어를 제거합니다.
    - analyzer 토큰을 **최대 8개**까지 채우고, 원형 단어로 **총 10개**까지 보충합니다.
  - **엔진별 비교 대상 (`evidenceText`):**
    - ES/OpenSearch는 저장된 analyzer 토큰 필드(`content_ltks`/`title_tks`)와 비교합니다.
    - Infinity는 원문으로 fallback합니다.
  - **매칭 규칙 (`evidenceIndex`):**
    - 띄어쓰기 언어는 **단어 경계 일치**를 요구합니다.
    - 한자·가나·한글은 **연속 텍스트 내부 일치**도 허용합니다.
  - **점수 계산 (`evidenceRank`):**
    - hit가 있으면 `score + evidenceBoost(0.5) + mean(64 / (64 + pos))`입니다. 앞부분에 등장할수록 가중치가 커집니다.
    - 질문 전체가 그대로 일치하면 **+3**, 가장 구체적인 `#` heading 라벨이 질문에 포함되면 **+1**을 더합니다.
    - **어휘 근거가 없는 후보도 버리지 않고 원래 점수를 유지**합니다.
  - **데이터셋 다양성:** `DiversifyDatasets`가 켜져 있으면 `kb_id`별 첫 hit를 앞으로 올립니다.
  - **rerank 여유분:** 에이전트 어댑터는 기본 `topN = 8`이고, `KNNTopK`가 없으면 `TopN*4`로 fallback해 rerank에 후보 여유를 줍니다.

- **실제 구현 코드:**
  - [retrieval.go (L68-L101)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L68-L101) — `RetrievalRequest`(EvidenceQuery, VectorSimilarityWeight, RerankCandidatesCount, VectorOnly)
  - [retrieval.go (L122-L165)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L122-L165) — `evidenceTerms`
  - [retrieval.go (L207-L265)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L207-L265) — `evidenceBoost` / `evidenceRank`
  - [retrieval_nlp.go (L27-L58)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agent/tool/retrieval_nlp.go#L27-L58) — 에이전트 요청 → 하이브리드 검색 요청 변환

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: 질의 확장이나 번역으로 생긴 의미 drift를 **원 질문의 어휘로 다시 묶어** 줍니다. 보고용 similarity와 threshold가 바뀌지 않으므로 기존 필터 동작과 UI 점수가 회귀하지 않습니다. 엔진마다 다른 토큰 저장 방식(stemmed/raw)도 흡수합니다.
  - 단점: 어휘 휴리스틱이라 동의어나 패러프레이즈 근거는 boost를 받지 못합니다. 불용어 목록이 중·영 하드코딩이라 다른 언어에는 그대로 적용되지 않습니다. 한국어는 CJK 내부 일치 규칙 덕분에 매칭은 되지만 불용어 제거는 적용되지 않습니다.
  - 적용 상황: 사내 규정이나 매뉴얼처럼 질문의 고유명사·식별자가 정답 chunk에 그대로 등장하는 지식베이스.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `retrieval.go` 주석: *"evidenceBoost is applied only to the ordering score, never to the reported similarity or its threshold."*
    - *"Candidates with no lexical support keep their original score instead of being discarded."*, *"never let the majority gate remove a semantically relevant vector hit."*
    - `retrieval_nlp.go` 주석: *"fallback KNNTopK=TopN\*4 so rerank has headroom"*
    - PR #23663(아래 3절): 그림 설명 child chunk 도입 시 *"retaining its earliest valid evidence position"*. evidence 위치 정보를 보존해야 할 신호로 다룬다는 점이 명시되어 있습니다.
  - 🧠 **AI 코드 추론:**
    - 근거 검증을 **필터가 아니라 tie-breaker**로만 쓰는 보수적 설계입니다. threshold 의미가 바뀌는 회귀를 피하고, "어휘가 안 맞으면 버린다"는 공격적 규칙이 의미 hit를 죽이는 재현율 손실도 막습니다.
    - 숫자 질문을 식별자로 보존하는 분기는 사번이나 조항 번호가 stemming·불용어 처리 과정에서 손상되는 문제를 막으려는 것으로 추정됩니다.

#### B-2. 메모리 회상: semantic / bm25 / graph / temporal 4-arm 독립 검색 → Go측 RRF (fail-open)

- **동작 흐름:** `memoryArmSelection(params["arms"])` → `ValidateMemoryArms`(알 수 없는 arm 이름은 400) → temporal 게이팅 → arm별 `searchMemoryArm` → 실패 arm은 `noteArmError` → RRF 융합 → `orderSupersededLast` → `memoryFusionDepth`로 pool 절단 → reranker

- **핵심 구현 디테일:**
  - **arm별 설정:**

    | arm | 쿼리 | 가중치 / 설정 |
    |---|---|---|
    | semantic | `memoryMessageDenseExpr` | Weight 1 |
    | bm25 | `memoryMessageTextExpr` | Weight 0.5, `keywords_similarity_weight` 기본 0.7 |
    | graph | `memoryGraphArm` | Weight 1, 시작 엔티티 `memoryGraphEntityLimit = 5` |
    | temporal | 시간창 쿼리 | `memoryTemporalArmWeight = 0.8` |

  - **temporal 게이팅:** 명시적으로 요청되지 않았고 `memoryQuestionWindow`(질문의 시간창)도 없으면 비활성화합니다. 시간창이 있을 때만 **투표권**을 줍니다.
  - **후보 수:** `memoryArmCandidateCap = 120`(arm당, 총 480 후보), `similarity_threshold` 기본 0.2.
  - **부분 장애 처리:** 실패한 arm은 warn 로그만 남기고 attempted/succeeded 카운트를 올린 뒤 계속 진행합니다.
  - **무효화된 사실 처리:** `orderSupersededLast`가 `invalid_at`이 있는(이미 무효화된) 행을 **안정 분할로 뒤로** 보냅니다.

- **실제 구현 코드:**
  - [memory_retrieval.go (L17-L55)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L17-L55) — 4-arm 설계 주석과 상수
  - [memory_retrieval.go (L175-L194)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L175-L194) — `orderSupersededLast`
  - [memory_retrieval.go (L242-L317)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L242-L317) — `searchFactsWithArms`(게이팅, arm 검색, fail-open)

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: 엔진에 새 기능을 요구하지 않고 그래프·시간 축 recall을 추가합니다. `arms` 파라미터로 arm 단위 ablation을 할 수 있습니다. 부분 장애에도 응답을 유지합니다.
  - 단점: arm 수만큼 엔진 쿼리가 늘어 지연과 부하가 커집니다. graph arm의 엔티티 매칭이 어휘 기반이라 잡음이 많다는 점은 코드 주석도 인정합니다.
  - 적용 상황: 여러 세션에 걸친 장기 대화 메모리에서 인물·엔티티나 기간 기준으로 사실을 회상해야 할 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - 헤더 주석: *"One hybrid query ... misses what a long conversation needs: a subject reached through the entity network, and a period reached through the time window."*
    - cap 주석: *"at 40 a single session's newest rows filled the whole arm ... (measured on BEAM: 49 of 60 retrieved rows came from the last session)"*
    - temporal 주석: *"Measured on BEAM, 42.9% of the rows it contributed carried the newest date"* → 시간창이 있을 때만 투표권을 줍니다.
    - *"one unavailable arm costs its own recall only, while every arm failing means the query could not run."*
    - 이 메커니즘 자체에 대한 PR/Issue는 수집된 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - 엔진 내부 fusion 대신 **Go측 RRF**를 택한 것은 ES/Infinity 등 여러 엔진에서 동일한 동작을 보장하고, arm별 기여도를 관측하려는 목적으로 보입니다.
    - cap을 40에서 120으로 올린 결정은 **측정값(BEAM)으로 튜닝된 상수**입니다. 다른 데이터 분포에서는 재측정이 필요하다는 뜻이기도 합니다.

---

### 해결 방식 C. GPT Researcher — "learning마다 출처 URL을 붙여 추적하고, 프롬프트로 인용을 의무화하며, 컨텍스트는 조건부로 압축한다"

#### C-1. Deep Research: learning–citation 매핑 + 후속 질문 재검색

- **동작 흐름:** `generate_search_queries`(strategic LLM, temperature 0.4, `{query, researchGoal}` JSON) → `parse_search_queries_response`(json_repair, 실패 시 `Query:`/`Goal:` 정규식 폴백) → 검색·스크랩 → `parse_research_results_response`(learnings + citations dict + followUpQuestions, 인용이 없으면 `URL_PATTERN`으로 본문에서 URL 분리) → followUpQuestions로 다음 depth → `ResearchProgress` 추적 → `trim_context_to_word_limit` → 인용 의무 프롬프트로 리포트 작성

- **핵심 구현 디테일:**
  - **탐색 규모:** `deep_research_breadth` 기본 4, `deep_research_depth` 기본 2, `deep_research_concurrency` 기본 2입니다. 동시성이 1 미만이면 `ValueError`가 납니다.
  - **입력 정규화:** 공백뿐인 값은 **검증 전에 정규화**해 거부합니다. 빈 문자열이 검증을 통과한 뒤 잘리는 버그를 막기 위함입니다.
  - **컨텍스트 트리밍:** `MAX_CONTEXT_WORDS = 25000`. `trim_context_to_word_limit`은 **역순으로 누적**해 최신 항목을 보존합니다.
  - **인용 규칙:** `generate_report_prompt`는 모든 실질적 주장·수치·인용에 출처를 요구하고, **제공된 정보에 없는 출처는 인용하지 못하게** 합니다.

- **실제 구현 코드:**
  - [deep_research.py (L86-L131)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L86-L131) — `parse_search_queries_response`
  - [deep_research.py (L165-L227)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L165-L227) — `parse_research_results_response`
  - [deep_research.py (L235-L253)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L235-L253) — `trim_context_to_word_limit`
  - [deep_research.py (L255-L281)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L255-L281) — `ResearchProgress` / `__init__`
  - [prompts.py (L306-L312)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/prompts.py#L306-L312) — 인용 의무 규칙

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: learning 단위로 URL이 매핑되어 최종 리포트에서 근거를 역추적할 수 있습니다. JSON + 정규식 이중 파싱으로 LLM 출력 형식 편차에 강합니다.
  - 단점: **인용의 진위**(URL 내용이 실제로 주장을 뒷받침하는지)는 검증하지 않습니다. 단어 수 기반 트리밍은 관련도와 무관하게 오래된 항목을 버립니다. breadth × depth로 비용이 곱셈적으로 늘어납니다.
  - 적용 상황: 여러 단계의 질문 연쇄가 필요한 탐색형 심층 조사.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `deep_research.py` L17 주석: 안전 여유분을 두려고 컨텍스트 최대 단어를 25k로 둡니다.
    - L101-102 주석: 공백뿐인 값이 통과한 뒤 빈 문자열로 잘리지 않도록 검증 전에 정규화합니다.
    - `prompts.py` L310: 모든 실질적 주장·수치·인용에 출처 인용을 붙이고, 제공된 정보에 없는 출처는 인용하지 말 것을 규정합니다.
    - PR/Issue는 수집된 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - 환각 방지를 별도 검증기 없이 **"구조화 추출 + 프롬프트 인용 규칙"**으로 해결하는 경량 접근입니다. 생성 단계에서 예방하는 쪽에 무게를 둡니다.
    - 동시성 기본값 2는 API 레이트리밋과 비용을 의식한 보수적 설정으로 보입니다.

#### C-2. 컨텍스트 압축: 임베딩 필터 ↔ BM25, 작은 문서는 압축 생략

- **동작 흐름:**
  - **임베딩 경로:** `async_get_context`가 `total_chars`를 계산합니다. 8000 미만이면서 문서 수가 `max_results` 이하이면 fast path로 원문을 반환합니다. 빈 페이지만 있으면 빈 결과를 냅니다. 그 외에는 `RecursiveCharacterTextSplitter` + `EmbeddingsFilter`를 `DocumentCompressorPipeline`으로 묶고, `estimate_embedding_cost`를 기록한 뒤 `_invoke_with_timeout`(120초)으로 실행합니다.
  - **Lexical 경로:** `tokenize`(불용어 제거, 경량 stem, CJK bigram) → `bm25_scores(k1=1.5, b=0.75)` → 상대 임계값 필터 → 점수가 전부 0이면 각 페이지 앞부분 청크로 폴백합니다.
  - **작성 단계:** `rank_written_sections`(relative_threshold 0.5)로 이미 작성한 섹션 중 관련 있는 것을 찾아 중복 서술을 피합니다.

- **핵심 구현 디테일:**
  - `COMPRESSION_THRESHOLD = 8000`, `SIMILARITY_THRESHOLD = 0.35`(env로 변경 가능)
  - `chunk_size=1000`, `chunk_overlap=100`
  - `DEFAULT_EMBEDDING_TIMEOUT = 120.0`
  - `_MAX_CONTENT_CHARS = 50000` — 임베딩 API 요청당 토큰 한도 초과를 방지합니다.

- **실제 구현 코드:**
  - [compression.py (L192-L240)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L192-L240) — fast path, 비용 기록, 타임아웃 압축
  - [compression.py (L36-L74)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L36-L74) — `embedding_timeout` / `_invoke_with_timeout`
  - [lexical.py (L59-L125)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L59-L125) — `tokenize` / `bm25_scores` / `select`
  - [lexical.py (L131-L154)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L131-L154) — `rank_written_sections`
  - [retriever.py (L9-L18)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/retriever.py#L9-L18) — `_MAX_CONTENT_CHARS`

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: 소규모 문서는 임베딩 호출을 아예 생략합니다. BM25 경로는 API·모델·자격증명 없이 동작하고 한중일 문서도 지원합니다.
  - 단점: 임베딩과 BM25가 **양자택일**이라 RAGFlow식 진정한 하이브리드 랭킹이 아닙니다. 타임아웃이 나도 백그라운드 스레드가 계속 돌아 비용이 발생할 수 있습니다. 고정 임계값 0.35는 임베딩 모델마다 분포가 달라 과소 또는 과다 필터링을 일으킵니다.
  - 적용 상황: 많은 웹 페이지를 스크랩해 제한된 컨텍스트 창에 핵심만 넣어야 할 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `compression.py` docstring: 작은 문서 집합에서는 비싼 압축 파이프라인을 건너뛰고 문서를 그대로 씁니다.
    - `retriever.py` 주석: 스크랩한 PDF 같은 큰 문서는 임베딩 API 토큰 한도(예: OpenAI 요청당 300000토큰)를 넘을 수 있어 기본 50000자로 제한합니다.
    - `lexical.py` docstring: API·모델·임베딩 없이 로컬에서 밀리초 단위로 동작하는 의존성 없는 필터입니다.
    - `lexical.py` L93-95: 관련 문단이 하나뿐인 페이지가 예산을 채우려고 잡다한 내용까지 끌어오지 않도록 `relative_threshold`를 둡니다.
  - 🧠 **AI 코드 추론:**
    - 압축 단계를 **비용 최적화 지점**으로 보고 임베딩을 "필요할 때만" 호출하도록 만든 설계입니다.
    - `relative_threshold`는 절대 점수가 아닌 **페이지 내 최고점 대비 비율**이라, 근거가 희박한 페이지에서 잡음 chunk가 컨텍스트로 섞여 드는 것을 줄여 간접적으로 환각을 억제합니다.

---

### 해결 방식 D. DeepEval — "claim 단위 분해 판정과 번호 인용 대조로 환각·오귀속을 사후 측정한다"

DeepEval은 검색을 개선하지 않습니다. 대신 A~C가 만든 답변이 **실제로 근거에 기반했는지 측정**하는 검증 층을 맡습니다. 각 메트릭은 다음 흐름을 따릅니다.

1. `prepare_measure`로 필수 파라미터를 검증합니다.
2. `eval_mode`(LLM / HYBRID / SYSTEM_ONE 등)에 따라 채점 경로를 고릅니다.
3. `threshold`와 `strict_mode`로 통과 여부를 판정합니다.

#### D-1. FaithfulnessMetric: truths/claims 분해 후 claim별 모순 판정

- **동작 흐름:** `prepare_measure`(INPUT / ACTUAL_OUTPUT / RETRIEVAL_CONTEXT) → `a_run_system_one_eval`이 처리하면 즉시 반환 → `retrieval_context_to_strings` → `asyncio.gather(_a_generate_truths, _a_generate_claims)` → `_a_generate_verdicts` → `_
calculate_score` → `_a_generate_reason` → `success = score >= threshold`

- **핵심 구현 디테일:**
  - **두 갈래 동시 추출:**
    - `retrieval_context`에서는 **truths**(근거가 주장하는 사실 목록)를 뽑습니다.
    - `actual_output`에서는 **claims**(답변이 주장하는 사실 목록)를 뽑습니다.
    - 두 추출은 서로 독립이므로 `asyncio.gather`로 병렬 실행되고, 지연은 두 호출 중 긴 쪽 하나로 수렴합니다.
  - **claim별 판정:** 각 claim에 대해 truths와 비교한 verdict(`yes` / `no` / `idk`)를 받습니다. **`no`는 "컨텍스트와 모순"**이라는 뜻이고, `idk`는 "컨텍스트에서 확인할 수 없음"이라는 뜻입니다.
  - **점수 계산:** `no`가 아닌 verdict의 비율이 점수입니다. 기본 설정에서 `idk`는 **통과로 계산**됩니다. 모호한 claim에도 감점을 주려면 `penalize_ambiguous_claims` 옵션을 켜야 합니다.
  - **strict_mode:** 켜면 사실상 threshold 1로 동작해 하나라도 모순이 있으면 실패합니다.
  - **reason 생성:** 점수와 모순 verdict를 근거로 사람이 읽을 수 있는 설명을 만듭니다. 이 설명이 오답 원인 분석의 출발점이 됩니다.

- **실제 구현 코드:**
  - 수집 데이터에 DeepEval의 커밋 고정 퍼머링크가 포함되어 있지 않아 링크 대신 함수명으로 표기합니다. 참조 대상은 `FaithfulnessMetric`의 `_a_generate_truths`, `_a_generate_claims`, `_a_generate_verdicts`, `_calculate_score`입니다.

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: 답변 전체를 한 번에 "맞다/틀리다"로 채점하지 않고 **claim 단위로 분해**하므로 어느 문장이 환각인지 위치를 특정할 수 있습니다. 검색 계층과 독립적이라 A~C 어떤 파이프라인에도 붙일 수 있습니다.
  - 단점: 판정 기준이 "지지(support)"가 아니라 **"모순(contradiction)"**입니다. 컨텍스트에 아예 없는 내용을 지어낸 claim은 `idk`로 분류되어 기본 설정에서는 통과합니다. 표본 편향형 환각("전체 경향은 X다")은 개별 사실이 모순되지 않으면 잡히지 않습니다. 판정 LLM 호출이 최소 3회 들어 온라인 게이트로 쓰기에는 비쌉니다.
  - 적용 상황: 오프라인 회귀 평가, 프롬프트·검색 설정 변경 전후 비교, 샘플링 기반 프로덕션 모니터링.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - Faithfulness 메트릭의 판정 기준이나 `idk` 처리 정책을 다룬 PR/Issue는 수집된 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - truths와 claims를 **분리 추출한 뒤 대조**하는 구조는 "긴 컨텍스트 전체 vs 긴 답변 전체"를 한 번에 비교할 때 생기는 판정 LLM의 주의 분산을 줄이려는 설계로 보입니다.
    - `idk`를 기본 통과로 둔 것은, 답변에 흔히 들어가는 일반 상식이나 연결 문장까지 환각으로 몰지 않으려는 **위양성 억제** 선택으로 추정됩니다. 반대로 법무·의료처럼 "근거 없는 주장 = 위험"인 도메인에서는 이 기본값을 반드시 뒤집어야 합니다.

#### D-2. 번호 인용 대조와 검색/생성 책임 분리

- **동작 흐름:** 답변에서 `[n]` 표기 파싱 → claim과 `retrieval_context[n-1]` 대조 → (불일치 시) 다른 passage에서 지지되는지 재확인 → 오귀속 / 무근거 분류 → Contextual 계열 메트릭으로 검색 품질 별도 측정

- **핵심 구현 디테일:**
  - **오귀속 판정:** claim이 **인용한 passage**에서는 지지되지 않지만 **다른 passage**에서는 지지되면 "근거는 있으나 번호가 틀린" 오귀속으로 분류합니다. 어느 passage에서도 지지되지 않으면 무근거 claim입니다. 두 경우를 구분해야 처방이 달라집니다(오귀속 → 인용 프롬프트/후처리, 무근거 → 검색 또는 생성 억제).
  - **검색/생성 분리:** DeepEval의 Contextual 계열 메트릭(Precision / Recall / Relevancy)은 `retrieval_context` 자체의 품질을 채점합니다.
    - Contextual Recall이 낮으면 **검색이 근거를 못 가져온 것**입니다.
    - Contextual Recall은 높은데 Faithfulness가 낮으면 **생성이 근거를 무시한 것**입니다.
    - 1절의 "진단 불가" 문제를 정확히 이 2×2 분리로 해결합니다.

- **실제 구현 코드:**
  - D-1과 동일한 이유로 퍼머링크를 새로 추가하지 않습니다.

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: "출처가 있는 것처럼 보이는 거짓"을 정량화할 수 있는 유일한 층입니다. GPT Researcher(C-1)가 프롬프트로 강제한 인용 규칙이 실제로 지켜지는지 사후 검증합니다.
  - 단점: passage 번호 체계가 생성 프롬프트와 평가 입력에서 **정확히 같은 순서**여야 합니다. rerank나 child chunk 보강으로 순서가 바뀌면 판정 전체가 무의미해집니다.
  - 적용 상황: 인용이 사용자에게 노출되는 모든 제품(리서치 리포트, 법무·규정 QA).

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - 인용 대조 판정 로직에 대한 PR/Issue와 주석은 수집된 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - DeepEval의 메트릭 설계는 하나의 종합 점수보다 **원인별로 분해된 점수 조합**을 지향합니다. 이는 평가를 "합격/불합격 게이트"가 아니라 **디버깅 도구**로 쓰라는 신호로 읽힙니다.

---

## 3. Issue · PR 의사결정 과정 추적

네 레포의 의사결정 기록은 공통적으로 **"직관이 아니라 측정에서 출발한 결정"**이라는 패턴을 보입니다. 다만 근거가 PR에 남은 경우와 코드 주석에만 남은 경우가 섞여 있으므로 출처를 구분해 추적합니다.

### 3-1. GraphRAG: Global과 Local 사이의 공백을 DRIFT로 메우다 (PR #1285)

- **문제 인식:** Global Search는 전역 테마에 강하지만 원문 근거가 약하고, Local Search는 원문 근거에 강하지만 시야가 좁습니다. 복합 질의는 둘 다 필요합니다.
- **결정:** 커뮤니티 리포트를 **primer**로 써서 방향을 잡고, 후속 질의마다 Local Search로 원문까지 내려가는 반복 구조를 도입했습니다.
- 📌 **개발자 직접 근거:**
  - PR #1285: *"This PR adds a dynamic, graph reasoning module for performing GraphRAG queries."*
  - PR #1285: *"The QueryState and DRIFTAction objects were built to accommodate experimenting with different forms of reasoning chains."*
- 🧠 **AI 코드 추론:**
  - "experimenting"이라는 표현과 `QueryState`의 분리는 DRIFT가 **완성된 알고리즘이 아니라 실험 플랫폼**으로 설계되었음을 뜻합니다. 그래서 `n_depth`, `drift_k_followups` 같은 탐색 축이 모두 설정값으로 노출되어 있습니다.
  - 2절에서 지적한 `llm_call_offset` 계산의 모호함도, 계측보다 탐색 구조 실험을 우선한 초기 설계의 흔적으로 보입니다.

### 3-2. RAGFlow: BEAM 측정이 상수와 게이팅을 결정하다

- **문제 인식 1 — 최신 세션 편향:** arm당 후보 cap 40에서는 마지막 세션 행이 arm 전체를 채웠습니다.
  - 📌 **개발자 직접 근거:** *"at 40 a single session's newest rows filled the whole arm ... (measured on BEAM: 49 of 60 retrieved rows came from the last session)"*
  - **결정:** `memoryArmCandidateCap`을 120으로 상향.
- **문제 인식 2 — temporal arm의 최신 날짜 편향:** temporal arm이 기여한 행의 42.9%가 최신 날짜였습니다.
  - 📌 **개발자 직접 근거:** *"Measured on BEAM, 42.9% of the rows it contributed carried the newest date"*
  - **결정:** 시간창이 질문에 있을 때만 temporal arm에 투표권을 부여(게이팅).
- **문제 인식 3 — 어휘 근거가 의미 hit를 죽이는 회귀:**
  - 📌 **개발자 직접 근거:** *"evidenceBoost is applied only to the ordering score, never to the reported similarity or its threshold."*, *"never let the majority gate remove a semantically relevant vector hit."*
  - **결정:** 근거 점수는 필터가 아닌 정렬 점수에만 반영.
- **문제 인식 4 — child chunk 보강 시 근거 위치 손실 (PR #23663):**
  - 📌 **개발자 직접 근거:** 그림 설명 child chunk 도입 시 *"retaining its earliest valid evidence position"*.
  - 🧠 **AI 코드 추론:** `evidenceRank`가 `64 / (64 + pos)`로 **등장 위치**를 점수에 쓰므로, chunk를 합치거나 보강할 때 위치 정보가 사라지면 정렬이 조용히 무너집니다. PR #23663은 이 결합 관계를 인지하고 위치를 명시적으로 보존한 결정입니다.

### 3-3. GPT Researcher: 운영 장애에서 역산한 방어 상수

- 📌 **개발자 직접 근거:**
  - `retriever.py` 주석: 스크랩한 PDF 같은 큰 문서가 임베딩 API 토큰 한도(예: 요청당 300000토큰)를 넘을 수 있어 50000자로 제한.
  - `deep_research.py` L101-102 주석: 공백뿐인 값이 검증을 통과한 뒤 빈 문자열로 잘리는 문제를 막기 위해 검증 전 정규화.
  - 위 결정과 연결된 PR/Issue 번호는 수집된 데이터에 명시적 언급이 없습니다.
- 🧠 **AI 코드 추론:** 두 상수 모두 "실제로 터진 입력"에서 역산된 방어 코드입니다. 환각 방지 로직보다 **파이프라인이 중간에 조용히 빈 컨텍스트로 진행하는 것**을 막는 데 투자했다는 점이 눈에 띕니다. 빈 컨텍스트로 생성된 답변은 가장 순수한 형태의 환각이기 때문입니다.

### 3-4. 의사결정 흐름 종합

```mermaid
flowchart LR
    P1["글로벌 질문 실패<br/>(표본 편향)"] --> D1["GraphRAG<br/>커뮤니티 요약 map-reduce"]
    D1 --> G1["원문 근거 부족"]
    G1 --> D2["PR #1285<br/>DRIFT: primer + Local 반복"]

    P2["검색 drift<br/>(고유명사 소실)"] --> D3["RAGFlow<br/>EvidenceQuery 정렬 보정"]
    D3 --> G2["의미 hit 손실 위험"]
    G2 --> D4["boost는 정렬에만<br/>threshold 불변"]
    D4 --> D5["PR #23663<br/>evidence 위치 보존"]

    P3["메모리 최신 편향"] --> M1["BEAM 측정<br/>49/60, 42.9%"]
    M1 --> D6["cap 40→120<br/>temporal 게이팅"]

    P4["근거 검증 부재"] --> D7["GPT Researcher<br/>인용 의무 프롬프트"]
    D7 --> G3["인용 진위 미검증"]
    G3 --> D8["DeepEval<br/>claim 분해 + 인용 대조"]
```

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | GraphRAG Global | GraphRAG DRIFT | RAGFlow Evidence Rank + 4-arm RRF | GPT Researcher | DeepEval |
|---|---|---|---|---|---|
| 작동 층위 | 인덱스 구조 + 쿼리 | 인덱스 구조 + 반복 쿼리 | 검색 순위 보정 | 생성 시 인용 강제 + 압축 | 사후 검증 |
| 글로벌 질문 대응 | 강함 (커뮤니티 전체 map-reduce) | 강함 (primer) + 세부 근거 | 약함 (top-k 기반) | 중간 (breadth × depth 탐색) | 해당 없음 (측정만) |
| 검색 drift 대응 | 해당 없음 | 후속 질의로 부분 대응 | 강함 (원 질문 어휘로 재정렬) | 약함 | Contextual 메트릭으로 탐지 |
| 근거 추적 단위 | 커뮤니티 리포트 | 리포트 + 텍스트 유닛 | chunk + evidence 위치 | learning ↔ URL | claim ↔ passage |
| 인덱싱 비용 | 매우 큼 (엔티티 추출·요약 LLM) | 매우 큼 (동일 인덱스) | 작음 (기존 인덱스 재사용) | 없음 (실시간 웹 검색) | 없음 |
| 쿼리당 LLM 호출 | 리포트 배치 수 + reduce (동적 선별 시 평가 호출 추가) | primer + 최대 3 × 20 Local | 0 (rerank 모델 제외) | breadth × depth에 비례 | 메트릭당 3회 내외 |
| 대표 실패 모드 | 요약 단계 정보 왜곡, 비용 폭증 | JSON 파싱 실패 시 루프 중단 | 동의어 근거 미보정, 비중·영 불용어 미지원 | 인용 진위 미검증, 오래된 learning 소실 | `idk` 통과, 판정 LLM 편향 |
| 재현성 장치 | `random_state = 86` | temperature 0 | 결정론적 정렬 | 낮음 (temperature 0.4) | judge 모델·프롬프트 고정 필요 |
| 관측성 | 선별 비용 합산 계측 | 비용 계측 해석 모호 | arm attempted/succeeded, `arms` ablation | 임베딩 비용 추정 기록 | claim별 verdict + reason |
| 부분 장애 처리 | 해당 없음 | 예외로 중단 | fail-open (arm 단위) | 타임아웃 120초 (백그라운드 잔존) | 해당 없음 |

### If-Then 아키텍처 선택 가이드

- **If** 질문의 30% 이상이 "전체 경향·주요 테마·리스크 요약"형이고 코퍼스가 자주 바뀌지 않는다
  **Then** GraphRAG 인덱스를 구축하고 Global Search(동적 선별 ON)를 기본 경로로 둡니다. 인덱싱 비용은 질의 수로 상각된다는 계산이 먼저 서야 합니다.

- **If** 전역 질문이지만 답변에 **원문 인용**까지 요구된다 (예: 감사 보고서)
  **Then** DRIFT를 쓰되 `n_depth`와 `drift_k_followups`를 줄인 상태에서 시작하고, JSON 실패 시 Local Search 단일 실행으로 폴백하는 래퍼를 둡니다.

- **If** 질의 재작성(번역·확장·HyDE)을 쓰고 있고 질문에 조항 번호·사번·서비스명 같은 식별자가 자주 등장한다
  **Then** RAGFlow식 Evidence Rank를 도입하되 **정렬 점수에만** 반영합니다. threshold를 건드리는 순간 기존 필터 동작과 대시보드 지표가 회귀합니다.

- **If** 장기 대화 메모리에서 "그 사람이 언제 뭐라고 했지?" 같은 엔티티·기간 질문이 실패한다
  **Then** arm별 독립 검색 + RRF로 바꾸고, `arms` 파라미터로 arm별 ablation부터 측정합니다. cap 같은 상수는 내 데이터로 재측정합니다.

- **If** 소스가 실시간 웹이고 인덱스를 미리 만들 수 없다
  **Then** GPT Researcher식 learning–URL 매핑 + 인용 의무 프롬프트를 쓰고, 반드시 DeepEval 계층으로 인용 진위를 샘플링 검증합니다.

- **If** 오답이 나왔는데 원인이 검색인지 생성인지 모른다
  **Then** 어떤 검색 개선보다 먼저 DeepEval의 Contextual Recall × Faithfulness 2×2 진단을 붙입니다. 측정 없이 고치는 것은 1절의 "비생산적 루프"입니다.

- **If** 법무·의료처럼 "근거 없는 주장"이 곧 사고인 도메인이다
  **Then** `penalize_ambiguous_claims`를 켜고 strict_mode로 게이트를 겁니다. 기본값의 `idk` 통과 정책은 이 도메인에서 허용되지 않습니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**사내 SRE 지식 어시스턴트.** 코퍼스는 다음과 같습니다.

- 3년치 장애 포스트모템 약 1,200건
- 서비스별 런북 약 400건
- 온콜 Slack 요약 스레드

질문 유형은 세 가지로 분류됩니다.

| 유형 | 예시 | 예상 비중 |
|---|---|---|
| 국소(local) | "payment-gateway 502 장애 때 롤백 절차는?" | 55% |
| 식별자(identifier) | "INC-2024-0817 근본 원인은?" | 25% |
| 전역(global) | "최근 1년 반복되는 근본 원인 테마 Top 5는?" | 20% |

현재 시스템은 BM25 + 벡터 하이브리드 top-8에 인용 프롬프트를 붙인 구조입니다. 온콜 엔지니어 피드백은 두 가지입니다.

- 식별자 질문에 **비슷한 다른 장애**의 내용이 섞입니다.
- 전역 질문에 **최근 몇 건만 보고** 단정합니다.

### 5-2. 실험군

| 실험군 | 구성 | 검증 대상 |
|---|---|---|
| **A (Baseline)** | 하이브리드 top-8 + 인용 의무 프롬프트 (GPT Researcher C-1 수준) | 현재 성능 기준선 |
| **B (검색 보정)** | A + 질의 재작성 전 원 질문 기반 Evidence Rank (정렬 점수 전용), rerank 후보 `TopN*4` | drift·식별자 혼선 감소 |
| **C (그래프)** | GraphRAG 인덱스 + Global Search(동적 선별 ON) / 국소 질문은 Local Search | 전역 질문의 표본 편향 해소 |
| **D (하이브리드)** | 질문 유형 라우터 → local·식별자는 B, global은 C(필요 시 DRIFT) + DeepEval 인용 대조 게이트(오귀속 시 1회 재생성) | 정확도·비용 균형점 |

### 5-3. 평가 세트 구성

- 유형별 균형 질문 300개(local 120 / identifier 90 / global 90).
- 전역 질문의 정답은 SRE 리드 2명이 포스트모템 전체를 보고 합의한 **테마 목록**으로 둡니다.
- 생성 모델과 **다른 계열의 judge 모델**을 사용하고, judge 프롬프트와 버전을 고정합니다.
- GraphRAG의 shuffle seed(`random_state`)와 생성 temperature를 고정해 실험 간 변동을 줄입니다. 각 실험군은 3회 반복 후 평균과 분산을 보고합니다.

### 5-4. 측정 지표

| 분류 | 지표 | 측정 방법 |
|---|---|---|
| 검색 | Recall@8, MRR (local·identifier) | 정답 chunk 라벨 대비 |
| 검색 | Contextual Recall | DeepEval |
| 전역 커버리지 | 테마 Recall / Precision | 답변 테마 vs 합의 테마 목록 |
| 근거성 | Faithfulness (`penalize_ambiguous_claims` ON/OFF 둘 다) | DeepEval |
| 인용 | 오귀속률, 무근거 claim률 | D-2 방식 인용 대조 |
| 비용 | 쿼리당 LLM 호출 수·토큰, 인덱싱 1회 비용 | GraphRAG 비용 집계 + 게이트웨이 로그 |
| 지연 | p50 / p95 응답 시간 | APM |

### 5-5. 검증 가설

- **H1 (B vs A):** 식별자 질문의 MRR이 유의미하게 오르고, local 질문 Recall@8은 **하락하지 않는다.** 정렬 점수만 바꾸므로 threshold 기반 회귀가 없어야 합니다. 하락한다면 evidence 용어 추출이 한국어 서비스명을 잘못 분절하고 있다는 신호입니다.
- **H2 (C vs A):** 전역 질문의 테마 Recall이 크게 개선된다. 대신 쿼리당 LLM 호출 수는 수 배 이상 늘어난다. 동적 선별 ON은 OFF 대비 호출 수를 줄이면서 테마 Recall 손실이 작을 것입니다.
- **H3 (D vs B, C):** D는 전 유형에서 B·C 각각의 최고 성능에 근접하면서, 전역 질문에만 그래프 비용을 쓰므로 **평균 비용은 C보다 훨씬 낮다.** 라우터 오분류율이 이 가설의 핵심 변수이므로 별도로 측정합니다.
- **H4 (인용 게이트):** 오귀속 시 재생성 1회는 오귀속률을 낮추지만 p95 지연을 늘린다. 재생성 후에도 오귀속이 남는 경우는 생성이 아니라 **passage 번호 순서 불일치**(rerank 이후 재정렬) 문제일 가능성이 높습니다.
- **H5 (Faithfulness 정책):** `penalize_ambiguous_claims` OFF에서 높게 나온 Faithfulness가 ON에서 크게 떨어진다면, 현재 시스템의 주요 환각 형태는 "모순"이 아니라 **"근거 없는 덧붙임"**입니다.

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **코퍼스 증분 업데이트:** 포스트모템이 매주 추가되면 GraphRAG 커뮤니티 구조와 리포트가 낡습니다. 전역 질문에 "최근 사건이 빠진 전체 경향"으로 답하는 **시간 편향형 환각**이 새로 생깁니다. 재인덱싱 주기와 비용을 운영 계획에 넣어야 합니다.
- **요약의 요약 왜곡:** Global Search는 커뮤니티 리포트(이미 LLM 요약)를 다시 map-reduce합니다. 원문에서 두 단계 떨어진 서술이므로 Faithfulness를 평가할 때 `retrieval_context`를 리포트로 둘지 원문으로 둘지에 따라 점수 의미가 완전히 달라집니다.
- **한국어 어휘 처리:** RAGFlow Evidence Rank는 CJK 내부 일치는 지원하지만 불용어 목록이 중·영 하드코딩입니다. "관련", "문제", "방법" 같은 한국어 고빈도어가 evidence 용어로 들어가 boost가 희석될 수 있습니다.
- **판정 모델 편향:** judge LLM이 생성 LLM과 같은 계열이면 같은 방향으로 틀립니다. 특히 전역 테마 질문은 judge도 "그럴듯한 일반화"를 통과시키기 쉽습니다.
- **무효화된 사실:** RAGFlow는 `invalid_at`이 있는 행을 뒤로 보낼 뿐 제거하지 않습니다. 후보가 적으면 무효화된 사실이 그대로 컨텍스트에 들어가므로, 생성 프롬프트에서 무효화 표시를 노출해야 합니다.

### 6-2. 프로덕션 체크리스트

1. **[ ] 검색/생성 분리 진단이 대시보드에 있는가?** Contextual Recall과 Faithfulness를 함께 기록하지 않으면 오답 원인을 분리할 수 없습니다.
2. **[ ] 근거 보정이 threshold를 건드리지 않는가?** boost·rerank 도입 전후로 필터 통과 건수와 보고 similarity 분포가 동일한지 회귀 테스트합니다.
3. **[ ] passage 번호 체계가 생성과 평가에서 일치하는가?** rerank·child chunk 보강·dedup 이후의 **최종 순서**를 생성 프롬프트와 평가 입력에 동일하게 넘기는지 확인합니다.
4. **[ ] 비싼 경로에 상한과 폴백이 있는가?** DRIFT의 `n_depth`·`drift_k_followups`, Deep Research의 breadth·depth, 임베딩 타임아웃에 상한을 두고, JSON 실패·타임아웃 시 단순 경로로 내려가는 폴백을 둡니다.
5. **[ ] 튜닝 상수를 내 데이터로 재측정했는가?** `memoryArmCandidateCap = 120`, `SIMILARITY_THRESHOLD = 0.35` 같은 값은 각 레포의 데이터에서 측정된 값입니다. 그대로 복사하지 말고 자체 평가 세트로 다시 잡습니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "GraphRAG는 인덱싱 비용이 엄청난데, 그냥 top-k를 50으로 키우면 안 되나요?"

**모범 사고 흐름:**
- 먼저 **문제의 성질**을 구분합니다. top-k 확대는 "정답 chunk가 순위 밖에 있는" 국소 질문의 recall 문제를 풉니다. 반면 전역 질문의 문제는 순위가 아니라 **표본 편향**입니다. 50개를 가져와도 유사도 상위 50개는 여전히 비슷한 사례 군집에 몰려 있어 코퍼스 전체를 대표하지 못합니다.
- GraphRAG는 커뮤니티 클러스터링으로 **코퍼스 전체를 덮는 요약 단위**를 만들고, map 단계에서 그 단위를 모두(또는 동적 선별로) 훑습니다. 즉 "얼마나 많이"가 아니라 "얼마나 고르게"를 해결합니다.
- 트레이드오프로 마무리합니다. 인덱싱 비용은 전역 질문의 비중과 코퍼스 변경 빈도로 상각해야 합니다. 전역 질문이 드물거나 코퍼스가 매일 바뀌면, 질문 시점에 문서를 클러스터링하고 군집 대표만 map하는 경량 대안이 더 합리적일 수 있습니다.

### Q2. "RAGFlow는 원 질문 어휘 근거를 왜 필터가 아니라 정렬 점수에만 쓰나요? 근거 없는 chunk는 버리는 게 환각 방지에 더 좋지 않나요?"

**모범 사고 흐름:**
- 필터로 쓰면 **재현율을 희생해 정밀도를 사는** 거래가 됩니다. 패러프레이즈나 동의어로 쓰인 정답 chunk는 어휘 근거가 없어 버려집니다. 코드 주석의 *"never let the majority gate remove a semantically relevant vector hit."*가 바로 이 위험을 지적합니다.
- 운영 관점의 회귀도 있습니다. threshold의 의미가 바뀌면 기존 필터 동작, UI 점수, 모니터링 지표가 모두 흔들립니다. 정렬 점수에만 반영하면 **변경 범위가 순서 하나로 격리**되어 롤백과 A/B가 쉽습니다.
- 환각 방지는 검색 한 층에서 끝내는 것이 아니라 생성 프롬프트(인용 의무)와 사후 검증(Faithfulness)으로 **다층 방어**하는 것이 맞습니다. 검색 층은 "올바른 근거를 앞에 두는" 역할까지만 맡는 것이 책임 분리 측면에서 깔끔합니다.

### Q3. "Faithfulness 점수가 0.95인데 사용자는 답변이 지어낸 거라고 합니다. 어떻게 설명하고 대응하시겠어요?"

**모범 사고 흐름:**
- 먼저 메트릭의 **판정 기준**을 의심합니다. Faithfulness는 claim이 컨텍스트와 **모순되는지**를 봅니다. 컨텍스트에 없는 내용은 `idk`로 분류되고 기본 설정에서는 통과합니다. 따라서 "모순은 없지만 근거도 없는 덧붙임"은 높은 점수를 받습니다.
- 대응은 세 단계입니다.
  1. `penalize_ambiguous_claims`를 켜고 재채점해 점수 차이로 덧붙임 환각의 비중을 측정합니다.
  2. 인용 대조로 오귀속인지 무근거인지 분류합니다. 오귀속이면 번호 순서 문제, 무근거면 생성 억제 문제입니다.
  3. 표본 편향형 환각("전체적으로 X가 많다")은 개별 claim이 모순되지 않아도 틀릴 수 있으므로, 전역 질문은 테마 Recall 같은 **집합 단위 지표**로 따로 평가합니다.
- 트레이드오프도 언급합니다. 엄격 모드는 위양성을 늘려 정상적인 연결 문장까지 실패시키므로, 도메인 위험도에 따라 정책을 다르게 가져갑니다.

### Q4. "메모리 회상에서 4개 arm 점수를 가중합하지 않고 RRF로 합친 이유는 뭐고, fail-open은 위험하지 않나요?"

**모범 사고 흐름:**
- **점수 척도 문제:** 코사인 유사도, BM25 점수, 그래프 hop 기반 점수, 시간창 점수는 분포와 범위가 모두 다릅니다. 가중합을 하려면 arm별 정규화가 필요하고, 그 정규화는 데이터 분포가 바뀔 때마다 다시 튜닝해야 합니다. RRF는 **순위만** 쓰므로 척도 차이에 강건하고 엔진(ES/Infinity)이 바뀌어도 동작이 같습니다. 대신 "1등이 압도적으로 높은 점수"라는 정보는 버립니다.
- **가중치는 여전히 존재:** RAGFlow도 bm25 0.5, temporal 0.8처럼 arm별 가중치를 두고, temporal은 시간창이 있을 때만 투표권을 줍니다. 측정(BEAM 42.9%)에서 나온 편향을 순위 융합 안에서 보정한 것입니다.
- **fail-open의 위험:** 장점은 *"one unavailable arm costs its own recall only"*라는 가용성입니다. 위험은 **조용한 품질 저하**입니다. graph arm이 며칠째 실패해도 응답은 나오므로 아무도 모릅니다. 따라서 fail-open을 쓰려면 arm별 attempted/succeeded 카운트를 알람으로 연결하고, 성공 arm 수가 기준 이하이면 응답에 "회상 범위 축소" 신호를 붙이는 등 **관측성과 반드시 짝을 지어야** 한다고 답합니다.
