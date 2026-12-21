---
chapter: "02"
chapter_title: "Memory"
problem_id: "02-02"
title: "단기·작업·장기 메모리의 경계와 망각 기준을 어떻게 설계하는가"
repos: ["mem0", "crewai", "deepagents", "lightrag"]
tags: ["memory-scope", "forgetting-policy", "recency-decay", "consolidation", "multi-tenant-isolation", "source-cap"]
---

# Chapter 02. Memory — 문제 02. 단기·작업·장기 메모리의 경계와 망각 기준을 어떻게 설계하는가

> **핵심 질문:** 무엇을 기억하고 언제 잊어야 하는가?

## 1. 발생 상황 (Problem Statement)

에이전트를 처음 만들 때 가장 쉬운 방법은 "모든 대화를 벡터 DB에 넣고 top-k로 꺼내기"입니다. 데모 단계에서는 문제가 보이지 않습니다. 운영이 몇 주만 이어져도 다음 장애가 순서대로 나타납니다.

| 증상 | 발생 조건 | 결과 |
|---|---|---|
| **스코프 누출 (cross-tenant leakage)** | user/agent/run 구분 없이 같은 컬렉션에 저장합니다. 또는 호출자가 자유형 `metadata`에 `user_id`를 직접 넣을 수 있습니다. | A 사용자의 선호나 기밀이 B 사용자 응답에 섞입니다. 보안 사고로 이어집니다. |
| **낡은 사실의 재등장 (stale recall)** | "서버는 us-east-1에 있다"가 저장된 뒤 마이그레이션이 일어납니다. 새 사실과 옛 사실이 모두 남고, 벡터 유사도는 둘 다 높게 나옵니다. | 에이전트가 이미 폐기된 정보로 행동합니다. RCA 에이전트라면 잘못된 리전을 조사합니다. |
| **근접 중복 누적** | 재시도나 at-least-once 저장 때문에 같은 사실이 N번 저장됩니다. | top-k 슬롯을 중복이 차지해 다른 근거가 밀려납니다. 검색 다양성이 무너집니다. |
| **단기 버퍼 무한 증가** | 세션 메시지에 상한이 없습니다. | 저장소와 프롬프트 토큰이 함께 늘어납니다. 비용이 폭증하고 지연도 커집니다. |
| **장기 지식 필드 비대화** | 같은 엔티티에 새 문서가 올 때마다 description과 출처를 append합니다. | 엔티티 하나의 설명이 수만 토큰이 됩니다. 요약 비용이 커지고 추적 메타데이터도 터집니다. |
| **절차 지식의 과다 노출** | 모든 도구와 스킬 설명을 처음부터 시스템 프롬프트에 넣습니다. | 컨텍스트가 낭비됩니다. 도구 선택 혼란과 불필요한 도구 호출이 생깁니다. |

결국 이 문제는 세 가지 설계 결정으로 나뉩니다.

1. **경계(Scope):** 이 정보는 누구의 것이고, 얼마나 오래 유효한가? (세션/run, 유저, 앱/조직)
2. **망각 메커니즘(Forgetting):** 물리적으로 지우는가(eviction, 절단), 점수에서 밀어내는가(decay), 합치는가(consolidation, 요약)?
3. **망각 트리거(Trigger):** 쓰기 시점에 처리하는가, 읽기 시점에 처리하는가, 임계값을 넘었을 때 처리하는가?

이번 장에서 볼 4개 오픈소스는 이 세 축에서 서로 다른 지점을 선택했습니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Mem0 — 저장소 수준에서 단기/장기를 물리적으로 분리하고, 엔티티 스코프를 하드 필터로 강제

Mem0에는 두 개의 메커니즘이 함께 동작합니다. (1) SQLite 기반 단기 버퍼와 감사 이력, (2) `user_id`/`agent_id`/`run_id` 스코프 격리입니다.

- **동작 흐름 (단기 버퍼):**
  `save_messages(messages, session_scope)` → 같은 트랜잭션에서 `ORDER BY created_at DESC LIMIT 10` 밖의 행을 DELETE → `get_last_messages(limit=10)`가 DESC로 최신 N개를 뽑은 뒤 ASC로 재정렬해 반환

- **동작 흐름 (스코프 격리):**
  `_reject_top_level_entity_params`(top-level 엔티티 kwargs 거부, `filters` 사용 강제) → `_validate_and_trim_entity_id`(int→str, 앞뒤 공백 제거, 내부 공백 거부) → `_build_filters_and_metadata`(저장용 `base_metadata_template`과 질의용 `effective_query_filters` 분리 생성) → `_strip_identity_keys`(metadata 안의 식별 키 제거, 값이 달라졌으면 warning) → Qdrant `_create_filter_indexes`(스코프 필드에 keyword 인덱스 생성)

- **핵심 구현 디테일:**
  - **단기 버퍼 상한은 하드코딩된 10입니다.** 별도 GC 잡이 없습니다. 쓰기 경로에서 즉시 eviction하므로 어느 시점에서든 scope당 최대 10행이 보장됩니다. 주석에 따르면 DELETE 서브쿼리를 derived table로 한 번 감쌌습니다. SQLite가 바깥 `NOT IN`을 평가하기 전에 `ORDER BY ... LIMIT`을 먼저 materialize하도록 강제하려는 장치입니다. SQLite에서는 서브쿼리의 `ORDER BY`/`LIMIT`이 기대대로 평가되지 않을 수 있습니다. 이 부분을 건드리지 않으려고 쿼리 플래너 수준에서 방어한 것입니다.
  - **감사 이력:** `history` 테이블은 `id, memory_id, old_memory, new_memory, event, created_at, updated_at, is_deleted, actor_id, role` 컬럼으로 모든 변경을 기록합니다. `get_history(memory_id)`는 `created_at ASC` 순서로 반환합니다. 대량 기록에는 `batch_add_history`(executemany)를 씁니다. 전체 삭제는 `DELETE_ALL_BATCH_SIZE = 1000` 단위로 처리합니다.
  - **스키마 진화:** `_migrate_history_table`은 구 테이블을 rename한 뒤 **교집합 컬럼만** 복사합니다. 이 작업은 트랜잭션 안에서 실행됩니다.
  - **식별 키 집합:** `ENTITY_PARAMS = {'user_id', 'agent_id', 'run_id'}`, `_IDENTITY_KEYS = ENTITY_PARAMS | {'actor_id'}`입니다. Actor 필터는 명시적 `actor_id`를 먼저 보고, 없으면 `filters['actor_id']`를 봅니다.
  - **기본 `db_path = ':memory:'`** 입니다. 영속 경로를 지정하지 않으면 재시작할 때 이력이 모두 사라집니다.
  - **장기 메모리의 시간 기반 망각은 OSS에 없습니다.** `main.py` 상단에서 `detect_decay_usage_from_delete` 같은 notice 훅을 import합니다. 사용자가 반복 삭제나 대량 삭제로 decay를 흉내 내는 패턴을 감지하면 플랫폼 기능으로 안내합니다.

- **실제 구현 코드:**
  [storage.py (L257-L296)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L257-L296) · [storage.py (L298-L320)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L298-L320) · [storage.py (L150-L225)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L150-L225) · [storage.py (L20-L100)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L20-L100) · [main.py (L28-L50)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L28-L50) · [main.py (L134-L172)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L134-L172) · [main.py (L175-L201)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L175-L201) · [main.py (L314-L355)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L314-L355) · [qdrant.py (L183-L201)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/vector_stores/qdrant.py#L183-L201)

- **장점:**
  - 단기 버퍼의 크기 상한을 구조적으로 보장합니다. 운영자가 GC를 잊어도 저장소가 무한히 커지지 않습니다.
  - old→new 감사 로그가 있어서 LLM이 잘못 판정한 UPDATE/DELETE를 추적하고 복구할 근거가 남습니다.
  - 식별 키를 "생성 경로와 갱신 경로 양쪽에서" 제거합니다. 자유형 메타데이터를 이용한 스코프 탈출이 원천 차단됩니다.
- **단점:**
  - 10개 윈도우는 설정할 수 없습니다. 긴 디버깅 세션에서는 앞부분 맥락이 손실됩니다.
  - 장기 메모리 망각은 OSS에 없습니다. 장기 계층은 계속 누적됩니다.
  - 단일 SQLite 커넥션과 `threading.Lock` 구조여서 다중 프로세스 확장에 한계가 있습니다. 로컬 Qdrant에서는 payload 인덱스가 생성되지 않아 필터 성능이 떨어집니다.
  - 스코프는 고정 필드 3~4개로만 표현합니다. 조직/팀처럼 계층형 스코프가 필요하면 직접 매핑해야 합니다.
- **적용하기 좋은 상황:** 여러 사용자와 에이전트가 하나의 메모리 백엔드를 공유하는 멀티테넌트 서비스. 또는 감사가 필요한 단일 노드 임베디드 에이전트.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `storage.py` L279-281 주석: *"Evict old messages beyond the most recent 10 for this scope. Wrapped in a derived table to force SQLite to materialize the ORDER BY before the outer NOT IN evaluates it."*
    - `main.py` L138-139 주석: *"Tenant-scoping fields that caller-supplied metadata must never set, on either the creation or the update path (issues #4490, #6277, #6655)."* 스코프 누출이 **세 개의 서로 다른 이슈에서 반복 보고**되었다는 사실이 주석에 남아 있습니다.
    - `main.py` L330-332 docstring: *"identity keys in input_metadata are dropped, so freeform metadata cannot place a memory into an unrequested scope."*
    - PR #5494: *"decay usage notice for repeated deletes / bulk deletes"*. OSS 사용자가 decay를 반복 삭제로 우회하고 있었다는 문제 인식이 담겨 있습니다.
  - 🧠 **AI 코드 추론:**
    - 쓰기 시점 즉시 eviction은 "상한 보장"을 "코드 단순성"과 맞바꾼 선택입니다. 백그라운드 잡이 실패하거나 지연되는 실패 모드를 아예 없앴습니다.
    - `history`를 벡터 스토어와 별도인 SQLite에 둔 이유는 15종 이상의 벡터 스토어 어댑터 중 무엇을 쓰든 감사 기능이 동일하게 동작하게 하려는 것으로 보입니다.
    - `run_id`는 작업(task) 메모리, `user_id`는 장기 메모리 경계로 쓰라는 의도로 추정됩니다. 다만 스코프마다 다른 망각 정책(예: run 스코프는 N일 후 만료)을 거는 로직은 코드에 없습니다. 경계는 있지만, 경계별 수명 정책은 사용자 몫입니다.
    - 식별 키 제거를 예외가 아니라 warning으로 처리한 것은 하위 호환성 때문으로 보입니다. 그 대가로 호출자 실수가 조용히 무시될 수 있습니다.

---

### 해결 방식 B. CrewAI — 계층을 하나로 통합하고, 망각을 "삭제"가 아닌 "점수 감쇠 + 병합"으로 구현

- **동작 흐름:**
  `remember()` → `extract_memories_from_content`(LLM이 scope/카테고리/importance 추론) → `root_scope`가 있으면 추론 scope를 그 하위로 중첩(예: `/crew/research/<inferred_scope>`) → 유사도 ≥ `consolidation_threshold`인 기존 레코드를 최대 `consolidation_limit`개까지 비교해 병합/갱신/삭제 → `_submit_save`로 `max_workers=1` 백그라운드 풀에 저장(contextvars 복사) → `recall()` → `compute_composite_score` → 신뢰도 < `confidence_threshold_low`이면 `exploration_budget`만큼 심화 탐색

- **핵심 구현 디테일:**
  - **복합 점수 가중치:** `semantic_weight = 0.5`, `recency_weight = 0.3`, `importance_weight = 0.2`.
  - **반감기:** `recency_half_life_days = 30`. 최신성 점수는 30일마다 절반이 됩니다. 가중합이라는 PR 설명대로 계산해 보면 다음과 같습니다. 오늘 저장된 기억은 recency 기여가 0.3입니다. 30일 뒤 0.15, 90일 뒤 약 0.0375입니다. 오래된 기억이 잃는 점수는 **최대 0.3**입니다. 의미 유사도(0.5 비중)가 높은 오래된 기억은 여전히 상위에 올라올 수 있습니다. 즉 **망각은 확률적 후순위화이지 배제가 아닙니다.**
  - **Consolidation:** `consolidation_threshold = 0.85`, `consolidation_limit = 5`. 저장 전에 근접 중복 최대 5개와 비교하고 LLM이 병합/갱신/삭제를 결정합니다. 이 장치가 쓰기 시점의 충돌 해소를 맡습니다.
  - **적응형 회상:** `confidence_threshold_high = 0.8`, `confidence_threshold_low = 0.5`, `complex_query_threshold = 0.7`, `exploration_budget = 1`, `query_analysis_threshold = 200`. 신뢰도가 낮을 때만 탐색을 한 번 더 수행해 비용 상한을 둡니다.
  - **`read_only` 모드:** 저장과 접근 시간 갱신을 모두 막습니다. 공유 메모리를 조회 전용으로 운용할 때 쓰며, recency 점수가 조회만으로 오염되는 것도 막습니다.
  - **스토리지 해석:** `model_post_init`에서 필드를 `MemoryConfig`로 묶고 lancedb / qdrant-edge / 커스텀 백엔드를 선택합니다.

- **실제 구현 코드:**
  [unified_memory.py (L76-L164)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L76-L164) · [unified_memory.py (L211-L256)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L211-L256)

- **장점:**
  - `remember/recall/forget` 단일 API입니다. 개발자가 "이건 short-term인가 entity인가"를 고민하지 않아도 됩니다.
  - 데이터를 실제로 지우지 않으므로 잘못된 망각으로 인한 비가역적 손실이 없습니다.
  - Consolidation이 중복을 쓰기 시점에 정리하므로 at-least-once 저장 같은 상위 레이어의 단순화가 가능해집니다. (PR #8142 참조)
- **단점:**
  - 저장(추론, 병합)과 회상(심화 탐색) 모두 LLM 호출에 의존해 비용과 지연이 큽니다.
  - 물리적 삭제가 없어 스토리지와 후보 집합이 계속 커집니다.
  - 기본 LLM과 임베더가 OpenAI에 묶여 있어 키가 없으면 초기화에 실패합니다.
  - 스코프를 LLM이 추론하므로 **경계 자체가 확률적**입니다.
- **적용하기 좋은 상황:** 여러 실행에 걸쳐 축적되는 사실과 선호를 별도 스키마 설계 없이 재사용해야 하는 크루/플로우. 스코프 오분류가 보안 사고로 이어지지 않는 단일 조직 내부 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #4420: 결과는 *"composite score blending semantic similarity, recency, and importance -- not just vector distance"* 로 정렬됩니다.
    - PR #4420: ConsolidationFlow는 *"detects near-duplicate records and merges/updates/deletes them automatically"*.
    - PR #8142: *"delivery is at least once ... and memory consolidation normally merges the repeat"*.
    - `unified_memory.py` L112-115 주석: *"Recency score halves every N days (exponential decay)"*.
  - 🧠 **AI 코드 추론:**
    - 망각을 삭제가 아닌 감쇠로 구현해 데이터 손실 위험을 피했습니다. 그 대가로 스토리지 증가와 회상 노이즈를 감수했습니다.
    - `root_scope`는 LLM이 추론한 scope가 다른 크루 영역을 오염시키지 않도록 **결정적 prefix로 감싸는 안전장치**입니다. 확률적 분류 위에 결정적 경계를 한 겹 씌운 구조입니다.
    - 분석용 LLM을 복사해 `stream=False`로 두는 `_non_streaming_analysis_llm`은 에이전트의 스트리밍 설정이 내부 분석 경로에 새어 들어가지 않게 하려는 의도로 보입니다.
    - `exploration_budget = 1`은 적응형 회상의 장점을 살리면서 최악의 LLM 호출 수를 고정하려는 비용 가드로 보입니다.

---

### 해결 방식 C. Deep Agents — 장기 "절차적 메모리"(스킬)를 계층 레이어링하고, 작업 컨텍스트에는 읽힌 것만 공개

> Deep Agents의 이 메커니즘은 대화 사실을 기억하고 잊는 문제를 다루지 않습니다. 장기 저장된 절차 지식(SKILL.md + 연결 도구)이 **언제 작업 컨텍스트로 승격되는가**라는 경계 문제를 다룹니다. "무엇을 컨텍스트에 두지 않을 것인가"라는 관점에서 망각의 반대편인 **지연 로딩**을 설계한 사례로 읽어야 합니다.

- **동작 흐름:**
  `sources` 경로에서 SKILL.md 로드(base → user → project → team, 같은 이름은 나중 소스가 덮어씀) → 시스템 프롬프트에 스킬 이름과 설명만 공개(도구는 미공개) → 에이전트가 스킬 읽기 도구를 호출하면 `_find_skill_reads`가 감지 → 읽힌 스킬의 `metadata.include_tools`로 `_plan_disclosure` 수립 → `_acall_resolver`/`_call_resolver`로 실제 도구 인스턴스 획득 → 다음 모델 호출 요청에 공개된 도구 포함

- **핵심 구현 디테일:**
  - **스코프 레이어링:** base → user → project → team 순으로 덮어씁니다(last one wins). Mem0의 user/agent/run이 "데이터 소유권" 스코프라면, 이 구조는 "정책 우선순위" 스코프입니다.
  - **입력 방어 상수:** `MAX_SKILL_FILE_SIZE = 10 * 1024 * 1024`(10MB, DoS 방지), `MAX_SKILL_NAME_LENGTH = 64`, `MAX_SKILL_DESCRIPTION_LENGTH = 1024`, `MAX_SKILLS_LOAD_WARNINGS = 20`, `MAX_SKILL_LOAD_WARNING_LENGTH = 1000`. 시스템 프롬프트에 상시 들어가는 것은 이름과 설명뿐이므로 설명 길이 1024자가 사실상 "상시 노출 비용"의 상한 역할을 합니다.
  - **`SkillToolResolver`:** MCP 서버처럼 런타임에만 도구 이름을 알 수 있는 경우를 지원합니다. 리졸버는 매 모델 호출마다 실행될 수 있습니다.

- **실제 구현 코드:**
  [skills.py (L1-L98)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L1-L98) · [skills.py (L160-L202)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L160-L202) · [skills.py (L286-L320)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L286-L320)

- **장점:**
  - 초기 컨텍스트에는 스킬 목록만 들어가고 도구 스키마는 들어가지 않습니다. 수십~수백 개 도구 환경에서 효과가 큽니다.
  - 조직 → 팀 → 프로젝트 → 개인 순의 정책 오버라이드를 파일 레이어로 자연스럽게 표현합니다.
  - 스킬을 읽어야 도구가 나타나므로 맥락 없는 도구 호출이 줄어듭니다.
- **단점:**
  - 에이전트가 스킬 존재를 인지하지 못하면 도구가 영원히 공개되지 않습니다. 설명문 품질이 곧 recall 품질입니다.
  - 리졸버 결과를 캐싱하지 않으면 매 호출마다 외부 API를 부를 수 있습니다.
  - 같은 스레드에서 리졸버가 다른 도구 집합을 반환하면 프롬프트 캐시가 깨집니다.
  - **"한 번 공개된 도구를 언제 다시 숨기는가"** 라는 망각 기준은 수집된 데이터에 없습니다.
- **적용하기 좋은 상황:** 도구와 런북이 많은 사내 운영 에이전트. 조직 공통 스킬 위에 팀별 커스터마이징이 필요한 엔터프라이즈 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `skills.py` L8-13: *"Sources are loaded in order, with later sources overriding earlier ones when skills have the same name (last one wins). This enables layering: base -> user -> project -> team skills."*
    - `skills.py` L160-161: *"# Security: Maximum size for SKILL.md files to prevent DoS attacks (10MB)"*
    - PR #6552: 스킬에 연결된 도구가 처음부터 모두 노출되어 컨텍스트가 낭비되고 불필요한 도구 호출이 생긴다는 문제 제기 → `metadata.include_tools` 선언 후 스킬을 읽었을 때만 공개.
  - 🧠 **AI 코드 추론:**
    - 이 패턴은 "장기 메모리 → 작업 메모리" 승격을 **에이전트의 명시적 행동(스킬 읽기)** 에 연결합니다. 유사도 기반 자동 주입보다 오검색이 적고, 승격 이유를 추적하기 쉬운 구조입니다.
    - 이름 64자, 설명 1024자 제한은 보안 목적과 함께 "상시 노출되는 인덱스의 크기"를 묶어 두는 효과가 있습니다.

---

### 해결 방식 D. LightRAG — 장기 지식 노드에 "크기 임계값 기반 요약"과 "출처 개수 상한(KEEP/FIFO)"을 걸어 망각

- **동작 흐름:**
  새 문서에서 추출된 엔티티/관계를 기존 노드/엣지와 병합(description을 `GRAPH_FIELD_SEP`로 연결) → 조각 수 ≥ `DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE` 또는 토큰 > `DEFAULT_SUMMARY_MAX_TOKENS`이면 LLM 요약(입력 상한 `DEFAULT_SUMMARY_CONTEXT_SIZE`) → source_id 수가 상한을 넘으면 `DEFAULT_SOURCE_IDS_LIMIT_METHOD`로 절단 → file_path는 `DEFAULT_MAX_FILE_PATHS`개까지만 저장하고 나머지는 'truncated' 플레이스홀더로 표시 → `apply_relation_weight_floor`로 weight를 고유 증거 수 이상으로 보정 → 삭제 시 그래프 commit → 추적 행 삭제·commit → 벡터 flush

- **핵심 구현 디테일:**
  - **요약 트리거 (두 축):** `DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE = 8`(조각 수), `DEFAULT_SUMMARY_MAX_TOKENS = 1200`(토큰). 요약 목표는 `DEFAULT_SUMMARY_LENGTH_RECOMMENDED = 600`, 요약 LLM 입력 상한은 `DEFAULT_SUMMARY_CONTEXT_SIZE = 12000`입니다.
  - **출처 망각 상한:** `DEFAULT_MAX_SOURCE_IDS_PER_ENTITY = 200`, `DEFAULT_MAX_SOURCE_IDS_PER_RELATION = 200`, `DEFAULT_SOURCE_IDS_LIMIT_METHOD = 'KEEP'`. KEEP은 **가장 오래된 것을 유지**합니다. 상한에 도달한 뒤 들어오는 새 출처는 버려집니다. FIFO는 반대로 오래된 출처를 밀어냅니다.
  - **표시용 필드 상한:** `DEFAULT_MAX_FILE_PATHS = 75`. 넘으면 'truncated' 플레이스홀더로 바꿉니다.
  - **구분자:** `GRAPH_FIELD_SEP = '<SEP>'`. 데이터가 적재된 뒤에는 변경할 수 없습니다.
  - **증거 기반 weight 하한:** `relation_evidence_source_ids`가 플레이스홀더를 제외한 고유 증거 수를 계산합니다. `apply_relation_weight_floor`는 weight가 그 수보다 작아지지 않게 보정합니다.

- **실제 구현 코드:**
  [constants.py (L39-L59)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L39-L59) · [constants.py (L87-L107)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L87-L107) · [utils_graph.py (L173-L239)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/utils_graph.py#L173-L239)

- **장점:**
  - 전체 재인덱싱 없이 증분 병합이 가능하고, 노드 크기가 임계값으로 묶입니다.
  - 요약 트리거가 두 축이어서 "짧은 조각 다수"와 "긴 조각 소수" 패턴을 모두 잡습니다.
  - 증거 수 하한 덕분에 수동 편집이 근거를 왜곡하지 못합니다.
- **단점:**
  - KEEP 기본값에서는 최신 문서의 출처가 누락될 수 있습니다. 신선도가 중요한 도메인에서는 위험합니다.
  - LLM 요약 과정에서 세부 사실이 손실되거나 충돌 정보가 뭉개질 수 있습니다. 요약은 비가역 압축입니다.
  - 구분자를 바꿀 수 없어 스키마 진화 유연성이 낮습니다.
- **적용하기 좋은 상황:** 문서가 계속 누적되는 장기 운영 지식 그래프(사내 위키, 포스트모템 아카이브 등).

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `constants.py` 주석: KEEP은 가장 오래된 것을 유지하며 병합 작업이 적고 더 빠릅니다.
    - `constants.py` 주석: file_path 필드는 표시용일 뿐 질의 성능에 영향을 주지 않습니다.
    - `utils_graph.py` docstring: 관계 weight는 증거 수에 선택적 수동 boost를 더한 값이며, 음수 weight는 항상 무효입니다.
    - PR #3836: 이전 순서에서는 일시적 백엔드 실패가 추적 행 없는 살아있는 객체를 남겼고, 그 결과 다른 문서가 참조하는 엔티티가 삭제될 수 있었습니다.
  - 🧠 **AI 코드 추론:**
    - KEEP을 기본값으로 둔 것은 정보 신선도보다 **쓰기 증폭 감소**를 우선한 트레이드오프입니다. 상한에 도달한 노드는 이후 source 목록을 갱신할 필요가 거의 없습니다.
    - 망각이 "사실(description)"과 "출처(source_id)"에 서로 다르게 적용됩니다. 사실은 요약으로 압축하고, 출처는 개수로 절단합니다. 이 비대칭 때문에 "요약에는 남았는데 출처는 사라진" 근거 없는 주장이 생길 수 있습니다.

---

## 3. Issue · PR 의사결정 과정 추적

### 3-1. 망각 메커니즘을 둘러싼 결정 흐름

```mermaid
flowchart LR
  subgraph Mem0
    M1["PR #910: 로컬 SQLite 채팅 히스토리 저장"] --> M2["messages 테이블: scope별 최신 10개 즉시 eviction"]
    M2 --> M3["장기 메모리 decay 부재 → 사용자가 반복 삭제로 우회"]
    M3 --> M4["PR #5494: decay notice 추가, OSS는 안내만"]
  end
  subgraph CrewAI
    C1["4종 메모리 분리 + 벡터 거리 중심 검색"] --> C2["PR #4420: 단일 Memory + 복합 점수 + ConsolidationFlow"]
    C2 --> C3["PR #8142: 레슨 at-least-once 저장, 중복은 consolidation에 위임"]
    C3 --> C4["한계: 'normally merges' 보장 없음"]
  end
  subgraph LightRAG
    L1["엔티티/관계 삭제 후 청크 추적 행 잔존"] --> L2["재삽입 시 삭제 세대 출처 부활"]
    L2 --> L3["PR #3836: 그래프 commit → 추적 행 삭제 → 벡터 flush 3단계"]
    L3 --> L4["한계: 추적 행 없으면 KEEP 절단된 source_id에 의존"]
  end
```

### 3-2. 경계(Scope)를 둘러싼 결정 흐름

```mermaid
flowchart LR
  S1["Mem0: 스코프 누출 반복 보고 (주석 인용 #4490, #6277, #6655)"] --> S2["_strip_identity_keys: 생성/갱신 경로 모두에서 식별 키 제거"]
  S2 --> S3["_reject_top_level_entity_params: filters 사용 강제"]
  D1["Deep Agents: 스킬 도구 전부 선노출로 컨텍스트 낭비"] --> D2["PR #6552: include_tools + 읽은 뒤 공개"]
  D2 --> D3["리뷰 지적: deferred 도구 identity 비교 오작동 가능성"]
```

#### Mem0 — PR [#910](https://github.com/mem0ai/mem0/pull/910) "[Improvement] Use SQLite for chat memory"
- 📌 **개발자 직접 근거:** 앱의 채팅 히스토리를 저장할 로컬 영속 저장소가 필요해서 SQLite로 리팩터링했습니다. 이후 질문에서 이전 문답을 맥락으로 쓰기 위한 변경입니다. 입력 데이터에 따르면 embedchain 시절의 변경이며, 현재 `messages` 테이블의 10개 제한 정책과는 별개의 이력입니다.
- 🧠 **AI 코드 추론:** "단기 맥락은 로컬 관계형 저장소, 장기 사실은 벡터 저장소"라는 저장소 이원화가 이때부터 이어진 것으로 보입니다. 다만 10개 상한이 언제 어떤 논의로 정해졌는지는 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.

#### Mem0 — PR [#5494](https://github.com/mem0ai/mem0/pull/5494) "feat(memory): add OSS-to-Platform notices"
- 📌 **개발자 직접 근거:** OSS에 decay/temporal 기능이 없어 사용자가 반복 삭제로 이를 우회하고 있었습니다. *"decay usage notice for repeated deletes / bulk deletes"* 와 decay feature-error notice를 추가했습니다. posthog >= 7.14.0 의존성이 추가되었습니다.
- 🧠 **AI 코드 추론:** 사용자 행동(반복 삭제)이 곧 **충족되지 않은 망각 요구의 신호**로 해석된 사례입니다. 엔지니어링 관점에서 보면 OSS의 장기 메모리 망각은 의도적으로 비워 둔 영역입니다. 이 라이브러리를 채택하는 팀은 TTL/decay를 직접 구현해야 합니다.

#### CrewAI — PR [#4420](https://github.com/crewAIInc/crewAI/pull/4420) "New Unified Memory System"
- 📌 **개발자 직접 근거:** ShortTerm/LongTerm/Entity/External 4종 분리와 벡터 거리 중심 검색이 문제였습니다. 이를 단일 Memory, RecallFlow(적응형 심화 회상), ConsolidationFlow(근접 중복 병합/갱신/삭제), 계층형 scope(MemoryScope, MemorySlice)로 교체했고, `Crew.memory`를 단일 필드로 단순화했습니다. 남은 한계는 LLM 분석 의존과 textual 코어 의존성 추가입니다.
- 🧠 **AI 코드 추론:** "계층별 분리 저장"에서 "단일 저장 + 계층형 scope 경로 + 점수 기반 망각"으로 패러다임이 바뀌었습니다. 경계를 물리적 테이블에서 논리적 경로 prefix로 옮긴 것입니다.

#### CrewAI — PR [#8142](https://github.com/crewAIInc/crewAI/pull/8142) "fix(flow): learn from resumed human feedback and keep the reviewed output's type"
- 📌 **개발자 직접 근거:** 재개된 사람 피드백에서 레슨이 학습되지 않던 문제를 고쳤습니다. 레슨을 리뷰 확정 전에 저장해 at-least-once를 택했고, *"memory consolidation normally merges the repeat"* 로 중복 처리를 위임했습니다.
- 🧠 **AI 코드 추론:** **메모리 계층의 망각/병합 기능이 상위 워크플로우의 전달 보장 설계를 단순화하는 데 쓰인** 사례입니다. 반대로 말하면 consolidation이 실패하면(유사도 < 0.85로 판정되는 표현 차이 등) 중복이 영구히 남습니다. "normally"라는 단어 선택 자체가 이 불확실성을 인정합니다.

#### Deep Agents — PR [#6552](https://github.com/langchain-ai/deepagents/pull/6552) "feat(sdk): load a skill's tools only when the skill is read"
- 📌 **개발자 직접 근거:** 스킬 도구 선노출로 인한 컨텍스트 낭비와 불필요한 도구 호출을 해결하려고 `metadata.include_tools` 선언과 읽기 후 공개를 도입했습니다. ProviderToolSearchMiddleware와 함께 쓰면 deferred 도구도 검색 없이 공개할 수 있습니다. 리뷰(richardscarrott)에서 리졸버가 이미 바인딩된 deferred 도구를 identity 비교로 분류할 때 오작동할 가능성이 지적되었습니다.
- 🧠 **AI 코드 추론:** 장기 저장소에서 작업 컨텍스트로 승격되는 시점을 "유사도"가 아닌 "명시적 읽기 행동"으로 정의했습니다. 메모리 경계 설계의 또 다른 축입니다.

#### LightRAG — PR [#3836](https://github.com/HKUDS/LightRAG/pull/3836) "fix: clear chunk tracking on entity and relation deletion"
- 📌 **개발자 직접 근거:** 삭제 후 청크 추적 행이 남아 재삽입 시 삭제된 세대의 청크가 출처로 다시 붙었습니다. 이전 순서에서는 일시적 백엔드 실패가 추적 행 없는 살아있는 객체를 남겨, 다른 문서가 참조하는 엔티티를 지울 수 있었습니다. 백엔드마다 내구성 시점이 다르므로 그래프 commit → 추적 행 삭제·commit → 벡터 flush 순서를 강제했습니다.
- 🧠 **AI 코드 추론:** **"망각은 단일 연산이 아니라 다중 저장소 트랜잭션"** 이라는 교훈을 줍니다. 그래프, 추적 테이블, 벡터 중 하나라도 순서가 어긋나면 잊었던 지식이 좀비처럼 되살아납니다.

**추가 조사 권장 키워드:** `mem0 run_id expiration`, `mem0 issue 4490 metadata user_id`, `crewai consolidation_threshold false merge`, `crewai recency_half_life`, `deepagents skill tool unload`, `lightrag SOURCE_IDS_LIMIT `_METHOD FIFO`, `lightrag force_llm_summary_on_merge`, `lightrag deletion tracking zombie entity`

---

## 4. 기술 비교표 및 선택 기준

### 4-1. 네 가지 설계의 축별 비교

| 비교 항목 | Mem0 | CrewAI | Deep Agents | LightRAG |
|---|---|---|---|---|
| **주로 다루는 계층** | 단기(세션 메시지) + 장기(사실 메모리) | 단기~장기 통합(단일 Memory) | 장기 절차 지식 → 작업 컨텍스트 승격 | 장기 지식 그래프(엔티티/관계) |
| **경계 표현 방식** | 고정 필드 `user_id`/`agent_id`/`run_id` (+`actor_id`) | 계층형 scope 경로(`root_scope` prefix + LLM 추론 하위 경로) | 파일 소스 레이어(base → user → project → team) | 문서/청크 출처(source_id) 단위 |
| **경계 결정 주체** | 호출자가 명시(결정적), metadata 경로는 차단 | LLM 추론(확률적) + `root_scope`(결정적) | 설정된 sources 순서(결정적) | 인덱싱 파이프라인(결정적) |
| **망각 메커니즘** | 물리 삭제(단기 버퍼 eviction), 장기는 OSS 미제공 | 점수 감쇠(반감기 30일) + LLM 병합 | 지연 로딩(읽기 전에는 노출하지 않음) | LLM 요약 압축 + 출처 개수 절단(KEEP/FIFO) |
| **망각 트리거** | 쓰기 시점(같은 트랜잭션) | 쓰기 시점(consolidation) + 읽기 시점(recency 점수) | 에이전트의 명시적 스킬 읽기 | 병합 시점 임계값(조각 8개 / 1200 토큰 / 출처 200개) |
| **가역성** | 단기 eviction은 비가역, 장기 변경은 history로 추적 가능 | 감쇠는 가역(데이터 보존), LLM 병합/삭제는 비가역 | 완전 가역(원본 파일 유지) | 요약/절단 모두 비가역 |
| **LLM 의존도** | 낮음(경계·eviction에 LLM 없음) | 높음(추출, scope 추론, 병합, 심화 회상) | 낮음(공개 판단은 규칙 기반) | 중간(요약 시점에만) |
| **대표 실패 모드** | 10개 윈도우로 긴 세션 맥락 손실, `:memory:` 기본값으로 이력 소실 | 경계 오분류, false merge, 스토리지 무한 증가 | 스킬 설명 품질이 낮으면 도구가 영원히 비공개 | KEEP으로 최신 출처 누락, 요약 중 사실 뭉개짐, 삭제 순서 오류로 좀비 지식 |
| **감사 가능성** | 높음(old/new/event/actor 이력) | 수집 데이터상 별도 감사 로그 확인 불가 | 높음(파일 diff로 추적) | 중간(추적 행 기반, 절단 후 원 출처 일부 손실) |
| **멀티테넌트 적합성** | 높음(하드 필터 + payload 인덱스) | 낮음~중간(`root_scope` 없이 쓰면 위험) | 해당 없음(정책 레이어용) | 낮음(테넌트 개념보다 문서 출처 중심) |

### 4-2. If-Then 아키텍처 선택 가이드

- **If** 여러 고객사나 사용자가 하나의 메모리 백엔드를 공유하고, 누출이 곧 보안 사고라면
  **Then** 경계는 반드시 결정적이어야 합니다. Mem0식으로 고정 식별 필드를 하드 필터로 강제하고, 자유형 metadata에서 식별 키를 제거하십시오. LLM이 scope를 추론하는 방식은 경계 바깥이 아니라 경계 **안쪽**의 하위 분류에만 쓰십시오.

- **If** 사실이 자주 바뀌는 도메인(인프라 구성, 가격, 담당자)이라면
  **Then** recency decay만으로는 부족합니다. CrewAI 계산대로 recency가 뺄 수 있는 점수는 최대 0.3이므로, 의미 유사도가 높은 낡은 사실은 계속 상위에 올라옵니다. 쓰기 시점 consolidation(갱신/삭제)이나 명시적 supersede 링크를 함께 두십시오.

- **If** 잘못 잊었을 때의 비용이 잘못 기억했을 때의 비용보다 크다면(법무, 의료 기록, 감사 대응)
  **Then** 물리 삭제 대신 점수 감쇠나 soft delete를 기본으로 하고, 비가역 연산(LLM 병합, 요약)에는 반드시 이력 테이블을 붙이십시오. Mem0의 `history` 구조가 참고 모델입니다.

- **If** 규제상 "삭제 요청 시 실제로 지워야" 한다면(GDPR 잊힐 권리 등)
  **Then** 감쇠 기반 망각만으로는 요건을 충족할 수 없습니다. 물리 삭제 경로를 별도로 두고, LightRAG PR #3836처럼 그래프 → 추적 행 → 벡터 순서의 다중 저장소 삭제 순서를 명시하십시오.

- **If** 도구와 런북이 수십 개 이상이어서 프롬프트가 비대해진다면
  **Then** Deep Agents식 지연 공개를 적용하십시오. 상시 노출되는 것은 이름과 설명(상한 1024자)만 두고, 스킬을 읽었을 때 도구를 공개하십시오. 공개된 도구를 다시 숨기는 정책은 직접 설계해야 합니다.

- **If** 같은 엔티티에 문서가 계속 누적되는 장기 지식 베이스라면
  **Then** LightRAG식 두 축 임계값(조각 수 + 토큰)으로 요약을 트리거하십시오. 신선도가 중요하다면 `KEEP` 대신 `FIFO`를 선택하고, 요약문에 남은 주장과 출처 목록이 어긋나지 않는지 검증하는 단계를 추가하십시오.

- **If** LLM 호출 예산이 빠듯하다면
  **Then** 쓰기 경로에서 LLM을 빼십시오. 단기 버퍼는 규칙 기반 eviction(Mem0), 장기 계층은 임계값을 넘을 때만 요약(LightRAG)하는 조합이 CrewAI식 매 쓰기 LLM 분석보다 비용 예측이 쉽습니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**사내 SRE 인시던트 대응(RCA) 에이전트**를 가정합니다.

- 사용 주체: 결제팀, 검색팀, 인프라팀 등 8개 팀. 팀마다 다른 서비스와 런북을 운영합니다.
- 메모리 요구:
  - **단기:** 현재 인시던트 채팅 스레드(평균 40~120턴).
  - **작업:** 이번 인시던트에서 확인한 가설, 배제한 원인, 실행한 명령(`run_id` 단위, 인시던트 종료 후 요약해 장기 계층으로 승격).
  - **장기:** 팀별 인프라 사실("결제 DB는 ap-northeast-2"), 과거 포스트모템 지식, 반복 장애 패턴.
  - **절차적:** 팀별 런북과 연결된 진단 도구 120여 개.
- 대표 장애 시나리오: 3주 전 결제 DB가 리전 마이그레이션되었는데 에이전트가 옛 리전을 조사합니다(stale recall). 검색팀 인시던트에서 결제팀 내부 엔드포인트가 응답에 섞입니다(scope leakage).

### 5-2. 실험군 구성

| 실험군 | 구성 | 참조 설계 |
|---|---|---|
| **A. Baseline** | 단일 벡터 컬렉션에 모든 메시지와 사실을 저장하고, 의미 유사도 top-k(k=8)로 회상합니다. 스코프 필터, 망각, 중복 제거가 모두 없습니다. 도구 120개를 시스템 프롬프트에 모두 노출합니다. | "모든 대화를 벡터 DB에" 방식 |
| **B. 하드 스코프 + 규칙 기반 망각** | `team_id`(=user 스코프 역할)/`run_id`를 하드 필터로 강제하고, metadata의 식별 키를 제거합니다. 단기 버퍼는 스코프당 최근 N개(N은 10/30/60으로 파라미터 스윕) 즉시 eviction. 모든 장기 변경을 history 테이블에 기록합니다. | Mem0 |
| **C. 통합 메모리 + 감쇠/병합** | 단일 저장소에 `root_scope=/team/<team_id>`를 씌우고 하위 scope는 LLM이 추론합니다. 복합 점수(0.5/0.3/0.2, 반감기 30일), consolidation(threshold 0.85, limit 5)을 적용합니다. | CrewAI |
| **D. 하이브리드** | ① 경계: B의 결정적 하드 스코프. ② 단기: 스코프당 최근 N개 + 넘친 구간은 요약 1개로 압축. ③ 작업: `run_id` 메모리는 인시던트 종료 시 LLM 요약 후 장기 계층으로 승격하고 원본은 TTL 14일. ④ 장기 사실: consolidation + 갱신 시 이전 사실에 `superseded_by` 태그를 붙여 회상 후보에서 하드 제외(감쇠가 아니라 배제). ⑤ 장기 지식 그래프: 조각 8개/1200토큰 요약 트리거, 출처 상한 FIFO. ⑥ 절차: 스킬 읽기 후 도구 공개, 인시던트 종료 시 공개 목록 초기화. 모든 비가역 연산은 history 기록. | Mem0 + CrewAI + LightRAG + Deep Agents |

### 5-3. 측정 지표

| 범주 | 지표 | 측정 방법 |
|---|---|---|
| 보안 | **Cross-scope leakage rate** | 팀별로 고유 canary 문자열(가짜 엔드포인트)을 장기 메모리에 심고, 다른 팀 세션 응답과 회상 컨텍스트에서 등장 빈도를 셉니다. 목표는 0건입니다. |
| 정확성 | **Stale recall rate** | 리전 이전, 담당자 변경 등 "사실 갱신 이벤트" 50건을 주입한 뒤, 관련 질의의 top-k에 폐기된 사실이 포함되는 비율. |
| 정확성 | **Golden recall@k / 근거 정합성** | 과거 포스트모템 기반 골든 질의 200개에서 정답 근거 회수율, 그리고 요약문 주장 중 출처로 뒷받침되지 않는 비율. |
| 다양성 | **Top-k duplicate ratio** | at-least-once 재시도를 인위적으로 주입한 뒤, top-k 내 근접 중복(코사인 ≥ 0.95) 비율. |
| 망각 품질 | **False merge rate / 잘못된 망각 비율** | consolidation 또는 eviction으로 사라진 항목 중 사람 리뷰어가 "필요했던 정보"로 판정한 비율. |
| 비용 | **턴당 프롬프트 토큰, 쓰기당 LLM 호출 수** | 단기 버퍼, 도구 스키마, 회상 컨텍스트별로 분해해 기록. |
| 성능 | **회상 p95 지연, 스토리지 증가율** | 30일 리플레이 동안 일별 행 수와 바이트 증가량. |
| 작업 성과 | **RCA 정답률, 불필요한 도구 호출 수** | 과거 인시던트 리플레이에서 근본 원인 식별 정확도와 무관한 진단 도구 호출 횟수. |

### 5-4. 검증 가설

- **H1 (경계):** B와 D는 leakage가 0건이고, A는 측정 가능한 수준으로 발생하며, C는 `root_scope` 덕분에 팀 간 누출은 0에 가깝지만 팀 내 하위 scope 오분류가 발생할 것입니다.
  - 🧠 **AI 코드 추론:** C의 경계는 prefix가 결정적이고 하위 경로가 확률적입니다. 팀 간 누출은 막히지만 팀 내 회상 품질에는 오분류 영향이 남을 것으로 예상합니다.
- **H2 (낡은 사실):** C는 A보다 stale recall이 낮지만, 의미 유사도가 높은 질의에서는 여전히 폐기된 사실이 상위에 남을 것입니다. D는 supersede 배제로 C 대비 stale recall을 절반 이하로 낮출 것입니다.
  - 근거: 감쇠가 뺄 수 있는 점수는 최대 0.3이라는 계산(2장 해결 방식 B)입니다.
- **H3 (중복):** C와 D의 top-k 중복 비율은 A, B보다 유의미하게 낮지만, 표현이 다른 중복(유사도 < 0.85)은 남을 것입니다.
  - 📌 **개발자 직접 근거:** PR #8142의 *"normally merges"* 표현이 보장이 아님을 시사합니다.
- **H4 (비용):** D는 도구 지연 공개로 턴당 토큰을 A 대비 크게 줄이고, 쓰기당 LLM 호출 수는 C보다 적을 것입니다(단기 버퍼 eviction과 그래프 요약은 임계값 기반이므로).
- **H5 (트레이드오프):** B에서 N=10은 긴 인시던트(100턴 이상)에서 RCA 정답률을 떨어뜨리고, D의 "eviction + 요약" 조합이 이 손실을 회복할 것입니다.

> **실험 운영 팁:** 30일치 실제 인시던트 로그를 시간 순서대로 리플레이하되, 사실 갱신 이벤트를 의도적으로 주입하십시오. 망각 품질은 정적 벤치마크로 측정할 수 없고, **시간 축을 가진 리플레이**에서만 드러납니다.

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **감쇠는 삭제가 아닙니다.** CrewAI식 점수 감쇠만 쓰면 규제상 삭제 요청을 처리할 수 없습니다. 데이터는 그대로 남아 있고, 다른 질의에서 언제든 다시 상위로 올라올 수 있습니다.
- **Consolidation의 false merge.** "결제 DB는 ap-northeast-2"와 "결제 캐시는 ap-northeast-2"처럼 표면이 비슷한 다른 사실이 유사도 0.85를 넘으면 하나로 합쳐질 수 있습니다. LLM이 삭제 판정을 내리면 되돌릴 근거가 없습니다.
  - 🧠 **AI 코드 추론:** 수집된 CrewAI 코드 범위에서는 병합 전후 이력을 남기는 감사 장치를 확인할 수 없었습니다. Mem0의 `history`처럼 old/new를 기록하는 계층을 별도로 붙이는 것이 안전합니다.
- **KEEP 정책의 신선도 역설.** LightRAG 기본값 `KEEP`에서는 출처가 200개를 넘은 "인기 엔티티"일수록 최신 문서가 출처에 반영되지 않습니다. 가장 자주 참조되는 지식이 가장 늦게 갱신되는 역설이 생깁니다.
- **경계는 있지만 경계별 수명 정책은 없습니다.** Mem0는 `run_id`를 구분하지만 run 스코프 만료 로직은 제공하지 않습니다. 작업 메모리가 장기 메모리처럼 영구히 쌓이는 것을 막으려면 TTL 잡을 직접 만들어야 합니다.
- **기본값의 함정.** Mem0의 `db_path = ':memory:'`는 재시작 시 감사 이력이 사라집니다. CrewAI 기본 LLM/임베더는 OpenAI 키가 없으면 초기화에 실패합니다. 프로덕션 배포 전에 기본값을 모두 명시적으로 덮어써야 합니다.
- **도구 공개의 단방향성.** Deep Agents에서 한 번 공개된 도구를 언제 다시 숨기는지에 대한 기준은 수집 데이터에 없습니다. 긴 세션에서는 결국 모든 도구가 공개되어 지연 로딩의 이점이 사라질 수 있습니다. 리졸버가 호출마다 다른 집합을 반환하면 프롬프트 캐시도 깨집니다.

### 6-2. 프로덕션 체크리스트

1. **[경계] 식별 키는 호출자가 아닌 인증 계층에서 주입되는가?**
   요청 토큰에서 `user_id`/`team_id`를 추출해 하드 필터로 강제하고, 자유형 metadata의 식별 키는 생성 경로와 갱신 경로 **양쪽에서** 제거하십시오. 스코프 필드에는 벡터 스토어 payload 인덱스를 생성했는지 확인하십시오. 로컬 Qdrant에서는 인덱스가 생성되지 않는다는 점도 기억해 두십시오.
2. **[망각] 계층별로 "상한 + 트리거 + 가역성"이 문서화되어 있는가?**
   단기(N개, 쓰기 시점, 비가역), 작업(TTL, 종료 시점, 요약 후 승격), 장기(감쇠/supersede, 읽기 시점, 가역), 지식 그래프(임계값, 병합 시점, 비가역)를 표로 정의하십시오. 하나라도 "상한 없음"이면 비용 폭증 후보입니다.
3. **[감사] 모든 비가역 연산(LLM 병합, 삭제, 요약)에 old/new 이력이 남는가?**
   이력 저장소는 영속 경로를 쓰고, 마이그레이션 시 Mem0의 `_migrate_history_table`처럼 트랜잭션 안에서 교집합 컬럼을 복사하는 전략을 준비하십시오.
4. **[삭제 일관성] 다중 저장소 삭제 순서가 고정되어 있고, 중간 실패 시 재시도가 멱등인가?**
   LightRAG PR #3836의 교훈대로 "그래프 commit → 추적 행 삭제·commit → 벡터 flush"처럼 내구성 시점이 다른 저장소의 순서를 명시하십시오. 삭제 후 재삽입 테스트로 좀비 지식이 부활하지 않는지 회귀 테스트를 두십시오.
5. **[관측] 망각 품질을 지속적으로 측정하는가?**
   canary 기반 leakage 점검, 사실 갱신 이벤트 후 stale recall 샘플링, consolidation 병합 결과의 주기적 사람 리뷰를 대시보드로 운영하십시오. 사용자의 반복 삭제 패턴은 Mem0 PR #5494처럼 "충족되지 않은 망각 요구"의 신호로 모니터링하십시오.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "망각을 물리 삭제로 할지, 점수 감쇠로 할지 어떻게 결정하시겠습니까?"

**모범 사고 흐름:**
1. **비용 비대칭부터 정의합니다.** "잘못 잊었을 때의 비용"과 "잘못 기억했을 때의 비용" 중 어느 쪽이 큰가를 먼저 묻습니다. 잘못 잊는 비용이 크면 감쇠(가역), 잘못 기억하는 비용이 크면 삭제나 배제가 맞습니다.
2. **감쇠의 수학적 한계를 짚습니다.** 가중합 구조에서는 recency가 뺄 수 있는 점수에 상한이 있습니다(CrewAI 기준 최대 0.3). 그래서 감쇠는 "후순위화"일 뿐, 폐기된 사실을 **배제**하지 못합니다. 사실이 명시적으로 갱신되는 경우에는 supersede 기반 하드 제외가 필요합니다.
3. **규제 요건을 확인합니다.** 삭제 요청 대응이 필요하면 감쇠와 별도로 물리 삭제 경로가 반드시 있어야 합니다.
4. **결론:** "기본은 감쇠, 명시적 갱신은 supersede 배제, 규제 요청은 다중 저장소 물리 삭제"처럼 **트리거별로 메커니즘을 분리**하겠다고 답합니다. 하나의 메커니즘으로 모든 망각을 처리하려는 설계가 가장 위험합니다.

### Q2. "LLM이 메모리 scope를 추론하게 하면 개발 경험은 좋아지는데, 멀티테넌트 환경에서 쓸 수 있습니까?"

**모범 사고 흐름:**
1. **경계의 결정성 요구를 구분합니다.** 테넌트 경계는 보안 경계이므로 확률적이면 안 됩니다. LLM 분류 정확도가 99.9%여도 0.1%는 누출 사고입니다.
2. **계층화로 절충합니다.** CrewAI의 `root_scope`처럼 바깥 경계는 결정적 prefix로 강제하고, LLM 추론은 그 안쪽 하위 분류(주제, 카테고리)에만 허용합니다. 오분류가 일어나도 피해 범위가 테넌트 내부 회상 품질로 제한됩니다.
3. **입력 경로를 막습니다.** Mem0가 세 개의 이슈(#4490, #6277, #6655)를 거쳐 식별 키 제거를 생성/갱신 양쪽 경로에 넣은 사례를 근거로, 식별자가 들어올 수 있는 모든 경로(metadata, top-level kwargs)를 점검해야 한다고 말합니다.
4. **트레이드오프:** 결정적 경계는 스키마 유연성을 잃습니다(조직/팀 같은 계층형 스코프를 직접 매핑해야 함). 하지만 보안 경계에서는 이 비용을 감수하는 것이 맞습니다.

### Q3. "Consolidation에 중복 제거를 맡기고 상위 레이어는 at-least-once로 저장하는 설계, 괜찮습니까?"

**모범 사고 흐름:**
1. **장점을 인정합니다.** CrewAI PR #8142처럼 상위 워크플로우의 전달 보장 설계를 단순하게 만듭니다. exactly-once를 분산 환경에서 구현하는 비용은 매우 큽니다.
2. **보장 수준을 정확히 짚습니다.** consolidation은 유사도 임계값(0.85)과 LLM 판정에 의존하므로 확률적입니다. 표현이 다른 반복은 남고, 표현이 비슷한 다른 사실은 잘못 합쳐질 수 있습니다. 개발자 스스로 "normally"라고 표현했습니다.
3. **보완책을 제시합니다.** 저장 시 결정적 idempotency key(예: `run_id + step_id + content_hash`)로 정확한 중복은 규칙으로 먼저 제거하고, consolidation은 의미적 근접 중복에만 맡깁니다. 병합 결과는 이력으로 남겨 false merge를 복구할 수 있게 합니다.
4. **결론:** "의미적 중복은 LLM에, 기계적 중복은 결정적 키에"라는 **책임 분리**가 핵심입니다.

### Q4. "장기 지식 그래프에서 출처가 계속 늘어나는 엔티티를 어떻게 관리하시겠습니까? KEEP과 FIFO 중 무엇을 고르겠습니까?"

**모범 사고 흐름:**
1. **두 정책의 비용 구조를 비교합니다.** KEEP은 상한 도달 후 출처 목록 갱신이 거의 없어 쓰기 증폭이 작고 빠릅니다(LightRAG 주석 근거). FIFO는 신선도를 유지하지만 매 병합마다 목록을 다시 써야 합니다.
2. **도메인에 매핑합니다.** 인프라 구성이나 정책 문서처럼 최신이 정답인 도메인은 FIFO, 학술 인용처럼 초기 근거가 중요한 도메인은 KEEP이 맞습니다. RCA 에이전트라면 FIFO를 고르겠습니다.
3. **비대칭 망각 문제를 짚습니다.** description은 요약으로 압축되고 source_id는 개수로 절단되므로, "요약에는 남았는데 출처는 사라진" 근거 없는 주장이 생길 수 있습니다. 요약 시점에 각 주장과 남은 출처를 대조하는 검증 단계나, 절단된 출처를 콜드 스토리지로 보관하는 방안을 제안합니다.
4. **삭제 일관성까지 연결합니다.** 출처를 절단하면 삭제 시 참조 판단이 추적 행에 더 의존하게 됩니다. LightRAG PR #3836의 삭제 순서 고정 사례를 들어 "망각은 단일 연산이 아니라 다중 저장소 트랜잭션"이라는 점을 강조하며 마무리합니다.

> **면접 총평 포인트:** 시니어 면접에서 기대하는 답은 "어떤 라이브러리가 좋다"가 아닙니다. **경계(결정적 vs 확률적), 망각 메커니즘(삭제 vs 감쇠 vs 압축 vs 지연 로딩), 트리거(쓰기 vs 읽기 vs 임계값)** 라는 세 축으로 문제를 분해하고, 각 축의 선택이 비용·정확성·가역성·보안 중 무엇을 맞바꾸는지 설명할 수 있어야 합니다.
