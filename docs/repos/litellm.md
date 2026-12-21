---
repo_id: "litellm"
title: "LiteLLM"
github: "BerriAI/litellm"
commit_sha: "985e8504153499d75cd1471405c24eb947c64166"
chapters: ["18", "13", "05", "17"]
---

# LiteLLM 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [BerriAI/litellm](https://github.com/BerriAI/litellm)
- **분석 기준 커밋:** [`985e85041534`](https://github.com/BerriAI/litellm/tree/985e8504153499d75cd1471405c24eb947c64166)

## 핵심 아키텍처 요약
LiteLLM은 OpenAI 호환 API 한 가지로 여러 LLM 공급자를 감싸는 프록시 게이트웨이입니다. 요청은 인증을 거친 뒤 CustomLogger와 CustomGuardrail 기반의 pre_call 훅 체인을 통과합니다. 이 체인에서 레이트 리밋, 예산 검사, 가드레일, 컨텍스트 압축이 차례로 실행되고, 이어서 Router가 모델 그룹 안에서 배포(deployment)를 고릅니다. 라우팅 전략은 플러그형입니다. 예를 들어 Complexity Router는 정규식·키워드 휴리스틱이나 LLM 분류기로 요청을 SIMPLE~REASONING 티어로 나누고, 티어별 모델로 보냅니다. 응답이 돌아오면 post_call 훅이 출력 가드레일(Presidio PII 마스킹, Bedrock 등)과 스트리밍 재구성을 수행하고, proxy_track_cost_callback이 가드레일 비용까지 포함해 키·팀·고객 단위 지출을 기록합니다. 레이트 리밋 카운터는 DualCache(인메모리+Redis)와 Rust 브릿지 상태로 여러 인스턴스 사이에서 공유합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Parallel Request Limiter v3` | Envoy 방식 레이트 리미터입니다. 키·팀·고객 조직별 per-model RPM/TPM을 강제하고, 동적 리미터가 적용될 때는 유휴 용량 차용(borrowing)을 허용합니다. | [parallel_request_limiter_v3.py](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py) |
| `Complexity Router` | 요청 복잡도를 로컬 휴리스틱(<1ms), LLM, capability 분류기 중 하나로 판정해 티어별 모델로 라우팅하는 자동 라우터입니다. | [complexity_router.py](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/router_strategy/complexity_router/complexity_router.py) |
| `Proxy Track Cost Callback` | 성공·실패 요청의 비용을 정산합니다. 가드레일 비용과 재시도 과금 여부를 반영해 키·팀·고객 지출에 기록합니다. | [proxy_track_cost_callback.py](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/proxy_track_cost_callback.py) |
| `Bedrock Guardrail Hook` | AWS Bedrock ApplyGuardrail과 InvokeGuardrailChecks를 호출하는 입출력 가드레일입니다. 청크 분할 스캔, throttle 재시도, PII 위치 정보 제거를 담당합니다. | [bedrock_guardrails.py](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/bedrock_guardrails.py) |
| `Presidio PII Guardrail` | Microsoft Presidio로 PII를 마스킹하고, 스트리밍 응답에서 잘린 placeholder를 복원합니다. | [presidio.py](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/presidio.py) |
| `Straiker Guardrail` | 외부 탐지 웹훅 가드레일입니다. 일시적 HTTP 상태는 재시도하고 그 외 상태는 오류로 구분하며, 요청 본문은 허용 목록(allowlist) 필드만 전달합니다. | [straiker.py](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/straiker/straiker.py) |
| `Compresr / Headroom Guardrail` | 도구 출력 등 큰 컨텍스트를 압축하고, retrieve 도구를 주입해 원문을 다시 가져올 수 있게 만드는 복구 가능한 압축 훅입니다. | [compresr.py](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/compresr/compresr.py) |
| `MCP Security Guardrail` | 요청 tools에 들어 있는 MCP 서버가 게이트웨이에 등록되어 있는지 검증하고, 미등록 서버는 차단하거나 경고합니다. | [mcp_security_guardrail.py](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/mcp_security/mcp_security_guardrail.py) |

## 추출된 핵심 메커니즘

### [Ch.18] 테넌트별 per-model RPM/TPM 한도와 유휴 용량 차용(borrowing)
v3 리미터는 요청 모델명과 모델 그룹 양쪽으로 한도를 조회합니다. 키 자신의 한도가 없을 때만 팀의 per-model 한도를 상속합니다. priority_reservation_settings에 차용 대상(team/key)이 등록되어 있고 동적 리미터(dynamic_rate_limiter_v3)가 해당 모델 그룹을 커버하면, 정규 리미터 대신 포화 시점에 한도를 적용합니다. 이때 max_borrow_multiple 배까지 빌려 쓸 수 있습니다.

**동작 흐름:**
- RateLimitedModel(requested, group).limit_in(): 요청 모델명을 먼저 찾고 없으면 모델 그룹 한도를 조회
- inherited_team_model_limit(): team_metadata 한도를 확인하되, 키가 자체 한도를 가지면 None 반환
- borrowing_team_model_limits() / borrowing_key_model_limits(): priority_reservation_settings.model_limit_borrowing_entities에 'team' 또는 'key'가 있는지 확인
- dynamic_rate_limiter_covers(): llm_router.registry()의 그룹에 tpm/rpm이 있고, litellm.callbacks에 NativeDynamicRateLimiter가 있는지 확인
- _max_borrow_multiple(): 1~MAX_BORROW_MULTIPLE_CEILING 범위를 pydantic으로 검증하고, 실패하면 경고 후 무시
- BorrowingTeamModelLimits.borrow_ceiling(): tpm·rpm에 max_borrow_multiple을 곱해 차용 상한 계산

**핵심 파라미터/상수:** `MAX_BORROW_MULTIPLE_CEILING = 1_000_000`, `MODEL_LIMIT_MAX_BORROW_MULTIPLE (metadata key)`, `BORROWER_KINDS = ('team', 'key', 'customer_org')`, `NO_BORROWING = BorrowingTeamModelLimits(tpm=None, rpm=None)`, `NO_MAX_TOKENS_TPM_RESERVATION_FRACTION, DYNAMIC_RATE_LIMIT_ERROR_THRESHOLD_PER_MINUTE (import 상수)`

**실제 구현 코드:**
- [parallel_request_limiter_v3.py (L1-L5)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L1-L5) — `module docstring`: Envoy 기반 리미터이며 개발 중이라고 명시
- [parallel_request_limiter_v3.py (L156-L201)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L156-L201) — `RateLimitedModel / dynamic_rate_limiter_covers / inherited_team_model_limit`: 모델·그룹 한도 조회, 동적 리미터 적용 여부, 팀 한도 상속 규칙
- [parallel_request_limiter_v3.py (L204-L263)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L204-L263) — `BorrowingTeamModelLimits / ModelLimitBorrower / _max_borrow_multiple`: 차용 상한 계산과 배수 검증
- [parallel_request_limiter_v3.py (L274-L314)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L274-L314) — `borrowing_team_model_limits / borrowing_key_model_limits`: 팀·키 단위 차용 활성화 조건

- 📌 **개발자 직접 근거:** parallel_request_limiter_v3.py L1-5: 'This is a rate limiter implementation based on a similar one by Envoy proxy. This is currently in development and not yet ready for production.' / L213 docstring: 'Inherited team per-model limits the dynamic rate limiter enforces at saturation instead of the regular limiter.' / L223 docstring: 'The most the team may use while borrowing, or None when it may borrow up to the model's own limit.' / PR #43887: 예산 초과 요청은 router_settings.fallbacks를 따르고, 폴백 모델에서 모든 예산·접근 규칙을 재검사
- 🧠 **AI 코드 추론:** 한도 객체를 frozen/slots dataclass로 만든 것은 요청마다 계산되는 한도가 동시성 환경에서 공유·변조되지 않게 하려는 의도로 보입니다. / 차용을 동적 리미터 존재와 연동한 것은, 포화를 측정할 주체가 없으면 차용이 무제한 사용으로 변질되는 것을 막기 위한 안전장치로 해석됩니다. / 예산 초과를 에러로 끝내지 않고 폴백 라우팅으로 연결해 비용 통제와 가용성을 함께 노린 설계입니다.

### [Ch.13] 복잡도 티어 분류 기반 경량/고성능 모델 자동 라우팅
Complexity Router는 기본적으로 외부 호출 없이 정규식·키워드 가중 점수로 요청을 NON_REASONING~REASONING 티어로 분류합니다(<1ms). 선택적으로 classifier_type='llm' 또는 'capability'를 쓸 수 있고, keyword_tier_rules가 매칭되면 분류보다 먼저 티어를 강제합니다. LLM 분류기 프롬프트에는 신뢰 경계 문구를 넣어, 인용된 사용자 텍스트가 티어를 조작하지 못하게 합니다. 세션 affinity pin(TierSessionPin)으로 티어 모델을 고정해 캐시 재사용을 꾀합니다.

**동작 흐름:**
- keyword_tier_rules(렉시컬 또는 semantic) 매칭 → 매칭되면 티어 강제
- classifier_type 선택: 로컬 휴리스틱 / 'llm' / 'capability'
- LLM 분류 시 _built_in_prompt()가 티어 기준(_CLASSIFICATION_TIER_CRITERIA), 보정 예시, _CLASSIFICATION_RUBRIC_TRUST_BOUNDARY를 조합
- TierClassification 스키마('SIMPLE','MEDIUM','COMPLEX','REASONING')로 구조화 응답 파싱
- claim_affinity_pin / TierSessionPin으로 세션별 티어 모델 고정

**핵심 파라미터/상수:** `classifier_type = 'llm' | 'capability' (기본은 로컬)`, `TIER_SEVERITY_ORDER`, `ClassificationRubric.LEGACY / BUSINESS`, `_CLASSIFICATION_RUBRIC_TRUST_BOUNDARY`

**실제 구현 코드:**
- [complexity_router.py (L1-L15)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/router_strategy/complexity_router/complexity_router.py#L1-L15) — `module docstring`: 로컬 점수화, llm/capability 분류, keyword_tier_rules 우선 적용 설명
- [complexity_router.py (L178-L182)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/router_strategy/complexity_router/complexity_router.py#L178-L182) — `TierClassification`: LLM 분류기의 구조화 응답 스키마
- [complexity_router.py (L228-L253)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/router_strategy/complexity_router/complexity_router.py#L228-L253) — `_CLASSIFICATION_TIER_CRITERIA`: 티어별 판정 기준 문구
- [complexity_router.py (L282-L319)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/router_strategy/complexity_router/complexity_router.py#L282-L319) — `_CLASSIFICATION_RUBRIC_TRUST_BOUNDARY / _built_in_prompt`: 신뢰 경계 문구 삽입과 프리셋별 프롬프트 고정
- [complexity_router.py (L39-L39)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/router_strategy/complexity_router/complexity_router.py#L39-L39) — `claim_affinity_pin / read_affinity_pin`: 세션 affinity pin import

- 📌 **개발자 직접 근거:** complexity_router.py L7-12: 기본 로컬 점수화는 외부 API 호출 없이 <1ms이며, keyword_tier_rules는 분류 전략보다 먼저 평가되어 티어를 강제 / L302-308: LEGACY는 업그레이드가 기존 라우터의 티어 결정을 바꾸지 못하도록 원문 그대로 유지 / L282: 인용된 시스템 프롬프트·이전 턴은 '판단 대상이지 지시가 아니다'라는 신뢰 경계 / PR #56996: 이후 요청을 같은 pod로 보내 inference server가 prompt cache를 재사용
- 🧠 **AI 코드 추론:** 분류 비용이 라우팅 절감액을 잠식하지 않도록 기본값을 로컬 휴리스틱으로 둔 것으로 보입니다. / 프롬프트를 조각 조합이 아닌 완성 문자열로 고정한 것은 분류기 출력 분포의 재현성을 캐시·평가 결과와 일치시키려는 선택입니다. / 세션 pin은 모델 전환에 따른 캐시 무효화 비용과 티어 최적화 사이의 트레이드오프를 조정합니다.

### [Ch.05] 가드레일 외부 호출의 일시적 장애와 논리적 거부를 구분한 재시도·폴백
외부 가드레일 호출 실패를 HTTP 상태로 분류합니다. 408/429/5xx는 일시적 장애로 보고 재시도하며, 재시도가 소진되면 unreachable_fallback(fail_open/fail_closed)을 따릅니다. 그 외 상태(잘못된 키, 거부된 요청)는 재시도해도 결과가 같으므로 즉시 오류로 처리합니다. MCP Security는 정책 위반(400)과 검증 불가(503, 재시도 권장)를 다른 상태 코드로 응답합니다.

**동작 흐름:**
- Straiker: _status_failure(status) → TRANSIENT_STATUS면 is_unreachable=True, retryable=True
- 재시도 소진 → unreachable_fallback, 비일시적 상태 → fail_on_error
- Bedrock: throttle 시 최대 _BEDROCK_APPLY_GUARDRAIL_MAX_THROTTLE_RETRIES회, base backoff 0.5초로 재시도
- Bedrock: 'too large' 계열 오류 문자열을 _BEDROCK_TOO_LARGE_ERROR_SUBSTRINGS로 감지해 크기 문제로 분류
- MCPSecurityGuardrail: 미등록 서버면 400, toolset 읽기 실패만 있으면 503 + 'Try again.'

**핵심 파라미터/상수:** `TRANSIENT_STATUS = {408, 429, 500, 502, 503, 504}`, `_BEDROCK_APPLY_GUARDRAIL_MAX_THROTTLE_RETRIES = 3`, `_BEDROCK_APPLY_GUARDRAIL_BASE_BACKOFF_SECONDS = 0.5`, `_COMPRESS_TIMEOUT_SECONDS = 60.0 (compresr/headroom)`, `on_violation = 'block' | 'alert'`

**실제 구현 코드:**
- [straiker.py (L184-L201)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/straiker/straiker.py#L184-L201) — `TRANSIENT_STATUS / _WebhookFailure`: 일시적 상태 집합과 실패 분류 구조체
- [straiker.py (L252-L257)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/straiker/straiker.py#L252-L257) — `_status_failure`: HTTP 상태를 재시도 가능 여부로 매핑
- [bedrock_guardrails.py (L134-L143)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/bedrock_guardrails.py#L134-L143) — `_BEDROCK_TOO_LARGE_ERROR_SUBSTRINGS / throttle retry 상수`: 크기 초과 오류 감지와 throttle 백오프 설정
- [mcp_security_guardrail.py (L52-L73)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/mcp_security/mcp_security_guardrail.py#L52-L73) — `_blocking_error`: 위반 400과 검증 불가 503 분리
- [compresr.py (L93-L95)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/compresr/compresr.py#L93-L95) — `_COMPRESS_TIMEOUT_SECONDS`: 600초 공유 타임아웃 대신 60초로 제한

- 📌 **개발자 직접 근거:** straiker.py L184-187: 이 상태들은 재시도하고 소진 시 unreachable_fallback을 따르며, 그 외 상태는 fail_on_error인데 '잘못된 키나 거부된 요청은 재시도로 바뀌지 않는다' / compresr.py L93-94: 공유 클라이언트의 600초 read timeout은 on-request 가드레일에 너무 길어서, stall이 fail policy에 빨리 도달하도록 제한 / compresr.py L241-245 (_safe_int): 200이지만 형식이 잘못된 응답이 fail_open 설정에서도 처리되지 않은 500이 되지 않도록 방어
- 🧠 **AI 코드 추론:** '재시도로 결과가 바뀌는가'를 기준으로 오류를 이분화한 것은 인프라 오류와 논리 오류를 구분하는 전형적 설계입니다. / 503에 'Try again.'을 붙인 것은 클라이언트 측 자동 재시도를 유도하려는 의도로 보입니다. / 오류 처리 경로 자체(응답 본문 디코딩 등)가 예외를 던지지 않게 감싸, fail policy 결정이 우회되지 않도록 했습니다.

### [Ch.13] cache_control 브레이크포인트를 보존하는 복구 가능한 컨텍스트 압축
Compresr·Headroom 가드레일은 큰 도구 출력을 압축하되 해시 마커와 retrieve 도구를 주입해, 모델이 필요할 때 원문을 되찾을 수 있게 합니다. 압축 결과를 원래 content 형태로 되돌릴 때는 모든 파트가 텍스트인 경우에만 합칩니다. 이렇게 해서 위치 기반인 cache_control 브레이크포인트가 비텍스트 파트를 넘어 이동하지 않게 합니다. 시스템 메시지, 마지막 user/assistant 메시지, 방금 retrieve한 결과는 압축 대상에서 제외합니다.

**동작 흐름:**
- _query_for_target(): 도구 결과는 tool_call_id로 찾은 도구 호출 의도(name+arguments)를 쿼리로 사용하고, 없으면 마지막 user 메시지
- _flatten_messages_for_compression(): 전부 텍스트인 파트 리스트만 문자열로 평탄화
- _protected_indices(): get_protected_indices와 retrieve 결과 행을 합친 뒤 도구 교환 단위로 확장하고, 모든 assistant 행 제외
- 압축 후 _recovery_marker(hash) 부착 → _build_compresr_retrieve_tool() 주입
- _restore_content_shapes() / _replace_text_in_content(): 행 수·역할이 일치할 때만 원 형태로 복원하고, 마지막 cache_control 유지

**핵심 파라미터/상수:** `DEFAULT_TARGET_COMPRESSION_RATIO = 0.5`, `DEFAULT_MIN_CHARS_TO_COMPRESS = 500`, `_ORIGINALS_TTL_SECONDS = 15 * 60`, `_MAX_TOTAL_STORE_BYTES = 256 MiB, _DEFAULT_MAX_BYTES_PER_CALL = 10 MiB`, `_MAX_RETRIEVALS_PER_LOOP = 8`, `_GATEWAY_TURN_RETRY_SECONDS = 300.0 (headroom)`

**실제 구현 코드:**
- [compresr.py (L1-L14)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/compresr/compresr.py#L1-L14) — `module docstring`: query-aware, 복구 가능한 압축 설계 설명
- [compresr.py (L77-L99)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/compresr/compresr.py#L77-L99) — `압축 관련 상수`: 압축 비율, 저장소 상한, TTL, retrieve 한도
- [compresr.py (L171-L236)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/compresr/compresr.py#L171-L236) — `_replace_text_in_content / _query_for_target`: 브레이크포인트 보존 쓰기와 도구 의도 기반 쿼리
- [compresr.py (L286-L315)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/compresr/compresr.py#L286-L315) — `_recovery_marker / _build_compresr_retrieve_tool`: 복구 마커와 retrieve 도구 정의
- [headroom.py (L127-L178)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/headroom/headroom.py#L127-L178) — `_flatten_messages_for_compression / _restore_content_shapes`: 위치 기반 cache_control을 지키는 평탄화·복원
- [headroom.py (L261-L320)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/headroom/headroom.py#L261-L320) — `_retrieval_result_indices / _protected_indices`: 재압축 루프 방지와 보호 행 계산

- 📌 **개발자 직접 근거:** headroom.py L133-136: cache_control 브레이크포인트는 위치 기반이라 비텍스트 파트를 넘어 텍스트를 합치면 이후 브레이크포인트가 이동 / headroom.py L266-271: 복구된 원문을 재압축하면 동일 해시가 나와 모델이 마커에 갇히고 에이전트가 루프에 빠짐 / headroom.py L302-306: assistant 문자열이 재작성되면 모델이 그 형태를 모방했기 때문에 assistant 행을 모두 보류 / compresr.py L88-89: max_bytes_per_call은 단일 호출만 제한하므로 저장소 전체 상한을 따로 둠
- 🧠 **AI 코드 추론:** 압축(토큰 절감)과 프롬프트 캐시(prefix 불변)는 충돌하는 목표인데, 형태 보존 규칙으로 두 목표를 절충했습니다. / 의도 기반 쿼리는 도구 결과 중 질의와 관련된 부분만 남기려는 선택적 압축으로, 범용 요약보다 정확도를 높입니다.

### [Ch.17] 신뢰 경계 기반 입력 필터링과 스트리밍 PII 마스킹 가드레일
가드레일은 출처별 신뢰 수준을 구분합니다. Bedrock grounding은 system/developer 역할의 소스만 신뢰하고, 메시지는 잘라내지 않고 분할해 모두 스캔합니다. Straiker는 프록시 상태(자격증명)가 외부로 새지 않도록 전달할 본문 필드를 allowlist로 제한합니다. MCP Security는 미등록 MCP 서버 호출을 차단합니다. Presidio는 이벤트 루프별 세마포어로 청크 분석을 병렬화하고, 스트림 청크 경계에서 잘린 PII placeholder를 이어 붙여 복원합니다.

**동작 흐름:**
- Bedrock: _GROUNDING_SOURCE_TRUSTED_ROLES로 grounding_source 블록을 system/developer에서만 신뢰
- Bedrock: 메시지당 _BEDROCK_CHECKS_MAX_CONTENT_BLOCKS개 단위로 분할해 전체 스캔
- Bedrock: 로그 전달 전 _BEDROCK_CHECKS_PII_LOCATION_KEYS(offset 등) 제거
- Straiker: _V3_PROVIDER_BODY_KEYS에 있는 필드만 전달하고 _V3_CREDENTIAL_FIELDS는 1단계 깊이에서 '[redacted]' 처리
- MCPSecurityGuardrail._find_unregistered_mcp_servers() → 블록 또는 경고
- Presidio: _LoopSemaphores와 PRESIDIO_ANALYZE_CHUNK_CONCURRENCY로 청크 분석 동시성 제한 → _cut_off_placeholder()로 잘린 placeholder 보류 → 형태가 섞인 스트림이면 _flush_unmaskable_buffer()로 투명 전달

**핵심 파라미터/상수:** `_BEDROCK_CHECKS_MAX_CONTENT_BLOCKS = 10`, `_BEDROCK_APPLY_GUARDRAIL_MAX_IMAGES = 20`, `_GROUNDING_SOURCE_TRUSTED_ROLES = {'system', 'developer'}`, `DEFAULT_MAX_PAYLOAD_BYTES = 524288 (straiker)`, `V3_BLOCKED_TURN_MEMORY = 10_000, V3_BLOCKED_TURN_TTL_SECONDS = 86400`, `PRESIDIO_ANALYZE_CHUNK_CONCURRENCY, PRESIDIO_ANALYZE_CHUNK_OVERLAP_CHARS`, `_MAX_FIRST_SSE_FRAME_BYTES = 64 * 1024`

**실제 구현 코드:**
- [bedrock_guardrails.py (L150-L182)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/bedrock_guardrails.py#L150-L182) — `_BEDROCK_CHECKS_MAX_CONTENT_BLOCKS / _BEDROCK_CHECKS_PII_LOCATION_KEYS / _GROUNDING_SOURCE_TRUSTED_ROLES`: 분할 스캔, PII 위치 제거, grounding 신뢰 역할
- [straiker.py (L111-L176)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/straiker/straiker.py#L111-L176) — `_V3_PROVIDER_BODY_KEYS / _V3_CREDENTIAL_FIELDS`: 전달 필드 allowlist와 자격증명 제거
- [straiker.py (L203-L209)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/straiker/straiker.py#L203-L209) — `_RememberedBlock`: 차단 프롬프트 재전송 시 재차단
- [mcp_security_guardrail.py (L91-L158)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/mcp_security/mcp_security_guardrail.py#L91-L158) — `MCPSecurityGuardrail.async_pre_call_hook / _find_unregistered_mcp_servers`: 미등록 MCP 서버 검출 및 차단
- [presidio.py (L260-L310)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/presidio.py#L260-L310) — `_cut_off_placeholder / _flush_unmaskable_buffer`: 스트림 경계의 잘린 placeholder 처리와 혼합 스트림 투명 전달
- [compresr.py (L276-L283)](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/guardrails/guardrail_hooks/compresr/compresr.py#L276-L283) — `_display_hash`: 인젝션된 retrieve 인자를 로그·대화에 넣기 전 정제

- 📌 **개발자 직접 근거:** bedrock_guardrails.py L152-154: 10블록을 넘는 메시지는 분할해 모두 스캔하며, 잘라내면 사용자가 한도 뒤에 콘텐츠를 숨길 수 있으므로 절대 자르지 않음 / bedrock_guardrails.py L158-160: PII 위치 키를 제거해 로그에서 탐지된 PII 범위를 재구성할 수 없게 함 / bedrock_guardrails.py L178-181: tool/function 결과와 user 콘텐츠는 외부 영향을 받을 수 있어 grounding 소스로 신뢰하지 않음 / straiker.py L113-114: 훅의 요청 dict에는 프록시 상태(deployment의 자격증명)가 섞여 있으므로 명시된 필드만 전달 / compresr.py L277-281: 프롬프트 인젝션된 compresr_retrieve 호출이 거대하거나 제어문자가 섞인 문자열을 넘길 수 있어 정제
- 🧠 **AI 코드 추론:** deny-list 대신 allowlist와 신뢰 역할 집합을 쓰는 것은 새 필드나 새 출처가 기본적으로 신뢰받지 않게 하는 secure-by-default 원칙입니다. / inject_system_message 모드는 차단 대신 모델에게 판단을 위임해, 오탐 비용과 보안 사이의 트레이드오프를 조정합니다. / Presidio의 루프별 세마포어는 여러 이벤트 루프 환경에서 asyncio.Semaphore 공유 오류를 피하면서 외부 분석 서비스 과부하를 막는 설계로 보입니다.
