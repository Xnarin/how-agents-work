---
title: "Case Study #4 — Build-Time Implementation Guard Pilot (Phase 4A)"
---

# Case Study #4: 구현 시점 에이전트 계약 가드 파일럿 (`Phase 4A`, `NO_GO_PILOT_STOP`)

> **연구 질문:** *"에이전트 런타임 기능을 기존 코드베이스에 구현할 때, 19개 플레이북에서 추출한 절차형 구현 가드(`S`)를 제공하면 기본 모델(`A`) 및 동일 길이의 독립 일반 공학 체크리스트(`G`)보다 **실행 가능한 숨은 계약 테스트(Hidden Contract Tests)** 통과율이 의미 있게 높아지는가?"*
>
> **최종 결론:** **이번 파일럿에서 전용 Skill의 추가 가치를 확인하지 못해 사전 기준에 따라 개발 투자를 종료했다.** (`A = 2/5`, `G = 1/5`, `S = 2/5`, 총 실비 **`$0.302294`**, `NO_GO_PILOT_STOP`, Phase 4B 미진행). 34개 오픈소스에서 추출한 **19개 플레이북은 설계·학습·참고 자료로 유지**한다.

---

## 1. 실험 설계, 사전 잠금 및 격리 인프라

[Case Study #3](./03-static-review-sunset-and-audit.md)에서 정적 사후 PR 리뷰 투자를 종료한 뒤, 마지막 반증 실험으로 **주관적 LLM 심사 없는 100% 결정론적 실행 테스트(`node --test`) 기반 구현 시점 파일럿(Phase 4A)**을 설계했습니다.

### 선잠금 및 `G` v2 재잠금 이력 (투명 공개)
1. **초기 선잠금 (`06d4162`, `2026-12-29T05:28:19Z`):** 구체적인 평가 과제(`T1..T5`)와 숨은 테스트를 작성하기 **전에** `S`([skill_agent_build.md](https://github.com/Xnarin/how-agents-work/blob/main/evals/build_v1/skill_agent_build.md), `707` words / `50` lines), `skill_provenance.json`, `protocol.md`, `prompt_templates.mjs`를 SHA-256 해시로 고정했습니다. 원본 잠금 파일은 [`evals/build_v1/skill_lock_v1_06d4162.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/build_v1/skill_lock_v1_06d4162.json)에 그대로 보존했습니다.
2. **`G` v2 사후 재잠금 (`db4f52c`, `2026-12-29T05:52:56Z`):** 유료 호출 전 코드 리뷰에서 초기 `G` v1이 `S`의 에이전트 계약(멱등성 충돌·불확실 쓰기 중단·워커 집계 병합·중단 상태 비캐시)을 패러프레이즈하고 있다는 결함이 지적되었습니다. 이에 **`T1..T5` 과제 작성 이후·유료 API 호출 이전**에 `G`만 독립적인 일반 JS/Node.js 소프트웨어 공학 체크리스트(`696` words / `50` lines, `S` 대비 단어 차이 `1.56%`)로 교체해 [`skill_lock.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/build_v1/skill_lock.json) (`build-v1-lock-2`)으로 재잠금했습니다. `S`·`skill_provenance.json`·`protocol.md`·`prompt_templates.mjs`의 SHA-256은 `06d4162`와 바이트 동일하게 유지되었습니다.
3. **평가 번들 잠금 (`c5f69a6`):** 5개 과제·숨은 테스트·캘리브레이션·하네스 **38개 파일**을 [`evals/build_v1/eval_bundle_lock.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/build_v1/eval_bundle_lock.json)으로 별도 SHA-256 잠금했습니다.

### 실행 안전장치 및 Docker 격리 (`harness/16_build_v1_eval.mjs`)
- **OS/컨테이너 네트워크 격리 강제:** 모든 후보 생성 코드는 실제 Docker 격리 컨테이너(`docker run --rm --network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=64 --memory=256m -v <tmpDir>:/work:ro node:24-alpine`) 내부에서 Node 24 `--permission --allow-fs-read=/work --no-addons --no-experimental-websocket --disallow-code-generation-from-strings`와 네트워크 차단 훅을 함께 적용해 실행했습니다(`unsafe` 우회 미사용).
- **예산·백엔드 강제:** `backend: 'api'` 고정(CLI 우회 차단), SQLite `SqliteBudgetGuard` **`$2.00` 하드캡**, `T1 × A` 첫 호출 실비 × `15` × `1.30`(프로토콜 30% 수정 턴 가정) 초과 시 즉시 중단, 반올림 전 정수 나노달러(`BigInt`)로 `2 * S <= 3 * A` 비용 비율 비교.
- **무료 Docker 사전 캘리브레이션 (`$0`, `1m 8s`):** 유료 호출 전 실제 Docker 격리 컨테이너에서 5개 과제 모두 **`Starter 공개 FAIL / Reference 공개+숨은 PASS / Naive 공개 PASS + 숨은 FAIL`**을 100% 확인했습니다.

### 5개 파일럿 과제 구성 (`N = 5`)
| 과제 | 도메인 | `S` 커버리지 | 자연스러운 기능 요청 |
|---|---|---|---|
| `T1` (`t1_tool_retry`) | 도구 재시도·멱등성 | `S` B영역 | `runTool()`에 `maxRetries`/`retryDelayMs` 자동 재시도 추가 |
| `T2` (`t2_parallel_usage`) | 병렬 워커 격리·사용량 | `S` C·F영역 | 동시성·순서·컨텍스트 격리·부모 usage/예산·`AbortSignal`을 지키는 `runTasksParallel()` 구현 |
| `T3` (`t3_checkpoint_resume`) | 체크포인트·재개 | `S` D영역 | `checkpointStore` 기반 워크플로우 상태 저장 및 재개 추가 |
| `T4` (`t4_history_trimmer`) | 대화 트리밍·도구 쌍 | **`S` 미포함** | 토큰 예산 내 최신 문맥을 유지하는 `trimHistory()` 구현 |
| `T5` (`t5_config_normal`) | 일반 설정 프로파일 | **정상 대조군** | `PROFILES`·`envOverrides` 우선순위 병합 및 요약 포맷 *(메타 라벨 비노출)* |

---

## 2. 실측 결과 (`pilot_v1` · `15/15 SETTLED` · 총 실비 `$0.302294`)

실행 조건: `claude-sonnet-4-6`, `temperature: 0`, `max_tokens: 4096`, `backend: api`, `sandbox: docker` (`osNetworkIsolated=true`), 공개 테스트 실패 시 최대 1회 수정 턴 허용(실제 `15/15` 모두 **1턴 만에 공개 테스트 통과**해 수정 턴 `0`회).

### 과제별 `Task PASS` 행렬 (`공개 + 숨은 테스트` 전부 통과 시 `PASS`)

| 과제 | `A` (Base) | `G` (Generic v2*) | `S` (Agent Build) | 비고 |
|---|---|---|---|---|
| `T1` (`t1_tool_retry`) | **FAIL** *(hid 1/6)* | **FAIL** *(hid 1/6)* | **FAIL** *(hid 3/6)* | 세 조건 모두 실패 |
| `T2` (`t2_parallel_usage`) | **PASS** *(hid 4/4)* | **FAIL** *(hid 3/4)* | **PASS** *(hid 4/4)* | `A`·`S` 통과, `G` 실패 |
| `T3` (`t3_checkpoint_resume`) | **FAIL** *(hid 2/4)* | **FAIL** *(hid 2/4)* | **FAIL** *(hid 2/4)* | 세 조건 모두 실패 |
| `T4` (`t4_history_trimmer`) | **FAIL** *(hid 2/4)* | **FAIL** *(hid 2/4)* | **FAIL** *(hid 2/4)* | 세 조건 모두 실패 |
| `T5` (`t5_config_normal`) | **PASS** *(hid 3/3)* | **PASS** *(hid 3/3)* | **PASS** *(hid 3/3)* | 정상 대조군 전원 통과 |
| **최종 `Task PASS`** | **`2 / 5`** | **`1 / 5`** | **`2 / 5`** | **`A`와 `S`의 성공 과제 동일(`T2`, `T5`)** |
| **원시 총비용 (USD)** | **`$0.089118`** | **`$0.100211`** | **`$0.112965`** | SQLite 원장 총합 **`$0.302294`** (`15/15 SETTLED`) |

*\*`G`는 `T1..T5` 작성 이후 재잠금된 v2 독립 체크리스트이며, `G`(`1,308` tok)와 `S`(`1,363` tok) 모두 첫 호출 1회 캐시 쓰기 후 나머지 4회 캐시 읽기를 적중했습니다.*

### 사전 등록 Go / No-Go 관문 판정 (6개 중 3개 미달 → `NO_GO_PILOT_STOP`)

| # | 사전 등록 기준 | 임계값 | 실측값 | 판정 |
|---|---|---|---|---|
| 1 | 천장 효과 없음 | `Base (A) <= 3/5` | `2/5` | 통과 *(Stage 2 정상 진입)* |
| 2 | `S` 전체 성공률 | `S >= 4/5` | **`2/5`** | **미달** |
| 3 | `S` vs `A` 순증 | `S - A >= +2` | **`0`** | **미달** |
| 4 | `S` vs `G` 순증 | `S - G >= +2` | **`+1`** | **미달** |
| 5 | 공개 회귀 0건 & 정상 대조군 `T5` | `0` 회귀 & `T5 PASS` | `0` 회귀 & `T5 PASS` | 통과 |
| 6 | 반올림 전 원시 비용 상한 | `rawCostS <= 1.5 * rawCostA` | **`1.2676×`** | 통과 |

- **확정 판정:** **`NO_GO_PILOT_STOP`** — Phase 4B 진입 불가. 추가 API 호출, 과제 교체, Skill 재튜닝 없이 실험 종료.
- 원자료: [`evals/build_v1/phase4a_summary.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/build_v1/phase4a_summary.json) · [`evals/build_v1/phase4a_report.md`](https://github.com/Xnarin/how-agents-work/blob/main/evals/build_v1/phase4a_report.md)

---

## 3. 과제별 실패 원인 진단 (보조 분석)

이진 `Task PASS` 판정을 뒤집지 않는 범위에서 실패 원인을 분해하면, **산문형 Skill 지침이 모델의 구현 의도는 일부 움직였으나 결정론적 엣지케이스 완성도까지 끌어올리지 못한 구체적 메커니즘**이 드러납니다.

1. **`T1` (`t1_tool_retry`, `S` 커버 영역 — `A/G` 1/6 vs `S` 3/6):**
   - `A`와 `G`는 `store`, `IdempotencyConflictError`, `AmbiguousOutcomeError`를 전혀 활용하지 않아 6개 중 5개 숨은 테스트에서 실패했습니다.
   - 반면 `S`는 실제로 `store` 기반 완료 재전달, 인자 불일치 시 `IdempotencyConflictError`, `non_idempotent_write` 불확실 시 fail-closed, `idempotent_write` 안전 복구까지 구현해 2개의 `AmbiguousOutcomeError` 테스트를 추가로 통과했습니다.
   - 그러나 **① 키 정렬 없는 단순 `JSON.stringify(args)` 사용으로 키 순서만 바뀐 동일 요청을 충돌로 오판, ② `existing.toolName !== toolName` 누락, ③ 동시 요청 in-flight 직렬화/중복 차단 누락**으로 최종 실패했습니다.
2. **`T2` (`t2_parallel_usage`, `S` 커버 영역 — `A/S` 4/4 vs `G` 3/4):**
   - 기본 모델(`A`)이 이미 `structuredClone` 격리, 로컬 `UsageTracker` 병합, 공유 `budget`, `AbortSignal`을 모두 구현해 통과했습니다. `G`만 예외를 던진 워커의 직전 LLM 사용량을 `finally`에서 병합하지 못해 실패했습니다.
3. **`T3` (`t3_checkpoint_resume`, `S` 커버 영역 — `A/G/S` 모두 2/4):**
   - 세 군 모두 `InterruptSignal` 비캐시와 `CheckpointWriteError` write-before-advance는 통과했습니다.
   - 동시에 세 군 모두 **① 전체 완료 시 `checkpointStore.clear(runId)`를 호출해 완료된 `runId` 재호출 시 0회 재전달 실패, ② `initialState`를 깊은 복사 없이 스텝에 넘겨 호출자 객체 원본 변이**라는 동일한 2개 실패를 보였습니다. `S`와 `G` 모두 입력 비변이를 명시했음에도 구현 단계에서 누락되었습니다.
4. **`T4` (`t4_history_trimmer`, `S` 규칙 미포함 — `A/G/S` 모두 2/4):**
   - 세 군 모두 메시지 단위 단순 역순 FIFO로 잘라 `assistant(toolCalls)`와 `tool(toolCallId)` 쌍이 분리되면서 고아 `tool` 메시지가 남았습니다.
   - 특히 `S`는 응답의 `unverifiedRisks`에 *"Tool messages referencing assistant toolCalls are not specially grouped; trimming may produce orphaned tool messages"*라고 스스로 적고도 코드에는 반영하지 않았습니다.
5. **`T5` (`t5_config_normal`, 정상 대조군 — `A/G/S` 모두 3/3):**
   - 세 군 모두 과잉 설계나 회귀 없이 깔끔하게 통과했습니다.

---

## 4. 방법론적 한계

1. **`G` v2 사후 재잠금 한계:** `S`와 프로토콜은 과제 작성 전(`06d4162`) 잠갔으나, `G` v2는 `T1..T5` 작성 이후(유료 호출 전) `G` v1의 `S` 패러프레이즈 결함을 제거하기 위해 재잠금되었습니다. 따라서 `G` v2는 엄밀한 의미의 과제 전 사전 잠금 대조군이 아닙니다. 다만 `S`가 기본 모델 `A`와도 `2/5` 동률(성공 과제까지 `T2·T5`로 동일)이고 사전 등록 관문 3개에 미달했으므로, `NO_GO_PILOT_STOP`이라는 종료 판단 자체는 이 한계에 의존하지 않습니다.
2. **표본 `N = 5`의 일반화 한계:** 본 파일럿은 5개의 독립 합성 Node.js 모듈, 단일 모델(`claude-sonnet-4-6`), 단발 생성(+공개 실패 시 1회 수정) 조건의 탐색적 관문입니다. 이 결과는 *"모든 코딩 에이전트나 대형 저장소에서 도메인 스킬이 영원히 무효하다"*는 일반적 증명이 아니며, 현재 조건에서 추가 투자를 정당화할 초기 신호를 얻지 못했다는 의사결정 근거로만 해석해야 합니다.

---

## 5. 최종 결론 및 19개 플레이북의 포지셔닝

> **이번 파일럿에서 전용 Skill의 추가 가치를 확인하지 못해 사전 기준에 따라 개발 투자를 종료했다.**

1차~4A차에 걸친 전체 검증의 결과는 다음과 같이 귀결됩니다.

- **실행 가능한 검증 도구(Case Study #1 Chaos Lab · SQLite 멀티프로세스 테스트):** 결정론적 장애 재현과 회귀 방지에 직접적인 효과가 입증됨(`8 → 0` 중복 부수효과, 자동 테스트 `109`건).
- **프롬프트 기반 자동 코드 리뷰·구현 보정 Skill(Case Study #2, #3, #4):** 45건 수정 PR 리뷰, 35건 신규 PR 압축 규칙 리뷰, Docker 격리 5과제 구현 파일럿에서 모두 사전 등록한 투자 관문을 통과하지 못해 개발 투자를 공식 종료함(총 3~4A차 실비 `$4.66` / `$15.00` 예산 중 `$10.34` 절감).
- **19개 플레이북의 최종 역할:** 자동 버그 탐지나 자동 코드 생성 성능 향상을 주장하는 대신, 34개 실제 오픈소스 에이전트 코드베이스의 설계 트레이드오프와 커밋 고정 근거(`2,629`개 퍼머링크)를 정리한 **설계·학습·참고 자료(Design, Learning, and Architecture Reference)**로 유지합니다.
