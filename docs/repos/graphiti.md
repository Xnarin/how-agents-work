---
repo_id: "graphiti"
title: "Zep Graphiti"
github: "getzep/graphiti"
commit_sha: "2019b9229f3a7a32ffe1d760da53235dc66ad4f4"
chapters: ["19", "02", "10"]
---

# Zep Graphiti 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [getzep/graphiti](https://github.com/getzep/graphiti)
- **분석 기준 커밋:** [`2019b9229f3a`](https://github.com/getzep/graphiti/tree/2019b9229f3a7a32ffe1d760da53235dc66ad4f4)

## 핵심 아키텍처 요약
Graphiti는 대화나 문서를 Episode(EpisodicNode) 단위로 받아 지식 그래프에 넣는 메모리 엔진입니다. 수집 흐름은 `extract_nodes` → `resolve_extracted_nodes`(엔티티 병합) → `extract_edges` → 엣지 중복 제거 및 모순 판정(`apply_temporal_invalidation`) → 벌크 저장 순서입니다. 각 사실(EntityEdge)은 두 시간축을 함께 가집니다. 하나는 사건 시점인 `valid_at`/`invalid_at`, 다른 하나는 기록 시점인 `created_at`/`expired_at`입니다. 옛 사실은 삭제하지 않고 종료 날짜만 찍어 무효화합니다. 동시 수집은 ChangeSet/ResolutionTrace 기반의 낙관적 커밋으로 처리합니다. 검색은 BM25, 코사인 유사도, BFS를 병렬로 실행한 뒤 RRF, MMR, node_distance, cross_encoder 같은 리랭커로 결과를 합칩니다. 그래프 저장소는 Neo4j, FalkorDB, Neptune, Relate 드라이버로 추상화되어 있습니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Graphiti` | 공개 API 진입점. 에피소드 추가와 삭제, 검색, saga 요약을 오케스트레이션 | [graphiti.py](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/graphiti.py) |
| `edge_operations` | 엣지(사실) 추출, MENTIONS 에피소드 엣지 생성, 중복 및 모순 판정 | [edge_operations.py](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/edge_operations.py) |
| `node_operations` | 엔티티 추출, 중복 엔티티 해소, 배치 요약 | [node_operations.py](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/node_operations.py) |
| `temporal_edge_utils` | LLM이 추출한 valid_at/invalid_at 파싱과 미래형 사실의 시간 경계 정규화 | [temporal_edge_utils.py](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py) |
| `ChangeSet / ResolutionTrace` | 동시 수집에서 저장 레코드에 대한 연산(EndEdge, AddEpisodesToEdge, PatchNode)과 분석 시점에 본 후보를 기록 | [change_set.py](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py) |
| `ingestion phases` | 유닛 리스, 커밋 턴, 리포트 카운터를 갖춘 동시 수집 파이프라인 | [phases.py](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/phases.py) |
| `bulk_utils` | 벌크 수집, 방향성 union-find 기반 UUID 병합, 엣지/노드 레코드 직렬화 | [bulk_utils.py](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/bulk_utils.py) |
| `search / search_config` | 범위별 하이브리드 검색(BM25, cosine, BFS)과 리랭커 조합 설정 및 실행 | [search.py](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/search/search.py) |
| `SearchOperations` | 드라이버별 fulltext, 벡터, BFS Cypher 쿼리 구현 | [search_ops.py](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/driver/operations/search_ops.py) |

## 추출된 핵심 메커니즘

### [Ch.19] 사건 시점과 기록 시점을 분리한 Bi-temporal 엣지와 미래형 사실 정규화
모든 EntityEdge는 사실이 참이었던 구간(`valid_at`/`invalid_at`)과 시스템이 기록하거나 폐기한 시점(`created_at`/`expired_at`)을 따로 저장합니다. LLM이 추출한 ISO 타임스탬프는 `apply_extracted_timestamps`로 UTC 변환을 거칩니다. 이어서 `normalize_future_temporal_bounds`가 'will', 'plans to' 같은 미래형 진술의 `valid_at`을 진술 시점(reference_time)으로 고정합니다. 'by Friday' 같은 마감 표현은 무효화 시점에서 제외합니다.

**동작 흐름:**
- LLM 엣지 추출 결과(EdgeTimestamps) → `apply_extracted_timestamps`가 문자열을 `datetime.fromisoformat` 후 `ensure_utc`로 변환
- `normalize_future_temporal_bounds` 호출 → `_FUTURE_ASSERTION_RE`가 매치되면 `valid_at`을 reference_time 이하로 클램프
- `invalid_at`이 미래이고 `_DEADLINE_RE`가 매치되며 `_ONGOING_STATE_END_RE`가 없으면 `invalid_at=None`
- `_entity_edge_record`가 created_at, expired_at, valid_at, invalid_at, reference_time을 명시 필드로 직렬화하여 attributes에 덮어쓰이지 않게 보호
- 조회 시 `get_entity_edge_return_query`가 네 시간 필드를 모두 반환

**핵심 파라미터/상수:** `_FUTURE_ASSERTION_RE (will, going to, plans to, scheduled to, ... , 'll)`, `_DEADLINE_RE (by, before, no later than, deadline, due by, due on)`, `_ONGOING_STATE_END_RE (until, through, expires, ends, no longer ...)`, `EntityEdge 필드: valid_at, invalid_at, created_at, expired_at, reference_time`

**실제 구현 코드:**
- [temporal_edge_utils.py (L14-L36)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L14-L36) — `_FUTURE_ASSERTION_RE/_DEADLINE_RE/_ONGOING_STATE_END_RE`: 미래형, 마감, 상태 종료 표현을 판별하는 정규식
- [temporal_edge_utils.py (L39-L71)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L39-L71) — `normalize_future_temporal_bounds`: 미래형 사실의 valid_at 클램프와 마감일 invalid_at 제거
- [temporal_edge_utils.py (L74-L96)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L74-L96) — `apply_extracted_timestamps`: LLM 타임스탬프를 UTC로 파싱한 뒤 정규화 적용
- [bulk_utils.py (L172-L200)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/bulk_utils.py#L172-L200) — `_entity_edge_record`: bi-temporal 필드를 명시적으로 저장하고, attributes의 오래된 문자열 값이 덮어쓰지 못하게 함
- [edge_db_queries.py (L173-L187)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/models/edges/edge_db_queries.py#L173-L187) — `get_entity_edge_return_query`: expired_at, valid_at, invalid_at, reference_time 반환

- 📌 **개발자 직접 근거:** temporal_edge_utils.py docstring(L47-51): 계획, 약속, 예정된 미래 사실의 valid_at은 미래 발생일이 아니라 진술의 reference time이며, 'will complete by Friday' 같은 soft deadline은 invalidation 시점이 아니라고 명시 / bulk_utils.py 주석(L192-195): attributes에 reference_time 등 typed 필드의 stale 문자열 버전이 있을 수 있어 명시 필드를 덮어쓰지 않도록 병합한다고 설명
- 🧠 **AI 코드 추론:** 사건 시간축과 기록 시간축을 분리했기 때문에, 사실을 삭제하지 않고 expired_at만 찍는 소프트 무효화가 가능함 / LLM이 자주 저지르는 '마감일을 종료일로 해석하는' 오류를 결정적 규칙으로 후처리한 실용적 하이브리드 설계로 보임

### [Ch.02] 후보 엣지 대비 중복과 모순 판정 후 EndEdge로 옛 사실 소프트 무효화
새로 추출된 엣지는 같은 노드 쌍의 기존 엣지(duplicate 후보)와 모순 가능 엣지(invalidation 후보)를 함께 LLM에 제시받습니다. 판정 결과 중복이면 `AddEpisodesToEdge`로 출처 에피소드만 추가합니다. 모순이면 `EndEdge`로 기존 엣지에 `invalid_at`/`expired_at`을 설정합니다. 동시 수집에서는 ResolutionTrace가 분석 시점에 본 후보와 연산을 기록하고, 커밋 시 ChangeSet으로 적용합니다.

**동작 흐름:**
- `gather_edge_candidates`/`same_pair_edges` → 중복 및 무효화 후보 수집
- `find_exact_duplicate_edge`로 정확 일치를 먼저 처리 → 나머지는 `decide_edge_against_candidates`(LLM resolve_edge)
- `ResolutionTrace.record_edge_candidates`가 seen_duplicate_candidates와 seen_invalidation_candidates를 기록
- `watch_stored_edges`가 변경 전 episodes, attributes, invalid_at, expired_at 스냅샷 보관
- `apply_temporal_invalidation` → `EndEdge(invalid_at, expired_at, only_if_open)` 연산 생성
- 커밋 시 `get_entity_edge_update_bulk_query`(MERGE를 MATCH로 바꾼 쿼리)로 기존 엣지만 갱신하고 리포트 'edge.ended', 'edge.deduplicated' 집계

**핵심 파라미터/상수:** `EndEdge.only_if_open: bool = False`, `ChangeSet.edges_ended_by_candidate`, `REPORT_KEYS: 'edge.deduplicated', 'edge.ended', 'repair.c6.edge_ended'`, `DEFAULT_EDGE_NAME = 'RELATES_TO'`

**실제 구현 코드:**
- [change_set.py (L30-L74)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L30-L74) — `AddEpisodesToEdge/EndEdge/SetEdgeAttributes/PatchNode`: 저장된 레코드에 대한 연산 타입 정의
- [change_set.py (L88-L142)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L88-L142) — `ChangeSet`: 유닛별 생성 레코드, 연산, 분석 시 본 무효화 후보 기록
- [change_set.py (L155-L217)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L155-L217) — `ResolutionTrace`: 후보 기록과 저장 엣지 상태 스냅샷
- [phases.py (L81-L87)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/phases.py#L81-L87) — `apply_temporal_invalidation import`: 동시 수집 단계에서 시간 무효화와 후보 판정 함수 사용
- [phases.py (L105-L127)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/phases.py#L105-L127) — `REPORT_KEYS`: 병합, 중복 제거, 종료 처리 카운터
- [edge_db_queries.py (L138-L148)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/models/edges/edge_db_queries.py#L138-L148) — `get_entity_edge_update_bulk_query`: 삭제된 엣지를 재생성하지 않는 MATCH 기반 갱신

- 📌 **개발자 직접 근거:** change_set.py 주석(L112-113): edges_ended_by_candidate는 분석이 본 모순의 시작을 end date로 갖는 생성 엣지이며, 에피소드가 직접 준 end date는 포함하지 않는다고 명시 / edge_db_queries.py docstring(L139-143): 동시 수집이 저장된 엣지를 갱신할 때 다른 writer가 삭제한 엣지가 다시 생성되지 않도록 MATCH 쿼리를 사용한다고 설명 / PR #1224: 'allow duplicate candidates to also be contradicted', 'continuous indexing'
- 🧠 **AI 코드 추론:** 판정(분석)과 적용(커밋)을 분리하고 본 후보 목록을 기록해 두는 방식은 낙관적 동시성 제어의 일종으로 보임. 커밋 시 스냅샷과 비교해 충돌을 탐지하려는 의도로 추정 / EndEdge의 only_if_open은 이미 종료된 사실의 종료 시점을 덮어쓰지 않기 위한 멱등성 장치로 보임

### [Ch.02] 다단계 엔티티 병합: 정확 일치 축약 → 임베딩 후보 → LLM 해소 → union-find 정규화
추출 직후 `_collapse_exact_duplicate_extracted_nodes`로 같은 에피소드 안의 정확 중복을 합칩니다. 이어서 이름 임베딩 유사도(`NODE_DEDUP_COSINE_MIN_SCORE = 0.6`)로 기존 노드 후보를 찾고, identity 속성, 유사도, LLM 순서로 해소합니다. 벌크 수집에서는 alias→canonical 매핑이 체인을 이룰 수 있습니다. 이를 경로 압축이 있는 방향성 union-find로 최종 canonical UUID까지 접습니다.

**동작 흐름:**
- `extract_nodes` → `_create_entity_nodes` → `_collapse_exact_duplicate_extracted_nodes`
- `node_similarity_search`로 후보 수집(최소 점수 0.6, 후보 상한 NODE_DEDUP_CANDIDATE_LIMIT)
- `build_candidate_indexes` → `_resolve_with_identity_properties` → `_resolve_with_similarity` → 남은 것은 LLM(NodeResolutions)
- `promote_resolved_node`로 라벨 승격, 동시 수집에서는 `ResolutionTrace.record_node_resolution`이 PatchNode 연산 생성
- 벌크: `_build_directed_uuid_map`이 (source, target) 쌍을 union-find로 압축해 모든 alias를 최종 canonical로 매핑 → `resolve_edge_pointers`로 엣지 끝점 재지정

**핵심 파라미터/상수:** `NODE_DEDUP_COSINE_MIN_SCORE = 0.6`, `MAX_NODES = 30 (단일 LLM 요약 호출당 노드 수)`, `NODE_DEDUP_CANDIDATE_LIMIT`

**실제 구현 코드:**
- [node_operations.py (L73-L75)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/node_operations.py#L73-L75) — `MAX_NODES/NODE_DEDUP_COSINE_MIN_SCORE`: 요약 배치 크기와 dedup 유사도 임계값
- [node_operations.py (L78-L165)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/node_operations.py#L78-L165) — `extract_nodes`: 엔티티 추출, 에피소드 귀속, 정확 중복 축약
- [bulk_utils.py (L62-L91)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/bulk_utils.py#L62-L91) — `_build_directed_uuid_map`: 경로 압축 방향성 union-find로 alias 체인 정규화
- [change_set.py (L175-L194)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L175-L194) — `record_node_candidates/record_node_resolution`: 후보와 라벨 스냅샷 기록, 병합 시 PatchNode 생성

- 📌 **개발자 직접 근거:** bulk_utils.py docstring(L63-67): alias가 사전순으로 더 작은 경우에도 모든 source UUID가 최종 canonical target으로 해소되도록 반복적 경로 압축 union-find를 쓴다고 명시 / PR #1129 코멘트: 청크 수준 병합은 명백한 중복만 막고, 전체 의미적 dedup은 resolve_extracted_nodes의 LLM이 담당
- 🧠 **AI 코드 추론:** 비용 순으로 계층화된 해소 파이프라인(exact → identity → similarity → LLM)은 정확도와 비용 사이의 트레이드오프를 반영한 설계로 보임 / seen_node_labels를 첫 읽기 시점에 고정하는 것은 메모리 내 라벨 승격이 동시성 충돌 검출을 오염시키지 않게 하려는 의도로 추정

### [Ch.10] 범위별 BM25·벡터·그래프 BFS 병렬 검색과 플러그형 리랭커 조합
검색은 edges, nodes, episodes, communities 네 범위를 `semaphore_gather`로 병렬 실행합니다. 각 범위는 bm25, cosine_similarity, breadth_first_search 중 지원되는 방법만 허용하며, 이는 `_SCOPE_SEARCH_SUPPORT`로 검증됩니다. 결과는 rrf, mmr, node_distance, episode_mentions, cross_encoder 리랭커로 재정렬합니다. BFS는 중심 노드에서 RELATES_TO와 MENTIONS 관계를 따라 이웃을 확장해 그래프 맥락을 보강합니다.

**동작 흐름:**
- `search()` → `require_group_ids`로 그룹 격리 강제, 빈 쿼리는 즉시 빈 결과 반환
- cosine 또는 mmr이 필요한 경우에만 `embedder.create`로 쿼리 임베딩 생성(그 외에는 0 벡터)
- `edge_search`/`node_search`/episode/community 검색을 병렬 실행
- `node_bfs_search`: `MATCH (origin)-[:RELATES_TO|MENTIONS*1..bfs_max_depth]->(n:Entity)`로 그래프 확장
- Reranker(rrf/mmr/node_distance/episode_mentions/cross_encoder)로 융합하고, `reranker_min_score`로 하한 필터

**핵심 파라미터/상수:** `DEFAULT_SEARCH_LIMIT = 10`, `sim_min_score = DEFAULT_MIN_SCORE, mmr_lambda = DEFAULT_MMR_LAMBDA, bfs_max_depth = MAX_SEARCH_DEPTH`, `reranker_min_score = 0`, `episodes 범위는 bm25만, 리랭커는 rrf/cross_encoder만 허용`

**실제 구현 코드:**
- [search.py (L94-L203)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/search/search.py#L94-L203) — `search`: 그룹 검증, 조건부 임베딩, 범위별 병렬 검색
- [search_config.py (L42-L91)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/search/search_config.py#L42-L91) — `SearchMethod/Reranker/_SCOPE_SEARCH_SUPPORT`: 검색 방법, 리랭커 종류, 범위별 허용 조합
- [search_config.py (L139-L171)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/search/search_config.py#L139-L171) — `EdgeSearchConfig/SearchConfig`: sim_min_score, mmr_lambda, bfs_max_depth, limit 설정
- [search_ops.py (L252-L310)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/driver/operations/search_ops.py#L252-L310) — `node_bfs_search`: RELATES_TO|MENTIONS 가변 길이 경로로 그래프 이웃 확장

- 📌 **개발자 직접 근거:** search.py docstring(L106-111): 각 group ID는 비어 있으면 안 되며, 1.0 이전에 빈 group ID로 저장된 레코드는 이름 있는 그룹으로 옮겨야 검색된다고 명시
- 🧠 **AI 코드 추론:** 임베딩이 필요할 때만 생성하는 조건 분기는 BM25나 BFS 전용 질의의 지연과 비용을 줄이려는 최적화로 보임 / MENTIONS를 BFS 경로에 포함해, 같은 에피소드에서 함께 언급된 엔티티로 맥락을 확장하는 그래프 RAG 효과를 노린 것으로 추정

### [Ch.02] 에피소드 출처(provenance) 기반 망각: 근거가 모두 사라질 때만 사실 삭제
각 엔티티는 MENTIONS 에피소드 엣지로, 각 사실은 `edge.episodes` 목록으로 출처 에피소드를 추적합니다. 에피소드를 삭제하면 해당 UUID만 `edge.episodes`에서 빼고, 목록이 비었을 때만 엣지를 지웁니다. 남은 엔티티의 요약은 남은 에피소드로 `SUMMARY_REBUILD_BATCH_SIZE = 10` 단위 점진 재구축합니다.

**동작 흐름:**
- 수집 시 `build_episodic_edges`가 node_episode_index_map을 이용해 엔티티를 귀속 에피소드에만 연결
- 중복 사실 재진술 시 `AddEpisodesToEdge`로 edge.episodes에 에피소드 추가
- `remove_episode` → 각 지지 엣지에서 에피소드 UUID 제거 → 다른 에피소드가 남으면 저장, 비면 삭제
- 남은 엔티티별로 남은 에피소드를 오래된 순으로 10개씩 배치해 `extract_entity_summaries_from_episodes`로 요약 재구축
- group_id가 주어지면 다른 그룹의 UUID는 NodeNotFoundError 또는 EdgeNotFoundError로 거부(PR #2178)

**핵심 파라미터/상수:** `SUMMARY_REBUILD_BATCH_SIZE = 10`, `MAX_SAGA_EPISODES_FOR_SUMMARY = 20`, `SAGA_SUMMARY_MAX_EPISODE_CHARS = 100_000`, `SAGA_SUMMARY_MAX_PROMPT_BYTES = 128 * 1024`

**실제 구현 코드:**
- [edge_operations.py (L74-L118)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/edge_operations.py#L74-L118) — `build_episodic_edges`: 엔티티를 귀속된 에피소드에만 연결하는 MENTIONS 엣지 생성
- [change_set.py (L30-L35)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L30-L35) — `AddEpisodesToEdge`: 저장된 사실에 출처 에피소드 추가
- [graphiti.py (L143-L151)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/graphiti.py#L143-L151) — `SUMMARY_REBUILD_BATCH_SIZE 등`: 요약 재구축 배치 크기와 saga 요약 프롬프트 한도
- [edge_db_queries.py (L19-L39)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/models/edges/edge_db_queries.py#L19-L39) — `EPISODIC_EDGE_SAVE/_BULK`: Episodic→Entity MENTIONS 관계 저장

- 📌 **개발자 직접 근거:** PR #2025: 'deletes the edge only when edge.episodes is empty', 100개 에피소드는 10번의 순차 모델 호출이 필요하다고 명시 / graphiti.py 주석(L143-146): 에피소드 텍스트를 100k자 이하로 묶고, 전체 프롬프트가 128 KiB 이하가 될 때까지 축소하며, 8192 출력 토큰을 요청한다고 설명
- 🧠 **AI 코드 추론:** 망각을 시간 기반 TTL이 아닌 출처 참조 카운팅으로 설계해, 근거 없는 기억만 제거하는 추적 가능한 삭제를 구현함 / 요약을 점진적 배치로 재구축하는 것은 프롬프트 크기 상한과 정보 보존 사이의 트레이드오프로 보임
