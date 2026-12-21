---
chapter: "19"
chapter_title: "Next-Gen Agent Memory"
problem_id: "19-02"
title: "시간에 따라 변하는 사실(Temporal Fact)을 추적하고 옛 사실을 무효화한다"
repos: [graphiti, letta]
tags: [bi-temporal, temporal-knowledge-graph, fact-invalidation, self-editing-memory, optimistic-concurrency, git-memfs]
---

# Chapter 19. Next-Gen Agent Memory — 문제 02. 시간에 따라 변하는 사실(Temporal Fact)을 추적하고 옛 사실을 무효화한다

> **핵심 질문:** 자기편집 메모리와 시간축(Temporal) 지식 그래프는 장기 기억을 어떻게 혁신하는가?

## 1. 발생 상황 (Problem Statement)

장기 기억을 가진 에이전트는 시간이 지나면 거의 예외 없이 아래와 같은 대화를 겪습니다.

- 3월: "결제 서비스 온콜 담당은 김철수야."
- 6월: "이번 분기부터 결제 온콜은 박영희가 맡아."
- 9월: "결제 API v2는 다음 달에 deprecate될 예정이야."

단순 벡터 메모리(사실 문장을 임베딩해 top-k로 검색하는 방식)에 "결제 온콜 누구야?"라고 물으면, 두 문장이 거의 같은 유사도로 함께 반환됩니다. 둘 다 "결제", "온콜", "담당"이라는 의미적 핵심을 공유하기 때문입니다. 이후 어떤 일이 벌어지는지는 LLM이 어느 문장을 고르느냐에 달려 있습니다.

**방치했을 때 실제로 생기는 장애**

| 증상 | 원인 | 운영 영향 |
|---|---|---|
| **모순 응답** | 옛 사실과 새 사실이 같은 컨텍스트에 동시에 들어옴 | 장애 대응 에이전트가 퇴사자나 이전 담당자에게 페이지를 보냄 |
| **조기 무효화** | "금요일까지 완료할게"의 "금요일"을 사실의 종료일로 해석함 | 약속이나 계획이 금요일이 지나면 기억에서 사라짐 |
| **미래 사실의 시점 오류** | "다음 달 deprecate 예정"의 `valid_at`을 다음 달로 기록함 | "지금 deprecate 계획이 있나?"라는 질문에 "없음"으로 답함 |
| **이력 소실** | 덮어쓰기(update-in-place)로 옛 사실을 삭제함 | "6월 장애 당시 담당자가 누구였지?" 같은 과거 시점 질의와 감사(audit)가 불가능해짐 |
| **비용 폭증** | 모순을 해소하려고 관련 사실을 전부 컨텍스트에 넣고 LLM에게 판단을 맡김 | 기억이 쌓일수록 매 턴 토큰이 선형으로 증가함 |

정리하면, 해결해야 할 문제는 세 가지입니다.

1. 사실마다 **"언제부터 언제까지 참이었는가"**(사건 시간축)를 기록해야 합니다.
2. 사실마다 **"시스템이 언제 알게 되었고 언제 폐기했는가"**(기록 시간축)를 기록해야 합니다.
3. 새 사실이 들어올 때 **어떤 옛 사실과 모순되는지 판정해 삭제하지 않고 종료 처리**해야 합니다.

이번 장에서는 이 문제를 정면으로 다루는 **Graphiti**(bi-temporal 지식 그래프)와, 사실을 자기편집 메모리 파일로 관리하고 시간축을 **Git 이력과 "최신 우선" 규칙**으로 대체한 **Letta Code**(MemFS)를 비교합니다.

> ⚠️ 비교 전 주의: 수집된 Letta 데이터에는 `valid_at`/`invalid_at` 같은 사실 단위 시간 필드가 없습니다. Letta의 메커니즘은 원래 19-01(자기편집 메모리)에 더 가깝습니다. 이 장에서는 Letta를 "명시적 시간축 없이 버전 관리와 덮어쓰기로 사실 변화를 다루는 대조군"으로 분석합니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Zep Graphiti — 사건/기록 두 시간축을 가진 엣지와 LLM 모순 판정 기반 소프트 무효화

Graphiti의 해법은 두 개의 메커니즘으로 나뉩니다.

- **A-1:** 사실(EntityEdge)에 시간을 정확히 붙이는 메커니즘
- **A-2:** 새 사실이 옛 사실을 종료시키는 메커니즘

#### A-1. Bi-temporal 엣지와 미래형 사실 정규화

- **동작 흐름:**
  1. LLM이 엣지를 추출하면서 `EdgeTimestamps`(ISO 문자열)를 출력합니다.
  2. `apply_extracted_timestamps`가 각 값을 `datetime.fromisoformat`로 파싱한 뒤 `ensure_utc`로 UTC로 변환합니다.
  3. `normalize_future_temporal_bounds`가 실행됩니다.
     - `_FUTURE_ASSERTION_RE`가 매치되면 `valid_at`을 `reference_time` 이하로 클램프합니다.
     - `invalid_at`이 미래이고, `_DEADLINE_RE`가 매치되며, `_ONGOING_STATE_END_RE`가 매치되지 않으면 `invalid_at = None`으로 만듭니다.
  4. `_entity_edge_record`가 시간 필드를 명시 필드로 직렬화합니다.
  5. 조회 시 `get_entity_edge_return_query`가 네 시간 필드를 모두 반환합니다.

- **핵심 구현 디테일:**
  - **EntityEdge의 시간 필드 다섯 개**
    - `valid_at` / `invalid_at`: 사실이 현실에서 참이었던 구간(사건 시간축)
    - `created_at` / `expired_at`: 시스템이 기록하고 폐기한 시점(기록 시간축)
    - `reference_time`: 진술이 이루어진 기준 시각
  - **정규식 세 개의 역할 분담**
    - `_FUTURE_ASSERTION_RE`: `will`, `going to`, `plans to`, `scheduled to`, `'ll` 등 미래형 진술을 감지합니다.
    - `_DEADLINE_RE`: `by`, `before`, `no later than`, `deadline`, `due by`, `due on` 등 마감 표현을 감지합니다.
    - `_ONGOING_STATE_END_RE`: `until`, `through`, `expires`, `ends`, `no longer` 등 상태 종료 표현을 감지합니다.
  - **핵심 판별 로직:** "마감 표현은 있지만 상태 종료 표현은 없다"는 조건 조합입니다. 이 조건으로 두 문장을 구분합니다.
    - "will complete by Friday" → 금요일은 약속의 마감일입니다. 사실의 종료일이 아니므로 `invalid_at`을 제거합니다.
    - "contract runs until Friday" → 금요일에 상태가 실제로 끝납니다. `invalid_at`을 유지합니다.
  - **파싱 실패 처리:** 타임스탬프 파싱에 실패하면 debug 로그만 남기고 해당 값은 누락됩니다. 예외를 던지지 않으므로 수집 파이프라인은 멈추지 않습니다. 대신 시간 정보가 조용히 사라질 수 있습니다.
  - **필드 보호:** `_entity_edge_record`는 `attributes` 딕셔너리에 남아 있을 수 있는 오래된 문자열 버전의 `reference_time` 등이 명시 필드를 덮어쓰지 못하도록 병합 순서를 통제합니다.

- **실제 구현 코드:**
  - [temporal_edge_utils.py (L14-L36)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L14-L36): `_FUTURE_ASSERTION_RE` / `_DEADLINE_RE` / `_ONGOING_STATE_END_RE`
  - [temporal_edge_utils.py (L39-L71)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L39-L71): `normalize_future_temporal_bounds`
  - [temporal_edge_utils.py (L74-L96)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L74-L96): `apply_extracted_timestamps`
  - [bulk_utils.py (L172-L200)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/bulk_utils.py#L172-L200): `_entity_edge_record`
  - [edge_db_queries.py (L173-L187)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/models/edges/edge_db_queries.py#L173-L187): `get_entity_edge_return_query`

#### A-2. 후보 엣지 대비 중복/모순 판정과 `EndEdge` 소프트 무효화

- **동작 흐름:**
  1. `gather_edge_candidates` / `same_pair_edges`로 같은 노드 쌍의 **중복 후보**와 **무효화 후보**를 수집합니다.
  2. `find_exact_duplicate_edge`로 정확히 일치하는 엣지를 먼저 처리합니다. LLM을 호출하지 않습니다.
  3. 나머지는 `decide_edge_against_candidates`가 LLM `resolve_edge` 프롬프트로 판정합니다.
  4. `ResolutionTrace.record_edge_candidates`가 분석 시점에 본 후보 목록을 기록합니다.
  5. `watch_stored_edges`가 변경 전 상태 스냅샷을 보관합니다. 대상 필드는 `episodes`, `attributes`, `invalid_at`, `expired_at`입니다.
  6. `apply_temporal_invalidation`이 `EndEdge(invalid_at, expired_at, only_if_open)` 연산을 생성합니다.
  7. 커밋 시 `get_entity_edge_update_bulk_query`(MATCH 기반)로 기존 엣지만 갱신합니다.
  8. 처리 결과를 `edge.ended`, `edge.deduplicated` 리포트 카운터로 집계합니다.

- **핵심 구현 디테일:**
  - **판정 결과별 분기**
    - 중복이면 `AddEpisodesToEdge`로 출처 에피소드만 추가합니다. 사실 자체는 하나로 유지되고 근거가 누적됩니다.
    - 모순이면 `EndEdge`로 옛 엣지에 `invalid_at`(현실에서 끝난 시점)과 `expired_at`(시스템이 폐기한 시점)을 찍습니다. 엣지는 삭제하지 않습니다.
  - **`EndEdge.only_if_open: bool = False`:** 이미 종료된 엣지의 종료 시점을 다시 덮어쓰지 않기 위한 플래그입니다.
  - **`ChangeSet.edges_ended_by_candidate`:** 분석이 본 모순의 시작 시점을 end date로 갖는 생성 엣지를 기록합니다. 에피소드가 직접 준 end date와 구분합니다.
  - **삭제된 엣지의 재생성 방지:** `get_entity_edge_update_bulk_query`는 일반 저장 쿼리의 `MERGE`를 `MATCH`로 바꾼 버전입니다. 동시 수집 중 다른 writer가 엣지를 삭제했다면, 갱신 연산은 엣지를 되살리지 않고 drop됩니다.
  - **관측성:** `REPORT_KEYS`에 `'edge.deduplicated'`, `'edge.ended'`, `'repair.c6.edge_ended'`가 있어 무효화가 몇 건 일어났는지 수집 단위로 집계됩니다.
  - **기본 관계명:** `DEFAULT_EDGE_NAME = 'RELATES_TO'`

- **실제 구현 코드:**
  - [change_set.py (L30-L74)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L30-L74): `AddEpisodesToEdge` / `EndEdge` / `SetEdgeAttributes` / `PatchNode`
  - [change_set.py (L88-L142)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L88-L142): `ChangeSet`
  - [change_set.py (L155-L217)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L155-L217): `ResolutionTrace`
  - [phases.py (L81-L87)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/phases.py#L81-L87): `apply_temporal_invalidation` import
  - [phases.py (L105-L127)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/phases.py#L105-L127): `REPORT_KEYS`
  - [edge_db_queries.py (L138-L148)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/models/edges/edge_db_queries.py#L138-L148): `get_entity_edge_update_bulk_query`

- **장점**
  - "당시 무엇이 참이었나"(`valid_at`/`invalid_at`)와 "언제 알게 되었나"(`created_at`/`expired_at`)를 모두 질의할 수 있습니다.
  - 옛 사실을 삭제하지 않으므로 이력과 감사 추적이 보존됩니다.
  - LLM이 자주 틀리는 "마감일 = 종료일" 해석을 결정적 규칙으로 후처리해 교정합니다.
  - 중복 후보도 모순으로 판정할 수 있어(PR #1224), 갱신과 병합이 한 번의 호출로 처리됩니다.

- **단점**
  - 정규식이 **영어 전용**입니다. "금요일까지 할게요", "다음 주에 이전할 예정입니다" 같은 한국어 진술에는 정규화가 적용되지 않습니다.
  - 엣지마다 LLM 판정 호출이 필요합니다. 정확 일치는 제외되지만 수집 비용이 사실 수에 비례해 늘어납니다.
  - **후보 검색 범위에 들어오지 못한 모순 사실은 영원히 열린 상태로 남습니다.** 엔티티 병합이 실패해 "결제팀"과 "Payments 팀"이 다른 노드가 되면 무효화가 일어나지 않습니다.
  - 시간 추출이 실패해도 debug 로그만 남아 운영자가 알아채기 어렵습니다.

- **적용하기 좋은 상황:** 사용자 상태, 직책, 담당자, 계약, API 스펙처럼 **같은 주어-관계 쌍의 값이 주기적으로 교체되는** 도메인입니다. "최신 사실 + 과거 이력"을 함께 유지해야 할 때 적합합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `temporal_edge_utils.py` docstring(L47-51)은 다음을 명시합니다.
      - 계획, 약속, 예정된 미래 사실의 `valid_at`은 미래 발생일이 아니라 **진술의 reference time**입니다.
      - 'will complete by Friday' 같은 soft deadline은 invalidation 시점이 아닙니다.
    - `bulk_utils.py` 주석(L192-195): `attributes`에 `reference_time` 등 typed 필드의 stale 문자열 버전이 있을 수 있으므로, 명시 필드를 덮어쓰지 않도록 병합한다고 설명합니다.
    - `change_set.py` 주석(L112-113): `edges_ended_by_candidate`는 분석이 본 모순의 시작을 end date로 갖는 생성 엣지이며, 에피소드가 직접 준 end date는 포함하지 않는다고 명시합니다.
    - `edge_db_queries.py` docstring(L139-143): 동시 수집 중 다른 writer가 삭제한 엣지가 다시 생성되지 않도록 MATCH 쿼리를 사용한다고 설명합니다.
    - PR #1224: "allow duplicate candidates to also be contradicted", "continuous indexing"
  - 🧠 **AI 코드 추론:**
    - 사건 시간축과 기록 시간축을 분리했기 때문에 "삭제 대신 `expired_at` 찍기"가 가능합니다. 두 시간을 하나의 `timestamp`로 합쳤다면, "현실에서 끝난 시점"과 "시스템이 폐기한 시점"이 섞여 과거 시점 질의가 불가능했을 것입니다.
    - LLM 추출(확률적)과 정규식 후처리(결정적)를 결합한 것은, **자주 틀리는 특정 패턴만 규칙으로 교정**하는 실용적 하이브리드 설계로 보입니다.
    - 판정(분석)과 적용(커밋)을 분리하고, 분석 시점에 본 후보와 스냅샷을 기록하는 구조는 **낙관적 동시성 제어**로 읽힙니다. 커밋 시 스냅샷과 현재 상태를 비교해 충돌을 탐지하려는 의도로 추정됩니다.
    - `only_if_open`은 같은 모순이 여러 에피소드에서 반복 감지될 때 **처음 기록된 종료 시점을 보존하는 멱등성 장치**로 보입니다.

---

### 해결 방식 B. Letta Code (MemGPT) — 사실 단위 시간축 대신 Git 버전 관리 + "최신 메모리가 우선" 규칙

- **동작 흐름:**
  1. 에이전트를 생성할 때 `stampRootMemoryOnCreateBody` / `initializeLocalMemoryRepo`가 메모리 Git 저장소를 초기화합니다.
  2. 에이전트가 파일·쉘 도구로 메모리 파일을 직접 편집합니다. 예를 들어 "결제 온콜: 김철수"를 "박영희"로 **덮어씁니다**.
  3. 변경된 파일만 명시적 경로로 stage하고 commit합니다.
  4. `getCommittedMemfsRevision`으로 커밋 revision을 확인합니다.
  5. `compileLocalSystemPrompt`가 core memory를 다시 렌더링합니다.
  6. `formatMidConversationMemoryUpdate`가 `<memory_update>` 블록을 만들어 대화 중간에 주입합니다. 이 블록에는 revision과 "최신 메모리 우선" 규칙이 담깁니다.

- **핵심 구현 디테일:**
  - **기능 선언:** `LocalBackend.capabilities`에 `promptRecompile = true`, `localMemfs = true`가 선언되어 있습니다. 메모리 변경이 시스템 프롬프트 재컴파일로 이어지는 경로가 로컬 백엔드의 공식 기능이라는 뜻입니다.
  - **모순 해소 규칙:** 주입 블록에 아래 문장이 들어갑니다.
    > "Treat the following freshly rendered memory context as authoritative from now on; where it conflicts with earlier memory context, this newer memory context wins."

    대화 히스토리에는 이전 버전의 메모리가 그대로 남아 있습니다. 둘 중 무엇을 믿을지를 **프롬프트 수준의 우선순위 규칙**으로 LLM에게 위임하는 방식입니다.
  - **읽기 전용 블록:** `READ_ONLY_BLOCK_LABELS = ['memory_filesystem']`로 에이전트가 편집하면 안 되는 블록을 지정합니다.
  - **활성화 태그:** `GIT_MEMORY_ENABLED_TAG`로 Git 메모리 활성 여부를 표시합니다.
  - **시간 정보의 위치:** 사실 단위로 유효기간을 저장하지 않습니다. 시간 정보는 **Git 커밋 시각과 diff**에만 존재합니다. 즉 "언제 기록/수정되었나"(기록 시간축)는 Git이 제공하지만, "현실에서 언제부터 언제까지 참이었나"(사건 시간축)는 구조적으로 표현되지 않습니다. 에이전트가 파일 본문에 자연어로 적지 않는 한 남지 않습니다.

- **실제 구현 코드:**
  - [local-backend.ts (L126-L144)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L126-L144): `formatMidConversationMemoryUpdate`, `LocalBackend.capabilities`
  - [local-backend.ts (L1-L10)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L1-L10): `initializeLocalMemoryRepo`, `hasMemoryHead` 의존성
  - [memory-constants.ts (L1-L1)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/agent/memory-constants.ts#L1-L1): `READ_ONLY_BLOCK_LABELS`

- **장점**
  - Git 이력으로 메모리 변경을 감사하고 `revert`로 되돌릴 수 있습니다. 기록 시간축은 공짜로 얻습니다.
  - 그래프 DB, 엔티티 병합, 엣지별 LLM 판정 같은 인프라가 필요 없습니다. 에이전트가 "현재 참인 사실"만 파일로 유지합니다.
  - 컨텍스트 전체를 재시작하지 않고 대화 중간에 메모리 변경을 반영합니다.
  - 충돌 해소 규칙(최신 우선)이 프롬프트에 명시되어 있어 동작을 예측할 수 있습니다.

- **단점**
  - **사건 시간축이 없습니다.** "6월 장애 당시 담당자"를 물으면 `git log -p`를 뒤지는 도구 호출이 필요하고, 그마저도 "수정한 시각"일 뿐 "실제로 바뀐 시각"이 아닙니다.
  - 옛 사실의 무효화는 **에이전트가 파일을 고칠 때만** 일어납니다. 에이전트가 새 사실을 추가만 하고 옛 줄을 지우지 않으면 모순이 파일 안에 그대로 남습니다.
  - 이전 메모리 컨텍스트가 대화에 남아 있어 토큰이 중복됩니다. "최신 우선" 준수도 모델 성능에 의존합니다.
  - 미래형 진술("다음 달 deprecate 예정")을 다루는 결정적 규칙이 없습니다.

- **적용하기 좋은 상황:** 페르소나, 사용자 선호, 프로젝트 컨벤션처럼 **"현재 값"만 중요하고 과거 시점 질의가 드문** 개인 에이전트에 적합합니다. 사실의 개수가 수십에서 수백 줄 수준이라 사람이 읽고 고칠 수 있는 규모일 때 잘 맞습니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `local-backend.ts` L132의 문구: "Treat the following freshly rendered memory context as authoritative from now on; where it conflicts with earlier memory context, this newer memory context wins."
    - PR #5306: "Agents edit memory directly using the memory skills. The memory builtin remains available to the harness for automatic conflict and invalid-tree repair"
    - **사실 단위의 유효기간(valid/invalid) 추적에 대해서는 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.**
  - 🧠 **AI 코드 추론:**
    - MemGPT의 core memory 블록을 "파일 + Git"으로 재구성한 설계입니다. 시간에 따른 사실 변화를 **스냅샷 덮어쓰기 + 버전 이력**으로 처리하는 철학으로 보입니다. Graphiti가 모든 사실을 보존하고 "열린 것"만 고르는 방식이라면, Letta는 "열린 것만 남기고 닫힌 것은 Git으로 내리는" 방식입니다.
    - 모순 해소를 데이터 구조가 아니라 **프롬프트 규칙("newer wins")**으로 처리한 것은, 인프라 단순성을 위해 정합성 일부를 모델 능력에 위임한 트레이드오프입니다.

---

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Graphiti — 중복 판정과 모순 판정의 통합 (PR #1224)

```mermaid
flowchart LR
  A["문제: 중복 후보와 무효화 후보가 별도 인덱싱"] --> B["한계: 중복 후보는 모순 판정 대상에서 제외"]
  B --> C["결정: 두 목록 대조 후 중복 제거 + 연속 인덱싱"]
  C --> D["PR #1224: resolve_edge를 contradicted_facts 필드로 통합"]
  D --> E["남은 한계: 단일 LLM 호출 품질 의존"]
```

**[PR #1224 — feat: simplify extraction pipeline and add batch entity summarization](https://github.com/getzep/graphiti/pull/1224)**

- 📌 **개발자 직접 근거:**
  - **제기된 문제:** 엣지 중복 후보와 무효화 후보가 따로 인덱싱되어 있었습니다. 그 결과 중복 후보로 분류된 엣지는 모순 판정을 받을 수 없었습니다.
  - **결정:** 무효화 후보를 중복 후보와 대조해 겹치는 항목을 제거하고, 두 목록에 **연속 인덱싱(continuous indexing)**을 적용했습니다. `resolve_edge` 프롬프트를 `contradicted_facts` 필드로 통합해 "allow duplicate candidates to also be contradicted"를 가능하게 했습니다.
  - **남은 한계:** 판정 정확도는 단일 LLM 호출의 품질에 의존합니다.
- 🧠 **AI 코드 추론:**
  - 이전 구조에서는 "같은 노드 쌍, 거의 같은 문장"이 중복으로 빠지면서 모순 검사를 피해 가는 사각지대가 있었던 것으로 보입니다. 예를 들어 "Alice works at Acme"와 "Alice no longer works at Acme"는 임베딩이 매우 가까워 중복 후보로 잡히기 쉽지만, 실제로는 정반대의 사실입니다.
  - 연속 인덱싱은 LLM에게 하나의 번호 체계를 주어 "idx 3은 중복이자 모순"처럼 한 번에 답하게 하려는 장치입니다. 별도 번호 체계였다면 LLM이 두 목록의 인덱스를 혼동할 위험이 있었습니다.

### 3-2. Letta — 메모리 편집 주체를 둘러싼 왕복 (PR #4634 → PR #5306)

```mermaid
flowchart LR
  A["문제: 작업 중 부수적 기억 요청이 주 작업을 지연"] --> B["PR #4634: 부수적 요청은 memory worker에 위임"]
  B --> C["한계: 모델별 정책 준수 편차, 커밋 전 페르소나 영향"]
  C --> D["PR #5306: 서브에이전트 숨김, 에이전트가 스킬로 직접 편집"]
  D --> E["남은 한계: 동시 writer 경고 제거, transcript 기반 정정 정확도"]
```

**[PR #4634 — feat(memory): route incidental memory upkeep to the background worker](https://github.com/letta-ai/letta-code/pull/4634)**

- 📌 **개발자 직접 근거:**
  - **문제:** 작업 도중 부수적으로 나온 "기억해줘" 요청이 주 작업을 지연시켰습니다.
  - **결정:** 부수적 요청은 memory worker에 위임하고, 메모리가 주 요청이면 primary 에이전트가 직접 편집해 명시적 경로로 stage·commit하도록 했습니다. 전용 `memory` / `memory_apply_patch` 도구는 기본 toolset에서 제거했습니다.
  - **남은 한계:** 정책 준수는 모델마다 다릅니다(`letta/auto`는 위임하지 않고 직접 편집함). 페르소나 변경이 커밋 전에 현재 턴에 영향을 줄 수 있다는 리뷰 지적이 있었습니다.

**[PR #5306 — feat(memory): hide the memory subagent from agents; keep it for automatic repair](https://github.com/letta-ai/letta-code/pull/5306)**

- 📌 **개발자 직접 근거:**
  - **문제:** memory 서브에이전트로 위임하는 경로가 불필요하게 복잡했습니다.
  - **결정:** 에이전트는 메모리 스킬로 직접 편집하고, memory builtin은 자동 충돌 및 invalid-tree 복구 전용으로 숨겼습니다.
  - **남은 한계:** 리뷰어가 두 가지를 질의했습니다. 동시 writer 경고 문구가 제거된 점, 그리고 transcript 추론만으로 사용자 정정("아니, 그거 바뀌었어")을 정확히 반영할 수 있는지입니다.
- 🧠 **AI 코드 추론:**
  - 두 PR의 왕복은 **지연 시간(백그라운드 위임)과 정합성(즉시 직접 편집)** 사이의 트레이드오프를 탐색한 과정입니다.
  - 이 장의 주제와 직결되는 포인트는 **"사용자 정정을 transcript 추론만으로 반영할 수 있는가"**라는 리뷰 질의입니다. 사실 무효화가 구조화된 판정 단계(Graphiti의 `resolve_edge`) 없이 에이전트의 자율 편집에 맡겨져 있음을 보여 줍니다.
  - "동시 writer 경고 제거"에 대한 우려는, reflection, repair worker, primary 에이전트가 같은 파일을 동시에 고칠 때의 충돌 문제가 아직 열려 있다는 신호입니다. Graphiti가 `ResolutionTrace` + MATCH 기반 갱신으로 이 문제를 다루는 것과 대조됩니다.

### 3-3. 추가 조사가 필요한 영역

- **Graphiti:** `normalize_future_temporal_bounds` 정규식이 도입된 계기에 대한 Issue/PR은 수집되지 않았습니다. 추천 검색 키워드: `"invalid_at deadline"`, `"future tense valid_at"`, `"premature invalidation"`, `"temporal_edge_utils"`
- **Letta:** 메모리 파일 내 모순 탐지와 유효기간 표기 정책은 수집되지 않았습니다. 추천 검색 키워드: `"stale memory"`, `"memory conflict"`, `"reflection outdated"`, `"memfs repair conflict"`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Graphiti (bi-temporal KG) | Letta Code (Git MemFS) |
|---|---|---|
| 핵심 메커니즘 | EntityEdge에 `valid_at`/`invalid_at`(사건)과 `created_at`/`expired_at`(기록)을 저장하고, 모순 시 `EndEdge`로 소프트 무효화 | 에이전트가 메모리 파일을 덮어쓰고 Git commit, `<memory_update>`로 "newer wins" 주입 |
| 판단 기준 / 트리거 | 새 에피소드 수집 시 같은 노드 쌍의 후보 엣지를 대상으로 LLM `resolve_edge` 판정, 미래형과 마감은 정규식으로 후처리 | 에이전트(또는 worker)가 스스로 "이 기억은 바뀌었다"고 판단할 때 |
| 처리 시점 | 수집(ingestion) 파이프라인 내부, 동시 수집 시 분석과 커밋 분리 | 대화 턴 중(직접 편집) 또는 턴 이후(reflection, repair worker) |
| 원본 재참조 가능 여부 | ✅ 옛 엣지가 그래프에 남고, 에피소드 출처(`AddEpisodesToEdge`)까지 추적 가능 | △ Git 이력으로 이전 파일 버전 복원 가능, 사건 시점 질의는 구조적으로 불가 |
| 과거 시점 질의 ("6월에 누가?") | ✅ `valid_at ≤ t < invalid_at` 필터로 직접 지원 | ❌ 커밋 시각 기반의 근사만 가능 |
| 추가 LLM 호출 비용 | 엣지당 판정 1회(정확 일치는 생략)와 타임스탬프 추출 | 별도 판정 호출 없음, 대신 에이전트 턴 내 편집 토큰과 `<memory_update>` 중복 토큰 발생 |
| 인프라 요구 | 그래프 DB(Neo4j, FalkorDB, Neptune 등)와 엔티티 병합 | 로컬 Git 저장소 |
| 예상 위험 / 실패 모드 | LLM 오판으로 유효 사실이 조기 종료됨, 후보 검색 누락 시 모순이 계속 열림, 영어 외 언어 정규화 미적용, `reference_time` 오류 시 연쇄 오판 | 에이전트가 옛 줄을 안 지워 모순이 파일에 잔존, 히스토리 속 옛 메모리를 LLM이 계속 참조, 동시 writer 충돌 |

**아키텍처 선택 가이드 (If-Then)**

- **If** "그때 무엇이 참이었는가"를 묻는 질의가 요구사항에 있다면(장애 RCA, 감사, 계약 이력)
  **→ Graphiti식 bi-temporal 엣지가 필수입니다.** Git 이력으로는 사건 시간을 복원할 수 없습니다.
- **If** 기억할 사실이 수백 개 이하이고, 대부분 "현재 값"만 의미 있으며(사용자 선호, 코딩 스타일), 인프라를 최소화해야 한다면
  **→ Letta식 MemFS로 충분합니다.** 그래프 파이프라인의 LLM 판정 비용이 오히려 낭비입니다.
- **If** 동시 writer(여러 세션, 백그라운드 작업자)가 같은 사실을 갱신한다면
  **→ Graphiti의 분석/커밋 분리와 MATCH 기반 갱신 같은 동시성 장치를 참고해야 합니다.** Letta는 이 부분이 PR 리뷰에서 열린 질문으로 남아 있습니다.
- **If** 사용자가 한국어 등 비영어권이라면
  **→ Graphiti를 쓰더라도 `_FUTURE_ASSERTION_RE` / `_DEADLINE_RE`에 해당하는 다국어 규칙을 직접 추가해야 합니다.** 추가하지 않으면 "금요일까지 할게요"가 금요일에 무효화될 수 있습니다.
- **If** 정확한 이력과 저렴한 매 턴 컨텍스트를 동시에 원한다면
  **→ 하이브리드를 권장합니다.** 진실의 원천(source of truth)은 bi-temporal 그래프로 두고, 매 턴 프롬프트에는 `invalid_at IS NULL`인 열린 엣지만 렌더링한 **"현재 스냅샷" 블록**을 Letta처럼 "newer wins" 규칙과 함께 주입합니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 시나리오: 사내 온콜·서비스 오너십 RCA 에이전트

장애가 나면 Slack 스레드, 인수인계 문서, 배포 노트를 읽고 "이 서비스의 현재 담당자, 당시 담당자, 관련 API 버전"을 답하는 에이전트를 만든다고 가정합니다. 이 도메인에서는 담당자 교체(분기마다), API deprecate 예정 공지, "이번 주 금요일까지 롤백 스크립트 작성할게요" 같은 약속이 자주 섞여 나옵니다.

**평가 데이터셋**

- 12개월치 합성 및 실제 혼합 에피소드 약 2,000개
- 질의 300개
  - (a) 현재 사실 질의 120개
  - (b) 과거 시점 질의 100개("3월 장애 당시 결제 온콜")
  - (c) 미래형/약속 질의 80개("v2 deprecate 계획 있나?", "롤백 스크립트 누가 언제까지?")
- 한국어 진술 비율 70%

### 비교 실험군

| 실험군 | 구성 |
|---|---|
| **Baseline (A)** | 사실 문장 벡터 저장 + top-k=8 검색. 시간 필드 없음. 모순 해소는 응답 LLM에 위임 |
| **후보 B (Graphiti식)** | 에피소드에서 엣지 추출, `valid_at`/`invalid_at`/`created_at`/`expired_at` 저장, `resolve_edge` 판정으로 `EndEdge`. 영어 정규식만 사용(원본 그대로) |
| **후보 B' (Graphiti식 + 한국어 규칙)** | B에 한국어 미래형(`~할 예정`, `~하겠`, `~ㄹ게요`), 마감(`~까지`, `기한`, `마감`), 상태 종료(`~부로 종료`, `더 이상 ~않`, `만료`) 규칙 추가 |
| **후보 C (Letta식)** | 서비스별 메모리 파일(`services/payment.md`)을 에이전트가 직접 편집 + Git commit. 변경 시 "newer wins" 블록 주입. 과거 질의는 `git log -p` 도구로 처리 |
| **하이브리드 (D)** | B'를 진실의 원천으로 사용. 매 턴 `invalid_at IS NULL AND expired_at IS NULL`인 열린 엣지만 서비스별 스냅샷 파일로 렌더링해 "newer wins" 규칙과 함께 주입. 과거 시점 질의일 때만 그래프 시간 필터 검색 도구 호출 |

### 측정 지표

- **Stale Answer Rate:** 현재 질의에 무효화된 옛 사실로 답한 비율
- **Point-in-time Accuracy:** 과거 시점 질의 정답률
- **False Invalidation Rate:** 여전히 유효한 사실이 종료 처리된 비율(그래프 감사로 측정)
- **Commitment Retention:** 약속이나 계획이 마감일 경과 전후로 올바르게 유지된 비율
- **에피소드당 수집 LLM 호출 수 / 토큰**, **질의당 컨텍스트 토큰**, **p95 질의 지연**, **질의당 도구 재호출 횟수**

### 검증 가설 (반증 가능 형태)

1. **H1 (시간축의 가치):** B는 A 대비 Stale Answer Rate를 **50% 이상 상대 감소**시킵니다.
   → 감소폭이 20% 미만이면, 이 도메인에서는 응답 LLM의 자체 모순 해소로 충분하다고 보고 H1을 기각합니다.
2. **H2 (언어 규칙의 필요성):** 한국어 진술 하위셋에서 B'의 Commitment Retention이 B보다 **15%p 이상 높습니다**.
   → 차이가 5%p 미만이면, LLM 추출 단계가 이미 한국어 마감 표현을 올바르게 처리하고 있어 규칙 후처리가 불필요하다고 결론냅니다.
3. **H3 (Letta식의 한계):** C의 Point-in-time Accuracy는 B'보다 **25%p 이상 낮고**, 과거 질의당 도구 재호출 횟수는 **2배 이상** 많습니다.
   → 반증되면 Git 이력만으로도 과거 질의가 실용적으로 가능하다는 뜻이므로, 인프라가 단순한 C를 우선 고려합니다.
4. **H4 (하이브리드 효율):** D는 B' 대비 질의당 컨텍스트 토큰을 **40% 이상 줄이면서**, Stale Answer Rate와 Point-in-time Accuracy가 B' 대비 **2%p 이내 열화**에 머뭅니다.
   → 정확도 열화가 5%p를 넘으면, 스냅샷 렌더링이 중요한 맥락(최근 종료된 사실)을 잘라낸다고 보고 스냅샷에 "최근 N일 내 종료된 엣지"를 추가하는 변형을 재실험합니다.
5. **H5 (비용 경계):** B/B'의 에피소드당 판정 호출이 평균 **3회를 넘으면**, 일 1만 에피소드 기준 수집 비용이 응답 비용을 초과합니다.
   → 이 경우 `find_exact_duplicate_edge` 단계를 임베딩 유사도 기반 사전 필터로 확장하는 최적화를 검증합니다.

---

## 6. 적용 조건 및 남은 한계

**오픈소스가 아직 완전히 해결하지 못한 엣지 케이스**

- **후보 검색 바깥의 모순:** Graphiti는 같은 노드 쌍의 후보만 모순 판정 대상으로 봅니다.
  - 엔티티 병합 실패("결제팀" vs "Payments")로 노드가 갈라지면 옛 사실이 계속 열려 있습니다.
  - 관계명이 다른 경우("OWNS" vs "ON_CALL_FOR")도 같은 문제가 생깁니다.
- **부분 모순과 다중 값 사실:** "Alice와 Bob이 공동 담당"에서 Bob만 빠지면, 엣지 하나를 종료할지 둘 다 갱신할지 LLM 판정에 달려 있습니다.
- **reference_time 오염:** 과거 문서를 일괄 임포트(backfill)할 때 `reference_time`을 문서 작성일이 아니라 수집 시각으로 넣으면 문제가 생깁니다. 미래형 정규화가 `valid_at`을 엉뚱한 시점으로 클램프하고 무효화 순서도 뒤집힙니다.
- **조용한 시간 손실:** 타임스탬프 파싱 실패가 debug 로그로만 남아, 시간 정보 없는 엣지가 누적되어도 운영자가 알아채기 어렵습니다.
- **Letta의 히스토리 잔존 모순:** `<memory_update>`는 이전 메모리 컨텍스트를 대화에서 지우지 않고 "newer wins" 규칙으로 덮습니다. 긴 세션에서 모델이 규칙을 놓치면 옛 사실을 인용할 수 있습니다. 동시 writer 경고 문구 제거와 transcript 기반 정정 정확도는 PR #5306 리뷰에서 열린 질문으로 남아 있습니다.

**프로덕션 도입 체크리스트**

1. **reference_time 계약을 정의했는가?** 실시간 대화, backfill 문서, 재처리 각각에 대해 `reference_time`의 출처(메시지 타임스탬프, 문서 메타데이터, 수집 시각)를 명시하고, 누락 시 수집을 거부하는 검증을 넣었는가?
2. **언어별 시간 규칙을 갖췄는가?** 서비스 언어에 맞춰 미래형, 마감, 상태 종료 정규식(또는 분류기)을 추가하고, "~까지"가 마감인지 상태 종료인지 구분하는 테스트 케이스를 확보했는가?
3. **무효화 관측성을 확보했는가?** `edge.ended`, `edge.deduplicated` 같은 카운터를 대시보드에 올리고, 수집 배치당 종료 비율이 급증할 때 알람을 걸었는가? 급증은 LLM 오판의 신호입니다.
4. **복구 경로가 있는가?** 오판으로 종료된 엣지를 되살리는 운영 도구가 있는가? Graphiti라면 `invalid_at`/`expired_at` 해제, Letta라면 `git revert`가 해당합니다.
5. **동시 writer 정책을 정했는가?** 여러 수집 워커나 백그라운드 에이전트가 같은 사실을 갱신할 때의 충돌 처리(낙관적 커밋, MATCH 기반 갱신, 파일 잠금)를 명시했는가?

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. `valid_at`/`invalid_at` 하나만 있으면 충분하지 않나요? 왜 `created_at`/`expired_at`까지 두 시간축이 필요한가요?**

- **사고 포인트:** "언제 참이었나"와 "언제 알았나"는 다른 질문입니다.
- **예시:** 6월 1일에 담당자가 바뀌었는데 에이전트가 6월 20일에야 알게 되었다고 합시다. 사건 시간만 있으면 "6월 10일 장애 때 에이전트가 왜 김철수를 호출했지?"라는 감사 질문에 답할 수 없습니다. 그 시점에 시스템이 가진 지식은 기록 시간축으로만 재현할 수 있기 때문입니다.
- **트레이드오프:** 필드 두 개가 늘고 질의 조건이 복잡해집니다. 대신 삭제 없는 소프트 무효화(`expired_at`만 찍기)와 재현 가능한 감사가 가능해집니다.
- **Graphiti에서의 근거:** `EndEdge`가 `invalid_at`과 `expired_at`을 함께 설정하는 것, `_entity_edge_record`가 시간 필드를 명시 필드로 보호하는 것이 이 분리를 실제 저장 계층에서 강제하는 장치입니다.

**Q2. 모순 판정을 LLM에 맡기면 오판이 생길 텐데, 규칙과 LLM의 경계를 어떻게 정하겠습니까?**

- **사고 포인트:** "LLM이 체계적으로 틀리는 좁은 패턴"만 결정적 규칙으로 교정하고, 열린 의미 판단은 LLM에 둡니다.
- **Graphiti에서의 근거:** 마감일을 종료일로 오해하는 패턴, 미래형의 `valid_at`을 미래로 찍는 패턴은 정규식(`_DEADLINE_RE`, `_FUTURE_ASSERTION_RE`)으로 후처리합니다. "Alice가 Acme를 떠났다"가 "Alice works at Acme"와 모순인지는 LLM `resolve_edge`가 판단합니다. 또한 `find_exact_duplicate_edge`로 정확 일치를 먼저 걸러 LLM 호출 자체를 줄입니다.
- **추가로 언급할 점:** 오판 비용은 비대칭입니다. 유효 사실을 종료하는 쪽(False Invalidation)이 더 위험합니다. 소프트 무효화는 이 위험을 복구 가능하게 만드는 안전망이라는 점을 짚으면 좋습니다.

**Q3. Letta처럼 메모리를 덮어쓰고 Git으로 이력을 남기는 방식과 Graphiti의 bi-temporal 그래프 중, 개인 코딩 에이전트에는 무엇을 고르겠습니까?**

- **사고 포인트:** 질의 패턴과 규모로 판단합니다.
  - 코딩 에이전트의 기억(컨벤션, 선호, 프로젝트 구조)은 대부분 "현재 값"만 의미가 있고, 수백 줄 수준이라 사람이 직접 읽고 고칠 수 있습니다. 이 경우 그래프 DB, 엔티티 병합, 엣지당 LLM 판정은 과잉 설계입니다.
  - 다만 Letta 방식의 약점도 짚어야 합니다. 에이전트가 옛 줄을 안 지우면 모순이 잔존하고, 히스토리에 옛 메모리가 남아 "newer wins" 규칙 준수가 모델에 의존합니다.
- **결론 예시:** "기본은 MemFS로 가되, 과거 시점 질의나 다중 writer 요구가 생기는 순간 그래프로 승격합니다. 승격 트리거는 PR #5306 리뷰가 지적한 동시 writer 충돌과 정정 반영 실패의 발생 빈도로 잡겠습니다."

**Q4. 동시에 여러 에피소드가 수집되면서 같은 엣지를 종료시키려 하거나, 한쪽이 엣지를 삭제한 경우 어떻게 처리해야 하나요?**

- **사고 포인트:** 판정(느림, LLM 호출)과 적용(빠름, DB 쓰기)을 분리하고, 판정 시점의 관찰을 기록해 커밋 시 검증하는 낙관적 동시성 제어를 씁니다.
- **Graphiti에서의 근거:**
  - `ResolutionTrace`가 본 후보(`seen_duplicate_candidates`, `seen_invalidation_candidates`)와 저장 엣지 스냅샷(`watch_stored_edges`)을 보관합니다.
  - 커밋은 `ChangeSet`의 연산(`EndEdge`, `AddEpisodesToEdge`)으로 적용합니다.
  - `get_entity_edge_update_bulk_query`는 MERGE 대신 MATCH를 써서, 다른 writer가 삭제한 엣지를 되살리지 않습니다.
  - `EndEdge.only_if_open`으로 이미 종료된 엣지의 종료 시점을 덮어쓰지 않는 멱등성을 확보할 수 있습니다.
- **트레이드오프:** MATCH 기반 갱신은 "삭제가 이긴다"는 정책입니다. 그래서 동시 커밋에서 갱신 연산이 조용히 drop될 수 있습니다. drop 건수를 리포트로 집계하고, 필요하면 재분석 큐로 보내는 보완책까지 제시하면 시니어다운 답변이 됩니다.
