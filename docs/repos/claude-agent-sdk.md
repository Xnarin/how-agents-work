---
repo_id: "claude-agent-sdk"
title: "Claude Agent SDK"
github: "anthropics/claude-agent-sdk-python"
commit_sha: "a1ee24436e8d3e16ef8ae070d48df18142621372"
chapters: ["09", "16", "08", "17"]
---

# Claude Agent SDK 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [anthropics/claude-agent-sdk-python](https://github.com/anthropics/claude-agent-sdk-python)
- **분석 기준 커밋:** [`a1ee24436e8d`](https://github.com/anthropics/claude-agent-sdk-python/tree/a1ee24436e8d3e16ef8ae070d48df18142621372)

## 핵심 아키텍처 요약
Python SDK는 에이전트 루프를 직접 구현하지 않습니다. 대신 Claude Code CLI를 서브프로세스로 띄우고(`SubprocessCLITransport`) stdin/stdout JSON 스트림 위에서 양방향 제어 프로토콜(`Query`)을 운용하는 얇은 하네스입니다. 도구 실행, 컨텍스트 관리, 서브에이전트 실행은 CLI 런타임이 맡습니다. SDK는 initialize 핸드셰이크로 hooks, agents, skills 허용목록, 권한 옵션을 CLI에 전달하고, 이후 CLI가 보내는 제어 요청(권한 질의, 훅 콜백, in-process MCP 메시지)에 Python 콜백으로 응답합니다. 권한 결정은 `can_use_tool` 콜백과 `PermissionUpdate` 규칙으로 표현되고, 샌드박스 설정과 스킬 허용목록은 CLI 플래그와 설정 병합 규칙으로 변환됩니다. 프로세스 수명주기(5초 grace 후 SIGTERM, atexit 정리)와 백그라운드 서브에이전트 완료 대기도 SDK가 책임집니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Query` | Transport 위에서 제어 요청/응답 라우팅, 훅 콜백, 도구 권한 콜백, 메시지 스트리밍, initialize 핸드셰이크를 담당하는 양방향 제어 프로토콜 핵심 클래스 | [query.py](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py) |
| `SubprocessCLITransport (subprocess_cli)` | Claude Code CLI 서브프로세스 실행과 종료 관리, 샌드박스 설정 병합, 스킬 이름 검증과 `--allowedTools` 규칙 생성 | [subprocess_cli.py](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py) |
| `types (PermissionUpdate / ToolPermissionContext / AgentDefinition)` | 권한 모드, 권한 규칙 업데이트의 wire 포맷 변환, 권한 콜백 컨텍스트, 서브에이전트 정의 등 공개 타입 정의 | [types.py](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/types.py) |
| `query()` | 단방향 one-shot 질의 진입점. InternalClient.process_query로 위임하며 커스텀 Transport 주입을 지원 | [query.py](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/query.py) |
| `sessions` | ~/.claude/projects 아래 JSONL 세션 파일 탐색, 경로 sanitize, 서브에이전트 transcript 조회 | [sessions.py](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/sessions.py) |

## 추출된 핵심 메커니즘

### [Ch.09] can_use_tool 콜백과 구조화된 PermissionUpdate로 만든 프로그래머블 승인 게이트
CLI는 권한이 필요한 도구 호출마다 SDK에 제어 요청을 보냅니다. SDK는 `can_use_tool(tool_name, input, ToolPermissionContext)` 콜백을 실행하고 `PermissionResultAllow` 또는 `PermissionResultDeny`로 답합니다. 컨텍스트에는 CLI가 제안한 규칙(`suggestions`), `blocked_path`, `decision_reason`, UI용 `title`/`display_name`이 담깁니다. 승인할 때는 `updated_input`으로 인자를 고치거나 `updated_permissions`로 규칙을 영속화할 수 있습니다.

**동작 흐름:**
- CLI가 권한 요청 전송 → `Query`가 `SDKControlPermissionRequest` 수신
- `ToolPermissionContext` 구성(suggestions, tool_use_id, agent_id, blocked_path, decision_reason, auto_mode_unchecked) → `can_use_tool` 호출
- 콜백이 `PermissionResultAllow(updated_input, updated_permissions)` 또는 `PermissionResultDeny` 반환
- `PermissionUpdate.to_dict()`로 wire 포맷 변환. 필드가 빠지면 `ValueError`를 내고, 이때 업데이트는 전부 버리되 도구 호출 허용은 유지
- `destination`이 None이면 `'session'`으로 보내 현재 세션에만 적용

**핵심 파라미터/상수:** `PermissionMode = default | acceptEdits | plan | bypassPermissions | dontAsk | auto`, `PermissionBehavior = allow | deny | ask`, `PermissionUpdateDestination = userSettings | projectSettings | localSettings | session`, `ask_when_auto_mode_cannot_check (Query 생성자 인자)`

**실제 구현 코드:**
- [types.py (L147-L234)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/types.py#L147-L234) — `PermissionUpdate.to_dict`: 타입별 필수 필드 검증, ruleContent 생략, destination 기본값 session 처리
- [types.py (L259-L299)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/types.py#L259-L299) — `ToolPermissionContext`: 권한 콜백에 전달되는 컨텍스트(suggestions, agent_id, blocked_path, decision_reason, auto_mode_unchecked)
- [types.py (L302-L312)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/types.py#L302-L312) — `PermissionResultAllow`: updated_input과 updated_permissions로 승인 시 인자와 규칙 변경
- [query.py (L259-L301)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L259-L301) — `Query.__init__`: can_use_tool 콜백과 ask_when_auto_mode_cannot_check 옵션 수신

- 📌 **개발자 직접 근거:** types.py L171-173 docstring: Claude Code는 필요한 필드가 빠졌거나 ruleContent가 null인 업데이트를 거부하고, 같은 응답의 모든 업데이트를 무시한다고 명시 / types.py L310-312: 업데이트를 하나라도 보낼 수 없으면 전부 보내지 않고 경고만 남기며, 도구 호출은 여전히 허용한다고 명시 / types.py L293-298: auto 모드 안전 검사가 실행되지 않은 호출은 사람에게 보여주라고 하며, 이때 allow는 이번 호출에만 적용되어 updated_permissions가 폐기된다고 명시 / types.py L280-282: PreToolUse 훅이 permissionDecision 'ask'를 반환하면 그 이유가 decision_reason으로 전달된다고 명시
- 🧠 **AI 코드 추론:** destination 기본값을 session으로 둔 것은 최소 권한 원칙을 따른 것으로 보입니다. 영속 권한은 명시적으로 지정해야만 생기도록 한 설계입니다. / 훅의 ask 결정이 can_use_tool로 이어지는 구조는 '자동 가드레일 → 사람 승인' 2단 게이트를 의도한 것으로 보입니다. / 부분 실패 시 전부 폐기(all-or-nothing)하면서도 도구 허용은 유지하는 것은 규칙 일관성과 작업 진행성 사이의 절충입니다.

### [Ch.16] in-process SDK MCP 서버를 mcp 공식 메모리 전송으로 브리징
SDK 사용자가 Python 함수로 정의한 도구를 별도 프로세스 없이 `mcp.server.Server` 인스턴스로 CLI에 노출합니다. CLI가 보낸 `mcp_message`는 `SdkMcpBridge`가 mcp 라이브러리의 in-memory 스트림으로 전달하며, 쿼리 수명 동안 서버당 하나의 세션을 유지합니다. 직접 짠 JSON-RPC 라우팅을 버리고 mcp 자체 transport를 쓰도록 바꾸면서 mcp 1.x와 2.x를 함께 지원합니다.

**동작 흐름:**
- `create_sdk_mcp_server` → `McpSdkServerConfig['instance']`(실제 mcp Server)
- `Query(sdk_mcp_servers=...)` → 서버별 `SdkMcpBridge` 생성
- 첫 메시지 수신 시 `create_client_server_memory_streams()`를 열고 `server.run(...)` 시작
- CLI의 각 `mcp_message`를 클라이언트 스트림으로 전달하고 응답을 회신
- query 종료 시 `aclose()`가 진행 중 호출을 취소하고 grace 시간 안에 정리

**핵심 파라미터/상수:** `initialize_timeout = 60.0 (Query 생성자 기본값)`, `sdk_mcp_servers: dict[str, McpServer]`

**실제 구현 코드:**
- [query.py (L34-L37)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L34-L37) — `SdkMcpBridge import`: Query가 SDK MCP 브리지와 권한 응답 헬퍼를 사용
- [query.py (L259-L290)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L259-L290) — `Query.__init__`: sdk_mcp_servers와 initialize_timeout 수신
- [__init__.py (L28-L40)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/__init__.py#L28-L40) — `build_tool_server`: jsonschema, mcp.types 의존성과 MCP 호환 서버 빌더 import

- 📌 **개발자 직접 근거:** PR #1218: 필드 읽기를 하나씩 패치하면 메이저 버전마다 다르게 동작하는 두 dispatch 경로가 남고, 2.x는 인자 검증과 예외→에러 결과 매핑을 잃게 된다고 설명 / PR #1218 코멘트: 문서가 복구 능력을 과장하지 않도록 수정했으며, 정상 핸드셰이크 후 죽은 서버는 쿼리 동안 복구되지 않는다고 명시
- 🧠 **AI 코드 추론:** 프로토콜 구현을 직접 소유하지 않고 업스트림 transport에 위임해 호환성 부담과 결과 재인코딩 손실을 함께 줄인 것으로 보입니다. / 쿼리 수명과 MCP 세션 수명을 일치시켜 세션 관리 복잡도를 줄였습니다. 대가로 장애가 나면 쿼리 단위로 재시작해야 합니다.

### [Ch.16] 스킬 허용목록 검증과 훅 출력 정규화로 확장 지점 통제
`ClaudeAgentOptions.skills`는 리스트 또는 'all'만 받습니다. 각 이름은 `Skill(name)` 규칙으로 `--allowedTools`에 실리고, initialize 요청으로도 전달되어 CLI가 시스템 프롬프트에 로드할 스킬을 걸러냅니다. 토크나이저 구분자, 제어문자, 서로게이트, 앞뒤 공백이 섞인 이름은 '아무것도 허용하지 않는 죽은 규칙'이 되므로 SDK에서 즉시 예외를 냅니다. 훅 콜백 출력은 `_convert_hook_output_for_cli`가 `async_`/`continue_`를 CLI 키로 변환합니다.

**동작 흐름:**
- `_reject_non_list_skills(skills)` → 문자열이면 'Did you mean [..]?' 제안과 함께 TypeError
- 이름마다 `_validate_skill_name` 실행 → `_SKILL_NAME_INVALID_CHARS`, `_SURROGATE_RE`, strip 검사
- `Skill(name)` 규칙을 `--allowedTools`에 추가하고 initialize의 `skills`로 CLI에 필터 설치
- 훅 실행 결과 → `_convert_hook_output_for_cli`가 Python 안전 키를 JS 키로 변환해 CLI에 회신

**핵심 파라미터/상수:** `_SKILLS_ALL = 'all'`, `_SKILL_NAME_INVALID_CHARS = [(),\x00-\x1f\x7f-\x9f\ufeff]`, `_SURROGATE_RE = [\ud800-\udfff]`

**실제 구현 코드:**
- [subprocess_cli.py (L266-L290)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L266-L290) — `_SKILL_NAME_INVALID_CHARS / _reject_non_list_skills`: 허용목록 타입 검증과 금지 문자 정의
- [subprocess_cli.py (L293-L320)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L293-L320) — `_validate_skill_name`: --allowedTools 토크나이저에 안전한 이름인지 검증
- [types.py (L35-L36)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/types.py#L35-L36) — `_SKILLS_ALL`: 모든 발견된 스킬을 의미하는 센티널 값
- [query.py (L184-L200)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L184-L200) — `_convert_hook_output_for_cli`: async_/continue_를 async/continue로 변환

- 📌 **개발자 직접 근거:** subprocess_cli.py L296-305: --allowedTools 토크나이저는 이스케이프를 지원하지 않으므로 구분자를 포함한 이름은 안정적으로 전달할 수 없고, 매칭될 수 없는 죽은 규칙은 조용히 아무것도 허용하지 않는 대신 큰 오류로 실패시킨다고 명시 / subprocess_cli.py L280-282: 문자열은 문자 단위로 순회되고, 다른 iterable은 initialize에서 버려져 스킬 필터가 아예 설치되지 않는다고 명시 / query.py L187-189: Python은 키워드 충돌을 피하려 async_, continue_를 쓰지만 CLI는 async, continue를 기대한다고 명시
- 🧠 **AI 코드 추론:** 스킬 허용목록을 CLI 플래그와 initialize 양쪽으로 보내 권한 규칙과 프롬프트 로딩을 동시에 제어하려는 설계로 보입니다. / fail-loud 검증은 보안 설정이 조용히 무력화되는 것을 막는 방어적 설계입니다.

### [Ch.08] AgentDefinition 기반 서브에이전트 권한 격리와 백그라운드 완료 추적
서브에이전트는 `AgentDefinition`으로 선언합니다. 에이전트마다 `tools`/`disallowedTools`, `mcpServers`, `skills`, `permissionMode`, `maxTurns`, `model`, `memory`를 따로 지정할 수 있어 권한과 컨텍스트를 분리할 수 있습니다. 권한 콜백에는 `agent_id`가 실려 서브에이전트별 승인 정책을 적용할 수 있습니다. 쿼리 종료 시 `DEFERRING_TASK_TYPES`의 백그라운드 작업만 완료를 기다리고, 종료가 취소돼도 CLI를 반드시 멈춥니다.

**동작 흐름:**
- `agents={name: AgentDefinition}` → Query initialize로 CLI에 전달
- 서브에이전트 도구 호출 → `ToolPermissionContext.agent_id`로 출처 식별
- 결과 frame의 `parent_tool_use_id`로 메인 턴과 서브에이전트 출력 구분(`starts_main_turn`)
- local_agent/local_workflow 작업이 끝날 때까지 close 지연. 상한은 `DEFAULT_RUN_END_CEILING_MS`
- close 취소 시 `_stop_after_cancel` → `_EXIT_GRACE_SECONDS` 대기 후 terminate, 이어서 kill

**핵심 파라미터/상수:** `DEFERRING_TASK_TYPES = {'local_agent', 'local_workflow'}`, `DEFAULT_RUN_END_CEILING_MS = 600_000`, `_MAX_RUN_END_CEILING_MS = 2**31 - 1`, `_EXIT_GRACE_SECONDS = 5`

**실제 구현 코드:**
- [types.py (L107-L126)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/types.py#L107-L126) — `AgentDefinition`: 서브에이전트별 tools, disallowedTools, mcpServers, skills, permissionMode, maxTurns 정의
- [query.py (L47-L69)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L47-L69) — `DEFERRING_TASK_TYPES`: 결과 이후에도 제어 채널이 필요한 작업 유형과 대기 상한
- [query.py (L119-L132)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L119-L132) — `starts_main_turn`: parent_tool_use_id로 메인 스레드 턴 판별
- [subprocess_cli.py (L221-L263)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L221-L263) — `_warn_stopping / _stop_after_cancel`: grace 후 서브에이전트를 포함한 CLI 강제 종료와 경고

- 📌 **개발자 직접 근거:** query.py L50-60: background shell, teammate, remote agent는 무한히 실행되거나 terminal 상태에 이르지 않으므로 의도적으로 제외했고, 추가하는 타입은 반드시 terminal 상태에 도달해야 쿼리가 hang되지 않는다고 명시 / subprocess_cli.py L224-232: 중단 시 진행 중 응답, 서브에이전트, 백그라운드 셸 작업이 유실되며 wait_for_background_agents=True를 쓰라고 안내 / types.py L274-275: agent_id는 서브에이전트 컨텍스트에서 실행될 때의 ID라고 명시
- 🧠 **AI 코드 추론:** 격리 경계를 에이전트 정의 단위로 선언하고 집행은 CLI에 맡겨, SDK는 정책 전달과 관측 가능성에 집중하는 구조입니다. / 대기 대상 작업 유형을 화이트리스트로 좁힌 것은 완결성보다 hang 방지를 우선한 트레이드오프입니다.

### [Ch.17] 보안 방향을 고려한 샌드박스 설정 병합 규칙
사용자 settings의 sandbox 블록과 SDK `sandbox` 옵션을 병합할 때, 거부 목록(denyRead/denyWrite/deniedDomains/credentials)은 합칩니다. 반면 허용 목록이나 예외 목록은 옵션 값으로 교체해 의도치 않게 권한이 넓어지지 않게 합니다. ripgrep, tlsTerminate처럼 쌍으로 묶인 객체는 통째로 교체합니다. 옵션이 파일시스템을 설정하면 settings의 `disabled: true`를 지워 격리를 유지합니다.

**동작 흐름:**
- `_without_none(sandbox)`로 미설정 값 제거
- `_merge_sandbox_block` 재귀 병합: `_SANDBOX_COMBINED_LISTS`는 `_combine_sandbox_lists`로 중복 없이 합치고, `_SANDBOX_REPLACED_WHOLE`은 교체, 나머지는 덮어쓰기
- filesystem 설정 시 상속된 `disabled` 삭제
- 옵션에 네트워크 allow/deny/strictAllowlist가 있으면 settings의 `httpProxyPort`/`socksProxyPort` 제거

**핵심 파라미터/상수:** `_SANDBOX_COMBINED_LISTS = {filesystem.denyRead, filesystem.denyWrite, network.deniedDomains, credentials.files, credentials.envVars}`, `_SANDBOX_REPLACED_WHOLE = {ripgrep, network.tlsTerminate}`

**실제 구현 코드:**
- [subprocess_cli.py (L72-L92)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L72-L92) — `_SANDBOX_COMBINED_LISTS / _SANDBOX_REPLACED_WHOLE`: 합칠 거부 목록과 통째로 교체할 객체 정의
- [subprocess_cli.py (L125-L154)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L125-L154) — `_merge_sandbox_block`: 키 경로별 재귀 병합 규칙
- [subprocess_cli.py (L157-L201)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L157-L201) — `_merge_sandbox_settings`: disabled 제거와 프록시 포트 제거로 격리 우회 차단

- 📌 **개발자 직접 근거:** subprocess_cli.py L74-76: allow-list, excludedCommands, ignoreViolations 목록을 합치면 옵션이 선택한 것보다 더 많이 허용, 면제, 은닉하게 되므로 교체한다고 명시 / subprocess_cli.py L88-91: 쌍으로 묶인 객체를 섞으면 한쪽 명령에 다른 쪽 인자를 쓰거나 인증서와 키가 어긋난다고 명시 / subprocess_cli.py L178, L191: 그렇지 않으면 Claude Code가 파일시스템 격리를 끄거나, settings 프록시로 가는 트래픽이 목록을 우회한다고 명시
- 🧠 **AI 코드 추론:** 병합 방향 자체를 보안 정책으로 삼은 설계입니다. deny는 단조 증가하고 allow는 마지막 지정만 유효합니다. / SDK 레이어에서 설정 충돌을 미리 해소해 CLI 쪽 우회 경로를 줄이는 다층 방어로 보입니다.
