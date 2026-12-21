---
chapter: "05"
chapter_title: "Error Recovery"
problem_id: "05-01"
title: "일시적 인프라 오류와 논리적 도구 실패를 구분해 복구 전략을 달리한다"
repos: [browser-use, cline, opencode, pydantic-ai]
tags: [error-classification, retry-budget, exponential-backoff, transient-error, model-retry, mcp-resilience]
---

# Chapter 05. Error Recovery — 문제 01. 일시적 인프라 오류와 논리적 도구 실패를 구분해 복구 전략을 달리한다

> **핵심 질문:** 도구 실행 실패를 어떻게 복구하는가?

## 1. 발생 상황 (Problem Statement)

에이전트 루프에서 "실패"는 성격이 전혀 다른 두 종류로 나뉩니다.

| 구분 | 예시 | 올바른 처리 주체 | 올바른 처리 |
|---|---|---|---|
| **일시적 인프라 오류** | 429 Rate Limit, 5xx, `overloaded`, 연결 끊김, 스트림 타임아웃 | **시스템(런타임)** | 같은 요청을 백오프 후 그대로 재시도. 모델은 이 실패를 알 필요가 없음 |
| **논리적 도구 실패** | 파일 없음, 잘못된 인자, 존재하지 않는 리소스, 문법 오류 | **모델(에이전트)** | 실패 내용을 모델에게 피드백해 전략을 바꾸게 함. 같은 호출을 그대로 반복하면 안 됨 |
| (경계 사례) 구조적 실패 | 컨텍스트 윈도우 초과, 콘텐츠 필터 차단, 인증 실패, HTTP 501 | **시스템 + 사용자** | 재시도해도 결과가 같음. 압축·종료·사용자 안내 같은 별도 경로가 필요 |

두 부류를 섞어 처리하면 다음과 같은 장애가 생깁니다.

1. **일시적 오류를 논리 실패로 취급하는 경우:** 429 응답이 모델 컨텍스트에 "도구 실패"로 들어갑니다. 모델은 멀쩡한 계획을 버리고 엉뚱한 대안을 시도합니다. 더 흔한 경우는 SDK 기본 재시도(보통 2~3회)가 소진되면서 **실행 전체가 종료되는 것**입니다. 장기 작업에서 몇십 분 동안 쌓은 브라우저 세션과 작업 상태가 한 번의 레이트 리밋 폭주로 사라집니다. browser-use PR #6710이 정확히 이 문제를 다룹니다.
2. **논리 실패를 일시적 오류로 취급하는 경우:** 파일이 없는 경로를 지수 백오프로 몇 번이고 재요청합니다. 지연만 늘고 결과는 그대로입니다. 콘텐츠 필터 차단을 "빈 응답"과 똑같이 재시도하면 매번 같은 결과가 나오면서 과금만 쌓입니다.
3. **재시도 단위를 잘못 잡는 경우:** 모델 요청만 재시도해야 하는데 "턴 전체"를 재시도하면, 이미 실행된 부수효과 도구(파일 쓰기, 클릭, 결제 API 호출)가 **중복 실행**됩니다.
4. **타임아웃을 잘못 설계하는 경우:** 일괄 타임아웃이 스트리밍 중인 요청을 끊으면, 응답은 버려지는데 프로바이더 과금은 전액 발생합니다. browser-use 주석에 기록된 사례는 `$1.84 billed vs cost_usd $0.0074`입니다.

이 문제의 본질은 결국 세 가지 질문입니다. **누가 분류하는가**(런타임 예외 타입 / HTTP 코드 / 도구 작성자), **무엇을 재시도하는가**(추론 1회 / MCP 호출 1회 / 모델의 다음 행동), **무엇을 보존하는가**(세션·히스토리·브라우저·파일)입니다.

---

## 2. 오픈소스별 해결 방식 해부

4개 레포는 **서로 다른 계층**에서 이 문제를 풉니다. 이 관점을 먼저 잡고 읽으면 비교가 쉬워집니다.

- **browser-use:** 모델 요청 계층과 실행 샌드박스(REPL 워커) 계층
- **Cline:** 모델 요청 계층과 컨텍스트·콘텐츠 정책 계층
- **OpenCode:** 도구 전송(MCP 클라이언트) 계층
- **PydanticAI:** 도구 의미(semantic) 계층. 도구 작성자가 실패의 성격을 선언합니다.

### 해결 방식 A. Browser Use — "추론 1회당 11회 독립 예산 + 행된 셀만 죽이고 상태는 보존"

- **동작 흐름:**
  `모델 요청 예외 발생 → isinstance(e, TRANSIENT) 또는 HTTP 200 내부 failed 코드 ∈ TRANSIENT_FAILED_CODES 판정 → rate_limit_attempts 누적(SDK 초기 시도 포함, 상한 RATE_LIMIT_ATTEMPTS=11) → 첫 시도 이후 SDK 재시도 끄고 실패한 추론만 백오프 재요청 → 성공 시 다음 턴은 새 예산`
  `(별도 경로) 셀 타임아웃 → _kill_tree로 워커 프로세스 그룹 SIGKILL → 워커 재시작 → RESTARTED 메시지로 "Python 변수만 잃었다" 통지 → _head(path)로 부분 출력 회수`

- **핵심 구현 디테일:**
  - `TRANSIENT = (ModelRateLimitError, ModelUnavailableError, ModelServerError, ModelConnectionError)`: 예외 **타입**으로 일시성을 판정합니다.
  - `TRANSIENT_FAILED_CODES = {server_error, overloaded, request_timeout, upstream_stream_failed, model_request_failed}`: HTTP 200으로 왔지만 본문에 실패 코드가 담긴 게이트웨이 응답까지 일시적 오류로 잡습니다. 상태 코드만 보는 분류기는 이 경우를 놓칩니다.
  - `RATE_LIMIT_ATTEMPTS = 11`: 0.13.14의 "초기 1회 + 재시도 10회" 복원력을 1.0에서 되살린 값입니다. 예산은 **추론 단위**이며 성공하면 리셋됩니다.
  - `Session`의 `sdk_attempts`, `prior_attempts`, `rate_limit_attempts`, `provider_retried` 필드로 SDK 내부 재시도와 루프 재시도를 **하나의 예산으로 합산**합니다. `provider_retried`는 실행당 프로바이더 재시도 1회를 추적합니다.
  - 타임아웃은 두 단계입니다. `MODEL_TIMEOUT_S = 300`, `STREAM_TIMEOUT_S = 930`. 스트리밍 중인 턴을 300초 일괄 컷으로 끊지 않도록 스트림 타임아웃을 분리했습니다.
  - 셀 실패 처리: `_kill_tree / _end_worker / kill_workers`가 POSIX에서는 프로세스 그룹, Windows에서는 job object 단위로 워커와 자식 프로세스를 통째로 정리합니다. 좀비 Chrome 헬퍼나 서브프로세스가 남지 않게 하기 위해서입니다.

- **실제 구현 코드:**
  [loop.py (L106-L127)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L106-L127) · [loop.py (L159-L164)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L159-L164) · [session.py (L54-L54)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L54-L54) · [session.py (L222-L258)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L222-L258)

- **장점:**
  - 실패한 **추론만** 재시도하므로 이미 실행된 도구(셀)가 중복 실행되지 않습니다.
  - 브라우저 세션과 도구 히스토리가 유지되어, 레이트 리밋 폭주가 장기 작업을 끝내지 않습니다.
  - 행된 셀이 실행 전체를 죽이지 않습니다. 파일·체크포인트·브라우저는 살아남습니다.
- **단점:**
  - 재시작 시 Python 변수가 사라지므로 모델이 상태를 다시 구성해야 합니다. 그만큼 추가 스텝과 토큰이 듭니다.
  - 예외 타입 4종과 실패 코드 5종의 **화이트리스트**에 의존합니다. 프로바이더가 새 코드를 도입하면 비일시적 오류로 오분류되어 조기 종료됩니다.
  - 11회 재시도가 누적되면 게이트웨이 과금이 늘어납니다.
- **적용하기 좋은 상황:** 레이트 리밋이 잦은 게이트웨이나 멀티테넌트 프로바이더 환경, 불안정한 웹페이지 스크립트를 실행하는 수십 분 이상의 장기 작업.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - loop.py L106 주석: *"0.13.14: one initial request plus ten retries, including the SDK"*. 11이라는 숫자가 이전 버전의 실측 복원력을 보존하려는 값임을 명시합니다.
    - loop.py L111-114 주석: HTTP 200 안의 `request_timeout`, `upstream_stream_failed`는 일시적이며 **과금되지 않는다**고 적혀 있습니다. 재시도 비용이 낮다는 근거입니다.
    - loop.py L119-122 주석: 300초 일괄 컷이 스트리밍 중인 턴을 끊어 전액 과금된 사례(`$1.84 billed vs cost_usd $0.0074`)를 기록하고, 그 결과 `STREAM_TIMEOUT_S = 930`을 도입했습니다.
    - session.py L1 docstring: *"Kill-and-restart on timeout; files and the browser survive."*
    - PR #6710 본문: *"Keep the browser session and tool history intact. A successful inference gives the next turn a fresh budget."*
  - 🧠 **AI 코드 추론:**
    - 인프라 계층(모델 요청 재시도)은 런타임이 전담합니다. 논리 계층(셀 실패)은 모델이 `max_steps` 안에서 스스로 재시도하도록 넘깁니다. 0.x의 `max_failures` 같은 런타임 측 실패 카운터를 제거하고(service.py REMOVED 안내) 논리 실패 판단을 모델에 위임한 구조로 보입니다.
    - 상태를 **영속 계층**(파일·브라우저)과 **휘발 계층**(Python 변수)으로 나눈 것은 복구 비용 최소화 전략입니다. 비싼 상태(로그인된 브라우저)는 프로세스 밖에 두고, 싼 상태(변수)만 희생합니다.
    - "추론당 예산 + 성공 시 리셋"은 **연속 실패만** 치명적으로 보고 산발적 실패는 무한히 흡수하겠다는 정책입니다. 다만 실행 전체의 총 재시도 상한은 이 수준에서 보이지 않습니다.

---

### 해결 방식 B. Cline — "재시도 가능한 오류만 3회 지수 백오프, 구조적 실패는 전용 터미널 메시지로 분기"

- **동작 흐름:**
  `모델 요청 실패 → classifyProviderError로 분류 → isRetryableProviderError=true면 지수 백오프(1s 기반, 15s 상한) 후 최대 3회 재시도`
  `→ 컨텍스트 오버플로우(ContextWindowOverflowError)면 overflowRecovery=true로 prepareTurn 재실행(압축 후 재시도)`
  `→ 압축할 히스토리 없음: CONTEXT_WINDOW_OVERFLOW_NOTHING_TO_COMPACT_MESSAGE`
  `→ 압축 후에도 실패: CONTEXT_WINDOW_OVERFLOW_RECOVERY_FAILED_MESSAGE`
  `→ 콘텐츠 필터 차단: CONTENT_FILTER_EMPTY_TURN_MESSAGE (재시도 안내 없음)`

- **핵심 구현 디테일:**
  - `PROVIDER_ERROR_MAX_RETRIES = 3`, `PROVIDER_ERROR_RETRY_BASE_DELAY_MS = 1_000`, `PROVIDER_ERROR_RETRY_MAX_DELAY_MS = 15_000`. 최악의 경우에도 대기 시간 합이 수십 초 안에 끝나도록 보수적으로 잡혀 있습니다.
  - `isRetryableProviderError`는 **화이트리스트 방식**입니다. rate limit, 5xx, 네트워크만 재시도하고 auth, context-overflow, 기타 클라이언트 오류는 재시도하지 않습니다.
  - 컨텍스트 오버플로우는 "재시도 불가"이지만 "복구 불가"는 아닙니다. 별도 에러 클래스 `ContextWindowOverflowError`로 승격해 압축이라는 **다른 복구 수단**으로 보냅니다. 같은 요청을 다시 보내지 않고 요청 자체를 변형(압축)한 뒤 재시도하는 방식입니다.
  - 빈 응답과 콘텐츠 필터 차단을 다른 터미널 메시지로 구분합니다. 겉보기 증상(빈 턴)은 같지만 사용자가 해야 할 행동이 반대이기 때문입니다.

- **실제 구현 코드:**
  [agent-runtime.ts (L61-L133)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L133)

- **장점:**
  - 오류 유형별로 복구 경로가 다릅니다. 재시도, 압축 후 재시도, 즉시 종료와 사용자 안내 중 하나로 갑니다. 불필요한 재시도 비용이 없습니다.
  - 정상 프로바이더는 "단일 요청 경로"를 그대로 유지합니다. 재시도 로직이 정상 경로에 오버헤드를 주지 않습니다.
  - 사용자에게 정확한 행동 지침을 줍니다. "다시 시도하세요"와 "프롬프트를 바꾸세요"가 구분됩니다.
- **단점:**
  - 재시도 3회는 browser-use PR #6710이 지적한 "429 3회 연속이면 실행 종료" 상황과 거의 같은 수준입니다. 레이트 리밋이 심한 환경에서는 부족할 수 있습니다.
  - 분류 정확도가 프로바이더별 오류 형식에 의존합니다. 신규 프로바이더를 추가할 때마다 분류 로직을 손봐야 합니다.
- **적용하기 좋은 상황:** 여러 LLM 프로바이더를 사용자가 직접 골라 쓰는 IDE형 에이전트. 사람이 옆에 있어 터미널 메시지를 보고 대응할 수 있는 HITL 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - agent-runtime.ts L77-86 주석: *"Retrying only transient errors — and never auth, context-overflow, or other client errors (see isRetryableProviderError) — keeps well-behaved providers on their existing single-request path"*
    - agent-runtime.ts L93-99 주석: *"Terminal message for a turn the provider blocked. Kept separate from the generic empty-response text because the two call for opposite user action: an empty response is worth retrying, a filtered one reproduces every time."*
    - Issue/PR: 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - `PROVIDER_ERROR_RETRY_MAX_DELAY_MS = 15_000` 상한은 IDE 사용자가 체감하는 대기 시간과 rate limit 회복 시간 사이의 타협점으로 보입니다. 사람이 화면 앞에 있는 제품에서는 수 분짜리 백오프가 오히려 "멈춘 것"처럼 보이기 때문입니다.
    - 컨텍스트 오버플로우를 재시도 대상에서 빼고 압축 경로로 보낸 것은, 오버플로우를 **입력이 바뀌지 않는 한 결정적으로 재현되는 구조적 실패**로 인식했다는 뜻입니다.
    - "재시도 가치"를 기준으로 오류를 나누는 3분류(재시도 가치 있음 / 입력 변형 후 재시도 가치 있음 / 재시도 가치 없음)가 사실상의 설계 원칙입니다.

---

### 해결 방식 C. OpenCode — "MCP 전송 계층에서 HTTP 의미론으로 일시성 판정 + 연결 상태 기반 404/410 재해석"

- **동작 흐름:**
  `MCP 도구 호출(McpClient.callTool) → isTransient(error) 판정 → HTTP 408/429/5xx(501 제외) 또는 네트워크 TypeError면 Schedule 기반 재시도`
  `→ 그 외(ToolCallError, NotFoundError 등)는 즉시 실패, LLM에 오류 결과로 반환`
  `→ 연결 이후의 404/410은 "세션을 잊은 서버 재시작"으로 재해석(connected 플래그)`
  `→ McpLifecycle.advance()로 상태 전이를 단일 함수에서 처리, 도구 목록이 바뀌면 ToolsChanged 이벤트 발행`

- **핵심 구현 디테일:**
  - `isTransient()`: 408(Request Timeout), 429, 5xx를 일시적 오류로 봅니다. **단 501(Not Implemented)은 제외**합니다. 상태 코드 범위로 일괄 판정하지 않고 HTTP 의미론을 반영한 것입니다.
  - Node/Bun의 `fetch`는 네트워크 장애를 `TypeError`(system error code 포함)로 던집니다. 이 런타임 특성을 직접 처리합니다.
  - **동일한 상태 코드라도 맥락에 따라 의미가 다릅니다.** 연결 전의 404는 "서버나 엔드포인트가 없음"입니다. 연결 후의 404/410은 "서버가 재시작되며 세션을 잊음"입니다. `connected` 플래그로 이를 구분합니다.
  - 타임아웃 계층:
    - `DEFAULT_STARTUP_TIMEOUT = 30,000 ms`
    - `DEFAULT_CATALOG_TIMEOUT = 30,000 ms`
    - `DEFAULT_EXECUTION_TIMEOUT = 12시간`
    - `ATTACHED_EXECUTION_TIMEOUT = 10분`
    - `STARTUP_GRACE_MS = 2,000 ms`
    - `FALLBACK_LIST_TIMEOUT = '5 seconds'`
    - `ProbeTimeout = 5,000 ms`
  - `STARTUP_GRACE_MS`: 모델 호출 시점에 아직 연결 중인 MCP 서버를 2초간 기다립니다. "도구가 없다"는 거짓 논리 실패를 막기 위한 장치입니다.

- **실제 구현 코드:**
  [client.ts (L79-L111)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/client.ts#L79-L111) · [index.ts (L143-L159)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/index.ts#L143-L159) · [index.ts (L173-L177)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/index.ts#L173-L177)

- **장점:**
  - **도구 호출 단위**에서 일시성을 판정합니다. 모델 요청 계층의 재시도와 독립적으로, 불안정한 원격 도구 서버를 흡수합니다.
  - `connected` 플래그로 404/410을 정확히 재해석합니다. "서버 재시작"이 "리소스 없음"이라는 논리 실패로 모델에게 잘못 전달되는 일을 막습니다.
  - 상태 전이를 `advance()` 한 곳에 모아 재연결, 도구 목록 변경 같은 복구 경로의 경쟁 조건을 줄입니다.
- **단점:**
  - 400, 403 같은 4xx의 처리가 `isTransient()`에서 명시적으로 드러나지 않습니다. 기본값인 "비일시적"에 암묵적으로 의존합니다.
  - `DEFAULT_EXECUTION_TIMEOUT` 12시간은 매우 깁니다. 행된 원격 도구가 오래 자원을 점유할 수 있습니다.
  - `REPLAY_LIMIT_MS`(1시간) 이상 다운된 서버가 재연결하면 이벤트 백로그가 모두 재생되지 않아 유실될 수 있습니다.
- **적용하기 좋은 상황:** 사내 원격 MCP 서버(로그, 메트릭, 티켓 시스템 등)가 배포나 재시작으로 수시로 내려가는 환경. OAuth가 필요한 서드파티 MCP 서버를 연동하는 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - client.ts 주석(L104-L110): *"Overloaded or restarting servers and dropped connections usually recover within a second. Fetch reports network failures as a TypeError carrying a system error code. 501 means the server will never support the request."*
    - index.ts 주석(L130-L132): *"Set once the server connects: a remote server's 404 or 410 after that is a restart that forgot the session, not a server that's gone."*
    - Issue/PR: 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - "보통 1초 안에 복구된다"는 관찰이 짧은 재시도 스케줄의 근거로 보입니다. 모델 레이트 리밋(수십 초~분 단위 회복)과 MCP 서버 재시작(초 단위 회복)은 회복 시간 분포가 다릅니다. 따라서 계층별로 재시도 정책을 분리하는 것이 맞다는 암묵적 판단입니다.
    - `STARTUP_GRACE_MS`(2초)는 "인프라가 아직 준비되지 않은 상태"가 모델에게 "도구가 없다"는 논리적 사실로 새어 나가는 것을 막는 경쟁 조건 완화 장치입니다.
    - `ServerEntry.tagged` 캐시는 도구 목록이 바뀔 때만 재빌드됩니다. 재연결이 잦은 환경에서 도구 스키마 직렬화 비용을 줄이려는 의도로 보입니다.

---

### 해결 방식 D. PydanticAI — "도구 작성자가 예외 타입으로 실패의 성격을 선언: ModelRetry vs ToolFailed"

- **동작 흐름:**
  `도구 / args validator / after_tool_execute 훅에서 예외 발생`
  `→ ModelRetry(message): retry·correction 지시를 덧붙여 모델에 피드백 → 도구별 retry 예산 차감 → 소진 시 ToolRetriesExceeded`
  `→ ToolFailed(message): 실패한 tool result만 전달, 재시도 지시 없음, 예산 미소모 → 반복은 run 수준 UsageLimits로 제한`
  `→ __get_pydantic_core_schema__가 kind 'model-retry' / 'tool-failed'로 (역)직렬화 → durable 실행 경계 통과`

- **핵심 구현 디테일:**
  - 예외 계층이 두 축으로 나뉩니다.
    - **인프라 축:** `ModelRateLimitError`, `ModelTimeoutError`, `ModelServerError` 등 모델 계층 예외
    - **논리 축:** `ModelRetry`, `ToolFailed`, `ToolRetriesExceeded`, `OutputRetriesExceeded`
  - `ModelRetry`는 "고치면 될 수 있는 실패"입니다. 잘못된 날짜 형식이나 존재하지 않는 enum 값 같은 경우에 쓰며, 모델에게 교정 지시와 함께 다시 시도하라고 알립니다.
  - `ToolFailed`는 "다시 불러도 소용없는 실패"입니다. 리소스 없음이나 확정적 업스트림 오류 같은 경우에 씁니다. 사실만 알리고 재시도 지시는 붙이지 않습니다. **예산을 소모하지 않으므로** 모델이 다른 도구나 경로로 우회할 여지가 남습니다.
  - `ModelRetry._pydantic_ai_held_to: tuple[str, Authority] | None`: 재시도 요청이 어느 주체(권한)에 귀속되는지 추적하는 필드입니다.
  - 두 예외 모두 pydantic core schema로 직렬화되므로, Temporal activity 경계를 넘어도 "재시도 요청인지 종결 실패인지"라는 의미가 보존됩니다.
  - 아키텍처 수준의 안전망: `UsageLimits`(기본 `request_limit=50`), 카테고리별 `AgentRetries`, `deadline`/`RunTimedOut`.

- **실제 구현 코드:**
  [exceptions.py (L95-L138)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L95-L138) · [exceptions.py (L141-L188)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L141-L188) · [exceptions.py (L36-L92)](https://github.com/pydantic/pydantic-ai/blob/1aa830f3f517a4f94073db85ecaf8b6ff656dd9e/pydantic_ai_slim/pydantic_ai/exceptions.py#L36-L92)

- **장점:**
  - 실패의 성격을 가장 잘 아는 **도구 작성자**가 명시적으로 선언합니다. 휴리스틱 분류기의 오분류 위험이 없습니다.
  - 종결 실패가 retry 예산을 갉아먹지 않습니다. "파일 A 없음" 한 번 때문에 이후의 정당한 교정 재시도 기회가 줄지 않습니다.
  - 직렬화 가능하므로 durable 실행 엔진에서도 의미가 보존됩니다.
- **단점:**
  - 도구 작성자가 잘못 선택하면 그대로 오동작합니다. 예를 들어 일시적 오류를 `ToolFailed`로 던지면, 모델은 정상 도구를 "망가진 도구"로 인식하고 우회합니다.
  - `ToolFailed` 반복은 retry 예산으로 막히지 않으므로 `UsageLimits`를 반드시 함께 설정해야 합니다.
  - 도구 내부에서 발생한 일시적 인프라 오류(도구가 부르는 외부 API의 429)를 자동으로 백오프 재시도하는 장치는 이 메커니즘 범위 밖입니다. 도구 작성자가 직접 구현해야 합니다.
- **적용하기 좋은 상황:** 외부 API와 리소스를 다루는 도구가 많아, 인자 교정으로 해결되는 실패와 확정적 실패가 섞여 있는 에이전트. 도구 개발팀과 에이전트 플랫폼팀이 분리된 조직에서 계약(contract)으로 실패 의미를 강제하고 싶을 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `ModelRetry` docstring: *"For a terminal failure the model should see but not retry, raise ToolFailed instead."*
    - `ToolFailed` docstring: *"unlike ModelRetry it does not prepend retry/correction instructions and does not consume the tool's retry budget. Bound repeated failures with UsageLimits at the run level instead."*
    - Issue/PR: 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - 인프라 오류(`ModelHTTPError` 계열)는 모델 계층 예외로, 도구의 논리 실패는 `ModelRetry`/`ToolFailed`로 나눴습니다. 05-01의 "일시적 vs 논리" 구분을 **타입 시스템으로** 해결한 접근입니다.
    - 논리 실패를 다시 "교정 가능"과 "종결"로 쪼갠 것이 핵심 기여입니다. 다른 레포들은 논리 실패를 대체로 "모델에게 넘긴다"는 한 덩어리로 다룹니다.
    - `__eq__`/`__hash__`를 message 기반으로 정의한 것은 replay나 테스트에서 예외 동일성을 비교하기 위한 것으로 보입니다. durable 엔진이 재실행할 때 같은 실패를 같은 실패로 인식해야 결정성이 유지되기 때문입니다.

---

## 3. Issue · PR 의사결정 과정 추적

입력 데이터에서 실제 PR 논의가 확인되는 것은 **browser-use PR #6710**뿐입니다. 이 PR은 "일시적 오류 재시도를 어디서, 몇 번, 어떤 단위로 해야 하는가"를 실증적으로 보여주는 좋은 사례입니다.

```mermaid
flowchart LR
  A["문제 제기: 429 3회 연속 시 SDK 기본 재시도 소진으로 실행 종료"] --> B["기존 한계: 0.13.14는 10회 연속 429도 복구했으나 1.0에서 회귀"]
  B --> C["대안: SDK 재시도에 위임 vs 루프 레벨 추론 단위 재시도"]
  C --> D["채택 PR #6710: SDK 초기 시도 포함 추론당 11회 예산, 이후 SDK 재시도 off"]
  D --> E["남은 한계: 대기 60초 초과 또는 delivery 마감 1초 미만이면 중단, 자체 재시도 전송 계층은 예산 밖"]
```

### PR #6710 — [fix(agent): recover from transient HTTP 429s after SDK retries](https://github.com/browser-use/browser-use/pull/6710)

- **문제 제기:** 429가 3회 연속 발생하면 SDK 기본 재시도가 소진되어 실행 전체가 종료되었습니다. 이전 버전(0.13.14)은 최대 10회 연속 429에서도 복구했으므로 **리그레션**입니다.
- **결정 내용:**
  1. 예산 단위를 "실행"이 아닌 **"추론 1회"**로 잡았습니다. SDK 초기 시도를 포함해 11회입니다.
  2. 첫 시도 이후에는 **SDK 재시도를 끕니다.** SDK 재시도와 루프 재시도가 곱해지면(3 × 11 = 33회 등) 예산이 의미를 잃으므로, 재시도 주체를 하나로 통일한 것입니다.
  3. 실패한 추론만 재요청합니다. 세션과 도구 히스토리는 그대로 둡니다.
  4. 명시적 재시도 opt-out, quota 오류, 프로바이더가 요청한 지연을 존중합니다.
  5. 성공한 추론은 다음 턴에 새 예산을 줍니다.
- **남은 한계:** 프로바이더가 요청한 대기가 60초를 넘거나, delivery 마감 전 남은 시간이 1초 미만이면 재시도를 중단합니다. 자체 재시도 루프를 가진 전송 계층은 예산 밖에 둡니다. 따라서 해당 계층의 재시도 횟수는 이 예산으로 통제되지 않습니다.

**설계 의도 분리:**
- 📌 **개발자 직접 근거:**
  - PR 본문: *"Keep the browser session and tool history intact. A successful inference gives the next turn a fresh budget."*
  - loop.py L106 주석: *"0.13.14: one initial request plus ten retries, including the SDK"*
- 🧠 **AI 코드 추론:**
  - quota 오류를 존중한다는 것은 같은 429 계열이라도 "분당 한도 초과"(일시적)와 "월간 할당량 소진"(영구적)을 구분한다는 뜻입니다. 상태 코드만으로는 05-01의 분류가 끝나지 않는다는 실전 교훈입니다.
  - "60초 초과 대기 시 중단"과 "delivery 마감 1초 미만 시 중단"은 재시도를 **시간 예산** 안에 묶는 장치입니다. 예산 90% 시점의 delivery-only 턴과 결합해, 재시도 때문에 최종 결과 전달 기회를 잃지 않으려는 의도로 보입니다.
  - SDK 재시도를 끄는 결정은 다층 재시도의 곱셈 폭증(retry amplification)을 막는 고전적인 분산 시스템 원칙을 에이전트 루프에 적용한 것입니다.

### PR 데이터가 없는 레포 (Cline, OpenCode, PydanticAI)

세 레포는 수집된 Issue/PR 데이터가 없습니다. 코드 주석으로 확인되는 설계 결정만 정리합니다.

| 레포 | 코드에서 확인된 결정 | 추가 조사 키워드 |
|---|---|---|
| Cline | auth·context-overflow·client error는 재시도하지 않음. 콘텐츠 필터와 빈 응답을 분리 | `isRetryableProviderError`, `OpenRouter "Provider returned error"`, `ContextWindowOverflowError`, `content filter retry` |
| OpenCode | 501 제외. 연결 후 404/410은 재시작으로 해석 | `isTransient MCP`, `McpLifecycle advance`, `session not found 404 MCP reconnect`, `STARTUP_GRACE` |
| PydanticAI | `ToolFailed`를 도입해 retry 예산과 분리 | `ToolFailed`, `ModelRetry budget`, `ToolRetriesExceeded`, `UsageLimits tool failure loop`, `Temporal exception serialization` |

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | browser-use | Cline | OpenCode | PydanticAI |
|---|---|---|---|---|
| **작동 계층** | 모델 요청 + REPL 워커 | 모델 요청 + 컨텍스트 정책 | MCP 도구 전송 | 도구 의미(예외 계약) |
| **핵심 메커니즘** | `TRANSIENT` 타입 튜플 + `TRANSIENT_FAILED_CODES`, 추론당 11회 예산, kill-and-restart | `isRetryableProviderError` 화이트리스트, 지수 백오프 3회, 오버플로우·필터 전용 경로 | `isTransient()` HTTP 의미론 판정, `connected` 플래그, `McpLifecycle` 상태 머신 | `ModelRetry`(교정, 예산 소모) vs `ToolFailed`(종결, 예산 미소모) |
| **판단 기준 / 트리거** | 예외 타입 + HTTP 200 본문의 failed 코드 | 프로바이더 오류 분류 결과 | HTTP 408/429/5xx(501 제외), `TypeError`, 연결 상태 | 도구 작성자가 던진 예외 타입 |
| **처리 시점** | 추론 요청 실패 직후(턴 내부) / 셀 타임아웃 시 | 추론 요청 실패 직후, 오버플로우는 `prepareTurn` 재실행 | 각 MCP `callTool` 실패 직후 | 도구 실행 결과 반환 시점 |
| **재시도 상한** | `RATE_LIMIT_ATTEMPTS = 11` (추론당, 성공 시 리셋) | `PROVIDER_ERROR_MAX_RETRIES = 3`, 지연 1s~15s | Schedule 기반 (입력에 상한 명시 없음) | 도구별 retry 예산, `UsageLimits`(`request_limit=50`) |
| **상태 보존 / 원본 재참조** | 세션·도구 히스토리 보존. 재시작 시 파일·브라우저 보존, Python 변수만 소실 | 오버플로우 시 압축 후 재시도. `messages.json` 원본은 별도 보존 | 재연결 시 세션 재수립, 도구 목록 변경은 `ToolsChanged`로 전파 | 히스토리 유지, durable 엔진에서 예외 직렬화 보존 |
| **추가 LLM 호출 비용** | 일시적 오류는 동일 추론 재요청(최대 11회). 셀 재시작은 상태 재구성 스텝 추가 | 최대 3회 재요청 + 압축 시 요약 호출 | MCP 재시도 자체는 LLM 호출 없음. 논리 실패는 모델 다음 턴에서 처리 | `ModelRetry`마다 모델 재호출. `ToolFailed`는 모델이 우회 경로를 찾는 턴 |
| **예상 위험 / 실패 모드** | 신규 일시적 코드 미등록 시 조기 종료, 재시도 누적 과금 | 3회로 부족한 레이트 리밋 폭주, OpenRouter generic 오류 오분류 | 400/403 처리 암묵적, 12시간 실행 타임아웃, 1시간 이상 다운 시 이벤트 유실 | 도구 작성자 오판, `ToolFailed` 반복 루프(UsageLimits 미설정 시) |

### 아키텍처 선택 가이드 (If-Then)

1. **If** 모델 게이트웨이의 레이트 리밋이 잦고, 작업이 수십 분 이상 걸리며, 중간 상태(브라우저 로그인, 장기 세션)를 잃으면 안 된다
   → **browser-use 방식.** 추론 단위의 넉넉한 예산을 두고 SDK 재시도를 끄며, 비싼 상태를 프로세스 밖에 둡니다.
2. **If** 사람이 화면 앞에서 기다리는 IDE/채팅형 제품이고, 여러 프로바이더를 사용자가 선택한다
   → **Cline 방식.** 짧은 백오프 상한(15초)과 적은 재시도로 응답성을 지키고, 구조적 실패는 명확한 터미널 메시지로 사용자에게 넘깁니다.
3. **If** 도구가 원격 MCP 서버이고, 서버가 배포나 재시작으로 수시로 흔들린다
   → **OpenCode 방식.** 도구 호출 계층에 독립적인 일시성 판정을 두고, 연결 상태에 따라 상태 코드의 의미를 재해석합니다.
4. **If** 도구 수가 많고, 같은 "실패"라도 인자만 고치면 되는 경우와 절대 안 되는 경우가 섞여 있다
   → **PydanticAI 방식.** 도구 계약에 `ModelRetry`/`ToolFailed`를 강제하고, `UsageLimits`로 상한을 겁니다.
5. **If** 프로덕션 에이전트를 새로 설계한다
   → **하이브리드가 기본값입니다.** 세 계층을 분리합니다.
   - (L1) 모델 요청 계층: browser-use식 추론 단위 예산 + Cline식 오버플로우·필터 분기
   - (L2) 도구 전송 계층: OpenCode식 HTTP 의미론 판정 + 짧은 재시도
   - (L3) 도구 의미 계층: PydanticAI식 교정/종결 구분

   **각 계층의 재시도는 독립 예산으로 두되, 상위 계층은 하위 계층의 재시도를 끄거나 합산해 곱셈 폭증을 막아야 합니다.**

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 시나리오: RCA(장애 원인 분석) 에이전트

- 사내 LLM 게이트웨이를 경유해 모델을 호출합니다. 피크 시간대에 429가 빈발합니다.
- 도구는 원격 MCP 서버 3개입니다: `logs-mcp`(로그 검색), `metrics-mcp`(Prometheus 질의), `deploy-mcp`(배포 이력).
- 논리 실패의 대표 사례: 존재하지 않는 서비스명, 잘못된 PromQL 문법, 보존 기간 밖의 시간 범위, 권한 없는 네임스페이스(403).
- 한 건의 RCA는 평균 20~40 스텝이며, 결과물은 RCA 리포트입니다. 리포트에는 원인 가설, 근거 쿼리, 타임라인이 담기며 장애 티켓에 자동 첨부됩니다.
- 부수효과 도구도 하나 있습니다. `deploy-mcp`의 `rollback` 호출입니다. 사람 승인 후에만 실행되지만, 재시도 설계를 잘못하면 **중복 롤백**이 생길 수 있는 비멱등 도구입니다.
- 운영상의 핵심 요구는 세 가지입니다. 장애 상황 자체가 인프라 불안정 구간이므로 **게이트웨이 429와 MCP 서버 재시작이 동시에 몰립니다.** 그 와중에도 RCA는 끝까지 완주해야 합니다. 논리 실패(잘못된 PromQL)는 모델이 빠르게 교정해야 합니다.

### 실험군 설계

| 실험군 | 구성 | 의도 |
|---|---|---|
| **A. Baseline** | SDK 기본 재시도(2~3회)만 사용. MCP 도구의 모든 실패(429, 5xx, 404, 문법 오류)를 오류 문자열로 모델에 그대로 전달. 턴 단위 재시도 | 현재 많은 팀이 쓰는 "아무 설계 없음" 상태의 기준선 |
| **B. L1 강화 (browser-use식)** | 모델 요청 계층에 추론당 11회 독립 예산. 첫 시도 후 SDK 재시도 off. `Retry-After` 존중. HTTP 200 본문 실패 코드도 일시적 오류로 판정. 도구 계층은 A와 동일 | 레이트 리밋 폭주에서 생기는 조기 종료가 얼마나 줄어드는지 단독 효과 측정 |
| **C. L2+L3 강화 (OpenCode + PydanticAI식)** | MCP 클라이언트에 `isTransient()`식 판정(408/429/5xx, 501 제외, 네트워크 오류). `connected` 이후 404/410은 재연결 후 재시도. 도구 래퍼가 논리 실패를 `ModelRetry`(PromQL 문법, 서비스명 오타)와 `ToolFailed`(403, 보존 기간 밖)로 구분. 모델 계층은 A와 동일 | 도구 계층의 오분류가 모델의 "엉뚱한 우회"를 얼마나 유발하는지 측정 |
| **D. 하이브리드** | B + C + Cline식 오버플로우 압축 경로. **전 계층 공유 시간 예산**(예: RCA 1건당 재시도 대기 합 ≤ 5분). 비멱등 도구(`rollback`)는 L2 재시도 대상에서 제외하고 idempotency key 필수 | 계층 분리와 곱셈 폭증 방지를 함께 적용한 목표 아키텍처 |

```mermaid
flowchart LR
  F["Fault Injector: 게이트웨이 429 주입률 0/10/30% + MCP 서버 무작위 재시작 + 논리 실패 시나리오 세트"] --> G{"실험군 A / B / C / D"}
  G --> L1["L1 모델 요청 재시도"]
  G --> L2["L2 MCP 전송 재시도"]
  G --> L3["L3 도구 의미 분류"]
  L1 --> M["측정: 완주율, 증폭 계수, 반복 실패율, 비용, 중복 부수효과"]
  L2 --> M
  L3 --> M
```

**장애 주입 방법:**
- 게이트웨이 앞단 프록시에서 429를 확률적으로 주입합니다(0%, 10%, 30%, 그리고 "30초간 100%" 버스트). 일부에는 `Retry-After`를 넣고, 일부는 quota 소진 형태의 429로 보냅니다.
- MCP 서버 컨테이너를 무작위로 재시작합니다. 세션을 잊은 상태에서 404가 나오는 상황을 재현하기 위해서입니다.
- 논리 실패 시나리오 30건을 고정합니다. 오타 난 서비스명, 문법 오류 PromQL, 보존 기간 밖의 조회, 403 네임스페이스 등입니다.

### 측정 지표

| 지표 | 정의 | 무엇을 드러내는가 |
|---|---|---|
| **RCA 완주율** | 최종 리포트까지 전달된 비율 | 일시적 오류가 실행을 죽이는지 |
| **인프라 기인 조기 종료율** | 종료 원인이 429/5xx/연결 오류인 실행 비율 | L1/L2 재시도의 충분성 |
| **재시도 증폭 계수** | 실제 HTTP 요청 수 ÷ 논리적 요청 수 | 다층 재시도의 곱셈 폭증 여부 |
| **동일 논리 실패 반복률** | 같은 도구를 같은 인자로 호출해 같은 실패가 2회 이상 나온 비율 | 논리 실패를 일시적 오류처럼 다루는지 |
| **오분류 우회율** | 일시적 오류를 겪은 정상 도구를 모델이 이후 회피한 비율 | 인프라 오류가 논리 실패로 새어 나가는지 |
| **중복 부수효과 수** | `rollback` 등 비멱등 도구가 의도보다 많이 실행된 횟수 | 재시도 단위 설계의 안전성 (목표: 0) |
| **비용 / p95 지연** | RCA 1건당 토큰, 과금액, 완료 시간 | 복원력과 비용·응답성의 트레이드오프 |
| **RCA 정확도** | 사전 라벨링된 근본 원인과의 일치율 | 복구 전략이 최종 품질에 미치는 영향 |

### 검증 가설

- **H1:** 429 주입률 30% 조건에서 B와 D는 A보다 인프라 기인 조기 종료율을 크게 낮춘다. 목표는 A 대비 80% 이상 감소다.
- **H2:** C와 D는 동일 논리 실패 반복률과 오분류 우회율을 A·B보다 유의하게 낮춘다. 근거는 `ToolFailed`가 403과 보존 기간 밖 조회에 대한 무의미한 재시도를 끊고, `connected` 기반 재해석이 "서버 재시작 404"를 "서비스 없음"으로 오인하는 일을 막는다는 것이다.
- **H3:** 각 계층의 재시도를 독립적으로 켜면 증폭 계수가 크게 튈 수 있다. 예를 들어 B와 C를 단순 결합하고 SDK 재시도를 그대로 두면 증폭 계수가 커진다. 반면 D의 "하위 계층 재시도 off + 공유 시간 예산"은 증폭 계수를 B 단독 수준으로 유지한다.
- **H4:** D에서 중복 부수효과 수는 0이다. 반대로 A의 턴 단위 재시도는 버스트 주입 조건에서 `rollback` 중복을 1회 이상 일으킨다.
- **반증 조건:** B의 비용 증가분이 완주율 개선으로 얻는 가치보다 크다면, 즉 실패한 RCA를 사람이 다시 돌리는 비용보다 크다면 L1 예산을 줄여야 합니다. 예산 크기는 11이라는 숫자를 그대로 복사하지 말고 실측으로 다시 잡아야 합니다.

- 🧠 **AI 코드 추론:** browser-use의 11회는 "0.13.14의 실측 복원력 보존"이라는 맥락에서 나온 값입니다(📌 loop.py L106 주석). 따라서 다른 게이트웨이의 429 회복 시간 분포에 그대로 맞을 것이라는 보장이 없습니다. 이 실험의 진짜 산출물은 "우리 게이트웨이의 회복 시간 분포에 맞는 예산 크기"입니다.

---

## 6. 적용 조건 및 남은 한계

### 엣지 케이스

1. **같은 429, 다른 의미:** 분당 레이트 리밋(일시적)과 월간 quota 소진(영구적)은 모두 429로 옵니다. 상태 코드만 보는 분류기는 quota 소진을 11회 백오프 재시도로 처리해 시간만 낭비합니다. PR #6710이 quota 오류를 별도로 존중하는 것도 이 때문입니다(📌 PR 본문의 "quota 오류 존중"). 응답 본문의 error code나 type까지 파싱해야 합니다.
2. **비멱등 도구의 전송 계층 재시도:** OpenCode식 MCP 재시도는 요청이 서버에 도달했지만 응답만 유실된 경우(연결 끊김, 504)에도 재시도합니다. 읽기 도구는 문제가 없습니다. 하지만 `rollback`, 결제, 메시지 발송 같은 도구는 중복 실행됩니다. 🧠 AI 코드 추론: 입력된 `isTransient()` 코드에는 도구의 멱등성 여부를 보는 분기가 드러나지 않습니다. 따라서 멱등성 보장(idempotency key, 서버 측 중복 제거)은 도구 설계자의 책임으로 남습니다.
3. **스트리밍 중간 실패:** 스트림이 절반쯤 도착한 뒤 끊기면 "재시도"는 이미 과금된 토큰을 한 번 더 내는 일입니다. browser-use는 `STREAM_TIMEOUT_S = 930`으로 일괄 컷에 따른 과금 손실을 줄였습니다(📌 loop.py L119-122 주석). 하지만 부분 응답을 이어받는(resume) 기능은 어느 레포에서도 확인되지 않습니다.
4. **도구 내부의 인프라 오류:** PydanticAI 도구 안에서 외부 API가 429를 내면, 도구 작성자가 직접 백오프하지 않는 한 `ModelRetry`나 `ToolFailed` 중 하나로 모델에 새어 나갑니다(📌 `ToolFailed` docstring은 반복 실패를 `UsageLimits`로 막으라고만 안내합니다). L3 계층만으로는 05-01 문제가 닫히지 않습니다.
5. **분류 화이트리스트의 노후화:** `TRANSIENT_FAILED_CODES`, `isRetryableProviderError`, `isTransient()`는 모두 알려진 코드 목록에 의존합니다. 프로바이더가 새 오류 코드를 도입하면 기본값(비일시적)으로 떨어집니다. 이 경우 일시적 장애가 조기 종료로 이어집니다. 기본값을 "재시도 안 함"으로 두는 것 자체는 안전한 선택입니다. 하지만 미분류 코드를 관측하는 장치가 없으면 이런 회귀를 알아채지 못합니다.

### 프로덕션 체크리스트

- [ ] **재시도 주체가 계층마다 하나인가?** SDK 재시도와 루프 재시도가 동시에 켜져 있지 않은지, 증폭 계수(실제 요청 ÷ 논리 요청)를 대시보드로 확인합니다.
- [ ] **전역 시간 예산이 있는가?** 추론당 횟수 예산과 별도로, 실행 전체의 재시도 대기 합과 최종 결과 전달 마감(deadline)을 강제합니다. browser-use의 "60초 초과 대기 시 중단, delivery 마감 1초 미만 시 중단"이 참고 모델입니다.
- [ ] **비멱등 도구가 재시도 대상에서 빠져 있거나 idempotency key로 보호되는가?** 도구 메타데이터에 `idempotent: bool`을 두고 L2 재시도기가 이를 읽게 합니다.
- [ ] **논리 실패가 "교정 가능 / 종결"로 구분되고, 종결 실패의 반복이 run 수준 상한(`UsageLimits` 등)으로 막혀 있는가?**
- [ ] **미분류 오류가 관측되는가?** 분류기가 "모름"으로 떨어뜨린 오류 코드를 별도 메트릭으로 수집합니다. 이 메트릭이 새 프로바이더 코드나 화이트리스트 노후화를 잡아냅니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "일시적 오류는 그냥 재시도하면 되잖아요. 재시도 횟수를 넉넉히 30회쯤 주면 안 되나요?"

**모범 사고 흐름:**
1. **횟수보다 단위와 곱셈이 먼저입니다.** SDK가 3회, 루프가 11회, MCP 계층이 3회를 각자 재시도하면 최악의 경우 요청 수가 곱으로 늘어납니다. 장애 중인 업스트림에 부하를 더 얹는 retry storm이 됩니다. browser-use가 첫 시도 이후 SDK 재시도를 끈 이유가 이것입니다(📌 PR #6710).
2. **횟수만으로는 부족하고 시간 예산이 필요합니다.** 30회 × 지수 백오프는 수십 분이 될 수 있습니다. 사용자가 기다리는 제품(Cline의 15초 상한)과 배치 작업(browser-use의 추론당 11회)은 허용 대기가 다릅니다.
3. **"성공 시 리셋"의 함정도 있습니다.** 추론당 예산은 산발적 실패를 무한히 흡수합니다. 그래서 실행 전체의 비용·시간 상한을 별도로 둬야 합니다.
4. **결론:** "몇 회"가 아니라 "어느 계층이, 어떤 단위로, 어떤 시간 예산 안에서"를 답해야 합니다. 숫자는 게이트웨이의 회복 시간 분포를 실측해서 정합니다.

### Q2. "논리 실패를 모델에게 피드백하는 건 알겠는데, 그러면 모델이 같은 실패를 무한 반복하는 건 어떻게 막죠?"

**모범 사고 흐름:**
1. 논리 실패를 둘로 쪼갭니다. **교정 가능**(인자 오류)과 **종결**(리소스 없음, 권한 없음)입니다. PydanticAI는 이를 `ModelRetry`와 `ToolFailed`로 타입화했습니다.
2. 교정 가능 실패에는 도구별 retry 예산을 두고, 소진되면 `ToolRetriesExceeded`로 끊습니다. 종결 실패는 예산을 쓰지 않는 대신 "다시 시도하라"는 지시를 붙이지 않습니다. 모델이 다른 경로를 찾도록 유도하는 것입니다.
3. **트레이드오프:** 종결 실패가 예산을 쓰지 않으므로 모델이 고집스럽게 같은 호출을 반복할 수 있습니다. 그래서 run 수준의 `UsageLimits`가 필수입니다(📌 `ToolFailed` docstring). 여기에 "같은 도구 + 같은 인자 + 같은 실패" 해시를 감지해 경고를 주입하는 반복 감지기를 덧붙일 수 있습니다.
4. 마지막으로, 분류 책임이 도구 작성자에게 있다는 비용이 있습니다. 도구 계약 리뷰와 테스트(실패 유형별 예외 타입 단언)로 이를 관리해야 합니다.

### Q3. "OpenCode는 같은 404를 연결 전후로 다르게 해석합니다. 이런 맥락 의존 분류는 위험하지 않나요?"

**모범 사고 흐름:**
1. **오히려 상태 코드만 보는 분류가 더 위험합니다.** 서버 재시작으로 세션을 잊은 404를 "리소스 없음"으로 모델에 넘기면, 모델은 정상 도구를 포기하고 엉뚱한 대안을 찾습니다. 인프라 오류가 논리 실패로 새는 대표적인 경로입니다(📌 index.ts L130-L132 주석).
2. **위험은 오판 시의 비용에 있습니다.** 서버가 실제로 엔드포인트를 제거했는데 "재시작"으로 해석하면 재연결과 재시도를 헛되이 반복합니다. 따라서 재해석 경로에도 짧은 재시도 상한과 "재연결 후에도 404면 확정 실패" 규칙이 붙어야 합니다.
3. **일반화:** 오류 분류기의 입력은 `(상태 코드, 응답 본문, 연결/세션 상태, 직전 이력)`이어야 합니다. browser-use가 HTTP 200 본문의 failed 코드를 일시적 오류로 보는 것도 같은 원리입니다.

### Q4. "행된 도구 실행을 처리할 때 프로세스를 죽이고 재시작하는 것과, 타임아웃 결과만 모델에게 돌려주고 계속 두는 것 중 무엇을 고르겠습니까?"

**모범 사고 흐름:**
1. **계속 두는 쪽의 위험:** 행된 셀이 자원(CPU, 메모리, 브라우저 CDP 연결)을 쥐고 있으면, 이후 셀들이 같은 워커에서 연쇄적으로 막힙니다. 자식 프로세스가 좀비로 남을 수도 있습니다.
2. **죽이는 쪽의 비용:** 메모리 상태(Python 변수)를 잃습니다. 모델이 상태를 다시 구성하는 데 스텝과 토큰이 듭니다.
3. **browser-use의 해법은 상태 계층화입니다.** 비싼 상태(브라우저, 파일)는 프로세스 밖에 두어 살리고, 싼 상태(변수)만 희생합니다. 프로세스 그룹이나 job object 단위로 통째로 정리하고, `RESTARTED` 메시지로 "무엇을 잃었는지"를 모델에게 정확히 알립니다(📌 session.py L1 docstring: *"files and the browser survive"*). 부분 출력을 회수해 모델이 실패 지점을 파악할 수 있게 하는 것도 핵심입니다.
4. **선택 기준:** 도구가 상태를 외부화할 수 있다면 kill-and-restart가 기본값입니다. 외부화할 수 없는 고비용 인메모리 상태(대형 모델 로딩, 긴 계산 중간값)가 있다면 체크포인트를 먼저 도입한 뒤 재시작합니다. 🧠 AI 코드 추론: "죽일지 말지"보다 "재시작해도 잃는 게 적도록 상태를 어디에 둘지"가 더 앞선 설계 결정입니다.
