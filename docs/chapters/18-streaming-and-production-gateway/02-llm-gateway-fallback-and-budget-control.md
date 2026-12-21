---
chapter: "18"
chapter_title: "Streaming UX & Production Gateway"
problem_id: "18-02"
title: "멀티 모델 게이트웨이의 장애 폴백, 쿨다운, 테넌트별 Rate Limit·예산 통제"
repos: [vercel-ai, litellm, mastra, dify]
tags: [retry-after, exponential-backoff, model-fallback, multi-tenant-rate-limit, budget-control, durable-execution]
---

# Chapter 18. Streaming UX & Production Gateway — 문제 02. 멀티 모델 게이트웨이의 장애 폴백, 쿨다운, 테넌트별 Rate Limit·예산 통제

> **핵심 질문:** 실시간 멀티스텝 스트리밍과 대규모 멀티 모델 트래픽을 어떻게 안정적으로 서빙하는가?

## 1. 발생 상황 (Problem Statement)

멀티 모델 게이트웨이의 장애는 "모델 하나가 죽는" 단순한 형태로 오지 않습니다. 실제로는 아래 세 축이 서로 얽혀서 나타납니다.

**① 프로바이더 일시 장애 (429 / 529 / 5xx / overloaded)**
- 피크 시간에 특정 프로바이더가 `429 Too Many Requests`와 `retry-after` 헤더를 내려주거나, Anthropic 계열처럼 `overloaded` 메시지를 담은 오류를 **스트림 도중에** 보냅니다.
- 오류 포맷은 프로바이더마다 다릅니다. `response.error`, `outer.error`처럼 중첩된 JSON도 있고, 상태코드가 메시지 문자열 안에만 들어 있는 경우도 있습니다. 재시도 가능 여부를 일관되게 판정하지 못하면 결과는 둘 중 하나입니다.
  - **영구 오류(400, 401)를 재시도**합니다. 비용만 들고 지연만 늘어납니다.
  - **일시 오류(503)를 즉시 실패 처리**합니다. 가용성이 떨어집니다.
- `retry-after`를 무시하고 고정 간격으로 재시도하면, 수백 개 워커가 같은 순간에 다시 몰려 **재시도 폭주(thundering herd)**가 생깁니다. 이미 rate limit에 걸린 프로바이더를 더 오래 차단 상태에 묶어 두는 셈입니다.

**② 멀티스텝 에이전트 루프에서의 폴백·타임아웃 문제**
- 에이전트 한 번의 실행은 LLM 호출 10~20스텝으로 이뤄집니다. 7번째 스텝에서 1순위 모델이 타임아웃되었을 때 해야 할 판단이 세 가지입니다.
  - 같은 모델로 재시도할지, 다음 모델로 폴백할지
  - 전체 실행 시간 예산을 이미 넘었다면 런 자체를 실패시킬지
  - 이 판단을 내리던 프로세스가 배포나 크래시로 죽었을 때, 재시작한 워커가 **같은 폴백 정책**으로 이어갈 수 있는지
- 스트림으로 부분 출력이 이미 클라이언트에 나간 뒤 재시도하면 **중복 토큰**이 화면에 렌더링됩니다.

**③ 테넌트별 Rate Limit · 예산 초과**
- 공유 프로바이더 계정의 TPM/RPM을 여러 팀과 가상 키가 나눠 씁니다. 한 팀이 배치 작업으로 TPM을 독점하면 다른 팀 실시간 요청이 429를 받습니다(noisy neighbor).
- 반대로 팀마다 고정 쿼터를 딱 잘라 나누면, 새벽에 남는 용량을 아무도 쓰지 못합니다.
- 특정 멤버가 고가 모델 예산을 소진했을 때 요청을 하드 거부하면 업무가 멈춥니다. 저렴한 모델로 돌리면 다른 문제가 생깁니다. 폴백 대상 모델에도 예산·접근 권한 검사를 다시 해야 하기 때문입니다.

**방치했을 때의 장애 시나리오**

| 증상 | 원인 |
|---|---|
| 비용 폭증 | 영구 오류 재시도, 예산 미통제, 폴백 모델의 예산 미검사 |
| p95 지연 급증 | 백오프 누적, 60초 넘는 retry-after에 묶여 대기 |
| 가용성 저하 | 폴백 체인 부재, 프로세스 크래시로 진행 중이던 에이전트 런 유실 |
| 보안 사고 | 재시도·폴백 이력을 기록하다 가상 키(Bearer 토큰)가 로그에 영속화 |

> ⚠️ **데이터 범위 고지:** 이번 Pass 1 입력에는 "디플로이먼트 단위 쿨다운(일정 횟수 실패한 deployment를 N초간 라우팅에서 제외)"을 직접 구현한 코드 레퍼런스가 수집되지 않았습니다. 쿨다운과 가장 가까운 근거는 Vercel AI SDK의 `retry-after` 존중 로직, 그리고 Mastra의 `modelList.enabled` / `maxRetries` 기반 폴백입니다. 디플로이먼트 쿨다운은 6장에서 "추가 조사 대상"으로 다룹니다.

## 2. 오픈소스별 해결 방식 해부

네 레포는 같은 문제의 **서로 다른 계층**을 맡고 있습니다.

| 계층 | 레포 |
|---|---|
| SDK 호출 계층 (재시도) | Vercel AI SDK |
| 게이트웨이 정책 계층 (테넌트 한도·예산) | LiteLLM |
| 에이전트 런타임 계층 (폴백 정책의 영속화) | Mastra |
| 관측·UI 계층 (재시도 시도의 표현과 비밀값 보호) | Dify |

### 해결 방식 A. Vercel AI SDK — 오류를 "재시도 가능성"으로 정규화하고 `retry-after`를 존중하는 지수 백오프

- **동작 흐름:**
  `모델 호출 실패 / 스트림 내 오류 수신` → `normalizeStreamProviderError`로 중첩 페이로드에서 message·type·code·statusCode 추출 → `명시 플래그 → 메시지 패턴 → 상태코드` 순으로 재시도 가능성 판정 → `isRetryableError`로 최종 판정 → `getRetryDelayInMs`로 `retry-after-ms` → `retry-after` → 지수 백오프 순 지연 계산 → `retryWithExponentialBackoff`가 `maxRetries`까지 반복 → 모두 실패하면 `RetryError`로 감싸 throw

- **핵심 구현 디테일:**
  - **재시도 판정 (`isRetryableError`)**
    - `APICallError` 또는 `GatewayError`의 `isRetryable === true` 플래그만 봅니다.
    - 사용자 도메인 오류는 `additionalRetryableError` 훅으로 판정 대상을 넓힐 수 있습니다.
  - **스트림 오류 정규화 (`normalizeStreamProviderError`)**
    - 판정 순서는 다음과 같습니다.
      1. `explicitRetryability`
      2. `inferExactMessageMetadata`: 메시지가 `overloaded`면 503, `internal server error`면 500으로 매핑
      3. `isRetryableStatusCode`: **408, 409, 429, ≥500**이면 재시도 대상
    - 잘 형성된 프로바이더 오류만 변환합니다. 이미 `Error`인 값이나 형식이 깨진 값은 그대로 둡니다.
  - **지연 계산 (`getRetryDelayInMs`)**
    - `GatewayError`이면 `cause`의 응답 헤더까지 내려가서 조회합니다.
    - `retry-after-ms`를 먼저 보고, 없으면 `retry-after`를 초 단위 숫자 또는 HTTP 날짜로 파싱합니다.
    - 채택 조건은 `값 ≥ 0 && (값 < 60_000ms || 값 < 지수 백오프 지연)`입니다. 조건에 맞지 않으면 지수 백오프로 대체합니다.
  - **기본값**
    - `DEFAULT_INITIAL_RETRY_DELAY_IN_MS = 2000`, `DEFAULT_RETRY_BACKOFF_FACTOR = 2`, `maxRetries = 2`
    - 따라서 헤더가 없을 때 최악의 추가 대기는 약 2s + 4s = 6s입니다.
  - **스트림 재시도**
    - `streamText`는 `streamRetries` 옵션과 `onError` 콜백의 `{ retry: true }` 반환으로 재시도 여부를 사용자에게 넘깁니다.

- **실제 구현 코드:**
  - [retry-with-exponential-backoff.ts (L10-L66)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/util/retry-with-exponential-backoff.ts#L10-L66): `getRetryDelayInMs`, 헤더 파싱과 0~60s 합리성 검사
  - [retry-with-exponential-backoff.ts (L68-L115)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/util/retry-with-exponential-backoff.ts#L68-L115): `isRetryableError` / `retryWithExponentialBackoffRespectingRetryHeaders`
  - [normalize-stream-provider-error.ts (L9-L94)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/prompt/normalize-stream-provider-error.ts#L9-L94): 중첩 오류 페이로드 정규화
  - [stream-text.test-d.ts (L113-L176)](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/stream-text.test-d.ts#L113-L176): `streamRetries` + `onError → { retry: true }` 타입 계약

- **장점**
  - 프로바이더마다 다른 오류 포맷을 단일 `StreamProviderError`로 흡수해 재시도 정책을 한 곳에서 관리합니다.
  - 429 상황에서 서버가 알려준 대기 시간을 따르므로 재시도 폭주를 줄입니다.
  - AI Gateway를 경유할 때도 `cause` 헤더를 추적해 원 프로바이더의 지연 신호를 잃지 않습니다.
- **단점**
  - `overloaded` 같은 **정확 문자열 일치**에 의존하므로 프로바이더가 문구를 바꾸면 판정이 깨집니다.
  - 60초를 넘는 `retry-after`(장시간 쿨다운 신호)는 무시되고 백오프로 대체됩니다. 프로바이더가 "5분 뒤에 와라"라고 해도 수 초 뒤에 다시 두드릴 수 있습니다.
  - **다른 모델로 폴백하는 기능은 이 계층에 없습니다.** 같은 모델 재시도에 한정됩니다.
  - 409를 재시도 대상으로 분류하므로, 멱등하지 않은 요청에서는 중복 처리 위험이 있습니다.
- **적용하기 좋은 상황:** 앱 서버가 여러 프로바이더나 AI Gateway를 직접 호출하면서, 429·5xx 같은 **수 초 단위 일시 장애**를 별도 인프라 없이 흡수하고 싶을 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `retry-with-exponential-backoff.ts` L35 주석: *"retry-ms is more precise than retry-after and used by e.g. OpenAI"*. `retry-after-ms` 우선순위의 근거입니다.
    - L68-72 docstring: 모델 호출 **시작** 실패와 "**아직 출력을 내지 않은** 응답 스트림의 재시도 가능 오류"가 같은 정의를 공유하도록 설계했다고 명시합니다.
    - L82-84 docstring: rate limit 헤더는 제공되고 합리적 범위(0-60초)일 때만 존중합니다.
    - `normalize-stream-provider-error.ts` L5-8: 잘 형성된 프로바이더 오류만 정규화하고, 기존 Error나 깨진 값은 바꾸지 않습니다.
    - 같은 파일 L96 주석: 다른 JavaScript realm에서 만든 Error는 `instanceof`로 잡히지 않으므로 `toString` 검사를 병행합니다.
    - 수집된 PR/Issue 데이터에 명시적 언급 없음 (Issue/PR 근거는 비어 있음).
  - 🧠 **AI 코드 추론:**
    - 재시도 범위를 "출력이 아직 없는 스트림"으로 제한한 것은, 부분 토큰이 클라이언트로 나간 뒤 재시도하면 **중복 출력**이 생기는 문제를 막기 위한 경계선으로 보입니다.
    - "명시 플래그 → 메시지 → 상태코드" 3단계 추론은 프로바이더가 직접 알려준 신호를 가장 신뢰하고, 추론은 최후 수단으로 쓰는 **보수적 오판 최소화** 설계입니다.
    - 60초 상한은 "SDK 호출 계층이 요청 스레드를 붙잡고 기다릴 수 있는 현실적 한계"를 반영한 것으로 보입니다. 그보다 긴 쿨다운은 상위 계층(게이트웨이·라우터)이 맡아야 한다는 암묵적 책임 분리입니다.

### 해결 방식 B. LiteLLM — 키 > 팀 > 모델 그룹 한도 상속과 포화 시점에만 적용하는 유휴 용량 차용(borrowing)

- **동작 흐름:**
  `요청 도착` → `RateLimitedModel(requested, group).limit_in()`: 요청 모델명 한도 우선, 없으면 모델 그룹 한도 → `inherited_team_model_limit()`: 키 자체 한도가 있으면 `None`, 없으면 팀 per-model 한도 상속 → `borrowing_team_model_limits()` / `borrowing_key_model_limits()`: `priority_reservation_settings.model_limit_borrowing_entities`에 `'team'`/`'key'` 등록 여부 확인 → `dynamic_rate_limiter_covers()`: 라우터 레지스트리의 그룹에 tpm/rpm이 있고 `litellm.callbacks`에 `NativeDynamicRateLimiter`가 있는지 확인 → `_max_borrow_multiple()` 검증 → `BorrowingTeamModelLimits.borrow_ceiling()`으로 차용 상한 = `tpm × multiple`, `rpm × multiple`

- **핵심 구현 디테일:**
  - **한도 해석 순서**
    - 모델명 → 모델 그룹 순으로 조회합니다.
    - 테넌트 축에서는 "키에 한도가 있으면 팀 한도를 상속하지 않는다"가 규칙입니다. 결과적으로 **가장 구체적인 주체의 한도가 이깁니다.**
  - **차용 모드 전환**
    - 차용이 활성화되면 정규 리미터가 아니라 **동적 리미터가 포화 시점에** 상속 한도를 강제합니다. 용량이 남을 때는 팀이 자기 한도를 넘어 쓸 수 있다는 뜻입니다.
  - **차용 상한**
    - `max_borrow_multiple`은 메타데이터 키 `MODEL_LIMIT_MAX_BORROW_MULTIPLE`로 지정합니다.
    - pydantic으로 `1 ~ MAX_BORROW_MULTIPLE_CEILING(= 1_000_000)` 범위를 검증하고, 실패하면 **예외를 던지지 않고 경고 후 무시**합니다.
    - 상한이 `None`이면 "모델 자체 한도까지 차용 가능"으로 해석합니다.
  - **안전한 기본값**
    - 조건 중 하나라도 맞지 않으면 `NO_BORROWING = BorrowingTeamModelLimits(tpm=None, rpm=None)`로 떨어집니다.
    - 차용 주체 종류는 `BORROWER_KINDS = ('team', 'key', 'customer_org')`입니다.
  - **분산 상태**
    - 아키텍처 요약에 따르면 레이트 리밋 카운터는 `DualCache`(인메모리 + Redis)와 Rust 브릿지 상태로 여러 인스턴스가 공유합니다.
    - 사후 비용 집계는 `proxy_track_cost_callback`이 키·팀·고객 단위로 기록합니다.

- **실제 구현 코드:**
  - [parallel_request_limiter_v3.py (L1-L5)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L1-L5): Envoy 기반, 개발 중 명시
  - [parallel_request_limiter_v3.py (L156-L201)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L156-L201): `RateLimitedModel` / `dynamic_rate_limiter_covers` / `inherited_team_model_limit`
  - [parallel_request_limiter_v3.py (L204-L263)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L204-L263): `BorrowingTeamModelLimits` / `ModelLimitBorrower` / `_max_borrow_multiple`
  - [parallel_request_limiter_v3.py (L274-L314)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L274-L314): `borrowing_team_model_limits` / `borrowing_key_model_limits`

- **장점**
  - 한도 상속 규칙이 명시적이고, 한도 객체가 불변(frozen dataclass)이라 동시성 환경에서도 추론이 쉽습니다.
  - 포화 시점에만 한도를 강제하므로 **유휴 용량을 낭비하지 않습니다.**
  - 설정 오류가 서비스 중단으로 번지지 않습니다(fail-soft).
- **단점**
  - 모듈 docstring 스스로 *"not yet ready for production"*이라고 밝힙니다.
  - 차용이 실제로 켜지려면 우선순위 설정, 라우터 레지스트리의 tpm/rpm, 동적 리미터 콜백 등록이 **모두 맞물려야** 합니다. 설정 표면적이 넓습니다.
  - 차용 배수가 크면 한 팀이 포화 직전 용량을 독점할 수 있습니다.
  - 콜백이 빠지면 `NO_BORROWING`으로 **조용히 강등**되어, 운영자가 의도한 정책과 실제 동작이 어긋날 수 있습니다.
- **적용하기 좋은 상황:** 하나의 프로바이더 계정 TPM을 여러 팀·가상 키·고객 조직이 공유하는 **멀티테넌트 엔터프라이즈 게이트웨이**.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - L1-5: *"This is a rate limiter implementation based on a similar one by Envoy proxy. This is currently in development and not yet ready for production."*
    - L213 docstring: *"Inherited team per-model limits the dynamic rate limiter enforces at saturation instead of the regular limiter."*
    - L223 docstring: *"The most the team may use while borrowing, or None when it may borrow up to the model's own limit."*
    - PR #43887: 예산을 초과한 요청은 `router_settings.fallbacks`를 따르고, **폴백 모델에서도 모든 예산·접근 규칙을 재검사**합니다 (3장 상세).
  - 🧠 **AI 코드 추론:**
    - 한도 객체를 frozen/slots dataclass로 만든 것은, 요청마다 계산하는 한도 값이 비동기 핸들러 사이에서 공유·변조되지 않도록 하려는 의도로 보입니다.
    - 차용을 "동적 리미터 존재"와 결합한 것은 안전장치로 해석됩니다. **포화를 측정할 주체가 없으면** 차용이 사실상 무제한 사용으로 변질되기 때문입니다.
    - 잘못된 배수를 예외 대신 경고로 처리한 것은 "게이트웨이 설정 실수 하나로 전체 트래픽이 500을 받는 상황"을 피하려는 가용성 우선 선택입니다.

### 해결 방식 C. Mastra — 모델 폴백 체인과 타임아웃 예산을 durable 스냅샷에 영속화해 크래시 후에도 같은 정책으로 재개

- **동작 흐름:**
  `DurableAgent.createWorkflow`에 `shouldPersistSnapshot` 정책 주입 → `durableAgenticInputSchema`에 `messageListState`, `modelConfig`, `modelList`, `scorers`, `agentVersionId`, `requestContextEntries`를 JSON-safe로 저장 → 각 step 실행 시 `defaultShouldPersistSnapshot`이 `running` 상태까지 저장 → 크래시 → 재시작 시 `recoverActiveRuns`가 고아 RUNNING 런 재개, `agentVersionId`로 시작 당시 버전에 고정 → `llm-execution` step이 `modelList` 항목의 `maxRetries`/`enabled`를 따라 폴백 → step 타임아웃이면 다음 모델로, total 타임아웃이면 `resolveTotalTimeoutAbort`로 런 실패

- **핵심 구현 디테일:**
  - **영속화 정책**
    - `defaultShouldPersistSnapshot`은 `workflowStatus ∈ {pending, paused, suspended, running}`을 모두 저장합니다.
    - `recovery.durableAgents: 'auto'`가 부팅 시 복구를 켭니다.
  - **폴백 체인 항목 (`SerializableModelListEntry`)**
    - `{ id, config, maxRetries, enabled }`로 구성됩니다.
    - "이 모델에서 몇 번 재시도한 뒤 다음으로 넘어갈지"와 "비활성화 여부"가 항목 단위로 정의됩니다. `enabled: false`는 정적인 수동 쿨다운 스위치처럼 쓸 수 있습니다.
  - **3단 타임아웃 예산 (`SerializableModelSettings.timeout`)**
    - `{ stepMs, totalMs, firstChunkMs }`
    - `stepMs` 초과 → **다음 모델로 폴백** (재시도 가능한 국소 실패)
    - `totalMs` 초과 → **재시도·폴백 없이 런 실패** (전역 예산 소진)
  - **비밀값 분리**
    - `headers`(프로바이더 API 키, 가상 키 포함 가능)는 스냅샷에서 **의도적으로 제외**하고, in-process `RunRegistryEntry`에만 둡니다.
  - **중복 실행 방지**
    - `claimWorkflowRunOwnership`과 `WORKFLOW_RUN_LEASE_TTL_MS` 기반 lease·fencing으로, 여러 워커가 같은 런을 동시에 재개하지 못하게 막습니다.

- **실제 구현 코드:**
  - [durable-loop-builder.ts (L157-L179)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L157-L179): `defaultShouldPersistSnapshot`
  - [durable-loop-builder.ts (L185-L214)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L185-L214): `durableAgenticInputSchema`
  - [types.ts (L117-L129)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L117-L129): `SerializableModelListEntry`
  - [types.ts (L205-L231)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L205-L231): `SerializableModelSettings` (headers 제외, timeout 저장)
  - [llm-execution.ts (L132-L147)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/steps/llm-execution.ts#L132-L147): `resolveTotalTimeoutAbort`
  - [workflow.ts (L104-L112)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/workflows/workflow.ts#L104-L112): `claimWorkflowRunOwnership` / `WORKFLOW_RUN_LEASE_TTL_MS`

- **장점**
  - 배포·크래시로 끊긴 멀티스텝 런을 **중간 step부터** 재개합니다. 1~6스텝의 토큰 비용을 다시 쓰지 않습니다.
  - 폴백 체인과 타임아웃 예산이 스냅샷에 들어 있어, 다른 워커가 재개해도 **같은 정책**이 적용됩니다.
  - step 실패와 전역 예산 소진을 의미론적으로 구분해, 무한 폴백 루프를 막습니다.
- **단점**
  - `running` 상태를 매 step 저장하므로 저장소 쓰기 부하가 늘어납니다.
  - toolset의 `execute` 클로저처럼 직렬화할 수 없는 요소는 다른 프로세스에서 재구성할 수 없어 명시적 실패로 처리됩니다.
  - **테넌트 단위 rate limit·예산 개념은 이 메커니즘에 없습니다.**
- **적용하기 좋은 상황:** 장시간 도구 호출, 사람 승인 대기, 멀티 워커 롤링 배포가 섞여 있어 "런 도중 프로세스가 사라지는 것"이 일상인 프로덕션 에이전트.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `durable-loop-builder.ts` 주석: 영속 스냅샷은 suspend 후 `resumeStream()`과 **프로세스 재시작 후 고아 RUNNING 런의 부팅 시 복구**를 모두 지원합니다. 후자를 위해 루프 실행 중 행이 실제로 `running`으로 기록되어야 한다고 적혀 있습니다 (issue #19056 참조 주석).
    - 같은 파일 주석: `persistStepUpdate`가 suspended/paused 스냅샷을 이후의 running 업데이트로 덮어쓰지 않으므로, running에 true를 반환해도 안전합니다.
    - `types.ts` 주석: headers는 의도적으로 제외하고 in-process `RunRegistryEntry`에 저장해 durable storage에 닿지 않게 합니다.
    - `llm-execution.ts` 주석: total 타임아웃은 clean abort가 아니라 **런 실패로 드러나야** 하고 재시도·폴백 대상이 아닙니다. step 예산은 다음 모델로 폴백합니다.
    - `agentVersionId`는 입력 데이터상 #22128로 도입된 것으로 표기되어 있습니다.
  - 🧠 **AI 코드 추론:**
    - 에이전트 루프를 별도 런타임이 아니라 워크플로우 엔진 위에 올렸습니다. 영속화·재개·분산 실행을 한 엔진에서 재사용하려는 설계로 보이며, 그 결과 **폴백 정책 자체가 상태의 일부**가 됩니다.
    - step / total 타임아웃의 분리는 "국소 실패는 대체 경로로 흡수하고, 전역 예산 초과는 빠르게 실패해 상위 시스템(큐, 사용자)에 알린다"는 원칙을 코드로 고정한 것입니다.
    - headers 제외는 가상 키나 프로바이더 키가 장기 저장소에 남아 **키 회전 이후에도 유출 표면으로 남는 것**을 막는 의도로 해석됩니다.

### 해결 방식 D. Dify — 재시도·병렬 시도를 독립 활동 스냅샷으로 투영하고 영속 기록에서 Bearer 토큰 마스킹 (관측 계층의 인접 해법)

> **범위 주의:** Dify의 수집 메커니즘은 원래 18-01(스트리밍 UX)용이며, 게이트웨이 폴백·rate limit을 직접 구현하지 않습니다. 여기서는 폴백·재시도가 일어난 뒤 **"그 시도들을 어떻게 구분해 보여주고, 비밀값을 어떻게 남기지 않는가"**라는 운영 관측 측면의 보완재로만 다룹니다.

- **동작 흐름:**
  백엔드 도구 스트림 이벤트를 `_ToolStreamPart`(allowlist 필드만)로 파싱 → `_ToolCallState` 상태 갱신(STARTED / RUNNING / SUCCEEDED / FAILED / CANCELLED / NOT_EXECUTED), 종료 시 `stop_clock`으로 elapsed_time 기록 → live 표시는 `_bounded_text` / `_clip`, 영속화는 `_PersistenceSanitizer.value` + `_redact_text` → `_fit_text`가 이진 탐색으로 history 바이트 예산에 맞춤

- **핵심 구현 디테일:**
  - **ID 체계:** 활동 ID를 `<run_id>:<tool_call_id>`로 둡니다. 같은 이름의 병렬 호출이나 **재시도 시도**가 하나로 합쳐지지 않습니다.
  - **크기 제한:** `_TOOL_FIELD_LIMIT = 16 * 1024`. 결과 없이 끝난 호출은 `_UNFINISHED_TOOL_ERROR = 'Tool call did not return a result.'`로 표기합니다.
  - **영속화 정제:** `_PersistenceSanitizer`가 비밀 키와 Bearer 토큰을 마스킹하고, 중첩 깊이 ≥ 16이면 `'[truncated]'`로 자릅니다.

- **실제 구현 코드:**
  - [tool_activity.py (L108-L125)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L108-L125): `WorkflowAgentToolActivity`
  - [tool_activity.py (L228-L269)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L228-L269): `_PersistenceSanitizer`
  - [tool_activity.py (L307-L316)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L307-L316): `_fit_text`
  - [think_tags.py (L1-L65)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent/think_tags.py#L1-L65): `ThinkStreamState` (폴백으로 모델이 바뀌었을 때 추론 모델 출력 결함 보정에 관련)

- **장점**
  - 재시도와 병렬 시도를 UI·이력에서 개별 항목으로 추적할 수 있습니다. "폴백이 몇 번 일어났는가"를 사후에 셀 수 있습니다.
  - live 이벤트와 영속 기록을 분리해, 실시간성과 비밀값 보호를 함께 얻습니다.
- **단점**
  - 정규식 마스킹은 비표준 형식의 키를 놓칠 수 있습니다.
  - 순수 인메모리 투영이라 크래시 시 진행 중 상태가 사라집니다. 이 점에서 Mastra와 정반대 선택입니다.
- **적용하기 좋은 상황:** 게이트웨이 폴백·재시도가 사용자 화면이나 감사 로그에 노출되는 제품에서, 시도 단위 가시성과 키 유출 방지를 함께 챙겨야 할 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `tool_activity.py` L111-112 docstring: id를 `<backend run_id>:<tool_call_id>`로 두어 병렬 동명 호출과 재시도 시도가 합쳐지지 않게 합니다.
    - 같은 파일 L3-4: 순수 인메모리이며 상태를 영속하지 않고 allowlist 필드만 읽습니다.
    - `think_tags.py` L3-6: 도구 호출이 `</think>` 전에 생성을 끊어 최종 답변이 thinking으로 렌더링되는 문제(issue #41558 링크 주석).
    - 게이트웨이 폴백·rate limit에 대해서는 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - 투영 계층을 순수 함수형으로 둔 것은 실시간 이벤트와 이력 재구성에 같은 로직을 쓰려는 의도로 보입니다.
    - 게이트웨이 관점에서 보면, 폴백으로 **다른 계열 모델(추론 모델 ↔ 일반 모델)**이 섞일 때 생기는 출력 포맷 결함을 프로토콜 계층에서 흡수하는 방어적 정규화로도 읽을 수 있습니다.

## 3. Issue · PR 의사결정 과정 추적

이번 입력에서 이 문제와 직접 연결되는 PR은 **LiteLLM PR #43887** 하나입니다. Mastra PR #31481은 분산 워커 사이의 상태 전달 문제로, durable 폴백 정책이 다중 프로세스에서 일관되게 동작하는 기반이라 보조 흐름으로 함께 추적합니다.

```mermaid
flowchart LR
  A["문제 제기: 팀 멤버별·모델별 예산 분리 불가 (PR #43887)"] --> B["기존 한계: 고가 모델 예산 소진 시 하드 거부뿐"]
  B --> C["대안: team_member_model_max_budget으로 멤버×모델 계량"]
  C --> D["채택: 예산 초과 시 router_settings.fallbacks로 이동 + 폴백 모델에서 예산·접근 규칙 재검사"]
  D --> E["남은 한계: 폴백 체인이 router_settings 설정에 의존"]
  F["문제 제기: evented 에이전트 signal이 호출 프로세스 메모리에만 존재 (PR #31481)"] --> G["채택: MemoryStorage pending-signals 계약"]
  G --> H["남은 한계: experimental, in-memory/libsql/pg만 지원"]
```

**① LiteLLM — [PR #43887: feat(proxy): per-model team member budgets with router fallback](https://github.com/BerriAI/litellm/pull/43887)**
- 📌 **개발자 직접 근거:**
  - **문제:** 팀 멤버별·모델별 예산을 따로 줄 수 없었고, 고가 모델 한도를 소진한 멤버를 저렴한 모델로 돌릴 방법이 없었습니다.
  - **결정:** `team_member_model_max_budget`을 도입해 멤버를 팀 내 모델별로 계량합니다. 예산을 초과한 요청은 `router_settings.fallbacks`를 따라 이동하며, **폴백 모델에서도 모든 예산·접근 규칙을 다시 검사**합니다.
  - **남은 한계:** 폴백 체인이 `router_settings.fallbacks` 설정에 의존합니다.
- 🧠 **AI 코드 추론:**
  - 핵심 판단은 "예산 초과를 **오류가 아니라 라우팅 이벤트**로 취급한다"는 것입니다. 장애 폴백(가용성)과 예산 폴백(비용)이 같은 `fallbacks` 경로를 공유하게 됩니다.
  - 폴백 모델에서의 재검사는 우회 경로를 막기 위한 필수 장치로 보입니다. 재검사가 없으면 "예산 초과 → 폴백 → 접근 권한 없는 모델 사용"이나, 폴백 모델의 예산까지 무한정 소진되는 문제가 생깁니다.
  - v3 리미터의 "포화 시점 차용"과 결합하면 계층이 생깁니다. **한도는 유연하게(borrowing), 예산은 엄격하게(재검사 + 폴백)**입니다.

**② Mastra — [PR #31481: fix(core,libsql,pg): keep signals of running evented agents in memory storage](https://github.com/mastra-ai/mastra/pull/31481)**
- 📌 **개발자 직접 근거:**
  - **문제:** 실행 중인 evented 에이전트에 보낸 signal이 `stream()`을 호출한 프로세스 메모리에만 있어서, 다른 워커가 다음 step을 실행하면 signal을 보지 못했습니다.
  - **결정:** `MemoryStorage`에 `enqueuePendingSignal`, `claimPendingSignals` 등 pending-signals 계약을 추가했습니다. signal은 예약 thread id `'mastra-queue:pending:...'` 아래 메시지 행으로 저장되어, 다음 step이 어디서 실행되든 가져갈 수 있습니다.
  - **남은 한계:** experimental이며 in-memory, libsql, pg만 구현되어 있습니다.
- 🧠 **AI 코드 추론:** 게이트웨이 폴백 관점에서 이 PR의 교훈은 하나입니다. **"런 상태(폴백 체인, 타임아웃 예산, 사용자 개입 signal)는 프로세스 메모리가 아니라 공유 저장소에 있어야 한다."** 크래시나 오토스케일링으로 step이 다른 워커로 넘어가면, 메모리에만 있던 정책과 신호는 조용히 사라집니다.

**③ PR 근거가 없는 레포 (Vercel AI SDK, Dify)**
- Vercel AI SDK의 재시도 로직은 입력에 Issue/PR 근거가 없습니다. 코드 주석(L35, L68-72, L82-84)이 유일한 개발자 근거입니다.
- 추가 조사를 추천하는 키워드:
  - `retry-after-ms`
  - `isRetryable GatewayError`
  - `streamRetries`
  - `normalizeStreamProviderError overloaded`
  - `retry-after 60 seconds cap`
- 디플로이먼트 쿨다운은 입력에 코드 근거가 없습니다. LiteLLM 레포에서 `cooldown`, `allowed_fails`, `cooldown_time`, `deployment_cooldown` 키워드로 Router 관련 Issue/PR을 추적할 것을 제안합니다.

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Vercel AI SDK | LiteLLM | Mastra | Dify (관측 보완) |
|---|---|---|---|---|
| 핵심 메커니즘 | 오류 정규화 + `retry-after` 존중 지수 백오프 | 키 > 팀 > 그룹 한도 상속 + 포화 시 차용, 예산 초과 시 라우터 폴백 (PR #43887) | `modelList` 폴백 체인 + 3단 타임아웃을 durable 스냅샷에 영속화 | `run_id:tool_call_id` 시도별 스냅샷 + 영속 시 비밀값 마스킹 |
| 판단 기준 / 트리거 | `isRetryable` 플래그 → `overloaded` 등 메시지 → 408/409/429/≥500 | 모델·그룹 tpm/rpm, `model_limit_borrowing_entities`, `NativeDynamicRateLimiter` 존재, `max_borrow_multiple` | `maxRetries` 소진, `enabled`, `stepMs` 초과 → 폴백 / `totalMs` 초과 → 실패 | 도구 이벤트 상태 전이 |
| 처리 시점 | 호출 실패 직후, 출력 전 스트림 오류 시 | 요청 진입 pre_call 훅 (라우팅 전), 사후 비용 콜백 | 각 LLM step 실행 중 + 부팅 시 복구 | 스트림 수신·영속화 시 |
| 원본 재참조 가능 여부 | 같은 요청 재전송 (상태 없음) | 폴백 모델로 동일 요청 재라우팅, 예산 재검사 | 스냅샷의 `messageListState`로 중간 step부터 재개 | 불가 (인메모리, 16KB 절단) |
| 추가 LLM 호출 비용 | 최대 `maxRetries`(기본 2)회 재호출 | 폴백 모델 호출 1회 이상, 리미터 자체는 비용 없음 | 폴백 시 다음 모델 호출. 크래시 복구 시 이전 step은 재호출하지 않아 비용 절감 | 없음 |
| 예상 위험 / 실패 모드 | 문구 변경 시 판정 실패, 60s 초과 쿨다운 무시, 409 중복 처리, 백오프 누적 지연 | 콜백 누락 시 `NO_BORROWING`으로 조용히 강등, 큰 배수로 용량 독점, "not ready for production" | 저장소 쓰기 부하, 스키마 버전 호환성, lease 만료 시 중복·중단 | 마스킹 누락, 크래시 시 활동 유실 |

**아키텍처 선택 가이드 (If-Then)**

1. **If** 단일 앱 서버가 프로바이더를 직접 호출하고, 장애가 대부분 수 초 단위의 429/503이라면,
   **Then** Vercel AI SDK식 SDK 계층 재시도만으로 시작하십시오.
   - 단, 멱등하지 않은 호출은 `additionalRetryableError`로 409를 제외하는 커스텀 판정을 고려하십시오.
2. **If** 여러 팀·가상 키가 하나의 프로바이더 쿼터를 공유하고 noisy neighbor가 문제라면,
   **Then** LiteLLM식 **게이트웨이 계층 한도 상속 + 예산 폴백**이 필요합니다.
   - 차용(borrowing)은 포화 측정 주체(동적 리미터)가 확실히 등록된 경우에만 켜십시오.
   - 리미터 강등 여부를 **메트릭으로 노출**하십시오.
3. **If** 에이전트 런이 수 분 이상 걸리고 롤링 배포·오토스케일링으로 워커가 사라진다면,
   **Then** Mastra식 **폴백 정책의 영속화**가 필요합니다.
   - 게이트웨이가 아무리 똑똑해도, 런을 들고 있던 프로세스가 죽으면 정책은 의미가 없습니다.
4. **If** 60초를 넘는 `retry-after`나 반복적 deployment 장애가 관측된다면,
   **Then** SDK 재시도로 버티지 말고 **라우터 계층 쿨다운**(입력 데이터 외 영역)으로 해당 deployment를 일정 시간 라우팅에서 제외하십시오. Mastra의 `enabled`를 동적으로 토글하는 방식도 대안입니다.
5. **하이브리드 (권장 프로덕션 구성):**
   - SDK 계층: Vercel식 짧은 재시도 (≤ 60s, 출력 전 한정)
   - 게이트웨이 계층: LiteLLM식 테넌트 한도·예산 + 폴백 재검사
   - 런타임 계층: Mastra식 step/total 타임아웃 분리 + 스냅샷
   - 관측 계층: Dify식 시도별 ID와 키 마스킹
   - **각 계층의 재시도 횟수를 곱하면 최악의 호출 수가 됩니다.** 예: SDK 3회 × 게이트웨이 폴백 2모델 × 런타임 `maxRetries` 2 = 12회. 반드시 상위 계층의 `totalMs`로 상한을 묶으십시오.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오: 사내 멀티테넌트 RCA(장애 원인 분석) 에이전트**

| 항목 | 내용 |
|---|---|
| 사용자 | SRE팀(실시간 장애 대응), 데이터팀(야간 배치 리포트), 개발팀 개인 가상 키 약 200개 |
| 모델 구성 | 1순위 고가 추론 모델 → 2순위 중가 모델 → 3순위 저가 모델 |
| 런 특성 | 평균 12스텝, 로그 검색·메트릭 조회 도구 호출, 평균 런 시간 3분 |
| 장애 주입 | ① 1순위 프로바이더 30% 확률로 429 + `retry-after: 5` ② 10분간 529/overloaded 연속 ③ 데이터팀 배치가 TPM 90% 점유 ④ 런 도중 워커 SIGKILL |

**비교 실험군 설계**

- **Baseline (A):** 단일 모델, 고정 1초 간격 3회 재시도, 테넌트 구분 없는 글로벌 rate limit, 런 상태 인메모리.
- **후보 B (Vercel식 SDK 재시도):**
  - `isRetryableError` + `normalizeStreamProviderError` 정규화
  - `retry-after-ms` / `retry-after` 존중 (0~60s), `DEFAULT_INITIAL_RETRY_DELAY_IN_MS = 2000`, factor 2, `maxRetries = 2`
  - 출력 전 스트림 오류만 재시도
- **후보 C (LiteLLM식 게이트웨이 정책):**
  - 키 > 팀 > 모델 그룹 tpm/rpm 상속
  - SRE팀은 차용 허용(`max_borrow_multiple = 2`), 데이터팀은 차용 불허
  - 멤버×모델 예산 초과 시 `fallbacks`로 2순위 이동 + 예산 재검사
- **하이브리드 (D):**
  - B의 SDK 재시도 + C의 게이트웨이 정책
  - Mastra식 `modelList` (`maxRetries` 1, `stepMs = 30s`, `totalMs = 300s`) durable 스냅샷 + lease
  - 60초 초과 `retry-after` 수신 시 해당 모델 항목을 `enabled: false`로 N분 전환 (자체 구현 쿨다운)
  - Dify식 시도별 ID 로깅 + Bearer 마스킹

**측정 지표**
- 런 성공률
- RCA 정답률 (사전 라벨링한 장애 50건 기준)
- 테넌트별 p95 지연
- 런당 총 LLM 호출 수와 토큰 비용
- 프로바이더로 나간 429 응답 수 (재시도 폭주 지표)
- 크래시 후 재개 시 재소모 토큰
- 로그 내 키 노출 건수

**검증 가설 (반증 가능 형태)**

- **H1 (retry-after 존중):** 장애 주입 ①에서 B는 A 대비 프로바이더로 나가는 재시도 요청 수를 **40% 이상** 줄이고, 런 성공률은 A 이상을 유지한다.
  - **반증 조건:** 재시도 요청 감소가 20% 미만이거나, 성공률이 A보다 낮아지면 기각합니다.
- **H2 (60초 상한의 한계):** 장애 주입 ②(10분 연속 장애)에서 B의 런 성공률은 A와 **유의미한 차이가 없고**(±5%p), D는 폴백 덕분에 **90% 이상**을 달성한다.
  - **반증 조건:** B만으로 85% 이상을 달성하면, "SDK 재시도로 장시간 장애를 버틸 수 없다"는 전제를 재검토합니다.
- **H3 (테넌트 격리):** 장애 주입 ③에서 C/D의 SRE팀 p95 지연은 무부하 대비 **1.3배 이내**이고, A는 **3배 이상**으로 악화된다.
  - **반증 조건:** C에서도 1.5배를 넘으면 차용 정책이 실시간 테넌트를 보호하지 못한다고 판단합니다. 이 경우 `NO_BORROWING` 강등 여부부터 확인합니다.
- **H4 (예산 폴백의 품질 비용):** 예산 폴백으로 2순위 모델이 처리한 런의 RCA 정답률 하락이 **10%p 이내**다.
  - **반증 조건:** 하락폭이 10%p를 넘으면, 폴백 대신 "큐잉 후 1순위 모델 대기" 옵션을 SRE팀에 별도로 제공해야 합니다.
- **H5 (durable 복구):** 장애 주입 ④에서 D의 재개 런은 처음부터 다시 실행하는 A 대비 재소모 토큰이 **60% 이상** 적고, lease로 인한 중복 실행이 **0건**이다.
  - **반증 조건:** 중복 실행이 1건이라도 나오면 `WORKFLOW_RUN_LEASE_TTL_MS`와 step 최대 실행 시간의 관계를 재설계합니다.

## 6. 적용 조건 및 남은 한계

**오픈소스들이 아직 완전히 해결하지 못한 엣지 케이스**

- **부분 출력 이후의 장애:**
  - Vercel AI SDK는 "아직 출력을 내지 않은 스트림"만 재시도 대상으로 정의합니다.
  - 토큰 300개가 이미 사용자 화면에 나간 뒤 연결이 끊기면, 이어쓰기(continuation)인지 전체 재생성인지에 대한 표준 해법은 입력 데이터에 없습니다.
- **장시간 쿨다운 신호:**
  - 60초를 넘는 `retry-after`는 SDK 계층에서 백오프로 대체됩니다.
  - 이 신호를 상위 라우터의 deployment 쿨다운으로 전달하는 경로는 수집된 코드에 없습니다.
- **조용한 정책 강등:**
  - LiteLLM 차용은 조건 하나만 빠져도 `NO_BORROWING`으로 떨어지고, 잘못된 배수는 경고만 남깁니다.
  - 가용성에는 좋지만, 운영자가 정책 불일치를 알아차리기 어렵습니다.
- **재시도 계층 간 곱셈 폭발:** SDK 재시도, 게이트웨이 폴백, 런타임 `maxRetries`가 각각 독립적으로 동작하면 최악의 호출 수와 비용이 곱으로 늘어납니다. 전역 예산(`totalMs`, 런당 비용 상한)이 없으면 장애 시 비용이 폭증합니다.
- **폴백 모델 간 출력 호환성:** 추론 모델과 일반 모델이 섞이면 `<think>` 태그, 도구 호출 포맷 같은 출력 형식이 달라집니다. Dify의 `ThinkStreamState` 같은 보정이 필요하지만, 모든 포맷 차이를 흡수하지는 못합니다.

**프로덕션 도입 체크리스트**

1. **재시도 판정 테이블을 명시했는가?**
   - 408/429/5xx/overloaded는 재시도, 400/401/403은 즉시 실패로 고정했는지 확인합니다.
   - 409처럼 멱등성에 민감한 코드를 도메인에 맞게 제외했는지 확인합니다.
   - 메시지 문자열 매칭 규칙에 대해, 프로바이더 문구 변경을 감지하는 회귀 테스트가 있는지 확인합니다.
2. **계층별 재시도 상한의 곱을 계산하고, 그보다 작은 런 단위 전역 상한을 두었는가?**
   - Mastra식 `totalMs`처럼 "초과하면 폴백 없이 실패"하는 상한이 필요합니다.
3. **폴백 경로에서 예산·접근 권한을 재검사하는가?**
   - PR #43887처럼 폴백 모델에서도 모든 규칙을 다시 통과해야 합니다.
4. **리미터·차용 정책의 실제 활성 상태를 메트릭으로 노출하는가?**
   - 예: 테넌트별 `effective_limit`, `borrowing_active`, `NO_BORROWING` 강등 카운터.
5. **비밀값이 영속 계층에 닿지 않는가?**
   - Mastra처럼 headers를 스냅샷에서 제외했는지 확인합니다.
   - Dify처럼 로그·이력 영속화 시 Bearer/키 마스킹을 하고, 마스킹 누락을 탐지하는 스캐너가 있는지 확인합니다.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. `retry-after` 헤더를 존중하라고 했는데, Vercel AI SDK는 왜 60초 넘는 값을 무시합니까? 그건 프로바이더 신호를 어기는 것 아닌가요?**
- **사고 포인트:** "어느 계층이 기다릴 책임이 있는가"로 답하십시오.
  - SDK 재시도는 요청 핸들러(사용자 HTTP 연결, 스트림)를 붙잡은 채 대기합니다. 60초 이상 블로킹하면 클라이언트 타임아웃, 커넥션 고갈, 사용자 이탈이 먼저 옵니다.
  - 따라서 SDK는 짧은 일시 장애만 흡수하고, 긴 쿨다운은 **라우터 계층이 deployment를 제외하는 방식**으로 존중하는 것이 맞습니다.
- **트레이드오프:**
  - 60초 상한만 두고 상위 쿨다운이 없으면, 실제로 프로바이더를 계속 두드려 차단을 연장할 수 있습니다.
  - 그래서 "상한 초과 `retry-after`를 상위로 전파하는 이벤트"를 설계해야 한다고 덧붙이면 좋습니다.

**Q2. 예산을 초과한 사용자를 거부하지 않고 저렴한 모델로 폴백시키는 것(LiteLLM PR #43887)이 항상 옳습니까?**
- **사고 포인트:** 가용성과 품질·비용 통제의 교환을 명시하십시오.
  - 폴백은 업무 연속성을 지키지만, RCA나 법률처럼 **품질이 결과 자체인 도메인**에서는 저품질 응답이 거부보다 해로울 수 있습니다.
  - 폴백 모델에서 예산·접근 규칙을 **재검사하지 않으면** 예산 정책이 무력화됩니다.
- **답변 구조:**
  - 테넌트·작업 유형별로 `fallback | queue | reject` 정책을 선택 가능하게 합니다.
  - 응답 메타데이터에 "폴백된 모델"을 노출합니다.
  - 폴백 응답의 품질 지표를 별도로 추적합니다 (5장 H4).

**Q3. 한도를 팀별로 고정 분할하지 않고 "포화 시점에만 강제하는 차용" 방식을 택하면 어떤 장애가 새로 생깁니까?**
- **사고 포인트:** 유휴 용량 활용률과 격리 보장의 트레이드오프입니다.
  - 차용은 새벽 시간대 용량 낭비를 없애지만, 포화를 **측정하는 주체**에 강하게 의존합니다.
  - LiteLLM이 차용을 `NativeDynamicRateLimiter` 존재와 묶은 이유가 여기 있습니다. 측정 주체가 없으면 차용은 무제한 사용이 됩니다.
- **실패 모드 예시:**
  - 포화 감지 지연 동안 차용 팀이 버스트로 용량을 선점해, 실시간 팀이 429를 받습니다.
  - 콜백 누락으로 `NO_BORROWING`에 조용히 강등됩니다.
- **완화책:**
  - `max_borrow_multiple`을 보수적으로 설정합니다.
  - 실시간 팀에 최소 보장 예약(reservation)을 둡니다.
  - 강등과 차용 활성 상태를 메트릭으로 감시합니다.

**Q4. 게이트웨이에 폴백이 이미 있는데, Mastra처럼 에이전트 런타임에도 `modelList` 폴백과 타임아웃을 영속화해야 합니까? 중복 아닌가요?**
- **사고 포인트:** 두 폴백은 **상태의 범위**가 다릅니다.
  - 게이트웨이 폴백은 **단일 HTTP 요청** 범위입니다.
  - 에이전트 런은 12스텝, 3분짜리 **장기 상태**입니다. 게이트웨이는 "이 런이 지금 몇 번째 step이고, 전체 예산이 얼마 남았는지"를 모릅니다.
  - `stepMs`(다음 모델로 폴백)와 `totalMs`(폴백 없이 런 실패)의 구분은 런 단위에서만 내릴 수 있는 판단입니다.
  - 프로세스가 죽으면 메모리 속 폴백 정책도 함께 사라지므로 스냅샷 영속화가 필요합니다. PR #31481이 signal을 공유 저장소로 옮긴 것과 같은 이유입니다.
- **트레이드오프:**
  - 매 step `running` 스냅샷은 저장소 쓰기 부하를 늘리고, 스키마 버전 호환성 관리 부담을 만듭니다.
  - lease TTL을 잘못 잡으면 중복 실행이 생깁니다.
  - 그래서 "런 시간이 짧고 재실행이 싸면 게이트웨이 폴백만으로 충분하고, 런이 길고 비싸면 런타임 영속화가 필요하다"는 **런 비용 기반 판단 기준**을 제시하면 좋습니다.
  - 두 계층을 함께 쓴다면 재시도 횟수의 곱을 `totalMs`와 런당 비용 상한으로 묶어야 한다는 점도 강조하십시오.
