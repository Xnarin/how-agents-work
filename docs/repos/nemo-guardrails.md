---
repo_id: "nemo-guardrails"
title: "NVIDIA NeMo Guardrails"
github: "NVIDIA-NeMo/Guardrails"
commit_sha: "7b101d48becbc26fcd3c43a886200bc418e8a09c"
chapters: ["17"]
---

# NVIDIA NeMo Guardrails 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [NVIDIA-NeMo/Guardrails](https://github.com/NVIDIA-NeMo/Guardrails)
- **분석 기준 커밋:** [`7b101d48becb`](https://github.com/NVIDIA-NeMo/Guardrails/tree/7b101d48becbc26fcd3c43a886200bc418e8a09c)

## 핵심 아키텍처 요약
NeMo Guardrails는 LLM 호출 앞뒤와 도구 호출 경계에 '레일(Rail)'을 끼워 넣는 프로그래머블 가드레일 엔진입니다. 실행 엔진은 두 가지입니다. 하나는 Colang 이벤트 루프 기반의 범용 엔진 `LLMRails`/`RuntimeV1_0`이고, 다른 하나는 manifest 기반으로 레일을 미리 컴파일해 요청마다 액션 하나만 await하는 최적화 엔진 `IORails`입니다. 각 레일 액션(content safety, YARA injection detection, tool safety check 등)은 엔진 중립적인 `RailOutcome`(allow/block/transform)을 반환합니다. 액션이 실패하면 fail-closed로 차단 결과로 변환됩니다. 지연을 줄이기 위해 flow 병렬 실행, 입력 레일 판정 전 투기적(speculative) 생성, 안전성 판정 캐시, 동시성 admission 한도를 함께 사용합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `LLMRails` | Colang 런타임 기반 범용 레일 엔진의 진입점입니다. 병렬 출력 레일 스트리밍 액션 등을 등록합니다. | [llmrails.py](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/rails/llm/llmrails.py) |
| `IORails` | 입출력 content safety 같은 지원 flow에 특화된 최적화 엔진입니다. admission 한도, 투기적 생성, 스트리밍 거부 처리를 담당합니다. | [iorails.py](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py) |
| `CompiledRail` | manifest의 `RailSurface`를 엔진 생성 시점에 실행 계획으로 고정합니다. 요청마다 액션을 호출하고, 예외는 fail-closed outcome으로 변환합니다. | [compiled_rail.py](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py) |
| `RuntimeV1_0` | Colang 1.0 이벤트 루프입니다. `_run_flows_in_parallel`로 여러 레일 flow를 동시에 실행합니다. | [runtime.py](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py) |
| `injection_detection actions` | YARA 규칙으로 SQL/코드/템플릿/XSS 인젝션을 탐지하고 reject/omit 정책을 적용합니다. | [actions.py](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/injection_detection/actions.py) |
| `content_safety actions/manifest` | LLM 판정(llama_guard 등)으로 입력과 출력의 정책 위반을 분류하고, 결과를 캐시합니다. | [actions.py](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/content_safety/actions.py) |
| `tool_safety_check manifest` | 도구 호출 인자(TOOL_CALL)와 도구 결과(TOOL_RESULT)를 LLM으로 검사하는 per-tool 레일 선언입니다. | [rail.py](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/tool_safety_check/rail.py) |
| `GuardrailsMiddleware` | LangChain agent의 before_model/after_model 훅에서 입출력 레일을 실행합니다. 차단 시 `jump_to: end`로 루프를 종료합니다. | [middleware.py](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/integrations/langchain/middleware.py) |

## 추출된 핵심 메커니즘

### [Ch.17] 레일 flow를 별도 이벤트 루프 태스크로 병렬 실행하고 stop 신호로 결과 병합
`_run_flows_in_parallel`은 레일 flow마다 이벤트 리스트를 복사합니다. 복사본에 `start_flow` 이벤트를 붙여 독립 태스크로 실행하므로, 여러 입출력 레일의 지연이 직렬로 누적되지 않습니다. 각 태스크 결과에 'BotIntent stop' 또는 '*Exception' 이벤트가 있으면 post_event를 붙이지 않아 차단 신호를 보존합니다. LLMRails는 출력 레일 병렬 스트리밍을 전용 액션 이름으로 따로 다룹니다.

**동작 흐름:**
- pre_events/post_events 길이가 flows 수와 일치하는지 검증
- flow별로 `events.copy()` → `_get_flow_params`/`_normalize_flow_id`로 `start_flow` 이벤트 추가
- `flow_uid = f'{flow_id}:{uuid4}'`로 고유 ID 부여 → `task_call_helper`로 태스크 생성
- 결과에 stop/Exception 이벤트가 없을 때만 post_event를 append하고 processing log에 기록
- 액션 실패 시 `_internal_error_action_result`가 'inform internal error occurred' 후 'stop' intent를 내보내 이후 LLM 생성을 중단

**핵심 파라미터/상수:** `_PARALLEL_OUTPUT_RAILS_ACTION = 'run_output_rails_in_parallel_streaming'`, `_PARALLEL_OUTPUT_RAILS_PARAM = 'output rails'`, `이벤트 폭주 안전장치: len(new_events) > 300 이면 Exception('Too many events.')`

**실제 구현 코드:**
- [runtime.py (L263-L320)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py#L263-L320) — `RuntimeV1_0._run_flows_in_parallel`: flow별 이벤트 복사, start_flow 주입, stop 감지 후 post_event 부착
- [runtime.py (L233-L261)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py#L233-L261) — `_internal_error_action_result`: 실패 시 내부 오류 발화와 stop intent로 추가 생성을 차단
- [runtime.py (L183-L189)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/colang/v1_0/runtime/runtime.py#L183-L189) — `generate_events`: Listen 도달 시 종료, 300 이벤트 초과 시 안전 중단
- [llmrails.py (L122-L122)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/rails/llm/llmrails.py#L122-L122) — `_PARALLEL_OUTPUT_RAILS_ACTION`: 출력 레일 병렬 스트리밍 전용 액션 이름

- 📌 **개발자 직접 근거:** runtime.py L273 docstring: 'Running flows in parallel is done by triggering a separate event loop with a start_flow event for each flow, in the context of the current event loop.' / runtime.py L308 주석: 'Copy the events to avoid modifying the original list' / runtime.py L255 주석: 'Stop execution to prevent further LLM generation after internal error' / PR #1295: 입출력 레일 병렬 실행 섹션과 예제 설정을 문서에 추가
- 🧠 **AI 코드 추론:** 레일을 하위 이벤트 루프로 격리해 기존 Colang 의미론을 그대로 재사용하면서 병렬성을 얻는 설계로 보입니다. / stop/Exception이 있으면 post_event를 붙이지 않는 것은 'rail 통과' 이벤트가 차단 결과를 덮어쓰지 못하게 하는 안전 장치로 해석됩니다.

### [Ch.17] YARA 규칙 기반 코드/SQL/XSS 인젝션 탐지와 reject·omit 정책
LLM 출력이나 실행 직전 텍스트를 YARA 규칙으로 스캔해 SQL, 코드, 템플릿, XSS 인젝션을 탐지합니다. 정책은 `reject`(차단), `omit`(매칭 바이트 구간 삭제), `sanitize`(미구현)로 나뉩니다. omit은 매칭 구간의 합집합을 UTF-8 바이트 단위로 잘라냅니다. 텍스트가 바뀌지 않았거나 reject 정책이면 `RailOutcome.block`을 반환합니다.

**동작 흐름:**
- `_validate_injection_config`: action이 ActionOptions(reject/omit/sanitize)에 속하는지, yara_path가 디렉터리인지 검증
- `_extract_injection_config` → `_load_rules`: 인라인 yara_rules 또는 `YARA_DIR/{rule}.yara`를 `yara.compile`, SyntaxError는 ValueError로 변환
- reject 경로는 `_reject_injection(text, rules)`로 매칭된 규칙명 반환
- omit 경로는 `_omit_injection`: 매칭 instance의 (offset, offset+matched_length)를 정렬·병합 후 삭제
- `_injection_detection_outcome`: reject이거나 omit 후 텍스트 불변이면 block, 텍스트가 바뀌면 `TransformTarget.BOT_MESSAGE`로 transform, 그 외 allow

**핵심 파라미터/상수:** `YARA_DIR = Path(__file__).parent/'yara_rules'`, `ActionOptions: 'reject' | 'omit' | 'sanitize'`, `metadata 필드: is_injection, detections, action (원문 텍스트 제외)`

**실제 구현 코드:**
- [actions.py (L57-L76)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/injection_detection/actions.py#L57-L76) — `_injection_detection_outcome`: reject/omit 결과를 block·transform·allow RailOutcome으로 매핑
- [actions.py (L170-L205)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/injection_detection/actions.py#L170-L205) — `_load_rules`: 인라인 소스 또는 파일 경로로 YARA 규칙 컴파일
- [actions.py (L208-L259)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/injection_detection/actions.py#L208-L259) — `_omit_injection`: 매칭 바이트 범위의 합집합 삭제와 범위 유효성 검증
- [actions.py (L262-L287)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/injection_detection/actions.py#L262-L287) — `_sanitize_injection`: sanitize는 위험해 미구현 상태로 명시
- [actions.py (L296-L320)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/injection_detection/actions.py#L296-L320) — `_reject_injection`: 출력·실행 가드레일 용도의 탐지 함수

- 📌 **개발자 직접 근거:** actions.py L213-216: 'The caller must re-scan the result because deletion can assemble new injection patterns.' / actions.py L269-271: 'Sanitizing malicious input instead of rejecting or omitting it is inherently risky and generally not recommended.' / actions.py L300: 'This function is recommended as an output or execution guardrail.' / actions.py L63-64: 원문 텍스트는 outcome metadata에서 의도적으로 제외(로그·트레이싱 유출 방지) / PR #1091: '(sql, code, template, xss) injection detection support'
- 🧠 **AI 코드 추론:** omit 후 텍스트가 원문과 같으면 block하는 것은 '탐지했지만 제거하지 못함'을 통과로 오판하지 않기 위한 fail-closed 처리로 보입니다. / 바이트 오프셋 기반 삭제는 YARA가 match 데이터를 잘라내거나 XOR 디코딩하는 경우에도 정확한 범위를 쓰기 위한 선택입니다.

### [Ch.17] Manifest 선언으로 레일을 사전 컴파일하고 예외는 fail-closed 차단으로 변환
각 레일 패키지는 `RailManifest`/`RailSurface`로 방향(INPUT/OUTPUT/TOOL_CALL/TOOL_RESULT), 액션 참조, 파라미터 바인딩, 프라이버시 속성을 선언합니다. `CompiledRail`은 엔진 생성 시 이 선언을 실행 계획으로 고정합니다. 요청마다 `action(**kwargs)`를 한 번 호출하고, 예외는 `rail_error_outcome`으로 차단 결과로 바꿉니다. 설정 오류는 서빙 중이 아니라 컴파일 시점의 `RailCompilationError`로 드러납니다.

**동작 흐름:**
- 레일 패키지가 `RailManifest(spec=RailSpec(surfaces=(RailSurface(direction, action=ActionRef, bindings))))` 선언
- `compile_rail`이 surface를 해석해 `_BoundParameter`(고정값)와 `_ContextParameter`(요청별 값)로 분리
- 요청 시 `execute` → 레일 전용 `processing_log_var` sink 설치 → `action_span` 트레이싱
- `_invoke`: 동기 액션이면 그대로, awaitable이면 await → `require_rail_outcome`로 타입 강제
- 예외 발생 시 `rail_error_outcome(span, surface_name, exc)`로 차단 → `RailExecution(outcome, llm_calls)` 반환

**핵심 파라미터/상수:** `_CONTEXT_KEYS = ('user_message', 'bot_message', 'tool_call', 'tool_result', 'tool_definition')`, `RailPrivacy(sends_user_text=True, sends_bot_text=True) (content_safety)`, `ModelRequirement(type='content_safety', required=True)`

**실제 구현 코드:**
- [compiled_rail.py (L62-L68)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L62-L68) — `RailCompilationError`: 컴파일 시점 전용 오류, 요청 중 실패는 차단 outcome
- [compiled_rail.py (L150-L163)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L150-L163) — `_ContextParameter / _CONTEXT_KEYS`: 요청별 대화 변수는 고정하지 않음
- [compiled_rail.py (L236-L284)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L236-L284) — `CompiledRail.execute / _invoke`: 로그 sink 격리, 예외를 rail_error_outcome으로 변환, sync/async 액션 겸용
- [compiled_rail.py (L286-L314)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L286-L314) — `_call_kwargs / _request_dependencies`: 시그니처가 받는 이름만 주입
- [rail.py (L45-L97)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/content_safety/rail.py#L45-L97) — `RAIL (content_safety)`: 입출력 surface, 바인딩, 모델 요구사항, 프라이버시 선언

- 📌 **개발자 직접 근거:** compiled_rail.py L18-22: 엔진 생성 시 한 번 빌드되고, 이후 각 요청은 'one await action(**kwargs)' / compiled_rail.py L65-66: 'a rail that fails mid-request produces a blocking outcome through rail_guard instead' / compiled_rail.py L278-281: 동기 액션을 무조건 await하면 'the fail-closed envelope would report a working rail as a block' / compiled_rail.py L154-155: 요청 텍스트를 고정하면 이후 요청이 첫 요청에 묶이므로 컨텍스트 파라미터는 요청마다 채움 / PR #2157: lazy 참조로 discovery 비용을 낮추고 잘못된 바인딩은 카탈로그 구성 시 실패
- 🧠 **AI 코드 추론:** Colang 이벤트 루프를 우회하고 선언적 계약으로 레일을 직접 호출해, 고처리량 경로와 범용 경로를 분리하는 이원화 전략입니다. / 보안 제품 특성상 가용성보다 안전성을 우선해 오류를 차단으로 처리했습니다. 대신 차단 원인을 span에 기록해 운영자가 오류 차단과 정책 차단을 구분하도록 했습니다.

### [Ch.17] 도구 호출 인자와 도구 결과를 per-tool LLM 판정 레일로 검사
`tool_safety_check`는 TOOL_CALL 방향(나가는 도구 인자)과 TOOL_RESULT 방향(돌아오는 도구 결과)의 surface를 따로 선언합니다. 덕분에 도구 오남용과 도구 출력에 숨은 간접 인젝션을 각각 검사할 수 있습니다. `$model=`, `$variant=`, `$argument=` surface 파라미터로 판정 모델, 프롬프트, 검사할 인자를 도구별로 고를 수 있습니다. 이 레일은 IORails 전용이며 Colang flow 파일은 없습니다.

**동작 흐름:**
- 설정 `rails.tool_output.per_tool` / `rails.tool_input.per_tool`에 도구명별 flow 지정 (PR #2377)
- IORails가 해당 도구 호출·결과마다 `CompiledRail.execute(..., tool_call, tool_result, tool_definition)` 호출
- `_request_context`가 tool_call/tool_result/tool_definition을 컨텍스트로 제공 → Binding.context로 액션에 주입
- TOOL_CALL 경로는 `@tool_output_validation`이 JSON schema 검증과 미선언 도구 차단을 먼저 수행 (PR #2377, #2386)
- LLM 판정 후 `parse_tool_safety_verdict`로 'safe'/'unsafe: <reason>' 파싱, 모호하면 raise → fail-closed 차단

**핵심 파라미터/상수:** `RailDirection.TOOL_CALL / RailDirection.TOOL_RESULT`, `Binding.surface_param('variant', 'variant')`, `Binding.surface_param('argument_name', 'argument', required=False)`, `RailPrivacy(sends_tool_call_text=True, sends_tool_result_text=True)`

**실제 구현 코드:**
- [rail.py (L37-L86)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/tool_safety_check/rail.py#L37-L86) — `RAIL (tool_safety_check)`: TOOL_CALL/TOOL_RESULT surface, 바인딩, 프라이버시 선언, Colang 파일 없음
- [compiled_rail.py (L163-L180)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L163-L180) — `_CONTEXT_KEYS / _request_context`: tool_call, tool_result, tool_definition을 요청 컨텍스트로 구성
- [compiled_rail.py (L236-L252)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/compiled_rail.py#L236-L252) — `CompiledRail.execute`: per-tool dispatch에서만 tool 인자를 설정

- 📌 **개발자 직접 근거:** tool_safety_check/rail.py L49-50 주석: 'Every surface here is TOOL_CALL/TOOL_RESULT (IORails-only), so this rail ships no Colang flow definitions at all.' / PR #2377: LLMRails는 per-tool 설정을 읽지 않으므로 조용히 폴백하지 않고 raise / PR #2386: 모호한 판정에는 '(not a silent block)' raise를 선택
- 🧠 **AI 코드 추론:** 도구 결과를 TOOL_RESULT라는 독립 방향으로 다룬 것은 도구 출력을 사용자 입력과 같은 신뢰도 낮은 입력으로 취급하는 설계입니다. / 조용한 폴백 대신 raise를 택한 것은 보안 정책이 적용되지 않은 채 서빙되는 상황을 막으려는 의도로 보입니다. / 제공 코드에는 사람 승인 게이트가 없어, 09-01은 자동 판정 게이트로만 부분 충족됩니다.

### [Ch.17] 투기적 생성, 판정 캐시, admission 한도로 가드레일 지연 통제
IORails는 입력 레일 판정 전에 메인 생성을 투기적으로 시작합니다. 레일이 결론을 내기 전에 버퍼가 차면 `SpeculationBufferOverflowError`를 던집니다. 차단 시에는 `_cancel_and_drain`으로 진행 중인 태스크를 정리합니다. content safety 판정은 거의 결정론적인 `temperature 1e-20`으로 호출하고, 정규화된 프롬프트 키로 결과와 LLM 통계를 캐시합니다. 동시성은 `IORAILS_MAX_*` 환경변수로 큐, 워커, 스트림 수를 제한해 과부하 시 빠르게 거부합니다.

**동작 흐름:**
- `AdmissionLimits.from_env`가 IORAILS_MAX_QUEUE/WORKERS/STREAMS를 읽고 `_limit_from_env`로 최솟값을 검증
- 입력 레일과 메인 생성을 동시에 시작해 생성 청크를 투기적 버퍼에 보관, 버퍼 초과 시 SpeculationBufferOverflowError
- 레일이 차단하면 `_cancel_and_drain`으로 남은 태스크를 cancel 후 `asyncio.wait`로 회수
- 레일 판정 시 `create_normalized_cache_key(prompt)` → `get_from_cache_and_restore_stats` 캐시 조회, 없으면 `llm_call(temperature=1e-20, max_tokens=1024)`
- 스트림 오류·거부는 `_StreamErrorPayload` 타입으로 구분해, 모델 텍스트가 오류처럼 보여도 스트림이 조기 종료되지 않게 함

**핵심 파라미터/상수:** `DEFAULT_MAX_QUEUE = 256`, `DEFAULT_MAX_WORKERS = 256`, `DEFAULT_MAX_STREAMS = 256`, `_MAX_TOKENS = 1024, temperature = 1e-20 (content safety)`, `ModelCacheConfig.maxsize = 50000`, `REFUSAL_MESSAGE / INTERNAL_ERROR_MESSAGE 분리`

**실제 구현 코드:**
- [iorails.py (L117-L164)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L117-L164) — `AdmissionLimits / _limit_from_env`: 거부 메시지 상수와 큐·워커·스트림 한도의 환경변수 기반 설정
- [iorails.py (L167-L180)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L167-L180) — `_StreamErrorPayload / _is_stream_error_chunk`: 엔진이 쓴 오류 페이로드를 타입으로 식별
- [iorails.py (L194-L207)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/guardrails/iorails.py#L194-L207) — `SpeculationBufferOverflowError / _cancel_and_drain`: 투기적 생성 버퍼 초과와 태스크 정리
- [actions.py (L52-L140)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/library/content_safety/actions.py#L52-L140) — `content_safety_check_input`: 결정론적 판정 호출, 캐시 조회·저장, 정책 위반 metadata 포함 RailOutcome
- [config.py (L98-L109)](https://github.com/NVIDIA-NeMo/Guardrails/blob/7b101d48becbc26fcd3c43a886200bc418e8a09c/nemoguardrails/rails/llm/config.py#L98-L109) — `ModelCacheConfig`: 모델별 캐시 활성화와 maxsize 설정

- 📌 **개발자 직접 근거:** iorails.py L119-122 주석: 레일이 '고장난' 경우와 '차단을 결정한' 경우를 구분하고, LLMRails와 같은 문구를 써서 두 엔진의 장애 표시를 일치시킴 / iorails.py L179 주석: 'The type, not the shape: model text shaped like a payload must not end the stream ahead of the rails.' / iorails.py L203 주석: 'asyncio.wait, unlike awaiting each task, lets a cancellation of the caller propagate.' / iorails.py L134-136 주석: max_queue는 0이면 워커가 모두 바쁠 때 거부, 스트림은 큐 없이 한도에서 fail fast / iorails.py L161 주석: 서버가 오류를 클라이언트에 그대로 돌려줄 수 있으므로 원본 값은 로그에만 기록
- 🧠 **AI 코드 추론:** 투기적 생성은 대부분의 요청이 안전하다는 가정 아래 지연을 줄이고, 드문 차단 시의 낭비를 감수하는 트레이드오프입니다. / temperature 1e-20은 판정의 재현성을 높여 캐시 적중의 의미를 보장하려는 선택으로 보입니다. / 오류 페이로드를 str 서브클래스 타입으로 표시한 것은 모델이 생성한 텍스트로 스트림 제어를 위조하는 공격을 막는 방어입니다.
