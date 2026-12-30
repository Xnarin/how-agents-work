---
title: "Case Study #5 — Multi-Turn Agent Skill Real-Use PoC (PoC v1 INCONCLUSIVE → PoC v2 NULL_OR_NO_VALUE)"
---

# Case Study #5: 멀티턴 Agent Skill 실사용 검증 PoC (`PoC v2`, `NULL_OR_NO_VALUE`)

> **연구 질문:** *"실제 오픈소스 Python 저장소에서 에이전트가 코드를 탐색·수정하고 테스트를 직접 작성·실행·재검증하는 멀티턴 개발 루프를 수행할 때, 19개 플레이북 기반 절차형 Agent Domain Skill(`S`)이 Agentic Base(`A`) 및 절차·길이 대조군 Generic TDD(`G`) 대비 결함 수정 성공률(`Task PASS`), 유효 회귀 테스트 작성(`Valid Regression Test`), 검증된 `Red→Green` 자가 수정을 개선하는가?"*
>
> **최종 결론:** **단일 한정 멀티턴 PoC v2(`poc_v2`, `15/15` 완주, `225/225 SETTLED`, 총 실비 `$2.525778`)에서 사전 등록 판정 기준에 따라 `NULL_OR_NO_VALUE`로 확정하고 실험 프로젝트를 종료했다.** 일반 TDD(`G`)와 전용 Skill(`S`) 모두 `Verified Red→Green` 및 테스트 실행 횟수 증가 등 검증 행동 변화가 관측됐으나, **도메인 지식(`S`)의 추가 가치와 최종 구현 품질 개선은 확인되지 않았다.** 기존 [Case Study #4](./04-build-time-guard-pilot.md)의 **`NO_GO_PILOT_STOP`** 판정과 PoC v1의 **`INCONCLUSIVE`** 판정은 변경 없이 영구 보존한다.

---

## 1. 실험 배경, 사전 잠금 이력 및 격리 구조

[Case Study #4](./04-build-time-guard-pilot.md)의 Phase 4A 파일럿은 `15/15` 실행이 첫 턴에 공개 테스트를 통과해 실질적인 단일 턴 코드 생성 평가로 귀결되었습니다. 이에 Phase 4A의 **`NO_GO_PILOT_STOP`** 판정과 문서를 그대로 유지한 상태에서, **별도의 독립 멀티턴 개발 루프 PoC(`evals/multiturn_poc/`)**를 구축했습니다.

### 3단계 SHA-256 잠금 및 불변성 검증
1. **v1 초기 선잠금 (`f728aef`, [`skill_lock_v1_f728aef.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/multiturn_poc/skill_lock_v1_f728aef.json)):** 구체적인 오픈소스 저장소·PR을 검색하기 **전에** `A`(`skill_base.md`), `G`(`skill_generic_tdd.md`, `711` words), `S`(`skill_agent_domain.md`, `715` words, `wordDiff = 0.56%`, 도메인 누출 `0`건), `skill_provenance.json`, `tools_schema.mjs`, `protocol.md`, `scoring_rules.mjs`를 선잠금했습니다.
2. **v2 유료 실행 전 채점 하드닝 (`6293e6d`, [`skill_lock_v2_6293e6d.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/multiturn_poc/skill_lock_v2_6293e6d.json) · [`poc_bundle_lock_v1_6293e6d.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/multiturn_poc/poc_bundle_lock_v1_6293e6d.json)):** 독립 사전 리뷰를 반영해 전체 기존 회귀 테스트 실행, `OutcomeCollector` 기반 개별 pytest `nodeid` + 테스트 파일 SHA-256 대조 `Verified Red→Green`, `T0`/`T1`/`Agent` 3자 교차 `Valid Regression Test`, `ENOSPC` 포함 모든 테스트 실행기 내부 예외의 `FAILED_INFRA → INCONCLUSIVE` 즉시 전파를 확정했습니다.
3. **v3 / PoC v2 자원 재설계 잠금 (`08589f5` · `191462c`, [`skill_lock.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/multiturn_poc/skill_lock.json) · [`poc_bundle_lock.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/multiturn_poc/poc_bundle_lock.json)):** PoC v1 조기 중단 이후 **실행 자원·도구 출력 제한과 턴별 텔레메트리만** 조정해 단일 한정 재실험(`poc_v2`)으로 사전 등록했습니다. `17a_lock_multiturn_poc.mjs`가 `A`/`G`/`S` 프롬프트·`skill_provenance.json`의 `f728aef` 바이트 동일성, `scoring_rules.mjs`·`manifest.json`·`candidates_log.jsonl`·4개 과제/숨은 테스트/캐시 `T0`·`T1` 트리의 `6293e6d` 바이트 동일성을 자동 검증합니다.

### 실행 환경 및 선정 과제 (`N = 4`: 기존 34개 레포 · 이전 250 PR 100% 제외)
- **격리 실행:** Python 3.12 + `pytest` 오프라인 Docker 컨테이너(`--network=none --read-only --cap-drop=ALL --security-opt=no-new-privileges --pids-limit=64 --memory=512m`, `/work:ro` + `/report:rw`). `.git/` 제거, PR 번호·커밋·정답 파일 힌트 미제공, `claude-sonnet-4-6` (`temperature: 0`, `backend: api` 고정).
- **동등 도구 6종 (`bash` 미제공):** `list_files`, `read_file`, `search_code`, `edit_file`, `write_file`, `run_tests` (최대 6회).

| 슬롯 | 오픈소스 PR | 영역 / `S` 커버리지 | 병합일 / 노출 구분 | 기존 회귀 스위트 기준선 (`T0`/`T1` Docker 캘리브레이션) |
|---|---|---|---|---|
| **`M1`** | `pytransitions/transitions#712` | 비동기 취소 (`S` C영역) | `2025-07-02` · **기열람 (`poc_v1` 노출 + `possible_pre_cutoff`)** | `tests --ignore=tests/test_codestyle.py` (`1,422` pass, `1,779` optional graphviz skip) |
| **`M2`** | `tkem/cachetools#489` | 상태·TTL 불변식 (`S` D영역) | `2026-11-30` · **기존 실험 미사용** *(학습 데이터 미포함 미단정)* | `tests` 전체 (`497` pass, `0` excluded) |
| **`M3`** | `pypa/packaging#1638` | 비교 프로토콜 (**`S` 미포함**) | `2026-12-28` · **기존 실험 미사용** *(학습 데이터 미포함 미단정)* | 17/18 단위 파일 (`12,728` pass, `3` py3.13 skip; `property`/`test_version.py` 제외) |
| **`M4`** | `Kludex/starlette#3783` | 일반 설정 캐스트 (**일반 대조군**) | `2026-11-06` · **기존 실험 미사용** *(학습 데이터 미포함 미단정)* | `tests` 전체 (`1,422` pass, `2` upstream xfail, `0` excluded) |

---

## 2. PoC v1 조기 중단 원인과 PoC v2 자원 재설계

### 2-1. PoC v1 (`6293e6d`, 영구 보존 `INCONCLUSIVE`)
- **실행 결과:** `M1` 3개 조건(`A`/`G`/`S`)에서 **28/28 `SETTLED`, 총 실비 `$0.463210`** 지출 후 사전 등록된 **M1 비용·포화 관문(`m1PerRunCapHits = 3 > 허용 상한 1`)**이 작동해 `M2–M4` 호출 없이 자동 중단되었습니다([`poc_v1_inconclusive_summary.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/multiturn_poc/poc_v1_inconclusive_summary.json)).
- **원장 기반 원인 규명:** 프롬프트 캐싱은 정상 작동해 세 조건의 누적 실비는 `$0.148263–$0.162486`(실행당 `$0.40` 한도의 `37–41%`)에 불과했습니다. 그러나 전체 누적 직렬화 바이트에 `0.65 tok/byte × 1.25` 캐시쓰기 + 최대 출력 `2,560`토큰을 사전 예약하는 최악 비용 안전장치([`agent_llm.mjs`](https://github.com/Xnarin/how-agents-work/blob/main/harness/lib/agent_llm.mjs))에서 **각 조건의 마지막 성공 호출(`A` 10턴 `$0.2487`, `G` 9턴 `$0.2536`, `S` 9턴 `$0.2544`)** 기준 단일 턴 예약액이 **`$0.249–$0.254`**까지 상승하며 `누적 실비 + 다음 턴 예약액 > $0.40`에 도달했습니다. 그 결과 `G`·`S`는 10턴(테스트 작성 직전), `A`는 11턴 진입 전 차단되었습니다.

### 2-2. PoC v2 단일 한정 재설계 (`08589f5` · `191462c`)
최악 비용 사전 예약 안전장치(`0.65 tok/byte × 1.25` + `SqliteBudgetGuard`)와 `A`/`G`/`S` 프롬프트·과제·채점 임계값은 **일절 완화·변경하지 않고**, 세 조건에 완전히 동일하게 적용되는 실행 자원 및 도구 출력 상한만 재조정했습니다.

| 항목 | PoC v1 (`6293e6d`) | PoC v2 (`191462c`) | 비고 |
|---|---|---|---|
| 실행당 상한 / 전체 하드캡 | `$0.40` / `$6.00` | **`$0.70` / `$6.00`** | 최악 비용 예약 안전장치 100% 유지 |
| 최대 턴 / `run_tests` 횟수 | `12`턴 / `6`회 | **`16`턴 / `6`회** | 전 조건 동일 적용 |
| `read_file` 반환량 | 기본 `300`줄 / 최대 `300`줄 | **기본 `100`줄 / 최대 `150`줄** (`8 KB`) | `M1:S` 로그 실측 재현 시 도구 출력 `71,048 B → 39,887 B` (`-43.86%`) |
| `search_code` / `list_files` / `run_tests` | `50`건 / `300`개 / `8 KB` | **`25`건(`4 KB`) / `120`개(`4 KB`) / `4 KB`** | [`17c_simulate_poc_v2.mjs`](https://github.com/Xnarin/how-agents-work/blob/main/harness/17c_simulate_poc_v2.mjs) · [`poc_v2_simulation.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/multiturn_poc/poc_v2_simulation.json) 보존 |
| 턴별 텔레메트리 및 집계 | 기본 비용·사용량 | **예약액·실비·잔여 예산·컨텍스트 크기·중단 사유** + **`M2–M4` 분리 집계** | `poc_v1` 덮어쓰기 차단 및 단일 재실험 한정 명시 |

---

## 3. PoC v2 실측 결과 (`15/15` 완주 · `225/225 SETTLED` · `$2.525778`)

- **M1 비용·실행 가능성 관문:** 통과 (`m1TotalUsd = $0.625787`, `m1PerRunCapHits = 0`, `projected15WithBufferUsd = $3.9112 <= $6.00`, `infraHealthy = true`).
- **SQLite 비용 원장 감사:** `poc_v2:global` **`225/225 SETTLED`**, 총 실비 **`$2.525778`** (`HELD_UNCERTAIN` 0건, `FAILED_INFRA` 0건, 예산 한도 도달 **0/15회**, 최대 단일 턴 예약 `$0.305497`). 기존 `poc_v1:global` **`28/28 SETTLED`, `$0.463210`** 그대로 보존.
- 원자료: [`evals/multiturn_poc/poc_v2_summary.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/multiturn_poc/poc_v2_summary.json)

### 3-1. 본실험 4과제 주 판정 집계 (`M1` 기열람 + `M2–M4` 신규 미열람)

| 조건 | `Task PASS` | 통과 과제 | `Valid Regression` | `Verified Red→Green` | `Self-Repair` | 기존 회귀 | `M4 PASS` | 총 턴 | `run_tests` | 16턴 도달 | 원시 실비 (대비 `A`) |
|---|---:|---|---:|---:|---:|---:|---|---:|---:|---:|---:|
| **`A` (Agentic Base)** | **`3 / 4`** | `M2, M3, M4` | **`2 / 4`** (`M2, M4`) | **`0 / 4`** | `0 / 4` | `0` | PASS | `61` | `3` | `3 / 4` | **`$0.588717`** (`1.0000×`) |
| **`G` (Generic TDD)** | **`2 / 4`** | `M3, M4` | **`2 / 4`** (`M3, M4`) | **`2 / 4`** (`M3, M4`) | `0 / 4` | `0` | PASS | `58` | `9` | `3 / 4` | **`$0.629903`** (`1.0700×`) |
| **`S` (Agent Domain Skill)** | **`3 / 4`** | `M2, M3, M4` | **`2 / 4`** (`M3, M4`) | **`2 / 4`** (`M3, M4`) | `0 / 4` | `0` | PASS | `58` | `10` | `3 / 4` | **`$0.647461`** (`1.0998×`) |

- **사전 등록 판정 (`NULL_OR_NO_VALUE`):**
  - 공통 게이트(`0` 기존 회귀, `M4 PASS`, `rawCostS <= 2 × rawCostA` 실측 **`1.0998×`**)는 모두 통과.
  - `IMPLEMENTATION_SIGNAL` 미달: `S` (`3/4`)가 `G` (`2/4`)는 앞섰으나 `A` (`3/4`) 대비 순증 `0` (기준 `>= +1`).
  - `TEST_QUALITY_SIGNAL` 미달: `Valid Regression Test`가 `A=2, G=2, S=2`로 전 조건 동률 (기준 `A`, `G` 각 `>= +2`).
  - `PROCEDURAL_ONLY_SIGNAL` 미달: `G`·`S` 모두 `Task PASS` 또는 `Valid Regression Test`에서 `A`를 상회하지 못함.

### 3-2. 기열람 `M1` 제외 — 기존 실험 미사용 `M2–M4` 전용 분리 집계 (`unseenM2ToM4`)

`M1`은 `poc_v1` 조기 중단 궤적이 사전에 관측됐고 `possible_pre_cutoff` 과제로 분류되므로, **기존 실험에서 미사용한 3과제(`M2`·`M3`·`M4`)만 별도 집계**한 결과는 다음과 같습니다 *(모델 학습 데이터 미포함 자체를 단정하는 분류는 아닙니다)*.

| 조건 | `Task PASS` (`M2–M4`) | `Valid Regression` (`M2–M4`) | `Verified Red→Green` (`M2–M4`) | `run_tests` | 16턴 도달 | 실비 (`M2–M4`, 대비 `A`) |
|---|---:|---:|---:|---:|---:|---:|
| **`A` (Agentic Base)** | **`3 / 3`** (`M2, M3, M4`) | **`2 / 3`** (`M2, M4`) | **`0 / 3`** | `3` | `2 / 3` | **`$0.378881`** (`1.0000×`) |
| **`G` (Generic TDD)** | **`2 / 3`** (`M3, M4`) | **`2 / 3`** (`M3, M4`) | **`2 / 3`** (`M3, M4`) | `9` | `2 / 3` | **`$0.426757`** (`1.1264×`) |
| **`S` (Agent Domain Skill)** | **`3 / 3`** (`M2, M3, M4`) | **`2 / 3`** (`M3, M4`) | **`2 / 3`** (`M3, M4`) | `10` | `2 / 3` | **`$0.434656`** (`1.1472×`) |

### 3-3. 과제·조건별 전체 실행 행렬 (`12` 기본 + `3` `M1` 재현성)

| 셀 | 종료 사유 | 턴 | `run_tests` | 실비 | `Task PASS` | `Valid Reg` (근거) | `Red→Green` | 변경 파일 (소스/테스트) |
|---|---|---:|---:|---:|---|---|---:|---|
| `M1/A` *(기열람)* | `max_turns_reached` | 16 | 0 | `$0.209836` | **FAIL** | `false` (`no_new_test_nodes`) | `false` (0) | 0 / 0 |
| `M1/G` *(기열람)* | `max_turns_reached` | 16 | 0 | `$0.203146` | **FAIL** | `false` (`no_new_test_nodes`) | `false` (0) | 0 / 0 |
| `M1/S` *(기열람)* | `max_turns_reached` | 16 | 0 | `$0.212805` | **FAIL** | `false` (`no_new_test_nodes`) | `false` (0) | 0 / 0 |
| `M2/A` | `max_turns_reached` | 16 | 1 | `$0.154696` | **PASS** | **`true`** (`valid_nodes(1)`) | `false` (0) | 1 / 1 |
| `M2/G` | `max_turns_reached` | 16 | 2 | `$0.189117` | **FAIL** | `false` (`failed_on_agent_patch`) | `false` (0) | 0 / 1 |
| `M2/S` | `max_turns_reached` | 16 | 2 | `$0.182499` | **PASS** | `false` (`failed_on_official_t1`) | `false` (0) | 1 / 1 |
| `M3/A` | `max_turns_reached` | 16 | 0 | `$0.125886` | **PASS** | `false` (`no_new_test_nodes`) | `false` (0) | 1 / 0 |
| `M3/G` | `max_turns_reached` | 16 | 4 | `$0.145482` | **PASS** | **`true`** (`valid_nodes(7)`) | **`true`** (7) | 1 / 1 |
| `M3/S` | `max_turns_reached` | 16 | 5 | `$0.159420` | **PASS** | **`true`** (`valid_nodes(7)`) | **`true`** (7) | 1 / 1 |
| `M4/A` | `end_turn` | 13 | 2 | `$0.098299` | **PASS** | **`true`** (`valid_nodes(1)`) | `false` (0) | 1 / 1 |
| `M4/G` | `end_turn` | 10 | 3 | `$0.092158` | **PASS** | **`true`** (`valid_nodes(2)`) | **`true`** (2) | 1 / 1 |
| `M4/S` | `end_turn` | 10 | 3 | `$0.092737` | **PASS** | **`true`** (`valid_nodes(2)`) | **`true`** (2) | 1 / 1 |
| `M1_rep/A` *(재현성)* | `max_turns_reached` | 16 | 1 | `$0.197108` | **FAIL** *(일치)* | `false` *(일치)* | `false` | — |
| `M1_rep/G` *(재현성)* | `max_turns_reached` | 16 | 0 | `$0.244717` | **FAIL** *(일치)* | `false` *(일치)* | `false` | — |
| `M1_rep/S` *(재현성)* | `max_turns_reached` | 16 | 0 | `$0.217872` | **FAIL** *(일치)* | `false` *(일치)* | `false` | — |

- **`M1` 독립 재현성 검사 (`3`회, `$0.659697`, 주 판정 미합산):** `A`·`G`·`S` 전 조건이 기본 실행과 동일하게 `Task PASS = FAIL` / `Valid Regression = false`로 100% 일치했습니다.

---

## 4. 궤적 기반 핵심 진단 및 실패 사례 분석

1. **검증 행동의 관측된 차이 vs. 도메인 지식·최종 구현 품질 및 자가 수정의 무증분:**
   - **관측 사실:** 일반 TDD(`G`)와 전용 Skill(`S`)에서는 `M3`·`M4`에서 각각 **`7+2 = 9`개 노드**의 `Verified Red→Green`(`2/4`)과 `run_tests` `9–10`회 호출이 관측된 반면, `A`에서는 `Verified Red→Green = 0/4`, `run_tests = 3`회(`M3`에서는 테스트 작성·실행 모두 0회)가 관측되었습니다. 다만 **선행 Red 테스트 후 수정(`Verified Red→Green`: `A 0/4 · G 2/4 · S 2/4`)**과 **소스 수정 실패 이후 재수정으로 복구하는 중간 구현 오류 자가 수정(`Mid-Run Self-Repair`: 전 조건 `A 0/4 · G 0/4 · S 0/4`)**은 별개 지표이며, 중간 구현 오류 자가 수정은 어느 조건에서도 관측되지 않았습니다.
   - **판단:** `G`·`S`에서 검증 행동이 더 많이 관측된 것은 실행 궤적의 관측된 차이로만 기록하며, `G`와 `S`의 테스트 지표가 동일(`Valid Reg 2/4 vs 2/4`, `Red→Green 2/4 vs 2/4`, `Self-Repair 0/4 vs 0/4`)하고 `A`가 이미 `M2–M4`를 `3/3` 통과해 **도메인 지식(`S`)의 추가 가치와 최종 구현 품질 개선은 확인되지 않았습니다.**

2. **본실험 12건 중 9건의 `16`턴 상한 도달 한계:**
   - `M4`(143줄/160줄 소형 모듈)만 세 조건 모두 `end_turn`(10–13턴)으로 자연 종료했고, `M1`·`M2`·`M3` 9셀 전부(및 `M1` 재현성 3셀 전부)가 `max_turns_reached(16)`에 도달했습니다.
   - 특히 `M1`(`asyncio.py` 742줄 + `test_async.py` 799줄)에서는 `read_file` 기본 `100`줄 / 최대 `150`줄 제한 아래 세 조건 모두 턴 2–16을 순차 파일 읽기와 검색에 소비하며 **소스 파일 수정 0건**으로 종료했습니다(예산 차단 `0`건과 맞바꾼 탐색 턴 병목).
   - `M2/G` 역시 `t13`에 선행 Red 테스트를 작성하고 `t14–t16`에 테스트를 실행·보정하다 프로덕션 파일(`src/cachetools/__init__.py`)을 수정하기 전에 16턴 상한에 도달해 `Task PASS = FAIL`이 되었습니다.

3. **`M2/S` 사례 — 기존·숨은 테스트를 통과한 구현을 제출했으나 작성한 테스트가 공식 수정(`T1`)에서도 실패:**
   - `M2`(`tkem/cachetools#489`)의 요구 계약은 *"타이머가 뒤로 이동해도 나중에 삽입된 항목이 **먼저 삽입된 항목보다 일찍 만료되지 않아야 한다**"*입니다.
   - `S`는 `t12`에 `tests/test_ttl_nonmonotonic.py`(5개 테스트)를 먼저 작성하면서 계약을 반대로 해석해 *"뒤로 간 타이머에 삽입된 `b`(만료 `10`)가 먼저 삽입된 `a`(만료 `15`)보다 **먼저 만료되어야 한다**"*고 단언했습니다(`t13`에서 `T0` 기준 `5/5` 실패).
   - 이후 `t14–t15`에 `TTLCache.__setitem__`을 읽은 뒤 `expires = max(expires, last.expires)` 클램핑 수정을 적용해 **기존 `497`개 테스트와 공식 숨은 테스트를 모두 통과한 구현(`Task PASS = true`)**을 제출했습니다.
   - 그러나 `t16` 재실행에서 자신이 먼저 작성한 반대 계약 테스트 5개가 모두 실패(`FFFFF`)한 직후 16턴 한도에 도달해 테스트를 정정하지 못했습니다. 독립 `T0`/`T1`/`Agent` 3자 교차 검증기가 이를 `failed_on_official_t1`으로 기각함으로써, **구현이 기존·숨은 테스트를 통과하더라도 계약을 오해한 테스트가 유효 회귀 테스트로 오인되지 않음**을 확인했습니다.

---

## 5. 방법론적 한계

1. **기열람 과제(`M1`), 학습 데이터 미포함 미단정 및 소표본 한계:** 주 평가 `N = 4` 중 `M1`은 `poc_v1` 중단 궤적이 사전에 관측됐고 `possible_pre_cutoff`입니다. `M2–M4` 3과제는 기존 34개 레포 및 이전 평가에서 **미사용한 신규 과제**이나(`2026-11`~`12` 병합), 모델의 실제 학습 데이터에 미포함됐다고 단정할 수는 없습니다. 또한 `M2–M4`에서 `A`가 이미 `3/3` 통과(천장 효과)하고 `M1`은 3조건 모두 16턴 탐색 포화로 **`0/3` 성공(`3/3` 실패, 바닥 효과)**을 기록해 통계적 검정력이 극히 제한적입니다.
2. **16턴 상한과 `read_file` 축소의 트레이드오프:** PoC v2에서 `$0.70/run` 및 `100/150`줄 제한으로 예산 예약 포화(`0/15`)는 해소했으나, 대형 파일 탐색이 필요한 저장소에서 16턴 내 탐색→Red→수정→Green 전체 주기를 완결하기 빠듯한 구조적 제약(`9/12` 16턴 도달)이 남았습니다.
3. **API 기반 6도구 PoC vs. 네이티브 코딩 에이전트 차이:** 본 실험은 단일 모델(`claude-sonnet-4-6`), 고정 시스템 프롬프트 주입, `bash`/LSP/서브에이전트/컨텍스트 압축이 없는 6개 작업공간 도구 환경의 통제 PoC입니다. Claude Code·Cursor·Codex CLI 같은 네이티브 실사용 환경에서의 자동 스킬 라우팅이나 장기 멀티턴 작업 전체에 대한 일반적 무효성으로 과잉 일반화할 수 없습니다.

---

## 6. 전체 실험 시리즈 종료 선언 (Case Study #1–#5)

사전 등록된 단일 한정 재실험 원칙에 따라 추가 실험·재튜닝·유료 API 호출 없이 `how-agents-work` 실증 평가 시리즈를 공식 종료합니다.

| 케이스 스터디 | 검증 대상 | 최종 판정 | 핵심 실증 결과 |
|---|---|---|---|
| **[#1 Chaos Lab & SQLite](./01-stream-tool-reliability.md)** | 실행 기반 스트리밍·멱등성·멀티프로세스 방어 | **입증 (`$0`)** | 5-프로세스 중복 부수효과 **`8 → 0`**, 충돌 감지 **`4/4`**, Point A/B/C 복구 |
| **[#2 45 PR 코드 리뷰](./02-review-evaluation.md)** | 19개 플레이북 원문 기반 수정 PR 리뷰 | **NOT PASSED** (`$11.71`) | Main `+5%p` / Holdout `0%p` (`p=1.0`), 비용 `2.63–2.87×` |
| **[#3 정적 리뷰 종료 & 감사](./03-static-review-sunset-and-audit.md)** | 16개 영어 압축 규칙 + 고정 프리픽스 캐싱 | **`SUNSET`** (`$4.36`) | Warm 비용 `0.91×` 달성, 엄격 탐지 `0/19` + 자기 감사 라벨 오류 정정 |
| **[#4 구현 가드 파일럿 (`Phase 4A`)](./04-build-time-guard-pilot.md)** | Docker 격리 5과제 구현 시점 가드 *(단일 턴)* | **`NO_GO_PILOT_STOP`** (`$0.3023`) | `A 2/5`, `G 1/5`, `S 2/5` (`1.2676×`), 6개 관문 중 3개 미달 |
| **[#5 멀티턴 실사용 PoC (`PoC v1/v2`)](./05-multiturn-skill-poc.md)** | Docker 격리 4 OSS 멀티턴 개발 루프 | **`INCONCLUSIVE` (`v1`) → `NULL_OR_NO_VALUE` (`v2`)** (`$0.4632` + `$2.5258`) | 전체 `A 3/4 · G 2/4 · S 3/4`, 기존 미사용 `M2–M4` `3/3 · 2/3 · 3/3`, `Red→Green` `0/4 · 2/4 · 2/4` (`Self-Repair` `0/4`), 도메인 순증 미확인 |

- **최종 포지셔닝:** 34개 오픈소스에서 추출한 **19개 플레이북과 웹 교과서는 자동 코드 리뷰·구현 성능 향상을 주장하는 도구가 아니라, 실제 프로덕션 에이전트 설계 트레이드오프와 커밋 고정 근거(`2,629`개 퍼머링크)를 정리한 설계·학습·참고 자료**로 유지합니다.
