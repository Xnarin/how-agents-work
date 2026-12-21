---
chapter: "04"
chapter_title: "Tool Calling"
problem_id: "04-02"
title: "LLM이 잘못된 인자나 깨진 JSON으로 도구를 호출할 때 어떻게 복구하는가"
repos: [pydantic-ai, swe-agent, aider, openai-agents-python]
tags: [tool-call-validation, self-correction, retry-budget, format-error, error-feedback-loop, aci]
---

# Chapter 04. Tool Calling — 문제 02. LLM이 잘못된 인자나 깨진 JSON으로 도구를 호출할 때 어떻게 복구하는가

> **핵심 질문:** 수십 개의 도구 중 적절한 도구를 어떻게 선택하는가?
> 이번 문제에서는 이 질문을 한 단계 더 좁힙니다. **"선택은 했지만 호출 형식이 틀렸을 때, 에이전트를 죽이지 않고 모델이 스스로 고치게 하려면 피드백 루프를 어떻게 설계해야 하는가?"**

---

## 1. 발생 상황 (Problem Statement)

도구가 수십 개로 늘면 모델이 "어떤 도구를 쓸지"는 맞게 고르더라도 "어떻게 호출할지"에서 틀리는 일이 잦아집니다. 실제 운영에서 반복적으로 관찰되는 실패 유형은 다음과 같습니다.

| 실패 유형 | 구체적 예 | 주로 발생하는 조건 |
|---|---|---|
| **깨진 JSON / 형식 위반** | 닫는 괄호 누락, 문자열로 감싼 JSON, XML 태그 불일치 | 네이티브 function calling이 약한 오픈 모델, 긴 인자(코드 패치 등) |
| **필수 파라미터 누락** | `query_logs(service="api")`에서 `time_range` 누락 | 스키마가 크고 선택 인자가 많을 때 |
| **허용되지 않은 인자 / 타입 불일치** | `view_range="10-20"`처럼 리스트 자리에 문자열 | 다른 프레임워크의 도구 관례를 학습한 모델 |
| **존재하지 않는 도구명** | `execute_bash`, `finish`처럼 학습 데이터에서 본 이름 | 다른 에이전트 스캐폴드(SWE-gym 등) 데이터로 학습된 모델 |
| **형식은 맞지만 결과가 확정 실패** | 존재하지 않는 리소스 ID, 권한 없음(403) | 외부 API 연동 도구 |

**방치했을 때 일어나는 장애:**

1. **즉시 크래시:** 파싱 예외가 루프 밖으로 전파되면 작업 전체가 종료됩니다. 이미 수행한 도구 호출(부작용 포함)의 결과도 함께 잃습니다.
2. **무한 교정 루프와 비용 폭증:** 오류 메시지를 되돌려 주기만 하고 상한을 두지 않으면, 모델이 같은 실수를 반복하면서 토큰을 소모합니다.
3. **무의미한 재시도:** "리소스 없음"처럼 인자를 고쳐도 해결되지 않는 실패에 "다시 시도하라"고 지시하면, 모델이 같은 호출을 반복하면서 재시도 예산을 다 써버립니다. 정작 다른 도구로 우회할 여력이 없어집니다.
4. **히스토리 오염:** 잘못된 형식의 assistant 메시지가 히스토리에 쌓이면 모델이 그 형식을 모방합니다. 이후 호출의 형식 준수율이 더 떨어집니다.
5. **정보 유출:** 원본 예외(스택 트레이스, DB 연결 문자열 등)를 그대로 모델에 돌려주면 민감 데이터가 컨텍스트와 로그로 새어 나갑니다.

따라서 이 문제의 설계 축은 네 가지로 정리됩니다. **① 실패를 어디서 잡는가(파싱/검증/실행), ② 모델에게 무엇을 돌려주는가(오류 메시지의 구체성), ③ 몇 번까지 허용하는가(예산), ④ 고칠 수 있는 실패와 없는 실패를 구분하는가.**

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. PydanticAI — 예외 타입으로 "교정 가능 실패(ModelRetry)"와 "종결 실패(ToolFailed)"를 분리하고, 검증 단계를 미들웨어로 개방

- **동작 흐름:**
  `모델 도구 호출` → `RawToolArgs(str | dict)` → `wrap_tool_validate 체인` → `ValidatedToolArgs(dict)` → `wrap_tool_execute 체인` → (실패 시) `ModelRetry` 또는 `ToolFailed` 분기 → `ModelRetry`: 교정 지시 첨부 + 도구별 retry 예산 차감 → 예산 소진 시 `ToolRetriesExceeded` / `ToolFailed`: 실패 결과만 전달, 예산 미차감 → 반복은 run 수준 `UsageLimits`(기본 `request_limit=50`)로 제한

- **핵심 구현 디테일:**
  - **두 종류의 실패 신호.** 도구 함수, args validator, `after_tool_execute` 같은 capability 훅은 모두 두 예외 중 하나로 실패를 보고합니다.
    - `ModelRetry(message)`: retry/correction 지시를 덧붙인 피드백을 모델에 보내고, 해당 도구의 retry 예산을 차감합니다. 예산이 소진되면 `ToolRetriesExceeded`로 종료합니다.
    - `ToolFailed(message)`: 재시도 지시 없이 "실패한 tool result"만 전달하고, retry 예산은 건드리지 않습니다.
  - **직렬화 가능한 예외.** `__get_pydantic_core_schema__`를 구현해 kind `'model-retry'` / `'tool-failed'`로 (역)직렬화합니다. Temporal 같은 durable 실행 엔진의 activity 경계를 넘어도 "재시도 요청인지, 종결 실패인지"라는 의미가 보존됩니다.
  - **message 기반 동등성.** `__eq__`/`__hash__`가 message 기준으로 정의되어 있습니다. 또 `ModelRetry`에는 `_pydantic_ai_held_to: tuple[str, Authority] | None`라는 내부 필드가 있습니다. 이 필드의 정확한 용도는 수집 데이터만으로 확정할 수 없습니다.
  - **원시 인자 단계의 개입 지점.** `RawToolArgs = str | dict[str, Any]`, `ValidatedToolArgs = dict[str, Any]`로 타입을 분리했습니다. 덕분에 검증 전 단계에서 **문자열 상태의 깨진 JSON**도 훅이 받아 수선하거나 차단할 수 있습니다.
  - **미들웨어 순서 보장.** 수선 훅, 차단 훅, 관측 훅이 섞여도 순서가 꼬이지 않도록 `CapabilityOrdering`이 `outermost`/`innermost`, `wraps`/`wrapped_by`, `requires` 제약으로 위상 정렬합니다.
  - **예외 분류 체계.** `ModelRateLimitError`, `ModelTimeoutError`, `ModelServerError` 같은 인프라 계열 예외와 `ToolRetriesExceeded`, `OutputRetriesExceeded` 같은 논리 계열 예외가 `__all__`에서 분리되어 노출됩니다.

- **실제 구현 코드:**
  - [exceptions.py (L95-L138)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L95-L138) — `ModelRetry`
  - [exceptions.py (L141-L188)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L141-L188) — `ToolFailed`
  - [exceptions.py (L36-L92)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L36-L92) — 예외 분류 체계(`__all__`)
  - [abstract.py (L117-L127)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L117-L127) — `RawToolArgs` / `WrapToolValidateHandler` / `WrapToolExecuteHandler`
  - [abstract.py (L191-L233)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/abstract.py#L191-L233) — `CapabilityOrdering`
  - [toolset.py (L9-L20)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/capabilities/toolset.py#L9-L20) — `Toolset` capability 래퍼
  - [_session.py (L136-L139)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/realtime/_session.py#L136-L139) — 실시간 세션에서도 동일한 `ToolManager`를 재사용

- **장점:**
  - "인자를 고치면 해결되는 실패"와 "다시 불러도 소용없는 실패"를 도구 작성자가 **코드 레벨에서 명시**할 수 있습니다.
  - `ToolFailed`가 retry 예산을 소모하지 않으므로, 모델이 다른 도구나 경로로 적응할 여지가 남습니다.
  - 예외 의미가 durable 엔진 경계를 넘어 보존됩니다.
  - raw/validated 2단계 훅 덕분에 프레임워크를 고치지 않고도 JSON 수선 로직을 끼워 넣을 수 있습니다.
- **단점:**
  - 어느 예외를 던질지는 전적으로 도구 작성자의 판단에 달려 있습니다. 팀 내 컨벤션이 없으면 일관성이 무너집니다.
  - `ToolFailed`가 반복되는 상황은 retry 예산으로 막히지 않습니다. `UsageLimits`를 설정하지 않으면 사실상 무방비입니다.
- **적용하기 좋은 상황:** 외부 API와 리소스 조회 도구가 많아 "인자 교정 실패"와 "확정적 업스트림 실패"가 섞여 있는 에이전트. 특히 Temporal 같은 durable 실행 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `ModelRetry` docstring: *"For a terminal failure the model should see but not retry, raise ToolFailed instead."*
    - `ToolFailed` docstring: *"unlike ModelRetry it does not prepend retry/correction instructions and does not consume the tool's retry budget. Bound repeated failures with UsageLimits at the run level instead."*
    - `CapabilityOrdering` docstring: *"the first capability in the list is the outermost layer, wrapping all others"*
    - 이번 문제(04-02)의 예외 분리를 다룬 Issue/PR 논의는 수집된 데이터에 명시적 언급이 없습니다. 위 근거는 모두 코드 docstring입니다.
  - 🧠 **AI 코드 추론:**
    - 인프라 오류(`ModelHTTPError` 계열)는 모델 계층 예외로, 도구 논리 실패는 `ModelRetry`/`ToolFailed`로 나눴습니다. "누가 이 실패를 고칠 수 있는가"(인프라 재시도 / 모델 교정 / 아무도 못 고침)를 **타입 계층으로 인코딩**한 설계로 보입니다.
    - `RawToolArgs`를 `str | dict`로 열어둔 것은, 프로바이더가 이미 파싱한 dict뿐 아니라 깨진 JSON 문자열까지 훅이 볼 수 있게 하려는 의도로 보입니다. 즉 수선(repair)을 검증 앞단에 둘 수 있게 하는 ACI 설계입니다.
    - message 기반 `__eq__`/`__hash__`는 replay나 테스트에서 예외 동일성을 비교하기 위한 장치로 추정됩니다.

---

### 해결 방식 B. SWE-agent — 오류 코드별 교정 템플릿 + 관대한 파싱 + `max_requeries = 3` 재질의 상한

- **동작 흐름:**
  `모델 응답` → `parse_function(model_response, commands)` → (XML 파서) `FN_REGEX_PATTERN` 매칭 → 도구명 별칭 정규화 → 필수/허용 인자 검증 → `view_range` 정규식 검증 후 `json.loads` → (실패 시) `FormatError`/`FunctionCallingFormatError(error_code)` → `format_error_template` 렌더링 후 재질의 → (bash 구문 오류) `bash -n` 결과를 `shell_check_error_template`로 피드백 / (차단 명령) blocklist 템플릿 → `max_requeries` 초과 시 종료

- **핵심 구현 디테일:**
  - **정규식 기반 XML 함수 호출 파싱:**
    - `FN_REGEX_PATTERN = r'<function=([^>]+)>\n(.*?)</function>'`
    - `FN_PARAM_REGEX_PATTERN = r'<parameter=([^>]+)>(.*?)</parameter>'`

    네이티브 function calling이 불안정한 모델도 텍스트 안의 태그로 호출을 표현할 수 있습니다.
  - **오류 코드 체계:** `error_code ∈ {'missing', 'multiple', 'incorrect_args', 'invalid_json', 'invalid_command', 'missing_arg', 'unexpected_arg'}`. 예외의 extra_info로 노출되는 이 코드가 Jinja 템플릿에서 분기 조건이 되어, **오류 종류마다 다른 교정 지침**을 렌더링합니다.
  - **관대한 정규화(Lenient Parsing):**
    - 도구명 별칭: `execute_bash → bash`, `finish → submit`
    - 모델이 인자 안에 `end_name`을 넣으면 오류로 처리하지 않고 무시합니다.
  - **엄격한 검증:** 필수 인자가 빠지면 `'Required argument(s) missing'`, 허용되지 않은 인자가 오면 `'Unexpected argument(s)'`를 반환합니다. `view_range`는 `'[x, y]'` 정규식을 먼저 통과해야 `json.loads`를 시도합니다.
  - **실행 전 차단:** bash 명령은 `bash -n`으로 구문만 검사하고, 오류가 있으면 *"Your bash command contained syntax errors and was NOT executed..."* 템플릿으로 되돌립니다. 환경이 오염되기 전에 막는 것입니다.
  - **단일 예산:** 형식 오류, 차단 액션, bash 구문 오류가 모두 **같은 `max_requeries = 3` 예산**을 공유합니다.
  - **ThoughtActionParser:** 네이티브 함수 호출 없이 동작하는 경우, 중첩되지 않은 **마지막 코드 블록**을 액션으로 간주합니다.

- **실제 구현 코드:**
  - [parsing.py (L225-L320)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/parsing.py#L225-L320) — `XMLFunctionCallingParser`: 오류 코드, 별칭 정규화, 인자 검증
  - [parsing.py (L109-L165)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/parsing.py#L109-L165) — `ThoughtActionParser`
  - [exceptions.py (L6-L24)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/exceptions.py#L6-L24) — `FormatError` / `FunctionCallingFormatError`
  - [agents.py (L102-L120)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py#L102-L120) — `shell_check_error_template` / `command_cancelled_timeout_template`
  - [agents.py (L158-L161)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py#L158-L161) — `DefaultAgentConfig.max_requeries`

- **장점:**
  - 오류 유형별로 구체적인 수정 지침을 주므로 자가 교정 성공률이 높습니다.
  - 다른 스캐폴드의 도구명 관례를 흡수해 "존재하지 않는 도구명" 오류 자체를 줄입니다.
  - 구문이 깨진 명령은 실행 전에 걸러지므로 컨테이너 상태가 오염되지 않습니다.
- **단점:**
  - 재질의마다 LLM 호출 비용이 추가됩니다.
  - 3회를 소진하면 **작업 전체가 종료**됩니다. 도구별이 아니라 에이전트 전역 예산입니다.
  - `ThoughtActionParser`는 다중 코드 블록 응답을 오해할 수 있습니다.
  - 지나치게 관대한 별칭(`finish → submit`)은 의도치 않은 제출을 유발할 수 있습니다.
- **적용하기 좋은 상황:** 네이티브 function calling이 없거나 형식 준수가 불안정한 오픈 웨이트 모델을 운용하는 경우. 실행 부작용이 큰 셸이나 코드 실행 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `max_requeries` docstring: *"Maximum number of times to requery the model after an error, such as a formatting error, a blocked action, or a bash syntax error."*
    - `XMLFunctionCallingParser` 주석: *"Handle different names in SWE-agent vs. SWE-gym"*
    - 주석: *"sometimes the model will include the end_name in the arguments - just ignore it"*
    - PR #682: 재질의 도중 `CostLimitExceeded`가 발생하는 경우를 처리하도록 수정했습니다(3절 참고).
  - 🧠 **AI 코드 추론:**
    - 오류를 `FormatError` 계층으로 표준화하고 메시지를 템플릿으로 분리했습니다. 파서(`ThoughtActionParser`, `XMLFunctionCallingParser` 등)를 교체해도 **재질의 루프는 그대로 재사용**할 수 있는 구조입니다.
    - `error_code`로 템플릿을 분기하는 구조는 "오류 유형별 교정 전략"을 코드가 아니라 **프롬프트 레벨에서** 구현한 것입니다. 코드 배포 없이 YAML 설정만으로 교정 문구를 튜닝할 수 있습니다.
    - 정규화(별칭, `end_name` 무시)는 "모델이 자주 하는, 의미상 무해한 실수는 조용히 고치고, 의미가 모호한 실수만 되돌린다"는 원칙으로 읽힙니다.

---

### 해결 방식 C. Aider — "깨진 호출을 고치기"보다 "깨지지 않을 포맷을 고르기": 모델별 `edit_format` 다형성과 포맷 전환 시 히스토리 정화

- **동작 흐름:**
  `Coder.create(edit_format)` → `edit_format`이 None이면 `main_model.edit_format` 사용 → `coders.__all__` 순회로 일치 클래스 인스턴스화(없으면 `UnknownEditFormat(valid_formats)`) → 포맷이 바뀌었다면 `done_messages`를 `summarizer.summarize_all`로 요약(실패 시 원본 유지 + 경고) → 파일, 커밋 해시, 비용, 토큰 통계 이월 → (편집 후) Linter 결과를 LLM에 되돌리는 reflection 루프(`max_reflections = 3`)

- **핵심 구현 디테일:**
  - **JSON 도구 호출을 쓰지 않는 선택.** 파일 편집을 JSON 인자로 받지 않고 `diff`, `diff-fenced`, `whole`, `editor-diff`, `editor-diff-fenced` 같은 **텍스트 편집 포맷**을 Coder 서브클래스로 구현합니다. 예를 들어 `EditBlockFencedCoder.edit_format = 'diff-fenced'`입니다. 긴 코드를 JSON 문자열로 이스케이프하는 과정 자체가 "깨진 JSON"의 주요 원인이라는 점을 생각하면, 이는 예방 쪽 해법입니다.
  - **모델별 기본 포맷.** `ModelSettings.edit_format`(기본값 `'whole'`)을 모델 설정에 외부화해, 각 모델이 가장 잘 따르는 포맷을 기본으로 씁니다. `/model`로 모델을 바꿀 때 사용자가 기본 포맷을 쓰고 있었다면 새 모델의 기본 포맷으로 함께 전환합니다.
  - **펜스 변형 허용.** `all_fences`는 백틱 3개/4개, `<source>`, `<code>`, `<pre>`, `<codeblock>`, `<sourcecode>`를 지원합니다. 모델이 펜스를 다른 형태로 바꿔 써도 인식할 수 있도록 넓게 받는 것입니다.
  - **히스토리 오염 방지.** 포맷이 바뀌면 이전 assistant 메시지를 그대로 두지 않고 요약합니다. 단, `code`/`ask` 간 전환은 `summarize_from_coder=False`로 요약을 생략합니다.
  - **유효 목록 기반 거부.** 알 수 없는 포맷이면 `UnknownEditFormat(valid_formats)`로 **유효한 선택지 목록과 함께** 거부합니다. CLI의 argparse choices도 등록된 Coder 클래스에서 동적으로 생성됩니다.
  - **사후 교정 루프.** 편집이 적용된 뒤에는 tree-sitter, compile, flake8 기반 `Linter`의 오류를 LLM에 되돌리고, `max_reflections = 3`으로 제한합니다. 이 루프의 코드 링크는 수집 데이터에 없어 아키텍처 요약 수준으로만 언급합니다.

- **실제 구현 코드:**
  - [base_coder.py (L77-L85)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L77-L85) — `all_fences`
  - [base_coder.py (L124-L201)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L124-L201) — `Coder.create`: 포맷 선택, 히스토리 요약, 상태 이월
  - [commands.py (L87-L112)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L87-L112) — `cmd_model`
  - [commands.py (L191-L203)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/commands.py#L191-L203) — `cmd_chat_mode`
  - [args.py (L43-L54)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L43-L54) — `edit_format_choices`
  - [editblock_fenced_coder.py (L6-L10)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/editblock_fenced_coder.py#L6-L10) — `EditBlockFencedCoder`

- **장점:**
  - 모델 능력에 맞춘 포맷을 써서 **파싱 실패율 자체를 낮춥니다**. 사후 복구 비용이 발생하기 전에 줄이는 방식입니다.
  - 포맷 전환 시 옛 포맷을 모방하는 히스토리 오염을 막습니다.
  - 포맷 목록이 코드와 CLI 사이에서 항상 동기화됩니다.
- **단점:**
  - 텍스트 블록 파싱은 포맷 레이아웃 가정에 의존하는 휴리스틱이라, 포맷마다 파서 버그가 생깁니다(PR #3828).
  - 요약 과정에서 이전 대화의 세부 정보가 손실됩니다.
  - 모델이 지정된 펜스를 무시하면 블록 인식이 실패합니다(#2879).
- **적용하기 좋은 상황:** 약한 모델을 포함해 다양한 LLM을 지원해야 하고, 모델마다 네이티브 tool calling 품질 편차가 큰 코딩/편집 에이전트. 인자에 수백 줄짜리 코드가 들어가는 도구.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `base_coder.py` L156-159 주석: *"If the edit format changes, we can't leave old ASSISTANT messages in the chat history. The old edit format will confused the new LLM. It may try and imitate it, disobeying the system prompt."*
    - `base_coder.py` L79 주석: 백틱 4개 펜스는 *"LLMs ignore and revert to triple-backtick, causing #2879"*
    - `args.py` L43-45 주석: *"Dynamically gather them from the registered coder classes so the list stays in sync if new formats are added."*
    - PR #3828: diff-fenced 모드의 편집 블록 오인식 수정(3절 참고).
  - 🧠 **AI 코드 추론:**
    - Aider는 이 문제를 "실패 후 복구"보다 **"실패율이 낮은 인터페이스(ACI)를 모델별로 고르는 것"**으로 재정의했습니다. 모델별 실증 결과를 설정 파일로 외부화해 코드 변경 없이 튜닝하는 구조입니다.
    - 히스토리 요약은 복구의 반대편, 즉 **"과거의 잘못된/구식 형식이 미래 호출을 망치지 않게 하는 것"**을 다룹니다. 교정 루프를 설계할 때 놓치기 쉬운 지점입니다.
    - `SwitchCoder`를 예외로 구현한 것은, 명령 처리 깊은 곳에서도 메인 루프로 즉시 제어권을 넘겨 Coder를 교체하기 위한 것으로 보입니다.

---

### 해결 방식 D. OpenAI Agents SDK — 도구 미존재·예외를 "정책 타입"으로 모델에 되돌리고, 병렬 실행의 부분 실패에서 완료 결과를 보존

- **동작 흐름:**
  `모델 응답의 함수 호출들` → `ToolRunFunction` 목록 수집 → `max_function_tool_concurrency`에 따라 동시 실행(`gather_with_cancel`) → (도구 미존재) `ToolNotFoundBehavior` 분기: `'raise_error'` 또는 `'return_error_to_model'` → (도구 예외/승인 거부) `tool_error_formatter(ToolErrorFormatterArgs.kind)`로 모델용 메시지 변환 → 형제 실패 시 이미 accepted된 call/output 쌍은 Session 히스토리와 `RunState`에 보존 → `DEFAULT_MAX_TURNS = 10`으로 전체 종료 보장

- **핵심 구현 디테일:**
  - **도구 미존재 정책.** `ToolNotFoundBehavior = 'raise_error' | 'return_error_to_model'`. 존재하지 않는 도구명 호출을 크래시로 처리할지, 오류 메시지로 바꿔 모델에 돌려줄지를 설정으로 선택합니다.
  - **오류 포맷터 단일 지점.** `ToolErrorFormatterArgs.kind = 'approval_rejected' | 'tool_not_found' | 'tool_exception'`. 세 종류의 실패가 하나의 포맷터를 거쳐 모델 입력이 되며, 포맷터는 `kind`로 분기합니다.
  - **민감 정보 방어.** `run_config.py` L105-108은 원본 예외에 민감 데이터가 들어 있을 수 있으니 애플리케이션이 승인한 정보만 반환하라고 명시합니다.
  - **병렬 부분 실패 처리.** 한 턴의 호출들은 기본적으로 전부 동시에 시작됩니다(`max_function_tool_concurrency=None`). 값이 1 미만이면 `ValueError`입니다. PR #5332 이후로는 형제 도구 하나가 실패해도 accepted call/output 쌍이 보존되므로, 재개할 때 성공한 호출을 다시 실행하지 않아도 됩니다.
  - **accepted 판정 시점.** tool output guardrail과 provider 변환을 **통과한 뒤**, custom-data 추출과 end hook **이전**입니다. 거부된 입력이나 출력은 게시되지 않습니다.

- **실제 구현 코드:**
  - [run_config.py (L78-L112)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L78-L112) — `ToolNotFoundBehavior` / `ToolErrorFormatterArgs`
  - [run_config.py (L142-L165)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L142-L165) — `ToolExecutionConfig`
  - [tool_execution.py (L113-L119)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/tool_execution.py#L113-L119) — `gather_with_cancel` 등 병렬 실행 유틸 import

- **장점:**
  - 미존재 도구, 도구 예외, 승인 거부라는 서로 다른 실패를 **하나의 포맷터 인터페이스**로 일관되게 다룹니다.
  - 크래시와 모델 반환 중 하나를 설정으로 고를 수 있어, 개발 중에는 fail-fast, 운영 중에는 self-correction으로 운용할 수 있습니다.
  - 병렬 호출 중 하나가 실패해도 이미 수행된 부작용의 결과가 사라지지 않습니다.
- **단점:**
  - 수집 데이터 기준으로는 "인자 검증 실패"에 대한 SDK 고유의 오류 코드 체계나 도구별 retry 예산이 확인되지 않습니다. 반복은 `max_turns` 수준에서만 제한되는 것으로 보입니다.
  - 동시성 상한은 provider 측 `parallel_tool_calls`와 별개라서, 모델이 생성하는 호출 수 자체는 제어하지 못합니다.
  - PR #5332에 따르면 accepted 출력의 선택적 메타데이터가 불완전하게 남을 수 있습니다.
- **적용하기 좋은 상황:** 한 턴에 여러 독립 조회 도구를 병렬 호출하는 에이전트. 승인(human-in-the-loop)과 재개가 필요한 워크플로.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `run_config.py` L147-150 docstring: *"Set to None to preserve the default behavior, which starts all function tool calls emitted in a turn. This does not change provider-side parallel_tool_calls behavior."*
    - `run_config.py` L105-108: 원본 예외에 민감 데이터가 포함될 수 있으므로 애플리케이션이 승인한 정보만 반환하라고 명시합니다.
    - PR #5332: *"The run still reports the failure, and rejected input or tool output is not published."*
    - `ToolNotFoundBehavior` 도입 배경을 다룬 PR/Issue는 수집된 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - 오류를 예외가 아닌 **모델 입력으로 되돌리는 경로**를 정책 타입으로 열어둔 것은, LLM이 잘못된 도구명이나 인자를 스스로 교정할 기회를 주려는 의도로 보입니다.
    - `kind`별 포맷터는 "무엇이 실패했는가"를 모델이 구분할 수 있게 하는 최소한의 구조화입니다. SWE-agent의 `error_code`보다 거친 단위의 같은 아이디어입니다.
    - 병렬 실패 시 결과 보존은 교정 루프의 전제 조건입니다. 재시도가 성공한 호출까지 다시 실행하면 부작용이 중복되기 때문입니다.

---

## 3. Issue · PR 의사결정 과정 추적

이번 문제와 직접 연결된 PR은 SWE-agent #682, Aider #3828, OpenAI Agents SDK #5332입니다. PydanticAI의 #5143, #3611, #3826은 도구 선택/전달 계층의 결정이지만, 교정 루프의 실패 모드와 맞닿아 있어 함께 추적합니다.

### 3-1. SWE-agent: 재질의 루프 안에서 다른 종료 조건이 터질 때

```mermaid
flowchart LR
  A["Issue #681: 포맷 오류·차단 액션 재질의 중 비용 한도 도달"] --> B["기존 한계: 재질의 경로가 CostLimitExceeded를 처리하지 못함"]
  B --> C["대안: 재질의 경로에서도 비용 한도 예외를 포착"]
  C --> D["PR #682 채택: Catch CostLimitExceeded in retry"]
  D --> E["남은 한계: 구체 처리 방식은 수집 데이터로 확인 불가"]
```

- 🔗 [PR #682 — Important fix: Catch CostLimitExceeded in retry because of format/block](https://github.com/SWE-agent/SWE-agent/pull/682)
- 📌 **개발자 직접 근거:** 포맷 오류나 차단 액션으로 재질의하는 도중 `CostLimitExceeded`가 발생하는 경우가 제대로 처리되지 않았고(#681), 재질의 경로에서도 이를 잡도록 수정했습니다. PR 본문에는 "Closes #681"만 있어 구체적인 처리 방식은 확인할 수 없습니다.
- 🧠 **AI 코드 추론:** 교정 루프는 메인 루프 안의 **중첩 루프**입니다. 이 때문에 바깥 루프의 종료 조건(비용 한도, 호출 수 한도, 타임아웃)이 안쪽 루프에서 발생할 때의 경로가 누락되기 쉽습니다. "교정 루프를 추가하면 모든 상위 종료 예외가 그 루프 안에서도 전파 또는 처리되는지 확인해야 한다"는 교훈으로 읽을 수 있습니다.

### 3-2. Aider: 포맷별 휴리스틱 파서의 회귀

```mermaid
flowchart LR
  A["Issue #3785 · #3811 · #3793: diff-fenced 편집 블록이 명령으로 오인식"] --> B["기존 한계: SEARCH 마커를 펜스 바로 다음 줄에서만 검사"]
  B --> C["원인 규명: diff-fenced는 펜스로부터 두 줄 아래에 마커 위치"]
  C --> D["PR #3828 채택: 한 줄 더 검사"]
  D --> E["남은 한계: 레이아웃 가정 기반 파싱 구조는 유지"]
```

- 🔗 [PR #3828 — fix: correctly detect edit blocks in diff-fenced mode](https://github.com/Aider-AI/aider/pull/3828)
- 📌 **개발자 직접 근거:** `'<<<<<<< SEARCH'` 매칭이 펜스 바로 다음 줄만 검사했는데, diff-fenced 포맷에서는 마커가 펜스로부터 두 줄 아래에 있었습니다. 한 줄을 더 검사하도록 고쳤습니다. 또 `base_coder.py` L79 주석은 4-백틱 펜스를 LLM이 무시하고 3-백틱으로 되돌아가 #2879가 발생했다고 기록합니다.
- 🧠 **AI 코드 추론:** "모델이 틀렸다"고 판정하기 전에 **파서가 틀렸을 가능성**도 있다는 사례입니다. 교정 피드백 루프는 파서 버그를 모델 오류로 오인해 정상 응답에 대고 "형식이 틀렸다"고 재질의할 수 있습니다. 그러면 비용은 늘고 모델은 혼란에 빠집니다. 파서 회귀 테스트는 교정 루프 품질의 일부입니다.

### 3-3. OpenAI Agents SDK: 부분 실패 시 무엇을 보존할 것인가

```mermaid
flowchart LR
  A["문제: 같은 턴의 형제 도구 실패 시 완료된 출력까지 소실"] --> B["기존 한계: 재개 시 성공 호출 재실행, 부작용 중복 위험"]
  B --> C["설계 논의: accepted 판정 시점과 복구 스냅샷 분리"]
  C --> D["PR #5332 채택: guardrail·provider 변환 후 accepted 기록, detached 스냅샷"]
  D --> E["남은 한계: on_llm_end 사전 예외 복구, 서버 관리 대화 복구 보류"]
```

- 🔗 [PR #5332 — fix: preserve completed tool outputs when a sibling fails](https://github.com/openai/openai-agents-python/pull/5332)
- 📌 **개발자 직접 근거:** accepted call/output 쌍, 필요한 reasoning, replay ancestry를 Session 히스토리, 에러 상세, 스트림 결과, `RunState` 복구에 보존합니다. accepted 기록 시점은 tool output guardrail과 provider 변환 이후, custom-data 추출과 end hook 이전입니다. 늦게 실행되는 콜백이 게시된 히스토리를 바꾸지 못하도록 분리된(detached) 복구 스냅샷을 씁니다. *"The run still reports the failure, and rejected input or tool output is not published."* `on_llm_end`가 도구 실행 전에 예외를 던지는 경우와 서버 관리 대화 복구는 의도적으로 보류했습니다.
- 🧠 **AI 코드 추론:** 실패를 숨기지 않으면서(run은 실패를 보고) 성공한 부분은 보존하는 **"실패 보고와 결과 보존의 분리"**입니다. 교정 루프를 설계할 때도 "실패한 호출만 다시 하게 한다"를 보장하려면 이 계층이 먼저 있어야 합니다.

### 3-4. PydanticAI: 도구 노출·전달 계층의 결정이 교정 루프에 미치는 영향

```mermaid
flowchart LR
  A["#4167 · #4566: 대규모 툴셋이 초기 컨텍스트 을 점유"] --> B["기존 한계: 노출 도구가 많을수록 도구명·인자 혼동 증가"]
  B --> C["설계 방향: 도구 선택·전달 계층에서 노출 범위 조정"]
  C --> D["관련 결정: #5143 · #3611 · #3826"]
  D --> E["남은 한계: 교정 루프와의 직접 연결은 수집 데이터로 확인 불가"]
```

- 📌 **개발자 직접 근거:** 수집 범위에서 확인되는 사실은 #4167, #4566이 대규모 툴셋의 컨텍스트 점유 문제를 제기했고, #5143, #3611, #3826이 도구 선택/전달 계층의 결정이라는 분류까지입니다. 이 PR들이 `ModelRetry`/`ToolFailed` 교정 루프를 직접 언급한 본문은 확인되지 않습니다.
- 🧠 **AI 코드 추론:** 1절의 "존재하지 않는 도구명", "필수 파라미터 누락" 실패는 **노출된 도구 수와 스키마 크기에 비례해** 늘어나는 경향이 있습니다. 노출 범위를 줄이는 결정은 교정 루프로 들어오는 실패량 자체를 줄이는 **상류 처방**입니다. Aider의 "깨지지 않을 포맷 고르기"와 같은 계열입니다. 반대로 지연 노출(필요할 때만 도구를 보여주는 방식)을 도입하면 "아직 노출되지 않은 도구를 호출하는" 새로운 실패 모드가 생깁니다. 이 경우 OpenAI SDK의 `return_error_to_model`처럼 **"도구가 없다"는 사실과 사용 가능한 대안 목록을 함께 돌려주는 경로**가 필요해집니다.

### 3-5. 네 저장소의 결정을 하나로 묶으면

```mermaid
flowchart LR
  P["예방: 포맷·노출 범위 선택 (Aider, PydanticAI 노출 계층)"] --> R["수선: 관대한 정규화·raw 인자 훅 (SWE-agent, PydanticAI)"]
  R --> V["검증 + 구조화 피드백: error_code / ModelRetry / kind 포맷터"]
  V --> B["예산: 도구별 retry · 전역 requery · max_turns · UsageLimits"]
  B --> S["보존: 부분 실패 결과 보존 · 히스토리 정화 (OpenAI SDK, Aider)"]
```

- 🧠 **AI 코드 추론:** 네 저장소는 같은 파이프라인의 **서로 다른 단계**를 특히 공들여 설계했습니다. 실전 시스템은 한 저장소의 방식만 고르기보다 이 다섯 단계를 모두 갖추되, 단계마다 어떤 구현을 쓸지 고르는 방식으로 설계하는 편이 안전합니다.

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | PydanticAI | SWE-agent | Aider | OpenAI Agents SDK |
|---|---|---|---|---|
| **핵심 철학** | 실패를 "교정 가능 / 종결"로 타입 분리 | 오류 코드별 교정 지침 + 관대한 정규화 | 깨지지 않을 포맷을 모델별로 선택 | 실패를 정책 타입으로 모델에 반환, 부분 결과 보존 |
| **실패를 잡는 위치** | raw 인자 → validate → execute 훅 체인 | 파서(정규식) → 인자 검증 → `bash -n` 사전 검사 | 편집 블록 파서, 사후 Linter | 도구 조회(미존재) · 실행 예외 · 승인 거부 |
| **모델에 돌려주는 정보** | `ModelRetry` 메시지 + 교정 지시 / `ToolFailed`는 결과만 | `error_code`별 Jinja 템플릿 | Linter 오류(reflection), 유효 포맷 목록 | `tool_error_formatter(kind)`가 만든 메시지 |
| **재시도 예산 단위** | 도구별 retry + run 수준 `UsageLimits` | 에이전트 전역 `max_requeries = 3` | `max_reflections = 3` | run 전역 `DEFAULT_MAX_TURNS = 10` |
| **교정 불가 실패 구분** | ✅ `ToolFailed` (예산 미차감) | ❌ 단일 예산 공유 | △ 포맷 거부 시 유효 목록 제시 | △ `kind`로 종류만 구분 |
| **깨진 JSON 대응** | raw 단계 훅으로 수선 가능 | `invalid_json` 코드 + 정규식 사전 검사 | JSON 자체를 회피(텍스트 편집 포맷) | 수집 데이터에서 고유 처리 미확인 |
| **히스토리 오염 대응** | 미확인 | 미확인 | ✅ 포맷 전환 시 요약 | ✅ accepted 쌍만 게시, 거부 출력 미게시 |
| **병렬 부분 실패** | 미확인 | 해당 없음(단일 액션) | 해당 없음 | ✅ PR #5332로 완료 결과 보존 |
| **민감 정보 방어** | 도구 작성자가 메시지 통제 | 템플릿이 출력 통제 | 해당 없음 | ✅ 승인된 정보만 반환하라고 명시 |
| **주요 비용** | 컨벤션 의존(어느 예외를 던질지) | 재질의마다 LLM 호출 | 포맷별 파서 유지보수 | 도구별 예산 부재 |

### If-Then 아키텍처 선택 가이드

- **If** 외부 API 조회 도구가 많고 404/403 같은 확정 실패가 자주 섞인다 → **Then** PydanticAI식 `ModelRetry`/`ToolFailed` 분리를 먼저 도입합니다. 확정 실패가 retry 예산을 갉아먹지 않게 하고, 반복은 run 수준 한도로 막습니다.
- **If** 네이티브 function calling이 불안정한 오픈 웨이트 모델을 쓴다 → **Then** SWE-agent식 텍스트 태그 파싱 + `error_code`별 템플릿 + 별칭 정규화를 씁니다. 교정 문구는 설정 파일로 분리해 코드 배포 없이 튜닝합니다.
- **If** 도구 인자에 수백 줄 코드나 긴 텍스트가 들어간다 → **Then** Aider처럼 JSON 인자를 버리고 diff/블록 포맷을 고려합니다. "고치기"보다 "깨지지 않게" 하는 쪽이 싸게 먹힙니다.
- **If** 한 턴에 여러 부작용 도구를 병렬로 호출한다 → **Then** OpenAI SDK식 accepted 결과 보존과 재개 시 성공 호출 재실행 금지를 교정 루프보다 **먼저** 구현합니다.
- **If** 모델을 런타임에 교체하거나 포맷·노출 도구 집합이 바뀐다 → **Then** 이전 형식의 assistant 메시지를 요약하거나 제거해 히스토리 오염을 막습니다.
- **If** 교정 루프를 메인 루프 안에 중첩한다 → **Then** 바깥 종료 조건(비용, 턴, 타임아웃)이 안쪽 루프에서도 전파되는지 테스트로 고정합니다(SWE-agent #682의 교훈).

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**SRE 장애 대응 에이전트**를 가정합니다. 이 에이전트는 다음 도구 약 30개를 가집니다.

- `query_logs(service, time_range, filter)`
- `get_metrics(service, metric, window)`
- `describe_deployment(deploy_id)`
- `rollback(deploy_id)` — 부작용 있음, 승인 필요
- `run_diagnostic(cmd)` — 셸 실행

1절의 실패 유형이 모두 나타나는 환경입니다. `time_range` 누락, 존재하지 않는 `deploy_id`(확정 실패), 셸 명령 구문 오류, 병렬 조회 중 일부 타임아웃이 해당합니다. 모델은 상용 모델 1종과 오픈 웨이트 모델 1종을 함께 평가합니다.

### 5-2. 실험군

| 실험군 | 구성 | 근거 저장소 |
|---|---|---|
| **A. Baseline** | 모든 실패를 원본 예외 문자열 그대로 모델에 반환. 종료는 `max_turns=10`만 사용 | (현업 흔한 기본형) |
| **B. 오류 코드 템플릿형** | 파싱/검증 실패를 `missing_arg`, `unexpected_arg`, `invalid_json`, `unknown_tool` 등 코드로 분류 후 코드별 교정 템플릿 반환 + 도구명 별칭 정규화 + 셸 명령 사전 구문 검사 + 전역 재질의 예산 3 | SWE-agent |
| **C. 실패 의미 분리형** | 인자 검증 실패는 `ModelRetry`(도구별 예산 2), 404/403 같은 확정 실패는 `ToolFailed`(예산 미차감) + run 수준 요청 한도 | PydanticAI |
| **D. 하이브리드** | ① 노출 도구를 사건 유형별로 축소(예방) ② raw 인자 단계에서 JSON 수선 시도(수선) ③ B의 오류 코드 템플릿 + C의 실패 의미 분리(피드백) ④ 도구별 예산 + run 전역 예산 이중화(예산) ⑤ 병렬 호출의 accepted 결과 보존, 교정 성공 후 실패한 assistant 메시지 압축, 오류 메시지 화이트리스트 필터(보존·방어) | 4개 저장소 종합 |

### 5-3. 측정 지표

| 지표 | 정의 | 목적 |
|---|---|---|
| **작업 성공률** | 정답 원인 진단(라벨된 장애 시나리오) 비율 | 최종 품질 |
| **1회 내 교정 성공률** | 형식/인자 실패 후 다음 호출에서 유효 호출로 회복한 비율 | 피드백 메시지 품질 |
| **헛된 재시도율** | 확정 실패에 동일 인자로 재호출한 횟수 / 전체 확정 실패 | 실패 의미 분리 효과 |
| **작업당 토큰·LLM 호출 수** | 교정 관련 토큰 별도 집계 | 비용 |
| **부작용 중복 건수** | 같은 `rollback`/셸 명령이 재개·재시도로 2회 이상 실행된 건수 | 결과 보존 효과 |
| **크래시율** | 루프 밖으로 예외가 전파되어 종료된 비율 | 안정성 |
| **민감 정보 노출 건수** | 모델 입력에 스택 트레이스, 연결 문자열 등이 포함된 건수 | 보안 |
| **후속 형식 오류율** | 첫 형식 오류 이후 같은 세션에서 다시 발생한 형식 오류 비율 | 히스토리 오염 |

### 5-4. 검증 가설

- **H1:** B는 A보다 1회 내 교정 성공률이 높다. 오픈 웨이트 모델에서 그 차이가 더 크다. (구조화된 교정 지침의 효과)
- **H2:** C는 B보다 헛된 재시도율이 낮고, 같은 예산 안에서 작업 성공률이 높다. (확정 실패가 예산을 소모하지 않아 우회 경로를 탐색할 여력이 남기 때문)
- **H3:** D의 노출 도구 축소는 교정 루프 진입 횟수 자체를 줄여, 작업당 토큰을 B·C보다 낮춘다.
- **H4:** D의 결과 보존과 메시지 화이트리스트는 부작용 중복 및 민감 정보 노출을 0건에 가깝게 만든다. 반면 A에서는 원본 예외 반환으로 노출이 관측된다.
- **H5 (반증 조건):** 실패한 assistant 메시지 압축이 후속 형식 오류율을 낮추지 못하면, 히스토리 오염 가설은 이 도메인에서 기각하고 압축 비용을 제거합니다.

**실험 운영 메모:** 각 시나리오는 실패를 의도적으로 주입한 버전(필수 인자를 스키마 설명에서 흐리게 처리, 무효 ID 주입)과 자연 버전으로 나눕니다. 같은 seed와 시나리오 집합으로 4개 군을 반복 실행하고, 교정 관련 이벤트는 `error_code`/예외 종류 단위로 로깅해 군 간 비교가 가능하게 합니다.

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **파서 버그를 모델 오류로 오인:** Aider PR #3828처럼 정상 응답을 파서가 못 읽으면, 교정 루프가 모델에게 "틀렸다"고 반복해서 말합니다. 같은 응답 패턴이 반복 실패하면 파서 회귀를 의심하는 알람이 필요합니다.
- **관대한 정규화의 의미 왜곡:** `finish → submit` 같은 별칭은 무해한 실수를 흡수하지만, 부작용 도구(`rollback`, 제출)에 적용하면 의도하지 않은 실행을 부릅니다. 별칭은 읽기 전용 도구나 의미가 명확한 경우로 한정해야 합니다.
- **JSON 수선의 "그럴듯한 오답":** 깨진 JSON을 자동 수선하면 파싱은 통과해도 값이 잘리거나 바뀔 수 있습니다(예: 잘린 코드 문자열). 수선한 호출은 표시를 남기고, 부작용 도구에는 수선 대신 재질의를 택하는 편이 안전합니다.
- **`ToolFailed` 루프:** 확정 실패는 도구별 예산을 소모하지 않으므로, 모델이 계속 같은 확정 실패를 부르면 run 수준 한도 외에는 막을 장치가 없습니다(PydanticAI docstring이 `UsageLimits`를 요구하는 이유).
- **중첩 루프의 종료 누락:** 교정 루프 안에서 비용 한도나 타임아웃이 발생할 때의 경로가 빠지기 쉽습니다(SWE-agent #681/#682).
- **병렬 부분 실패의 메타데이터 공백:** 결과는 보존되어도 선택적 메타데이터는 불완전할 수 있습니다(PR #5332). 그 메타데이터에 의존하는 후처리는 깨질 수 있습니다.

### 6-2. 프로덕션 체크리스트

1. **[ ] 실패 의미 분류가 코드로 강제되는가?** 교정 가능(인자 오류)과 종결(확정 실패)을 예외 타입이나 오류 코드로 구분하고, 팀 컨벤션 문서와 린트/리뷰 규칙으로 일관성을 유지합니다.
2. **[ ] 예산이 최소 2계층인가?** 도구별(또는 오류 유형별) 재시도 상한과 run 전역 상한(턴, 토큰, 비용)을 함께 두고, 중첩 루프 안에서도 전역 상한이 전파되는지 테스트로 고정합니다.
3. **[ ] 모델에 돌려주는 오류가 화이트리스트를 거치는가?** 원본 예외를 그대로 반환하지 않고, 수정에 필요한 정보(누락 인자명, 허용 값, 유효 도구 목록)만 담습니다.
4. **[ ] 재시도·재개 시 성공한 부작용 호출을 다시 실행하지 않는가?** accepted 결과를 보존하고, 부작용 도구에는 멱등 키를 붙입니다.
5. **[ ] 히스토리 위생 정책이 있는가?** 포맷이나 모델이 바뀌었을 때, 그리고 교정에 성공한 뒤에 잘못된 형식의 메시지를 요약하거나 압축할지 결정해 두고, 그 효과를 후속 형식 오류율로 측정합니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "도구 호출이 실패하면 그냥 에러 메시지를 모델에 돌려주면 되지 않나요? 왜 굳이 예외를 두 종류로 나누죠?"

**모범 사고 흐름:**
1. **문제 재정의:** 모든 실패가 "인자를 고치면 해결되는 실패"는 아닙니다. 존재하지 않는 리소스나 권한 없음은 다시 불러도 결과가 같습니다.
2. **단일 처리의 비용:** 두 실패를 같은 retry 예산과 같은 "다시 시도하라" 지시로 처리하면, 모델이 확정 실패를 반복하며 예산을 소진합니다. 정작 다른 도구로 우회할 기회를 잃습니다.
3. **근거 제시:** PydanticAI는 `ModelRetry`(교정 지시 + 예산 차감)와 `ToolFailed`(결과만 전달, 예산 미차감)를 분리하고, 반복은 `UsageLimits`로 막으라고 docstring에 명시합니다.
4. **트레이드오프:** 분리의 대가는 도구 작성자의 판단 부담과 컨벤션 의존입니다. 또 `ToolFailed`는 도구별 예산 밖에 있으므로 run 수준 한도가 필수가 됩니다.
5. **결론:** "실패 의미 분리 + 2계층 예산"을 한 쌍으로 도입한다고 답합니다.

### Q2. "재시도 예산을 도구별로 둘까요, 에이전트 전역으로 둘까요?"

**모범 사고 흐름:**
1. **전역 예산(SWE-agent `max_requeries = 3`):** 구현이 단순하고 비용 상한이 명확합니다. 하지만 한 도구의 반복 실패가 다른 도구의 교정 기회까지 빼앗고, 소진되면 작업 전체가 종료됩니다.
2. **도구별 예산(PydanticAI):** 실패를 국소화하지만, 도구 수가 많으면 총 재시도량의 상한이 "도구 수 × 예산"으로 커집니다.
3. **결론:** 둘 중 하나가 아니라 **이중화**합니다. 도구별 예산은 "이 도구에서 모델이 배우지 못하고 있다"는 신호로, 전역 예산은 비용 안전장치로 씁니다.
4. **꼬리 대비:** 중첩 루프에서 전역 예산 예외가 누락될 수 있다는 점(SWE-agent #682)을 함께 언급하면 깊이가 드러납니다.

### Q3. "깨진 JSON은 자동 수선(repair)하는 게 낫나요, 모델에게 재질의하는 게 낫나요?"

**모범 사고 흐름:**
1. **수선의 장점:** LLM 호출이 추가되지 않아 지연과 비용이 0에 가깝습니다. PydanticAI의 `RawToolArgs = str | dict` 같은 raw 단계 훅이 개입 지점이 됩니다.
2. **수선의 위험:** 파싱은 통과하지만 값이 잘리거나 바뀐 "그럴듯한 오답"이 생길 수 있습니다. 부작용 도구라면 치명적입니다.
3. **재질의의 장점과 비용:** 모델이 의도를 다시 표현하므로 의미 보존이 확실하지만, 호출마다 비용이 들고 예산을 소모합니다.
4. **판단 기준:** 읽기 전용 도구나 의미가 명확한 구문 오류(후행 쉼표, 따옴표 누락)는 수선합니다. 부작용 도구나 내용이 잘린 경우는 재질의합니다. 수선 이벤트는 로깅해 모델별 빈도를 추적합니다.
5. **상류 처방:** 긴 인자 때문에 JSON이 자주 깨진다면 Aider처럼 포맷 자체를 바꾸는 선택지도 제시합니다. "고치기보다 깨지지 않게 하기"입니다.

### Q4. "병렬 도구 호출 중 하나가 실패했을 때 재시도를 어떻게 설계하나요?"

**모범 사고 흐름:**
1. **핵심 위험:** 전체를 다시 실행하면 이미 성공한 부작용 호출(예: 롤백, 결제)이 중복됩니다.
2. **근거 제시:** OpenAI Agents SDK PR #5332는 형제 도구가 실패해도 accepted call/output 쌍을 히스토리와 `RunState`에 보존합니다. run은 실패를 보고하되 거부된 출력은 게시하지 않습니다. 즉 "실패 보고와 결과 보존을 분리"합니다.
3. **accepted 판정 시점의 의미:** guardrail과 provider 변환을 통과한 뒤에만 accepted로 기록해야, 검증되지 않은 출력이 히스토리를 오염시키지 않습니다.
4. **트레이드오프:** 보존 계층은 상태 관리 복잡도를 높이고, 메타데이터가 불완전하게 남을 수 있습니다. 동시성 상한(`max_function_tool_concurrency`)은 provider 측 `parallel_tool_calls`와 별개라 모델이 만드는 호출 수 자체는 통제하지 못한다는 점도 짚습니다.
5. **결론:** "교정 루프는 실패한 호출만 다시 하게 해야 하며, 그 전제는 결과 보존 계층과 부작용 도구의 멱등 키"라고 정리합니다.
