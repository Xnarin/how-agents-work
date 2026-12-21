---
chapter: "01"
chapter_title: "Context Engineering"
problem_id: "01-03"
title: "방대한 코드베이스나 DOM/문서 중 꼭 필요한 정보만 컨텍스트에 담아야 한다"
repos: [graphrag, aider, deepagents, browser-use]
tags: [context-selection, token-budget, repo-map, hierarchical-summarization, tool-output-offload, dom-extraction]
---

# Chapter 01. Context Engineering — 문제 03. 방대한 코드베이스나 DOM/문서 중 꼭 필요한 정보만 컨텍스트에 담아야 한다

> **핵심 질문:** 컨텍스트 폭증을 어떻게 해결하는가?

## 1. 발생 상황 (Problem Statement)

에이전트가 다루는 원천 데이터는 거의 항상 컨텍스트 윈도우보다 훨씬 큽니다. 실제로는 아래 세 조건에서 문제가 터집니다.

1. **코드베이스 규모:** 파일이 수천 개인 모노레포에서 "이 버그를 고쳐줘"라는 요청을 받으면, 에이전트는 어떤 파일을 열어야 하는지부터 알아야 합니다. 그렇다고 전체 파일을 넣을 수는 없습니다. Aider의 `Coder.get_announcements`는 파일이 1000개를 넘는 저장소에 `--subtree-only`와 `.aiderignore`를 쓰라고 권장합니다. 이 권장 자체가 이 문제가 상시적이라는 증거입니다.
2. **웹 DOM 규모:** 현대 웹앱의 DOM에는 요소가 1만~2만 개씩 있습니다. browser-use PR #4587에 따르면 0.x의 DOM 캡처는 20k 요소 페이지에서 O(n²)로 수백 초가 걸렸습니다. 캡처가 타임아웃되면 연속 5회 실패 규칙에 걸려 에이전트가 **종료**되었습니다. 컨텍스트에 넣기도 전에 직렬화 단계에서 이미 무너진 것입니다.
3. **문서 코퍼스 규모:** "이 데이터셋 전체의 주요 테마는?" 같은 전역 질문은 벡터 top-k 몇 조각으로는 답할 수 없습니다. 그렇다고 전체 문서를 넣을 수도 없습니다.

이를 방치하면 다음 장애로 이어집니다.

- **비용 폭증:** 매 턴 거대한 컨텍스트를 다시 보내므로 입력 토큰 비용이 턴 수에 비례해 늘어납니다.
- **정확도 저하:** Aider 경고문이 그대로 말하듯 `"Too much irrelevant code can confuse LLMs."` 무관한 정보는 단순히 낭비에 그치지 않고 오답을 유도합니다.
- **하드 실패:** 컨텍스트 한도를 넘으면 API 오류가 나고, 직렬화가 느리면 타임아웃이 연쇄되어 에이전트가 종료됩니다.
- **독점 현상:** 긴 원문이나 거대한 도구 출력 하나가 예산을 다 차지해 다른 필수 정보(엔티티 관계, 지시문)가 밀려납니다.

이 장에서 볼 네 레포는 같은 문제를 **"언제, 누가, 무엇을 기준으로 고르는가"**에서 서로 다르게 답합니다.

| | 고르는 시점 | 고르는 주체 |
|---|---|---|
| GraphRAG | 인덱싱 시 사전 구조화 + 쿼리 시 비율 배분 | 파이프라인(임베딩/LLM 평가) |
| Aider | 매 요청 직전 구조 요약 | 정적 분석(tree-sitter) + 순위화 |
| Deep Agents | 도구 결과 반환 직후 | 미들웨어(임계값) → 이후 모델(페이지네이션) |
| browser-use 1.0 | 매 스텝 실행 중 | 모델 자신(Python 코드) |

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Microsoft GraphRAG — 사전 계층 요약 + 소스별 토큰 비율 분할로 "근거 혼합 컨텍스트"를 조립

GraphRAG는 이 문제를 세 지점에서 다룹니다. (A-1) 쿼리 시 Local Search의 비율 배분, (A-2) 인덱싱 시 계층적 요약 대체, (A-3) Global Search의 map-reduce와 동적 커뮤니티 선별입니다.

#### A-1. Local Search: 토큰 예산을 커뮤니티·엔티티·원문 비율로 분할

- **동작 흐름:** `build_context 진입 → (community_prop + text_unit_prop > 1이면 ValueError) → 최근 N턴 사용자 질문을 query에 덧붙임 → map_query_to_entities(k=top_k_mapped_entities, oversample_scaler=2) → 히스토리 컨텍스트 삽입 후 그 토큰 수만큼 max_context_tokens 차감 → community(비율) → local(나머지 비율) → text_unit(비율) → '\n\n'으로 합쳐 ContextBuilderResult 반환`
- **핵심 구현 디테일:**
  - `LocalSearchDefaults.max_context_tokens = 12_000`, `community_prop = 0.15`, `text_unit_prop = 0.5`이며, `local_prop = 1 - community_prop - text_unit_prop = 0.35`입니다.
  - 히스토리가 없으면 커뮤니티 리포트 1,800 / 엔티티·관계·공변량 테이블 4,200 / 원문 텍스트유닛 6,000 토큰으로 나뉩니다. 히스토리가 1,000 토큰을 쓰면 남은 11,000 토큰을 같은 비율로 나눠 각각 1,650 / 3,850 / 5,500이 됩니다.
  - `conversation_history_max_turns = 5`이고, 히스토리는 `include_user_turns_only=True`로 **사용자 질문만** 넣습니다. 이전 질문은 엔티티 매핑용 쿼리에도 덧붙습니다.
  - `top_k_entities = 10`, `top_k_relationships = 10`, `oversample_scaler = 2`입니다. 엔티티 후보를 2배로 넉넉히 뽑은 뒤 추립니다.
  - DRIFT Search는 같은 빌더를 `local_search_text_unit_prop = 0.9`, `local_search_community_prop = 0.1`로 재사용합니다. 이때 local_prop은 0이 됩니다.
- **실제 구현 코드:**
  [mixed_context.py (L125-L172)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/mixed_context.py#L125-L172) · [mixed_context.py (L174-L217)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/local_search/mixed_context.py#L174-L217) · [defaults.py (L260-L272)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/defaults.py#L260-L272)

#### A-2. 인덱싱: 토큰 초과 커뮤니티를 하위 커뮤니티 리포트로 대체

- **동작 흐름:** `build_local_context(max_context_tokens=16_000) → 레벨별 _prepare_reports_at_level → parallel_sort_context_batch로 컨텍스트 문자열 + CONTEXT_EXCEED_FLAG 생성 → build_level_context(level)에서 valid/invalid 분리 → (최하위 레벨이면) _sort_and_trim_context → (아니면) _get_subcontext_df(level + 1)로 하위 리포트 수집 → _get_community_df로 혼합 컨텍스트 구성 → 남은 항목은 trim → CONTEXT_SIZE 재계산 후 플래그 False`
- **핵심 구현 디테일:**
  - 커뮤니티의 원본 컨텍스트(노드/엣지/클레임)가 16,000 토큰을 넘으면 원문을 버리지 않습니다. 이미 생성된 **level+1 하위 커뮤니티의 요약 리포트**로 바꿔 넣습니다. docstring에 따르면 교체는 "가장 큰 하위 커뮤니티부터" 반복됩니다.
  - 관련 상수는 `CommunityReportDefaults.max_input_length = 8000`, `max_length = 2000`, `ClusterGraphDefaults.max_cluster_size = 10`입니다.
  - 그래프 기반 경로와 텍스트유닛 기반 경로(`build_mixed_context` 사용)가 같은 대체 전략을 공유합니다.
- **실제 구현 코드:**
  [graph_context/context_builder.py (L196-L266)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/graph_context/context_builder.py#L196-L266) · [graph_context/context_builder.py (L38-L60)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/graph_context/context_builder.py#L38-L60) · [text_unit_context/context_builder.py (L86-L237)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/index/operations/summarize_communities/text_unit_context/context_builder.py#L86-L237)

#### A-3. Global Search: 커뮤니티 리포트 map-reduce + 동적 커뮤니티 선별

- **동작 흐름:** `global_search_streaming → read_indexer_reports(community_level, dynamic_community_selection) → GlobalCommunityContext.build_context → (동적 모드) dynamic_community_selection.select(query)로 관련 리포트만 남기고 llm_calls/prompt_tokens/output_tokens 누적 → build_community_context(shuffle_data=True, single_batch=False) → 배치마다 히스토리 prefix 부착 → map → reduce`
- **핵심 구현 디테일:** `max_context_tokens = 12_000` 단위로 리포트를 여러 배치로 나눕니다. `map_max_length = 1000`, `reduce_max_length = 2000`, `random_state = 86`입니다. 동적 선별 관련 값은 `dynamic_search_threshold = 1`, `dynamic_search_max_level = 2`, `dynamic_search_keep_parent = False`, `dynamic_search_use_summary = False`입니다.
- **실제 구현 코드:**
  [community_context.py (L96-L147)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/query/structured_search/global_search/community_context.py#L96-L147) · [global_search_config.py (L47-L67)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/config/models/global_search_config.py#L47-L67) · [query.py (L127-L187)](https://github.com/microsoft/graphrag/blob/9f837908c0cac04e3673f52db5f64800ac1cadb9/packages/graphrag/graphrag/api/query.py#L127-L187)

- **장점:**
  - 섹션별 토큰 상한 덕분에 긴 원문이 엔티티 관계 테이블을 밀어내지 못합니다.
  - 고수준 요약(커뮤니티)과 저수준 근거(원문)를 한 프롬프트에 함께 담습니다.
  - 계층 요약 트리로 상위 커뮤니티가 아무리 커져도 입력을 상한 안에 유지합니다.
  - 동적 선별은 무관한 커뮤니티의 map 호출을 줄입니다.
- **단점:**
  - 비율이 고정되어 있어 요약형 질문과 사실형 질문에 같은 배분을 씁니다.
  - 히스토리는 사용자 질문만 넣으므로 이전 답변 맥락이 유실됩니다.
  - 하위 리포트로 대체하면 원문 세부가 손실됩니다.
  - 인덱싱 자체가 LLM 호출 집약적입니다.
- **적용하기 좋은 상황:** 문서 코퍼스가 크게 바뀌지 않고, "엔티티 중심 질문"과 "전역 주제 질문"이 함께 들어오는 분석/리서치 에이전트에 적합합니다.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - mixed_context.py L119 docstring: *"Build a context by combining community reports and entity/relationship/covariate tables, and text units using a predefined ratio"*
    - mixed_context.py L132 주석: *"if there is conversation history, attached the previous user questions to the current query"*
    - graph_context/context_builder.py L207-L209 docstring: *"If local context exceeds the limit, iteratively replace local context with sub-community reports, starting from the biggest sub-community"*
    - L224-L225 주석: 대체할 리포트가 없는 경우는 *"should only happen at the bottom level of the community hierarchy"*
    - L253-L254 주석: 대체 불가 잔여 항목은 *"rare"*하며 trim으로 처리합니다.
    - api/query.py L87 docstring: *"Enable dynamic community selection instead of using all community reports at a fixed level..."*
    - global_search_config.py: threshold는 *"Rating threshold to include a community report"*로 설명되어 있습니다.
    - PR #2051: 토큰 계산을 모델 프로바이더별 Tokenizer 팩토리로 바꾸었습니다. 비율 배분 전체의 기반입니다.
  - 🧠 **AI 코드 추론:**
    - 섹션별 상한은 "한 소스의 독점 방지"를 위한 설계로 보입니다.
    - 엔티티 매핑에 이전 사용자 질문을 섞은 것은, 후속 질문의 대명사("그 회사는?")를 쿼리 재작성 LLM 호출 없이 임베딩 검색만으로 해소하려는 저비용 선택으로 추정됩니다.
    - 계층 대체는 커뮤니티 트리를 **bottom-up map-reduce 압축 트리**로 쓰는 구조입니다. trim을 최후 수단으로 미뤄 커버리지를 지키려는 의도로 읽힙니다.
    - 동적 선별 비용을 결과 토큰에 합산하는 것은 검색 모드 간 비용을 공정하게 비교하려는 계측 설계로 보입니다.
    - text_unit_context 경로의 L148/L152는 pandas Series에 `is False/True` 식별 비교를 쓰고 있습니다. 의도한 원소 단위 필터링과 다르게 동작할 수 있으니 주의해야 합니다.

---

### 해결 방식 B. Aider — tree-sitter 심볼 태그로 저장소 "골격 지도"를 만들고, 토큰 예산 안에서 동적으로 확장

- **동작 흐름:** `get_repo_map(chat_files, other_files, mentioned_fnames, mentioned_idents) → (max_map_tokens <= 0 또는 other_files 없음이면 종료) → (chat_files 비어 있으면) target = min(max_map_tokens * map_mul_no_files, max_context_window - 4096) → get_ranked_tags_map으로 순위화된 맵 생성 → (RecursionError면 max_map_tokens = 0으로 영구 비활성화) → get_tags에서 mtime 비교로 캐시 hit/miss 판정 → repo_content_prefix를 붙여 반환`
- **핵심 구현 디테일:**
  - **선별 단위가 "파일"이 아니라 "심볼 태그"입니다.** 채팅에 추가되지 않은 파일들의 정의/참조 태그를 순위화해 `map_tokens=1024` 예산 안에 채웁니다. 채팅에 올라간 파일은 전문이 들어가고, 나머지 저장소는 골격만 들어갑니다.
  - **시야의 동적 조절:** 채팅 파일이 0개인 작업 초기에는 예산을 `map_mul_no_files`배로 늘립니다. 이 값의 기본은 RepoMap 생성자에서 8, CLI `--map-multiplier-no-files`에서 2로 서로 다릅니다. 상한은 `max_context_window - padding(4096)`입니다. "어디를 봐야 할지 모를 때는 넓게, 편집 대상을 정했으면 좁게"라는 원칙입니다.
  - **토큰 계산 근사:** `token_count`는 200자 이상 텍스트에서 약 100줄을 샘플링해 비례 추정합니다.
  - **캐시:** 태그는 `.aider.tags.cache.v{CACHE_VERSION}` 디렉터리의 diskcache(SQLite)에 파일 mtime 키로 저장됩니다. `CACHE_VERSION = 3`이며, `USING_TSL_PACK`이면 4입니다. SQLite 오류가 나면 캐시 디렉터리를 재생성하고, 그래도 실패하면 dict 메모리 캐시로 폴백합니다.
  - **가드레일:** `map_tokens`가 권장치의 2배를 넘으면 시작 시 경고를 출력합니다. `--map-refresh`는 `auto/always/files/manual` 중에서 고릅니다.
- **실제 구현 코드:**
  [repomap.py (L103-L167)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L103-L167) · [repomap.py (L89-L101)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L89-L101) · [repomap.py (L177-L222)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L177-L222) · [repomap.py (L233-L264)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/repomap.py#L233-L264) · [base_coder.py (L264-L279)](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/coders/base_coder.py#L264-L279)
- **장점:**
  - LLM 호출 없이 정적 분석만으로 선별하므로 추가 비용이 0입니다.
  - mtime 캐시 덕분에 변경되지 않은 파일은 다시 파싱하지 않습니다.
  - 심볼 시그니처만으로도 "어느 파일을 열어야 하는가"를 판단하기에 충분한 정보를 줍니다.
- **단점:**
  - 언어마다 `tags.scm` 쿼리가 필요해 지원 언어 확장이 수작업입니다.
  - 토큰 수가 근사치입니다.
  - 매우 큰 저장소에서 RecursionError가 나면 repo map이 **조용히** 꺼집니다.
  - 코드가 아닌 문서나 DOM에는 직접 적용할 수 없습니다.
- **적용하기 좋은 상황:** 수천 파일 규모의 다언어 저장소에서 LLM이 편집할 파일을 스스로 찾아야 하는 코딩 에이전트에 적합합니다.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - repomap.py L122 주석: *"With no files in the chat, give a bigger view of the entire repo"*
    - repomap.py L178 docstring: *"Handle SQLite errors by trying to recreate cache, falling back to dict if needed"*
    - base_coder.py L273-274: *"Too much irrelevant code can confuse LLMs."*
    - base_coder.py L258: 파일이 1000개를 넘으면 `--subtree-only`와 `.aiderignore`를 권장합니다.
    - PR #5132, #3633, #3679는 언어별 tags 지원을 추가했습니다(3장 참조).
  - 🧠 **AI 코드 추론:**
    - `token_count` 샘플링은 예산에 맞는 맵 크기를 찾느라 토큰 계산을 반복 호출하는 비용을 줄이려는 정확도-속도 트레이드오프로 보입니다.
    - `CACHE_VERSION`을 디렉터리명에 넣은 것은 파서 백엔드가 바뀔 때 캐시가 자동으로 분리되게 하려는 장치입니다.
    - 태그 캐시는 정확성 요건이 아니라 성능 최적화이므로, 실패해도 예외 대신 메모리 캐시로 계속 동작하도록 설계한 것으로 보입니다.
    - "많이 넣을수록 좋다"를 경고로 막는 것은 recall보다 precision을 우선한다는 철학입니다.

---

### 해결 방식 C. Deep Agents — 임계값 초과 도구 결과를 파일로 오프로드하고, 미리보기 스텁 + 페이지네이션으로 "필요한 구간만 다시 읽기"

- **동작 흐름:** `도구 실행 → 결과 크기를 토큰 기준(NUM_CHARS_PER_TOKEN 비율)으로 측정 → 임계값 초과 시 _offload_tool_result로 백엔드 파일에 전문 저장 → _create_content_preview로 헤드/테일 미리보기 생성(생략 라인 수 표시) → ToolMessage를 _TOO_LARGE_TOOL_MSG 템플릿(경로 + 미리보기)으로 교체 → 모델이 read_file(file_path, offset=N, limit=M)으로 필요 구간만 재조회`
- **핵심 구현 디테일:**
  - **"선별"을 사전에 하지 않고 지연시킵니다.** 결과가 크면 일단 밀어내고, 무엇이 필요한지는 모델이 미리보기를 보고 판단합니다. 오프로드 판정 임계값의 구체 수치는 수집된 데이터에 포함되지 않았습니다.
  - `_offload_history_messages`도 함께 임포트됩니다. 도구 결과뿐 아니라 히스토리 메시지에도 같은 오프로드 패턴이 쓰인다는 뜻입니다.
  - **모델 특화 보정:** Nemotron 하네스 프로파일은 `_DEFAULT_READ_LIMIT = 500`을 씁니다. `ReadFileContinuationNoticeMiddleware`는 `read_file` 결과 줄 수가 limit에 **정확히** 도달했을 때 `offset={offset + limit}`으로 계속 읽으라는 안내를 자동으로 붙입니다. `_MAX_READ_NOTICE_LINES = 2`입니다.
  - **멀티모달:** 비디오는 `_VIDEO_SAMPLING_RATE = 0.5`초 간격 프레임으로 샘플링하고, 모델이 미디어를 거부하면 `_replace_rejected_file_content`로 제거합니다.
  - **안전장치:** `_parallel_file_mutation_error`는 같은 경로에 대한 병렬 쓰기/편집을 차단합니다.
- **실제 구현 코드:**
  [filesystem.py (L99-L118)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L99-L118) · [filesystem.py (L126-L151)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L126-L151) · [filesystem.py (L220-L246)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L220-L246) · [filesystem.py (L305-L333)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/filesystem.py#L305-L333) · [_nvidia_nemotron_3_ultra.py (L148-L208)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/profiles/harness/_nvidia_nemotron_3_ultra.py#L148-L208)
- **장점:**
  - 원본이 손실 없이 보존되어 언제든 다시 참조할 수 있습니다.
  - 도구 종류(grep, execute, 파일 읽기)와 무관하게 범용으로 적용됩니다.
  - 추가 LLM 호출 없이 미들웨어 한 겹으로 해결합니다.
- **단점:**
  - `read_file` 왕복이 늘어나 지연과 턴 수가 증가합니다.
  - 미리보기만 보고 "필요 없다"고 오판할 위험이 있습니다.
  - 스토리지 장애가 나면 결과가 유실됩니다.
- **적용하기 좋은 상황:** grep이나 테스트 실행처럼 출력 크기를 예측할 수 없는 도구가 많은 코드베이스 탐색 에이전트에 적합합니다.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - filesystem.py L126-135 레거시 메시지: *"You can read the result from the filesystem by using the read_file tool, but make sure to only read part of the result at a time. You can do this by specifying an offset and limit in the read_file tool call."*
    - _nvidia_nemotron_3_ultra.py L202-207: *"The file likely continues past this window. To read further, call read_file again with offset={offset + limit}"*
    - 이 메커니즘에 대한 Issue/PR 논의는 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - continuation 안내를 범용 미들웨어가 아닌 모델별 하네스 프로파일로 분리한 것은, 특정 모델(Nemotron)이 limit에 맞춰 잘린 결과를 파일 끝으로 오인하는 문제를 **모델 특화로** 해결하려는 의도로 보입니다.
    - 헤드/테일 미리보기는 로그나 스택트레이스처럼 "앞에는 맥락, 뒤에는 결론/에러"가 있는 출력의 특성을 반영한 것으로 추정됩니다.

---

### 해결 방식 D. Browser Use 1.0 — DOM 직렬화 계층 자체를 폐기하고, 모델이 Python으로 직접 추출하며 출력은 12,000자에서 절단

- **동작 흐름:** `모델이 python(code) 도구 호출 → repl.call('exec', ...)로 워커 서브프로세스에서 셀 실행 → stdout/stderr를 셀별 파일에 기록 → clip(text, path)이 12,000자 초과분을 자르고 '[Truncated. Full captured output: {path}]' 부착 → loop.python()이 출력에 오류를 붙여 도구 결과로 반환`
- **핵심 구현 디테일:**
  - **패러다임 전환:** 0.x는 "DOM 전체를 직렬화한 뒤 그중 일부를 보여주는" 방식이었습니다. 1.0은 `browser_use.dom` 모듈을 제거했습니다(`legacy.py`에서 `_IN_PYTHON`으로 매핑). 이제 모델이 `js()`나 raw CDP로 **자기가 필요한 필드만** 골라 `print`합니다. 선별 로직이 프레임워크 코드에서 모델이 작성하는 코드로 넘어간 것입니다.
  - **절단 상수:**
    - `MAX_OUTPUT_CHARS = 12_000`: 셀당 출력 상한이며, 단순 head 절단입니다.
    - `MAX_IMAGES_PER_CELL = 4`, `MAX_IMAGE_SIDE = 2048`
    - `MAX_IPC_REQUEST = 65_536 - 128`
  - **절단 위치:** 부모 프로세스가 아니라 **워커**에서 자릅니다. `_head`는 행(hang)된 셀이 기가바이트를 출력했어도 파일 앞부분만 읽습니다.
  - 전문은 디스크 파일에 남으므로, 모델은 다음 셀에서 그 파일을 Python으로 grep하거나 슬라이싱할 수 있습니다.
- **실제 구현 코드:**
  [session.py (L42-L42)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L42-L42) · [session.py (L208-L219)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/session.py#L208-L219) · [worker.py (L63-L64)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/repl/worker.py#L63-L64) · [legacy.py (L23-L23)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/legacy.py#L23-L23) · [loop.py (L209-L211)](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L209-L211)
- **장점:**
  - 거대한 DOM 직렬화 비용(O(n²) 캡처, 타임아웃)이 근원적으로 사라집니다.
  - 페이지 구조가 제각각이어도 모델이 상황별로 정밀하게 추출합니다.
  - 절단된 전문이 파일로 남아 원본을 다시 참조할 수 있습니다.
- **단점:**
  - 추출 품질이 전적으로 모델의 코드 작성 능력에 달려 있습니다.
  - head 절단이라 출력 뒷부분의 중요 정보는 파일을 다시 읽어야 보입니다.
  - 모델이 `print(document.body.outerHTML)` 습관을 가지면 매 스텝 12,000자가 누적됩니다.
- **적용하기 좋은 상황:** 코드 작성 능력이 강한 프런티어 모델을 쓰고, 구조가 제각각인 웹페이지에서 정밀 추출을 해야 하는 작업에 적합합니다.
- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - session.py L42 주석: *"per cell, cut in the worker so a huge print never crosses the channel"*
    - session.py L214 `_head` docstring: *"a cell may have printed gigabytes before it hung"*
    - worker.py L64 주석: *"full-page captures exceeded OpenAI's 30k-patch limit (bub2-002)"*
    - legacy.py L76: `browser_use.dom` → `_IN_PYTHON`
    - PR #4587과 #5541은 0.x DOM 직렬화기에 대한 개선 이력입니다(3장 참조).
  - 🧠 **AI 코드 추론:**
    - PR #4587처럼 대형 DOM 직렬화의 성능·정확도 문제를 계속 패치하는 대신, 추출 책임을 모델 코드로 넘겨 **계층 자체를 없앤** 결정으로 보입니다.
    - 워커 측 절단은 IPC 대역과 부모 프로세스 메모리 폭주를 원천 차단하려는 설계입니다.

---

## 3. Issue · PR 의사결정 과정 추적

### 3-1. browser-use: "DOM 직렬화를 고치자" → "DOM 직렬화를 없애자"

```mermaid
flowchart LR
  A["PR #4587: 20k 요소 페이지 DOM 캡처 O(n²), 수백 초"] --> B["연속 5회 캡처 실패로 에이전트 종료"]
  B --> C["패치: set 변환, _MAX_RECTS=5000, 10k 초과 시 리스너 탐지 생략, 네트워크 대기 2초"]
  C --> D["PR #5541: 이미지 전용 클릭 요소 식별 불가 → alt/title/aria-label 노출, 3개·100노드·100자 상한"]
  D --> E["1.0: browser_use.dom 제거, 모델이 Python/CDP로 직접 추출"]
  E --> F["남은 한계: 추출 품질이 모델 코드 능력에 의존, head 절단"]
```

- **[PR #4587 — perf: fix O(n²) bottlenecks in DOM capture for heavy pages](https://github.com/browser-use/browser-use/pull/4587)**
  - 📌 **개발자 직접 근거:** 20k 요소 페이지에서 캡처에 수백 초가 걸려 타임아웃이 났고, 연속 5회 실패로 에이전트가 종료되었습니다. 해결책은 다음과 같았습니다.
    - `isClickable` 목록을 set으로 변환
    - `RectUnionPure`에 `_MAX_RECTS = 5000` 상한
    - 요소가 10k를 넘으면 JS 리스너 탐지 생략
    - 대기 중 네트워크 요청 확인에 2초 타임아웃
  - 🧠 **AI 코드 추론:** 모든 수정이 "상한을 두고, 넘으면 정보를 포기"하는 형태입니다. 직렬화기가 커버해야 할 페이지 규모가 계속 커지면서 패치가 땜질 성격을 띠게 되었고, 이것이 1.0의 구조 전환 동기로 보입니다.
- **[PR #5541 — fix(dom): expose image context for clickable elements](https://github.com/browser-use/browser-use/pull/5541)**
  - 📌 **개발자 직접 근거:** 텍스트가 없는 이미지 전용 클릭 요소가 직렬화 결과에서 서로 구분되지 않았습니다. 하위 이미지의 alt, title, aria-label, 파일명을 부모 요소에 노출했고, 이미지 3개, 순회 노드 100개, 값당 100자로 제한했습니다.
  - 🧠 **AI 코드 추론:** 직렬화 방식은 "무엇을 남길지"를 프레임워크가 미리 정해야 해서, 새로운 UI 패턴이 나올 때마다 규칙을 추가해야 합니다. 이 PR은 그 전형적 사례입니다. 1.0은 이 판단을 모델에게 위임해 규칙 추가 부담을 없앴습니다. 대가로 품질 변동성을 받아들인 셈입니다.

### 3-2. Aider: 선별 품질 = 언어 커버리지

```mermaid
flowchart LR
  A["Issue #3578: Scala가 repo map에 없음"] --> B["PR #3633: 공식 tree-sitter-scala tags.scm 도입"]
  B --> C["PR #3679: OCaml .ml/.mli 추가, .mli 우선 아이디어 제시"]
  C --> D["PR #5132: bash-tags.scm 작성, 출처·라이선스 검증"]
  D --> E["남은 한계: 쿼리 이중 유지, .mli 우선 로직 미구현, 테스트 실패 보고"]
```

- **[PR #3633 — feat: add repomap support for Scala](https://github.com/Aider-AI/aider/pull/3633)**
  - 📌 **개발자 직접 근거:** Scala 파일이 repo map에서 빠지는 문제(#3578)가 계기였습니다. 메인테이너가 scm 출처와 라이선스를 확인했고, 공식 tree-sitter-scala 저장소의 tags.scm에서 가져온 것으로 답변되었습니다.
- **[PR #3679 — feat: add repomap support for ocaml/ocaml_interface](https://github.com/Aider-AI/aider/pull/3679)**
  - 📌 **개발자 직접 근거:** 작성자는 ".mli가 있으면 외부 인터페이스인 .mli 태그만 쓰는 편이 낫다"는 아이디어를 냈지만 구현되지 않았습니다. 병합 후 ocaml_interface 테스트 실패가 보고되었습니다.
  - 🧠 **AI 코드 추론:** 이 아이디어는 "같은 심볼의 중복 표현 중 정보 밀도가 높은 쪽만 남긴다"는 선별 최적화입니다. 헤더/구현이 분리된 C/C++에도 일반화할 수 있는 미해결 과제입니다.
- **[PR #5132 — feat: add bash tree-sitter tags for repomap support](https://github.com/Aider-AI/aider/pull/5132)**
  - 📌 **개발자 직접 근거:** `function_definition`과 `variable_assignment`를 definition으로, `command`를 reference로 캡처했습니다. `grep_ast`는 이미 .sh/.bash/.zsh를 bash 파서에 매핑하고 있어 tags 파일만 빠진 상태였습니다. 쿼리를 tree-sitter-language-pack과 tree-sitter-languages 두 디렉터리에 중복 유지해야 한다는 한계가 남았습니다.
  - 🧠 **AI 코드 추론:** RepoMap의 선별 알고리즘은 언어 중립적이지만, 입력이 되는 태그는 언어별 수작업에 의존합니다. 태그가 없는 언어의 파일은 **순위 경쟁에 참가조차 못 합니다.** 다언어 저장소에서 체계적 편향이 생길 수 있다는 뜻입니다.

### 3-3. GraphRAG: 토큰 예산 계산의 정확성과 캐시 안정성

```mermaid
flowchart LR
  A["tiktoken 직접 호출로 비 OpenAI 모델 토큰 계산 부정확"] --> B["PR #2051: Tokenizer 인터페이스 + 팩토리"]
  C["커뮤니티 리포트 컨텍스트 순서가 실행마다 달라 캐시 불안정"] --> D["PR #1456: 컨텍스트 생성 시마다 정렬"]
  B --> E["남은 한계: 청킹 encoding_model 통합은 v3로 연기"]
  D --> E
```

- **[PR #2051 — Tokenizer](https://github.com/microsoft/graphrag/pull/2051)**
  - 📌 **개발자 직접 근거:** tiktoken을 직접 호출하고 있어 litellm이 지원하는 다른 모델의 토큰 계산이 부정확했습니다. Tokenizer 인터페이스와 팩토리를 도입해 프로바이더별 encoder/decoder를 쓰도록 바꾸었고, 수동 `encoding_model` 지정은 유지했습니다. 청킹은 여전히 `ChunkingConfig`의 `encoding_model`을 씁니다. 이 부분을 통합하면 breaking change가 되므로 v3로 미뤘습니다.
  - 🧠 **AI 코드 추론:** `max_context_tokens * community_prop` 같은 비율 배분은 토큰 계산이 정확하다는 전제 위에서만 의미가 있습니다. 토크나이저가 다르면 "12,000 토큰 예산"이 실제로는 초과되거나 미달될 수 있습니다.
- **[PR #1456 — Refactor Create Final Community reports to simplify code](https://github.com/microsoft/graphrag/pull/1456)**
  - 📌 **개발자 직접 근거:** 리포트 컨텍스트 순서가 실행마다 달라 캐시 엔트리가 불안정했습니다. 그래서 컨텍스트를 생성할 때마다 정렬하도록 했습니다. PR 본문에는 관련 이슈나 상세 변경 목록이 없습니다.
  - 🧠 **AI 코드 추론:** 선별된 컨텍스트의 **순서까지 결정적**이어야 LLM 캐시(그리고 프롬프트 캐시)가 적중합니다. "무엇을 넣을까"만큼 "어떤 순서로 넣을까"도 비용에 직결된다는 교훈입니다.

### 3-4. Deep Agents

- 수집된 PR/Issue 데이터에 명시적 언급 없음.
- 추가 조사 키워드: `offload tool result`, `TOO_LARGE_TOOL_MSG`, `read_file offset limit`, `content preview head tail`, `Nemotron read_file continuation`, `token limit before evict`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | GraphRAG | Aider | Deep Agents | browser-use 1.0 |
|---|---|---|---|---|
| 핵심 메커니즘 | 사전 구축 그래프·커뮤니티 요약 + 소스별 토큰 비율 분할 | tree-sitter 심볼 태그 순위화 → 예산 내 골격 지도 | 임계값 초과 결과 파일 오프로드 + 헤드/테일 미리보기 | DOM 직렬화 폐기, 모델이 코드로 직접 추출 + 12,000자 절단 |
| 판단 기준 / 트리거 | 쿼리 임베딩 → 엔티티 top-k, `community_prop=0.15`/`text_unit_prop=0.5`, 커뮤니티 초과 시 `CONTEXT_EXCEED_FLAG` | `map_tokens=1024`, 채팅 파일 0개면 `map_mul_no_files`배 확장(상한 window-4096) | 결과 토큰 수가 임계값 초과 | `MAX_OUTPUT_CHARS=12_000`, 이미지 4장/2048px |
| 처리 시점 | 인덱싱(오프라인) + 쿼리 직전 | 매 요청 직전(mtime 캐시) | 도구 결과 반환 직후 | 셀 실행 중(워커 내부) |
| 원본 재참조 가능 여부 | 부분적. 텍스트유닛은 원문이지만 상위 커뮤니티는 요약으로 대체되어 손실 | 가능. 파일을 채팅에 추가하면 전문 | 가능. `read_file` 페이지네이션 | 가능. 전문 파일 경로 안내 |
| 추가 LLM 호출 비용 | 높음. 인덱싱 추출·요약, 동적 선별 평가 호출 | 0. 정적 분석 | 0. 단, 재조회 턴 증가 | 0. 단, 추출 코드 작성 턴 필요 |
| 예상 위험 / 실패 모드 | 고정 비율 부적합, 하위 요약 환각 전파, 히스토리 과다 시 근거 축소, threshold 과다 시 누락 | RecursionError로 맵이 조용히 비활성화, 미지원 언어 배제, 과다 map_tokens로 혼란 | 미리보기만 보고 오판, 스토리지 장애 시 유실, offset 오류로 중복/누락 | 모델이 전체 HTML을 print하는 습관, head 절단으로 꼬리 정보 은폐 |

**아키텍처 선택 가이드 (If-Then):**

- **If** 데이터가 비교적 정적인 문서 코퍼스이고 "전역 주제" 질문이 중요하다 → **GraphRAG**식 사전 계층 요약을 쓰십시오. 인덱싱 비용을 감당할 수 있고 재인덱싱 주기를 관리할 수 있을 때만 해당합니다.
- **If** 질문이 특정 엔티티 중심이고 요약과 근거를 함께 보여줘야 한다 → GraphRAG Local Search식 **섹션별 토큰 비율 분할**을 쓰십시오. 사실형 질문이 많으면 DRIFT처럼 `text_unit_prop`을 0.9까지 올리십시오.
- **If** 대상이 코드베이스이고 에이전트가 편집 위치를 스스로 찾아야 한다 → **Aider RepoMap**식 심볼 골격 지도를 쓰십시오. LLM 비용 없이 구조적 시야를 줍니다.
- **If** 도구 출력 크기를 예측할 수 없다(grep, 테스트 로그, API 응답) → 어떤 선별 전략을 쓰든 **Deep Agents식 오프로드를 안전망으로 반드시** 두십시오.
- **If** 대상 구조가 매번 다르고(웹페이지) 강한 코드 모델을 쓸 수 있다 → **browser-use 1.0**식 모델 주도 추출을 쓰십시오. 약한 모델이면 0.x식 직렬화(상한 포함)가 더 안정적입니다.
- **하이브리드가 기본값입니다.** 실전에서는 사전 선별 계층(RepoMap 또는 GraphRAG 비율 배분)과 사후 안전망 계층(오프로드 + 절단 + 전문 파일 경로)을 **함께** 둡니다. 사전 선별은 평균 비용을 낮추고, 사후 안전망은 최악의 경우를 막습니다. 두 계층은 역할이 겹치지 않습니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

**시나리오:** 사내 모노레포(약 5,000 파일, Python/TypeScript/Bash 혼합)와 운영 런북 문서(약 2,000페이지)를 대상으로 하는 **장애 RCA 에이전트**입니다. 알람이 오면 관련 코드 경로와 런북 절차를 찾아 원인 가설과 수정 위치를 제시합니다.

**비교 실험군 설계:**

- **Baseline (A) — 단순 RAG + 무제한 도구 출력:**
  - 쿼리 임베딩으로 코드/문서 청크 top-20을 그대로 주입합니다.
  - grep이나 로그 조회 결과는 원문 그대로 반환합니다(컨텍스트 한도 초과 시 앞에서 자름).
- **후보 B — Aider식 RepoMap:**
  - 알람 스택트레이스에 언급된 파일명과 식별자를 `mentioned_fnames`/`mentioned_idents`로 넘깁니다.
  - tree-sitter 태그 골격 지도를 `map_tokens=1024`로 주입하되, 초기 턴에는 확장 배수를 적용합니다.
  - 런북은 Baseline과 같은 RAG를 씁니다.
- **후보 C — Deep Agents식 오프로드:**
  - Baseline과 같은 RAG에, 도구 출력이 임계값(예: 2,000 토큰)을 넘으면 파일로 오프로드합니다.
  - 컨텍스트에는 헤드/테일 미리보기만 남기고, `read_file(offset, limit)`과 continuation 안내를 제공합니다.
- **하이브리드 (D):**
  - RepoMap(코드 골격) + GraphRAG식 섹션 비율(예: 코드 골격 25% / 런북 요약 15% / 원문 근거 60%)로 컨텍스트를 조립합니다.
  - 모든 도구 출력에 오프로드 안전망을 적용합니다.
  - 순서를 결정적으로 정렬해(PR #1456 교훈) 프롬프트 캐시 적중을 노립니다.

**측정 지표:**

- RCA 정답률: 사후 포스트모템의 실제 원인 파일·함수와 일치하는지로 판정합니다.
- 정답 파일 recall@컨텍스트: 정답 파일이 최초 컨텍스트에 등장하는지 봅니다.
- 세션당 입력 토큰 총합, p95 세션 지연, 도구 재호출(`read_file`) 횟수, 프롬프트 캐시 적중률을 함께 측정합니다.

**반증 가능 가설:**

1. **H1:** B는 A 대비 정답 파일 recall을 15%p 이상 높이면서 세션 입력 토큰을 30% 이상 줄인다.
   - 반증 조건: recall 향상이 5%p 미만이면, 스택트레이스 기반 식별자 언급만으로도 충분하다는 뜻이므로 RepoMap의 가치는 제한적입니다.
2. **H2:** C는 A 대비 세션 입력 토큰의 p95를 50% 이상 줄이지만, `read_file` 재호출 때문에 p95 지연이 20% 이상 늘어난다.
   - 반증 조건: 지연 증가가 5% 미만이면 미리보기만으로 판단이 끝나는 경우가 대부분이라는 뜻이고, 임계값을 더 낮출 여지가 있습니다.
3. **H3:** D는 B와 C 중 더 나은 쪽보다 RCA 정답률이 같거나 높으면서 토큰은 더 적다. 결정적 정렬로 캐시 적중률은 A 대비 2배 이상이다.
   - 반증 조건: D의 정답률이 B보다 낮으면, 섹션 비율 고정이 오히려 근거 원문을 굶기고 있다는 뜻입니다. 원문 비율을 0.9(DRIFT 설정)로 올린 변형으로 재검증합니다.
4. **H4 (실패 모드 검증):** 테스트 로그가 50,000 토큰인 알람 케이스에서 A는 컨텍스트 초과 오류 또는 핵심 에러 줄 누락이 30% 이상 발생하고, C와 D는 5% 미만이다.

---

## 6. 적용 조건 및 남은 한계

**오픈소스들이 아직 완전히 해결하지 못한 엣지 케이스:**

- **적응적 예산 배분 부재:** GraphRAG의 비율은 고정값입니다. 질문 유형(요약형 vs 사실형)에 따라 비율을 바꾸는 로직은 어디에도 없고, 검색 모드를 바꾸는 수동 선택에 의존합니다.
- **조용한 실패:** Aider는 RecursionError가 나면 `max_map_tokens = 0`으로 맵을 끕니다. GraphRAG는 히스토리 토큰이 많으면 근거 원문 예산이 줄어듭니다. 둘 다 사용자 입장에서는 눈에 띄지 않는 품질 저하입니다.
- **절단 위치의 맹점:** browser-use의 head 절단과 Deep Agents의 미리보기는 "중요 정보가 중간에 있는" 출력(대형 JSON 응답의 특정 필드 등)에 약합니다. 의미 기반 절단이나 요약은 구현되어 있지 않습니다.
- **요약 오류 전파:** GraphRAG의 하위 리포트 대체는 하위 요약의 환각을 상위로 누적시킬 수 있습니다. 이를 검증하는 단계는 수집된 코드에 없습니다.
- **언어/구조 커버리지 편향:** Aider의 tags.scm이 없는 언어는 순위 경쟁에서 배제됩니다. `.mli` 우선 선택 같은 중복 제거도 미구현 상태입니다.

**프로덕션 도입 체크리스트:**

1. **토크나이저 일치 확인:** 예산 계산에 쓰는 토크나이저가 실제 서빙 모델과 같은지 확인하십시오(GraphRAG PR #2051). 근사 계산(Aider 샘플링)을 쓰면 안전 마진(padding)을 둡니다.
2. **사후 안전망 필수:** 사전 선별이 아무리 좋아도 예측 불가능한 도구 출력에 대한 상한과 오프로드는 별도로 두십시오. 절단은 워커/도구 측에서 수행하십시오(browser-use 교훈).
3. **선별 비활성화 관측성:** repo map 비활성화, 오프로드 실패, 섹션 예산 0 같은 이벤트를 메트릭과 로그로 노출하십시오.
4. **결정적 순서:** 선별 결과를 정렬해 프롬프트/LLM 캐시 적중을 보장하십시오. shuffle을 쓰면 `random_state`를 고정하십시오.
5. **재참조 경로 명시:** 잘랐다면 반드시 "전문은 어디에 있고 어떻게 더 읽는지"를 모델에게 알려주십시오. 모델에 따라 continuation 힌트가 필요한지 평가하십시오(Nemotron 사례).

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. GraphRAG처럼 섹션별 고정 비율로 토큰을 나누는 것과, 모든 후보를 하나의 관련도 점수로 정렬해 예산이 찰 때까지 채우는 것 중 무엇이 낫습니까?**
- **사고 포인트:**
  - 단일 점수 정렬은 이론적으로 최적이지만, 이질적인 소스(요약, 관계 테이블, 원문)의 점수가 같은 척도라는 보장이 없습니다.
  - 긴 원문이 높은 유사도로 예산을 독점하면 구조 정보가 빠집니다.
  - 고정 비율은 "각 소스의 최소 대표성"을 보장하는 대신 질문별 최적성을 포기합니다.
- **트레이드오프 설명:** 다음 순서로 답하면 좋습니다.
  1. 소스 간 점수 보정이 어렵다면 비율 분할이 더 견고합니다.
  2. 다음 단계로는 쿼리 유형 분류기로 비율 프리셋을 고르는 방식(DRIFT의 0.9 설정처럼)을 제안합니다.
  3. 그 위에 미사용 예산을 다른 섹션에 넘기는 롤오버를 추가합니다.

**Q2. browser-use는 왜 공들여 만든 DOM 직렬화기를 버렸을까요? 버리면 무엇을 잃습니까?**
- **사고 포인트:**
  - PR #4587과 #5541은 직렬화 방식에서 "무엇을 남길지"를 프레임워크가 미리 정해야 하고, 페이지 규모와 UI 패턴이 늘 때마다 상한과 규칙을 덧붙여야 함을 보여줍니다.
  - 모델 주도 추출은 이 판단을 실행 시점의 모델로 옮깁니다.
- **트레이드오프 설명:**
  - 얻는 것: 직렬화 비용과 타임아웃 제거, 페이지별 정밀 추출
  - 잃는 것: 결정성과 재현성, 약한 모델에서의 안정성, 접근성 트리 같은 표준화된 관측
  - "모델 역량이 하네스 복잡도를 대체할 수 있는 시점에 내린 결정"이며, 모델 티어에 따라 두 모드를 모두 지원하는 것이 현실적 답이라고 말할 수 있어야 합니다.

**Q3. Deep Agents식 오프로드를 도입했더니 에이전트가 미리보기만 보고 잘못된 결론을 내립니다. 어떻게 진단하고 고치겠습니까?**
- **사고 포인트:** 실패를 세 가지로 나눕니다.
  1. 미리보기 구성 문제: 헤드/테일에 핵심이 없음
  2. 모델의 재조회 의지 문제: 파일 끝으로 오인
  3. 임계값 문제: 너무 공격적
- **트레이드오프 설명:**
  - (2)는 Nemotron 프로파일의 `ReadFileContinuationNoticeMiddleware`처럼 모델별 힌트로 해결합니다.
  - (1)은 도구 유형별 미리보기 전략을 씁니다. 예를 들어 로그는 ERROR 줄 우선, JSON은 키 목록을 보여줍니다.
  - (3)은 임계값을 낮추면 토큰이 줄지만 왕복과 오판이 늘어나는 곡선을 실측해 정해야 합니다.
  - 지표로는 "오프로드 후 read_file 호출률"과 "오프로드 세션의 정답률"을 함께 봐야 한다고 답합니다.

**Q4. Aider RepoMap은 채팅 파일이 없을 때 예산을 늘립니다. 반대로 파일이 많아졌을 때 맵을 줄이는 것이 맞습니까? 그리고 대형 저장소에서 맵이 조용히 꺼지는 문제는 어떻게 다루겠습니까?**
- **사고 포인트:**
  - 탐색 단계에서는 시야(recall)가, 편집 단계에서는 집중(precision)이 중요합니다. 채팅 파일 유무는 이 단계를 구분하는 값싼 프록시입니다.
  - 다만 채팅 파일이 많아지면 그 파일들 자체가 예산을 먹습니다. 따라서 맵은 "남은 윈도우" 기준으로도 상한을 둬야 합니다(이미 `max_context_window - 4096` 상한이 있음).
- **트레이드오프 설명:**
  - RecursionError 비활성화는 "실패해도 작업은 계속한다"는 가용성 우선 선택입니다.
  - 하지만 품질 저하가 보이지 않으므로, 프로덕션에서는 경고·메트릭으로 노출하고 `--subtree-only`나 `.aiderignore`로 범위를 줄여 재시도하는 단계적 폴백을 설계하겠다고 답합니다.
  - 태그 캐시가 dict로 폴백하는 것과 같은 원칙입니다. 다만 캐시 폴백과 달리 맵 비활성화는 정확성에 영향을 주므로 더 시끄럽게 알려야 한다는 구분이 핵심입니다.
