---
repo_id: "swe-agent"
title: "SWE-agent"
github: "SWE-agent/SWE-agent"
commit_sha: "3ea751c087f32b16e039a2233dd6eefecef325d5"
chapters: ["01", "13", "04", "06"]
---

# SWE-agent 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [SWE-agent/SWE-agent](https://github.com/SWE-agent/SWE-agent)
- **분석 기준 커밋:** [`3ea751c087f3`](https://github.com/SWE-agent/SWE-agent/tree/3ea751c087f32b16e039a2233dd6eefecef325d5)

## 핵심 아키텍처 요약
SWE-agent는 DefaultAgent가 LM에 질의하고, ParseFunction(FunctionCallingParser, ThoughtActionParser 등)으로 thought와 action을 분리한 뒤, ToolHandler를 통해 SWEEnv(swerex 기반 컨테이너)에서 명령을 실행하는 루프로 동작합니다. 실행 결과(observation)는 TemplateConfig의 템플릿으로 감싸 히스토리에 추가되고, 다음 질의 전에 history_processors 체인(LastNObservations, ClosedWindow, CacheControl 등)을 거쳐 압축과 캐시 마킹이 이루어집니다. ACI 관점에서는 YAML 번들로 도구를 정의하고 이를 OpenAI function-calling 스키마로 자동 변환합니다. 또 인터랙티브 명령을 차단하고 PAGER를 비활성화해 에이전트가 막히지 않는 셸 환경을 만듭니다. 비용과 루프는 인스턴스별/전체 비용 한도, 호출 수 한도, 명령 타임아웃, 연속 타임아웃 횟수, 포맷 오류 재질의 횟수(max_requeries)로 이중삼중 제한합니다. RetryAgent와 Reviewer/Chooser 루프는 여러 시도 중 최선의 해답을 고릅니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `DefaultAgent / RetryAgent` | 메인 실행 루프와 템플릿 구성, 다중 시도 재시도 및 남은 예산 기반 시도별 비용 한도 조정 | [agents.py](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py) |
| `History Processors` | LM 질의 전 히스토리를 변형. 오래된 관측 생략, 중복 파일 윈도우 축약, 정규식 제거, Anthropic 캐시 마킹 담당 | [history_processors.py](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py) |
| `ToolConfig / ToolHandler / ToolFilterConfig` | 도구 번들 로딩, 중복 도구 검출, 인터랙티브 명령 차단, 환경 변수 설정, 실행 타임아웃 관리 | [tools.py](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py) |
| `ParseFunction 계열 파서` | 모델 응답을 thought와 action으로 파싱하고, 실패 시 형식별 오류 메시지 템플릿 제공 | [parsing.py](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/parsing.py) |
| `Command / Argument` | 도구 정의 스키마 검증과 OpenAI function-calling 툴 정의로의 변환 | [commands.py](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py) |
| `GenericAPIModelConfig / InstanceStats / GLOBAL_STATS` | litellm 기반 모델 설정, 재시도/폴백, 비용·토큰·호출 수 추적 | [models.py](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py) |
| `Reviewer / ScoreRetryLoop / ChooserRetryLoop` | 여러 시도의 결과를 LM으로 평가하거나 선택해 최적 해답을 고르는 재시도 루프 | [reviewer.py](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/reviewer.py) |

## 추출된 핵심 메커니즘

### [Ch.01] 관측 문자 수 절단 + 플러그형 HistoryProcessor 체인으로 컨텍스트 압축
단일 관측은 `max_observation_length`(100,000자)를 넘으면 잘립니다. 이때 생략된 문자 수와 함께 'head/tail/grep을 쓰라'는 행동 지침을 모델에 돌려줍니다. 누적 히스토리는 `history_processors` 리스트를 순서대로 적용해 압축합니다. `LastNObservations`는 최근 n개 관측만 남기고 나머지를 'Old environment output: (N lines omitted)'로 치환합니다. `ClosedWindowHistoryProcessor`는 같은 파일의 이전 에디터 윈도우를 'Outdated window ...'로 축약합니다. 태그 기반 예외 처리(`keep_output`/`remove_output`)로 중요한 관측은 보존할 수 있습니다.

**동작 흐름:**
- 도구 실행 결과 수신 → len(observation) > max_observation_length이면 next_step_truncated_observation_template으로 observation[:max]와 elided_chars 안내 삽입
- 히스토리에 message_type='observation'으로 추가
- TagToolCallObservations가 지정된 function_names의 action에 tags(keep_output) 부착
- LastNObservations._get_omit_indices: observation 인덱스 중 첫 번째(instance template)를 제외하고 (len//polling)*polling - n 이전 항목을 생략 대상으로 선정
- 생략 대상은 _get_content_stats로 줄 수와 이미지 수만 남긴 요약 문자열로 교체. always_keep/always_remove 태그가 우선 적용됨
- ClosedWindowHistoryProcessor는 히스토리를 역순 순회하며 '[File: ...]' 패턴별 마지막 윈도우만 유지하고 이전 윈도우의 번호 매긴 라인 블록을 축약
- RemoveRegex는 기본 패턴 '<diff>.*</diff>'를 keep_last 이전 항목에서 제거

**핵심 파라미터/상수:** `max_observation_length = 100_000 (문자 기준)`, `LastNObservations.n (원 논문 설정 n: 5), polling = 1`, `always_remove_output_for_tags = {'remove_output'}`, `always_keep_output_for_tags = {'keep_output'}`, `RemoveRegex.remove = ['<diff>.*</diff>'], keep_last = 0`, `history_processors 기본값 = [DefaultHistoryProcessor()] (무변형)`

**실제 구현 코드:**
- [agents.py (L69-L82)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py#L69-L82) — `TemplateConfig.next_step_truncated_observation_template / max_observation_length`: 관측 절단 템플릿과 100,000자 임계값
- [history_processors.py (L85-L176)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L85-L176) — `LastNObservations`: 최근 n개 관측 유지, polling, 태그 기반 유지/제거 로직
- [history_processors.py (L179-L212)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L179-L212) — `TagToolCallObservations`: 특정 도구 호출에 keep_output 태그 부착
- [history_processors.py (L215-L258)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L215-L258) — `ClosedWindowHistoryProcessor`: 파일별 마지막 윈도우만 남기고 이전 윈도우 축약
- [history_processors.py (L305-L320)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L305-L320) — `RemoveRegex`: 정규식 패턴으로 히스토리 내용 제거
- [agents.py (L149-L161)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py#L149-L161) — `DefaultAgentConfig.history_processors`: 기본 프로세서 체인 구성 지점

- 📌 **개발자 직접 근거:** history_processors.py LastNObservations docstring: 'This is our most classic history processor, used in the original paper to elide but the last 5 observations.' / history_processors.py docstring: 'most SotA models can now fit a lot of context, so generally this history processor is not always needed anymore.' / history_processors.py _get_omit_indices 주석: 'We never remove the first observation, as it is the instance template' / agents.py next_step_truncated_observation_template: 'Please try a different command that produces less output or use head/tail/grep/redirect the output to a file.'
- 🧠 **AI 코드 추론:** 기본값을 무변형 DefaultHistoryProcessor로 둔 것은 대형 컨텍스트 모델 시대에 캐시 효율을 압축보다 우선한다는 선택으로 보임 / 관측 절단을 문자 단위로 처리해 토크나이저 의존 없이 저비용으로 상한을 보장함 / 줄 수만 남기는 플레이스홀더는 과거에 출력이 있었다는 사실을 남겨, 모델이 행동 이력의 연속성을 잃지 않게 하려는 의도로 보임

### [Ch.13] 마지막 N개 사용자 메시지에만 ephemeral 캐시 마킹 + 스레드 고정 API 키로 캐시 적중 유지
`CacheControlHistoryProcessor`는 매 질의마다 모든 메시지의 cache_control을 지웁니다. 그 뒤 역순으로 user/tool 역할 메시지 중 마지막 `last_n_messages`(기본 2)개에만 `{'type': 'ephemeral'}`을 붙여 Anthropic의 멀티턴 캐시를 활용합니다. `LastNObservations.polling`은 생략 경계를 polling 스텝마다만 이동시켜 캐시 무효화 빈도를 낮춥니다. 배치 실행에서는 `choose_api_key_by_thread`로 같은 스레드가 항상 같은 API 키를 쓰게 해 키 간 캐시 분산을 막습니다.

**동작 흐름:**
- 질의 전 CacheControlHistoryProcessor.__call__ → reversed(history) 순회
- 각 entry에 _clear_cache_control 적용 (content 리스트 항목과 entry 자체에서 cache_control 제거)
- n_tagged < last_n_messages, role ∈ tagged_roles, i_entry >= last_n_messages_offset이면 _set_cache_control로 ephemeral 마킹
- _set_cache_control: 문자열 content를 [{'type':'text', ..., 'cache_control'}] 리스트로 변환. role=='tool'이면 마킹을 entry 레벨로 이동
- choose_api_key: threading.current_thread().name을 _THREADS_THAT_USED_API_KEYS에 등록 → thread_idx % len(api_keys)로 키 고정

**핵심 파라미터/상수:** `last_n_messages = 2 (재샘플링/동시 실행 시 1 권장)`, `last_n_messages_offset = 0`, `tagged_roles = ['user', 'tool']`, `cache_control = {'type': 'ephemeral'}`, `choose_api_key_by_thread = True`, `LastNObservations.polling = 1 (n ~ n+polling개 관측 유지)`

**실제 구현 코드:**
- [history_processors.py (L46-L67)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L46-L67) — `_clear_cache_control / _set_cache_control`: 캐시 마킹 해제/설정과 tool 역할 우회 처리
- [history_processors.py (L261-L302)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L261-L302) — `CacheControlHistoryProcessor`: 마지막 N개 user/tool 메시지에 롤링 캐시 마킹
- [history_processors.py (L117-L122)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L117-L122) — `LastNObservations.polling`: 캐시 무효화 빈도를 낮추는 polling 파라미터
- [models.py (L119-L123)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L119-L123) — `GenericAPIModelConfig.choose_api_key_by_thread`: 스레드별 API 키 고정 설정
- [models.py (L172-L190)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L172-L190) — `GenericAPIModelConfig.choose_api_key`: 스레드 인덱스 기반 키 선택

- 📌 **개발자 직접 근거:** history_processors.py CacheControlHistoryProcessor docstring: 'Use this when running with anthropic claude.' / history_processors.py last_n_messages docstring: 'In most cases this should be set to 2 (caching for multi-turn conversations). When resampling and running concurrent instances, you want to set it to 1.' / history_processors.py polling docstring: 'This is useful for caching, as we want to remove more and more messages, but every time we change the history, we need to cache everything again.' / models.py choose_api_key_by_thread docstring: 'This ensures that with run-batch, we use the same API key within a single-thread so that prompt caching still works.'
- 🧠 **AI 코드 추론:** 매번 전체 마킹을 지우고 다시 붙이는 방식은 상태를 두지 않는(idempotent) 설계라, 히스토리가 어떻게 변형돼도 브레이크포인트 수 제한을 넘지 않게 해 줌 / polling은 압축률과 캐시 적중률 사이의 트레이드오프를 하나의 정수로 노출하는 단순한 해법임

### [Ch.04] 인터랙티브 명령 차단·페이저 무력화·YAML 번들→함수 스키마 자동 변환으로 ACI 설계
에이전트가 응답 없는 프로세스에 갇히지 않도록 환경을 비대화형으로 만듭니다. `ToolFilterConfig`는 vim/less/tail -f 같은 접두 일치 명령과 python/bash 같은 단독 실행 명령을 차단합니다. `env_variables`는 PAGER=cat, TQDM_DISABLE=1 등으로 출력 노이즈를 억제합니다. 도구는 `Bundle`(config.yaml)로 정의되며 `hidden_tools`로 일부를 숨길 수 있습니다. 각 정의는 `Command.validate_arguments`로 정적 검증된 뒤 `get_function_calling_tool`로 OpenAI 함수 스키마로 변환됩니다.

**동작 흐름:**
- ToolConfig.commands: enable_bash_tool이면 BASH_COMMAND 추가 → 각 Bundle.commands(hidden_tools 제외) 수집 → 이름 중복 시 출처 파일을 포함한 ValueError
- Command.validate_arguments: 필수 인자가 선택 인자 뒤에 오는지, 이름 중복, ARGUMENT_NAME_PATTERN 일치, invoke_format 키와 인자 일치 여부 검증
- ToolConfig.tools → command.get_function_calling_tool()로 {type:function, parameters:{properties, required, enum}} 생성
- 비 function-calling 파서일 때는 generate_command_docs로 command_docs를 만들어 시스템 프롬프트에 주입
- 실행 전 blocklist / blocklist_standalone / block_unless_regex로 액션 차단 → blocklist_error_template로 'not supported' 피드백

**핵심 파라미터/상수:** `blocklist = ['vim','vi','emacs','nano','nohup','gdb','less','tail -f','python -m venv','make']`, `blocklist_standalone = ['python','python3','ipython','bash','sh',...,'su']`, `block_unless_regex = {'radare2': ..., 'r2': ...} (-c 옵션 필요)`, `env_variables = {PAGER: cat, MANPAGER: cat, LESS: -R, PIP_PROGRESS_BAR: off, TQDM_DISABLE: 1, GIT_PAGER: cat}`, `ARGUMENT_NAME_PATTERN = r'[a-zA-Z_][a-zA-Z0-9_-]*'`, `submit_command = 'submit'`

**실제 구현 코드:**
- [tools.py (L29-L72)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L29-L72) — `ToolFilterConfig`: 인터랙티브 명령 블록리스트와 정규식 예외
- [tools.py (L94-L104)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L94-L104) — `ToolConfig.env_variables`: 페이저/진행바 비활성화 환경 변수
- [tools.py (L167-L224)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L167-L224) — `ToolConfig.commands / tools / model_post_init`: 번들 수집, 중복 검출, 함수 스키마 및 command_docs 생성
- [bundle.py (L17-L57)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/bundle.py#L17-L57) — `Bundle`: config.yaml 로딩과 hidden_tools 필터
- [commands.py (L133-L205)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L133-L205) — `Command.get_function_calling_tool / validate_arguments`: OpenAI 툴 스키마 변환과 인자 정의 검증
- [commands.py (L209-L223)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/commands.py#L209-L223) — `BASH_COMMAND`: 기본 bash 도구 정의

- 📌 **개발자 직접 근거:** tools.py ToolFilterConfig docstring: 'Filter out commands that are blocked by the environment (for example interactive commands like `vim`).' / parsing.py 모듈 docstring: 'If you do not use the FunctionCallingParser, you need to include documentation about the available tools in your system prompt ... {{command_docs}}' (#1130 참조) / agents.py command_cancelled_timeout_template: 'A common source of this error is if the command is interactive or requires user input'
- 🧠 **AI 코드 추론:** 환경 변수로 페이저를 cat으로 바꾸는 방식은 도구 래퍼를 늘리지 않고도 git/man 출력을 비대화형으로 만드는 저비용 ACI 개선임 / 하나의 Command 정의에서 함수 스키마와 텍스트 문서를 모두 생성해, function calling 모델과 텍스트 파서 모델 모두를 같은 도구 세트로 지원함

### [Ch.04] 파서별 오류 코드 템플릿과 max_requeries 기반 형식 오류 재질의
모델 응답 파싱이 실패하면 `FormatError`/`FunctionCallingFormatError`를 던지고, 파서별 `error_message`를 Jinja 템플릿으로 렌더링해 모델에 되돌려 줍니다. 이때 오류 코드는 missing, multiple, unexpected_arg 등으로 구분됩니다. bash 구문 오류는 `bash -n` 결과를 담은 `shell_check_error_template`로, 차단 명령은 blocklist 템플릿으로 피드백합니다. 이런 재질의는 `max_requeries`(3회)로 제한되어 형식 오류 루프를 끊습니다.

**동작 흐름:**
- 모델 응답 → parse_function(model_response, commands) 호출
- XMLFunctionCallingParser: FN_REGEX_PATTERN 매칭 실패 시 FormatError → 도구 이름 별칭 정규화(execute_bash→bash, finish→submit)
- 필수 인자 누락이면 'Required argument(s) missing', 허용되지 않은 인자면 'Unexpected argument(s)'. end_name은 무시
- view_range를 '[x, y]' 정규식으로 검증한 뒤 json.loads
- 오류 시 format_error_template(error_code, exception_message)를 렌더링해 재질의
- _BlockedActionError / bash 구문 오류도 같은 재질의 경로를 탐 → max_requeries 초과 시 종료

**핵심 파라미터/상수:** `max_requeries = 3`, `error_code ∈ {'missing','multiple','incorrect_args','invalid_json','invalid_command','missing_arg','unexpected_arg'}`, `FN_REGEX_PATTERN = r'<function=([^>]+)>\n(.*?)</function>'`, `FN_PARAM_REGEX_PATTERN = r'<parameter=([^>]+)>(.*?)</parameter>'`, `shell_check_error_template ('Your bash command contained syntax errors and was NOT executed...')`

**실제 구현 코드:**
- [parsing.py (L225-L320)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/parsing.py#L225-L320) — `XMLFunctionCallingParser`: 오류 코드별 템플릿, 별칭 정규화, 인자 검증
- [parsing.py (L109-L165)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/parsing.py#L109-L165) — `ThoughtActionParser`: 중첩되지 않은 마지막 코드 블록을 액션으로 추출
- [exceptions.py (L6-L24)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/exceptions.py#L6-L24) — `FormatError / FunctionCallingFormatError`: error_code를 담은 형식 오류 예외
- [agents.py (L102-L120)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py#L102-L120) — `TemplateConfig.shell_check_error_template / command_cancelled_timeout_template`: bash 구문 오류와 타임아웃 피드백 템플릿
- [agents.py (L158-L161)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py#L158-L161) — `DefaultAgentConfig.max_requeries`: 형식/차단/구문 오류 재질의 상한

- 📌 **개발자 직접 근거:** agents.py max_requeries docstring: 'Maximum number of times to requery the model after an error, such as a formatting error, a blocked action, or a bash syntax error.' / parsing.py XMLFunctionCallingParser 주석: 'Handle different names in SWE-agent vs. SWE-gym' / parsing.py 주석: 'sometimes the model will include the end_name in the arguments - just ignore it'
- 🧠 **AI 코드 추론:** 오류를 예외 계층으로 표준화하고 템플릿으로 메시지를 분리해, 파서를 교체해도 재질의 루프 로직은 그대로 재사용할 수 있게 설계됨 / error_code를 extra_info로 노출해 템플릿 분기에 쓰는 구조는, 오류 유형에 따라 다른 교정 전략을 프롬프트 레벨에서 구현한 것임

### [Ch.06] 인스턴스/전체 비용·호출 한도 + 실행 타임아웃 3중 제한과 지수 백오프 API 재시도
모델 레벨에서는 `per_instance_cost_limit`(기본 $3), `total_cost_limit`, `per_instance_call_limit`, `max_input_tokens`를 검사합니다. 초과 시 각각 Instance/Total/CallLimitExceededError, ContextWindowExceededError를 던져 실행을 끝냅니다. 환경 레벨에서는 명령당 30초, 전체 1800초, 연속 타임아웃 3회로 루프를 끊습니다. 일시적 API 오류는 tenacity의 wait_random_exponential(10~120초)로 최대 20회 재시도하고, litellm fallbacks로 대체 모델을 씁니다. RetryAgent는 남은 예산으로 시도별 비용 한도를 줄여 전체 예산을 지킵니다.

**동작 흐름:**
- 각 질의마다 InstanceStats(instance_cost, tokens_sent/received, api_calls)와 GLOBAL_STATS(total_cost, GLOBAL_STATS_LOCK) 갱신
- 한도 초과 → CostLimitExceededError 하위 예외 또는 ContextWindowExceededError로 종료(exit_status) 처리
- API 오류 → Retrying(stop_after_attempt(retries), wait_random_exponential(min_wait, max_wait), retry_if_not_exception_type)로 재시도. 그래도 실패하면 fallbacks 시도
- 명령 실행이 execution_timeout을 넘으면 command_cancelled_timeout_template로 피드백. 연속 max_consecutive_execution_timeouts회면 종료
- 누적 실행 시간이 total_execution_timeout을 넘으면 _TotalExecutionTimeExceeded로 다음 스텝 전에 중단
- RetryAgent._setup_agent: remaining_budget = retry_loop.cost_limit - total_instance_stats.instance_cost → per_instance_cost_limit보다 작으면 그 값으로 축소

**핵심 파라미터/상수:** `per_instance_cost_limit = 3.0`, `total_cost_limit = 0.0 (비활성)`, `per_instance_call_limit = 0 (비활성)`, `RetryConfig: retries = 20, min_wait = 10, max_wait = 120`, `execution_timeout = 30, install_timeout = 300, total_execution_timeout = 1800`, `max_consecutive_execution_timeouts = 3`, `max_input_tokens / max_output_tokens (0이면 검사 비활성)`, `ScoreRetryLoopConfig.min_budget_for_new_attempt = 0.0`

**실제 구현 코드:**
- [models.py (L55-L63)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L55-L63) — `RetryConfig`: API 재시도 횟수와 랜덤 지수 대기 범위
- [models.py (L73-L139)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L73-L139) — `GenericAPIModelConfig`: 비용/호출 한도, fallbacks, max_input/output_tokens
- [models.py (L273-L303)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L273-L303) — `GlobalStats / GLOBAL_STATS_LOCK / InstanceStats`: 전역·인스턴스 비용 추적과 스레드 안전 잠금
- [exceptions.py (L27-L54)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/exceptions.py#L27-L54) — `ContextWindowExceededError / CostLimitExceededError 계층`: 종료 사유별 예외 정의
- [tools.py (L139-L152)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/tools/tools.py#L139-L152) — `ToolConfig 타임아웃 설정`: 명령·설치·전체 실행 타임아웃과 연속 타임아웃 상한
- [agents.py (L303-L319)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/agents.py#L303-L319) — `RetryAgent._setup_agent`: 남은 예산으로 시도별 비용 한도 축소

- 📌 **개발자 직접 근거:** tools.py total_execution_timeout docstring: 'Does not interrupt running commands, but will stop the agent for the next step.' / models.py RetryConfig docstring: 'How often to retry after a failure (e.g., from a rate limit)' / models.py GLOBAL_STATS docstring: 'Please use the GLOBAL_STATS_LOCK lock when accessing this object to avoid race conditions.' / reviewer.py ScoreRetryLoopConfig.cost_limit docstring: 'The last review is not included in the cost limit, because we would waste the last attempt if we couldn't score it.'
- 🧠 **AI 코드 추론:** 한도 초과를 모두 예외로 통일한 것은 메인 루프에서 종료 처리(autosubmit, exit_status 기록)를 한 곳에 모으기 위한 설계로 보임 / retry_if_not_exception_type로 비용 초과나 설정 오류 같은 논리적 실패는 재시도에서 빼고, 레이트리밋 같은 일시적 오류만 재시도하도록 구분한 것으로 추론됨 / 연속 타임아웃 카운트는 같은 대화형 명령을 반복하는 루프를 간접적으로 탐지하는 장치 역할을 함
