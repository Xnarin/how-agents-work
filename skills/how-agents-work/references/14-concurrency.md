---
chapter: "14"
title: "Concurrency — 실전 설계 플레이북"
repos: [lightrag, codex, crewai, langgraph]
---

# Chapter 14. Concurrency — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** **실행은 병렬로 하되 반영은 결정론적으로(Parallel Execute, Deterministic Apply)** 처리합니다. 동시성 상한은 리소스 단위로, 쓰기는 "병합 / DB 제약 / 단일 작성자" 중 하나로 정합성을 확보합니다. 취소 시에도 쓰기는 끝까지 마칩니다.

네 레포의 해법은 서로를 대체하지 않습니다. 각각 다른 층을 맡으므로 겹쳐서 씁니다.

| 층 (Layer) | 담당 레포 | 역할 |
|---|---|---|
| Admission | LightRAG | 리소스별 bounded pool |
| Boundary | Codex | single active turn + 목적별 Semaphore |
| Write | CrewAI | single-writer queue |
| Merge | LangGraph | reducer + `writes_sort_key` |
| Storage | LightRAG | canonical key + unique index |

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 도구가 동기 SDK 기반의 블로킹 I/O(벡터 DB, 레거시 REST)이고 서버가 다중 워커 | **Per-Resource Bounded Executor**: 전용 `ThreadPoolExecutor(k)`에 크기가 같은 루프별 `Semaphore(k)`를 둡니다. | LightRAG `MILVUS_SUBMIT_LIMIT` 전용 풀. 기본 executor는 "무제한 큐 + UnifiedLock·로그인 해싱과 공유"라서 기각했습니다. | `run_in_executor(None, …)` + `gather(*all)`: 무관한 lock 획득까지 굶고 429가 연쇄로 터집니다. 전역 `Semaphore(10)` 하나만 두면 head-of-line blocking이 생깁니다. |
| **If** tool_result를 모델에 `call_id` 순서대로 돌려줘야 함 | **Ordered Collection**: 병렬로 실행하고, 수거는 입력 순서를 따릅니다(`FuturesOrdered`, `gather` 반환 순서, 인덱스 슬롯). | Codex `turn.rs`의 `FuturesOrdered` import(사용 본문 미확인, 추정)와 single active turn | 완료 순서대로 append하면 결과가 엉뚱한 호출과 짝지어집니다. |
| **If** 병렬 노드가 같은 상태 필드에 쓰고 연산이 누적·결합형 | **Reducer + Deterministic Sort Key**: `Annotated[list, reducer]`로 선언하고 apply 시점에 정렬합니다. | LangGraph `BinaryOperatorAggregate` + `writes_sort_key(task_path, task_id, idx)`로 replay 재현성을 확보합니다. | reducer를 빠뜨리면 `LastValue`로 처리됩니다(다중 write 시 덮어쓰기인지 예외인지는 미확인). 순서가 LLM 호출 순서라고 가정하는 것도 피합니다. |
| **If** 다중 프로세스가 같은 외부 엔티티·엣지를 upsert | **Canonical Key + DB Unique Constraint**를 최종 심판으로 둡니다. keyed lock은 RMW 구간 최적화용입니다. | LightRAG `(edge_lo, edge_hi)` compound unique, `_DUPLICATE_KEY_CODE = 11000`, PR #3103 리뷰에서 요구한 쓰기 시점 정규화 | check-then-insert와 앱 락만으로 정확성을 보장하려는 설계, `"A|B"` 같은 구분자 결합 ID |
| **If** "읽고→LLM 비교→병합" 쓰기, 쓰기 빈도가 낮음, 단일 프로세스 | **Single-Writer Queue** + 읽기 직전 drain barrier | CrewAI `_save_pool = ThreadPoolExecutor(max_workers=1)` + `drain_writes()` + 동기 폴백 | 세밀한 락을 직접 설계하는 방식. 다중 프로세스에서 직렬화를 맹신하는 것 |
| **If** 쓰기 도구가 있고 interrupt가 잦음 | **Asymmetric Cancellation**: 읽기는 즉시 취소, 쓰기는 `shield`로 완료까지 기다린 뒤 `on_committed`를 실행합니다. | LightRAG `run_in_milvus_executor_uninterruptible`, `UnifiedLock` shield + 완료 콜백 해제 | 쓰기를 즉시 취소하는 방식. 유령 쓰기와 고아 lock으로 인한 전 프로세스 데드락을 부릅니다. |

**보조 규칙**
- **If** 설정 저장, MCP refresh, proxy 재빌드가 비동기로 겹친다면 → Codex처럼 **목적별 Semaphore**를 두고, 증분 패치 대신 **현재 상태로부터 멱등 재빌드(idempotent rebuild)** 합니다.
- **If** 같은 파일을 병렬 도구가 수정할 수 있다면 → 네 레포 모두 완결된 해법이 없습니다. 다음 세 단계로 직접 설계합니다.
  - 계획 단계에서 경로가 겹치는 호출을 병렬 대상에서 제외
  - 내용 해시 CAS(실패 시 모델이 재생성)
  - 정렬된 경로 단위 keyed lock

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **LightRAG (상한 + 취소 안전성)**
  - 상수: `DEFAULT_MAX_ASYNC = 4`, `DEFAULT_MAX_PARALLEL_INSERT = 3`, `MILVUS_SUBMIT_LIMIT`(풀 워커 수 = 루프별 세마포어 크기)
  - 교훈: 공유 기본 executor도, 단일 워커(`run_in_storage_io`)도 기각했습니다. 정답은 리소스별 bounded 풀이었습니다. 쓰기는 uninterruptible로 처리합니다.
  - 근거: [milvus_impl.py L131-L172](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/milvus_impl.py#L131-L172)
- **LightRAG (고아 lock 방지)**
  - 패턴: `run_in_executor(lock.acquire)`를 `asyncio.shield`로 감싸고, 취소 후 lock이 잡히면 완료 콜백이 즉시 반환합니다.
  - 교훈: 이 처리가 없으면 "소유자 없는 lock으로 모든 프로세스가 데드락"에 빠집니다.
  - 상수: keyed lease 폴링 `_KEYED_LEASE_POLL_BASE = 0.02`부터 `_KEYED_LEASE_POLL_MAX = 0.5`초까지
  - 근거: [shared_storage.py L255-L290](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/shared_storage.py#L255-L290)
- **LightRAG (저장소 충돌, PR #3103)**
  - 패턴: 무방향 엣지를 `sorted`해 `(edge_lo, edge_hi)`로 만들고 unique index를 겁니다. 경합하면 두 번째 삽입이 11000으로 거부됩니다.
  - PR #3103: 리뷰어가 **쓰기 시점 정규화**를 요구했습니다. 정규화는 SQL `LEAST/GREATEST`가 아닌 Python `min/max`로 하고, deadlock/serialization 오류는 재시도합니다.
  - 상수: bulk 상한 `16MB` / `128 records`
  - 근거: [mongo_impl.py L170-L183](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/kg/mongo_impl.py#L170-L183)
- **LangGraph (결정론적 병합)**
  - 패턴: `writes_sort_key(task_path, task_id, idx)` 순서로 reducer를 적용합니다.
  - docstring 원문: replay saver도 같은 키로 정렬해야 합니다. 그러지 않으면 "order-sensitive reducer rebuilds a different value".
  - 근거: [checkpoint/base L193-L204](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L193-L204)
- **CrewAI (단일 작성자, PR #4420)**
  - 패턴: `max_workers=1` 쓰기 풀, `_reset_lock(RLock)` 아래에서 submit, `contextvars.copy_context()`, 풀 종료 시 `RuntimeError` → 동기 폴백
  - PR #4420: `LockedListProxy`/`LockedDictProxy`가 `isinstance` 검사에 실패해 list/dict를 상속하도록 바꿨습니다. 교훈은 **동시성 래퍼는 타입이 투명해야 한다**는 것입니다.
  - 근거: [unified_memory.py L302-L320](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L302-L320)
- **Codex CLI (경계 직렬화)**
  - 원칙: "A session has at most 1 running task at a time"
  - 목적별 Semaphore: `thread_settings_persistence`, `managed_network_proxy_refresh_lock`(매 사이클 현재 `SessionState`에서 재빌드), `mcp_refresh`(이미 캡처된 호출은 막지 않음)
  - 승인 맵은 `Weak` 참조로 수명을 분리합니다.
  - 근거: [session.rs L76-L138](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L76-L138)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager

class BoundedResource:
    """LightRAG식: 리소스 전용 풀 + 같은 크기의 루프별 세마포어. 기본 executor는 공유하지 않는다."""
    def __init__(self, name: str, limit: int):
        self.pool = ThreadPoolExecutor(max_workers=limit, thread_name_prefix=name)
        self.limit, self._sems = limit, {}
    def _sem(self) -> asyncio.Semaphore:  # Semaphore는 루프 단위. 루프 N개면 대기열도 N배 (전역 rate limit은 Redis 등 별도)
        return self._sems.setdefault(id(asyncio.get_running_loop()), asyncio.Semaphore(self.limit))
    async def read(self, fn, *a):  # 읽기: 일반 취소 허용 (interrupt 응답성 우선)
        async with self._sem():
            return await asyncio.get_running_loop().run_in_executor(self.pool, fn, *a)
    async def write(self, fn, *a, on_committed=None, drain_timeout=30.0):
        async with self._sem():  # 쓰기: 취소돼도 SDK 완료까지 대기해 유령 쓰기를 막는다
            fut = asyncio.get_running_loop().run_in_executor(self.pool, fn, *a)
            try:
                res = await asyncio.shield(fut)
            except asyncio.CancelledError:
                res = await asyncio.wait_for(fut, drain_timeout)  # 무한 대기 방지. SDK 자체 timeout과 idempotency key도 필수
                on_committed and on_committed(res)
                raise  # 커밋을 확정한 뒤에 취소를 전파한다
            on_committed and on_committed(res)  # 커밋 성공 시에만 후속 상태를 갱신
            return res

async def run_tool_calls(calls: list[dict], registry: dict) -> list[dict]:
    async def one(c):
        try:
            return {"call_id": c["id"], "content": await registry[c["name"]](**c["args"])}
        except asyncio.CancelledError:  # 짝 없는 tool_call은 다음 턴 API 오류를 부른다
            return {"call_id": c["id"], "content": "cancelled"}
        except Exception as e:
            return {"call_id": c["id"], "content": f"error: {e}"}
    # gather 반환 순서 = 입력 순서 = call_id 순서. 완료 순서 append 금지 (UI 스트리밍은 별도 경로)
    return await asyncio.gather(*(one(c) for c in calls))

_locks: dict[str, asyncio.Lock] = {}
@asynccontextmanager
async def keyed_locks(*keys: str):
    held = []
    try:
        for k in sorted(set(keys)):  # 정렬 획득으로 순서 역전 데드락 방지. 요청·정규화 철자 둘 다 넣는다
            lk = _locks.setdefault(k, asyncio.Lock()); await lk.acquire(); held.append(lk)
        yield
    finally:
        for lk in reversed(held): lk.release()

def edge_key(a: str, b: str) -> tuple[str, str]:
    return tuple(sorted((a, b)))  # (A,B)==(B,A). DB에는 두 필드 + compound unique (구분자 결합 ID 금지)

def apply_writes(state: dict, writes: list[tuple], reducers: dict) -> dict:
    """LangGraph식: writes=(task_path, task_id, idx, key, value). 완료 순서와 무관하게 정렬 후 적용한다."""
    seen = set()
    for *_, key, val in sorted(writes, key=lambda w: w[:3]):
        if key in reducers:
            state[key] = reducers[key](state.get(key), val)
        elif key in seen:  # reducer 없는 필드에 다중 write: 조용한 손실 대신 즉시 실패
            raise ValueError(f"concurrent write to non-reducer key: {key}")
        else:
            state[key] = val; seen.add(key)
    return state
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **Executor 격리:** 블로킹 SDK 호출이 기본 executor를 쓰지 않는지 확인합니다. 외부 시스템마다 전용 풀과 같은 크기의 세마포어를 두고, 크기는 해당 시스템의 rate limit 이하로 잡습니다. 다중 워커라면 분산 rate limiter를 추가합니다.
- [ ] **결과 순서:** 히스토리 기록이 `call_id` 순서인지 확인합니다. 무작위 지연을 주입한 테스트로 불일치율 0%를 검증하고, 취소된 호출에도 placeholder 결과를 넣습니다.
- [ ] **병렬 쓰기 필드:** fan-out 노드가 쓰는 상태 키를 모두 나열하고, 각 키에 reducer가 있는지 CI에서 검사합니다. 외부 저장소는 쓰기 시점 정규화 키에 unique 제약을 걸고, 중복 키 오류는 정상적인 경합 신호로 처리합니다(재조회 후 병합).
- [ ] **취소 카오스 테스트:** interrupt를 무작위로 1,000회 주입해 고아 lock 0건, 유령 쓰기 0건을 확인합니다. uninterruptible 구간에는 SDK timeout과 idempotency key를 둡니다. 검증과 LLM 호출은 락 밖에서 수행합니다.
- [ ] **Drain 및 락 규약:** 단일 작성자 큐는 정합성이 필요한 읽기 직전(리포트 생성, 세션 종료)에 `drain_writes()`를 강제하고, 큐 적체 길이를 메트릭으로 노출합니다. Semaphore를 여러 개 쓴다면 획득 순서와 중첩 제출 금지 규약을 문서화하고, 디버그 모드에서 위반 시 예외를 던지게 합니다.
