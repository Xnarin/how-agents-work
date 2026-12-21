---
chapter: "14"
chapter_title: "Concurrency"
problem_id: "14-01"
title: "여러 도구 호출을 병렬 실행하면서 동시성 제한과 메시지 순서를 보장한다"
repos: [lightrag, codex, crewai, langgraph]
tags: [parallel-tool-calls, bounded-concurrency, semaphore, ordering-guarantee, reducer, cancellation-safety]
---

# Chapter 14. Concurrency — 문제 01. 여러 도구 호출을 병렬 실행하면서 동시성 제한과 메시지 순서를 보장한다

> **핵심 질문:** 병렬 도구 실행과 상태 충돌을 어떻게 처리하는가?

## 1. 발생 상황 (Problem Statement)

LLM이 한 턴에 `tool_calls` 5개를 동시에 반환하는 상황을 생각해 봅니다. 장애 분석 에이전트라면 `search_logs`, `query_metrics`, `get_traces`, `list_deployments`, `describe_pod` 같은 호출일 것입니다. 이때 엔지니어가 고를 수 있는 방식은 대개 세 가지이고, 각각 다른 장애로 이어집니다.

| 방식 | 겉보기 | 실제로 터지는 문제 |
|---|---|---|
| **순차 실행** | 안전함 | 각 도구가 2~3초씩 걸리면 턴 지연이 10초를 넘습니다. 사용자 중단(interrupt)이 늘고 타임아웃 재시도로 토큰 비용이 커집니다. |
| **무제한 병렬 (`gather(*all)`)** | 빠름 | 외부 API에서 429(Rate Limit)가 연쇄로 발생합니다. 공유 스레드풀이 포화되어 **무관한 작업(lock 획득, 인증 해싱)까지 굶습니다.** 완료 순서대로 결과를 기록하면 `call_id`와 결과 순서가 어긋나 모델이 결과를 엉뚱한 호출과 짝짓습니다. |
| **병렬 + 공유 상태 직접 쓰기** | 빠르고 단순함 | 두 도구가 같은 상태 필드(메시지 리스트, 메모리, 벡터 컬렉션)에 동시에 쓰면 마지막 쓰기만 남습니다. 취소 타이밍에 따라서는 **고아 lock으로 전체 프로세스가 데드락**에 빠집니다. |

이 문제는 사실 세 개의 하위 문제로 나뉩니다.

1. **동시성 상한(Bounding):** 몇 개까지 동시에 돌릴 것이며, 그 상한을 어디에(전역, 리소스별, 루프별) 걸 것인가?
2. **순서 보장(Ordering):** 실행은 병렬로 하되 결과를 히스토리나 상태에 기록하는 순서는 결정론적으로 만들 수 있는가?
3. **상태 병합과 취소 안전성(Merging & Cancellation):** 병렬 결과가 같은 상태에 쓰일 때 어떻게 합칠 것이며, 실행 도중 취소되면 무엇을 보장할 것인가?

이번 장에서 비교하는 네 레포는 각자 이 세 축 중 다른 지점을 깊게 팠습니다.

- **LightRAG:** 상한과 취소 안전성
- **Codex:** 단일 활성 턴 위에서의 병렬 실행과 순서
- **CrewAI:** 쓰기 직렬화와 병렬 후보 계산
- **LangGraph:** 결정론적 병합 순서

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. LightRAG — 리소스 전용 bounded executor + 취소 비대칭 의미론 + 리더 게이트

- **동작 흐름:**
  `run_in_milvus_executor 호출` → `get_loop_semaphore('milvus', MILVUS_SUBMIT_LIMIT)로 루프별 제출 수 제한` → `bounded_submit(get_milvus_executor())로 전용 스레드풀에 제출` → (쓰기·삭제라면) `run_in_milvus_executor_uninterruptible` → `_bounded_submit_impl(wait_for_completion=True, on_committed)` → 성공 시 `on_committed` 실행

- **핵심 구현 디테일:**
  - **전용 풀 분리:** 블로킹 Milvus SDK 호출을 asyncio 기본 executor에 두지 않습니다. `MILVUS_SUBMIT_LIMIT` 크기의 전용 `ThreadPoolExecutor`를 쓰고, 같은 값을 루프별 세마포어 크기로도 씁니다. 결과적으로 "풀 워커 수 = 동시에 제출 가능한 수"가 됩니다.
  - **취소 비대칭:**
    - 읽기(`run_in_milvus_executor`)는 일반적인 취소를 허용합니다.
    - 쓰기와 삭제는 `run_in_milvus_executor_uninterruptible`로 감쌉니다. 호출자가 취소되어도 실제 SDK 호출이 끝날 때까지 대기한 뒤 빠져나갑니다(`wait_for_completion=True`). 커밋이 성공했을 때만 `on_committed` 콜백을 실행합니다.
  - **`_CollectionGate` (리더 lease + drop barrier):**
    - 읽기 경로는 `acquire_read()`에서 lease를 먼저 증가시킨 뒤 gate 상태를 **다시 확인**합니다. 그 사이 gate가 닫혔다면 lease를 release하고 재시도합니다. 일종의 double-check 패턴입니다.
    - 재구성 경로는 `close()`(새 lease 차단) → `wait_idle()`(진행 중 lease drain) → drop/rebuild → `finally`에서 `reopen()` 순서로 진행합니다.
  - **고아 lock 방지:** `UnifiedLock._acquire_mp_lock_in_executor`는 `run_in_executor(lock.acquire)`를 `asyncio.shield`로 감쌉니다. 기다리던 코루틴이 취소되어도 executor 스레드는 결국 lock을 잡게 되는데, 이때 **완료 콜백이 즉시 lock을 반환**합니다.
  - **기본 상한값:** `DEFAULT_MAX_ASYNC = 4`(LLM 비동기 동시성), `DEFAULT_MAX_PARALLEL_INSERT = 3`(병렬 삽입). keyed lease 폴링은 `_KEYED_LEASE_POLL_BASE = 0.02`초에서 시작해 `_KEYED_LEASE_POLL_MAX = 0.5`초까지 늘어납니다.

- **실제 구현 코드:**
  - [milvus_impl.py (L57-L128)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L57-L128): 전용 풀, 루프별 세마포어, 제출 불변식 주석
  - [milvus_impl.py (L131-L172)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L131-L172): `run_in_milvus_executor_uninterruptible`
  - [milvus_impl.py (L200-L266)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L200-L266): `_CollectionGate`
  - [shared_storage.py (L255-L290)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/shared_storage.py#L255-L290): `UnifiedLock._acquire_mp_lock_in_executor`
  - [constants.py (L112-L114)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L112-L114): `DEFAULT_MAX_ASYNC` / `DEFAULT_MAX_PARALLEL_INSERT`

- **장점:**
  - 느린 외부 I/O가 공유 기본 executor를 점유하지 않으므로 lock 획득이나 로그인 같은 **무관한 작업이 굶지 않습니다.**
  - 쓰기의 취소를 유예하기 때문에 "호출자는 lock을 놓았는데 SDK 호출은 아직 살아 있는" 유령 쓰기가 생기지 않습니다.
  - lease를 단일 제출 단위로 잡기 때문에 drain 대기 시간이 유한합니다.
- **단점:**
  - 세마포어는 **이벤트 루프 단위**이고 executor는 **프로세스 단위**입니다. 루프가 N개면 풀 앞에 대기하는 제출이 최대 N배까지 쌓입니다.
  - 풀이 포화되면 재구성이 여러 round trip을 기다립니다.
  - "제출된 callable 안에서 중첩 제출 금지, NamespaceLock 재획득 금지" 같은 불변식이 많습니다. 이를 어기면 데드락이 납니다.
- **적용하기 좋은 상황:** gunicorn 다중 워커와 동기 SDK 기반 외부 시스템(벡터 DB, 레거시 API)을 함께 쓰는 서버형 에이전트 백엔드. 도구 하나하나가 "느린 블로킹 I/O"인 경우입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** (모두 코드 주석과 docstring, 수집된 PR/Issue 데이터에는 명시적 언급 없음)
    - `milvus_impl.py` 주석: 기본 executor는 **대기 큐가 무제한**이고 `UnifiedLock` 및 로그인 해싱과 공유됩니다. Milvus 호출을 거기 두면 lock 획득이 그 뒤에 줄을 서게 됩니다.
    - 같은 파일 주석: `run_in_storage_io`는 **워커가 1개**라서 모든 검색을 하나의 flush 뒤로 직렬화하게 됩니다. 즉 "단일 워커 직렬화"는 명시적으로 기각된 대안입니다.
    - docstring: 쓰기 중 호출자가 lock을 놓으면, 아직 실행 중인 호출이 **다른 writer가 쓴 행을 지울 수 있습니다.**
    - `shared_storage.py` docstring: 취소된 executor 스레드가 결국 lock을 잡으면 해제할 소유자가 없어 **모든 프로세스가 데드락**에 빠집니다.
  - 🧠 **AI 코드 추론:**
    - 읽기와 쓰기에 다른 취소 의미론을 둔 것은 "읽기는 빠른 응답, 쓰기는 정합성"이라는 비대칭 요구를 코드로 고정한 것입니다.
    - lease를 메서드 전체가 아니라 **제출 단위**로 잡은 것은, 임베딩 생성 대기처럼 긴 구간이 재구성 경로를 막지 않게 하려는 의도로 보입니다.
    - 기본 executor 공유도, 단일 워커도 아닌 중간값(`MILVUS_SUBMIT_LIMIT`)을 택했다는 점이 핵심입니다. 이 장의 주제인 "순차 vs 무제한 병렬" 사이의 정답이 **리소스별 bounded 풀**이라는 실증입니다.

---

### 해결 방식 B. OpenAI Codex CLI — 세션당 단일 활성 턴 + 병렬 ToolCallRuntime + 목적별 Semaphore

- **동작 흐름:**
  `사용자 입력` → `active_turn: Mutex<Option<ActiveTurn>>로 단일 활성 턴 확보` → `모델 출력의 tool_calls를 ToolRouter로 라우팅` → `tools::parallel::ToolCallRuntime으로 병렬 실행` → `SharedTurnDiffTracker에 파일 변경 누적` → (추정) `FuturesOrdered로 원래 호출 순서대로 결과 수거` → `히스토리 기록`

- **핵심 구현 디테일:**
  - **바깥 경계는 직렬, 안쪽은 병렬:** 세션 수준에서는 "한 번에 최대 1개 태스크"라는 불변식이 성립합니다. 병렬성은 **한 턴 안의 도구 호출**에서만 허용됩니다. 그래서 턴 간 메시지 순서 문제는 구조적으로 생기지 않습니다.
  - **순서 보존 컬렉션:** `turn.rs`가 `FuturesOrdered`를 import합니다. Rust의 `FuturesOrdered`는 내부 future들을 동시에 진행시키되, **push된 순서대로** 결과를 내놓습니다. 완료 순서가 아니라는 점이 중요합니다.
  - **목적별 Semaphore 분할:** 공유 자원마다 독립 락을 둡니다.
    - `initial_context_publication`: 기준 컨텍스트가 설치되기 전까지 prefix 발행을 직렬화합니다.
    - `thread_settings_persistence: Arc<Semaphore>`: 설정 영속화를 직렬화합니다.
    - `managed_network_proxy_refresh_lock`: proxy의 rebuild/apply 사이클을 직렬화합니다. 각 사이클은 **현재 `SessionState`에서 매번 새로 재빌드**합니다.
    - `mcp_refresh`: invalidation을 소유하고 refresh를 직렬화합니다. 단, **이미 캡처된 호출은 차단하지 않습니다.**
  - **수명 분리:** `McpToolApprovalMetadataMap = HashMap<(McpServerKey, String), Weak<McpToolApprovalContext>>`. 실행 중인 MCP 호출의 승인 컨텍스트를 `Weak`로 참조합니다. 호출이 끝나면 조회 테이블이 자동으로 무효화됩니다.

- **실제 구현 코드:**
  - [session.rs (L76-L138)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L76-L138): `Session` 구조체, 단일 태스크 규약, 목적별 Semaphore, TaskTracker, Weak 승인 맵
  - [turn.rs (L74-L82)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L74-L82): `ToolRouter` / `ToolCallRuntime` / `SharedTurnDiffTracker` import
  - [turn.rs (L162-L162)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L162-L162): `FuturesOrdered` import

- **장점:**
  - 락이 목적별로 쪼개져 있어, proxy 재빌드 I/O가 MCP refresh나 설정 저장을 막지 않습니다.
  - 단일 활성 턴 불변식 덕분에 대화 히스토리의 순서 추론이 극단적으로 단순해집니다.
  - `Weak` 맵이 "실행 중 호출의 수명"과 "조회 테이블"을 분리해 누수와 dangling 참조를 막습니다.
- **단점:**
  - Semaphore 종류가 많습니다. 락 획득 순서 규약이 문서화되지 않으면 교착 위험이 생깁니다.
  - 한 세션 안에서 **턴 수준 병렬성은 없습니다.** 더 큰 병렬화는 서브에이전트 스레드에 의존합니다.
  - 제공된 코드 범위에서는 **병렬 도구 호출의 동시성 상한 값**이 확인되지 않습니다.
- **적용하기 좋은 상황:** 하나의 대화 상태를 공유하면서 도구 호출, MCP 갱신, 설정 변경이 비동기로 겹치는 로컬 코딩 에이전트나 IDE 에이전트 런타임.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** (코드 주석, 수집된 PR/Issue 데이터에는 명시적 언급 없음)
    - `session.rs` L78 주석: *"A session has at most 1 running task at a time, and can be interrupted by user input."*
    - `session.rs` L104-105 주석: *"Serializes rebuild/apply cycles for the running proxy; each cycle rebuilds from the current SessionState while holding this lock."*
    - `session.rs` L116 주석: *"Owns invalidation and serializes refreshes without blocking captured calls."*
  - 🧠 **AI 코드 추론:**
    - `FuturesOrdered` import로 미루어 보아, 병렬 실행된 도구 결과를 **원래 `call_id` 순서대로** 히스토리에 기록해 모델의 순서 기대를 지키는 것으로 추정됩니다. 다만 실제 사용 본문은 입력에 포함되지 않았으므로 확정할 수 없습니다.
    - proxy refresh를 "현재 상태에서 매번 재빌드"하는 방식은, 증분 패치끼리의 경합을 정면으로 다루는 대신 **멱등적 재구성**으로 문제 자체를 없앤 선택입니다.
    - `SharedTurnDiffTracker`는 병렬 도구들의 파일 변경을 누적합니다. 그러나 같은 파일을 두 도구가 동시에 수정할 때의 충돌 감지는 제공된 코드에서 확인되지 않습니다. 이 부분은 미해결 영역으로 남겨 둡니다.

---

### 해결 방식 C. CrewAI — 단일 워커 쓰기 풀 + 컨텍스트 전파 + 의존성 기반 병렬 후보 계산

- **동작 흐름:**
  `remember()` → `_submit_save`: `_reset_lock(RLock)` 획득 → `contextvars.copy_context()` → `_save_pool.submit(ctx.run, fn)` → future를 `_pending_saves`에 추가(`_pending_lock` 보호) → `drain_writes()`에서 대기
  (풀 종료로 `RuntimeError` 발생 시) → **동기 실행 폴백**
  계획 측면: `get_ready_todos()` → `can_parallelize`(= `len(get_ready_todos()) > 1`)이면 독립 단계를 병렬 후보로 처리

- **핵심 구현 디테일:**
  - **쓰기 직렬화:** `_save_pool = ThreadPoolExecutor(max_workers=1, thread_name_prefix='memory-save')`. 메모리 저장(LLM 기반 consolidation 포함)은 항상 한 줄로 섭니다.
  - **reset과 save 경합 차단:** 제출 자체를 `_reset_lock` 아래에서 수행합니다. reset 도중에 새 save가 끼어들지 못합니다.
  - **contextvars 복사:** `ctx.run`으로 실행하므로, 백그라운드 스레드에서도 호출자의 컨텍스트 변수(이벤트, 트레이싱 스코프 추정)가 유지됩니다.
  - **복사 안전성:** `Memory.__deepcopy__`는 `ThreadPoolExecutor`나 `Lock`처럼 pickle할 수 없는 private 속성을 복사하지 않고 새로 생성합니다.
  - **상태 격리:** Flow의 `_build_definition_state_model`은 `copy.deepcopy(state_definition.default)`로 기본 상태를 복제합니다. 같은 선언에서 만든 플로우끼리 내부 리스트나 dict를 공유하지 않게 됩니다.
  - **병렬 후보 판단:** `TodoList.can_parallelize`는 의존성이 충족된 pending 항목이 2개 이상일 때 참입니다. "동시에 실행 가능한가"를 **의존성 그래프에서 계산**한다는 점이 다른 레포와 다릅니다.
  - 이 외에 `agent/core.py`의 `_conversation_flow_lock = Lock()`이 대화형 흐름을 보호합니다.

- **실제 구현 코드:**
  - [unified_memory.py (L170-L209)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L170-L209): `_save_pool`, 락, `__deepcopy__`
  - [unified_memory.py (L302-L320)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L302-L320): `_submit_save`
  - [runtime/__init__.py (L192-L201)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/flow/runtime/__init__.py#L192-L201): `_build_definition_state_model`
  - [planning_types.py (L147-L159)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L147-L159): `TodoList.can_parallelize` / `running_count`

- **장점:**
  - "읽고 → 비교 → 쓰기"로 이루어진 consolidation의 레이스를 **워커 1개라는 구조로 원천 차단**합니다. 복잡한 락 설계가 필요 없습니다.
  - 저장이 백그라운드에서 진행되어 에이전트 루프를 블로킹하지 않습니다.
  - deepcopy 덕분에 "플로우 A의 상태 변경이 플로우 B에 새는" 고전적 mutable default 버그가 예방됩니다.
- **단점:**
  - 저장량이 몰리면 단일 워커 큐가 적체됩니다.
  - 비동기 저장 직후 recall하면 아직 반영되지 않은 기억을 놓칠 수 있습니다(read-your-writes 미보장, `drain_writes()` 필요).
  - deepcopy가 실패하면 얕은 dict 복사로 폴백하므로 격리가 불완전할 수 있습니다.
  - 동기 폴백 경로에서는 호출 스레드가 블로킹됩니다.
- **적용하기 좋은 상황:** 여러 에이전트와 스레드가 하나의 Memory 인스턴스를 공유하는 멀티에이전트 크루. 쓰기 처리량보다 쓰기 정합성이 중요한 경우입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `unified_memory.py` L303-L307 주석: *"The future is tracked so that drain_writes() can wait for it. If the pool has been shut down ... the save runs synchronously as a fallback so late saves still succeed"*
    - `flow/runtime/__init__.py` L196-L197 주석: *"Isolate nested values. A shallow dict() copy leaves inner containers shared across flows built from the same declaration"*
    - `unified_memory.py` L180 주석: *"Deepcopy that handles unpickleable private attrs (ThreadPoolExecutor, Lock)"*
    - [PR #4420 "New Unified Memory System"](https://github.com/crewAIInc/crewAI/pull/4420): Flow 상태 프록시(`LockedListProxy`, `LockedDictProxy`)가 `isinstance` 검사를 통과하지 못하는 문제가 제기되었습니다. 이를 list/dict를 **상속**하도록 수정해, 락으로 보호된 상태 프록시가 일반 컨테이너처럼 동작하게 했습니다.
  - 🧠 **AI 코드 추론:**
    - "쓰기는 직렬화, 읽기는 병렬"이라는 단순한 모델로, consolidation의 원자성을 세밀한 락 없이 확보하려는 의도로 보입니다. LightRAG가 **기각한** 단일 워커 직렬화를 CrewAI는 **채택**했습니다. 둘의 차이는 대상 워크로드에 있습니다. 검색 레이턴시가 중요한가(LightRAG), 쓰기 일관성이 중요한가(CrewAI)의 차이입니다.
    - `contextvars` 복사는 이벤트 버스와 트레이싱의 부모 스코프를 백그라운드 저장 이벤트까지 이어 주려는 것으로 추정됩니다.

---

### 해결 방식 D. LangGraph — reducer 어노테이션 + 결정론적 writes 정렬로 병렬 결과 병합

- **동작 흐름:**
  `class State(TypedDict): messages: Annotated[list, add_messages]` 선언 → `StateGraph._add_schema()`가 Annotated를 파싱해 `BinaryOperatorAggregate` 채널 생성 → 같은 슈퍼스텝에서 병렬 노드들이 `messages`에 write → `apply_writes()`가 `writes_sort_key` 순서로 `BinaryOperatorAggregate.update()` 호출 → reducer로 순차 집계 → 체크포인트 저장

- **핵심 구현 디테일:**
  - **병합 전략의 선언화:**
    - reducer가 있는 필드는 `BinaryOperatorAggregate`가 되어 모든 병렬 write를 합칩니다.
    - reducer가 없는 필드는 `LastValue` 채널이 되어 마지막 쓰기가 이깁니다. 그래서 reducer는 opt-in 방식입니다.
  - **결정론적 순서:** `writes_sort_key(task_path, task_id, idx)`로 병렬 태스크의 writes를 정렬한 뒤 적용합니다. **실제 완료 순서와 무관하게** 같은 슈퍼스텝은 항상 같은 순서로 집계됩니다.
  - **재생(replay) 일관성:** 체크포인터가 저장된 writes를 다시 재생할 때도 같은 키로 정렬해야 합니다. 이 규약은 `checkpoint/base` 레이어에 명시되어 있습니다.
  - **함수형 API:** `@task`로 감싼 함수는 호출 즉시 Future를 반환합니다(`_TaskFunction.__call__`). `retry_policy`, `cache_policy`, `timeout`은 `_call_with_options`에 위임됩니다. 사용 패턴은 `futures = [t(x) for x in items]; [f.result() for f in futures]`입니다. **결과를 읽는 순서가 곧 리스트 순서**이므로, 순서 보존이 사용 패턴 자체에 내장되어 있습니다.

- **실제 구현 코드:**
  - [state.py (L135-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/graph/state.py#L135-L204): `StateGraph`, Annotated reducer 파싱
  - [checkpoint/base/__init__.py (L193-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L193-L204): `writes_sort_key`
  - [func/__init__.py (L86-L94)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/func/__init__.py#L86-L94): `_TaskFunction.__call__`

- **장점:**
  - 병합 전략이 타입에 붙어 있어 "이 필드는 병렬 쓰기 시 어떻게 합쳐지는가"가 코드 리뷰에서 바로 보입니다.
  - 완료 순서의 비결정성을 정렬 키로 제거하므로, 같은 입력이면 같은 상태가 나옵니다. 재현과 디버깅, 타임트래블이 가능해집니다.
  - `@task` Future가 체크포인팅, 재시도, 캐시와 통합되어 있습니다.
- **단점:**
  - 정렬 순서는 `task_path`와 `task_id` 기반이라 "LLM이 호출한 순서"와 반드시 같지는 않습니다. reducer가 순서에 민감하다면 직관과 어긋날 수 있습니다.
  - reducer를 빠뜨린 필드에 병렬 노드가 쓰면 **조용한 데이터 손실**(LastValue)이 발생합니다.
  - 제공된 코드 범위에는 **동시성 상한**(동시에 몇 개 태스크를 돌릴지)에 대한 메커니즘이 포함되어 있지 않습니다.
- **적용하기 좋은 상황:** 메시지 누적, 투표 집계, 병렬 검색 결과 합산처럼 교환법칙이 성립하거나 순서가 명확한 집계. 체크포인트 기반 재개와 재현성이 필요한 워크플로우.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** (docstring, 수집된 PR/Issue 데이터에는 명시적 언급 없음)
    - `checkpoint/base/__init__.py` L193-204 docstring: *"Live execution applies a super-step's tasks in this order, so a saver that replays stored writes... must sort them by it too, or an order-sensitive reducer rebuilds a different value"*
    - `func/__init__.py` docstring 예시 코드: `futures = [add_one_task(n) for n in numbers]; results = [f.result() for f in futures]`
  - 🧠 **AI 코드 추론:**
    - LangGraph는 "병렬 실행의 순서 문제"를 **실행 시점이 아니라 적용(apply) 시점**에 해결합니다. 실행은 아무 순서로 끝나도 되고, 상태에 반영할 때만 결정론적 순서를 강제합니다.
    - `task_id`가 경로 해시 기반이라는 점에서, 같은 경로의 태스크가 여러 번 실행될 때 정렬 충돌이 생길 가능성이 있습니다.
    - `LastValue`를 기본값으로 둔 것은 단순한 케이스의 사용성을 높입니다. 대신 병렬 쓰기 시 데이터 손실 위험을 사용자가 스스로 인지해야 하는 부담이 생깁니다.

---

## 3. Issue · PR 의사결정 과정 추적

수집된 데이터에서 이 문제와 직접 연결되는 Issue/PR은 **CrewAI PR #4420 하나**입니다. LightRAG, Codex, LangGraph는 코드 주석과 docstring 근거만 존재합니다. 따라서 아래에서는 PR #4420을 실제 의사결정 흐름으로 추적하고, 나머지는 **주석에 남은 "기각된 대안" 흔적**을 기반으로 설계 흐름을 재구성합니다.

### 3-1. CrewAI PR #4420 — 락 보호 상태 프록시의 타입 호환성

```mermaid
flowchart LR
  A["문제 제기: LockedListProxy / LockedDictProxy가 isinstance 검사 실패"] --> B["기존 한계: 락으로 감싼 프록시가 list/dict로 인식되지 않음"]
  B --> C["대안: 래퍼 유지 vs 내장 타입 상속"]
  C --> D["채택: PR 4420에서 list/dict 상속으로 수정"]
  D --> E["남은 한계: 수정 범위의 세부는 수집 본문에서 확인 불가"]
```

- 링크: [crewAIInc/crewAI PR #4420 — New Unified Memory System](https://github.com/crewAIInc/crewAI/pull/4420)
- 📌 **개발자 직접 근거:** Flow 상태 프록시인 `LockedListProxy`와 `LockedDictProxy`가 `isinstance` 검사를 통과하지 못했습니다. 이들이 list/dict를 상속하도록 수정해, 락으로 보호된 상태 프록시가 일반 컨테이너처럼 동작하도록 했습니다. 수정 세부는 제공 본문이 잘려 있어 확인할 수 없습니다.
- 🧠 **AI 코드 추론:** 동시성 보호를 위해 상태를 프록시로 감싸면, 사용자 코드나 Pydantic 검증의 `isinstance(x, list)` 분기가 깨집니다. **"동시성 안전성을 추가하는 순간 타입 투명성이 깨진다"**는 것은 병렬 상태 관리에서 매우 흔한 2차 장애입니다. 상속으로 해결하면 투명성은 회복됩니다. 다만 `list`의 C 구현 메서드 중 프록시가 오버라이드하지 않은 경로(예: 일부 in-place 연산)는 락을 우회할 수 있다는 점을 검증해야 합니다.

### 3-2. 코드 주석으로 재구성한 LightRAG의 대안 기각 흐름

```mermaid
flowchart LR
  A["문제: 블로킹 Milvus SDK 호출을 async에서 실행"] --> B["대안1: 기본 executor 사용"]
  B --> B2["기각: 무제한 큐 + UnifiedLock·로그인 해싱과 공유 → lock 획득이 뒤로 밀림"]
  A --> C["대안2: run_in_storage_io 단일 워커"]
  C --> C2["기각: 모든 검색이 하나의 flush 뒤로 직렬화"]
  B2 --> D["채택: MILVUS_SUBMIT_LIMIT 전용 풀 + 루프별 세마포어"]
  C2 --> D
  D --> E["추가 문제: 쓰기 취소 시 타 writer 행 삭제 · 고아 lock 데드락"]
  E --> F["채택: uninterruptible 쓰기 + asyncio.shield 콜백 반환"]
```

- 📌 **개발자 직접 근거:** 모든 노드의 기각 사유는 `milvus_impl.py`와 `shared_storage.py`의 주석 및 docstring에 실제로 적혀 있습니다. 관련 PR/Issue 번호는 수집된 데이터에 없습니다.
- 🧠 **AI 코드 추론:** 대안 두 개를 각각 "너무 공유됨", "너무 직렬화됨"으로 기각하고 중간값으로 수렴한 구조입니다. 이 장의 기본 발생 상황인 "순차 vs 무제한 병렬"을 그대로 재현합니다.

### 3-3. 추가 조사 권장 키워드

PR 데이터가 부족한 레포는 아래 키워드로 Issue/PR을 추가 수집하면 의사결정 근거를 보강할 수 있습니다.

- **codex:** `parallel tool calls`, `ToolCallRuntime`, `FuturesOrdered`, `call_id order`, `parallel_tool_calls`, `turn diff conflict`
- **langgraph:** `writes_sort_key`, `order-sensitive reducer`, `InvalidUpdateError`, `max_concurrency`, `parallel node LastValue`
- **lightrag:** `MILVUS_SUBMIT_LIMIT`, `default executor starvation`, `orphaned lock`, `UnifiedLock cancel`, `gunicorn workers deadlock`
- **crewai:** `drain_writes`, `memory save race`, `can_parallelize`, `LockedListProxy`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | LightRAG | Codex CLI | CrewAI | LangGraph |
|---|---|---|---|---|
| 핵심 메커니즘 | 리소스 전용 bounded 스레드풀 + 루프별 세마포어 + 취소 비대칭 + 리더 게이트 | 세션당 단일 활성 턴 + 병렬 `ToolCallRuntime` + 목적별 Semaphore | 단일 워커 쓰기 풀 + RLock + contextvars 전파 + 의존성 기반 병렬 후보 | reducer 채널(`BinaryOperatorAggregate`) + `writes_sort_key` 결정론적 적용 |
| 주로 해결하는 하위 문제 | **상한** + 취소 안전성 | **경계 직렬화** + 순서(추정) | **쓰기 정합성** + 병렬 가능성 판단 | **병합** + 순서 재현성 |
| 판단 기준 / 트리거 | 제출 시 세마포어 slot 유무, 쓰기 여부(uninterruptible 분기), gate 열림 여부 | `active_turn`이 비어 있는지, 각 공유 자원 Semaphore | `remember()` 호출, 풀 종료(`RuntimeError`) 여부, `len(get_ready_todos()) > 1` | 같은 슈퍼스텝에서 같은 채널에 쓴 writes 존재, reducer 선언 여부 |
| 처리 시점 | **제출 시점**(입장 제한)과 취소 시점 | 턴 시작 시점(입장) + 결과 수거 시점 | 쓰기 제출 시점(큐잉) | **apply 시점**(슈퍼스텝 종료) |
| 순서 보장 방식 | 보장 대상 아님(상한만 관리) | `FuturesOrdered`로 호출 순서 보존 추정 | 단일 워커 FIFO로 쓰기 순서 = 제출 순서 | `(task_path, task_id, idx)` 정렬 |
| 재실행 / 재현 가능 여부 | 낮음(실행 순서 비결정) | 턴 단위 히스토리 재현은 가능, 내부 실행 순서는 비결정 | 쓰기 순서는 재현 가능, 실행 순서는 비결정 | **높음**. 체크포인트 재생 시 같은 정렬 키로 같은 값 재구성 |
| 추가 LLM 호출 비용 | 없음 | 없음 | 저장 경로의 consolidation에서 LLM 사용 가능(직렬화되어 처리량 제약) | 없음 |
| 예상 위험 / 실패 모드 | 중첩 제출이나 NamespaceLock 재획득 시 데드락, 다중 루프에서 대기 N배 | Semaphore 획득 순서 위반 시 교착, 같은 파일 동시 수정 충돌 미감지 | 큐 적체, read-your-writes 위반, `drain_writes` 누락 시 유실 | reducer 누락 필드의 조용한 손실, 순서 민감 reducer의 비직관적 결과 |

### 아키텍처 선택 가이드 (If-Then)

- **If** 도구가 동기 SDK 기반의 느린 블로킹 I/O이고(벡터 DB, 레거시 REST), 서버가 다중 워커로 뜬다면
  → **LightRAG식 리소스 전용 bounded 풀**을 도구(또는 외부 시스템)마다 둡니다. 절대 `asyncio` 기본 executor를 공유하지 마십시오.
- **If** 도구에 부작용(쓰기, 삭제, 결제, 배포)이 있고 사용자 interrupt가 잦다면
  → **쓰기만 uninterruptible**로 만들고, 커밋 성공 시에만 `on_committed`
콜백으로 후속 상태(히스토리 기록, 캐시 무효화)를 갱신합니다. 읽기 도구는 일반 취소를 허용해 interrupt 응답성을 지킵니다.
- **If** 모델에 돌려줄 결과 메시지의 순서가 `call_id` 순서와 일치해야 한다면(OpenAI/Anthropic 계열 tool-result 규약)
  → **실행은 병렬, 수거는 순서 보존 컬렉션**(Rust `FuturesOrdered`, Python에서는 `asyncio.gather`의 반환 순서나 인덱스 기반 슬롯 배열)을 씁니다. **완료 순서대로 append하지 마십시오.**
- **If** 병렬 도구들이 같은 상태 필드(메시지, 근거 목록, 점수)에 결과를 써야 한다면
  → **LangGraph식 reducer 선언 + 결정론적 정렬 키**로 apply 시점에 합칩니다. reducer가 없는 필드에는 병렬 쓰기를 금지하는 정적 검사(또는 런타임 assert)를 함께 둡니다.
- **If** 쓰기가 "읽고 → 비교 → 쓰기"(consolidation, dedup, upsert-merge) 구조라 원자성이 필요하고 쓰기 처리량은 낮다면
  → **CrewAI식 단일 워커 쓰기 큐**로 직렬화하고, 읽기 직전에는 `drain_writes()` 같은 배리어를 둬 read-your-writes를 확보합니다.
- **If** 세션 안에 비동기로 겹치는 관리 작업(설정 저장, MCP refresh, proxy 재빌드)이 많다면
  → **Codex식 목적별 Semaphore 분할 + 멱등적 재빌드**를 적용합니다. 동시에 **락 획득 순서 규약**을 문서로 고정합니다.
- **If** 어떤 도구들이 서로의 출력에 의존하는지 LLM 출력만으로는 알 수 없다면
  → **CrewAI `can_parallelize`처럼 의존성 그래프에서 병렬 후보를 계산**합니다. "모델이 한 번에 반환했다 = 독립"이라고 가정하지 마십시오.

> **하이브리드 결론:** 네 레포의 해법은 서로 대체재가 아니라 **층(layer)이 다른 보완재**입니다. 실무 정답은 대개 다음 형태입니다.
> `입장 제한(LightRAG)` + `경계 직렬화(Codex)` + `쓰기 직렬화(CrewAI)` + `결정론적 병합(LangGraph)`

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**시나리오: 쿠버네티스 장애 분석(SRE) 에이전트**

- 사용자가 "결제 API 레이턴시 급증 원인 찾아줘"라고 요청합니다.
- LLM은 한 턴에 평균 4~7개의 `tool_calls`를 반환합니다.
  - 읽기: `search_logs`(Elasticsearch, 동기 SDK), `query_metrics`(Prometheus HTTP), `get_traces`(Jaeger), `describe_pod`(kube API)
  - 쓰기: `annotate_incident`(인시던트 티켓에 메모 추가), `save_finding`(벡터 메모리에 발견 사항 저장)
- 제약 조건
  - Elasticsearch는 클러스터 공유 자원이라 **동시 쿼리 3개 이상이면 429**가 발생합니다.
  - 인시던트 티켓 API는 같은 티켓에 동시 PATCH 시 **마지막 쓰기만 남습니다.**
  - 온콜 엔지니어는 결과가 마음에 들지 않으면 자주 **중간 interrupt**를 겁니다.
  - 서버는 gunicorn 4 워커 × 워커당 이벤트 루프 1개로 운영됩니다.

### 5-2. 실험군 설계

| 실험군 | 구성 | 상한 | 순서 | 병합 / 취소 |
|---|---|---|---|---|
| **A. Baseline** | 모든 도구를 `for` 루프로 순차 `await` | 1 | 자연히 호출 순서 | 직접 append, 취소 시 즉시 중단 |
| **B. 무제한 병렬** | `asyncio.gather(*all_calls)` + 블로킹 SDK는 기본 executor(`run_in_executor(None, ...)`) | 무제한 | 완료 순서대로 히스토리에 append | 공유 상태 직접 쓰기, 일반 취소 |
| **C. 리소스별 bounded (LightRAG식)** | 외부 시스템마다 전용 `ThreadPoolExecutor(max_workers=k)` + 루프별 `Semaphore(k)`(ES는 k=2) | 리소스별 k | `gather` 반환 인덱스로 `call_id` 순서 복원 | 쓰기 도구는 `asyncio.shield` + 완료 대기, 커밋 후 콜백 |
| **D. 하이브리드** | C + 쓰기 도구는 단일 워커 쓰기 큐(CrewAI식) + 결과 병합은 reducer와 정렬 키 `(turn_id, call_index)` 기반(LangGraph식) + 턴 단위 단일 활성 경계(Codex식) | 리소스별 k + 턴 1개 | `call_index` 정렬 후 일괄 기록 | 쓰기 직렬화 + uninterruptible + read 직전 drain 배리어 |

### 5-3. 측정 지표

| 분류 | 지표 | 측정 방법 |
|---|---|---|
| 지연 | 턴 p50/p95 지연(초) | 첫 tool_call 디스패치 ~ 마지막 결과 기록까지 |
| 안정성 | 외부 API 429 발생률, 재시도 횟수 | 도구 래퍼에서 HTTP 상태 집계 |
| 격리 | **무관 작업 대기 시간** | 병렬 도구 실행 중 별도 루프에서 `UnifiedLock` 유사 lock 획득 지연, 로그인 해싱 지연 측정 |
| 순서 정확성 | `call_id` ↔ 결과 불일치율 | 히스토리 리플레이 후 tool_result의 `call_id` 순서와 원래 tool_calls 순서 비교 |
| 정합성 | 쓰기 유실률 | 같은 티켓에 N개 메모 병렬 추가 후 실제 남은 메모 수 / N |
| 취소 안전성 | 고아 lock·유령 쓰기 발생 수 | 무작위 시점 interrupt 1,000회 주입(카오스 테스트) 후 lock 상태와 쓰기 로그 검사 |
| 재현성 | 동일 입력 재실행 시 상태 해시 일치율 | 녹화된 도구 응답(지연은 무작위화)으로 20회 재실행 |
| 품질 | 원인 분석 정답률 | 과거 인시던트 50건의 정답 RCA 대비 LLM-as-judge + 사람 검수 |

### 5-4. 검증 가설

- **H1 (지연):** C와 D는 A 대비 턴 p95 지연을 **50% 이상** 줄인다. B는 p50은 가장 빠르지만, 429 재시도 때문에 p95는 C보다 나쁘다.
- **H2 (격리):** B에서는 병렬 SDK 호출이 기본 executor를 점유해 무관 lock 획득 지연이 **수 초 단위로 튀고**, C/D에서는 기준선(A) 대비 유의미한 증가가 없다.
- **H3 (순서):** B는 `call_id` 불일치율이 0보다 크고, 이 불일치가 있는 턴에서 RCA 정답률이 하락한다. A/C/D는 불일치율 0%다.
- **H4 (정합성):** 티켓 병렬 쓰기 유실률은 B, C에서 0보다 크고, 쓰기 큐를 둔 D에서만 0%다. → "상한만으로는 같은 자원에 대한 쓰기 정합성이 해결되지 않는다"는 것을 확인한다.
- **H5 (취소):** 카오스 테스트에서 B는 고아 lock 또는 유령 쓰기가 최소 1회 이상 발생하고, shield와 완료 대기를 적용한 C/D는 0회다.
- **H6 (재현성):** 상태 해시 일치율은 D가 100%, 나머지 병렬 실험군은 100% 미만이다.

> **판정 규칙:** D가 지연 면에서 C보다 10% 이상 느리면, 쓰기 큐 적체가 원인인지 먼저 분리 측정합니다(쓰기 도구 비율별 실험). 쓰기 비율이 낮은 워크로드라면 C + 순서 복원만으로 충분하다는 결론도 유효한 결과입니다.

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **도구 간 숨은 의존성:** 모델이 한 턴에 `create_branch`와 `push_commit`을 함께 반환하는 경우처럼, **동시에 반환되었지만 논리적으로는 순차**인 호출이 있습니다. 병렬 실행 시 후자가 먼저 끝나 실패합니다. 도구 메타데이터에 `depends_on` 또는 `side_effect_scope`를 선언하고, CrewAI `can_parallelize`처럼 그래프에서 병렬 가능 여부를 계산해야 합니다.
- **같은 자원에 대한 병렬 쓰기:** Codex의 `SharedTurnDiffTracker`에서 미해결로 남긴 것처럼, 두 도구가 같은 파일이나 같은 티켓을 동시에 수정하면 상한과 순서 보장만으로는 충돌을 막지 못합니다. 자원 키 단위의 keyed lock(LightRAG의 keyed lease와 유사)이나 쓰기 큐가 필요합니다.
- **다중 이벤트 루프 × 프로세스 단위 풀:** LightRAG 단점에서 본 것처럼 세마포어는 루프 단위, 풀은 프로세스 단위입니다. 루프가 늘면 실제 대기열도 늘어납니다. 외부 API rate limit은 **프로세스 경계를 넘어 클러스터 전역**이므로, 분산 토큰 버킷(Redis 등)이 별도로 필요합니다.
- **uninterruptible 쓰기의 무한 대기:** 쓰기를 취소 불가로 만들면 SDK 호출이 멈출 때 interrupt도 함께 멈춥니다. 반드시 **SDK 레벨 타임아웃**을 같이 걸어야 하고, 타임아웃 후 실제 커밋 여부를 확인하는 보정(idempotency key 조회) 경로가 있어야 합니다.
- **순서 민감 reducer와 정렬 키 불일치:** LangGraph의 정렬 기준은 `task_path`/`task_id`이지 LLM 호출 순서가 아닙니다. "먼저 호출된 도구의 결과가 앞에 와야 한다"는 요구가 있다면, 정렬 키에 `call_index`를 직접 포함시켜야 합니다.

### 6-2. 프로덕션 체크리스트

1. **[ ] 블로킹 SDK 호출이 기본 executor를 쓰지 않는가?** 외부 시스템마다 전용 bounded 풀과 동일 크기의 세마포어가 있고, 풀 크기가 해당 시스템의 rate limit 이하로 설정되어 있는지 확인합니다.
2. **[ ] tool_result가 `call_id` 순서로 기록되는가?** 히스토리 기록 코드에 "완료 순서 append"가 없는지 리뷰하고, 무작위 지연을 주입한 테스트로 순서를 검증합니다.
3. **[ ] 병렬 쓰기가 가능한 모든 상태 필드에 병합 전략이 선언되어 있는가?** reducer 없는 필드(LastValue 성격)에 같은 슈퍼스텝에서 두 번 이상 쓰는 경로를 탐지하는 assert나 린트를 둡니다.
4. **[ ] 쓰기 도구는 취소에 안전한가?** `asyncio.shield`(또는 동등 장치)와 완료 대기, 커밋 후 콜백, SDK 타임아웃, idempotency key가 모두 갖춰졌는지 카오스 테스트(무작위 interrupt)로 확인합니다.
5. **[ ] 락 획득 순서와 중첩 제출 금지 규약이 문서화되어 있는가?** Codex처럼 Semaphore가 여러 개이거나 LightRAG처럼 "제출된 callable 내 중첩 제출 금지" 불변식이 있다면, 런타임 디버그 모드에서 위반 시 즉시 예외를 던지도록 합니다.

### 6-3. 남은 한계

- 이 장에서 분석한 네 레포 중 **병렬 도구 호출의 전역 동시성 상한값**을 코드로 명시한 곳은 LightRAG(`DEFAULT_MAX_ASYNC = 4`, `MILVUS_SUBMIT_LIMIT`)뿐입니다. Codex와 LangGraph의 상한 메커니즘은 제공된 코드 범위에서 확인되지 않았습니다.
- Codex의 `FuturesOrdered` 사용은 import 근거에 기반한 **추정**입니다. 실제 결과 수거 경로는 추가 확인이 필요합니다.
- 네 레포 모두 **도구 간 의미적 충돌**(서로 모순된 결과를 낸 두 도구)을 해결하지는 않습니다. 이는 동시성이 아니라 추론 계층의 문제이며, 이후 장의 검증(Verification) 주제와 연결됩니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "도구 호출을 병렬화하면서 `asyncio.Semaphore(10)` 하나를 전역으로 걸었습니다. 무엇이 문제일 수 있나요?"

**모범 사고 흐름:**
- **상한의 단위가 틀렸다는 점부터 짚습니다.** 전역 세마포어 하나는 "전체 동시 수"만 제한합니다. 그래서 느린 Elasticsearch 호출 10개가 슬롯을 모두 차지하면, 빠른 kube API 호출까지 함께 막힙니다(head-of-line blocking). 리소스별 상한으로 나눠야 합니다.
- **세마포어와 실행 자원을 분리해서 봅니다.** 세마포어가 있어도 블로킹 SDK를 기본 executor에 던지면 스레드풀은 다른 작업과 공유됩니다. LightRAG 주석이 지적하듯 lock 획득이나 인증 같은 무관한 작업이 굶습니다. 그래서 **"세마포어 크기 = 전용 풀 워커 수"**로 맞춥니다.
- **스코프 문제를 말합니다.** `asyncio.Semaphore`는 이벤트 루프 단위입니다. gunicorn 4 워커라면 실제 동시 호출은 40개입니다. 외부 rate limit 기준으로는 분산 rate limiter가 필요합니다.
- **트레이드오프:** 리소스별로 나눌수록 튜닝할 값과 운영 복잡도가 늘어납니다. 그래서 보통 "rate limit이 있는 외부 시스템"만 분리하고, 나머지는 공용 상한으로 묶는 절충을 택합니다.

### Q2. "결과 순서를 보장하려면 그냥 순차 실행하면 되지 않나요? 왜 굳이 병렬 + 순서 복원을 하나요?"

**모범 사고 흐름:**
- **순서 보장에는 두 종류가 있다고 구분합니다.** "실행 순서"와 "기록(apply) 순서"는 다릅니다. 모델이 요구하는 것은 기록 순서, 즉 tool_result가 `call_id`와 정확히 짝지어지는 것입니다. 실행 순서까지 맞출 필요는 없습니다.
- **두 가지 구현을 예로 듭니다.** Codex(추정)는 `FuturesOrdered`로 수거 시점에, LangGraph는 `writes_sort_key`로 apply 시점에 순서를 강제합니다. 둘 다 **실행은 비결정, 반영은 결정론**이라는 같은 원리입니다.
- **예외를 덧붙입니다.** 도구 간 실제 의존성이 있으면 실행 순서도 중요해집니다. 이때는 순차 실행이 아니라 의존성 그래프 기반 위상 정렬로 "병렬 가능한 묶음"만 병렬화합니다(CrewAI `can_parallelize`).
- **트레이드오프:** 순서 복원 방식은 가장 느린 도구가 끝날 때까지 모든 결과 기록을 기다려야 합니다. 그래서 스트리밍 UX(빠른 결과 먼저 보여 주기)와 충돌합니다. 대응책은 **UI에는 완료 순서로 스트리밍하고, 모델 히스토리에는 호출 순서로 기록**하는 이중 경로입니다.

### Q3. "사용자가 interrupt를 걸었을 때 실행 중인 도구들을 모두 즉시 취소하는 게 맞나요?"

**모범 사고 흐름:**
- **읽기와 쓰기를 분리합니다.** 읽기는 즉시 취소해도 부작용이 없으니 응답성을 우선합니다. 쓰기는 다릅니다. 호출자 코루틴이 취소되어도 SDK 스레드나 원격 요청은 계속 살아 있을 수 있습니다. 이 상태에서 lock을 놓으면 LightRAG docstring이 경고하듯 **다른 writer의 데이터를 지우는 유령 쓰기**가 생깁니다.
- **해법:** 쓰기는 shield하고 완료까지 기다린 뒤 취소를 전파합니다. 커밋에 성공했을 때만 후속 상태를 갱신(`on_committed`)합니다. lock 획득 자체도 취소에 안전해야 합니다. 취소된 뒤 executor가 lock을 잡으면 콜백이 즉시 반환해 고아 lock을 막습니다.
- **트레이드오프:** uninterruptible 구간은 interrupt 지연을 늘립니다. SDK가 멈추면 무한 대기가 됩니다. 그래서 반드시 타임아웃과 idempotency key를 함께 써서 "취소 불가하지만 유한한" 구간으로 만듭니다.
- **추가 포인트:** 히스토리에는 취소된 호출에 대해서도 `call_id`에 대응하는 결과(예: `"cancelled"`)를 넣어야 합니다. 그렇지 않으면 다음 턴에서 API가 짝 없는 tool_call 오류를 낼 수 있습니다.

### Q4. "병렬 노드가 같은 상태 필드에 쓸 때, 락으로 막는 것과 reducer로 합치는 것 중 무엇을 택하겠습니까?"

**모범 사고 흐름:**
- **연산의 성질로 판단합니다.** 결과가 **결합(associative)·누적형**(메시지 추가, 리스트 합치기, 카운트 합산)이라면 reducer가 낫습니다. 락 없이 병렬성을 그대로 유지하면서, 정렬 키로 재현성까지 얻습니다(LangGraph).
- **"읽고 → 판단 → 쓰기" 형태라면** 락이나 직렬화가 필요합니다. 예를 들어 기존 기억과 비교해 병합하는 consolidation은 이전 값에 의존하는 판단이 들어가므로 reducer로 표현하기 어렵습니다. CrewAI가 단일 워커 쓰기 풀을 택한 이유입니다.
- **함정 두 가지를 짚습니다.**
  - reducer는 opt-in이라 누락된 필드는 LastValue로 **조용히 손실**됩니다.
  - 락 방식은 프록시로 감싸는 순간 타입 투명성이 깨질 수 있습니다(CrewAI PR #4420의 `isinstance` 문제).
- **결론형 답변:** "기본은 reducer로 병렬성을 보존하고, 이전 상태 기반 판단이 필요한 필드만 단일 writer로 직렬화하겠습니다. 그리고 reducer 없는 필드에 대한 병렬 쓰기를 탐지하는 가드를 CI에 넣겠습니다." 이렇게 **층을 나눈 하이브리드**로 답하는 것이 시니어다운 답입니다.
