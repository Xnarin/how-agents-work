---
chapter: "13"
chapter_title: "Cost Optimization"
problem_id: "13-02"
title: "작업 단계별로 경량/고성능 모델을 라우팅하고 실시간 비용을 추적한다"
repos: [gpt-researcher, aider, graphrag, langfuse]
tags: [model-routing, cost-tracking, token-accounting, prompt-caching, llm-cache, observability]
---

# Chapter 13. Cost Optimization — 문제 02. 작업 단계별로 경량/고성능 모델을 라우팅하고 실시간 비용을 추적한다

> **핵심 질문:** 모델 선택과 캐싱을 어떻게 결정하는가?

## 1. 발생 상황 (Problem Statement)

에이전트 하나는 대개 여러 성격의 LLM 호출을 섞어서 실행합니다.

- **리서치 에이전트:** 계획 수립 → 검색 쿼리 생성 → 수십 개 페이지 스크랩 → 압축 → 리포트 작성
- **코딩 에이전트:** 편집 계획 → 실제 diff 생성 → 커밋 메시지 작성 → 대화 히스토리 요약
- **GraphRAG 인덱싱:** 수천 개 청크마다 엔티티 추출 → 커뮤니티 리포트 생성 → 임베딩

이 호출을 모두 최고가 모델 하나로 돌리면 다음 문제가 연쇄로 생깁니다.

1. **비용 폭증:** 커밋 메시지나 대화 요약처럼 추론이 거의 필요 없는 호출이 전체 호출 수의 상당 부분을 차지합니다. 이런 호출도 frontier 모델 단가로 과금됩니다.
2. **비용의 블랙박스화:** 총액만 보이고 어느 단계가 비싼지 모르면 최적화 대상을 고를 수 없습니다. "작성 단계가 비싸다"고 짐작했는데, 실제로는 sub-query마다 반복되는 도구 호출이나 임베딩이 지배적일 수 있습니다.
3. **계측 오차:** 프롬프트 캐시가 도입되면 입력 토큰이 일반 입력, 캐시 쓰기(5분/1시간 TTL 등), 캐시 읽기로 나뉘고 단가도 모두 다릅니다. 이를 구분하지 않고 "input_tokens × 단가"로 계산하면 캐시 ROI를 과대 또는 과소평가합니다. 캐시 쓰기를 aggregate 값과 세부 값에서 두 번 세는 이중 과금 집계도 흔한 실수입니다.
4. **설정 실수로 인한 과금 사고:** 기본값이 유료 API를 가리키면, 사용자가 다른 provider를 설정했는데도 의도치 않은 API 한도가 소진될 수 있습니다. 실제 사례는 GPT Researcher PR #1019입니다.

따라서 이 문제는 "모델을 싼 걸로 바꾼다"가 아닙니다. 다음 세 가지를 함께 설계하는 문제입니다.

- **역할별 모델 분리(라우팅)**
- **호출 단위 비용 계측(누적·분해)**
- **캐시를 고려한 정확한 단가 적용**

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. GPT Researcher — "strategic/smart 역할 분리 + 모든 호출에 cost_callback + 조건부 임베딩"

- **동작 흐름:** `GPTResearcher.__init__ (research_costs=0.0, step_costs={}, _current_step='general')` → `choose_agent / plan_research_outline / generate_search_queries에 cost_callback=add_costs 전달` → `strategic_llm_model이 계획·sub-query 분해, smart_llm_model이 폴백·일반 작성` → `_resolve_mcp_strategy로 MCP 실행 범위 결정` → `ContextCompressor.async_get_context가 임베딩 호출 여부를 조건부 결정 + estimate_embedding_cost를 cost_callback으로 기록` → `총액 research_costs + 단계별 step_costs 누적`

- **핵심 구현 디테일:**
  - **비용 누적 구조:** `research_costs`(float 총액)와 `step_costs: dict[str, float]`를 함께 유지합니다. 키는 `_current_step`이고 기본값은 `'general'`입니다. LLM 호출과 임베딩 호출이 모두 같은 `add_costs` 콜백을 통과하므로 비용 원장(ledger)이 한 곳으로 모입니다.
  - **모델 라우팅:** `cfg.strategic_llm_model`과 `cfg.smart_llm_model`을 설정으로 분리했습니다. 추론 난이도를 런타임에 판단하는 방식이 아니라 **단계별 정적 할당**입니다.
  - **MCP 비용 다이얼 `mcp_strategy`:** 세 가지 값이 있습니다.
    - `fast`(기본): 원 질문에 1회만 실행
    - `deep`: 모든 sub-query에 실행
    - `disabled`: `_get_planning_retrievers`에서 MCP 자체를 제외
  - **MCP 전략 결정 우선순위:** 인자 `mcp_strategy` → 레거시 `mcp_max_iterations`(0/1/-1 매핑) → `cfg.mcp_strategy` → 기본 `'fast'` 순으로 4단계입니다.
  - **중복 호출 억제:**
    - `ResearchConductor._mcp_results_cache`를 `asyncio.Lock`으로 보호해, 동시 pass가 같은 MCP 결과를 재사용합니다.
    - `MCPRetriever._all_tools_cache`로 도구 목록 조회를 캐시합니다.
    - `select_relevant_tools(max_tools=3)`로 호출 도구 수를 제한합니다.
  - **임베딩 비용의 조건부 발생:**
    - `COMPRESSION_THRESHOLD = 8000`자 미만이면서 문서 수가 `max_results` 이하이면 fast path로 원문을 반환합니다. 이 경우 임베딩 호출은 0회입니다.
    - 그 외에는 `EmbeddingsFilter`(`SIMILARITY_THRESHOLD = 0.35`, chunk 1000/overlap 100)를 실행합니다. `EMBEDDING_TIMEOUT` 기본 120초가 상한입니다.
    - 문서당 `_MAX_CONTENT_CHARS = 50000`자로 잘라 provider 토큰 한도 초과를 막습니다.
    - 임베딩 모델이 없으면 `LexicalContextCompressor`가 BM25(`k1=1.5, b=0.75`, CJK bigram)로 API 비용 없이 랭킹합니다.

- **실제 구현 코드:**
  - [agent.py (L186-L188)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py#L186-L188) — `research_costs / step_costs / _current_step`
  - [agent.py (L243-L307)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py#L243-L307) — `_resolve_mcp_strategy`
  - [researcher.py (L44-L67)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/skills/researcher.py#L44-L67) — MCP 결과 캐시와 락, disabled 시 제외
  - [retriever.py (L136-L160)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/retrievers/mcp/retriever.py#L136-L160) — `MCPRetriever.search_async`, 최대 3개 도구 선택
  - [retriever.py (L300-L316)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/retrievers/mcp/retriever.py#L300-L316) — `_get_all_tools` 도구 목록 캐시
  - [compression.py (L192-L240)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L192-L240) — fast path, `estimate_embedding_cost` 기록
  - [compression.py (L36-L74)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L36-L74) — `_invoke_with_timeout`
  - [lexical.py (L59-L125)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L59-L125) — BM25 무비용 경로
  - [lexical.py (L131-L154)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/lexical.py#L131-L154) — `rank_written_sections`
  - [retriever.py (L9-L18)](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/retriever.py#L9-L18) — `_MAX_CONTENT_CHARS`

- **장점:**
  - 단계별 비용 분해로 "어느 단계가 돈을 먹는가"를 바로 관측할 수 있습니다.
  - 비싼 경로(MCP deep, 임베딩)가 기본적으로 꺼져 있거나 조건부입니다.
  - 레거시 파라미터 매핑으로 설정 이전 비용이 낮습니다.
- **단점:**
  - **추적만 하고 차단하지 않습니다.** budget cap으로 실행을 중단하는 로직이 발췌 코드에 없습니다.
  - 라우팅이 정적이라, 쉬운 질문에도 strategic 모델이 항상 호출됩니다.
  - 임베딩 타임아웃이 나도 백그라운드 스레드는 계속 돌아 비용이 발생할 수 있습니다.
  - 비용 추정이 `OPENAI_EMBEDDING_MODEL` 기준이라 다른 provider에서는 부정확합니다.
- **적용하기 좋은 상황:** 여러 검색 API와 LLM provider를 섞어 쓰는 배치형 리서치 파이프라인. 실행 1회당 단계별 비용 리포트가 필요한 경우.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - agent.py L142-145 docstring: "'fast'(기본)는 성능을 위해 원 질문으로 MCP를 1회 실행하고, 'deep'은 철저함을 위해 모든 sub-query에 실행한다."
    - researcher.py L44-47 주석: "중복 호출을 피하려고 MCP 결과를 캐시하고, 동시 pass에서의 캐시 채우기를 락으로 보호한다."
    - mcp/retriever.py L35-36 docstring: "모든 도구를 호출하는 것보다 효율적이고 더 표적화된 결과를 준다."
    - compression.py L195-196 docstring: 작은 문서 집합에서는 비싼 압축 파이프라인을 건너뛴다.
    - retriever.py L10-12 주석: OpenAI의 요청당 300000토큰 같은 임베딩 API 한도 때문에 기본 50000자로 제한한다.
    - agent.py L199-200 주석: Jev 또는 no-op 필터를 쓰면 임베딩 자격증명이 필요 없다.
  - 🧠 **AI 코드 추론:**
    - 비용 관리를 "차단"이 아니라 "관측 + 보수적 기본값"으로 설계했습니다. `fast` 기본값, fast path, BM25 폴백이 모두 "켜지 않으면 돈이 안 나가는" 방향으로 정렬되어 있습니다.
    - MCP 실패 시 예외 대신 빈 리스트를 반환하고 웹 retriever로 계속 진행하는 것은, 가용성을 비용·품질보다 우선한 graceful degradation입니다.
    - 임베딩 비용까지 같은 `add_costs`로 흘려보내는 점이 중요합니다. 많은 에이전트가 LLM 비용만 세고 임베딩 비용을 누락하는데, 이 구조는 그 누락을 막습니다.

---

### 해결 방식 B. Aider — "main / weak / editor 3-모델 분리 + 프롬프트 캐시 워밍 + 세션 누적 비용"

- **동작 흐름:** `--weak-model / --editor-model 옵션으로 역할별 모델 지정` → `weak model은 커밋 메시지·대화 요약, editor model(+editor_edit_format)은 architect 모드의 실제 편집, main model은 추론` → `--cache-prompts 또는 main_model.caches_by_default로 add_cache_headers 활성화` → `--cache-keepalive-pings N이면 cache_warming_thread가 5분 간격으로 최대 N회 ping` → `Coder.create(from_coder=...) 시 이전 Coder의 ok_to_warm_cache=False` → `total_cost, total_tokens_sent/received를 Coder 전환 시에도 이월` → `ModelInfoManager가 litellm 가격 JSON을 ~/.aider/caches에 CACHE_TTL(24h) 동안 재사용`

- **핵심 구현 디테일:**
  - **`ModelSettings`가 모델 단위 라우팅 테이블입니다.** `weak_model_name`, `editor_model_name`, `cache_control: bool = False`, `caches_by_default: bool = False`를 모델별로 정의합니다. 그래서 main 모델을 고르면 짝이 되는 weak/editor 모델이 기본으로 따라옵니다.
  - **`MODEL_ALIASES`:** `'sonnet'`, `'haiku'`, `'opus'` 같은 별칭으로 모델 교체 비용을 낮춥니다.
  - **Anthropic 캐싱:** `ANTHROPIC_BETA_HEADER = 'prompt-caching-2024-07-31,pdfs-2024-09-25'`를 씁니다.
  - **`--cache-keepalive-pings` default=0:** 기본적으로 ping을 보내지 않습니다. ping 자체가 과금 요청이기 때문에 opt-in입니다.
  - **비용 상태:** `Coder`에 `message_cost`, `add_cache_headers`, `cache_warming_thread`를 두고, 전환 시 누적 비용을 넘겨 세션 전체 비용을 유지합니다.
  - **가격 메타데이터 fetch 실패 처리:** 실패하면 `'{}'`를 기록해 매 실행마다 네트워크 타임아웃이 반복되는 것을 막습니다. 대신 빈 가격표가 24시간 유지될 수 있습니다.

- **실제 구현 코드:**
  - [models.py (L31-L31)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L31-L31) — `ANTHROPIC_BETA_HEADER`
  - [models.py (L127-L150)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L127-L150) — `ModelSettings`
  - [models.py (L161-L247)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/models.py#L161-L247) — `ModelInfoManager` 24h 가격 캐시와 실패 폴백
  - [args.py (L184-L205)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L184-L205) — `--weak-model / --editor-model`
  - [args.py (L231-L243)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L231-L243) — `--cache-prompts`, `--cache-keepalive-pings`
  - [base_coder.py (L113-L116)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L113-L116) — `message_cost / add_cache_headers / cache_warming_thread`

- **장점:**
  - 역할이 명확한 저비용 작업(커밋 메시지, 요약)을 weak model로 확실히 오프로딩합니다.
  - 큰 repo map과 파일 접두부를 캐시해 입력 비용을 줄입니다.
  - keepalive로 사용자가 생각하는 동안 캐시가 만료되는 문제를 완화합니다.
- **단점:**
  - keepalive ping이 추가 과금을 일으킵니다.
  - repo map 갱신이나 파일 변경으로 접두부가 바뀌면 캐시 적중률이 떨어집니다.
  - OpenRouter처럼 캐시 단가 메타데이터가 없으면 비용 계산이 틀립니다.
- **적용하기 좋은 상황:** 같은 저장소에서 긴 대화형 세션을 이어가며 큰 고정 컨텍스트를 반복 전송하는 Anthropic 계열 사용 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - args.py L189-190 help: weak model은 "commit messages and chat history summarization"에 사용
    - args.py L242 help: "Number of times to ping at 5min intervals to keep prompt cache warm"
    - PR #1397 본문: 올바른 비용 계산을 위해 `cache_creation_input_token_cost`, `cache_read_input_token_cost` 메타데이터가 필요하다고 명시
  - 🧠 **AI 코드 추론:**
    - Coder 전환 시 `ok_to_warm_cache=False`로 바꾸는 것은, 더 이상 쓰지 않는 접두부에 ping 비용이 계속 나가는 "좀비 워밍"을 막기 위한 장치로 보입니다.
    - `'{}'` 기록은 오프라인 내성과 비용 정확도 사이에서 오프라인 내성을 택한 트레이드오프입니다.
    - 라우팅을 모델 설정 테이블에 묶은 것은, 사용자가 main 모델 하나만 고르면 합리적인 weak/editor 조합이 따라오게 하려는 UX 중심 설계로 보입니다.

---

### 해결 방식 C. Microsoft GraphRAG — "단계별 completion_model_id 분리 + 결정적 컨텍스트 정렬로 LLM 캐시 적중 + 카테고리별 토큰 계측"

- **동작 흐름:** `graphrag index/update --cache(기본 True)` → `GraphRagConfig.cache = CacheConfig(**asdict(CacheDefaults))` (type Json, base_dir 'cache', database_name 'cache.db') → `커뮤니티 리포트 컨텍스트를 sort_context / parallel_sort_context_batch로 결정적 정렬 → 동일 입력 = 동일 캐시 키` → `extract_graph, community_reporting, extract_claims, text_embedding 등 단계마다 model_instance_name/completion_model_id로 모델 지정` → `쿼리 시 LocalSearch.search가 llm_calls / prompt_tokens / output_tokens를 build_context와 response 카테고리로 분리 집계해 SearchResult의 *_categories로 반환`

- **핵심 구현 디테일:**
  - **기본 모델:** `DEFAULT_COMPLETION_MODEL = 'gpt-4.1'`, `DEFAULT_EMBEDDING_MODEL = 'text-embedding-3-large'`.
  - **라우팅은 "슬롯"만 있습니다.** 단계별 Defaults(`ExtractClaimsDefaults`, `ExtractGraphDefaults`)에 모델 지정 지점이 있지만, 기본값은 모든 단계가 같은 `DEFAULT_COMPLETION_MODEL_ID`를 공유합니다. 경량/고성능 분리는 운영자가 직접 설정해야 합니다.
  - **비용 관련 상수:**
    - `ExtractGraphDefaults.max_gleanings = 1`: 추출 재시도 횟수 = 호출 수 배수
    - `EmbedTextDefaults.batch_size = 16`, `batch_max_tokens = 8191`
  - **캐시:** 기본 `CacheType.Json`입니다. PR #2570으로 WAL 모드 SQLite 캐시가 추가됐습니다.
  - **계측의 성격:** `LocalSearch`의 `prompt_tokens`는 시스템 프롬프트를 로컬 Tokenizer로 재계산한 **추정치**입니다. 실제 API 과금과 차이가 날 수 있습니다.

- **실제 구현 코드:**
  - [defaults.py (L244-L257)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py#L244-L257) — `CacheStorageDefaults / CacheDefaults`
  - [graph_rag_config.py (L147-L151)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/models/graph_rag_config.py#L147-L151) — `GraphRagConfig.cache`
  - [main.py (L172-L193)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/cli/main.py#L172-L193) — `--cache/--no-cache`
  - [search.py (L114-L131)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/search.py#L114-L131) — `LocalSearch.search` 카테고리 집계
  - [defaults.py (L128-L152)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py#L128-L152) — 단계별 `completion_model_id`, `model_instance_name`

- **장점:**
  - 대규모 인덱싱 재실행과 증분 update에서 동일 프롬프트 호출을 재사용합니다. 인덱싱은 호출 수가 수천~수만 단위라 효과가 큽니다.
  - `build_context`와 `response`를 분리 계측해, 검색 모드(Global/Local/DRIFT) 간 비용을 비교할 수 있습니다.
- **단점:**
  - 캐시 키가 프롬프트 내용에 의존해, 순서나 프롬프트가 조금만 바뀌어도 무효화됩니다.
  - 토큰 계측이 추정치입니다.
  - 기본 설정에서는 라우팅 효과가 0입니다.
- **적용하기 좋은 상황:** 같은 코퍼스를 프롬프트나 파라미터를 바꿔가며 반복 인덱싱하는 배치 파이프라인. 문서가 점진적으로 추가되는 증분 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #1456: "Stabilize cache entries by sorting the report context every time it is created"
    - PR #2570: "WAL mode and short-lived connections for safe concurrent access", "Automatic removal of corrupted cache entries"
    - cli/main.py help: "Use LLM cache."
  - 🧠 **AI 코드 추론:**
    - 컨텍스트 조립을 결정적으로 만든 것은, 프롬프트 기반 캐시의 대표적 함정인 입력 순서 비결정성을 정면으로 막는 실무 해법입니다.
    - 단계마다 `completion_model_id` 슬롯을 둔 구조는 "추출은 경량, 리포트는 고성능" 같은 라우팅을 코드 수정 없이 설정만으로 하게 하려는 의도로 보입니다. 다만 기본값을 공유 모델로 둔 것은 품질 회귀를 피하려는 보수적 선택입니다.

---

### 해결 방식 D. Langfuse — "TTL별 캐시 쓰기 토큰을 분리하고 aggregate에서 차감해 이중 과금 없이 정밀 비용 계산"

- **동작 흐름:** `LLM 응답 usage 수신 → OpenAICompletionUsageSchema 또는 RawUsageDetails Zod 파싱` → `splitAnthropicCacheCreation(): cache_creation.ephemeral_5m_input_tokens → 'input_cache_creation_5m', ephemeral_1h_input_tokens → 'input_cache_creation_1h'` → `splitOpenAICacheWriteDetails(): ttl_30m_tokens → 'input_cache_write_30m_tokens', ttl_12h_tokens → 'input_cache_write_12h_tokens'` → `분리한 토큰 수를 aggregate 키(cache_creation_input_tokens / input_cache_write_tokens)에서 차감` → `calculateModelUsageCosts() → matchPricingTier() → TTL별 단가 적용` → `ClickHouse provided_usage_details / cost_details 맵 컬럼 저장 → sumMapValuesWhereKeyContains()로 집계`

- **핵심 구현 디테일:**
  - **"남은 몫(unattributed remainder)" 회계 모델이 핵심입니다.** aggregate 키에는 TTL로 귀속되지 않은 나머지만 남깁니다. 그래서 세부 합산과 총합 합산이 모두 정확하고, 같은 쓰기 토큰에 단가가 두 번 붙지 않습니다.
  - **OpenAI 쪽은 차감 범위가 더 넓습니다.** 분리한 토큰을 input 토큰 수에서도 차감합니다.
  - **비용 출처 마커:** `AI_GATEWAY_COST_SOURCE_METADATA_KEY = 'langfuse.gateway.cost.source'`와 값 `AI_GATEWAY_COST_SOURCE_CALCULATED = 'calculated'`로, AI 게이트웨이가 모델 가격표로 계산한 비용임을 표시합니다. ingestion 시 이 비용을 신뢰할지 판단하는 데 씁니다.
  - **방어적 파싱:** `OpenAITokenDetailsSchema`는 `z.record(z.string(), z.unknown())`로 느슨하게 정의되어, 미래 필드가 추가돼도 파싱이 깨지지 않습니다.
  - **이 방식의 위치:** 라우팅 자체가 아니라, 라우팅 결정을 검증하는 **계측 계층(ground truth)**을 담당합니다.

- **실제 구현 코드:**
  - [types.ts (L118-L152)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L118-L152) — `splitAnthropicCacheCreation`
  - [types.ts (L154-L192)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L154-L192) — `splitOpenAICacheWriteDetails`
  - [OtelIngestionProcessor.ts (L72-L88)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/otel/OtelIngestionProcessor.ts#L72-L88) — 게이트웨이 비용 출처 마커

- **장점:**
  - TTL별 캐시 쓰기 비용을 분리해 "5분 TTL이 이득인가, 1시간 TTL이 이득인가"를 데이터로 판단할 수 있습니다.
  - Anthropic과 OpenAI의 서로 다른 스키마를 하나의 비용 뷰로 통합합니다.
- **단점:**
  - provider가 TTL 구조를 바꾸면 split 함수를 수동으로 업데이트해야 합니다. 새 TTL 구간은 자동 처리되지 않습니다.
  - 히스토리컬 데이터와의 비교가 어려워질 수 있습니다.
  - 에이전트 내부의 라우팅을 제어하지는 않습니다.
- **적용하기 좋은 상황:** Claude나 GPT-4o 계열을 대규모로 쓰며 프롬프트 캐시를 적극 활용하는 프로덕션. 여러 provider의 비용을 한 대시보드에서 봐야 하는 팀.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - types.ts L118-L123 주석: "The 5-minute and 1-hour writes are priced differently, so they are stored as input_cache_creation_5m / input_cache_creation_1h; the aggregate cache_creation_input_tokens keeps only the unattributed remainder so no write is priced twice"
    - types.ts L154-L158 주석: "...the aggregate input_cache_write_tokens keeps only the unattributed remainder so no write is counted or priced twice"
    - 수집된 PR/Issue 데이터에는 이 결정에 대한 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - TTL별 분리는 단순 추적을 넘어 캐시 전략(짧은 TTL vs 긴 TTL) 최적화를 데이터 기반으로 하려는 설계입니다.
    - `z.unknown()` 기반 느슨한 스키마는 provider API 변경에 대한 방어적 파싱입니다. "모르는 필드는 버리지 않고 보존한다"는 원칙으로 보입니다.

---

## 3. Issue · PR 의사결정 과정 추적

```mermaid
flowchart LR
  subgraph GPTR["GPT Researcher"]
    A1["PR #726: 단일 retriever 한계"] --> A2["콤마 구분 RETRIEVER 리스트 채택"]
    A2 --> A3["retriever 수에 비례해 검색 비용 증가"]
    A4["PR #1019: config 무시, tavily 기본값으로 API 한도 소진"] --> A5["env 우선, config 중간, tavily 최후로 수정"]
    A5 --> A6["다층 우선순위 혼동 위험 잔존"]
  end
  subgraph AID["Aider"]
    B1["PR #1397: OpenRouter Sonnet 캐싱 비활성"] --> B2["캐싱 활성화 + 불필요 베타 헤더 제거"]
    B2 --> B3["cache_creation/read 단가 메타데이터는 사용자 제공 필요"]
  end
  subgraph GR["GraphRAG"]
    C1["PR #1456: 리포트 컨텍스트 순서 불안정으로 캐시 미스"] --> C2["생성 시마다 정렬로 캐시 키 안정화"]
    C3["PR #2153: 캐시 별도 패키지화"] --> C4["PR #2570: WAL SQLite 캐시 추가"]
    C4 --> C5["기본값은 여전히 Json 캐시"]
  end
```

### GPT Researcher — PR #1019 "Default to the retriever set in config rather than just tavily"
링크: [PR #1019](https://github.com/assafelovic/gpt-researcher/pull/1019)

- 📌 **개발자 직접 근거:**
  - **제기된 문제:** `RETRIEVER` 환경변수가 없으면 config 설정을 무시하고 tavily를 기본값으로 썼습니다. 그래서 사용자가 Bing/Google을 설정해도 Tavily API 한도가 소진됐습니다.
  - **결정:** `os.environ.get('RETRIEVER', config.get('RETRIEVER', 'tavily'))`로 config 값을 중간 우선순위에 반영했고, 새 버전으로 릴리스했습니다.
- 🧠 **AI 코드 추론:**
  - 비용 사고는 모델 단가가 아니라 **설정 해석 순서**에서 터졌습니다.
  - 같은 레포의 `_resolve_mcp_strategy`가 4단계 우선순위를 명시적 함수로 분리한 것도, 이런 "암묵적 기본값" 사고를 반복하지 않으려는 흐름과 맞닿아 있다고 볼 수 있습니다. 단, 직접 연결을 밝힌 근거는 없습니다.

### GPT Researcher — PR #726 "Add Support for Multiple Retrievers in GPTR"
링크: [PR #726](https://github.com/assafelovic/gpt-researcher/pull/726)

- 📌 **개발자 직접 근거:** 메인테이너가 별도 `RETRIEVERS` 변수를 만드는 대신, `RETRIEVER=tavily, bing, local`처럼 콤마 구분 리스트로 자동 인식하는 단순한 방식을 제안했습니다.
- 🧠 **AI 코드 추론:** 설정 표면적을 늘리지 않는 선택입니다. 대신 retriever를 늘리면 검색 API 비용이 선형으로 증가하는데, 이를 제어하는 상한 장치는 이 PR 범위에 없습니다.

### Aider — PR #1397 "Enable prompt caching for OpenRouter"
링크: [PR #1397](https://github.com/Aider-AI/aider/pull/1397)

- 📌 **개발자 직접 근거:**
  - OpenRouter 경유 Sonnet-3.5 캐싱을 활성화했습니다.
  - GA가 된 8k output 기능의 베타 헤더와 OpenRouter용 헤더를 제거했습니다.
  - 정확한 비용 계산에는 `cache_creation`/`cache_read` 단가가 담긴 `.aider.model.metadata.json`이 필요하다고 명시했습니다.
- 🧠 **AI 코드 추론:** "캐싱을 켜는 것"과 "캐싱 비용을 정확히 세는 것"이 별개 문제임을 보여주는 사례입니다. Langfuse가 TTL별 단가까지 분리한 이유와 같은 문제의식입니다.

### GraphRAG — PR #1456 / #2153 / #2570
링크: [PR #1456](https://github.com/microsoft/graphrag/pull/1456) · [PR #2153](https://github.com/microsoft/graphrag/pull/2153) · [PR #2570](https://github.com/microsoft/graphrag/pull/2570)

- 📌 **개발자 직접 근거:**
  - **#1456:** "Stabilize cache entries by sorting the report context every time it is created"
  - **#2153:** `graphrag_cache` 패키지를 분리했습니다. PR 본문에 상세 설명은 없습니다.
  - **#2570:** SQLite 캐시를 추가했습니다. 주요 내용은 다음과 같습니다.
    - WAL 모드와 짧은 연결로 동시 접근 안전성 확보
    - 원자적 insert/update
    - 공유 DB 안의 자식 캐시 네임스페이스
    - JsonCache와 동일한 JSON 직렬화
    - 손상 엔트리 자동 제거
  - 리뷰어는 copilot 코멘트 반영을 조건으로 승인 의견을 냈습니다.
- 🧠 **AI 코드 추론:** 캐시는 "있다/없다"보다 **적중률**과 **동시성 안전성**이 실제 비용을 결정합니다. 그래서 진화 순서가 키 안정화(#1456) → 패키지화(#2153) → 동시성 백엔드(#2570)로 이어진 것으로 보입니다.

### Langfuse
- 수집된 PR/Issue 데이터에 명시적 언급이 없습니다. 코드 주석(위 D 섹션)만 근거로 사용했습니다.
- **추가 조사 키워드:** `cache_creation ephemeral_1h`, `input_cache_write_tokens`, `cost_details double counting`, `matchPricingTier`, `gateway cost source`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | GPT Researcher | Aider | GraphRAG | Langfuse |
|---|---|---|---|---|
| 핵심 메커니즘 | strategic/smart 정적 역할 분리 + 전 호출 `add_costs` 콜백 + `step_costs` 분해 | main/weak/editor 3-모델 + Anthropic 프롬프트 캐시 + keepalive ping | 단계별 `completion_model_id` 슬롯 + 결정적 정렬 LLM 캐시 + 카테고리 토큰 집계 | TTL별 캐시 토큰 분리 + aggregate 차감 + 가격 티어 매칭 |
| 판단 기준 / 트리거 | 파이프라인 단계(계획·쿼리=strategic), `mcp_strategy`, `COMPRESSION_THRESHOLD=8000` | 작업 종류(커밋·요약=weak, 편집=editor), `--cache-prompts`, `--cache-keepalive-pings` | 인덱싱 단계 설정, `--cache` 플래그, 프롬프트 내용 동일성 | usage 페이로드의 TTL 필드 존재 여부 |
| 처리 시점 | 실행 중 동기(호출 직후 누적) | 실행 중 동기 + 백그라운드 워밍 스레드 | 인덱싱 시(캐시), 쿼리 응답 시(집계) | 사후 비동기(ingestion 파이프라인) |
| 원본 재참조 가능 여부 | 총액·단계별 float만 보존. 호출 단위 원장 없음 | 세션 누적값 중심. 호출 단위 이력은 제한적 | 캐시에 프롬프트-응답이 남아 재사용 가능 | `provided_usage_details`에 원본 usage 맵 보존, 재계산 가능 |
| 추가 LLM 호출 비용 | 없음(콜백은 로컬). `deep` 선택 시 MCP 호출이 sub-query 수만큼 증가 | keepalive ping이 추가 과금 요청 | 없음(캐시는 호출을 줄임). `max_gleanings`만큼 추출 호출 배수 | 없음(관측 전용) |
| 예상 위험 / 실패 모드 | budget cap 부재로 폭주 미차단, 다층 설정 혼동(#1019), 임베딩 비용 추정의 provider 편향 | 접두부 변경 시 캐시 미스 + ping 낭비, 가격 fetch 실패 시 빈 가격표 24h | 프롬프트 튜닝 후 stale 캐시, 비결정 조립 시 적중률 급락, 토큰 추정치 오차 | provider TTL 스키마 변경 시 키 불일치, 새 TTL 구간 수동 추가 필요 |

###
 If-Then 아키텍처 선택 가이드

- **If** 파이프라인 단계가 명확히 나뉘어 있고(계획 → 검색 → 압축 → 작성), "어느 단계가 비싼가"부터 알아야 한다면
  → **Then** GPT Researcher식 **단계 키 기반 비용 원장**(`step_costs`)을 먼저 도입하십시오. 라우팅보다 계측이 먼저입니다. 측정 없이 모델을 바꾸면 절감액을 증명할 수 없습니다.
- **If** 호출 유형이 "추론이 필요한 호출"과 "형식 변환에 가까운 호출"(커밋 메시지, 요약, 분류)로 확연히 갈린다면
  → **Then** Aider식 **역할 기반 정적 라우팅**(main/weak/editor)이 가장 싸고 안전합니다. 런타임 난이도 분류기를 따로 만들 필요가 없습니다.
- **If** 동일하거나 거의 동일한 프롬프트가 반복 실행된다면(재인덱싱, 증분 update, 파라미터 스윕)
  → **Then** GraphRAG식 **결정적 컨텍스트 조립 + 응답 캐시**를 우선 적용하십시오. 이 경우 모델 다운그레이드보다 "호출 자체를 없애는 것"의 효과가 더 큽니다.
- **If** 긴 대화 세션에서 큰 고정 접두부(시스템 프롬프트, repo map, 문서 묶음)를 반복 전송한다면
  → **Then** **provider 프롬프트 캐시**를 켜십시오. 다만 keepalive ping은 "사용자 think time의 분포"를 확인한 뒤에만 opt-in으로 켜야 합니다.
- **If** 프롬프트 캐시를 적극 사용하면서 여러 provider를 섞어 쓴다면
  → **Then** Langfuse식 **TTL 분리 + aggregate 차감 회계**가 필요합니다. 그렇지 않으면 캐시 ROI 계산 자체가 틀립니다.
- **If** 비용 폭주가 곧바로 사업 리스크인 환경이라면(멀티테넌트 SaaS, 사용자당 과금)
  → **Then** 위 네 레포 어디에도 기본 제공되지 않는 **budget cap(차단 계층)**을 직접 추가해야 합니다. 관측만으로는 사고를 막지 못합니다.

> 🧠 **AI 코드 추론:** 네 레포는 각각 "라우팅(Aider)", "단계 계측(GPT Researcher)", "호출 제거(GraphRAG)", "정밀 회계(Langfuse)"라는 서로 다른 층을 담당합니다. 실무에서는 하나를 고르는 것이 아니라 **계측 → 호출 제거 → 라우팅 → 차단** 순서로 층을 쌓는 것이 일반적인 성숙 경로입니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 실전 도메인 시나리오: 사내 "규정·계약서 리서치 에이전트"

법무·컴플라이언스 팀이 질문을 던지면 에이전트가 다음 순서로 동작한다고 가정합니다.

1. 질문을 sub-query 3~6개로 분해합니다(계획).
2. 사내 문서 검색과 외부 웹 검색을 수행합니다.
3. 검색 결과를 압축하고 관련 조항을 추출합니다.
4. 근거 인용이 포함된 최종 메모를 작성합니다.
5. 대화 히스토리를 요약하고 세션 제목을 생성합니다.

이 도메인에는 다음 특성이 있습니다.

- **고정 접두부가 큽니다.** 사내 규정 요약본과 출력 포맷 지침이 매 호출에 반복됩니다. 프롬프트 캐시의 효과가 큰 구조입니다.
- **품질 하한이 엄격합니다.** 인용 오류는 법적 리스크로 이어집니다. 무작정 경량 모델로 내리면 안 됩니다.
- **월 예산이 고정되어 있습니다.** 팀 단위 한도를 넘으면 안 되므로 차단 계층이 필요합니다.

### 실험군 설계

| 실험군 | 구성 | 참고 레포 |
|---|---|---|
| **A. Baseline** | 모든 단계를 frontier 모델 1종으로 처리. 캐시 없음. 비용은 청구서 총액으로만 확인 | — |
| **B. 역할 기반 정적 라우팅** | 계획·최종 작성 = 고성능 / 조항 추출·요약·제목 = 경량. 단계 키별 비용 원장 추가 | GPT Researcher, Aider |
| **C. 캐시 우선** | 모델은 A와 동일. 검색 결과를 결정적으로 정렬(문서 ID 기준)하고, 고정 접두부에 provider 프롬프트 캐시 적용, 동일 입력에 응답 캐시 적용 | GraphRAG, Aider |
| **D. 하이브리드** | B + C + TTL 분리 회계 + 단계별/세션별 budget cap + 압축 fast path(작은 문서 집합은 임베딩 생략) | 네 레포 조합 |

D군의 핵심인 "원장 + 차단"을 최소 구현으로 스케치하면 다음과 같습니다. 이 코드는 특정 레포의 코드가 아니라, 위 레포들에서 관찰한 패턴을 조합한 설계 예시입니다.

```python
from dataclasses import dataclass, field

@dataclass
class UsageRecord:
    step: str
    model: str
    input_tokens: int          # 캐시와 무관한 일반 입력(remainder)
    cache_read_tokens: int
    cache_write_5m_tokens: int
    cache_write_1h_tokens: int
    output_tokens: int

@dataclass
class CostLedger:
    budget_usd: float
    records: list[UsageRecord] = field(default_factory=list)
    step_costs: dict[str, float] = field(default_factory=dict)
    total: float = 0.0

    def price(self, r: UsageRecord, p: dict) -> float:
        # Langfuse식: 세부 TTL 버킷과 remainder를 각각 한 번씩만 과금
        return (r.input_tokens * p["input"]
                + r.cache_read_tokens * p["cache_read"]
                + r.cache_write_5m_tokens * p["cache_write_5m"]
                + r.cache_write_1h_tokens * p["cache_write_1h"]
                + r.output_tokens * p["output"])

    def add(self, r: UsageRecord, p: dict) -> None:
        cost = self.price(r, p)
        self.records.append(r)                    # 호출 단위 원장 보존(재계산 가능)
        self.step_costs[r.step] = self.step_costs.get(r.step, 0.0) + cost
        self.total += cost

    def guard(self, est_next_cost: float) -> None:
        # GPT Researcher에 없는 '차단' 계층: 호출 전에 예상 비용으로 검사
        if self.total + est_next_cost > self.budget_usd:
            raise BudgetExceeded(self.total, self.budget_usd)

class BudgetExceeded(Exception):
    pass
```

### 측정 지표

| 지표 | 정의 | 수집 방법 |
|---|---|---|
| **작업당 비용** | 질문 1건 완료까지의 USD | 원장 `total` |
| **단계별 비용 비중** | `step_costs[step] / total` | 원장 `step_costs` |
| **계측 오차율** | `|원장 합계 − provider 청구액| / 청구액` | 월말 청구서 대조 |
| **캐시 적중률** | `cache_read_tokens / (input + cache_read + cache_write)` | usage 필드 |
| **캐시 순이익** | (캐시 없을 때 입력 비용) − (캐시 읽기 + 쓰기 실제 비용) | TTL 분리 회계 |
| **품질** | 인용 정확도(인용 조항이 실제 문서에 존재하는 비율), 법무 검토자 블라인드 평가 점수 | 골든셋 50~100건 |
| **지연** | p50 / p95 end-to-end latency | 트레이싱 |
| **차단 발생률** | budget cap에 걸려 중단·강등된 세션 비율 | 원장 예외 로그 |

### 검증 가설

- **H1 (라우팅):** B는 A 대비 작업당 비용을 유의미하게 줄이면서, 인용 정확도 하락은 사전에 정한 허용치(예: 2%p) 이내에 머문다.
  - 근거: 요약·제목·추출 호출은 호출 수 비중은 크지만 추론 요구는 낮습니다. Aider가 weak model을 "commit messages and chat history summarization"에 한정한 것과 같은 논리입니다.
  - 반증 조건: 조항 추출 단계를 경량 모델로 내렸을 때 인용 정확도가 크게 떨어지면, 추출은 고성능 모델로 되돌리고 요약·제목만 경량으로 남깁니다.
- **H2 (캐시):** C는 A 대비 입력 토큰 비용을 크게 줄이지만, 검색 결과 정렬을 결정적으로 만들지 않은 대조군(C')에서는 적중률이 현저히 낮다.
  - 근거: GraphRAG PR #1456이 정렬로 캐시 키를 안정화한 사례입니다.
- **H3 (회계 정확도):** "input_tokens × 단가" 방식의 단순 계측은 TTL 분리 회계 대비 계측 오차율이 높다. 특히 캐시 쓰기가 많은 세션 초반부에서 오차가 커진다.
- **H4 (하이브리드):** D는 B·C 각각보다 작업당 비용이 낮고, budget cap 덕분에 비용 분포의 꼬리(p99 비용)가 크게 줄어든다. 단, 차단 발생률이 일정 수준을 넘으면 cap 값이나 강등 정책을 재조정해야 한다.

### 실험 운영 수칙

- 같은 골든셋 질문을 네 군에 모두 돌리고, 순서를 무작위화해 캐시 오염을 통제합니다. C·D는 웜 캐시와 콜드 캐시 조건을 따로 측정합니다.
- 프롬프트를 한 글자라도 바꾸면 캐시 기반 지표는 새 실험으로 취급합니다.
- 가격표는 실험 시작 시점의 스냅샷으로 고정합니다. Aider `ModelInfoManager`처럼 가격 fetch가 실패해 빈 가격표로 계산되는 상황을 막기 위해, 가격표가 비어 있으면 실험을 시작하지 않도록 합니다.

---

## 6. 적용 조건 및 남은 한계

### 엣지 케이스

- **정적 라우팅의 사각지대:** "쉬운 단계"로 분류한 호출 중에도 가끔 어려운 입력이 들어옵니다. 예를 들어 다국어가 섞인 긴 대화의 요약이 그렇습니다. GPT Researcher와 Aider 모두 단계·역할 기반 정적 할당이라, 입력 난이도에 따라 모델을 올리는 에스컬레이션 경로가 없습니다.
  - 🧠 **AI 코드 추론:** 경량 모델 출력의 형식 검증(JSON 스키마, 길이, 인용 존재 여부)이 실패하면 고성능 모델로 1회 재시도하는 "검증 기반 에스컬레이션"이 현실적인 보완책입니다. 단, 재시도 비용까지 원장에 같은 단계 키로 기록해야 절감액이 과대평가되지 않습니다.
- **타임아웃 이후의 유령 비용:** GPT Researcher의 `_invoke_with_timeout`([compression.py L36-L74](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L36-L74))은 호출자에게 타임아웃을 돌려주지만, 백그라운드 작업이 계속 돌면 비용은 그대로 발생합니다. 원장에는 기록되지 않는데 청구서에는 찍히는 비용이 생깁니다.
- **캐시 쓰기만 하고 읽지 못하는 세션:** 캐시 쓰기 단가는 일반 입력보다 비쌉니다. 접두부가 매 턴 바뀌거나 세션이 짧으면 캐시는 순손실입니다. Aider의 repo map 갱신처럼 접두부가 바뀌는 이벤트가 잦은 워크로드에서 특히 그렇습니다.
- **stale 응답 캐시:** GraphRAG식 응답 캐시는 프롬프트가 같으면 이전 응답을 돌려줍니다. 모델 버전을 올리거나 외부 사실이 바뀌어도 프롬프트가 같으면 옛 답이 재사용됩니다. 캐시 키에 모델 ID와 프롬프트 템플릿 버전을 포함해야 합니다.
- **provider 스키마 변경:** Langfuse의 split 함수([types.ts L118-L152](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L118-L152), [L154-L192](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L154-L192))는 알려진 TTL 필드만 분리합니다. 새 TTL 구간이 생기면 aggregate remainder로 떨어지고, 잘못된 단가로 과금 계산될 수 있습니다.
  - 📌 **개발자 직접 근거:** 해당 주석은 aggregate 키가 "unattributed remainder"만 보관한다고 명시합니다. 즉 분리되지 않은 토큰은 aggregate 단가로 계산됩니다.

### 프로덕션 체크리스트

1. **[ ] 모든 과금 경로가 하나의 원장으로 모이는가?**
   LLM 호출뿐 아니라 임베딩, 재시도, keepalive ping, 검색 API 호출까지 같은 콜백을 통과해야 합니다. GPT Researcher가 임베딩 비용을 `add_costs`로 흘려보내는 구조([compression.py L192-L240](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/context/compression.py#L192-L240))가 기준점입니다. 월 1회 원장 합계와 청구서를 대조해 계측 오차율을 추적하십시오.
2. **[ ] 설정 우선순위가 단일 함수로 명시되어 있는가?**
   PR #1019의 교훈입니다. env → config → 기본값 해석을 흩어놓지 말고, `_resolve_mcp_strategy`([agent.py L243-L307](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py#L243-L307))처럼 한 함수에서 결정하고 시작 시 결정 결과를 로그로 남기십시오. 유료 경로의 기본값은 가장 보수적인 쪽(off 또는 최소 실행)으로 두어야 합니다.
3. **[ ] 캐시 키가 결정적이며 버전을 포함하는가?**
   컨텍스트 조립 순서를 정렬로 고정하고(GraphRAG PR #1456), 키에 모델 ID와 템플릿 버전을 넣으십시오. 캐시 적중률을 대시보드 지표로 노출해, 배포 후 적중률이 급락하면 경보가 울리게 하십시오.
4. **[ ] 캐시 토큰을 TTL별로 분리하고 이중 집계를 막는가?**
   세부 버킷과 aggregate를 동시에 합산하는 쿼리가 없는지 검증하는 단위 테스트를 두십시오. 가격 메타데이터에 `cache_creation`/`cache_read` 단가가 없는 모델은 비용을 "알 수 없음"으로 표시하고, 0원으로 처리하지 않아야 합니다(Aider PR #1397의 교훈).
5. **[ ] 관측을 넘어 차단 계층이 있는가?**
   호출 전 예상 비용으로 budget을 검사하고, 초과 시 "경량 모델로 강등 → 부분 결과 반환 → 중단" 순서의 정책을 정의하십시오. 네 레포 모두 이 계층은 기본 제공하지 않으므로 직접 구현해야 합니다.

### 남은 한계

- **품질-비용 트레이드오프의 자동 판단은 여전히 미해결입니다.** 이 장의 모든 방식은 "어느 단계에 어떤 모델을 쓸지"를 사람이 정합니다. 학습 기반 라우터(입력별로 모델을 고르는 분류기)는 라우터 자체의 비용·지연과 오분류 리스크를 새로 가져옵니다.
- **로컬 토큰 추정과 실제 과금의 괴리:** GraphRAG `LocalSearch`의 토큰 계측([search.py L114-L131](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/search.py#L114-L131))처럼 로컬 Tokenizer 기반 값은 상대 비교에는 유용하지만 청구 금액의 근거로는 부족합니다. 가능하면 provider 응답의 usage를 ground truth로 삼아야 합니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "커밋 메시지나 요약은 경량 모델로 돌리면 된다"는 건 누구나 말합니다. 그 결정이 옳았다는 걸 어떻게 증명하겠습니까?

**모범 사고 흐름:**

1. **비용 쪽 증명:** 단계 키별 원장이 있어야 합니다. 라우팅 전후로 `step_costs['summarize']`가 얼마나 줄었는지, 그 단계가 전체 비용에서 원래 몇 %였는지를 같이 제시합니다. 전체 비중이 작은 단계를 최적화했다면, 절감률이 커도 총액 영향은 미미합니다.
2. **품질 쪽 증명:** 요약 품질 저하는 즉시 보이지 않고 **하류에서** 드러납니다. 히스토리 요약이 나빠지면 몇 턴 뒤 main 모델의 응답 품질이 떨어집니다. 그래서 요약 자체의 점수보다 "요약을 입력으로 받은 다음 턴의 작업 성공률"을 측정해야 합니다.
3. **숨은 비용 확인:** 경량 모델의 실패로 인한 재시도나 사용자 재질문이 늘었다면, 그 비용까지 같은 단계에 귀속시켜야 진짜 절감액이 나옵니다.

**트레이드오프 포인트:** 정적 라우팅은 단순하고 예측 가능하지만, 어려운 입력에서 품질이 깨집니다. 동적 라우터는 이를 보완하지만 라우터 자체의 지연·비용·디버깅 난이도가 생깁니다. "형식 검증 실패 시에만 상위 모델로 에스컬레이션"이 두 방식의 중간 지점입니다.

### Q2. 프롬프트 캐시를 켰더니 오히려 비용이 늘었습니다. 원인을 어떻게 진단하겠습니까?

**모범 사고 흐름:**

1. **회계부터 의심합니다.** 캐시 쓰기 토큰을 aggregate와 TTL 세부 버킷에서 이중으로 합산하고 있지 않은지 확인합니다. Langfuse가 aggregate에 "unattributed remainder"만 남기는 이유가 바로 이 이중 과금을 막기 위해서입니다. 실제 비용이 늘었는지, 계측만 틀렸는지를 먼저 분리합니다.
2. **실제로 늘었다면 적중률을 봅니다.** 캐시 쓰기는 일반 입력보다 비싸므로, 읽기로 회수되지 못하면 순손실입니다. 적중률이 낮은 원인 후보는 다음과 같습니다.
   - 접두부에 타임스탬프나 요청 ID 같은 가변 요소가 섞여 있음
   - 검색 결과나 컨텍스트 조립 순서가 비결정적임(GraphRAG PR #1456 유형)
   - 사용자 think time이 TTL보다 길어 매번 만료됨
3. **keepalive의 손익을 따집니다.** Aider의 keepalive ping은 TTL 만료를 막지만 ping 자체가 과금됩니다. "ping 비용 × 횟수"와 "만료 후 재작성 비용 × 만료 확률"을 비교해야 합니다. 그래서 Aider는 기본값을 0(opt-in)으로 두었습니다.

**트레이드오프 포인트:** 긴 TTL은 만료 위험을 줄이지만 쓰기 단가가 더 높습니다. TTL별 비용을 분리 계측해야 "5분 TTL + 재작성"과 "1시간 TTL" 중 어느 쪽이 싼지 데이터로 결정할 수 있습니다.

### Q3. GPT Researcher는 비용을 추적만 하고 차단하지 않습니다. 직접 budget cap을 넣는다면 어디에, 어떤 정책으로 넣겠습니까?

**모범 사고 흐름:**

1. **위치:** 호출 **이후** 누적만으로는 늦습니다. 마지막 한 번의 큰 호출이 예산을 크게 넘길 수 있습니다. 호출 **이전**에 입력 토큰 수와 `max_tokens`로 상한 비용을 추정해 검사하는 가드가 필요합니다. 모든 호출이 이미 `add_costs` 콜백을 통과하는 구조이므로, 같은 지점에 pre-call 가드를 붙이면 빠짐없이 적용됩니다.
2. **정책:** 바로 중단하면 이미 쓴 비용이 모두 매몰됩니다. 단계적 강등이 낫습니다.
   - 1단계: 비싼 선택지를 끕니다(`mcp_strategy`를 `deep` → `fast`, 임베딩 압축 → BM25 경로).
   - 2단계: 작성 모델을 경량으로 강등합니다.
   - 3단계: 현재까지의 근거로 부분 리포트를 반환하고 중단합니다.
3. **범위:** 요청 단위, 사용자 단위, 테넌트 월 단위의 다층 예산을 둡니다. 동시 실행 시 경쟁 조건을 막기 위해 테넌트 단위 예산은 원자적 차감(예약 → 정산)이 필요합니다.

**트레이드오프 포인트:** 엄격한 cap은 비용 사고를 막지만 "중요한 질문인데 품질이 떨어진 답"을 만듭니다. cap에 걸린 응답에는 반드시 강등 사실을 표시해, 사용자가 결과의 신뢰도를 판단할 수 있게 해야 합니다.

### Q4. 응답 캐시(GraphRAG)와 provider 프롬프트 캐시(Aider/Anthropic)는 둘 다 "캐시"인데, 하나만 고를 수 있다면 어떻게 판단하겠습니까?

**모범 사고 흐름:**

1. **본질적 차이:**
   - **응답 캐시**는 호출 자체를 없앱니다. 절감률은 최대 100%입니다. 하지만 프롬프트 **전체**가 동일해야 적중하고, stale 응답 위험이 있습니다.
   - **프롬프트 캐시**는 호출은 그대로 하되 **접두부** 입력 단가만 낮춥니다. 출력 비용은 줄지 않습니다. 대신 매번 새 응답을 받으므로 최신성 문제는 없습니다.
2. **판단 기준:**
   - 같은 입력이 반복되는 배치·재인덱싱 워크로드 → 응답 캐시
   - 접두부는 같고 꼬리(사용자 질문)가 매번 다른 대화형 워크로드 → 프롬프트 캐시
3. **결정론 요구:** 두 방식 모두 결정적 조립이 전제입니다. 응답 캐시는 전체 프롬프트가, 프롬프트 캐시는 접두부가 결정적이어야 합니다. 그래서 어느 쪽을 고르든 "변하는 것은 뒤로, 변하지 않는 것은 앞으로" 배치하는 프롬프트 구조 설계가 먼저입니다.

**트레이드오프 포인트:** 응답 캐시는 절감 폭이 크지만 무효화 전략(모델 버전, 템플릿 버전, 데이터 갱신)을 잘못 잡으면 조용히 틀린 답을 냅니다. 이는 비용 문제가 아니라 정확성 문제입니다. 반면 프롬프트 캐시는 정확성 리스크가 없지만 절감 폭이 입력 비용에 한정됩니다. 출력 토큰이 비용의 대부분인 워크로드(긴 리포트 작성)에서는 프롬프트 캐시 효과가 작습니다. 이 점을 단계별 비용 분해로 먼저 확인한 뒤 결정해야 합니다.
