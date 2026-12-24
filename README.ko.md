<div align="center">

<a href="https://xnarin.github.io/how-agents-work/">
  <img src="./docs/public/banner.jpg" alt="How Agents Work — 34개 실제 오픈소스 AI Agent 해부 교과서" width="100%" />
</a>

<br />

# How Agents Work

**34개 실제 오픈소스 AI Agent 코드베이스와 Merged PR을 해부해 만든 한/영 웹 교과서, 19개 실전 플레이북, 기술 면접 100문 100답, 그리고 3-Arm Ablation으로 평가한 Agent Skill.**

<p>
  <a href="https://xnarin.github.io/how-agents-work/">
    <img src="https://img.shields.io/badge/웹_교과서-한_%2F_영-0EA5E9?style=for-the-badge&logo=bookstack&logoColor=white" alt="웹 교과서" />
  </a>
  <a href="./config/repos.json">
    <img src="https://img.shields.io/badge/분석_오픈소스-34개_레포-6366F1?style=for-the-badge&logo=github&logoColor=white" alt="34개 레포" />
  </a>
  <a href="./data/verify_report.json">
    <img src="https://img.shields.io/badge/경로·라인_자동검사-2%2C629개_링크-10B981?style=for-the-badge&logo=checkmarx&logoColor=white" alt="2,629 링크 검사" />
  </a>
  <a href="https://github.com/Xnarin/how-agents-work/actions/workflows/ci.yml">
    <img src="https://github.com/Xnarin/how-agents-work/actions/workflows/ci.yml/badge.svg" alt="CI Workflow" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-334155?style=for-the-badge" alt="MIT License" />
  </a>
</p>

[English README](./README.md) · **한국어** · [웹 교과서 바로 열기](https://xnarin.github.io/how-agents-work/) · [A/B 벤치마크](./docs/benchmark.md)

</div>

---

## 왜 만들었나요?

바이브 코딩으로 에이전트 프로토타입은 빠르게 만들 수 있지만, **프로덕션에서 터지는 문제들** — 컨텍스트 폭증, 무한 루프(Doom Loop), 오버플로우 복구 실패, 메모리 충돌, MCP 도구 90개 확장, 간접 프롬프트 인젝션 — 은 실제 설계 경험 없이는 판단 기준을 세우기 어렵습니다.

**How Agents Work**는 추상적인 원론 대신 **34개 실존 오픈소스 AI Agent 팀이 실제 소스코드와 GitHub PR에서 내린 설계 결정**을 해부해 정리했습니다.

> [!IMPORTANT]
> **자동 검증 범위와 한계 (투명 공개):**
> 1. **경로·라인·완결성 자동 검사 ([`harness/04_verify.mjs`](./harness/04_verify.mjs)):** 전체 145개 한/영 문서의 **2,629개 퍼머링크**(스킬 번들 19개 플레이북 내 **115개 링크** 포함)를 로컬에서 검사하고(`npm run verify`), CI에서는 외부 레포 클론 없이 가능한 문서 구조·코드 펜스·면접 문항·스킬 동기화를 검사합니다(`npm run verify:ci`). *단, 본문 설명과 코드 의미의 일치 여부까지 자동 검증하는 것은 아니므로 중요한 도입 전 원문을 함께 확인하세요.*
> 2. **근거와 추론 구분:** 모든 문서에서 `[개발자 직접 근거]`(PR·Issue·주석)와 `[AI 코드 추론]`을 구분해 기록했습니다.
> 3. **실행 가능한 회귀 테스트 (총 74건 통과):** Playbook 01 경계 조건 11건([`tests/test_playbook_01.py`](./tests/test_playbook_01.py)), 하네스 스트림·JSON·CRLF·재시도 테스트 13건(`npm run test:harness`), 단일 프로세스 Chaos Lab **9개 스위트 46건**(`npm run test:reliability` — 안전성 검증 45건 + JSONL 2인스턴스 한계 baseline 1건), **멀티프로세스 SQLite(`node:sqlite`) 신뢰성 테스트 4건**(`npm run test:multiprocess` — 5개 OS 프로세스 `fork()` 경합 + Point A/B/C 강제 종료 복구)을 제공합니다.

---

## 빠른 시작

### 1. 온라인 웹 교과서 열기 (설치 불필요)
**[xnarin.github.io/how-agents-work](https://xnarin.github.io/how-agents-work/)** 에 접속해 `Ctrl+K`로 **19개 챕터 · 41개 문제 · 19개 플레이북 · 면접 100문 100답 · 34개 레포 카드**를 바로 검색하세요.

### 2. Agent Skill 원클릭 설치 (Claude Code · Codex · Cursor · Antigravity)
```bash
# 전체 스킬 설치 (추천)
npx skills add Xnarin/how-agents-work

# 개별 스킬만 선택 설치
npx skills add Xnarin/how-agents-work --skill how-agents-work
npx skills add Xnarin/how-agents-work --skill agent-interview-drill
```

| 스킬 | 역할 | 컨텍스트 부담 ([Claude 토크나이저 실측](./evals/token_budget.json)) |
|---|---|---|
| [`how-agents-work`](./skills/how-agents-work/SKILL.md) | 5개 의도별 모드(`Explain` · `Design` · **`Review`** · `Debug` · `Implement`) 지원 AI Agent 어드바이저 & 코드 리뷰어 | **평소 251토큰**(frontmatter) · **발동 시 ~8.1K**(1개) / **~14K**(2개; 171조합 중앙값 `13,935`, 실측 라우팅 14건 중앙값 `13,823`·평균 `14,134`, 200K의 ~7%) |
| [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) | 100문 100답 번들(`references/`) 기반 단독 설치 가능한 AI Agent 기술 면접 코치 | 선택 트랙 1개만 로드 |

> [!TIP]
> **Progressive Disclosure & 언어 안내:**
> - 19개 플레이북 전체를 한 번에 넣으면 **108.8K 토큰**이지만, 라우팅 시뮬레이션 발동 14건 모두 플레이북 2개를 선택해 실사용 부담은 **약 14K 토큰**(`SKILL.md` 2,516 tok + 플레이북 2개)으로 전체 대비 **약 87% 절감**됩니다. 설계 세션에서 스펙(`PLAN.md`)을 확정하고 구현은 새 세션에서 진행하면 구현 오버헤드는 **0**입니다.
> - **플레이북 언어:** 19개 웹 교과서 챕터(41개 문제)는 한/영 모두 제공되지만, 스킬 번들의 19개 플레이북(`references/*.md`)은 현재 **한국어**로 작성되어 있어 영어 대비 토큰을 더 사용합니다(프런티어 모델은 교차 언어로 읽고 질문 언어로 답변합니다).

### 3. 로컬 실행
```powershell
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install
npm run docs:dev
```

---

## 실제 버그 포착 사례 — 자체 하네스 코드 Dogfooding 리뷰

이 저장소 자체의 [`harness/lib/llm.mjs`](./harness/lib/llm.mjs) · [`harness/02_pass1.mjs`](./harness/02_pass1.mjs)에 `how-agents-work` 스킬(`Review` 모드)을 직접 실행해 **6개의 실제 결함**을 찾아냈고([전체 리뷰 리포트 보기](./docs/review-demo.md)), 핵심 결함을 **`harness/lib/llm.mjs`에 실제 반영하고 회귀 테스트([`tests/test_llm_harness.mjs`](./tests/test_llm_harness.mjs), `npm run test:harness`, 13/13 통과)까지 추가**했습니다:

| 스킬이 찾아낸 실제 버그 | 기존 코드 (Before) | 실제 적용 수정 (After, `harness/lib/llm.mjs`) | 참조 오픈소스 선례 |
|---|---|---|---|
| **Finding 4 — 중첩 코드 블록 JSON 파싱 실패** | JSON 문자열 안의 ```` ``` ````에서 정규식이 잘려 파싱 실패 | 문자열 내부 펜스를 무시하는 균형 중괄호 `extractJsonObject` 적용 → **중첩/래핑 JSON 통과** | `tests/test_llm_harness.mjs` 회귀 검증 |
| **Finding 1 — 스트림 조용한 절단 & 스트림 중 오류 비용 누락** | `message_stop`·`stop_reason` 누락 시 잘린 텍스트를 성공 반환; 깨진 SSE JSON 무시; 스트림 중 `overloaded_error` 비용 누락 | `message_stop` + 명시적 `stop_reason` 검증(`STREAM_TRUNCATED` / `STREAM_NO_STOP_REASON`), 깨진 SSE JSON 거부, `id:` dedupe, 부분 사용량 비용 기록, idle/total 타임아웃 적용 | `browser-use` (\$1.84 청구 vs \$0.0074 기록 사고), OpenCode, Gemini CLI |
| **Finding 5 — `retry-after` 무제한 대기 & 501 재시도** | 긴 `retry-after` 그대로 대기, 비재시도 501/505 재시도 | `retry-after` 60초 상한 + 지터, 501/505 제외 (`isRetryableStatus`, `computeRetryDelayMs`) | Vercel AI SDK, OpenCode |

---

## Case Study #1 — 스트리밍 & 도구 실행 안정성 Chaos Lab ($0 로컬 장애 주입)

외부 개발자 피드백(*"success = explicit stop reason + valid parse, never just 'the stream ended'"*)을 계기로, **API 비용 $0의 로컬 HTTP SSE 장애 주입 실험실**([`labs/01-stream-tool-reliability/`](./labs/01-stream-tool-reliability/) · [케이스 스터디 리포트](./docs/case-studies/01-stream-tool-reliability.md) · [실행 결과 JSON](./evals/reliability_lab_results.json))을 구축하고 Playbook 15·18과 스킬 레퍼런스에 역반영했습니다:

```bash
npm run lab:reliability    # 8개 결정적 시나리오(0/8 vs 8/8) + 시드 100회 모의 장애 실험(단일 81 + 복합 19, ~5초, $0)
npm run test:reliability   # 9개 스위트 46개 독립 테스트 (IDEMPOTENCY_CONFLICT, 이벤트 경계 전수+바이트 표본 절단, JSONL 2인스턴스 한계 포함)
npm run lab:multiprocess   # 동일 조건 5-OS-프로세스 fork()+배리어 비교: JSONL vs SQLite 12시나리오 10대 지표 ($0)
npm run test:multiprocess  # SqliteLedger WAL/부분 UNIQUE/펜싱 + 5프로세스 경합 및 Point A/B/C 강제 종료 복구 테스트
```

| 시나리오 | 주입한 실제 장애 | Naive 구현 (`0/8`) | Hardened 아키텍처 (`8/8`) |
|---|---|---|---|
| **S1** | 텍스트 중간 TCP 절단 & `stop_reason` 누락 | 잘린 텍스트를 최종 답변으로 저장 | 둘 다 거부(`STREAM_READ_ERROR` / `MISSING_STOP_REASON`), `savedFinalAnswer = null` |
| **S2** | tool-call JSON 절단 (`amount: 50` vs `5000`) | 불완전 인자로 `charge_card(50)` 실행 | 실행 전 차단 (부수효과 `0`건) |
| **S3a / S3b** | 도구 실행 후 커밋 전 크래시 (동일 ID vs **LLM 새 `tool_call_id` 발급**) | 이중 결제 (`2회`) — `tool_call_id`만 보는 원장도 새 ID에 뚫림 | 디스크 WAL `PENDING` + 이중 키(`executionKey` + `semanticKey`)로 `1회` 보장 |
| **S3c** | Two Generals 경계 (`UNSAFE_WRITE` 이메일 커밋 전 크래시) | 비멱등 이메일 자동 재시도 (`2통` 발송) | 자동 재실행 금지 (`UNKNOWN_OUTCOME_HALT`, 확인 조회 전환, `1통`) |
| **S4** | 도구 실행·저장 완료, 모델 결과 미수신 | 재시도 시 티켓 도구 재실행 (`2개` 중복) | 원장 저장 결과 Replay (`REPLAYED_STORED_RESULT`, `1개` 생성) |
| **S5** | Divergent Retry (Attempt 1: `A1` → Attempt 2: `B2`) | 고아 부수효과 (`[A1, B2]` 둘 다 활성) | 3종 정책 검증: `replay-first`(`A1`), `compensate`(`A1` 취소 후 `B2`), `halt` |
| **S6** | 재연결 후 중복·지연 SSE 청크 | 텍스트 중복 오염 & 도구 JSON 파싱 붕괴 | `event_id` 기준 중복 3건 drop, 원문 텍스트·JSON 보존 |
| **시드 장애 실험 (`100`회, `seed=42`)** | 모의 단일 장애 81회 + 복합 장애 19회 *(실제 운영 장애율 아님)* | **100 / 100 안전 조건 위반** *(falseSaves=26, partialToolExec=13, dup=22, orphans=7, corrupted=32)* | 정의된 실험에서 **0 / 100 위반** (+ 이벤트 경계 전수·바이트 65개 표본 절단, `IDEMPOTENCY_CONFLICT`, WAL Torn-Write, Saga 사전 검사, 단일 프로세스 5-워커 경합 검증) |
| **멀티프로세스 비교 (`5` OS 프로세스 × `12` 시나리오)** | `child_process.fork()` 배리어 + 중앙 HTTP 모의 도구 서버 + Point A/B/C 강제 종료 ([JSON 리포트](./evals/multiprocess_reliability_results.json) · [학습·면접 가이드](./docs/case-studies/01-stream-tool-reliability-study-guide.md)) | **JSONL (`DurableLedger`)**: 외부 호출 `40`회, **중복 부수효과 `8`건**, **충돌 감지 `0`건**(4건 누락), 정상 대조군 `5/5` | **SQLite (`SqliteLedger`, `node:sqlite`)**: 외부 호출 `17`회(-57.5%), **중복 부수효과 `0`건**, **충돌 감지 `4/4`건**, **오재사용 `0`건**, 정상 대조군 `5/5`, 복구 `3/3`, 수동 확인 `2`건 |

---

## 스킬 정량 평가 (v4 — 현재 `SKILL.md` v2.1 재측정) & 코드 리뷰 데모

평가 조건과 한계, `SKILL.md` SHA-256 해시, 수정 전후(v3→v4) 변화까지 투명하게 공개합니다 ([상세 리포트](./docs/benchmark.md) · [v4 Ablation JSON](./evals/results_v4_ablation.json) · [이전 v3 JSON](./evals/results_v3_ablation.json) · [토크나이저 실측](./evals/token_budget.json) · [**실제 코드 리뷰 데모**](./docs/review-demo.md)):

1. **LLM 라우팅 시뮬레이션 (`18`케이스: 5개 모드 `Implement` 포함 Positive `14` + Negative `4`):**
   - 발동 분류 **18/18** (Positive 14/14, Negative 4/4 — 부정 표본이 4건으로 작음) · 5개 모드 분류 **14/14 (100%)** · 필요 플레이북 전부 포함 **14/14 (100%)** · 정확 집합 일치 **9/14 (64.3%)** *(API 시뮬레이션 기준)*
2. **v4 3-Arm Ablation (`N=6` Design 시나리오, 자체 라우팅, `max_tokens=32768`, 18/18 `end_turn`, Blind Judge `opus-5-5`, `SKILL.md` SHA-256 `1360c6b450a0...`):**
   - **풀 스킬 v2.1 (Arm C) vs 기본 모델 (Arm A):** **6전 전승** · 총점 **30.17 → 35.25 (+5.08)** · **근거성 제외 3축에서도 25.33 → 26.83 (+1.50, 6/6 우세)** · `Independent Failure-Mode Review` 추가 및 고정 단어 수 제한 해제 후 엣지 케이스 방어력이 **-1.42(v3) → 0.00(8.83 vs 8.83)**으로 회복 · 퍼머링크 **0 → 28개** · PR 인용 **0 → 33회**.
   - **풀 스킬 v2.1 (Arm C) vs 지침 단독 (Arm B):** **6전 전승** · 총점 **29.25 → 35.00 (+5.75)** · **근거성 제외 3축에서도 25.00 → 26.75 (+1.75)** — 프롬프트 문구보다 오픈소스 플레이북 데이터 자체의 기여가 크다는 점을 시사합니다.
   - *(채점·해석 주의)* 쌍대 블라인드 심사가 `(Arm A vs Arm C)`와 `(Arm B vs Arm C)`를 각각 독립 채점하므로 Arm C 절대 평균이 `35.25`와 `35.00`으로 소폭 다릅니다. 또한 `N=6` 소표본·단일 심사 모델이며, Arm C 응답 길이(~15.3K자 vs ~10.0K자)가 길고 Arm C에만 GitHub 링크가 포함되어 완전한 블라인드는 아닙니다. v4 원문 응답 텍스트는 별도 저장되지 않았습니다(후속 실행은 `--save-outputs` 지원).
3. **실제 프로젝트 `Review` 모드 데모 (Dogfooding):** 이 저장소 자체의 [`harness/lib/llm.mjs`](./harness/lib/llm.mjs)와 [`harness/02_pass1.mjs`](./harness/02_pass1.mjs)를 스킬로 직접 리뷰한 원본 결과를 **[`docs/review-demo.md`](./docs/review-demo.md)**에서 확인할 수 있습니다.

---

## 주요 오픈소스 해부 하이라이트

- **Cline ([`PR #10651`](https://github.com/cline/cline/pull/10651), `CLINE-2503`):** `messages.json`은 불변 원본으로 유지하고 압축 컨텍스트만 Sidecar에 분리 저장. 오버플로우 복구(`overflowRecovery=true`) 시에는 **LLM 요약을 금지하고 결정론적 복구만 강제**합니다.
- **OpenCode:** 컨텍스트 한계 `60,000` 토큰 전(`PRECOMPUTE_LEAD`)부터 백그라운드 사전 압축을 시작하고, 실패 시 `[0.85, 0.7, 0.5, 0.35]` 단계적 축소로 재시도합니다.
- **Deep Agents:** 대용량 도구 결과 즉시 파일 오프로드 + 전체 요약 전에 오래된 도구 인자만 먼저 자르는 2단계 압축(`TruncateArgsSettings`) + 서브에이전트 `fork` 시 시스템 프롬프트를 건드리지 않아 **Prompt Cache 프리픽스 유지**.
- **CrewAI ([`PR #4420`](https://github.com/crewAIInc/crewAI/pull/4420), [`PR #8142`](https://github.com/crewAIInc/crewAI/pull/8142)):** 4종 메모리를 통합 `Memory` + `ConsolidationFlow`(`threshold=0.85`)로 교체하고, 쓰기 경로에 **at-least-once**를 택해 중복 병합을 consolidation에 위임.
- **Zep Graphiti vs Letta vs Mem0:** Bi-temporal 시간축 사실 무효화(`valid_at`/`invalid_at`) vs OS식 자기편집 메모리 vs 외부 추출 메모리 대결.

---

## 전체 목차 바로가기

-  [**Case Study #1: 스트리밍·도구 실행 안정성 Lab (JSONL vs SQLite)**](./docs/case-studies/01-stream-tool-reliability.md)
-  [**Case Study #1 학습·면접 가이드 (12개 CS 개념 + 5대 설계 결정)**](./docs/case-studies/01-stream-tool-reliability-study-guide.md)
-  [**한국어판 19개 챕터 전체 목차 (41개 문제)**](./docs/README.md)
-  [**English Edition TOC (41 Problems)**](./docs/en/README.md)
-  [**19개 챕터 실전 플레이북 & 코드 레시피**](./docs/playbooks/README.md)
-  [**AI Agent 엔지니어 기술 면접 100문 100답**](./docs/interview/README.md)
-  [**34개 오픈소스 아키텍처 카드**](./docs/repos/opencode.md)
-  [**Skill OFF vs ON 블라인드 벤치마크 리포트**](./docs/benchmark.md)

---

## 라이선스

[MIT](./LICENSE) © 2026 [Xnarin](https://github.com/Xnarin)
