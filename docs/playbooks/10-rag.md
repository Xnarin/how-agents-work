---
chapter: "10"
title: "RAG — 실전 설계 플레이북"
repos: [ragflow, gpt-researcher, graphrag, lightrag, deepeval]
---

# Chapter 10. RAG — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 재검색을 먼저 늘리지 마십시오. 정답이 **어느 층위(Stage)에서 사라졌는지 진단(Diagnose)**한 뒤, 그 층위에 맞는 **가장 싼 보정(Cheapest Fix First)**부터 적용합니다. 비용 순서는 순위 보정(LLM 0회) → 노출 보정(토큰 소폭 증가) → 인덱스 구조 변경 → 반복 재검색(LLM 호출 곱셈 증가)입니다. 근거 검증(Faithfulness)은 마지막 별도 층에서 수행합니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 정답이 어디서 사라지는지 모름 (원인 불명), 또는 오답 원인이 검색인지 생성인지 모름 | **Then** `Stage Diagnostics`를 붙입니다. 단계는 merged → after_rerank → after_top_k → after_token_truncation → final_context입니다. 여기에 `Contextual Recall × Faithfulness` 2×2 분리를 더합니다 | LightRAG `include_retrieval_diagnostics`는 추가 검색이나 LLM 호출이 없습니다. DeepEval Contextual/Faithfulness 메트릭을 함께 씁니다 | 측정 없이 프롬프트·K만 바꾸는 감(勘) 튜닝 |
| **If** 식별자 질의(조항 번호, 사번, `ERR_*`)가 많고, 질의 번역·확장·HyDE로 drift가 생김 | **Then** `Evidence Rank`를 씁니다. 확장 전 원 질문 어휘로 **정렬 점수(ordering score)만** boost하고, 숫자만 있는 질의는 식별자로 보존합니다 | RAGFlow `evidenceBoost=0.5`, `+mean(64/(64+pos))`, 전체 일치 +3, heading +1. 후보는 `KNNTopK=TopN*4`로 넓게 가져옵니다 | boost를 similarity/threshold에 더하거나, 어휘 근거가 없는 hit를 필터로 제거하는 것(재현율 손실, threshold 의미 회귀) |
| **If** Recall@K는 높은데 답변이 근거를 놓침 ("surfaced but never read") | **Then** `Snippet Shaping`을 적용합니다. 문단·문장 경계로 확장하고, `truncated`/`preview` 플래그를 deep-read 신호로 씁니다 | RAGFlow: 600 rune 이하는 통째로, 문단 1200 이내면 문단 전체, 양쪽 최소 240 rune을 둡니다. 빈 snippet 대신 preview를 반환합니다 | 고정 바이트 window 절단. 잘린 문장이 바로 정답 위치인 경우가 많습니다 |
| **If** 장기 메모리·로그에서 최신 세션이 후보 풀을 독점함 (recency bias) | **Then** `Multi-arm + RRF (fail-open)`를 씁니다. arm별 독립 cap을 두고, temporal arm은 질문에 시간창이 있을 때만 투표합니다 | RAGFlow 4-arm(semantic 1 / bm25 0.5 / graph 1 / temporal 0.8), cap 120. 단일 hybrid 쿼리는 엔티티 경로와 기간 경로를 놓칩니다 | 이질적인 점수 척도를 정규화 없이 가중합. fail-open을 쓰면서 arm별 성공 메트릭을 두지 않아 생기는 조용한 품질 저하 |
| **If** 전역 질문("1년간 반복 원인 테마")이 30% 이상이고 코퍼스 변경이 드묾 | **Then** `GraphRAG Global Search`를 씁니다. 커뮤니티 리포트 map-reduce에 `dynamic_community_selection` ON을 기본으로 합니다. 원문 인용까지 필요하면 DRIFT를 씁니다 | GraphRAG `max_context_tokens=12_000`, `map_max_length=1000`, `reduce_max_length=2000`, 동적 선별 비용은 결과에 합산됩니다. DRIFT는 PR #1285입니다 | top-k를 50으로 키우기. 유사도 상위 구간은 여전히 같은 군집에 몰리므로 표본 편향형 환각이 남습니다 |
| **If** 복합 질의를 분해해야 하고 코퍼스가 열린 웹이며, 지연 예산이 엄격함 (예: p95 2s) | **Then** `Gated Follow-up Loop`를 씁니다. 기본 경로는 단일 패스로 두고, 충분성 신호가 실패할 때만 depth 1~2 재검색을 실행합니다. 하드 상한은 depth, 총 LLM 호출, 토큰 세 가지로 둡니다 | GPT Researcher breadth 4 × depth 2, concurrency 2, `MAX_CONTEXT_WORDS=25000`. DRIFT `n_depth=3` × `drift_k_followups=20` | 종료 조건 없는 루프. 하나의 파라미터가 primer top-k와 확장 폭을 동시에 결정하는 구조(DRIFT)는 독립 튜닝이 어렵습니다 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **RAGFlow Evidence Rank:** `evidenceBoost=0.5`, 위치 가중 `64/(64+pos)`, analyzer 토큰 최대 8개 + 원형 단어로 총 10개.
  - 교훈: 주석에 *"applied only to the ordering score, never to the reported similarity or its threshold"*라고 명시되어 있습니다. 근거 검증은 필터가 아니라 tie-breaker로만 씁니다.
  - 불용어 목록이 중·영 하드코딩이므로, 한국어 고빈도어("관련", "방법")가 boost를 희석하지 않는지 확인하십시오.
  - [코드 링크](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/nlp/retrieval.go#L207-L265)
- **RAGFlow PR #23663:** 그림 설명을 검색 가능한 child chunk로 분리했습니다.
  - passage는 *"highest similarity ... while retaining its earliest valid evidence position"*을 따릅니다.
  - 교훈: 원인이 인덱싱 단위 설계에 있으면 쿼리 보정만으로는 해결되지 않습니다. chunk를 병합·보강할 때 위치 정보를 잃으면 `64/(64+pos)` 정렬이 조용히 무너집니다.
- **RAGFlow Memory 4-arm:** `memoryArmCandidateCap=120`(arm당, 총 480), `memoryGraphEntityLimit=5`, `memoryTemporalArmWeight=0.8`.
  - BEAM 실측에서 cap 40일 때 60행 중 49행이 마지막 세션이었고, 이 때문에 120으로 상향했습니다.
  - temporal 기여 행의 42.9%가 최신 날짜였고, 이 때문에 시간창 게이팅을 넣었습니다.
  - 교훈: 튜닝 상수 옆에 측정값을 주석으로 남기십시오. 이 상수들은 복사하지 말고 내 데이터로 재측정해야 합니다.
  - [코드 링크](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/service/memory_retrieval.go#L17-L55)
- **RAGFlow Snippet Shaping:** `snippetWholeChunkRunes=600`, `snippetSpanWholeChunkRunes=3000`, `snippetMaxRunes=1200`, `snippetMinContextRunes=240`, `snippetAlignTolerance=240`.
  - 교훈: *"A hard cap that cuts mid-sentence is worse than a few dozen extra runes."* CJK 텍스트 때문에 계산 단위는 바이트가 아니라 rune입니다.
  - [코드 링크](https://github.com/infiniflow/ragflow/blob/a599bfbc7b17b48aa914ba4c7310dbdeb6c4e1b1/internal/agentic_rag/helper.go#L254-L320)
- **GraphRAG DRIFT (PR #1285):** `drift_k_followups=20`, `n_depth=3`, `primer_folds=5`, `concurrency=32`, `text_unit_prop=0.9`, temperature 0.
  - 교훈: 최악의 경우 primer + 3 × 20회 LocalSearch가 실행됩니다. JSON 필드가 누락되면 `RuntimeError`로 루프 전체가 중단됩니다.
  - `llm_call_offset`은 음수가 누적될 수 있으므로 LLM 호출 수는 직접 계측하십시오.
  - [코드 링크](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/drift_search/search.py#L219-L263)
- **GraphRAG Global / Dynamic Selection:** `dynamic_search_threshold=1`, `dynamic_search_max_level=2`, shuffle `random_state=86`(재현성 확보용).
  - 교훈: 선별에 쓴 `llm_calls`와 토큰을 결과 비용에 합산하므로, 검색 모드 간 비용을 공정하게 비교할 수 있습니다.
  - [코드 링크](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/global_search/community_context.py#L96-L147)
- **LightRAG:** `DEFAULT_TOP_K=40`, `DEFAULT_CHUNK_TOP_K=20`, `DEFAULT_COSINE_THRESHOLD=0.2`, 섹션 예산 entity 6000 / relation 8000 / total 30000.
  - 관계 후보 상한은 토큰 예산에서 역산합니다: `max(2000, 4*max_relation_tokens//MIN_RECORD_TOKENS)`.
  - 교훈: `enable_rerank=True`인데 rerank 모델이 없으면 경고만 남고 보정이 일어나지 않습니다. `doc_ids` 필터는 엔티티·관계 description을 거르지 않으므로 권한 경계에서 누수가 생깁니다.
  - [코드 링크](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L66-L85)
- **GPT Researcher / DeepEval (검증 층):**
  - GPT Researcher는 learning ↔ URL을 매핑하고 인용 의무 프롬프트를 씁니다. 다만 인용 진위는 검증하지 않습니다. 압축 단계는 `COMPRESSION_THRESHOLD=8000`, `SIMILARITY_THRESHOLD=0.35`입니다.
  - DeepEval Faithfulness는 "모순" 기준입니다. 컨텍스트에 없는 덧붙임은 `idk`로 분류되어 기본 설정에서 **통과**합니다. 법무·의료 도메인에서는 `penalize_ambiguous_claims`와 `strict_mode`를 켜십시오.

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
import re
from dataclasses import dataclass, field

EVIDENCE_BOOST = 0.5   # RAGFlow evidenceBoost — 정렬 점수 전용
ARM_CAP = 120          # RAGFlow 실측값(BEAM). 내 데이터로 반드시 재측정
RRF_K = 60             # 내 튜닝값(오픈소스 상수 아님)
MAX_DEPTH, MAX_LLM_CALLS = 1, 8  # 재검색 하드 상한: depth·호출 수를 독립 파라미터로

@dataclass
class Hit:
    id: str; text: str; similarity: float   # similarity = 보고/threshold용, 불변
    order: float = 0.0; truncated: bool = False

@dataclass
class Diag:  # LightRAG식 단계별 chunk ID 기록 (추가 LLM 호출 0)
    stages: dict = field(default_factory=dict); arm_ok: dict = field(default_factory=dict)
    llm_calls: int = 0
    def log(self, stage, hits): self.stages[stage] = [h.id for h in hits]

def evidence_terms(q: str) -> list[str]:
    q = q.strip()
    if q.isdigit(): return [q]                         # 숫자 질의 = 식별자, stemming 금지
    return [t for t in re.findall(r"\w+", q.lower()) if len(t) > 1][:10]

def evidence_rank(hits: list[Hit], original_q: str) -> list[Hit]:
    terms, ql = evidence_terms(original_q), original_q.lower().strip()
    for h in hits:
        h.order, low = h.similarity, h.text.lower()
        pos = [low.find(t) for t in terms if t in low]
        if pos:   # 어휘 근거 없음 → 원점수 유지(버리지 않음: 패러프레이즈 정답 보호)
            h.order += EVIDENCE_BOOST + sum(64 / (64 + p) for p in pos) / len(pos)
        if ql and ql in low: h.order += 3              # 질문 전체 일치
    return sorted(hits, key=lambda h: h.order, reverse=True)

def rrf_fuse(arms: dict, query: str, diag: Diag) -> list[Hit]:
    scores, pool = {}, {}
    for name, (search, weight) in arms.items():        # arms가 None이면 기본 게이팅 적용
        try:
            res = search(query)[:ARM_CAP]; diag.arm_ok[name] = True
        except Exception:
            diag.arm_ok[name] = False; continue        # fail-open: 그 arm의 recall만 손실
        for rank, h in enumerate(res):
            scores[h.id] = scores.get(h.id, 0.0) + weight / (RRF_K + rank + 1)
            pool.setdefault(h.id, h)
    if not any(diag.arm_ok.values()):
        raise RuntimeError("all arms failed")          # 전부 실패일 때만 쿼리 실패
    return sorted(pool.values(), key=lambda h: -scores[h.id])

def shape_snippet(h: Hit, start: int, end: int, max_r=1200, min_ctx=240) -> str:
    t = h.text
    if len(t) <= 600: return t                         # 작은 chunk는 통째로
    ps = t.rfind("\n\n", 0, start) + 1; pe = t.find("\n\n", end); pe = len(t) if pe < 0 else pe
    if pe - ps <= max_r: return t[ps:pe]               # 문단 전체가 예산 이내
    s = max(0, start - min_ctx); e = min(len(t), end + min_ctx)
    s = max(s - min_ctx, t.rfind(". ", 0, s) + 2 if t.rfind(". ", 0, s) >= 0 else s)  # 문장 시작 정렬
    h.truncated = True                                 # 모델에 deep-read 신호
    return t[s:e]

def answer_context(q, original_q, arms, rerank, follow_up, top_n=8):
    diag = Diag(); hits = rrf_fuse(arms, q, diag); diag.log("merged", hits)
    hits = rerank(hits[: top_n * 4]); diag.log("after_rerank", hits)   # TopN*4 headroom
    hits = evidence_rank(hits, original_q)[:top_n]; diag.log("after_top_k", hits)
    for depth in range(MAX_DEPTH):                     # 게이트: 불충분할 때만 재검색
        grounded = any(t in h.text.lower() for h in hits for t in evidence_terms(original_q))
        if grounded or diag.llm_calls >= MAX_LLM_CALLS: break
        diag.llm_calls += 1
        for sub in follow_up(original_q, hits)[:3]:    # 폭 상한을 depth와 분리
            hits += rrf_fuse(arms, sub, diag)[:2]
        hits = evidence_rank({h.id: h for h in hits}.values().__iter__().__class__ and
                             list({h.id: h for h in hits}.values()), original_q)[:top_n]
    diag.log("final_context", hits)                    # 이 최종 순서 = 인용 번호 순서
    return hits, diag
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **Score Isolation:** boost와 rerank 도입 전후로 threshold 통과 건수와 보고 similarity 분포가 동일한지 회귀 테스트로 확인했습니다. boost가 정렬 점수에만 반영되는지 봅니다.
- [ ] **Stage Diagnostics 상시 수집:** merged → rerank → top_k → truncation → final 단계별 chunk ID를 샘플링해 저장합니다(원문은 저장하지 않음). 함께 볼 지표는 아래와 같습니다.
  - arm별 attempted/succeeded 카운트에 알람을 겁니다. fail-open 상태에서 조용한 품질 저하를 잡기 위함입니다.
  - Evidence-in-Context Rate(정답 **문장 span**이 실제로 노출됐는지)를 회귀 지표에 넣습니다.
- [ ] **Loop Hard Caps + Fallback:** depth, 확장 폭, 총 LLM 호출, 토큰 예산을 **독립 파라미터**로 두고 직접 계측합니다. 다음 실패 시에는 단일 패스로 폴백합니다.
  - JSON 파싱 실패(DRIFT `RuntimeError` 유형)
  - 임베딩 타임아웃(120s 경과 후에도 백그라운드 스레드가 남는 문제)
- [ ] **Citation Order Integrity:** rerank, child chunk 보강, dedup을 거친 **최종 순서**를 생성 프롬프트와 평가 입력에 똑같이 넘깁니다. 인용 대조 결과는 오귀속(다른 passage가 지지함)과 무근거로 나눠 분류합니다.
- [ ] **Faithfulness 정책 & 상수 재측정:** `penalize_ambiguous_claims`를 ON과 OFF 두 가지로 채점해 "근거 없는 덧붙임"의 비중을 측정합니다. 그 밖에 다음을 확인합니다.
  - judge 모델은 생성 모델과 다른 계열을 씁니다.
  - `ARM_CAP=120`, `SIMILARITY_THRESHOLD=0.35` 같은 상수는 자체 평가셋으로 다시 잡고, 측정값을 상수 옆 주석으로 남깁니다.
  - GraphRAG 인덱스는 재인덱싱 주기를 운영 계획에 넣습니다. 그러지 않으면 최근 사건이 빠진 시간 편향형 환각이 생깁니다.
