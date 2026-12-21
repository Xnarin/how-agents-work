# How Agents Work — 34개 실제 오픈소스 코드로 해부하는 AI Agent Engineering 교과서

> [English (README.md)](./README.md) | **한국어** | [웹 교과서 바로 열기 (GitHub Pages)](https://xnarin.github.io/how-agents-work/)

**34개 실제 프로덕션 AI Agent 오픈소스 코드베이스(고정 Commit SHA)**와 **GitHub Merged PR · Issue 의사결정 과정**을 해부해 만든 한/영 웹 교과서, 19개 실전 플레이북, 기술 면접 100문 100답, 그리고 **Blind A/B 벤치마크로 검증된 Agent Skill** 프로젝트입니다.

| 지표 | 검증 결과 |
|---|---|
| 분석 오픈소스 레포 | **34개** (코딩·범용·프레임워크·메모리·RAG·MCP·보안·게이트웨이·관측/평가) |
| 교과서 구성 | **19개 챕터 · 41개 실전 문제** (한국어판 + 영문판 풀세트, 총 35,500+줄) |
| 코드 퍼머링크 무결성 | **2,621 / 2,621 통과 (100.0%, 환각 0건)** — 로컬 클론 파일·라인 범위 전수 검증 |
| 설계 의도 기록 원칙 | `📌 개발자 직접 근거`(PR·Issue·주석)와 `🧠 AI 코드 추론` 엄격 분리 |
| Agent Skill Blind A/B 벤치마크 | **승률 11 / 12 (91.7%)** · 검증 퍼머링크 **0 → 80개** · PR 근거 인용 **1 → 72회** |

---

## 빠른 시작

### 1. 웹 교과서 열기 (`Ctrl+K` 전문 검색 + Mermaid 렌더링)
- **온라인 웹 교과서:** https://xnarin.github.io/how-agents-work/
- **로컬 실행:**
```powershell
git clone https://github.com/Xnarin/how-agents-work.git
cd how-agents-work
npm install
npm run docs:dev
```

### 2. Agent Skill 원클릭 설치 (Claude Code · Codex · Cursor · Antigravity)
```bash
npx skills add Xnarin/how-agents-work
```
- [`skills/how-agents-work/SKILL.md`](./skills/how-agents-work/SKILL.md): 질문에 맞는 1~2개 챕터 플레이북만 선택적으로 로드(~5K 토큰)하는 Progressive Disclosure 아키텍처 어드바이저
- [`skills/agent-interview-drill/SKILL.md`](./skills/agent-interview-drill/SKILL.md): 100문 100답과 실제 오픈소스 근거 기반 AI Agent 기술 면접 모의 인터뷰 코치

---

## 주요 목차 바로가기
- [`docs/README.md`](./docs/README.md) — 한국어판 19개 챕터 전체 목차
- [`docs/en/README.md`](./docs/en/README.md) — English Edition 19 Chapters Table of Contents
- [`docs/playbooks/README.md`](./docs/playbooks/README.md) — 19개 챕터 1장 요약 실전 플레이북 & 코드 레시피
- [`docs/interview/README.md`](./docs/interview/README.md) — AI Agent 엔지니어 기술 면접 100문 100답
- [`docs/benchmark.md`](./docs/benchmark.md) — Skill OFF vs Skill ON Blind A/B 벤치마크 상세 리포트
- [`harness/`](./harness/) — 레포 수집, 2-Pass 분석, 퍼머링크 자동 검증, 번역, 벤치마크 전체 자동화 파이프라인

---

## 라이선스

[MIT](./LICENSE) © 2026 Xnarin
