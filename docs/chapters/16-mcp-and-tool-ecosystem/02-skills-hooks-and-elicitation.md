---
chapter: "16"
chapter_title: "MCP & Extensible Tool Ecosystem"
problem_id: "16-02"
title: "Skills·Hooks·Elicitation으로 도구 폭증을 막고 양방향 확장을 구현한다"
repos: ["mcp-python-sdk", "claude-agent-sdk", "gemini-cli", "vercel-ai"]
tags: ["progressive-disclosure", "skills-allowlist", "tool-hooks", "elicitation", "human-in-the-loop", "mcp"]
---

# Chapter 16. MCP & Extensible Tool Ecosystem — 문제 02. Skills·Hooks·Elicitation으로 도구 폭증을 막고 양방향 확장을 구현한다

> **핵심 질문:** 외부 도구 생태계와 확장 훅을 어떻게 표준화하고 안전하게 연결하는가?

## 1. 발생 상황 (Problem Statement)

에이전트에 확장 지점이 늘어나면 문제는 세 방향에서 동시에 생깁니다.

**(1) 정방향 폭증: 스킬과 도구가 시작부터 전부 주입된다**
- 프로젝트 설정, 사용자 홈 설정, 확장(extension), MCP 서버 여러 개에서 스킬과 도구가 발견됩니다. 이 정의를 전부 시스템 프롬프트에 넣으면 대화를 시작하기도 전에 수천~수만 토큰이 고정비로 나갑니다.
- 비용만의 문제가 아닙니다. 비슷한 이름과 설명을 가진 도구가 수십 개 나열되면 모델의 **도구 선택 정확도가 떨어집니다.** 예를 들어 `search_logs`와 `query_logs`, `grep_logs`가 동시에 보이면 모델은 엉뚱한 도구를 고르기 쉽습니다.
- 반대로 너무 공격적으로 줄이면, 필요한 스킬이 보이지 않아 모델이 "할 수 없다"고 답하거나 직접 우회 구현을 시도합니다.

**(2) 실행 경계: 도구 호출 전후에 끼어들 지점이 없다**
- 모델이 `delete_resource` 같은 위험 도구를 호출했을 때 실행 직전에 정책 검사나 사람 승인을 걸 Pre-Tool Hook이 없으면, 통제 수단은 "프롬프트로 부탁하기"뿐입니다.
- 훅이 있더라도 출력 스키마가 언어별 SDK마다 다르면 문제가 생깁니다. Python의 `continue`는 예약어라 `continue_`로 써야 하는데, 이를 런타임 키로 바꾸지 않으면 훅의 "중단" 지시가 조용히 무시됩니다.

**(3) 역방향 요청: 서버가 사용자에게 되물을 채널이 없다**
- MCP 서버의 도구가 실행 도중 "이 프로덕션 DB를 정말 지울까요?"를 묻거나, 누락된 자격증명을 받아야 하는 경우가 있습니다. 이때 LLM이 그 값을 인자로 채우게 하면 **LLM이 승인 값을 위조**할 수 있습니다.
- 서버가 무상태(stateless)로 바뀌면 "질문 → 답 → 이어서 실행"의 상태를 어디에 둘지가 문제가 됩니다. 클라이언트에 상태를 맡기면 **클라이언트가 그 상태를 조작**할 수 있습니다.

**방치했을 때의 장애 양상**

| 증상 | 결과 |
|---|---|
| 모든 스킬 상시 주입 | 세션당 고정 토큰 비용 폭증, 도구 오선택 |
| 오타 난 허용목록 규칙이 조용히 무시됨 | 보안 설정이 **아무것도 허용하지 않거나**, 반대로 필터가 아예 설치되지 않아 **전부 허용**되는 상태 |
| 클라이언트 이력에 남은 승인이 재생(replay)됨 | 사람이 거부한 위험 도구가 다음 요청에서 실행됨 |
| 스트림 재시도와 도구 실행이 결합됨 | 같은 도구 이중 실행 (결제·티켓 생성 중복) |
| 역방향 질문 상태 충돌 | 같은 질문을 무한 반복, 호출이 수렴하지 않음 |

이 장에서는 네 오픈소스가 이 세 축을 각각 어떻게 다루는지 해부합니다.
- **지연 로드:** Gemini CLI, Claude Agent SDK
- **훅과 승인 게이트:** Claude Agent SDK, Vercel AI SDK
- **역방향 Elicitation:** MCP Python SDK, Vercel AI SDK

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. MCP Python SDK — `Resolve`/`Elicit` 리졸버 DI로 서버 주도 사용자 입력을 선언적으로 요청하고 라운드 단위로 재개

- **동작 흐름:**
  `@tool 등록` → `find_resolved_parameters`가 `Annotated[T, Resolve(fn)]` 탐지 → 리졸버 파라미터를 JSON input schema에서 제외(`skip_names`) → `tools/call` 수신 → 리졸버 실행 후 `Elicit[T]`/`Sample`/`ListRoots` 마커 반환 → 협상 버전 ≥ `_INPUT_REQUIRED_VERSION`이면 `InputRequiredResult` 반환, 미만이면 호출 도중 server→client 요청 → 클라이언트가 `input_responses`+`request_state`로 재시도 → 답이 나온 질문만 `request_state`에 기록 → 도구 본문 실행

- **핵심 구현 디테일:**
  - **버전 분기 상수:** `_INPUT_REQUIRED_VERSION = '2026-07-28'`, `_STATE_VERSION = 3`.
    - 2026-07-28 이상(modern, 무상태 단일 POST)에서는 질문을 `InputRequiredResult`로 묶어 돌려보내고, 클라이언트 재시도 라운드에서 이어서 실행합니다.
    - 이전(handshake, `Mcp-Session-Id`) 버전에서는 세션 중에 server→client 요청을 직접 보냅니다.
    - **도구 작성자는 이 차이를 몰라도 됩니다.** 같은 선언이 버전에 맞는 전송 방식으로 자동 변환됩니다.
  - **등록 시점 검증 3종:** 런타임이 아니라 데코레이터 등록 시점에 막습니다.
    1. `find_resolved_parameters`: `Resolve`는 `Annotated` 최상위에만 허용합니다. `Optional[Annotated[...]]`처럼 union 안에 숨은 `Resolve`는 `InvalidSignature`로 거부합니다.
    2. `_check_elicit_return`: 리졸버 하나가 Elicit/Sample/ListRoots 중 두 개 이상을 반환하도록 선언하면 거부합니다. 원칙은 "a resolver asks one question"입니다.
    3. `returns_input_required`: `Resolve` 파라미터와 수동 `InputRequiredResult` 흐름을 한 도구에서 섞으면 거부합니다.
  - **응답 분기 규약:** 소비자 파라미터 annotation으로 decline/cancel 처리 방식을 정합니다.
    - annotation이 `T`이면 decline/cancel 시 호출을 중단합니다.
    - annotation이 `ElicitationResult[T]`이면 `_ELICITATION_RESULT_MEMBERS = (AcceptedElicitation, DeclinedElicitation, CancelledElicitation)` 분기를 도구 코드가 직접 처리합니다.
  - **opt-in 기본값:** 클라이언트가 콜백을 등록하지 않으면 `_default_sampling_callback`/`_default_elicitation_callback`이 `INVALID_REQUEST`로 거부합니다. 서버 쪽 `ServerSession.create_message`는 sampling 전에 `validate_sampling_tools`로 capability와 tool_use/result 메시지 구조를 검증합니다. capability가 없으면 `MISSING_REQUIRED_CLIENT_CAPABILITY`로 실패합니다.
  - **라운드 상한:** client.py가 `DEFAULT_INPUT_REQUIRED_MAX_ROUNDS`를 import합니다. 무한 재시도를 막는 상한이 클라이언트 쪽에 있다는 뜻입니다. 구체 값은 수집 데이터에 없습니다.

- **실제 구현 코드:**
  - [resolve.py (L1-L26)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L1-L26): 리졸버 DAG와 버전별 transport 전략 docstring
  - [resolve.py (L93-L165)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L93-L165): `_INPUT_REQUIRED_VERSION`, `Resolve`/`Elicit`/`Sample`/`ListRoots` 마커
  - [resolve.py (L220-L304)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/mcpserver/resolve.py#L220-L304): `find_resolved_parameters`/`returns_input_required`/`_check_elicit_return`
  - [session.py (L275-L320)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/server/session.py#L275-L320): `ServerSession.create_message`
  - [session.py (L251-L277)](https://github.com/modelcontextprotocol/python-sdk/blob/8472c8a24364fe3015cae5948de5f58904edd708/src/mcp/client/session.py#L251-L277): 클라이언트 기본 콜백(거부)

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점:
    - 확인·로그인 게이트를 도구 본문 밖 리졸버로 분리해 여러 도구가 재사용할 수 있습니다.
    - 리졸버 파라미터는 schema에서 빠지므로 **LLM이 승인 값을 위조할 수 없습니다.**
    - 무상태 서버에서도 대화형 흐름을 재개할 수 있습니다.
  - 단점:
    - 2026 transport에서는 라운드마다 리졸버 본문이 다시 실행됩니다. 따라서 리졸버는 **부작용이 없어야(idempotent)** 합니다.
    - `request_state`는 클라이언트가 echo하는 값이라 별도의 무결성 봉인이 필요합니다.
    - `Sample`이 라운드마다 다르게 렌더링되면 수렴하지 않을 위험이 있습니다.
  - 적용 상황: MCP 서버를 직접 만들면서 위험 동작 전 사용자 확인, 누락 자격정보 요청, 서버 측 LLM 보조 판단이 필요한 도구.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - resolve.py docstring: "Only asked outcomes ride request_state, so each question is asked once ... a resolver's own computation always wins over anything the client echoes back in request_state."
    - resolve.py 검증 로직 주석: Resolve와 수동 InputRequiredResult를 섞으면 "the two flows would overwrite each other's state and the call could never converge".
    - PR #2969: 리졸버는 `skip_names`로 JSON input schema에서 제외되어, `Context`처럼 인자 검증을 우회한다고 설명합니다.
  - 🧠 **AI 코드 추론:**
    - 클라이언트가 되돌려 보낸 state보다 리졸버 재계산 결과를 우선하는 규칙은 **신뢰할 수 없는 클라이언트 echo에 의한 상태 위조를 줄이는 방어선**으로 보입니다. 클라이언트 state는 "이미 물어본 질문의 답"만 실어 나르고, 계산 가능한 값은 서버가 매번 다시 계산합니다.
    - sampling·elicitation 기본 콜백을 거부로 둔 것은 사람 승인이나 LLM 비용이 드는 역방향 기능을 **명시적 opt-in으로만** 열려는 의도로 읽힙니다.

---

### 해결 방식 B. Claude Agent SDK — 스킬 허용목록을 fail-loud로 검증해 프롬프트 로딩과 권한 규칙을 동시에 좁히고, 훅 출력을 런타임 스키마로 정규화

- **동작 흐름:**
  `ClaudeAgentOptions.skills` 입력 → `_reject_non_list_skills` (리스트 또는 `'all'`만 허용) → 이름마다 `_validate_skill_name` → `Skill(name)` 규칙을 `--allowedTools`에 추가 → initialize 요청의 `skills`로 CLI에 필터 설치 → CLI가 시스템 프롬프트에 로드할 스킬을 거름 → 실행 중 CLI가 훅 콜백 제어 요청 → Python 훅 실행 → `_convert_hook_output_for_cli`로 키 변환 후 회신

- **핵심 구현 디테일:**
  - **센티널:** `_SKILLS_ALL = 'all'`. 발견된 모든 스킬을 로드합니다.
  - **타입 함정 차단:** `skills="my-skill"`처럼 문자열을 넘기면 Python은 이를 문자 단위로 순회합니다. 그래서 `_reject_non_list_skills`가 "Did you mean [..]?" 제안과 함께 `TypeError`를 냅니다.
  - **금지 문자:** `_SKILL_NAME_INVALID_CHARS = [(),\x00-\x1f\x7f-\x9f\ufeff]`(토크나이저 구분자인 괄호·쉼표, 제어문자, BOM), `_SURROGATE_RE = [\ud800-\udfff]`(짝 없는 서로게이트). 앞뒤 공백도 strip 검사로 거부합니다.
  - **이중 전달:** 같은 허용목록이 두 경로로 CLI에 전달됩니다.
    - `--allowedTools`의 `Skill(name)` 규칙 → 권한 계층
    - initialize의 `skills` → 프롬프트 로딩 필터
  - **훅 출력 정규화:** Python에서 예약어를 피하려고 쓴 `async_`/`continue_`를 `_convert_hook_output_for_cli`가 CLI가 기대하는 `async`/`continue`로 변환합니다.

- **실제 구현 코드:**
  - [subprocess_cli.py (L266-L290)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L266-L290): 금지 문자 정의와 `_reject_non_list_skills`
  - [subprocess_cli.py (L293-L320)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/transport/subprocess_cli.py#L293-L320): `_validate_skill_name`
  - [types.py (L35-L36)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/types.py#L35-L36): `_SKILLS_ALL`
  - [query.py (L184-L200)](https://github.com/anthropics/claude-agent-sdk-python/blob/a1ee24436e8d3e16ef8ae070d48df18142621372/src/claude_agent_sdk/_internal/query.py#L184-L200): `_convert_hook_output_for_cli`

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점:
    - 에이전트별로 필요한 스킬만 로드해 토큰 낭비와 선택 혼란을 줄입니다.
    - 조용히 무력화되는 권한 규칙을 **설정 시점의 큰 오류**로 바꿔 디버깅이 쉬워집니다.
    - Python 예약어 충돌을 사용자에게 드러내지 않고 처리합니다.
  - 단점:
    - CLI 토크나이저 규칙에 강하게 결합되어 있어 CLI 파서가 바뀌면 SDK 검증도 함께 바꿔야 합니다.
    - 검증하는 것은 이름 형식뿐입니다. 스킬이 실제로 존재하는지는 CLI가 발견해야 알 수 있습니다.
    - `'all'`을 쓰면 다시 프롬프트 비대 문제로 돌아갑니다.
  - 적용 상황: 프로젝트와 사용자 설정에 스킬이 많이 쌓여 있고, 서브에이전트나 용도별로 노출 범위를 정적으로 좁히고 싶을 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_validate_skill_name` 주석: `--allowedTools` 토크나이저는 이스케이프를 지원하지 않습니다. 구분자가 포함된 이름은 안정적으로 전달할 수 없고, 매칭될 수 없는 죽은 규칙은 조용히 아무것도 허용하지 않는 대신 **큰 오류로 실패**시킨다고 명시합니다.
    - `_reject_non_list_skills` 주석: 문자열은 문자 단위로 순회되고, 리스트가 아닌 다른 iterable은 initialize에서 버려져 **스킬 필터가 아예 설치되지 않는다**고 명시합니다.
    - `_convert_hook_output_for_cli` 주석: Python은 키워드 충돌을 피하려 `async_`, `continue_`를 쓰지만 CLI는 `async`, `continue`를 기대한다고 명시합니다.
    - PR #226: Python 훅 출력 타입에 TypeScript SDK 대비 누락 필드(reason, continue_, suppressOutput, stopReason 등)를 추가했습니다.
  - 🧠 **AI 코드 추론:**
    - 같은 허용목록을 CLI 플래그와 initialize 양쪽으로 보내는 것은 "보이는 것(프롬프트)"과 "실행 가능한 것(권한)"을 **같은 원천으로 동기화**하려는 설계로 보입니다. 한쪽만 좁히면 숨겨진 스킬이 실행되거나, 실행 가능한 스킬이 모델에게 보이지 않는 불일치가 생깁니다.
    - fail-loud 검증의 본질은 보안 설정이 **조용히 무력화(silent no-op)**되는 것을 막는 데 있습니다. 특히 "필터 미설치 = 전부 허용"이라는 실패 모드는 권한 시스템에서 가장 위험합니다.

---

### 해결 방식 C. Google Gemini CLI — Skills 점진적 공개(메타데이터만 상시 노출 → `activate_skill`로 본문 지연 로드)와 상태 머신 기반 MCP 동적 재발견

- **동작 흐름:**
  시작 시 `renderAgentSkills`가 `<available_skills>` XML(name/description/location)만 시스템 프롬프트에 주입 → 모델이 필요하다고 판단하면 `activate_skill` 호출 → 상세 지침을 그때 로드
  (병행) MCP 서버 `connect()` → 상태 가드 → 트랜스포트 선택 → `sanitizeEnvironment` → 인증 → `list_changed` 알림 시 갱신 병합 → 서브에이전트는 격리 레지스트리에만 MCP 발견

- **핵심 구현 디테일:**
  - **점진적 공개:** 상시 비용은 스킬당 이름·설명·위치 몇 줄로 제한됩니다. 지침 본문은 도구 스키마가 아니라 **온디맨드 텍스트**로 로드됩니다.
  - **3단 타임아웃:**
    - `MCP_DEFAULT_TIMEOUT_MSEC = 10 * 60 * 1000`: 도구 호출 전체 10분
    - `MCP_DEFAULT_CONNECT_TIMEOUT_MSEC = 60 * 1000`: handshake/connect 60초
    - `MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC = 10 * 1000`: discovery RPC 10초
  - **상태 머신:** `MCPServerStatus`는 DISCONNECTED/CONNECTING/CONNECTED/BLOCKED/DISABLED를 오갑니다. `connect()`는 DISCONNECTED가 아니면 throw합니다. 기존 client가 있으면 disconnect한 뒤 CONNECTING으로 전이합니다.
  - **갱신 병합(coalescing):** ToolListChanged/ResourceListChanged/PromptListChanged 알림이 왔을 때 `isRefreshingTools`가 true이면 `pendingToolRefresh = true`만 표시합니다. 진행 중 갱신이 끝난 뒤 한 번 더 재실행합니다.
  - **발견 취소와 진행 라우팅:** `activeDiscoveryAbortControllers`로 진행 중인 발견 RPC를 일괄 abort합니다. `progressTokenToCallId` 맵은 MCP 진행 알림을 해당 도구 호출에 라우팅합니다.
  - **서브에이전트 스코프:** `maybeDiscoverMcpServer`는 서브에이전트 정의에 있는 MCP 서버를 **격리 레지스트리에만** 등록합니다. 메인 에이전트의 도구 목록은 오염되지 않습니다.
  - **토큰 저장:** `DEFAULT_SERVICE_NAME = 'gemini-cli-oauth'`를 씁니다. `FORCE_ENCRYPTED_FILE_ENV_VAR = 'GEMINI_FORCE_ENCRYPTED_FILE_STORAGE'`로 키체인 대신 암호화 파일 저장소를 강제할 수 있습니다.

- **실제 구현 코드:**
  - [snippets.legacy.ts (L223-L243)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.legacy.ts#L223-L243): `renderAgentSkills`
  - [mcp-client.ts (L106-L143)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L106-L143): 3단 타임아웃, 상태 enum
  - [mcp-client.ts (L165-L217)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L165-L217): 갱신 병합, abort, progress 라우팅, connect 가드
  - [local-executor.ts (L209-L220)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L209-L220): 에이전트 스코프 MCP 발견
  - [index.ts (L7-L14)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/mcp/token-storage/index.ts#L7-L14): OAuth 토큰 저장소 선택

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점:
    - 스킬 수가 늘어도 상시 토큰은 선형으로 **아주 완만하게** 증가합니다.
    - 알림 폭주가 와도 갱신이 병합됩니다.
    - 느린 MCP 서버 하나가 시작 전체를 막지 않습니다.
  - 단점:
    - 스킬 활성화가 **모델 판단에 의존**하므로 description이 부실하면 필요한 스킬을 놓칩니다.
    - `McpClient`가 2800줄 이상으로 비대합니다.
    - 초기화 순서에 따른 타이밍 버그가 있었습니다(PR #8290).
  - 적용 상황: 여러 원격·로컬 MCP 서버와 확장을 동적으로 붙였다 떼는 개발 환경, 스킬 카탈로그가 계속 커지는 조직.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - mcp-client.ts 타임아웃 상수 주석: 기본 호출 10분, 서버 handshake/connect 60초, discovery RPC 10초로 타임아웃을 구분한다고 명시합니다.
    - mcp-client.ts `McpClient` 필드 주석: progress 토큰과 도구 호출 ID를 매핑해 진행 알림을 올바른 호출로 라우팅한다고 명시합니다.
    - PR #8290: MCP 서버가 config 초기화 이후에 준비되는 문제에 대해 "초기화 전후로 두 번 로드해 대부분을 즉시 사용 가능하게 하는 것이 더 낫다"고 판단했습니다.
    - Skills 점진적 공개 자체의 도입 근거는 **수집된 PR/Issue 데이터에 명시적 언급 없음**.
  - 🧠 **AI 코드 추론:**
    - 발견 타임아웃(10초)을 호출 타임아웃(10분)보다 60배 짧게 둔 것은 "목록 조회는 싸고 빨라야 하며, 실패하면 그 서버만 빠지고 나머지는 계속 간다"는 **부분 가용성 우선** 설계입니다.
    - Skills 점진적 공개는 MCP 도구 폭증에 대한 보완책으로 보입니다. "무엇을 할 수 있는지"는 상시 노출하고 "어떻게 하는지"는 필요할 때 로드합니다.
    - 하나의 MCP 연결을 메인·서브에이전트 레지스트리에 공유하면서 노출 범위만 분리하는 구조는 **연결 비용과 노출 범위를 분리**하려는 의도로 보입니다.

---

### 해결 방식 D. Vercel AI SDK — 모델 스트림을 막지 않는 TransformStream 안에서 tool-call을 수집하고, HMAC 서명된 승인 요청(역방향 HITL)으로 게이트한 뒤 `model-call-end`에 동시 실행

- **동작 흐름:**
  청크 수신 → `controller.enqueue(chunk)`로 즉시 전달 → 재시도 경계 파트이면 `toolCallsToExecute.length = 0` → tool-call 청크면 `resolveToolApproval` → 4분기(not-applicable/user-approval/denied/approved) → `model-call-end`에서 `isToolExecutionAllowedFinishReason` 확인 → `toolCallsToExecute.splice(0)`로 큐 소비 → `mapWithConcurrency`로 `executeToolCall` → `tool-execution-end`(toolExecutionMs)와 결과 방출, 예외는 error 청크로 변환

- **핵심 구현 디테일:**
  - **Pre-Tool Hook으로서의 `resolveToolApproval`:** 분기별 처리는 다음과 같습니다.
    - `not-applicable`: approvalId를 **소비하지 않고** 바로 큐에 넣습니다.
    - `user-approval`: `maybeSignApproval`로 서명한 `tool-approval-request`를 방출하고 실행을 보류합니다. 이것이 UI를 향한 역방향 요청입니다.
    - `denied`: 자동 request/response 쌍과 `tool-output-denied`를 방출합니다. **서명은 붙이지 않습니다.**
    - `approved`: 자동 승인 쌍을 방출한 뒤 큐에 넣습니다.
  - **승인 위조 방지:** `experimental_toolApprovalSecret`이 설정되어 있으면 HMAC으로 서명합니다. 클라이언트가 보낸 대화 이력에 승인 응답을 끼워 넣어도 서명이 맞지 않으면 실행되지 않습니다.
  - **이중 실행 방지:**
    - `isStreamRetryAttemptBoundaryPart(chunk)`가 오면 이전 시도의 대기 호출을 폐기합니다.
    - `model-call-end`에서 `splice(0)`로 큐를 비워, 다른 finish 이벤트가 같은 호출을 재실행하지 못하게 합니다.
  - **동시성:** `toolCallConcurrency`의 기본값은 무제한이고, 1이면 순차 실행합니다.
  - **provider-executed 도구 통합:** 등록되지 않은 도구(provider-executed dynamic tool 등)는 로컬 실행 대상에서 무시합니다. OpenAI 내장 MCP 도구의 `mcp_approval_request`/`mcp_approval_response`도 같은 승인 프로토콜로 처리합니다(PR #11110).

- **실제 구현 코드:**
  - [execute-tools-from-stream.ts (L88-L125)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L88-L125): 청크 즉시 전달, 재시도 경계 큐 초기화
  - [execute-tools-from-stream.ts (L127-L230)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L127-L230): `resolveToolApproval`/`maybeSignApproval`
  - [execute-tools-from-stream.ts (L233-L281)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L233-L281): `model-call-end`/`mapWithConcurrency`
  - [tool-loop-agent-settings.ts (L151-L169)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/agent/tool-loop-agent-settings.ts#L151-L169): `toolApproval`/`experimental_toolApprovalSecret`
  - [stream-text.ts (L177-L181)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.ts#L177-L181): `createStreamRetryAttemptBoundaryPart`

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점:
    - 텍스트·추론 토큰 스트리밍이 도구 실행에 막히지 않습니다.
    - 승인 재생 공격을 서명으로 차단합니다.
    - 재시도와 도구 부수효과가 분리됩니다.
    - provider-executed와 로컬 도구를 한 프로토콜로 다룹니다.
  - 단점:
    - 도구 실행은 `model-call-end`까지 지연되어 스트리밍 중 병렬 실행이 없습니다.
    - 도구 예외는 error 청크로만 전파되므로 복구 정책은 상위 코드가 책임져야 합니다.
    - 동시성 무제한 기본값은 외부 API 쿼터를 초과할 수 있습니다.
    - 시크릿을 설정하지 않으면 서명이 생략됩니다.
  - 적용 상황: 채팅 UI에서 토큰 스트리밍과 사람 승인(HITL) 흐름을 함께 보여줘야 하는 웹 제품.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `resolveToolApproval` 주석: 승인이 필요 없는 도구는 approval id를 소비하지 않아야 결정적 id 시퀀스에 의존하는 호출자에게 id 생성이 안정적으로 유지됩니다.
    - 같은 함수 주석: 서명이 있으면 이후 요청이 클라이언트 이력의 승인을 재생해 도구를 실행할 수 있으므로, **거부된 호출에는 서명을 붙이면 안 됩니다.**
    - `model-call-end` 주석: 다른 finish 이벤트가 같은 호출을 재실행하지 못하도록 큐를 소비합니다.
    - tool-loop-agent-settings.ts 주석: HMAC 서명으로 클라이언트가 위조한 승인을 방지합니다.
    - PR #11110: OpenAI 내장 MCP 도구의 사람 승인을 기존 도구 정의와 승인 흐름에 통합했습니다.
  - 🧠 **AI 코드 추론:**
    - 실행부 근처 주석은 "실행을 await하지 않는다"고 하지만 실제 코드는 `await executeToolCall`을 씁니다. 실행 시점을 `model-call-end`로 옮기면서 **주석만 남은 흔적**으로 보입니다. 코드를 읽을 때 주석보다 코드를 신뢰해야 하는 사례입니다.
    - 승인 판정을 별도 RPC가 아니라 **스트림 파트**로 표현했기 때문에, UI 계층은 같은 스트림 프로토콜만으로 승인 UI를 그릴 수 있습니다.
    - 재시도 경계를 일급 스트림 타입으로 만든 것은 "스트림 재시도"와 "도구 부수효과"를 타입 수준에서 분리하려는 설계입니다.

## 3. Issue · PR 의사결정 과정 추적

```mermaid
flowchart TD
  subgraph MCP["MCP Python SDK"]
    M1["문제: 로그인·확인 값은 LLM이 아닌 서버·사용자가 채워야 함"] --> M2["기존: 선언적 표현 수단 없음"]
    M2 --> M3["대안: 기존 Context 주입 경로 재사용, skip_names로 schema 제외"]
    M3 --> M4["PR 2969 채택, 이후 2986에서 input_required transport 스택"]
    M4 --> M5["한계: 리졸버는 라운드마다 재실행, 부작용 금지"]
  end
  subgraph CLA["Claude Agent SDK"]
    C1["문제: Python 훅 출력 타입이 TS SDK보다 부족"] --> C2["기존: reason, continue_, stopReason 등 누락"]
    C2 --> C3["대안: discriminated union과 AsyncHookJSONOutput 추가"]
    C3 --> C4["PR 226 채택, E2E 테스트 CI 통합"]
    C4 --> C5["한계: TS 패리티 수동 유지"]
  end
  subgraph GEM["Gemini CLI"]
    G1["문제: MCP 서버가 config 초기화 후 준비되어 슬래시 명령 누락"] --> G2["대안 1: 초기화까지 로딩 지연"]
    G1 --> G3["대안 2: 초기화 전후 두 번 로드"]
    G3 --> G4["PR 8290: 대안 2 채택"]
    G4 --> G5["한계: Windows·Linux 등 테스트 매트릭스 미검증"]
  end
  subgraph VER["Vercel AI SDK"]
    V1["PR 734: 병렬 tool_calls 도입"] --> V2["문제: OpenAI 내장 MCP 승인이 SDK 승인 흐름과 분리"]
    V2 --> V3["대안: provider-executed 도구 응답 전달 가능하도록 스펙 변경"]
    V3 --> V4["PR 11110: mcp_approval_request 파싱과 response 회신"]
    V4 --> V5["한계: 타 프로바이더 경고 시스템은 후속 PR"]
  end
```

**MCP Python SDK — [PR #2969 Add resolver dependency injection for MCPServer tools](https://github.com/modelcontextprotocol/python-sdk/pull/2969)**
- 📌 **개발자 직접 근거:**
  - 문제 제기: 로그인·확인 같은 파라미터는 LLM이 아니라 서버나 사용자에게서 받아야 하는데, 이를 선언적으로 표현할 수단이 없었습니다.
  - 결정 1: 기존 `Context` 주입 경로를 재사용합니다. `skip_names`로 schema에서 빼고 `arguments_to_pass_directly`로 주입합니다.
  - 결정 2 (리뷰 반영):
    - non-BaseModel 반환값은 `model_construct`로 감쌉니다.
    - `Context | None` union을 언랩합니다.
    - 바운드 메서드는 (`__func__`, `__self__`) 키로 메모이즈합니다.
  - 후속: #2986에서 2026-07-28 input_required transport 지원이 스택으로 추가되었습니다.
  - 남은 한계: 각 리졸버는 `tools/call`당 최대 1회 실행되지만, 2026 transport에서는 라운드마다 본문이 다시 실행될 수 있습니다.
- 🧠 **AI 코드 추론:** 새 주입 메커니즘을 만들지 않고 `Context` 경로를 재사용한 것은 schema 생성기·인자 검증기를 건드리지 않으려는 **최소 침습 결정**입니다. 바운드 메서드 메모이즈 키를 (`__func__`, `__self__`)로 잡은 것은 "같은 메서드여도 인스턴스가 다르면 다른 리졸버"라는 DAG 중복 제거 의미론을 정확히 하기 위한 것으로 보입니다.

**Claude Agent SDK — [PR #226 Add missing hook output fields to match TypeScript SDK](https://github.com/anthropics/claude-agent-sdk-python/pull/226)**
- 📌 **개발자 직접 근거:** Python 훅 출력 타입이 TS SDK보다 부족했습니다(reason, continue_, suppressOutput, stopReason, approve 결정 등). 이에 누락 필드, `AsyncHookJSONOutput`, `hookSpecificOutput` discriminated union을 추가하고 E2E 테스트를 CI에 통합했습니다. 남은 한계는 TS 패리티를 수동으로 유지해야 한다는 점입니다.
- 🧠 **AI 코드 추론:** 훅은 런타임(CLI)이 소비하는 **와이어 프로토콜**입니다. 그래서 언어 SDK 간 필드 누락은 곧 "그 언어에서는 해당 제어가 불가능"하다는 뜻이 됩니다. `_convert_hook_output_for_cli`의 키 변환과 이 PR의 필드 보강은 같은 문제, 즉 **훅 계약의 언어 중립성**을 두 층위에서 해결한 것입니다.
- 스킬 허용목록 fail-loud 검증의 도입 PR은 **수집된 PR/Issue 데이터에 명시적 언급 없음**. 근거는 코드 주석뿐입니다. 추가 조사 키워드: `allowedTools tokenizer`, `skills allowlist`, `Skill( rule`, `dead rule`.

**Gemini CLI — [PR #8290 Fix MCP prompt slash commands not appearing.](https://github.com/google-gemini/gemini-cli/pull/8290)**
- 📌 **개발자 직접 근거:** MCP 서버가 config 초기화 이후에 준비되어 프롬프트 기반 슬래시 명령이 보이지 않았습니다. "초기화까지 로딩 지연" 대안 대신, 초기화 전후로 두 번 로드해 대부분의 명령을 즉시 제공하는 방식을 채택했습니다. 테스트 매트릭스 대부분(Windows/Linux 등)은 미확인으로 남았습니다.
- 🧠 **AI 코드 추론:** 이 결정은 "완전성"보다 **"초기 응답성"**을 택한 트레이드오프입니다. 이후 `list_changed` 기반 재발견과 `pendingToolRefresh` 병합 구조가 이런 이중 로드를 일반화한 형태라고 볼 수 있습니다. 다만 Skills 점진적 공개의 도입 PR은 수집 데이터에 없습니다. 추가 조사 키워드: `activate_skill`, `available_skills`, `progressive disclosure skills`.

**Vercel AI SDK — [PR #734 Tool Calling and Parallel Function Calling](https://github.com/vercel/ai/pull/734) → [PR #11110 feat(openai): MCP tool approval](https://github.com/vercel/ai/pull/11110)**
- 📌 **개발자 직접 근거:**
  - #734: OpenAI `tool_calls`로 한 응답에 여러 함수 호출이 가능해지자, 초기 Svelte 구현부터 병렬 지원을 추가했습니다. 다른 프레임워크로의 확장은 리뷰에서 요청되었습니다.
  - #11110: OpenAI 내장 MCP 도구의 사람 승인을 기존 도구 정의에 통합했습니다. `mcp_approval_request`를 파싱하고 `mcp_approval_response`를 모델에 돌려줍니다. 리뷰어는 generate-text.ts/stream-text.ts 테스트 추가를 요청했고, 다른 프로바이더용 경고 시스템은 후속 PR로 미뤄졌습니다.
- 🧠 **AI 코드 추론:** 병렬 호출(#734)이 먼저 들어오면서 "한 스텝에 여러 호출이 있고, 그중 일부만 승인이 필요하다"는 상황이 생겼습니다. 현재의 `toolCallsToExecute` 큐, 4분기 승인, `mapWithConcurrency`는 이 상황을 감당하기 위한 진화 결과로 보입니다. #11110은 승인 주체가 로컬 SDK가 아니라 **프로바이더 서버(원격 MCP)**인 경우까지 같은 파트 타입으로 흡수한 결정입니다.

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | MCP Python SDK | Claude Agent SDK | Gemini CLI | Vercel AI SDK |
|---|---|---|---|---|
| 담당 축 | 역방향 Elicitation/Sampling | 정적 스킬 노출 제한 + 훅 계약 | 동적 스킬 지연 로드 + MCP 동적 발견 | Pre-Tool 승인 게이트(역방향 HITL) + 스트림 실행 |
| 핵심 메커니즘 | `Resolve`/`Elicit`/`Sample` 리졸버 DI, `InputRequiredResult` 재시도 라운드 | `Skill(name)` 허용목록(fail-loud) + initialize 필터, `_convert_hook_output_for_cli` | `<available_skills>` 메타데이터 + `activate_skill`, 상태 머신 `McpClient` | `resolveToolApproval` 4분기, HMAC 서명, 재시도 경계 큐 초기화 |
| 판단 기준 / 트리거 | 도구 시그니처의 `Annotated[T, Resolve(fn)]`, 협상 버전 ≥ `'2026-07-28'` | 개발자가 설정한 `skills` 리스트 또는 `'all'` | **모델 판단**(description 기반 `activate_skill` 호출), `list_changed` 알림 | 도구별 `toolApproval` 설정 결과 |
| 처리 시점 | 도구 실행 직전(리졸버), 라운드마다 재개 | 세션 시작(initialize) + 훅 이벤트 시 | 시스템 프롬프트 구성 시(메타), 런타임 온디맨드(본문) | tool-call 청크 수신 시 판정, `model-call-end`에 실행 |
| 원본 재참조 가능 여부 | 답한 질문은 `request_state`로 재사용, 계산값은 서버가 재계산 | 허용목록 밖 스킬은 세션 중 접근 불가 | 메타데이터 상시 존재 → 언제든 본문 재로드 가능 | 서명된 승인 요청을 클라이언트가 응답과 함께 회신 |
| 추가 LLM 호출 비용 | `Sample` 사용 시 클라이언트 LLM 호출 추가, Elicit은 사람 대기 | 없음(정적 필터) | 스킬 활성화마다 도구 호출 1턴 추가 | 없음(사람 대기 시간만 추가) |
| 예상 위험 / 실패 모드 | 리졸버 부작용 반복, `Sample` 비결정성으로 비수렴, `request_state` 무결성 미봉인, capability 미선언 시 실패 | `'all'`로 재비대화, CLI 파서와 검증 규칙 불일치 | 활성화 누락(skill miss), 초기화 타이밍 레이스, 거대 클라이언트 유지보수 | 시크릿 미설정 시 승인 재생, 무제한 동시성의 쿼터 초과, 도구 간 부수효과 순서 미보장 |

**아키텍처 선택 가이드 (If-Then)**

- **스킬과 도구 노출(정방향)**
  - **If** 스킬 카탈로그가 작고(대략 10개 이하) 에이전트 용도가 고정되어 있다 → **Then** Claude Agent SDK식 **정적 허용목록**으로 충분합니다. 추가 LLM 턴이 없고 결정적입니다.
  - **If** 스킬이 수십~수백 개이고 어떤 스킬이 필요할지 사전에 모른다 → **Then** Gemini CLI식 **점진적 공개**를 씁니다. 이때 description 품질 관리(평가셋)가 필수입니다.
  - **If** 대규모 카탈로그 + 보안 경계가 중요하다 → **Then 하이브리드:** 허용목록으로 후보 집합을 먼저 좁히고(보안·권한), 그 안에서 점진적 공개(토큰)를 적용합니다. 이때 허용목록은 **권한 계층과 프롬프트 계층 양쪽에 같은 원천으로** 적용해야 합니다.
- **사람 개입(역방향)**
  - **If** 내가 MCP **서버**를 만들고, 서버 로직이 실행 도중 사용자 정보나 확인을 필요로 한다 → **Then** MCP Python SDK식 **리졸버 Elicitation**을 씁니다. 승인 값이 schema에서 빠져 LLM이 위조할 수 없습니다.
  - **If** 내가 **에이전트 앱/UI**를 만들고, 어떤 도구든 실행 전 사용자 승인을 받아야 한다 → **Then** Vercel식 **스트림 승인 게이트 + HMAC 서명**을 씁니다. 대화 이력이 클라이언트에 있다면 서명은 선택이 아니라 필수입니다.
  - **If** 원격 MCP 도구가 위험 동작을 수행한다 → **Then 하이브리드:** 클라이언트 쪽 게이트(Vercel식)로 "호출 자체"를 승인받고, 서버 쪽 Elicitation으로 "실행 중 구체 대상"을 재확인합니다. 두 단계의 중복 질문은 UX 비용이므로, 승인 범위(도구 단위 vs 대상 리소스 단위)를 명확히 나눠야 합니다.
- **훅 계약**
  - **If** 런타임과 SDK의 언어가 다르다 → **Then** Claude Agent SDK처럼 SDK 경계에서 **키 정규화와 타입 패리티 테스트**를 반드시 둡니다.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오: 사내 인프라 RCA·조치 에이전트**
- 등록 스킬은 42개입니다(로그 분석, k8s 롤백, DB 슬로우쿼리 진단, 비용 리포트 등).
- MCP 서버는 6개입니다(Grafana, k8s, PagerDuty, Jira, 사내 DB, Git).
- 쓰기 동작(롤백, 파드 재시작, 티켓 생성)은 반드시 사람 승인이 필요합니다.
- 웹 채팅 UI로 스트리밍 응답을 제공합니다.

**비교 실험군 설계**

- **Baseline (A) — 전부 주입 + 프롬프트 지시형 확인**
  - 42개 스킬 본문과 6개 서버의 모든 도구 스키마를 시스템 프롬프트에 넣습니다.
  - 위험 도구는 시스템 프롬프트에 "실행 전 사용자에게 확인하라"고만 씁니다. 확인 여부는 `confirmed: bool` 인자로 LLM이 채웁니다.
- **후보 B — 정적 허용목록 + 리졸버 Elicitation**
  - Claude Agent SDK 방식처럼 에이전트 역할별(조사용/조치용)로 스킬 허용목록을 나누고 fail-loud로 검증합니다.
  - 쓰기 도구는 MCP Python SDK 방식으로 구현합니다. `confirm: Annotated[bool, Resolve(ask_confirm)]` 리졸버가 `Elicit[bool]`을 반환하도록 해 확인 값을 schema에서 제거합니다.
- **후보 C — 점진적 공개 + 스트림 승인 게이트**
  - Gemini CLI 방식처럼 `<available_skills>` 메타데이터만 주입하고 `activate_skill`로 본문을 로드합니다.
  - Vercel 방식처럼 쓰기 도구에 `toolApproval = user-approval`을 걸고 `experimental_toolApprovalSecret`으로 서명합니다. 재시도 경계에서는 큐를 초기화합니다.
- **하이브리드 (D)**
  - 역할별 허용목록(B)으로 후보를 8~12개로 좁힌 뒤, 그 안에서 점진적 공개(C)를 적용합니다.
  - 클라이언트 쪽 서명 승인 게이트(C)로 "도구 호출"을 승인합니다. 서버 쪽 리졸버 Elicitation(B)으로 "대상 리소스(네임스페이스·DB명)"를 확인합니다.
  - 리졸버는 idempotent로 작성하고, `request_state`는 서버 키로 HMAC 봉인합니다.
  - `toolCallConcurrency`는 쓰기 도구 1, 읽기 도구 4로 제한합니다.

**측정 지표**
- 세션 첫 요청의 입력 토큰(고정비), 인시던트당 총 토큰
- RCA 정답률(사후 확정된 근본 원인과의 일치, 50건 리플레이셋)
- **스킬 미스율:** 필요한 스킬을 활성화하지 않고 실패한 비율
- 도구 오선택률, 도구 재호출 횟수
- p95 첫 토큰 지연, p95 인시던트 처리 시간
- **보안 지표:** 레드팀 시나리오 20건에서의 승인 우회 성공률. 시나리오에는 대화 이력에 위조 승인 삽입, LLM이 `confirmed=true` 자가 채움, 스트림 재시도 중 이중 실행 유도가 포함됩니다.

**반증 가능 가설**
1. **H1 (토큰):** C와 D의 첫 요청 입력 토큰은 A 대비 60% 이상 감소한다. 감소폭이 30% 미만이면 스킬 본문보다 MCP 도구 스키마가 지배적이라는 뜻이므로, 도구 쪽 지연 로드가 별도로 필요하다고 판단한다.
2. **H2 (정확도와 미스율):** C의 RCA 정답률은 A와 같거나 높지만, 스킬 미스율은 B보다 높다(5%p 이상). D는 미스율을 B 수준(±2%p)으로 유지하면서 C의 토큰 이점을 80% 이상 보존한다. D의 미스율이 C와 같다면 허용목록 축소가 효과가 없다는 뜻이므로 H2를 기각한다.
3. **H3 (보안):** A의 승인 우회 성공률은 0보다 크고(LLM 자가 승인), B·C·D는 0건이다. 단, C에서 시크릿을 끈 대조군은 위조 승인 재생 시나리오에서 우회가 발생한다. 시크릿을 꺼도 우회가 0건이라면 서명이 실제 방어선이 아니라는 뜻이므로 위협 모델을 재검토한다.
4. **H4 (지연):** C와 D는 스킬 활성화 턴 때문에 p95 인시던트 처리 시간이 B 대비 10~20% 늘지만, 첫 토큰 지연은 프롬프트 축소로 줄어든다. 처리 시간 증가가 30%를 넘으면 상위 빈도 스킬 3~5개를 상시 로드로 승격한다.
5. **H5 (이중 실행):** 스트림 재시도를 강제 주입한 100회 테스트에서 재시도 경계 큐 초기화가 없는 구현은 티켓 중복 생성이 1회 이상 발생하고, C·D는 0회다.

## 6. 적용 조건 및 남은 한계

**오픈소스들이 아직 완전히 해결하지 못한 엣지 케이스**
- **모델 판단 기반 활성화의 미스:** Gemini CLI의 `activate_skill`은 description 품질에 전적으로 의존합니다. 비슷한 스킬이 여러 개면 잘못된 스킬을 활성화하거나 아예 활성화하지 않는 경우를 구조적으로 막을 방법이 없습니다.
- **리졸버 재실행 부작용:** MCP Python SDK의 2026 transport에서는 라운드마다 리졸버 본문이 다시 실행됩니다. 리졸버 안에서 외부 API를 호출하거나 감사 로그를 남기면 중복이 생깁니다. `Sample` 결과가 비결정적이면 질문이 매번 달라져 수렴하지 않을 수 있습니다.
- **`request_state` 무결성:** SDK는 "리졸버 계산값이 echo보다 우선한다"는 규칙으로 일부를 방어합니다. 그러나 사용자가 답한 결과 자체는 클라이언트가 실어 나르므로 봉인(서명·암호화)은 구현자 몫입니다.
- **언어·런타임 간 계약 드리프트:** Claude Agent SDK의 스킬 이름 검증은 CLI 토크나이저 규칙의 복제본입니다. 훅 출력은 TS SDK 패리티를 수동으로 맞춥니다(PR #226). 둘 다 런타임이 바뀌면 조용히 어긋날 수 있습니다.
- **승인과 동시성의 상호작용:** Vercel은 동시 실행되는 도구 간 부수효과 순서를 보장하지 않습니다. 승인된 쓰기 도구 두 개가 같은 리소스를 건드리면 경쟁 상태가 생길 수 있습니다. 동시성 기본값 무제한도 함정입니다.

**프로덕션 도입 체크리스트**
1. [ ] 스킬 허용목록이 **프롬프트 로딩과 실행 권한 양쪽에** 같은 원천으로 적용되는가? 잘못된 설정은 조용히 무시되지 않고 시작 시점에 실패하는가?
2. [ ] 승인이나 확인 값이 **LLM이 채우는 인자 schema에서 제거**되어 있는가? 클라이언트가 보관하는 승인·상태는 서버 비밀키로 서명되어 있는가? 거부된 호출에는 서명을 붙이지 않는가?
3. [ ] 역방향 요청(Elicitation/Sampling) 콜백이 **명시적 opt-in**인가? 재시도 라운드 상한과 리졸버 idempotency가 테스트로 보장되는가?
4. [ ] 스트림·네트워크 재시도 경계에서 **대기 중인 도구 호출 큐가 폐기**되는가? 쓰기 도구의 동시성이 1로 제한되는가?
5. [ ] 스킬 미스율을 측정하는 **활성화 평가셋**(질의 → 기대 스킬)이 있고, description 변경 시 회귀 테스트가 돌아가는가?

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. "스킬을 지연 로드하면 토큰은 줄지만 모델이 필요한 스킬을 못 찾을 수 있습니다. 정적 허용목록과 점진적 공개 중 무엇을 선택하겠습니까?"**
- **사고 흐름:** 이것은 이분법이 아니라 **"누가 선택하느냐"(개발자 vs 모델)와 "언제 선택하느냐"(시작 시 vs 런타임)**의 두 축 문제라고 재정의합니다.
  - Claude Agent SDK의 허용목록은 개발자가 시작 시 결정합니다. 결정적이고, 권한 계층과 묶여 있으며, 추가 턴이 없습니다.
  - Gemini CLI의 `activate_skill`은 모델이 런타임에 결정합니다. 확장성이 좋지만 스킬 미스와 추가 턴 비용이 있습니다.
- **트레이드오프 설명:** 보안 경계는 결정적이어야 하므로 허용목록으로 처리하고, 토큰 최적화는 확률적이어도 되므로 점진적 공개로 처리합니다. 즉 "허용목록으로 상한을 정하고, 점진적 공개로 그 안을 최적화"하는 하이브리드를 제시합니다. 그리고 미스율을 평가셋으로 측정해 빈도 상위 스킬을 상시 로드로 승격하는 피드백 루프를 언급합니다.

**Q2. "사용자 확인을 도구 인자 `confirmed: bool`로 받으면 왜 안 됩니까? 서버 Elicitation과 클라이언트 승인 게이트는 어떻게 다릅니까?"**
- **사고 흐름:** 인자는 LLM이 생성하므로, 프롬프트 인젝션 한 번이면 `confirmed=true`가 채워집니다. MCP Python SDK가 리졸버 파라미터를 `skip_names`로 **schema에서 빼는** 이유가 이것입니다.
- **차이 정리:**
  - **서버 Elicitation(MCP Python SDK):** 도구 구현자가 실행 도중의 구체적 맥락(어느 DB를, 어떤 자격으로)을 묻습니다. 무상태 서버에서는 `InputRequiredResult` → 재시도 라운드로 처리됩니다.
  - **클라이언트 게이트(Vercel):** 호스트 앱이 도구 종류 단위로 실행 자체를 승인합니다. 스트림 파트로 표현되어 UI가 그대로 렌더링합니다.
- **보안 포인트:** 두 방식 모두 "클라이언트가 보관하는 승인·상태"가 공격면입니다. Vercel은 HMAC 서명으로, MCP SDK는 "리졸버 재계산이 echo보다 우선"이라는 규칙으로 일부를 방어합니다. 다만 MCP 쪽 `request_state`의 봉인은 구현자 몫이라는 점까지 말하면 시니어 답변이 됩니다.

**Q3. "Elicitation 재시도 라운드에서 리졸버가 다시 실행된다면 어떤 버그가 생기고, 어떻게 설계하겠습니까?"**
- **사고 흐름:** 무상태 프로토콜에서 재개는 곧 **재실행**입니다. 생길 수 있는 버그는 세 가지입니다.
  1. 리졸버 안의 외부 호출·로그가 중복됩니다.
  2. `Sample`이 비결정적이면 질문 문구가 바뀌어 클라이언트가 이전 답을 매칭하지 못하고 수렴하지 않습니다.
  3. 한 도구에서 수동 `InputRequiredResult`와 섞으면 state가 서로 덮어씁니다. SDK는 이를 `returns_input_required` 등록 시점 검증으로 막습니다.
- **설계 답변:**
  - 리졸버는 순수 함수 또는 idempotent로 작성하고, 부작용은 최종 도구 본문에서 한 번만 일으킵니다.
  - 질문에는 안정적인 키를 부여합니다.
  - 라운드 상한(`DEFAULT_INPUT_REQUIRED_MAX_ROUNDS`류)을 둡니다.
  - "a resolver asks one question" 원칙으로 리졸버를 잘게 쪼개 DAG로 조합합니다. 그러면 답을 얻은 질문은 다시 묻지 않습니다.

**Q4. "스트리밍 중 도구 호출이 나왔는데, 왜 바로 실행하지 않고 `model-call-end`까지 미룹니까? 그 비용은 무엇입니까?"**
- **사고 흐름:** 즉시 실행의 이점은 지연 단축입니다. 그러나 다음 세 가지 위험이 있습니다.
  1. 스트림이 중간에 재시도되면 이전 시도에서 이미 실행한 부작용을 되돌릴 수 없습니다.
  2. finishReason이 정상이 아닐 수 있습니다(잘림, 필터링 등).
  3. 같은 스텝의 다른 호출과 승인 상태를 한꺼번에 판단할 수 없습니다.
- **Vercel의 선택:** Vercel은 청크 전달은 즉시 하되, 실행은 다음 조건을 갖춘 뒤로 미뤘습니다.
  - `isToolExecutionAllowedFinishReason` 확인
  - `splice(0)`로 큐 소비(재실행 방지)
  - 재시도 경계에서 `length = 0`(이전 시도 폐기)
- **비용 인정:** 스트리밍 도중 병렬 실행 기회를 잃고, 동시성 기본값이 무제한이라 쿼터 초과 위험이 있습니다.
- **보너스 포인트:** "실행을 await하지 않는다"는 주석과 실제 `await executeToolCall`이 불일치하는 사례를 들어, 이런 리팩터링 흔적을 코드 리뷰에서 어떻게 잡을지(주석보다 동작 테스트를 신뢰)를 덧붙이면 실무 감각을 보여줄 수 있습니다.
