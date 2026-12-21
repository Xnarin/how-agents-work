---
repo_id: "langgraph"
title: "LangGraph"
github: "langchain-ai/langgraph"
commit_sha: "88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e"
chapters: ["07", "09", "14", "15", "06"]
---

# LangGraph 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph)
- **분석 기준 커밋:** [`88bcebd3ffcc`](https://github.com/langchain-ai/langgraph/tree/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e)

## 핵심 아키텍처 요약
LangGraph는 Pregel 계산 모델을 기반으로 한 상태 그래프 실행 엔진으로, 노드(PregelNode)가 채널(Channel)을 통해 상태를 읽고 쓰는 슈퍼스텝(superstep) 방식으로 실행된다. PregelLoop가 핵심 실행 루프를 담당하며, 각 스텝마다 체크포인터(BaseCheckpointSaver)를 통해 상태를 영속화하여 중단/재개 및 타임트래블을 지원한다. interrupt/resume 메커니즘은 INTERRUPT 채널 상수를 통해 구현되며, 사람의 개입(HITL)이나 승인 게이트를 그래프 실행 흐름 안에 자연스럽게 삽입할 수 있다. 병렬 실행은 asyncio와 concurrent.futures를 조합해 처리하며, BinaryOperatorAggregate(reducer) 패턴으로 병렬 노드의 상태 충돌을 해결한다. DeltaChannel, Durability 모드, CachePolicy 등 세밀한 제어 옵션을 통해 성능과 신뢰성을 균형 있게 조율한다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `PregelLoop (SyncPregelLoop / AsyncPregelLoop)` | 그래프의 핵심 실행 루프. 슈퍼스텝 단위로 태스크를 준비·실행·체크포인트 저장을 반복하며, interrupt/resume, 재귀 한도, durability 모드를 관리한다. | [_loop.py](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py) |
| `BaseCheckpointSaver / InMemorySaver` | 체크포인트 영속화 추상 기반 클래스 및 인메모리 구현체. thread_id 기반으로 상태 스냅샷을 저장·조회하며, 타임트래블과 재개를 가능하게 한다. | [__init__.py](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py) |
| `StateGraph / CompiledStateGraph` | 사용자가 노드와 엣지를 선언적으로 정의하는 빌더 클래스. compile() 호출 시 Pregel 실행 엔진으로 변환되며, reducer 어노테이션으로 상태 병합 전략을 지정한다. | [state.py](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/graph/state.py) |
| `Pregel (main.py)` | 컴파일된 그래프의 실행 진입점. invoke/stream/astream 등 공개 API를 제공하고, PregelLoop를 초기화하며 interrupt_before/after, durability, retry_policy 등 실행 옵션을 조율한다. | [main.py](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/main.py) |
| `JsonPlusSerializer` | 체크포인트 직렬화/역직렬화 담당. ormsgpack 기반으로 동작하며, 허용 모듈 allowlist와 pickle 폴백을 통해 보안과 호환성을 균형 있게 제공한다. | [jsonplus.py](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/serde/jsonplus.py) |
| `task / entrypoint (func API)` | 함수형 API로 태스크와 워크플로우를 정의하는 데코레이터. 병렬 실행을 위한 Future 반환, retry_policy, cache_policy, timeout을 지원한다. | [__init__.py](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/func/__init__.py) |
| `_TimedAttemptScope / RetryPolicy` | 노드/태스크 실행의 타임아웃(run_timeout, idle_timeout)과 재시도 정책을 관리. 진행 신호(heartbeat, LangChain 콜백)로 idle timeout을 갱신하고, 취소 시 writes를 직렬화로 보호한다. | [_retry.py](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_retry.py) |

## 추출된 핵심 메커니즘

### [Ch.07] 체크포인터 기반 슈퍼스텝 영속화와 타임트래블 재개
PregelLoop는 매 슈퍼스텝 완료 후 BaseCheckpointSaver를 통해 채널 상태 스냅샷을 thread_id + checkpoint_id 키로 저장한다. 재실행 시 특정 checkpoint_id를 config에 지정하면 해당 시점의 상태에서 정확히 재개(resume)하거나, 다른 경로를 탐색하는 타임트래블이 가능하다. Durability 모드('sync'/'async'/'exit')로 영속화 시점을 조절해 성능과 안전성을 균형 있게 제어한다.

**동작 흐름:**
- 1. graph.invoke(input, config={'configurable': {'thread_id': 'T1'}}) 호출
- 2. PregelLoop.__enter__: checkpointer.get_tuple(config)로 최신 CheckpointTuple 로드
- 3. 슈퍼스텝 실행 후 create_checkpoint()로 Checkpoint 생성 → checkpointer.put() 저장
- 4. 타임트래블: config에 'checkpoint_id' 지정 → 해당 스냅샷에서 channels_from_checkpoint()로 채널 복원
- 5. DeltaChannel은 ancestor walk로 델타 writes를 재조합해 전체 값 복원

**핵심 파라미터/상수:** `CONFIG_KEY_CHECKPOINT_ID: 특정 시점 재개를 위한 config 키`, `CONFIG_KEY_CHECKPOINT_NS: 서브그래프 네임스페이스 격리 키`, `Durability: 'sync' | 'async' | 'exit' (영속화 시점 제어)`, `CheckpointMetadata.source: 'input' | 'loop' | 'update' | 'fork'`, `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT: DeltaChannel ancestor walk 상한 (기본 5000, env 설정 가능)`

**실제 구현 코드:**
- [__init__.py (L101-L155)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L101-L155) — `Checkpoint, CheckpointTuple`: 체크포인트 데이터 구조 정의. channel_values, channel_versions, versions_seen으로 상태 스냅샷 구성
- [_loop.py (L175-L282)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L175-L282) — `PregelLoop`: 루프 상태 관리 필드 정의. _delta_write_futs, _exit_delta_writes, _stored_delta_writes 등 DeltaChannel 영속화 조율
- [types.py (L100-L106)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/types.py#L100-L106) — `Durability`: 영속화 시점 제어 타입. 'sync'/'async'/'exit' 세 가지 모드

- 📌 **개발자 직접 근거:** PR #8548 본문: 'The first checkpoint of a new branch snapshots the delta channels its base has pending writes for, so the walk stops inside the branch.' / _loop.py L229-244 주석: 'a checkpoint never becomes durable before the writes that produced it. If a write or the previous save failed, the save fails too'
- 🧠 **AI 코드 추론:** DeltaChannel의 ancestor walk 방식은 전체 스냅샷 대비 저장 공간을 절약하지만, 브랜치 분기 시 writes 귀속 추적이 복잡해지는 트레이드오프가 있다 / Durability='exit' 모드는 단기 실행 그래프에서 불필요한 중간 체크포인트 저장을 생략해 성능을 높이지만, 중간 크래시 시 전체 재실행이 필요하다

### [Ch.09] INTERRUPT 채널 기반 실행 중단과 상태 수정 후 재개(HITL)
LangGraph는 INTERRUPT 상수 키를 가진 특수 채널을 통해 그래프 실행을 임의 지점에서 중단하고 사람의 피드백을 기다린다. interrupt_before/interrupt_after 옵션으로 특정 노드 전후에 자동 중단 게이트를 설정하거나, 노드 내부에서 interrupt() 함수를 직접 호출해 세밀한 제어가 가능하다. 재개 시 update_state()로 상태를 수정하거나 Command 객체로 다음 경로를 지정한 뒤 동일 thread_id로 재호출하면 중단 지점 이후부터 실행이 이어진다.

**동작 흐름:**
- 1. graph.compile(interrupt_before=['node_A']) 또는 노드 내 interrupt(value) 호출
- 2. PregelLoop.tick(): should_interrupt() 검사 → GraphInterrupt 예외 발생
- 3. 체크포인터가 INTERRUPT 채널 write를 포함한 체크포인트 저장
- 4. 사람이 graph.update_state(config, values) 또는 Command(resume=value)로 상태 수정
- 5. 동일 thread_id로 graph.invoke(None, config) 재호출 → CONFIG_KEY_RESUMING=True로 중단 지점 이후 재개
- 6. GraphResumeEvent 콜백 발생 → 이후 정상 실행 계속

**핵심 파라미터/상수:** `INTERRUPT: '__interrupt__' (채널 상수)`, `RESUME: '__resume__' (재개 신호 상수)`, `CONFIG_KEY_RESUMING: 재개 실행 여부 플래그`, `CONFIG_KEY_STRICT_RESUME: 엄격한 재개 검증 플래그`, `interrupt_before / interrupt_after: All | Sequence[str]`

**실제 구현 코드:**
- [types.py (L11-L15)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/serde/types.py#L11-L15) — `INTERRUPT, RESUME`: 인터럽트와 재개를 위한 특수 채널 상수 정의
- [_loop.py (L41-L65)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L41-L65) — `CONFIG_KEY_RESUMING, CONFIG_KEY_STRICT_RESUME, CONFIG_KEY_RESUME_MAP`: 재개 실행 제어를 위한 config 키 임포트. 루프가 재개 모드인지 판별하는 데 사용
- [main.py (L86-L92)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/main.py#L86-L92) — `INTERRUPT, CONFIG_KEY_CHECKPOINT_ID`: Pregel 실행 엔진에서 인터럽트 처리와 체크포인트 연동을 위한 상수 임포트

- 📌 **개발자 직접 근거:** types.py L100-106: Durability 타입 docstring에서 'sync'/'async'/'exit' 각 모드의 영속화 시점 명시 / _loop.py L193-194: interrupt_after, interrupt_before 필드가 PregelLoop 클래스 레벨에 명시적으로 선언
- 🧠 **AI 코드 추론:** INTERRUPT를 별도 채널 상수로 분리한 설계는 인터럽트 상태를 일반 채널 값과 동일한 체크포인트 메커니즘으로 영속화할 수 있게 해 구현 복잡도를 낮춘다 / interrupt_before/after를 컴파일 시점에 지정하는 방식은 런타임 오버헤드 없이 정적으로 중단 게이트를 삽입하지만, 동적 조건부 중단은 노드 내부 interrupt() 호출로만 가능하다

### [Ch.14] reducer 어노테이션과 BinaryOperatorAggregate로 병렬 상태 충돌 해결
StateGraph는 상태 필드에 Annotated[type, reducer_fn] 형태로 reducer 함수를 지정하면, 병렬로 실행된 여러 노드가 같은 필드에 쓴 값들을 BinaryOperatorAggregate 채널이 자동으로 집계한다. reducer가 없는 필드는 LastValue 채널로 처리되어 마지막 쓰기가 승리한다. 함수형 API의 @task 데코레이터는 Future를 반환해 asyncio.gather나 f.result() 패턴으로 병렬 실행을 자연스럽게 표현할 수 있다.

**동작 흐름:**
- 1. class State(TypedDict): messages: Annotated[list, add_messages] 형태로 reducer 선언
- 2. StateGraph._add_schema()가 Annotated 타입을 파싱해 BinaryOperatorAggregate 채널 생성
- 3. 병렬 노드들이 같은 슈퍼스텝에서 messages 필드에 각자 write
- 4. apply_writes()가 BinaryOperatorAggregate.update()를 호출해 reducer_fn으로 순차 집계
- 5. @task 함수형 API: futures = [my_task(x) for x in items] → [f.result() for f in futures]로 병렬 실행

**핵심 파라미터/상수:** `BinaryOperatorAggregate: reducer 함수를 보유한 채널 타입`, `LastValue: reducer 없는 필드의 기본 채널 (마지막 쓰기 승리)`, `writes_sort_key(task_path, task_id, idx): 병렬 태스크 writes 정렬 키`, `TASKS: '__pregel_tasks' (태스크 추적 채널 상수)`

**실제 구현 코드:**
- [state.py (L135-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/graph/state.py#L135-L204) — `StateGraph`: 상태 그래프 빌더. Annotated[type, reducer] 파싱으로 BinaryOperatorAggregate 채널 자동 생성
- [__init__.py (L193-L204)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L193-L204) — `writes_sort_key`: 병렬 태스크 writes의 결정론적 정렬 키. (task_path, task_id, idx) 튜플로 실행 순서 재현
- [__init__.py (L86-L94)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/func/__init__.py#L86-L94) — `_TaskFunction.__call__`: Future 반환으로 병렬 실행 표현. retry_policy, cache_policy, timeout을 _call_with_options에 위임

- 📌 **개발자 직접 근거:** checkpoint/base/__init__.py L193-204 docstring: 'Live execution applies a super-step's tasks in this order, so a saver that replays stored writes... must sort them by it too, or an order-sensitive reducer rebuilds a different value' / func/__init__.py L186-192 예시 코드: futures = [add_one_task(n) for n in numbers]; results = [f.result() for f in futures]
- 🧠 **AI 코드 추론:** writes_sort_key에서 task_id를 경로 해시로 사용하는 것은 병렬 태스크 간 일관된 순서를 보장하지만, 동일 경로의 태스크가 여러 번 실행될 때 충돌 가능성이 있다 / LastValue 채널을 기본값으로 두고 reducer를 opt-in 방식으로 설계한 것은 단순한 케이스의 사용성을 높이지만, 병렬 쓰기 시 데이터 손실을 사용자가 명시적으로 인지해야 하는 부담을 준다

### [Ch.15] CachePolicy와 Durability로 재시도·재개 시 중복 실행 방지
LangGraph는 노드/태스크 단위로 CachePolicy를 설정해 동일 입력에 대한 결과를 캐시하고, 재시도나 재개 시 외부 API 중복 호출을 방지한다. InMemoryCache는 threading.RLock으로 스레드 안전성을 보장하며, TTL 기반 만료를 지원한다. PregelLoop는 캐시 히트 시 노드 실행을 건너뛰고 저장된 writes를 직접 적용하며, INTERRUPT나 ERROR가 포함된 writes는 캐시하지 않아 오류 상태가 캐시되는 것을 방지한다.

**동작 흐름:**
- 1. @task(cache_policy=CachePolicy(ttl=300)) 또는 add_node(..., cache_policy=...) 로 캐시 설정
- 2. PregelRunner 실행 전 cache.get([(namespace, cache_key)])로 캐시 조회
- 3. 캐시 히트: 저장된 writes를 직접 apply_writes()에 적용, 노드 실행 생략
- 4. 캐시 미스: 노드 실행 후 _cacheable(writes) 검사 → INTERRUPT/ERROR 없으면 cache.set() 저장
- 5. Durability='exit': 그래프 종료 시점에만 체크포인트 저장으로 중간 단계 중복 저장 방지

**핵심 파라미터/상수:** `CachePolicy: 캐시 정책 타입 (ttl, key_func 포함)`, `CACHE_NS_WRITES: 캐시 네임스페이스 상수`, `_cacheable(): INTERRUPT/ERROR 포함 writes 캐시 제외 함수`, `InMemoryCache._lock: threading.RLock (스레드 안전 캐시 접근)`, `TTL: 캐시 만료 시간 (초 단위)`

**실제 구현 코드:**
- [_loop.py (L169-L172)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L169-L172) — `_cacheable`: INTERRUPT/ERROR 포함 writes를 캐시 대상에서 제외하는 필터 함수
- [__init__.py (L96-L106)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/func/__init__.py#L96-L106) — `_TaskFunction.clear_cache, aclear_cache`: 특정 태스크의 캐시를 선택적으로 무효화하는 메서드
- [__init__.py (L11-L53)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/cache/memory/__init__.py#L11-L53) — `InMemoryCache`: threading.RLock 기반 스레드 안전 인메모리 캐시. TTL 만료 처리 포함

- 📌 **개발자 직접 근거:** _loop.py L169-172 주석: 'A cache hit skips the node, so a cached error would skip it without raising: only a node that finished goes to the cache.'
- 🧠 **AI 코드 추론:** _cacheable() 함수가 INTERRUPT와 ERROR 두 가지만 제외하는 단순한 설계는 명확하지만, 부분 성공(일부 채널만 쓴 경우)에 대한 캐시 처리 정책이 불명확하다 / 캐시 키를 사용자 정의 함수(key_func)로 오버라이드 가능하게 한 것은 비결정론적 입력 문제를 사용자가 직접 해결할 수 있게 하는 실용적 설계다

### [Ch.06] recursion_limit과 TimeoutPolicy로 무한 루프 및 장기 실행 안전 종료
PregelLoop는 step 카운터와 stop 한도를 비교해 recursion_limit 초과 시 GraphRecursionError를 발생시켜 무한 루프를 방지한다. _TimedAttemptScope는 노드/태스크 단위로 run_timeout(벽시계 한도)과 idle_timeout(진행 신호 기반 갱신 한도)을 조합해 장기 실행을 제어하며, LangChain 콜백 이벤트나 runtime.heartbeat() 호출로 idle timeout을 갱신한다. 타임아웃 발생 시 NodeTimeoutError가 raise되고 RetryPolicy가 재시도 여부를 결정한다.

**동작 흐름:**
- 1. graph.compile(recursion_limit=25) 또는 config에 recursion_limit 지정
- 2. PregelLoop.tick(): step >= stop 조건 검사 → GraphRecursionError 발생
- 3. @task(timeout=TimeoutPolicy(run_timeout=30, idle_timeout=10, refresh_on='auto')) 설정
- 4. _TimedAttemptScope 생성: run_timeout asyncio.wait_for, idle_timeout wait_for_idle_timeout 병렬 실행
- 5. LangChain 콜백(_IdleProgressCallbackHandler) 또는 runtime.heartbeat()로 _last_progress 갱신
- 6. 타임아웃 초과 시 NodeTimeoutError → RetryPolicy.max_attempts 검사 후 재시도 또는 실패

**핵심 파라미터/상수:** `recursion_limit: 기본값 25 (config['recursion_limit'])`, `PregelLoop.step / PregelLoop.stop: 현재 스텝과 종료 한도`, `TimeoutPolicy.run_timeout: 벽시계 기반 절대 한도`, `TimeoutPolicy.idle_timeout: 마지막 진행 신호 이후 경과 시간 한도`, `TimeoutPolicy.refresh_on: 'auto' | 'heartbeat' (진행 신호 소스)`, `RetryPolicy.max_attempts: 최대 재시도 횟수`

**실제 구현 코드:**
- [_loop.py (L179-L181)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L179-L181) — `PregelLoop.step, PregelLoop.stop`: 현재 실행 스텝과 종료 한도 필드. tick()에서 step >= stop 조건으로 GraphRecursionError 발생
- [_retry.py (L124-L219)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_retry.py#L124-L219) — `_TimedAttemptScope`: run_timeout/idle_timeout 관리 클래스. _guard_send/stream/call로 취소 후 writes 직렬화 보호
- [_retry.py (L270-L308)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_retry.py#L270-L308) — `_IdleProgressCallbackHandler`: LangChain 콜백 이벤트를 idle timeout 갱신 신호로 변환. weakref로 scope 수명 관리

- 📌 **개발자 직접 근거:** _retry.py L124-137 docstring: 'Guarded writes are serialized with close() so cancelled background tasks cannot persist writes past the timeout boundary.' / func/__init__.py L162-169: timeout 파라미터 docstring에서 'Supported only for async tasks; sync tasks cannot be safely cancelled in-process' 명시
- 🧠 **AI 코드 추론:** _TimedAttemptScope가 send/stream/call을 각각 별도로 guard하는 설계는 취소 후 부분 writes가 체크포인트에 저장되는 것을 방지하지만, 콜백은 lock 외부에서 실행해 임의 사용자 코드의 데드락을 예방한다 / idle_timeout의 진행 신호를 LangChain 콜백 시스템에 연결한 것은 기존 LangChain 에코시스템과의 통합을 최대화하지만, LangChain을 사용하지 않는 순수 Python 노드는 heartbeat()를 명시적으로 호출해야 한다
