---
chapter: "14"
chapter_title: "Concurrency"
problem_id: "14-02"
title: "병렬 에이전트·노드가 같은 상태나 파일을 수정할 때 충돌을 어떻게 처리하는가"
repos: [langgraph, lightrag, crewai, codex]
tags: [lost-update, reducer, keyed-lock, unique-constraint, single-writer, state-isolation]
---

# Chapter 14. Concurrency — 문제 02. 병렬 에이전트·노드가 같은 상태나 파일을 수정할 때 충돌을 어떻게 처리하는가

> **핵심 질문:** 병렬 도구 실행과 상태 충돌을 어떻게 처리하는가?

## 1. 발생 상황 (Problem Statement)

에이전트 시스템이 "병렬화"되는 순간, 여러 작성자(writer)가 같은 대상을 동시에 고칩니다. 실제로 충돌이 생기는 지점은 네 가지입니다.

1. **그래프/워크플로 상태 키**
   - fan-out된 노드 3개가 같은 슈퍼스텝에서 `state["findings"]`에 각자 결과를 씁니다.
   - 병합 규칙이 없으면 한 노드의 결과만 남습니다. 이것이 전형적인 **Lost Update**입니다.
   - 어떤 결과가 살아남는지가 실행 타이밍에 따라 달라지면 문제가 더 커집니다. 체크포인트에서 재실행할 때 다른 답이 나오고, 재현 불가능한 버그가 됩니다.

2. **외부 저장소 (지식 그래프, 벡터 DB)**
   - 워커 A는 `(Alice → Bob)` 엣지를, 워커 B는 같은 관계를 `(Bob → Alice)`로 동시에 upsert합니다.
   - 둘 다 "없음"을 확인한 뒤 삽입하는 **check-then-insert 경합**입니다. 결과적으로 중복 엣지가 생깁니다.
   - 이 상태로 검색하면 같은 관계가 두 번 컨텍스트에 들어가 토큰을 낭비하고, 서로 다른 description이 공존해 답변이 모순됩니다.

3. **공유 메모리**
   - 여러 에이전트가 하나의 Memory 인스턴스에 "읽고 → 유사 항목 비교 → 병합해 쓰기"를 동시에 수행합니다.
   - 두 consolidation이 같은 기존 기억을 각자 병합해 덮어쓰면 한쪽 병합이 사라집니다.

4. **세션 런타임 상태와 워크스페이스 파일**
   - 도구 호출, MCP 서버 재연결, 네트워크 프록시 재구성, 설정 영속화가 비동기로 겹칩니다.
   - 반쯤 갱신된 설정을 다른 태스크가 읽거나, 병렬 도구 두 개가 같은 파일에 패치를 적용합니다.

**방치하면 생기는 장애:**
- 결과 누락으로 인한 **정확도 저하**
- 중복 데이터로 인한 **토큰 비용 증가**
- 락을 잘못 도입했을 때의 **데드락**. 특히 취소된 스레드가 락을 쥐고 사라지는 고아 락(orphaned lock)이 대표적입니다.
- 재실행 비결정성으로 인한 **디버깅 불능**

이 장에서는 네 오픈소스가 각각 다른 계층에서 이 문제를 어떻게 끊어내는지 비교합니다.

| 레포 | 해결 계층 | 핵심 수단 |
|---|---|---|
| LangGraph | 상태 병합 | 병합 규칙(Reducer) 선언 |
| LightRAG | 저장소 | DB 제약 + keyed lock |
| CrewAI | 쓰기 경로 | 단일 작성자 직렬화 + 상태 격리 |
| Codex CLI | 런타임 | 단일 활성 턴 + 목적별 Semaphore |

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. LangGraph — "충돌을 막지 말고, 병합 규칙을 타입에 선언하라" (Reducer + 결정론적 write 정렬)

- **동작 흐름:**
  `class State(TypedDict): messages: Annotated[list, add_messages]로 reducer 선언 → StateGraph._add_schema()가 Annotated를 파싱해 BinaryOperatorAggregate 채널 생성 → 병렬 노드들이 같은 슈퍼스텝에서 각자 write → apply_writes()가 writes_sort_key 순서로 BinaryOperatorAggregate.update() 호출 → reducer_fn으로 순차 집계 → 체크포인트 저장`

- **핵심 구현 디테일:**
  - **두 종류의 채널.**
    - reducer가 지정된 필드 → `BinaryOperatorAggregate` 채널. 같은 스텝의 여러 write를 `reducer_fn(누적값, 새값)`으로 접어 넣습니다.
    - reducer가 없는 필드 → `LastValue` 채널. 입력 분석에 따르면 "마지막 쓰기 승리" 의미론입니다.
  - **락이 아예 없습니다.** 노드는 공유 상태를 직접 변경하지 않습니다. 실행이 끝난 뒤 "쓰기 목록(writes)"만 제출합니다. 슈퍼스텝 경계에서 엔진이 한 번에 적용하므로, 동시 변경이라는 상황 자체가 생기지 않습니다. 이것은 Pregel 모델의 BSP(Bulk Synchronous Parallel) 구조입니다.
  - **결정론적 순서.** `writes_sort_key(task_path, task_id, idx)` 튜플로 병렬 태스크의 write를 정렬합니다. 그래서 `operator.add`처럼 순서에 민감한 reducer도 실시간 실행과 체크포인트 재생(replay)에서 같은 값을 만듭니다.
  - **함수형 API.** `@task`는 `_TaskFunction.__call__`에서 Future를 반환합니다. `retry_policy`, `cache_policy`, `timeout`은 `_call_with_options`에 위임됩니다. 그래서 `futures = [my_task(x) for x in items]` → `[f.result() for f in futures]` 패턴으로 병렬성을 표현하면서도 체크포인팅과 통합됩니다.

- **실제 구현 코드:**
  - [state.py (L135-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/graph/state.py#L135-L204)
  - [checkpoint/base/__init__.py (L193-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L193-L204)
  - [func/__init__.py (L86-L94)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/func/__init__.py#L86-L94)

- **장점:**
  - 병합 전략이 타입 선언에 드러납니다. 코드 리뷰만으로 "이 필드는 병렬 쓰기에 안전한가"를 판단할 수 있습니다.
  - 락이 없으므로 데드락도 없습니다.
  - 정렬 키 덕분에 타임트래블과 재실행 결과를 재현할 수 있습니다.

- **단점:**
  - 보호 범위가 **그래프 내부 상태 채널에 한정**됩니다. 노드가 직접 쓰는 파일, 외부 DB, API 부작용은 reducer가 보호하지 못합니다.
  - reducer는 opt-in입니다. 깜빡 잊은 필드에서는 데이터가 조용히 사라질 수 있습니다.
  - `task_id` 기반 정렬은 결정론적이지만 사람이 직관적으로 예측하기는 어렵습니다.

- **적용하기 좋은 상황:**
  - 메시지 누적, 병렬 검색 결과 합산, 투표 집계처럼 결합/교환 법칙이 성립하거나 순서가 결정론적이면 충분한 집계 연산.
  - 상태가 엔진 메모리와 체크포인트 안에 갇혀 있는 워크플로.

- **⚠️ 검증 포인트:**
  - 입력 분석은 `LastValue`를 "마지막 쓰기 승리"로 기술합니다.
  - 그러나 이번 수집 데이터에는 `LastValue.update` 본문이 포함되어 있지 않습니다.
  - 같은 스텝에서 여러 write가 들어올 때 조용히 덮어쓰는지, 예외를 던지는지는 해당 커밋의 채널 구현을 직접 확인한 뒤 의존하십시오. 이 차이에 따라 "조용한 데이터 손실"과 "즉시 실패"가 갈립니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `writes_sort_key` docstring에 이렇게 적혀 있습니다. *"Live execution applies a super-step's tasks in this order, so a saver that replays stored writes... must sort them by it too, or an order-sensitive reducer rebuilds a different value"*.
    - 즉 순서 민감 reducer의 재현성이 명시적 설계 목표입니다.
    - func/__init__.py의 예시 코드는 `futures = [add_one_task(n) for n in numbers]; results = [f.result() for f in futures]` 패턴을 공식 사용법으로 제시합니다.
    - 이 설계를 결정한 Issue/PR은 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - `LastValue`를 기본으로 두고 reducer를 opt-in으로 만든 것은 단일 노드 쓰기라는 흔한 케이스의 사용성을 우선한 선택입니다. 대신 "병렬 쓰기 필드를 식별하는 책임"을 사용자에게 넘깁니다.
    - `task_id`가 경로 기반 해시라면, 같은 경로의 태스크가 반복 실행될 때 정렬 키 충돌 가능성을 검토해야 합니다.

---

### 해결 방식 B. LightRAG — "충돌 판정을 DB 제약으로 내리고, 앱 레벨은 정규화 키 단위 keyed lock으로 묶어라"

LightRAG에는 두 메커니즘이 있습니다. (B-1) 그래프 쓰기 충돌 방지, (B-2) 다중 워커 환경의 동시성 기반 구조입니다.

#### B-1. 무방향 엣지 정규화 + unique index + keyed lock

- **동작 흐름:**
  `_canonical_edge_endpoints(src, tgt) → sorted 튜플로 (edge_lo, edge_hi) 산출 → (edge_lo, edge_hi) compound unique index에 upsert → 경합 시 두 번째 삽입이 _DUPLICATE_KEY_CODE(11000)로 거부되어 처리 → 읽기는 기존 양방향 $or 질의 유지`

  수동 엔티티 편집 경로는 다음과 같습니다.
  `_normalize_manual_entity_name → _manual_entity_lock_keys(requested, normalized)로 정렬된 키 집합 생성 → _reject_self_loop_relation / _require_non_empty_description 검증(락 이전) → get_storage_keyed_lock 획득 → _sanitize_graph_fields(reject_unknown=True)로 수정`

- **핵심 구현 디테일:**
  - **방향 정규화.**
    - `(A,B)`와 `(B,A)`를 정렬해 같은 `(edge_lo, edge_hi)`로 매핑합니다.
    - `"A|B"` 같은 구분자 결합 문자열 ID 대신 **두 필드**로 저장합니다. 엔티티 이름에 구분자가 들어 있을 때 생기는 ID 충돌과 입력 sanitize 문제를 피하기 위해서입니다.
  - **DB가 최종 심판입니다.**
    - 두 워커가 동시에 "없음"을 확인하고 삽입해도 unique index가 두 번째를 거부합니다.
    - MongoDB 중복 키 오류 코드 `_DUPLICATE_KEY_CODE = 11000`을 경합 신호로 처리합니다.
  - **keyed lock의 키 선택.**
    - 수동 편집은 요청된 철자와 정규화된 철자를 **둘 다** 락합니다.
    - 문서 ingest 파이프라인이 같은 GraphDB 네임스페이스에서 정규화 이름으로 락을 잡기 때문입니다. 한쪽만 잡으면 두 경로가 서로 다른 키를 잡은 채 같은 노드를 수정할 수 있습니다.
    - 키 집합은 **정렬**해서 획득하므로, 다중 키 락의 획득 순서 역전에 의한 데드락 가능성이 줄어듭니다.
  - **검증은 락 밖에서.**
    - self-loop와 빈 description은 락을 잡기 전에 거부합니다. 거부된 요청은 아무것도 쓰지 않고, 락 보유 시간도 늘리지 않습니다.
    - edit 경로의 `_sanitize_graph_fields`는 `reject_unknown=True`로 미지정 필드를 거부하고, 숫자 필드는 coerce한 뒤 재검증합니다.
  - **대량 쓰기의 경계.**
    - `_chunk_by_budget`은 바이트 예산을 1순위, 레코드 수를 2순위 기준으로 bulk 배치를 나눕니다.
    - 관련 상수: `DEFAULT_MONGO_UPSERT_MAX_PAYLOAD_BYTES = 16MB`, `DEFAULT_MONGO_UPSERT_MAX_RECORDS_PER_BATCH = 128`, `_GRAPH_BATCH_QUERY_MAX_PAYLOAD_BYTES = 15 MiB`, `_GET_EDGES_BATCH_CHUNK_SIZE = 500`.
  - **내용 수준의 병합.**
    - 아키텍처 요약에 따르면, 같은 엔티티·관계의 description 조각과 source_id는 `GRAPH_FIELD_SEP`로 이어 붙여 병합합니다.
    - 조각 수나 토큰이 임계값을 넘으면 LLM 요약을 트리거합니다.
    - 즉 "누가 이겼나"가 아니라 "둘 다 합친다"는 reducer 성격의 병합을 데이터 계층에서 수행합니다.

- **실제 구현 코드:**
  - [mongo_impl.py (L129-L131)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L129-L131)
  - [mongo_impl.py (L170-L183)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L170-L183)
  - [mongo_impl.py (L236-L281)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L236-L281)
  - [utils_graph.py (L251-L276)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L251-L276)
  - [utils_graph.py (L305-L319)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L305-L319)

#### B-2. bounded executor · 취소 안전 lock · 컬렉션 리더 게이트

- **동작 흐름:**
  - **읽기:** `run_in_milvus_executor → get_loop_semaphore('milvus', MILVUS_SUBMIT_LIMIT) → bounded_submit(get_milvus_executor())`
  - **쓰기·삭제:** `run_in_milvus_executor_uninterruptible → _bounded_submit_impl(wait_for_completion=True, on_committed)`
  - **컬렉션 재구성:** `_CollectionGate.close() → wait_idle() → drop/rebuild → finally에서 reopen()`
  - **읽기 lease:** `_CollectionGate.acquire_read()`에서 lease를 증가시킨 뒤 gate를 재확인 → 닫혀 있으면 release 후 재시도

- **핵심 구현 디테일:**
  - **전용 스레드풀.**
    - 블로킹 Milvus SDK 호출은 asyncio 기본 executor가 아니라 `MILVUS_SUBMIT_LIMIT` 크기의 전용 스레드풀에서 실행합니다.
    - 루프별 세마포어로 제출 수도 제한합니다.
  - **비대칭 취소 의미론.**
    - 읽기는 취소되면 즉시 빠집니다.
    - 쓰기는 완료될 때까지 취소를 유예하고, 성공하면 `on_committed`를 실행합니다.
    - 이유: 호출자가 쓰기 도중 취소되어 락을 먼저 놓으면, 아직 실행 중인 호출이 **다른 writer가 이미 쓴 행을 지울 수 있기** 때문입니다.
  - **고아 락 방지.**
    - `UnifiedLock._acquire_mp_lock_in_executor`는 `run_in_executor(lock.acquire)`를 `asyncio.shield`로 감쌉니다.
    - 대기 중에 취소되면, 완료 콜백이 나중에 잡힌 락을 즉시 반환합니다.
    - 이 처리가 없으면 "취소된 executor 스레드가 결국 락을 잡고, 해제할 소유자가 없어 전체 프로세스가 데드락"에 빠집니다.
  - **관련 상수:** `DEFAULT_MAX_ASYNC = 4`, `DEFAULT_MAX_PARALLEL_INSERT = 3`, `_KEYED_LEASE_POLL_BASE = 0.02`, `_KEYED_LEASE_POLL_MAX = 0.5`. 마지막 두 값은 keyed lease의 지수형 폴링 범위로 보입니다.

- **실제 구현 코드:**
  - [milvus_impl.py (L57-L128)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L57-L128)
  - [milvus_impl.py (L131-L172)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L131-L172)
  - [milvus_impl.py (L200-L266)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L200-L266)
  - [shared_storage.py (L255-L290)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/shared_storage.py#L255-L290)
  - [constants.py (L112-L114)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L112-L114)

- **장점:**
  - 애플리케이션 락이 프로세스 경계를 넘지 못하는 다중 워커(gunicorn) 환경에서도 DB 제약이 최종 정합성을 보장합니다.
  - 키 단위 락이라 서로 다른 엔티티는 병렬로 처리됩니다.
  - 취소, 재구성, 스레드풀 포화 같은 운영 엣지 케이스까지 다룹니다.

- **단점:**
  - 기존 데이터는 엣지 마이그레이션이 필요합니다(`_EDGE_MIGRATION_PROGRESS_INTERVAL`).
  - 백엔드마다 정규화를 따로 구현해야 합니다.
  - 세마포어는 루프 단위, executor는 프로세스 단위입니다. 다중 이벤트 루프에서는 제출 큐가 N배로 늘 수 있습니다.
  - 중첩 제출 금지, 재진입 금지 같은 불변식이 많아 유지보수 난도가 높습니다.

- **적용하기 좋은 상황:**
  - 여러 워커가 동시에 문서를 ingest하면서 같은 엔티티와 관계를 갱신하는 환경.
  - 동기 SDK 기반 벡터 DB를 다중 워커 서버에서 쓰는 배포.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - mongo_impl.py docstring: 정렬된 쌍이 `(A,B)`와 `(B,A)`를 같은 값으로 매핑하므로, compound unique index가 방향과 무관하게 경합 삽입 중 두 번째를 거부합니다.
    - utils_graph.py docstring: 두 철자를 모두 락하는 이유는 doc-ingest 파이프라인이 같은 GraphDB 네임스페이스에서 정규화 이름을 락하기 때문입니다.
    - utils_graph.py docstring: 빈 description 검증과 같은 계층, 즉 keyed lock 이전에 거부하므로 거부된 요청은 아무것도 쓰지 않습니다.
    - milvus_impl.py 주석: 기본 executor는 대기 큐가 무제한이고 UnifiedLock·로그인 해싱과 공유되므로, Milvus 호출을 거기 두면 락 획득이 그 뒤에 줄을 서게 됩니다. 또 `run_in_storage_io`는 워커가 1개라 모든 검색을 하나의 flush 뒤로 직렬화합니다.
    - milvus_impl.py docstring: 쓰기 중 호출자가 락을 놓으면, 아직 실행 중인 호출이 다른 writer가 쓴 행을 지울 수 있습니다.
    - shared_storage.py docstring: 취소된 executor 스레드가 결국 락을 잡으면 해제할 소유자가 없어 모든 프로세스가 데드락에 빠집니다.
    - PR #3103(아래 3장)에서 리뷰어가 쓰기 시점 엣지 정규화를 요구했습니다.
  - 🧠 **AI 코드 추론:**
    - 충돌 판정을 DB 제약으로 내린 것은, 다중 프로세스에서 앱 락만으로는 막기 어려운 check-then-insert 경합을 근본적으로 차단하려는 설계입니다.
    - 앱 레벨 keyed lock은 "정확성의 마지막 보루"가 아니라 "불필요한 충돌을 줄이는 최적화"이자 "읽고-수정-쓰기 구간 보호" 역할로 보입니다.
    - 검증을 락 밖으로 뺀 것은 락 보유 시간을 최소화해 처리량을 지키려는 선택입니다.
    - 읽기와 쓰기에 다른 취소 의미론을 준 것은 "읽기는 응답성, 쓰기는 정합성"이라는 비대칭 요구를 반영합니다.

---

### 해결 방식 C. CrewAI — "쓰기는 단일 작성자 큐로 직렬화하고, 상태는 deepcopy로 격리하라"

- **동작 흐름:**
  `remember() → _submit_save: _reset_lock(RLock) 획득 → contextvars.copy_context() → _save_pool.submit(ctx.run, fn) → future를 _pending_saves에 등록(_pending_lock 보호) → (풀 종료 시 RuntimeError → 동기 실행 폴백) → 필요 시 drain_writes()로 대기`

- **핵심 구현 디테일:**
  - **단일 작성자.**
    - `_save_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='memory-save')`입니다.
    - 저장 작업은 몇 개의 에이전트가 동시에 호출하든 한 줄로 처리됩니다.
    - 아키텍처 요약에 따르면 저장에는 LLM 기반 scope 추론과 consolidation(중복 병합)이 포함됩니다. 따라서 "읽고-비교-쓰기"의 원자성이 세밀한 락 없이 직렬 실행만으로 확보됩니다.
  - **reset과 save의 경합 차단.** `_reset_lock = threading.RLock`으로 막습니다. 대기 중인 future 목록은 `_pending_lock = threading.Lock`으로 보호합니다.
  - **늦은 저장 보장.** 풀이 이미 shutdown된 상태(RuntimeError)에서 들어온 저장은 동기 실행으로 폴백해 성공시킵니다.
  - **복사 안전성.** `Memory.__deepcopy__`는 pickle할 수 없는 private 속성(`ThreadPoolExecutor`, `Lock`)을 복사하지 않고 기본값으로 재생성합니다. 복제된 Memory가 원본의 스레드풀과 락을 공유하는 사고를 막습니다.
  - **Flow 상태 격리.**
    - `_build_definition_state_model`은 선언된 상태 기본값을 `copy.deepcopy(state_definition.default)`로 복사합니다.
    - 같은 선언으로 만든 Flow 인스턴스들이 내부 list/dict를 공유하는 문제(Python의 mutable default 함정과 같은 계열)를 차단합니다.
    - 입력 분석에 따르면 deepcopy가 실패하면 얕은 dict 복사로 폴백합니다.
  - **병렬 후보 계산.** `TodoList.can_parallelize`는 `len(get_ready_todos()) > 1`, 즉 의존성이 충족된 pending 단계가 2개 이상일 때만 참입니다. 충돌 해결이 아니라 **충돌이 날 수 있는 병렬화 자체를 의존성 그래프로 제한**하는 예방책입니다.
  - 추가로 `agent/core.py`에 `_conversation_flow_lock = Lock()`이 존재합니다(입력에 라인 정보 없음).

- **실제 구현 코드:**
  - [unified_memory.py (L170-L209)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L170-L209)
  - [unified_memory.py (L302-L320)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L302-L320)
  - [flow/runtime/__init__.py (L192-L201)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/flow/runtime/__init__.py#L192-L201)
  - [planning_types.py (L147-L159)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L147-L159)

- **장점:**
  - 구현이 가장 단순합니다. 락 순서 규약도, 데드락 분석도 필요 없습니다.
  - 저장이 백그라운드에서 진행되므로 에이전트 루프가 블로킹되지 않습니다.

- **단점:**
  - 처리량 상한이 단일 워커 속도입니다. 저장마다 LLM 호출이 끼면 큐가 쉽게 적체됩니다.
  - **read-your-writes가 깨집니다.** 비동기 저장 직후 회상하면 아직 반영되지 않은 기억을 놓칠 수 있습니다. 정합성이 필요한 지점에서는 `drain_writes()`를 명시적으로 호출해야 합니다.
  - 프로세스 경계를 넘지 못합니다. 같은 저장소를 여러 프로세스가 쓰면 직렬화가 무력화됩니다.

- **적용하기 좋은 상황:** 단일 프로세스 안에서 여러 에이전트·스레드가 하나의 Memory 인스턴스를 공유하고, 쓰기 빈도가 처리 용량보다 충분히 낮은 크루.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - unified_memory.py L303-L307 주석: *"The future is tracked so that drain_writes() can wait for it. If the pool has been shut down ... the save runs synchronously as a fallback so late saves still succeed"*.
    - unified_memory.py L180 주석: *"Deepcopy that handles unpickleable private attrs (ThreadPoolExecutor, Lock)"*.
    - flow/runtime/__init__.py L196-L197 주석: *"Isolate nested values. A shallow dict() copy leaves inner containers shared across flows built from the same declaration"*.
    - PR #4420(아래 3장)에서 락 보호 상태 프록시의 타입 호환성 문제를 수정했습니다.
  - 🧠 **AI 코드 추론:**
    - "쓰기는 직렬, 읽기는 병렬"이라는 단순 모델로 consolidation의 원자성을 세밀한 락 없이 보장하려는 의도입니다.
    - `contextvars.copy_context()`는 이벤트 버스와 트레이싱의 부모 스코프를 백그라운드 저장 이벤트까지 이어주기 위한 것으로 추정됩니다.
    - `can_parallelize`의 `> 1` 조건은 병렬 실행을 "의존성이 없는 단계"로 제한합니다. 같은 산출물을 건드리는 단계끼리의 충돌을 계획 단계에서 줄이려는 것으로 보입니다. 다만 "의존성이 없다 = 같은 자원을 안 건드린다"는 보장은 없습니다.

---

### 해결 방식 D. OpenAI Codex CLI — "세션당 단일 활성 턴으로 큰 경합을 없애고, 남은 공유 자원은 목적별 Semaphore로 쪼개 직렬화하라"

- **동작 흐름:**
  `active_turn: Mutex<Option<ActiveTurn>>로 세션당 단일 활성 턴 보장 → 모델 출력의 도구 호출을 ToolCallRuntime(parallel)로 병렬 실행 → SharedTurnDiffTracker에 파일 변경 누적 → (추정) FuturesOrdered로 결과를 호출 순서대로 회수`

  이와 병렬로, 공유 자원마다 전용 Semaphore가 작동합니다.
  - `initial_context_publication`: 기준 컨텍스트 설치 전까지 prefix 발행 직렬화
  - `thread_settings_persistence`: 설정 영속화 직렬화
  - `managed_network_proxy_refresh_lock`: proxy 재빌드·적용 사이클 직렬화
  - `mcp_refresh`: invalidation 소유 및 refresh 직렬화

- **핵심 구현 디테일:**
  - **단일 활성 턴.**
    - 세션 안에서는 동시에 하나의 태스크만 실행되고, 사용자 입력으로 중단될 수 있습니다.
    - 대화 히스토리라는 가장 큰 공유 상태에 대해 "동시 작성자"를 원천 제거합니다.
    - 턴 수준의 병렬성은 서브에이전트 스레드(별도 세션)로 얻습니다.
  - **목적별 락 분할.**
    - 하나의 거대 Mutex 대신 `initial_context_publication: Semaphore`, `thread_settings_persistence: Arc<Semaphore>`, `managed_network_proxy_refresh_lock: Semaphore`를 따로 둡니다.
    - 그래서 설정 파일 쓰기(I/O 대기)가 proxy 재구성이나 도구 실행을 막지 않습니다.
  - **멱등 재구성.** proxy 갱신은 증분 패치가 아니라 "락을 잡은 채 **현재 SessionState로부터 매번 재빌드**"합니다. 두 갱신이 겹쳐도 마지막 사이클이 최신 상태 전체를 반영하므로, 패치 간 순서 경합이 생기지 않습니다.
  - **캡처된 호출은 막지 않음.** `mcp_refresh`는 refresh를 직렬화하되, 이미 캡처되어 실행 중인 호출은 차단하지 않습니다.
  - **수명 분리.** `McpToolApprovalMetadataMap = HashMap<(McpServerKey, String), Weak<McpToolApprovalContext>>`입니다. 실행 중인 호출이 끝나면 `Weak` 참조가 자연히 무효화됩니다. 조회 테이블이 호출 수명을 붙잡지 않습니다.

- **실제 구현 코드:**
  - [session.rs (L76-L138)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L76-L138)
  - [turn.rs (L74-L82)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L74-L82)
  - [turn.rs (L162-L162)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L162-L162)

- **장점:**
  - 히스토리 순서가 단순해지고, 공유 자원별 경합이 서로 간섭하지 않습니다.
  - 멱등 재빌드로 갱신 경합을 구조적으로 제거합니다.

- **단점:**
  - Semaphore 종류가 많아, 두 개 이상을 중첩 획득하는 코드가 생기면 락 순서 규약이 필요합니다.
  - **병렬 도구 호출이 같은 파일을 수정할 때의 충돌 해결 로직은 수집된 코드에서 확인되지 않습니다.**
    - `SharedTurnDiffTracker`는 변경을 누적하는 역할로만 확인됩니다.
    - 같은 파일에 대한 경쟁 패치를 감지하거나 거부하는지는 미확인입니다.

- **적용하기 좋은 상황:** 하나의 대화 상태를 공유하면서 도구 호출, MCP 갱신, 설정 변경이 비동기로 겹치는 단일 사용자 에이전트 런타임(CLI, IDE 에이전트).

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - session.rs L78 주석: *"A session has at most 1 running task at a time, and can be interrupted by user input."*
    - L104-L105 주석: *"Serializes rebuild/apply cycles for the running proxy; each cycle rebuilds from the current SessionState while holding this lock."*
    - L116 주석: *"Owns invalidation and serializes refreshes without blocking captured calls."*
    - 이 설계를 결정한 Issue/PR은 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - `FuturesOrdered` import로 미루어, 병렬 실행된 도구 결과를 원래 호출 순서대로 히스토리에 기록해 모델의 `call_id` 순서 기대를 지키는 것으로 추정됩니다. 회수 루프 본문은 제공되지 않았습니다.
    - 락 분할과 멱등 재빌드 조합은 "락의 범위를 좁게, 락 안의 작업은 결정론적으로"라는 원칙의 적용으로 읽힙니다.

---

## 3. Issue · PR 의사결정 과정 추적

### 3-1. LightRAG PR #3103 — 백엔드가 바뀌어도 엣지 정규화 불변식은 유지되어야 한다

```mermaid
flowchart LR
  A["문제: 관리형 PostgreSQL에 AGE 설치 불가"] --> B["기존 한계: 그래프 계층 사용 불가"]
  B --> C["대안: 일반 테이블 + B-tree 기반 PGTableGraphStorage"]
  C --> D["리뷰 요구: 쓰기 시점 엣지 정규화 + 공유 커넥션 풀"]
  D --> E["정규화 방식: SQL LEAST/GREATEST 대신 Python min/max"]
  E --> F["남은 한계: deadlock/serialization 오류는 재시도로 대응"]
```

- **링크:** [PR #3103 feat(kg): add PGTableGraphStorage — PostgreSQL-native graph backend (no AGE dependency)](https://github.com/HKUDS/LightRAG/pull/3103)
- 📌 **개발자 직접 근거:**
  - 관리형 PostgreSQL에는 AGE를 설치할 수 없어 그래프 계층을 쓸 수 없다는 문제에서 출발했습니다.
  - 일반 테이블과 B-tree 기반 백엔드를 추가했고, 무방향 엣지는 SQL `LEAST/GREATEST` 대신 Python `min/max`로 정규화했습니다.
  - 리뷰에서 **쓰기 시점 엣지 정규화**와 공유 커넥션 풀 사용이 요구되었습니다.
  - 일시적 쓰기 오류(deadlock/serialization)는 재시도로 대응합니다.
- 🧠 **AI 코드 추론:**
  - PR #3103에서 주목할 점은 정규화를 SQL 함수(`LEAST/GREATEST`)가 아니라 Python `min/max`로 처리했다는 것입니다. 이렇게 하면 MongoDB 백엔드의 `_canonical_edge_endpoints`와 같은 계층, 즉 애플리케이션에서 같은 규칙으로 정규화할 수 있습니다. 백엔드마다 DB 함수의 정렬 규칙(collation)이 달라 같은 쌍이 다른 순서로 정렬되는 위험을 줄이려는 선택으로 보입니다.
  - 리뷰어가 "쓰기 시점 정규화"를 요구한 것은 **불변식을 읽기가 아니라 쓰기에 걸어야 DB 제약이 심판 역할을 할 수 있기** 때문입니다. 읽기 시점 정규화(`$or` 양방향 질의)만으로는 중복 행이 이미 저장된 뒤라서 막을 수 없습니다.
  - deadlock/serialization 오류를 재시도로 처리한다는 것은, PostgreSQL 백엔드가 비관적 락 대신 "DB가 충돌을 감지하면 다시 시도"하는 낙관적 모델을 받아들였다는 뜻입니다. 이 경우 재시도 대상 쓰기 연산이 멱등이어야 합니다. upsert와 정규화된 키 조합이 그 멱등성을 제공합니다.

### 3-2. CrewAI PR #4420 — 락으로 보호되는 상태 프록시는 원본 타입처럼 행동해야 한다

```mermaid
flowchart LR
  A["문제: 공유 상태를 락으로 보호하는 프록시 도입"] --> B["부작용: 프록시 객체가 원본 타입과 호환되지 않음"]
  B --> C["영향: 타입 검사·직렬화·사용자 코드에서 오동작 가능"]
  C --> D["수정: 프록시의 타입 호환성 보정"]
  D --> E["교훈: 동시성 래퍼는 투명해야 한다"]
```

- **링크:** [PR #4420](https://github.com/crewAIInc/crewAI/pull/4420)
- 📌 **개발자 직접 근거:**
  - 2장 C에서 언급한 대로, 이 PR은 락으로 보호되는 상태 프록시의 **타입 호환성 문제**를 수정했습니다.
  - 수집된 데이터에는 이 PR의 상세 diff, 리뷰 코멘트, 구체적인 실패 사례가 포함되어 있지 않습니다. 따라서 위 다이어그램의 "영향" 단계는 일반적인 패턴을 정리한 것이고, PR 본문을 인용한 것이 아닙니다.
- 🧠 **AI 코드 추론:**
  - 공유 상태를 락으로 감싸는 가장 쉬운 방법은 프록시 객체로 접근을 가로채는 것입니다. 하지만 프록시는 `isinstance` 검사, Pydantic 검증, `json.dumps`, `copy.deepcopy` 같은 경로에서 원본 `dict`/`list`/모델과 다르게 행동하기 쉽습니다.
  - 이 PR은 **동시성 보호 장치가 사용자에게 보이면 안 된다**는 원칙을 보여줍니다. 보호 장치가 타입을 바꾸면 사용자는 결국 프록시를 우회해 원본을 꺼내 쓰게 되고, 보호가 무력화됩니다.
  - 이는 2장 C의 `Memory.__deepcopy__`가 `ThreadPoolExecutor`·`Lock`을 복사하지 않고 재생성하는 처리와 같은 계열의 문제입니다. 동시성 프리미티브는 직렬화와 복제 경로에서 특별 처리가 필요합니다.

### 3-3. 근거 공백 정리 — 무엇이 PR로 확인되지 않았는가

| 레포 | 메커니즘 | 근거 수준 |
|---|---|---|
| LangGraph | `writes_sort_key` 결정론적 정렬 | docstring으로 확인, 결정 PR 미수집 |
| LangGraph | `LastValue`의 다중 write 처리 방식 | **미확인** (채널 본문 미수집) |
| LightRAG | 무방향 엣지 정규화 | docstring + PR #3103 리뷰 |
| LightRAG | 취소 안전 lock, 비대칭 취소 | docstring으로 확인, 결정 PR 미수집 |
| CrewAI | 단일 작성자 저장 풀 | 주석으로 확인 |
| CrewAI | 락 보호 프록시 타입 호환 | PR #4420 (상세 미수집) |
| Codex CLI | 단일 활성 턴, 목적별 Semaphore | 주석으로 확인, 결정 PR 미수집 |
| Codex CLI | 같은 파일에 대한 병렬 패치 충돌 처리 | **미확인** |

```mermaid
flowchart LR
  W["병렬 작성자 발생"] --> Q1{"상태가 엔진 내부에 갇혀 있는가?"}
  Q1 -- 예 --> R["LangGraph: Reducer로 병합 규칙 선언"]
  Q1 -- 아니오 --> Q2{"외부 저장소 + 다중 프로세스인가?"}
  Q2 -- 예 --> L["LightRAG: 정규화 키 + DB unique 제약 + keyed lock"]
  Q2 -- 아니오 --> Q3{"쓰기 빈도가 낮고 단일 프로세스인가?"}
  Q3 -- 예 --> C["CrewAI: 단일 작성자 큐 + deepcopy 격리"]
  Q3 -- 아니오 --> X["Codex: 단일 활성 턴 + 자원별 Semaphore + 멱등 재빌드"]
```

> 이 흐름도는 네 레포가 **서로 다른 계층**의 충돌을 다룬다는 점을 요약한 것입니다. 실무에서는 하나를 고르는 것이 아니라 계층별로 겹쳐 씁니다(5장의 하이브리드 D 참조).

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | LangGraph (Reducer) | LightRAG (DB 제약 + keyed lock) | CrewAI (단일 작성자 + 격리) | Codex CLI (단일 턴 + 목적별 Semaphore) |
|---|---|---|---|---|
| **충돌 해결 계층** | 그래프 상태 채널 | 외부 저장소 + 앱 락 | 메모리 쓰기 경로 | 세션 런타임 |
| **충돌 처리 철학** | 병합 (merge) | 거부 후 정규화 병합 (reject + merge) | 직렬화 (serialize) | 회피 + 직렬화 (avoid + serialize) |
| **락 사용 여부** | 없음 (BSP 슈퍼스텝) | keyed lock + 프로세스 간 lock | RLock/Lock + 단일 워커 | 다수의 Semaphore/Mutex |
| **데드락 위험** | 없음 | 낮음 (정렬 획득 + 취소 안전 처리) | 매우 낮음 | 중간 (중첩 획득 시 순서 규약 필요) |
| **다중 프로세스 정합성** | 체크포인터에 의존 | **DB 제약으로 보장** | 보장 안 됨 | 세션 단위 (프로세스 내) |
| **처리량** | 높음 (노드 완전 병렬) | 키 단위 병렬 | 단일 워커 상한 | 도구 병렬, 턴 직렬 |
| **재현성 (replay)** | **결정론적** (`writes_sort_key`) | DB 상태 의존 | 큐 순서 의존 | 턴 순서로 보장 |
| **read-your-writes** | 다음 슈퍼스텝부터 | 커밋 후 즉시 | `drain_writes()` 필요 | 턴 내 보장 |
| **외부 부작용 보호** | ❌ (파일·API 미보호) | ✅ (저장소 한정) | 메모리 저장소 한정 | 부분적 (파일 패치 충돌은 미확인) |
| **실수 시 실패 모드** | reducer 누락 → 조용한 손실 가능 | 백엔드별 정규화 누락 → 중복 | 큐 적체 → 지연 | 락 순서 역전 → 교착 |
| **구현·운영 난도** | 낮음 | 높음 | 낮음 | 중간 |

### If-Then 아키텍처 선택 가이드

- **If** 병렬 노드의 결과가 그래프 상태 안에만 머물고, 집계 연산이 결합 법칙을 만족하거나 순서가 결정론적이면 충분하다면 → **Then** LangGraph식 Reducer를 씁니다. 병렬 쓰기가 일어나는 모든 필드에 reducer를 명시하고, reducer가 없는 필드에 병렬 write가 들어오는지 테스트로 감시합니다.
- **If** 여러 워커나 프로세스가 같은 외부 저장소에 같은 논리 엔티티를 upsert한다면 → **Then** LightRAG식으로 갑니다. 앱 락을 정확성의 근거로 삼지 마십시오. **쓰기 시점 키 정규화 + DB unique 제약**을 최종 심판으로 두고, keyed lock은 read-modify-write 구간 최적화로만 씁니다.
- **If** 쓰기에 LLM 호출 같은 "읽고-비교-병합" 로직이 끼어 세밀한 락을 설계하기 어렵고, 쓰기 빈도가 낮으며 단일 프로세스라면 → **Then** CrewAI식 단일 작성자 큐를 씁니다. 다만 정합성이 필요한 읽기 직전에 반드시 drain 지점을 둡니다.
- **If** 하나의 대화 히스토리를 중심으로 도구 실행, 설정 갱신, 외부 연결 재구성이 비동기로 겹친다면 → **Then** Codex식으로 갑니다. 가장 큰 공유 상태(히스토리)는 단일 활성 턴으로 작성자를 하나로 만들고, 나머지 자원은 목적별 Semaphore로 분리합니다. 갱신은 증분 패치 대신 **현재 상태로부터의 멱등 재빌드**로 설계합니다.
- **If** 병렬 도구가 같은 **파일**을 수정할 수 있다면 → **Then** 네 레포 어디에서도 완결된 해법은 확인되지 않았습니다. 다음 중 하나를 직접 설계해야 합니다.
  - 파일 경로 단위 keyed lock
  - 내용 해시 기반 낙관적 동시성 제어(Compare-And-Swap)
  - 계획 단계에서 같은 파일을 건드리는 단계를 병렬 후보에서 제외 (CrewAI `can_parallelize`의 확장)
- **If** 취소(cancellation)가 흔한 async 런타임이라면 → **Then** 락 획득 대기를 executor로 보낼 때 LightRAG `UnifiedLock`처럼 `shield` + 완료 콜백 해제 패턴을 반드시 적용합니다. 쓰기는 취소를 유예하고 읽기만 즉시 취소합니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 실전 도메인 시나리오: "사내 기술 문서 리서치 에이전트"

- 사용자가 질문하면 플래너가 하위 질문 4~6개로 fan-out합니다.
- 각 리서처 노드는 다음 세 가지를 수행합니다.
  - 검색 결과를 그래프 상태 `findings`에 기록
  - 발견한 엔티티·관계를 공유 지식 그래프(MongoDB 또는 PostgreSQL)에 upsert
  - 장기 메모리에 "이번 질문에서 배운 사실"을 저장
- 동시에 백그라운드 ingest 워커 3개가 새로 올라온 문서를 같은 지식 그래프에 넣습니다.
- 마지막으로 작성자 노드가 `report.md`를 생성하고, 리뷰어 노드가 같은 파일에 수정 패치를 적용합니다.

이 시나리오에는 1장의 네 가지 충돌 지점(상태 키, 외부 저장소, 공유 메모리, 파일)이 모두 존재합니다.

### 실험군 설계

| 실험군 | 구성 | 의도 |
|---|---|---|
| **A (Baseline)** | `findings: list` (reducer 없음), 지식 그래프는 check-then-insert, 메모리는 각 노드가 직접 동기 저장, 파일은 각자 덮어쓰기 | 현재 흔히 작성되는 "순진한 병렬화"의 손실률 측정 |
| **B (상태 병합 중심)** | `findings: Annotated[list, operator.add]`, 나머지는 A와 동일 | 그래프 내부 충돌만 막았을 때 외부 충돌이 얼마나 남는지 분리 측정 |
| **C (저장소 중심)** | A의 상태 정의 + 엣지 정규화 키 + compound unique index + 엔티티 keyed lock(요청·정규화 철자 둘 다, 정렬 획득) | 외부 저장소 중복이 DB 제약만으로 얼마나 제거되는지 측정 |
| **D (하이브리드)** | B의 reducer + C의 저장소 제약 + 메모리 단일 작성자 큐(`max_workers=1`) + 리포트 단계 전 `drain_writes()` + `report.md`는 경로 단위 keyed lock과 내용 해시 CAS | 계층별 최적 기법을 겹친 구성의 정합성·성능 비용 측정 |

### 측정 지표

- **정합성 지표**
  - `findings` 손실률 = 1 − (상태에 남은 결과 수 / 실제 생성된 결과 수)
  - 지식 그래프 중복 엣지 비율: `(min(src,tgt), max(src,tgt))` 기준 그룹당 행 수 > 1인 비율
  - 메모리 consolidation 손실 건수: 동일 기존 기억에 대한 병합 결과 중 반영되지 않은 수
  - 파일 패치 유실 건수: 리뷰어 패치가 작성자 출력에 덮여 사라진 횟수
- **재현성 지표**
  - 같은 체크포인트에서 10회 replay했을 때 최종 상태 해시 일치율
- **성능·비용 지표**
  - 전체 지연 p50/p95, ingest 처리량(docs/min)
  - 메모리 저장 큐 최대 적체 길이와 drain 대기 시간
  - 중복 컨텍스트로 인한 답변 생성 토큰 증가량
  - unique 위반(11000 또는 PostgreSQL 대응 오류)과 재시도 횟수
- **안정성 지표**
  - 무작위 취소 주입(카오스 테스트) 시 데드락·고아 락 발생 횟수

### 검증 가설

- **H1:** B는 A 대비 `findings` 손실률을 0으로 만들고, replay 상태 해시 일치율이 100%가 된다. 그러나 지식 그래프 중복률과 파일 유실은 A와 유의미한 차이가 없다.
  - 검증 의미: Reducer의 보호 범위가 그래프 상태 채널에 한정된다는 2장 A의 단점을 정량화합니다.
- **H2:** C는 ingest 워커와 리서처가 동시에 쓰는 구간에서 중복 엣지 비율을 0으로 만든다. 대신 unique 위반 처리 경로의 호출 수가 동시성에 비례해 증가한다.
  - 검증 의미: "DB가 최종 심판"이라는 설계가 경합을 없애는 것이 아니라 **경합을 오류로 드러내 처리하게 만든다**는 점을 확인합니다.
- **H3:** D의 메모리 단일 작성자 큐는 저장당 LLM consolidation이 1초를 넘으면 리서처 6개 fan-out에서 적체가 발생한다. `drain_writes()` 대기가 리포트 단계 p95 지연의 주요 원인이 된다.
  - 검증 의미: CrewAI 방식의 처리량 상한을 실제 수치로 확인하고, 큐를 키 단위 다중 작성자로 확장할 임계점을 찾습니다.
- **H4:** 무작위 취소 주입 시, executor 기반 락 획득에 `shield` + 완료 콜백 해제를 적용하지 않은 변형만 고아 락을 일으킨다.
  - 검증 의미: LightRAG shared_storage.py docstring이 경고한 실패 모드를 재현합니다.

> **실험 시 주의:** 경합은 타이밍 의존적이어서 낮은 부하에서는 A도 멀쩡해 보입니다. 각 쓰기 지점 앞에 인위적 지연(`asyncio.sleep(random.uniform(0, 0.05))`)을 주입해 경합 창(race window)을 넓힌 상태로 측정하십시오.

---

## 6. 적용 조건 및 남은 한계

### 엣지 케이스

- **Reducer가 있어도 순서 민감 연산은 "결정론적일 뿐 의미적으로 맞지는 않을 수 있습니다."**
  - `writes_sort_key`는 같은 입력에 대해 같은 순서를 보장합니다. 하지만 그 순서가 "먼저 끝난 결과가 앞"이나 "신뢰도가 높은 결과가 앞" 같은 비즈니스 의미를 갖지는 않습니다.
  - 순서에 의미가 필요하면 reducer 안에서 명시적 키로 정렬해야 합니다.
- **정규화 규칙의 백엔드 간 불일치.**
  - MongoDB 백엔드는 `sorted`, PostgreSQL 테이블 백엔드는 Python `min/max`를 씁니다. 둘 다 앱 계층이어서 일관성은 높습니다.
  - 그러나 엔티티 이름의 유니코드 정규화(NFC/NFD), 대소문자, 공백 처리가 쓰기 경로마다 다르면 "같은 엔티티의 다른 철자"가 unique 제약을 통과합니다. LightRAG가 수동 편집에서 요청 철자와 정규화 철자를 둘 다 락하는 이유가 이것입니다.
- **단일 작성자 큐의 프로세스 경계.**
  - CrewAI의 `max_workers=1`은 프로세스 안에서만 직렬화합니다. 같은 메모리 저장소를 쓰는 워커 프로세스가 2개가 되면 consolidation 경합이 다시 생깁니다.
- **"의존성 없음 ≠ 자원 충돌 없음".**
  - `can_parallelize`는 의존성 그래프만 봅니다. 서로 독립된 두 단계가 같은 출력 파일을 쓰도록 계획되면 병렬 실행되어 충돌합니다.
- **병렬 도구의 같은 파일 수정.**
  - Codex CLI의 `SharedTurnDiffTracker`는 변경을 누적하는 역할로만 확인되었습니다. 경쟁 패치의 감지·거부 로직은 수집 범위에서 확인되지 않았습니다. 이 부분은 직접 설계해야 하는 공백입니다.
- **LastValue 의미론의 미확인.**
  - 같은 슈퍼스텝의 다중 write에 대해 덮어쓰는지, 예외를 던지는지 해당 커밋에서 직접 확인하기 전에는 "reducer 없는 필드는 안전하게 실패한다"고 가정하지 마십시오.

### 프로덕션 체크리스트

1. **병렬 쓰기 필드 목록화.** fan-out 노드가 쓰는 모든 상태 키를 나열하고, 각 키에 reducer가 선언되어 있는지 정적 검사나 단위 테스트로 강제합니다. reducer가 없는 키에 2개 이상의 노드가 쓰면 CI에서 실패시킵니다.
2. **외부 저장소의 최종 심판을 DB에 둡니다.** 논리적으로 같은 엔티티·관계는 쓰기 시점에 정규화된 키로 매핑하고, 그 키에 unique 제약을 겁니다. 중복 키 오류는 "예외"가 아니라 "정상적인 경합 신호"로 처리하는 경로(재조회 후 병합 또는 무시)를 둡니다.
3. **다중 키 락은 정렬 획득, 검증은 락 밖에서.** 여러 키를 잡는 코드는 항상 정렬된 순서로 획득합니다. 입력 검증, 거부 판정, LLM 호출처럼 오래 걸리거나 실패할 수 있는 작업은 락 보유 구간 밖으로 뺍니다.
4. **취소 안전성 테스트.** 락 대기·쓰기 도중 무작위 취소를 주입하는 테스트를 둡니다. 쓰기 경로는 취소를 유예하거나 커밋 여부를 확정한 뒤 락을 해제하고, executor에서 잡힌 락은 소유자가 사라져도 반환되게 합니다.
5. **비동기 쓰기의 drain 지점 명시.** 백그라운드 저장을 쓰는 경우 "이 단계 이후에는 이전 쓰기가 반드시 보여야 한다"는 지점(리포트 생성 직전, 세션 종료 직전)에 drain을 강제합니다. 큐 적체 길이를 메트릭으로 노출합니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "LangGraph는 락이 없는데 어떻게 병렬 노드 간 충돌이 안 나나요? 그럼 락이 필요 없는 건가요?"

**모범 사고 흐름:**
- 먼저 전제를 분리합니다. 락이 없는 이유는 **노드가 공유 상태를 직접 변경하지 않기** 때문입니다. 노드는 write 목록만 제출하고, 엔진이 슈퍼스텝 경계에서 `writes_sort_key` 순서로 reducer를 적용합니다. 동시 변경 자체가 구조적으로 없는 BSP 모델입니다.
- 트레이드오프를 말합니다.
  - 얻는 것: 데드락이 없고, replay가 결정론적입니다.
  - 잃는 것: 같은 슈퍼스텝 안에서 다른 노드의 결과를 즉시 볼 수 없습니다(다음 스텝부터 보임). 보호 범위가 상태 채널로 한정됩니다.
- 결론은 "락이 필요 없다"가 아닙니다. **그래프 상태에는 필요 없지만, 노드가 건드리는 파일·DB·API 부작용에는 여전히 별도 동시성 제어가 필요합니다.**
- 추가 점수 포인트: reducer 누락 필드에서 일어나는 일(`LastValue`)은 커밋별 구현을 확인해야 한다고 말하면, 문서가 아니라 코드를 근거로 판단하는 습관을 보여줄 수 있습니다.

### Q2. "keyed lock을 이미 잡는데 왜 unique index까지 필요한가요? 중복 아닌가요?"

**모범 사고 흐름:**
- 두 장치는 **보호 범위가 다릅니다.**
  - 앱 레벨 keyed lock은 프로세스(또는 공유 메모리로 묶인 워커 그룹) 안의 협조적 장치입니다. 다른 배포, 다른 백엔드 클라이언트, 락을 잡지 않는 경로, 정규화 철자가 다른 경로는 막지 못합니다.
  - DB unique 제약은 **모든 작성자에게 강제되는 비협조적 장치**입니다.
- 역할을 나눠서 설명합니다.
  - unique index = 정확성의 최종 보루 (check-then-insert 경합의 두 번째 삽입 거부)
  - keyed lock = description 병합 같은 read-modify-write 구간 보호 + 불필요한 경합 오류 감소 (처리량 최적화)
- 트레이드오프: unique 제약을 쓰려면 키 정규화가 **쓰기 시점에** 일관되어야 합니다. 그래서 기존 데이터 마이그레이션이 필요하고, 백엔드마다 같은 정규화를 구현해야 합니다. PR #3103에서 리뷰어가 쓰기 시점 정규화를 요구한 이유가 이것입니다.
- 꼬리 질문 대비: 왜 `"A|B"` 문자열 ID 대신 두 필드를 쓰는가? → 엔티티 이름에 구분자가 포함되면 서로 다른 쌍이 같은 ID로 충돌할 수 있기 때문입니다.

### Q3. "CrewAI처럼 쓰기를 단일 워커로 직렬화하면 간단한데, 언제 이 방식을 버려야 하나요?"

**모범 사고 흐름:**
- 장점을 먼저 인정합니다. consolidation처럼 "읽고-LLM으로 비교하고-병합해 쓰는" 복합 연산은 세밀한 락을 설계하기 어렵습니다. 직렬화는 락 순서 규약이나 데드락 분석 없이 원자성을 줍니다.
- 버려야 할 신호 세 가지를 제시합니다.
  1. **처리량:** (쓰기 도착률 × 평균 저장 시간)이 1에 가까워져 큐가 계속 쌓일 때. 저장에 LLM 호출이 끼면 금방 도달합니다.
  2. **프로세스 확장:** 워커 프로세스가 2개 이상이 되는 순간 직렬화 보장이 사라집니다.
  3. **read-your-writes 요구:** drain 대기가 사용자 체감 지연의 주요 원인이 될 때.
- 대안을 단계적으로 제시합니다. 단일 큐 → **키(scope/엔티티) 단위 파티셔닝된 다중 작성자**(같은 키는 같은 워커로 해시 라우팅) → 프로세스 경계를 넘으면 저장소 계층의 제약/CAS로 이동(LightRAG 방식).
- 핵심 메시지: 직렬화의 단위를 "전체"에서 "충돌 가능한 키"로 좁히는 것이 확장의 본질입니다.

### Q4. "병렬 도구 호출 두 개가 같은 파일을 수정하려고 합니다. Codex 같은 에이전트 런타임에서 어떻게 설계하시겠어요?"

**모범 사고 흐름:**
- 정직하게 시작합니다. 수집된 Codex 코드에서는 단일 활성 턴, 목적별 Semaphore, `SharedTurnDiffTracker` 누적까지만 확인되었습니다. 같은 파일에 대한 경쟁 패치 해결은 확인되지 않았습니다. 그래서 설계안을 제시합니다.
- 계층별 방어를 제안합니다.
  1. **예방 (계획 단계):** 도구 호출의 대상 경로를 실행 전에 추출합니다. 경로가 겹치는 호출은 병렬 배치에서 제외하고 순차 실행합니다. CrewAI `can_parallelize`의 의존성 판정을 "자원 충돌" 판정으로 확장하는 개념입니다.
  2. **감지 (실행 단계):** 패치 적용 시 "패치를 만들 때 본 파일 내용 해시"와 현재 해시를 비교하는 CAS를 수행합니다. 다르면 거부하고, 최신 내용으로 패치를 재생성하도록 모델에 결과를 돌려줍니다.
  3. **직렬화 (최후 수단):** 경로 단위 keyed lock. 여러 파일을 잡을 때는 정규화한 절대 경로로 정렬해 획득합니다.
- 트레이드오프를 비교합니다.
  - 예방은 병렬성을 일부 포기하지만 가장 단순합니다.
  - CAS는 병렬성을 유지하지만 재시도 비용(추가 모델 호출)이 듭니다.
  - 락은 확실하지만, 모델이 생성한 패치가 오래된 내용을 기반으로 했다는 문제를 해결하지 못합니다. 락은 쓰기를 직렬화할 뿐, **stale read**를 막지 못하기 때문입니다.
- 결과 순서도 언급합니다. 병렬로 실행했더라도 결과는 원래 `call_id` 순서대로 히스토리에 기록해야 모델이 일관된 맥락을 봅니다. Codex의 `FuturesOrdered` import가 이 의도로 추정된다는 점을 추론 근거로 덧붙입니다.
- 결론: "락을 건다"가 아니라 **"충돌을 계획에서 줄이고, 남은 충돌은 감지해서 모델에게 되돌려 재생성시킨다"**가 LLM 에이전트에 맞는 설계입니다. 사람이 아닌 모델이 패치 작성자이므로, 충돌 해결 비용은 "재시도 한 번"으로 저렴하게 만들 수 있습니다.
