---
title: "Case Study #1 학습 및 면접 대비 가이드 — 12가지 핵심 CS·분산 개념"
---

# Case Study #1 학습 및 면접 대비 가이드

> 이 문서는 `labs/01-stream-tool-reliability/`의 실제 코드와 실험 결과를 바탕으로, 면접에서 자주 나오는 **12가지 CS·분산 시스템 핵심 개념**을 스스로 이해하고 설명할 수 있도록 정리한 학습 자료입니다.

---

## 먼저 구분해 두기: AI 초기 구현 vs 최종 확정한 나의 설계 결정 (ADR 5건)

포트폴리오 면접에서 가장 중요한 점은 *"왜 이렇게 정했는가"*를 자신의 기준으로 설명하는 것입니다. 아래 5건은 AI가 제안·구현한 기본값을 직접 검토한 뒤 확정한 최종 설계 판단입니다.

| # | 설계 항목 | Lab 현재 구현 (기본값) | 최종 확정한 나의 판단 (ADR) | 면접용 핵심 근거 & 예상 꼬리 질문 대비 |
|---|---|---|---|---|
| **1** | **`FAILED` 상태의 동일 `executionKey` 재사용** | 동일 ID + 다른 인자는 `IDEMPOTENCY_CONFLICT` 거부, 새 `tool_call_id`만 허용 | **현재 정책 유지 (거부)** — 실패 기록이 지워지면 추적이 불가능하며, 결제는 예민한 도메인 | **근거:** 실패 시도도 사기 탐지·CS·회계 감사 이력이므로 `executionKey`는 불변 단위로 보존.<br>**꼬리 질문:** 반복 충돌 시? → 4xx 클라이언트 버그 메트릭/알람으로 분리하고 자동 재시도 금지. |
| **2** | **Point A(`PENDING` 후 HTTP 전 크래시)의 비멱등 도구** | `UNSAFE_WRITE` 전체를 `UNKNOWN_OUTCOME_HALT`로 중단 | **도메인 리스크별 2단 분리** — 송금·계약은 중단(`STRICT`), **단순 알림 이메일은 재발송 허용(`BEST_EFFORT`)** | **근거:** 단순 알림은 중복 1통 비용보다 수동 확인 지연·누락 비용이 크므로 At-least-once가 합리적.<br>**꼬리 질문:** 장애 루프로 100통 발송 방지? → 도구별 `maxAttempts` 상한 + 단기(예: 5분) 수신자·제목 중복 윈도우 적용. |
| **3** | **동일 주문의 합법적 추가 결제 (`semanticKey` 범위)** | `{ orderId, amount }` 기준이라 동일 금액 추가 결제까지 차단 가능 | **추가 결제도 별도 의도 단위로 분리 추적** (`paymentIntentId` / `lineItemId` 포함) | **근거:** 재시도와 합법적 추가 결제를 구분해야 추적과 감사가 명확함.<br>**꼬리 질문:** LLM이 `paymentIntentId`를 매번 새로 생성하면? → LLM이 아닌 주문 서비스/오케스트레이터가 비즈니스 단계별로 결정적 발급. |
| **4** | **Divergent Retry (Attempt 1 `A1` → Attempt 2 `B2`)** | `replay-first` 기본 + 옵션 `compensate` / `halt` | **`replay-first` 기본 유지** | **근거:** 보상 API가 없는 도구가 많고 취소 자체의 실패 리스크가 크므로, 완료 사실을 컨텍스트에 먼저 주입해 모델이 자연 수렴하게 유도. |
| **5** | **SQLite vs 다중 서버 확장** | 단일 호스트 멀티프로세스용 `SqliteLedger` (`node:sqlite`) | **동일 원장 인터페이스로 Postgres 전환 가능 구조 유지** | **근거:** 로컬 검증은 외부 인프라 없이 SQLite로 수행하고, 오토스케일링 멀티 컨테이너 배포 시 동일 인터페이스(`claimExecution` / `completePending`)의 `PostgresLedger`(`INSERT ... ON CONFLICT` + `FOR UPDATE` + `fencing_token`)로 교체. |

*(참고: Lab의 기본 테스트 코드는 보수적 Fail-closed 기준선을 유지하며, #2의 `BEST_EFFORT` 알림 분리, #3의 `paymentIntentId` 확장, #5의 `PostgresLedger` 어댑터는 실제 서비스 도메인 요구에 맞춘 후속 확장 설계로 구분해 관리합니다.)*

---

## 1. 멱등성(Idempotency)과 원자성(Atomicity)의 차이

- **쉬운 설명:**
  - **멱등성:** 같은 요청을 1번 보내든 5번 보내든 **결과(외부 상태)가 1번 실행한 것과 동일**한 성질입니다. (예: 엘리베이터 '닫힘' 버튼, `DELETE /item/1`, `Idempotency-Key`가 붙은 결제)
  - **원자성:** 여러 단계의 작업이 **전부 성공하거나 전부 실패(All-or-Nothing)**하며, 중간 상태가 외부에 보이지 않는 성질입니다. (예: 계좌 A 출금 + 계좌 B 입금)
- **이번 프로젝트에서 발생한 문제:**
  - 로컬 원장에 `PENDING`을 쓰고 → 외부 결제 API를 호출하고 → 로컬 원장에 `DONE`을 쓰는 과정은 **원자적이지 않습니다**(Point B에서 프로세스가 죽으면 결제는 됐는데 원장은 `PENDING`).
  - 원자성을 못 지키기 때문에, 대신 `charge_card`는 **멱등성(`semanticKey`)**으로 중복을 막고, 멱등성조차 없는 `send_receipt_email`은 `UNKNOWN_OUTCOME_HALT`로 멈췄습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/sqlite_ledger.mjs` (`claimExecution`, `completePending`), `labs/01-stream-tool-reliability/http_tool_server.mjs` (`charge_card` vs `send_receipt_email`)
- **선택한 해결 방법:** DB 내부 상태 전이(`PENDING` 소유권 획득, `DONE` 기록)만 SQLite 트랜잭션으로 원자화하고, 외부 API 경계는 멱등성 키 또는 Fail-closed로 분리했습니다.
- **다른 방법을 선택하지 않은 이유:** 외부 HTTP API까지 하나의 DB 트랜잭션으로 묶는 분산 2PC(Two-Phase Commit)는 서드파티 REST API가 지원하지 않으며, DB 쓰기 락을 네트워크 I/O 동안 쥐고 있으면 전체 시스템이 멈춥니다.
- **해결하지 못하는 한계:** 외부 API가 멱등성 키를 지원하지 않으면 원자성도, 자동 멱등 복구도 불가능합니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"멱등성이 보장되면 트랜잭션(원자성)은 필요 없나요?"*
  - 꼬리 질문: *"외부 API가 멱등성 키를 지원하는데도 로컬 DB 원장을 꼭 써야 하는 이유는?"* (힌트: `MP1_IDEM` 결과 — 불필요한 외부 HTTP 5배 증폭 방지, `IDEMPOTENCY_CONFLICT` 검출, 결과 Replay)

---

## 2. Race Condition (경쟁 상태)

- **쉬운 설명:** 둘 이상의 실행 흐름(비동기 작업, 스레드, 프로세스)이 **공유 자원을 동시에 읽고 쓸 때**, 실행 순서(타이밍)에 따라 결과가 달라지거나 깨지는 버그입니다.
- **이번 프로젝트에서 발생한 문제:**
  - `MP1_UNSAFE`에서 5개 OS 프로세스가 동시에 `shared.jsonl`을 읽고 "아직 실행 기록 없음"을 확인한 뒤 5개 모두 이메일을 발송해 **중복 4회**가 발생했습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/mp_benchmark.mjs` (`runBarrierWorkers`, `MP1_UNSAFE`, `MP2_UNSAFE`), `labs/01-stream-tool-reliability/sqlite_ledger.mjs` (`_inImmediateTx`)
- **선택한 해결 방법:** `READY → GO` 배리어로 5개 프로세스가 실제로 동시에 충돌하게 재현했고, SQLite `BEGIN IMMEDIATE` + `UNIQUE` 제약으로 1개 프로세스만 `CLAIM_FRESH`를 획득하도록 직렬화했습니다.
- **다른 방법을 선택하지 않은 이유:** `sleep()`으로 타이밍을 비켜 가게 하는 것은 경합을 숨길 뿐 해결이 아닙니다.
- **해결하지 못하는 한계:** 호스트가 달라져 SQLite 파일을 공유할 수 없는 멀티 노드 환경에서는 동일 기법이 동작하지 않습니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"단위 테스트에서는 통과하던 코드가 왜 운영에서 중복 결제를 일으키나요?"*
  - 꼬리 질문: *"경합을 테스트로 재현할 때 `setTimeout` 대신 Barrier를 쓴 이유는?"*

---

## 3. 프로세스(Process)와 메모리 격리

- **쉬운 설명:** 각 OS 프로세스는 독립된 가상 메모리 공간을 가집니다. 프로세스 A의 자바스크립트 변수(`Map`, `Set`, `Promise` 큐)는 프로세스 B에서 전혀 볼 수 없고 공유되지 않습니다.
- **이번 프로젝트에서 발생한 문제:**
  - `DurableLedger`는 `this.byExecutionKey = new Map()`과 `this._keyLocks = new Map()`을 프로세스 메모리에 둡니다. 단일 프로세스 5-워커(`Suite 5`)에서는 완벽히 막았지만, `child_process.fork()`로 5개 프로세스를 띄우자(`MP1_UNSAFE`) 각 프로세스의 락이 서로를 몰라서 전부 통과해 버렸습니다. 심지어 같은 프로세스에서도 `new DurableLedger(fp)` 인스턴스 2개를 만들면 동일하게 깨졌습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/ledger.mjs` (L60-64 `byExecutionKey`, `_keyLocks`), `labs/01-stream-tool-reliability/mp_worker.mjs`, `tests/test_stream_reliability_lab.mjs` (`Baseline Limitation`)
- **선택한 해결 방법:** 프로세스 바깥의 공유 저장소(SQLite DB 파일)를 단일 진실 공급원(Single Source of Truth)으로 두고, 프로세스 강제 종료 시 메모리가 통째로 날아가도 DB에서 상태를 복원하도록 바꿨습니다.
- **다른 방법을 선택하지 않은 이유:** IPC로 부모 프로세스 메모리에 락을 둘 수도 있지만, 부모 프로세스가 재시작되면 상태가 사라지고 실제 다중 워커 아키텍처와 거리가 멉니다.
- **해결하지 못하는 한계:** 로컬 디스크 파일은 같은 머신의 프로세스끼리만 공유됩니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"Node.js는 싱글 스레드인데 왜 Race Condition과 락이 필요한가요?"* (힌트: 비동기 `await` 지점 사이의 인터리빙 + 멀티 프로세스/클러스터 배포)
  - 꼬리 질문: *"프로세스가 `SIGKILL`로 죽으면 `try...finally`가 실행되나요?"* (답: 실행되지 않으므로 락 해제를 `finally`에만 의존하면 안 되고, `owner_pid` 생존 확인이나 lease 만료가 필요함)

---

## 4. Mutex(인메모리 락)와 DB Lock의 차이

- **쉬운 설명:**
  - **Mutex(인메모리 락):** 한 프로세스 내부의 스레드/비동기 작업들이 임계 구역에 한 번에 하나씩 들어가게 줄 세우는 장치입니다. 빠르지만 프로세스 밖에서는 무력합니다.
  - **DB Lock:** 데이터베이스 엔진이 관리하는 잠금으로, 서로 다른 OS 프로세스·커넥션 사이에서도 일관된 직렬화를 강제합니다.
- **이번 프로젝트에서 발생한 문제:**
  - `DurableLedger.withKeyLock`은 단일 프로세스에서는 데드락 없이 잘 동작했지만(키 정렬 획득), 5개 OS 프로세스 경합에서는 전혀 직렬화가 되지 않았습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/ledger.mjs` (`withKeyLock`), `labs/01-stream-tool-reliability/sqlite_ledger.mjs` (`_inImmediateTx`, `PRAGMA busy_timeout`)
- **선택한 해결 방법:** 단일 프로세스용 `withKeyLock`의 한계를 명시하고, 멀티프로세스용 `SqliteLedger`에서는 SQLite의 `BEGIN IMMEDIATE` 쓰기 락과 `busy_timeout` + 제한된 재시도로 교체했습니다.
- **다른 방법을 선택하지 않은 이유:** 파일 락(`flock`)만 직접 구현하면 OS별(Windows vs Linux) 동작 차이와 Crash 시 stale lock 파일 정리가 까다롭고, JSONL 읽기-수정-쓰기 원자성까지 직접 만들어야 합니다. SQLite는 이를 검증된 스토리지 엔진으로 한 번에 해결합니다.
- **해결하지 못하는 한계:** DB 락은 외부 I/O 동안 들고 있으면 안 되므로, "짧은 DB 트랜잭션으로 `PENDING` 선점 → 락 해제 → 외부 HTTP 호출 → 짧은 DB 트랜잭션으로 `DONE` 갱신"의 2단계 구조가 강제됩니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"외부 HTTP 호출 전체를 DB 트랜잭션으로 감싸면 더 간단하지 않나요?"*
  - 꼬리 질문: *"그렇게 했을 때 정상 대조군(`MP4_CONTROL`) 5개 요청의 지연 시간과 다른 워커들에 어떤 일이 생기나요?"*

---

## 5. SQLite WAL과 `BEGIN IMMEDIATE`

- **쉬운 설명:**
  - **SQLite WAL (Write-Ahead Logging):** 기존 롤백 저널 모드와 달리 변경분을 별도 `-wal` 파일에 순차 기록해 **읽기(Reader)와 쓰기(Writer)가 서로를 막지 않고 동시에 동작**하게 합니다.
  - **`BEGIN IMMEDIATE`:** 기본 `BEGIN DEFERRED`는 처음엔 읽기 트랜잭션으로 시작했다가 `INSERT/UPDATE` 시점에 쓰기 락으로 승격하려다 다른 트랜잭션과 부딪혀 `SQLITE_BUSY`가 즉시 터질 수 있습니다. `BEGIN IMMEDIATE`는 **트랜잭션 시작 시점에 바로 RESERVED 쓰기 락을 확보**해 `busy_timeout`이 정상 동작하게 하고 업그레이드 데드락을 방지합니다.
- **이번 프로젝트에서 발생한 문제:**
  - 5개 OS 프로세스가 `GO` 배리어 직후 동시에 `SELECT` 후 `INSERT`를 시도하면, `DEFERRED` 모드에서는 5개 모두 `SELECT`를 통과한 뒤 쓰기 승격 단계에서 충돌합니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/sqlite_ledger.mjs` (`_initWithRetry`, `_inImmediateTx`, `claimExecution`)
- **선택한 해결 방법:** DB 오픈 시 `PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;`을 설정하고, 모든 상태 전이를 `BEGIN IMMEDIATE` 안에서 실행했습니다.
- **다른 방법을 선택하지 않은 이유:** `BEGIN EXCLUSIVE`는 읽기까지 모두 차단해 동시성이 떨어지고, `BEGIN DEFERRED`는 읽기→쓰기 승격 충돌이 빈번합니다.
- **해결하지 못하는 한계:** SQLite는 WAL 모드에서도 **동시 쓰기 트랜잭션은 1개**로 직렬화됩니다. 초당 수천 건의 쓰기가 몰리는 대규모 시스템에서는 쓰기 병목이 생깁니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"SQLite에서 `BEGIN`과 `BEGIN IMMEDIATE`의 차이를 설명해 보세요."*
  - 꼬리 질문: *"WAL 모드에서 프로세스가 강제 종료되면 `-wal` 파일은 어떻게 되나요?"*

---

## 6. `UNIQUE` 제약(부분 유니크 인덱스)과 트랜잭션의 역할

- **쉬운 설명:** 애플리케이션 코드의 `if (!exists) insert()` 검사는 동시성 버그에 취약하지만, DB의 `UNIQUE` 제약은 **물리적으로 중복 행이 절대 저장되지 않도록 막는 최후의 안전장치**입니다. 특히 **부분 유니크 인덱스(`WHERE ...`)**는 특정 상태의 행에만 유일성을 적용합니다.
- **이번 프로젝트에서 발생한 문제:**
  - `execution_key`는 `PRIMARY KEY`로 유일해야 하지만, `semantic_key`에 단순 컬럼 `UNIQUE`를 걸면 `FAILED`로 기록된 실패 이력 때문에 **새 `tool_call_id`로 정상 재시도할 때 UNIQUE 위반이 발생**하는 딜레마가 생겼습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/sqlite_ledger.mjs` (`ux_ledger_active_semantic`), `tests/test_multiprocess_sqlite_reliability.mjs` (`Partial UNIQUE index allows new executionKey...`)
- **선택한 해결 방법:** `CREATE UNIQUE INDEX ux_ledger_active_semantic ON ledger_records(semantic_key) WHERE semantic_key IS NOT NULL AND state IN ('PENDING', 'DONE', 'UNKNOWN')`을 정의해, 활성 상태의 중복은 DB 수준에서 원천 차단하면서 `FAILED`/`COMPENSATED` 감사 행은 그대로 보존했습니다.
- **다른 방법을 선택하지 않은 이유:** 실패한 행을 `DELETE`하면 감사 이력이 사라지고, `UNIQUE` 없이 애플리케이션 `SELECT`에만 의존하면 코드 실수 시 중복 행이 들어갑니다.
- **해결하지 못하는 한계:** `UNIQUE` 제약은 같은 DB 테이블 안의 중복만 막을 뿐, 이미 DB 바깥으로 나간 외부 HTTP 요청 자체를 되돌리지는 못합니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"`BEGIN IMMEDIATE`로 직렬화했는데 왜 `UNIQUE` 인덱스까지 또 걸었나요?"* (답: 방어 심층화 — 코드 버그나 외부 접근이 있어도 불변식을 DB 스키마 레벨에서 강제)
  - 꼬리 질문: *"실패한 요청을 `DELETE`하지 않고 부분 유니크 인덱스를 쓴 이유는?"*

---

## 7. At-most-once / At-least-once / Exactly-once

- **쉬운 설명:**
  - **At-most-once (최대 1회):** 중복은 절대 안 되지만, 장애 시 실행되지 않고 누락(또는 수동 확인 중단)될 수 있습니다.
  - **At-least-once (최소 1회):** 누락 없이 결국 실행되지만, 장애 시 2번 이상 실행될 수 있습니다.
  - **Exactly-once (정확히 1회):** 누락도 중복도 없이 결과적으로 1회만 반영되는 것(실무에서는 **At-least-once 전달 + 멱등성(deduplication)**의 조합으로만 달성 가능).
- **이번 프로젝트에서 발생한 문제:**
  - Naive 구현은 단순 재시도로 At-least-once에 그쳐 중복 결제·중복 이메일을 냈습니다.
  - 반대로 `send_receipt_email`처럼 외부 API가 멱등 키를 미지원하면, Point A·B 크래시에서 Exactly-once를 달성할 수 없었습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/mp_benchmark.mjs` (`CRASH_A_UNSAFE`, `CRASH_B_IDEM`, `CRASH_B_UNSAFE`), `docs/playbooks/15-reliability.md`
- **선택한 해결 방법:** 도구를 성격별로 분류했습니다. `IDEMPOTENT_WRITE`는 **At-least-once + 서버 멱등 키 = 효과적 Exactly-once**로 수렴시키고, `UNSAFE_WRITE`는 **At-most-once + 수동 확인(`UNKNOWN_OUTCOME_HALT`)**으로 선을 그었습니다.
- **다른 방법을 선택하지 않은 이유:** 모든 도구에 무조건 "Exactly-once 보장"을 주장하면 비멱등 외부 API에서 거짓 안전성이 됩니다.
- **해결하지 못하는 한계:** `CRASH_A_UNSAFE`처럼 외부 호출 직전에 죽어도 재시작 워커는 전송 여부를 증명할 수 없어 실행 0회 + 수동 확인 상태가 됩니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"분산 시스템에서 진짜 Exactly-once가 가능한가요?"*
  - 꼬리 질문: *"이메일 발송 API가 멱등성 키를 지원하지 않을 때, At-most-once와 At-least-once 중 무엇을 고를지 기준은?"*

---

## 8. Write-Ahead Logging (WAL)

- **쉬운 설명:** 실제 작업을 수행하거나 본 데이터를 덮어쓰기 **전에**, "무엇을 하려는지"를 디스크에 먼저 추가(append + `fsync`)해 두는 기법입니다. 크래시가 나도 로그를 처음부터 재생(replay)해 직전 상태를 복원할 수 있습니다.
- **이번 프로젝트에서 발생한 문제:**
  - 도구 실행 전에 `PENDING`을 기록하지 않으면 크래시 후 재시작했을 때 "이 도구가 이미 실행됐는지" 알 방법이 없습니다(`S3a`).
  - 또한 JSONL WAL 파일에 한 줄을 반쯤 쓰다가 죽으면(Torn Write) 재시작 시 `JSON.parse`가 깨질 수 있었습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/ledger.mjs` (`_reloadFromDisk`, `_appendDurable`), `labs/01-stream-tool-reliability/sqlite_ledger.mjs` (`journal_mode = WAL`)
- **선택한 해결 방법:** 외부 호출 **직전**에 `PENDING`을 `fsync`로 선기록(Ledger-before-Call)하고, JSONL에서는 마지막 줄 Torn Write만 임시 파일 `fsync` + `rename`으로 복구하되 중간 줄 손상은 `LedgerCorruptionError`로 Fail-closed 처리했습니다. SQLite에서는 내장 WAL 엔진을 사용했습니다.
- **다른 방법을 선택하지 않은 이유:** 호출 *후*에 기록(Call-before-Ledger)하면 호출 직후 크래시 시 기록이 0건이라 중복 실행을 절대 막지 못합니다.
- **해결하지 못하는 한계:** 디스크 자체가 유실되거나 파일시스템이 `fsync`를 무시하는 환경에서는 WAL도 깨질 수 있습니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"JSONL에서 마지막 줄 손상은 복구하고 중간 줄 손상은 왜 에러로 중단시켰나요?"*
  - 꼬리 질문: *"호출 전 `PENDING` 기록과 호출 후 `DONE` 기록 중 어느 쪽이 더 중요한가요?"*

---

## 9. TOCTOU (Time-of-Check to Time-of-Use)

- **쉬운 설명:** "확인한 시점(Check)"과 "실제 사용한 시점(Use)" 사이에 시간 틈이 있어, 그 사이 다른 주체가 상태를 바꿔버려 잘못된 동작이 일어나는 취약점입니다.
- **이번 프로젝트에서 발생한 문제:**
  - `JSONL` 멀티프로세스(`MP1_UNSAFE`, `MP3_CONFLICT`)에서 각 워커가 `findByKeys()`(Check)로 "없음"을 본 뒤 `markPending()` + HTTP 호출(Use)을 하는 사이에 다른 프로세스 4개가 똑같이 진입했습니다.
  - 또한 `PENDING` → `DONE` 갱신 시에도 원래 소유자가 죽고 다른 워커가 소유권을 인계받았는데, 뒤늦게 살아난 옛 워커가 조건 없이 `UPDATE state='DONE'`을 치면 새 상태를 덮어쓸 수 있습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/sqlite_ledger.mjs` (`claimExecution`의 `BEGIN IMMEDIATE`, `completePending`의 `WHERE execution_key = ? AND state = 'PENDING' AND owner_pid = ?`)
- **선택한 해결 방법:** Check와 Claim을 하나의 `BEGIN IMMEDIATE` 트랜잭션으로 합치고, 상태 전이 업데이트는 `WHERE state = 'PENDING' AND owner_pid = ?` 조건부 갱신(CAS / Fencing)으로 TOCTOU를 차단했습니다.
- **다른 방법을 선택하지 않은 이유:** 조건 없는 `UPDATE ... WHERE execution_key = ?`는 느린 옛 워커의 지연 응답이 최신 상태를 덮어쓰는 ABA/Stale-write 버그를 만듭니다.
- **해결하지 못하는 한계:** OS가 PID를 매우 빠르게 재사용(PID wrap-around)하는 극단적 경우 `owner_pid`만으로는 불충분할 수 있어, 운영 시스템에서는 단조 증가하는 `fencing_token`이나 `worker_uuid`를 함께 씁니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"조건부 `UPDATE`에서 `changes === 1`을 왜 검사하나요?"*
  - 꼬리 질문: *"PID 재사용 문제가 걱정된다면 `owner_pid` 외에 어떤 컬럼을 추가하겠나요?"*

---

## 10. Saga 및 보상 트랜잭션 (Compensation)

- **쉬운 설명:** 분산 환경에서 여러 단계를 하나의 DB 트랜잭션으로 묶을 수 없을 때, 각 단계를 순서대로 커밋하되 뒷단계가 실패하거나 계획을 변경해야 하면 **이미 완료된 앞단계의 반대 작업(취소·환불)을 실행해 상태를 되돌리는 패턴**입니다.
- **이번 프로젝트에서 발생한 문제:**
  - `S5 (Divergent Retry)`에서 Attempt 1이 좌석 `A1`을 예약한 뒤 끊겼는데 Attempt 2가 좌석 `B2`를 요청하면, 그냥 실행 시 `A1`과 `B2`가 모두 남아 고아 부수효과가 생깁니다.
  - 1차 구현에서는 Attempt 1에 `[좌석 예약(보상 가능), 이메일 발송(보상 불가)]`이 섞여 있을 때 좌석만 먼저 취소하고 이메일에서 중단해 버리는 **부분 롤백 버그**가 있었습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/hardened_runner.mjs` (`planExecution`의 pre-flight check, `runCompensations`), `tests/test_stream_reliability_lab.mjs` (`Suite 7 · Review #2a / #2b`)
- **선택한 해결 방법:** 보상 실행 전 `priorActive` 전체의 `compensable` 여부를 **사전 전수 검사**하고, `run:${runId}` 락으로 동시 보상 경합을 막았습니다.
- **다른 방법을 선택하지 않은 이유:** 무조건 취소만 시도하면 비가역 도구(이메일)가 있을 때 반만 되돌아간 상태가 됩니다.
- **해결하지 못하는 한계:** 사전 검사를 통과했더라도 **보상 API 호출 자체(예: `cancel_seat`)가 네트워크 오류로 실패**하면 여전히 불일치가 남습니다. 실전에서는 보상 작업을 별도 재시도 큐/DLQ로 끝까지 밀어붙여야 합니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"Saga의 보상 트랜잭션은 DB의 `ROLLBACK`과 무엇이 다른가요?"* (답: DB 롤백은 격리되어 중간 상태가 안 보이지만, Saga는 이미 커밋된 외부 상태를 새 트랜잭션으로 상쇄하므로 중간 상태가 외부에 노출됨)
  - 꼬리 질문: *"보상 호출 자체가 실패하면 어떻게 처리하나요?"*

---

## 11. Fail-open과 Fail-closed

- **쉬운 설명:**
  - **Fail-open:** 오류나 불확실성이 생겼을 때 "일단 통과/진행"시키는 정책 (가용성 우선, 안전성 희생).
  - **Fail-closed:** 확실하지 않으면 "일단 중단/거부"하는 정책 (안전성 우선, 가용성 희생).
- **이번 프로젝트에서 발생한 문제:**
  - 기존 `llm.mjs`는 `stop_reason` 누락·깨진 SSE JSON을 조용히 통과시켰고(Fail-open), Naive runner는 `socket.destroy()`로 끊긴 스트림을 성공으로 저장했습니다.
  - `DurableLedger`에서 중간 줄 손상이나 `UNSAFE_WRITE`의 `PENDING` 크래시를 통과시키면 데이터 오염·이중 발송으로 이어집니다.
- **관련 코드 위치:** `harness/lib/llm.mjs` (`STREAM_NO_STOP_REASON`, `STREAM_MALFORMED_SSE_JSON`), `labs/01-stream-tool-reliability/ledger.mjs` (`LedgerCorruptionError`), `labs/01-stream-tool-reliability/sqlite_ledger.mjs` (`UNKNOWN_OUTCOME_HALT`, `IDEMPOTENCY_CONFLICT`)
- **선택한 해결 방법:** 부수효과와 직결되는 경계(스트림 완료 판정, 도구 JSON 파싱, `IDEMPOTENCY_CONFLICT`, `UNSAFE_WRITE` 크래시, WAL 중간 손상)는 전부 **Fail-closed**로 설계했습니다. 반면 마지막 줄 Torn Write처럼 원인이 명확하고 안전하게 격리 가능한 경우만 제한적으로 자동 복구합니다.
- **다른 방법을 선택하지 않은 이유:** 결제·이메일 같은 비가역 도구에서 Fail-open은 복구 불가능한 사고로 직결됩니다.
- **해결하지 못하는 한계:** Fail-closed가 과도하면 정상 요청까지 막힐 수 있습니다. 그래서 `MP4_CONTROL`(정상 요청 5/5 완료) 대조군으로 과차단이 없음을 함께 검증했습니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"에이전트 시스템에서 Fail-open이 더 적절한 곳과 Fail-closed가 필수인 곳의 예를 들어보세요."* (예: 보조 로깅·메트릭 수집은 Fail-open / 결제·삭제·권한 검사는 Fail-closed)

---

## 12. LLM의 비결정성이 재시도에 미치는 영향

- **쉬운 설명:** 일반 백엔드 클라이언트는 재시도하면 **완전히 똑같은 HTTP 요청(같은 ID, 같은 파라미터)**을 보냅니다. 하지만 LLM은 확률적 생성 모델이라 같은 프롬프트로 턴을 재시도해도 **(1) 새 `tool_call_id`를 발급하거나, (2) 아예 다른 도구/인자를 선택**할 수 있습니다.
- **이번 프로젝트에서 발생한 문제:**
  - `S3b`: 재시도 시 모델이 `toolu_s3b_attempt1` 대신 `toolu_s3b_attempt2_NEW`를 발급해 `tool_call_id`만 보는 원장이 뚫렸습니다.
  - `S5`: Attempt 1에서 좌석 `A1`을 예약한 뒤 끊겼을 때 Attempt 2가 좌석 `B2`를 골라 고아 예약이 생겼습니다.
- **관련 코드 위치:** `labs/01-stream-tool-reliability/fault_sse_server.mjs` (`S3b_POST_EXEC_CRASH_NEW_ID`, `S5_DIVERGENT_RETRY`), `labs/01-stream-tool-reliability/hardened_runner.mjs` (`buildReplayMessages`, `divergentPolicy`)
- **선택한 해결 방법:**
  1. `tool_call_id`(`executionKey`)와 별개로 비즈니스 대상 기반 `semanticKey`를 이중 인덱싱해 ID 재생성을 흡수하고,
  2. 재시도 요청을 보내기 전 원장에 커밋된 `(tool_call, tool_result)`를 프롬프트에 먼저 주입(`replay-first`)해 모델이 이미 일어난 사실을 보고 판단하게 했습니다.
- **다른 방법을 선택하지 않은 이유:** `temperature=0`으로 설정해도 GPU 부동소수점·MoE 라우팅·백엔드 배치 변화 때문에 LLM 출력의 완전한 결정성은 보장되지 않습니다.
- **해결하지 못하는 한계:** `replay-first`로 Attempt 1 결과를 주입하더라도, 모델이 이전 결과를 무시하고 다시 중복 호출을 시도할 수 있으므로 `semanticKey` 원장 차단이 항상 바닥에 깔려 있어야 합니다.
- **예상 면접 질문 및 꼬리 질문:**
  - Q. *"`temperature=0`을 주면 재시도할 때 똑같은 도구 호출이 나오지 않나요?"*
  - 꼬리 질문: *"일반 마이크로서비스의 멱등성 설계와 AI 에이전트 도구 실행의 멱등성 설계에서 가장 큰 차이점 한 가지는?"*
