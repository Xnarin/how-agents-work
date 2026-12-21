---
chapter: "01"
chapter_title: "Context Engineering"
problem_id: "01-01"
title: "도구 실행 결과가 누적되면서 토큰이 폭증한다"
repos: ["deepagents", "browser-use", "cline", "opencode"]
tags: ["context-engineering", "tool-output-offloading", "compaction", "summarization", "prompt-caching", "token-budget"]
---

# Chapter 01. Context Engineering — 문제 01. 도구 실행 결과가 누적되면서 토큰이 폭증한다

> **핵심 질문:** 컨텍스트 폭증을 어떻게 해결하는가?

## 1. 발생 상황 (Problem Statement)

에이전트 루프는 `모델 호출 → tool_call → ToolMessage 추가 → 다시 모델 호출` 구조로 돕니다. 이 구조에서는 **도구 결과가 한 번 히스토리에 들어가면 이후 모든 요청에 다시 실립니다.** 토큰 폭증은 다음 네 가지 조건에서 주로 터집니다.

| 발생 조건 | 실제 예시 | 누적 패턴 |
|---|---|---|
| 출력 크기가 입력에 비례하지 않는 도구 | `grep -r`, `kubectl logs`, `cat` 대형 파일, 웹페이지 DOM 덤프 | 호출 한 번에 수만 토큰 |
| 반복 관찰형 도구 | 브라우저 스크린샷, 상태 폴링 | 1회 비용은 작지만 N회 누적 |
| 탐색형 작업 | RCA, 코드베이스 탐색 | 같은 성격의 도구를 수십 회 호출 |
| 장기 세션 | 수십~수백 스텝의 코딩 세션 | 이미 쓸모없어진 결과가 계속 재전송됨 |

이를 방치하면 다음 순서로 장애가 이어집니다.

1. **비용의 2차 증가.** 스텝 k의 입력 토큰은 누적 결과의 합입니다. 따라서 세션 총 입력 토큰은 스텝 수에 대해 대략 2차로 늘어납니다. OpenCode 개발자는 Claude 1M 모델의 작동 창을 432k로 제한한 이유를 이렇게 적었습니다. *"a session left to grow to the usual 850k pays for about twice the context per step"*
2. **프롬프트 캐시 붕괴.** 공간을 비우려고 과거 메시지를 자주 고치면 접두부가 바뀌어 캐시 미스가 납니다. Browser Use가 기록한 실측치는 *705 steps, 27.8M input, 1.6M cached*입니다. 캐시 적중률로 환산하면 약 5.8%입니다(AI 계산).
3. **추론 품질 저하.** 관련 없는 로그 수만 줄 속에 정작 필요한 단서가 묻힙니다.
4. **하드 실패.** 컨텍스트 윈도우를 넘으면 overflow 오류로 요청 자체가 실패합니다. 이 상황에서 "LLM으로 요약해서 복구"하려 하면, 요약 요청 역시 같은 이유로 실패할 수 있습니다.

이 문제의 해법은 두 계층으로 나뉩니다. 4개 레포는 이 두 계층을 서로 다르게 조합합니다.

- **소스 계층(Source-level):** 도구 결과가 히스토리에 *들어가기 전에* 자르거나 파일로 빼냅니다.
- **히스토리 계층(History-level):** 이미 쌓인 히스토리를 *나중에* 요약하거나 제거합니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Deep Agents — "대형 결과는 파일로 빼고 스텁만 남기기" + "fraction 트리거 요약"의 2계층 방어

Deep Agents는 미들웨어 스택에서 두 계층을 모두 구현합니다.

- `FilesystemMiddleware`가 `wrap_tool_call` 훅으로 **소스 계층**을 담당합니다.
- `SummarizationMiddleware`가 `wrap_model_call` 훅으로 **히스토리 계층**을 담당합니다.

#### A-1. 대용량 도구 결과 오프로드 (FilesystemMiddleware)

- **동작 흐름:** `도구 실행 → 결과 크기를 토큰 기준으로 측정 → 임계값 초과 시 _offload_tool_result로 백엔드 파일에 전체 저장 → _create_content_preview로 헤드/테일 미리보기 생성(중간 생략 라인 수 표시) → ToolMessage를 "파일 경로 + 미리보기" 템플릿으로 교체 → 에이전트가 read_file(file_path, offset=N, limit=M)으로 필요한 구간만 재조회`
- **핵심 구현 디테일:**
  - 토큰 추정에는 `NUM_CHARS_PER_TOKEN` 비율(문자 수 기반)을 씁니다. 입력 데이터에는 오프로드 임계값의 구체적인 수치가 없습니다.
  - 레거시 템플릿 `_LEGACY_TOO_LARGE_TOOL_MSG`는 에이전트에게 "한 번에 일부만 읽어라, offset과 limit을 지정하라"고 명시적으로 지시합니다. 즉 **스텁 자체가 재조회 방법을 알려주는 프롬프트**입니다.
  - 모델별 하네스 프로파일인 Nemotron에서는 `_DEFAULT_READ_LIMIT = 500`줄, `_MAX_READ_NOTICE_LINES = 2`를 씁니다. 또 `ReadFileContinuationNoticeMiddleware`가 결과가 limit에 *정확히* 도달했을 때 `offset={offset + limit}`로 다음 페이지를 읽으라는 안내를 덧붙입니다.
  - 비디오는 `_VIDEO_SAMPLING_RATE = 0.5`초 간격으로 프레임을 샘플링해 반환합니다. 원본 바이너리를 그대로 넣지 않습니다.
  - `_parallel_file_mutation_error`는 같은 경로에 대한 병렬 write/edit 충돌을 차단합니다. 오프로드 파일과 작업 파일이 같은 백엔드를 공유하기 때문에 필요한 안전장치입니다.
- **실제 구현 코드:**
  - [filesystem.py (L99-L118)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L99-L118): `_offload_tool_result`, `_offload_history_messages`, `_create_content_preview` 진입점
  - [filesystem.py (L126-L151)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L126-L151): `_LEGACY_TOO_LARGE_TOOL_MSG` / `_LEGACY_TOO_LARGE_HUMAN_MSG`
  - [filesystem.py (L220-L246)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L220-L246): `_parallel_file_mutation_error`
  - [filesystem.py (L305-L333)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L305-L333): `_handle_video_read`
  - [_nvidia_nemotron_3_ultra.py (L148-L208)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/profiles/harness/_nvidia_nemotron_3_ultra.py#L148-L208): `ReadFileContinuationNoticeMiddleware`

#### A-2. 토큰 임계값 기반 대화 압축 (SummarizationMiddleware)

- **동작 흐름:** `wrap_model_call 진입 → count_tokens_approximately로 현재 토큰 계산 → trigger 조건(tokens/messages/fraction의 AND 조합) 확인 → (더 낮은 임계값에서) TruncateArgsSettings로 오래된 tool_call 인수만 축약 → 본 임계값 충족 시 keep 윈도우 이전 메시지를 DEEPAGENTS_DEFAULT_SUMMARY_PROMPT로 LLM 요약 → 원본을 /conversation_history/{session_id}.md에 append → base64 미디어는 _offload_inline_media로 media/ 경로에 저장하고 XML 참조 태그로 대체 → SummarizationEvent를 상태에 기록하고 오래된 메시지 제거`
- **핵심 구현 디테일:**
  - 기본 트리거는 `trigger=('fraction', 0.85)`로, 컨텍스트 창의 85%에서 압축합니다. 최근 메시지는 `keep=('fraction', 0.10)` 분량만큼 원본 그대로 남깁니다.
  - 요약 요청 자체의 예산은 세 상수로 관리합니다.
    - `_INPUT_HEADROOM = 0.95`: 입력 한도의 95%까지만 사용
    - `_OUTPUT_RESERVE_CAP_DIVISOR = 4`: 출력 예약 상한의 분모
    - `_SUMMARY_REPLY_FLOOR = 8192`: 요약 응답에 최소 8,192 토큰 보장
  - `TruncateArgsSettings`는 **전체 압축보다 낮은 임계값에서 먼저 작동하는 경량 사전 최적화**입니다. keep 윈도우 이전 `AIMessage.tool_calls`의 args 값만 줄입니다. 대상은 `write_file` 내용이나 `edit_file` 패치처럼, 모델이 *쓴* 대용량 인수입니다.
  - `SummarizationToolMiddleware`를 함께 쓰면 에이전트가 `compact_conversation` 도구를 직접 호출해 원하는 시점에 압축할 수 있습니다.
- **실제 구현 코드:**
  - [summarization.py (L1-L60)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L1-L60): 모듈 docstring(스토리지 경로 규약, 미디어 오프로드)
  - [summarization.py (L114-L131)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L114-L131): `DEEPAGENTS_DEFAULT_SUMMARY_PROMPT`(미디어 참조 태그 보존 지침)
  - [summarization.py (L146-L169)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L146-L169): 토큰 예산 상수
  - [summarization.py (L189-L272)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L189-L272): `SummarizationEvent`, `TriggerClause`, `TruncateArgsSettings`, `SummarizationState`
- **장점:**
  - 소스 계층과 히스토리 계층을 함께 두어 다층으로 방어합니다.
  - fraction 트리거라서 모델마다 다른 창 크기에 자동으로 맞춰집니다.
  - 원본이 파일로 남으므로 요약 후에도 다시 참조할 수 있습니다.
- **단점:**
  - `read_file` 왕복 횟수가 늘어납니다.
  - 요약할 때마다 LLM 호출이 추가됩니다.
  - `session_id` 단일 파일에 append하므로 동시 세션이 충돌할 수 있습니다.
  - 요약 호출이 실패하면 `file_path`가 None으로 기록되어 히스토리를 복구할 수 없게 됩니다.
- **적용하기 좋은 상황:** grep/execute처럼 출력이 큰 도구가 많은 코드베이스 탐색 에이전트, 그리고 장기 실행 태스크.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - summarization.py L44-51 docstring: *"Offloaded messages are stored as markdown at /conversation_history/{session_id}.md ... Base64 media in evicted messages is written separately under <artifacts_root>/conversation_history/media/ and referenced by path from the markdown, so the history file stays text-only"*
    - L231-258 `TruncateArgsSettings` 주석: *"lightweight, pre-summarization optimization that fires at a lower token threshold than full conversation compaction"*
    - filesystem.py L126-135: *"make sure to only read part of the result at a time ... specifying an offset and limit"*
    - Nemotron 하네스 L202-207: *"The file likely continues past this window. To read further, call read_file again with offset={offset + limit}"*
    - 이 설계를 도입한 Issue/PR은 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - 인수 축약 → 전체 요약의 2단계 구조는 "LLM 호출이 필요 없는 저비용 수단을 먼저 쓴다"는 비용 계단 전략입니다.
    - `ReadFileContinuationNoticeMiddleware`를 모델 하네스 전용으로 분리한 것은 특정 모델의 실패 모드에 대응한 것으로 보입니다. limit에 정확히 도달한 결과를 파일 끝으로 오인하는 문제를 범용 로직을 오염시키지 않고 고친 것입니다.
    - 이는 **오프로드 방식이 모델의 "재조회 의지"에 의존한다는 약점**을 개발자도 인지하고 있다는 증거입니다.

---

### 해결 방식 B. Browser Use — "직렬화 계층을 없애고 모델이 직접 추출" + 워커 단 12,000자 절단 + 캐시 친화적 스크린샷 일괄 프루닝

Browser Use 1.0은 접근을 근본적으로 바꿨습니다. 0.x에서는 DOM 트리를 직렬화해 매 스텝 컨텍스트에 넣었습니다. 1.0은 이를 버리고, 모델이 영속 Python REPL 셀 안에서 `js()`나 raw CDP로 **필요한 값만 print하도록** 만들었습니다. 다시 말해 토큰 폭증의 원인인 "덤프형 도구" 자체를 제거한 접근입니다.

#### B-1. 셀 출력 절단 + 전문 파일 보존

- **동작 흐름:** `모델이 python(code) 도구 호출 → repl.call('exec', ...)가 워커 서브프로세스에서 셀 실행, stdout/stderr를 셀별 파일에 기록 → clip(text, path)가 MAX_OUTPUT_CHARS 초과분을 자르고 "[Truncated. Full captured output: {path}]" 부착 → loop.python()이 오류 메시지를 덧붙여 ToolMessage로 반환`
- **핵심 구현 디테일:**
  - `MAX_OUTPUT_CHARS = 12_000`은 **부모 프로세스가 아니라 워커에서** 자릅니다. 그래서 거대한 print가 IPC 채널을 넘어오지 않습니다(`MAX_IPC_REQUEST = 65_536 - 128`).
  - `_head`는 파일 *앞부분만* 읽습니다. 셀이 멈추기 전에 기가바이트를 출력했더라도 메모리가 폭주하지 않습니다.
  - 이미지는 `MAX_IMAGES_PER_CELL = 4`장, 최대 변 `MAX_IMAGE_SIDE = 2048`px로 제한합니다.
- **실제 구현 코드:**
  - [session.py (L42-L42)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L42-L42): `MAX_OUTPUT_CHARS`
  - [session.py (L208-L219)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L208-L219): `clip` / `_head`
  - [worker.py (L63-L64)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L63-L64): `MAX_IMAGES_PER_CELL` / `MAX_IMAGE_SIDE`
  - [legacy.py (L23-L23)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/legacy.py#L23-L23): `_IN_PYTHON`(DOM/Page/Element API 없음)
  - [loop.py (L209-L211)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L209-L211): `python` 도구 반환

#### B-2. 프롬프트 캐시를 고려한 스크린샷 일괄 프루닝

- **동작 흐름:** `screenshot()이 네이티브 이미지를 도구 결과에 첨부 → 이미지가 붙은 도구 결과 수 카운트 → PRUNE_IMAGES_AT(20) 도달 시 최신 KEEP_IMAGE_RESULTS(2)개를 제외한 이미지를 한 번에 제거 → 이후 요청부터 새 접두부로 캐시 재축적`
- **핵심 구현 디테일:**
  - 이 설계의 핵심은 **히스테리시스**입니다. 20장까지는 건드리지 않고, 20장이 되면 2장으로 한 번에 줄입니다.
  - 매 스크린샷마다 오래된 이미지를 지우면 과거 메시지가 바뀌어 매 요청이 캐시 미스가 됩니다.
  - 반대로 절대 지우지 않으면 Anthropic의 요청당 이미지 100장 제한에 걸립니다.
  - `use_vision=False`면 이미지를 아예 보내지 않습니다(`Session.vision`).
- **실제 구현 코드:**
  - [loop.py (L88-L93)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L88-L93): `PRUNE_IMAGES_AT` / `KEEP_IMAGE_RESULTS`와 근거 주석
  - [loop.py (L142-L142)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L142-L142): `Session.vision`

#### 평가와 설계 의도

- **장점:**
  - 거대한 DOM이 매 스텝 들어오지 않습니다.
  - 절단된 전문이 디스크에 남아 후속 셀에서 다시 읽을 수 있습니다.
  - 캐시 적중률과 이미지 토큰 사이의 균형을 실측 데이터로 맞췄습니다.
- **단점:**
  - 무엇을 추출할지가 전적으로 모델의 코드 작성 능력에 달려 있습니다.
  - 12,000자 절단은 단순 head 절단이라 뒷부분의 에러 스택 같은 정보가 잘립니다.
  - 프루닝 직전에는 최대 20장 분량의 이미지 토큰을 부담합니다.
  - 오래된 시각 증거는 영구히 사라집니다.
- **적용하기 좋은 상황:**
  - 구조가 제각각인 웹페이지를 코딩 능력이 강한 모델로 정밀 추출하는 작업
  - 스크린샷을 자주 찍는 장기 브라우저 세션
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - session.py L42 주석: *"per cell, cut in the worker so a huge print never crosses the channel"*
    - L214 `_head` docstring: *"a cell may have printed gigabytes before it hung"*
    - worker.py L64 주석: *"full-page captures exceeded OpenAI's 30k-patch limit (bub2-002)"*
    - loop.py L88-91 주석: 매 스크린샷 프루닝 시 캐시 미스 실측(*"BU Bench 1.0.3: 705 steps, 27.8M input, 1.6M cached"*), *"Not never: Anthropic rejects a request with more than 100 images."*
    - legacy.py L76: `browser_use.dom` → `_IN_PYTHON` 매핑
    - PR [#4587](https://github.com/browser-use/browser-use/pull/4587), [#5541](https://github.com/browser-use/browser-use/pull/5541)(3장에서 상세히 다룸)
  - 🧠 **AI 코드 추론:**
    - PR #4587·#5541처럼 DOM 직렬화의 성능과 표현력 문제를 계속 패치하던 흐름이 끝내 **"직렬화 계층 자체를 제거"**로 귀결된 것으로 보입니다.
    - 프루닝 정책은 토큰 절감보다 **캐시 접두부 안정성**을 우선합니다. 이 설계는 "토큰 수"가 아니라 "과금되는 토큰(캐시 미적용분)"을 최소화 목표로 삼습니다.

---

### 해결 방식 C. Cline — "원본은 절대 덮어쓰지 않는다": 불변 messages.json + Compaction Sidecar + 결정론적 overflow 복구

Cline의 관심사는 "얼마나 줄이느냐"보다 **"줄인 뒤에도 원본을 잃지 않느냐"**입니다.

- **동작 흐름:** `매 턴 시작 시 createContextCompactionPrepareTurn 호출 → createTokenEstimator로 토큰 추정 후 resolveEffectiveMaxInputTokens와 비교 → COMPACTION_TRIGGER_RATIO 초과 또는 overflowRecovery=true이면 압축 → overflowRecovery=true면 runBasicCompaction(결정론적), 아니면 설정에 따라 runAgenticCompaction(LLM) → 결과를 compaction sidecar에 저장(messages.json은 불변) → 다음 턴부터 sidecar의 working context를 요청에 투영(projection)`
- **핵심 구현 디테일:**
  - `COMPACTION_TRIGGER_RATIO`는 `compaction-shared.ts`에서 임포트합니다. 구체적인 값은 입력 데이터에 없습니다.
  - 그 밖에 `DEFAULT_MAX_INPUT_TOKENS`, `DEFAULT_PRESERVE_RECENT_TOKENS`, `DEFAULT_TARGET_RATIO`, `MAX_INPUT_UNDERESTIMATE_FACTOR`, `LONG_CONVERSATION_TARGET_RATIO = 0.5`가 압축 목표 크기를 정합니다.
  - `MAX_INPUT_UNDERESTIMATE_FACTOR`라는 이름에서 토큰 추정치의 과소평가를 보정하는 계수가 있음을 알 수 있습니다.
  - `BUILTIN_COMPACTION_STRATEGIES`에는 basic과 agentic 두 전략이 있습니다. 실제 overflow가 나면 **LLM에 의존하지 않는 basic 전략만 허용**합니다.
  - sidecar에는 derived working context와 함께 source-prefix metadata가 저장됩니다. 원본의 어느 접두부를 압축한 결과인지 검증하는 데 쓰입니다.
  - 수동 `/compact`는 `SdkCompactionCoordinator.compactTask`가 세션 mutex를 잡은 뒤 read → compact → persist 순서로 처리합니다.
- **실제 구현 코드:**
  - [compaction.ts (L37-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L37-L167): `ContextPipelinePrepareTurnInput` / `createContextCompactionPrepareTurn`
  - [compaction.ts (L101-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L101-L167): `BUILTIN_COMPACTION_STRATEGIES` / `LONG_CONVERSATION_TARGET_RATIO`
  - [sdk-compaction-coordinator.ts (L1-L145)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-compaction-coordinator.ts#L1-L145): `SdkCompactionCoordinator.compactTask`
- **장점:**
  - 압축 후에도 원본 트랜스크립트가 온전히 남아 체크포인트 복원과 감사가 가능합니다.
  - overflow 복구가 결정론적이어서, 복구 중에 다시 실패하는 일이 구조적으로 차단됩니다.
- **단점:**
  - sidecar와 원본의 prefix 일치 검증 로직이 필요해 구현이 복잡합니다.
  - agentic 전략을 쓰면 LLM 호출 비용이 추가됩니다.
  - **도구 결과 하나하나의 크기를 소스에서 제한하는 장치는 입력 데이터에 나타나지 않습니다.** 즉 히스토리 계층에 집중한 방식입니다.
- **적용하기 좋은 상황:** 수십 턴 이상 이어지는 코딩 세션, 그리고 롤백·감사·재현이 중요한 IDE 에이전트.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR [#10651](https://github.com/cline/cline/pull/10651) 본문: *"messages.json remains the canonical transcript: full-fidelity, append-only session history. The compaction sidecar stores derived working context plus source-prefix metadata."*
    - sdk-compaction-coordinator.ts L1-25 주석: *"Before this, the VSCode button sent the literal text /compact to the model, which the SDK does not treat as a runtime command, so the model improvised a fake Conversation Summary instead of compacting (CLINE-2503)."*
  - 🧠 **AI 코드 추론:**
    - sidecar 분리는 체크포인트(Time Travel) 기능의 전제 조건으로 보입니다. 원본을 덮어쓰면 특정 시점으로 되돌릴 수 없기 때문입니다.
    - overflow 시 agentic 전략을 금지한 것은 **"복구 경로가 또 다른 LLM 요청에 의존하면 안 된다"**는 안전 원칙을 반영한 것입니다.
    - CLINE-2503 사례는 "압축을 모델에게 텍스트로 부탁하는 방식"이 실패한다는 교훈입니다. 압축은 반드시 런타임 명령이어야 합니다.

---

### 해결 방식 D. OpenCode — "압축은 미리 해둔다": PRECOMPUTE_LEAD 기반 백그라운드 사전 요약 + 구조화 템플릿 + 다단계 SHRINK 폴백

OpenCode는 요약이 *느리다*는 사실(30~60초)을 정면으로 다룹니다. 그래서 한도에 닿기 **60,000 토큰 전**에 백그라운드 Fiber로 요약을 미리 만들어 둡니다.

- **동작 흐름:** `estimatePrompt()로 프롬프트 크기 추정(측정값 + CHARS_PER_TOKEN=4 문자 추정) → ceiling - PRECOMPUTE_LEAD(60,000)에 도달하면 precompute()가 백그라운드 Fiber 시작 → SUMMARY_TEMPLATE 형식 요약을 Precomputed 구조체에 저장 → compact(trigger: auto | overflow | manual) 수신 시 Precomputed 존재 여부 확인 → 존재하고 tail이 PRECOMPUTED_TAIL_SHARE(0.4) 이내면 즉시 교체, keep 토큰만큼 최근 원문 보존 → 실패 시 SHRINK_STEPS [0.85, 0.7, 0.5, 0.35] 순으로 목표를 줄여 재시도 → 백그라운드 요약이 PRECOMPUTE_MAX_FAILURES(2)회 실패하면 사전 압축 중단`
- **핵심 구현 디테일:**
  - **리드 크기는 고정값입니다.** `PRECOMPUTE_LEAD = 60,000`은 창 크기 비율이 아닙니다. 실제 세션에서 측정한 "한 스텝이 p99로 약 22k 토큰 성장"이라는 데이터와, 요약 작성 중(30~60초) 대화 성장량에서 역산한 값입니다.
  - 자동 압축 전 여유는 `RESERVE_SHARE = 0.15`, `RESERVE_MIN = 16,000`이 정합니다. 요약 출력은 최소 `SUMMARY_OUTPUT_FLOOR = 32,000` 토큰을 보장합니다.
  - **캐시와의 동기화를 고려합니다.** `CACHE_LIFETIME = 5 * 60,000`ms(5분)와 `CACHE_MARGIN = 30,000`ms(30초)로 백그라운드 요약의 시작 시점을 조율합니다.
  - `SUMMARY_TEMPLATE`은 다음 7개 섹션을 강제합니다. update 모드에서는 기존 체크포인트를 통합 갱신합니다.
    - Objective / Requirements / Decisions / Work State / Next Move / Relevant Files / Important Context
  - **요약 입력 자체가 너무 큰 경우의 폴백**도 있습니다. `TRANSCRIPT_LEVELS([0, OUTPUTS_CLIPPED, OUTPUTS_REMOVED, USER_ONLY, OMITTED])`는 요약에 넣을 트랜스크립트에서 도구 출력을 단계적으로 잘라냅니다.
  - 토큰 추정은 `CHARS_PER_TOKEN = 4`이고, 오차 여유는 `ESTIMATE_ERROR = 0.15`입니다.
- **실제 구현 코드:**
  - [compaction.ts (L55-L120)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L55-L120): `Estimate`, `Trigger`, `Outcome`, `Precomputed`, `Background`
  - [compaction.ts (L122-L173)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L122-L173): `SHRINK_STEPS`, `RESERVE_MIN`, `RESERVE_SHARE`, `PRECOMPUTE_LEAD`, `CACHE_LIFETIME`, `PRECOMPUTED_TAIL_SHARE`
  - [compaction.ts (L175-L248)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L175-L248): `buildPrompt`, `SUMMARY_TEMPLATE`, `SUMMARY_RULES`
  - [token.ts (L1-L6)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/util/token.ts#L1-L6): `estimate`, `CHARS_PER_TOKEN`
- **장점:**
  - 압축 시점의 사용자 체감 지연이 거의 없습니다.
  - 구조화 템플릿 덕분에 작업 재개에 필요한 정보(결정 사항, 다음 행동, 관련 파일)가 빠질 확률이 낮습니다.
  - overflow가 나도 SHRINK 단계로 자동 복구합니다.
- **단점:**
  - 요약하는 동안 대화가 급성장하면(p99 약 25k) tail이 `PRECOMPUTED_TAIL_SHARE`를 넘어 처음부터 다시 요약해야 합니다.
  - 4자/토큰 추정은 코드처럼 밀도가 높은 텍스트에서 오차가 큽니다.
  - 백그라운드 요약이 2회 실패하면 다음 압축 때 동기 지연이 다시 생깁니다.
- **적용하기 좋은 상황:** 대형 파일 읽기와 도구 출력이 반복되는 장기 코딩 세션, 그리고 압축 지연이 UX를 해치는 대화형 에이전트.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - compaction.ts L127-132: *"Single steps grew by up to ~22k tokens at p99 in real sessions. How far ahead to start depends on that growth, not on the window, so the lead is fixed."*
    - L155-164: *"Writing one takes 30-60 s, and in that time the conversation grows by a few thousand tokens at the median but by 25k or more one time in twenty"*
    - claude-context-caps.ts L6-10: 1M 모델을 432k로 제한하는 이유(*"a session left to grow to the usual 850k pays for about twice the context per step"*)
    - PR [#8465](https://github.com/anomalyco/opencode/pull/8465)
  - 🧠 **AI 코드 추론:**
    - `CACHE_LIFETIME`/`CACHE_MARGIN` 조합은 프롬프트 캐시가 아직 살아 있을 때 요약 요청을 보내 **요약 호출 자체의 입력 비용을 캐시로 할인**받으려는 설계로 보입니다.
    - `TRANSCRIPT_LEVELS`는 "요약 요청이 overflow되는" 2차 실패를 막는 장치입니다. Cline의 basic 강제와 문제의식은 같지만, OpenCode는 LLM 요약을 유지하면서 입력을 깎는 쪽을 택했습니다.

---

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Browser Use: "직렬화 계층을 패치하다가 제거하기까지"

```mermaid
flowchart LR
  A["0.x DOM 직렬화가 대형 페이지에서 O(n²) 지연"] --> B["PR 4587: set 변환, _MAX_RECTS=5000, 10k 요소 초과 시 리스너 탐지 생략"]
  B --> C["PR 5541: 이미지 전용 클릭 요소 구분 불가 → alt/title 노출 (3개/100노드/100자 제한)"]
  C --> D["1.0: browser_use.dom 제거, 모델이 Python/CDP로 직접 추출"]
  D --> E["남은 한계: 추출 품질이 모델 코딩 능력에 의존, 12,000자 head 절단"]
```

**[PR #4587](https://github.com/browser-use/browser-use/pull/4587) — perf: fix O(n²) bottlenecks in DOM capture for heavy pages**

- 📌 **개발자 직접 근거:**
  - 문제: 요소 20k개 기준으로 DOM 캡처에 수백 초가 걸려 타임아웃이 났고, 연속 5회 실패로 에이전트가 종료되었습니다.
  - 조치:
    - isClickable 목록을 set으로 변환
    - `RectUnionPure`에 `_MAX_RECTS = 5000` 상한
    - 10k 요소 초과 페이지에서는 JS 리스너 탐지 생략
    - 대기 중 네트워크 요청 확인에 2초 타임아웃
  - 현재 커밋에서는 해당 DOM 엔진 자체가 제거되었습니다.

**[PR #5541](https://github.com/browser-use/browser-use/pull/5541) — fix(dom): expose image context for clickable elements**

- 📌 **개발자 직접 근거:**
  - 문제: 텍스트 없는 이미지 전용 클릭 요소가 직렬화 결과에서 서로 구분되지 않았습니다.
  - 조치: 하위 이미지의 alt/title/aria-label/파일명을 부모 요소에 노출했습니다. 이미지 3개, 순회 노드 100개, 값당 100자로 제한했습니다. 이 역시 0.x 직렬화기 기준의 개선입니다.
- 🧠 **AI 코드 추론:**
  - 두 PR은 직렬화기가 놓인 **"속도 vs 표현력" 딜레마**를 보여줍니다.
    - 성능을 위해 상한을 두면(#4587) 정보가 줄어듭니다.
    - 정보를 늘리면(#5541) 토큰과 처리 비용이 늘어납니다.
  - 1.0은 이 딜레마를 "범용 직렬화" 대신 "태스크별 맞춤 추출(모델이 쓰는 코드)"로 우회했습니다.
  - **토큰 폭증 문제를 압축이 아니라 "애초에 덜 가져오기"로 푼 사례**입니다.

### 3-2. Cline: "압축이 원본을 파괴하던 문제"

```mermaid
flowchart LR
  A["기존 압축이 canonical history를 덮어써 원본 소실"] --> B["CLINE-2503: /compact가 텍스트로 모델에 전달되어 가짜 요약 생성"]
  B --> C["PR 10651: messages.json append-only + compaction sidecar 분리"]
  C --> D["prepareTurn은 요청 projection 전용, SdkCompactionCoordinator가 mutex 기반 수동 압축"]
  D --> E["남은 한계: compaction off 세션에서 /compact 결과가 무시됨"]
```

**[PR #10651](https://github.com/cline/cline/pull/10651) — Preserve canonical session history during compaction ENG-1967**

- 📌 **개발자 직접 근거:**
  - 기존 압축이 canonical session history를 교체해 원본 트랜스크립트가 사라졌습니다.
  - 해결책으로 messages.json은 append-only로 두고, compaction sidecar는 별도로 저장하며, prepareTurn은 요청 프로젝션 전용으로 제한했습니다.
  - 리뷰어 @saoudrizwan의 지적: `--compaction off` 상태에서 `/compact`를 실행하면 sidecar는 쓰이지만 런타임이 이를 무시합니다. 명확한 실패 메시지를 내거나 projection 경로를 활성화해야 합니다.
  - 코디네이터 주석(CLINE-2503): VSCode 버튼이 `/compact`를 리터럴 텍스트로 보내는 바람에 모델이 가짜 Conversation Summary를 지어냈습니다.
- 🧠 **AI 코드 추론:**
  - "원본(저장)"과 "모델에게 보내는 뷰(projection)"를 분리한 것은 데이터베이스의 **이벤트 소싱 + 머터리얼라이즈드 뷰** 패턴과 같은 구조입니다.
  - 리뷰어의 지적은 이 분리에서 생기는 전형적인 부작용인 "쓰기 경로와 읽기 경로의 설정 불일치"를 보여줍니다.

### 3-3. OpenCode: "모델 메타데이터가 압축 트리거를 막던 문제"

```mermaid
flowchart LR
  A["models.dev input limit 미반영"] --> B["Codex 5.2 등에서 자동 압축 미동작"]
  B --> C["PR 8465: optional input limit을 임계값 계산에 사용"]
  C --> D["범위 외: 다음 메시지 자체가 한도 초과 시 force auto-compaction"]
  D --> E["후속: overflow 트리거 + SHRINK_STEPS + 사전 압축 구조"]
```

**[PR #8465](https://github.com/anomalyco/opencode/pull/8465) — fix(opencode): add input limit for compaction**

- 📌 **개발자 직접 근거:**
  - models.dev의 input limit이 압축 트리거에 반영되지 않아 일부 모델에서 자동 압축이 동작하지 않았습니다.
  - optional input limit을 읽어 임계값 계산에 쓰도록 고쳤습니다.
  - "다음 발신 메시지가 한도를 초과하는 경우"는 `SessionRetry.retryable`에 force auto-compaction을 통합해야 하는 문제로, 이 PR 범위 밖으로 남겼습니다.
- 🧠 **AI 코드 추론:**
  - 현재 커밋의 `Trigger` 타입에 `overflow`가 따로 있고 `SHRINK_STEPS` 폴백이 있습니다. 이 PR이 남긴 과제가 이후 구조에 반영된 흔적으로 보입니다. 다만 직접 연결된 후속 PR은 수집 데이터에 없습니다.
  - 교훈: **"컨텍스트 창(context window)"과 "입력 한도(input limit)"는 다른 값**입니다. 트리거 계산에서 이 둘을 혼동하면 압축이 아예 발동하지 않습니다.

### 3-4. Deep Agents

- 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급 없음. 근거는 코드 docstring과 주석(2장 참조)뿐입니다.
- 🔎 **추가 조사 키워드 제안:**
  - `deepagents "TruncateArgsSettings"`
  - `deepagents "conversation_history" offload`
  - `deepagents "too large" tool result read_file offset`
  - `deepagents "ReadFileContinuationNotice" nemotron`
  - `deepagents summarization "file_path" None`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Deep Agents | Browser Use | Cline | OpenCode |
|---|---|---|---|---|
| 핵심 메커니즘 | 대형 결과 파일 오프로드 + 헤드/테일 스텁, fraction 트리거 LLM 요약, 인수 축약 사전 최적화 | 덤프형 도구 제거(모델이 직접 추출), 워커 단 12,000자 head 절단, 스크린샷 20→2 일괄 프루닝 | 불변 messages.json + compaction sidecar projection, basic/agentic 전략 | 백그라운드 사전 요약 + 7섹션 SUMMARY_TEMPLATE + SHRINK_STEPS 폴백 |
| 판단 기준 / 트리거 | 결과 토큰 크기(`NUM_CHARS_PER_TOKEN` 추정), `('fraction', 0.85)`, args 축약은 더 낮은 임계값 | `MAX_OUTPUT_CHARS = 12_000`, `PRUNE_IMAGES_AT = 20` | `COMPACTION_TRIGGER_RATIO`, `overflowRecovery` 플래그 | `ceiling - PRECOMPUTE_LEAD(60,000)`, trigger = auto/overflow/manual |
| 처리 시점 | 도구 실행 직후(소스) + 모델 호출 직전(히스토리) | 워커 프로세스 내부(소스) + 이미지 수 임계 도달 시 | 매 턴 `prepareTurn` | 임계 60k 전 백그라운드에서 준비, 임계 시 즉시 교체 |
| 원본 재참조 가능 여부 | 가능: 오프로드 파일 `read_file` 페이지네이션, `/conversation_history/{session_id}.md` | 텍스트는 가능(전문 파일 경로). 프루닝된 스크린샷은 불가 | 가능: messages.json 원본 전체 보존 | 입력 데이터 기준으로는 원본 별도 보존 근거 없음(요약 + keep tail만 확인됨) |
| 추가 LLM 호출 비용 | 요약 시 발생, 오프로드·args 축약은 0 | 절단·프루닝은 0 | basic 0, agentic 발생 | 발생(백그라운드). 캐시 수명 내 실행으로 할인 의도 |
| 예상 위험 / 실패 모드 | 미리보기만 보고 오판, read_file 왕복 증가, 요약 실패 시 `file_path=None`, 동시 세션 파일 충돌 | 모델이 전체 HTML을 print하면 매 스텝 12k 누적, 뒷부분 정보 head 절단, 과거 화면 소실 | sidecar stale·prefix 불일치 시 전체 히스토리 전송, compaction off + `/compact` 무시 | tail 급성장 시 재요약, 4자/토큰 추정 오차, 2회 실패 후 동기 지연 |

### 아키텍처 선택 가이드 (If-Then)

1. **If 도구가 "덤프형"이고(로그, grep, 파일, DOM) 출력이 입력과 무관하게 커질 수 있다면**
   → 소스 계층 방어(Deep Agents의 오프로드 또는 Browser Use의 절단)를 **가장 먼저** 넣으십시오. 히스토리 압축만으로는 단일 결과가 창을 터뜨리는 상황을 막지 못합니다.
2. **If 모델이 코드 작성에 강하고 데이터 구조가 제각각이라면**
   → Browser Use처럼 "범용 직렬화 도구"를 없애고 "모델이 쿼리를 쓰는 도구"(SQL, jq, Python)로 바꾸십시오. 가장 근본적인 해법입니다.
3. **If 감사, 롤백, 재현이 필수라면**(사내 코드 에이전트, 규제 도메인)
   → Cline의 불변 원본 + projection 구조를 쓰십시오. 압축은 "뷰"일 뿐 "저장소"가 아니어야 합니다.
4. **If 압축 지연(30~60초)이 사용자 체감 품질을 해친다면**
   → OpenCode의 사전 요약을 쓰십시오. 리드 크기는 창 비율이 아니라 **"요약 작성 시간 동안의 p95~p99 성장량"**으로 정하십시오.
5. **If 프롬프트 캐시 비중이 크다면**(Anthropic/OpenAI 캐시 할인)
   → 히스토리를 자주 고치지 말고 Browser Use식 히스테리시스(N개 누적 후 한 번에 정리)를 적용하십시오.
6. **If overflow가 실제로 발생했다면**
   → 복구 경로는 반드시 LLM과 무관한 결정론적 방식이어야 합니다. Cline의 basic 강제나 OpenCode의 `TRANSCRIPT_LEVELS` 입력 축소가 그 예입니다.
7. **하이브리드 권장 기본형:** `소스 오프로드/절단(LLM 0회) → 오래된 tool args·outputs 축약(LLM 0회) → 임계 전 백그라운드 구조화 요약(LLM 1회, 캐시 수명 내) → 원본은 불변 저장소에 보존 → overflow 시 결정론적 폴백`

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 시나리오: 프로덕션 장애 RCA 에이전트

장애 알림을 받으면 에이전트가 다음 도구를 반복 호출하며 근본 원인을 찾습니다.

- `query_logs(service, time_range)`: 결과 수천~수만 줄
- `get_metrics(...)`
- `read_runbook(...)`
- `git_log(...)`
- `search_incidents(...)`

평균 25~40 스텝이 걸리고, 로그 조회 한 번이 5k~50k 토큰입니다.

### 비교 실험군

| 실험군 | 구성 | 레포 출처 |
|---|---|---|
| **Baseline (A)** | 도구 결과를 그대로 누적합니다. 창을 넘으면 가장 오래된 메시지부터 단순 삭제합니다. | — |
| **후보 B: 소스 오프로드** | 결과가 N 토큰(예: 4k)을 넘으면 전체를 `/artifacts/{call_id}.log`에 저장합니다. 컨텍스트에는 헤드/테일 각 40줄, 생략 라인 수, `read_file(path, offset, limit)` 안내만 남깁니다. 셀 출력 하드 상한은 12,000자입니다. | Deep Agents FilesystemMiddleware + Browser Use clip |
| **후보 C: 히스토리 압축** | 창의 85%에서 7섹션 템플릿(Objective/Decisions/Work State/Next Move/Relevant Files 등)으로 요약하고, 최근 10%는 원문을 유지합니다. 원본은 append-only 저장소에 보존합니다. | Deep Agents SummarizationMiddleware + OpenCode SUMMARY_TEMPLATE + Cline sidecar |
| **하이브리드 (D)** | B + C에 다음을 더합니다. ① 오래된 tool args/outputs 축약(LLM 없음) ② `ceiling - lead`에서 백그라운드 사전 요약(lead는 실측 p99 스텝 성장량 × 요약 소요 시간 동안의 스텝 수) ③ overflow 시 결정론적 폴백 | 4개 레포 결합 |

### 측정 지표

- **정확도:** 라벨링된 과거 장애 50건 기준 RCA 정답률(근본 원인 서비스와 원인 유형이 모두 일치)
- **비용:** 세션당 총 입력 토큰, 캐시 미적용 입력 토큰, 요약용 LLM 호출 수와 그 토큰
- **지연:** 스텝당 p50/p95 지연, 압축이 발생한 스텝의 p95 지연
- **행동 지표:** `read_file` 재조회 횟수, 같은 도구 같은 인자의 중복 재호출 횟수, overflow 오류 발생 횟수

### 반증 가능 가설

- **H1 (B vs A):** B는 세션당 총 입력 토큰을 A 대비 **50% 이상** 줄이면서 RCA 정답률 하락을 **3%p 이내**로 유지한다.
  - 반증 조건: 정답률이 3%p를 넘게 하락하거나, 미리보기만 보고 결론을 낸 오답 비율이 10%를 넘는 경우.
- **H2 (B의 실패 모드):** 오프로드된 결과 중 정답 단서가 미리보기 범위 *밖*에 있던 케이스에서, 에이전트가 `read_file`로 재조회한 비율은 **70% 미만**이다.
  - 이 가설이 맞다면 스텁 문구나 continuation notice 개선이 필요하다는 뜻입니다(Deep Agents Nemotron 사례).
- **H3 (C vs A):** C는 overflow 오류를 0건으로 만들지만, 압축 스텝의 p95 지연은 **30초 이상** 증가한다.
- **H4 (D vs C):** D는 압축 스텝의 p95 지연을 C 대비 **80% 이상** 줄이고, 캐시 미적용 입력 토큰을 C 대비 **20% 이상** 줄인다.
  - 반증 조건: 사전 요약 폐기(tail 초과) 비율이 30%를 넘어 요약 LLM 비용이 C보다 커지는 경우.
- **H5 (캐시 히스테리시스):** 오래된 도구 출력 정리를 "매 스텝"에서 "누적 N개 후 일괄"로 바꾸면, 총 토큰은 늘더라도 **과금 기준 비용은 감소**한다.
  - Browser Use의 실측(27.8M 입력 중 1.6M 캐시)을 내 도메인에서 재현하는 실험입니다.

---

## 6. 적용 조건 및 남은 한계

### 오픈소스들이 아직 완전히 풀지 못한 엣지 케이스

- **"미리보기 오판" 문제.** Deep Agents와 Browser Use 모두 head(또는 head/tail)만 보여줍니다. 로그의 정답 줄이 중간에 있으면 모델이 재조회하지 않고 결론을 낼 수 있습니다. Nemotron 전용 continuation notice가 있다는 사실 자체가 이 문제가 실재한다는 증거입니다.
- **토큰 추정 오차.** OpenCode는 `CHARS_PER_TOKEN = 4`, `ESTIMATE_ERROR = 0.15`를 쓰고, Cline은 `MAX_INPUT_UNDERESTIMATE_FACTOR`를 둡니다. 모두 근사치입니다. 코드, JSON, 다국어 텍스트에서는 과소추정으로 overflow가 날 수 있습니다.
- **입력 한도 vs 컨텍스트 창 혼동.** OpenCode PR #8465에서 보듯, 모델 메타데이터가 틀리거나 비어 있으면 트리거가 아예 발동하지 않습니다.
- **원본 보존과 동시성.** Deep Agents는 `session_id` 단일 파일에 append하고, Cline은 sidecar stale 또는 prefix 불일치 문제가 있습니다. 둘 다 동시 세션이나 설정 불일치에서 무결성이 깨질 수 있습니다.
- **시각 증거 소실.** Browser Use의 프루닝은 과거 스크린샷을 되돌릴 수 없게 지웁니다. 텍스트처럼 "파일로 보존 후 재참조" 경로가 없습니다.

### 프로덕션 도입 체크리스트

1. [ ] **단일 도구 결과 하드 상한**이 히스토리 압축과 *별도로* 존재하는가? (소스 계층 방어)
2. [ ] 오프로드나 절단 스텁에 **전문 위치와 재조회 방법**(offset/limit)이 명시되어 있는가? 재조회율을 모니터링하는가?
3. [ ] 압축 트리거가 모델별 **input limit**을 정확히 반영하는가? 토큰 추정에 안전 계수(10~15%)를 적용했는가?
4. [ ] overflow 복구 경로가 **LLM 호출 없이** 동작하는가? 요약 실패 시 원본이 유실되지 않는가?
5. [ ] 압축이나 프루닝 빈도가 **프롬프트 캐시 수명과 접두부 안정성**을 고려해 설계되었는가? 비용을 "총 토큰"이 아니라 "캐시 미적용 토큰"으로 측정하는가?

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. "그냥 요약(summarization)하면 되는데, 왜 도구 결과 오프로드를 따로 둬야 하나요?"**

- **사고 포인트:** 두 계층은 막는 실패가 다릅니다.
  - 히스토리 요약은 *누적*을 다룹니다. 하지만 **단일 결과 하나가 창을 넘는 경우**는 요약 대상에 들어가기도 전에 요청이 실패합니다.
  - 요약은 LLM 호출이라 비싸고 느리며(OpenCode 기준 30~60초), 손실이 있습니다. 오프로드는 LLM 호출 0회에 원본을 보존합니다.
- **트레이드오프:** 오프로드는 모델이 "다시 읽어야 한다"는 사실을 알아차려야 한다는 행동 의존성이 있습니다. Deep Agents가 `ReadFileContinuationNoticeMiddleware`를 모델별로 둔 이유가 이것입니다.
- **결론:** 저비용 결정론적 수단을 먼저, LLM 요약은 마지막에 둡니다.

**Q2. "오래된 이미지나 도구 출력은 매 스텝 바로 지우는 게 토큰상 최적 아닌가요? Browser Use는 왜 20개까지 쌓아두나요?"**

- **사고 포인트:** 비용 함수는 "토큰 수"가 아니라 "캐시 미적용 토큰 × 단가 + 캐시 적용 토큰 × 할인 단가"입니다.
  - 매 스텝 과거를 수정하면 접두부가 바뀌어 매번 캐시 미스가 납니다(705 steps, 27.8M input 중 1.6M cached라는 실측).
- **트레이드오프:** 히스테리시스(20→2)는 정리 직전에 이미지 토큰 부담이 커지는 대가로 캐시 적중률을 얻습니다.
  - 상한 20은 Anthropic의 100장 제한 같은 하드 제약 안에서 고른 값입니다.
  - 모델과 프로바이더의 단가 구조가 바뀌면 임계값도 다시 측정해야 합니다.

**Q3. "Cline은 overflow 시 agentic(LLM) 압축을 금지합니다. 품질이 더 좋은 LLM 요약을 왜 버리나요?"**

- **사고 포인트:** overflow는 *이미* 요청이 한도를 넘은 상태입니다. 이때 LLM 요약을 부르면 요약 요청 자체가 같은 이유로 실패하거나 실패를 연쇄시킬 수 있습니다.
  - 복구 경로의 신뢰성이 품질보다 우선입니다.
- **대안 비교:** OpenCode는 다른 방식을 택했습니다. `TRANSCRIPT_LEVELS`로 요약 *입력*을 단계적으로 깎고, `SHRINK_STEPS`로 목표를 줄여 재시도합니다. 즉 LLM 요약은 유지하되 실패 확률을 낮춥니다.
- **답변 핵심:** "정상 경로에서는 품질 우선, 장애 복구 경로에서는 결정론 우선"이라는 이원화 원칙.

**Q4. "OpenCode는 사전 요약 리드를 창 비율이 아니라 60,000 토큰 고정값으로 정했습니다. Deep Agents는 fraction 0.85를 씁니다. 어느 쪽이 맞나요?"**

- **사고 포인트:** 두 값이 다루는 대상이 다릅니다.
  - Deep Agents의 `fraction 0.85`는 "언제 압축하느냐"(창 크기에 비례하는 용량 문제)를 정합니다.
  - OpenCode의 리드는 "얼마나 일찍 *준비*를 시작하느냐"를 정합니다. 이 값은 요약 작성 시간 동안의 성장량, 즉 실측 p99 약 22k~25k 토큰에 따라 결정됩니다. 개발자 주석 그대로 *"depends on that growth, not on the window"*입니다.
- **답변 핵심:**
  - 트리거 임계는 비율로, 선행 준비 리드는 워크로드 성장 분포(p95/p99)로 정하는 것이 합리적입니다.
  - 내 도메인에서는 스텝당 토큰 성장 분포와 요약 지연을 먼저 측정해야 합니다.
  - 사전 요약이 tail 초과(`PRECOMPUTED_TAIL_SHARE = 0.4`)로 버려지는 비율을 모니터링해 리드를 조정합니다.
