---
repo_id: "openai-agents-python"
title: "OpenAI Agents SDK"
github: "openai/openai-agents-python"
commit_sha: "94ccefd60d0ee215bee038a73184260cd43b6fdc"
chapters: ["06", "14", "12", "15", "08"]
---

# OpenAI Agents SDK 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [openai/openai-agents-python](https://github.com/openai/openai-agents-python)
- **분석 기준 커밋:** [`94ccefd60d0e`](https://github.com/openai/openai-agents-python/tree/94ccefd60d0ee215bee038a73184260cd43b6fdc)

## 핵심 아키텍처 요약
`Runner`(src/agents/run.py)가 진입점입니다. `run_internal/run_loop.py`의 `run_single_turn`이 한 턴씩 모델을 호출하고, 응답을 `ProcessedResponse`로 해석합니다. 해석 결과는 `NextStepFinalOutput`, `NextStepHandoff`, `NextStepRunAgain`, `NextStepInterruption` 중 하나의 다음 단계로 분기됩니다. 도구 실행은 `tool_execution.py`가 `gather_with_cancel`로 병렬 처리하고, 승인 대기 중인 실행은 `RunState`로 직렬화했다가 재개할 수 있습니다. 입력·출력 Guardrail과 Tool Guardrail은 tripwire 예외(`InputGuardrailTripwireTriggered` 등)로 실행을 중단시킵니다. 전체 루프는 `agent_span`, `task_span`, `turn_span`, `function_span`, `handoff_span`으로 이루어진 트레이스 트리 안에서 실행되며, `DEFAULT_MAX_TURNS = 10`이 기본 종료 한도입니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Runner / AgentRunner` | 공개 실행 진입점입니다. 트레이스 생성, 세션 연동, max_turns 제어, Guardrail 결과 집계를 담당합니다. | [run.py](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run.py) |
| `run_loop` | 내부 턴 오케스트레이션을 맡습니다. 도구 실행, 승인 처리, 턴별 span 생성, Guardrail 병렬 실행을 조율합니다. | [run_loop.py](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/run_loop.py) |
| `turn_resolution` | 모델 응답을 해석해 도구 호출, Handoff, 최종 출력으로 분기합니다. Handoff 시 히스토리 중첩(`nest_handoff_history`)과 입력 필터를 적용합니다. | [turn_resolution.py](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/turn_resolution.py) |
| `tool_execution` | 함수, 셸, 컴퓨터, apply_patch 도구를 실행합니다. 승인 흐름, Tool Guardrail, 오류를 모델용 출력으로 바꾸는 변환을 담당합니다. | [tool_execution.py](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/tool_execution.py) |
| `RunConfig / ToolExecutionConfig` | max_turns 기본값, 도구 동시성 한도, 도구 미존재 시 동작, 오류 포매터, 샌드박스 한도 등 실행 정책을 정의합니다. | [run_config.py](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py) |
| `RunState` | Human-in-the-loop 승인을 위해 실행 상태를 직렬화하고 재개합니다. | [run_state.py](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_state.py) |
| `TracingConfig` | task/turn span 자동 생성 여부와 트레이스 내보내기 키를 설정합니다. | [config.py](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/tracing/config.py) |

## 추출된 핵심 메커니즘

### [Ch.06] max_turns 한도와 MaxTurnsExceeded 핸들러로 루프 종료 보장
`RunConfig`가 `DEFAULT_MAX_TURNS = 10`을 기본 턴 한도로 제공합니다. 턴 수가 이 한도를 넘으면 `MaxTurnsExceeded` 예외로 루프가 종료됩니다. 다만 `RunErrorHandlers`와 `finalize_max_turns_handler_output`을 통해 예외 대신 애플리케이션이 정의한 최종 출력으로 마무리할 수도 있습니다.

**동작 흐름:**
- `Runner.run`이 `max_turns`를 결정합니다(지정하지 않으면 `DEFAULT_MAX_TURNS`).
- `run_single_turn`이 실행되며 결과가 `NextStepRunAgain`이면 턴 카운터가 증가합니다.
- 카운터가 한도를 넘으면 `MaxTurnsExceeded`가 발생합니다.
- `RunErrorHandlers`가 등록돼 있으면 `resolve_run_error_handler_result`가 결과를 해석하고, `finalize_max_turns_handler_output`이 최종 출력을 검증·확정합니다.

**핵심 파라미터/상수:** `DEFAULT_MAX_TURNS = 10`, `MaxTurnsExceeded`, `RunErrorHandlers`

**실제 구현 코드:**
- [run_config.py (L45-L45)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L45-L45) — `DEFAULT_MAX_TURNS`: 기본 턴 한도 상수 10을 정의합니다.
- [run.py (L145-L159)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run.py#L145-L159) — `finalize_max_turns_handler_output`: max_turns 초과 시 핸들러 출력을 확정하는 내부 헬퍼를 import합니다.
- [run_loop.py (L31-L50)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/run_loop.py#L31-L50) — `MaxTurnsExceeded`: 루프 내부에서 사용하는 종료·오류 예외를 import합니다.

- 📌 **개발자 직접 근거:** 수집된 PR/Issue·주석에 명시적 언급 없음
- 🧠 **AI 코드 추론:** 턴 단위 상한은 구현이 단순하면서도 모든 도구·Handoff 경로에 공통으로 적용됩니다. 그래서 일차 안전장치로 선택된 것으로 보입니다. / 예외와 핸들러를 분리한 구조는 라이브러리 기본 동작은 엄격하게 두고, 정책은 애플리케이션에 위임하려는 트레이드오프로 보입니다.

### [Ch.14] 턴 내 함수 도구 병렬 실행과 선택적 동시성 상한, 형제 실패 시 완료 결과 보존
한 턴에 나온 함수 도구 호출은 기본적으로 모두 동시에 시작되며, `gather_with_cancel`로 묶어 실행합니다. `ToolExecutionConfig.max_function_tool_concurrency`로 로컬 동시 실행 수를 제한할 수 있습니다. PR #5332 이후에는 형제 도구 하나가 실패해도 이미 완료된 call/output 쌍이 세션 히스토리와 `RunState`에 보존됩니다.

**동작 흐름:**
- 모델 응답의 함수 호출들이 `ToolRunFunction` 목록으로 수집됩니다.
- `max_function_tool_concurrency`가 `None`이면 전부 동시에 시작하고, 값이 있으면 그 수만큼만 동시에 실행합니다.
- `gather_with_cancel`로 실행하며, 실패가 발생하면 형제 작업을 취소하거나 드레인합니다.
- Tool output guardrail과 provider 변환을 통과한 출력은 accepted로 기록되고, 실패한 실행에서도 히스토리에 남습니다.
- 도구 예외나 미존재 도구는 `ToolNotFoundBehavior`와 `tool_error_formatter`를 거쳐 모델에 오류 메시지로 반환될 수 있습니다.

**핵심 파라미터/상수:** `ToolExecutionConfig.max_function_tool_concurrency (None = 무제한, 1 미만이면 ValueError)`, `ToolNotFoundBehavior = 'raise_error' | 'return_error_to_model'`, `ToolErrorFormatterArgs.kind = 'approval_rejected' | 'tool_not_found' | 'tool_exception'`

**실제 구현 코드:**
- [run_config.py (L142-L165)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L142-L165) — `ToolExecutionConfig`: 함수 도구 동시성 상한과 승인 전 input guardrail 옵션을 정의하고 검증합니다.
- [run_config.py (L78-L112)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L78-L112) — `ToolNotFoundBehavior / ToolErrorFormatterArgs`: 도구 미존재·예외·승인 거부를 모델용 메시지로 변환하는 정책 타입을 정의합니다.
- [tool_execution.py (L113-L119)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/tool_execution.py#L113-L119) — `gather_with_cancel`: 병렬 실행 유틸과 함수 도구 작업 진행 데드라인 헬퍼를 import합니다.

- 📌 **개발자 직접 근거:** run_config.py L147-150 docstring: 'Set to None to preserve the default behavior, which starts all function tool calls emitted in a turn. This does not change provider-side parallel_tool_calls behavior.' / PR #5332: 'The run still reports the failure, and rejected input or tool output is not published.' / run_config.py L105-108: 원본 예외에는 민감 데이터가 포함될 수 있으므로 애플리케이션이 승인한 정보만 반환하라고 명시합니다.
- 🧠 **AI 코드 추론:** 기본값을 무제한 병렬로 두어 지연을 최소화하고, 상한은 선택 사항으로 남겨 하위 호환성을 지킨 것으로 보입니다. / 오류를 예외가 아닌 모델 입력으로 되돌리는 경로를 두어, LLM이 잘못된 도구명이나 인자를 스스로 교정할 기회를 주려는 의도로 보입니다.

### [Ch.12] agent/task/turn/function/handoff span으로 구성된 내장 트레이스 트리
Runner는 `create_trace_for_run`으로 실행 단위 트레이스를 만들고, 그 아래에 `agent_span`, `task_span`, `turn_span`을 중첩합니다. 도구 실행은 `function_span`, Guardrail은 `guardrail_span`, Handoff는 `handoff_span`으로 기록됩니다. 민감 데이터 포함 여부는 환경변수로, task/turn span 생성 여부는 `TracingConfig`로 조절합니다.

**동작 흐름:**
- `TraceCtxManager`와 `create_trace_for_run`으로 실행 트레이스를 시작합니다.
- `include_task_and_turn_spans(config)`가 True이면 `task_span`과 `turn_span`을 생성합니다.
- 턴 안에서 모델 호출은 `response_span`, 도구 호출은 `function_span`, Handoff는 `handoff_span`으로 기록됩니다.
- 오류는 `SpanError`와 `_error_tracing`으로 span에 부착하고, 사용량은 `attach_usage_to_span`으로 연결합니다.
- 디버그 로그에서는 `_tools_for_logging`이 MCP의 authorization과 headers를 '[REDACTED]'로 가립니다.

**핵심 파라미터/상수:** `OPENAI_AGENTS_TRACE_INCLUDE_SENSITIVE_DATA (기본 'true')`, `TracingConfig.include_task_and_turn_spans (생략 시 True)`, `CodexToolOptions.span_data_max_chars = 8192`, `SPAN_TRIM_KEYS = ('arguments','command','output','result','error','text','changes','items')`

**실제 구현 코드:**
- [config.py (L6-L18)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/tracing/config.py#L6-L18) — `TracingConfig / include_task_and_turn_spans`: task/turn span의 자동 생성 여부를 결정합니다.
- [run_config.py (L53-L56)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L53-L56) — `_default_trace_include_sensitive_data`: 환경변수로 트레이스에 민감 데이터를 포함할지의 기본값을 정합니다.
- [run.py (L199-L211)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run.py#L199-L211) — `agent_span / task_span / turn_span / create_trace_for_run`: Runner가 사용하는 트레이스·span 생성기를 import합니다.
- [openai_responses.py (L190-L200)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/models/openai_responses.py#L190-L200) — `_tools_for_logging`: 디버그 로그에서 hosted MCP 자격증명을 마스킹합니다.
- [codex_tool.py (L63-L72)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/extensions/experimental/codex/codex_tool.py#L63-L72) — `SPAN_TRIM_KEYS`: span에 기록할 때 잘라낼 대용량 필드 키 목록입니다.

- 📌 **개발자 직접 근거:** openai_responses.py L191 docstring: 'Leave wire payloads intact when redacting hosted MCP credentials for debug logs.' / PR #5513: 'Processor failures report delivery loss while preserving agent results. Credentials stay out of lifecycle records and saved Session state.'
- 🧠 **AI 코드 추론:** turn span을 옵션으로 둔 것은 span 수가 늘어날 때의 오버헤드와 세밀한 진단 사이의 트레이드오프로 보입니다. / 트레이싱 실패가 에이전트 결과를 깨지 않도록 관측성 경로를 실행 경로와 격리한 설계로 보입니다.

### [Ch.15] 입력/출력/도구 Guardrail tripwire와 샌드박스 리소스 한도
에이전트 수준의 Input/Output Guardrail과 도구 수준의 Tool Input/Output Guardrail이 tripwire 예외로 실행을 중단합니다. Input guardrail이 발동하면 `cancel_tools_on_input_guardrail_rejection`으로 진행 중인 도구를 취소합니다. Output guardrail이 차단한 출력은 데이터 없는 placeholder로 교체됩니다. 셸·파일 작업은 `SandboxRunConfig`의 동시성·아카이브 한도 아래에서 실행됩니다.

**동작 흐름:**
- `run_input_guardrails_with_queue`가 모델 호출과 병렬로 input guardrail을 실행합니다.
- tripwire가 발동하면 `InputGuardrailTripwireTriggered`를 던지고 `cancel_tools_on_input_guardrail_rejection`으로 도구를 취소합니다.
- 최종 출력은 `run_output_guardrails`를 거치며, 차단되면 `OUTPUT_GUARDRAIL_BLOCKED_TOOL_OUTPUT` 또는 `_resolve_output_guardrail_blocked_message`로 교체됩니다.
- `pre_approval_tool_input_guardrails=True`이면 승인 인터럽트 전에 tool input guardrail을 먼저 실행하고, 승인 후 실행 직전에 다시 실행합니다.
- 샌드박스 추출 작업은 `SandboxArchiveLimits`로 크기와 멤버 수를 제한합니다.

**핵심 파라미터/상수:** `DEFAULT_MAX_ARCHIVE_INPUT_BYTES = 1024*1024*1024`, `DEFAULT_MAX_ARCHIVE_EXTRACTED_BYTES = 4*1024*1024*1024`, `DEFAULT_MAX_ARCHIVE_MEMBERS = 100_000`, `DEFAULT_MAX_MANIFEST_ENTRY_CONCURRENCY = 4`, `ToolExecutionConfig.pre_approval_tool_input_guardrails = False`

**실제 구현 코드:**
- [run_loop.py (L141-L151)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/run_loop.py#L141-L151) — `run_input_guardrails_with_queue / cancel_tools_on_input_guardrail_rejection`: Guardrail 병렬 실행과 거부 시 도구 취소 헬퍼를 import합니다.
- [run_config.py (L132-L139)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L132-L139) — `OutputGuardrailBlockedMessageFormatter`: 차단 메시지 포매터를 동기 함수로 강제하는 이유를 설명하는 주석입니다.
- [run_config.py (L191-L222)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L191-L222) — `SandboxArchiveLimits`: 아카이브 입력·추출 바이트와 멤버 수 한도를 검증합니다.
- [run_config.py (L261-L272)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L261-L272) — `SandboxRunConfig.cwd`: cwd가 격리 경계가 아님을 명시하는 docstring입니다.

- 📌 **개발자 직접 근거:** run_config.py L132-136: 'Awaiting application code at that boundary can leave the rejected output reachable through cancellation traceback locals or partially sanitized state.' / run_config.py L269-271: 'This setting changes relative-path resolution only. It does not confine the run to cwd...' / run_config.py L155-156: 'The same guardrails still run again immediately before tool execution after approval.'
- 🧠 **AI 코드 추론:** Input guardrail을 모델 호출과 병렬로 돌려 지연을 숨기는 대신, 발동하면 이미 시작된 작업을 취소해야 하는 복잡성을 감수한 설계로 보입니다. / 승인 전후로 guardrail을 두 번 실행하는 것은 승인 대기 중 상태가 바뀌는 TOCTOU 문제를 피하기 위한 것으로 추론됩니다.

### [Ch.08] Handoff 입력 필터와 히스토리 중첩으로 이양 컨텍스트 제어
Handoff는 도구 호출 형태로 표현됩니다. 이양 시 `HandoffInputFilter`와 `HandoffHistoryMapper`로 다음 에이전트가 받을 입력을 가공합니다. `nest_handoff_history`는 이전 대화를 중첩·요약된 형태로 감싸 전달하며, 이양 과정은 `handoff_span`으로 추적됩니다.

**동작 흐름:**
- 모델이 Handoff 도구를 호출하면 `ToolRunHandoff`가 생성됩니다.
- `turn_resolution`이 `HandoffInputData`를 구성합니다.
- `RunConfig`의 `HandoffInputFilter` 또는 `nest_handoff_history`와 `_nest_handoff_history_with_provenance`를 적용합니다.
- 결과는 `NextStepHandoff`가 되어 다음 턴의 활성 에이전트가 교체되고, `AgentUpdatedStreamEvent`가 발행됩니다.

**핵심 파라미터/상수:** `HandoffInputFilter`, `HandoffHistoryMapper`, `nest_handoff_history`

**실제 구현 코드:**
- [turn_resolution.py (L85-L89)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/turn_resolution.py#L85-L89) — `nest_handoff_history / _nest_handoff_history_with_provenance`: Handoff 입력 필터와 히스토리 중첩 유틸을 import합니다.
- [run_config.py (L19-L19)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L19-L19) — `HandoffHistoryMapper / HandoffInputFilter`: RunConfig 수준에서 Handoff 입력 정책을 주입하는 지점입니다.
- [turn_resolution.py (L140-L140)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/turn_resolution.py#L140-L140) — `handoff_span`: Handoff를 트레이스 span으로 기록합니다.

- 📌 **개발자 직접 근거:** PR #5954: 'A handoff can select the input the next agent receives while the session keeps the original history.' / PR #5954: 'A restored session still needs current approval before it can use a tool.'
- 🧠 **AI 코드 추론:** 모델이 보는 입력과 영속 히스토리를 분리해, 컨텍스트 축소와 감사 가능성을 동시에 확보하려는 설계로 보입니다. / 승인을 데이터로만 이월하고 권한은 재검증하게 한 것은 권한 확산(08-03)을 막기 위한 의도로 추론됩니다.
