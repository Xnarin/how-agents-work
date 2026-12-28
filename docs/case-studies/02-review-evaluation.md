---
title: "Case Study #2 — Code Review Skill Evaluation (45 Real Open-Source Fix PRs)"
---

# Case Study #2: 오픈소스 수정 PR 45건 기반 코드 리뷰 스킬 평가 및 한계 규명

> **연구 질문:** *"실제 오픈소스에서 발생한 에이전트 실행·신뢰성 결함을 검토할 때, 관련 설계 지식을 선택적으로 제공하면 기본 모델보다 결함을 더 정확하게 발견하는가?"*
>
> 기존 v4 아키텍처 설계 평가(`N=6`, LLM-as-a-Judge)는 설계 지식이 **실제 버그 탐지**에 도움이 되는지 증명하지 못했습니다. 이를 검증하기 위해 **실제 병합된 오픈소스 수정 PR 45건(`Pilot 5 + Main 20 + Holdout 20`)**으로 수정 전/후 짝지은(paired) 코드 리뷰 벤치마크를 구축하고, **원자적 SQLite 예산 가드 · 정보 유출 차단 · 하이브리드 블라인드 채점(2-pass 판정기 + 인간 캘리브레이션/감사)** 아래 3단계 실험을 수행한 결과와 **부정적(Null) 결과를 포함한 모든 실측값**을 기록합니다.

---

## 1. 배경 및 실험 설계 (`evals/review/protocol.md`)

### 왜 기존 평가만으로는 부족했는가
- 기존 v4 Ablation(`docs/benchmark.md`)은 근거성 축 제외 시 Arm A 대비 `+1.50점`, Arm B 대비 `+1.75점` 향상을 보였으나, `N=6` 소규모 개방형 설계 질의였고 **응답 길이 차이와 인용 문체에 의한 LLM 심사 편향** 가능성을 배제할 수 없었습니다.
- 기존 Dogfooding(`docs/review-demo.md`)의 결함 6건 발견 역시 지식 4개를 사람이 직접 지정한 집중 감사 결과였으므로, **자동 라우팅을 포함한 일반적 코드 검토 효과**는 미검증 상태였습니다.

### 사전 등록 프로토콜(Pre-Registered Protocol)
모든 유료 API 호출 전에 [`evals/review/protocol.md`](https://github.com/Xnarin/how-agents-work/blob/feat/review-evaluation/evals/review/protocol.md)에 평가 규모, 실험군, 합격·중단 기준, 예산 상한을 고정하고 Git 이력(`1a35fef`, `44efd17`)에 먼저 잠갔습니다.

| 실험군 | 제공 컨텍스트 | 분리 측정하는 효과 |
|---|---|---|
| **Arm A (Baseline)** | 공통 리뷰 시스템 프롬프트 + 코드 스냅샷 | 기본 모델(`claude-sonnet-4-6`) 리뷰 역량 |
| **Arm B (Instructions Only)** | Arm A + `SKILL.md` (플레이북 0개) | 검토 지침 및 사고 프레임의 순수 효과 |
| **Arm C (Full Skill)** | Arm B + 자동 라우팅된 플레이북 최대 2개 | 선택적 오픈소스 설계 지식의 순수 증분 효과 |

### 엄격한 통제 장치 (`harness/11_review_eval.mjs`, `harness/lib/budget.mjs`)
1. **독립 단일 턴 & 무작위 순서:** 모든 `(case_id, variant ∈ {before, after}, arm)` 리뷰는 공유 히스토리 없는 새 단일 턴 호출로 실행하며, 수정 전/후 및 케이스 순서를 시드 기반 무작위 셔플합니다.
2. **정보 유출 원천 차단 (`assertNoMetadataLeakage`):** PR 제목·본문·번호·URL, 커밋 SHA, `diff --git` 헤더, 회귀 테스트 경로, `before`/`after` 라벨이 프롬프트에 1건이라도 포함되면 즉시 `LeakageError`로 중단합니다.
3. **동일 출력 예산:** 모든 실험군에서 지적 최대 **3건**, 출력 상한 **`1,000`토큰**, 결함 없음(`"findings": []`) 응답을 동일하게 허용합니다.
4. **원자적 SQLite 예산 가드 (`SqliteBudgetGuard`):** 유료 호출 전 `node:sqlite` `BEGIN IMMEDIATE` 트랜잭션으로 최악 비용을 선예약하고, 실사용량 확정 시 차액 반환, 스트림 절단 등 과금 불확실 오류 시 예약액 유지(`HELD_UNCERTAIN`), 미등록 모델 및 `0`/음수/`NaN` 예산은 즉시 거부(fail-closed)합니다(`tests/test_llm_harness.mjs` 18/18 통과).

---

## 2. 데이터셋 구축 (`5 + 20 + 20 = 45` PRs, 탈락 후보 `80`건 전수 기록)

외부 오픈소스 원문 코드는 로컬 `.cache/`(gitignored)에만 보관해 저장소에 커밋하지 않으며, 선정·탈락 근거와 라이선스, SHA, 슬라이스 범위는 [`evals/review/manifest.jsonl`](https://github.com/Xnarin/how-agents-work/blob/feat/review-evaluation/evals/review/manifest.jsonl)과 사전 고정 정답표 [`evals/review/gold.jsonl`](https://github.com/Xnarin/how-agents-work/blob/feat/review-evaluation/evals/review/gold.jsonl)에 기록했습니다.

| 단계 | PR 수 | 고유 저장소 | 저장소당 최대 | 기존 34개 외부 비율 | `agent_runtime` 비율 | 기존 KB 중복 | 목적 |
|---|---:|---:|---:|---:|---:|---:|---|
| **1. Pilot** | `5` | `5` | `1` | `5/5 (100%)` | `1/5 (20%)` | `0` | 하네스·형식 검증 및 Judge 캘리브레이션 |
| **2. Main** | `20` | `14` | `2` | `13/20 (65%)` | `17/20 (85%)` | `0` | `A` vs `B` vs `C` 본 평가 & 최대 실패 원인 진단 |
| **3. Holdout** | `20` | `17` | `2` | `13/20 (65%)` | `15/20 (75%)` | `0` | Main 분석 완료 전 미열람 잠금 · 1회 개선 검증 |
| **합계** | **`45`** | — | **`<= 2`** | **`31/45 (68.9%)`** | **`33/45 (73.3%)`** | **`0`** | 탈락 후보 **`80`건** 사유와 함께 `manifest.jsonl` 보존 |

- **선정 조건:** 병합된 수정 PR + 회귀 테스트 존재, 수정 전/후 스냅샷 차이 검증, 기존 `skills/`·`docs/`·`data/pass1/` 209개 파일과 겹침 0건, 명확한 SPDX 라이선스(MIT, Apache-2.0, BSD-3-Clause 등), Main·Holdout 40건 모두 **2026년 11–12월 병합 PR**로 최신 분포 유지(단, 모델 학습 컷오프 시점과 겹칠 잠재 가능성은 한계로 명시).

---

## 3. 채점 체계와 블라인드 캘리브레이션 (`harness/12_score_review.mjs`)

본 평가는 **"100% 수동 채점"이 아니라 하이브리드 블라인드 루브릭 채점(Hybrid Blind Rubric Judging)**을 사용합니다.

1. **자동 위치 대조 + 익명화 (`export-blind`):** 실험군(`A`/`B`/`C`/`C_before`/`C_after`), 수정 전/후(`before`/`after`), 플레이북 파일명, GitHub URL, PR 번호, 근거 태그를 정규식으로 제거하고 `BLIND-001..N`으로 셔플한 뒤 매핑 키를 `blind_key.sealed.json`에 분리 봉인합니다.
2. **2-Pass 블라인드 판정기 (`claude-haiku-4-5`, temperature `0`):** 익명화된 지적 1건과 사전 고정 `gold.jsonl` 루브릭만 보고 `gold_match` / `unrelated_valid` / `ungrounded_fp` / `deferred` 중 하나를 2회 독립 판정합니다.
3. **핵심 지표 — 수정 전/후 구별 성공률(Paired Discrimination):** `before`에서 정확히 탐지(`gold_match`)하고 동시에 `after`에서 동일 결함을 오탐하지 않은 경우만 성공으로 인정해, *"무조건 버그 3건을 주장하는 전략"*을 원천 차단합니다.

### 평가 하네스·채점기에서 실제로 발견하고 수정한 결함 3건
실험 과정에서 모델이 아닌 **평가 파이프라인 자체의 결함**을 3차례 발견해 수정하고 회귀 테스트로 고정했습니다.

| 발견 단계 | 발견한 평가 파이프라인 결함 | 실제 영향 | 수정 및 검증 결과 |
|---|---|---|---|
| **Pilot v1** | `max_tokens=1000`에서 3건(10%)이 JSON 중간 절단 → `extractJsonObject`가 내부 객체를 잘못 파싱 | 형식 정상률 `27/30 (90.0%)`로 Gate(`>=95%`) 탈락 | 필드당 `<= 35 words` 간결 규칙 + `stop_reason === 'max_tokens'` 명시 실패 처리 → **Pilot v2 `30/30 (100%)`**, **Main `98.3%`**, **Holdout `98.3%`** |
| **Pilot v1 캘리브레이션** | 수정본(`after`)에서 이미 적용된 방어 코드(`_close_paused`, `_request_cancel`)의 엣지 케이스를 비판한 지적이 키워드 유사성으로 `gold_match` 오판(`#44`) | 인간 2줄 O/X 감사에서 `53/54` 일치, 1건(`#44`) 반례 적발 (`Agreement 98.15%`, 4-class `κ = 0.9615`, binary `κ = 0.9302`) | `gold.jsonl` 전 항목에 `fix_mechanism` 필드 추가 + Anti-Fix-Critique 규칙 도입 |
| **Main v1 감사** | 위 수정에서 프롬프트에 **`ALREADY-APPLIED FIX MECHANISM`**이라고 표기해, 블라인드 판정기가 `before` 스냅샷에서도 수정이 이미 적용된 것으로 착각 | `before` 정답 **4건**(`main-05` B, `main-06` B/C, `main-09` B)이 `ungrounded_fp`로 거짓 음성 처리 (초기 보고서에서 Arm B가 `5%`로 왜곡될 뻔함) | `BLIND SNAPSHOT RULE` 도입 및 `fix_direction`을 *"권장 수정안(기존 코드 아님)"*으로 명시 분리(`dbf8ea6`) → `main_v1` 재채점에서 **4건 모두 복구(`241/241` pass 일치)** |

---

## 4. 단계별 실험 결과

### 4-1. Stage 1 Pilot (`N = 5`, 백엔드·SDK 핵심 결함)
- **Pilot v1 (캘리브레이션 및 형식 진단):** 형식 정상률 `27/30 (90.0%, Gate 실패)`. 인간 블라인드 감사(`54`개 지적) 결과 Judge 일치율 **`98.15%`**, 4-class Cohen's **`κ = 0.9615`**, binary `gold_match` **`κ = 0.9302`** (`calibrationPassed = true`).
- **Pilot v2 (간결화 규칙 반영 후 재검증):** 형식 정상률 **`30/30 (100.0%)`**, 채점 불가율 **`3.3% (<= 10%)`**, 모호 케이스 **`1건 (< 2)`** → **Stage 1 Pilot Gate 전체 통과**.
  - 탐지율: Arm A `2/5 (40%)`, Arm B `2/5 (40%)`, Arm C `2/5 (40%)` · C 라우팅 적중 `5/5 (100%)`.

---

### 4-2. Stage 2 Main (`N = 20`, 85% `agent_runtime`, 65% 외부 저장소)

수정된 v2 블라인드 판정기(`claude-haiku-4-5`, 2-pass `241/241` 일치) 기준 `main_v1` 집계 결과입니다.

| 실험군 | 결함 탐지율 (Pre-Fix, 95% Wilson CI) | 수정 후 오탐률 *(자동 / 감사)* | 수정 전/후 구별 성공률 *(자동)* | 검토당 근거 없는 지적 | 라우팅 적중 (Any / All) | 평균 비용 / 리뷰 | 지연 `p50 / p95` |
|---|---:|---:|---:|---:|---:|---:|---:|
| **Arm A (Baseline)** | `3/20` (`15.0%`, `5.2–36.0%`) | `0/20` (`0.0%`) | `3/20` (`15.0%`) | `0.35` (`14/40`) | — | `` `$0.0165` `` | `10.8s / 19.5s` |
| **Arm B (`SKILL.md` only)** | `4/20` (`20.0%`, `8.1–41.6%`) | `2/20` (`10.0%`) / `0–1/20`* | `3/20` (`15.0%`) | `0.25` (`10/40`) | — | `` `$0.0171` `` | `11.5s / 19.2s` |
| **Arm C (Full Skill v2.1)** | `4/20` (`20.0%`, `8.1–41.6%`) | `2/20` (`10.0%`) / `0/20`* | `3/20` (`15.0%`) | `0.25` (`10/40`) | `55.0%` (`11/20`) / `15.0%` (`3/20`) | `` `$0.0434` `` (**`2.63×`** A) | `14.6s / 19.5s` |

> *감사 주석:* 자동 판정기가 `after`에서 `gold_match`로 분류한 4건 중 3건(`BLIND-004/f1`, `BLIND-014/f2`, `BLIND-104/f1`)은 이미 적용된 수정 코드(`_sort_results`, 본문 전 카운터, `_compileWithoutId`)의 세부 동작을 비판한 anti-fix critique로 확인되었고, `BLIND-011/f0`(Arm B)은 `BLIND-038/f1`(Arm A)과 동일하게 수정된 `evaluate_while`의 산술을 오독한 사례였습니다. **자동 집계와 감사 기준 모두에서 사전 합격 기준은 통과하지 못했습니다.**

#### Main 짝지은 정확 McNemar 검정 및 Stage 2 Gate 판정
| 비교 (자동 2-pass 기준) | Both Pass | Only Left | Only Right | Both Fail | Exact Two-Sided `p` |
|---|---:|---:|---:|---:|---:|
| `C vs A` (Pre-Fix Detection) | `3` (`main-02,06,09`) | `1` (`main-07`) | `0` | `16` | **`1.000`** |
| `C vs B` (Pre-Fix Detection) | `3` (`main-02,06,09`) | `1` (`main-07`) | `1` (`main-05`) | `15` | **`1.000`** |
| `C vs A` (Paired Discrimination) | `2` | `1` | `1` | `16` | **`1.000`** |

- **사전 등록 Stage 2 Gate:** `C >= A + 15%p` **미달 (`+5.0%p`)**, `C >= B + 10%p` **미달 (`0.0%p`)**.
- **Arm C의 유일한 순증 탐지 사례:** `main-07` (`stanfordnlp/dspy#11309`, `History.format`에서 `tool_call_results` 순서 불일치 시 조용히 무효화되는 버그)은 Arm A·B가 놓쳤으나 Arm C만 정확히 탐지했습니다.

#### Main #1 실패 원인 진단 (Holdout 열람 전 수행)
1. **라우터의 `15-reliability.md` 편향 붕괴 (`19 / 20 = 95%`!):**
   - `REVIEW_ROUTER_SYSTEM`의 JSON 출력 예시에 `"selected_refs": ["15-reliability.md"]`가 리터럴로 들어가 있어 모델이 이를 앵커링했고, 20건 중 19건에서 2개 슬롯 중 1개를 `15-reliability.md`가 점유했습니다.
   - 그 결과 `04-tool-calling.md`(0회), `13-cost-optimization.md`(0회), `17-security-and-guardrails.md`(0회), `08-multi-agent.md`(0회), `12-observability.md`(0회) 등 도메인 핵심 플레이북이 밀려나 **라우팅 적중률(Any)이 Pilot `100%` → Main `55.0%`**, **All 적중률이 `15.0%`**로 급락했습니다.
2. **설계용 플레이북 원문 주입으로 인한 컨텍스트 비대화:**
   - 리뷰 모드에 맞지 않는 `SKILL.md`의 5-Mode 마크다운 템플릿과 각 플레이북 3장(`## 3. 최소 실행 참조 구현 패턴`, 70~100줄 토이 Python 예제)까지 원문 그대로 주입되면서, Arm C의 평균 입력 토큰이 **15,794토큰**(Arm A `2,934`토큰의 **`5.4배`**, 비용 **`2.63배`**)으로 비대해졌습니다.

---

### 4-3. Stage 3 Holdout 1회 개선 검증 (`N = 20`, 미열람 PR, `A` vs `C_before` vs `C_after`)

`protocol.md` 중단 기준 #4(**가장 큰 실패 원인 하나에 대해 1회만 개선 후 결과 투명 공개**)에 따라 Holdout 코드를 단 한 줄도 열람하지 않은 상태에서 커밋 `dbf8ea6`으로 개선안(`C_after`)을 먼저 잠그고, 동일 실행(`holdout_v1`)·동일 블라인드 팩에서 `A`, `C_before`, `C_after`를 1:1 비교했습니다.

#### 1회 개선안 (`C_after` — Review-Mode Selective Knowledge Delivery)
1. **비편향 코드 심볼 라우터 (`REVIEW_ROUTER_SYSTEM_V2`):** JSON 예시에서 `"15-reliability.md"` 리터럴 앵커 제거, 코드 심볼·임포트 기반 도메인 매핑 규칙과 `15-reliability.md` 기본값 선택 금지(Anti-Default) 규칙 명시, 해당 도메인이 없으면 `[]`(0개) 허용.
2. **Review-Lens 플레이북 증류 (`extractReviewLens` + `extractReviewSkillInstructions`):** 각 플레이북의 3장 토이 코드 레시피와 `SKILL.md`의 충돌 마크다운 템플릿을 제거하고 **1장 안티패턴 · 2장 PR 교훈 · 4장 체크리스트**만 유지.
3. **2-Pass 리뷰 순서 명시:** 플레이북을 보기 전에 **코드 줄 단위 결함 감사(제어 흐름, 불리언/진리값 조건, 인덱싱·이스케이프·취소 처리)**를 먼저 수행하도록 지시.

#### Holdout 20건 실측 비교표 (`evals/review/summary.json`)
| 실험군 | 결함 탐지율 *(Pre-Fix, 95% CI)* | 수정 후 오탐률 *(자동 / 봉인 해제 전 감사)* | 수정 전/후 구별 성공률 *(자동 / 감사)* | 검토당 근거 없는 지적 | 라우팅 적중 (Any) | `15-reliability.md` 선택 빈도 | 평균 입력 토큰 (`before`) | 캐시 읽기 / 쓰기 토큰 (40리뷰) | 평균 비용 / 리뷰 | 지연 `p50 / p95` |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| **Arm A (Baseline)** | `1/20` (`5.0%`, `0.9–23.6%`) | `1/20` (`5.0%`) / `1/20` | `0/20` (`0%`) / `0/20` | `0.125` | — | — | `2,561` | `0 / 0` | `` `$0.0133` `` | `7.7s / 13.0s` |
| **`C_before` (개선 전)** | `0/20` (`0.0%`, `0.0–16.1%`) | `3/20` (`15.0%`) / `0/20` | `0/20` (`0%`) / `0/20` | `0.175` | `30.0%` (`6/20`) | **`15/20` (`75%`)** | `12,577` | `293,960 / 134,689` | `` `$0.0372` `` | `12.6s / 20.5s` |
| **`C_after` (개선 후)** | `1/20` (`5.0%`, `0.9–23.6%`) | `2/20` (`10.0%`) / `0/20` | `0/20` (`0%`) / `1/20` (`5%`) | `0.150` | **`60.0%` (`12/20`)** | **`1/20` (`5%`)** | **`9,768` (`-22.3%`)** | `150,881 / 150,940` | `` `$0.0382` `` (`+2.6%`) | **`11.8s / 18.1s`** |

- **짝지은 정확 McNemar 검정:** `C_after vs C_before` 탐지 `onlyLeft=1 (holdout-05), onlyRight=0, p = 1.000`; `C_after vs A` 탐지 `bothPass=1, onlyLeft=0, onlyRight=0, p = 1.000`.
- **봉인 해제 전 블라인드 감사 (`preUnsealBlindAudit`):** `blind_key.sealed.json`을 열기 전에 `gold_match` 8건 전수를 블라인드 검토한 결과, 5건(`BLIND-003`, `056`, `059`, `065`, `110`)은 이미 적용된 수정 코드(`splitInto`, `unified_exec_tty`, `_extract_last_text_block`, `aread = __acall__`)를 겨냥한 anti-fix critique로 사전 식별되었습니다. 감사 기준에서도 `C_after`는 `1/20 (5.0%)` vs `C_before` `0/20 (0.0%)`로 **사전 등록 Stage 3 Gate(`+10%p`)를 통과하지 못했습니다.**

---

## 5. 핵심 기술적 발견: 왜 "라우팅은 2배 개선됐는데 버그 탐지율은 오르지 않았는가?"

이번 실험은 **"실패한 실험"**이 아니라, **언제 설계 지식이 효과적이고 언제 한계에 부딪히는지를 실증 데이터로 규명한 실험**입니다.

### 발견 1. 라우팅 붕괴 해결과 토큰 감축은 검증됐으나, 버그 탐지로 직결되지 않음
- `C_after`는 `15-reliability.md` 편향을 **`75% (15/20) → 5% (1/20)`**로 제거해 **라우팅 적중률을 정확히 2배(`30% → 60%`)** 끌어올리고, 선택 플레이북을 7종 편중에서 9종 분산으로 정상화했으며, 리뷰당 평균 총 입력 토큰을 **`-22.3%` (`12,577 → 9,768`)**, `p95` 지연을 **`-11.7%` (`20.5s → 18.1s`)** 줄였습니다.
- 그럼에도 Holdout 탐지율은 `0% → 5%` (`+5%p`, `p=1.0`)로 Arm A(`5%`)와 동률에 머물렀습니다.

### 발견 2. 지식 입도 불일치 (Macro Architecture Playbooks vs. Micro Implementation Bugs)
- `how-agents-work`의 19개 플레이북은 **아키텍처 설계 결정과 시스템 수준 함정**(예: *"도구가 수십 개면 `defer_loading` + `BOUNDED` 수명주기를 써라"*, *"비멱등 쓰기는 자동 재시도하지 말라"*)을 담고 있습니다. 이것이 기존 **아키텍처 설계 질의(v4 Ablation)**에서 `+1.50/+1.75`의 일관된 향상을 낸 이유입니다.
- 반면 실제 오픈소스 유지보수 PR의 상당수는 **이미 올바른 아키텍처 내부의 미세 구현 결함**입니다.
  - 예: `shlex.quote` 누락(`main-01`), `if components else None` 빈 컬렉션 진리값 오류(`main-03`), `.splitlines()`의 유니코드 줄 구분자 U+2028 분할(`main-17`), `max_length <= 0` 음수 슬라이싱(`holdout-01`), `verify_tls=False`일 때 `load_cert_chain` 분기 누락(`holdout-11`), `httpx2.HTTPStatusError` 예외 타입 누락(`holdout-14`), `status --json` 후 `return` 누락(`holdout-13`).
- 반대로 `main-07` (`tool_call_results` 순서 불일치 매칭)처럼 **에이전트 런타임 계약 자체의 버그**에서는 Arm C가 Arm A·B를 단독으로 앞섰지만, 전체 실제 버그 분포에서 이런 유형의 비중은 소수였습니다.

### 발견 3. 단일 스냅샷 컨텍스트 한계와 `unrelated_valid` 슬롯 경쟁
- Main(120리뷰)과 Holdout(120리뷰) 합산 **240개 리뷰에서 모델이 발견한 `unrelated_valid`(실제로 타당한 별개 결함)는 총 `351`건**에 달한 반면, 목표 PR 버그(`gold_match` on `before`)는 **`13`건**에 불과했습니다.
- 리뷰당 최대 3건 상한 아래, 모델은 같은 파일 내 더 눈에 띄는 결함(예: `main-01` `locals().update()`, `main-08` `ClientGroup` 라우팅 불일치, `holdout-13` `UnboundLocalError`, `holdout-20` `if` vs `elif`)에 슬롯을 소진했습니다.
- 또한 `holdout-08`(호출자 호환 별칭 `read`/`aread` 누락), `holdout-14`(`httpx2` 신규 의존성), `holdout-18`(`unified_exec_tty` 최신 런타임 플래그)처럼 **이슈 컨텍스트·호출부 diff·테스트 실패 로그 없이는 단일 파일만으로 추론 난이도가 극도로 높은 버그**에서는 기본 모델 Arm A조차 `5%` 탐지에 그쳤습니다.

### 발견 4. 동적 라우팅과 Prompt Caching의 비용 역설 (Chapter 13 이론의 실증 재현)
- `C_after`가 총 입력 토큰을 **`-24.4%` (`519.8K → 393.0K`)** 줄였음에도 실제 평균 USD 비용은 `` `$0.0372` `` → `` `$0.0382` `` (**`+2.6%`**)로 미세 상승했습니다.
- 원인 실측(`holdout_v1` 토큰 분해): `C_before`는 15/20건이 동일한 `15-reliability.md`에 쏠려 **캐시 읽기 토큰이 `293,960`(68.6%)**에 달한 반면, `C_after`는 9개 플레이북으로 분산 라우팅되면서 **캐시 쓰기(`1.25×` 단가)가 `134,689 → 150,940` (`+12.1%`) 증가**하고 **캐시 읽기(`0.10×` 단가)가 `293,960 → 150,881` (`-48.7%`) 급감**했습니다.
- 이는 본 저장소 [Chapter 13 (`13-cost-optimization.md`)](/playbooks/13-cost-optimization)에서 분석한 **"질의마다 시스템 프롬프트 구성이 달라지면 Prompt Cache Prefix가 깨져 토큰이 줄어도 비용이 늘 수 있다"**는 트레이드오프를 실제 API 과금 데이터로 그대로 재현한 결과입니다.

---

## 6. 예산 원장 실측 및 한계 (Limitations)

### SQLite 예산 가드 누적 실측 (`data/budget_review_eval.sqlite`)
| 단계 / Scope | 호출 수 | 정산 (`SETTLED`) | 불확실 보류 (`HELD_UNCERTAIN`) | 실집행 비용 (USD) |
|---|---:|---:|---:|---:|
| `review:pilot:pilot_v1` + judge | `148` | `148` | `0` | `` `$1.1484` `` |
| `review:pilot:pilot_v2` + judge | `172` | `172` | `0` | `` `$1.1428` `` |
| `review:main:main_v1` + judge (v1 + v2 재채점) | `1,124` | `1,124` | `0` | `` `$5.0494` `` |
| `review:holdout:holdout_v1` + judge | `570` | `570` | `0` | `` `$4.3681` `` |
| **합계 (글로벌 상한 `` `$25.00` ``)** | **`2,014`** | **`2,014` (`100%`)** | **`0`** | **`` `$11.7087` `` (`46.8%`)** |

### 명시적 한계 및 일반화 제한
1. **통계적 검정력 (`N = 20` per stage):** 버그 1건이 `5%p`에 해당하므로 탐색적 포트폴리오 평가에는 충분하지만, 소폭의 성능 차이를 통계적으로 확정하기에는 표본이 작습니다(모든 짝지은 McNemar 검정 `p = 1.0`).
2. **단일 피실험 모델 (`claude-sonnet-4-6`) 및 언어 불일치:** 영어 오픈소스 코드와 영어 리뷰 프롬프트 사이에 한국어 플레이북을 주입했습니다. 교차 언어(cross-lingual) 주입 자체가 세밀한 코드 주의력을 일부 분산시켰을 가능성이 남아 있습니다.
3. **하이브리드 판정기 한계:** Pilot 54건 전수 인간 캘리브레이션(`κ = 0.9615`)과 Main/Holdout `gold_match`·`exactLocationMatch` 감사로 대형 오판을 잡았으나, `unrelated_valid` vs `ungrounded_fp` 경계의 전수 수동 검증은 수행하지 않았습니다.
4. **단일 파일 스냅샷 vs. PR Diff 리뷰:** 실제 코드 리뷰는 변경 diff, 이슈 설명, 호출자 코드, 테스트 실행 결과를 함께 봅니다. 본 벤치마크는 정보 유출을 완전히 차단하기 위해 단일 파일 스냅샷만 제공했으므로, PR diff 기반 리뷰 환경에서의 효과는 별도 검증이 필요합니다.
5. **지식 컷오프:** Main/Holdout 40건은 2026년 11–12월 병합 PR을 우선 선정했으나, 모델 학습 데이터 포함 여부를 외부에서 100% 보장할 수 없습니다(다만 전반적 탐지율이 `5~20%`로 매우 낮아 암기 오염 징후는 관찰되지 않았습니다).

---

## 7. 포트폴리오 요약 (정직한 실측 기준)

> 실제 오픈소스 병합 PR **45건**(`Pilot 5 + Main 20 + Holdout 20`, 탈락 후보 `80`건 로그 포함)을 기반으로 수정 전/후 짝지은 코드 리뷰 평가 체계를 구축하고, 기본 모델(`A`)·검토 지침(`B`)·설계 지식 선택 제공(`C`) 조건을 원자적 SQLite 예산 가드(`2,014`회 호출, 총 `` `$11.71` ``) 아래 비교했습니다.
>
> Main+Holdout **40건** 합산 기준 설계 지식 제공에 따른 결함 탐지율 차이는 **`+2.5%p`**(`10.0% → 12.5%`, 모든 짝지은 McNemar `p = 1.0`)에 그쳤으며 추가 비용은 **`+174%` (`2.74×`)**였습니다. Main 실패 분석으로 라우터의 `15-reliability.md` 편향(`95%`)과 채점기 프롬프트 결함(`before` 거짓 음성 4건)을 규명·수정해 Holdout 라우팅 적중률을 **`30% → 60%`**로 2배 개선하고 입력 토큰을 **`-22.3%`** 줄였으나, **아키텍처 설계 지식과 미세 구현 결함 간의 입도 불일치**, **단일 스냅샷의 컨텍스트 한계**, **동적 라우팅의 Prompt Cache 적중률 저하(`-48.7%`)** 때문에 정적 버그 탐지율은 유의미하게 상승하지 않음을 실증적으로 규명했습니다.

### 재현 명령어
```bash
# 단위 테스트 & 예산 가드 검증 ($0, 오프라인)
npm run test:harness
npm run test:review

# 사전 누출 검사 & 비용 추정 드라이런 ($0)
node harness/11_review_eval.mjs --stage main
node harness/11_review_eval.mjs --stage holdout --arms A,C_before,C_after
```
