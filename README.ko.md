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
    <img src="https://img.shields.io/badge/코드_퍼머링크-2%2C621_%2F_2%2C621_(100%25)-10B981?style=for-the-badge&logo=checkmarx&logoColor=white" alt="2,621 검증 완료" />
  </a>
  <a href="./docs/benchmark.md">
    <img src="https://img.shields.io/badge/Skill_블라인드_평가-11_%2F_12_(91.7%25)-F59E0B?style=for-the-badge&logo=target&logoColor=white" alt="Skill Eval 91.7%" />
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
> **"AI가 대충 요약한 글"을 피하기 위한 2가지 원칙:**
> 1. **코드 퍼머링크 2,621 / 2,621 (100%) 자동 검증:** 모든 링크를 Commit SHA로 고정하고 로컬 클론 원본과 파일 경로·라인 범위를 [`harness/04_verify.mjs`](./harness/04_verify.mjs)로 전수 대조했습니다.
> 2. **근거와 추론 엄격 분리:** 모든 문서에서 `📌 개발자 직접 근거`(실제 PR·Issue·코드 주석)와 `🧠 AI 코드 추론`을 구분해 기록했습니다.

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
| [`how-agents-work`](./skills/how-agents-work/SKILL.md) | 19개 플레이북 기반 AI Agent 아키텍처 설계 어드바이저 | 평소 ~100토큰 · **발동 시 ~5K 토큰** (200K의 2.5%) |
| [`agent-interview-drill`](./skills/agent-interview-drill/SKILL.md) | 100문 100답 기반 AI Agent 기술 면접 모의 인터뷰 코치 | 선택 트랙 1개만 로드 |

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

## 스킬 적용 전 vs 후 — Blind A/B 벤치마크 결과

12개 프로덕션 AI Agent 설계 시나리오에 대해 `claude-sonnet-5-5`의 **Skill OFF vs ON** 응답을 생성하고, 위치 편향을 제거한 **Blind Judge(`claude-opus-5-5`)**로 채점한 결과입니다 ([상세 리포트](./docs/benchmark.md) · [원본 JSON](./evals/results.json)):

| 평가 지표 | Baseline (Skill OFF) | **Skill ON** | 개선폭 |
|---|---:|---:|---:|
| **블라인드 심사 승률** | 1 / 12 (8.3%) | **11 / 12 (91.7%)** | **+83.3%p** |
| **총점 평균 (40점 만점)** | 31.63 | **34.13** | **+2.50점 (+7.9%)** |
| **오픈소스 근거성 (10점)** | 5.71 | **8.92** | **+3.21점 (+56.2%)** |
| **실행 가능성 (10점)** | 8.17 | **8.54** | **+0.38점** |
| **검증된 Commit 퍼머링크 인용** | 0개 | **80개** | **+80개** |
| **실제 PR / Issue 근거 인용** | 1회 | **72회** | **+71회** |

---

## 주요 오픈소스 해부 하이라이트

- **Cline ([`PR #10651`](https://github.com/cline/cline/pull/10651), `CLINE-2503`):** `messages.json`은 불변 원본으로 유지하고 압축 컨텍스트만 Sidecar에 분리 저장. 오버플로우 복구(`overflowRecovery=true`) 시에는 **LLM 요약을 금지하고 결정론적 복구만 강제**합니다.
- **OpenCode:** 컨텍스트 한계 `60,000` 토큰 전(`PRECOMPUTE_LEAD`)부터 백그라운드 사전 압축을 시작하고, 실패 시 `[0.85, 0.7, 0.5, 0.35]` 단계적 축소로 재시도합니다.
- **Deep Agents:** 대용량 도구 결과 즉시 파일 오프로드 + 전체 요약 전에 오래된 도구 인자만 먼저 자르는 2단계 압축(`TruncateArgsSettings`) + 서브에이전트 `fork` 시 시스템 프롬프트를 건드리지 않아 **Prompt Cache 프리픽스 유지**.
- **CrewAI ([`PR #4420`](https://github.com/crewAIInc/crewAI/pull/4420), [`PR #8142`](https://github.com/crewAIInc/crewAI/pull/8142)):** 4종 메모리를 통합 `Memory` + `ConsolidationFlow`(`threshold=0.85`)로 교체하고, 쓰기 경로에 **at-least-once**를 택해 중복 병합을 consolidation에 위임.
- **Zep Graphiti vs Letta vs Mem0:** Bi-temporal 시간축 사실 무효화(`valid_at`/`invalid_at`) vs OS식 자기편집 메모리 vs 외부 추출 메모리 대결.

---

## 전체 목차 바로가기

- 📖 [**한국어판 19개 챕터 전체 목차 (41개 문제)**](./docs/README.md)
- 🌍 [**English Edition TOC (41 Problems)**](./docs/en/README.md)
- ⚡ [**19개 챕터 실전 플레이북 & 코드 레시피**](./docs/playbooks/README.md)
- 🎯 [**AI Agent 엔지니어 기술 면접 100문 100답**](./docs/interview/README.md)
- 🏗️ [**34개 오픈소스 아키텍처 카드**](./docs/repos/opencode.md)
- 📊 [**Skill OFF vs ON 블라인드 벤치마크 리포트**](./docs/benchmark.md)

---

## 라이선스

[MIT](./LICENSE) © 2026 [Xnarin](https://github.com/Xnarin)
