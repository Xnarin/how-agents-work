<div align="center">

<a href="https://xnarin.github.io/how-agents-work/">
  <img src="./docs/public/banner.jpg" alt="How Agents Work — 34개 실제 오픈소스 AI Agent 해부 교과서" width="100%" />
</a>

<br />

# How Agents Work

**34개 실제 오픈소스 AI Agent를 코드 수준으로 해부한 무료 한/영 웹 교과서(19챕터 · 19개 플레이북 · 면접 100문 100답), API 키 없이 5초 만에 돌려보는 `$0` 스트리밍·도구 신뢰성 Chaos Lab, 그리고 “Agent Skill이 정말 코딩·테스트 성능을 높이는가?”를 검증한 6편의 실증 케이스 스터디.**

<p>
  <a href="https://xnarin.github.io/how-agents-work/">
    <img src="https://img.shields.io/badge/웹_교과서-한_%2F_영-0EA5E9?style=for-the-badge&logo=bookstack&logoColor=white" alt="웹 교과서" />
  </a>
  <a href="./config/repos.json">
    <img src="https://img.shields.io/badge/분석_오픈소스-34개_레포-6366F1?style=for-the-badge&logo=github&logoColor=white" alt="34개 레포" />
  </a>
  <a href="./data/verify_report.json">
    <img src="https://img.shields.io/badge/퍼머링크_검사-2%2C629개-10B981?style=for-the-badge&logo=checkmarx&logoColor=white" alt="2,629개 링크 검사" />
  </a>
  <a href="https://github.com/Xnarin/how-agents-work/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/Xnarin/how-agents-work/ci.yml?style=for-the-badge&logo=githubactions&logoColor=white&label=CI" alt="CI Workflow Status" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-334155?style=for-the-badge" alt="MIT License" />
  </a>
</p>

[English README](./README.md) · **한국어** · [웹 교과서 열기](https://xnarin.github.io/how-agents-work/) · [Case Study #1](./docs/case-studies/01-stream-tool-reliability.md) · [Case Study #2](./docs/case-studies/02-review-evaluation.md) · [Case Study #3](./docs/case-studies/03-static-review-sunset-and-audit.md) · [Case Study #4](./docs/case-studies/04-build-time-guard-pilot.md) · [Case Study #5 (멀티턴 PoC)](./docs/case-studies/05-multiturn-skill-poc.md) · [Case Study #6 (테스트 스킬 효과)](./docs/case-studies/06-skill-value-falsification.md) · [v4 벤치마크](./docs/benchmark.md)

</div>

---

## 여기서 바로 얻을 수 있는 것

| 무엇을 찾고 있나요? | 바로 쓸 수 있는 구성 요소 | 핵심 특징 및 검증 근거 |
|---|---|---|
| **1. AI Agent 아키텍처 학습 & 설계 레퍼런스**<br/>*(설치 불필요)* | 한/영 [웹 교과서](https://xnarin.github.io/how-agents-work/) (19챕터 · 41문제), 19개 설계 플레이북, 면접 100문 100답, 34개 레포 카드 | 커밋 SHA 고정 퍼머링크 `2,629`개 경로·라인 검사 · `[개발자 직접 근거]` / `[AI 코드 추론]` 분리 |
| **2. 에이전트 장애 재현 & 런타임 신뢰성 실습**<br/>*(Case Study #1 · `$0`)* | API 키 없이 로컬에서 돌리는 HTTP SSE 장애 주입 & 5-OS-프로세스(`fork()`) 경합 실험실 (JSONL vs. SQLite) | 중복 부수효과 `8 → 0`건 · 요청 충돌 `4/4` 감지 · Point A/B/C 강제 종료 복구 · [케이스 스터디 #1](./docs/case-studies/01-stream-tool-reliability.md) |
| **3. 설계 어드바이저 & 면접 코치 스킬**<br/>*(Claude Code · Cursor · Codex)* | [`how-agents-work`](./skills/how-agents-work/SKILL.md) (설계·학습 참고용) · [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) (면접 코치) | 컨텍스트 부담 `~87%` 절감(`108.8K → ~14K`) · 자체 [`llm.mjs`](./harness/lib/llm.mjs) 실제 버그 수정 · [v4 Ablation](./docs/benchmark.md) |
| **4. “Agent Skill은 정말 버그를 더 잘 잡을까?” 실증 리포트**<br/>*(Case Study #2–#6)* | 45 PR 리뷰(`#2`) · 정적 리뷰 자기 감사(`#3`) · Docker 구현 파일럿(`#4`) · 4 OSS 멀티턴 PoC(`#5`) · 합성 변이 40 + 실제 OSS 버그 14건(`#6`) | 5차례 후속 실험 모두 사전 기준 미달(`NO_GO` / `NULL_OR_NO_VALUE`, 실제 버그 `11·10·8` → 중단) — **자동 버그 탐지·테스트 생성 대체재가 아닌 설계·학습 참고서로 포지셔닝** · [Case Study #6](./docs/case-studies/06-skill-value-falsification.md) |

---

## 빠른 시작

### 1. 온라인 웹 교과서 열기 *(설치 불필요, 가장 빠른 시작)*
**[xnarin.github.io/how-agents-work](https://xnarin.github.io/how-agents-work/)** 에서 `Ctrl+K` (`Cmd+K`)로 **19개 챕터 · 41개 문제 · 19개 플레이북 · 면접 100문 100답 · 34개 레포 카드**를 바로 검색할 수 있습니다.
- **에이전트 처음 설계할 때:** 19개 플레이북에서 `Claude Code` · `OpenHands` · `LangGraph` · `Cline` 등의 실제 설계 트레이드오프 비교
- **기술 면접 준비할 때:** 100문 100답 트랙별 핵심 질문과 실제 오픈소스 근거 코드 확인

### 2. `$0` 스트리밍·도구 신뢰성 Chaos Lab 5초 실행 *(API 키 불필요)*
스트림이 중간에 끊기거나 5개 OS 프로세스가 동시에 결제 도구를 호출할 때 **중복 부수효과가 어떻게 터지고 SQLite 원장으로 어떻게 막는지** 로컬에서 바로 재현할 수 있습니다.
```bash
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install

npm run lab:reliability      # 결정적 장애 8시나리오 + 시드 100회 모의 장애 벤치마크 (~5초)
npm run lab:multiprocess     # 5-OS-프로세스 JSONL vs. SQLite 비교 (12시나리오 · 10대 지표)
```

<details>
<summary><strong>전체 자동 회귀 테스트 명령어 펼치기 (<code>$0</code>, 로컬 실행)</strong></summary>

```bash
npm run test:harness         # 하네스 스트림·JSON·CRLF·재시도 및 SQLite 예산 가드 회귀 테스트 18건
npm run test:review          # 45 PR + 3차 리뷰 평가 누출 차단·채점·사후 감사 테스트 20건
npm run test:build-v1        # Phase 4A 구현 파일럿 잠금·샌드박스 격리·캘리브레이션·경계 테스트 10건
npm run test:multiturn-poc   # 멀티턴 PoC 잠금·도구 상한·노드 채점·텔레메트리·인프라 중단 테스트 16건
npm run test:reliability     # 단일 프로세스 Chaos Lab 테스트 46건 (9개 스위트)
npm run test:multiprocess    # 멀티프로세스 SQLite 및 Point A/B/C 강제 종료 복구 테스트 4건
```

</details>

### 3. Agent Skill 원클릭 설치 *(Claude Code · Codex · Cursor · Antigravity)*
```bash
# 전체 스킬 설치 (추천)
npx skills add Xnarin/how-agents-work

# 개별 스킬만 선택 설치
npx skills add Xnarin/how-agents-work --skill how-agents-work
npx skills add Xnarin/how-agents-work --skill agent-interview-drill
```

| 스킬 | 추천 용도 (잘 맞는 작업) | 기대하면 안 되는 용도 | 컨텍스트 부담 ([Claude 토크나이저 실측](./evals/token_budget.json)) |
|---|---|---|---|
| [`how-agents-work`](./skills/how-agents-work/SKILL.md) | 34개 오픈소스 기반 **아키텍처 설계 비교 · 트레이드오프 탐색 · 학습 참고** | **자동 PR 버그 탐지 · 구현/테스트 품질 자동 향상 대체재 아님** *(Case Study #2–#6 실증에서 추가 효과 미확인)* | **평소 251토큰** · **~8.1K** (1개) · **~14K** (2개, 200K의 ~7%) |
| [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) | 100문 100답 번들(`references/`) 기반 **AI Agent 기술 면접 모의 코치** | 일반 코딩·디버깅 보조 | 선택 트랙 1개만 동적 로드 |

> [!TIP]
> **Progressive Disclosure & 언어 안내:** 19개 플레이북 전체는 **108.8K 토큰**이지만, 발동 시 관련 2개만 로드해 평균 **~14.1K 토큰**으로 **약 87% 절감**됩니다. 웹 교과서 19개 챕터는 한/영 모두 제공되며, 스킬 번들 플레이북(`references/*.md`)은 현재 한국어 기준입니다(프런티어 모델은 교차 언어로 읽고 질문 언어로 답변).

---

## 핵심 하이라이트: Case Study #1 — 스트리밍 & 도구 실행 신뢰성 Lab

자체 하네스 Dogfooding 수정에 대한 외부 개발자 피드백(*"success = explicit stop reason + valid parse, never just 'the stream ended'"*)을 계기로, **API 비용 `$0` 로컬 HTTP SSE 장애 주입 실험실**([`labs/01-stream-tool-reliability/`](./labs/01-stream-tool-reliability/))을 구축하고 검증된 방어 패턴을 [Playbook 15](./docs/playbooks/15-reliability.md) · [Playbook 18](./docs/playbooks/18-streaming-and-production-gateway.md)에 역반영했습니다.

### 멀티프로세스 경합 비교: JSONL vs. SQLite
*5개 OS 프로세스(`child_process.fork()` + 시작 배리어) · 독립 중앙 HTTP 모의 도구 서버 · 멱등/비멱등 도구 및 Point A/B/C 결정적 강제 종료를 포함한 12개 시나리오(총 `45`건 요청).*

| 평가 지표 | JSONL (`DurableLedger`) | SQLite (`SqliteLedger`, `node:sqlite`) | 개선 결과 |
|---|---:|---:|---|
| **외부 호출 시도 (External Calls)** | `40`회 | **`17`회** | 불필요한 외부 호출 **`-57.5%`** |
| **실제 부수효과** *(정상 기대치: 15)* | `27`건 | **`15`건** | 경합 중복 실행 제거 |
| **중복 부수효과 (Duplicate Side Effects)** | `8`건 | **`0`건** | 5-프로세스 경합에서 **`8 → 0`** |
| **요청 충돌 감지** *(주입: 4건)* | `0 / 4` | **`4 / 4`** | 동일 ID·다른 인자 즉시 차단 (`IDEMPOTENCY_CONFLICT`) |
| **잘못된 결과 재사용 (Incorrect Replay)** | `0`건 | **`0`건** | 충돌 요청에 기존 성공 오재사용 0건 |
| **정상 대조군 완료율** | `5 / 5` (100%) | **`5 / 5` (100%)** | 정상 트래픽 오차단 없음 |
| **크래시 복구율 (Point A / B / C)** | `3 / 3` (100%) | **`3 / 3` (100%)** | IPC 동기화 기반 결정적 강제 종료 |
| **수동 확인 중단** *(비멱등 Point B)* | `2`건 | **`2`건** | Fail-closed (`UNKNOWN_OUTCOME_HALT`) |
| **총 실행 시간** | `9,871 ms` | **`9,452 ms`** | 동등한 실행 지연 |

### 단일 프로세스 Chaos Lab 요약

| 실험 스위트 | Naive 기준선 | Hardened 러너 | 검증 범위 |
|---|---|---|---|
| **결정적 장애 시나리오 (`S1`–`S6`)** | `0 / 8` 통과 | **`8 / 8` 통과** | TCP 절단, JSON 절단, 커밋 전 크래시, ID 재발급, Divergent Retry, 중복 청크 |
| **시드 장애 실험 (`100`회, `seed=42`)** | `100 / 100` 안전 조건 위반 | **`0 / 100` 안전 조건 위반** | 모의 단일 장애 `81`회 + 복합 장애 `19`회 *(실제 운영 장애율 아님)* |
| **경계·회귀 테스트 (`test:reliability`)** | — | **`46`건 (`9`개 스위트)** | 이벤트 경계 전수 + 바이트 65표본 절단, `IDEMPOTENCY_CONFLICT`, WAL Torn-Write, Saga 사전 검사, JSONL 2인스턴스 한계 baseline |

<details>
<summary><strong>S1–S6 장애 시나리오 상세 표 펼치기</strong></summary>

| 시나리오 | 주입한 실제 장애 | Naive 기준선 (`0/8`) | Hardened 아키텍처 (`8/8`) |
|---|---|---|---|
| **S1** | 텍스트 중간 TCP 절단 & `stop_reason` 누락 | 잘린 텍스트를 최종 답변으로 저장 | 거부(`STREAM_READ_ERROR` / `MISSING_STOP_REASON`), `savedFinalAnswer = null` |
| **S2** | tool-call JSON 절단 (`amount: 50` vs `5000`) | 불완전 인자로 `charge_card(50)` 실행 | 실행 전 차단 (부수효과 `0`건) |
| **S3a / S3b** | 도구 실행 후 커밋 전 크래시 (동일 ID vs **새 `tool_call_id`**) | 이중 결제 (`2회`) — `tool_call_id` 단독 원장도 뚫림 | 디스크 WAL `PENDING` + 이중 키(`executionKey` + `semanticKey`)로 `1회` 보장 |
| **S3c** | Two Generals 경계 (`UNSAFE_WRITE` 이메일 커밋 전 크래시) | 비멱등 이메일 자동 재시도 (`2통` 발송) | 자동 재실행 금지 (`UNKNOWN_OUTCOME_HALT`, 확인 조회 전환, `1통`) |
| **S4** | 도구 실행·저장 완료, 모델 결과 미수신 | 재시도 시 티켓 도구 재실행 (`2개` 중복) | 원장 저장 결과 Replay (`REPLAYED_STORED_RESULT`, `1개`) |
| **S5** | Divergent Retry (Attempt 1: `A1` → Attempt 2: `B2`) | 고아 부수효과 (`[A1, B2]` 둘 다 활성) | 3종 정책 검증: `replay-first`(`[A1]`), `compensate`(`A1` 취소 후 `B2`), `halt` |
| **S6** | 재연결 후 중복·지연 SSE 청크 | 텍스트 중복 오염 & 도구 JSON 파싱 붕괴 | `event_id` 기준 중복 3건 drop, 원문 텍스트·JSON 보존 |

</details>

> **심화 문서:** [7단계 기술 케이스 스터디](./docs/case-studies/01-stream-tool-reliability.md) · [12개 CS 개념 학습·면접 가이드 & 5대 ADR](./docs/case-studies/01-stream-tool-reliability-study-guide.md) · [단일 프로세스 JSON](./evals/reliability_lab_results.json) · [멀티프로세스 JSON](./evals/multiprocess_reliability_results.json)

---

## 핵심 하이라이트: Case Study #2 — 45개 오픈소스 수정 PR 코드 리뷰 스킬 평가

기존 v4 설계 평가(`N=6`)의 한계를 보완하고 `how-agents-work` 플레이북이 **실제 오픈소스 버그 탐지**에 도움이 되는지 검증하기 위해, **실제 병합된 OSS 수정 PR 45건**(`Pilot 5 + Main 20 + Holdout 20`, 탈락 후보 `80`건 로그 포함)으로 수정 전/후 짝지은 벤치마크를 사전 등록([`protocol.md`](./evals/review/protocol.md))하고 원자적 SQLite 예산 가드([`budget.mjs`](./harness/lib/budget.mjs))와 **하이브리드 블라인드 채점**(`claude-haiku-4-5` 2-pass + Pilot 인간 캘리브레이션 `98.15%`, `κ = 0.9615`) 아래 평가했습니다.

### 단계별 실측 결과 (`claude-sonnet-4-6`, [`summary.json`](./evals/review/summary.json))

| 단계 | 규모 | 비교 실험군 | 결함 탐지율 (Pre-Fix) | 라우팅 적중 (Any) | 평균 비용 / 리뷰 | 사전 Gate 판정 |
|---|---:|---|---:|---:|---:|---|
| **1. Pilot** | `5` PR (`30`리뷰) | `A` / `B` / `C` | `40%` / `40%` / `40%` | `100%` (`5/5`) | `$0.014` / `$0.018` / `$0.057` | **PASSED** (형식 `100%`, `κ=0.9615`) |
| **2. Main** | `20` PR (`120`리뷰) | `A` / `B` / `C` | `15%` / `20%` / `20%` | `55%` (`11/20`) | `$0.017` / `$0.017` / `$0.043` | **NOT PASSED** (`+5%p` vs A, `p=1.0`) |
| **3. Holdout** *(1회 개선)* | `20` PR (`120`리뷰) | `A` / `C_before` / `C_after` | `5%` / `0%` / `5%` | `30% → 60%` (**2배**) | `$0.013` / `$0.037` / `$0.038` | **NOT PASSED** (`+5%p` vs `C_before`, `p=1.0`) |

### 핵심 실증 발견 *(정직한 한계 규명 + 엔지니어링 인사이트)*
- **단계별 결과 & `$0` 사후 감사 (`N=40`):** Main(`C` vs `A`: `+5.0%p`, 비용 `2.63배`)과 Holdout(`C_after` vs `A`: `0.0%p`, 비용 `2.87배`) 모두 사전 Gate에 미달했습니다(모든 McNemar `p = 1.0`; 서로 다른 두 버전의 단순 합산 기술통계 `+2.5%p`, `2.74배`). `$0` 3축 사후 감사([`phase0_audit.md`](./evals/review_v3/phase0_audit.md)) 결과 **33/40건이 사전 발췌 슬라이스(7건 전체)**였고, 3칸 슬롯 포화가 주요 실패 원인이라는 가설은 `P(3 slots full | missed) = 13.6%`로 지지되지 않았으며, 진짜 병목은 **규칙 부재 `65.0% (26/40)`**와 **교차 파일·외부 증거 부족 `22.5% (9/40)`**임이 확인됐습니다(로컬 입증 + 플레이북 근거 동시 충족은 `5/40`건).
- **1회 라우팅 개선과 Prompt Cache 비용 역설:** Main에서 드러난 `15-reliability.md` 편향(`95%`)과 3장 예제 코드 비대화를 제거하자 Holdout 라우팅 적중률이 **2배(`30% → 60%`)**, 총 입력 토큰 **`-22.3%`**, `p95` 지연 **`-11.7%`** 개선되었으나, 9개 플레이북으로 분산되며 **Prompt Cache 읽기 토큰이 `-48.7%`(`293.9K → 150.9K`) 감소**해 평균 비용(`$0.0372 → $0.0382`)은 유지되는 [Chapter 13](./docs/playbooks/13-cost-optimization.md)의 캐시 역설을 실측 재현했습니다.
- **평가 파이프라인 자체 결함 적발·수정:** Pilot 절단(`90% → 100%`), `#44` anti-fix 오판, Main 블라인드 채점기의 `"ALREADY-APPLIED"` 문구 버그(`before` 정답 4건 복구)를 모두 수정·테스트 고정했고, 총 **`2,014/2,014`회 호출을 `$11.71`**(상한 `$25.00`, `HELD_UNCERTAIN 0건`)로 완주했습니다.

> **심화 문서:** [Case Study #2 전체 보고서](./docs/case-studies/02-review-evaluation.md) · [사전 등록 프로토콜](./evals/review/protocol.md) · [45 PR 매니페스트 & 탈락 80건 로그](./evals/review/manifest.jsonl) · [집계 요약 JSON](./evals/review/summary.json)

---

## 핵심 하이라이트: Case Study #3 & #4 — 정적 리뷰 종료 · 구현 시점 가드 파일럿 (`NO_GO_PILOT_STOP`)

Case Study #2 이후, 19개 플레이북의 지식을 **실제 코드 리뷰나 구현 시점에 적용했을 때 측정 가능한 증분 효과가 있는지** 두 차례 후속 반증 실험으로 검증했습니다.

### 1. Case Study #3 — 고정 프리픽스 규칙 리뷰 종료 & 사후 자기 감사 (`$4.36`)
- 16개 영어 계약 규칙 `R` + 고정 프리픽스 캐싱(Pure Warm `0.91×`) + `max_tokens=1800`(`R` 절단 `0건`)으로 비용·절단 병목은 해소했으나, 신규 20건 결함 PR(`track_b_v1`, `105/105 SETTLED`)에서 `A/G/R` 모두 엄격 탐지 `0`건(`0/19` 유효 + `1` 관측불가)을 기록해 사전 기준대로 **정적 리뷰 투자를 종료(`SUNSET_STATIC_REVIEW_INJECTION`)**했습니다.
- 이어진 사후 원자료 감사([`phase2_posthoc_audit.json`](./evals/review_v3/phase2_posthoc_audit.json))에서 20건 중 `7건`이 `T0` 기존 결함(`4건` `HIGH` 오라벨), `4건`이 diff 절단, 초기 채점이 AI 에이전트(비인간)였음을 직접 적발·정정해 일반 탐지 한계 주장을 철회했습니다([Case Study #3](./docs/case-studies/03-static-review-sunset-and-audit.md)).

### 2. Case Study #4 — 구현 시점 에이전트 가드 파일럿 (`Phase 4A`, Docker 격리, `$0.3023`)
주관적 심사 없이 **실제 Docker 격리 컨테이너(`--network=none --read-only --cap-drop=ALL`, `node:24-alpine`)의 실행 기반 자동 채점(`node --test`)**으로 `A`(기본) vs `G`(독립 일반 공학 체크리스트 v2) vs `S`(19개 플레이북 기반 구현 가드)를 비교했습니다(`15/15 SETTLED`, `backend: api` 고정, SQLite 원장 총 실비 **`$0.302294`** / `$2.00` 캡).

| 과제 (`N = 5` · 공개+숨은 테스트) | `A` (Base) | `G` (Generic v2*) | `S` (Agent Build) | 실패 원인 요약 |
|---|---|---|---|---|
| `T1` 도구 재시도·멱등 (`S` B) | **FAIL** *(1/6)* | **FAIL** *(1/6)* | **FAIL** *(3/6)* | `S`는 `store`·`AmbiguousOutcomeError`를 구현해 3/6까지 올랐으나 비정규 JSON 키·`toolName`·동시 락 누락 |
| `T2` 병렬 워커 격리·사용량 (`S` C·F) | **PASS** *(4/4)* | **FAIL** *(3/4)* | **PASS** *(4/4)* | `A`·`S` 통과, `G`는 예외 워커 직전 사용량 병합 누락 |
| `T3` 체크포인트·재개 (`S` D) | **FAIL** *(2/4)* | **FAIL** *(2/4)* | **FAIL** *(2/4)* | 세 군 모두 완료 시 `clear(runId)` 호출 + `initialState` 변이 |
| `T4` 대화 트리밍·도구 쌍 (`S` 미포함) | **FAIL** *(2/4)* | **FAIL** *(2/4)* | **FAIL** *(2/4)* | 세 군 모두 역순 FIFO로 고아 `tool` 발생(`A`·`G`·`S` 모두 `unverifiedRisks`에 위험을 기록하고도 미구현) |
| `T5` 일반 설정 (정상 대조군) | **PASS** *(3/3)* | **PASS** *(3/3)* | **PASS** *(3/3)* | 전 조건 공개·숨은 테스트 통과 |
| **최종 `Task PASS` / 원시 비용** | **`2/5`** (`$0.0891`) | **`1/5`** (`$0.1002`) | **`2/5`** (`$0.1130`, **`1.2676×`**) | **관문 6개 중 3개 미달(`S>=4/5`, `S-A>=+2`, `S-G>=+2`) → `NO_GO_PILOT_STOP`** |

> **결론 & 한계 (사전 등록 기준 확정):**  
> **이번 파일럿에서 전용 Skill의 추가 가치를 확인하지 못해 사전 기준에 따라 개발 투자를 종료했다.** (`A`와 `S`의 성공 과제까지 `T2·T5`로 동일하며, Phase 4B 진입 불가 · 추가 API 호출/과제 교체/재튜닝 없이 종료).
> - **`G` v2 사후 재잠금 한계:** `S`·프로토콜은 과제 작성 전(`06d4162`) 선잠금했으나, `G` v2는 `T1..T5` 작성 이후(유료 호출 전) 초기 `G` v1의 패러프레이즈 결함을 제거하기 위해 재잠금했습니다([`skill_lock_v1_06d4162.json`](./evals/build_v1/skill_lock_v1_06d4162.json) 보존).
> - **표본 5건 일반화 한계:** `N = 5` 합성 모듈·단일 모델·단발+1회 수정 조건의 탐색적 파일럿이므로 모든 환경에서의 일반적 무효성을 증명하지는 않습니다.
> - **19개 플레이북 포지셔닝:** 자동 코드 리뷰·구현 보정 도구가 아니라 34개 오픈소스 설계 근거를 정리한 **설계·학습·참고 자료**로 유지합니다.

> **심화 문서:** [Case Study #3 (정적 리뷰 종료 & 사후 감사)](./docs/case-studies/03-static-review-sunset-and-audit.md) · [Case Study #4 (Phase 4A 구현 가드 파일럿)](./docs/case-studies/04-build-time-guard-pilot.md) · [Phase 4A 요약 JSON](./evals/build_v1/phase4a_summary.json) · [Phase 4A 리포트](./evals/build_v1/phase4a_report.md)

---

## 핵심 하이라이트: Case Study #5 — 멀티턴 Agent Skill 실사용 PoC (`NULL_OR_NO_VALUE`)

Phase 4A(`NO_GO_PILOT_STOP`)가 실질적 단일 턴 평가였던 한계를 분리 검증하기 위해, 기존 Phase 4A 판정을 그대로 유지한 채 **실제 오픈소스 Python 저장소 4건(`M1–M4`)의 오프라인 Docker 멀티턴 개발 루프 PoC**(`A` Base / `G` Generic TDD / `S` Agent Domain Skill, 사전 SHA-256 잠금, `OutcomeCollector` 개별 `nodeid` 실행 채점)를 수행했습니다.

- **PoC v1 중단 원인 및 PoC v2 자원 재설계:** 최초 `poc_v1`(`6293e6d`)은 `M1` 3조건에서 `28/28 SETTLED`, 실비 **`$0.463210`**(`$0.148–$0.162/회`)만 지출하고도 각 조건의 마지막 성공 호출(`A` 10턴 `$0.2487`, `G` 9턴 `$0.2536`, `S` 9턴 `$0.2544`) 최악 비용 사전 예약(`$0.249–$0.254`)이 `$0.40/회` 한도에 포화돼 사전 등록 M1 관문으로 **`INCONCLUSIVE`** 중단되었습니다([원자료 보존](./evals/multiturn_poc/poc_v1_inconclusive_summary.json)). 최악 비용 예약 안전장치와 `A`/`G`/`S` 프롬프트·과제·채점 임계값을 일절 변경하지 않고 실행 자원(`$0.40 → $0.70/회`, 전체 `$6.00`, `12 → 16턴`, `read_file` 기본 `300 → 100줄`/최대 `150줄`, 도구 출력 상한 축소)과 턴별 텔레메트리만 재설계해 **단일 한정 재실험 `poc_v2`**를 완주했습니다(`225/225 SETTLED`, 총 실비 **`$2.525778`**, 예산 차단 `0/15회`).

| 집계 범위 | 조건 | `Task PASS` | `Valid Regression` | `Verified Red→Green` | `Self-Repair` | `run_tests` | 16턴 도달 | 원시 실비 (대비 `A`) |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| **본실험 4과제** *(기열람 `M1` + 기존 미사용 `M2–M4`)* | **`A`** / **`G`** / **`S`** | **`3/4` · `2/4` · `3/4`** | **`2/4` · `2/4` · `2/4`** | **`0/4` · `2/4` · `2/4`** | `0/4 · 0/4 · 0/4` | `3 · 9 · 10` | `9/12` | `$0.5887` · `$0.6299` (`1.0700×`) · **`$0.6475` (`1.0998×`)** |
| **기존 실험 미사용 `M2–M4` 분리** *(`M1` 제외)* | **`A`** / **`G`** / **`S`** | **`3/3` · `2/3` · `3/3`** | **`2/3` · `2/3` · `2/3`** | **`0/3` · `2/3` · `2/3`** | `0/3 · 0/3 · 0/3` | `3 · 9 · 10` | `6/9` | `$0.3789` · `$0.4268` (`1.1264×`) · **`$0.4347` (`1.1472×`)** |
| **`M1` 독립 재현성 (`3`회, 주 판정 미합산)** | **`A`** / **`G`** / **`S`** | **`0/3` 성공** *(3/3 실패, 일치)* | `0/3` *(일치)* | `0/3` | `0/3` | `1 · 0 · 0` | `3/3` | `$0.6597` (`$0.1971` · `$0.2447` · `$0.2179`) |

- **확정 결론 (`NULL_OR_NO_VALUE`):** 일반 TDD(`G`)와 전용 Skill(`S`)에서 `Verified Red→Green` (`0/4 → 2/4`, 각 9개 노드) 및 `run_tests` (`3 → 9–10`회) 등 **검증 행동의 관측된 차이**가 나타났으나(단, 중간 구현 오류 자가 수정 `Self-Repair`는 전 조건 **`0/4`**로 구분), **도메인 지식(`S`)의 추가 가치와 최종 구현 품질 개선은 확인되지 않았습니다.**
- **핵심 실패·한계 분석:**
  - **16턴 상한 도달 (`9/12`):** `M4`만 `end_turn` 종료했고 `M1–M3` 9셀이 `max_turns_reached(16)`에 도달했습니다. 특히 기열람 `M1`(742줄/799줄)은 전 조건이 100–150줄 순차 읽기로 16턴을 소진해 소스 수정 `0`건(`0/3` 성공, `3/3` 실패)으로 종료했고, `M2/G`도 선행 테스트 작성 중 16턴에 걸려 소스 수정 전 종료했습니다.
  - **`M2/S` 반대 계약 테스트 사례:** `M2`(`cachetools#489`)에서 `S`는 기존 497개 테스트와 숨은 테스트를 통과한 구현(`Task PASS`)을 제출했으나, 앞서 작성한 5개 테스트가 계약을 반대로 단언해 공식 수정 코드(`T1`)에서도 실패(`failed_on_official_t1`)했고 16턴 한도로 정정하지 못했습니다.
  - **일반화 한계:** 기열람 `M1`을 제외한 기존 실험 미사용 표본 `N = 3`(`A` `3/3` 천장 효과; 모델 학습 데이터 미포함 여부는 미단정), 단일 모델(`claude-sonnet-4-6`), `bash`/LSP 없는 API 6도구 통제 환경의 결과입니다. 추가 실험·재튜닝·유료 호출 없이 전체 실험 프로젝트를 공식 종료하며, 기존 Phase 4A `NO_GO_PILOT_STOP` 및 PoC v1 `INCONCLUSIVE` 판정은 그대로 유지합니다.

> **심화 문서:** [Case Study #5 전체 보고서](./docs/case-studies/05-multiturn-skill-poc.md) · [PoC v2 프로토콜](./evals/multiturn_poc/protocol.md) · [PoC v2 요약 JSON](./evals/multiturn_poc/poc_v2_summary.json) · [PoC v1 INCONCLUSIVE 보존 JSON](./evals/multiturn_poc/poc_v1_inconclusive_summary.json) · [시뮬레이션 JSON](./evals/multiturn_poc/poc_v2_simulation.json)

---

## 핵심 하이라이트: Case Study #6 — Agent 테스트 스킬은 버그를 더 잡게 해 주는가

Agent 런타임 지식을 담은 전용 스킬(`S`)이 일반 테스트 스킬(`G`)이나 스킬 없는 조건(`A`)보다 버그를 더 잡는 테스트를 쓰게 하는지, 두 번의 추가 실험으로 확인했습니다.

| 잡은 버그 | `A` 스킬 없음 | `G` 일반 | `S` 전용 | 결과 |
|---|---:|---:|---:|---|
| 합성 변이 40개 | 11 | 14 | 19 | `NULL_OR_NO_VALUE`: 스킬이 겨냥한 변이에서는 `G`와 `S`가 `2/9`로 동률 |
| 실제 오픈소스 버그 14개 | 11 | 10 | 8 | 미리 정한 기준에 못 미쳐 본시험 중단 |

- **결론:** 전용 스킬의 추가 효과를 확인하지 못했습니다. 버그마다 한 번씩, 모델 하나로 돌린 작은 표본이라 스킬이 해롭다는 뜻은 아닙니다.
- **과정:** 연습용 버그 48개를 Docker에서 재현했고, 유료 실행 전에 판정 기준을 적었으며, 시험용 137개는 열지 않았습니다.

> **심화 문서:** [Case Study #6 전체 보고서](./docs/case-studies/06-skill-value-falsification.md) · [실행 요약 JSON](./evals/bugset_v1/pilot_summary.json)

---

## 실제 버그 포착 — 자체 하네스 Dogfooding 리뷰

스킬을 외부에 공개하기 전, 이 저장소 자체의 [`harness/lib/llm.mjs`](./harness/lib/llm.mjs) · [`harness/02_pass1.mjs`](./harness/02_pass1.mjs)에 `Review` 모드를 실행해 **6개의 실제 결함**을 발견했고([전체 리포트](./docs/review-demo.md)), 핵심 런타임 결함을 `llm.mjs`에 직접 수정한 뒤 SQLite 원자적 예산 가드와 함께 회귀 테스트([`tests/test_llm_harness.mjs`](./tests/test_llm_harness.mjs), `18/18` 통과)로 고정했습니다.

| 스킬이 포착한 결함 | 수정 전 (Before) | 실제 수정 (After, `harness/lib/llm.mjs`) | 오픈소스 선례 |
|---|---|---|---|
| **Finding 1 — 스트림 조용한 절단 & 비용 누락** | `message_stop`·`stop_reason` 누락 시 잘린 텍스트를 성공 반환; 스트림 중 오류 비용 누락 | `message_stop` + 명시적 `stop_reason` 필수, 깨진 SSE JSON 거부, `id:` dedupe, 부분 usage 기록, idle/total 타임아웃 | `browser-use` (`$1.84` 청구 vs `$0.0074` 기록), OpenCode, Gemini CLI |
| **Finding 4 — 중첩 코드 블록 JSON 파싱 실패** | JSON 문자열 안의 ```` ``` ````에서 정규식이 잘려 파싱 실패 | 문자열 리터럴 내부 펜스를 무시하는 균형 중괄호 `extractJsonObject` 적용 | `tests/test_llm_harness.mjs` 회귀 검증 |
| **Finding 5 — `retry-after` 무제한 대기 & 501 재시도** | 긴 `retry-after` 그대로 대기, 비재시도 501/505 재시도 | `retry-after` `60s` 상한 + 지터, 501/505 제외 (`isRetryableStatus`) | Vercel AI SDK, OpenCode |

---

## 스킬 정량 평가 (v4 — 현재 `SKILL.md` v2.1)

평가 조건, v3→v4 개선 과정, 방법론적 한계까지 투명하게 공개합니다 ([상세 벤치마크](./docs/benchmark.md) · [v4 JSON](./evals/results_v4_ablation.json) · [v3 JSON](./evals/results_v3_ablation.json) · [토크나이저 실측](./evals/token_budget.json)).

| 평가 항목 | 측정 결과 | 비고 |
|---|---|---|
| **Progressive Disclosure 토큰 절감** | `108.8K → ~14.1K tok` (**-87%**) | 상시 `251` tok · 라우팅 14건 중앙값 `13,823` / 평균 `14,134` (`claude-sonnet-4-6`) |
| **LLM 라우팅 시뮬레이션 (`18`건)** | 발동 **`18/18`** · 모드 **`14/14`** · 포함률 **`14/14`** | 정확 집합 일치 `9/14` (나머지 5건은 연관 플레이북 1개 추가); API 시뮬레이션, 부정 표본 `4`건 |
| **v4 Ablation: 풀 스킬(Arm C) vs 기본(Arm A)** | **`6/6` 전승** · `30.17 → 35.25` (**`+5.08`**) | 근거성 제외 3축: **`25.33 → 26.83 (+1.50, 6/6)`** · 퍼머링크 `0 → 28` · PR `0 → 33` |
| **v4 Ablation: 풀 스킬(Arm C) vs 지침 단독(Arm B)** | **`6/6` 전승** · `29.25 → 35.00` (**`+5.75`**) | 근거성 제외 3축: **`25.00 → 26.75 (+1.75)`** — 플레이북 데이터 자체 기여 분리 |
| **v3 → v4 엣지 케이스 방어력 회복** | **`-1.42` (v3) → `0.00` (v4)** (`8.83` vs `8.83`) | `SKILL.md` v2.1에 `Independent Failure-Mode Review` 추가 및 고정 단어 수 제한 해제 |

<details>
<summary><strong>평가 방법론 한계 & 해석 주의사항 펼치기</strong></summary>

- `N=6` 소표본(`max_tokens=32768`, 18/18 `end_turn`), 단일 심사 모델(`opus-5-5`), `SKILL.md` SHA-256 `1360c6b450a0...` 기준입니다.
- 쌍대 블라인드 심사가 `(Arm A vs Arm C)`와 `(Arm B vs Arm C)`를 각각 독립 채점하므로 Arm C 절대 평균이 `35.25`와 `35.00`으로 소폭 다릅니다.
- Arm C 응답 길이가 더 길고(~15.3K자 vs ~10.0K자) Arm C에만 GitHub 퍼머링크가 포함되므로 완전한 블라인드나 길이 편향 배제는 어렵습니다. v4 원문 응답 텍스트는 별도 저장되지 않았습니다(후속 실행은 `--save-outputs` 지원).

</details>

---

## 34개 오픈소스 지식 베이스

### 주요 오픈소스 해부 하이라이트
- **Cline ([`PR #10651`](https://github.com/cline/cline/pull/10651)):** `messages.json`은 불변 원본으로 두고 압축 컨텍스트만 Sidecar로 분리. 오버플로우 복구(`overflowRecovery=true`) 중에는 **LLM 요약을 금지**해 재귀 장애를 차단.
- **OpenCode:** 컨텍스트 한계 `60,000` 토큰 전(`PRECOMPUTE_LEAD`)부터 백그라운드 사전 압축을 시작하고 실패 시 `[0.85, 0.7, 0.5, 0.35]`로 단계적 축소.
- **Deep Agents:** 대용량 도구 결과 파일 오프로드 + 오래된 도구 인자 우선 절단(`TruncateArgsSettings`) + 서브에이전트 `fork` 시 시스템 프롬프트 보존으로 **Prompt Cache 프리픽스 유지**.
- **CrewAI ([`PR #4420`](https://github.com/crewAIInc/crewAI/pull/4420), [`PR #8142`](https://github.com/crewAIInc/crewAI/pull/8142)):** 4종 메모리를 통합 `Memory` + `ConsolidationFlow`(`threshold=0.85`)로 교체하고, 쓰기 경로는 **at-least-once**로 두어 중복 병합을 consolidation에 위임.
- **Zep Graphiti vs. Letta vs. Mem0:** Bi-temporal 시간축 사실 무효화(`valid_at`/`invalid_at`) vs. OS식 자기편집 메모리 블록 vs. 외부 사실 추출 비교.

<details>
<summary><strong>19개 챕터 · 41개 프로덕션 문제 목차 펼치기</strong></summary>

| # | 챕터 | 핵심 문제 | 플레이북 |
|---|---|---|---|
| 01 | **컨텍스트 엔지니어링** | 도구 출력 오프로드, 장기 압축, RepoMap/DOM 주입 | [Playbook](./docs/playbooks/01-context-engineering.md) |
| 02 | **메모리** | 사실 추출·충돌 해소, 스코핑·망각 정책 | [Playbook](./docs/playbooks/02-memory.md) |
| 03 | **플래닝** | 실패 시 동적 재계획, 태스크 분해·진행 추적 | [Playbook](./docs/playbooks/03-planning.md) |
| 04 | **도구 호출** | 90+ 도구/MCP 스케일링, 깨진 JSON 재시도, ACI 설계 | [Playbook](./docs/playbooks/04-tool-calling.md) |
| 05 | **에러 복구** | 인프라 vs 로직 실패 분류, 롤백·자가 수정 | [Playbook](./docs/playbooks/05-error-recovery.md) |
| 06 | **루프 제어** | Doom-loop/진동 감지, 다축 예산 종료 | [Playbook](./docs/playbooks/06-loop-control.md) |
| 07 | **상태 관리** | 영속 체크포인트·재개, 타임트래블 분기·리플레이 | [Playbook](./docs/playbooks/07-state-management.md) |
| 08 | **멀티 에이전트** | 핸드오프, 슈퍼바이저-워커 위임, 서브에이전트 격리·캐시 공유 | [Playbook](./docs/playbooks/08-multi-agent.md) |
| 09 | **Human in the Loop** | 위험 등급별 승인 정책, 인터럽트·편집·재개 | [Playbook](./docs/playbooks/09-human-in-the-loop.md) |
| 10 | **RAG** | 교정 검색·쿼리 재작성, 하이브리드 그래프 RAG·인용 | [Playbook](./docs/playbooks/10-rag.md) |
| 11 | **평가 (Evaluation)** | 궤적·도구 채점, LLM-as-a-Judge CI 회귀 | [Playbook](./docs/playbooks/11-evaluation.md) |
| 12 | **관측성 (Observability)** | OpenTelemetry 분산 추적, 운영 장애 트리아지 | [Playbook](./docs/playbooks/12-observability.md) |
| 13 | **비용 최적화** | 프롬프트 캐시 프리픽스 안정성, 모델 라우팅·비용 장부 | [Playbook](./docs/playbooks/13-cost-optimization.md) |
| 14 | **동시성 (Concurrency)** | 병렬 도구 순서 보장, 공유 상태·파일 경합 방지 | [Playbook](./docs/playbooks/14-concurrency.md) |
| 15 | **신뢰성 (Reliability)** | 재시도·재개 시 멱등성, 샌드박싱·안전 경계 | [Playbook](./docs/playbooks/15-reliability.md) |
| 16 | **MCP & 도구 생태계** | 프로토콜 수명주기·전송 계층, Skills · Hooks · Elicitation | [Playbook](./docs/playbooks/16-mcp-and-tool-ecosystem.md) |
| 17 | **보안 & 가드레일** | 간접 프롬프트 인젝션 방어, 병렬 프로그래밍 레일 | [Playbook](./docs/playbooks/17-security-and-guardrails.md) |
| 18 | **스트리밍 & 게이트웨이** | 다단계 도구 스트리밍·중단 UX, 게이트웨이 폴백·예산 | [Playbook](./docs/playbooks/18-streaming-and-production-gateway.md) |
| 19 | **차세대 메모리** | 자기편집 OS 메모리(Letta) vs Mem0 vs Mastra, 시간 그래프(Graphiti) | [Playbook](./docs/playbooks/19-next-gen-agent-memory.md) |

</details>

<details>
<summary><strong>분석한 34개 오픈소스 저장소 목록 펼치기</strong></summary>

- **코딩 에이전트 (6):** OpenCode · OpenAI Codex CLI · Cline · Aider · SWE-agent · Google Gemini CLI
- **범용 · 웹 에이전트 (3):** OpenHands · OpenManus · Browser Use
- **프레임워크 · SDK (11):** LangGraph · CrewAI · AutoGen · OpenAI Agents SDK · PydanticAI · Deep Agents · Google ADK · Claude Agent SDK · Vercel AI SDK · Mastra · Dify
- **리서치 · RAG (5):** GPT Researcher · Open Deep Research · LightRAG · RAGFlow · Microsoft GraphRAG
- **메모리 전문 (3):** Letta (`letta-code`) · Zep Graphiti · Mem0
- **프로토콜 · 보안 · 게이트웨이 (3):** MCP Python SDK · NVIDIA NeMo Guardrails · LiteLLM
- **관측성 · 평가 (3):** Langfuse · Arize Phoenix · DeepEval

</details>

### 문서 바로가기
- [한국어 19개 챕터 전체 목차 (41개 문제)](./docs/README.md) · [English Edition TOC](./docs/en/README.md)
- [19개 실전 플레이북 & 코드 레시피](./docs/playbooks/README.md) · [기술 면접 100문 100답](./docs/interview/README.md) · [34개 레포 아키텍처 카드](./docs/repos/opencode.md)

---

## 파이프라인 구조 & 검증 범위

```mermaid
flowchart LR
  A["01_collect.mjs (무료)<br/>Shallow Clone + SHA 고정<br/>라인 번호 슬라이싱"] --> B["02_pass1 / 03_pass2<br/>34개 레포 · 170 메커니즘<br/>19챕터 · 19플레이북"]
  B --> C["04_verify.mjs (무료)<br/>2,629 / 2,629 퍼머링크<br/>구조·스킬 동기화 검사"]
  C --> D["Agent Skill + Dogfooding<br/>llm.mjs 실제 버그 수정<br/>v4 3-Arm Ablation"]
  D --> E["Case Study #1 Chaos Lab<br/>SSE 절단 + 5-프로세스 SQLite<br/>Chaos·SQLite 테스트 50건 (전체 125건)"]
  D --> F["Case Study #2–#5 Skill 실증 평가<br/>45 PR + 35 PR + 5과제 + 멀티턴 PoC<br/>NO_GO / NULL_OR_NO_VALUE → 설계·학습 자료 유지"]
  E -. "검증 패턴 역반영" .-> B
```

### 검증 명령어 (프로젝트 전체 자동 테스트 `125`건)

| 명령어 | 검증 내용 | 비용 |
|---|---|---|
| `npm run test:harness` | `llm.mjs` 스트림·JSON·CRLF·재시도 및 SQLite 예산 가드 18건 | `$0` |
| `npm run test:review` | 45 PR + 3차 리뷰 평가 누출 차단·채점·사후 감사 테스트 20건 | `$0` |
| `npm run test:build-v1` | Phase 4A 구현 파일럿 잠금·샌드박스 격리·캘리브레이션·경계 테스트 10건 | `$0` |
| `npm run test:multiturn-poc` | 멀티턴 PoC 잠금·도구 출력 상한·개별 노드 채점·텔레메트리·인프라 중단 테스트 16건 | `$0` |
| `npm run test:reliability` | 단일 프로세스 Chaos Lab 9개 스위트 46건 | `$0` |
| `npm run test:multiprocess` | SQLite 및 5-프로세스 경합·Point A/B/C 강제 종료 복구 4건 | `$0` |
| `python tests/test_playbook_01.py` | Playbook 01 Python 경계 조건 11건 *(CI에서 자동 실행)* | `$0` |
| `npm run verify:ci` | 외부 클론 없이 문서 구조(`149`개)·코드 펜스·면접 문항·스킬 동기화 검사 | `$0` |
| `npm run verify` | 로컬 클론 기준 `2,629`개 퍼머링크 경로·라인 범위 전체 검사 | `$0` |
| `npm run docs:dev` / `npm run docs:build` | VitePress 웹 교과서 로컬 실행 / 빌드 | `$0` |
| `npm run eval:review:dry` | 45 PR 코드 리뷰 벤치마크 누출 검사 및 비용 추정 드라이런 | `$0` |
| `npm run eval:skill` | v4 라우팅 & 3-Arm Ablation 재실행 *(ANTHROPIC_API_KEY 필요)* | `~$3–4` |

> [!NOTE]
> **검증 범위와 한계 (투명 공개):**
> - **퍼머링크 검사 (`04_verify.mjs`):** 149개 한/영 문서의 `2,629`개 링크(스킬 번들 내 `115`개 포함)의 파일 존재·라인 범위·코드 펜스·스킬 동기화를 검사합니다. 본문 해석과 코드 의미의 일치 여부까지 자동 검증하는 것은 아닙니다.
> - **근거와 추론 구분:** 모든 챕터에서 `[개발자 직접 근거]`(PR·Issue·주석)와 `[AI 코드 추론]`을 명시적으로 분리했습니다.
> - **신뢰성 적용 범위:** `SqliteLedger`는 **단일 호스트 멀티프로세스** 경합을 해결하며, 멀티노드 분산 환경에서는 네트워크 DB(`PostgresLedger`) 교체가 필요합니다. 외부 비멱등 API는 공급자 지원 없이는 종단간 Exactly-once를 달성할 수 없습니다(Two Generals 한계).
> - **스킬 실증 평가 범위 (`#2–#5`):** 45 PR 수정 리뷰(`#2`), 35 PR 고정 프리픽스 리뷰·사후 감사(`#3`), Docker 격리 5과제 구현 파일럿(`#4`: `NO_GO_PILOT_STOP`), Docker 격리 4 OSS 멀티턴 PoC(`#5`: `PoC v1 INCONCLUSIVE` → `PoC v2 NULL_OR_NO_VALUE`, 본실험 `3/4·2/4·3/4`, 기존 실험 미사용 `M2–M4` `3/3·2/3·3/3`) 모두 사전 등록 기준에 따라 전용 Skill의 추가 가치를 확인하지 못하고 실험 프로젝트를 공식 종료했습니다. 19개 플레이북은 설계·학습·참고 자료로 유지하며, 외부 원문 코드(`.cache/`)와 원시 실행 로그는 gitignore되어 저장소에 커밋하지 않습니다.

---

## 라이선스

[MIT](./LICENSE) © 2026 [Xnarin](https://github.com/Xnarin)
