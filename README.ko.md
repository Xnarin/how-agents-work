<div align="center">

<a href="https://xnarin.github.io/how-agents-work/">
  <img src="./docs/public/banner.jpg" alt="How Agents Work — 34개 실제 오픈소스 AI Agent 해부 교과서" width="100%" />
</a>

<br />

# How Agents Work

**34개 실제 오픈소스 AI Agent 코드베이스와 Merged PR을 해부해 만든 한/영 웹 교과서, 19개 실전 플레이북, 기술 면접 100문 100답, 그리고 Blind A/B 벤치마크로 검증된 Agent Skill.**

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
  <a href="./docs/benchmark.md">
    <img src="https://img.shields.io/badge/LLM_라우팅_시뮬레이션-18%2F18_발동분류-F59E0B?style=for-the-badge&logo=target&logoColor=white" alt="LLM 라우팅 시뮬레이션 18/18" />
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
> 1. **경로·라인·완결성 자동 검사 ([`harness/04_verify.mjs`](./harness/04_verify.mjs)):** 전체 143개 한/영 문서의 **2,629개 퍼머링크**(스킬 번들 19개 플레이북 내 **115개 링크** 포함)에 대해 파일 존재·라인 범위·코드 블록 짝수 닫힘·면접 100문항 완결 여부를 자동 검사했습니다. *단, 본문 설명과 코드 의미의 일치 여부까지 자동 검증하는 것은 아니므로 중요한 도입 전 원문을 함께 확인하세요.*
> 2. **근거와 추론 구분:** 모든 문서에서 `[개발자 직접 근거]`(PR·Issue·주석)와 `[AI 코드 추론]`을 구분해 기록했습니다.
> 3. **대표 플레이북 9개 경계 조건 실행 테스트:** 한 줄 20KB 로그, 16K 강제 overflow, 빡빡한 floor, 긴 요약 폴백, 멀티 세션 파일 격리를 [`tests/test_playbook_01.py`](./tests/test_playbook_01.py)로 실행 검증(9/9 통과)했습니다.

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

| 스킬 | 역할 | 컨텍스트 부담 |
|---|---|---|
| [`how-agents-work`](./skills/how-agents-work/SKILL.md) | 5개 의도별 모드(`Explain` · `Design` · **`Review`** · `Debug` · `Implement`) 지원 AI Agent 어드바이저 & 코드 리뷰어 | 평소 ~100토큰 · **발동 시 ~5K 토큰** (200K의 2.5%) |
| [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) | 100문 100답 번들(`references/`) 기반 단독 설치 가능한 AI Agent 기술 면접 코치 | 선택 트랙 1개만 로드 |

> [!TIP]
> **Progressive Disclosure 설계:** 5 MB 전체 교과서를 컨텍스트에 붓지 않고, 질문에 해당하는 **1~2개 압축 플레이북(`references/*.md`)만 선택 로드**합니다. 설계 세션에서 스킬로 스펙(`PLAN.md`)을 확정하고 구현은 새 세션에서 진행하면 구현 토큰 오버헤드는 **0**입니다.

### 3. 로컬 실행
```powershell
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install
npm run docs:dev
```

---

## 실제 버그 포착 사례 — 자체 하네스 코드 Dogfooding 리뷰

이 저장소 자체의 [`harness/lib/llm.mjs`](./harness/lib/llm.mjs) · [`harness/02_pass1.mjs`](./harness/02_pass1.mjs)에 `how-agents-work` 스킬(`Review` 모드)을 직접 실행해 **6개의 실제 결함**을 찾아냈습니다 ([전체 리뷰 리포트 보기](./docs/review-demo.md)). 실제 재현 검증된 대표 2건:

| 스킬이 찾아낸 실제 버그 | 기존 코드 (Before) | 스킬 제안 수정 (After) | 참조 오픈소스 선례 |
|---|---|---|---|
| **Finding 4 — 중첩 코드 블록 JSON 파싱 실패** (`llm.mjs:L282`) | JSON 문자열 안의 ```` ``` ````에서 정규식이 잘려 파싱 실패 | 문자열 내부 펜스를 무시하는 균형 JSON 추출 → **중첩/래핑 JSON 모두 통과** | 테스트로 직접 재현 검증 완료 |
| **Finding 1 — 스트림 조용한 절단 & 비용 누락** (`llm.mjs:L109`) | `message_stop` 없이 스트림이 끊겨도 부분 응답을 성공 반환, 비용 장부 누락 | `message_stop` 확인, 스트림 중 `overloaded_error` 재시도, idle/total 타임아웃 분리 | `browser-use` (\$1.84 청구 vs \$0.0074 기록 사고), OpenCode, Gemini CLI |

---

## 스킬 정량 평가 & 실제 코드 리뷰 데모

평가 조건과 한계, 근거성 제외 점수까지 투명하게 공개합니다 ([상세 리포트](./docs/benchmark.md) · [18케이스 라우팅 JSON](./evals/routing_simulation_18cases.json) · [v3 Ablation JSON](./evals/results_v3_ablation.json) · [**실제 코드 리뷰 데모**](./docs/review-demo.md)):

1. **LLM 라우팅 시뮬레이션 (18케이스: 5개 모드 `Implement` 포함 Positive 14 + Negative 4):**
   - 발동 분류 **18/18 (100%)** (오발동 0건) · 5개 모드 분류 **14/14 (100%)** · 필요 플레이북 전부 포함 **14/14 (100%)** · 정확 집합 일치 **9/14 (64.3%)** *(API 시뮬레이션 기준)*
2. **v3 3-Arm Ablation (6개 Design 시나리오, 자체 라우팅 적용, `max_tokens=16384`, Blind Judge `opus-5-5`):**
   - **풀 스킬 v2 vs 지침 단독:** **6전 전승 (100%)** · 총점 **29.42 → 34.33 (+4.92)** · **근거성 제외 3축에서도 25.25 → 26.00 (+0.75)** — 실제 오픈소스 플레이북 데이터의 순수 기여를 확인했습니다.
   - **풀 스킬 v2 vs 기본 모델:** **4승 2패 (66.7%)** · 총점 **31.83 → 33.25 (+1.42)** · 오픈소스 근거성 **5.33 → 8.42 (+3.08)** · 퍼머링크 **0 → 30개** · PR 인용 **1 → 31회**. *(한계: 근거성 제외 3축은 6개 시나리오 모두 기본 모델 우세 26.50 vs 24.83 → 앵커링 완화를 위해 `Independent Failure-Mode Review` 원칙을 `SKILL.md`에 추가)*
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

-  [**한국어판 19개 챕터 전체 목차 (41개 문제)**](./docs/README.md)
-  [**English Edition TOC (41 Problems)**](./docs/en/README.md)
-  [**19개 챕터 실전 플레이북 & 코드 레시피**](./docs/playbooks/README.md)
-  [**AI Agent 엔지니어 기술 면접 100문 100답**](./docs/interview/README.md)
-  [**34개 오픈소스 아키텍처 카드**](./docs/repos/opencode.md)
-  [**Skill OFF vs ON 블라인드 벤치마크 리포트**](./docs/benchmark.md)

---

## 라이선스

[MIT](./LICENSE) © 2026 [Xnarin](https://github.com/Xnarin)
