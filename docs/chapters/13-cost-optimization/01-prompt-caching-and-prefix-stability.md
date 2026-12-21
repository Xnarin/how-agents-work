---
chapter: "13"
chapter_title: "Cost Optimization"
problem_id: "13-01"
title: "프롬프트 캐시 적중률을 극대화하고 캐시 무효화 함정을 피한다"
repos: [aider, lightrag, opencode, swe-agent]
tags: [prompt-caching, cache-breakpoint, cache-invalidation, anthropic, cache-ttl, cost-optimization]
---

# Chapter 13. Cost Optimization — 문제 01. 프롬프트 캐시 적중률을 극대화하고 캐시 무효화 함정을 피한다

> **핵심 질문:** 모델 선택과 캐싱을 어떻게 결정하는가?

## 1. 발생 상황 (Problem Statement)

Prompt Caching은 **바이트 단위로 동일한 프리픽스**가 반복될 때만 적중합니다. 에이전트 루프는 매 턴 "시스템 프롬프트 + 도구 정의 + 고정 컨텍스트(repo map, 문서) + 누적 히스토리 + 새 관측"을 다시 보냅니다. 앞부분이 1바이트만 달라져도 그 지점부터 뒤는 전부 캐시 미스가 되고, 캐시 쓰기 비용까지 다시 냅니다.

실제 운영에서 캐시가 깨지는 전형적인 조건은 다음과 같습니다.

| 발생 조건 | 실제 예시 | 결과 |
|---|---|---|
| **프리픽스 변동** | 시스템 프롬프트에 현재 시각·세션 ID·랜덤 예시를 넣음 | 매 턴 전체 프리픽스 캐시 미스 |
| **히스토리 압축이 앞부분을 바꿈** | "최근 N개 관측만 유지" 같은 슬라이딩 윈도우가 매 턴 경계를 1칸씩 이동 | 히스토리 전체를 매번 다시 캐시 쓰기 |
| **TTL 만료** | 사용자가 5분 넘게 diff를 검토하다 돌아옴 | 다음 요청이 콜드 스타트 |
| **브레이크포인트 오배치** | cache_control 마킹 후 다른 프로세서가 내용을 변경, 또는 브레이크포인트 개수 상한 초과 | 캐시 불일치 또는 요청 거부 |
| **캐시 지역성 분산** | 배치 실행에서 API 키를 라운드로빈으로 순환 | 키마다 캐시가 따로 생겨 적중률 하락 |
| **애플리케이션 레벨 답변 캐시의 낡음** | 문서를 추가·삭제했는데 질의 답변 캐시가 그대로 남음 | 비용은 줄었지만 **틀린 답**을 서빙 |

방치하면 두 가지 장애가 생깁니다. 첫째, 비용이 폭증합니다. 수십만 토큰의 고정 컨텍스트를 매 턴 캐시 없이 보내면 입력 비용이 캐시 적중 대비 수 배에서 10배까지 늘어납니다. 둘째, 정합성이 무너집니다. 캐시를 공격적으로 유지하려다 무효화를 빠뜨리면 낡은 결과가 서빙됩니다.

이 장에서 비교하는 네 레포는 문제를 서로 다른 층위에서 다룹니다.

- **SWE-agent:** 브레이크포인트를 *어디에* 찍는가
- **Aider:** 캐시를 *얼마나 오래* 살려두는가
- **OpenCode:** 압축을 *언제* 해야 캐시를 덜 깨는가
- **LightRAG:** 애플리케이션 캐시를 *어떻게 안전하게 무효화*하는가

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. SWE-agent — 마지막 N개 user/tool 메시지에 롤링 ephemeral 브레이크포인트 + 스레드 고정 API 키

- **동작 흐름:**
  `질의 직전 history_processors 체인 실행 → CacheControlHistoryProcessor.__call__ → reversed(history) 순회 → 모든 entry에 _clear_cache_control → 조건을 만족하는 마지막 last_n_messages개에만 _set_cache_control → (배치 실행 시) choose_api_key가 스레드별 키 고정`

- **핵심 구현 디테일:**
  - **Stateless 재마킹:** 매 질의마다 기존 `cache_control`을 content 리스트 항목과 entry 자체에서 **모두 제거**합니다. 그 뒤 역순으로 순회하면서 다음 세 조건을 모두 만족할 때만 `{'type': 'ephemeral'}`을 붙입니다.
    - `n_tagged < last_n_messages`
    - `role ∈ tagged_roles(['user', 'tool'])`
    - `i_entry >= last_n_messages_offset`
  - **기본값과 권장값:** `last_n_messages = 2`가 기본입니다. 직전 턴에 찍었던 브레이크포인트 지점까지는 캐시 읽기가 되고, 새 지점에 다음 턴용 캐시를 씁니다. 이렇게 두 개의 브레이크포인트가 롤링됩니다. 재샘플링이나 동시 실행 시에는 1을 권장합니다.
  - **포맷 변환과 tool 우회:** `_set_cache_control`은 문자열 content를 `[{'type':'text', ..., 'cache_control'}]` 리스트로 바꿉니다. `role == 'tool'`이면 마킹을 entry 레벨로 옮기는 우회 처리를 합니다.
  - **`LastNObservations.polling = 1`:** 관측 생략 경계를 매 스텝이 아니라 polling 스텝마다만 이동시킵니다. 그래서 유지되는 관측 수가 n ~ n+polling 사이를 오갑니다. 압축 때문에 히스토리 앞부분이 바뀌는 빈도를 낮추는 장치입니다.
  - **`choose_api_key_by_thread = True`:** `threading.current_thread().name`을 `_THREADS_THAT_USED_API_KEYS`에 등록하고, `thread_idx % len(api_keys)`로 키를 고정합니다.

- **실제 구현 코드:**
  - [history_processors.py (L46-L67)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L46-L67) — `_clear_cache_control` / `_set_cache_control`
  - [history_processors.py (L261-L302)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L261-L302) — `CacheControlHistoryProcessor`
  - [history_processors.py (L117-L122)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L117-L122) — `LastNObservations.polling`
  - [models.py (L119-L123)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L119-L123) — `choose_api_key_by_thread`
  - [models.py (L172-L190)](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L172-L190) — `choose_api_key`

- **장점:**
  - 브레이크포인트 2개를 롤링하면 직전 턴까지의 프리픽스 전체를 재사용할 수 있습니다.
  - 압축(`LastNObservations`)과 캐시 마킹이 같은 프로세서 체인 안에서 공존합니다.
  - 다중 키 배치 환경에서도 스레드별 캐시 지역성이 보장됩니다.

- **단점:**
  - Anthropic 형식의 수동 마킹에 특화돼 있습니다.
  - tool 역할 우회 코드처럼 프로바이더 동작 변화에 취약합니다.
  - `LastNObservations`와 같이 쓸 때 polling을 조정하지 않으면 캐시가 계속 깨집니다.
  - 키 수나 스레드 수가 바뀌면 키 매핑이 재배치됩니다.

- **적용하기 좋은 상황:** Claude 계열 모델로 긴 멀티턴 세션을 `run-batch`로 병렬 실행하는 경우.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에는 명시적 언급이 없습니다. 다만 코드 docstring에 다음 근거가 있습니다.
    - `CacheControlHistoryProcessor`: *"Use this when running with anthropic claude."*
    - `last_n_messages`: *"In most cases this should be set to 2 (caching for multi-turn conversations). When resampling and running concurrent instances, you want to set it to 1."*
    - `polling`: *"This is useful for caching, as we want to remove more and more messages, but every time we change the history, we need to cache everything again."*
    - `choose_api_key_by_thread`: *"This ensures that with run-batch, we use the same API key within a single-thread so that prompt caching still works."*
  - 🧠 **AI 코드 추론:**
    - "전부 지우고 다시 붙인다"는 idempotent 설계 덕분에, 앞단 프로세서가 히스토리를 어떻게 변형하든 브레이크포인트 수가 `last_n_messages`를 넘지 않습니다. 이전 마킹 상태를 추적할 필요도 없습니다.
    - `polling`은 압축률과 캐시 적중률의 트레이드오프를 정수 하나로 노출한 장치입니다. polling을 크게 잡으면 경계 이동이 드물어져 캐시가 오래 유지되는 대신, 컨텍스트가 평균적으로 더 길어집니다.
    - 재샘플링이나 동시 실행에서 1을 권장하는 이유는 같은 프리픽스에서 여러 갈래가 동시에 분기하기 때문으로 보입니다. 이때 두 번째 브레이크포인트의 캐시 쓰기는 다른 갈래가 재사용하지 못하는 낭비가 될 가능성이 큽니다.

### 해결 방식 B. Aider — 옵트인 캐시 헤더 + 5분 keepalive ping으로 TTL 만료를 막는 cache warming

- **동작 흐름:**
  `--cache-prompts 또는 main_model.caches_by_default → add_cache_headers 활성화 → (선택) --cache-keepalive-pings N → cache_warming_thread가 5분 간격으로 최대 N회 ping → Coder 전환 시 from_coder.ok_to_warm_cache = False로 이전 워밍 중단 → total_cost / total_tokens 이월 누적`

- **핵심 구현 디테일:**
  - **모델별 캐싱 정책:** `ModelSettings`에 `cache_control: bool = False`, `caches_by_default: bool = False` 필드가 있어 모델마다 캐싱 지원 여부를 선언합니다.
  - **베타 헤더:** Anthropic에는 `ANTHROPIC_BETA_HEADER = 'prompt-caching-2024-07-31,pdfs-2024-09-25'`를 보냅니다.
  - **keepalive:** `--cache-keepalive-pings`는 기본값이 0이라 꺼져 있습니다. 켜면 사용자가 응답을 읽거나 생각하는 동안 캐시 TTL(5분)이 만료되지 않도록 주기적으로 ping을 보냅니다.
  - **워밍 핸드오프:** `Coder.create(from_coder=...)`로 edit format이나 모드를 바꾸면, 이전 Coder의 `ok_to_warm_cache`를 끕니다. 더 이상 쓰지 않는 프리픽스에 ping 비용이 새지 않게 하는 조치입니다.
  - **비용 계측 인프라:** `ModelInfoManager`는 `~/.aider/caches`의 litellm 가격 JSON을 `CACHE_TTL = 60 * 60 * 24`(24시간) 동안 재사용합니다. fetch에 실패하면 `'{}'`를 기록합니다. `OpenRouterModelManager.CACHE_TTL`도 같은 24시간입니다.
  - **모델 분리:** `weak_model`은 커밋 메시지와 채팅 요약을, `editor_model`은 architect 모드의 편집을 맡습니다. 비싼 main 모델의 캐시된 프리픽스를 부수적인 작업으로 오염시키지 않는 효과도 있습니다.

- **실제 구현 코드:**
  - [models.py (L31-L31)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L31-L31) — `ANTHROPIC_BETA_HEADER`
  - [models.py (L127-L150)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L127-L150) — `ModelSettings`
  - [models.py (L161-L247)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L161-L247) — `ModelInfoManager`
  - [args.py (L231-L243)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L231-L243) — `--cache-prompts`, `--cache-keepalive-pings`
  - [args.py (L184-L205)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L184-L205) — `--weak-model` / `--editor-model`
  - [base_coder.py (L113-L116)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L113-L116) — `message_cost` / `add_cache_headers` / `cache_warming_thread`

- **장점:**
  - repo map과 채팅 파일처럼 크고 반복되는 프리픽스를 캐시해 입력 비용을 줄입니다.
  - keepalive ping으로 사용자의 사고 시간(think time) 동안 캐시가 만료되는 문제를 완화합니다.
  - 저비용 작업을 weak model로 오프로딩합니다.

- **단점:**
  - ping 자체가 추가 요청 비용입니다.
  - repo map 갱신(map-refresh)이나 파일 편집으로 프리픽스가 바뀌면 워밍해 둔 캐시가 소용없어집니다.
  - 프로바이더별 캐시 단가 메타데이터가 없으면 비용 계산이 부정확합니다.
  - 가격 정보 fetch에 실패하면 빈 캐시(`'{}'`)가 24시간 유지될 수 있습니다.

- **적용하기 좋은 상황:** 같은 저장소에서 긴 대화형 세션을 이어가며 큰 고정 컨텍스트를 반복 전송하는 Anthropic 계열 사용. 특히 사람이 중간에 오래 머무는 인터랙티브 환경에 맞습니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `args.py` L242 help: *"Number of times to ping at 5min intervals to keep prompt cache warm"*
    - `args.py` L189-190 help: weak model은 *"commit messages and chat history summarization"*에 사용
    - [PR #1397](https://github.com/Aider-AI/aider/pull/1397): 올바른 비용 계산을 위해 `cache_creation_input_token_cost`와 `cache_read_input_token_cost` 메타데이터가 필요하다고 명시
  - 🧠 **AI 코드 추론:**
    - Coder 전환 시 워밍을 끄는 것은 쓰이지 않는 프리픽스에 ping 비용이 계속 나가는 누수를 막기 위한 조치로 보입니다.
    - `'{}'` 폴백은 오프라인 환경에서 매 실행마다 네트워크 타임아웃을 반복하지 않으려는 트레이드오프입니다.
    - keepalive 기본값을 0으로 둔 것은 ping 비용이 확실한 지출인 반면 이득은 사용자의 재방문 여부에 달린 확률적 이득이기 때문에, 판단을 사용자에게 넘긴 것으로 해석됩니다.

### 해결 방식 C. OpenCode — 캐시 수명을 보고 압축 시점을 정하는 스케줄링 + Claude 1M 창 432k 상한

- **동작 흐름:**
  `ClaudeContextCapsPlugin: Claude 패밀리 중 창이 432k를 넘으면 limit.context = 432,000으로 덮어씀 → outputLimit(limit, inputTokens)로 남은 창 기반 출력 한도 계산 → 백그라운드 압축은 최근 응답의 캐시 수명이 CACHE_MARGIN 이상 남았을 때만 시작 → 요약 + 최근 원문으로 새 컨텍스트 재구성`

- **핵심 구현 디테일:**
  - **캐시 수명 기반 스케줄링:** `CACHE_LIFETIME = 5 * 60,000 ms`(5분), `CACHE_MARGIN = 30,000 ms`(30초)입니다. 모델이 `cache.ttl`을 따로 지정하지 않으면, 마지막 사용 후 5분에 캐시가 만료된다고 가정합니다. 최근 응답 기준으로 캐시 수명이 30초 이상 남아 있을 때만 백그라운드 요약을 시작합니다.
  - **창 상한:** `context = 432_000`. 세션이 850k까지 커지도록 두면, 367k 근처에서 압축한 세션보다 스텝당 약 2배의 컨텍스트 비용을 냅니다.
  - **동적 출력 한도:** `outputLimit()`은 `min(catalog_limit, OUTPUT_TOKEN_MAX = 256,000)`와 남은 창 공간 중 작은 값을 고릅니다.
    - 남은 창 = `floor(context * (1 - WINDOW_HEADROOM)) - measured - ceil(estimated * 1.15)`
    - 관련 상수: `WINDOW_HEADROOM = 0.01`, `ESTIMATE_ERROR = 0.15`, `OUTPUT_TOKEN_MIN = 1,024`, `OUTPUT_TOKEN_FALLBACK = 32,000`

- **실제 구현 코드:**
  - [claude-context-caps.ts (L1-L29)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/plugin/provider/claude-context-caps.ts#L1-L29) — `ClaudeContextCapsPlugin`
  - [model-request.ts (L53-L113)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/model-request.ts#L53-L113) — `outputLimit`, `WINDOW_HEADROOM`, `OUTPUT_TOKEN_MAX`, `ESTIMATE_ERROR`
  - [compaction.ts (L161-L164)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L161-L164) — `CACHE_LIFETIME`, `CACHE_MARGIN`

- **장점:**
  - 압축(캐시를 가장 크게 깨는 이벤트)을 캐시 수명과 연동해 불필요한 무효화를 피합니다.
  - 432k 상한으로 스텝당 컨텍스트 비용을 약 절반으로 줄입니다(개발자 주석 근거).

- **단점:**
  - 432k가 하드코딩되어 있어 Anthropic이 기본 압축 임계값을 바꾸면 수동으로 갱신해야 합니다.
  - `ESTIMATE_ERROR` 15%를 넘는 추정 오차가 나면 출력 한도 계산이 틀어질 수 있습니다.
  - `WINDOW_HEADROOM` 1%가 너무 작으면 엄격한 프로바이더가 input+output > window로 요청을 거부할 수 있습니다.

- **적용하기 좋은 상황:** Claude 장기 세션에서 압축과 캐시 적중을 동시에 최적화해야 할 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에는 명시적 언급이 없습니다. 코드 주석에는 다음 근거가 있습니다.
    - `claude-context-caps.ts` L6-L10: *"a session left to grow to the usual 850k pays for about twice the context per step as one compacted near 367k. Anthropic's default for these models is to compact at 367k: a 400k working window, less 20k for the reply and a 13k buffer."*
    - `compaction.ts` L161-L164: *"Prompt caches expire this long after their last use unless the model sets cache.ttl. A background summary starts only while this much of the latest response's cache lifetime is left."*
  - 🧠 **AI 코드 추론:**
    - 432k는 OpenCode의 `RESERVE_SHARE`(15%)를 적용했을 때 367.2k(432k × 0.85)에서 압축이 시작되도록 역산한 값으로 보입니다.
    - 캐시가 살아 있는 동안 요약을 시작하는 이유는 요약 요청 자체가 기존 히스토리 프리픽스를 입력으로 쓰기 때문입니다. 따뜻한 캐시에서 요약을 돌려야 요약 비용도 캐시 읽기 단가로 처리됩니다.
    - `measured`(프로바이더가 보고한 정확한 값)와 `estimated`(새 메시지 추정치)를 분리해 후자에만 1.15를 곱합니다. 신뢰도가 다른 두 수치를 다르게 다루는 설계입니다.

### 해결 방식 D. LightRAG — corpus version 토큰을 캐시 키에 넣어 O(1)로 무효화하고, 추출 캐시는 참조를 먼저 기록

> 주의: LightRAG는 프로바이더 Prompt Caching이 아니라 **애플리케이션 레벨 LLM 응답 캐시**를 다룹니다. 이 장에서 다루는 이유는 "캐시 무효화 함정" 쪽입니다. 프롬프트 캐시를 극대화하는 설계가 같은 원리로 응답 캐시까지 확장될 때, 정합성을 어떻게 지키는지 보여줍니다.

- **동작 흐름:**
  `kg_query/naive_query 검색 전 read_corpus_version() → 토큰을 query 캐시 키에 포함 (읽기 실패 시 답변 캐시 우회) → insert 배치 후 / 문서 삭제 후 / clear 후 write_corpus_version()으로 새 uuid4 토큰 기록 → 기존 키는 도달 불가능해짐`
  - 추출 경로: `캐시 키를 청크의 llm_cache_list에 먼저 upsert·commit → 그다음 save_to_cache로 캐시 행 기록`

- **핵심 구현 디테일:**
  - **버전 토큰:** `<workspace>/corpus_version`이 `CONFIG_KEY_REGISTRY`에 `{token: uuid4 hex}` 형태로 저장됩니다.
  - **선택적 버전 적용:** keywords 캐시에는 버전을 붙이지 않습니다. 코퍼스가 바뀌어도 키워드 추출 결과는 계속 재사용됩니다.
  - **키 정규화:** `response_type_not_blank` 검증기는 공백 문자열만 거부하고, 정상 값은 **원형 그대로** 반환합니다. REST와 SDK가 같은 캐시 키를 만들게 하기 위해서입니다. 입력 정규화가 키를 바꾸는 미묘한 캐시 미스를 막습니다.
  - **비용 근거:** `DEFAULT_MAX_GLEANING = 1`이므로, 쓰기 순서를 뒤집어 생기는 추가 upsert 비용이 작습니다.

- **실제 구현 코드:**
  - [query_routes.py (L211-L220)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/api/routers/query_routes.py#L211-L220) — `QueryRequest.response_type_not_blank`
  - [constants.py (L25-L27)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L25-L27) — `DEFAULT_MAX_GLEANING`

- **장점:**
  - 무효화 비용이 O(1)입니다. 캐시 행을 스캔하거나 삭제할 필요가 없습니다.
  - 질의에만 의존하는 keywords 캐시는 계속 적중합니다.
  - 쓰기 순서를 바꿔 고아 행이 생기는 창(window) 자체를 없앴습니다.

- **단점:**
  - 아무 삽입이나 일어나도 워크스페이스 전체의 답변 캐시가 무효화됩니다(거친 입도).
  - 도달 불가능해진 행이 저장소에 계속 쌓입니다.
  - 추출 경로마다 청크당 upsert가 한 번 더 발생합니다.
  - 버전 쓰기가 실패하면 낡은 답변이 계속 서빙될 수 있습니다.

- **적용하기 좋은 상황:** 문서가 자주 추가·삭제되지만 동일 질의가 반복되는 서비스.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - [PR #4875](https://github.com/HKUDS/LightRAG/pull/4875): 이전 답변을 ingestion 경로에서 스캔·삭제하는 대신 도달 불가능하게 만듦
    - [PR #3916](https://github.com/HKUDS/LightRAG/pull/3916): 남는 상태가 "도달 불가능한 행(해로움)"에서 "dangling reference(무해함)"로 바뀜
    - `query_routes.py` 주석: 공백이 아닌 값은 원형 그대로 반환해 REST와 SDK가 같은 answer-cache key를 만들고, 기존 엔트리가 계속 적중하도록 함
  - 🧠 **AI 코드 추론:**
    - 버전 토큰 방식은 무효화를 "삭제" 문제에서 "키 공간 전환" 문제로 바꿉니다. 분산 백엔드(Mongo, PostgreSQL 등)에서도 단일 키 쓰기 하나로 원자성을 확보할 수 있습니다.
    - keywords 캐시를 버전에서 뺀 것은 "이 캐시 엔트리가 실제로 무엇에 의존하는가"를 기준으로 키를 설계한 결과입니다. 의존성이 적은 캐시는 무효화 범위에서 제외해 적중률을 지킵니다.

## 3. Issue · PR 의사결정 과정 추적

### 3-1. LightRAG: 답변 캐시 무효화 (PR #4875)

```mermaid
flowchart LR
  A["문제: 답변 캐시 키에 코퍼스 정보 없음"] --> B["한계: insert/delete 후에도 낡은 답변 적중"]
  B --> C["대안: ingestion 경로에서 캐시 스캔·삭제 vs 버전 토큰"]
  C --> D["채택 PR #4875: workspace별 corpus_version을 키에 포함"]
  D --> E["남은 한계: 버전 쓰기 실패 시 ERROR + 수동 clear, workspace drop은 행을 건드리지 않음"]
```

- **[PR #4875 — Invalidate query-answer cache with a per-workspace corpus version](https://github.com/HKUDS/LightRAG/pull/4875)**
  - 📌 **개발자 직접 근거:**
    - 문제: 답변 캐시 키에 코퍼스 정보가 없어, 삽입이나 삭제 후에도 캐시된 답변이 살아 있었습니다.
    - 결정: 스캔·삭제 대신 버전 토큰을 키에 포함하고 변경 시 교체합니다. keywords 행은 버전을 붙이지 않습니다.
    - 한계: 버전 쓰기 실패는 작업 결과를 바꾸지 않고 ERROR 로그와 수동 clear 안내만 남깁니다. workspace drop은 해당 행을 건드리지 않습니다.
  - 🧠 **AI 코드 추론:** 버전 쓰기 실패를 작업 실패로 처리하지 않은 것은 "ingestion 가용성 > 캐시 신선도"라는 우선순위 선택입니다. 프로덕션에서는 이 ERROR를 알람으로 연결해야 합니다.

### 3-2. LightRAG: 추출 캐시 쓰기 순서 (PR #3916)

```mermaid
flowchart LR
  A["문제: 캐시 행 먼저 쓰고 참조를 나중에 붙임"] --> B["한계: 예외·강제종료 시 고아 행, delete_llm_cache 후에도 잔존"]
  B --> C["대안 논의: 순서 역전은 #3833에서 비용 문제로 보류"]
  C --> D["채택 PR #3916: 참조 먼저 upsert·commit 후 행 기록"]
  D --> E["남은 한계: dangling reference는 남지만 모든 reader가 허용"]
```

- **[PR #3916 — fix(extraction): attach a cache key to its chunk before writing the row](https://github.com/HKUDS/LightRAG/pull/3916)**
  - 📌 **개발자 직접 근거:**
    - 문제: 형제 청크 예외, 강제 종료, attach 실패가 일어나면 고아 행이 남아 `delete_llm_cache` 후에도 문서 일부가 남아 있었습니다.
    - 결정: "참조를 항상 먼저 기록하고 먼저 commit"하도록 불변식을 바꿨습니다. 이전에 #3833에서 비용 문제로 미뤄졌지만, `MAX_GLEANING=1`이라 추가 비용이 작다고 판단해 채택했습니다.
  - 🧠 **AI 코드 추론:** 2단계 쓰기에서 실패했을 때 남는 상태를 "해로운 것"에서 "무해한 것"으로 바꾸는 쓰기 순서 설계입니다. 트랜잭션 없이 정합성을 얻는 고전적 기법이며, 비용 판단의 근거가 상수(`DEFAULT_MAX_GLEANING`)에 묶여 있습니다. 따라서 이 상수를 올리면 결정을 다시 검토해야 합니다.

### 3-3. Aider: OpenRouter 캐싱 활성화 (PR #1397)

```mermaid
flowchart LR
  A["문제: OpenRouter Sonnet-3.5 캐싱 비활성 + 불필요한 beta 헤더"] --> B["한계: 같은 모델인데 경로에 따라 비용 차이"]
  B --> C["결정: OpenRouter 캐싱 활성화, GA된 8k output 베타 헤더 제거"]
  C --> D["채택 PR #1397"]
  D --> E["남은 한계: cache_creation/cache_read 단가 메타데이터를 사용자가 제공해야 비용 계산이 정확"]
```

- **[PR #1397 — Enable prompt caching for OpenRouter](https://github.com/Aider-AI/aider/pull/1397)**
  - 📌 **개발자 직접 근거:** OpenRouter Sonnet-3.5의 캐싱을 활성화하고, GA가 된 8k output 베타 헤더와 OpenRouter용 헤더를 제거했습니다. 정확한 비용 계산에는 `.aider.model.metadata.json`에 `cache_creation_input_token_cost`와 `cache_read_input_token_cost`가 필요하다고 제시했습니다.
  - 🧠 **AI 코드 추론:** 캐시를 "켜는 것"과 캐시 효과를 "측정하는 것"은 별개의 문제입니다. 단가 메타데이터가 없으면 적중률 개선을 비용 지표로 검증할 수 없습니다.

### 3-4. SWE-agent / OpenCode: PR 데이터 부족

수집된 PR/Issue 데이터에는 명시적 언급이 없습니다. 두 레포의 근거는 위의 docstring과 주석이 전부입니다. 추가로 조사할 키워드를 제안합니다.

- **SWE-agent:** `cache_control`, `CacheControlHistoryProcessor`, `polling`, `api key thread`, `tool role cache bug`
- **OpenCode:** `claude-context-caps`, `432k`, `CACHE_MARGIN`, `background compaction`, `cache.ttl`, `WINDOW_HEADROOM`

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | SWE-agent | Aider | OpenCode | LightRAG |
|---|---|---|---|---|
| 핵심 메커니즘 | 마지막 N개 user/tool에 롤링 ephemeral 브레이크포인트, 스레드별 키 고정 | 캐시 헤더 옵트인 + keepalive ping | 캐시 수명 기반 압축 스케줄링 + 창 상한 | 버전 토큰 키 + 참조 우선 쓰기 |
| 판단 기준 / 트리거 | 매 질의 시 `last_n_messages=2`, `tagged_roles`, `polling` | `--cache-keepalive-pings N`, 5분 간격 | 캐시 잔여 수명 ≥ `CACHE_MARGIN`(30s), 창 > 432k | insert/delete/clear 이벤트 |
| 처리 시점 | 질의 직전 (history processor) | 세션 유휴 중 (백그라운드 스레드) | 압축 시작 판단 시 | 쓰기 직후 / 질의 시 키 생성 |
| 원본 재참조 가능 여부 | 히스토리 원본 유지, 마킹만 변경 | 원본 그대로 재전송 | 요약 후에는 원문 일부만 유지 | 옛 캐시 행은 남지만 도달 불가 |
| 추가 LLM 호출 비용 | 없음 (캐시 쓰기 가산만) | ping마다 요청 비용 발생 | 요약 호출 1회 (따뜻한 캐시 위에서) | 없음, 추출 시 DB upsert 1회 추가 |
| 예상 위험 / 실패 모드 | 프로세서 순서 오류, tool 우회 의존, 키·스레드 수 변경 시 재배치 | ping 낭비, map-refresh로 프리픽스 변경, 가격 `'{}'` 24h 고착 | 하드코딩 상한의 노후화, 추정 오차, 1% headroom 부족 | 버전 쓰기 실패 시 낡은 답변, 거친 무효화 입도, 쓰레기 행 누적 |

**아키텍처 선택 가이드 (If-Then):**

1. **If** 에이전트가 자동 루프로 빠르게 턴을 돌고 히스토리가 단조 증가한다면,
   **Then** SWE-agent 방식(롤링 브레이크포인트 2개)이 기본값입니다. 압축을 같이 쓴다면 `polling` 같은 경계 이동 지연 장치를 반드시 함께 둡니다.

2. **If** 사람이 루프에 끼어 턴 간격이 TTL(5분)을 자주 넘고 고정 프리픽스(repo map, 문서)가 크다면,
   **Then** Aider식 keepalive를 검토합니다. 다음 조건이 성립할 때만 켭니다.
   - (ping 비용 × 예상 ping 수) < (프리픽스 크기 × 캐시 쓰기 재지출 × 재방문 확률)

3. **If** 세션이 길어 압축이 불가피하다면,
   **Then** OpenCode처럼 압축을 캐시가 따뜻할 때만 실행합니다. 압축 직후에는 새 프리픽스가 캐시 쓰기를 한 번 치르는데, 이 비용을 감안해 압축 빈도를 최소화합니다.

4. **If** 프로바이더 캐시와 별도로 애플리케이션 응답 캐시를 둔다면,
   **Then** LightRAG처럼 의존 데이터의 버전을 키에 넣습니다. 의존성이 없는 캐시(keywords)는 버전에서 제외합니다.

5. **하이브리드:** 대부분의 프로덕션 에이전트에는 다음 조합이 적합합니다.
   - 레이어 1: 정적 프리픽스 고정 (시스템 프롬프트, 도구 정의에서 동적 값 제거)
   - 레이어 2: SWE-agent식 롤링 브레이크포인트
   - 레이어 3: OpenCode식 캐시 인지 압축
   - 레이어 4: 멀티키 배치라면 스레드/세션별 키 고정
   - 레이어 5: 응답 캐시에는 버전 키

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오: RCA(장애 원인 분석) 에이전트**

- 시스템 프롬프트(약 3k 토큰), 도구 정의, 서비스 토폴로지와 런북 문서(약 40k 토큰)가 고정 프리픽스입니다.
- 이후 로그 검색, 메트릭 조회 같은 도구 관측이 누적되며 세션당 평균 25턴을 돕니다.
- 야간에는 과거 장애 300건을 재분석하는 배치를 다중 API 키로 병렬 실행합니다.
- 주간에는 온콜 엔지니어가 중간 결과를 읽느라 턴 간격이 3~10분입니다.

**비교 실험군 설계:**

| 실험군 | 구성 |
|---|---|
| **Baseline (A)** | 캐싱 없음. 시스템 프롬프트에 `현재 시각: {now}`가 들어간 기존 구현. API 키는 라운드로빈. |
| **후보 B (SWE-agent식)** | 시스템 프롬프트에서 동적 값을 제거해 마지막 user 메시지로 이동. 마지막 2개 user/tool 메시지에 롤링 ephemeral 브레이크포인트. 관측 압축에 `polling=5`. 배치는 스레드별 키 고정. |
| **후보 C (Aider + OpenCode식)** | 고정 프리픽스(런북)에 단일 브레이크포인트. 인터랙티브 세션에 keepalive ping 최대 3회. 압축은 캐시 잔여 수명 ≥ 30s일 때만. |
| **하이브리드 (D)** | B + C에 더해, 동일 장애 ID 재질의용 응답 캐시를 런북 문서 버전 토큰으로 키잉 (LightRAG식). |

**측정 지표:**

- `cache_read_tokens / total_input_tokens` (캐시 적중률)
- `cache_creation_tokens` 누적 (재쓰기 낭비)
- 세션당 비용 (캐시 단가 메타데이터를 반드시 입력해 계산)
- p95 첫 토큰 지연
- RCA 정답률 (사후 확정된 원인과의 일치)
- 낡은 응답 서빙 건수 (런북 개정 후 옛 답변 반환)

**검증 가설 (반증 가능 형태):**

| 가설 | 내용 | 반증 조건 |
|---|---|---|
| **H1** | 배치 모드에서 B의 캐시 적중률이 A 대비 60%p 이상 높고, 세션당 비용은 50% 이상 낮다. | 적중률 개선이 30%p 미만이면 기각. 이 경우 브레이크포인트 배치보다 프리픽스 변동(동적 값 잔존)이 지배 요인이므로 프리픽스 diff 로깅으로 원인을 추적합니다. |
| **H2** | `polling=5`는 `polling=1` 대비 `cache_creation_tokens`를 40% 이상 줄이면서 RCA 정답률 하락이 2%p 이내다. | 정답률이 2%p 넘게 떨어지면 기각합니다. |
| **H3** | 인터랙티브 모드에서 C의 keepalive는 "턴 간격 > 5분" 세션의 비용을 줄인다. | ping 비용 합이 절감된 캐시 재쓰기 비용보다 크면 기각합니다. 이 경우 ping 최대 횟수를 1로 낮추거나 끕니다. |
| **H4** | D의 버전 키 응답 캐시는 런북 개정 후 낡은 응답 서빙 0건을 유지한다. | 버전 쓰기 실패를 주입하는 카오스 테스트에서 1건이라도 낡은 응답이 나오면 기각합니다. 기각 시 실패 시 캐시 우회(fail-open이 아닌 bypass) 로직을 추가합니다. |
| **H5** | 다중 키 배치에서 스레드 고정을 끄면 적중률이 키 수(k)에 반비례해 떨어진다. | 차이가 없으면 해당 프로바이더는 키 단위가 아니라 조직 단위로 캐시 를 공유한다고 판단합니다. 이 경우 키 고정 로직을 제거해 부하 분산을 우선합니다. |

**실험 운영 원칙:**

- **동일 입력 고정:** 네 실험군은 같은 장애 300건을 같은 순서로 재생합니다. 인터랙티브 모드는 실제 온콜 로그에서 추출한 턴 간격 분포(3~10분)를 리플레이해 사람의 사고 시간을 재현합니다.
- **프리픽스 해시 로깅:** 매 요청마다 "브레이크포인트 직전까지의 직렬화된 바이트"의 해시를 기록합니다. 캐시 미스가 났을 때 해시가 바뀌었는지(프리픽스 변동), 같은데 미스인지(TTL 만료나 키 분산)를 구분할 수 있어야 H1과 H5의 기각 원인을 해석할 수 있습니다.
- **비용은 단가 메타데이터로만 계산:** 📌 Aider [PR #1397](https://github.com/Aider-AI/aider/pull/1397)이 지적한 대로 `cache_creation_input_token_cost`와 `cache_read_input_token_cost`가 없으면 적중률 개선이 비용 지표에 반영되지 않습니다. 실험 시작 전에 단가 테이블을 고정하고, 실험 기간 중 가격 변경이 있으면 해당 구간을 분리합니다.
- **품질 가드레일 우선:** RCA 정답률이 Baseline 대비 2%p 넘게 떨어지는 실험군은 비용 절감 폭과 관계없이 채택 후보에서 제외합니다.

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

**① 하이브리드 구성에서 브레이크포인트끼리 충돌**

- 🧠 **AI 코드 추론:** SWE-agent의 [`_clear_cache_control`](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L46-L67)은 히스토리의 **모든 entry**에서 마킹을 지웁니다. 후보 C/D처럼 런북 같은 고정 프리픽스에 별도 브레이크포인트를 두면 위험합니다. 그 마킹이 히스토리 entry 안에 있으면 롤링 프로세서가 매 턴 지워버립니다. 고정 프리픽스 마킹이 사라져도 롤링 브레이크포인트가 프리픽스를 덮으므로 당장 적중률은 유지됩니다. 하지만 히스토리가 길어져 프리픽스가 한 번에 재사용 가능한 범위 밖으로 밀려나면, 고정 프리픽스만 따로 살려두는 안전망이 사라집니다.
- 반대로 고정 브레이크포인트와 롤링 2개, 도구 정의 마킹을 모두 살려두면 프로바이더의 브레이크포인트 개수 상한을 넘을 수 있습니다. 1장 표의 "요청 거부" 사례가 여기에 해당합니다.
- **대응:** 고정 마킹은 롤링 프로세서가 건드리지 않는 레이어(system 블록 또는 tools)에 두고, 롤링 대상 역할(`tagged_roles`)과 겹치지 않게 분리합니다. 요청 직전에 브레이크포인트 총개수를 세는 assert를 둡니다.

**② 직렬화 비결정성으로 인한 "보이지 않는" 프리픽스 변동**

- 🧠 **AI 코드 추론:** 문자열로는 같은 내용이어도 도구 정의의 JSON 키 순서, 플러그인 로드 순서에 따른 도구 목록 순서, 파일 목록의 정렬 기준(mtime vs 이름) 같은 차이가 있으면 바이트가 달라집니다. 동적 값(시각, 세션 ID)을 제거했는데도 H1이 기각된다면 가장 먼저 의심할 지점입니다.
- LightRAG의 [`response_type_not_blank`](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/api/routers/query_routes.py#L211-L220)가 정상 값을 **원형 그대로** 반환하도록 한 것도 같은 문제의 응답 캐시 버전입니다. 📌 개발자 주석은 REST와 SDK가 같은 키를 만들어야 기존 엔트리가 계속 적중한다고 밝힙니다. 정규화 로직 하나를 바꾸는 순간 기존 캐시 전체가 사실상 무효화됩니다.

**③ 동시 시작 요청의 캐시 경합**

- 🧠 **AI 코드 추론:** 배치에서 같은 프리픽스를 가진 요청 여러 개가 동시에 출발하면 위험합니다. 첫 요청의 캐시 쓰기가 반영되기 전이라 모두 미스가 나고, 모두 캐시 쓰기 비용을 냅니다. SWE-agent가 동시 실행 시 `last_n_messages=1`을 권장하는 것도(📌 docstring) 분기 상황에서 브레이크포인트를 줄이는 방향입니다. 하지만 첫 요청의 워밍 자체는 해결하지 못합니다.
- **대응:** 공통 프리픽스를 가진 작업은 첫 1건을 먼저 보내 캐시를 쓴 뒤 나머지를 팬아웃(fan-out)하는 "프라이밍 요청" 단계를 둡니다.

**④ TTL 가정의 노후화**

- OpenCode의 [`CACHE_LIFETIME`](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L161-L164)은 모델이 `cache.ttl`을 지정하지 않으면 5분을 가정합니다. Aider의 ping 간격도 5분에 묶여 있습니다(📌 `args.py` help).
- 🧠 **AI 코드 추론:** 더 긴 TTL 옵션을 쓰거나 프로바이더가 기본 TTL을 바꾸는 경우를 생각해 봅시다. 이때 5분 가정은 불필요한 ping을 보내거나, 캐시가 이미 만료됐는데도 "따뜻하다"고 판단해 차가운 캐시 위에서 요약을 돌리게 만듭니다. TTL은 상수가 아니라 모델 메타데이터로 다뤄야 합니다.

**⑤ 압축 직후의 재워밍 비용과 응답 캐시의 거친 무효화**

- 압축은 프리픽스를 새로 만들기 때문에, 직후 첫 요청은 반드시 캐시 쓰기를 치릅니다. OpenCode는 압축 *시작* 시점을 캐시 인지형으로 만들었지만, 압축 *이후*의 재쓰기 비용은 피할 수 없습니다.
- LightRAG 방식에서는 📌 [PR #4875](https://github.com/HKUDS/LightRAG/pull/4875) 기준으로 워크스페이스 단위 버전 하나가 모든 답변을 무효화합니다. RCA 시나리오처럼 런북 한 장을 고쳤는데 무관한 서비스의 답변 캐시까지 전부 날아가는 상황이 생깁니다. 입도를 높이려면 버전을 문서 컬렉션이나 서비스 단위로 쪼개야 하지만, 그만큼 "이 답변이 어떤 컬렉션에 의존하는가"를 정확히 추적해야 하는 부담이 생깁니다.

### 6-2. 프로덕션 체크리스트

| # | 점검 항목 | 통과 기준 | 근거 |
|---|---|---|---|
| 1 | **프리픽스 안정성 회귀 테스트** | 같은 세션 상태로 요청을 두 번 직렬화했을 때 브레이크포인트 직전까지 바이트 해시가 동일. CI에서 시스템 프롬프트·도구 정의 변경 시 자동 실행 | 🧠 6-1 ②, 1장 "프리픽스 변동" |
| 2 | **브레이크포인트 개수·위치 assert** | 요청 직전 `cache_control` 총개수 ≤ 프로바이더 상한, 마킹 이후 내용을 변경하는 프로세서가 없음(마킹 프로세서가 체인의 마지막) | 📌 SWE-agent [`CacheControlHistoryProcessor`](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L261-L302) docstring, 🧠 6-1 ① |
| 3 | **캐시 지표의 비용 환산 가능성** | `cache_read`/`cache_creation` 토큰이 요청별로 기록되고, 모델별 캐시 단가 메타데이터가 비어 있지 않음. 가격 fetch 실패(`'{}'`) 시 경고 | 📌 Aider [PR #1397](https://github.com/Aider-AI/aider/pull/1397), [`ModelInfoManager`](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L161-L247) |
| 4 | **멀티키 지역성** | 배치에서 세션(또는 스레드)과 API 키의 매핑이 실행 중 고정. 워커 수 변경 시 재매핑 영향 범위를 로그로 확인 | 📌 SWE-agent [`choose_api_key`](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L172-L190) |
| 5 | **응답 캐시 무효화 실패의 알람화** | 버전 토큰 쓰기 실패가 ERROR 로그로 끝나지 않고 알람으로 연결. 버전 읽기 실패 시 답변 캐시 우회 경로가 테스트로 보장됨 | 📌 LightRAG [PR #4875](https://github.com/HKUDS/LightRAG/pull/4875) 한계 서술, 🧠 H4 |

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "SWE-agent는 왜 매 턴 브레이크포인트를 전부 지우고 다시 붙입니까? 이전 턴 마킹을 기억했다가 새 위치만 추가하는 편이 효율적이지 않나요?"

**모범 사고 흐름:**

1. **비용 차원 재정의:** 마킹을 지우고 붙이는 연산은 히스토리 길이에 선형인 로컬 CPU 작업이라 LLM 호출 비용 대비 무시할 수준입니다. 실제로 비싼 것은 **잘못된 마킹이 일으키는 캐시 미스나 요청 거부**입니다.
2. **상태 추적형의 실패 모드:** 앞단 프로세서(`LastNObservations` 등)가 히스토리를 자르거나 바꾸면 "이전 마킹 위치"가 더 이상 같은 메시지를 가리키지 않습니다. 그러면 마킹이 누적돼 상한을 넘거나, 지워진 메시지를 가리키는 상태가 됩니다.
3. **Idempotent 설계의 이점:** 🧠 매번 전부 지우고 역순으로 `last_n_messages`개만 붙이면 입력 히스토리가 무엇이든 출력은 같은 규칙을 만족합니다. 테스트는 "출력의 마킹 개수와 위치"만 검증하면 됩니다.
4. **트레이드오프 정리:** 대신 이 프로세서가 체인의 마지막에 있어야 한다는 **순서 의존성**이 생깁니다. 또한 다른 의도로 붙인 마킹(고정 프리픽스용)까지 지워버립니다(6-1 ①). "결정적 출력 + 단순한 검증"을 얻고 "마킹 소유권 분리"를 포기한 선택이라고 답하면 시니어다운 답변이 됩니다.

### Q2. "keepalive ping은 언제 돈을 아끼고, 언제 돈을 버립니까? 기본값을 켜두지 않은 이유를 설명해 보세요."

**모범 사고 흐름:**

1. **손익분기 수식화:** 아낀 비용은 대략 `P(재방문 | TTL 내 미복귀) × 프리픽스 토큰 × (캐시 쓰기 단가 − 캐시 읽기 단가)`이고, 쓴 비용은 `실제 보낸 ping 수 × ping 1회 비용`입니다. ping도 프리픽스를 캐시 읽기로 다시 보내므로 공짜가 아닙니다.
2. **확률 변수의 존재:** 사용자가 돌아오지 않거나, 돌아와서 파일을 편집하거나 repo map이 갱신되면 워밍한 프리픽스는 쓸모가 없습니다. 이때 ping 비용은 전액 손실입니다.
3. **설계 근거:** 📌 Aider는 `--cache-keepalive-pings` 기본값을 0으로 두고, help에 "5분 간격으로 N회 ping"이라고만 명시합니다. 🧠 확실한 지출과 확률적 이득 사이의 판단을 사용 패턴을 아는 사용자에게 넘긴 것으로 해석됩니다. Coder 전환 시 `ok_to_warm_cache = False`로 이전 워밍을 끄는 것도 "확실히 쓰이지 않는 프리픽스"에 대한 손실을 차단하는 장치입니다.
4. **꼬리 대응:** "그럼 자동으로 켜려면?"이라는 질문에는 세션별 재방문률과 평균 유휴 시간을 측정해, 손익분기를 넘는 사용자에게만 적응형으로 ping 횟수를 정한다고 답합니다. H3이 바로 이 검증입니다.

### Q3. "히스토리 압축과 프롬프트 캐시는 본질적으로 충돌합니다. SWE-agent의 `polling`과 OpenCode의 캐시 인지 스케줄링 중 무엇을 택하겠습니까?"

**모범 사고 흐름:**

1. **충돌의 본질:** 압축은 프리픽스를 바꾸고, 바뀐 지점 이후는 전부 캐시 쓰기를 다시 해야 합니다. 그래서 질문은 결국 "얼마나 자주"와 "언제"로 나뉩니다.
2. **두 방식은 축이 다름:**
   - SWE-agent `polling`은 **빈도**를 제어합니다. 경계를 polling 스텝마다만 옮겨 무효화 횟수를 1/polling로 줄이는 대신, 평균 컨텍스트가 길어집니다(📌 docstring: *"every time we change the history, we need to cache everything again"*).
   - OpenCode `CACHE_MARGIN`은 **타이밍**을 제어합니다. 압축 요청 자체가 따뜻한 캐시 위에서 캐시 읽기 단가로 처리되도록 합니다(📌 `compaction.ts` 주석).
3. **결론:** 둘은 배타적이지 않으므로 함께 씁니다. 빠른 자동 루프에서는 턴 간격이 짧아 타이밍 제약이 거의 항상 만족되므로 `polling`이 지배적입니다. 사람이 끼는 루프에서는 TTL 만료가 잦으므로 타이밍 제약이 더 중요합니다.
4. **함정 지적:** 🧠 OpenCode의 432k 상한처럼 "압축 임계를 낮추면 스텝당 비용이 줄어든다"는 논리(📌 `claude-context-caps.ts` 주석: 850k 세션이 367k 근처 압축 세션보다 스텝당 약 2배 비용)는 압축 후 재워밍 비용과 요약 품질 손실을 함께 봐야 완성됩니다. 임계를 너무 낮추면 압축이 잦아져 캐시 쓰기가 반복되고, 정보 손실로 정답률이 떨어집니다. H2처럼 비용과 품질을 같이 가드레일로 두는 실험이 필요하다고 답합니다.

### Q4. "애플리케이션 응답 캐시의 무효화를 TTL, 버전 토큰, 정밀 의존성 추적 중 무엇으로 하겠습니까? 버전 쓰기가 실패하면요?"

**모범 사고 흐름:**

1. **세 전략의 축:**
   - **TTL:** 구현은 가장 쉽지만, TTL 안에서는 낡은 답을 허용하는 확률적 정합성입니다.
   - **버전 토큰:** 무효화가 O(1) 단일 키 쓰기라 분산 백엔드에서도 원자적입니다. 대신 입도가 거칠어 무관한 답변까지 날아갑니다.
   - **정밀 의존성 추적:** 답변별로 의존 문서를 기록해 해당 답변만 무효화합니다. 적중률은 가장 높지만, 의존성 기록 누락이 곧 정합성 버그가 됩니다.
2. **LightRAG의 선택:** 📌 [PR #4875](https://github.com/HKUDS/LightRAG/pull/4875)는 ingestion 경로에서 스캔·삭제하는 대신 버전 토큰으로 기존 키를 도달 불가능하게 만들었습니다. 의존성이 없는 keywords 캐시는 버전에서 제외했습니다. 🧠 "정확성은 버전으로 보장하고, 적중률은 의존성 분석으로 부분 회복한다"는 절충입니다.
3. **실패 처리의 우선순위:** 📌 버전 쓰기 실패는 작업을 실패시키지 않고 ERROR와 수동 clear 안내만 남깁니다. 🧠 이는 ingestion 가용성을 캐시 신선도보다 우선한 것입니다. 정확성이 중요한 도메인(RCA, 의료, 금융)이라면 실패 시 **해당 워크스페이스의 답변 캐시를 우회(bypass)** 하는 쪽으로 바꾸겠다고 답합니다. 비용이 잠시 늘더라도 틀린 답을 서빙하지 않기 위해서입니다. 버전 *읽기* 실패 시 답변 캐시를 우회하는 경로가 이미 있으므로, 쓰기 실패 시 "다음 읽기를 강제로 실패시키는" 플래그를 두는 식으로 같은 경로를 재사용할 수 있습니다.
4. **연결 질문 대비:** "쓰기 순서는요?"라는 질문에는 📌 [PR #3916](https://github.com/HKUDS/LightRAG/pull/3916)을 듭니다. 참조를 먼저 commit하면 실패 시 남는 상태가 해로운 고아 행이 아니라 무해한 dangling reference가 됩니다. 이 결정의 비용 근거가 `DEFAULT_MAX_GLEANING = 1`이라는 상수에 묶여 있으므로, 상수를 올리면 결정을 재검토해야 한다는 점까지 짚으면 트레이드오프를 끝까지 추적한 답변이 됩니다.
