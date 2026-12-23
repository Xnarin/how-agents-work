---
title: "Case Study #1 — Agent Streaming & Tool-Call Reliability Lab"
---

# Case Study #1: 에이전트 스트리밍 & 도구 실행 안정성 검증

> 외부 개발자 피드백을 출발점으로, **스트림 절단 · 불완전 도구 인자 · 요청 충돌(`IDEMPOTENCY_CONFLICT`) · 멀티프로세스 경합 · 실제 OS 프로세스 강제 종료**를 로컬 환경(\$0, 유료 LLM API 호출 없음)에서 재현하고 JSONL 원장과 SQLite(`node:sqlite`) 원장을 동일 조건으로 비교 검증한 기술 기록입니다.  
> *(이 문서의 모든 수치는 로컬 모의 장애 주입 실험의 실측값이며, 실제 운영 환경의 장애율을 의미하지 않습니다.)*

---

## 1. 문제 발견 배경

### 외부 개발자 피드백
`docs/review-demo.md`에서 자체 하네스(`harness/lib/llm.mjs`)가 `message_stop` 없는 스트림을 성공으로 처리하던 결함을 공개한 뒤, 외부 개발자로부터 스트리밍·도구 실행 경계에서 반드시 검증해야 할 6개 케이스와 핵심 규칙을 피드백받았습니다.

> **핵심 규칙:** `success = explicit stop reason + valid parse`, never just *"the stream ended"*.
>
> 1. 텍스트 전송 중 연결 단절(`stop_reason` 없음) → 미완료 처리, 최종 답변 저장 금지
> 2. tool-call JSON 전송 중 단절 → 부분 인자 실행 금지, 완전 파싱 실패 시 거부
> 3. 도구 실행 후 결과 기록 전 단절 → 재시도 시 이중 실행 금지(원장 + 멱등성 키 검사)
> 4. 도구는 실행됐으나 모델이 결과를 못 봄 → 재실행 대신 저장 결과 Replay
> 5. 재시도에서 Attempt 1과 다른 도구를 요청 → Attempt 1 부수효과의 보상 여부 명시 결정
> 6. 재연결 후 중복·지연 청크 수신 → 이벤트 ID 기준 중복 제거

### 불완전한 스트림과 중복 도구 실행의 위험
에이전트 런타임에서 LLM 응답 스트림은 네트워크 경계 너머의 비결정적 출력이고, 도구 호출은 결제·이메일 발송·좌석 예약 같은 외부 부수효과(side effect)를 동반합니다. 스트림이 에러 없이 끝났다는 사실만으로 성공으로 간주하거나, 재시도 시 이전 실행 상태를 영속 원장에서 검증하지 않으면 **잘린 답변 저장, 잘못된 금액으로의 부분 인자 결제, 이중 결제·이중 이메일 발송, 고아 리소스 방치**로 이어집니다.

---

## 2. 기존 구현의 한계

피드백과 후속 교차 검증을 통해 기존 하네스(`harness/lib/llm.mjs`), 플레이북(`15`, `18`), 그리고 1차 JSONL 원장(`labs/01-stream-tool-reliability/ledger.mjs`)에서 다음 한계들이 확인되었습니다.

1. **`tool_call_id` 기반 중복 방지의 한계:**
   - 워커 재개에서는 같은 `tool_call_id`가 다시 들어오지만, **LLM 턴 자체를 재시도하면 모델이 새로운 `tool_call_id`를 발급**합니다. `tool_call_id`만 키로 쓰면 동일 비즈니스 요청이 2회 실행됩니다(`S3b`).
2. **요청 내용 충돌(`IDEMPOTENCY_CONFLICT`) 미검출:**
   - 1차 구현의 `planExecution`은 `executionKey`가 일치하면 도구 이름과 정규화된 인자를 대조하지 않고 기존 `DONE` 결과를 그대로 반환하거나 `PENDING` 복구를 수행했습니다. 같은 호출 ID `X`에 주문 A(100원) 이후 주문 B(200원)가 들어오면 주문 A의 성공 결과를 주문 B의 성공으로 오반환하는 결함이 재현되었습니다.
3. **인메모리 락의 범위 한계:**
   - `DurableLedger.withKeyLock`은 단일 Node.js 프로세스의 단일 인스턴스 내부 코루틴만 직렬화합니다. 같은 프로세스라도 동일한 JSONL 파일을 가리키는 `DurableLedger` 인스턴스를 두 개 미리 생성하면 각각 독립된 인메모리 `Map`을 갖기 때문에 비멱등 이메일 도구가 **2회 중복 발송**됩니다(`Baseline Limitation` 테스트로 고정).
4. **다중 프로세스 경합:**
   - 실제 워커 프로세스 5개를 `child_process.fork()`로 동시에 띄워 JSONL 원장에 경쟁시키면, 외부 멱등성 키가 없는 도구(`send_receipt_email`)는 **5회 모두 실행(중복 4회)**되고, 동일 `tool_call_id`의 서로 다른 5개 요청도 충돌 감지 없이 **5회 모두 실행**됩니다.
5. **기타 초기 구현 결함:**
   - `harness/lib/llm.mjs`의 `!stopReason` 미검사 및 CRLF(`\r\n\r\n`) 스트리밍 미지원, `buildSemanticKey`의 얕은 키 정렬(`JSON.stringify(obj, Object.keys(obj).sort())`)로 인한 중첩 키 소실, Saga `compensate` 루프의 부분 롤백 가능성, `Playbook 18` `claimOnce`의 저장 결과 Replay 누락이 순차적으로 발견·수정되었습니다.

---

## 3. 문제 재현 방법

### 장애 주입 위치
| 실험 계층 | 구현 파일 | 주입하는 장애 |
|---|---|---|
| **HTTP/SSE 전송 계층** | `labs/01-stream-tool-reliability/fault_sse_server.mjs` | 로컬 `node:http` 서버에서 실제 TCP `res.socket.destroy()`, `stop_reason` 누락, `input_json_delta` 절단, `content_block_stop` 전 조기 실행 절단, 중복·지연 SSE `id:`, CRLF(`\r\n\r\n`), HTTP 503 |
| **로컬 WAL 계층** | `labs/01-stream-tool-reliability/ledger.mjs` | 마지막 줄 반쯤 쓴 상태(Torn Write) 주입, 파일 중간 줄 손상 주입, 동일 파일 2인스턴스 분리 |
| **멀티프로세스 & OS 강제 종료** | `labs/01-stream-tool-reliability/mp_worker.mjs`, `mp_benchmark.mjs`, `http_tool_server.mjs` | `child_process.fork()` 5개 OS 프로세스 `READY → GO` 배리어 동시 실행 + IPC `AT_CRASH_POINT` 훅으로 **Point A(PENDING 직후 · HTTP 직전)**, **Point B(외부 HTTP 직후 · DONE 직전)**, **Point C(DONE 직후 · 모델 전달 직전)**에서 부모가 `SIGKILL`(Windows `TerminateProcess`)로 결정적 강제 종료 |

### 실험 환경 및 판정 기준
- **환경:** Node.js `v24.18.0` (내장 `node:sqlite`, `node:http`, `node:child_process`, `node:test`), 외부 패키지 0개, 유료 API 호출 \$0.
- **중앙 계측:** 멀티프로세스 실험의 외부 부수효과 횟수는 워커 메모리 합산이 아니라 **부모 프로세스의 독립 HTTP 모의 도구 서버(`http_tool_server.mjs`)**에서 중앙 기록합니다.
- **외부 도구 2종 분리:** 외부 서버의 자체 멱등성 처리가 원장 결함을 가리지 않도록 `charge_card`(외부 `x-idempotency-key` 지원)와 `send_receipt_email`(외부 멱등성 키 미지원)을 모두 측정합니다.
- **정상 대조군 포함:** 모든 요청을 차단해 중복 실행만 0으로 만드는 구현을 걸러내기 위해, 5개의 서로 다른 정상 주문을 동시에 실행하는 `MP4_CONTROL` 대조군(5/5 완료 필수)을 포함합니다.

---

## 4. 설계 대안과 선택 근거

| 설계 요소 | 선택안 | 선택 근거 및 대안 기각 사유 |
|---|---|---|
| **동시성 제어** | **SQLite `WAL` + `BEGIN IMMEDIATE` + 부분 `UNIQUE` 인덱스** (`SqliteLedger`) | 인메모리 락(`withKeyLock`)과 JSONL 파일은 다중 인스턴스·다중 OS 프로세스 경합을 막지 못함. SQLite의 `BEGIN IMMEDIATE`로 `PENDING` 소유권 획득 트랜잭션을 수 밀리초 내 종료(`COMMIT`)하고, **외부 HTTP 호출은 트랜잭션 밖에서 실행**해 쓰기 락 점유를 피함. |
| **이중 키 & 충돌 검사** | `execution_key` (`PRIMARY KEY`) + 활성 `semantic_key` (부분 `UNIQUE` 인덱스) + `canonicalizeJson(args)` 대조 | `execution_key`만 쓰면 LLM `tool_call_id` 재생성에 뚫리고(`S3b`), 키만 보고 인자를 대조하지 않으면 `IDEMPOTENCY_CONFLICT`가 발생. 부분 `UNIQUE`(`WHERE state IN ('PENDING','DONE','UNKNOWN')`)를 써서 `FAILED`/`COMPENSATED` 감사 이력을 보존하면서도 정상 재시도를 허용함. |
| **실행 중 vs 종료 워커 구분** | `PENDING` 레코드에 `owner_pid` + `lease_expires_at` 기록 + `process.kill(pid, 0)` 생존 확인 | 단순 타임아웃만으로 재실행하면 느린 정상 워커와 겹쳐 이중 실행됨. 생존 중인 `owner_pid`는 `IN_FLIGHT_WAIT`로 대기 후 `DONE`을 Replay하고, 프로세스 사망 확인 시 `IDEMPOTENT_WRITE`만 소유권을 조건부 갱신(`WHERE state='PENDING'`)해 복구. |
| **외부 비멱등 작업 (`UNSAFE_WRITE`)** | **Fail-closed (`UNKNOWN_OUTCOME_HALT`)** | `send_receipt_email`처럼 외부 API가 멱등성 키를 지원하지 않으면 `PENDING` 상태에서 크래시·타임아웃이 났을 때 성공 여부를 알 수 없음. 자동 재실행을 금지하고 수동 확인/대조(reconciliation)로 전환. |
| **결과 Replay** | `DONE` 상태 히트 시 외부 호출 없이 `result_json` 반환 | Point C(DONE 기록 후 모델 전달 전 강제 종료) 재시작 시 외부 HTTP 호출 `0회` 추가로 결과를 복원. |
| **`FAILED` 상태 수정 요청 정책** | 동일 `execution_key`에 다른 인자/도구 재사용은 `IDEMPOTENCY_CONFLICT` 거부; 동일 인자 재시도 또는 새 `tool_call_id` + 수정 인자는 허용 | `execution_key`(`runId:toolCallId`)는 단일 호출의 불변 감사 단위이므로 실패 기록을 다른 요청으로 덮어쓰지 않음. |

---

## 5. 개선 전후 실험 결과

### 5-1. 단일 프로세스 스트리밍·원장 안정성 실험 (`evals/reliability_lab_results.json`)

- **결정적 8개 장애 시나리오 (`S1`~`S6`, `S3a/b/c`):** Naive **`0 / 8`** 통과 → Hardened **`8 / 8`** 통과
- **시드 100회 모의 장애 주입 실험 (`seed=42`, 단일 장애 81회 + 복합 장애 19회):**
  - 구성: `midTextFault=26`, `midToolJsonFault=13`, `postExecCrash=22`, `duplicateChunkFault=13`, `divergentRetry=7`, `compoundFault=19`
  - Naive 안전 조건 위반: **`100 / 100`** (`falseSaves=26`, `partialToolExec=13`, `dupSideEffects=22`, `orphans=7`, `corrupted=32`)
  - Hardened 안전 조건 위반: **`0 / 100`** *(정의된 모의 실험 기준)*
- **추가 단위·경계 검증 (`npm run test:reliability`, 46건):**
  - 이벤트 경계 전수 검사(1..N-1) + 바이트 오프셋 65개 표본 절단(텍스트 30 + 도구 35): 오판 저장 0건, 부분 실행 0건
  - `IDEMPOTENCY_CONFLICT` (`DONE` / `PENDING` / `UNKNOWN` / `FAILED` / 교차 키 충돌): 7/7 통과
  - JSONL 2-인스턴스 분리 baseline: `send_receipt_email` **2회 중복 발송 재현**(알려진 한계 확인)

### 5-2. 동일 조건 멀티프로세스 비교: JSONL vs SQLite (`evals/multiprocess_reliability_results.json`)

5개 OS 프로세스(`child_process.fork` + `READY→GO` 배리어), 중앙 HTTP 모의 도구 서버(지연 20ms), 동일 12개 시나리오(총 45 요청/백엔드) 실측 결과입니다.

#### 전체 집계 지표 (10대 지표)

| 지표 | JSONL (`DurableLedger`) | SQLite (`SqliteLedger`) | 비고 (분모/해석) |
|---|---:|---:|---|
| **Total Requests** | 45 | 45 | 12개 시나리오 총 워커 요청 수 |
| **External Call Attempts** | **40** | **17** | SQLite가 불필요한 외부 HTTP 호출 57.5% 절감 |
| **Real Side Effects** | 27 | 15 | 중앙 모의 도구 서버 실측값 |
| **Duplicate Side Effects** | **8** | **0** | `MP1_UNSAFE`(4) + `MP2_UNSAFE`(4) → 0 |
| **Normal Control Completion Rate** | **5 / 5 (100%)** | **5 / 5 (100%)** | `MP4_CONTROL` 서로 다른 정상 요청 5건 동시 실행 |
| **Incorrect Replay Count** | 0 | 0 | 다른 주문 결과를 잘못 재사용한 횟수 |
| **Conflict Detection Count** | **0** (4건 미감지) | **4** (4/4 감지) | `MP3_CONFLICT` 5개 충돌 요청 중 1건 실행 · 4건 차단 |
| **Recovery Success Rate** | 3 / 3 (100%) | 3 / 3 (100%) | 복구 가능 3건(`CRASH_A_IDEM`, `CRASH_B_IDEM`, `CRASH_C_REPLAY`) 기준 |
| **Manual Reconciliation Count** | 2 | 2 | 비멱등 2건(`CRASH_A_UNSAFE`, `CRASH_B_UNSAFE`) Fail-closed 전환 |
| **Execution Latency (12 scenarios)** | 9,871 ms | 9,452 ms | 프로세스 생성 + HTTP + 원장 포함 총 소요 시간 |

#### 시나리오별 상세 비교

| ID | 시나리오 | JSONL (`extCalls / real / dup / conflicts`) | SQLite (`extCalls / real / dup / conflicts`) | 핵심 차이 |
|---|---|---|---|---|
| `MP1_IDEM` | 5프로세스 동일 ID · 동일 요청 (`charge_card`) | `5 / 1 / 0 / 0` | `1 / 1 / 0 / 0` | JSONL은 외부 서버 멱등 키가 결함을 가렸을 뿐 HTTP 5회 낭비 |
| `MP1_UNSAFE` | 5프로세스 동일 ID · 동일 요청 (`send_receipt_email`) | **`5 / 5 / 4 / 0`** | **`1 / 1 / 0 / 0`** | 외부 키 미지원 시 JSONL은 이메일 5통 발송, SQLite는 1통 |
| `MP2_IDEM` | 5프로세스 다른 ID · 동일 비즈니스 (`charge_card`) | `5 / 1 / 0 / 0` | `1 / 1 / 0 / 0` | SQLite 부분 `UNIQUE(semantic_key)`로 외부 호출 1회 |
| `MP2_UNSAFE` | 5프로세스 다른 ID · 동일 비즈니스 (`send_receipt_email`) | **`5 / 5 / 4 / 0`** | **`1 / 1 / 0 / 0`** | LLM ID 재생성 경합에서도 SQLite 중복 0건 |
| `MP3_CONFLICT` | 5프로세스 동일 ID · **다른 5개 주문** | **`5 / 5 / 0 / 0`** | **`1 / 1 / 0 / 4`** | JSONL은 충돌 미감지(5건 모두 결제), SQLite는 4건 `IDEMPOTENCY_CONFLICT` |
| `MP4_CONTROL` | 정상 대조군: 다른 5개 정상 주문 동시 실행 | `5 / 5 / 0 / 0` | `5 / 5 / 0 / 0` | 정상 트래픽 5/5 병렬 완료 (과차단 없음) |
| `MP5_KILL_RACE` | 5프로세스 경합 중 최초 승자 Point B 강제 종료 | `5 / 1 / 0 / 0` | `2 / 1 / 0 / 0` | SQLite: 승자 1명 `HARD_KILLED` → 대기 동료 1명 `RECOVERED_IDEMPOTENT` + 3명 Replay (4/4 완료) |
| `CRASH_A_IDEM` | Point A(`PENDING` 후 HTTP 전) 강제 종료 (`charge_card`) | `1 / 1 / 0 / 0` | `1 / 1 / 0 / 0` | 재시작 워커가 `PENDING` 인계 후 정상 실행 |
| `CRASH_A_UNSAFE` | Point A 강제 종료 (`send_receipt_email`) | `0 / 0 / 0 / 0` *(manual=1)* | `0 / 0 / 0 / 0` *(manual=1)* | 송신 여부 판별 불가 → 자동 재실행 금지(`UNKNOWN_OUTCOME_HALT`) |
| `CRASH_B_IDEM` | Point B(HTTP 후 `DONE` 전) 강제 종료 (`charge_card`) | `2 / 1 / 0 / 0` | `2 / 1 / 0 / 0` | 동일 멱등 키로 서버 캐시 영수증 회수 (실제 결제 1회) |
| `CRASH_B_UNSAFE` | Point B 강제 종료 (`send_receipt_email`) | `1 / 1 / 0 / 0` *(manual=1)* | `1 / 1 / 0 / 0` *(manual=1)* | 중복 발송 0회, 수동 확인 전환 |
| `CRASH_C_REPLAY` | Point C(`DONE` 후 모델 전달 전) 강제 종료 | `1 / 1 / 0 / 0` | `1 / 1 / 0 / 0` | 외부 HTTP 호출 0회 추가로 저장 결과 Replay |

### 재현 명령어 (\$0)
```bash
npm run test:harness       # harness/lib/llm.mjs 스트림/JSON/CRLF 회귀 테스트 (13 tests)
npm run lab:reliability    # 단일 프로세스 8시나리오 + 100회 모의 장애 벤치마크
npm run test:reliability   # 9개 스위트 46개 테스트 (IDEMPOTENCY_CONFLICT, JSONL 2인스턴스 한계 포함)
npm run lab:multiprocess   # JSONL vs SQLite 5-프로세스 12시나리오 10대 지표 벤치마크
npm run test:multiprocess  # SqliteLedger 단위 + 5-프로세스/강제 종료 회귀 테스트
npm run verify:ci          # CI 안전 문서 구조 및 플레이북-스킬 동기화 검사
```

---

## 6. Trade-off 및 해결하지 못한 문제

1. **외부 API와 로컬 DB 사이의 원자성 한계 (Two Generals Problem):**
   - 외부 HTTP 호출이 성공한 직후 로컬 SQLite `COMMIT` 직전에 프로세스가 죽으면(Point B), 두 시스템 상태를 하나의 원자적 트랜잭션으로 묶을 수 없습니다. 외부 API가 idempotency key를 지원하는 경우에만 재시도로 1회 실행에 수렴할 수 있습니다.
2. **비멱등 작업의 결과 불확실성 (`CRASH_A_UNSAFE`, `CRASH_B_UNSAFE`):**
   - Point A(HTTP 직전 강제 종료)에서도 재시작된 워커 입장에서는 *"소켓에 쓰기 직전에 죽었는지, 서버에 닿은 직후에 죽었는지"* 구분할 수 없습니다. 따라서 `UNSAFE_WRITE`는 안전성을 위해 `UNKNOWN_OUTCOME_HALT`로 멈추며, 이는 자동 가용성 대신 중복 방지를 선택한 트레이드오프입니다.
3. **SQLite 단일 호스트 제약:**
   - `SqliteLedger`와 `isProcessAlive(pid)`는 **동일 호스트 머신의 멀티프로세스 경합**까지만 다룹니다. 여러 컨테이너/노드에 분산된 워커에서는 공유 DB(Postgres `UNIQUE` 제약 + 트랜잭션)와 네트워크 기반 리스/펜싱 토큰(fencing token)으로 교체해야 하며, PID 기반 생존 판정은 호스트 경계를 넘을 수 없습니다.
4. **보상 트랜잭션(Saga) 실행 도중 실패 가능성:**
   - `planExecution`의 사전 전수 검사(pre-flight)는 비보상 도구가 섞였을 때 선행 취소가 일어나는 버그를 막아 주지만, **보상 가능한 도구 2개를 순서대로 취소하는 도중 2번째 취소 API가 실패하거나 프로세스가 죽는 경우**까지 해결하지는 못합니다. 실전에서는 보상 호출 자체에도 멱등 키·재시도 큐·DLQ(Dead Letter Queue)가 필요합니다.
5. **안전성과 가용성의 균형:**
   - `IN_FLIGHT_WAIT` 폴링 한도를 넘거나 `UNKNOWN_OUTCOME_HALT`가 발생하면 자동 진행이 멈추므로 운영 개입 비용이 생깁니다. 반대로 타임아웃만으로 비멱등 작업을 재실행하면 가용성은 높아지지만 중복 결제·중복 발송 위험이 커집니다.

---

## 7. 배운 점과 추가 검토 사항

- **외부 멱등성 키가 원장 결함을 가린다:** `MP1_IDEM`에서 JSONL도 `realSideEffects=1`이 나와 얼핏 안전해 보였지만, 실제로는 외부 HTTP를 5회 중복 호출했고, 외부 키가 없는 `MP1_UNSAFE`와 충돌 시나리오 `MP3_CONFLICT`에서 바로 무너졌습니다. 테스트에 **비멱등 도구와 충돌 요청, 정상 대조군을 반드시 함께 넣어야** 진짜 결함이 드러납니다.
- **키 일치 ≠ 동일 요청:** `executionKey`가 맞다고 바로 결과를 재사용하는 실수는 실제 Stripe 멱등성 사양에서도 가장 위험한 안티패턴 중 하나입니다. 키 매칭 직후 도구 이름과 정규화된 전체 인자를 대조하는 단계가 필수입니다.
- **추가 검토 사항 (범위 외 후속 과제):** 멀티 호스트 분산 환경용 Postgres/Redis Fencing Token 원장, 보상 실패 시 복구 큐(Saga Outbox), OpenAI 등 타 프로바이더 SSE 정규화 어댑터.

> **함께 읽기:** 이 실험에 등장한 12가지 CS·분산 시스템 개념을 코드 위치와 면접 질문 중심으로 정리한 [학습 및 면접 대비 가이드](./01-stream-tool-reliability-study-guide.md)
