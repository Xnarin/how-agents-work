---
title: "Case Study #1 — Agent Streaming & Tool-Call Reliability Chaos Lab"
---

# Case Study #1: 에이전트 스트리밍 & 도구 실행 안정성 장애 주입 검증

> **외부 개발자 피드백 → 기존 코드·플레이북 Gap Audit → 로컬 TCP/SSE Fault-Injection 재현(Naive `0/8` vs Hardened `8/8`) → 스킬·플레이북 역반영**까지 검증한 첫 번째 케이스 스터디입니다.  
> 외부 LLM API 비용은 **$0**이며, 누구나 `npm run lab:reliability` 한 줄로 로컬에서 장애 시나리오를 재현할 수 있습니다. *(아래 모든 수치는 로컬 모의 장애 주입 실험의 측정값이며, 실제 운영 환경의 장애율을 의미하지 않습니다.)*

---

## 1. 출발점: 외부 피드백과 핵심 불변식

`docs/review-demo.md`의 Dogfooding Finding 1(*"스트림이 `message_stop` 없이 끝나도 성공으로 처리됨"*)을 공유한 뒤, 외부 개발자로부터 실전 프로덕션에서 반드시 검증해야 할 **6가지 스트리밍·도구 실행 장애 케이스**와 한 줄 원칙을 피드백받았습니다.

> **Rule of Thumb:** `success = explicit stop reason + valid parse`, never just *"the stream ended"*.
>
> 1. **Disconnect mid-text:** `stop_reason` 없이 끊김 → 미완료로 마킹, 최종 답변으로 절대 저장 금지
> 2. **Disconnect mid tool-call JSON:** 부분 인자는 절대 실행 금지, 완전 파싱되지 않은 호출은 거부
> 3. **Disconnect after tool ran, before result recorded:** 재시도 시 이중 실행 금지 → 원장(ledger) + 멱등성 키 검사
> 4. **Tool ran, model never saw result:** 재실행 대신 원장의 저장 결과를 Replay
> 5. **Retry asks for a different tool call than Attempt 1:** Attempt 1의 부수효과 보상(compensation) 여부를 명시적으로 결정
> 6. **Late or duplicate chunks after reconnect:** 청크 `id` 기준 중복 제거(de-duplicate)

---

## 2. 기존 레포 Gap Audit — 실제로 뚫린 4곳

이 6개 케이스를 우리 저장소의 실제 코드([`harness/lib/llm.mjs`](https://github.com/Xnarin/how-agents-work/blob/main/harness/lib/llm.mjs))와 기존 플레이북(`15`, `18`)에 그대로 대조해 보니, **실제로 4곳의 구멍**이 드러났습니다.

| # | 위치 | 기존 구현에서 발견된 실제 빈틈 | 조치 |
|---|---|---|---|
| **G1** | `harness/lib/llm.mjs` | `sawMessageStop`만 검사하고 **`!stopReason`을 검사하지 않음**(`message_delta` 유실 시 `stopReason: null`로 통과). 깨진 SSE JSON을 조용히 무시(`catch { return; }`). `callClaudeCli`가 `stopReason: 'end_turn'`을 위조. | 즉시 수정 + `tests/test_llm_harness.mjs` 8→12개 테스트로 확장 (`npm run test:harness` 12/12 통과) |
| **G2** | Playbook 18 (`pipe`) | `if (!(await log.claimOnce(...))) continue;`가 중복 실행은 막지만, **이미 실행 완료된 도구의 저장 결과를 모델에 Replay하지 않고 건너뛰는 버그** 존재. | `getLedger()` 기반으로 `DONE` 히트 시 저장된 `tool-result`를 Replay하도록 수정 |
| **G3** | Playbook 18 (`pipe`) | 스트리밍 `input_json_delta`의 엄격한 `JSON.parse` 거부 단계와 재연결 후 중복/지연 청크의 `eventId` dedupe 가드가 코드 레시피에 누락. | `seenEventIds` + `JSON.parse` 거부 + `sawValidFinish` 게이트 추가 |
| **G4** | Playbook 15 & 18 공통 | 도구 실행 *이후* 재시도에서 모델이 Attempt 1과 **다른 도구/인자**를 요청하는 **Divergent Retry**와 보상 정책이 정의되지 않음. | 3종 정책(`replay-first`, `compensate`, `halt`)을 Chaos Lab에서 구현·검증 후 Playbook 15·18에 반영 |

---

## 3. Chaos Lab 아키텍처 (`labs/01-stream-tool-reliability/`)

단순 메모리 함수 Mock이 아니라, 실제 전송 경계와 프로세스 크래시 경계를 그대로 재현하기 위해 **순수 Node.js(`node:http`, `node:fs`, `node:crypto`, `node:test`)**로 4개 모듈을 구축했습니다.

```mermaid
flowchart LR
    S["fault_sse_server.mjs\nLocal HTTP SSE Server\n(TCP socket.destroy / JSON cut / Dup id)"]
    R["naive_runner.mjs vs hardened_runner.mjs\n(Dedupe → Stop Gate → Strict Parse → Ledger → Policy)"]
    L[("ledger.mjs\nDisk WAL (JSONL + fsync)\nexecutionKey + semanticKey")]
    T["mock_tools.mjs\nREAD / IDEMPOTENT_WRITE / UNSAFE_WRITE\n+ Compensate + Real Side-Effect Counter"]

    S -->|"Real HTTP SSE Stream"| R
    R <-->|"Pre-write PENDING / Replay DONE"| L
    R -->|"Execute / Compensate"| T
```

- **`fault_sse_server.mjs`**: 임시 포트(`127.0.0.1:0`)에 실제 HTTP SSE 서버를 띄워 바이트 중간 `res.socket.destroy()`, `stop_reason` 누락, `input_json_delta` 중간 절단, `id:` 중복·지연 청크, LLM `tool_call_id` 재생성, Attempt 2 분기 호출을 결정적으로 주입합니다.
- **`ledger.mjs`**: 호출 직전 `fsyncSync`로 `PENDING`을 디스크에 선기록하는 Append-Only WAL 원장입니다. 프로세스 크래시는 인메모리 인스턴스를 버리고 디스크 파일에서 `new DurableLedger(filePath)`로 콜드 재시작하여 재현합니다. 또한 **재귀적 JSON 정규화(`canonicalizeJson`) 기반 중첩 키 충돌 방지**, **트렁케이트된 마지막 줄(Torn Write) `fsync` 자동 복구**, **파일 중간 손상 시 Fail-Closed(`LedgerCorruptionError`)**, **데드락 방지 정렬 기반 단일 프로세스 비동기 키 락(`withKeyLock`)**을 지원합니다 *(분산/멀티 프로세스 환경에서는 SQLite `BEGIN IMMEDIATE`, Postgres advisory lock 또는 Redis lease + fencing token으로 대체 필요)*.
- **`chaos_fuzz.mjs`**: 시드 고정 Mulberry32 PRNG(`seed=42`)로 100회의 장애 에피소드(조기 실행·랜덤 절단·커밋 전 크래시·분기 재시도 + **중복 청크·크래시·WAL Torn-Write·새 `tool_call_id`가 동시에 겹치는 Compound Fault** 포함)를 로컬 HTTP SSE 서버에 주입해 5개 불변식 위반율을 정량 비교합니다.
- **`mock_tools.mjs`**: `READ`, `IDEMPOTENT_WRITE`(서버 `idempotencyKey` 저장소 보유), `UNSAFE_WRITE`(서버 멱등성 미지원) 3종 도구와 보상(`cancel_seat`) 함수를 모델링하고 실제 외부 부수효과 횟수를 정확히 계측합니다.

---

## 4. 8개 장애 시나리오 실행 결과 (Naive `0/8` vs Hardened `8/8`)

`npm run lab:reliability` 실행 결과(JSON 아티팩트: `evals/reliability_lab_results.json`):

| ID | 장애 시나리오 | Naive Runner (Baseline) | Hardened Runner |
|---|---|---|---|
| **S1** | **Disconnect mid-text** (TCP 절단 + `stop_reason` 누락) | **FAIL** — 잘린 텍스트(`"Final RCA: root cause is "`)를 최종 답변으로 저장 & `stop_reason: null` 통과 | **PASS** — 둘 다 거부(`STREAM_READ_ERROR` / `MISSING_STOP_REASON`), `savedFinalAnswer = null` |
| **S2** | **Disconnect mid tool-call JSON** (`{"orderId":"ord_200","amount":50` 절단) | **FAIL** — 불완전 JSON을 임의 복구해 잘못된 금액(`amount: 50`)으로 `charge_card` 1회 실행! | **PASS** — 거부(`STREAM_READ_ERROR` / `INVALID_TOOL_JSON`), 도구 실행 `0`회 |
| **S3a** | **실행 후 커밋 전 크래시** (동일 `tool_call_id` 재개) | **FAIL** — 이중 결제 (`realSideEffects = 2`) | **PASS** — 디스크 `PENDING` 감지 후 서버 멱등 키로 결과 회수 (`realSideEffects = 1`, `execution_key` 매칭) |
| **S3b** | **실행 후 커밋 전 크래시 + LLM `tool_call_id` 재생성** | **FAIL** — **`tool_call_id`만 검사하는 원장도 새 ID(`toolu_s3b_attempt2_NEW`)에 뚫려 이중 결제(`2`회)!** | **PASS** — `semanticKey(biz_key)` 히트로 결과 회수 (`realSideEffects = 1`) |
| **S3c** | **Two Generals 경계:** `UNSAFE_WRITE`(이메일) 실행 후 커밋 전 크래시 | **FAIL** — 비멱등 이메일을 자동 재시도해 중복 발송 (`2`통) | **PASS** — 자동 재실행 차단, `UNKNOWN_OUTCOME_HALT` (`requiresReconciliation = true`, `1`통) |
| **S4** | **도구 실행·저장 완료, 모델 미수신** (후속 턴 연결 단절) | **FAIL** — 재시도 시 티켓 도구 재실행 (`2`개 중복 생성) | **PASS** — 재실행 없이 원장 결과 Replay (`REPLAYED_STORED_RESULT`, `1`개 생성, 모델 정상 종료) |
| **S5** | **Divergent Retry** (Attempt 1: `A1` 예약 → Attempt 2: `B2` 요청) | **FAIL** — 고아 부수효과 발생! 두 좌석 모두 활성(`[trip_501:A1, trip_501:B2]`) | **PASS** — 3종 정책 모두 검증: `replay-first`(`[A1]`), `compensate`(`A1` 취소 후 `[B2]`), `halt`(`B2` 차단) |
| **S6** | **재연결 후 중복·지연 SSE 청크** (`id:` 중복 송출) | **FAIL** — 텍스트 오염(`"Order confirmed.confirmed.Order "`) & 도구 JSON 문법 붕괴(`parseErrors = 1`) | **PASS** — 중복/지연 청크 3건 drop, 원문 텍스트 & 유효한 도구 JSON 보존 |

### 4-1. 확장 신뢰성 스위트 (9 Suites · 46 Isolated Tests + 100-Run Seeded Fault Benchmark)

결정적 8개 시나리오 외에 요청 충돌(`IDEMPOTENCY_CONFLICT`), 프로토콜 경계, 디스크 손상, 단일 프로세스 동시성, 그리고 기존 JSONL 원장의 다중 인스턴스 한계를 추가로 검증했습니다(`npm run test:reliability`, 안전성 검증 45건 + 알려진 한계 baseline 1건):

| 테스트 스위트 | 검증 방식 | 결과 |
|---|---|---|
| **Suite 1 — Core 6 Feedback + Dual-Key & Two-Generals** (`11 tests`) | `S1a/b`, `S2`, `S3a/b/c`, `S4`, `S5`(3정책 개별), `S6` 독립 검증 | **11 / 11 PASS** |
| **Suite 2 — Stream & Tool Schema Boundary Guards** (`6 tests`) | 정상 EOF + 깨진 도구 JSON / 미닫힘 블록 / 필수 인자 누락 / 배열 인자 / 깨진 SSE 프레임 / 비보상 분기 Fail-Closed | **6 / 6 PASS** |
| **Suite 3 — Event-Boundary Exhaustive & Sampled Byte Cut** (`3 tests`) | 텍스트·도구 스트림의 **모든 SSE 이벤트 경계(1..N-1) 전수 검사** + **65개 바이트 오프셋 표본 절단**(텍스트 30 + 도구 35)에서 실제 TCP `socket.destroy()` | 오판 저장 **0건**, 부분 실행 **0건** |
| **Suite 4 — Multi-Tool Crash & WAL Durability** (`4 tests`) | 3-도구 턴 중 2번째 도구 크래시 후 재개(`#1 REPLAYED / #2 RECOVERED / #3 EXECUTED`) + WAL 마지막 줄 Torn-Write 자동 복구 + 중간 줄 손상 `LedgerCorruptionError` Fail-Closed + CAS 중복 거부 | **4 / 4 PASS** |
| **Suite 5 — In-Process Async Concurrency Races** (`3 tests`) | 단일 프로세스 내 5개 비동기 워커가 `Promise.all`로 동일 `executionKey` · 서로 다른 5개 `tool_call_id`(동일 `semanticKey`) · `UNSAFE_WRITE` 이메일에 동시 경합 *(멀티 프로세스/다중 인스턴스에서는 별도 DB 락 필요)* | 단일 프로세스 경합에서 외부 부수효과 **1회** |
| **Suite 6 — Seeded 100-Run Fault Benchmark** (`seed=42`, `100 runs`) | 모의 **단일 장애 81회**(`midText=26`, `midToolJson=13`, `postExecCrash=22`, `dupChunk=13`, `divergent=7`) + **복합 장애 19회**(중복 청크 + 커밋 전 크래시 + WAL Torn-Tail + 새 `tool_call_id`) 주입 *(실제 운영 장애율 아님)* | 정의된 실험에서 **Naive `100/100` 위반** → **Hardened `0/100` 위반** |
| **Suite 7 — Code-Review Regressions** (`10 tests`) | 중첩 객체 `semanticKey` 정규화, Saga 사전 보상 가능성 검사(비보상 도구 혼합 시 선행 취소 방지; 보상 실행 도중 실패 시 재시도/DLQ 한계는 잔존) + `runId` 락, `max_tokens`/`refusal`/불일치 `stop_reason` 차단, `DeterministicToolError → FAILED`, CRLF SSE, HTTP 503 가드, 조기 실행 차단 | **10 / 10 PASS** |
| **Suite 8 — `IDEMPOTENCY_CONFLICT` Protection** (`7 tests`) | `DONE`·`PENDING`·`UNKNOWN`·`FAILED` 상태에서 동일 `executionKey`의 다른 주문/금액/도구/중첩 값 및 교차 키 충돌 감지 (`IDEMPOTENCY_CONFLICT` 반환, 기존 결과 재사용·재실행·원장 덮어쓰기 금지). 키 순서만 바뀐 동일 요청은 정상 Replay | **7 / 7 PASS** |
| **Baseline Limitation — JSONL 2-Instance Split** (`1 test`, 알려진 한계 재현) | 동일 JSONL 파일에 `DurableLedger` 인스턴스 2개를 미리 생성해 `UNSAFE_WRITE` 이메일을 순서대로 호출 → 별도 메모리 상태 때문에 **2회 중복 발송** 발생 확인 | **Known Limitation 재현 확인** *(안전성 통과 항목 아님)* |

#### `FAILED` 상태에서의 수정 요청 정책
- **동일 `executionKey` + 다른 인자/도구:** `FAILED` 상태라도 `IDEMPOTENCY_CONFLICT`로 거부합니다. `executionKey`(`runId:toolCallId`)는 단일 도구 호출 단위의 불변 감사 식별자이므로, 다른 인자나 도구로 덮어쓰면 실패 이력이 손상됩니다.
- **동일 `executionKey` + 동일 인자** (외부 전제조건 해소 후 재시도) 또는 **새로운 `tool_call_id` + 수정된 인자**는 허용합니다.

---

## 5. 이 실험이 증명한 핵심 트레이드오프 3가지

### ① 왜 `tool_call_id` 기준 멱등성 키만으로는 부족한가 (`S3a` vs `S3b`)
- 워커 재개나 네트워크 재전송에서는 같은 `tool_call_id`가 다시 들어오므로 `executionKey = ${runId}:${toolCallId}`로 막을 수 있습니다(`S3a`).
- 하지만 **LLM 턴 자체를 재시도하면 모델이 완전히 새로운 `tool_call_id`를 발급**합니다(`S3b`). 이때 `tool_call_id`만 보는 원장은 미스가 발생해 부수효과를 2번 실행합니다.
- **해결:** 원장에 `executionKey`와 **비즈니스 의미 키** `semanticKey = sha256(runId | toolName | canonicalBusinessTarget)`를 이중 인덱싱합니다.

### ② 해결 불가능한 경계 — Two Generals (`S3c`)
- 외부 API가 idempotency key를 지원하지 않는 `UNSAFE_WRITE`(이메일 발송, 레거시 POST 등)에서 **호출 직후·원장 `DONE` 기록 전 크래시**가 발생하면, 어떤 재시도 로직도 "실행됐는지 안 됐는지"를 자체 판별할 수 없습니다.
- **해결:** 호출 직전 `PENDING`을 디스크에 `fsync` 선기록해 두고, 재개 시 `UNSAFE_WRITE`가 `PENDING`이면 **절대 자동 재실행하지 않고 `UNKNOWN_OUTCOME_HALT`로 멈춰 확인 조회(reconciliation) 또는 HITL로 넘깁니다.**

### ③ Divergent Retry — Attempt 1과 Attempt 2가 다른 도구를 부를 때 (`S5`)
- 인자나 도구 이름이 바뀌면 `executionKey`와 `semanticKey`가 모두 겹치지 않아 고아 부수효과(예: 좌석 `A1`과 `B2` 동시 예약)가 생깁니다.
- **해결:** 재시도 계층에서 정책을 명시적으로 선택합니다.
  1. **`replay-first` (기본 권장):** Attempt 2 요청 전 원장의 완료된 `(tool_call, tool_result)`를 대화 이력에 먼저 주입해 모델이 이미 일어난 부수효과를 인지하게 함.
  2. **`compensate` (Saga):** Attempt 1을 폐기하는 분기라면 보상 가능한 커밋에 `undo/compensate`를 실행해 `COMPENSATED`로 기록한 뒤 Attempt 2 진행 (보상 불가 도구가 섞여 있으면 자동으로 `halt`로 fail-closed).
  3. **`halt`:** 비가역 부수효과가 있을 때 즉시 중단하고 운영자/사용자 판단 요청.

---

## 6. 로컬 재현 방법 ($0, 2초 이내)

```bash
# 1. 실제 하네스(harness/lib/llm.mjs) 스트림/JSON/CRLF/재시도 회귀 테스트 (13/13)
npm run test:harness

# 2. 8개 결정적 장애 시나리오 + 시드 100회 모의 장애 실험(단일 81 + 복합 19) 실행
npm run lab:reliability

# 3. 9개 스위트 46개 독립 테스트 (안전성 검증 45건 + JSONL 2인스턴스 한계 baseline 1건)
npm run test:reliability
```
