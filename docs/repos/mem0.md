---
repo_id: "mem0"
title: "Mem0"
github: "mem0ai/mem0"
commit_sha: "01e71093f862b7a76d83384433f7be3a955da06e"
chapters: ["02", "10"]
---

# Mem0 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [mem0ai/mem0](https://github.com/mem0ai/mem0)
- **분석 기준 커밋:** [`01e71093f862`](https://github.com/mem0ai/mem0/tree/01e71093f862b7a76d83384433f7be3a955da06e)

## 핵심 아키텍처 요약
Mem0는 대화 메시지에서 LLM 프롬프트로 사실(fact)을 뽑아 벡터 스토어에 장기 메모리로 저장하고, 검색 시 이를 다시 꺼내 쓰는 메모리 계층 라이브러리입니다. 기존 방식은 추출한 사실을 기존 메모리와 비교해 ADD/UPDATE/DELETE/NONE 중 하나로 판정하는 2단계 파이프라인이었습니다. 최신 코드는 `ADDITIVE_EXTRACTION_PROMPT` 기반의 추가 전용 추출과 엔티티 추출, BM25 렉시컬 점수, `score_and_rank`를 결합한 다중 신호 검색으로 옮겨가고 있습니다. 모든 메모리 변경은 SQLite `history` 테이블에 old/new 값과 이벤트로 감사 기록되고, 세션 범위별 최근 10개 메시지만 단기 버퍼로 보관합니다. user_id/agent_id/run_id 기반 스코프 격리와 15종 이상의 교체 가능한 벡터 스토어 어댑터(Qdrant, Neptune Analytics, Databricks, Vertex AI 등)가 아키텍처의 특징입니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Memory (main)` | add/search/update/delete를 조율하는 핵심 오케스트레이터입니다. 추출 프롬프트, 엔티티 추출, BM25 레마타이즈, 스코어링, 리랭커, 벡터 스토어를 묶습니다. | [main.py](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py) |
| `prompts` | 사실 추출 프롬프트(사용자/에이전트 분리)와 ADD/UPDATE/DELETE/NONE 메모리 갱신 프롬프트를 정의합니다. | [prompts.py](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py) |
| `SQLiteManager` | 메모리 변경 이력(history)과 세션별 최근 메시지(messages) 버퍼를 저장하는 로컬 SQLite 저장소입니다. | [storage.py](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py) |
| `Qdrant vector store` | dense 벡터와 'bm25' sparse 벡터 슬롯을 함께 갖는 하이브리드 컬렉션을 생성·관리하고, 필터 DSL을 Qdrant Filter로 변환합니다. | [qdrant.py](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/vector_stores/qdrant.py) |
| `BaseReranker` | 검색 결과에 'rerank_score'를 부여해 재정렬하는 리랭커의 추상 인터페이스입니다. | [base.py](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/reranker/base.py) |
| `NeptuneAnalyticsVector` | 그래프 분석 서비스(Neptune Analytics)를 벡터 스토어로 쓰는 어댑터입니다. 비트랜잭션 인덱스 갱신 실패 시 보상(compensation) 로직을 갖습니다. | [neptune_analytics.py](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/vector_stores/neptune_analytics.py) |
| `MemoryType` | semantic/episodic/procedural 세 가지 메모리 유형을 정의하는 열거형입니다. | [enums.py](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/enums.py) |

## 추출된 핵심 메커니즘

### [Ch.02] 역할별로 분리된 few-shot 프롬프트로 대화에서 원자적 사실 추출
LLM에게 'Personal Information Organizer' 역할을 주고, 선호·개인정보·계획·건강·직업 등 7개 범주의 사실을 `{'facts': [...]}` JSON 리스트로 뽑게 합니다. 사용자 사실은 `USER_MEMORY_EXTRACTION_PROMPT`, 에이전트 자신의 사실은 `AGENT_MEMORY_EXTRACTION_PROMPT`로 분리해 화자 혼입을 막습니다. 인사말이나 일반 상식처럼 기억 가치가 없는 입력은 빈 리스트를 반환하도록 few-shot 예시로 학습시킵니다.

**동작 흐름:**
- 대화 메시지 입력 → `parse_messages`로 텍스트 변환
- → 메모리 유형(user/agent)에 따라 `USER_MEMORY_EXTRACTION_PROMPT` 또는 `AGENT_MEMORY_EXTRACTION_PROMPT` 선택
- → 프롬프트에 오늘 날짜(`datetime.now()`)를 주입
- → LLM이 `{'facts': [...]}` JSON을 응답
- → `remove_code_blocks` / `extract_json`으로 파싱

**핵심 파라미터/상수:** `FACT_RETRIEVAL_PROMPT`, `USER_MEMORY_EXTRACTION_PROMPT`, `AGENT_MEMORY_EXTRACTION_PROMPT`, `출력 스키마: key 'facts' + list of strings`, `MemoryType: SEMANTIC / EPISODIC / PROCEDURAL`

**실제 구현 코드:**
- [prompts.py (L15-L60)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L15-L60) — `FACT_RETRIEVAL_PROMPT`: 7개 정보 범주, few-shot 예시, 빈 facts 반환 규칙을 정의합니다.
- [prompts.py (L63-L121)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L63-L121) — `USER_MEMORY_EXTRACTION_PROMPT`: 사용자 메시지만으로 사실을 생성하도록 강제하는 'PENALIZED' 지침을 담습니다.
- [prompts.py (L124-L174)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L124-L174) — `AGENT_MEMORY_EXTRACTION_PROMPT`: 어시스턴트 자신의 성향·능력에 대한 사실만 추출합니다.
- [enums.py (L4-L7)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/enums.py#L4-L7) — `MemoryType`: semantic/episodic/procedural 메모리 유형을 구분합니다.

- 📌 **개발자 직접 근거:** prompts.py L67-68 주석: 'GENERATE FACTS SOLELY BASED ON THE USER'S MESSAGES ... YOU WILL BE PENALIZED IF YOU INCLUDE INFORMATION FROM ASSISTANT OR SYSTEM MESSAGES' / prompts.py L62 주석: 'USER_MEMORY_EXTRACTION_PROMPT - Enhanced version based on platform implementation'
- 🧠 **AI 코드 추론:** 화자별 프롬프트 분리는 멀티 에이전트·롤플레이 환경에서 '누구의 기억인가'를 명확히 하려는 설계로 보입니다. / few-shot에 'There are branches in trees → []' 같은 예시를 넣은 것은 일반 상식을 개인 기억에서 걸러내는 저장 필터 역할을 합니다.

### [Ch.02] LLM 판정 기반 ADD/UPDATE/DELETE/NONE 충돌 해결과 ADD-only 알고리즘으로의 전환
`DEFAULT_UPDATE_MEMORY_PROMPT`는 새 사실과 기존 메모리(id, text)를 비교해 각 항목을 ADD/UPDATE/DELETE/NONE 중 하나로 판정하게 합니다. 의미가 같으면 정보량이 더 많은 쪽을 유지하고, UPDATE 시에는 기존 ID를 보존하며, 입력에 없는 새 ID를 만들지 못하게 합니다. 최신 코드는 `ADDITIVE_EXTRACTION_PROMPT`와 `generate_additive_extraction_prompt`를 import합니다. PR #4811 기준으로는 'ADD-only extraction'과 엔티티 링크 중심의 새 알고리즘으로 전환하고 있습니다.

**동작 흐름:**
- 추출된 facts → 유사 기존 메모리 검색
- → 기존 메모리를 정수 ID로 매핑해 `DEFAULT_UPDATE_MEMORY_PROMPT`에 주입
- → LLM이 각 항목에 event(ADD/UPDATE/DELETE/NONE)를 붙인 memory 리스트 반환
- → 이벤트별로 벡터 스토어 insert/update/delete 실행 및 `add_history` 기록
- → (V3) `ADDITIVE_EXTRACTION_PROMPT`로 추가 전용 추출 + `extract_entities`로 엔티티 링크

**핵심 파라미터/상수:** `DEFAULT_UPDATE_MEMORY_PROMPT: operations = ADD | UPDATE | DELETE | NONE`, `UPDATE 규칙: 'keep the same ID', 'do not generate any new ID'`, `ADDITIVE_EXTRACTION_PROMPT`, `generate_additive_extraction_prompt`, `AGENT_CONTEXT_SUFFIX`

**실제 구현 코드:**
- [prompts.py (L176-L234)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L176-L234) — `DEFAULT_UPDATE_MEMORY_PROMPT`: 4가지 연산 정의와 ADD/UPDATE 예시, ID 보존 규칙을 담습니다.
- [main.py (L17-L24)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L17-L24) — `ADDITIVE_EXTRACTION_PROMPT import`: 새 추가 전용 추출 프롬프트와 생성기를 import합니다.
- [main.py (L61-L61)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L61-L61) — `extract_entities, extract_entities_batch`: 엔티티 추출 유틸리티를 import합니다.

- 📌 **개발자 직접 근거:** prompts.py L217: 'If the retrieved fact contains information that conveys the same thing ... keep the fact which has the most information.' / prompts.py L221-222: 'while updating you have to keep the same ID ... do not generate any new ID.' / PR #4811: 'ADD-only extraction, entity linking, multi-signal retrieval' 및 OSS breaking change로 'ADD-only events'를 명시했습니다.
- 🧠 **AI 코드 추론:** LLM에 실제 UUID 대신 정수 ID를 보여주는 방식은 ID 환각을 줄이려는 의도로 보입니다(프롬프트 예시의 id '0', '1'). / ADD-only 전환은 파괴적 쓰기를 쓰기 경로에서 제거하고 모순 해결을 읽기 시점의 랭킹과 비동기 consolidation(dream)으로 미루는 트레이드오프로 해석됩니다.

### [Ch.02] SQLite 감사 이력 테이블과 세션별 최근 10개 메시지 단기 버퍼
모든 메모리 변경은 `history` 테이블에 memory_id, old_memory, new_memory, event, is_deleted, actor_id, role로 기록되어 시간순으로 조회할 수 있습니다. 단기 맥락은 `messages` 테이블에 session_scope별로 저장하되, 저장할 때마다 최신 10개를 제외한 메시지를 즉시 삭제해 크기를 제한합니다. 장기(벡터 메모리)와 단기(최근 메시지 윈도우)의 경계가 저장소 수준에서 분리되어 있습니다.

**동작 흐름:**
- 메모리 이벤트 발생 → `add_history` 또는 `batch_add_history`(executemany)로 이력 삽입
- → `get_history(memory_id)`가 created_at ASC 순으로 변경 이력 반환
- 대화 저장 → `save_messages(messages, session_scope)`
- → 같은 트랜잭션에서 `ORDER BY created_at DESC LIMIT 10`에 들지 않는 행 DELETE
- → `get_last_messages`가 최신 N개를 DESC로 뽑은 뒤 ASC로 재정렬해 반환

**핵심 파라미터/상수:** `messages 보존 한도: LIMIT 10`, `get_last_messages(limit=10)`, `history 컬럼: id, memory_id, old_memory, new_memory, event, created_at, updated_at, is_deleted, actor_id, role`, `db_path 기본값 ':memory:'`, `DELETE_ALL_BATCH_SIZE = 1000`

**실제 구현 코드:**
- [storage.py (L20-L100)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L20-L100) — `SQLiteManager._migrate_history_table`: 구 스키마를 rename하고 교집합 컬럼만 복사하는 트랜잭션 마이그레이션입니다.
- [storage.py (L150-L225)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L150-L225) — `add_history / batch_add_history`: old/new memory와 event를 감사 로그로 기록합니다.
- [storage.py (L257-L296)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L257-L296) — `save_messages`: 세션 스코프별로 최신 10개를 제외한 메시지를 삭제(eviction)합니다.
- [storage.py (L298-L320)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L298-L320) — `get_last_messages`: 최신 N개를 시간순으로 재정렬해 반환합니다.
- [main.py (L28-L50)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L28-L50) — `detect_decay_usage_from_delete 등 notices import`: decay(망각) 사용 패턴을 감지해 안내하는 notice 훅을 import합니다.

- 📌 **개발자 직접 근거:** storage.py L279-281 주석: 'Evict old messages beyond the most recent 10 for this scope. Wrapped in a derived table to force SQLite to materialize the ORDER BY before the outer NOT IN evaluates it.' / PR #5494: 'decay usage notice for repeated deletes / bulk deletes'
- 🧠 **AI 코드 추론:** 단기 버퍼를 쓰기 시점에 즉시 정리하는 방식은 별도 GC 잡 없이 상한을 보장하는 단순한 선택입니다. / history를 별도 SQLite에 두어 벡터 스토어 종류와 무관하게 감사 기능을 일관되게 제공하려는 의도로 보입니다.

### [Ch.10] dense 벡터 + BM25 sparse + 엔티티 부스트의 다중 신호 하이브리드 검색과 점진적 강등
Qdrant 컬렉션을 dense 벡터와 IDF modifier가 붙은 'bm25' sparse 벡터 슬롯으로 함께 생성하고, 삽입 시 `text_lemmatized` payload에서 BM25 sparse 벡터를 배치로 계산합니다. main.py는 `lemmatize_for_bm25`, `normalize_bm25`, `get_bm25_params`, `ENTITY_BOOST_WEIGHT`, `score_and_rank`, `RerankerFactory`를 결합해 의미·키워드·엔티티 신호를 하나의 점수로 합칩니다. fastembed가 없거나 v3 이전 컬렉션이면 BM25를 끄고 시맨틱 검색만으로 동작합니다.

**동작 흐름:**
- `create_col` → 기존 컬렉션이면 `sparse_vectors`에 'bm25'가 있는지 확인해 `_has_bm25_slot` 설정
- → 없으면 경고 후 시맨틱 검색만 사용
- insert → `_get_bm25_encoder`로 fastembed 'Qdrant/bm25'를 지연 로드(실패 시 False sentinel) → `_encode_bm25`
- search → 쿼리 임베딩 기반 dense 검색 + BM25 키워드 점수 + 엔티티 매칭
- → `score_and_rank`로 통합 랭킹 → (선택) `BaseReranker.rerank`로 'rerank_score' 부여

**핵심 파라미터/상수:** `sparse slot 'bm25' with models.Modifier.IDF`, `SparseTextEmbedding(model_name='Qdrant/bm25')`, `ENTITY_BOOST_WEIGHT`, `Distance.COSINE (기본)`, `필터 인덱스: user_id, agent_id, run_id, actor_id (keyword)`, `Vertex AI keyword_search → None (미지원)`

**실제 구현 코드:**
- [qdrant.py (L95-L143)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/vector_stores/qdrant.py#L95-L143) — `_get_bm25_encoder / _encode_bm25`: fastembed BM25를 지연 로드하고 실패를 sentinel로 기억합니다.
- [qdrant.py (L145-L181)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/vector_stores/qdrant.py#L145-L181) — `Qdrant.create_col`: dense와 bm25 sparse 슬롯을 생성하고, 구버전 컬렉션은 강등 경고를 냅니다.
- [main.py (L61-L74)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L61-L74) — `scoring / lemmatization / reranker imports`: 엔티티 추출, BM25 정규화, ENTITY_BOOST_WEIGHT, score_and_rank를 결합합니다.
- [base.py (L4-L20)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/reranker/base.py#L4-L20) — `BaseReranker.rerank`: 문서에 'rerank_score'를 추가해 재정렬하는 추상 메서드입니다.
- [vertex_ai_vector_search.py (L281-L284)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/vector_stores/vertex_ai_vector_search.py#L281-L284) — `GoogleMatchingEngine.keyword_search`: 하이브리드 미지원 스토어는 None을 반환해 키워드 신호를 생략합니다.

- 📌 **개발자 직접 근거:** qdrant.py L96-98 주석: 'Pre-v3 collections lack it; writing a bm25 sparse vector into such a collection is rejected by Qdrant' / qdrant.py L164-166 경고: 'BM25 keyword scoring will be disabled for this collection; semantic search works normally. To enable hybrid search, use a fresh collection.' / vertex_ai_vector_search.py L282-283 주석: 'Vertex AI hybrid search requires sparse embeddings configuration. Not yet supported' / PR #4811: 'multi-signal retrieval', 'graceful degradation'
- 🧠 **AI 코드 추론:** 별도 그래프 DB 대신 엔티티 추출과 점수 부스트로 관계 신호를 검색 랭킹에 녹인 것은, 운영 복잡도를 낮추려는 방향으로 추정됩니다. / 인코더 실패를 False sentinel로 캐시해 매 호출마다 import를 재시도하지 않게 한 점은 핫패스 비용을 고려한 설계입니다.

### [Ch.02] user/agent/run 엔티티 스코프로 메모리 경계를 강제하고 메타데이터를 통한 스코프 탈출 차단
메모리의 소유 범위는 user_id, agent_id, run_id(및 질의용 actor_id)로만 결정됩니다. `_strip_identity_keys`는 caller 메타데이터에 들어온 식별 키를 제거해 다른 테넌트 스코프로 기록되는 것을 막습니다. `_build_filters_and_metadata`는 저장용 메타데이터 템플릿과 질의용 필터를 분리해 만들고, 엔티티 ID는 문자열 정규화와 공백 검증을 거칩니다.

**동작 흐름:**
- API 호출 → `_reject_top_level_entity_params`로 top-level 엔티티 kwargs 거부(filters 사용 강제)
- → `_validate_and_trim_entity_id`로 int→str 변환, 공백 제거, 내부 공백 거부
- → `_build_filters_and_metadata`가 base_metadata_template과 effective_query_filters 생성
- → `_strip_identity_keys`가 metadata 안의 user_id/agent_id/run_id/actor_id 제거(값이 바뀐 경우 warning)
- → Qdrant `_create_filter_indexes`가 스코프 필드에 keyword 인덱스 생성

**핵심 파라미터/상수:** `ENTITY_PARAMS = {'user_id', 'agent_id', 'run_id'}`, `_IDENTITY_KEYS = ENTITY_PARAMS | {'actor_id'}`, `Actor 필터 우선순위: 명시적 actor_id → filters['actor_id']`

**실제 구현 코드:**
- [main.py (L134-L172)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L134-L172) — `_strip_identity_keys / _reject_top_level_entity_params`: 식별 키를 메타데이터에서 제거하고, top-level 엔티티 파라미터를 거부합니다.
- [main.py (L175-L201)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L175-L201) — `_validate_and_trim_entity_id`: 엔티티 ID를 정규화하고 검증합니다.
- [main.py (L314-L355)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L314-L355) — `_build_filters_and_metadata`: 저장 템플릿과 질의 필터를 분리해 생성합니다.
- [qdrant.py (L183-L201)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/vector_stores/qdrant.py#L183-L201) — `_create_filter_indexes`: 스코프 필드에 keyword 인덱스를 생성합니다.

- 📌 **개발자 직접 근거:** main.py L138-139 주석: 'Tenant-scoping fields that caller-supplied metadata must never set, on either the creation or the update path (issues #4490, #6277, #6655).' / main.py L330-332 docstring: 'identity keys in input_metadata are dropped, so freeform metadata cannot place a memory into an unrequested scope.'
- 🧠 **AI 코드 추론:** 여러 이슈에서 반복된 스코프 누출 문제를 단일 헬퍼로 모아 생성 경로와 갱신 경로에 동일하게 적용한 방어적 설계입니다. / run_id는 단기 작업 메모리, user_id는 장기 메모리의 경계로 쓰이도록 의도된 것으로 추정됩니다.
