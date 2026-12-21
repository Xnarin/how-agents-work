---
chapter: "04"
chapter_title: "Tool Calling"
problem_id: "04-03"
title: "LLM이 실수하지 않는 도구 인터페이스(ACI)와 출력 포맷을 어떻게 설계하는가"
repos: [aider, swe-agent, openmanus, adk-python]
tags: [ACI, edit-format, error-as-observation, tool-schema, lint-reflection, context-budget]
---

# Chapter 04. Tool Calling — 문제 03. LLM이 실수하지 않는 도구 인터페이스(ACI)와 출력 포맷을 어떻게 설계하는가

> **핵심 질문:** 수십 개의 도구 중 적절한 도구를 어떻게 선택하는가?
> (이 절의 하위 질문: 도구를 골랐다면, LLM이 그 도구를 **틀리지 않게 호출**하고 **결과를 오해하지 않게 읽도록** 인터페이스를 어떻게 만들 것인가?)

## 1. 발생 상황 (Problem Statement)

도구 선택(04-01)이 맞아도 에이전트는 자주 실패합니다. 원인은 대개 도구 자체가 아니라 **도구와 LLM 사이의 인터페이스**, 즉 ACI(Agent-Computer Interface)에 있습니다. 사람이 쓰도록 만든 CLI나 API를 그대로 노출하면 아래 장애가 반복됩니다.

| 장애 유형 | 발생 조건 | 방치 시 결과 |
|---|---|---|
| **편집 포맷 붕괴** | LLM이 unified diff나 search/replace 블록의 공백·펜스·마커를 조금만 틀려도 파서가 블록을 인식하지 못함 | 편집 미적용 → 같은 편집 재시도 → 토큰 비용 증가, 사용자는 "AI가 말만 하고 안 고친다"고 느낌 |
| **대화형 프로세스 행(hang)** | `vim`, `less`, `git log`(페이저), `python` REPL처럼 입력을 기다리는 명령을 실행 | 명령 타임아웃까지 스텝 1개가 통째로 묶임 → 연속 타임아웃으로 에피소드 종료 |
| **출력 노이즈 폭주** | `pip install`의 진행 바, `tqdm` 출력, 수천 줄짜리 스택 트레이스 | 컨텍스트 창 오염, 핵심 오류 라인 희석, 비용 폭증 |
| **도구 오류의 예외 전파** | 깨진 JSON 인자, 존재하지 않는 도구 이름, 도구 내부 예외 | 루프가 크래시하거나, LLM이 실패 원인을 모른 채 같은 호출을 반복(Doom Loop) |
| **스키마 자체의 토큰 폭발** | MCP 서버가 자동 생성한 거대한 `outputSchema`, 장황한 도구 설명 | 도구 몇 개만 붙여도 모델 입력 한도 초과 → 요청 자체가 거절됨 |
| **히스토리 모방** | 이전 턴의 다른 포맷 출력이 대화에 남아 있음 | LLM이 시스템 프롬프트를 어기고 예전 포맷을 흉내 냄 → 파싱 실패 |

정리하면 ACI 설계에서 다뤄야 할 축은 네 가지입니다.

- **입력 축:** LLM이 생성하기 쉬운 호출·편집 포맷
- **환경 축:** 에이전트가 갇히지 않는 실행 환경
- **피드백 축:** 실패를 LLM이 고칠 수 있는 형태로 되돌려 주는 방식
- **예산 축:** 도구 정의와 출력이 컨텍스트를 잠식하지 않게 하는 상한

이 문서의 4개 레포는 각각 다른 축에 무게를 둡니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Aider — "모델별 편집 포맷 다형성 + 구조적 린트 피드백 반성 루프"

Aider는 네이티브 tool calling JSON 대신 **텍스트 편집 포맷**(`whole`, `diff`, `diff-fenced`, `editor-diff`, `editor-diff-fenced` 등)을 1급 ACI로 다룹니다. 편집이 적용된 뒤에는 린트 결과를 사람용 로그가 아니라 **LLM이 읽기 쉬운 구조적 컨텍스트**로 다시 넣어 줍니다.

**동작 흐름 ① 편집 포맷 선택**

`Coder.create(edit_format)` → `edit_format`이 None이면 `main_model.edit_format` 사용 → `coders.__all__`을 순회해 일치하는 Coder 서브클래스 인스턴스화(없으면 `UnknownEditFormat(valid_formats)`) → 포맷이 바뀌었으면 `done_messages`를 `summarizer.summarize_all`로 요약 → 파일·읽기 전용 파일·커밋 해시·비용·토큰 통계를 새 Coder로 이월

**동작 흐름 ② 린트 반성 루프**

편집 적용 → `Linter.lint(fname)` → `filename_to_lang`으로 언어 판별 → Python이면 `py_lint` = `basic_lint`(tree-sitter) + `lint_python_compile` + `flake8_lint`(치명 코드만) → `find_filenames_and_linenums`로 `file:line` 추출 → `tree_context(..., loi_pad=3, mark_lois=True)` 렌더링 → `"# Fix any errors below, if possible."` 메시지로 LLM 재질의(`num_reflections < max_reflections`)

**핵심 구현 디테일**

- **모델별 기본 포맷의 외부화:** `ModelSettings.edit_format: str = 'whole'`이 기본값이고, 모델마다 가장 잘 따르는 포맷을 설정으로 지정합니다. `EditBlockFencedCoder.edit_format = 'diff-fenced'`, `EditorEditBlockCoder.edit_format = 'editor-diff'`처럼 포맷 하나가 클래스 하나에 대응합니다.
- **CLI와 구현의 자동 동기화:** `edit_format_choices`는 argparse choices를 등록된 Coder 클래스에서 동적으로 수집합니다. 포맷을 추가해도 CLI 옵션 목록을 따로 고칠 필요가 없습니다.
- **펜스 관용성:** `all_fences`로 백틱 3개/4개, `<source>`, `<code>`, `<pre>`, `<codeblock>`, `<sourcecode>`를 모두 허용합니다. LLM이 어떤 펜스를 쓰든 받아 주는 **수용 측 관용(Postel's law)** 전략입니다.
- **포맷 전환 시 히스토리 정화:** `/model`이나 `/chat-mode` 명령은 `SwitchCoder` 예외로 전환을 트리거합니다. `code`↔`ask` 전환처럼 편집 포맷이 바뀌지 않는 경우에는 `summarize_from_coder=False`로 요약을 생략합니다. 모델 변경 시 사용자가 기본 포맷을 쓰고 있었다면 새 모델의 기본 포맷으로 따라갑니다.
- **치명 오류만 피드백:** `fatal = 'E9,F821,F823,F831,F406,F407,F701,F702,F704,F706'`, 즉 문법 오류와 미정의 이름 계열만 골라 보냅니다. 스타일 경고는 넣지 않으므로 LLM이 불필요한 리팩터링에 빠지지 않습니다.
- **구조적 오류 표시:** `TreeContext(loi_pad=3, mark_lois=True, line_number=True)`로 오류 라인 위아래 3줄과 상위 스코프(클래스·함수 헤더)를 함께 보여 주고, 오류 라인에는 █ 마커를 붙입니다.
- **언어별 예외 처리:** typescript는 tree-sitter 파서 문제로 `basic_lint`에서 제외됩니다(#1132). 외부 린트 명령은 `run_cmd_subprocess`로 실행하며, returncode가 0이면 결과를 무시합니다.
- **상한:** `max_reflections = 3`, `auto_lint = True`, `auto_test = False`

**실제 구현 코드**

- [base_coder.py (L77-L85)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L77-L85) — `all_fences`
- [base_coder.py (L97-L109)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L97-L109) — `num_reflections`, `max_reflections = 3`, `auto_lint`
- [base_coder.py (L124-L201)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L124-L201) — `Coder.create`
- [commands.py (L87-L112)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L87-L112) — `cmd_model`
- [commands.py (L191-L203)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L191-L203) — `cmd_chat_mode`
- [args.py (L43-L54)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L43-L54) — `edit_format_choices`
- [editblock_fenced_coder.py (L6-L10)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_fenced_coder.py#L6-L10) — `EditBlockFencedCoder`
- [linter.py (L82-L116)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L82-L116) — `Linter.lint`
- [linter.py (L118-L168)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L118-L168) — `py_lint` / `flake8_lint`
- [linter.py (L201-L269)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/linter.py#L201-L269) — `basic_lint` / `tree_context` / `traverse_tree`

**장점 / 단점 / 적용하기 좋은 상황**

- **장점:**
  - 모델 능력에 맞춘 포맷 선택으로 파싱 실패율을 낮춥니다.
  - 포맷 전환 시 옛 포맷 모방을 차단합니다.
  - 스코프 맥락이 붙은 치명 오류만 피드백하므로 수정 정확도가 높습니다.
  - 반성 상한으로 무한 루프를 막습니다.
- **단점:**
  - 텍스트 휴리스틱 파싱이라 포맷 변형마다 파서 회귀가 생깁니다(아래 PR #3828).
  - 포맷 전환 요약 과정에서 대화 세부 정보가 손실됩니다.
  - 외부 린터 출력이 `file:line` 형식이 아니면 라인 추출에 실패합니다.
  - 깊은 AST에서는 `RecursionError`로 린트가 건너뛰어질 수 있습니다.
- **적합한 상황:** 약한 모델을 포함해 여러 LLM을 지원해야 하고, 모델마다 네이티브 tool calling 품질 편차가 큰 코딩 에이전트

**설계 의도 분리**

- 📌 **개발자 직접 근거:**
  - `base_coder.py` L156-159 주석: *"If the edit format changes, we can't leave old ASSISTANT messages in the chat history. The old edit format will confused the new LLM. It may try and imitate it, disobeying the system prompt."*
  - `base_coder.py` L79 주석: 백틱 4개 펜스는 *"LLMs ignore and revert to triple-backtick, causing #2879"*
  - `args.py` L43-45 주석: *"Dynamically gather them from the registered coder classes so the list stays in sync if new formats are added."*
  - `linter.py` L202-204 docstring: *"Use tree-sitter to look for syntax errors, display them with tree context."*
  - `linter.py` L210 주석: *"Tree-sitter linter is not capable of working with typescript #1132"*
- 🧠 **AI 코드 추론:**
  - Aider는 edit_format을 "프롬프트 문구"가 아니라 **교체 가능한 ACI 모듈**로 취급합니다. 모델별로 실증한 결과를 설정(`ModelSettings`)으로 외부화해, 코드 변경 없이 튜닝할 수 있게 했습니다.
  - compile 트레이스백에서 `# USE TRACEBACK BELOW HERE` 마커 이전 프레임을 잘라 aider 내부 스택을 숨깁니다. LLM에는 사용자 코드에 관한 프레임만 보이도록 **출력을 큐레이션**하는 것입니다.
  - 언어나 린터와 무관하게 피드백을 "오류 텍스트 + 구조적 코드 맥락"으로 정규화합니다. 그래서 반성 프롬프트 형식이 하나로 유지됩니다.
  - `SwitchCoder`를 예외로 구현했기 때문에, 명령 처리 깊은 곳에서도 메인 루프로 즉시 제어권을 넘겨 Coder를 교체할 수 있습니다.

---

### 해결 방식 B. SWE-agent — "갇히지 않는 셸 환경 + 단일 정의에서 스키마·문서 자동 생성"

SWE-agent는 **환경 자체를 에이전트 친화적으로 개조**합니다. 대화형 명령은 실행 전에 차단하고, 페이저와 진행 바는 환경 변수로 무력화합니다. 도구는 YAML 번들 하나로 정의하고, 여기서 function-calling 스키마와 텍스트 문서를 모두 생성합니다.

**동작 흐름**

`ToolConfig.commands` 수집(`enable_bash_tool`이면 `BASH_COMMAND` 추가 → 각 `Bundle.commands`에서 `hidden_tools` 제외 → 이름 중복 시 출처 파일을 포함한 `ValueError`) → `Command.validate_arguments`로 정적 검증 → `get_function_calling_tool()`로 OpenAI 함수 스키마 생성(function-calling 파서가 아니면 `generate_command_docs`로 `{{command_docs}}`를 만들어 시스템 프롬프트에 주입) → 액션 실행 전 `blocklist` / `blocklist_standalone` / `block_unless_regex` 검사 → 차단 시 `blocklist_error_template`으로 "not supported" 피드백

**핵심 구현 디테일**

- **접두 일치 차단:** `blocklist = ['vim','vi','emacs','nano','nohup','gdb','less','tail -f','python -m venv','make']`
- **단독 실행 차단:** `blocklist_standalone = ['python','python3','ipython','bash','sh',...,'su']`. `python script.py`는 허용하지만 인자 없는 `python`(REPL 진입)은 막습니다.
- **조건부 허용:** `block_unless_regex = {'radare2': ..., 'r2': ...}`. `-c` 옵션으로 비대화형 실행할 때만 허용합니다.
- **환경 변수로 출력 정리:** `env_variables = {PAGER: cat, MANPAGER: cat, LESS: -R, PIP_PROGRESS_BAR: off, TQDM_DISABLE: 1, GIT_PAGER: cat}`
- **정의 시점 검증:** `validate_arguments`는 다음을 확인합니다.
  - 필수 인자가 선택 인자 뒤에 오는지
  - 인자 이름 중복
  - `ARGUMENT_NAME_PATTERN = r'[a-zA-Z_][a-zA-Z0-9_-]*'` 일치
  - `invoke_format`의 키와 인자 목록이 일치하는지
- **스키마 변환:** `{type: function, parameters: {properties, required, enum}}` 형태로 변환하고, `enum`까지 스키마로 내려 줍니다.
- **종료 명령:** `submit_command = 'submit'`

**실제 구현 코드**

- [tools.py (L29-L72)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L29-L72) — `ToolFilterConfig`
- [tools.py (L94-L104)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L94-L104) — `ToolConfig.env_variables`
- [tools.py (L167-L224)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L167-L224) — `commands` / `tools` / `model_post_init`
- [bundle.py (L17-L57)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/bundle.py#L17-L57) — `Bundle`, `hidden_tools`
- [commands.py (L133-L205)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L133-L205) — `get_function_calling_tool` / `validate_arguments`
- [commands.py (L209-L223)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L209-L223) — `BASH_COMMAND`

**장점 / 단점 / 적용하기 좋은 상황**

- **장점:**
  - 행(hang)과 타임아웃을 실행 전에 차단합니다.
  - 도구 정의 버그를 런타임이 아니라 설정 로드 시점에 잡습니다.
  - function calling 모델과 텍스트 파서 모델을 같은 도구 세트로 지원합니다.
  - `hidden_tools`로 노출 도구 수를 줄여 토큰을 절약합니다.
- **단점:**
  - 접두 문자열 기반이라 별칭이나 서브셸(`sh -c "vim ..."`, `alias`)로 우회할 수 있습니다.
  - `make` 같은 정당한 빌드 명령까지 막힙니다.
  - 동적 도구 검색 없이 정적 목록 전체를 노출합니다.
- **적합한 상황:** 샌드박스 컨테이너에서 셸 기반으로 저장소를 탐색·수정하는 코딩 에이전트

**설계 의도 분리**

- 📌 **개발자 직접 근거:**
  - `ToolFilterConfig` docstring: *"Filter out commands that are blocked by the environment (for example interactive commands like `vim`)."*
  - `parsing.py` 모듈 docstring: *"If you do not use the FunctionCallingParser, you need to include documentation about the available tools in your system prompt ... {{command_docs}}"* (docstring에 #1130 참조가 있음)
  - `agents.py` `command_cancelled_timeout_template`: *"A common source of this error is if the command is interactive or requires user input"*. 블록리스트 밖의 대화형 명령이 타임아웃 원인이라는 것을 개발자가 인지하고, 오류 메시지에 원인 힌트를 넣어 두었습니다.
  - 해당 메커니즘의 Issue/PR 논의는 수집된 데이터에 명시적 언급이 없습니다.
- 🧠 **AI 코드 추론:**
  - `PAGER=cat` 같은 환경 변수 주입은 도구 래퍼를 새로 만들지 않고도 git/man 출력 전체를 비대화형으로 만드는 **가장 저비용의 ACI 개선**입니다.
  - 하나의 `Command` 정의에서 스키마와 문서를 모두 생성하므로 "스키마와 설명이 서로 어긋나는" 드리프트가 구조적으로 생기지 않습니다. Aider의 `edit_format_choices` 동적 수집과 같은 철학, 즉 **단일 진실 소스**입니다.
  - 차단 후 "not supported" 메시지를 돌려주는 것은 예외로 루프를 끊지 않고, 다른 접근을 쓰라는 신호로 바꾸는 피드백 설계입니다.

---

### 해결 방식 C. OpenManus — "도구 오류를 예외 대신 관찰(Observation) 문자열로 되돌리는 자기 교정"

OpenManus는 환경을 고치기보다 **실패의 전달 방식**을 바꿉니다. 형식 오류, 알 수 없는 도구, 깨진 JSON, 도구 내부 예외를 모두 `Error: ...` 문자열로 변환해 tool 메시지로 메모리에 넣습니다. 다음 think 단계에서 LLM이 그 오류를 보고 스스로 고치도록 하는 방식입니다.

**동작 흐름**

`act` → `self.tool_calls`를 순회하며 `execute_tool(command)` 순차 호출 → 각 오류 분기를 문자열로 변환
- 이름 누락: `'Error: Invalid command format'`
- `tool_map`에 없음: `Error: Unknown tool`
- `json.loads(arguments or '{}')`에서 `JSONDecodeError`: "Invalid JSON format" 오류 문자열
- 도구 실행 예외: 오류 문자열로 변환

→ 성공 시 ``"Observed output of cmd `name` executed:"`` 형식으로 포맷 → `max_observe`가 있으면 절단 → `Message.tool_message(tool_call_id=...)`로 메모리에 추가 → `base64_image`는 `_current_base64_image`에 저장했다가 user 메시지로 일괄 추가

**핵심 구현 디테일**

- **호출 강제 위반은 예외로 처리:** `tool_choices == REQUIRED`인데 호출이 없으면 `ValueError(TOOL_CALL_REQUIRED)`를 던집니다(`TOOL_CALL_REQUIRED = 'Tool calls required but none provided'`). 오류를 모두 관찰로 내리는 것은 아니고, **프레임워크 계약 위반**은 예외로 남깁니다.
- **관찰 상한:** `max_observe: Optional[Union[int, bool]] = None`(기본은 무제한)
- **도구 선택 기본값:** `tool_choices = ToolChoice.AUTO`
- **종료 도구:** `special_tool_names = [Terminate().name]`
- **스키마 수준 ACI:** `SandboxBrowserTool.parameters`는 하나의 도구 안에 `action` enum을 두고, action별 필수 인자를 `dependencies`로 명시합니다. 실행 시점에는 `execute`가 action별 필수 인자 누락을 `fail_response`로 명확하게 반환합니다.
- **멀티모달 분리:** 이미지 결과는 tool 메시지가 아니라 별도 user 메시지로 넣습니다. tool 메시지에 이미지를 받지 못하는 API 제약을 회피하는 방식입니다.

**실제 구현 코드**

- [toolcall.py (L131-L172)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/toolcall.py#L131-L172) — `ToolCallAgent.act`
- [toolcall.py (L174-L216)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/agent/toolcall.py#L174-L216) — `ToolCallAgent.execute_tool`
- [sb_browser_tool.py (L41-L127)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/sandbox/sb_browser_tool.py#L41-L127) — `SandboxBrowserTool.parameters`
- [sb_browser_tool.py (L313-L320)](https://github.com/FoundationAgents/OpenManus/blob/3309bf4e416fb1c74b008f3e86494439a31bad53/app/tool/sandbox/sb_browser_tool.py#L313-L320) — `SandboxBrowserTool.execute` 필수 인자 검증

**장점 / 단점 / 적용하기 좋은 상황**

- **장점:**
  - 도구 실패가 루프를 끊지 않고 LLM 피드백으로 전환됩니다.
  - `tool_call_id`를 정확히 매칭해 OpenAI 메시지 무결성을 유지합니다.
  - 관찰 상한으로 컨텍스트 폭주를 막을 수 있습니다.
  - enum과 dependencies로 도구 수를 줄여 선택 공간을 좁힙니다.
- **단점:**
  - JSON 오류 메시지에 스키마 힌트나 기대 형식이 없어 교정 정보가 부족합니다.
  - 일시적 인프라 오류와 논리 오류를 같은 `Error:` 접두로 처리해 구분하지 않습니다.
  - 다중 tool_call을 순차로 실행합니다.
  - `max_observe` 절단이 오류 꼬리(가장 중요한 마지막 라인)를 잘라낼 수 있습니다.
- **적합한 상황:** 모델이 가끔 잘못된 인자를 내더라도 다음 턴에 스스로 고칠 수 있는, tool calling 능력이 강한 모델 환경

**설계 의도 분리**

- 📌 **개발자 직접 근거:**
  - `execute_tool` docstring: *"Execute a single tool call with robust error handling"*
  - `sb_browser_tool.py` 설명: *"Each action requires specific parameters as defined in the tool's dependencies"*
  - [PR #864](https://github.com/FoundationAgents/OpenManus/pull/864): *"the gpt4o and claude3 maybe max token desc this patch simple the prompt"*. 도구 설명 길이가 모델의 도구 설명 최대 길이를 넘을 수 있어 단순화했습니다.
- 🧠 **AI 코드 추론:**
  - 오류를 예외로 올리지 않고 관찰로 내리는 것은 **ReAct 루프의 연속성을 최우선**으로 두고 복구 판단을 LLM에 위임한 설계입니다.
  - 같은 잘못된 호출이 반복되면 오류 관찰만 쌓입니다. 특히 assistant content가 비어 있으면 중복 응답 기반 `is_stuck`으로도 잡히지 않는 Doom Loop 위험이 있습니다.
  - action enum과 `dependencies`를 한 도구에 묶는 것은 "도구 선택 문제"를 "인자 조합 검증 문제"로 옮긴 트레이드오프입니다. 그래서 검증 로직(`execute` 내부 체크)이 도구 안으로 들어갔습니다.

---

### 해결 방식 D. Google ADK (Python) — "도구 컨텍스트 예산: 스킬 지연 노출·수명주기 상한·MCP 스키마 크기 상한"

ADK는 ACI의 **예산 축**을 다룹니다. 도구 정의가 많아지거나 커지면 모델은 혼란스러워지고, 극단적인 경우 요청 자체가 입력 한도를 넘습니다. ADK는 이를 노출 방식과 수명주기, 크기 상한으로 관리합니다.

**동작 흐름**

1. **LAZY 모드:** 모델이 `list_skills`/`search_skills`를 호출 → `load_skill` → 활성 스킬명을 state 키 `_adk_activated_skill_{agent}`에 기록. 수명주기 메타는 별도 키 `_adk_skill_meta_{agent}`에 저장(`activated_in` = invocation_id)
2. **만료 판정:** `_is_expired`는 EPHEMERAL 스킬을 다른 invocation이 조회하면 만료로 처리합니다(`run_live`에서는 만료 없음).
3. **상한 방출:** BOUNDED 스킬이 상한을 넘으면 가장 오래전에 로드된 BOUNDED 스킬을 방출하고, 그 자리를 `_UNLOADED_SKILL_NOTICE`로 대체합니다.
4. **MCP 스키마 상한:** 직렬화한 `outputSchema`가 `_MAX_RESPONSE_JSON_SCHEMA_LENGTH`를 넘으면 `response_json_schema`를 보내지 않습니다. 경고는 LRU(최대 1024개)로 중복을 억제합니다.

**핵심 구현 디테일**

- `_DEFAULT_MAX_ACTIVE_SKILLS = 5`, `_DEFAULT_SCRIPT_TIMEOUT = 300`
- `_MAX_SKILL_PAYLOAD_BYTES = 16 MB`, `_MAX_GENERATED_ARTIFACT_BYTES = 5 MiB`, `_MAX_GENERATED_ARTIFACTS_COUNT = 50`
- `_MAX_RESPONSE_JSON_SCHEMA_LENGTH = 16 * 1024`(16KB), `_MAX_WARNED_OUTPUT_SCHEMA_DROPS = 1024`
- `SkillLifecycleConfig.revalidate_skills = False`(기본값)
- **노출 방식 선택:** EAGER는 카탈로그를 시스템 지시문에 XML로 주입하고, LAZY는 탐색 도구 호출로만 노출합니다.
- **수명주기 3종:** PERSISTENT(계속 유지), BOUNDED(LRU 상한), EPHEMERAL(invocation 단위)

**실제 구현 코드**

- [skill_toolset.py (L107-L156)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L107-L156) — `SkillLifecycleMode`
- [skill_toolset.py (L159-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L159-L231) — `SkillLifecycleConfig` / `_is_expired`
- [skill_toolset.py (L234-L251)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/skill_toolset.py#L234-L251) — `SkillDiscoveryMode`
- [mcp_tool.py (L80-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/tools/mcp_tool/mcp_tool.py#L80-L93) — `_MAX_RESPONSE_JSON_SCHEMA_LENGTH`

**장점 / 단점 / 적용하기 좋은 상황**

- **장점:**
  - 탐색 턴 비용(LAZY)과 프롬프트 토큰 비용(EAGER)을 상황에 따라 맞바꿀 수 있습니다.
  - 언로드된 스킬을 명시적 안내문으로 대체해, 모델이 사라진 도구를 계속 호출하는 실수를 줄입니다.
  - 스키마 크기 상한으로 입력 한도 초과라는 치명적 실패를 막습니다.
- **단점:**
  - LAZY 모드는 첫 `load_skill` 전에 모델 턴이 하나 더 필요합니다.
  - `revalidate_skills`를 켜면 턴마다 레지스트리 조회가 발생하고 프롬프트 캐시가 무효화됩니다.
  - 스키마가 드롭되면 모델이 출력 구조를 모르게 됩니다.
- **적합한 상황:** 수십 개의 스킬과 MCP 서버를 한 에이전트에 붙이면서도 컨텍스트 창과 캐시 효율을 유지해야 할 때

**설계 의도 분리**

- 📌 **개발자 직접 근거:**
  - `mcp_tool.py` 주석: *"Server-generated schemas reach about 70,000 characters and Gemini expands each $ref when tokenizing, so eighteen such tools exceeded its 1,048,576-token input limit."* 16KB 상한이 실제 장애에서 나온 수치라는 직접 증거입니다.
  - LAZY docstring: *"Costs a model turn before the first load_skill, and keeps the system instruction free of skill names. Preferable for a large or changing catalog."*
  - `revalidate_skills` 설명: *"Off by default: a registry lookup per active skill per turn, and re-stating one invalidates the prompt cache."*
  - `_skill_lifecycle_state_key` docstring: *"Deliberately not under the _adk_activated_skill_ prefix: consumers elsewhere scan for that prefix"*
  - Issue/PR 논의는 수집된 데이터에 명시적 언급이 없습니다.
- 🧠 **AI 코드 추론:**
  - 활성 스킬을 세션 state에 두었기 때문에 세션을 재개해도 로드된 도구 집합이 복원됩니다. Progressive disclosure를 상태 관리와 결합한 설계입니다.
  - EPHEMERAL 만료 기준을 시간이 아닌 `invocation_id`로 잡았습니다. 한 사용자 턴 안의 여러 모델 스텝이 같은 스킬을 공유할 수 있도록, 정확도와 토큰 회수 사이에서 균형을 잡은 것입니다.
  - `_UNLOADED_SKILL_NOTICE`는 "도구가 조용히 사라지는" 상황을 "도구가 사라졌다는 사실을 알리는" 상황으로 바꿉니다. 사라진 도구의 반복 호출(환각 호출)을 줄이는 ACI 장치입니다.

---

## 3. Issue · PR 의사결정 과정 추적

수집된 실제 PR은 두 건입니다. 하나는 Aider의 **출력 포맷 파서** 문제이고, 다른 하나는 OpenManus의 **도구 설명 길이** 문제입니다. 둘 다 "LLM과 도구 사이의 계약"이 모델이나 포맷 변화로 깨진 사례입니다.

```mermaid
flowchart LR
  A["Issue #3785 #3811 #3793: diff-fenced 편집 블록이 명령으로 오인식"] --> B["한계: SEARCH 마커를 펜스 바로 다음 줄에서만 검사"]
  B --> C["원인: diff-fenced는 펜스 다음 줄에 파일명이 오므로 마커가 두 줄 아래"]
  C --> D["PR #3828: 한 줄 더 검사하도록 수정"]
  D --> E["남은 한계: 포맷별 레이아웃 가정에 의존하는 휴리스틱 파서"]
  F["Issue #787: 브라우저 도구 설명 최대 길이 초과"] --> G["한계: gpt4o/claude3 도구 설명 길이 제한"]
  G --> H["PR #864: 설명 프롬프트 단순화, LGTM"]
  H --> I["남은 한계: 설명 길이와 정보량의 트레이드오프"]
```

### Aider PR #3828 — diff-fenced 모드 편집 블록 감지 수정

- 링크: [Aider-AI/aider PR #3828](https://github.com/Aider-AI/aider/pull/3828)
- 📌 **개발자 직접 근거:**
  - diff-fenced 모드에서 편집 블록이 명령으로 잘못 인식되는 문제가 #3785, #3811, #3793으로 반복 보고되었습니다.
  - 원인은 `<<<<<<< SEARCH` 매칭이 펜스 바로 다음 줄만 검사했는데, diff-fenced 포맷에서는 이 마커가 펜스로부터 두 줄 아래에 위치한다는 점이었습니다.
  - 한 줄을 더 검사하도록 수정해 해결했습니다.
- 🧠 **AI 코드 추론:**
  - 이 버그는 **텍스트 기반 ACI의 구조적 비용**을 보여 줍니다. 포맷을 하나 추가할 때마다 "마커가 몇 번째 줄에 오는가" 같은 레이아웃 가정이 파서 곳곳에 퍼집니다. 같은 문제가 세 개의 서로 다른 Issue로 들어왔다는 점에서, 파서 실패가 사용자에게는 "원인 불명의 이상 동작"으로 보였다는 것도 알 수 있습니다.
  - 근본적인 해결책은 포맷별 fixture 기반 파서 회귀 테스트이지만, 수집된 데이터에서 그런 방향의 논의는 확인되지 않습니다.
  - 이 맥락은 `all_fences`를 관용적으로 넓게 받는 설계, 그리고 백틱 4개 펜스를 LLM이 무시하고 3개로 되돌아가는 문제(#2879, 코드 주석)와 이어집니다. **"LLM에게 강제하는 포맷"보다 "LLM이 자연스럽게 내는 포맷을 받아 주는 파서"가 더 견고하다**는 것이 Aider가 경험으로 배운 원칙으로 보입니다.

### OpenManus PR #864 — 브라우저 도구 설명 단순화

- 링크: [FoundationAgents/OpenManus PR #864](https://github.com/FoundationAgents/OpenManus/pull/864)
- 📌 **개발자 직접 근거:** 브라우저 도구 설명이 gpt4o/claude3의 도구 설명 최대 길이를 넘을 수 있었습니다(#787). PR 본문은 *"the gpt4o and claude3 maybe max token desc this patch simple the prompt"*이며, 설명을 단순화하는 방향으로 LGTM 승인되었습니다.
- 🧠 **AI 코드 추론:**
  - ADK의 MCP 16KB 스키마 상한과 같은 계열의 문제입니다. 도구 메타데이터 자체가 예산을 잡아먹습니다.
  - 다만 OpenManus는 사람이 설명을 줄이는 **수동 대응**이었고, ADK는 크기 임계값으로 **자동 드롭**하는 차이가 있습니다.
  - 설명을 줄이면 action별 사용법 정보가 사라지므로, `dependencies` 스키마와 `execute`의 필수 인자 검증(`fail_response`)이 그 정보 손실을 런타임 피드백으로 보완하는 구조가 됩니다.

### SWE-agent / ADK — PR 데이터 부족 시 추가 조사 키워드

SWE-agent의 블록리스트와 ADK의 스킬 수명주기는 수집된 Issue/PR 근거가 없습니다. 다음 키워드로 추가 조사할 것을 권합니다.

- SWE-agent: `blocklist`, `interactive command timeout`, `PAGER`, `command_docs function calling`, `hidden_tools`
- ADK: `output schema too large`, `$ref token`, `max_active_skills`, `skill unload notice`, `prompt cache invalidation`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Aider | SWE-agent | OpenManus | Google ADK |
|---|---|---|---|---|
| 핵심 메커니즘 | 모델별 edit_format 다형성 + tree-sitter/compile/flake8 린트를 TreeContext로 피드백 | 대화형 명령 블록리스트 + 페이저 무력화 env + YAML 번들에서 스키마·문서 자동 생성 | 모든 도구 오류를 `Error:` 관찰 문자열로 변환 + enum/dependencies 스키마 | LAZY/EAGER 스킬 노출, BOUNDED LRU 방출, MCP 스키마 16KB 상한 |
| 판단 기준 / 트리거 | `ModelSettings.edit_format`, 린트 returncode/치명 코드, `num_reflections < 3` | 명령 접두/단독 일치, `block_unless_regex`, 설정 로드 시 인자 검증 | 이름 누락 / `tool_map` 미존재 / `JSONDecodeError` / 실행 예외 | 활성 스킬 수 > `max_active_skills`(5), invocation_id 변경, 스키마 길이 > 16KB |
| 처리 시점 | 편집 **후**(린트), 포맷 전환 **시**(요약) | 정의 로드 **시**(검증) + 실행 **전**(차단) | 실행 **중/후**(예외 포착) | 프롬프트 구성 **전**(노출·드롭) |
| 원본 재참조 가능 여부 | 파일은 git 커밋으로 복구 가능. 포맷 전환 시 요약된 히스토리는 원본 손실 | 차단된 명령은 실행되지 않으므로 대체 명령 필요 | 오류 원문은 보존. 단 `max_observe` 절단 시 꼬리 손실 | 방출된 스킬은 `load_skill`로 재로드 가능. 드롭된 스키마는 모델에 전달되지 않음 |
| 추가 LLM 호출 비용 | 반성 최대 3회 + 포맷 전환 시 요약 호출 | 거의 없음(정적 차단). 차단 피드백 후 재시도 1 턴 | 오류 관찰 후 LLM 재시도 턴(상한 없음, Doom Loop 위험) | LAZY 모드는 첫 `load_skill` 전 탐색 턴 +1. EAGER는 0 |
| 주로 방어하는 ACI 축 | 입력 축(편집 포맷) + 피드백 축(린트) | 환경 축(행·노이즈) + 입력 축(스키마 드리프트 방지) | 피드백 축(오류의 관찰화) | 예산 축(도구 정의·스키마 크기) |
| 대표 실패 모드 | 포맷별 레이아웃 가정에 기댄 파서 회귀(PR #3828) | 별칭/서브셸 우회, `make` 같은 정당한 명령 과차단 | 교정 힌트 없는 오류 반복, 일시 오류와 논리 오류 미구분 | 스키마 드롭 후 출력 구조 불명, LAZY 탐색 턴 지연 |
| 구현 복잡도 | 높음(포맷마다 Coder 클래스 + 파서 + 프롬프트) | 중간(설정 중심, 코드 변경 적음) | 낮음(`execute_tool` 하나에 집중) | 중간~높음(state 키, 수명주기, 만료 로직) |
| 모델 의존성 | 약한 모델까지 포괄(모델별 포맷 튜닝) | 모델 무관(환경 레벨) | 강한 tool calling 모델에 유리 | 모델 무관. 단 입력 한도·캐시 정책에 민감 |

### If-Then 아키텍처 선택 가이드

- **If** 지원해야 할 모델이 여러 개이고, 그중 일부가 네이티브 tool calling JSON을 자주 깨뜨린다면
  → **Then** Aider식 **모델별 편집 포맷 외부화**(`ModelSettings.edit_format`)를 먼저 도입합니다. 포맷은 프롬프트 문구가 아니라 교체 가능한 모듈로 다룹니다. 포맷을 추가할 때마다 **fixture 기반 파서 회귀 테스트**를 반드시 함께 추가합니다(PR #3828의 교훈).
- **If** 에이전트가 셸이나 컨테이너에서 임의 명령을 실행한다면
  → **Then** SWE-agent식 **환경 변수 무력화**(`PAGER=cat`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1`)를 0순위로 적용합니다. 비용 대비 효과가 가장 큽니다. 블록리스트는 그다음 방어선으로 두되, 우회 가능성이 있으므로 **명령 타임아웃 + 원인 힌트 메시지**를 최종 방어선으로 함께 둡니다.
- **If** 도구 실패 때문에 루프가 자주 크래시한다면
  → **Then** OpenManus식 **오류의 관찰화**를 적용합니다. 다만 오류 문자열에 ① 기대 스키마 요약 ② 오류 분류(일시/논리/계약 위반) ③ 동일 실패 반복 횟수를 함께 넣어 교정 정보를 보강합니다. 프레임워크 계약 위반(예: `TOOL_CALL_REQUIRED`)은 예외로 남겨 두는 경계선을 지킵니다.
- **If** MCP 서버나 스킬을 수십 개 붙여야 하고, 카탈로그가 자주 바뀐다면
  → **Then** ADK식 **LAZY 노출 + BOUNDED 상한 + 스키마 크기 상한**을 적용합니다. 카탈로그가 작고 고정되어 있으며 프롬프트 캐시 적중률이 중요하다면 EAGER를 선택합니다.
- **If** 편집 결과의 정확성이 핵심 지표(코드 수정, 설정 변경)라면
  → **Then** Aider식 **치명 오류만 + 구조적 맥락** 린트 반성을 추가하고, 반성 횟수 상한(예: 3회)을 반드시 둡니다.
- **If** 위 조건 중 둘 이상에 해당한다면(대부분의 프로덕션 환경)
  → **Then** 네 축을 계층적으로 쌓는 하이브리드를 택합니다. **환경(SWE-agent) → 입력(Aider) → 피드백(OpenManus+보강) → 예산(ADK)** 순서로, 비용이 낮고 효과가 확실한 것부터 적용합니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 실전 도메인 시나리오

**"사내 모노레포 버그 수정 에이전트"**를 가정합니다.

- 저장소: Python + TypeScript 혼합 모노레포(약 5만 파일)
- 입력: Jira 티켓(재현 절차 + 기대 동작)
- 도구:
  - 셸(컨테이너 샌드박스)
  - 파일 편집
  - 사내 MCP 서버 6개(로그 검색, 피처 플래그 조회, 배포 이력, DB 스키마 조회, 메트릭 대시보드, 문서 검색). 도구는 총 약 40개입니다.
- 모델: 상위 상용 모델 1종(강), 중형 모델 1종(중), 사내 호스팅 오픈 모델 1종(약)
- 현재 관찰되는 증상:
  - 약 모델에서 편집 미적용 비율이 높습니다.
  - `git log` 페이저와 `python` REPL 진입으로 타임아웃이 납니다.
  - DB 스키마 MCP 도구의 자동 생성 `outputSchema`가 거대해 요청이 간헐적으로 거절됩니다.

### 실험군 설계

| 실험군 | 구성 | 의도 |
|---|---|---|
| **A. Baseline** | 네이티브 tool calling JSON 편집 + raw 셸 + 도구 예외 시 스텝 실패 처리(오류 원문 그대로) + MCP 도구 40개 전량 EAGER 노출 + 스키마 무제한 | 현재 상태 재현 |
| **B. 환경·스키마 중심 (SWE-agent형)** | A + 페이저/진행 바 env 무력화 + 대화형 명령 블록리스트 + 단일 정의 YAML에서 스키마·문서 생성 + 차단 시 "not supported, 대안: ..." 피드백 | 환경 축 효과 분리 측정 |
| **C. 포맷·반성 중심 (Aider형)** | A + 모델별 편집 포맷(강: 네이티브 JSON, 중: `diff`, 약: `whole` 또는 `diff-fenced`) + 관용 펜스 파서 + 치명 린트만 TreeContext 피드백(`max_reflections=3`) | 입력·피드백 축 효과 분리 측정 |
| **D. 하이브리드** | B + C + 오류 관찰화(오류 분류·기대 스키마 요약·반복 횟수 포함) + 동일 실패 3회 시 강제 전략 전환 프롬프트 + MCP LAZY 노출·BOUNDED(5)·스키마 16KB 상한 + 관찰 절단 시 **머리+꼬리 보존** | 네 축 결합의 상호작용 측정 |

### 실험 프로토콜

- **과제 세트:** 과거에 해결된 티켓 200개를 재현 가능한 컨테이너 스냅샷으로 고정합니다. 정답은 숨겨 둔 회귀 테스트입니다.
- **반복:** 실험군 4 × 모델 3 × 시드 3 = 36개 조건이며, 조건마다 200 과제를 돌립니다.
- **동일 예산:** 에피소드당 최대 40 스텝, 명령 타임아웃 60초, 토큰 상한을 동일하게 둡니다.
- **로깅:** 스텝마다 `(tool_name, args_hash, outcome_class, tokens_in/out, latency)`를 구조화 로그로 남겨, 사후에 실패 원인을 분류할 수 있게 합니다.

### 측정 지표

| 지표 | 정의 | 대응 ACI 축 |
|---|---|---|
| **Resolve Rate** | 숨김 회귀 테스트를 통과한 과제 비율 | 종합 |
| **Edit Apply Failure Rate** | 편집 시도 중 파서가 인식하지 못했거나 적용에 실패한 비율 | 입력 |
| **Hang/Timeout per Episode** | 에피소드당 명령 타임아웃 횟수 | 환경 |
| **Doom Loop Rate** | 동일 `(tool_name, args_hash)` 실패가 3회 이상 연속된 에피소드 비율 | 피드백 |
| **Self-Correction Rate** | 도구 오류 직후 1~2턴 안에 정상 호출로 회복한 비율 | 피드백 |
| **Tool-Schema Token Share** | 입력 토큰 중 도구 정의·스키마가 차지하는 비율 | 예산 |
| **Request Rejection Count** | 입력 한도 초과로 거절된 요청 수 | 예산 |
| **Cost per Resolved Task** | 해결 과제 1건당 총 토큰 비용 | 종합 |

### 검증 가설

- **H1 (환경 축):** B는 A 대비 Hang/Timeout per Episode를 70% 이상 줄이고, 이 효과는 **모델 강도와 무관**하게 나타납니다.
  - 근거: env 무력화와 블록리스트는 모델이 아니라 환경을 바꾸기 때문입니다.
- **H2 (입력 축):** C는 **약 모델**에서 Edit Apply Failure Rate를 크게 줄입니다. 반면 강 모델에서는 A와 차이가 작습니다.
  - 측정 방법: 모델 강도 × 포맷 상호작용이 유의한지 검정합니다.
- **H3 (피드백 축):** D의 "보강된 오류 관찰"은 OpenManus식 단순 `Error:` 문자열보다 Self-Correction Rate를 높이고 Doom Loop Rate를 낮춥니다.
  - 분리 측정: D에서 오류 메시지 보강만 끈 ablation(D−)을 추가로 돌려 효과를 분리합니다.
- **H4 (예산 축):** D는 Request Rejection Count를 0으로 만들고 Tool-Schema Token Share를 A 대비 절반 이하로 낮춥니다.
  - 측정 방법: 대신 LAZY 탐색 턴 증가로 늘어나는 지연을 함께 측정하고, Cost per Resolved Task가 순감소하는지 확인합니다.
- **H5 (상호작용):** D의 Resolve Rate 향상폭은 B와 C 향상폭의 단순 합보다 작을 수 있습니다(효과 중첩).
  - 예시: 환경 개선으로 타임아웃이 줄면 반성 루프가 고칠 오류 자체가 줄어듭니다. 따라서 축별 ablation으로 **한계 기여도**를 계산해, 비용 대비 효과가 낮은 계층은 제거를 검토합니다.

---

## 6. 적용 조건 및 남은 한계

### 엣지 케이스

- **블록리스트 우회:**
  - `sh -c "vim file"`, `alias`, `env python`, `bash -lc`, `xargs` 경유 실행은 접두 문자열 매칭을 빠져나갑니다.
  - 🧠 **AI 코드 추론:** SWE-agent의 `blocklist_standalone`은 "인자 없는 단독 실행"만 막으므로 래핑된 실행은 잡지 못합니다. 결국 **명령 타임아웃 + 원인 힌트 메시지**(`command_cancelled_timeout_template`)가 최종 방어선입니다.
- **관찰 절단의 꼬리 손실:**
  - Python 트레이스백은 결정적 정보가 **마지막 줄**에 있습니다.
  - 🧠 **AI 코드 추론:** OpenManus의 `max_observe`처럼 앞에서부터 자르는 방식은 바로 그 줄을 버립니다. 절단은 "머리 N줄 + `... (k lines omitted) ...` + 꼬리 M줄" 방식이어야 합니다.
- **포맷 전환 후 히스토리 손실:**
  - 📌 **개발자 직접 근거:** Aider는 포맷이 바뀌면 옛 assistant 메시지를 요약으로 대체합니다(`base_coder.py` L156-159 주석).
  - 🧠 **AI 코드 추론:** 이 과정에서 "이미 시도해서 실패한 접근" 같은 세부 정보가 요약에서 빠지면, 새 모델이 같은 실패를 반복할 수 있습니다.
- **스키마 드롭 후 출력 오해:**
  - 📌 **개발자 직접 근거:** ADK는 16KB를 넘는 `outputSchema`를 보내지 않습니다(`mcp_tool.py` 주석).
  - 🧠 **AI 코드 추론:** 이때 모델은 응답 필드 구조를 모른 채 결과를 해석합니다. 드롭 시에는 최상위 필드명 목록 같은 **축약 스키마**를 대신 넣는 보완이 필요합니다.
- **언어별 린트 공백:**
  - 📌 **개발자 직접 근거:** TypeScript는 tree-sitter 기본 린트에서 제외됩니다(#1132, `linter.py` L210 주석).
  - 🧠 **AI 코드 추론:** 혼합 모노레포에서는 TS 파일에 대한 반성 피드백이 비어 있을 수 있습니다. 외부 린터(`tsc --noEmit` 등)를 `file:line` 형식으로 연결해야 합니다.
- **일시 오류의 오분류:**
  - 네트워크 타임아웃이나 MCP 서버 503 같은 일시 오류를 `Error:` 관찰로 넘기면, LLM은 자신의 인자가 틀렸다고 오해하고 인자를 바꿔 가며 헛수고를 합니다.
  - 일시 오류는 **프레임워크가 재시도**하고, 논리 오류만 LLM에게 넘겨야 합니다.

### 프로덕션 체크리스트

1. **[환경] 비대화형 강제:**
   - 컨테이너 env에 `PAGER=cat`, `GIT_PAGER=cat`, `MANPAGER=cat`, `PIP_PROGRESS_BAR=off`, `TQDM_DISABLE=1`을 주입했습니까?
   - 블록리스트 밖 명령에 대한 타임아웃 메시지에 "대화형 명령일 수 있음" 힌트가 포함되어 있습니까?
2. **[입력] 단일 진실 소스 + 파서 회귀 테스트:**
   - 도구 스키마, 시스템 프롬프트 내 도구 문서, CLI 옵션이 하나의 정의에서 생성됩니까?
   - 편집 포맷마다 "LLM이 실제로 낸 변형 출력" fixture로 파서 회귀 테스트를 돌리고 있습니까? (PR #3828 유형 회귀 방지)
3. **[피드백] 오류 분류와 반복 차단:**
   - 오류 관찰에 오류 분류(일시/논리/계약 위반)와 기대 인자 형식이 포함됩니까?
   - 동일 `(tool, args_hash)` 실패가 N회 반복될 때 전략 전환이나 루프 중단이 작동합니까?
   - 반성 루프에 상한(예: `max_reflections = 3`)이 있습니까?
4. **[예산] 도구 메타데이터 상한:**
   - 도구 설명·스키마 길이에 상한이 있고, 초과 시 축약본으로 대체되며 그 사실이 경고 로그에 남습니까?
   - 입력 토큰 중 도구 정의 비율을 대시보드로 모니터링하고 있습니까?
5. **[관측] 출력 큐레이션 검증:**
   - 관찰 절단이 머리+꼬리를 보존합니까?
   - 프레임워크 내부 스택이 LLM에게 노출되지 않도록 정리되고 있습니까? (Aider의 `# USE TRACEBACK BELOW HERE` 마커 방식 참고)

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "요즘 모델은 네이티브 tool calling이 좋은데, Aider처럼 텍스트 편집 포맷을 따로 유지할 이유가 있습니까?"

**모범 사고 흐름:**

1. **전제부터 분해합니다.** "모델이 좋다"는 말은 **최상위 모델 기준**입니다. 실제 프로덕션은 비용·지연·데이터 거주 요건 때문에 중형·오픈 모델을 섞어 씁니다.
2. **트레이드오프를 짚습니다.**
   - 네이티브 JSON에서는 코드를 문자열로 이스케이프해야 합니다. 그래서 긴 코드 편집에서 이스케이프 오류와 토큰 증가가 생깁니다.
   - 텍스트 포맷은 LLM이 자연스럽게 내는 형태에 가깝습니다. 대신 파서 휴리스틱의 회귀 비용을 떠안습니다(PR #3828: 마커 위치 가정 버그가 Issue 3건으로 반복 보고).
3. **결론:** 둘 중 하나를 고르는 문제가 아니라, Aider처럼 **포맷을 모델별 설정으로 외부화**해 실험으로 고르는 구조가 정답에 가깝습니다. 포맷 다형성을 유지할 때의 비용은 fixture 기반 회귀 테스트로 통제합니다.
4. **보너스 포인트:** 포맷을 전환할 때 옛 포맷 히스토리를 남기면 모델이 그것을 모방한다는 점을 언급합니다(📌 `base_coder.py` 주석). 포맷은 프롬프트뿐 아니라 **대화 히스토리 전체의 계약**이라는 관점을 보여 주면 좋습니다.

### Q2. "도구 오류를 전부 관찰 문자열로 LLM에게 돌려주면 안 되나요? 무엇은 예외로 남겨야 합니까?"

**모범 사고 흐름:**

1. **기준을 세웁니다.** "LLM이 다음 행동을 바꿔서 고칠 수 있는 오류인가?"
   - 고칠 수 있다(잘못된 인자, 없는 도구 이름, 깨진 JSON) → **관찰로 전달**
   - 고칠 수 없다 → 관찰로 넘기면 헛수고만 유발
2. **세 범주로 나눕니다.**
   - **논리 오류** → 관찰로 전달합니다. 기대 스키마 요약을 함께 넣습니다.
   - **일시 인프라 오류**(503, 네트워크) → 프레임워크가 백오프 재시도합니다. LLM에게 넘기면 인자를 바꿔 보는 헛수고를 합니다.
   - **프레임워크 계약 위반**(예: 필수 호출 누락, OpenManus의 `TOOL_CALL_REQUIRED`) → 예외로 처리합니다. 루프 설계 자체의 버그이므로 숨기면 안 됩니다.
3. **리스크를 짚습니다.** 전부 관찰로 내리면 루프가 끊기지 않는 대신 **Doom Loop가 조용히 길어집니다**. 그래서 `(tool, args_hash)` 반복 카운터와 전략 전환 트리거가 짝으로 필요합니다.
4. **결론:** 오류 관찰화는 "루프 연속성"을 사는 대신 "실패 감지 책임"을 프레임워크가 떠안는 계약입니다. 반복 감지 없이 도입하면 비용만 늘어납니다.

### Q3. "MCP 서버 스키마가 너무 커서 요청이 거절됩니다. 스키마를 드롭하는 것 말고 어떤 선택지가 있고, 각각 무엇을 잃습니까?"

**모범 사고 흐름:**

1. **실제 사례로 문제 크기를 정량화합니다.** 📌 ADK 주석에 따르면 서버 생성 스키마 하나가 약 70,000자였고, `$ref` 확장 때문에 도구 18개만으로 1,048,576 토큰 입력 한도를 넘었습니다.
2. **선택지를 비교합니다.**

   | 선택지 | 얻는 것 | 잃는 것 |
   |---|---|---|
   | 크기 상한 초과 시 드롭(ADK) | 요청 거절 방지, 구현 단순 | 모델이 출력 구조를 모름 |
   | `$ref` 평탄화 + 축약 스키마(필드명·타입만) | 구조 힌트 유지 | 변환 로직 유지보수, 중첩 정보 손실 |
   | LAZY 노출(필요할 때만 로드) | 평상시 토큰 절감 | 탐색 턴 +1, 지연 증가 |
   | 수동 설명 축약(OpenManus PR #864) | 즉시 적용 가능 | 사람 판단 의존, 재발 시 반복 작업 |

3. **결론:** 하나만 고르지 않고 **LAZY 노출로 동시 노출 수를 줄이고 + 상한 초과 시 축약 스키마로 대체 + 드롭 이벤트 로깅**을 결합합니다. 그리고 "스키마가 조용히 사라지는" 상황을 만들지 않는 것이 핵심입니다. ADK의 `_UNLOADED_SKILL_NOTICE`처럼 **부재를 명시적으로 알리는 설계**와 같은 원리입니다.

### Q4. "블록리스트는 우회가 가능한데, 그래도 SWE-agent는 왜 그 방식을 택했다고 보십니까? 당신이라면 어떻게 강화하겠습니까?"

**모범 사고 흐름:**

1. **목적을 재정의합니다.** 블록리스트는 **보안 경계가 아니라 UX 가드레일**입니다.
   - 🧠 **AI 코드 추론:** LLM은 악의적으로 우회하지 않습니다. 습관적으로 `vim`, `python`을 칩니다. 따라서 흔한 실수 상위 몇 개를 0비용으로 막는 것만으로도 효과가 큽니다.
   - 보안 격리는 샌드박스 컨테이너가 담당합니다.
2. **계층 방어로 답합니다.**
   - **1층:** env 무력화(`PAGER=cat` 등). 블록 없이 대화형 동작 자체를 제거하며, 가장 효과가 큽니다.
   - **2층:** 블록리스트 + `block_unless_regex`로 흔한 실수를 차단합니다.
   - **3층:** stdin을 `/dev/null`로 닫고 TTY를 할당하지 않습니다. 이렇게 하면 래핑 우회로 들어온 대화형 프로세스도 입력 대기 대신 즉시 종료됩니다.
   - **4층:** 타임아웃 + 원인 힌트 메시지(📌 `command_cancelled_timeout_template`)로 마지막 실패를 학습 가능한 피드백으로 바꿉니다.
3. **트레이드오프를 언급합니다.** `make` 같은 정당한 명령이 과차단되는 문제는 `block_unless_regex`처럼 **조건부 허용**으로 풉니다. 차단 메시지에는 대안 명령(예: `make -n`, 특정 타깃 지정)을 함께 넣어 거짓 양성의 비용을 낮춥니다.
4. **결론:** "완벽한 차단"이 아니라 **"갇혔을 때 빨리 빠져나오고, 왜 갇혔는지 LLM이 알게 하는 것"**이 ACI 관점의 목표입니다.
