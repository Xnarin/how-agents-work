---
title: "How Agents Work — Agent Skill Benchmark & Ablation Report"
---

# How Agents Work — Agent Skill 정량 평가 및 Ablation 리포트

> *"이 스킬이 실제로 올바르게 발동하고, 플레이북 지식이 기본 모델이나 단순 지침 대비 얼마나 기여하는가? 그리고 v3에서 발견된 엣지 케이스 방어력 하락(-1.42)이 `Independent Failure-Mode Review` 규칙 추가(v2.1) 후 실제로 회복되었는가?"*를 투명하게 검증한 리포트입니다.  
> 모든 실험의 `SKILL.md` SHA-256 해시, 토크나이저 실측치, 쌍대 채점 구조의 한계까지 가감 없이 공개합니다.

---

## 1. 실측 토큰 예산 (Anthropic `/v1/messages/count_tokens`, `claude-sonnet-4-6`)

추정치가 아니라 Anthropic 공식 토크나이저 API로 현재 `SKILL.md` (`sha256: 1360c6b450a0...`)와 19개 플레이북 전체를 실측했습니다 ([`evals/token_budget.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/token_budget.json) · [`harness/10_measure_tokens.mjs`](https://github.com/Xnarin/how-agents-work/blob/main/harness/10_measure_tokens.mjs)).

| 측정 대상 (`claude-sonnet-4-6` 기준) | 실측 토큰 | 비고 |
|---|---:|---|
| **평소 상주 (YAML frontmatter)** | **251 tok** | `description` 단독 237 tok (865자) |
| **`SKILL.md` 본문 전체** | **2,516 tok** | 5개 모드 + 라우팅 표 + 리뷰 프로토콜 |
| **한국어 플레이북 1개 (19개 분포)** | **중앙값 5,595 tok** | 최소 5,121 · 평균 5,711 · 최대 6,470 (19개 합계 **108,512 tok**) |
| **발동 시 (플레이북 1개 로드)** | **중앙값 8,111 tok** | 범위 7,637–8,986 tok (200K의 ~4.1%) |
| **발동 시 (플레이북 2개 로드)** | **중앙값 13,706 tok** | 범위 12,948–15,208 tok (200K의 ~6.9%) |

> **Progressive Disclosure 절감률 & 언어 참고:** 19개 플레이북 전체(`108.5K` 토큰) 대비 1~2개 선택 로드 시 **87–93%의 입력 토큰을 절감**합니다. 단, 19개 플레이북이 한국어로 작성되어 있어 동일 분량 영어 대비 토큰을 더 사용합니다.

---

## 2. v4 LLM Routing Simulation (실제 발동 · 5개 모드 · 플레이북 선택, 18케이스)

현재 최종 `SKILL.md` (`sha256: 1360c6b450a04c62343a5d58753f56e8a08091188934c6d7c839f2fc0160b2e9`)만 시스템 프롬프트에 넣고 LLM(`claude-sonnet-5-5`)이 스스로 발동 여부 · 5개 모드(`Explain/Design/Review/Debug/Implement`) · 19개 중 1~2개 플레이북을 선택하는 API 시뮬레이션을 수행했습니다 ([`evals/results_v4_ablation.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/results_v4_ablation.json)).

| 라우팅 시뮬레이션 지표 (18케이스: Positive 14 + Negative 4) | 결과 | 비고 |
|---|---:|---|
| **발동 여부 분류 (Trigger)** | **18 / 18 (100.0%)** | Positive 14/14, Negative 4/4 *(부정 표본이 4건으로 작아 과대 해석 주의)* |
| **5개 의도별 모드 분류 (`Explain/Design/Review/Debug/Implement`)** | **14 / 14 (100.0%)** | `Implement` 2건 포함 전 모드 일치 |
| **필요 플레이북 전부 포함 (All-Expected Recall)** | **14 / 14 (100.0%)** | 정답 플레이북 누락 0건 |
| **정답 집합과 정확히 일치 (Exact Set Match)** | **9 / 14 (64.3%)** | 나머지 5건은 관련 보조 플레이북 1개 추가 선택 |

*(참고: 실제 Claude Code · Codex 런타임의 자동 발동이 아닌 API 기반 라우터 시뮬레이션입니다.)*

---

## 3. v4 3-Arm Ablation — `Independent Failure-Mode Review` 반영 후 재측정

이전 v3 실험에서는 풀 스킬이 Baseline 대비 **엣지 케이스 방어력에서 -1.42점 하락**(6개 시나리오 전부 근거성 제외 점수 열세)하는 앵커링 문제가 발견되었습니다. 이를 해결하기 위해 `SKILL.md` v2.1에 **`Independent Failure-Mode Review` 규칙을 추가하고 고정 단어 수 제한을 해제**한 뒤, 동일한 6개 Design 시나리오에서 3개 실험군을 공정한 조건(`max_tokens: 32768`, 18/18 생성 모두 `stopReason: "end_turn"`, Blind Judge `claude-opus-5-5`, A/B 위치 교차)으로 재측정했습니다 ([`evals/results_v4_ablation.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/results_v4_ablation.json)).

- **측정 대상 해시:** `SKILL.md` SHA-256 = `1360c6b450a04c62343a5d58753f56e8a08091188934c6d7c839f2fc0160b2e9` (`8,933 bytes`)
- **Arm A (Baseline):** 일반 시니어 AI 엔지니어 프롬프트
- **Arm B (Instructions Only):** 현재 `SKILL.md` v2.1 지침만 제공 (플레이북 0개)
- **Arm C (Self-Routed Full Skill v2.1):** Part A에서 LLM이 스스로 라우팅한 1~2개 플레이북 로드

### 3-1. Arm C (풀 스킬 v2.1) vs Arm A (Baseline) — 수정 전(v3) vs 수정 후(v4) 비교

| 평가 축 | v3 변화 (수정 전) | Arm A (Baseline, v4) | **Arm C (풀 스킬 v2.1, v4)** | **v4 변화** |
|---|---:|---:|---:|---:|
| **블라인드 심사 승률** | 4 / 6 | 0 / 6 | **6 / 6 (100.0%)** | **+6승** |
| **총점 평균 (40점 만점)** | +1.42 | 30.17 | **35.25** | **+5.08** |
| **근거성 제외 3축 총점 (30점 만점)** | **-1.67** (0/6 우세) | 25.33 | **26.83** | **+1.50 (6/6 우세)** |
| ① 구체적 메커니즘 (10점) | -0.33 | 8.58 | **9.00** | **+0.42** |
| ② 엣지 케이스 방어 (10점) | **-1.42** | 8.83 | **8.83** | **0.00 (회복)** |
| ③ 오픈소스 근거성 (10점) | +3.08 | 4.83 | **8.42** | **+3.58** |
| ④ 실행 가능성 (10점) | +0.08 | 7.92 | **9.00** | **+1.08** |
| **검증 퍼머링크 / 실제 PR 인용** | 0→30 / 1→31 | 0개 / 0회 | **28개 / 33회** | **+28 / +33** |

### 3-2. Arm C (풀 스킬 v2.1) vs Arm B (지침 단독) — 플레이북 데이터의 순수 기여도

| 평가 축 | Arm B (지침 단독, v4) | **Arm C (풀 스킬 v2.1, v4)** | 변화 |
|---|---:|---:|---:|
| **블라인드 심사 승률** | 0 / 6 (0.0%) | **6 / 6 (100.0%)** | **+100.0%p** |
| **총점 평균 (40점 만점)** | 29.25 | **35.00** | **+5.75** |
| **근거성 제외 3축 총점 (30점 만점)** | 25.00 | **26.75** | **+1.75** |
| ① 구체적 메커니즘 (10점) | 8.42 | **9.00** | +0.58 |
| ② 엣지 케이스 방어 (10점) | 8.58 | **8.92** | +0.33 |
| ③ 오픈소스 근거성 (10점) | 4.25 | **8.25** | +4.00 |
| ④ 실행 가능성 (10점) | 8.00 | **8.83** | +0.83 |
| **검증 퍼머링크 / 실제 PR 인용** | 0개 / 2회 | **28개 / 33회** | **+28 / +31** |

### 3-3. 시나리오별 근거성 제외 점수 (Arm C vs Arm A, 30점 만점)

| 시나리오 | 자체 라우팅 플레이북 | Arm A (Baseline) | **Arm C (풀 스킬 v2.1)** | 차이 | 승자 (전체) |
|---|---|---:|---:|---:|---|
| `rt-01` 컨텍스트·오버플로우 | `01`, `05` | 25.0 | **27.0** | +2.0 | **Arm C** |
| `rt-02` B2B 장기 메모리 | `02`, `19` | 26.5 | **27.0** | +0.5 | **Arm C** |
| `rt-03` MCP 90개 도구·Elicitation | `16`, `04` | 24.5 | **27.0** | +2.5 | **Arm C** |
| `rt-05` DB 마이그레이션 HITL | `09`, `07` | 25.5 | **26.5** | +1.0 | **Arm C** |
| `rt-06` 서브에이전트 격리·캐시 | `08`, `13` | 25.0 | **26.5** | +1.5 | **Arm C** |
| `rt-11` 간접 프롬프트 인젝션 | `17`, `09` | 25.5 | **27.0** | +1.5 | **Arm C** |

> **채점 구조 및 해석 주의사항 (필독):**
> 1. **Arm C 총점이 35.25와 35.00으로 두 개인 이유:** 쌍대 블라인드 심사(Pairwise Judge)가 `(Arm A vs Arm C)`와 `(Arm B vs Arm C)`를 각각 독립된 심사 호출로 채점하기 때문에, 동일한 Arm C 응답이라도 비교 대상과 심사 회차에 따라 절대 점수가 소폭(0.25점) 달라질 수 있습니다.
> 2. **표본 크기 및 응답 길이:** `N=6` Design 시나리오·단일 심사 모델(`claude-opus-5-5`) 결과이므로 일반화에는 한계가 있습니다. 또한 고정 단어 수 제한을 해제하면서 Arm C 평균 응답 길이(~15.3K자)가 Arm A(~10.0K자)·Arm B(~11.0K자)보다 길어졌으며, LLM 심사 모델의 길이 선호 편향이 일부 작용했을 가능성을 배제할 수 없습니다.
> 3. **완전한 블라인드의 한계:** Arm C 응답에만 커밋 고정 GitHub 퍼머링크가 포함되므로, 익명화(Response A/B)와 위치 교차를 적용해도 심사 모델이 링크 패턴으로 스킬 적용 측을 추론할 수 있습니다.
> 4. **원문 응답 아카이브:** v4 실행에서는 생성된 원문 텍스트를 별도 파일로 저장하지 않아 제3자가 Arm C의 개별 링크와 플레이북 일치 여부를 사후 대조하기 어렵습니다(후속 실행에서는 `harness/08b_eval_v3_ablation.mjs --save-outputs`로 `evals/outputs/`에 저장 가능).
> 5. **지침 단독(Arm B) 대비 결과 해석:** Arm C가 Arm B 대비 근거성 제외 3축에서도 `+1.75점`(총점 `+5.75점`) 앞선 것은, 프롬프트 문구보다 **플레이북에 압축된 오픈소스 실패 사례와 상수 데이터**가 설계 구체성과 실행 가능성 향상에 기여했음을 시사합니다.

---

## 4. 히스토리 아카이브: 이전 버전 평가 (v3 수정 전 & v2 초기)

### 4-1. v3 3-Arm Ablation (`SKILL.md` v2.0 — `Independent Failure-Mode Review` 추가 전)
[`evals/results_v3_ablation.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/results_v3_ablation.json) (`max_tokens: 16384`, 1,200–1,800단어 상한 적용):
- **Arm C vs Arm B:** 6/6승, 총점 29.42 → 34.33 (+4.92), 근거성 제외 25.25 → 26.00 (+0.75)
- **Arm C vs Arm A:** 4/6승, 총점 31.83 → 33.25 (+1.42), **근거성 제외 26.50 → 24.83 (-1.67, 엣지 케이스 방어 -1.42)** → 이 하락을 원인으로 분석해 v2.1(`Independent Failure-Mode Review` 추가, 고정 단어 수 상한 제거)로 개선했고 위 v4에서 회복을 확인했습니다.

### 4-2. v2 초기 12-시나리오 Blind A/B (플레이북 사전 매핑 조건)
[`evals/results.json`](https://github.com/Xnarin/how-agents-work/blob/main/evals/results.json) (`max_tokens: 10240`, 시나리오별 플레이북 사전 지정):
- **Skill ON vs OFF:** 11/12승(91.7%), 총점 31.63 → 34.13 (+2.50), 근거성 제외 25.92 → 25.21 (-0.71).
- *한계:* 플레이북을 스크립트가 사전 지정해 주입했고, 12건 중 일부 Baseline 응답이 `max_tokens: 10240`에서 후반부 절단되어 v3/v4에서는 자체 라우팅과 충분한 출력 한도(`32,768`)로 교정했습니다.
