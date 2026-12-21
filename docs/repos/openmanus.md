---
repo_id: "openmanus"
title: "OpenManus"
github: "FoundationAgents/OpenManus"
commit_sha: "3309bf4e416fb1c74b008f3e86494439a31bad53"
chapters: ["03", "06", "04", "05"]
---

# OpenManus 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [FoundationAgents/OpenManus](https://github.com/FoundationAgents/OpenManus)
- **분석 기준 커밋:** [`3309bf4e416f`](https://github.com/FoundationAgents/OpenManus/tree/3309bf4e416fb1c74b008f3e86494439a31bad53)

## 핵심 아키텍처 요약
OpenManus는 `BaseAgent.run`의 스텝 루프 위에 `ReActAgent` → `ToolCallAgent`(think/act) → `MCPAgent`/`BrowserAgent` 순서의 상속 계층을 쌓은 범용 에이전트 프레임워크입니다. `ToolCallAgent.think`는 `LLM.ask_tool`로 도구 호출을 받습니다. `act`는 여러 tool_call을 순차 실행하고, 그 결과를 tool 메시지 형태로 메모리에 누적합니다. 상위 계층인 `PlanningFlow`는 별도의 LLM과 `PlanningTool`로 계획(steps/step_statuses)을 만듭니다. 이후 완료되지 않은 첫 스텝을 찾아 `[agent_name]` 표기에 맞는 실행 에이전트에게 위임합니다. 루프는 `max_steps`, 중복 응답 기반 `is_stuck`, `Terminate` 특수 도구, 토큰 한도 초과 감지라는 네 가지 장치로 제어합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `BaseAgent` | 상태 전이(state_context), 메모리 관리, max_steps 기반 스텝 루프, 중복 응답 stuck 감지를 제공하는 추상 기반 클래스 | [base.py](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/base.py) |
| `ToolCallAgent` | LLM 도구 호출(think)과 다중 도구 실행(act/execute_tool), 특수 도구 종료, 도구 리소스 cleanup을 담당하는 ReAct 구현체 | [toolcall.py](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/toolcall.py) |
| `PlanningFlow` | 초기 계획을 생성하고 스텝별로 적절한 실행 에이전트를 선택해 순차 실행하는 플로우 오케스트레이터 | [planning.py](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/flow/planning.py) |
| `PlanningTool` | 계획 생성/수정/조회/스텝 상태 표시(create, update, mark_step 등)를 제공하는 인메모리 계획 저장소 겸 도구 | [planning.py](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/planning.py) |
| `MCPAgent` | MCP 서버(stdio/sse)에 연결하고, 도구 스키마 변경을 주기적으로 감지해 에이전트에게 알리는 에이전트 | [mcp.py](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py) |
| `WebSearch` | 여러 검색 엔진을 순서대로 시도하고, 전체 실패 시 대기 후 재시도하는 웹 검색 도구 | [web_search.py](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/web_search.py) |
| `LLM` | 설정별 싱글톤 LLM 클라이언트로, 토큰 카운팅과 누적 입력 토큰 한도 검사를 수행 | [llm.py](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/llm.py) |

## 추출된 핵심 메커니즘

### [Ch.03] PlanningTool 상태 배열 기반 계획 분해·추적과 기본 계획 폴백
`PlanningFlow`는 전용 LLM에 `PlanningTool` 스키마를 주어 계획을 생성합니다. 각 스텝은 `step_statuses` 배열(not_started/in_progress/completed/blocked)로 추적합니다. 매 루프마다 완료되지 않은 첫 스텝을 찾아 실행 에이전트에 위임하므로, 계획 상태가 곧 실행 커서 역할을 합니다. LLM이 계획 도구를 호출하지 않거나 인자가 깨진 경우에는 3단계 기본 계획으로 폴백합니다.

**동작 흐름:**
- `execute` → `_create_initial_plan`: 다중 에이전트면 에이전트 설명을 시스템 프롬프트에 넣고 `[agent_name]` 표기를 요청함
- `llm.ask_tool(tools=[planning_tool.to_param()], tool_choice=ToolChoice.AUTO)` → `planning` 호출 인자를 `json.loads`로 파싱하고 `plan_id`를 `active_plan_id`로 강제 덮어씀
- 파싱 실패 또는 tool_call 없음 → 기본 계획 생성: `['Analyze request','Execute task','Verify results']`
- `while True` 루프 → `_get_current_step_info`로 활성 스텝 탐색 → `get_executor(step_type)` → `_execute_step`
- 활성 스텝이 없으면 `_finalize_plan`, 실행 에이전트가 `AgentState.FINISHED`이면 중단
- 계획 수정은 `PlanningTool._update_plan`에서 처리하며, 변경되지 않은 스텝의 상태와 메모를 보존함

**핵심 파라미터/상수:** `PlanStepStatus = NOT_STARTED / IN_PROGRESS / COMPLETED / BLOCKED`, `get_active_statuses() = [not_started, in_progress]`, `status marks: [✓] [→] [!] [ ]`, `active_plan_id = plan_{int(time.time())}`, `기본 계획 title은 request[:50]으로 자름`

**실제 구현 코드:**
- [planning.py (L16-L42)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/flow/planning.py#L16-L42) — `PlanStepStatus`: 스텝 상태 enum, 활성 상태 목록, 상태 표시 마크 정의
- [planning.py (L77-L134)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/flow/planning.py#L77-L134) — `PlanningFlow.get_executor / execute`: 스텝 타입 기반 실행 에이전트 선택과 계획 실행 메인 루프
- [planning.py (L136-L211)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/flow/planning.py#L136-L211) — `PlanningFlow._create_initial_plan`: LLM 계획 생성, 인자 JSON 파싱 실패 처리, 기본 계획 폴백
- [planning.py (L213-L229)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/flow/planning.py#L213-L229) — `PlanningFlow._get_current_step_info`: 완료되지 않은 첫 스텝 탐색 (plan_data의 steps/step_statuses 직접 접근)
- [planning.py (L120-L186)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/planning.py#L120-L186) — `PlanningTool._create_plan / _update_plan`: step_statuses/step_notes 초기화, 계획 수정 시 기존 상태 보존

- 📌 **개발자 직접 근거:** app/flow/planning.py `_get_current_step_info` docstring: 'Parse the current plan to identify the first non-completed step's index and info.' / app/flow/planning.py `get_executor` docstring: 'Can be extended to select agents based on step type/requirements.' / app/tool/planning.py `_update_plan` 주석: 'Preserve existing step statuses for unchanged steps' / app/flow/planning.py 계획 프롬프트: 'Focus on key milestones rather than detailed sub-steps.'
- 🧠 **AI 코드 추론:** 계획을 LLM 컨텍스트가 아닌 도구 내부 저장소에 두어 진행 상태의 단일 진실 공급원으로 삼으려는 설계로 보입니다. / `plan_id`를 LLM 인자 대신 플로우 값으로 강제 덮어쓰는 것은 LLM이 임의 ID를 만들어 추적이 끊기는 문제를 막기 위한 방어로 추정됩니다. / 재계획은 `update` 명령에 위임하고, 상태 보존 로직으로 부분 수정 시 진행 정보가 손실되지 않게 한 구조입니다. 다만 재계획 시점을 판단하는 정책은 LLM/에이전트 쪽에 맡겨져 있습니다.

### [Ch.06] 중복 assistant 응답 카운팅 기반 stuck 감지와 전략 전환 프롬프트 주입
`BaseAgent.run`은 매 스텝 후 `is_stuck`을 호출합니다. 마지막 메시지와 내용이 같은 assistant 메시지가 `duplicate_threshold`(2)개 이상이면 stuck으로 판단합니다. stuck이면 루프를 끊지 않고 `next_step_prompt` 앞에 '새 전략을 고려하라'는 문구를 덧붙여 행동 전환을 유도합니다. 최종 종료는 `max_steps`, `Terminate` 특수 도구, 토큰 한도 초과(`TokenLimitExceeded`)라는 세 겹의 장치가 보장합니다.

**동작 흐름:**
- `run` → `state_context(RUNNING)` 진입 → `current_step < max_steps and state != FINISHED` 동안 `step()` 반복
- 각 스텝 후 `is_stuck()`: 메시지 2개 미만이거나 마지막 content가 비어 있으면 False → 아니면 동일 content의 assistant 메시지 수를 셈
- `duplicate_count >= duplicate_threshold` → `handle_stuck_state()`가 stuck_prompt를 `next_step_prompt` 앞에 덧붙임
- `max_steps` 도달 시 `current_step=0`, `state=IDLE`로 리셋하고 'Terminated: Reached max steps' 기록
- `ToolCallAgent.think`에서 RetryError의 `__cause__`가 `TokenLimitExceeded`이면 메모리에 사유를 남기고 `state=FINISHED`
- `_handle_special_tool`: `special_tool_names`(Terminate)가 실행되면 `state=FINISHED`

**핵심 파라미터/상수:** `BaseAgent.max_steps = 10 (기본)`, `ToolCallAgent.max_steps = 30`, `MCPAgent.max_steps = 20`, `duplicate_threshold = 2`, `LLM.max_input_tokens (설정 시 누적 입력 토큰 한도)`

**실제 구현 코드:**
- [base.py (L39-L43)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/base.py#L39-L43) — `BaseAgent.max_steps / duplicate_threshold`: 실행 한도와 중복 임계값 정의
- [base.py (L116-L154)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/base.py#L116-L154) — `BaseAgent.run`: 스텝 루프, stuck 검사 호출, max_steps 종료 처리
- [base.py (L163-L186)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/base.py#L163-L186) — `handle_stuck_state / is_stuck`: 중복 assistant content 카운팅과 전략 전환 프롬프트 주입
- [toolcall.py (L57-L73)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/toolcall.py#L57-L73) — `ToolCallAgent.think (TokenLimitExceeded 처리)`: 재시도 래핑된 토큰 한도 초과를 감지해 FINISHED 전환
- [toolcall.py (L218-L235)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/toolcall.py#L218-L235) — `_handle_special_tool / _is_special_tool`: Terminate 같은 특수 도구 실행 시 에이전트 종료

- 📌 **개발자 직접 근거:** app/agent/base.py `is_stuck` docstring: 'Check if the agent is stuck in a loop by detecting duplicate content' / app/agent/base.py stuck_prompt: 'Observed duplicate responses. Consider new strategies and avoid repeating ineffective paths already attempted.' / app/agent/toolcall.py 주석: 'Check if this is a RetryError containing TokenLimitExceeded'
- 🧠 **AI 코드 추론:** 탐지 후 강제 종료 대신 프롬프트로 개입하는 것은 정상 작업이 우연히 같은 텍스트를 낸 경우의 오탐 비용을 줄이려는 선택으로 보입니다. / 토큰 한도 오류만 재시도 래퍼에서 꺼내 종료시키는 것은, 재시도로 해결할 수 없는 영구 오류를 일시 오류와 구분하려는 의도로 해석됩니다.

### [Ch.04] 도구 호출 오류를 예외 대신 관찰(Observation) 문자열로 되돌려 LLM 자기 교정 유도
`ToolCallAgent.execute_tool`은 잘못된 명령 형식, 알 수 없는 도구 이름, 깨진 JSON 인자, 도구 내부 예외를 모두 잡아 `Error: ...` 문자열로 바꿉니다. 이 문자열은 tool 메시지로 메모리에 들어가므로, 다음 think 단계에서 LLM이 오류를 보고 인자를 고칠 수 있습니다. 결과는 `max_observe`로 자를 수 있고, 이미지 결과는 별도 user 메시지로 분리해 멀티모달 컨텍스트로 주입합니다.

**동작 흐름:**
- `act` → `self.tool_calls`를 순회하며 `execute_tool(command)` 순차 호출
- `execute_tool`: 이름 누락 시 'Error: Invalid command format', `tool_map`에 없으면 `Error: Unknown tool`
- `json.loads(arguments or '{}')` 실패 → `JSONDecodeError` → 'Invalid JSON format' 오류 문자열 반환
- 성공 시 'Observed output of cmd `name` executed:' 형식으로 포맷하고, `base64_image`는 `_current_base64_image`에 저장
- `max_observe`가 있으면 결과 절단 → `Message.tool_message(tool_call_id=...)`로 메모리 추가 → 이미지는 user 메시지로 일괄 추가
- `tool_choices == REQUIRED`인데 호출이 없으면 `ValueError(TOOL_CALL_REQUIRED)`

**핵심 파라미터/상수:** `TOOL_CALL_REQUIRED = 'Tool calls required but none provided'`, `max_observe: Optional[Union[int, bool]] = None`, `tool_choices = ToolChoice.AUTO (기본)`, `special_tool_names = [Terminate().name]`

**실제 구현 코드:**
- [toolcall.py (L131-L172)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/toolcall.py#L131-L172) — `ToolCallAgent.act`: 다중 tool_call 순차 실행, max_observe 절단, tool/image 메시지 추가
- [toolcall.py (L174-L216)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/toolcall.py#L174-L216) — `ToolCallAgent.execute_tool`: 형식·미지 도구·JSON 파싱·실행 예외를 오류 관찰 문자열로 변환
- [sb_browser_tool.py (L41-L127)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/sandbox/sb_browser_tool.py#L41-L127) — `SandboxBrowserTool.parameters`: action enum과 action별 필수 인자를 `dependencies`로 명시한 ACI 스키마
- [sb_browser_tool.py (L313-L320)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/sandbox/sb_browser_tool.py#L313-L320) — `SandboxBrowserTool.execute`: action별 필수 인자 누락 시 fail_response로 명확한 오류 반환

- 📌 **개발자 직접 근거:** app/agent/toolcall.py `execute_tool` docstring: 'Execute a single tool call with robust error handling' / app/tool/sandbox/sb_browser_tool.py 설명: 'Each action requires specific parameters as defined in the tool's dependencies' / PR #864: 'the gpt4o and claude3 maybe max token desc this patch simple the prompt'
- 🧠 **AI 코드 추론:** 오류를 예외로 올리지 않고 관찰로 내리는 것은 ReAct 루프의 연속성을 최우선으로 둔 설계입니다. 복구 판단을 LLM에 위임한 셈입니다. / 단일 도구에 action enum과 dependencies를 묶는 방식은 도구 수를 줄여 선택 공간을 좁히는 대신, 인자 조합 검증을 도구 내부로 옮긴 트레이드오프입니다.

### [Ch.05] 검색 엔진 다중 폴백 + 전체 실패 시 쿨다운 재시도
`WebSearch.execute`는 설정된 엔진 순서대로 `_try_all_engines`를 시도하고, 처음 결과를 낸 엔진의 응답을 사용합니다. 모든 엔진이 실패하면 `retry_delay`초 대기 후 전체 시퀀스를 다시 돌리며, 이를 최대 `max_retries`회 반복합니다. 끝까지 실패하면 예외 대신 `error`가 채워진 `SearchResponse`를 반환해 에이전트가 대안을 판단하도록 합니다.

**동작 흐름:**
- `config.search_config`에서 `retry_delay`(기본 60), `max_retries`(기본 3), lang/country 로드
- `for retry_count in range(max_retries + 1)` → `_try_all_engines` → `_get_engine_order` 순서로 엔진 시도
- 엔진 결과가 비면 continue, 성공하면 failed_engines 로그와 함께 `SearchResult` 목록 반환
- `fetch_content=True`면 `WebContentFetcher.fetch_content`(timeout=10, 텍스트 10000자 제한)로 본문 보강
- 전체 실패 시 `asyncio.sleep(retry_delay)` 후 재시도 → 최종 실패 시 error가 있는 `SearchResponse` 반환
- `SearchResponse.populate_output` validator가 결과를 LLM 친화적 텍스트(번호·URL·Description·Content 1000자 미리보기)로 변환

**핵심 파라미터/상수:** `retry_delay = 60 (기본)`, `max_retries = 3 (기본)`, `num_results = 5 (기본)`, `fetch_content timeout = 10`, `raw_content 미리보기 1000자, 본문 text[:10000]`, `엔진: google, baidu, duckduckgo, bing`

**실제 구현 코드:**
- [web_search.py (L156-L199)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/web_search.py#L156-L199) — `WebSearch (description/parameters/_search_engine)`: 단일 WebSearch 도구 아래 4개 엔진을 등록하고, 폴백 동작을 설명에 명시
- [web_search.py (L201-L288)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/web_search.py#L201-L288) — `WebSearch.execute`: 설정 기반 재시도 루프, 쿨다운 대기, 최종 오류 응답
- [web_search.py (L290-L320)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/web_search.py#L290-L320) — `WebSearch._try_all_engines`: 엔진 순서대로 시도하고 실패 엔진을 추적
- [web_search.py (L64-L103)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/web_search.py#L64-L103) — `SearchResponse.populate_output`: 검색 결과를 LLM이 읽기 쉬운 출력 텍스트로 정규화

- 📌 **개발자 직접 근거:** PR #772: 'I have some long-running projects ... I need robust web search because they keep failing.' / PR #772: 'Critical for addressing API rate limits and unstable network conditions' / PR #549 코멘트(@mannaandpoem): 'No need for GoogleSearch and BaiduSearch two WebSearch tools. Just one WebSearch' / app/tool/web_search.py 설명: 'If the primary search engine fails, it automatically falls back to alternative engines.'
- 🧠 **AI 코드 추론:** 인프라 수준 복구(엔진 전환, 대기)를 도구 내부에 캡슐화해 LLM이 재시도 판단에 토큰을 쓰지 않게 한 설계입니다. / 도구 수를 하나로 유지한 결정은 도구 선택 공간 축소(04-01)와도 연결됩니다.

### [Ch.04] MCP 도구 스키마 주기적 리프레시와 변경 사항의 시스템 메시지 통지
`MCPAgent`는 연결 시 MCP 서버의 도구 목록과 서버 instructions를 시스템 메시지에 넣습니다. 이후 `_refresh_tools_interval`(5) 스텝마다 `list_tools`로 스키마를 다시 받아 추가·제거·변경된 도구를 diff합니다. 추가와 제거는 system 메시지로 LLM에 알리고, 모든 도구가 사라지면 서버 종료로 간주해 에이전트를 종료합니다.

**동작 흐름:**
- `initialize` → `connect_sse` 또는 `connect_stdio(tool_name_prefix=...)` → `available_tools = mcp_clients`
- `_refresh_tools` 초기 실행 → 시스템 메시지에 'Available MCP tools'와 서버 instructions 추가
- `think`: 세션이나 tool_map이 없으면 FINISHED
- `current_step % _refresh_tools_interval == 0`이면 `_refresh_tools` → added/removed/changed 계산
- added/removed는 `Message.system_message`로 메모리에 추가, changed는 로그만 남김 → `tool_map`이 비면 종료
- `super().think()`로 ToolCallAgent 흐름 위임, `_should_finish_execution`은 이름이 'terminate'일 때만 True

**핵심 파라미터/상수:** `_refresh_tools_interval = 5`, `MCPAgent.max_steps = 20`, `connection_type = 'stdio' (기본)`, `special_tool_names = ['terminate']`, `BrowserAgent: command='uvx', args=['browser-use','--cli-mcp'], tool_name_prefix=False`

**실제 구현 코드:**
- [mcp.py (L29-L37)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L29-L37) — `MCPAgent 설정 필드`: max_steps, tool_schemas, _refresh_tools_interval, special_tool_names
- [mcp.py (L39-L100)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L39-L100) — `MCPAgent.initialize`: 연결 방식별 접속, 도구 목록과 서버 instructions를 시스템 메시지로 주입
- [mcp.py (L102-L147)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L102-L147) — `MCPAgent._refresh_tools`: 스키마 diff 및 추가·제거 도구 통지
- [mcp.py (L149-L172)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L149-L172) — `MCPAgent.think / _should_finish_execution`: 주기적 리프레시, 서버 종료 감지, terminate 종료 판정
- [browser.py (L83-L114)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/browser.py#L83-L114) — `BrowserAgent`: Browser Use CLI MCP 서버를 접두사 없이 연결하고 Terminate 도구를 추가

- 📌 **개발자 직접 근거:** app/agent/mcp.py 주석: 'Track tool schemas to detect changes', 'Refresh tools every N steps' / app/agent/mcp.py 주석: 'All tools removed indicates shutdown' / PR #1061: 'mcp clients to support multiple mcp servers instead of one', 'allow manus agent to connect to mcp servers whilst keeping the local tool set'
- 🧠 **AI 코드 추론:** 매 스텝이 아니라 N스텝마다 리프레시하는 것은 `list_tools` 왕복 비용과 도구 정보 신선도 사이의 절충입니다. / `tool_name_prefix` 옵션은 다중 서버 간 도구 이름 충돌을 피하기 위한 장치로 보입니다. BrowserAgent에서 False로 둔 것은 프롬프트에 적힌 `browser_exec` 같은 원래 이름을 유지하기 위해서로 추정됩니다.
