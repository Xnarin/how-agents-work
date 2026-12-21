---
chapter: "01"
chapter_title: "Context Engineering"
problem_id: "01-02"
title: "장기 작업에서 대화 히스토리가 컨텍스트 한계에 도달한다"
repos: ["letta", "deepagents", "browser-use", "cline"]
tags: ["context-compaction", "summarization", "sliding-window", "overflow-recovery", "history-offload", "token-budget"]
---

# Chapter 01. Context Engineering — 문제 02. 장기 작업에서 대화 히스토리가 컨텍스트 한계에 도달한다

> **핵심 질문:** 컨텍스트 폭증을 어떻게 해결하는가?

## 1. 발생 상황 (Problem Statement)

에이전트는 매 턴마다 "시스템 프롬프트 + 도구 정의 + 지금까지의 전체 대화 + 도구 결과"를 모델에 다시 보냅니다. 따라서 대화 히스토리는 **턴 수에 비례해 단조 증가**합니다. 아래 세 조건이 겹치면 수십 턴 안에 컨텍스트 윈도우가 가득 찹니다.

| 조건 | 예시 |
|---|---|
| 도구 결과가 큼 | 파일 읽기, 로그 조회, 웹 페이지 스냅샷 |
| 작업이 길게 이어짐 | 코딩 세션, 수백 스텝짜리 브라우저 자동화 |
| 모델 창이 작거나 제각각임 | Ollama 같은 로컬 모델, BYOK 환경 |

이때 흔히 쓰는 두 가지 단순 해법은 각각 다른 방식으로 실패합니다.

- **앞부분 절단(truncation)**
  - 사용자가 첫 턴에 준 목표("이 마이그레이션은 하위 호환을 깨면 안 된다")가 가장 먼저 잘립니다.
  - 초반에 합의한 설계 결정도 함께 사라집니다.
  - 결과적으로 에이전트는 **목표를 잃은 채 근시안적으로 행동**하고, 이미 기각된 접근을 다시 시도합니다.
- **무작정 전체 요약**
  - "에러 로그의 정확한 스택 프레임", "수정한 함수 시그니처" 같은 세부 근거가 요약문 몇 줄로 뭉개집니다.
  - 에이전트는 이미 확인한 사실을 다시 조회하는 **도구 재호출 루프**에 빠집니다.
  - 요약 자체도 LLM 호출이므로 비용과 지연이 추가됩니다.

방치하거나 잘못 처리했을 때의 장애 유형은 다음과 같습니다.

1. **하드 실패:** 프로바이더가 `context window exceeded` 오류를 반환해 턴이 중단됩니다. 단순 재시도는 같은 입력을 다시 보내므로 영원히 실패합니다.
2. **조용한 손상:** 일부 추론 엔진은 넘치는 프롬프트를 **에러 없이 앞에서부터 잘라냅니다.** 이때 시스템 프롬프트에 들어 있던 메모리·페르소나가 모델에 전달되지 않는데, 이를 알아차리기 매우 어렵습니다.
3. **압축 무한 루프:** 압축했는데도 크기가 줄지 않으면 "압축 → 여전히 초과 → 압축"이 반복됩니다.
4. **원본 소실:** 압축 결과가 원본 히스토리를 덮어쓰면 감사, 롤백, 재현이 불가능해집니다.
5. **비용 이중 계상 누락:** 요약 호출 비용이 사용량 집계에서 빠지면 실제 비용을 과소 추정합니다.

이번 장에서 비교할 네 오픈소스(Letta Code, Deep Agents, Browser Use, Cline)는 모두 "요약 기반 압축"이라는 큰 틀은 같습니다. 다만 다음 네 가지 질문에 대해 서로 다른 답을 냈습니다.

- **언제** 압축하는가?
- **무엇을** 원문으로 남기는가?
- **원본을** 어디에 보존하는가?
- **실패하면** 어떻게 복구하는가?

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Letta Code — 선제 압력 압축 + overflow 재시도 + "진척 보장" 검증과 최후의 절단 fallback

**동작 흐름**

1. `compactBeforeProviderCall`
2. `estimateProviderContextTokens(input)`로 토큰 수 추정
3. `resolveAvailableLocalModelForTurn` → `resolvePiModelForAgent`로 모델의 `contextWindow` 확인
4. `shouldCompactForContextPressure` 판정
5. 판정되면 `LocalBackend.compactForContextPressure` 실행 (기본 `sliding_window` 모드)
6. `assertLocalCompactionProgress`로 실제로 줄었는지 검증
7. 프로바이더 호출
8. overflow 에러가 나면 `isOverflowError` → `compactAfterContextOverflow` → `inputAfterCompaction`으로 재시도 (최대 3회)
9. full 압축도 진척이 없으면 `finishLocalFullCompaction`에서 최신 user 턴만 남기고 절단한 뒤 `system_alert`를 남김

**핵심 구현 디테일**

- **4가지 압축 모드**
  - 모드 종류: `all`, `sliding_window`, `self_compact_all`, `self_compact_sliding_window`
  - 기본값: `LOCAL_DEFAULT_COMPACTION_MODE = 'sliding_window'`
  - `LOCAL_DEFAULT_SLIDING_WINDOW_PERCENTAGE = 0.3`에 따라 **최근 30%는 원문 그대로 유지**합니다.
  - 그보다 앞쪽만 `summarizeLocalMessagesSlidingWindow`로 요약합니다.
- **요약 길이 상한**
  - full 모드: `ALL_WORD_LIMIT = 500`
  - sliding 모드: `SLIDING_WORD_LIMIT = 300`
  - 요약이 다시 비대해지는 것을 단어 수로 강제로 막습니다.
- **요약 모델 입력 초과 대응**
  - 요약 대상 transcript가 요약 모델의 창마저 넘을 수 있습니다.
  - 이때 `TRANSCRIPT_FALLBACK_MAX_CHAR_STEPS`가 120,000자 → 2,000자까지 **10단계**로 transcript 길이를 줄이며 재시도합니다.
- **진척 보장 검증 (`assertLocalCompactionProgress`)**
  - 압축 전후 메시지 수 또는 추정 토큰 수가 줄지 않으면 모드별로 다른 에러를 던집니다.
  - full 모드 에러 문구: *"Irreducible context: full compaction would not reduce the message count or estimated tokens."*
  - `assertLocalPressureBudget`는 압축 후에도 예산을 초과하는 경우를 별도로 감지합니다.
- **최후의 fallback (`finishLocalFullCompaction`)**
  - 조건: `assertLocalCompactionProgress(stats,'all')`가 실패하고 `trigger === 'context_window_overflow'`일 때
  - 동작: 최신 user 턴을 찾은 뒤, **user 메시지 경계 단위로 cutoff를 늘려 가며** `context_window` 안에 들어올 때까지 앞쪽 메시지를 버립니다.
  - 이때 토큰 추정식은 `(systemPrompt.length + packedWarning.length) / 4`입니다.
  - 결과는 `packageLocalSummaryMessage` 또는 system_alert JSON으로 포장한 뒤 `persist(summary, packedSummary, remaining)`로 저장합니다.
- **재시도 상한**
  - `LOCAL_CONTEXT_OVERFLOW_MAX_COMPACTIONS = 3`
  - `LOCAL_PROVIDER_MAX_RETRIES = 3`
- **프롬프트 floor 검사 (`assertPromptFloorFitsContextWindow`)**
  - 시스템 프롬프트와 도구 정의만으로 창을 넘으면, 압축으로 해결할 수 없으므로 **명시적 에러**를 던집니다.
  - `nextPowerOfTwoAtLeast`(시작값 8192, 상한 1,048,576)는 Ollama 사용자에게 `OLLAMA_CONTEXT_LENGTH` 권장값을 안내하는 데 쓰입니다.
- **UI 투명성:** `emitCompactionChunks`가 `event_message(compaction)`와 `summary_message`를 UI로 스트리밍해, 압축이 일어났다는 사실을 사용자에게 보여 줍니다.

**실제 구현 코드**

- [compaction.ts (L29-L64)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L29-L64) — 요약 단어 제한, transcript fallback 단계, 압축 모드 정의
- [compaction.ts (L85-L129)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L85-L129) — `assertLocalPressureBudget`, `assertLocalCompactionProgress`
- [compaction.ts (L131-L214)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/compaction.ts#L131-L214) — `finishLocalFullCompaction`의 절단 fallback과 영속화
- [pi-stream-adapter.ts (L58-L109)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts#L58-L109) — 재시도 상수와 pressure/overflow 콜백 인터페이스
- [pi-stream-adapter.ts (L151-L182)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts#L151-L182) — `assertPromptFloorFitsContextWindow`
- [pi-stream-adapter.ts (L246-L320)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/dev/pi-stream-adapter.ts#L246-L320) — `isOverflowError`, `emitCompactionChunks`, `compactBeforeProviderCall`
- [local-backend.ts (L173-L196)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L173-L196) — executor에 두 압축 콜백 연결

**장점 / 단점 / 적용하기 좋은 상황**

- **장점**
  - 진척 검증으로 "압축 무한 루프"를 구조적으로 차단합니다.
  - 선제 압축(pressure)과 사후 압축(overflow)이라는 **이중 안전망**이 있습니다.
  - 압축이 불가능한 상황에서도 최신 user 턴은 반드시 보존합니다.
  - 프롬프트 floor 검사로 메모리가 조용히 잘리는 사고를 막습니다.
- **단점**
  - fallback 경로에서는 오래된 메시지가 **요약 없이** 버려집니다.
  - 문자 수 / 4 방식의 토큰 추정은 한국어·코드·JSON에서 오차가 큽니다.
  - 300~500 단어 요약 상한 때문에 세부 사실이 유실될 수 있습니다.
  - 압축 콜백이 순환 참조(`localBackendRef`)에 의존하므로, 초기화 순서가 어긋나면 압축이 조용히 생략될 수 있습니다.
- **적용하기 좋은 상황:** 컨텍스트 창이 8K~128K처럼 제각각인 로컬·BYOK 모델을 섞어 쓰는 장시간 코딩 세션

**설계 의도 분리**

- 📌 **개발자 직접 근거**
  - `compaction.ts`의 fallback 경고 문구(L131-214 범위, 데이터상 L174-175): *"older messages were dropped because compaction could not reduce the context. The latest turn was kept."*
    → 절단 fallback의 목적이 **최신 턴 보존**임을 명시합니다.
  - `compaction.ts` 에러 메시지(데이터상 L122-123): *"Irreducible context: full compaction would not reduce the message count or estimated tokens."*
  - `pi-stream-adapter.ts` 에러 메시지(데이터상 L173): *"The engine would silently truncate the prompt, dropping memory and persona before the model sees them."*
    → 조용한 절단을 막는 것이 floor 검사의 직접적인 동기입니다.
  - Issue/PR: 수집된 PR/Issue 데이터에 명시적 언급 없음
- 🧠 **AI 코드 추론**
  - `sliding_window`를 기본값으로 둔 것은 "최근 맥락은 요약하지 않고 원문 그대로"를 우선한 선택으로 보입니다.
  - `self_compact_*` 모드는 같은 모델이 자기 대화를 요약하게 해서 프롬프트 캐시를 재사용하고 서술 일관성을 노린 것으로 추정됩니다.
  - 진척 부재 에러를 모드별로 분리한 것은 상위 로직이 "sliding window 실패 → full 모드로 escalate"하는 분기를 위한 것으로 보입니다.
  - Letta에서는 메모리 블록이 시스템 프롬프트에 컴파일되어 들어갑니다. 따라서 프롬프트 floor 검사는 사실상 **core memory 보호 장치**입니다.

---

### 해결 방식 B. Deep Agents — fraction 기반 AND 트리거 요약 + 원본 히스토리 파일 오프로드 + 2단계 경량 최적화

**동작 흐름**

1. `wrap_model_call` 훅이 매 모델 호출 전에 개입
2. `count_tokens_approximately`로 현재 토큰 수 계산
3. `trigger` 조건 확인 (tokens / messages / fraction의 **AND** 조합)
4. 충족되면 `keep` 이전 메시지를 `DEEPAGENTS_DEFAULT_SUMMARY_PROMPT`로 요약
5. 원본은 `/conversation_history/{session_id}.md`에 append
6. base64 미디어는 `_offload_inline_media`로 별도 저장하고 XML 참조 태그로 치환
7. 요약 HumanMessage를 `SummarizationEvent`로 상태에 기록하고 오래된 메시지 제거

**핵심 구현 디테일**

- **트리거와 보존 범위**
  - `trigger=('fraction', 0.85)`: 모델 컨텍스트 창의 85%에 도달하면 압축합니다.
  - `keep=('fraction', 0.10)`: 최근 10%는 원문 그대로 유지합니다.
  - `TriggerClause`로 여러 조건을 AND로 조합할 수 있습니다. 예를 들어 "토큰이 X 이상 **이면서** 메시지가 N개 이상"처럼 지정하면, 짧지만 거대한 도구 결과 몇 개만으로는 트리거되지 않게 할 수 있습니다.
- **토큰 예산 상수**

  | 상수 | 값 | 의미 |
  |---|---|---|
  | `_INPUT_HEADROOM` | 0.95 | 입력 한도의 95%까지만 사용 |
  | `_OUTPUT_RESERVE_CAP_DIVISOR` | 4 | 출력 예약분의 상한 분모 |
  | `_SUMMARY_REPLY_FLOOR` | 8192 | 요약 요청 시 응답용으로 최소 8,192 토큰 확보 |

  `_SUMMARY_REPLY_FLOOR`는 "요약을 하려는데 요약문을 쓸 공간이 없는" 자기모순을 방지합니다.
- **원본 오프로드**
  - 요약으로 제거된 메시지는 버려지지 않고 마크다운 섹션으로 `/conversation_history/{session_id}.md`에 append됩니다.
  - 인라인 base64 미디어는 `<artifacts_root>/conversation_history/media/`에 따로 기록하고, 마크다운에는 경로 참조만 남깁니다. 그래서 히스토리 파일은 **텍스트 전용**으로 유지됩니다.
  - `DEEPAGENTS_DEFAULT_SUMMARY_PROMPT`는 기본 요약 프롬프트에 "미디어 참조 태그를 보존하라"는 지침을 추가로 삽입합니다.
- **2단계 압축 (`TruncateArgsSettings`)**
  - 전체 요약보다 **낮은 토큰 임계값**에서 먼저 동작합니다.
  - `keep` 윈도우 이전 메시지에 있는 `AIMessage.tool_calls`의 **args 값만** 짧게 줄입니다. 대상은 `write_file`의 파일 본문, `edit_file`의 패치 같은 값입니다.
  - 대화의 흐름(어떤 도구를 왜 호출했는지)은 남기고 부피만 줄이는 사전 최적화입니다.
- **온디맨드 압축:** `SummarizationToolMiddleware`를 함께 쓰면 에이전트나 사람이 `compact_conversation` 도구로 직접 압축을 일으킬 수 있습니다.

**실제 구현 코드**

- [summarization.py (L1-L60)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L1-L60) — 모듈 docstring: 두 미들웨어 클래스의 역할, 저장 경로 규약, 미디어 오프로드
- [summarization.py (L114-L131)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L114-L131) — `DEEPAGENTS_DEFAULT_SUMMARY_PROMPT` 조합
- [summarization.py (L146-L169)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L146-L169) — `_OUTPUT_RESERVE_CAP_DIVISOR`, `_INPUT_HEADROOM`, `_SUMMARY_REPLY_FLOOR`
- [summarization.py (L189-L272)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/summarization.py#L189-L272) — `SummarizationEvent`, `TriggerClause`, `TruncateArgsSettings`, `SummarizationState`

**장점 / 단점 / 적용하기 좋은 상황**

- **장점**
  - fraction 트리거라서 모델 창 크기가 바뀌어도 설정을 고칠 필요가 없습니다.
  - 원본을 파일로 남기므로 **요약에서 빠진 세부 근거를 나중에 다시 찾을 경로**가 있습니다.
  - args 절단 → 전체 요약 순서로 점진적으로 압축하므로 비용이 낮습니다.
  - 에이전트나 사람이 직접 압축을 트리거할 수 있습니다.
- **단점**
  - 요약마다 LLM 호출이 추가됩니다.
  - 같은 `session_id` 파일에 append하므로 동시 세션 충돌 위험이 있습니다.
  - 요약 LLM 호출이 실패하면 `file_path`가 `None`으로 기록되어 히스토리 복구 경로가 끊길 수 있습니다.
- **적용하기 좋은 상황:** 파일 시스템 도구를 이미 가진 장기 실행 에이전트, 특히 대용량 `write_file`/`edit_file` 인자가 컨텍스트의 대부분을 차지하는 코딩·문서 생성 작업

**설계 의도 분리**

- 📌 **개발자 직접 근거**
  - `summarization.py` L44-51 docstring: *"Offloaded messages are stored as markdown at /conversation_history/{session_id}.md ... Base64 media in evicted messages is written separately under <artifacts_root>/conversation_history/media/ and referenced by path from the markdown, so the history file stays text-only"*
  - `summarization.py` L231-258 `TruncateArgsSettings` 주석: *"This is a lightweight, pre-summarization optimization that fires at a lower token threshold than full conversation compaction. When triggered, only the args values on AIMessage.tool_calls in messages before the keep window are shortened"*
  - Issue/PR: 수집된 PR/Issue 데이터에 명시적 언급 없음
- 🧠 **AI 코드 추론**
  - fraction 트리거는 모델마다 다른 창 크기에 자동으로 적응하려는 설계로, 절대 토큰 수를 하드코딩하는 방식보다 유지보수성이 높습니다.
  - 미디어를 분리하고 XML 태그로 참조하게 한 것은 요약 모델이 텍스트만 처리하면서도 미디어의 **위치 정보**는 잃지 않도록 하려는 트레이드오프입니다.
  - 오프로드 파일은 Deep Agents의 `FilesystemMiddleware` 파일 도구로 에이전트가 다시 읽을 수 있습니다. 따라서 "요약은 인덱스, 원문은 파일"이라는 **계층형 기억 구조**로 볼 수 있습니다.

---

### 해결 방식 C. Browser Use — "서버가 압축하면 맡기고, 아니면 75% 체크포인트" + overflow 1회 강제 압축

**동작 흐름**

1. 프로바이더가 서버 측 컴팩션을 지원하면 그쪽에 위임 (`OpenAICompaction` / `CompactionPart`)
2. 지원하지 않으면 `max_context_chars`를 계산 (기본값: 모델 컨텍스트 토큰 × 4자)
3. 대화 문자 수가 그 75%를 넘으면 요약기를 호출해 `Session.checkpoint`와 `covered`를 갱신
4. 이후 요청에는 `messages[:covered]` 대신 checkpoint를 전송
5. `ModelContextWindowExceededError`가 나면 `overflowed_step`을 기록하고 `compact_on_retry`로 **한 번만** 강제 압축

**핵심 구현 디테일**

- **단일 경로로 통합:** 0.x에 있던 `memory`, `message_compaction`, `max_history_items`, `max_input_tokens`를 제거하고 컴팩션 경로를 하나로 합쳤습니다. 이는 `legacy.py`의 `_MODULES['browser_use.agent.memory']` 안내 문구와 `service.py`의 `REMOVED` 항목에 남아 있습니다.
- **체크포인트 구조:** `Session`의 `checkpoint` / `covered` / `usage_after` 필드는 다음 의미를 가집니다.
  - `covered`: "앞에서부터 몇 개 메시지가 checkpoint로 대체되었는가"를 나타내는 인덱스
  - 요청을 만들 때 `[checkpoint] + messages[covered:]`로 프로젝션합니다.
- **중복 압축 방지:** `overflowed_step` / `compact_on_retry`는 429 재시도가 여러 번 일어나도 같은 context-window 오류로는 **한 번만** 압축하게 합니다.
- **비용 집계:** `Session.summaries` 덕분에 요약기 호출의 사용량과 비용이 전체 usage/cost에 합산됩니다.
- **임계값이 낮은 이유:** 75%는 Deep Agents(85%)보다 이른 시점입니다. 브라우저 작업은 한 스텝의 셀 출력이 최대 12,000자까지 튈 수 있어 여유 공간이 더 필요하기 때문으로 보입니다.

**실제 구현 코드**

- [loop.py (L154-L158)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L154-L158) — `Session`의 컴팩션 필드 (checkpoint, covered, overflowed_step, compact_on_retry)
- [loop.py (L166-L166)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L166-L166) — `Session.summaries` 비용 합산
- [service.py (L235-L237)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L235-L237) — `max_context_chars` docstring
- [service.py (L121-L122)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/service.py#L121-L122) — 0.x `memory` / `max_input_tokens` 제거
- [legacy.py (L78-L78)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/legacy.py#L78-L78) — memory 모듈 대체 안내

**장점 / 단점 / 적용하기 좋은 상황**

- **장점**
  - 네이티브 서버 컴팩션을 쓰면 클라이언트 요약 비용이 0입니다.
  - 상태 필드 몇 개로 구현이 끝나 매우 단순합니다.
  - overflow를 복구 가능한 이벤트로 다루면서도 재시도 폭주를 막습니다.
  - 요약 비용이 집계에서 빠지지 않습니다.
- **단점**
  - 문자 수 기반(토큰당 4자) 추정이라 언어나 콘텐츠에 따라 오차가 있습니다.
  - checkpoint에서 빠진 세부 사실을 모델이 다시 열람할 경로는 수집 데이터에서 확인되지 않습니다.
  - 요약 품질이 낮으면 이미 확인한 사실을 잊고 같은 작업을 반복합니다.
- **적용하기 좋은 상황:** 수백 스텝짜리 브라우저·RPA 작업, OpenAI Responses처럼 서버 측 컴팩션을 지원하는 프로바이더를 주로 쓰는 환경

**설계 의도 분리**

- 📌 **개발자 직접 근거**
  - `loop.py` L4 docstring: *"compaction (server-side, else a summary checkpoint)"*
  - `service.py` L235-237: *"past 75% of this many characters of conversation the agent compacts its history into a summary checkpoint (default 4 per token ... not used where the provider compacts server-side)"*
  - `loop.py` L158 주석: *"consume a context-window error only once, even across 429 retries"*
  - Issue/PR: 수집된 PR/Issue 데이터에 명시적 언급 없음
- 🧠 **AI 코드 추론**
  - 별도의 memory 모듈을 없애고 "대화 자체를 단일 진실 원천"으로 둔 것은 memory와 대화가 서로 어긋나는 **상태 불일치 버그 클래스 전체를 제거**하려는 단순화로 보입니다.
  - `usage_after`로 체크포인트 이전과 이후의 측정값을 구분합니다. 이렇게 하면 압축 직후 다음 임계 판단이 압축 전 수치로 오염되는 일을 막을 수 있습니다.

---

### 해결 방식 D. Cline — 불변 원본(messages.json) + 파생 Compaction Sidecar, overflow 시 결정론적 복구 강제

**동작 흐름**

1. 매 턴 `createContextCompactionPrepareTurn` 호출
2. `createTokenEstimator`로 현재 토큰 추정
3. `resolveEffectiveMaxInputTokens`로 구한 한도와 비교
4. 추정치가 `COMPACTION_TRIGGER_RATIO`를 넘거나 `overflowRecovery === true`이면 압축
5. 전략 선택
   - `overflowRecovery`이면 `runBasicCompaction` (결정론적, LLM 미사용)
   - 그 외에는 설정에 따라 `runAgenticCompaction` (LLM 기반)
6. 결과를 compaction sidecar에 저장 (`messages.json`은 건드리지 않음)
7. 다음 턴부터 sidecar의 working context를 모델 요청에 프로젝션

**핵심 구현 디테일**

- **전략 레지스트리:** `BUILTIN_COMPACTION_STRATEGIES`에 basic과 agentic 두 전략이 등록되어 있습니다.
- **주요 상수**
  - `LONG_CONVERSATION_TARGET_RATIO = 0.5`: 긴 대화에서는 압축 목표를 한도의 50%로 더 공격적으로 잡습니다.
  - `COMPACTION_TRIGGER_RATIO`: `compaction-shared.ts`에서 임포트합니다. 구체적인 수치는 수집 데이터에 없습니다.
  - `DEFAULT_MAX_INPUT_TOKENS`, `DEFAULT_PRESERVE_RECENT_TOKENS`, `DEFAULT_TARGET_RATIO`도 같은 방식으로 사용됩니다.
  - `MAX_INPUT_UNDERESTIMATE_FACTOR`: 토큰 추정치가 실제보다 작게 나오는 문제를 보정하는 계수로 보입니다.
- **저장 계층 분리**
  - `messages.json`: append-only, full-fidelity 원본(canonical transcript)
  - sidecar: 파생된 working context와 **source-prefix 메타데이터**를 저장합니다.
  - 원본의 prefix가 sidecar를 만들 당시와 일치하는지 검증한 뒤에만 sidecar를 사용합니다.
- **수동 압축 (`SdkCompactionCoordinator.compactTask`)**
  - VSCode의 `/compact` 명령을 처리합니다.
  - **세션 mutex를 획득한 뒤** read → compact → persist 순서로 실행해, 실행 중인 턴과의 경합을 막습니다.

**실제 구현 코드**

- [compaction.ts (L37-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L37-L167) — `ContextPipelinePrepareTurnInput`, `createContextCompactionPrepareTurn`, `overflowRecovery` 플래그와 트리거 로직
- [compaction.ts (L101-L167)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/core/src/extensions/context/compaction.ts#L101-L167) — `BUILTIN_COMPACTION_STRATEGIES`, `LONG_CONVERSATION_TARGET_RATIO`
- [sdk-compaction-coordinator.ts (L1-L145)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-compaction-coordinator.ts#L1-L145) — 수동 `/compact`의 mutex + read/compact/persist 시퀀스

**장점 / 단점 / 적용하기 좋은 상황**

- **장점**
  - 압축해도 원본이 남으므로 감사, 체크포인트 복원, 재압축(전략 변경 후 다시 생성)이 가능합니다.
  - overflow 복구가 LLM에 의존하지 않으므로 "복구 요청도 실패"하는 연쇄 장애가 없습니다.
- **단점**
  - prefix 검증과 stale sidecar 처리 때문에 구현 복잡도가 높습니다.
  - agentic 압축은 LLM 비용이 듭니다.
  - sidecar가 stale하거나 해시가 불일치하면 압축 컨텍스트가 무시되고 전체 히스토리가 전송될 수 있습니다. 즉 **다시 overflow로 회귀**할 위험이 있습니다.
- **적용하기 좋은 상황:** 롤백(Time Travel), 감사, 재현이 필요한 IDE 코딩 에이전트, 컴플라이언스 요건이 있는 사내 에이전트

**설계 의도 분리**

- 📌 **개발자 직접 근거**
  - PR [#10651](https://github.com/cline/cline/pull/10651) 본문: *"messages.json remains the canonical transcript: full-fidelity, append-only session history. The compaction sidecar stores derived working context plus source-prefix metadata."*
  - `sdk-compaction-coordinator.ts` L1-25 주석: *"Before this, the VSCode button sent the literal text /compact to the model, which the SDK does not treat as a runtime command, so the model improvised a fake Conversation Summary instead of compacting (CLINE-2503)."*
    → 압축을 **모델에게 텍스트로 부탁하면 모델이 가짜 요약을 지어낸다**는 실제 장애 사례입니다.
- 🧠 **AI 코드 추론**
  - sidecar 분리는 체크포인트(Time Travel) 기능과 직접 연결되어 있습니다. 원본이 보존되어야 특정 시점으로 롤백할 수 있습니다.
  - `overflowRecovery`일 때 agentic 전략을 금지한 것은 "복구 경로는 또 다른 확률적 LLM 요청에 의존하면 안 된다"는 안전 원칙을 반영한 것입니다.

---

## 3. Issue · PR 의사결정 과정 추적

네 레포 중 **의사결정 기록(PR)이 수집된 것은 Cline뿐**입니다. 나머지 세 레포는 코드 주석과 docstring에 남은 근거를 중심으로 정리합니다.

### 3-1. Cline PR #10651 — "압축이 원본을 덮어쓰면 안 된다"

```mermaid
flowchart LR
  A["문제: 압축이 canonical history를 덮어써 원본 트랜스크립트 소실"] --> B["기존 한계: 압축 결과 = 저장된 히스토리"]
  B --> C["대안: 원본 append-only + 파생 sidecar 분리"]
  C --> D["채택 PR #10651: messages.json canonical, prepareTurn은 요청 프로젝션 전용"]
  D --> E["남은 한계: compaction off 세션에서 /compact가 sidecar만 쓰고 런타임은 무시"]
  F["CLINE-2503: /compact가 텍스트로 모델에 전달되어 가짜 요약 생성"] --> G["SdkCompactionCoordinator: mutex + read/compact/persist"]
  G --> D
```

- **PR:** [#10651 Preserve canonical session history during compaction ENG-1967](https://github.com/cline/cline/pull/10651)
  - 📌 **개발자 직접 근거**
    - **문제 제기:** 기존 압축이 canonical session history를 덮어쓰거나 교체해 원본 트랜스크립트가 소실되었습니다.
    - **결정:**
      - `messages.json`을 append-only로 유지합니다.
      - compaction sidecar를 별도로 저장합니다.
      - `prepareTurn`은 "모델 요청을 만들 때만 쓰는 프로젝션"으로 역할을 제한합니다.
    - **리뷰 지적(@saoudrizwan):** `--compaction off`인 세션에서 `/compact`를 실행하면 sidecar는 쓰이지만 런타임이 이를 무시합니다. 명확한 실패 메시지를 내거나 projection 경로를 활성화해야 한다는 지적이 남은 한계로 기록되어 있습니다.
  - 🧠 **AI 코드 추론**
    - 이 PR의 핵심 전환은 **"압축 = 저장 연산"에서 "압축 = 읽기 시점의 뷰(projection)"로의 패러다임 변화**입니다. DB 용어로 말하면 원본 테이블은 그대로 두고 materialized view를 추가한 것입니다.
    - 그 대가로 "뷰가 원본과 동기화되어 있는가"라는 일관성 문제가 생겼고, 이것이 source-prefix 메타데이터 검증이 필요한 이유입니다.
    - 리뷰어의 지적은 **설정 축(compaction on/off)과 명령 축(/compact)이 독립적으로 존재할 때 생기는 조합 폭발 버그**의 전형적인 예입니다.

### 3-2. PR 데이터가 없는 레포: 코드 흔적으로 본 진화

| 레포 | 코드에 남은 진화 흔적 | 📌 근거 | 🧠 추론 |
|---|---|---|---|
| Letta | 진척 부재 에러, fallback 경고 문구, 프롬프트 floor 에러 | compaction.ts·pi-stream-adapter.ts의 에러/경고 문자열 | 로컬 모델에서 "압축했는데 안 줄어듦"과 "Ollama가 조용히 잘라냄" 장애를 실제로 겪은 뒤 방어 코드를 추가한 것으로 보임 |
| Deep Agents | args 절단 단계 추가, 미디어 분리 | `TruncateArgsSettings` 주석, 모듈 docstring | 전체 요약 비용이 부담되어 더 싼 1단계를 앞에 끼운 것으로 보임 |
| Browser Use | 0.x memory/max_history_items 제거 | `service.py` REMOVED, `legacy.py` 안내 | 다중 메모리 경로의 복잡도를 버리고 단일 컴팩션 경로로 리팩터링한 것으로 보임 |

**추가 조사용 Issue/PR 검색 키워드**

- Letta Code: `"Irreducible context"`, `OLLAMA_CONTEXT_LENGTH`, `sliding_window compaction`, `compactAfterContextOverflow`
- Deep Agents: `TruncateArgsSettings`, `conversation_history offload`, `compact_conversation tool`, `SummarizationMiddleware fraction trigger`
- Browser Use: `compact_on_retry`, `max_context_chars`, `remove message_compaction`, `server-side compaction`
- Cline: `CLINE-2503`, `ENG-1967`, `overflowRecovery`, `compaction sidecar stale`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Letta Code | Deep Agents | Browser Use | Cline |
|---|---|---|---|---|
| 핵심 메커니즘 | sliding_window 요약(최근 30% 원문) + 진척 검증 + user 경계 절단 fallback | fraction 트리거 요약 + 원본 md 파일 오프로드 + args 사전 절단 | 서버 컴팩션 위임, 없으면 요약 checkpoint로 `messages[:covered]` 대체 | 불변 `messages.json` + 파생 sidecar, basic/agentic 전략 |
| 판단 기준 / 트리거 | `shouldCompactForContextPressure`(사전 추정) + overflow 에러(사후) | `trigger=('fraction',0.85)` AND 조합, args 절단은 더 낮은 임계 | `max_context_chars`의 75%, overflow 시 1회 | `COMPACTION_TRIGGER_RATIO` 초과 또는 `overflowRecovery` |
| 처리 시점 | 프로바이더 호출 직전 + overflow 직후 (최대 3회) | 매 `wrap_model_call` 직전 + 온디맨드 도구 | 요청 구성 시 + overflow 후 재시도 1회 | 매 턴 `prepareTurn` + 수동 `/compact`(mutex) |
| 원본 재참조 가능 여부 | transcript 영속화는 있으나 압축 구간을 모델이 재열람하는 경로는 수집 데이터에서 미확인. fallback 시 요약 없이 버려짐 | **가능**: `/conversation_history/{session_id}.md`와 media 경로를 파일로 열람 | 수집 데이터에서 모델 재열람 경로 미확인 | **원본 보존**(감사·롤백용). 모델 재열람 도구는 미확인 |
| 추가 LLM 호출 비용 | 요약 1회 (300~500단어 상한). fallback 절단은 0 | 요약 1회. args 절단 단계는 0 | 서버 컴팩션 시 클라이언트 0, 아니면 요약 1회 (비용 집계됨) | agentic이면 1회, basic(overflow 복구)은 0 |
| 예상 위험 / 실패 모드 | 문자/4 추정 오차, 예고 없는 절단, 순환 참조 초기화 실패로 압축 생략 | 요약 실패 시 `file_path=None`, 동시 세션 append 충돌 | 요약 품질 저하 시 반복 작업, 문자 기반 추정 오차 | stale sidecar나 prefix 불일치 시 전체 히스토리 전송, on/off 조합 버그 |

### 아키텍처 선택 가이드 (If-Then)

- **If** 모델 창이 작거나(8K~32K) 프로바이더가 넘치는 입력을 조용히 자를 수 있다(Ollama 등),
  **Then** Letta식 **프롬프트 floor 검사 + 진척 검증**을 최우선으로 도입하십시오. 압축 전략보다 "압축이 실패했다는 사실을 아는 것"이 먼저입니다.
- **If** 에이전트가 이미 파일 도구를 갖고 있고, 세부 근거(로그 라인, 패치 원문)를 나중에 다시 찾을 일이 잦다,
  **Then** Deep Agents식 **오프로드 + 요약 내 경로 참조**를 쓰십시오. 요약은 목차, 원문은 파일입니다.
- **If** 대용량 도구 인자(`write_file` 본문 등)가 컨텍스트 증가의 주범이다,
  **Then** 전체 요약 전에 `TruncateArgsSettings` 같은 **0원짜리 1단계**를 먼저 넣으십시오.
- **If** 주력 프로바이더가 서버 측 컴팩션을 지원한다,
  **Then** Browser Use처럼 **위임을 기본**으로 하고 클라이언트 요약은 fallback으로만 두십시오.
- **If** 롤백, 감사, 재현이 요구사항이다(IDE 에이전트, 규제 도메인),
  **Then** Cline식 **불변 원본 + 파생 뷰** 구조가 필수입니다. 압축 결과로 원본을 덮어쓰는 설계는 처음부터 배제하십시오.
- **If** overflow 복구 경로를 설계한다,
  **Then** 어떤 방식을 쓰든 **복구 경로는 결정론적**(Cline의 basic, Letta의 절단 fallback)이어야 하고, **재시도 횟수에 상한**(Letta 3회, Browser Use 1회)이 있어야 합니다.
- **하이브리드 권장 조합:** Cline의 불변 원본 + Deep Agents의 원본 재열람 경로 + Letta의 진척 검증·floor 검사 + Browser Use의 1회성 overflow 플래그와 비용 집계

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 시나리오: 사내 장애 RCA(Root Cause Analysis) 에이전트

- **작업 내용:** 온콜 엔지니어가 "결제 API p99 지연 급증"을 던지면, 에이전트가 40~120턴 동안 다음 작업을 반복해 근본 원인을 보고합니다.
  - 로그 검색 (턴당 3~15K 토큰)
  - 메트릭 쿼리
  - 배포 이력 조회
  - 코드 diff 열람
- **이 도메인의 특성**
  - **초기 목표 조건**("15:02 KST 이후", "결제 리전 ap-northeast-2만")을 유실하면 분석 범위가 틀어집니다.
  - **결정적 증거 문자열**(특정 에러 코드, 트레이스 ID, 커밋 SHA)이 요약 과정에서 뭉개지면 결론의 근거가 사라집니다.
- **환경:** 128K 창 모델 + 일부 팀은 32K 로컬 모델

### 비교 실험군

| 군 | 구성 |
|---|---|
| **Baseline (A)** | 창의 90% 초과 시 가장 오래된 메시지부터 단순 절단 (시스템 프롬프트는 유지) |
| **후보 B (Deep Agents식)** | `trigger=fraction 0.85`, `keep=fraction 0.10` 요약 + 제거 원문을 `/rca_history/{incident_id}.md`로 오프로드 + 도구 인자 사전 절단 |
| **후보 C (Cline + Letta식)** | 불변 원본 + sidecar 프로젝션. 평시에는 agentic 요약(sliding 30% 원문 유지, 300단어 상한), overflow 시 basic 결정론적 압축. `assertCompactionProgress` 진척 검증, overflow 재시도 상한 3 |
| **하이브리드 (D)** | C의 불변 원본·결정론적 복구·진척 검증 + B의 오프로드 파일 재열람 도구 + 아래 3가지 추가 |

하이브리드 D의 추가 요소는 다음과 같습니다.

1. **"고정 사실 블록"(pinned facts):** 요약 프롬프트가 증거 ID(트레이스 ID, SHA, 타임스탬프)를 반드시 구조화 리스트로 뽑게 하고, 이 블록은 이후 요약에서도 재요약하지 않습니다.
2. **Browser Use식 overflow 1회 플래그:** 429 재시도와 무관하게 같은 overflow로는 한 번만 압축합니다.
3. **실토크나이저 기반 추정:** 문자/4 추정 대신 실제 토크나이저로 측정합니다.

### 측정 지표

| 지표 | 측정 방법 |
|---|---|
| RCA 정답률 | 과거 장애 50건의 사후 보고서를 정답으로 두고, 근본 원인 컴포넌트와 원인 커밋 일치 여부를 채점 |
| 초기 제약 위반률 | 시간 범위나 리전 제약을 벗어난 쿼리 수 / 전체 쿼리 수 |
| 증거 보존률 | 최종 보고서에 인용된 증거 ID 중 실제 로그에 존재하는 비율 (환각 증거 탐지) |
| 도구 재호출률 | 동일 쿼리(정규화 후)의 중복 실행 비율 |
| 토큰 비용 | 요약 호출 포함 총비용 (Browser Use의 `summaries` 집계처럼 요약 비용을 반드시 포함) |
| p95 턴 지연 | 압축이 일어난 턴과 일어나지 않은 턴을 분리 측정 |
| 하드 실패율 | overflow로 세션이 종료된 비율, 진척 부재 에러 발생 수 |

### 반증 가능한 가설

- **H1:** A(단순 절단)는 60턴 이상 세션에서 초기 제약 위반률이 B·C·D보다 **2배 이상** 높다. 차이가 20% 미만이면 기각하고, "초기 목표는 시스템 프롬프트 고정만으로 충분하다"고 결론 내린다.
- **H2:** B(오프로드 + 재열람)는 C 대비 도구 재호출률을 **30% 이상** 낮춘다. 에이전트가 오프로드 파일을 실제로 열람한 비율이 10% 미만이면 기각한다. 이 경우 "재열람 경로는 프롬프트로 유도하지 않으면 쓰이지 않는다"가 학습 포인트가 된다.
- **H3:** 32K 로컬 모델 환경에서 C·D(결정론적 overflow 복구 + 진척 검증)는 하드 실패율 **0%**를 달성하고, B는 요약 실패나 재overflow로 **5% 이상** 실패한다. 반대 결과가 나오면 진척 검증 로직의 커버리지를 재점검한다.
- **H4:** D의 pinned facts 블록은 증거 보존률을 C 대비 **10%p 이상** 높이고, 토큰 비용 증가는 **15% 이내**다. 비용 증가가 15%를 넘으면 pinned 블록에 상한(예: 40개 항목)을 둔 변형으로 재실험한다.
- **H5:** 문자/4 추정을 실토크나이저로 바꾸면 한국어 로그가 섞인 세션에서 "불필요 압축 + 놓친 압축" 횟수가 **50% 이상** 감소한다.

---

## 6. 적용 조건 및 남은 한계

**오픈소스들이 아직 완전히 해결하지 못한 엣지 케이스**

- **추정 오차 문제:** Letta와 Browser Use의 문자 수 / 4 추정은 CJK 텍스트, base64, 압축된 JSON에서 크게 빗나갑니다. Cline의 `MAX_INPUT_UNDERESTIMATE_FACTOR`가 보정을 시도하지만 근본 해결은 아닙니다.
- **요약의 재귀적 열화:** 요약된 요약을 다시 요약하면 초기 결정이 단계마다 희석됩니다. 네 레포 모두 "이전 요약은 재요약하지 않는다" 같은 고정 영역 정책은 수집 데이터에서 확인되지 않습니다.
- **예고 없는 절단:** Letta의 fallback은 system_alert를 남기지만, 사용자가 이를 승인하는 지점(HITL)은 없습니다.
- **동시성:** Deep Agents의 단일 session 파일 append와 Cline의 수동 `/compact` vs 실행 중인 턴 경합(Cline은 mutex로 해결)처럼, 압축은 **쓰기 연산이라 동시성 제어가 필요**합니다.
- **설정 조합 버그:** Cline PR #10651 리뷰에서처럼 compaction off + 수동 `/compact` 같은 조합은 테스트 매트릭스에서 빠지기 쉽습니다.

**프로덕션 도입 체크리스트**

1. **floor 검사:** 시스템 프롬프트 + 도구 정의 + 고정 메모리만으로 창의 몇 %를 쓰는지 측정하고, 넘치면 **명시적으로 실패**하게 했는가? (조용한 절단 금지)
2. **진척 검증과 상한:** 압축 후 토큰이 실제로 줄었는지 assert하고, overflow 재시도에 횟수 상한(1~3회)과 중복 소비 방지 플래그를 두었는가?
3. **결정론적 복구 경로:** overflow 복구가 LLM 호출 없이도 성공할 수 있는가? 그리고 그 경로가 최신 user 턴을 보장하는가?
4. **원본 보존과 재열람:** 압축으로 원본을 덮어쓰지 않는가? 모델이나 운영자가 제거된 원문을 다시 찾을 경로(파일, ID)가 요약 안에 남는가?
5. **관측성:** 압축 이벤트(트리거 원인, 전후 토큰, 전략, 비용)를 UI와 로그로 방출하고, 요약 비용을 총비용에 합산하는가?

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. "그냥 최근 N개 메시지만 남기면 되지 않나요? 왜 굳이 요약 LLM 호출을 쓰죠?"**

- **답변 포인트**
  - 정보는 **위치(최근성)가 아니라 역할**로 중요도가 갈립니다. 목표와 제약은 맨 앞에, 증거는 중간에, 작업 상태는 최근에 있습니다.
  - 최근 N개 절단은 가장 중요한 "앞부분 목표"를 가장 먼저 버리는 역설을 낳습니다.
  - 그렇다고 요약이 공짜는 아닙니다. 비용, 지연, 세부 손실이 따릅니다.
  - 그래서 실무 설계는 다음 세 계층으로 나뉩니다.
    - Letta의 `sliding_window` 30%, Deep Agents의 `keep=0.10`처럼 **최근 구간은 원문 유지**
    - **오래된 구간만 요약**
    - **원문은 오프로드**
  - 또한 Deep Agents의 `TruncateArgsSettings`처럼 **0원짜리 구조적 절단을 먼저** 시도하는 단계적 접근을 언급하면 좋습니다.

**Q2. "overflow가 났을 때 LLM으로 요약해서 복구하면 안 되나요? Cline은 왜 basic만 허용하죠?"**

- **답변 포인트**
  - 복구 경로가 확률적 컴포넌트(LLM)에 의존하면 실패 확률이 곱해집니다. 요약 호출 자체도 타임아웃, 429, 또는 요약 입력 overflow로 실패할 수 있습니다.
  - Letta가 transcript를 120,000자에서 2,000자까지 10단계로 줄이는 장치를 둔 것이 바로 "요약 모델 입력도 넘친다"는 증거입니다.
  - 따라서 **최후 방어선은 결정론적이어야 하고, 재시도에는 상한이 있어야** 합니다.
  - 트레이드오프: 결정론적 복구는 정보 손실이 크므로, 평시에는 선제 압축(pressure)으로 overflow 자체를 드물게 만드는 이중 구조가 필요합니다.

**Q3. "압축 결과를 원본 대신 저장하면 단순한데, 왜 Cline은 sidecar라는 복잡도를 감수했나요?"**

- **답변 포인트**
  - 압축은 **손실 변환**이므로, 원본을 덮어쓰면 되돌릴 수 없습니다.
  - 원본이 남아 있어야 가능한 것들:
    - 롤백(체크포인트)
    - 감사
    - 더 나은 전략으로 재압축
    - 버그 재현
  - PR #10651은 "원본 = canonical, 압축 = 파생 working context"로 분리했습니다. 비용은 **뷰 일관성 문제**입니다. source-prefix 메타데이터로 stale을 감지해야 하고, 불일치 시 전체 히스토리로 회귀하는 실패 모드도 관리해야 합니다.
  - 이 지점을 DB의 원본 테이블과 materialized view 관계에 비유해 설명하면 사고의 깊이를 보여줄 수 있습니다.
  - 리뷰에서 지적된 compaction on/off와 `/compact`의 조합 버그까지 언급하면 가산점입니다.

**Q4. "압축 트리거를 85%로 잡을지 75%로 잡을지는 어떻게 결정하나요?"**

- **답변 포인트**
  - 임계값은 "**한 턴에 들어올 수 있는 최대 증가량 + 출력 예약분 + 요약 호출 여유분**"에서 역산합니다.
  - Browser Use가 75%로 이른 이유는 셀 출력이 최대 12,000자까지 튀는 브라우저 작업의 증가 폭 때문으로 추정할 수 있습니다.
  - Deep Agents는 85%를 쓰는 대신 `_INPUT_HEADROOM = 0.95`, `_SUMMARY_REPLY_FLOOR = 8192`로 요약 응답 공간을 별도로 확보합니다.
  - 임계값이 너무 낮으면 압축이 잦아져 비용·지연이 늘고 세부 손실이 누적됩니다. 너무 높으면 한 번의 큰 도구 결과로 overflow 경로에 진입합니다.
  - 결론: 고정값보다는 **도구 결과 크기 분포의 p95를 측정해 데이터로 정하고**, 절대값 대신 fraction으로 두어 모델 교체에 견고하게 만들며, **사후 overflow 경로를 안전망으로 반드시 함께 둔다**고 답하십시오.
