---
chapter: "04"
chapter_title: "Tool Calling"
problem_id: "04-01"
title: "도구와 MCP 서버가 수십 개로 늘어나면 선택 정확도와 토큰 효율이 무너진다"
repos: [pydantic-ai, adk-python, swe-agent, openmanus]
tags: [tool-search, defer-loading, progressive-disclosure, mcp, prompt-cache, aci]
---

# Chapter 04. Tool Calling — 문제 01. 도구와 MCP 서버가 수십 개로 늘어나면 선택 정확도와 토큰 효율이 무너진다

> **핵심 질문:** 수십 개의 도구 중 적절한 도구를 어떻게 선택하는가?

## 1. 발생 상황 (Problem Statement)

처음 만드는 에이전트는 보통 도구 5~10개로 시작합니다. 이 단계에서는 모든 도구의 JSON Schema를 매 요청의 `tools` 필드에 넣어도 큰 문제가 없습니다. 문제는 다음 조건이 겹치면서 시작됩니다.

- **MCP 서버를 "꽂는 만큼" 도구가 늘어나는 구조:** MCP 서버 하나가 도구를 10~30개씩 노출합니다. GitHub, Jira, Slack, DB, 브라우저 서버를 연결하면 금방 100개를 넘깁니다. OpenManus PR #1061처럼 "로컬 도구 + 여러 MCP 서버"를 동시에 붙이는 기능이 들어가는 순간, 도구 수에는 사실상 상한이 사라집니다.
- **서버가 생성한 거대 스키마:** 사람이 손으로 쓴 스키마는 짧습니다. 반면 OpenAPI 등에서 자동 생성한 스키마는 `$ref`가 중첩되어 수만 자에 이릅니다. Google ADK의 `mcp_tool.py` 주석에는 실제 장애가 기록되어 있습니다. 서버가 생성한 스키마가 약 70,000자에 달했고, Gemini는 토큰화할 때 `$ref`를 각각 전개합니다. 그 결과 이런 도구 **18개만으로 1,048,576 토큰 입력 한도를 초과**했습니다. 도구 정의만으로 컨텍스트 창이 꽉 찬 것입니다.
- **이름과 설명이 비슷한 도구 간 혼동:** `search_issues`(GitHub)와 `search_issues`(Jira), `query`(Postgres)와 `query`(BigQuery)처럼 이름이 겹치거나 의미가 비슷한 도구가 늘어납니다. 모델이 잘못된 도구를 고르거나 인자 스키마를 섞어 씁니다.
- **동적으로 바뀌는 도구 목록:** MCP 서버는 런타임에 도구를 추가하거나 제거할 수 있습니다. 시스템 프롬프트에 박아 둔 도구 목록이 실제와 어긋나면, 모델은 존재하지 않는 도구를 계속 호출합니다.

**방치하면 생기는 장애:**

| 증상 | 원인 | 결과 |
|---|---|---|
| 입력 토큰 폭증 | 매 턴 전체 스키마 재전송 | 비용 증가, 컨텍스트 한도 초과로 요청 자체 실패 |
| 선택 정확도 저하 | 후보가 많고 유사 도구 혼동 | 잘못된 도구 호출 → 재시도 루프 → 스텝 예산 소진 |
| 프롬프트 캐시 붕괴 | 도구 목록이 턴마다 바뀜 | 캐시 히트율 하락으로 비용과 지연이 함께 증가 |
| 유령 도구 호출 | 제거된 도구를 모델이 기억 | 도구 미존재 오류 반복 |

이 장에서 볼 4개 오픈소스는 이 문제를 서로 다른 층위에서 다룹니다.

- **PydanticAI:** 런타임 검색으로 노출할 도구를 결정합니다.
- **Google ADK:** 스킬 단위로 지연 로딩하고 수명주기 상한을 둡니다.
- **SWE-agent:** 설정 시점에 노출 도구를 큐레이션합니다.
- **OpenManus:** 전체 노출을 유지하되 변경 사항을 통지합니다.

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. PydanticAI — `defer_loading` 도구를 검색으로 "발견"한 뒤에만 노출하는 Tool Search

- **동작 흐름:**
  `Tool(defer_loading=True) 등록` → `ToolSearch capability 자동 주입` → `프로바이더 분기: 네이티브 지원(Anthropic, OpenAI Responses)이면 wire에 defer_loading 전송 / 미지원이면 로컬 search_tools 함수 도구 노출` → `모델이 키워드로 검색` → `parse_discovered_tools로 발견된 도구명 파싱` → `다음 요청의 tool defs에 해당 도구 추가` → `모델이 실제 도구 호출` → `RawToolArgs → wrap_tool_validate 체인 → ValidatedToolArgs → wrap_tool_execute 체인`

- **핵심 구현 디테일:**
  - **지연 표시는 도구 단위입니다.** `defer_loading=True`가 붙은 도구는 초기 컨텍스트에서 빠집니다. 표시가 없는 도구는 항상 노출됩니다. 결과적으로 "항상 보이는 코어 도구 + 검색해야 보이는 롱테일 도구"라는 2계층이 생깁니다.
  - **검색 전략은 교체할 수 있습니다.** `ToolSearch(strategy=callable | 'bm25' | 'regex')` 형태입니다. Anthropic 네이티브 tool search의 bm25/regex를 쓰거나, 임베딩 검색 같은 사용자 정의 callable을 넣을 수 있습니다.
  - **네이티브와 로컬 fallback의 이중 경로:** 같은 API(`defer_loading`)를 쓰더라도 프로바이더가 tool search를 지원하면 서버 측에서 처리하고, 지원하지 않으면 PydanticAI가 `search_tools`라는 일반 함수 도구를 주입해 같은 의미를 흉내 냅니다.
  - **실시간 세션도 같은 경로를 씁니다.** `realtime/_session.py`가 같은 `ToolManager`, `gate_catalogs`, `parse_discovered_tools`를 재사용합니다. 도구 발견 로직이 일반 실행과 실시간 실행에서 따로 놀지 않습니다.
  - **선택 이후 단계를 미들웨어로 가로챕니다.** `RawToolArgs = str | dict[str, Any]`, `ValidatedToolArgs = dict[str, Any]`로 검증 전후 타입을 분리했습니다. 검증이 실패하면 `ModelRetry` 경로로 교정 피드백이 갑니다. 미들웨어 순서는 `CapabilityOrdering`(outermost/innermost, wraps/wrapped_by, requires)으로 위상 정렬됩니다.
  - **`tool_choice`로 선택을 강제합니다.** `'auto' | 'required' | 'none' | list[str]`이며 `resolve_tool_choice`로 프로바이더 공통으로 정규화됩니다. function tool에만 적용되고, 구조화 출력용 output tool은 영향을 받지 않습니다.

- **실제 구현 코드:**
  - [abstract.py (L117-L127)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L117-L127) — `RawToolArgs` / `WrapToolValidateHandler` / `WrapToolExecuteHandler` 타입
  - [abstract.py (L191-L233)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L191-L233) — `CapabilityOrdering` 위상 정렬
  - [_session.py (L136-L139)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/realtime/_session.py#L136-L139) — `ToolManager` / `gate_catalogs` / `parse_discovered_tools` 재사용
  - [toolset.py (L9-L20)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/toolset.py#L9-L20) — 툴셋을 capability로 공급하는 `Toolset` 래퍼
  - ※ 수집된 코드 링크는 capability·ToolManager 주변부입니다. `ToolSearch`의 검색 알고리즘 본체 라인은 입력 데이터에 없으므로, 그 동작은 PR #5143 서술을 근거로 설명했습니다.

- **장점:**
  - 도구가 수백 개여도 초기 컨텍스트는 코어 도구와 `search_tools` 하나 수준으로 유지됩니다.
  - 프로바이더를 바꿔도 애플리케이션 코드(`defer_loading=True`)는 그대로입니다.
  - 검색 전략을 교체할 수 있어서, 도메인 용어가 특수하면 regex나 커스텀 callable로 바꿀 수 있습니다.

- **단점:**
  - 로컬 fallback 경로에서는 도구를 발견할 때마다 tool definition prefix가 바뀌어 **프롬프트 캐시가 무효화**됩니다.
  - 검색 턴이 추가로 들어가므로 단순 작업에서는 오히려 지연이 늘어납니다.
  - 검색 품질이 곧 선택 정확도의 상한입니다. 설명문이 빈약한 도구는 검색에 걸리지 않습니다.

- **적용하기 좋은 상황:** MCP 서버와 함수 도구가 수십 개 이상이고, 여러 LLM 프로바이더를 오가야 하며, 도구 대부분이 "가끔 쓰는 롱테일"인 에이전트.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #5143 본문: "agents with large toolsets can mark tools as defer_loading=True to keep them out of the model's initial context until they're discovered by keyword"
    - PR #5143 리뷰 코멘트(Wh1isper): 로컬 fallback은 "each discovery can change the tool-definition prefix ... invalidates the prompt cache"
    - PR #3611: "this only affects function tools ..., not output tools (used internally for structured output)"
    - `CapabilityOrdering` docstring: "the first capability in the list is the outermost layer, wrapping all others"
  - 🧠 **AI 코드 추론:**
    - 도구 선택 문제를 "프로바이더 기능 위의 얇은 추상화"로 풀었습니다. 네이티브 tool search가 있으면 서버에 맡겨 캐시를 보존하고, 없으면 의미가 같은 로컬 도구로 대체합니다. 이식성을 우선했고 캐시 효율은 차선으로 둔 선택입니다.
    - `RawToolArgs`가 `str`까지 허용하는 것은, 깨진 JSON 문자열을 검증 이전 훅에서 수선할 수 있게 하려는 의도로 보입니다. 도구가 많아질수록 스키마를 혼동한 인자가 늘어나므로, 선택 이후의 교정 경로를 함께 설계한 것입니다.

### 해결 방식 B. Google ADK (Python) — 스킬 단위 지연 탐색(LAZY/EAGER) + 활성 스킬 수명주기 상한 + MCP 출력 스키마 크기 상한

- **동작 흐름:**
  `SkillToolset 생성(discovery mode 선택)` → `LAZY: 모델이 list_skills/search_skills 호출 → load_skill` 또는 `EAGER: 시스템 지시문에 스킬 카탈로그를 XML로 주입` → `활성 스킬명을 state 키 _adk_activated_skill_{agent}에 기록` → `수명주기 메타를 별도 키 _adk_skill_meta_{agent}에 기록(activated_in = invocation_id)` → `매 턴 _is_expired로 EPHEMERAL 만료 판정` → `BOUNDED 스킬이 max_active_skills를 넘으면 가장 오래 전에 로드된 BOUNDED 스킬 방출 → _UNLOADED_SKILL_NOTICE로 대체`
  MCP 도구 쪽은 별도 경로입니다: `outputSchema 직렬화 → 길이 > _MAX_RESPONSE_JSON_SCHEMA_LENGTH면 response_json_schema 미전송 → 경고는 LRU(최대 1024개)로 중복 억제`

- **핵심 구현 디테일:**
  - **`SkillDiscoveryMode`의 두 가지 선택지:**
    - LAZY는 첫 `load_skill` 전에 모델 턴을 하나 더 쓰는 대신, 시스템 지시문에 스킬 이름조차 넣지 않습니다.
    - EAGER는 카탈로그를 처음부터 보여 줍니다. 탐색 턴은 없지만 프롬프트가 커집니다.
  - **`SkillLifecycleMode`의 세 가지 수명:**
    - `PERSISTENT`: 한 번 로드되면 계속 유지됩니다.
    - `BOUNDED`: `max_active_skills` 상한이 있습니다. 기본값은 `_DEFAULT_MAX_ACTIVE_SKILLS = 5`이고, 넘치면 로드 시점이 가장 오래된 스킬부터 방출됩니다.
    - `EPHEMERAL`: 다른 `invocation_id`가 조회하면 만료됩니다. 단, `run_live`에서는 만료되지 않습니다.
  - **만료 기준은 시간이 아니라 invocation입니다.** 한 사용자 턴(invocation) 안에서 여러 모델 스텝이 같은 스킬을 계속 쓸 수 있고, 다음 턴이 오면 회수됩니다.
  - **방출을 명시적으로 알립니다.** 언로드된 스킬 자리를 `_UNLOADED_SKILL_NOTICE` 안내문으로 바꿔 둡니다. 모델이 사라진 도구를 계속 호출하는 실수가 줄어듭니다.
  - **`revalidate_skills = False`가 기본값입니다.** 켜면 활성 스킬마다 턴마다 레지스트리를 조회하고, 다시 기술된 스킬이 프롬프트 캐시를 깹니다.
  - **메타 키를 분리했습니다.** `_adk_skill_meta_{agent}`는 일부러 `_adk_activated_skill_` 접두사 밖에 둡니다. 다른 소비자가 이 접두사로 스캔하기 때문입니다.
  - **MCP 출력 스키마에 상한을 둡니다.** `_MAX_RESPONSE_JSON_SCHEMA_LENGTH = 16 * 1024`(16KB)를 넘는 outputSchema는 모델에 보내지 않습니다. 같은 도구에 대한 경고는 `_MAX_WARNED_OUTPUT_SCHEMA_DROPS = 1024`개 LRU로 한 번만 남깁니다.
  - 기타 안전 상한: `_MAX_SKILL_PAYLOAD_BYTES = 16 MB`, `_DEFAULT_SCRIPT_TIMEOUT = 300`, `_MAX_GENERATED_ARTIFACT_BYTES = 5 MiB`, `_MAX_GENERATED_ARTIFACTS_COUNT = 50`.

- **실제 구현 코드:**
  - [skill_toolset.py (L107-L156)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L107-L156) — 활성 스킬 state 키, `SkillLifecycleMode`(PERSISTENT/BOUNDED/EPHEMERAL)
  - [skill_toolset.py (L159-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L159-L231) — `SkillLifecycleConfig`, `max_active_skills` 검증, 메타 키 분리, `_is_expired`
  - [skill_toolset.py (L234-L251)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L234-L251) — `SkillDiscoveryMode`(LAZY/EAGER) 트레이드오프
  - [mcp_tool.py (L80-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_tool.py#L80-L93) — `_MAX_RESPONSE_JSON_SCHEMA_LENGTH`와 경고 LRU

- **장점:**
  - 탐색 비용(LAZY)과 프롬프트 비용(EAGER)을 카탈로그 성격에 따라 고를 수 있습니다.
  - 활성 도구 수에 상한(BOUNDED)이 있어, 긴 세션에서 도구가 계속 쌓여 컨텍스트를 잠식하는 문제를 구조적으로 막습니다.
  - 활성 상태가 세션 state에 있어 세션을 재개해도 로드된 도구 집합이 복원됩니다.
  - 거대 스키마 단 하나가 요청 전체를 터뜨리는 사고를 하드 리밋으로 차단합니다.

- **단점:**
  - LAZY는 첫 로드 전에 모델 턴이 하나 더 필요합니다.
  - BOUNDED 방출이 로드 시점 기준이라, 자주 쓰지만 일찍 로드한 스킬이 먼저 밀려날 수 있습니다.
  - 출력 스키마를 드롭하면 모델이 결과 구조를 모른 채 해석해야 합니다.

- **적용하기 좋은 상황:** 수십 개의 스킬과 MCP 서버를 한 에이전트에 붙이되, 장기 세션에서 컨텍스트 창과 프롬프트 캐시 효율을 함께 지켜야 하는 경우.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** (수집된 PR/Issue 데이터에 명시적 언급 없음. 아래는 코드 주석과 docstring에서 확인한 근거입니다.)
    - `mcp_tool.py` 주석: "Server-generated schemas reach about 70,000 characters and Gemini expands each $ref when tokenizing, so eighteen such tools exceeded its 1,048,576-token input limit."
    - LAZY docstring: "Costs a model turn before the first load_skill, and keeps the system instruction free of skill names. Preferable for a large or changing catalog."
    - `revalidate_skills` 설명: "Off by default: a registry lookup per active skill per turn, and re-stating one invalidates the prompt cache."
    - `_skill_lifecycle_state_key` docstring: "Deliberately not under the _adk_activated_skill_ prefix: consumers elsewhere scan for that prefix"
  - 🧠 **AI 코드 추론:**
    - "무엇을 노출할지"(discovery)와 "얼마나 오래 유지할지"(lifecycle)를 직교하는 두 축으로 분리했습니다. 대부분의 프레임워크가 전자만 다루는 데 비해, ADK는 장기 세션에서 활성 도구가 단조 증가하는 문제를 후자로 다룹니다.
    - EPHEMERAL 만료 기준을 `invocation_id`로 잡은 것은, 한 턴 안의 멀티스텝 정확도를 지키면서 턴 경계에서 토큰을 회수하려는 균형점으로 보입니다.
    - `revalidate_skills`를 기본으로 끈 것에서 "정합성보다 캐시 안정성"을 우선하는 운영 철학이 드러납니다.

### 해결 방식 C. SWE-agent — 런타임 검색 대신 "설정 시점 큐레이션": YAML 번들 + `hidden_tools` + 단일 정의에서 스키마/문서 동시 생성

- **동작 흐름:**
  `ToolConfig.commands 수집: enable_bash_tool이면 BASH_COMMAND 추가` → `각 Bundle(config.yaml)의 commands에서 hidden_tools 제외` → `이름 중복 시 출처 파일을 포함한 ValueError` → `Command.validate_arguments로 정적 검증` → `파서 분기: FunctionCallingParser면 get_function_calling_tool()로 OpenAI 함수 스키마 생성 / 텍스트 파서면 generate_command_docs로 command_docs를 시스템 프롬프트에 주입` → `실행 전 blocklist / blocklist_standalone / block_unless_regex 필터` → `차단 시 blocklist_error_template 피드백`

- **핵심 구현 디테일:**
  - **도구 수를 줄이는 1차 수단은 번들 조합입니다.** 작업 유형별로 필요한 번들만 `ToolConfig`에 넣고, 번들 안에서도 `hidden_tools`로 일부 명령을 모델에게 숨깁니다.
  - **이름 충돌은 fail-fast로 처리합니다.** 번들 간에 같은 이름의 명령이 있으면 출처 파일 경로가 담긴 `ValueError`로 **설정 로드 시점에** 실패합니다. 런타임에 모델이 동명 도구를 혼동하는 상황을 원천 차단합니다.
  - **스키마를 정적으로 검증합니다.** `validate_arguments`는 필수 인자가 선택 인자 뒤에 오는지, 인자 이름 중복, `ARGUMENT_NAME_PATTERN = r'[a-zA-Z_][a-zA-Z0-9_-]*'` 일치, `invoke_format` 키와 인자 일치 여부를 확인합니다.
  - **하나의 정의에서 두 가지 출력을 만듭니다.** 같은 `Command`에서 `{type: function, parameters: {properties, required, enum}}` 스키마와 텍스트 `command_docs`를 모두 생성합니다.
  - **비대화형 환경을 강제합니다(ACI).**
    - `blocklist = ['vim','vi','emacs','nano','nohup','gdb','less','tail -f','python -m venv','make']`
    - `blocklist_standalone = ['python','python3','ipython','bash','sh',...,'su']`
    - `block_unless_regex = {'radare2': ..., 'r2': ...}` (`-c` 옵션 필요)
    - `env_variables = {PAGER: cat, MANPAGER: cat, GIT_PAGER: cat, LESS: -R, PIP_PROGRESS_BAR: off, TQDM_DISABLE: 1}`

- **실제 구현 코드:**
  - [tools.py (L29-L72)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L29-L72) — `ToolFilterConfig` 블록리스트와 정규식 예외
  - [tools.py (L94-L104)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L94-L104) — `env_variables` 페이저·진행바 비활성화
  - [tools.py (L167-L224)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L167-L224) — `commands` / `tools` / `model_post_init`: 번들 수집, 중복 검출, 스키마·문서 생성
  - [bundle.py (L17-L57)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/bundle.py#L17-L57) — `Bundle`의 config.yaml 로딩과 `hidden_tools` 필터
  - [commands.py (L133-L205)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L133-L205) — `get_function_calling_tool` / `validate_arguments`
  - [commands.py (L209-L223)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L209-L223) — 기본 `BASH_COMMAND` 정의

- **장점:**
  - 도구 목록이 실행 내내 고정되어 프롬프트 캐시가 가장 안정적입니다.
  - 잘못된 도구 정의와 이름 충돌을 배포 전에 잡습니다.
  - function calling 모델과 텍스트 파서 모델을 같은 도구 세트로 지원합니다.

- **단점:**
  - 동적 검색이 없어 번들을 크게 잡으면 전체 노출 문제가 그대로 돌아옵니다.
  - 숨긴 도구는 런타임에 다시 꺼낼 방법이 없습니다.
  - 블록리스트가 접두 문자열 기반이라 별칭이나 서브셸로 우회할 수 있고, `make` 같은 정당한 명령도 막힙니다.

- **적용하기 좋은 상황:** 작업 도메인(코드 수정, 저장소 탐색)이 명확하고, 필요한 도구 집합을 사람이 미리 설계할 수 있는 샌드박스형 코딩 에이전트.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** (수집된 PR/Issue 데이터에 명시적 언급 없음. 아래는 코드 docstring과 템플릿에서 확인한 근거입니다.)
    - `ToolFilterConfig` docstring: "Filter out commands that are blocked by the environment (for example interactive commands like `vim`)."
    - `parsing.py` 모듈 docstring: "If you do not use the FunctionCallingParser, you need to include documentation about the available tools in your system prompt ... {{command_docs}}" (docstring 내 #1130 참조 표기)
    - `command_cancelled_timeout_template`: "A common source of this error is if the command is interactive or requires user input"
  - 🧠 **AI 코드 추론:**
    - SWE-agent는 "많은 도구 중 고르기"를 런타임에 풀지 않고, **애초에 적은 수의 잘 설계된 도구만 노출한다**는 ACI 철학으로 우회합니다. 도구 수가 늘어날 압력은 `bash` 하나가 흡수합니다. 범용 셸이 롱테일 도구를 대신하는 셈입니다.
    - 이름 충돌을 경고가 아니라 예외로 처리한 것은, 유사 도구 혼동이 런타임에 디버깅하기 매우 어려운 실패라는 판단으로 보입니다.
    - `PAGER=cat` 같은 환경 변수 조정은 도구 래퍼를 추가하지 않고도 출력을 정상화합니다. 도구 수를 늘리지 않는 저비용 개선입니다.

### 해결 방식 D. OpenManus — 전체 노출을 유지하되, N스텝마다 MCP 스키마를 diff해 변경을 시스템 메시지로 통지

- **동작 흐름:**
  `initialize → connect_sse 또는 connect_stdio(tool_name_prefix=...)` → `available_tools = mcp_clients` → `초기 _refresh_tools 실행, 시스템 메시지에 'Available MCP tools'와 서버 instructions 추가` → `think: 세션이나 tool_map이 없으면 FINISHED` → `current_step % _refresh_tools_interval == 0이면 _refresh_tools 실행, added/removed/changed 계산` → `added/removed는 Message.system_message로 메모리에 추가, changed는 로그만 기록` → `tool_map이 비면 서버 종료로 간주해 종료` → `super().think()로 ToolCallAgent에 위임` → `_should_finish_execution은 이름이 'terminate'일 때만 True`

- **핵심 구현 디테일:**
  - `_refresh_tools_interval = 5`: 5스텝마다 `list_tools` 왕복으로 스키마를 다시 받습니다. 리프레시 사이 최대 4스텝 동안은 낡은 정보가 유지됩니다.
  - `MCPAgent.max_steps = 20`이고, `connection_type`의 기본값은 `'stdio'`입니다.
  - `tool_schemas` 필드로 직전 스키마를 추적해 diff를 계산합니다.
  - 도구가 모두 사라지면 서버가 종료된 것으로 간주합니다. 코드 주석은 "All tools removed indicates shutdown"입니다.
  - `tool_name_prefix` 옵션은 다중 서버 사이의 이름 충돌을 피하기 위한 장치입니다. `BrowserAgent`는 `command='uvx'`, `args=['browser-use','--cli-mcp']`, `tool_name_prefix=False`로 연결하고 `Terminate` 도구를 추가합니다.
  - **도구 필터링이나 검색 메커니즘은 없습니다.** 연결된 모든 MCP 도구가 매 호출에 노출됩니다.

- **실제 구현 코드:**
  - [mcp.py (L29-L37)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L29-L37) — `max_steps`, `tool_schemas`, `_refresh_tools_interval`, `special_tool_names`
  - [mcp.py (L39-L100)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L39-L100) — `initialize`: 연결 방식별 접속, 도구 목록과 서버 instructions 주입
  - [mcp.py (L102-L147)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L102-L147) — `_refresh_tools`: 스키마 diff와 추가·제거 통지
  - [mcp.py (L149-L172)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/mcp.py#L149-L172) — `think` / `_should_finish_execution`
  - [browser.py (L83-L114)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/browser.py#L83-L114) — `BrowserAgent`의 접두사 없는 MCP 연결과 Terminate 추가

- **장점:**
  - 런타임에 바뀌는 도구 집합을 재시작 없이 반영합니다.
  - 추가·제거를 LLM에 명시적으로 알려 유령 도구 호출을 줄입니다.
  - 서버 종료를 감지해 깔끔하게 종료합니다.

- **단점:**
  - 도구 수가 늘어나도 아무 대책이 없어 토큰과 정확도 문제를 그대로 겪습니다.
  - 스키마 변경(changed)은 LLM에 통지하지 않으므로 바뀐 인자 스키마로 호출이 실패할 수 있습니다.
  - 통지 system 메시지가 메모리에 계속 쌓입니다.

- **적용하기 좋은 상황:** 도구가 동적으로 추가·제거되는 소수(1~3개)의 MCP 서버에 연결하는 에이전트. 이 장의 실험에서는 **Baseline**으로 쓰기에 적합합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `mcp.py` 주석: "Track tool schemas to detect changes", "Refresh tools every N steps", "All tools removed indicates shutdown"
    - PR #1061: "mcp clients to support multiple mcp servers instead of one", "allow manus agent to connect to mcp servers whilst keeping the local tool set"
  - 🧠 **AI 코드 추론:**
    - 매 스텝이 아니라 N스텝마다 리프레시하는 것은 `list_tools` 왕복 비용과 정보 신선도 사이의 절충입니다.
    - OpenManus는 "어떤 도구를 보여줄지"보다 "**보여주는 목록이 실제와 일치하는지**"를 우선 해결했습니다. 다만 PR #1061로 다중 서버 연결이 가능해지면서 도구 수 문제의 전제 조건만 만들어 두고, 대응 메커니즘은 아직 없는 상태입니다.
    - `BrowserAgent`에서 `tool_name_prefix=False`로 둔 것은, 프롬프트에 적힌 `browser_exec` 같은 원래 도구 이름을 유지하려는 의도로 추정됩니다. 접두사는 충돌을 막아 주지만, 프롬프트 엔지니어링과 이름 안정성을 해칩니다.

## 3. Issue · PR 의사결정 과정 추적

### 3-1. PydanticAI PR #5143 — 네이티브 Tool Search와 로컬 fallback

```mermaid
flowchart LR
  A["문제 제기: 큰 툴셋이 초기 컨텍스트 점유 (PR 본문이 참조한 #4167, #4566)"] --> B["기존 한계: 모든 tool def를 매 요청 전송"]
  B --> C["대안: defer_loading 표시 + 키워드 발견"]
  C --> D["채택 PR #5143: 네이티브 tool search (Anthropic bm25/regex, OpenAI Responses) + search_tools 로컬 fallback"]
  D --> E["리뷰 지적: 로컬 경로는 tool-def prefix 변경으로 프롬프트 캐시 무효화"]
  E --> F["결정: 문서화로 처리, 프록시 방식은 별도 이슈로 분리"]
```

- 링크: [PR #5143](https://github.com/pydantic/pydantic-ai/pull/5143)
- 📌 **개발자 직접 근거:** PR은 큰 툴셋이 초기 컨텍스트를 차지한다는 문제(#4167, #4566)를 출발점으로 삼았습니다. 해법은 `defer_loading` 도구를 네이티브 tool search로 처리하고, 미지원 프로바이더에는 `search_tools` 로컬 도구로 fallback하는 `ToolSearch` capability를 자동 주입하는 것이었습니다. 리뷰어 Wh1isper는 로컬 경로가 "each discovery can change the tool-definition prefix ... invalidates the prompt cache"라고 지적했습니다. 메인테이너 DouweM은 이를 문서화하고, 프록시 방식은 별도 이슈에서 논의하기로 했습니다.
- 🧠 **AI 코드 추론:** 이 결정은 "모든 프로바이더에서 동작"을 "모든 프로바이더에서 최적"보다 앞세운 선택입니다. 프록시 방식(도구 정의는 고정해 두고 단일 프록시 도구로 실제 도구를 디스패치)이 별도 논의로 밀렸다는 점은, 캐시 보존형 fallback이 아직 열린 문제라는 뜻입니다.
- **남은 한계:** 로컬 fallback 경로의 프롬프트 캐시 무효화.

### 3-2. PydanticAI PR #3611 — `tool_choice` 공통화

```mermaid
flowchart LR
  A["문제: tool_choice를 사용자가 제어 불가, 프로바이더별 extra_body 우회만 가능"] --> B["ModelSettings.tool_choice 추가 + resolve_tool_choice 정규화"]
  B --> C["범위 결정: function tool에만 적용, output tool 유지"]
  C --> D["프로바이더 차이 흡수: Bedrock 'none'은 도구 필터링으로 조용히 처리, 단일 도구만 강제 가능한 곳은 경고 유지"]
  D --> E["남은 한계: Anthropic thinking 활성 시 'required'와 특정 도구 강제 불가, 문서화 TODO"]
```

- 링크: [PR #3611](https://github.com/pydantic/pydantic-ai/pull/3611)
- 📌 **개발자 직접 근거:** "this only affects function tools ..., not output tools (used internally for structured output)". Bedrock의 `'none'`은 경고를 내는 대신 도구를 필터링해 조용히 처리하기로 했습니다. force tool 로직은 별도 PR로 분리했습니다.
- 🧠 **AI 코드 추론:** `tool_choice: list[str]`은 검색으로 좁힌 후보군을 **하드 제약**으로 강제하는 수단이 됩니다. 검색(소프트 필터)과 tool_choice(하드 필터)를 조합하면 "발견은 했지만 엉뚱한 코어 도구를 고르는" 실패를 줄일 수 있습니다. 다만 Anthropic thinking 모드와 함께 쓸 수 없다는 제약이 이 조합의 적용 범위를 좁힙니다.

### 3-3. PydanticAI PR #3826 — 멀티모달 도구 결과 전달 (참고)

- 링크: [PR #3826](https://github.com/pydantic/pydantic-ai/pull/3826)
- 📌 **개발자 직접 근거:** 멀티모달 도구 결과를 `UserPromptPart`로 분리하자 Bedrock/Anthropic에서 "tool_use ids were found without tool_result blocks" 오류가 났습니다. 해결책으로 `ToolReturnPart.content`에 멀티모달을 그대로 두고 각 모델 어댑터가 처리하게 했습니다. OpenAI Chat만 모델 계층에서 분리합니다.
- 🧠 **AI 코드 추론:** 도구 선택 문제와 직접 관련은 없습니다. 다만 도구 호출과 결과의 1:1 짝을 프로바이더 프로토콜에 맞게 유지하지 않으면, 도구를 많이 쓸수록 프로토콜 오류가 늘어난다는 교훈을 줍니다.

### 3-4. OpenManus PR #1061 — 다중 MCP 서버 지원

```mermaid
flowchart LR
  A["문제: MCP 클라이언트가 단일 서버만 지원, 로컬 도구와 MCP 도구 병행 불가"] --> B["채택 PR #1061: 다중 서버 + 로컬 도구 유지 + 설정 자동 로딩"]
  B --> C["결과: 도구 수의 구조적 상한 제거"]
  C --> D["남은 한계: 도구 수 증가에 따른 선택 정확도 대책 없음"]
```

- 링크: [PR #1061](https://github.com/FoundationAgents/OpenManus/pull/1061)
- 📌 **개발자 직접 근거:** "mcp clients to support multiple mcp servers instead of one", "allow manus agent to connect to mcp servers whilst keeping the local tool set". 승인(LGTM)되었습니다.
- 🧠 **AI 코드 추론:** 연결성을 연결성을 먼저 확장하고 선택성(selectivity)을 뒤로 미룬, 초기 단계 프레임워크에서 흔한 순서입니다. `tool_name_prefix` 옵션으로 이름 충돌만 막아 두었으므로, "충돌은 없지만 후보가 너무 많은" 상태가 기본값이 됩니다. 연결 서버가 늘수록 1절의 증상표(입력 토큰 폭증, 선택 정확도 저하)가 그대로 재현됩니다.
- **남은 한계:** 도구 검색·필터링·수명주기 관리가 없고, 스키마 변경(changed)은 LLM에 통지되지 않습니다.

### 3-5. 네 프로젝트의 의사결정을 한 줄로 이어 보면

```mermaid
flowchart LR
  A["OpenManus: 연결성 확보 (다중 MCP + 변경 통지)"] --> B["SWE-agent: 노출 집합을 설정 시점에 고정 (큐레이션 + fail-fast)"]
  B --> C["PydanticAI: 노출 집합을 런타임 검색으로 결정 (defer_loading + ToolSearch)"]
  C --> D["Google ADK: 노출 + 유지 기간까지 관리 (LAZY/EAGER + BOUNDED/EPHEMERAL + 스키마 상한)"]
  D --> E["열린 문제: 캐시를 보존하는 동적 노출 (PR #5143 리뷰에서 분리된 프록시 방식)"]
```

- 🧠 **AI 코드 추론:** 이 흐름은 시간 순서가 아니라 **문제를 다루는 층위의 깊이**를 기준으로 배열한 것입니다. 네 프로젝트가 공통으로 부딪힌 벽은 "노출 집합을 동적으로 바꾸면 프롬프트 캐시가 깨진다"는 점입니다. 이 문제는 다음 세 곳에서 반복해서 나타납니다.
  - PydanticAI 리뷰의 캐시 무효화 지적
  - ADK가 `revalidate_skills = False`를 기본값으로 둔 결정
  - SWE-agent의 정적 고정 전략

  결국 이 문제의 본질은 **"선택 정확도 vs 캐시 안정성"이라는 2차원 최적화**입니다.

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | PydanticAI (Tool Search) | Google ADK (Skill Lifecycle) | SWE-agent (설정 시점 큐레이션) | OpenManus (전체 노출 + 통지) |
|---|---|---|---|---|
| 노출 집합 결정 시점 | 런타임 (모델이 키워드로 검색) | 런타임 (LAZY 탐색 또는 EAGER 카탈로그) | 설정 로드 시점 (YAML 번들) | 연결 시점 (모든 MCP 도구) |
| 노출 축소 수단 | `defer_loading=True` 도구 단위 | 스킬 단위 `load_skill` | 번들 선택 + `hidden_tools` | 없음 |
| 활성 도구 수명주기 | 발견 후 유지 (상한 정보 없음) | PERSISTENT / BOUNDED(기본 5) / EPHEMERAL | 실행 내내 고정 | 서버가 제공하는 동안 유지 |
| 프롬프트 캐시 안정성 | 네이티브 경로는 높음, 로컬 fallback은 발견마다 깨짐 | 기본값(`revalidate_skills=False`)에서 높음, 방출 시 변동 | 가장 높음 (목록 불변) | 도구 변경 시에만 변동, 대신 prefix 자체가 거대 |
| 추가 턴 비용 | 검색 턴 1회 이상 | LAZY는 첫 로드 전 1턴, EAGER는 0턴 | 0턴 | 0턴 (5스텝마다 `list_tools` 왕복) |
| 이름 충돌 대응 | 문서화된 별도 장치 없음 (입력 데이터 기준) | 스킬 네임스페이스로 간접 분리 | 설정 시점 `ValueError` (fail-fast) | `tool_name_prefix` 옵션 |
| 거대 스키마 방어 | 지연 로딩으로 간접 방어 | `_MAX_RESPONSE_JSON_SCHEMA_LENGTH`(16KB) 하드 리밋 | 사람이 작성한 짧은 스키마 + 정적 검증 | 없음 |
| 동적 도구 변경 대응 | 다음 요청 tool defs에 반영 | 세션 state로 활성 집합 복원 | 미지원 (재시작 필요) | N스텝 diff + system 메시지 통지 |
| 선택 이후 교정 | `wrap_tool_validate` → `ModelRetry` | (입력 데이터 범위 밖) | `validate_arguments` 정적 + blocklist 피드백 | 없음 |
| 프로바이더 이식성 | 높음 (네이티브/로컬 이중 경로) | Gemini 중심 | 높음 (function calling / 텍스트 파서) | OpenAI 호환 중심 |
| 구현·운영 복잡도 | 중 | 상 | 하 | 하 |

### If-Then 아키텍처 선택 가이드

- **If** 도구가 20개 이하이고 작업 도메인이 고정되어 있다면,
  **Then** SWE-agent식 정적 큐레이션을 씁니다. 검색 턴과 캐시 변동이라는 비용을 치를 이유가 없습니다. 대신 이름 중복 fail-fast와 스키마 정적 검증을 CI에 넣습니다.
- **If** 도구가 수십~수백 개이고 대부분이 가끔 쓰는 롱테일이며, 여러 프로바이더를 써야 한다면,
  **Then** PydanticAI식 `defer_loading` + Tool Search를 씁니다. 코어 도구는 항상 노출하고 롱테일만 지연합니다. 가능하면 네이티브 tool search가 있는 프로바이더를 우선 라우팅해 캐시 무효화를 피합니다.
- **If** 장기 세션(수십 턴 이상)에서 활성 도구가 계속 쌓여 컨텍스트를 잠식한다면,
  **Then** ADK식 수명주기 축을 추가합니다. 작업 단위가 턴마다 바뀌면 EPHEMERAL, 동시에 쓰는 스킬이 몇 개로 한정되면 BOUNDED를 적용합니다.
- **If** 외부 MCP 서버가 OpenAPI 자동 생성 스키마를 노출한다면,
  **Then** 도구 수와 무관하게 **스키마 크기 하드 리밋**을 먼저 겁니다. 18개로 1M 토큰 한도를 넘긴 ADK 사례처럼, 개수보다 크기가 먼저 터집니다.
- **If** 도구가 런타임에 자주 추가·제거된다면,
  **Then** OpenManus식 diff 통지를 붙입니다. 단, changed(인자 스키마 변경)도 통지 대상에 포함하고, 통지 메시지는 최신 1건으로 압축해 메모리 누적을 막습니다.
- **If** 검색으로 후보를 좁혔는데도 엉뚱한 코어 도구를 고르는 일이 잦다면,
  **Then** `tool_choice: list[str]`로 후보군을 하드 제약합니다. 단, Anthropic thinking 모드에서는 이 강제가 불가능하다는 PR #3611의 제약을 확인합니다.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**사내 엔지니어링 운영(DevOps·온콜) 에이전트**를 가정합니다. 연결 대상과 도구 규모는 다음과 같습니다.

- **MCP 서버 6종:** GitHub(약 30개), Jira(약 20개), Slack(약 10개), Postgres(약 8개), BigQuery(약 8개), 사내 모니터링 서버(OpenAPI 자동 생성, 약 40개)
- **로컬 함수 도구:** 약 10개
- **합계:** 약 **126개**

사용자 요청은 다음 두 유형이 섞여 있습니다.

- **단발성 요청:** "어제 장애 티켓과 관련 PR을 찾아 Slack 온콜 채널에 요약해 줘"
- **장기 세션 요청:** 장애 조사처럼 한 세션이 30턴 이상 이어집니다.

이 시나리오에는 혼동 위험이 큰 도구 쌍이 의도적으로 들어 있습니다.

- `search_issues` (GitHub ↔ Jira)
- `query` (Postgres ↔ BigQuery)

모니터링 서버의 자동 생성 스키마 일부는 단일 도구 기준 30KB를 넘습니다.

### 5-2. 실험군

| 실험군 | 구성 | 참고 구현 |
|---|---|---|
| **A. Baseline** | 126개 전체를 매 요청 노출, 5스텝마다 도구 목록 diff 통지, 서버별 이름 접두사 | OpenManus `MCPAgent` |
| **B. 런타임 검색** | 코어 도구 8개만 상시 노출, 나머지는 `defer_loading=True`, BM25 검색 (네이티브 지원 프로바이더 우선) | PydanticAI `ToolSearch` |
| **C. 스킬 지연 + 수명주기** | 서버별로 스킬을 묶어 LAZY 탐색, BOUNDED(`max_active_skills=3`), 16KB 초과 출력 스키마 드롭 | ADK `SkillToolset` |
| **D. 하이브리드** | ① 설정 시점 큐레이션(이름 중복 fail-fast + 스키마 정적 검증 + 크기 상한) ② 코어 상시 노출 + 롱테일 `defer_loading` 검색 ③ 활성 도구 BOUNDED 수명주기 ④ 검색 결과를 `tool_choice: list[str]`로 하드 제약 ⑤ 스키마 changed까지 포함한 통지 | 4개 프로젝트 조합 |

```mermaid
flowchart LR
  S["설정 로드: 중복명 fail-fast + 스키마 크기 상한"] --> C["코어 도구 상시 노출"]
  S --> L["롱테일 도구 defer_loading"]
  L --> Q["search_tools / 네이티브 tool search"]
  Q --> K["발견 도구 활성화 (BOUNDED 상한)"]
  K --> T["tool_choice 후보군 하드 제약"]
  T --> V["검증 실패 시 ModelRetry 교정"]
  M["MCP diff: added/removed/changed"] --> K
```

🧠 **AI 코드 추론:** D의 각 구성 요소는 원고에서 해부한 메커니즘에서 가져왔습니다. 다만 하나의 프레임워크에서 이 조합을 기본으로 제공하는 사례는 입력 데이터에 없습니다. 따라서 D는 **글루 코드를 직접 작성해야 하는 설계안**입니다. 특히 ③(수명주기)을 PydanticAI 위에 얹으려면 발견된 도구의 방출 로직을 직접 구현해야 합니다.

### 5-3. 평가 데이터셋과 측정 지표

- **데이터셋:** 실제 온콜 로그에서 추출한 300개 태스크입니다. 각 태스크에는 정답 도구 시퀀스(gold tool sequence)를 라벨링합니다.
  - 혼동 쌍 유도 태스크 30%
  - 30턴 이상 장기 세션 20%
  - 실행 중 MCP 서버의 도구 추가·제거를 주입하는 태스크 10%

| 지표 | 정의 | 목적 |
|---|---|---|
| Tool Selection Accuracy | 각 스텝에서 gold 도구와 일치한 호출 비율 | 선택 정확도 |
| Argument Validity Rate | 첫 호출에서 스키마 검증을 통과한 비율 | 스키마 혼동 측정 |
| Task Success Rate | 최종 결과가 판정 기준을 만족한 비율 | 종단 품질 |
| Input Tokens / Task | 태스크당 누적 입력 토큰 | 토큰 효율 |
| Prompt Cache Hit Rate | 캐시된 입력 토큰 비율 | 캐시 안정성 |
| Turns / Task, p95 Latency | 검색·재시도 턴 포함 | 지연 비용 |
| Ghost Tool Call Rate | 미존재·방출된 도구 호출 비율 | 동적 변경 대응 |

### 5-4. 검증 가설

- **H1 (토큰):** B, C, D의 태스크당 입력 토큰은 A 대비 60% 이상 줄어듭니다. 모니터링 서버의 거대 스키마가 상시 노출에서 빠지기 때문입니다.
- **H2 (정확도):** 혼동 쌍 태스크에서 D의 Selection Accuracy는 B보다 높습니다. 근거는 `tool_choice` 하드 제약과 접두사 기반 이름 분리입니다.
- **H3 (캐시):** B의 로컬 fallback 경로는 캐시 히트율이 A보다 **낮을 수 있습니다**. 발견마다 prefix가 바뀌기 때문입니다(PR #5143 리뷰 지적). 반면 네이티브 tool search 경로에서는 이 하락이 관측되지 않습니다.
- **H4 (장기 세션):** 30턴 이상 세션에서 C와 D는 활성 도구 수가 상한 이하로 유지됩니다. 따라서 후반 턴의 입력 토큰이 B보다 평탄합니다. 대신 방출된 도구 재로드 때문에 Turns/Task는 소폭 증가합니다.
- **H5 (동적 변경):** changed 통지를 포함한 D의 Ghost/스키마 불일치 호출률은 A보다 낮습니다. A는 changed를 로그에만 남기기 때문입니다.

**기각 조건:** 단발성 태스크(도구 1~2개 사용)에서 B, C, D의 p95 지연이 A보다 30% 이상 늘고 성공률 이득이 없다면, 이 구간에는 "도구 수 임계치 이하에서는 정적 큐레이션"이라는 라우팅 규칙을 적용합니다.

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **검색에 걸리지 않는 도구:** 설명문이 짧거나 도메인 약어만 쓴 도구는 BM25 검색에서 누락됩니다. 이 경우 선택 정확도의 상한은 모델이 아니라 **도구 설명 품질**이 정합니다.
- **자주 쓰는데 일찍 로드된 도구의 방출:** ADK의 BOUNDED는 로드 시점 기준으로 방출하므로, 세션 초반에 로드한 핵심 스킬이 먼저 밀려날 수 있습니다. LRU(최근 사용 기준)로 바꿀지는 직접 판단해야 합니다.
- **출력 스키마 드롭 이후의 해석 오류:** 16KB 상한으로 `response_json_schema`를 빼면, 모델은 결과 구조를 모른 채 응답을 파싱합니다. 중첩 필드를 잘못 읽는 오류가 생길 수 있습니다.
- **리프레시 간격 사이의 낡은 목록:** OpenManus식 5스텝 간격에서는 최대 4스텝 동안 제거된 도구가 목록에 남습니다. 이 구간의 호출 실패는 재시도로 흡수해야 합니다.
- **thinking 모드와 하드 제약의 충돌:** Anthropic thinking이 켜져 있으면 `tool_choice`의 `'required'`나 특정 도구 강제가 불가능합니다. 하이브리드 D의 ④가 무력화됩니다.

### 6-2. 프로덕션 체크리스트

1. **[ ] 도구 정의를 CI에서 정적 검증하는가?** 이름 중복, 인자 이름 패턴, 필수·선택 인자 순서, 단일 스키마 크기 상한을 배포 전에 fail-fast로 잡아야 합니다. SWE-agent의 `validate_arguments`와 중복명 `ValueError`, ADK의 16KB 상한을 참고합니다.
2. **[ ] 프롬프트 캐시 히트율을 도구 구성 변경과 함께 대시보드에 올렸는가?** 동적 노출을 도입하면 비용 절감 효과가 캐시 붕괴로 상쇄될 수 있으므로, 토큰 수와 캐시 히트율을 **함께** 관찰해야 합니다.
3. **[ ] 활성 도구 수에 상한이 있고, 방출을 모델에 알리는가?** 장기 세션에서는 `_UNLOADED_SKILL_NOTICE`처럼 방출 안내문을 남겨야 유령 도구 호출을 막을 수 있습니다.
4. **[ ] MCP 서버의 도구 변경(added/removed/changed)을 모두 감지·통지하는가?** changed를 로그에만 남기면 인자 스키마 불일치 오류가 원인 불명 실패로 나타납니다.
5. **[ ] 선택 실패 시 교정 경로가 있는가?** 검증 실패를 `ModelRetry` 같은 구조화된 피드백으로 돌려주고, 재시도 횟수에 상한을 둬 스텝 예산이 소진되는 루프를 막아야 합니다.

### 6-3. 남은 한계

- **캐시를 보존하는 동적 노출은 아직 열린 문제입니다.** PR #5143 리뷰에서 거론된 프록시 방식은 별도 논의로 분리되었습니다. 이 방식은 도구 정의를 고정한 채 단일 프록시 도구로 실제 도구를 디스패치합니다.
- 📌 **개발자 직접 근거:** 프록시 방식이 별도 이슈로 분리되었다는 사실은 PR #5143 리뷰 결정에서 확인한 것입니다.
- 🧠 **AI 코드 추론:** 프록시 방식은 캐시를 지키는 대신, 실제 도구의 인자 스키마가 프록시 뒤로 숨는 문제를 낳습니다. 프로바이더의 네이티브 strict 스키마 검증 이점도 잃을 가능성이 큽니다. 현재로서는 "캐시 안정성"과 "스키마 정밀도" 중 하나를 포기해야 하는 구조입니다.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "도구가 100개면 그냥 임베딩 검색으로 top-k만 넣으면 되지 않나요? 왜 이렇게 복잡하게 설계하죠?"

**모범 사고 흐름:**
1. **동의할 부분:** top-k 검색은 토큰 문제를 푸는 데 효과적입니다. PydanticAI도 `ToolSearch(strategy=callable)`로 임베딩 검색을 꽂을 수 있습니다.
2. **놓친 비용 ① 프롬프트 캐시:** 사용자 질의마다 top-k가 바뀌면 tool definition prefix가 매번 달라져 캐시가 깨집니다. PR #5143 리뷰가 지적한 바로 그 문제입니다. 토큰 수는 줄었는데 캐시 미스로 비용과 지연이 오히려 늘 수 있습니다.
3. **놓친 비용 ② 리콜 실패:** 첫 질의만으로 검색하면, 작업 도중에 필요해지는 도구를 놓칩니다. 그래서 "사전 top-k 주입"보다 "모델이 필요할 때 검색하는 도구(`search_tools`)"가 멀티스텝 작업에 더 견고합니다.
4. **결론:** 코어 도구는 고정 노출해 캐시를 지킵니다. 롱테일만 모델 주도로 검색하게 하고, 네이티브 tool search를 지원하는 프로바이더를 우선 씁니다. 이것이 정확도·토큰·캐시 세 축의 절충점입니다.

### Q2. "ADK는 왜 활성 스킬의 만료 기준을 시간이 아니라 `invocation_id`로 잡았을까요? 당신이라면 어떻게 하겠습니까?"

**모범 사고 흐름:**
1. **시간 기준의 문제:** 사용자 응답 속도에 따라 같은 작업도 만료 여부가 달라집니다. 동작이 비결정적이 되고 재현과 테스트가 어렵습니다.
2. **invocation 기준의 장점:** 한 사용자 턴 안의 멀티스텝은 같은 스킬을 계속 쓸 수 있어 정확도가 유지됩니다. 턴 경계에서 토큰이 회수됩니다. 의미적 작업 단위와 수명이 일치합니다.
3. **한계:** 사용자가 "아까 그거 다시" 식으로 턴을 넘겨 같은 작업을 이어가면 재로드 비용이 생깁니다. 그래서 ADK는 PERSISTENT와 BOUNDED를 함께 제공합니다. `run_live`에서는 아예 만료하지 않는데, 실시간 세션에는 턴 경계가 모호하기 때문으로 보입니다.
4. **내 선택:** 도메인 작업 패턴을 로그로 측정합니다. 같은 스킬이 다음 턴에 재사용되는 비율이 높으면 BOUNDED에 사용 시점 기준 방출(LRU)을 조합하고, 낮으면 EPHEMERAL을 씁니다. 판단 근거는 데이터여야 합니다.

### Q3. "SWE-agent처럼 도구를 적게 노출하고 `bash`에 위임하는 전략과, 전용 도구를 많이 두고 검색하는 전략 중 무엇이 낫습니까?"

**모범 사고 흐름:**
1. **bash 위임의 장점:** 도구 목록이 고정되어 캐시가 가장 안정적입니다. 선택 문제가 "어떤 도구냐"에서 "어떤 명령이냐"로 바뀌는데, 모델은 셸 명령에 대한 사전 지식이 풍부합니다.
2. **bash 위임의 비용:** 안전성과 관측성이 떨어집니다. SWE-agent가 `blocklist`, `blocklist_standalone`, `block_unless_regex`, `PAGER=cat`까지 둔 것은 범용 셸의 위험을 사후에 막으려는 시도입니다. 접두 문자열 기반이라 별칭이나 서브셸로 우회할 수 있습니다. 구조화된 인자 검증과 권한 분리도 어렵습니다.
3. **판단 기준:** 샌드박스 안에서 되돌릴 수 있는 작업(코드 수정, 테스트 실행)이면 bash 위임이 유리합니다. 외부 시스템에 부작용을 내는 작업(결제, 티켓 종료, 메시지 발송)이면 전용 도구로 스키마·권한·감사 로그를 강제해야 합니다.
4. **결론:** "부작용 반경"을 기준으로 나눕니다. 되돌릴 수 있는 영역은 범용 도구에, 되돌릴 수 없는 영역은 전용 도구와 검색에 맡기는 이원화가 현실적입니다.

### Q4. "MCP 서버가 런타임에 도구 스키마를 바꿨는데, 모델이 옛 스키마로 호출해 실패합니다. 어디서부터 고치겠습니까?"

**모범 사고 흐름:**
1. **감지 계층:** OpenManus는 added/removed만 모델에 통지하고 changed는 로그에만 남깁니다. 먼저 changed도 통지 대상에 넣고, 리프레시 간격(5스텝)을 줄일지 이벤트 기반 알림으로 바꿀지 결정합니다. 간격을 줄이면 `list_tools` 왕복 비용이 늘어나므로 트레이드오프를 따져야 합니다.
2. **노출 계층:** 바뀐 스키마는 다음 요청의 tool defs에 즉시 반영해야 합니다. 이때 prefix가 바뀌어 캐시가 깨지는 것은 정합성의 대가로 받아들입니다. ADK가 `revalidate_skills`를 기본으로 끈 것과 반대 방향의 선택이므로, 스키마 변경 빈도에 따라 정책을 고릅니다.
3. **교정 계층:** 검증 실패 시 최신 스키마를 포함한 교정 메시지를 `ModelRetry`류 경로로 돌려줍니다. 그러면 1회 재시도로 복구됩니다. 낡은 스키마 경고가 메모리에 쌓이지 않도록 최신 1건만 유지합니다.
4. **근본 대책:** 서버 계약 측면에서 도구 스키마에 버전을 붙이도록 요구합니다. 파괴적 변경은 새 도구 이름으로 내보내게 합니다. 런타임 대응보다 계약으로 막는 편이 운영 비용이 낮습니다.
