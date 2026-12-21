---
chapter: "02"
chapter_title: "Memory"
problem_id: "02-01"
title: "세션을 넘어 재사용할 기억을 어떻게 추출하고 충돌을 해결하는가"
repos: [mem0, crewai, lightrag, deepagents]
tags: [memory-extraction, conflict-resolution, consolidation, add-only, composite-scoring, knowledge-graph-merge]
---

# Chapter 02. Memory — 문제 01. 세션을 넘어 재사용할 기억을 어떻게 추출하고 충돌을 해결하는가

> **핵심 질문:** 무엇을 기억하고 언제 잊어야 하는가?

## 1. 발생 상황 (Problem Statement)

장기 메모리를 가진 에이전트는 세 가지 일을 계속 반복합니다. 대화에서 기억할 만한 정보를 고르고, 기존 기억과 비교하고, 저장소에 씁니다. 문제는 대부분 두 번째 단계에서 생깁니다.

**전형적인 발생 조건**

| 상황 | 예시 | 방치했을 때 결과 |
|---|---|---|
| 선호 변경 | 3주 전 "치즈 피자 좋아함" → 오늘 "요즘 치즈 끊었어" | 두 사실이 모두 검색됩니다. LLM이 어느 쪽을 믿을지 매번 다르게 판단하므로 응답이 비결정적이 됩니다. |
| 프로젝트 규칙 개정 | "테스트는 Jest" → 마이그레이션 후 "Vitest로 통일" | 에이전트가 폐기된 규칙으로 코드를 생성합니다. 리뷰어는 반복적으로 같은 지적을 하게 됩니다. |
| 실패 교훈 중복 | 재시도마다 "배포 전 DB 마이그레이션 확인" 레슨이 다시 저장됨 | top-k 슬롯이 같은 레슨으로 채워집니다. 다른 중요한 기억이 컨텍스트에서 밀려납니다. |
| 화자 혼입 | 어시스턴트가 "저는 Python을 선호합니다"라고 말함 | 사용자 프로필에 "Python 선호"가 잘못 기록됩니다. 이후 모든 세션이 오염됩니다. |
| 재시도·at-least-once 저장 | 사람 피드백 재개 경로에서 같은 레슨이 두 번 저장됨 | 중복 제거 로직이 없으면 저장소가 선형으로 부풀어 오릅니다. |

**장애로 이어지는 경로**
- **정확도 저하:** 상충하는 사실이 같은 컨텍스트에 함께 들어갑니다. 모델은 둘 중 하나를 고르거나 두 사실을 섞어 환각을 만듭니다.
- **비용 폭증:** 충돌 판정을 매 쓰기마다 LLM에 맡기면 메시지 1개당 추출 1회와 판정 1회, 즉 최소 2회의 LLM 호출이 발생합니다. 중복을 방치하면 검색 컨텍스트 토큰이 늘어납니다.
- **영구 손실:** 충돌 판정 LLM이 잘못 DELETE하면 복구 근거가 없습니다. 감사 이력이 없다면 무엇이 사라졌는지도 알 수 없습니다.

이 문제의 본질은 **"파괴적 쓰기(덮어쓰기/삭제)를 쓰기 시점에 할 것인가, 읽기 시점이나 비동기 정리로 미룰 것인가"**라는 설계 선택입니다. 아래 4개 오픈소스는 이 축 위에서 서로 다른 지점을 택했습니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Mem0 — 원자적 사실 추출 + LLM의 ADD/UPDATE/DELETE/NONE 판정에서 ADD-only로 전환

Mem0는 이 문제의 "교과서적 2단계 파이프라인"을 처음 대중화한 구현입니다. 지금은 그 파이프라인에서 벗어나는 중이라는 점에서도 배울 것이 많습니다.

- **동작 흐름 (레거시 2단계):**
  `메시지 → parse_messages → 화자별 추출 프롬프트 선택(USER_/AGENT_MEMORY_EXTRACTION_PROMPT) → {"facts": [...]} 파싱(remove_code_blocks / extract_json) → 유사 기존 메모리 검색 → 정수 ID로 매핑해 DEFAULT_UPDATE_MEMORY_PROMPT에 주입 → LLM이 항목별 event(ADD/UPDATE/DELETE/NONE) 반환 → 벡터 스토어 insert/update/delete → add_history로 old/new 기록`
- **동작 흐름 (V3, PR #4811 이후):**
  `메시지 → ADDITIVE_EXTRACTION_PROMPT(generate_additive_extraction_prompt)로 추가 전용 추출 → extract_entities로 엔티티 링크 → 저장(ADD 이벤트만) → 검색 시 BM25 + 엔티티 + 벡터 점수를 score_and_rank로 결합`

- **핵심 구현 디테일:**
  1. **추출 단계의 저장 필터.** `FACT_RETRIEVAL_PROMPT`는 LLM에게 "Personal Information Organizer" 역할을 부여합니다. 선호·개인정보·계획·건강·직업 등 7개 범주로 출력 범위를 제한하고, 출력 스키마는 `{"facts": [list of strings]}`로 고정합니다. 인사말이나 일반 상식("There are branches in trees")은 빈 리스트 `[]`를 반환하도록 few-shot으로 가르칩니다. 즉 **"무엇을 기억할지"를 프롬프트 레벨 분류기로 해결**합니다.
  2. **화자 분리.** `USER_MEMORY_EXTRACTION_PROMPT`는 사용자 메시지만으로 사실을 만들도록 강제합니다. 어시스턴트·시스템 메시지를 섞으면 "PENALIZED"라고 명시합니다. 에이전트 자신의 성향·능력은 별도의 `AGENT_MEMORY_EXTRACTION_PROMPT`로 추출합니다.
  3. **충돌 판정 규칙.** `DEFAULT_UPDATE_MEMORY_PROMPT`의 규칙은 다음과 같습니다.
     - 같은 의미면 "the most information"을 가진 쪽을 유지합니다. 정보량이 더 많을 때만 UPDATE합니다.
     - UPDATE 시 "keep the same ID"를 지킵니다. "do not generate any new ID" 규칙으로 ID 환각을 차단합니다.
     - 프롬프트 예시에서 기존 메모리 ID는 `'0'`, `'1'` 같은 정수로 표현됩니다.
  4. **감사 이력.** 모든 변경은 SQLite `history` 테이블에 기록됩니다. 컬럼은 `memory_id, old_memory, new_memory, event, is_deleted, actor_id, role`입니다. `get_history(memory_id)`는 `created_at ASC`로 변경 이력을 재생합니다. 스키마가 다르면 `_migrate_history_table`이 구 테이블을 rename하고 교집합 컬럼만 트랜잭션 안에서 복사합니다.
  5. **단기 버퍼와 장기 메모리의 경계.** `save_messages`는 세션 스코프별로 `ORDER BY created_at DESC LIMIT 10`에 들지 않는 행을 같은 트랜잭션에서 즉시 DELETE합니다. 장기 기억은 벡터 스토어에, 최근 10개 메시지는 SQLite `messages`에 둡니다.
  6. **망각(decay)은 OSS에 없음.** 반복 삭제나 대량 삭제 패턴을 감지하면 `detect_decay_usage_from_delete` 같은 notice 훅이 플랫폼 기능을 안내할 뿐입니다.

- **실제 구현 코드:**
  - 추출: [prompts.py (L15-L60)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L15-L60) · [prompts.py (L63-L121)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L63-L121) · [prompts.py (L124-L174)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L124-L174) · [enums.py (L4-L7)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/enums.py#L4-L7)
  - 충돌 판정 / V3 전환: [prompts.py (L176-L234)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L176-L234) · [main.py (L17-L24)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L17-L24) · [main.py (L61-L61)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L61-L61)
  - 감사 이력·단기 버퍼·decay notice: [storage.py (L20-L100)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L20-L100) · [storage.py (L150-L225)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L150-L225) · [storage.py (L257-L296)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L257-L296) · [storage.py (L298-L320)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L298-L320) · [main.py (L28-L50)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L28-L50)

- **장점**
  - 원자적 사실 단위로 저장하므로 검색 단위가 작고 중복 비교가 쉽습니다.
  - 화자 분리로 어시스턴트 발화가 사용자 프로필을 오염시키는 사고를 프롬프트 단계에서 차단합니다.
  - `history` 테이블은 벡터 스토어 종류(15종 이상 어댑터)와 무관하게 일관된 감사 및 복구 근거를 제공합니다.
  - ADD-only 모드는 LLM 오판으로 기존 기억이 잘못 삭제되는 위험을 쓰기 경로에서 원천 제거합니다.
- **단점**
  - 레거시 방식은 쓰기마다 추출과 판정, 즉 최소 2회의 LLM 호출이 필요합니다.
  - "정보량이 더 많은 쪽 유지"는 주관적 기준이라 같은 입력에도 판정이 흔들립니다.
  - ADD-only에서는 상충 사실이 누적됩니다. 모순 해소 책임이 검색·랭킹 단계와 별도 consolidation으로 넘어갑니다.
  - 분석 데이터에 따르면 추출 프롬프트의 날짜가 모듈 로드 시점 f-string으로 들어가는 구조입니다. 장기 실행 프로세스에서는 날짜가 고정될 수 있습니다.
  - 단기 버퍼 10개는 하드코딩 값이고, `db_path` 기본값이 `':memory:'`라서 재시작 시 이력이 사라집니다.
- **적용하기 좋은 상황:**
  - **레거시 UPDATE 방식:** 선호가 자주 바뀌고 "최신 상태 하나"가 중요한 개인화 비서
  - **ADD-only 방식:** 기억 손실이 치명적인 장기 이력 보존 환경

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - prompts.py L67-68: "GENERATE FACTS SOLELY BASED ON THE USER'S MESSAGES ... YOU WILL BE PENALIZED IF YOU INCLUDE INFORMATION FROM ASSISTANT OR SYSTEM MESSAGES"
    - prompts.py L62: "Enhanced version based on platform implementation"
    - prompts.py L217: "keep the fact which has the most information."
    - prompts.py L221-222: "while updating you have to keep the same ID ... do not generate any new ID."
    - storage.py L279-281: "Evict old messages beyond the most recent 10 for this scope. Wrapped in a derived table to force SQLite to materialize the ORDER BY before the outer NOT IN evaluates it."
    - PR #4811은 "ADD-only extraction, entity linking, multi-signal retrieval"을 채택하고, OSS breaking change로 "ADD-only events"를 명시했습니다.
    - PR #5494는 "decay usage notice for repeated deletes / bulk deletes"를 추가했습니다.
  - 🧠 **AI 코드 추론:**
    - 실제 UUID 대신 정수 ID(`'0'`, `'1'`)를 보여주는 것은 LLM의 ID 환각과 토큰 낭비를 줄이려는 의도로 보입니다.
    - 화자별 프롬프트 분리는 멀티 에이전트·롤플레이 환경에서 "누구의 기억인가"를 명확히 하려는 설계로 보입니다.
    - ADD-only 전환은 **파괴적 쓰기를 쓰기 경로에서 제거하는 트레이드오프**로 해석됩니다. 모순 해결은 읽기 시점의 multi-signal 랭킹과 비동기 consolidation(`/mem0-dream`)으로 미룹니다.
    - 단기 버퍼를 쓰기 시점에 즉시 정리하는 것은 별도 GC 잡 없이 상한을 보장하는 가장 단순한 선택입니다.

---

### 해결 방식 B. CrewAI — 통합 Memory에서 저장 시 LLM 분석 + 유사도 0.85 이상 근접 중복 consolidation + 복합 점수 회상

CrewAI는 PR #4420에서 ShortTerm/LongTerm/Entity/External 4종 메모리를 하나의 `Memory` 클래스로 합쳤습니다. 충돌 해결은 **"저장 전 근접 이웃만 골라 LLM으로 병합"**하고, 망각은 **"삭제 대신 최신성 점수 감쇠"**로 처리합니다.

- **동작 흐름:**
  `remember() → extract_memories_from_content(LLM이 scope/카테고리/importance 추론) → root_scope 하위로 scope 중첩(예: '/crew/research/<inferred_scope>') → 유사도 ≥ consolidation_threshold(0.85)인 기존 레코드 최대 consolidation_limit(5)개와 비교해 병합/갱신/삭제(ConsolidationFlow) → _submit_save로 max_workers=1 백그라운드 풀에 제출(contextvars 복사)`
  `recall() → compute_composite_score → 신뢰도 < confidence_threshold_low(0.5)이면 exploration_budget(1)만큼 심화 탐색(RecallFlow)`

- **핵심 구현 디테일:**
  1. **복합 점수.** 가중치는 `semantic_weight = 0.5`, `recency_weight = 0.3`, `importance_weight = 0.2`입니다. 최신성은 `recency_half_life_days = 30` 기준 지수 감쇠입니다. 개념적으로는 다음 식으로 이해할 수 있습니다.
     `score ≈ 0.5·sim + 0.3·0.5^(age_days/30) + 0.2·importance`
     정확한 수식 형태는 AI 추론이며, 가중치·반감기 값은 코드 필드에서 확인한 것입니다.
  2. **consolidation 트리거.** `consolidation_threshold = 0.85` 이상의 유사도를 가진 레코드만 후보가 됩니다. 후보는 최대 `consolidation_limit = 5`개입니다. 즉 **전체 메모리가 아닌 근접 이웃 5개에 대해서만** LLM이 병합·갱신·삭제를 판단합니다.
  3. **회상 신뢰도 분기.** `confidence_threshold_high = 0.8`, `confidence_threshold_low = 0.5`, `complex_query_threshold = 0.7`, `query_analysis_threshold = 200`, `exploration_budget = 1`로 적응형 심화 회상을 제어합니다.
  4. **격리 장치.**
     - `root_scope`는 LLM이 추론한 scope를 크루별 prefix 아래로 강제합니다.
     - `read_only` 모드는 저장과 접근시간 갱신을 막습니다.
     - `model_post_init`이 필드를 `MemoryConfig`로 묶고 스토리지 백엔드(lancedb / qdrant-edge / 커스텀)를 해석합니다.
  5. **중복 허용 + 사후 병합.** PR #8142는 사람 피드백 레슨을 리뷰 확정 *전*에 저장해 at-least-once 전달을 택했습니다. 재시도로 생기는 중복은 consolidation에 위임합니다.

- **실제 구현 코드:** [unified_memory.py (L76-L164)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L76-L164) · [unified_memory.py (L211-L256)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L211-L256)

- **장점**
  - remember/recall/forget 단일 API로 "어느 메모리 종류에 넣을지"라는 설계 부담이 사라집니다.
  - 최신성 감쇠 덕분에 상충 사실이 공존해도 **최근 사실이 자연스럽게 상위로 올라옵니다.** 명시적 삭제 없이 "사실상의 갱신"이 일어납니다.
  - 0.85 임계값과 limit 5로 consolidation 판정 범위를 좁혀 LLM 입력 크기를 제한합니다.
  - at-least-once + consolidation 조합으로 저장 경로를 단순하게 유지합니다.
- **단점**
  - 저장(분석 + consolidation)과 회상(심화 탐색) 모두 LLM 호출에 의존합니다.
  - 점수 감쇠는 데이터를 지우지 않으므로 스토리지가 계속 누적됩니다.
  - **의미가 반대인 문장은 임베딩 유사도가 0.85 미만일 수 있습니다.** 예를 들어 "치즈 좋아함"과 "치즈 끊음"은 consolidation 후보에 들지 못하고 공존할 수 있습니다.
  - 기본 LLM/임베더가 OpenAI에 묶여 있어 키가 없으면 초기화에 실패합니다.
- **적용하기 좋은 상황:** 여러 실행에 걸쳐 레슨·선호를 별도 스키마 없이 재사용하는 멀티에이전트 크루/플로우. 특히 재시도·재개 경로가 많아 중복 쓰기가 불가피한 환경에 적합합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #4420: 결과를 "composite score blending semantic similarity, recency, and importance -- not just vector distance"로 정렬합니다. ConsolidationFlow는 "detects near-duplicate records and merges/updates/deletes them automatically"합니다.
    - PR #8142: "delivery is at least once ... and memory consolidation normally merges the repeat"
    - unified_memory.py 필드 주석(L76-L164 범위 내): "Recency score halves every N days (exponential decay)"
  - 🧠 **AI 코드 추론:**
    - 망각을 삭제가 아닌 점수 감쇠로 구현해 데이터 손실 위험을 피했습니다. 그 대가로 스토리지 증가와 회상 노이즈를 감수한 설계입니다.
    - `root_scope`는 LLM 추론 scope가 다른 크루 영역을 오염시키지 않도록 **구조적 prefix로 신뢰 경계를 긋는 장치**입니다.
    - 분석용 LLM을 `stream=False`로 복사해 쓰는 `_non_streaming_analysis_llm`은 에이전트의 스트리밍 설정이 내부 JSON 분석에 새지 않게 하려는 의도로 보입니다.
    - PR 문구 "normally merges"는 개발자 스스로 병합이 확률적임을 인정한 표현입니다.

---

### 해결 방식 C. LightRAG — 엔티티 단위 증분 병합 + 조각 수/토큰 이중 트리거 LLM 요약 + source_id 상한(KEEP/FIFO)

LightRAG는 대화 메모리가 아니라 **문서 지식 그래프**입니다. 하지만 "같은 대상에 대한 새 정보가 계속 들어올 때 어떻게 합치고 무엇을 버리는가"라는 같은 문제를 엔티티/관계 키 단위로 해결합니다. 충돌을 "판정"하지 않고 **"누적 후 임계값에서 요약"**한다는 점이 Mem0·CrewAI와 다릅니다.

- **동작 흐름:**
  `새 문서에서 엔티티·관계 추출 → 같은 키의 기존 노드·엣지와 병합(description을 GRAPH_FIELD_SEP='<SEP>'로 연결) → 조각 수 ≥ DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE(8) 또는 토큰 > DEFAULT_SUMMARY_MAX_TOKENS(1200)이면 LLM 요약(입력 상한 DEFAULT_SUMMARY_CONTEXT_SIZE=12000, 권장 길이 600) → source_id 수 > 200이면 KEEP 정책으로 절단 → file_path는 75개까지만 저장하고 나머지는 'truncated' 플레이스홀더 → apply_relation_weight_floor로 weight ≥ 고유 증거 수 보정`
  삭제 시에는 `그래프 commit → 청크 추적 행 삭제·commit → 벡터 flush` 순서를 따릅니다(PR #3836).

- **핵심 구현 디테일:**
  1. **이중 요약 트리거.**
     - `DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE = 8`은 조각 수 기준입니다.
     - `DEFAULT_SUMMARY_MAX_TOKENS = 1200`은 토큰 기준입니다.
     - 둘 중 하나라도 넘으면 LLM 요약이 발동합니다. 요약 입력은 `DEFAULT_SUMMARY_CONTEXT_SIZE = 12000` 토큰으로 제한되고, 출력 권장 길이는 `DEFAULT_SUMMARY_LENGTH_RECOMMENDED = 600`입니다.
  2. **출처 망각 정책.** `DEFAULT_MAX_SOURCE_IDS_PER_ENTITY = 200`, `DEFAULT_MAX_SOURCE_IDS_PER_RELATION = 200`, `DEFAULT_SOURCE_IDS_LIMIT_METHOD = 'KEEP'`입니다. KEEP은 가장 오래된 출처를 유지합니다. FIFO를 고르면 최신 출처가 남습니다.
  3. **증거 기반 weight 하한.** `relation_evidence_source_ids`는 플레이스홀더를 제외한 고유 증거 source 수를 셉니다. `apply_relation_weight_floor`는 관계 weight가 그 수 이상이 되도록 보정합니다. 음수 weight는 항상 무효입니다.
  4. **삭제의 durable 순서.** 추적 행을 먼저 지우면, 일시적 백엔드 실패 시 추적 행 없는 객체가 남습니다. 그러면 다른 문서가 참조하는 엔티티까지 지울 수 있습니다. 그래서 3단계 순서를 강제합니다.
  5. **변경 불가 상수.** `GRAPH_FIELD_SEP`는 데이터 적재 후 바꿀 수 없습니다.

- **실제 구현 코드:** [constants.py (L39-L59)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L39-L59) · [constants.py (L87-L107)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L87-L107) · [utils_graph.py (L173-L239)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L173-L239)

- **장점**
  - 쓰기마다 LLM 판정을 하지 않습니다. 단순 문자열 누적 후 **임계값 초과 시에만** 요약하므로 LLM 호출이 배치화됩니다.
  - 엔티티 키 단위로 병합하므로 중복 탐지가 결정적입니다. 같은 이름이면 같은 노드가 됩니다.
  - 증거 수 기반 weight 하한으로 수동 편집이 근거를 왜곡하지 못합니다.
  - 삭제 시 출처 추적까지 정리해 "삭제한 기억이 재삽입 시 부활"하는 문제를 막습니다.
- **단점**
  - 요약 시 상충 정보가 하나의 문단으로 뭉개질 수 있습니다. 예를 들어 "A는 X를 사용"과 "A는 X를 폐기"가 같은 요약에 들어갈 수 있습니다.
  - KEEP 기본값은 최신 문서의 근거를 버립니다. **"최신 정보가 이긴다"는 규칙이 없습니다.**
  - 엔티티 이름 정규화가 실패하면 같은 대상이 별도 노드로 갈라집니다.
- **적용하기 좋은 상황:** 사내 위키·런북·장애 보고서처럼 문서가 지속 누적되고, "무엇이 최신인가"보다 "무엇이 근거인가"가 중요한 장기 지식 베이스.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - constants.py 주석: KEEP은 가장 오래된 것을 유지하며 병합 작업이 적고 더 빠릅니다. file_path 필드는 표시용일 뿐 질의 성능에 영향을 주지 않습니다.
    - utils_graph.py docstring: 관계 weight는 증거 수에 선택적 수동 boost를 더한 값이며, 음수 weight는 항상 무효입니다.
    - PR #3836: 이전 순서에서는 일시적 백엔드 실패가 추적 행 없는 살아있는 객체를 남겨, 다른 문서가 참조하는 엔티티를 삭제할 수 있었습니다.
  - 🧠 **AI 코드 추론:**
    - 기본값을 FIFO가 아닌 KEEP으로 둔 것은 정보의 신선도보다 쓰기 증폭 감소를 우선한 트레이드오프입니다.
    - 요약 트리거를 조각 수(8)와 토큰(1200) 두 축으로 둔 것은 두 경우를 모두 잡기 위한 것으로 보입니다. 하나는 짧은 조각이 많이 쌓이는 경우, 다른 하나는 긴 조각 몇 개가 쌓이는 경우입니다.
    - 이 설계는 **충돌을 개별 판정하지 않고 요약 LLM에 일괄 위임**합니다. 판정 비용은 줄지만 모순 처리 품질은 요약 프롬프트에 종속됩니다.

---

### 해결 방식 D. Deep Agents — 절차적 기억(Skill)의 소스 레이어링 "last one wins" + 읽은 뒤에만 도구 공개

> ⚠️ **범위 주의:** Deep Agents의 수집 메커니즘은 대화에서 사실을 *추출*하는 장치가 아닙니다. 사람이 작성한 SKILL.md라는 **절차적(procedural) 장기 기억**을 로드하고 공개 범위를 제어하는 장치입니다. 이 문제와의 접점은 **"같은 이름의 기억이 여러 출처에서 충돌할 때 결정적 우선순위로 해결한다"**는 한 지점입니다. 그 관점에서만 비교에 포함합니다.

- **동작 흐름:**
  `sources 경로(base → user → project → team) 순으로 SKILL.md 로드 → 동일 이름 스킬은 나중 소스가 덮어씀 → 시스템 프롬프트에 이름/설명만 공개 → 에이전트가 스킬 읽기 도구 호출 시 _find_skill_reads로 감지 → metadata.include_tools로 _plan_disclosure → _acall_resolver/_call_resolver(SkillToolResolver)로 실제 도구 획득 → 다음 모델 호출에 도구 포함`
- **핵심 구현 디테일:**
  - 충돌 해결은 LLM 판정 없이 **출처 우선순위로 결정적으로** 이루어집니다. 규칙은 "later sources overriding earlier ones (last one wins)"입니다.
  - 로드 방어 상수는 다음과 같습니다.
    - `MAX_SKILL_FILE_SIZE = 10 * 1024 * 1024`(10MB, DoS 방지)
    - `MAX_SKILL_NAME_LENGTH = 64`
    - `MAX_SKILL_DESCRIPTION_LENGTH = 1024`
    - `MAX_SKILLS_LOAD_WARNINGS = 20`
    - `MAX_SKILL_LOAD_WARNING_LENGTH = 1000`
- **실제 구현 코드:** [skills.py (L1-L98)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L1-L98) · [skills.py (L160-L202)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L160-L202) · [skills.py (L286-L320)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L286-L320)
- **장점:**
  - 충돌 해결이 완전히 결정적이고 비용이 0입니다(LLM 호출 없음).
  - 조직(team) 규칙이 개인(user) 규칙을 덮도록 거버넌스를 구조로 표현할 수 있습니다.
  - 읽기 전에는 도구를 노출하지 않아 초기 컨텍스트를 아낍니다.
- **단점:**
  - **이름 단위 전체 교체**라서 스킬 내부의 부분 충돌(규칙 일부만 바뀐 경우)은 다루지 못합니다.
  - 사람이 작성한 기억만 다루며, 대화에서 자동 추출·갱신하지 않습니다.
  - 리졸버가 매 모델 호출마다 실행되므로 캐시가 없으면 지연이 생깁니다. 반환 도구가 바뀌면 프롬프트 캐시가 깨집니다.
- **적용하기 좋은 상황:** 프로젝트 규칙·런북처럼 **사람이 큐레이션하는 절차적 기억**에 base/project/team 계층의 우선순위를 줘야 할 때.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - skills.py L8-13: "Sources are loaded in order, with later sources overriding earlier ones when skills have the same name (last one wins). This enables layering: base -> user -> project -> team skills."
    - skills.py L160-161: "# Security: Maximum size for SKILL.md files to prevent DoS attacks (10MB)"
    - PR #6552: 스킬을 읽은 후에만 `metadata.include_tools` 도구를 공개합니다.
  - 🧠 **AI 코드 추론:**
    - 자동 추출 기억(Mem0·CrewAI)과 달리 **신뢰도가 높은 사람 작성 기억에는 LLM 판정 대신 결정적 우선순위가 맞다**는 설계 판단으로 읽힙니다.
    - 점진적 공개는 도구 선택 혼란을 줄이는 장치이기도 합니다.

---

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Mem0: "쓰기 시점 LLM 판정" → "ADD-only + 읽기 시점 랭킹 + 비동기 dream"

```mermaid
flowchart LR
  A["레거시: LLM이 ADD/UPDATE/DELETE/NONE 판정"] --> B["한계: 오판 DELETE 시 영구 손실, 쓰기당 추가 LLM 호출"]
  B --> C["PR #4811: ADD-only extraction + entity linking + multi-signal retrieval"]
  C --> D["모순 해소를 읽기 시점 score_and_rank로 이동"]
  D --> E["PR #5459: /mem0-dream 플러그인 consolidation"]
  E --> F["남은 한계: dream이 TS 플러그인에만 존재, 코어 미구현"]
  B --> G["PR #5494: OSS decay 부재를 notice로 안내"]
```

- **[PR #4811 — docs: new algorithm migration guides + memory evaluation](https://github.com/mem0ai/mem0/pull/4811)**
  - 📌 **개발자 직접 근거:**
    - 새 알고리즘으로 ADD-only extraction, entity linking, multi-signal retrieval, `score_breakdown` 응답을 채택했습니다.
    - OSS breaking change로 "ADD-only events", `top_k → limit`, threshold/rerank 기본값 변경을 명시했습니다.
    - 기존 사용자는 이벤트 의미와 score 의미 변경에 대응해야 하며, 롤백 절차가 따로 필요합니다.
  - 🧠 **AI 코드 추론:** 코드에서 `ADDITIVE_EXTRACTION_PROMPT`, `generate_additive_extraction_prompt`, `extract_entities`를 import하는 것([main.py (L17-L24)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L17-L24), [main.py (L61-L61)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L61-L61))이 이 전환을 뒷받침합니다. UPDATE/DELETE 이벤트가 사라지면 `history` 테이블의 old→new 기록도 대부분 ADD가 됩니다. 결과적으로 **감사 이력의 의미가 "변경 추적"에서 "추가 로그"로 바뀝니다.**
- **[PR #5459 — feat: add @mem0/pi-agent-plugin for Pi Agent memory](https://github.com/mem0ai/mem0/pull/5459)**
  - 📌 **개발자 직접 근거:** `/mem0-dream` 명령으로 "merge duplicates, prune stale, resolve contradictions"를 수행합니다. 플러그인(TS) 레벨에 구현되었습니다.
  - 🧠 **AI 코드 추론:** ADD-only로 쌓인 모순을 정리하는 책임이 **사용자가 명시적으로 호출하는 오프라인 배치**로 옮겨졌습니다. 다른 통합(Python SDK 등)에서는 같은 정리를 재구현해야 합니다.
- **[PR #5494 — feat(memory): add OSS-to-Platform notices](https://github.com/mem0ai/mem0/pull/5494)**
  - 📌 **개발자 직접 근거:** 사용자가 반복 삭제로 decay를 우회하고 있었습니다. 이에 "decay usage notice for repeated deletes / bulk deletes"를 추가했고, posthog >= 7.14.0 의존성이 생겼습니다.
  - 🧠 **AI 코드 추론:** "언제 잊을까"를 OSS가 해결하지 않고 사용자 행동 신호로 감지만 한다는 점은 이 문제 영역의 **미해결 지점**을 보여줍니다.
- **[PR #910 — [Improvement] Use SQLite for chat memory](https://github.com/mem0ai/mem0/pull/910)**
  - 📌 **개발자 직접 근거:** embedchain 시절, 채팅 히스토리를 로컬 SQLite에 저장해 이전 문답을 맥락으로 활용하게 한 변경입니다. 현재의 10개 제한 정책과는 별개 이력입니다.

### 3-2. CrewAI: 4종 분리 메모리 → 통합 Memory + consolidation, 그리고 중복 허용 정책

```mermaid
flowchart LR
  A["4종 메모리 분리, 벡터 거리 중심 검색"] --> B["PR #4420: 단일 Memory + 복합 점수 + ConsolidationFlow"]
  B --> C["저장 전 유사도 0.85 이상 이웃 5개와 병합"]
  C --> D["PR #8142: 재개 피드백 레슨 미학습 문제"]
  D --> E["확정 전 저장, at-least-once 채택"]
  E --> F["중복은 consolidation에 위임: normally merges"]
```

- **[PR #4420 — New Unified Memory System](https://github.com/crewAIInc/crewAI/pull/4420)**
  - 📌 **개발자 직접 근거:**
    - 4종 메모리를 단일 `Memory`로 교체했습니다. 저장 시 LLM이 scope/카테고리/중요도를 추론하고, RecallFlow는 적응형 심화 회상을, ConsolidationFlow는 근접 중복 병합/갱신/삭제를 맡습니다.
    - 계층형 scope(MemoryScope, MemorySlice)를 도입했습니다.
    - 남은 한계로 LLM 분석 의존과 textual 코어 의존성 추가가 기록되어 있습니다.
  - 🧠 **AI 코드 추론:** 충돌 판정 범위를 `consolidation_threshold = 0.85`와 `consolidation_limit = 5`로 좁힌 것은 Mem0 레거시 방식의 "유사 메모리 전부를 프롬프트에 넣기"보다 비용을 통제한 설계입니다. 대신 **유사도가 낮은 모순(반의 문장)**은 놓칠 수 있습니다.
- **[PR #8142 — fix(flow): learn from resumed human feedback and keep the reviewed output's type](https://github.com/crewAIInc/crewAI/pull/8142)**
  - 📌 **개발자 직접 근거:** "delivery is at least once ... and memory consolidation normally merges the repeat"
  - 🧠 **AI 코드 추론:** 쓰기 경로의 정확히-한-번(exactly-once) 보장을 포기하고, 멱등성을 메모리 계층의 consolidation에 떠넘긴 결정입니다. 분산 시스템의 "at-least-once + 멱등 소비자" 패턴을 메모리에 적용한 것입니다.

### 3-3. LightRAG: 삭제 순서 버그와 출처 추적

```mermaid
flowchart LR
  A["엔티티 삭제 후 청크 추적 행 잔존"] --> B["재삽입 시 삭제된 세대 청크가 출처로 부활"]
  B --> C["추적 행을 먼저 지우면 부분 실패 시 다른 문서 엔티티 오삭제 위험"]
  C --> D["PR #3836: 그래프 commit → 추적 행 삭제·commit → 벡터 flush"]
  D --> E["남은 한계: 추적 행 없으면 KEEP 절단 source_id에 의존"]
```

- **[PR #3836 — fix: clear chunk tracking on entity and relation deletion](https://github.com/HKUDS/LightRAG/pull/3836)**
  - 📌 **개발자 직접 근거:** - **[PR #3836 — fix: clear chunk tracking on entity and relation deletion](https://github.com/HKUDS/LightRAG/pull/3836)**
  - 📌 **개발자 직접 근거:**
    - 엔티티·관계를 삭제해도 청크 추적 행이 남아 있었습니다. 그래서 같은 대상을 다시 삽입하면 이미 삭제된 세대의 청크가 출처로 되살아났습니다.
    - 수정 과정에서 순서 문제도 함께 다뤘습니다. 추적 행을 먼저 지우는 순서에서는 일시적 백엔드 실패가 추적 행 없는 살아있는 객체를 남깁니다. 그러면 다른 문서가 참조하는 엔티티까지 삭제될 수 있습니다.
    - 최종 순서는 `그래프 commit → 청크 추적 행 삭제·commit → 벡터 flush`입니다.
  - 🧠 **AI 코드 추론:**
    - 이 PR이 보여주는 핵심은 **"망각도 쓰기"**라는 점입니다. 삭제 연산은 여러 저장소(그래프·추적 테이블·벡터)에 걸친 분산 쓰기입니다. 원자성이 없다면 *어느 쪽이 먼저 실패해도 덜 위험한가*를 기준으로 순서를 정해야 합니다.
    - LightRAG는 "참조 정보가 남아 있는 것"보다 "참조 정보 없이 객체가 남는 것"을 더 위험하다고 판단했습니다. 참조 정보가 남아 있으면 재시도로 수렴하지만, 참조 정보 없이 남은 객체는 다른 문서의 엔티티를 지우는 오삭제로 번질 수 있기 때문입니다.
    - [utils_graph.py (L173-L239)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L173-L239)의 증거 수 기반 weight 하한은 같은 맥락에 있습니다. 출처 추적이 정확해야 weight 하한 계산도 정확해집니다.

### 3-4. Deep Agents: 결정적 레이어링 위에 점진적 공개를 얹다

```mermaid
flowchart LR
  A["base → user → project → team 순 SKILL.md 로드"] --> B["동일 이름은 last one wins로 결정적 교체"]
  B --> C["시스템 프롬프트엔 이름·설명만 노출"]
  C --> D["PR #6552: 스킬을 읽은 뒤에만 include_tools 공개"]
  D --> E["남은 한계: 리졸버 매 호출 실행, 도구 집합 변화 시 프롬프트 캐시 무효화"]
```

- **PR #6552 — 스킬 읽기 이후 도구 공개**
  - 📌 **개발자 직접 근거:** 스킬을 읽은 후에만 `metadata.include_tools`에 선언된 도구를 공개합니다. 레이어링 규칙은 skills.py L8-13의 "later sources overriding earlier ones ... (last one wins)" 주석으로 명시되어 있습니다([skills.py (L1-L98)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L1-L98)).
  - 🧠 **AI 코드 추론:** 충돌 해결(어떤 기억이 이기는가)과 공개 범위(그 기억을 언제 컨텍스트에 올리는가)를 **서로 다른 단계로 분리한 설계**입니다. 이 분리는 대화형 메모리에도 그대로 이식할 수 있습니다. 예를 들어 "어떤 사실이 유효한가"는 저장 계층이 결정하고, "그 사실을 지금 보여줄 것인가"는 회상 계층이 결정하는 식입니다.

### 3-5. 네 프로젝트의 공통 궤적

네 프로젝트를 나란히 놓으면 하나의 방향이 보입니다.

```mermaid
flowchart LR
  W["쓰기 시점 파괴적 판정 (Mem0 레거시)"] --> N["범위 축소 판정 (CrewAI: 0.85 / 5개)"]
  N --> L["누적 후 임계값 요약 (LightRAG: 8조각 / 1200토큰)"]
  L --> R["ADD-only + 읽기 시점 랭킹 (Mem0 V3)"]
  R --> O["오프라인 consolidation (mem0-dream)"]
  W -.->|"사람 작성 기억"| DET["결정적 우선순위 (Deep Agents)"]
```

🧠 **AI 코드 추론:** 자동 추출 기억은 **"쓰기 경로에서 파괴를 빼고, 정리를 읽기 시점과 비동기 배치로 밀어내는 방향"**으로 수렴하고 있습니다. 반면 사람이 작성한 신뢰도 높은 기억은 LLM 판정을 아예 쓰지 않습니다. 이 둘의 차이는 결국 **"기억의 출처 신뢰도에 따라 충돌 해결 메커니즘을 다르게 고른다"**는 원칙으로 요약됩니다.

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Mem0 레거시 (ADD/UPDATE/DELETE/NONE) | Mem0 V3 (ADD-only) | CrewAI Unified Memory | LightRAG 엔티티 병합 | Deep Agents Skill 레이어링 |
|---|---|---|---|---|---|
| 기억 단위 | 원자적 사실 문자열 | 원자적 사실 + 엔티티 링크 | LLM이 추론한 scope·카테고리·importance를 가진 레코드 | 엔티티/관계 노드의 description 조각 | SKILL.md 파일(이름 단위) |
| "무엇을 기억할지" 결정 | 추출 프롬프트(7개 범주, few-shot 빈 리스트) | 추가 전용 추출 프롬프트 | 저장 시 LLM 분석 | 문서에서 엔티티·관계 추출 | 사람이 작성 |
| 충돌 해결 시점 | 쓰기 시점(동기) | 읽기 시점 랭킹 + 오프라인 dream | 쓰기 시점(근접 이웃만) + 읽기 시점 감쇠 | 임계값 초과 시 요약(배치) | 로드 시점 |
| 충돌 해결 방식 | LLM 이벤트 판정 | 파괴 없음, score_and_rank | 유사도 ≥ 0.85, 최대 5개 LLM 병합 | `<SEP>` 누적 → 8조각/1200토큰 초과 시 LLM 요약 | last one wins (결정적) |
| 쓰기당 LLM 호출 | 추출 1 + 판정 1 (최소 2회) | 추출 1 (+엔티티 추출) | 분석 1 + 후보가 있을 때 consolidation | 추출 1, 요약은 임계값 시에만 | 0 |
| 잘못된 삭제 위험 | 높음 (LLM 오판 DELETE) | 쓰기 경로에선 없음 | 중간 (consolidation이 delete 가능) | 낮음 (요약 시 뭉개짐 위험은 있음) | 없음 (교체만) |
| 반의 문장 모순 탐지 | 유사 검색에 걸리면 가능 | 해결 안 함 (랭킹에 위임) | 유사도 0.85 미만이면 놓침 | 같은 엔티티면 요약에 함께 들어감 | 해당 없음 |
| 망각 메커니즘 | DELETE 이벤트 | 없음 (dream·플랫폼 decay) | 반감기 30일 최신성 감쇠 | source_id 200개 상한(KEEP/FIFO) | 상위 레이어 교체 |
| 감사/복구 | SQLite `history` (old/new) | `history`가 사실상 추가 로그 | 코드 근거 범위 내 확인 불가 | 출처 추적 행 | 파일 버전관리(Git 등)에 의존 |
| 저장소 증가 | 억제됨 | 선형 증가 | 선형 증가 + 근접 중복 병합 | 엔티티 수에 비례, 출처는 상한 | 거의 없음 |
| 결정성 | 낮음 | 쓰기는 높음, 랭킹은 점수 기반 | 낮음 (LLM 병합) | 병합 키는 높음, 요약은 낮음 | 완전 결정적 |

🧠 **AI 코드 추론:** 표의 "쓰기당 LLM 호출" 행은 각 코드 경로의 구조에서 추론한 값입니다. 구현 버전과 설정(예: consolidation 후보 유무, 엔티티 추출 활성화)에 따라 달라질 수 있습니다.

### If-Then 아키텍처 선택 가이드

- **If** 기억 손실이 규제·신뢰 문제로 직결되는 환경(의료 이력, 고객 계약 조건)이라면
  → **Then** ADD-only(Mem0 V3 방식)를 쓰고 모순 해소는 읽기 시점 랭킹으로 처리합니다. 파괴적 정리는 사람 승인이 붙은 오프라인 배치로만 수행합니다.
- **If** "현재 상태 하나"만 의미가 있는 슬롯형 정보(거주지, 기본 언어, 사용 중인 테스트 프레임워크)라면
  → **Then** LLM 판정 대신 `(subject, attribute)` 키로 결정적 upsert를 합니다. 이전 값은 `valid_to`를 찍어 soft-delete합니다. 이것은 LightRAG의 키 단위 병합과 Mem0 `history`의 결합입니다.
- **If** 재시도·재개 경로가 많아 중복 쓰기가 구조적으로 불가피하다면
  → **Then** CrewAI처럼 at-least-once를 받아들이고, 근접 중복 consolidation을 멱등 소비자로 둡니다. 단, 사전에 해시 기반 정확 중복 제거를 먼저 거쳐 LLM 호출을 줄입니다.
- **If** 정보 원천이 문서이고 "무엇이 근거인가"가 핵심이라면
  → **Then** LightRAG식 엔티티 누적 + 임계값 요약을 씁니다. 최신성이 중요하다면 `DEFAULT_SOURCE_IDS_LIMIT_METHOD`를 FIFO로 바꾸는 것을 검토합니다.
- **If** 기억이 사람이 큐레이션한 규칙·런북이라면
  → **Then** LLM 판정을 쓰지 말고 Deep Agents식 계층 우선순위(base → user → project → team)로 결정적으로 해결합니다.
- **If** 쓰기 지연 예산이 엄격하다면(예: 대화 턴당 p95 < 300ms)
  → **Then** 동기 경로에는 추출만 남기고, 판정·consolidation은 모두 백그라운드 큐로 보냅니다. CrewAI의 `max_workers=1` 백그라운드 풀처럼 순서를 보장하는 단일 워커가 출발점으로 적당합니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 시나리오: 사내 개발팀용 코딩 에이전트의 장기 메모리

수백 명의 개발자가 쓰는 사내 코딩 에이전트가 있다고 가정합니다. 에이전트는 세 종류의 기억을 세션을 넘어 재사용해야 합니다.

| 기억 종류 | 예시 | 충돌 특성 |
|---|---|---|
| 개인 선호 | "주석은 한국어로", "함수형 스타일 선호" | 자주 바뀌며 최신 값이 정답 |
| 프로젝트 규칙 | "테스트는 Jest" → "Vitest로 통일" | 바뀌면 이전 값은 명확히 폐기 |
| 실패 교훈 | "배포 전 DB 마이그레이션 확인" | 재시도로 중복 누적, 삭제보다 병합 필요 |

이 시나리오의 위험은 1장의 표와 같습니다. 폐기된 규칙으로 코드를 생성하는 것(stale fact), 같은 교훈이 top-k를 점령하는 것(duplicate crowding), 어시스턴트 발화가 사용자 선호로 기록되는 것(speaker leakage)입니다.

### 5-2. 실험군

| 실험군 | 구성 | 참고 구현 |
|---|---|---|
| **A. Baseline** | 모든 사용자 메시지를 추출 없이 임베딩해 append. 검색은 순수 코사인 top-k | 없음 (대조군) |
| **B. 쓰기 시점 LLM 판정** | 화자 분리 추출 → 유사 메모리 정수 ID 매핑 → LLM이 ADD/UPDATE/DELETE/NONE 판정 → `history` 기록 | Mem0 레거시 ([prompts.py (L176-L234)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L176-L234)) |
| **C. ADD-only + 복합 점수** | 화자 분리 추출 → ADD만 저장 → `0.5·sim + 0.3·recency(반감기 30일) + 0.2·importance`로 랭킹, 근접 중복(≥ 0.85, 최대 5개) consolidation | Mem0 V3 + CrewAI ([unified_memory.py (L76-L164)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L76-L164)) |
| **D. 하이브리드 (제안)** | 기억 종류별로 경로를 나눔. 아래 상세 | 4개 프로젝트 조합 |

**D. 하이브리드의 상세 설계**

1. **프로젝트 규칙 → 결정적 레이어.** `CLAUDE.md`류의 사람 작성 규칙 파일을 Deep Agents처럼 `org → team → repo` 순으로 로드하고 last one wins로 해결합니다. 대화에서 규칙 변경이 감지되면 자동으로 쓰지 않고 **규칙 파일 수정 PR을 제안**합니다.
2. **개인 선호 → 슬롯형 결정적 upsert.** 추출 시 LLM에게 `(attribute, value)` 쌍을 출력하게 합니다. 같은 attribute가 들어오면 이전 레코드에 `valid_to`를 찍고 새 레코드를 넣습니다. 감사 이력은 Mem0 `history` 테이블 구조를 차용합니다.
3. **실패 교훈 → ADD-only + 2단 중복 제거.** 1단은 정규화 텍스트 해시로 정확 중복을 제거합니다(LLM 0회). 2단은 비동기 큐에서 유사도 ≥ 0.85 이웃과 LLM consolidation을 수행합니다.
4. **모순 탐지 보강.** 유사도 기반 후보만으로는 반의 문장을 놓칩니다. 그래서 같은 attribute 또는 같은 엔티티를 공유하는 레코드를 **유사도와 무관하게** 후보에 포함합니다. LightRAG의 엔티티 키 병합 아이디어를 차용한 것입니다.
5. **파괴적 정리는 오프라인으로만.** 주 1회 dream 배치가 "병합 제안"을 만들고, 일정 신뢰도 이하의 삭제는 사람 승인 큐로 보냅니다.

### 5-3. 측정 지표

| 지표 | 정의 | 수집 방법 |
|---|---|---|
| Stale Fact Rate | 검색 컨텍스트에 이미 폐기된 사실이 포함된 질의 비율 | 규칙·선호 변경 시나리오 골든셋 (변경 전후 쌍) |
| Contradiction-in-Context Rate | top-k 안에 서로 모순되는 두 기억이 함께 들어간 비율 | NLI 분류기 + 샘플 수동 검수 |
| Wrong Deletion Rate | 유효한 기억이 삭제·병합으로 사라진 비율 | `history` 로그 재생 후 골든셋 대조 |
| Duplicate Crowding | top-k 중 의미 중복 항목 비율 | 클러스터링 후 측정 |
| Speaker Leakage | 어시스턴트 발화가 사용자 기억으로 저장된 비율 | 화자 태그가 있는 합성 대화 주입 |
| LLM Calls / Write | 쓰기 1회당 평균 LLM 호출 수 | 트레이싱 |
| Write p95 Latency | 사용자 턴 종료 ~ 저장 완료(동기 경로) | APM |
| Storage Growth | 사용자당 레코드 수 증가율(30일) | 스토어 메트릭 |

### 5-4. 검증 가설

- **H1 (판정 위치):** B는 A 대비 Stale Fact Rate를 크게 낮출 것입니다. 그러나 Wrong Deletion Rate가 0이 아니게 되고 LLM Calls/Write는 약 2배가 될 것입니다.
- **H2 (감쇠의 한계):** C는 B보다 Wrong Deletion Rate가 낮을 것입니다(쓰기 경로 파괴 없음). 하지만 **최근 변경 직후 구간**에서는 Stale Fact Rate가 B보다 높을 것입니다. 반감기 30일 감쇠는 며칠 차이의 두 기억 점수를 충분히 벌리지 못하기 때문입니다.
- **H3 (반의 문장):** C의 consolidation은 "치즈 좋아함 / 치즈 끊음" 같은 반의 쌍 중 상당수를 후보로 잡지 못할 것입니다. 반면 D의 attribute·엔티티 키 기반 후보 확장은 이를 잡을 것입니다. 이 가설은 반의 쌍 골든셋의 실제 임베딩 유사도 분포를 먼저 측정해 검증합니다.
- **H4 (비용):** D는 해시 중복 제거와 결정적 경로 덕분에 LLM Calls/Write가 B보다 낮고, 동기 경로 p95는 C와 비슷할 것입니다.
- **H5 (화자 분리):** 화자 분리 프롬프트를 쓰는 B·C·D는 A 대비 Speaker Leakage를 유의미하게 줄일 것입니다. 단, 사용자가 어시스턴트 발화를 인용하는 경우("네가 말한 대로 Python 쓸게")가 잔존 오류의 주 원인일 것입니다.

🧠 **AI 코드 추론:** 위 가설의 방향성은 각 구현의 구조적 특성에서 도출한 것입니다. 수치 효과 크기는 실험 전에는 알 수 없습니다. 특히 H2·H3는 임베딩 모델과 도메인 어휘에 강하게 의존하므로 반드시 자체 데이터로 측정해야 합니다.

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **시간 표현의 상대성.** "다음 주에 이사 가"는 저장 시점 기준으로 절대 날짜로 정규화해야 합니다. 분석 데이터상 Mem0 추출 프롬프트의 날짜가 모듈 로드 시점에 고정되는 구조라면, 장기 실행 프로세스에서 정규화 날짜가 틀어질 수 있습니다(🧠 AI 코드 추론). 날짜는 요청 시점마다 주입해야 합니다.
- **조건부·범위 한정 사실.** "회사 프로젝트에서는 Vitest, 개인 프로젝트에서는 Jest"는 모순이 아닙니다. scope 없이 저장하면 UPDATE 판정이 한쪽을 지웁니다. CrewAI의 계층형 scope와 `root_scope` 같은 구조적 구분이 필요합니다.
- **일시적 상태 vs 영구 선호.** "오늘은 피곤해서 짧게 답해줘"가 장기 선호로 저장되면 이후 모든 세션이 오염됩니다. 추출 단계에서 "지속성" 판정이 필요하지만 네 구현 모두 이를 명시적 필드로 다루지 않습니다.
- **엔티티 정규화 실패.** "PG", "Postgres", "PostgreSQL"이 별도 노드로 갈라지면 LightRAG식 키 병합도 중복 탐지를 놓칩니다. 그 결과 모순이 서로 다른 노드에 숨어 버립니다.
- **삭제 요청의 전파.** 사용자가 "내 주소 잊어줘"라고 요청하면 벡터 스토어만 지워서는 안 됩니다. `history`·요약 노드·출처 추적까지 지워야 합니다. LightRAG PR #3836이 보여주듯 순서를 잘못 잡으면 부분 실패가 다른 데이터를 오삭제합니다. ADD-only 시스템에서 `history`가 원문을 보존한다면 개인정보 삭제 요구와 충돌합니다.

### 6-2. 프로덕션 체크리스트

1. **[ ] 파괴적 쓰기는 모두 되돌릴 수 있는가?** UPDATE/DELETE/병합 결과마다 old/new를 남기는 이력 테이블이 있어야 합니다. Mem0 `history`처럼 영속 경로에 저장해야 합니다. `db_path` 기본값 `':memory:'`를 그대로 쓰면 재시작 시 사라집니다.
2. **[ ] 충돌 후보 선정이 유사도 하나에만 의존하지 않는가?** 유사도 임계값(예: 0.85) 외에 attribute·엔티티 키가 같은 레코드도 후보로 포함되는지 확인합니다. 반의 문장 골든셋으로 후보 재현율을 측정해야 합니다.
3. **[ ] 쓰기 경로의 멱등성은 어디서 보장되는가?** at-least-once를 택했다면 해시 기반 정확 중복 제거 → LLM consolidation 순의 2단 방어가 있어야 합니다. "normally merges"라는 확률적 보장만으로는 부족합니다.
4. **[ ] 저장소 상한과 망각 정책이 명시되어 있는가?** 감쇠만 있고 삭제가 없다면 사용자당 레코드 수 상한, 출처 수 상한(LightRAG의 200개처럼), 오프라인 정리 주기를 정해야 합니다. 대량 삭제는 승인 절차를 거치게 합니다.
5. **[ ] 출처 신뢰도별로 경로가 분리되어 있는가?** 사람이 작성한 규칙은 결정적 우선순위로, 대화에서 자동 추출한 사실은 LLM 판정이나 랭킹으로 다룹니다. 자동 추출 기억이 사람 작성 규칙을 덮어쓸 수 없도록 신뢰 경계를 둡니다.

### 6-3. 남은 한계

- **"언제 잊을까"는 여전히 미해결입니다.** 📌 Mem0 PR #5494는 OSS에 decay가 없어 사용자가 반복 삭제로 우회하는 현상을 notice로 감지할 뿐입니다. CrewAI의 감쇠는 순위만 낮추고, LightRAG의 상한은 출처만 자릅니다. **의미 단위의 망각(이 사실은 더 이상 참이 아님)을 정확히 판정하는 구현은 네 프로젝트 어디에도 코어 기능으로 존재하지 않습니다.**
- **모순 해소 품질은 결국 LLM 프롬프트에 종속됩니다.** 쓰기 시점 판정(Mem0 레거시), 근접 이웃 병합(CrewAI), 요약(LightRAG), dream 배치(Mem0 플러그인) 모두 마지막 판단은 LLM이 합니다. 판정의 재현성을 확보하려면 판정 모델과 프롬프트 버전을 고정하고 회귀 골든셋을 운영해야 합니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "Mem0는 왜 잘 동작하던 UPDATE/DELETE 판정을 버리고 ADD-only로 갔다고 생각하나요? 그럼 모순은 누가 해결하죠?"

**모범 사고 흐름**
1. **문제 재정의:** 쓰기 시점 판정의 실패 비용은 비대칭입니다. 잘못된 ADD는 노이즈 하나를 늘리지만, 잘못된 DELETE는 복구 불가능한 손실입니다. 그 판정을 확률적 LLM이 매 쓰기마다 합니다.
2. **근거 제시:** 📌 PR #4811은 "ADD-only events"를 OSS breaking change로 명시했고, multi-signal retrieval과 `score_breakdown`을 함께 도입했습니다. 📌 PR #5459는 "merge duplicates, prune stale, resolve contradictions"를 `/mem0-dream`에 맡겼습니다.
3. **트레이드오프:** 얻은 것은 쓰기 경로의 안전성과 LLM 호출 1회 절감입니다. 잃은 것은 저장소 선형 증가, 읽기 시점의 모순 노출 가능성, 그리고 감사 이력 의미의 약화입니다. `history`가 "변경 추적"에서 "추가 로그"로 바뀝니다.
4. **내 판단:** 모순 해결은 세 층으로 나뉩니다. 읽기 시점 랭킹이 1차로 최신·관련 기억을 위로 올리고, 오프라인 dream이 2차로 정리하며, 사람 승인이 3차로 파괴적 삭제를 통제합니다. 다만 dream이 코어가 아닌 TS 플러그인에만 있다는 점은 다른 통합에서 재구현이 필요한 공백입니다.

### Q2. "CrewAI의 consolidation_threshold 0.85를 0.7로 낮추면 모순 탐지가 좋아지지 않나요?"

**모범 사고 흐름**
1. **직관 점검:** 임계값을 낮추면 후보 재현율은 오릅니다. 하지만 두 가지 비용이 함께 커집니다. 하나는 LLM 입력 크기와 호출 빈도이고, 다른 하나는 **관련은 있지만 별개인 기억이 병합·삭제되는 오병합 위험**입니다.
2. **근본 원인 지적:** 문제는 임계값이 아니라 **신호의 종류**입니다. 임베딩 유사도는 주제 근접성을 재는 지표이지 논리적 모순을 재는 지표가 아닙니다. "치즈 좋아함"과 "치즈 끊음"의 유사도는 주제가 같아서 높을 수도 있고, 표현이 달라서 낮을 수도 있습니다. 이것은 측정해야 알 수 있습니다.
3. **대안:** 후보 선정을 다중 신호로 바꿉니다. 같은 attribute 키, 같은 엔티티, 일정 유사도 이상 중 하나라도 해당하면 후보로 삼습니다. 판정은 LLM 대신 가벼운 NLI 분류기로 먼저 거르고, 모순으로 판정된 쌍만 LLM 병합에 넘깁니다. 📌 `consolidation_limit = 5` 같은 상한은 유지해 비용을 통제합니다.
4. **검증:** 반의 쌍·조건부 쌍·무관 쌍으로 구성된 골든셋에서 후보 재현율과 오병합률을 함께 측정합니다. 두 지표를 동시에 봐야 임계값 조정의 효과를 판단할 수 있습니다.

### Q3. "LightRAG는 source_id 상한 정책 기본값으로 왜 FIFO가 아니라 KEEP을 골랐을까요? 당신이라면 바꾸겠습니까?"

**모범 사고 흐름**
1. **근거:** 📌 constants.py 주석은 KEEP이 가장 오래된 것을 유지하며 병합 작업이 적고 더 빠르다고 설명합니다([constants.py (L87-L107)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L87-L107)).
2. **해석:** 🧠 상한에 도달한 엔티티에 새 출처가 들어올 때 KEEP은 기존 목록을 건드리지 않습니다. FIFO는 매번 목록을 재작성해야 합니다. 즉 **쓰기 증폭 vs 정보 신선도**의 트레이드오프이며, 기본값은 대규모 적재 처리량 쪽을 택했습니다.
3. **도메인별 판단:** 학술 문헌처럼 원전이 중요하면 KEEP이 맞습니다. 장애 보고서·런북처럼 최신 근거가 중요하면 FIFO가 맞습니다. 다만 FIFO로 바꿔도 **description 요약에는 이미 오래된 정보가 녹아 있으므로** 출처 목록만 최신화될 뿐 내용의 최신성이 보장되지는 않습니다.
4. **보완책:** 출처에 타임스탬프를 붙입니다. 요약 프롬프트에는 "충돌 시 최신 출처 우선"을 명시합니다. 상한에 걸린 엔티티는 오프라인 재요약 대상으로 표시합니다.

### Q4. "자동 추출 기억과 사람 작성 규칙이 충돌하면 어느 쪽이 이겨야 합니까? 시스템으로 어떻게 강제하겠습니까?"

**모범 사고 흐름**
1. **원칙:** 신뢰도가 높은 출처가 이겨야 합니다. 사람이 리뷰해 커밋한 규칙은 LLM이 대화에서 추론한 사실보다 신뢰 수준이 높습니다. 📌 Deep Agents가 사람 작성 스킬에 LLM 판정 없이 "last one wins" 레이어링을 쓴 것도 같은 판단입니다([skills.py (L1-L98)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L1-L98)).
2. **구조적 강제:** 두 저장소를 물리적으로 분리하고, 컨텍스트 조립 시 사람 작성 규칙을 항상 상위 섹션에 고정합니다. 자동 추출 경로는 규칙 저장소에 쓰기 권한이 없게 합니다. CrewAI의 `root_scope`나 `read_only`처럼 신뢰 경계를 코드 구조로 긋는 방식입니다.
3. **예외 처리:** 대화에서 "이제 Vitest로 바꿨어"처럼 규칙 변경 신호가 감지되면 자동 기억이 규칙을 덮게 두지 않습니다. 대신 규칙 파일 수정 제안(PR)을 생성합니다. 그 결과 변경이 사람 승인을 거쳐 높은 신뢰 레이어로 승격됩니다.
4. **트레이드오프:** 반영 속도는 느려집니다. 그 대신 "에이전트가 폐기된 규칙과 새 규칙 사이에서 흔들리는" 비결정성이 사라지고 변경 이력이 버전관리에 남습니다. 팀 규모가 클수록 이 속도 손실은 감수할 가치가 커집니다.
