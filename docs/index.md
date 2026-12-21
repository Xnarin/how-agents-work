---
layout: home

hero:
  name: "How Agents Work"
  text: "실제 오픈소스 코드로 읽는 AI Agent 아키텍처"
  tagline: "OpenCode, Cline, Deep Agents, LangGraph, Letta, Graphiti 등 34개 오픈소스의 소스코드와 Merged PR을 19개 챕터로 해부했습니다."
  actions:
    - theme: brand
      text: Ch.01부터 읽기
      link: /chapters/01-context-engineering/01-tool-output-bloat
    - theme: alt
      text: 실전 플레이북 (19)
      link: /playbooks/README
    - theme: alt
      text: 기술 면접 100선
      link: /interview/README
    - theme: alt
      text: English
      link: /en/

features:
  - title: "커밋 고정 퍼머링크 2,621개 전수 검증"
    details: "모든 코드 인용은 특정 Commit SHA에 고정되어 있으며, 로컬 클론 파일과 라인 범위 일치 여부를 자동 검증했습니다."
  - title: "PR 직접 근거와 코드 추론 분리"
    details: "개발자가 GitHub Issue·PR·주석에서 직접 밝힌 의도([개발자 직접 근거])와 코드 구조 기반 추론([AI 코드 추론])을 모든 문서에서 분리해 기록했습니다."
  - title: "19개 1장 요약 플레이북 & Agent Skill"
    details: "If-Then 의사결정 트리, 핵심 상수, 최소 실행 코드 패턴을 압축해 표준 Agent Skill(Blind A/B 승률 91.7%)로 패키징했습니다."
  - title: "프로덕션 중심 기술 면접 100문 100답"
    details: "개념 암기가 아닌 실제 장애 시나리오, 오픈소스별 트레이드오프 근거, 단골 꼬리 질문과 감점 포인트까지 정리했습니다."
---

---

## 먼저 읽어볼 만한 대표 챕터

| 챕터 | 다루는 핵심 문제 | 비교 오픈소스 |
|---|---|---|
| [Ch.01 Context Engineering](/chapters/01-context-engineering/01-tool-output-bloat) | 도구 결과 폭증, 장기 대화 압축, 오버플로우 복구 | Deep Agents · Cline · OpenCode · Letta |
| [Ch.06 Loop Control](/chapters/06-loop-control/01-stuck-and-doom-loop-detection) | Doom Loop / 진동 탐지와 안전한 루프 탈출 | OpenHands · OpenCode · AutoGen · Cline |
| [Ch.08 Multi-Agent](/chapters/08-multi-agent/03-subagent-isolation-and-boundaries) | 서브에이전트 컨텍스트 격리와 Prompt Cache 유지 | Deep Agents · ADK · OpenAI Agents SDK · AutoGen |
| [Ch.16 MCP & Ecosystem](/chapters/16-mcp-and-tool-ecosystem/01-mcp-protocol-and-session-lifecycle) | 동적 도구 발견, Skills 지연 로딩, Hooks & Elicitation | MCP SDK · Claude Agent SDK · Gemini CLI · Vercel AI |
| [Ch.17 Security & Guardrails](/chapters/17-security-and-guardrails/01-prompt-injection-and-tool-abuse-defense) | 간접 프롬프트 인젝션 방어와 병렬 가드레일 | NeMo Guardrails · Gemini CLI · Claude SDK · LiteLLM |
| [Ch.19 Next-Gen Memory](/chapters/19-next-gen-agent-memory/02-temporal-knowledge-graph-and-fact-invalidation) | OS식 자기편집 메모리 vs 시간축 지식 그래프 무효화 | Letta · Graphiti · Mem0 · Mastra |

## Agent Skill로 바로 쓰기

```bash
npx skills add Xnarin/how-agents-work
```

전체 19개 챕터 목차는 [전체 목차](/README)에서, 스킬 정량 평가 결과는 [Blind A/B 벤치마크](/benchmark)에서 확인할 수 있습니다.
