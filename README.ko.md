<div align="center">

<a href="https://xnarin.github.io/how-agents-work/">
  <img src="./docs/public/banner.jpg" alt="How Agents Work — 34개 실제 오픈소스 AI Agent 해부 교과서" width="100%" />
</a>

<br />

# How Agents Work

**34개 오픈소스 AI Agent 아키텍처 해부 교과서(19개 플레이북), 3-Arm Ablation 검증 Agent Skill, 그리고 `$0` 로컬 스트리밍·도구 실행 신뢰성 Chaos Lab (JSONL vs. SQLite).**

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

[English README](./README.md) · **한국어** · [웹 교과서 열기](https://xnarin.github.io/how-agents-work/) · [Case Study #1](./docs/case-studies/01-stream-tool-reliability.md) · [Case Study #2 (45 PR 평가)](./docs/case-studies/02-review-evaluation.md) · [Dogfooding 리뷰](./docs/review-demo.md) · [v4 벤치마크](./docs/benchmark.md)

</div>

---

## 한눈에 보기

| 축 | 구성 요소 | 핵심 검증 근거 |
|---|---|---|
| **1. 런타임 신뢰성 실험실**<br/>*(Case Study #1)* | `$0` 로컬 HTTP SSE 장애 주입 및 5-OS-프로세스(`fork()`) 경합 실험실 (JSONL vs. SQLite) | 중복 부수효과 `8 → 0`건 · 요청 충돌 `4/4` 감지 · Point A/B/C 강제 종료 복구 · [케이스 스터디](./docs/case-studies/01-stream-tool-reliability.md) |
| **2. 45 PR 코드 리뷰 평가**<br/>*(Case Study #2)* | 사전 등록 `5+20+20` 실제 병합 OSS 수정 PR 벤치마크(탈락 `80`건 기록) · 원자적 SQLite 예산 가드 · 블라인드 하이브리드 채점 | Pilot 캘리브레이션 `κ=0.96` · Main+Holdout(`N=40`): 탐지 `+2.5%p` · 비용 `2.74배` (정직한 한계 규명 + 캐시 역설) · [Case Study #2](./docs/case-studies/02-review-evaluation.md) |
| **3. Agent Skill & Dogfooding** | 5개 의도별 모드(`Explain` · `Design` · `Review` · `Debug` · `Implement`) + Progressive Disclosure | 컨텍스트 부담 `~87%` 절감(`108.8K → ~14K`) · 자체 [`llm.mjs`](./harness/lib/llm.mjs) 실제 버그 수정 · [v4 Ablation](./docs/benchmark.md) |
| **4. 34개 오픈소스 지식 베이스** | 한/영 웹 교과서(19챕터 · 41문제), 19개 플레이북, 면접 100문 100답, 34개 레포 카드 | 커밋 SHA 고정 퍼머링크 `2,629`개 경로·라인 검사 · `[개발자 직접 근거]` / `[AI 코드 추론]` 분리 |

---

## 빠른 시작

### 1. 온라인 웹 교과서 열기 *(설치 불필요)*
**[xnarin.github.io/how-agents-work](https://xnarin.github.io/how-agents-work/)** 에서 `Ctrl+K` (`Cmd+K`)로 **19개 챕터 · 41개 문제 · 19개 플레이북 · 면접 100문 100답 · 34개 레포 카드**를 바로 검색할 수 있습니다.

### 2. Agent Skill 원클릭 설치 *(Claude Code · Codex · Cursor · Antigravity)*
```bash
# 전체 스킬 설치 (추천)
npx skills add Xnarin/how-agents-work

# 개별 스킬만 선택 설치
npx skills add Xnarin/how-agents-work --skill how-agents-work
npx skills add Xnarin/how-agents-work --skill agent-interview-drill
```

| 스킬 | 역할 | 컨텍스트 부담 ([Claude 토크나이저 실측](./evals/token_budget.json)) |
|---|---|---|
| [`how-agents-work`](./skills/how-agents-work/SKILL.md) | 5개 모드 AI Agent 설계 어드바이저 & 코드 리뷰어 (19개 플레이북 번들) | **평소 251토큰** (frontmatter) · **~8.1K** (1개) · **~14K** (2개, 200K의 ~7%) |
| [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) | 100문 100답 번들(`references/`) 기반 단독 기술 면접 코치 | 선택 트랙 1개만 동적 로드 |

> [!TIP]
> **Progressive Disclosure & 언어 안내:** 19개 플레이북 전체는 **108.8K 토큰**이지만, 발동 시 관련 2개만 로드해 평균 **~14.1K 토큰**으로 **약 87% 절감**됩니다. 웹 교과서 19개 챕터는 한/영 모두 제공되며, 스킬 번들 플레이북(`references/*.md`)은 현재 한국어 기준입니다(프런티어 모델은 교차 언어로 읽고 질문 언어로 답변).

### 3. 로컬 신뢰성 실험 & 테스트 실행 *(`$0`, API 키 불필요)*
```bash
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install

npm run lab:reliability      # 결정적 장애 8시나리오 + 시드 100회 모의 장애 벤치마크 (~5초)
npm run lab:multiprocess     # 5-OS-프로세스 JSONL vs. SQLite 비교 (12시나리오 · 10대 지표)
npm run test:harness         # 하네스 스트림·JSON·CRLF·재시도 및 SQLite 예산 가드 회귀 테스트 18건
npm run test:review          # 45 PR 코드 리뷰 평가 누출 차단·채점·McNemar/kappa·라우터 테스트 10건
npm run test:reliability     # 단일 프로세스 Chaos Lab 테스트 46건 (9개 스위트)
npm run test:multiprocess    # 멀티프로세스 SQLite 및 Point A/B/C 강제 종료 복구 테스트 4건
```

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

## 실제 버그 포착 — 자체 하네스 Dogfooding 리뷰

스킬을 외부에 공개하기 전, 이 저장소 자체의 [`harness/lib/llm.mjs`](./harness/lib/llm.mjs) · [`harness/02_pass1.mjs`](./harness/02_pass1.mjs)에 `Review` 모드를 실행해 **6개의 실제 결함**을 발견했고([전체 리포트](./docs/review-demo.md)), 핵심 런타임 결함을 `llm.mjs`에 직접 수정한 뒤 회귀 테스트([`tests/test_llm_harness.mjs`](./tests/test_llm_harness.mjs), `13/13` 통과)로 고정했습니다.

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
  D --> E["Case Study #1 Chaos Lab<br/>SSE 절단 + 5-프로세스 SQLite<br/>자동 테스트 74건"]
  E -. "검증 패턴 역반영" .-> B
```

### 검증 명령어 (`74`건 자동 테스트)

| 명령어 | 검증 내용 | 비용 |
|---|---|---|
| `npm run test:harness` | `llm.mjs` 스트림·JSON·CRLF·재시도 회귀 테스트 13건 | `$0` |
| `npm run test:reliability` | 단일 프로세스 Chaos Lab 9개 스위트 46건 | `$0` |
| `npm run test:multiprocess` | SQLite 및 5-프로세스 경합·Point A/B/C 강제 종료 복구 4건 | `$0` |
| `python tests/test_playbook_01.py` | Playbook 01 Python 경계 조건 11건 *(CI에서 자동 실행)* | `$0` |
| `npm run verify:ci` | 외부 클론 없이 문서 구조·코드 펜스·면접 문항·스킬 동기화 검사 | `$0` |
| `npm run verify` | 로컬 클론 기준 `2,629`개 퍼머링크 경로·라인 범위 전체 검사 | `$0` |
| `npm run docs:dev` / `npm run docs:build` | VitePress 웹 교과서 로컬 실행 / 빌드 | `$0` |
| `npm run eval:skill` | v4 라우팅 & 3-Arm Ablation 재실행 *(ANTHROPIC_API_KEY 필요)* | `~$3–4` |

> [!NOTE]
> **검증 범위와 한계 (투명 공개):**
> - **퍼머링크 검사 (`04_verify.mjs`):** 145개 한/영 문서의 `2,629`개 링크(스킬 번들 내 `115`개 포함)의 파일 존재·라인 범위·코드 펜스·스킬 동기화를 검사합니다. 본문 해석과 코드 의미의 일치 여부까지 자동 검증하는 것은 아닙니다.
> - **근거와 추론 구분:** 모든 챕터에서 `[개발자 직접 근거]`(PR·Issue·주석)와 `[AI 코드 추론]`을 명시적으로 분리했습니다.
> - **신뢰성 적용 범위:** `SqliteLedger`는 **단일 호스트 멀티프로세스** 경합을 해결하며, 멀티노드 분산 환경에서는 네트워크 DB(`PostgresLedger`) 교체가 필요합니다. 외부 비멱등 API는 공급자 지원 없이는 종단간 Exactly-once를 달성할 수 없습니다(Two Generals 한계).

---

## 라이선스

[MIT](./LICENSE) © 2026 [Xnarin](https://github.com/Xnarin)
