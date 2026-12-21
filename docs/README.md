# How Agents Work — AI Agent Engineering 실전 교과서

> 실제 오픈소스 AI Agent 코드베이스(고정 커밋 SHA)와 GitHub Issue·PR 의사결정 과정을 해부해 정리한 엔지니어링 교과서입니다.

## 챕터별 목차

### Chapter 01. Context Engineering — *컨텍스트 폭증을 어떻게 해결하는가?*
- ✅ [01-01 도구 실행 결과가 누적되면서 토큰이 폭증한다](./chapters/01-context-engineering/01-tool-output-bloat.md)
- ✅ [01-02 장기 작업에서 대화 히스토리가 컨텍스트 한계에 도달한다](./chapters/01-context-engineering/02-long-horizon-history-compaction.md)
- ✅ [01-03 방대한 코드베이스나 DOM/문서 중 꼭 필요한 정보만 컨텍스트에 담아야 한다](./chapters/01-context-engineering/03-selective-context-injection.md)

### Chapter 02. Memory — *무엇을 기억하고 언제 잊어야 하는가?*
- ✅ [02-01 세션을 넘어 재사용할 기억을 어떻게 추출하고 충돌을 해결하는가](./chapters/02-memory/01-memory-extraction-and-conflict.md)
- ✅ [02-02 단기·작업·장기 메모리의 경계와 망각 기준을 어떻게 설계하는가](./chapters/02-memory/02-memory-scoping-and-forgetting.md)

### Chapter 03. Planning — *계획이 잘못되었을 때 어떻게 재계획하는가?*
- ✅ [03-01 초기 계획이 실행 중 전제가 틀렸을 때 어떻게 동적으로 재계획하는가](./chapters/03-planning/01-dynamic-replanning-on-failure.md)
- ✅ [03-02 복잡한 목표를 하위 작업으로 분해하고 진행 상태를 일관되게 추적한다](./chapters/03-planning/02-task-decomposition-and-progress.md)

### Chapter 04. Tool Calling — *수십 개의 도구 중 적절한 도구를 어떻게 선택하는가?*
- ✅ [04-01 도구와 MCP 서버가 수십 개로 늘어나면 선택 정확도와 토큰 효율이 무너진다](./chapters/04-tool-calling/01-tool-selection-at-scale.md)
- ✅ [04-02 LLM이 잘못된 인자나 깨진 JSON으로 도구를 호출할 때 어떻게 복구하는가](./chapters/04-tool-calling/02-schema-validation-and-malformed-calls.md)
- ✅ [04-03 LLM이 실수하지 않는 도구 인터페이스(ACI)와 출력 포맷을 어떻게 설계하는가](./chapters/04-tool-calling/03-agent-computer-interface-design.md)

### Chapter 05. Error Recovery — *도구 실행 실패를 어떻게 복구하는가?*
- ✅ [05-01 일시적 인프라 오류와 논리적 도구 실패를 구분해 복구 전략을 달리한다](./chapters/05-error-recovery/01-error-classification-and-retry.md)
- ✅ [05-02 코드 수정·실행 실패 시 오염된 상태를 되돌리고 대안 경로로 복구한다](./chapters/05-error-recovery/02-rollback-and-self-correction.md)

### Chapter 06. Loop Control — *무한 반복과 불필요한 행동을 어떻게 방지하는가?*
- ✅ [06-01 같은 도구 호출과 실패를 무한 반복하는 Doom Loop를 어떻게 탐지하고 탈출하는가](./chapters/06-loop-control/01-stuck-and-doom-loop-detection.md)
- ✅ [06-02 스텝·재귀·토큰·비용 한도를 조합해 안전하게 실행을 종료한다](./chapters/06-loop-control/02-termination-and-budget-guards.md)

### Chapter 07. State Management — *중단된 작업을 어떻게 재개하는가?*
- ✅ [07-01 프로세스 크래시나 장기 대기 후 중단된 지점에서 정확히 재개한다](./chapters/07-state-management/01-checkpointing-and-durable-resume.md)
- ✅ [07-02 특정 시점으로 되돌아가(Time Travel) 다른 경로를 탐색하거나 디버깅한다](./chapters/07-state-management/02-state-branching-and-replay.md)

### Chapter 08. Multi-Agent — *에이전트 간 정보를 어떻게 공유하는가?*
- ✅ [08-01 에이전트 간 제어권 이양(Handoff) 시 어떤 컨텍스트를 얼마나 넘길 것인가](./chapters/08-multi-agent/01-context-sharing-and-handoff.md)
- ✅ [08-02 오케스트레이터가 서브에이전트에게 작업을 위임하고 결과를 통합하는 패턴](./chapters/08-multi-agent/02-supervisor-worker-delegation.md)
- ✅ [08-03 서브에이전트의 컨텍스트 오염과 권한 확산을 어떻게 격리하는가](./chapters/08-multi-agent/03-subagent-isolation-and-boundaries.md)

### Chapter 09. Human in the Loop — *어떤 순간에 사람의 개입을 요청하는가?*
- ✅ [09-01 위험한 도구 실행을 분류하고 사람의 승인 게이트를 어떻게 설계하는가](./chapters/09-human-in-the-loop/01-risk-gating-and-approval-policy.md)
- ✅ [09-02 실행 도중 멈춰 사람 피드백을 받아 상태를 수정하고 자연스럽게 재개한다](./chapters/09-human-in-the-loop/02-interrupt-feedback-and-resume.md)

### Chapter 10. RAG — *검색 결과가 부정확하면 어떻게 대응하는가?*
- ✅ [10-01 초기 검색 결과가 부정확하거나 불충분할 때 어떻게 보정·재검색하는가](./chapters/10-rag/01-low-quality-retrieval-and-corrective-rag.md)
- ✅ [10-02 글로벌 맥락 파악과 환각 방지를 위한 그래프/하이브리드 검색 및 근거 검증](./chapters/10-rag/02-hybrid-graph-retrieval-and-citations.md)

### Chapter 11. Evaluation — *에이전트의 수행 과정을 어떻게 평가하는가?*
- ✅ [11-01 최종 답변뿐 아니라 에이전트의 도구 선택과 중간 수행 궤적(Trajectory)을 평가한다](./chapters/11-evaluation/01-trajectory-and-tool-use-evaluation.md)
- ✅ [11-02 비결정적 에이전트 출력을 자동 채점하고 프롬프트/모델 변경 시 회귀를 막는다](./chapters/11-evaluation/02-llm-as-a-judge-and-regression.md)

### Chapter 12. Observability — *실패 원인을 어떻게 추적하는가?*
- ✅ [12-01 중첩된 LLM·도구·서브에이전트 호출을 하나의 트레이스 트리로 추적한다](./chapters/12-observability/01-distributed-agent-tracing.md)
- ✅ [12-02 프로덕션 에이전트의 지연·에러·프롬프트 버전별 품질 저하를 진단한다](./chapters/12-observability/02-production-failure-triage.md)

### Chapter 13. Cost Optimization — *모델 선택과 캐싱을 어떻게 결정하는가?*
- ✅ [13-01 프롬프트 캐시 적중률을 극대화하고 캐시 무효화 함정을 피한다](./chapters/13-cost-optimization/01-prompt-caching-and-prefix-stability.md)
- ✅ [13-02 작업 단계별로 경량/고성능 모델을 라우팅하고 실시간 비용을 추적한다](./chapters/13-cost-optimization/02-model-routing-and-cost-accounting.md)

### Chapter 14. Concurrency — *병렬 도구 실행과 상태 충돌을 어떻게 처리하는가?*
- ✅ [14-01 여러 도구 호출을 병렬 실행하면서 동시성 제한과 메시지 순서를 보장한다](./chapters/14-concurrency/01-parallel-tool-execution-and-ordering.md)
- ✅ [14-02 병렬 에이전트·노드가 같은 상태나 파일을 수정할 때 충돌을 어떻게 처리하는가](./chapters/14-concurrency/02-shared-state-and-file-conflicts.md)

### Chapter 15. Reliability — *중복 실행과 부작용을 어떻게 방지하는가?*
- ✅ [15-01 재시도·재개 시 외부 API 중복 호출과 부작용(Side Effect)을 방지한다](./chapters/15-reliability/01-idempotency-and-side-effect-prevention.md)
- ✅ [15-02 에이전트의 임의 코드·명령 실행을 샌드박스와 가드레일로 안전하게 격리한다](./chapters/15-reliability/02-sandboxing-and-safety-guardrails.md)

### Chapter 16. MCP & Extensible Tool Ecosystem — *외부 도구 생태계와 확장 훅을 어떻게 표준화하고 안전하게 연결하는가?*
- ✅ [16-01 MCP 프로토콜의 동적 도구 발견, 세션 수명주기, Transport를 어떻게 설계하는가](./chapters/16-mcp-and-tool-ecosystem/01-mcp-protocol-and-session-lifecycle.md)
- ✅ [16-02 Skills·Hooks·Elicitation으로 도구 폭증을 막고 양방향 확장을 구현한다](./chapters/16-mcp-and-tool-ecosystem/02-skills-hooks-and-elicitation.md)

### Chapter 17. Agent Security & Guardrails — *프롬프트 인젝션과 도구 오남용을 어떻게 방어하는가?*
- ✅ [17-01 외부 문서·웹·도구 출력에 숨은 간접 프롬프트 인젝션과 권한 오남용을 방어한다](./chapters/17-security-and-guardrails/01-prompt-injection-and-tool-abuse-defense.md)
- ✅ [17-02 프로그래머블 입출력 가드레일을 병렬화해 지연과 오탐(False Positive)을 통제한다](./chapters/17-security-and-guardrails/02-programmable-guardrails-and-latency-tradeoffs.md)

### Chapter 18. Streaming UX & Production Gateway — *실시간 멀티스텝 스트리밍과 대규모 멀티 모델 트래픽을 어떻게 안정적으로 서빙하는가?*
- ✅ [18-01 멀티스텝 도구 호출·추론 토큰의 실시간 스트리밍 프로토콜과 중단/복구 UX](./chapters/18-streaming-and-production-gateway/01-multistep-tool-streaming-and-cancellation.md)
- ✅ [18-02 멀티 모델 게이트웨이의 장애 폴백, 쿨다운, 테넌트별 Rate Limit·예산 통제](./chapters/18-streaming-and-production-gateway/02-llm-gateway-fallback-and-budget-control.md)

### Chapter 19. Next-Gen Agent Memory — *자기편집 메모리와 시간축(Temporal) 지식 그래프는 장기 기억을 어떻게 혁신하는가?*
- ✅ [19-01 OS식 자기편집 메모리(Letta) vs 외부 추출 메모리(Mem0) vs Working Memory(Mastra)](./chapters/19-next-gen-agent-memory/01-self-editing-vs-external-memory-architecture.md)
- ✅ [19-02 시간에 따라 변하는 사실(Temporal Fact)을 추적하고 옛 사실을 무효화한다](./chapters/19-next-gen-agent-memory/02-temporal-knowledge-graph-and-fact-invalidation.md)

## 오픈소스별 아키텍처 카드 (34개)
- [adk-python](./repos/adk-python.md)
- [aider](./repos/aider.md)
- [autogen](./repos/autogen.md)
- [browser-use](./repos/browser-use.md)
- [claude-agent-sdk](./repos/claude-agent-sdk.md)
- [cline](./repos/cline.md)
- [codex](./repos/codex.md)
- [crewai](./repos/crewai.md)
- [deepagents](./repos/deepagents.md)
- [deepeval](./repos/deepeval.md)
- [dify](./repos/dify.md)
- [gemini-cli](./repos/gemini-cli.md)
- [gpt-researcher](./repos/gpt-researcher.md)
- [graphiti](./repos/graphiti.md)
- [graphrag](./repos/graphrag.md)
- [langfuse](./repos/langfuse.md)
- [langgraph](./repos/langgraph.md)
- [letta](./repos/letta.md)
- [lightrag](./repos/lightrag.md)
- [litellm](./repos/litellm.md)
- [mastra](./repos/mastra.md)
- [mcp-python-sdk](./repos/mcp-python-sdk.md)
- [mem0](./repos/mem0.md)
- [nemo-guardrails](./repos/nemo-guardrails.md)
- [open-deep-research](./repos/open-deep-research.md)
- [openai-agents-python](./repos/openai-agents-python.md)
- [opencode](./repos/opencode.md)
- [openhands](./repos/openhands.md)
- [openmanus](./repos/openmanus.md)
- [phoenix](./repos/phoenix.md)
- [pydantic-ai](./repos/pydantic-ai.md)
- [ragflow](./repos/ragflow.md)
- [swe-agent](./repos/swe-agent.md)
- [vercel-ai](./repos/vercel-ai.md)
