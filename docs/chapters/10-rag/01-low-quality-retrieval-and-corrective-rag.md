---
chapter: "10"
chapter_title: "RAG"
problem_id: "10-01"
title: "초기 검색 결과가 부정확하거나 불충분할 때 어떻게 보정·재검색하는가"
repos: [ragflow, gpt-researcher, graphrag, lightrag]
tags: [hybrid-search, evidence-rerank, iterative-retrieval, query-decomposition, RRF, retrieval-diagnostics]
---

# Chapter 10. RAG — 문제 01. 초기 검색 결과가 부정확하거나 불충분할 때 어떻게 보정·재검색하는가

> **핵심 질문:** 검색 결과가 부정확하면 어떻게 대응하는가?

## 1. 발생 상황 (Problem Statement)

단순 Top-K 벡터 검색은 아래 네 가지 조건에서 자주 실패합니다.

| 실패 조건 | 구체적 예시 | 결과 |
|---|---|---|
| **식별자·전문 용어 질의** | "조항 3.2.1", "사번 20231145", "ERR_CONN_RESET" | 임베딩은 의미만 압축하므로 정확한 문자열이 맞는 chunk가 아니라 비슷한 주제의 chunk가 상위에 옵니다. |
| **복합 질의** | "A 서비스 장애 당시 B 팀이 바꾼 설정과 그 이후 재발 여부" | 질문 하나에 여러 하위 질문이 섞여 있어, 쿼리 벡터 하나로는 모든 근거 문서에 동시에 가까워질 수 없습니다. |
| **질의 확장·번역 이후의 의미 drift** | 시스템이 질문을 재작성하거나 번역하는 경우 | 확장된 쿼리가 원 질문의 핵심 고유명사를 희석합니다. |
| **"찾았지만 읽히지 않음"** | 정답 chunk는 검색됐지만 고정 길이 snippet이 정답 문장 바로 앞에서 잘림 | 모델은 근거 없이 답하거나 환각을 만듭니다. RAGFlow 코드 주석은 이를 *"the document surfaced as a snippet, but the paragraph carrying the answer was never read"* 라고 기록합니다. |

방치하면 다음과 같은 장애로 이어집니다.

- **정확도 저하:** 근거가 없는 답변이 그럴듯한 인용과 함께 나갑니다. 사용자는 오답을 신뢰하게 됩니다.
- **비용 폭증:** 보정 수단이 "더 큰 K"와 "더 긴 컨텍스트"뿐이면 토큰 비용이 선형으로 늘어나는데 정확도는 오르지 않습니다.
- **에이전트 루프 낭비:** 재검색 루프에 종료 조건이나 상한이 없으면 같은 쿼리를 반복합니다. 반대로 상한이 너무 낮으면 근거가 부족한 채로 루프가 끝납니다.
- **디버깅 불가:** 정답이 검색 단계, rerank 단계, 토큰 절단 단계 중 어디서 사라졌는지 알 수 없어 튜닝이 감에 의존하게 됩니다.

이 장에서 비교하는 네 오픈소스는 이 문제를 서로 다른 층위에서 다룹니다.

- **RAGFlow:** 한 번의 검색 안에서 순위를 보정합니다(evidence rerank, 다중 arm RRF, snippet shaping).
- **GPT Researcher:** LLM이 후속 질문을 생성해 재검색 루프를 돕니다.
- **GraphRAG:** 그래프 커뮤니티 primer에서 출발해 후속 질의를 beam 방식으로 확장합니다.
- **LightRAG:** 이중 키워드 기반 그래프·벡터 하이브리드 검색에 단계별 진단을 붙입니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. RAGFlow — "원 질문의 어휘 근거로 순위만 보정하고, 찾은 근거는 잘리지 않게 노출한다"

RAGFlow는 세 가지 메커니즘을 겹쳐 씁니다. 공통 원칙은 **보정은 하되, 기존 점수 의미와 recall은 깨지 않는다**입니다.

#### A-1. Evidence Rank: 확장 전 원 질문 어휘로 정렬 점수만 boost

- **동작 흐름:**
  `RetrievalRequest.EvidenceQuery에 확장 전 질문 설정 (비어 있으면 생략)` → `evidenceTerms로 근거 용어 추출` → `evidenceText로 엔진별 토큰 필드와 비교` → `evidenceIndex로 언어별 경계 규칙 적용` → `evidenceRank로 정렬 점수 가산` → `(옵션) diversifyDatasets로 kb_id별 첫 hit 승격`
- **핵심 구현 디테일:**
  - **근거 용어 추출(`evidenceTerms`)**
    - 질문이 숫자로만 되어 있으면 **식별자로 간주**하고 그대로 씁니다.
    - 그 외에는 중국어·영어 불용어를 제거합니다. analyzer 토큰을 **최대 8개**까지 채운 뒤, 원형 단어로 **총 10개**까지 보충합니다.
  - **엔진별 비교 대상(`evidenceText`)**
    - ES/OpenSearch는 저장된 analyzer 토큰 필드 `content_ltks`/`title_tks`와 비교합니다.
    - Infinity는 원문으로 fallback합니다.
    - 엔진마다 stemmed/raw 저장 방식이 다르기 때문에 이 차이를 흡수하는 단계입니다.
  - **경계 규칙(`evidenceIndex`)**
    - 띄어쓰기 언어는 단어 경계가 일치해야 합니다.
    - 한자·가나·한글은 연속 텍스트 내부의 부분 일치도 허용합니다.
  - **점수 계산(`evidenceRank`)**
    - hit가 있으면 `score + evidenceBoost(0.5) + 평균(64/(64+pos))`를 적용합니다. 근거 용어가 chunk 앞부분에 나올수록 가중치가 큽니다.
    - 질문 전체가 그대로 일치하면 **+3**, 가장 구체적인 `#` heading 라벨이 질문에 포함되면 **+1**을 더합니다.
  - **원칙:** boost는 **정렬용 점수에만** 들어갑니다. 보고용 `similarity`와 threshold는 건드리지 않습니다. 어휘 근거가 없는 의미 기반 hit도 버리지 않고 원래 점수를 유지합니다.
  - **에이전트 경로(`NLPRetrievalAdapter`)**
    - 기본 `topN = 8`입니다.
    - `KNNTopK`가 지정되지 않으면 `TopN*4`(=32)로 후보를 넓게 가져와 rerank가 고를 여유분을 확보합니다.
- **실제 구현 코드:**
  - [retrieval.go (L68-L101)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L68-L101): `RetrievalRequest` 정의(`EvidenceQuery`, `VectorSimilarityWeight`, `RerankCandidatesCount`, `VectorOnly`)
  - [retrieval.go (L122-L165)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L122-L165): `evidenceTerms`
  - [retrieval.go (L207-L265)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L207-L265): `evidenceBoost` / `evidenceRank`
  - [retrieval_nlp.go (L27-L58)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agent/tool/retrieval_nlp.go#L27-L58): `NLPRetrievalAdapter` 변환 규칙
- **장점:**
  - 질의 확장·번역으로 생긴 drift를 원 질문의 어휘로 다시 묶어 줍니다.
  - threshold와 UI 점수의 의미가 그대로여서 기존 필터 동작이 회귀하지 않습니다.
  - 추가 LLM 호출이 0회입니다.
- **단점:**
  - 동의어나 패러프레이즈로 쓰인 근거는 boost를 받지 못합니다.
  - 불용어 목록이 중국어·영어로 하드코딩되어 있어, 한국어 등 다른 언어는 analyzer 품질에 의존합니다.
- **적용하기 좋은 상황:** 사내 규정, 매뉴얼, 런북처럼 질문의 고유명사·식별자가 정답 chunk에 그대로 등장하는 지식베이스.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `retrieval.go` 주석: *"evidenceBoost is applied only to the ordering score, never to the reported similarity or its threshold."*
    - `retrieval.go` 주석: *"Candidates with no lexical support keep their original score instead of being discarded."*, *"never let the majority gate remove a semantically relevant vector hit."*
    - `retrieval_nlp.go` 주석: *"fallback KNNTopK=TopN*4 so rerank has headroom"*
    - PR [#23663](https://github.com/infiniflow/ragflow/pull/23663): *"a visible passage now uses the highest similarity and corresponding vector across its own hit and eligible description hits while retaining its earliest valid evidence position."*
  - 🧠 **AI 코드 추론:**
    - rerank 모델 점수와 어휘 근거 점수를 분리하고, 근거 검증을 **정렬 tie-breaker로만** 쓰는 보수적 설계로 보입니다. 이를 통해 threshold 의미가 바뀌는 회귀를 피합니다.
    - 숫자 질문을 식별자로 보존하는 분기는 사번이나 조항 번호 같은 정확 일치 질의가 stemming 과정에서 손상되는 문제를 막으려는 것으로 추정됩니다.

#### A-2. 메모리 회상: semantic/bm25/graph/temporal 4-arm 독립 검색 + Go측 RRF (fail-open)

- **동작 흐름:**
  `memoryArmSelection(params["arms"])` → `ValidateMemoryArms(알 수 없는 arm 이름은 400 에러)` → `temporal 게이팅` → `arm별 searchMemoryArm 실행` → `실패한 arm은 noteArmError(warn 로그)` → `RRF 융합` → `orderSupersededLast` → `memoryFusionDepth로 rerank pool 절단` → `reranker 호출`
- **핵심 구현 디테일:**
  - **arm별 구성**

    | arm | 표현식 / 입력 | 가중치 |
    |---|---|---|
    | semantic | `memoryMessageDenseExpr` | 1 |
    | bm25 | `memoryMessageTextExpr` | 0.5 (+ `keywords_similarity_weight` 기본 0.7) |
    | graph | `memoryGraphArm`, 시작 엔티티 `memoryGraphEntityLimit = 5` | 1 |
    | temporal | 시간창 기반 | `memoryTemporalArmWeight = 0.8` |

  - **temporal 게이팅:** 명시적으로 요청되지 않았고 `memoryQuestionWindow`(질문 안의 시간창)도 없으면 temporal arm은 투표에서 빠집니다.
  - **후보 상한:** arm당 `memoryArmCandidateCap = 120`, 총 최대 480개 후보입니다.
  - **fail-open:** 실패한 arm은 attempted/succeeded 카운트만 남기고 진행합니다. 일부 arm 실패는 그 arm의 recall 손실로만 끝나고, 전부 실패할 때만 쿼리 실패로 처리합니다.
  - **`orderSupersededLast`:** `invalid_at`으로 닫힌(더 이상 유효하지 않은) 사실을 안정 분할(stable partition)로 뒤로 보냅니다.
- **실제 구현 코드:**
  - [memory_retrieval.go (L17-L55)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L17-L55): 설계 의도 주석과 상수
  - [memory_retrieval.go (L175-L194)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L175-L194): `orderSupersededLast`
  - [memory_retrieval.go (L242-L317)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L242-L317): `searchFactsWithArms`
- **장점:**
  - 검색 엔진에 새 기능을 요구하지 않고 그래프·시간 축 recall을 추가합니다.
  - `arms` 파라미터로 arm 단위 ablation을 할 수 있어 오프라인 평가가 쉽습니다.
  - 부분 장애 시에도 응답을 유지합니다.
- **단점:**
  - arm 수만큼 엔진 쿼리가 늘어나 지연과 부하가 증가합니다.
  - graph arm의 엔티티 매칭이 어휘 기반이라 잡음이 많습니다(코드 주석이 이를 인정합니다).
- **적용하기 좋은 상황:** 여러 세션에 걸친 장기 대화 메모리에서 인물·엔티티나 기간을 기준으로 사실을 회상해야 하는 경우.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - 헤더 주석: *"One hybrid query ... misses what a long conversation needs: a subject reached through the entity network, and a period reached through the time window."*
    - cap 주석: *"at 40 a single session's newest rows filled the whole arm ... (measured on BEAM: 49 of 60 retrieved rows came from the last session)"*. cap을 40에서 120으로 올린 근거가 실측값입니다.
    - temporal 주석: BEAM 측정에서 temporal arm이 기여한 행의 42.9%가 가장 최신 날짜를 가지고 있었습니다. 그래서 시간창이 있을 때만 투표권을 줍니다.
    - 주석: *"one unavailable arm costs its own recall only, while every arm failing means the query could not run."*
    - PR/Issue 데이터: 수집된 PR/Issue 데이터에 이 메커니즘에 대한 명시적 언급은 없습니다(근거는 코드 주석에 있음).
  - 🧠 **AI 코드 추론:**
    - 엔진 내부 fusion 대신 Go측 RRF를 택한 것은 ES/Infinity 등 여러 엔진에서 동일한 동작을 보장하고, arm별 기여도를 관측하려는 목적으로 보입니다.
    - 명시적 `arms` 요청과 기본 활성화를 구분하는 설계는 프로덕션 게이팅과 ablation 실험을 하나의 코드 경로로 유지하기 위한 것으로 보입니다.

#### A-3. Snippet Shaping: 정답 문장이 잘리지 않도록 문단·문장 경계로 확장

- **동작 흐름:**
  `snippetForMatches(content, start, end)` → `chunk ≤ 600 rune이면 통째로 반환` → `hit 간 거리 > 1200이면 (chunk ≤ 3000은 통째, 그보다 크면 첫 클러스터 + truncated 표시)` → `paragraphBounds로 구한 문단이 1200 이내면 문단 전체` → `그 외에는 양쪽 최소 240 rune + snapToWordStart/alignToSentenceStart(허용 오차 240)` → `literal 매치가 없는 BM25 hit는 previewForChunk`
- **핵심 구현 디테일:**
  - **상수:** `snippetWholeChunkRunes = 600`, `snippetSpanWholeChunkRunes = 3000`, `snippetMaxRunes = 1200`, `snippetMinContextRunes = 240`, `snippetAlignTolerance = 240`, `snippetWholeCollapseRatio = 0.9`
  - **적용 범위:** `grep_chunks`, `search_bm25_chunks`, `search_chunks` 세 locate 도구가 **하나의 규칙 세트**를 공유합니다.
  - **행동 신호:** `truncated`/`preview` 플래그가 모델에게 "이 chunk는 deep-read가 필요하다"는 다음 행동 신호가 됩니다. 에이전트 경로는 도구 호출 기본 상한이 120회이고, deep/shallow read chunk를 ledger에 기록합니다.
- **실제 구현 코드:**
  - [helper.go (L198-L225)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L198-L225): 상수와 근거 주석
  - [helper.go (L237-L252)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L237-L252): `previewForChunk`
  - [helper.go (L254-L320)](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L254-L320): `snippetForMatches`
- **장점:**
  - 키워드 span이 항상 fragment 안에 포함되도록 보장합니다.
  - "surfaced but never read" 실패 모드를 줄입니다.
- **단점:**
  - markdown의 빈 줄 기반 문단 가정에 의존합니다.
  - 통째 전송 규칙 때문에 컨텍스트 토큰 사용량이 늘 수 있습니다.
- **적용하기 좋은 상황:** 에이전트가 locate 도구로 후보를 훑은 뒤 선택적으로 deep-read하는 2단계 탐색형 RAG.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - 주석: *"a fixed byte window ends mid-sentence and hides the sentence right after the keyword — observed as the document surfaced as a snippet, but the paragraph carrying the answer was never read"*
    - 주석: *"A hard cap that cuts mid-sentence is worse than a few dozen extra runes: the cut sentence is exactly where the answer tends to sit."*
    - `previewForChunk` 주석: *"Shipping an empty snippet left the model holding a chunk_id and no text, which is how a document ends up surfaced but never read"*
  - 🧠 **AI 코드 추론:**
    - 검색 품질 문제를 "어떤 chunk를 찾았나"에서 "찾은 chunk의 어느 부분을 보여줬나"로 확장해 다룬 점이 특징입니다. 이 문제를 정의할 때 놓치기 쉬운 층위입니다.
    - rune 단위로 계산하는 것은 CJK 텍스트에서 바이트 절단 오류를 피하기 위한 것으로 보입니다.

---

### 해결 방식 B. GPT Researcher — "LLM이 learnings와 후속 질문을 뽑아 깊이 단위로 재검색한다"

- **동작 흐름:**
  `generate_search_queries(strategic LLM, temperature 0.4)가 {query, researchGoal} 배열 생성` → `parse_search_queries_response(json_repair 파싱, 실패 시 Query:/Goal: 정규식 폴백)` → `병렬 검색·스크래핑` → `parse_research_results_response로 learnings, citations, followUpQuestions 추출` → `followUpQuestions로 다음 depth 탐색` → `trim_context_to_word_limit(25000단어)`
- **핵심 구현 디테일:**
  - **탐색 파라미터:** `deep_research_breadth` 기본 4, `deep_research_depth` 기본 2, `deep_research_concurrency` 기본 2(1 미만이면 `ValueError`)
  - **진행 상태:** `ResearchProgress`가 `current_depth`, `breadth`, `completed_queries`를 추적합니다.
  - **출처 매핑:** learning마다 `sourceUrl`이나 `[citation]`을 붙입니다. 인용이 없으면 `URL_PATTERN`으로 본문에서 URL을 분리합니다.
  - **입력 정규화:** 공백뿐인 값이 검증을 통과한 뒤 빈 문자열로 잘리지 않도록, 검증 전에 정규화합니다.
  - **컨텍스트 트리밍:** `MAX_CONTEXT_WORDS = 25000`. 리스트를 역순으로 누적해 **최근 항목 우선**으로 보존합니다.
  - **리포트 프롬프트:** `generate_report_prompt`는 모든 실질적 주장에 인용을 요구하고, 제공되지 않은 출처는 인용하지 못하게 합니다.
- **실제 구현 코드:**
  - [deep_research.py (L86-L131)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L86-L131): `parse_search_queries_response`
  - [deep_research.py (L165-L227)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L165-L227): `parse_research_results_response`
  - [deep_research.py (L235-L253)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L235-L253): `trim_context_to_word_limit`
  - [deep_research.py (L255-L281)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/deep_research.py#L255-L281): `ResearchProgress` / `DeepResearchSkill.__init__`
  - [prompts.py (L306-L312)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/prompts.py#L306-L312): 인용 의무 규칙
- **장점:**
  - 초기 검색의 공백을 LLM이 "모르는 것"으로 명시화하고(followUpQuestions), 그것을 다음 검색 입력으로 씁니다. 쿼리 분해와 재검색이 하나의 루프로 묶입니다.
  - JSON 파싱과 정규식 라인 파싱의 이중 경로로 LLM 출력 형식 편차에 강합니다.
  - learning 단위 출처 매핑으로 최종 리포트에서 근거를 추적할 수 있습니다.
- **단점:**
  - URL 내용과 주장이 실제로 일치하는지는 검증하지 않습니다.
  - 단어 수 기반 트리밍은 관련도와 무관하게 오래된 항목을 버립니다. 초기 depth에서 얻은 핵심 근거가 먼저 사라질 수 있습니다.
- **적용하기 좋은 상황:** 웹처럼 열린 코퍼스에서 여러 단계의 질문 연쇄가 필요한 탐색형 심층 조사.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `deep_research.py` L17 주석: 안전 여유분을 두기 위해 컨텍스트 최대 단어를 25k로 둡니다.
    - L101-102 주석: 공백뿐인 값이 통과한 뒤 빈 문자열로 잘리지 않도록 검증 전에 정규화합니다.
    - `prompts.py` L310: 모든 실질적 주장, 수치, 인용에 출처를 붙이고, 제공된 정보에 없는 출처는 인용하지 말 것.
    - 수집된 PR/Issue 데이터에 명시적 언급은 없습니다.
  - 🧠 **AI 코드 추론:**
    - 환각 방지를 별도 검증기가 아니라 "구조화 추출 + 프롬프트 인용 규칙"으로 해결하는 경량 접근입니다.
    - 동시성 기본값 2는 API 레이트리밋과 비용을 의식한 보수적 설정으로 보입니다.
    - breadth와 depth가 곱셈적으로 작용하므로 단순 상한 계산으로도 호출 수가 depth에 따라 기하급수적으로 늘 수 있습니다. 기본값이 depth 2에 머무는 이유로 추정됩니다.

---

### 해결 방식 C. Microsoft GraphRAG (DRIFT) — "커뮤니티 primer로 방향을 잡고, 점수 상위 후속 질의만 beam처럼 확장한다"

- **동작 흐름:**
  `DRIFTSearch.search` → `query_state.graph가 비어 있으면 context_builder.build_context(query)` → `PrimerQueryProcessor로 query_embedding 생성` → `convert_reports_to_df(full_content_embedding 누락 시 ValueError)` → `check_query_doc_encodings` → `벡터화된 cosine similarity → nlargest(drift_k_followups)` → `primer.search(top_k_reports)` → `_process_primer_results(intermediate_answer, follow_up_queries, 평균 score → DriftAction.from_primer_response)` → `while epochs < n_depth: rank_incomplete_actions → 상위 drift_k_followups개 → _search_step(tqdm_asyncio.gather) → add_action / add_all_follow_ups`
- **핵심 구현 디테일:**
  - **기본값:** `drift_k_followups = 20`, `n_depth = 3`, `primer_folds = 5`, `primer_llm_max_tokens = 12_000`, `concurrency = 32`, `local_search_max_data_tokens = 12_000`, `local_search_temperature = 0`, `reduce_temperature = 0`
  - **DRIFT 전용 LocalSearch(`init_local_search`):**
    - `text_unit_prop`을 0.9로 두어 원문 텍스트 유닛 비중을 높입니다.
    - `drift_query`와 `k_followups`를 프롬프트에 주입하고 `response_format_json_object=True`로 응답을 받습니다.
  - **실패 조건:** primer 응답에 `intermediate_answer`나 `follow_up_queries`가 없으면 `RuntimeError`로 실패합니다.
  - **상태 관리:** `QueryState`가 액션 그래프를 유지하므로 warm start와 직렬화가 가능합니다.
- **실제 구현 코드:**
  - [drift_context.py (L168-L229)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/drift_context.py#L168-L229): `DRIFTSearchContextBuilder.build_context`
  - [search.py (L111-L157)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L111-L157): `_process_primer_results`
  - [search.py (L219-L263)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L219-L263): `DRIFTSearch.search` 반복 루프
  - [search.py (L71-L109)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L71-L109): `init_local_search`
- **장점:**
  - 글로벌 요약(primer)으로 큰 방향을 잡고 로컬 검색으로 세부 근거를 보강합니다.
  - 탐색 폭을 `drift_k_followups`, 깊이를 `n_depth` 두 축으로 명시적으로 제한합니다.
  - `QueryState` 덕분에 반복 확장과 warm start가 가능합니다.
- **단점:**
  - 에폭마다 최대 20개의 LocalSearch LLM 호출이 발생해 비용과 지연이 큽니다.
  - JSON 응답 형식이 깨지면 루프 전체가 중단됩니다.
  - 모든 리포트에 `full_content_embedding`이 있어야 하므로 인덱싱 설정 누락이 쿼리 실패로 직결됩니다.
- **적용하기 좋은 상황:** 그래프 인덱스를 이미 구축했고, 단일 검색으로는 근거가 부족해 여러 하위 질문으로 분해·탐색해야 하는 복합 질의.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR [#1285](https://github.com/microsoft/graphrag/pull/1285): *"This PR adds a dynamic, graph reasoning module for performing GraphRAG queries."*
    - PR #1285: *"The QueryState and DRIFTAction objects were built to accommodate experimenting with different forms of reasoning chains."*
    - `drift_context.py` 주석: *"Vectorized cosine similarity computation"*
  - 🧠 **AI 코드 추론:**
    - 후속 질의를 점수로 랭킹해 상위 k개만 확장하는 구조는 beam search형 탐색입니다.
    - `text_unit_prop = 0.9`는 커뮤니티 요약을 primer에서 이미 소비했으니 후속 단계에서는 원문 근거로 환각을 줄이려는 의도로 보입니다.
    - 같은 `drift_k_followups`가 primer용 리포트 top-k 선택(`nlargest`)과 에폭별 확장 폭에 함께 쓰입니다. 그래서 두 축을 독립적으로 튜닝하기 어렵습니다.
    - `llm_call_offset`이 `len(actions) - drift_k_followups`로 계산되어 음수가 누적될 수 있는 등, 비용 계측의 해석이 모호합니다.

---

### 해결 방식 D. LightRAG — "고수준·저수준 키워드로 그래프와 벡터를 동시에 치고, 단계별 진단으로 탈락 지점을 추적한다"

- **동작 흐름:**
  `QueryRequest 검증(validate_rag_query, keywords_length_check)` → `to_query_params()로 QueryParam 생성` → `hl_keywords/ll_keywords가 모두 비어 있으면 LLM으로 키워드 추출` → `local은 엔티티, global은 관계 top_k 검색` → `mix 모드에서는 청크 벡터 검색(chunk_top_k) 병합` → `enable_rerank가 켜져 있으면 rerank` → `max_entity_tokens / max_relation_tokens / max_total_tokens로 절단` → `(옵션) include_retrieval_diagnostics로 단계별 chunk ID 기록`
- **핵심 구현 디테일:**
  - **검색 모드:** `QueryParam.mode`는 local/global/hybrid/naive/mix/bypass 6가지이며 기본값은 `mix`입니다.
  - **기본 상수:** `DEFAULT_TOP_K = 40`, `DEFAULT_CHUNK_TOP_K = 20`, `DEFAULT_COSINE_THRESHOLD = 0.2`, `DEFAULT_RELATED_CHUNK_NUMBER = 5`, `DEFAULT_KG_CHUNK_PICK_METHOD = "VECTOR"`, `DEFAULT_MIN_RERANK_SCORE = 0.0`
  - **섹션별 토큰 예산:** `DEFAULT_MAX_ENTITY_TOKENS = 6000`, `DEFAULT_MAX_RELATION_TOKENS = 8000`, `DEFAULT_MAX_TOTAL_TOKENS = 30000`
  - **관계 후보 상한 역산:** 로컬 검색은 최대 `max(RELATION_CANDIDATE_LIMIT_FLOOR(2000), RELATION_CANDIDATE_LIMIT_MULTIPLIER(4) * max_relation_tokens // MIN_RECORD_TOKENS)`개의 관계만 읽습니다. 16토큰보다 짧은 관계 레코드는 없다는 전제입니다.
  - **진단 단계:** `merged → after_rerank → after_top_k → after_token_truncation → final_context` 순으로 chunk ID를 기록하며, 추가 검색이나 LLM 호출이 없습니다.
  - **알려진 제약:** `doc_ids`로 문서 범위를 제한해도 엔티티·관계 description 자체는 필터링되지 않습니다.
- **실제 구현 코드:**
  - [base.py (L95-L157)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/base.py#L95-L157): `QueryParam`(모드, top_k, 예산, hl/ll 키워드)
  - [base.py (L181-L231)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/base.py#L181-L231): `enable_rerank` / `include_retrieval_diagnostics` / `doc_ids`
  - [constants.py (L66-L85)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L66-L85): 기본값과 관계 후보 상한 공식
  - [query_routes.py (L41-L122)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/api/routers/query_routes.py#L41-L122): REST 레벨 검증
- **장점:**
  - 엔티티 중심(로컬) 질의와 주제 중심(글로벌) 질의를 하나의 인터페이스에서 처리합니다.
  - 섹션별 예산이 있어 관계 컨텍스트가 전체 창을 독점하지 못합니다.
  - 진단 기능이 "정답이 어디서 사라졌나"를 무료로 알려줍니다.
- **단점:**
  - 키워드 추출을 LLM에 의존하므로 추출 품질이 검색 품질을 좌우합니다.
  - 모드와 예산 파라미터가 많아 튜닝 부담이 큽니다.
  - rerank 모델 없이 `enable_rerank`가 기본 True인 상태로 운영하면 경고만 남고 실제 보정 효과가 없습니다.
- **적용하기 좋은 상황:** 문서 간 관계와 전역 주제를 함께 물어야 하는 지식베이스 QA. 특히 검색 파이프라인을 계측하며 튜닝해야 하는 초기 단계.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `base.py` docstring: `local`은 맥락 의존 정보, `global`은 전역 지식, `mix`는 지식 그래프와 벡터 검색 통합.
    - docstring: 두 키워드 리스트 모두에 쓸 수 있는 키워드가 없으면 LLM이 질의에서 둘 다 추출함.
    - `constants.py` 주석: 관계 후보 상한 공식과 "16토큰보다 짧은 관계 레코드는 없음".
    - docstring: diagnostics는 답변 중인 그 질의에서 나오며 추가 검색이나 LLM 호출이 없음.
    - 수집된 PR/Issue 데이터에 명시적 언급은 없습니다.
  - 🧠 **AI 코드 추론:**
    - 관계 후보 상한을 토큰 예산에서 역산하는 것은 "어차피 예산 때문에 버려질 후보는 읽지 않는다"는 비용 최적화로 보입니다.
    - 기본 모드를 `mix`로 둔 것은 그래프만 쓸 때 놓치는 원문 근거를 벡터 청크로 보완하려는 의도로 추정됩니다.
    - LightRAG 자체에는 재검색 루프가 없습니다. 진단 데이터가 외부 에이전트 루프의 재검색 트리거로 쓰이기 좋은 신호원이라는 점이 실무적 가치입니다.

---

## 3. Issue · PR 의사결정 과정 추적

수집된 PR은 RAGFlow #23663과 GraphRAG #1285 두 건입니다. 나머지 판단의 근거는 **코드 주석의 실측 데이터**(BEAM 수치 등)이므로, 아래에서는 PR 근거와 주석 근거를 구분해 정리합니다.

### 3-1. RAGFlow PR #23663 — 그림 설명을 독립 검색 단위로 분리

```mermaid
flowchart LR
  A["문제: VLM 그림 설명이 context_below에 덧붙여짐"] --> B["한계: passage embedding과 텍스트 예산 경쟁, 설명 단독으로는 검색 불가"]
  B --> C["대안: 설명마다 검색 가능한 child chunk 생성"]
  C --> D["채택: passage는 자기 hit와 설명 hit 중 최고 similarity 사용, 가장 이른 evidence 위치는 유지"]
  D --> E["적용 조건: rerank와 pagination 이전에 owner 가시성 필터"]
  E --> F["남은 한계: OpenGauss/Vastbase parent projection gap은 #23868로 별도 추적"]
```

- 링크: [infiniflow/ragflow#23663](https://github.com/infiniflow/ragflow/pull/23663)
- 📌 **개발자 직접 근거:**
  - 그림 설명이 passage와 같은 embedding 예산을 놓고 경쟁해 단독으로 검색되지 않는 문제가 제기됐습니다.
  - 해결책으로 *"a visible passage now uses the highest similarity and corresponding vector across its own hit and eligible description hits while retaining its earliest valid evidence position."*
  - 설명 hit는 원격 rerank와 pagination 이전에 owner 가시성으로 필터링합니다.
  - OpenGauss/Vastbase 엔진의 parent 쿼리는 이 PR에서 바꾸지 않았습니다.
- 🧠 **AI 코드 추론:**
  - 이 PR은 "검색 실패의 원인이 인덱싱 단위 설계에 있다"는 진단입니다. 쿼리 쪽 보정(evidence rank)만으로는 해결할 수 없어 인덱싱 단위를 바꿨습니다.
  - "가장 이른 evidence 위치 유지"는 A-1의 `64/(64+pos)` 위치 가중치가 child chunk 도입으로 왜곡되지 않게 하려는 장치로 보입니다. 쿼리 보정과 인덱싱 보정이 서로 의존한다는 점을 보여 줍니다.

### 3-2. GraphRAG PR #1285 — DRIFT Search 도입

```mermaid
flowchart LR
  A["문제: GraphRAG 쿼리에 동적 그래프 추론 모듈 부재"] --> B["한계: Global은 요약만, Local은 단발 검색"]
  B --> C["설계: primer와 후속 질의 반복 및 DRIFT 전용 컨텍스트 빌더"]
  C --> D["채택: BaseSearch를 제네릭 컨텍스트 빌더로 변경, 상태 저장·직렬화·warm start 유틸 추가"]
  D --> E["남은 한계: 문서와 단위 테스트 미완, QueryState/DRIFTAction은 실험용 구조"]
```

- 링크: [microsoft/graphrag#1285](https://github.com/microsoft/graphrag/pull/1285)
- 📌 **개발자 직접 근거:**
  - *"This PR adds a dynamic, graph reasoning module for performing GraphRAG queries."*
  - DRIFT 컨텍스트 빌더의 - DRIFT 컨텍스트 빌더 추가와 함께 `BaseSearch`를 제네릭 컨텍스트 빌더 타입으로 바꿨고, 상태 저장·직렬화·warm start 유틸을 추가했습니다.
  - *"The QueryState and DRIFTAction objects were built to accommodate experimenting with different forms of reasoning chains."* 이 문장대로, 두 객체는 특정 추론 체인에 고정되지 않은 실험용 구조입니다.
  - 문서와 단위 테스트는 후속 작업으로 남아 있었습니다.
- 🧠 **AI 코드 추론:**
  - `BaseSearch`를 제네릭으로 바꾼 것은 Global/Local과 다른 컨텍스트(primer 리포트 DataFrame과 액션 그래프)를 같은 검색 인터페이스에 넣기 위한 선행 리팩터링으로 보입니다.
  - "실험용 구조"라는 표현은 C절에서 지적한 `drift_k_followups` 이중 용도나 `llm_call_offset` 계측 모호성이 의도된 최종 설계가 아닐 수 있다는 신호입니다. 프로덕션에서 쓸 때는 이 파라미터들을 직접 분리하고 계측해야 할 가능성이 큽니다.

### 3-3. PR 없이 코드 주석에 남은 실측 기반 결정 (RAGFlow 메모리 회상)

PR/Issue 데이터에는 없지만, `memory_retrieval.go` 주석에 측정값과 결정이 함께 남아 있어 의사결정 흐름을 복원할 수 있습니다.

```mermaid
flowchart LR
  A["문제: 단일 hybrid 쿼리는 엔티티 경로·시간창 경로의 사실을 놓침"] --> B["대안: semantic/bm25/graph/temporal 4-arm 독립 검색 + Go측 RRF"]
  B --> C["측정 1: arm cap 40에서 60행 중 49행이 마지막 세션"]
  C --> D["결정 1: memoryArmCandidateCap 120으로 상향"]
  B --> E["측정 2: temporal 기여 행의 42.9%가 최신 날짜"]
  E --> F["결정 2: 시간창이 있거나 명시 요청 시에만 temporal 투표"]
  D --> G["운영 원칙: arm 실패는 fail-open, 전부 실패 시에만 쿼리 실패"]
  F --> G
```

- 📌 **개발자 직접 근거:**
  - *"at 40 a single session's newest rows filled the whole arm ... (measured on BEAM: 49 of 60 retrieved rows came from the last session)"*
  - temporal arm 기여 행의 42.9%가 가장 최신 날짜였다는 BEAM 측정이 게이팅 근거로 주석에 남아 있습니다.
  - *"one unavailable arm costs its own recall only, while every arm failing means the query could not run."*
- 🧠 **AI 코드 추론:**
  - 두 결정은 모두 **최신성 편향(recency bias)** 을 고치는 방향입니다. 장기 메모리 검색에서 "부정확한 결과"의 주원인은 의미 불일치보다 최근 세션이 후보 풀을 독점하는 현상이라는 진단으로 읽힙니다.
  - 숫자 근거가 PR이 아니라 코드 주석에 있다는 점 자체가 실무 교훈입니다. 튜닝 상수를 바꿀 때 측정값을 상수 옆에 남기면, 나중에 상수를 다시 바꾸려는 사람이 회귀 여부를 판단할 수 있습니다.

### 3-4. 종합: 네 프로젝트의 결정이 가리키는 공통 방향

```mermaid
flowchart LR
  A["초기 검색 부정확/불충분"] --> B{"실패 층위 진단"}
  B -->|"순위 문제"| C["RAGFlow evidence rank, multi-arm RRF"]
  B -->|"노출 문제"| D["RAGFlow snippet shaping"]
  B -->|"인덱싱 단위 문제"| E["RAGFlow PR #23663 child chunk"]
  B -->|"질의 분해 문제"| F["GPT Researcher follow-up, GraphRAG DRIFT"]
  B -->|"원인 불명"| G["LightRAG retrieval diagnostics"]
  G --> B
```

- 🧠 **AI 코드 추론:** "재검색"은 해결책 중 하나일 뿐이고 가장 비쌉니다. 네 프로젝트를 함께 보면, 먼저 **실패 층위를 진단**하고 그 층위에 맞는 가장 싼 보정을 적용하는 순서가 합리적입니다. 이 순서는 비용 순서이기도 합니다. 진단과 순위 보정에는 LLM 호출이 들지 않고, 노출 보정은 토큰이 조금 늘며, 질의 분해 재검색은 LLM 호출이 곱셈으로 늘어납니다.

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | RAGFlow (Evidence Rank · Multi-arm · Snippet) | GPT Researcher (Deep Research) | GraphRAG (DRIFT) | LightRAG (Dual-keyword · Diagnostics) |
|---|---|---|---|---|
| **보정 층위** | 단일 검색 내 순위·노출 보정 | 질의 분해 + 반복 재검색 | primer 기반 질의 분해 + beam 확장 | 검색 모드 선택 + 토큰 예산 + 진단 |
| **재검색 루프** | 없음(에이전트 경로에서 도구 호출로 간접 수행) | 있음 (breadth × depth) | 있음 (`n_depth` 에폭, `drift_k_followups` 폭) | 없음 (외부 루프의 신호원) |
| **보정 시 추가 LLM 호출** | 0회 (rerank 모델 제외) | 질의 생성 + 결과 추출, depth마다 반복 | primer + 에폭당 최대 20개 LocalSearch | 키워드 미제공 시 추출 1회 |
| **종료 조건** | 해당 없음 / 도구 호출 상한 120 | depth 상한 (기본 2) | 에폭 상한 (기본 3) | 해당 없음 |
| **식별자·정확 일치 질의** | 강함 (숫자 질의 보존, 원 질문 어휘 boost) | 약함 (검색엔진 성능에 의존) | 약함 (커뮤니티 요약 경유) | 중간 (ll_keywords로 엔티티 매칭) |
| **복합 질의** | 중간 (multi-arm recall) | 강함 | 강함 | 중간 (local+global 동시 검색) |
| **부분 장애 처리** | arm 단위 fail-open | 파싱 이중 경로(JSON → 정규식) | JSON 형식 불일치 시 `RuntimeError` | 검증 단계에서 거부 |
| **관측성** | arm attempted/succeeded, ledger | `ResearchProgress` | `QueryState` 액션 그래프 | 단계별 chunk ID 진단 |
| **인덱싱 선행 요구** | analyzer 토큰 필드 | 없음 (웹 검색) | 커뮤니티 리포트 + `full_content_embedding` | 엔티티·관계 그래프 |
| **주요 리스크** | 패러프레이즈 근거 미보정, 토큰 증가 | 근거-주장 불일치 미검증, 오래된 근거 우선 삭제 | 비용·지연 폭증, 파라미터 결합 | LLM 키워드 품질 의존, 튜닝 부담 |

### If-Then 아키텍처 선택 가이드

- **If** 질문에 조항 번호·에러 코드·사번 같은 식별자가 자주 들어가고, 질의 확장이나 번역을 쓰고 있다면
  **Then** 재검색 루프보다 **원 질문 어휘 기반 순위 보정**(RAGFlow A-1)을 먼저 도입하십시오. 보정은 정렬 점수에만 적용하고 threshold 의미는 유지해야 합니다.
- **If** Recall@K는 높은데 답변이 근거를 놓친다면
  **Then** 검색이 아니라 **노출 단계**가 문제입니다. 문장·문단 경계 snippet shaping(A-3)과 `truncated` 신호를 넣으십시오.
- **If** 장기 대화나 이벤트 로그처럼 최근 데이터가 후보 풀을 독점한다면
  **Then** arm별 독립 후보 상한과 RRF(A-2)를 쓰고, 시간 arm은 질문에 시간창이 있을 때만 투표하게 하십시오.
- **If** 질문이 여러 하위 질문으로 분해되어야 하고 코퍼스가 열린 웹이라면
  **Then** GPT Researcher식 follow-up 루프를 쓰되 depth 상한을 두고 근거-주장 검증 단계를 추가하십시오.
- **If** 그래프 인덱스를 이미 운영 중이고 전역 주제와 세부 근거를 함께 물어야 한다면
  **Then** DRIFT를 검토하십시오. 다만 primer top-k와 에폭 확장 폭을 분리하고 LLM 호출 수를 직접 계측해야 합니다.
- **If** 어디서 정답이 사라지는지 모른다면
  **Then** 어떤 보정도 넣기 전에 LightRAG식 **단계별 진단**(merged → rerank → top_k → truncation → final)부터 붙이십시오.
- **If** 지연 예산이 p95 2초 이하처럼 엄격하다면
  **Then** 반복 재검색은 기본 경로에서 빼고, 진단 신호가 "불충분"일 때만 조건부로 실행하는 하이브리드 구성을 쓰십시오.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**사내 IT 운영 지식베이스 Q&A 에이전트**를 가정합니다. 코퍼스는 런북, 장애 회고(postmortem), 설정 변경 이력, 사내 규정입니다.

- 질의 유형은 세 가지로 태깅합니다.
  - **T1 식별자형:** "ERR_CONN_RESET 발생 시 1차 조치", "정책 4.2.3의 예외 조건"
  - **T2 복합형:** "지난 결제 장애 때 인프라팀이 바꾼 타임아웃 설정과 이후 재발 여부"
  - **T3 시간형:** "3월 이후 바뀐 배포 승인 절차"
- 한국어 질의를 영어 문서와 섞어 쓰는 환경이라 **질의 번역·확장으로 인한 drift**가 이미 관측된다고 가정합니다.
- 평가셋은 질의 300개(유형별 100개)로 구성합니다. 질의마다 정답 chunk ID와 **정답 문장 span**을 라벨링합니다. span 라벨은 "찾았지만 읽히지 않음"을 측정하는 데 필요합니다.

### 5-2. 실험군

| 실험군 | 구성 | 참조 메커니즘 |
|---|---|---|
| **A (Baseline)** | 질의 번역 → dense top-8 → 고정 300자 snippet → 생성 | 일반적인 단순 RAG |
| **B (단일 패스 보정)** | dense + BM25 hybrid, 후보 `TopN*4` → rerank → 원 질문 어휘 evidence boost(정렬 점수만) → 문장·문단 경계 snippet | RAGFlow A-1, A-3 |
| **C (반복 재검색)** | A의 검색기 + LLM 후속 질문 생성, breadth 3 × depth 2, learning별 출처 매핑 | GPT Researcher, GraphRAG DRIFT |
| **D (하이브리드)** | B를 기본 경로로 실행 → 단계별 진단 + 충분성 판정 → "불충분"일 때만 C의 루프를 최대 depth 1로 실행 | B + LightRAG diagnostics + C |

- D의 충분성 판정 신호(LLM 호출 없음 우선):
  - 최종 컨텍스트에 원 질문의 근거 용어가 하나도 없음
  - rerank 이후 최고 점수가 기준값 미만
  - 상위 chunk가 `truncated`인데 deep-read되지 않음
  - T2 유형으로 분류된 질의에서 하위 엔티티 중 일부가 컨텍스트에 없음

### 5-3. 측정 지표

| 지표 | 정의 | 목적 |
|---|---|---|
| **Recall@K (chunk)** | 정답 chunk가 최종 K개에 포함된 비율 | 검색 단계 품질 |
| **Evidence-in-Context Rate** | 정답 **문장 span**이 모델에 전달된 컨텍스트 안에 실제로 포함된 비율 | 노출 단계 품질 ("surfaced but never read" 측정) |
| **Stage Drop Rate** | 진단 단계별로 정답 chunk가 탈락한 비율 (merged → rerank → top_k → truncation) | 실패 층위 특정 |
| **Faithfulness / Citation Precision** | 답변 주장 중 인용된 근거로 뒷받침되는 비율 | 환각 측정 |
| **LLM Calls / Query, Tokens / Query** | 질의당 LLM 호출 수와 입력 토큰 | 비용 |
| **p50 / p95 Latency** | 엔드투엔드 지연 | 사용자 경험 |
| **Re-search Trigger Rate (D only)** | D에서 반복 루프가 발동한 비율과 발동 시 정답률 개선폭 | 게이팅 정확도 |

### 5-4. 검증 가설

- **H1:** T1(식별자형)에서 B는 A 대비 Recall@8을 크게 올리고, C는 A 대비 개선이 작을 것이다. 식별자 drift는 질의 분해가 아니라 어휘 보정의 문제이기 때문입니다.
- **H2:** B의 Evidence-in-Context Rate 개선폭은 Recall@8 개선폭보다 클 것이다. A의 고정 snippet이 이미 검색된 정답을 잘라내고 있었다면, 이 차이가 노출 단계 손실의 크기입니다.
- **H3:** T2(복합형)에서 C는 B보다 Faithfulness가 높지만, LLM 호출 수는 수 배 이상 늘 것이다.
- **H4:** D는 전체 평균 정확도에서 C와 비슷하거나 그 이상이면서, 질의당 LLM 호출과 p95 지연은 C보다 크게 낮을 것이다. 재검색 발동률이 T2에 몰리고 T1에서는 낮게 나와야 가설이 지지됩니다.
- **반증 조건:** D의 재검색 발동률이 유형과 무관하게 높다면 충분성 신호가 잡음입니다. 이 경우 신호 임계값을 다시 잡거나, 루프 발동 판단에 LLM 판정기를 추가하는 비용을 따져야 합니다.

### 5-5. 실험 운영 원칙

- 모든 실험군에서 Stage Drop Rate를 기록해, 개선이 **어느 단계**에서 왔는지 분해합니다.
- B의 evidence boost는 ablation 플래그로 켜고 끕니다. RAGFlow의 `arms` 파라미터처럼, 프로덕션 경로와 실험 경로를 같은 코드로 유지합니다.
- 튜닝 상수를 바꿀 때는 측정값을 상수 옆 주석으로 남깁니다(3-3절의 BEAM 주석 방식).

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **패러프레이즈 근거:** evidence rank는 어휘 일치에만 반응합니다. "해지"와 "계약 종료"처럼 표현이 다른 근거는 boost를 받지 못하고, 의미 검색 점수에만 의존합니다.
- **한국어 analyzer 의존:** RAGFlow의 불용어 목록은 중국어·영어 중심입니다. 한국어는 형태소 분석기 품질에 따라 근거 용어 추출이 흔들릴 수 있으므로, 조사가 붙은 토큰이 그대로 근거 용어가 되는지 확인해야 합니다.
- **재검색의 근거 망각:** GPT Researcher의 최근 항목 우선 트리밍은 depth가 깊어질수록 초기 핵심 근거를 먼저 버릴 수 있습니다. 반복 루프가 오히려 정확도를 떨어뜨리는 경우입니다.
- **구조화 출력 실패의 전파:** DRIFT는 primer 응답에 필수 필드가 없으면 루프 전체가 실패합니다. 반복 재검색 구조에서는 한 번의 형식 오류가 쿼리 전체 실패로 번질 수 있습니다.
- **문서 범위 필터의 누수:** LightRAG의 `doc_ids` 제한은 엔티티·관계 description까지 걸러주지 않습니다. 권한 경계가 중요한 환경에서는 범위 밖 정보가 컨텍스트에 섞일 수 있습니다.
- **rerank 없는 rerank 설정:** `enable_rerank`가 켜져 있는데 모델이 연결되지 않으면 경고만 남고 보정이 일어나지 않습니다. 오프라인 평가에서 B군이 기대만큼 나오지 않으면 이것부터 확인하십시오.

### 6-2. 프로덕션 체크리스트

1. **보정과 판정 점수를 분리했는가?** 순위 보정(boost)이 사용자에게 보이는 similarity나 threshold를 바꾸지 않는지 회귀 테스트로 확인합니다.
2. **재검색 루프에 이중 상한이 있는가?** depth와 breadth(또는 에폭과 확장 폭) 상한을 **독립 파라미터**로 두고, 질의당 LLM 호출 수와 토큰을 직접 계측합니다. 프레임워크의 내장 계측값만 믿지 않습니다.
3. **부분 실패 정책이 명시되어 있는가?** 검색 arm, 파서, 후속 질의 단계별로 fail-open과 fail-closed 중 무엇을 택할지 정하고, 실패 카운트를 메트릭으로 내보냅니다.
4. **단계별 진단을 상시 수집하는가?** merged → rerank → top_k → truncation → final 단계별 chunk ID를 샘플링해 저장해야, 정확도 하락이 어느 층위에서 생겼는지 바로 특정할 수 있습니다.
5. **노출 단계를 평가하는가?** chunk Recall만이 아니라 정답 문장 span이 최종 컨텍스트에 들어갔는지(Evidence-in-Context Rate)를 회귀 지표에 포함합니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "검색 결과가 부정확하면 K를 늘리거나 재검색하면 되지 않나요? 왜 굳이 순위 보정을 따로 하나요?"

- **모범 사고 흐름:**
  1. **실패 층위를 먼저 구분합니다.** 정답이 후보에 없으면 recall 문제, 후보에는 있는데 밀려나면 순위 문제, 상위에 있는데 잘리면 노출 문제입니다.
  2. **K 증가의 트레이드오프를 설명합니다.** K를 늘리면 recall은 오르지만 토큰 비용이 선형으로 늘고, 잡음 chunk가 늘어 생성 품질이 오히려 떨어질 수 있습니다.
  3. **재검색의 비용을 비교합니다.** 순위 문제를 재검색으로 풀면 LLM 호출이 곱셈으로 늘어납니다. RAGFlow처럼 후보를 `TopN*4`로 넓게 가져온 뒤 원 질문 어휘로 정렬만 보정하면 추가 LLM 호출 없이 같은 문제를 풉니다.
  4. **결론:** 가장 싼 보정부터 층위에 맞게 적용하고, 재검색은 질의 분해가 실제로 필요한 경우에만 조건부로 씁니다.

### Q2. "Evidence boost를 similarity 점수에 그냥 더하면 안 되나요? 정렬 점수에만 넣는 이유가 뭔가요?"

- **모범 사고 흐름:**
  1. **점수의 의미를 짚습니다.** similarity는 threshold 필터와 UI 표시에 쓰이는 "의미가 정해진" 값입니다. 여기에 boost를 더하면 같은 threshold가 다른 의미가 됩니다.
  2. **회귀 위험을 말합니다.** boost를 받은 잡음 chunk가 threshold를 넘어 새로 들어오거나, 기존에 운영자가 튜닝한 threshold가 무의미해집니다.
  3. **근거를 인용합니다.** RAGFlow 주석은 boost가 *"applied only to the ordering score, never to the reported similarity or its threshold"* 라고 명시하고, 어휘 근거가 없는 의미 hit도 버리지 않습니다.
  4. **트레이드오프:** 이 방식은 보수적이라 boost 효과가 순위 안에서만 나타납니다. threshold 바로 아래에 있는 정답은 구제하지 못합니다. 그 경우는 후보 폭(`KNNTopK`)이나 threshold 자체를 조정해야 합니다.

### Q3. "반복 재검색 루프의 종료 조건은 어떻게 설계하나요? depth 고정이면 충분한가요?"

- **모범 사고 흐름:**
  1. **고정 depth의 장단점:** 비용 상한이 예측 가능하다는 것이 장점입니다. 단순한 질문에도 루프를 끝까지 돌고, 어려운 질문은 근거가 부족한 채로 끝난다는 것이 단점입니다.
  2. **호출 수 구조를 계산합니다.** GPT Researcher는 breadth × depth로 늘어나고, DRIFT는 에폭당 최대 `drift_k_followups`개 LocalSearch가 붙습니다. 상한 없이 적응형 종료만 두면 최악 비용을 보장할 수 없습니다.
  3. **권장 설계:** **하드 상한(depth, 총 LLM 호출 수, 토큰 예산)** 과 **조기 종료 신호(새 근거 증가량이 0에 가까움, 충분성 판정 통과)** 를 함께 씁니다.
  4. **함정을 언급합니다.** DRIFT처럼 하나의 파라미터가 primer top-k와 확장 폭을 동시에 결정하면 독립 튜닝이 어렵습니다. 그래서 종료·폭 파라미터는 분리해 노출하는 것이 좋습니다.

### Q4. "정확도가 갑자기 떨어졌다는 리포트가 들어왔습니다. 어디서부터 보시겠습니까?"

- **모범 사고 흐름:**
  1. **추측하기 전에 계측합니다.** LightRAG의 diagnostics처럼 merged → after_rerank → after_top_k → after_token_truncation → final_context 단계별로 정답 chunk가 어디서 탈락했는지 확인합니다.
  2. **탈락 지점별 가설을 세웁니다.**
     - merged에 없음: 인덱싱이나 질의 문제입니다(analyzer 변경, 질의 번역 drift, RAGFlow #23663처럼 인덱싱 단위 문제).
     - rerank에서 탈락: rerank 모델이 비활성화됐거나 교체됐을 수 있습니다.
     - truncation에서 탈락: 토큰 예산이나 섹션별 예산 변경 때문일 수 있습니다.
     - final에는 있는데 답이 틀림: snippet 절단이나 생성 단계 문제입니다.
  3. **부분 장애를 확인합니다.** multi-arm 구조라면 fail-open 때문에 에러 없이 한 arm의 recall만 사라졌을 수 있습니다. arm별 succeeded 카운트를 봅니다.
  4. **트레이드오프:** 진단 데이터를 상시 저장하면 저장 비용과 개인정보 이슈가 생깁니다. 그래서 샘플링 수집과 chunk ID만 기록하는 방식(원문 미저장)을 함께 제안합니다.

💬 하단 Q&A와 실험 설계를 바탕으로 본인의 프로젝트 질의 로그에서 T1/T2/T3 유형 비율부터 측정해 보십시오. 그 비율이 B, C, D 중 어디에 투자할지를 결정합니다.
