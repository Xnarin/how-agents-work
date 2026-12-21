# How Agents Work — AI Agent Engineering Textbook (English Edition)

> Built from **34 real open-source AI Agent repositories** (pinned commit SHAs) and their GitHub Issue/PR engineering decisions across **19 chapters and 41 production problems**.

## Table of Contents

### Chapter 01. Context Engineering
- ✅ [01-01 Accumulating Tool Results Cause Token Explosion](./chapters/01-context-engineering/01-tool-output-bloat.md)
- ✅ [01-02 Conversation History Hits the Context Limit in Long-Running Tasks](./chapters/01-context-engineering/02-long-horizon-history-compaction.md)
- ✅ [01-03 Put Only the Information You Actually Need into Context, Out of a Huge Codebase, DOM, or Document Corpus](./chapters/01-context-engineering/03-selective-context-injection.md)

### Chapter 02. Memory
- ✅ [02-01 How to Extract Reusable Memories Across Sessions and Resolve Conflicts](./chapters/02-memory/01-memory-extraction-and-conflict.md)
- ✅ [02-02 How Do You Design the Boundaries Between Short-Term, Working, and Long-Term Memory, and the Criteria for Forgetting?](./chapters/02-memory/02-memory-scoping-and-forgetting.md)

### Chapter 03. Planning
- ✅ [03-01 How Do You Dynamically Replan When the Initial Plan's Assumptions Break Mid-Execution?](./chapters/03-planning/01-dynamic-replanning-on-failure.md)
- ✅ [03-02 Decompose complex goals into subtasks and track progress consistently](./chapters/03-planning/02-task-decomposition-and-progress.md)

### Chapter 04. Tool Calling
- ✅ [04-01 When Tools and MCP Servers Grow into the Dozens, Selection Accuracy and Token Efficiency Collapse](./chapters/04-tool-calling/01-tool-selection-at-scale.md)
- ✅ [04-02 How Do Agents Recover When an LLM Calls a Tool with Bad Arguments or Malformed JSON?](./chapters/04-tool-calling/02-schema-validation-and-malformed-calls.md)
- ✅ [04-03 How to Design Tool Interfaces (ACI) and Output Formats So the LLM Doesn't Make Mistakes](./chapters/04-tool-calling/03-agent-computer-interface-design.md)

### Chapter 05. Error Recovery
- ✅ [05-01 Distinguish Transient Infrastructure Errors from Logical Tool Failures and Recover from Each Differently](./chapters/05-error-recovery/01-error-classification-and-retry.md)
- ✅ [05-02 When a Code Edit or Execution Fails, Undo the Corrupted State and Recover Through an Alternative Path](./chapters/05-error-recovery/02-rollback-and-self-correction.md)

### Chapter 06. Loop Control
- ✅ [06-01 How to Detect and Escape a Doom Loop of Repeated Identical Tool Calls and Failures](./chapters/06-loop-control/01-stuck-and-doom-loop-detection.md)
- ✅ [06-02 Combining Step, Recursion, Token, and Cost Limits to Terminate Execution Safely](./chapters/06-loop-control/02-termination-and-budget-guards.md)

### Chapter 07. State Management
- ✅ [07-01 Resume Exactly Where You Left Off After a Process Crash or a Long Wait](./chapters/07-state-management/01-checkpointing-and-durable-resume.md)
- ✅ [07-02 Travel Back to a Specific Point in Time (Time Travel) to Explore Alternative Paths or Debug](./chapters/07-state-management/02-state-branching-and-replay.md)

### Chapter 08. Multi-Agent
- ✅ [08-01 What Context to Pass, and How Much, When Control Is Handed Off Between Agents](./chapters/08-multi-agent/01-context-sharing-and-handoff.md)
- ✅ [08-02 How an Orchestrator Delegates Work to Subagents and Aggregates the Results](./chapters/08-multi-agent/02-supervisor-worker-delegation.md)
- ✅ [08-03 How Do You Isolate Subagent Context Pollution and Permission Spread?](./chapters/08-multi-agent/03-subagent-isolation-and-boundaries.md)

### Chapter 09. Human in the Loop
- ✅ [09-01 How to Classify Dangerous Tool Executions and Design Human Approval Gates](./chapters/09-human-in-the-loop/01-risk-gating-and-approval-policy.md)
- ✅ [09-02 Pause Mid-Execution for Human Feedback, Amend State, and Resume Cleanly](./chapters/09-human-in-the-loop/02-interrupt-feedback-and-resume.md)

### Chapter 10. RAG
- ✅ [10-01 How to Correct and Re-Retrieve When Initial Retrieval Results Are Inaccurate or Insufficient](./chapters/10-rag/01-low-quality-retrieval-and-corrective-rag.md)
- ✅ [10-02 Graph/Hybrid Retrieval and Evidence Verification for Global Context and Hallucination Prevention](./chapters/10-rag/02-hybrid-graph-retrieval-and-citations.md)

### Chapter 11. Evaluation
- ✅ [11-01 Evaluate an Agent's Tool Selection and Intermediate Trajectory, Not Just the Final Answer](./chapters/11-evaluation/01-trajectory-and-tool-use-evaluation.md)
- ✅ [11-02 Automatically Scoring Non-Deterministic Agent Output and Preventing Regressions on Prompt/Model Changes](./chapters/11-evaluation/02-llm-as-a-judge-and-regression.md)

### Chapter 12. Observability
- ✅ [12-01 Tracing Nested LLM, Tool, and Sub-Agent Calls as a Single Trace Tree](./chapters/12-observability/01-distributed-agent-tracing.md)
- ✅ [12-02 Diagnosing Latency, Errors, and Per-Prompt-Version Quality Regressions in Production Agents](./chapters/12-observability/02-production-failure-triage.md)

### Chapter 13. Cost Optimization
- ✅ [13-01 Maximize Prompt Cache Hit Rate and Avoid Cache Invalidation Traps](./chapters/13-cost-optimization/01-prompt-caching-and-prefix-stability.md)
- ✅ [13-02 Route Lightweight and High-Performance Models by Task Stage and Track Costs in Real Time](./chapters/13-cost-optimization/02-model-routing-and-cost-accounting.md)

### Chapter 14. Concurrency
- ✅ [14-01 Running Multiple Tool Calls in Parallel While Guaranteeing Concurrency Limits and Message Ordering](./chapters/14-concurrency/01-parallel-tool-execution-and-ordering.md)
- ✅ [14-02 How Do Parallel Agents and Nodes Handle Conflicts When They Modify the Same State or Files?](./chapters/14-concurrency/02-shared-state-and-file-conflicts.md)

### Chapter 15. Reliability
- ✅ [15-01 Preventing Duplicate External API Calls and Side Effects on Retry and Resume](./chapters/15-reliability/01-idempotency-and-side-effect-prevention.md)
- ✅ [15-02 Isolating Arbitrary Code and Command Execution by Agents with Sandboxes and Guardrails](./chapters/15-reliability/02-sandboxing-and-safety-guardrails.md)

### Chapter 16. MCP & Extensible Tool Ecosystem
- ✅ [16-01 How to Design Dynamic Tool Discovery, Session Lifecycle, and Transport for the MCP Protocol](./chapters/16-mcp-and-tool-ecosystem/01-mcp-protocol-and-session-lifecycle.md)
- ✅ [16-02 Containing Tool Explosion and Enabling Bidirectional Extension with Skills, Hooks, and Elicitation](./chapters/16-mcp-and-tool-ecosystem/02-skills-hooks-and-elicitation.md)

### Chapter 17. Agent Security & Guardrails
- ✅ [17-01 Defending Against Indirect Prompt Injection and Permission Abuse Hidden in External Documents, Web Pages, and Tool Output](./chapters/17-security-and-guardrails/01-prompt-injection-and-tool-abuse-defense.md)
- ✅ [17-02 Parallelizing Programmable Input/Output Guardrails to Control Latency and False Positives](./chapters/17-security-and-guardrails/02-programmable-guardrails-and-latency-tradeoffs.md)

### Chapter 18. Streaming UX & Production Gateway
- ✅ [18-01 Real-Time Streaming Protocols and Abort/Resume UX for Multi-Step Tool Calls and Reasoning Tokens](./chapters/18-streaming-and-production-gateway/01-multistep-tool-streaming-and-cancellation.md)
- ✅ [18-02 Failover, Cooldown, and Per-Tenant Rate Limits and Budget Control in a Multi-Model Gateway](./chapters/18-streaming-and-production-gateway/02-llm-gateway-fallback-and-budget-control.md)

### Chapter 19. Next-Gen Agent Memory
- ✅ [19-01 OS-Style Self-Editing Memory (Letta) vs. External Extraction Memory (Mem0) vs. Working Memory (Mastra)](./chapters/19-next-gen-agent-memory/01-self-editing-vs-external-memory-architecture.md)
- ✅ [19-02 Tracking Temporal Facts and Invalidating Outdated Ones](./chapters/19-next-gen-agent-memory/02-temporal-knowledge-graph-and-fact-invalidation.md)
