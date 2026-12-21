---
repo_id: "lightrag"
title: "LightRAG"
github: "HKUDS/LightRAG"
commit_sha: "554ba3ade3143d0971dd546fb0764a71a2d1be47"
chapters: ["10", "13", "02", "14"]
---

# LightRAG 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [HKUDS/LightRAG](https://github.com/HKUDS/LightRAG)
- **분석 기준 커밋:** [`554ba3ade314`](https://github.com/HKUDS/LightRAG/tree/554ba3ade3143d0971dd546fb0764a71a2d1be47)

## 핵심 아키텍처 요약
LightRAG는 문서를 청크로 나누고, LLM으로 엔티티와 관계를 추출해 지식 그래프와 벡터 저장소에 함께 적재하는 RAG 프레임워크입니다. 질의 시점에는 `QueryParam.mode`(local/global/hybrid/naive/mix/bypass)에 따라 경로가 달라집니다. 저수준(ll_keywords)과 고수준(hl_keywords) 키워드로 엔티티·관계·청크를 검색하고, 엔티티·관계·전체 토큰 예산 안에서 컨텍스트를 조립합니다. 증분 인덱싱에서는 같은 엔티티와 관계의 description 조각과 source_id를 `GRAPH_FIELD_SEP`로 병합합니다. 조각 수나 토큰이 임계값을 넘으면 LLM 요약을 트리거하고, source_id 수는 KEEP/FIFO 정책으로 제한합니다. 저장 계층은 Mongo·Milvus·PostgreSQL 등 여러 백엔드를 추상화합니다. keyed lock, 프로세스 간 UnifiedLock, 백엔드별 bounded executor와 리더 게이트로 다중 워커 환경의 동시 쓰기를 제어합니다. LLM 응답 캐시는 corpus version 기반 키 무효화와 '참조 먼저 기록' 순서 규칙으로 정합성을 유지합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `QueryParam` | 검색 모드, 듀얼 레벨 키워드, 토큰 예산, rerank, doc_ids 필터, 검색 진단 옵션을 정의하는 질의 설정 데이터클래스 | [base.py](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/base.py) |
| `constants` | top_k, 토큰 예산, 요약 트리거 임계값, source_id 제한 정책, 동시성 기본값 등을 한곳에 모은 설정 모듈 | [constants.py](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py) |
| `QueryRequest` | REST 질의 입력을 검증하고 QueryParam으로 변환하는 API 모델. 응답 캐시 키 호환성을 함께 고려함 | [query_routes.py](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/api/routers/query_routes.py) |
| `shared_storage (UnifiedLock / keyed lock)` | asyncio.Lock과 multiprocessing Lock을 통합하고, 워커 간 공유 네임스페이스·keyed lock·동시성 게이트를 제공 | [shared_storage.py](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/shared_storage.py) |
| `utils_graph` | 엔티티·관계의 수동 편집 API, 필드 화이트리스트 정제, 관계 weight 증거 하한, keyed lock 키 계산을 담당 | [utils_graph.py](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py) |
| `MongoGraphStorage helpers` | 무방향 엣지 정규화(edge_lo/edge_hi)로 동시 삽입 중복을 막고, 바이트 예산 기반으로 bulk 배치를 분할 | [mongo_impl.py](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py) |
| `Milvus executor / _CollectionGate` | 블로킹 Milvus SDK 호출을 전용 bounded 스레드풀로 오프로드하고, 컬렉션 drop 시 리더 lease를 drain하는 게이트 | [milvus_impl.py](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py) |

## 추출된 핵심 메커니즘

### [Ch.10] 듀얼 레벨 키워드 기반 그래프·벡터 하이브리드 검색과 통합 토큰 예산
QueryParam은 6가지 검색 모드를 제공하며 기본값은 그래프와 벡터를 결합하는 'mix'입니다. 고수준 키워드(hl_keywords)는 글로벌 관계 검색에, 저수준 키워드(ll_keywords)는 로컬 엔티티 검색에 쓰입니다. 두 리스트가 모두 비어 있으면 LLM이 질의에서 키워드를 추출합니다. 엔티티·관계·전체 토큰 예산을 따로 두어 컨텍스트 크기를 통제하고, rerank·chunk_top_k·검색 진단으로 초기 검색 결과를 보정하고 추적합니다.

**동작 흐름:**
- QueryRequest 검증(validate_rag_query, keywords_length_check) → to_query_params()로 QueryParam 생성
- hl_keywords/ll_keywords가 모두 비어 있으면 LLM으로 키워드 추출 → local은 엔티티, global은 관계 top_k 검색
- mix 모드에서는 그래프 결과와 청크 벡터 검색(chunk_top_k)을 병합 → enable_rerank가 켜져 있으면 rerank
- max_entity_tokens / max_relation_tokens / max_total_tokens 예산으로 컨텍스트 절단
- include_retrieval_diagnostics=True이면 merged → after_rerank → after_top_k → after_token_truncation → final_context 단계별 chunk ID를 기록

**핵심 파라미터/상수:** `DEFAULT_TOP_K = 40`, `DEFAULT_CHUNK_TOP_K = 20`, `DEFAULT_MAX_ENTITY_TOKENS = 6000`, `DEFAULT_MAX_RELATION_TOKENS = 8000`, `DEFAULT_MAX_TOTAL_TOKENS = 30000`, `DEFAULT_COSINE_THRESHOLD = 0.2`, `DEFAULT_RELATED_CHUNK_NUMBER = 5`, `DEFAULT_KG_CHUNK_PICK_METHOD = 'VECTOR'`, `RELATION_CANDIDATE_LIMIT_FLOOR = 2000, RELATION_CANDIDATE_LIMIT_MULTIPLIER = 4`, `DEFAULT_MIN_RERANK_SCORE = 0.0`

**실제 구현 코드:**
- [base.py (L95-L157)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/base.py#L95-L157) — `QueryParam`: 검색 모드, top_k/chunk_top_k, 엔티티·관계·전체 토큰 예산, hl/ll 키워드 정의
- [base.py (L181-L231)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/base.py#L181-L231) — `QueryParam.enable_rerank / include_retrieval_diagnostics / doc_ids`: rerank 기본 활성화, 단계별 검색 진단, 문서 범위 제한 검색
- [constants.py (L66-L85)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L66-L85) — `DEFAULT_TOP_K 등`: 검색 기본값과 관계 후보 상한 공식 상수
- [query_routes.py (L41-L122)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/api/routers/query_routes.py#L41-L122) — `QueryRequest`: REST 레벨의 모드·top_k·토큰 예산·키워드 상한 검증

- 📌 **개발자 직접 근거:** base.py docstring: 'local' focuses on context-dependent information, 'global' utilizes global knowledge, 'mix' integrates knowledge graph and vector retrieval / base.py docstring: 두 키워드 리스트 모두에 쓸 수 있는 키워드가 없으면 LLM이 질의에서 둘 다 추출함 / constants.py 주석: 로컬 검색은 최대 max(FLOOR, MULTIPLIER * max_relation_tokens // MIN_RECORD_TOKENS)개의 관계만 읽으며, 16토큰보다 짧은 관계 레코드는 없음 / base.py docstring: diagnostics는 답변 중인 그 질의에서 나오며, 추가 검색이나 LLM 호출이 없음
- 🧠 **AI 코드 추론:** 관계 후보 상한을 토큰 예산에서 역산하는 설계는 '어차피 예산 때문에 버려질 후보는 읽지 않는다'는 비용 최적화로 보입니다. / 기본 모드를 mix로 둔 것은 그래프만 쓸 때 놓치는 원문 근거를 벡터 청크로 보완해 환각을 줄이려는 의도로 추정됩니다.

### [Ch.13] corpus version을 캐시 키에 넣어 답변 캐시를 무효화하고, 추출 캐시는 참조를 먼저 기록
질의 답변 캐시 키에 워크스페이스별 corpus_version 토큰을 포함합니다. 삽입이나 삭제가 일어나면 토큰을 교체해 기존 캐시를 '스캔 삭제' 없이 도달 불가능하게 만듭니다. 엔티티 추출 LLM 캐시는 청크의 llm_cache_list에 키를 먼저 기록한 뒤 캐시 행을 씁니다. 그래서 중단이 일어나도 고아 행 대신 무해한 dangling reference만 남습니다. REST 입력 검증은 값을 원형 그대로 유지해, SDK와 REST가 같은 캐시 키를 만들도록 합니다.

**동작 흐름:**
- kg_query/naive_query 검색 전 read_corpus_version() 호출 → 토큰을 query 캐시 키에 포함
- 토큰 읽기에 실패하면 답변 캐시를 우회
- insert 배치 처리 후, 문서 삭제 후, clear 후 → write_corpus_version()으로 새 uuid4 토큰 기록
- 추출 경로: 캐시 키를 청크의 llm_cache_list에 먼저 upsert·commit → 그다음 save_to_cache로 캐시 행 기록
- response_type_not_blank: 공백 문자열은 거부하고, 정상 값은 원형 반환해 캐시 키를 보존

**핵심 파라미터/상수:** `<workspace>/corpus_version (CONFIG_KEY_REGISTRY, value: {token: uuid4 hex})`, `DEFAULT_MAX_GLEANING = 1`

**실제 구현 코드:**
- [query_routes.py (L211-L220)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/api/routers/query_routes.py#L211-L220) — `QueryRequest.response_type_not_blank`: REST와 SDK가 동일한 답변 캐시 키를 만들도록 값을 원형 그대로 반환
- [constants.py (L25-L27)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L25-L27) — `DEFAULT_MAX_GLEANING`: gleaning 횟수 1. 추출 캐시 순서 변경의 비용 근거

- 📌 **개발자 직접 근거:** PR #4875: 이전 답변을 ingestion 경로에서 스캔·삭제하는 대신 도달 불가능하게 만듦 / PR #3916: 남는 상태가 도달 불가능한 행(해로움)에서 dangling reference(무해함)로 바뀜 / query_routes.py 주석: 공백이 아닌 값은 원형 그대로 반환해 REST와 SDK가 같은 answer-cache key를 만들고 기존 엔트리가 계속 적중하도록 함
- 🧠 **AI 코드 추론:** 버전 토큰 방식은 캐시 무효화를 '삭제' 문제에서 '키 공간 전환' 문제로 바꿉니다. 분산 저장소에서도 원자성을 단순하게 확보할 수 있습니다. / keywords 캐시를 버전에서 제외한 것은 키워드 추출이 질의 텍스트에만 의존한다는 점을 활용해, 비싼 LLM 호출의 적중률을 지키려는 선택으로 보입니다.

### [Ch.02] 증분 병합 시 description 요약 트리거와 source_id 상한(KEEP/FIFO)으로 장기 지식 관리
새 문서에서 같은 엔티티나 관계가 추출되면 description 조각과 source_id를 GRAPH_FIELD_SEP로 누적합니다. 조각 수 또는 토큰 수가 임계값을 넘으면 LLM 요약으로 압축합니다. source_id와 file_path는 개수 상한을 두며, 넘으면 KEEP(가장 오래된 것 유지) 또는 FIFO 정책으로 잊습니다. 엔티티나 관계를 삭제할 때는 청크 추적 행까지 단계적으로 정리해, 삭제된 세대의 출처가 재삽입 시 되살아나지 않게 합니다.

**동작 흐름:**
- 추출된 엔티티·관계를 기존 노드·엣지와 병합 → description을 GRAPH_FIELD_SEP로 연결
- 조각 수 >= DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE 또는 토큰 > DEFAULT_SUMMARY_MAX_TOKENS이면 LLM 요약 (입력 상한 DEFAULT_SUMMARY_CONTEXT_SIZE)
- source_id 수 > DEFAULT_MAX_SOURCE_IDS_PER_ENTITY/RELATION이면 DEFAULT_SOURCE_IDS_LIMIT_METHOD(KEEP)로 절단
- file_path는 DEFAULT_MAX_FILE_PATHS개까지만 저장하고 나머지는 'truncated' 플레이스홀더로 표시
- 관계 weight는 apply_relation_weight_floor로 고유 증거 source 수 이상이 되도록 보정
- 삭제 시 그래프 commit → 추적 행 삭제·commit → 벡터 flush 순서의 3단계 정리 (PR #3836)

**핵심 파라미터/상수:** `DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE = 8`, `DEFAULT_SUMMARY_MAX_TOKENS = 1200`, `DEFAULT_SUMMARY_LENGTH_RECOMMENDED = 600`, `DEFAULT_SUMMARY_CONTEXT_SIZE = 12000`, `DEFAULT_MAX_SOURCE_IDS_PER_ENTITY = 200`, `DEFAULT_MAX_SOURCE_IDS_PER_RELATION = 200`, `DEFAULT_SOURCE_IDS_LIMIT_METHOD = 'KEEP'`, `DEFAULT_MAX_FILE_PATHS = 75`, `GRAPH_FIELD_SEP = '<SEP>'`

**실제 구현 코드:**
- [constants.py (L39-L59)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L39-L59) — `DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE / GRAPH_FIELD_SEP`: 병합 시 LLM 요약 트리거 임계값과 필드 구분자
- [constants.py (L87-L107)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L87-L107) — `DEFAULT_MAX_SOURCE_IDS_PER_ENTITY / SOURCE_IDS_LIMIT_METHOD_KEEP`: source_id·file_path 상한과 KEEP/FIFO 망각 정책
- [utils_graph.py (L173-L239)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L173-L239) — `relation_evidence_source_ids / apply_relation_weight_floor`: 플레이스홀더를 제외한 고유 증거 수 계산과 weight 하한 보정

- 📌 **개발자 직접 근거:** constants.py 주석: KEEP은 가장 오래된 것을 유지하며 병합 작업이 적고 더 빠름 / constants.py 주석: file_path 필드는 표시용일 뿐 질의 성능에 영향을 주지 않음 / utils_graph.py docstring: 관계 weight는 증거 수에 선택적 수동 boost를 더한 값이며, 음수 weight는 항상 무효 / PR #3836: 이전 순서에서는 일시적 백엔드 실패가 추적 행 없는 살아있는 객체를 남겨, 다른 문서가 참조하는 엔티티를 삭제할 수 있었음
- 🧠 **AI 코드 추론:** 기본값을 FIFO가 아닌 KEEP으로 둔 것은 정보의 신선도보다 쓰기 증폭 감소를 우선한 트레이드오프입니다. / 요약 트리거를 조각 수와 토큰 수 두 축으로 둔 것은, 짧은 조각이 많이 쌓이는 경우와 긴 조각 몇 개만 있는 경우를 모두 잡기 위한 것으로 보입니다.

### [Ch.14] 무방향 엣지 정규화 unique index와 keyed lock으로 동시 그래프 쓰기 충돌 방지
MongoDB 백엔드는 엣지 양 끝점을 정렬해 (edge_lo, edge_hi) 두 필드로 저장합니다. 여기에 compound unique index를 걸어, 방향이 다른 동시 삽입 중 두 번째를 DB가 거부하게 합니다. 수동 엔티티 편집은 요청된 철자와 정규화된 철자를 모두 keyed lock으로 잡습니다. 그래서 문서 ingest 파이프라인과 같은 GraphDB 네임스페이스에서 상호 배제됩니다. self-loop나 빈 description 같은 검증은 lock 획득 전에 수행해, 거부된 요청은 아무것도 쓰지 않습니다.

**동작 흐름:**
- _canonical_edge_endpoints(src, tgt) → sorted 튜플로 (edge_lo, edge_hi) 산출
- upsert 중 경합 발생 시 _DUPLICATE_KEY_CODE(11000) 처리 → 읽기는 기존 양방향 $or 유지
- 수동 편집: _normalize_manual_entity_name → _manual_entity_lock_keys(requested, normalized)로 정렬된 키 집합 생성
- lock 전 검증 _reject_self_loop_relation / _require_non_empty_description → get_storage_keyed_lock 획득 후 수정
- _sanitize_graph_fields: edit 경로는 reject_unknown=True로 미지정 필드 거부, 숫자 필드는 coerce 후 재검증

**핵심 파라미터/상수:** `_DUPLICATE_KEY_CODE = 11000`, `_GET_EDGES_BATCH_CHUNK_SIZE = 500`, `_GRAPH_BATCH_QUERY_MAX_PAYLOAD_BYTES = 15 MiB`, `DEFAULT_MONGO_UPSERT_MAX_PAYLOAD_BYTES = 16MB, DEFAULT_MONGO_UPSERT_MAX_RECORDS_PER_BATCH = 128`

**실제 구현 코드:**
- [mongo_impl.py (L129-L131)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L129-L131) — `_DUPLICATE_KEY_CODE`: unique edge-endpoint index 경합 시 발생하는 중복 키 코드
- [mongo_impl.py (L170-L183)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L170-L183) — `_canonical_edge_endpoints`: 무방향 엣지를 정렬된 두 필드로 정규화
- [mongo_impl.py (L236-L281)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L236-L281) — `_chunk_by_budget`: 바이트 예산을 우선하고 레코드 수를 보조로 쓰는 bulk 배치 분할
- [utils_graph.py (L251-L276)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L251-L276) — `_reject_self_loop_relation`: keyed lock 전에 self-loop를 거부
- [utils_graph.py (L305-L319)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L305-L319) — `_manual_entity_lock_keys`: 요청·정규화 철자를 모두 포함한 정렬된 lock 키

- 📌 **개발자 직접 근거:** mongo_impl.py docstring: 정렬된 쌍이 (A,B)와 (B,A)를 같은 값으로 매핑하므로, compound unique index가 방향과 무관하게 두 경합 삽입 중 두 번째를 거부함 / utils_graph.py docstring: 두 철자를 모두 lock하는 이유는 doc-ingest 파이프라인이 같은 GraphDB 네임스페이스에서 정규화 이름을 lock하기 때문 / utils_graph.py docstring: 빈 description과 같은 계층, 즉 keyed lock 이전에 거부하므로 거부된 요청은 아무것도 쓰지 않음
- 🧠 **AI 코드 추론:** 충돌 해결을 DB 제약 계층으로 내린 것은, 다중 프로세스에서 애플리케이션 lock만으로는 막기 어려운 check-then-insert 경합을 근본적으로 차단하려는 설계입니다. / 검증을 lock 밖에서 수행해 lock 보유 시간을 최소화한 것은 처리량을 고려한 선택으로 보입니다.

### [Ch.14] 백엔드별 bounded executor, 취소 안전 lock, 컬렉션 리더 게이트로 동시성 제어
블로킹 Milvus SDK 호출은 기본 executor가 아닌 MILVUS_SUBMIT_LIMIT 크기의 전용 스레드풀에서 실행되며, 루프별 세마포어로 제출 수를 제한합니다. 쓰기처럼 호출자가 먼저 빠져나가면 안 되는 작업은 run_in_milvus_executor_uninterruptible로 완료까지 취소를 유예합니다. 컬렉션을 재구성할 때는 _CollectionGate가 새 리더 lease를 막고, 진행 중인 lease가 drain될 때까지 기다립니다. UnifiedLock은 executor 스레드에서 프로세스 lock을 얻다가 취소될 때 생기는 고아 lock을 shield와 콜백으로 즉시 반환합니다.

**동작 흐름:**
- run_in_milvus_executor → get_loop_semaphore('milvus', MILVUS_SUBMIT_LIMIT) → bounded_submit(get_milvus_executor())
- 쓰기·삭제 경로 → run_in_milvus_executor_uninterruptible → _bounded_submit_impl(wait_for_completion=True, on_committed)
- 읽기: _CollectionGate.acquire_read()에서 lease 증가 후 gate를 재확인, 닫혀 있으면 release 후 재시도
- 재구성: close() → wait_idle() → drop/rebuild → finally에서 reopen()
- UnifiedLock._acquire_mp_lock_in_executor: run_in_executor(lock.acquire)를 asyncio.shield로 감싸고, 취소 시 완료 콜백으로 lock 반환

**핵심 파라미터/상수:** `MILVUS_SUBMIT_LIMIT (스레드풀 max_workers 및 세마포어 크기)`, `DEFAULT_MAX_ASYNC = 4`, `DEFAULT_MAX_PARALLEL_INSERT = 3`, `_KEYED_LEASE_POLL_BASE = 0.02, _KEYED_LEASE_POLL_MAX = 0.5`

**실제 구현 코드:**
- [milvus_impl.py (L57-L128)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L57-L128) — `get_milvus_executor / run_in_milvus_executor`: 전용 bounded 스레드풀과 루프별 세마포어, 제출 불변식 주석
- [milvus_impl.py (L131-L172)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L131-L172) — `run_in_milvus_executor_uninterruptible`: 완료까지 취소를 유예하고 성공 시 on_committed 실행
- [milvus_impl.py (L200-L266)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L200-L266) — `_CollectionGate`: 리더 lease와 drop barrier
- [shared_storage.py (L255-L290)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/shared_storage.py#L255-L290) — `UnifiedLock._acquire_mp_lock_in_executor`: 취소 시 고아 lock 획득을 방지하는 shield 처리
- [constants.py (L112-L114)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L112-L114) — `DEFAULT_MAX_ASYNC / DEFAULT_MAX_PARALLEL_INSERT`: LLM 비동기 동시성과 병렬 삽입 기본 상한

- 📌 **개발자 직접 근거:** milvus_impl.py 주석: 기본 executor는 대기 큐가 무제한이고 UnifiedLock·로그인 해싱과 공유되므로, Milvus 호출을 거기 두면 lock 획득이 그 뒤에 줄을 서게 됨 / milvus_impl.py 주석: run_in_storage_io는 워커가 1개라 모든 검색을 하나의 flush 뒤로 직렬화하게 됨 / milvus_impl.py docstring: 쓰기 중 호출자가 lock을 놓으면, 아직 실행 중인 호출이 다른 writer가 쓴 행을 지울 수 있음 / shared_storage.py docstring: 취소된 executor 스레드가 결국 lock을 잡으면 해제할 소유자가 없어 모든 프로세스가 데드락에 빠짐
- 🧠 **AI 코드 추론:** 읽기와 쓰기에 서로 다른 취소 의미론을 둔 것은 '읽기는 빠른 응답, 쓰기는 정합성'이라는 비대칭 요구를 반영한 것입니다. / lease를 메서드 단위가 아닌 제출 단위로 잡은 것은, 임베딩 대기처럼 긴 구간이 재구성 경로를 막지 않게 하려는 의도로 보입니다.
