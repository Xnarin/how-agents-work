---
chapter: "19"
chapter_title: "Next-Gen Agent Memory"
problem_id: "19-01"
title: "OS식 자기편집 메모리(Letta) vs 외부 추출 메모리(Mem0) vs Working Memory(Mastra)"
repos: [letta, mastra, graphiti]
tags: [self-editing-memory, memfs, working-memory, observational-memory, bi-temporal-graph, memory-consistency]
---

# Chapter 19. Next-Gen Agent Memory — 문제 01. OS식 자기편집 메모리(Letta) vs 외부 추출 메모리(Mem0) vs Working Memory(Mastra)

> **핵심 질문:** 자기편집 메모리와 시간축(Temporal) 지식 그래프는 장기 기억을 어떻게 혁신하는가?

> ⚠️ **데이터 범위 고지:** 제목에는 Mem0가 들어 있지만, 이번 Pass 1 입력에는 **Mem0 레포 분석 데이터가 없습니다.** 그래서 "파이프라인 뒤에서 별도 추출기가 메모리를 관리하는" 외부 추출 계열의 대표로 **Zep Graphiti**를 사용합니다. Graphiti는 LLM 추출 → 엔티티 병합 → 모순 판정 → 저장 순서로 동작하는 외부 추출 파이프라인입니다. 다만 입력된 Graphiti 메커니즘은 원래 문제 19-02(시간축 그래프)를 위해 수집된 것입니다(score 5). 따라서 이 문서의 Graphiti 분석은 **"추출 결과를 어떻게 정규화·저장하는가"** 측면에 한정됩니다. Mem0 고유의 ADD/UPDATE/DELETE 판정 로직은 이 문서에서 다루지 않습니다. 근거 없이 서술하지 않기 위해서입니다.

---

## 1. 발생 상황 (Problem Statement)

장기 기억을 가진 에이전트는 매 턴마다 다음 질문에 답해야 합니다.

1. **누가 기억을 쓰는가?** 에이전트 자신이 도구로 쓰는가(self-editing), 대화가 끝난 뒤 별도 추출기가 쓰는가(external extraction)?
2. **언제 쓰는가?** 턴 도중(동기)인가, 턴 이후 백그라운드(비동기)인가?
3. **충돌은 어떻게 푸는가?** 옛 기억과 새 기억이 모순될 때 덮어쓰는가, 병합하는가, 시간 구간으로 무효화하는가?

선택에 따라 실제 운영에서 다음과 같은 장애가 생깁니다.

| 선택 | 방치 시 나타나는 장애 |
|---|---|
| 에이전트가 턴 중에 직접 편집 | "이거 기억해줘" 같은 부수 요청이 주 작업을 **지연**시킴. 모델이 편집 규약(경로, 커밋, 읽기 전용 블록)을 어기면 **메모리 손상** |
| 백그라운드 worker·추출기가 편집 | 주 에이전트와 worker가 동시에 써서 **writer 충돌** 발생. 추출 LLM이 별도로 돌아 **비용과 지연이 추가**됨 |
| 부분 병합(deep merge) | 상충하는 옛 사실이 지워지지 않아 **stale 정보가 잔존**함 |
| 단순 덮어쓰기 | "당시엔 무엇이 참이었나"라는 **과거 시점 질의가 불가능**해짐. 감사 추적 소실 |
| 추출 시간 정보를 그대로 신뢰 | "금요일까지 끝낼 것"을 "금요일에 종료된 사실"로 오해석해 **조기 무효화** |

세 레포가 이 문제를 어떻게 다뤘는지 정리하면 다음과 같습니다.
- **Letta Code**는 *에이전트가 Git 저장소를 직접 편집*하는 쪽으로 기울었습니다.
- **Mastra**는 *구조화 상태(Working Memory)는 에이전트가, 압축(Observational Memory)은 별도 모델이* 맡도록 계층을 나눴습니다.
- **Graphiti**는 *추출 파이프라인이 사실을 시간 구간이 달린 엣지로 정규화*합니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Letta (MemGPT) — Git 기반 메모리 파일시스템(MemFS)을 에이전트가 직접 편집하고, 커밋 시 프롬프트를 재컴파일해 대화 중에 주입

- **동작 흐름:**
  `에이전트 생성 시 stampRootMemoryOnCreateBody / initializeLocalMemoryRepo로 메모리 Git 저장소 초기화 → 에이전트가 파일·쉘 도구로 메모리 파일 편집 → 변경 파일만 명시적 경로로 stage 후 commit → getCommittedMemfsRevision으로 커밋된 revision 확인 → compileLocalSystemPrompt로 core memory 재렌더링 → formatMidConversationMemoryUpdate가 <memory_update> 블록을 만들어 대화에 주입 → 턴 종료 후 post-turn sync / reflection 서브에이전트 / 백그라운드 repair worker가 체크아웃 유지·보수`

- **핵심 구현 디테일:**
  - `LocalBackend.capabilities`가 `promptRecompile = true`, `localMemfs = true`를 선언합니다. 로컬 백엔드가 "메모리 변경 → 프롬프트 재컴파일" 경로를 지원한다는 계약입니다.
  - **충돌 해소 규칙을 프롬프트 문장으로 명시합니다.** `formatMidConversationMemoryUpdate`가 만드는 블록에는 revision 정보와 함께 "새로 렌더링된 메모리가 이전 메모리 컨텍스트와 충돌하면 새것이 이긴다"는 문장이 들어갑니다. 대화 기록에 남은 옛 메모리를 지우지 않고, 우선순위만 선언하는 방식입니다.
  - `READ_ONLY_BLOCK_LABELS = ['memory_filesystem']`으로 에이전트가 편집하면 안 되는 블록을 상수로 고정합니다. 메모리 디렉터리 구조를 보여주는 블록은 하네스가 생성하며, 에이전트의 편집 대상이 아닙니다.
  - 메모리 저장소 존재 여부를 `hasMemoryHead`로 확인하고, `initializeLocalMemoryRepo`로 초기화하는 의존성을 import합니다.
  - `GIT_MEMORY_ENABLED_TAG`로 Git 메모리 활성 에이전트를 구분합니다.

- **실제 구현 코드:**
  - [local-backend.ts (L126-L144)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L126-L144): `formatMidConversationMemoryUpdate`, `LocalBackend.capabilities`
  - [local-backend.ts (L1-L10)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L1-L10): `initializeLocalMemoryRepo`, `hasMemoryHead` 의존성
  - [memory-constants.ts (L1-L1)](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/agent/memory-constants.ts#L1-L1): `READ_ONLY_BLOCK_LABELS`

- **장점:**
  - Git 이력으로 메모리 변경을 감사(`git log`)하고 되돌릴(`revert`) 수 있습니다.
  - 컨텍스트를 처음부터 다시 만들지 않고 대화 중간에 메모리 변경을 반영합니다.
  - "최신 우선" 충돌 규칙이 프롬프트에 명문화되어 있습니다.
- **단점:**
  - 이전 메모리 컨텍스트가 대화 기록에 그대로 남으므로 메모리가 바뀔 때마다 **토큰이 중복 누적**됩니다.
  - "변경 파일만 명시적 경로로 stage"하는 Git 규약을 모델이 지키는지는 **모델 성능에 의존**합니다.
  - reflection 서브에이전트, repair worker, 주 에이전트가 같은 체크아웃에 쓰는 **동시 writer 구조**입니다.
- **적용하기 좋은 상황:** 페르소나, 사용자 선호, 프로젝트 지식을 에이전트가 직접 관리하며 수개월 단위로 유지해야 하는 개인 코딩 에이전트. 사용자가 메모리 파일을 직접 열어보고 고칠 수 있다는 점도 중요한 가치입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `local-backend.ts` L132 문구: *"Treat the following freshly rendered memory context as authoritative from now on; where it conflicts with earlier memory context, this newer memory context wins."* 옛 컨텍스트를 제거하지 않고 우선순위 선언으로 충돌을 해소하겠다는 의도가 코드에 직접 드러납니다.
    - PR #5306: *"Agents edit memory directly using the memory skills. The memory builtin remains available to the harness for automatic conflict and invalid-tree repair"*
  - 🧠 **AI 코드 추론:**
    - MemGPT의 core memory 블록(라벨이 붙은 텍스트 블록)을 **파일 + Git**으로 재구성한 설계로 보입니다. 자기편집 메모리에 버전 관리, diff, 병합이라는 성숙한 협업 도구를 그대로 얹은 셈입니다.
    - `promptRecompile`을 capability 플래그로 분리했습니다. 클라우드 백엔드와 로컬 백엔드가 메모리 반영 방식을 다르게 가져갈 수 있도록 추상화한 것으로 추론됩니다.
    - mid-conversation 주입은 **KV/프롬프트 캐시 보존**과 **즉시 반영** 사이의 절충으로 보입니다. 시스템 프롬프트를 통째로 바꾸면 앞부분 캐시가 깨지지만, 대화 끝에 블록을 덧붙이면 앞부분 캐시는 유지됩니다(입력에 명시된 근거는 아니며, 구조에서 추론한 내용입니다).

---

### 해결 방식 B. Mastra — 메모리를 Processor 파이프라인으로 통일하고, Working Memory(에이전트 직접 갱신)와 Observational Memory(별도 모델 압축)로 계층화

- **동작 흐름:**
  - **조립:** `new Memory({ lastMessages, semanticRecall, workingMemory })` → 설정에 따라 `MessageHistory`, `SemanticRecall`, `WorkingMemory` processor가 `inputProcessors`에 자동 추가
  - **Working Memory:** `에이전트가 working memory 도구 호출 (createWorkingMemoryTool) → parseWorkingMemoryJson → deepMergeWorkingMemory로 기존 상태에 병합 → WorkingMemoryStateProcessor가 다음 턴 입력에 상태 주입`
  - **Observational Memory:** `미관찰 메시지 토큰이 임계값 초과 → Observer가 관찰(observation) 생성 → 관찰 누적량이 임계값 초과 → Reflector가 관찰을 재압축 → 모델에는 "관찰 + 아직 관찰되지 않은 메시지"만 전달 → 원문이 필요하면 recall 도구로 조회`
  - **부수 효과:** 관찰 사이클 중 `resolveThreadTitleUpdate`로 스레드 제목 갱신 (`titlePinned`면 건너뜀)

- **핵심 구현 디테일:**
  - **임계값은 비율 기반입니다.** Observer는 컨텍스트 윈도우의 **15%**(200k 기준 **30,000 토큰**), Reflector는 **20%**(200k 기준 **40,000 토큰**)에서 동작합니다.
  - **부분 갱신 = deep merge.** 에이전트가 Working Memory 전체를 다시 쓰지 않고 바뀐 필드만 보내면 `deepMergeWorkingMemory`가 기존 구조에 병합합니다. 앞서 추출한 필드가 덮어쓰기로 사라지는 사고를 막습니다.
  - **제목 갱신 가드:** `resolveThreadTitleUpdate`는 후보 제목이 `candidate.length < 3`이면 갱신하지 않습니다. 사용자가 고정한 제목(`titlePinned`)도 건드리지 않습니다. 자동 메모리 시스템이 사용자의 명시적 결정을 덮어쓰지 못하게 하는 우선순위 규칙입니다.
  - **공개 API로 추출기 노출:** `Extractor`, `WorkingMemoryExtractor`, `ModelByInputTokens`를 export합니다. 입력 토큰 규모에 따라 추출 모델을 바꿀 수 있는 구조입니다.
  - **Durable 상태:** `SerializableDurableState`가 `memoryConfig`, `threadId`, `resourceId`, `observationalMemory`, `fixedMemory`를 직렬화 가능한 상태로 보존합니다. 그래서 suspend/resume이나 크래시 복구 후에도 메모리 설정과 관찰 상태가 이어집니다.
  - `WORKING_MEMORY_STATE_PROCESSOR_ID`로 processor를 식별하고 캐시 키를 관리합니다.

- **실제 구현 코드:**
  - [index.ts (L112-L128)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/index.ts#L112-L128): `ObservationalMemory` / `WorkingMemoryExtractor` / `createWorkingMemoryTool` / `deepMergeWorkingMemory` import
  - [index.ts (L132-L148)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/index.ts#L132-L148): `Extractor` / `WorkingMemoryExtractor` / `ModelByInputTokens` 공개 API
  - [working-memory-state/index.ts (L1-L6)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/processors/working-memory-state/index.ts#L1-L6): `WorkingMemoryStateProcessor`
  - [thread-title.ts (L5-L19)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/processors/observational-memory/observation-strategies/thread-title.ts#L5-L19): `resolveThreadTitleUpdate`
  - [durable/types.ts (L156-L176)](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L156-L176): `SerializableDurableState`

- **장점:**
  - 메모리가 일반 processor와 같은 인터페이스라서 순서를 바꾸거나 커스텀 processor(가드레일, PII 필터 등)와 조합하기 쉽습니다.
  - 단기(`MessageHistory`), 작업(Working Memory), 장기(`SemanticRecall`, Observational Memory)의 경계가 processor 단위로 명확합니다.
  - deep merge 덕분에 부분 갱신 시 정보 손실이 줄어듭니다.
- **단점:**
  - processor 순서(예: 가드레일을 메모리보다 앞에 두기)를 사용자가 이해해야 합니다.
  - Observer와 Reflector는 **별도 LLM 호출**이라 비용과 지연이 추가됩니다.
  - deep merge는 **"삭제"를 표현하기 어렵습니다.** 상충하는 옛 값이 남을 수 있습니다.
  - 관찰 요약은 손실 압축이라 세부 사실이 누락될 수 있습니다. recall 도구가 이를 보완합니다.
- **적용하기 좋은 상황:** 사용자 프로필이나 작업 상태를 구조화해서 유지해야 하는 장기 대화형 에이전트. 세션이 수십만 토큰까지 길어지는 코딩 에이전트.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR #9254: 메모리 기능이 다른 에이전트 processor와 **같은 방식으로 동작하도록** processor로 마이그레이션했습니다.
    - PR #33141: 임계값 기본값은 *관찰 전 메시지 15%, 반영 전 관찰 20%*이며, 200,000 토큰 윈도우에서 Mastra Code의 30,000/40,000 토큰에 해당한다고 명시했습니다.
    - `thread-title.ts` 주석: 사용자가 `session.thread.rename()`으로 고정한 제목(`titlePinned`)은 OM 사이클이 바꾸지 않습니다.
  - 🧠 **AI 코드 추론:**
    - Letta식 자기편집(Working Memory 도구)과 Mem0식 외부 추출(Observer/Reflector)을 **한 프레임워크 안에서 계층별로 나눈 절충**으로 보입니다. "에이전트가 의식적으로 관리해야 하는 작은 구조화 상태"와 "자동으로 압축되어야 하는 대용량 이력"을 다른 쓰기 주체에 맡긴 것입니다.
    - 임계값을 절대 토큰이 아니라 **컨텍스트 윈도우 비율**로 둔 것은, 모델을 128k에서 1M으로 바꿔도 망각 시점이 비례 조정되게 하려는 설계로 추론됩니다.
    - Reflector 임계값(20%)을 Observer(15%)보다 높게 둔 것은, 관찰이 어느 정도 쌓인 뒤 재압축해 Reflector 호출 빈도를 제한하려는 의도로 보입니다.

---

### 해결 방식 C. Zep Graphiti — 외부 추출 파이프라인이 사실을 Bi-temporal 엣지로 정규화해 "덮어쓰기 대신 구간 무효화"

> 이 섹션은 외부 추출 계열이 **추출된 사실을 어떻게 정합성 있게 저장하는지**를 보여주는 참고 사례입니다. 쓰기 주체는 에이전트가 아니라 수집 파이프라인입니다.

- **동작 흐름 (아키텍처 요약 기준):**
  `Episode(EpisodicNode) 수집 → extract_nodes → resolve_extracted_nodes(엔티티 병합) → extract_edges → LLM이 EdgeTimestamps 추출 → apply_extracted_timestamps(ISO 문자열 → datetime.fromisoformat → ensure_utc) → normalize_future_temporal_bounds(미래형·마감 표현 정규화) → 엣지 중복 제거 및 apply_temporal_invalidation(모순 판정) → _entity_edge_record로 벌크 저장 → 조회 시 get_entity_edge_return_query가 4개 시간 필드 반환`

- **핵심 구현 디테일:**
  - **두 개의 시간축:** 모든 `EntityEdge`는 두 쌍의 시간 필드를 가집니다.
    - `valid_at`/`invalid_at`: 사실이 **세계에서 참이었던 구간**
    - `created_at`/`expired_at`: **시스템이 기록하거나 폐기한 시점**
    - 여기에 `reference_time`(진술 시점)이 추가됩니다.
  - **미래형 진술 클램프:** `_FUTURE_ASSERTION_RE`(will, going to, plans to, scheduled to, …, 'll)가 매치되면 `valid_at`을 `reference_time` 이하로 클램프합니다. "다음 달에 이직할 것"이라는 사실은 "그런 계획이 있다"는 형태로 **지금부터 유효**하다는 해석입니다.
  - **마감일 ≠ 종료일:** `invalid_at`이 미래이고 `_DEADLINE_RE`(by, before, no later than, deadline, due by, due on)가 매치되며 `_ONGOING_STATE_END_RE`(until, through, expires, ends, no longer …)가 **없으면**, `invalid_at=None`으로 지웁니다.
  - **typed 필드 보호:** `_entity_edge_record`는 bi-temporal 필드를 명시 필드로 직렬화합니다. `attributes` 안에 남아 있을 수 있는 stale 문자열 버전이 이 필드를 덮어쓰지 못하게 합니다.
  - **실패 처리:** 타임스탬프 파싱에 실패하면 debug 로그만 남기고 값이 누락됩니다.

- **실제 구현 코드:**
  - [temporal_edge_utils.py (L14-L36)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L14-L36): `_FUTURE_ASSERTION_RE` / `_DEADLINE_RE` / `_ONGOING_STATE_END_RE`
  - [temporal_edge_utils.py (L39-L71)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L39-L71): `normalize_future_temporal_bounds`
  - [temporal_edge_utils.py (L74-L96)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L74-L96): `apply_extracted_timestamps`
  - [bulk_utils.py (L172-L200)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/bulk_utils.py#L172-L200): `_entity_edge_record`
  - [edge_db_queries.py (L173-L187)](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/models/edges/edge_db_queries.py#L173-L187): `get_entity_edge_return_query`

- **장점:**
  - 과거 시점 질의("2월에 이 사용자의 직책은?")와 감사 추적("시스템이 그걸 언제 알았나?")을 모두 지원합니다.
  - LLM이 자주 저지르는 "마감일을 종료일로 해석" 오류를 **결정적 규칙**으로 후처리합니다.
  - 에이전트 루프와 분리되어 있어 **주 작업 지연이 없습니다**(수집은 별도 경로).
- **단점:**
  - 정규식이 영어 표현에만 맞춰져 있어 "~할 예정", "금요일까지" 같은 한국어 진술에는 적용되지 않습니다.
  - 시간 추출 정확도는 LLM 출력에 의존합니다. 파싱 실패 시 값이 조용히 누락됩니다.
  - 에이전트가 "이 사실은 틀렸으니 지워"라고 직접 지시할 경로가 이 메커니즘에는 없습니다.
- **적용하기 좋은 상황:** 사용자 상태, 직책, 계약, 담당자처럼 **시간에 따라 바뀌는 사실**을 장기 기억으로 유지해야 하는 에이전트. 감사 요구가 있는 엔터프라이즈 환경.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `temporal_edge_utils.py` docstring(L47-51): 계획, 약속, 예정된 미래 사실의 `valid_at`은 미래 발생일이 아니라 **진술의 reference time**입니다. *"will complete by Friday"* 같은 soft deadline은 invalidation 시점이 아니라고 명시합니다.
    - `bulk_utils.py` 주석(L192-195): `attributes`에 `reference_time` 등 typed 필드의 stale 문자열 버전이 있을 수 있어, 명시 필드를 덮어쓰지 않도록 병합한다고 설명합니다.
    - Issue/PR: **수집된 PR/Issue 데이터에 명시적 언급 없음**
  - 🧠 **AI 코드 추론:**
    - 사건 시간축과 기록 시간축을 분리했기 때문에, 사실을 삭제하지 않고 `expired_at`만 찍는 **소프트 무효화**가 가능합니다. Mastra의 deep merge가 안고 있는 "삭제 표현 불가" 문제에 대한 하나의 답입니다.
    - LLM 추출(확률적) 뒤에 정규식 후처리(결정적)를 두는 하이브리드는, 외부 추출 메모리의 품질을 **프롬프트 튜닝만이 아니라 코드 레벨 불변식**으로 지키려는 실용적 선택으로 보입니다.

---

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Letta: "직접 편집 ↔ 백그라운드 위임" 사이의 왕복

```mermaid
flowchart LR
  A["문제: 작업 중 부수적 '기억해줘' 요청이 주 작업 지연"] --> B["PR #4634: 부수 요청은 memory worker로 위임, 주 요청은 primary가 직접 편집 후 명시 경로 stage/commit"]
  B --> C["한계: letta/auto 등 모델은 위임 정책 무시, 커밋 전 페르소나 변경이 현재 턴에 영향"]
  C --> D["PR #5306: memory 서브에이전트를 에이전트에게서 숨김, 에이전트는 메모리 스킬로 직접 편집"]
  D --> E["memory builtin은 자동 충돌 및 invalid-tree 복구 전용으로 축소"]
  E --> F["남은 질문: 동시 writer 경고 제거, transcript 추론만으로 사용자 정정 반영 가능한가"]
```

- **[PR #4634 — feat(memory): route incidental memory upkeep to the background worker](https://github.com/letta-ai/letta-code/pull/4634)**
  - 📌 **개발자 직접 근거:** 작업 도중 부수적으로 나온 "기억해줘" 요청이 주 작업을 지연시키는 문제가 제기되었습니다. 결정 내용은 다음과 같습니다.
    - 부수적 요청은 memory worker에 위임합니다.
    - 메모리가 주 요청이면 primary가 직접 편집하고 **명시적 경로로 stage·commit**합니다.
    - 전용 `memory` / `memory_apply_patch` 도구는 기본 toolset에서 제거합니다.

    남은 한계로는 정책 준수가 모델마다 다르다는 점(`letta/auto`는 위임하지 않고 직접 편집함)이 기록되었습니다. 또 페르소나 변경이 커밋 전에 현재 턴에 영향을 줄 수 있다는 리뷰 지적이 있었습니다.
  - 🧠 **AI 코드 추론:** 전용 메모리 도구를 없애고 일반 파일·쉘 도구로 편집하게 한 것은, 메모리 편집을 **"특수 API"에서 "일반 코딩 행위"로 격하**한 결정입니다. 코딩 에이전트는 이미 파일 편집과 git 사용에 능숙하므로 별도 스키마를 학습시킬 필요가 줄어듭니다. 대신 "어떤 파일을 stage할지"를 모델 판단에 맡기므로, `git add -A` 같은 실수로 무관한 변경이 메모리 커밋에 섞일 위험이 생깁니다. "명시적 경로로 stage"라는 규약이 강조된 이유로 보입니다.

- **[PR #5306 — feat(memory): hide the memory subagent from agents; keep it for automatic repair](https://github.com/letta-ai/letta-code/pull/5306)**
  - 📌 **개발자 직접 근거:** memory 서브에이전트 위임 경로가 불필요하게 복잡하다는 문제가 제기되었습니다. 결정 내용은 *"Agents edit memory directly using the memory skills. The memory builtin remains available to the harness for automatic conflict and invalid-tree repair"*입니다. 리뷰어는 두 가지를 질의했습니다.
    - 동시 writer 경고 문구가 제거된 점
    - transcript 추론만으로 사용자 정정을 정확히 반영할 수 있는가
  - 🧠 **AI 코드 추론:** 결국 Letta는 **"쓰기는 에이전트가, 복구는 하네스가"**라는 역할 분리에 도달했습니다. 위임(#4634)은 지연을 줄였지만, 모델별 정책 준수 편차와 위임 경로의 복잡도라는 비용을 낳았습니다. #5306은 이 비용이 지연 이득보다 크다고 판단한 것으로 보입니다. 리뷰어의 두 질문은 이 설계의 진짜 잔여 위험을 짚습니다.
    - **동시 쓰기 정합성**
    - **사후 추론 기반 정정의 정확도**

### 3-2. Mastra: "메모리를 일급 processor로" → "OM을 외부 하네스에 이식"

```mermaid
flowchart LR
  A["문제: 메모리가 다른 processor와 별도 경로로 동작"] --> B["PR #9254: MessageHistory / SemanticRecall / WorkingMemory processor로 마이그레이션"]
  B --> C["설정 기반 자동 추가 + 사용자 순서 지정, SemanticRecall LRU 임베딩 캐시"]
  C --> D["새 요구: OpenCode 세션의 compaction / revert / fork와 OM 공존"]
  D --> E["PR #33141: LibSQL 미러링, Observer/Reflector를 숨은 에이전트로 실행, recall 도구, 15%/20% 임계값"]
  E --> F["한계: OpenCode 1 지원 중단, memory_status/memory_observations 도구 제거, ESM 전용"]
```

- **[PR #9254 — feat(@mastra/memory): migrate memory to processors](https://github.com/mastra-ai/mastra/pull/9254)**
  - 📌 **개발자 직접 근거:** 대화 히스토리, 시맨틱 리콜, Working Memory가 다른 에이전트 processor와 다른 경로로 동작하던 문제를 해결했습니다. 설정에 따라 자동 추가되도록 했고, 사용자가 순서를 직접 정할 수도 있게 했습니다. `SemanticRecall`에는 LRU 기반 임베딩 캐시를 추가했습니다. 예시 설정은 `lastMessages: 10`입니다. 남은 한계는 사용자가 processor 순서를 이해해야 한다는 점입니다.
  - 🧠 **AI 코드 추론:** 메모리를 processor로 만들면 **"메모리 주입 전에 가드레일 실행"** 같은 정책을 파이프라인 순서로 표현할 수 있습니다. 반대로 순서를 잘못 두면, 예를 들어 PII 필터가 메모리 주입 뒤에 오면, 필터링되지 않은 과거 정보가 모델로 흘러갈 수 있습니다. 유연성과 실수 가능성을 맞바꾼 결정입니다.

- **[PR #33141 — feat(opencode): rewrite the plugin for OpenCode 2 with Observational Memory](https://github.com/mastra-ai/mastra/pull/33141)**
  - 📌 **개발자 직접 근거:** OpenCode 세션에서 Observational Memory가 compaction, revert, fork와 맞물려 동작해야 했습니다. 결정 내용은 다음과 같습니다.
    - 세션 메시지를 로컬 LibSQL로 미러링합니다.
    - Observer/Reflector를 숨은 OpenCode 에이전트로 실행합니다.
    - recall 도구를 추가합니다.
    - 임계값은 세션 모델 컨텍스트 윈도우의 15%/20%로 정합니다.

    대가로 OpenCode 1 지원을 중단하고 `memory_status`, `memory_observations` 도구를 제거했으며, 패키지는 ESM 전용이 되었습니다.
  - 🧠 **AI 코드 추론:** "숨은 에이전트로 Observer/Reflector 실행"은 Letta #5306의 "memory 서브에이전트를 에이전트에게서 숨김"과 **같은 방향의 수렴**입니다. 두 프로젝트 모두 메모리 관리 주체를 주 에이전트의 도구 목록에 노출하지 않고 하네스 내부로 감췄습니다. 메모리 상태를 조회하는 도구(`memory_status` 등)를 제거한 것도 같은 맥락으로 읽힙니다. 에이전트가 메모리 시스템 자체를 관리 대상으로 의식하게 만드는 표면적을 줄이려는 의도로 추론됩니다.

### 3-3. Graphiti: PR 데이터 부족

- 📌 **개발자 직접 근거:** 수집된 PR/Issue 데이터에 명시적 언급 없음. 코드 docstring(L47-51)과 주석(L192-195)이 유일한 1차 근거입니다.
- 🧠 **AI 코드 추론:** `normalize_future_temporal_bounds`처럼 특정 실패 패턴(마감일 오해석)을 겨냥한 정규화 함수가 있다는 것은, 실제 운영에서 **조기 무효화 버그 리포트**가 있었을 가능성을 시사합니다. 다만 근거로 확인된 바는 없습니다.
- **추가 조사 권장 키워드:** `invalid_at deadline`, `future tense valid_at`, `temporal invalidation false positive`, `reference_time stale attributes`, `edge contradiction`, `bi-temporal`

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | A. Letta (MemFS 자기편집) | B. Mastra (Working Memory + OM) | C. Graphiti (외부 추출 + Bi-temporal) |
|---|---|---|---|
| 핵심 메커니즘 | 에이전트가 Git 저장소의 메모리 파일을 직접 편집·커밋 → 프롬프트 재컴파일 → `<memory_update>` 주입 | WM: 도구 호출 + `deepMergeWorkingMemory` / OM: Observer→Reflector 계층 압축 | LLM 추출 → 엔티티 병합 → 시간 정규화 → 구간 무효화 엣지 저장 |
| 쓰기 주체 | 주 에이전트(주), repair worker / reflection(보조) | WM: 주 에이전트 / OM: 숨은 Observer·Reflector | 수집 파이프라인(에이전트 외부) |
| 판단 기준 / 트리거 | 에이전트의 판단 + git commit | WM: 에이전트 도구 호출 / OM: 윈도우 15%(관찰), 20%(반영) | Episode 수집 시마다 |
| 처리 시점 | 턴 중 동기(편집) + 턴 후 비동기(sync, repair) | WM: 턴 중 동기 / OM: 임계값 도달 시 | 수집 시 비동기(에이전트 루프 밖) |
| 충돌 해소 규칙 | 프롬프트 문장: "newer memory context wins" | deep merge(부분 갱신, 삭제 표현 약함), `titlePinned` 우선 | 삭제 대신 `invalid_at`/`expired_at` 소프트 무효화 |
| 원본 재참조 가능 여부 | 가능: Git 이력 + `LocalStore` JSONL transcript | 가능: recall 도구로 원문 조회 | 가능: 무효화된 엣지도 보존, EpisodicNode 보존 |
| 추가 LLM 호출 비용 | 낮음(편집은 주 에이전트 턴 안), 대신 주 컨텍스트 토큰 증가 | WM: 낮음 / OM: Observer·Reflector 별도 호출 | 높음: 노드·엣지 추출·해소마다 LLM 호출 |
| 토큰 측면 위험 | 옛 메모리가 대화에 남아 중복 누적 | 관찰 요약은 손실 압축 | 주 컨텍스트 부담은 낮음(검색 결과만 주입) |
| 예상 위험 / 실패 모드 | 모델의 Git 규약 위반, 동시 writer 충돌, read-only 블록 오편집 | stale 필드 잔존, processor 순서 오류, 압축 중 세부 누락 | 영어 외 정규식 미작동, `reference_time` 오류 시 무효화 연쇄 오판, 파싱 실패 시 조용한 누락 |
| 감사/투명성 | 매우 높음(git diff) | 중간(durable state 스냅샷) | 높음(bi-temporal 이력) |

### 아키텍처 선택 가이드 (If-Then)

- **IF** 사용자가 메모리를 **직접 보고 고칠 수 있어야** 하고, 메모리 단위가 "문서"(페르소나, 프로젝트 규칙, 선호 목록)이며, 강한 코딩 모델을 쓴다
  **THEN → A (Letta식 MemFS).** Git은 이미 검증된 감사·롤백 도구입니다. 단, 동시 writer를 위한 락이나 브랜치 전략을 반드시 추가하십시오.

- **IF** 에이전트가 관리할 상태가 **스키마로 정의 가능**하고(예: `{user: {name, tz}, task: {goal, blockers}}`), 세션이 매우 길어 컨텍스트 압축이 필수다
  **THEN → B (Mastra식 WM + OM).** 구조화 상태는 에이전트가 직접 갱신하고, 대용량 이력은 비율 임계값 기반으로 자동 압축합니다.

- **IF** 기억할 대상이 **시간에 따라 바뀌는 사실**(담당자, 직책, 계약 상태)이고 "그때 뭐가 참이었나"를 물어야 하며, 주 에이전트 지연을 늘리면 안 된다
  **THEN → C (Graphiti식 외부 추출 + bi-temporal).** 쓰기를 에이전트 밖으로 빼고, 덮어쓰기 대신 구간 무효화를 씁니다.

- **IF** 위 조건이 섞여 있다(대부분의 프로덕션 경우)
  **THEN → 하이브리드.** 아래 세 계층으로 나누고, 각 계층의 **쓰기 주체를 하나로 고정**하십시오.
  - **명시적 사용자 지시**("앞으로 PR 설명은 한국어로") → 에이전트가 자기편집(A/B-WM)
  - **암묵적으로 드러난 사실**("이번 주부터 김OO가 결제팀 리드") → 외부 추출기가 시간 엣지로(C)
  - **대화 원문** → 압축 + recall(B-OM)

  같은 사실을 두 주체가 쓰지 않게 하는 것이 하이브리드의 핵심 규칙입니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 시나리오: 사내 SRE 온콜 보조 에이전트 (RCA + 운영 지식)
- 에이전트는 장애 대응 중 다음을 기억해야 합니다.
  - 온콜 엔지니어의 선호(로그 포맷, 보고 언어)
  - 서비스별 담당자와 의존성(시간에 따라 바뀜)
  - 과거 장애 RCA 요약
- 담당자 변경("다음 달부터 결제 API는 플랫폼팀 소관")과 마감 표현("금요일까지 롤백 플랜 작성")이 자주 등장합니다.
- 대화는 한국어와 영어가 섞입니다.

### 비교 실험군

| 실험군 | 구성 |
|---|---|
| **Baseline (A)** | 최근 N=10 메시지(`lastMessages: 10` 상당) + 대화 종료 시 전체 요약 1개를 다음 세션 시스템 프롬프트에 붙임 |
| **후보 B — Letta식** | 메모리 디렉터리(`persona.md`, `services/*.md`, `incidents/*.md`)를 Git으로 관리. 에이전트가 직접 편집 후 명시적 경로로 commit하고, commit 시 "newer memory wins" 블록을 대화 중 주입. `memory_filesystem` 같은 인덱스 블록은 read-only |
| **후보 C — Mastra식** | Working Memory 스키마(`oncall_prefs`, `active_incident`)를 도구로 deep merge 갱신. Observer 15% / Reflector 20% 임계값으로 대화 압축, recall 도구 제공 |
| **후보 D — Graphiti식** | 각 대화 turn을 Episode로 수집해 `서비스 —owned_by→ 팀` 같은 엣지를 bi-temporal로 저장. 질의 시 검색 결과만 주입 |
| **하이브리드 (E)** | 선호·현재 장애 상태는 B 또는 C-WM(에이전트 자기편집), 조직·소유권 사실은 D(외부 추출 + 시간 엣지), 대화 원문은 C-OM(압축 + recall). 한국어 미래형·마감 패턴(`~할 예정`, `~까지`, `~부로`)을 D의 정규화에 추가 |

### 평가 데이터셋
- 4주 분량의 합성 온콜 대화 40세션. 다음 사건을 의도적으로 삽입합니다.
  - 담당자 변경 15건
  - 마감 표현 20건
  - 사용자의 명시적 정정 10건("아까 말한 거 틀렸어, DB는 Aurora가 아니라 Postgres on EC2야")
- 질의 세트 120문항, 4개 유형:
  - 현재 사실("지금 결제 API 담당은?")
  - 과거 시점("3주 전 장애 때 담당은?")
  - 선호 준수(응답 포맷)
  - 정정 반영

### 측정 지표
- **사실 정확도:** 현재·과거 시점 질의 각각 정답률
- **Stale 응답률:** 이미 바뀐 사실을 옛 값으로 답한 비율
- **조기 무효화율:** 마감 표현이 있는 진행 중 사실을 "종료됨"으로 답한 비율
- **턴당 입력 토큰 / p95 첫 토큰 지연**
- **메모리 유지 비용:** 세션당 추가 LLM 호출 수(Observer, Reflector, 추출기)와 토큰
- **메모리 무결성 사고:** read-only 블록 수정 시도, 무관 파일 커밋, 동시 쓰기 충돌 횟수

### 반증 가능 가설
1. **H1 (토큰 중복):** B는 메모리 갱신이 잦은 세션에서 `<memory_update>` 누적 때문에 C보다 턴당 입력 토큰이 **20% 이상 많다.** → 갱신 빈도별(1, 5, 10회/세션)로 측정합니다. 차이가 10% 미만이면 기각합니다.
2. **H2 (stale 잔존):** C의 deep merge는 정정 10건 중 **3건 이상**에서 옛 값이 WM에 잔존한다. 반면 B(파일 전체 편집)와 D(구간 무효화)는 1건 이하다. → 실패하면 "deep merge의 삭제 표현 문제"는 실무상 무시 가능하다고 결론 내립니다.
3. **H3 (언어 의존):** 영어 정규식만 쓴 D는 한국어 마감 표현에서 조기 무효화율이 영어 대비 **2배 이상** 높다. 한국어 패턴을 추가한 E는 그 격차를 절반 이하로 줄인다.
4. **H4 (지연):** 사용자가 장애 대응 중 부수적으로 "기억해줘"라고 할 때, B(주 에이전트 직접 편집)의 p95 지연은 D(외부 추출)보다 **유의하게 높다.** → Letta PR #4634가 제기한 문제의 재현 여부를 확인합니다.
5. **H5 (하이브리드 효용):** E는 사실 정확도에서 최고 단일 후보보다 **≥5%p 높고**, 추가 LLM 비용은 D 단독 대비 **+30% 이내**다. 비용이 그 이상이면 하이브리드 채택을 재검토합니다.

---

## 6. 적용 조건 및 남은 한계

**오픈소스들이 아직 완전히 해결하지 못한 엣지 케이스**
- **동시 writer 정합성 (Letta):** 주 에이전트, reflection 서브에이전트, repair worker가 같은 메모리 체크아웃에 씁니다. PR #5306 리뷰에서도 동시 writer 경고 문구 제거가 질의되었습니다. repair는 사후 복구이지 사전 방지가 아닙니다.
- **커밋 전 상태의 영향 (Letta):** PR #4634 리뷰 지적처럼, 페르소나 파일을 편집했지만 아직 커밋하지 않은 상태가 현재 턴 행동에 영향을 줄 수 있습니다. "커밋된 revision만 진실"이라는 규칙과 실제 작업 트리 상태가 어긋날 수 있습니다.
- **모델별 정책 준수 편차 (Letta):** `letta/auto`가 위임 정책을 따르지 않은 사례처럼, 자기편집 메모리의 품질은 모델 교체 시 회귀할 수 있습니다.
- **삭제 의미론 부재 (Mastra WM):** deep merge는 "이 필드는 이제 없다"를 표현하기 어렵습니다. 명시적 null/tombstone 규약이 필요합니다.
- **손실 압축 (Mastra OM):** Reflector가 재압축할수록 세부 사실이 사라집니다. recall 도구는 에이전트가 *필요하다고 인지할 때만* 동작합니다.
- **영어 전용 규칙 (Graphiti):** `_FUTURE_ASSERTION_RE`, `_DEADLINE_RE`는 영어 표현만 다룹니다. 타임스탬프 파싱이 실패해도 debug 로그만 남고 값이 누락됩니다.
- **`reference_time` 신뢰 문제 (Graphiti):** 진술 시점이 틀리면(예: 과거 문서를 오늘 날짜로 수집) 미래형 정규화와 무효화가 모두 틀어집니다.

**프로덕션 도입 체크리스트**
1. **쓰기 주체 매트릭스를 먼저 그려라.** 메모리 항목마다 "누가 쓰는가"를 하나로 정하십시오. 같은 사실을 에이전트와 추출기가 모두 쓰면 충돌 해소 규칙이 두 개가 되어 정합성이 깨집니다.
2. **삭제·정정 경로를 명시적으로 테스트하라.** "틀렸어, 고쳐줘" 시나리오가 각 메모리 계층에서 실제로 옛 값을 무효화하는지 회귀 테스트로 고정하십시오(deep merge, 프롬프트 우선순위 선언, 구간 무효화 모두 해당).
3. **불변식은 프롬프트가 아니라 코드로 강제하라.** read-only 블록(`READ_ONLY_BLOCK_LABELS`), 사용자 고정값(`titlePinned`), typed 필드 보호(`_entity_edge_record`)처럼 세 프로젝트 모두 핵심 불변식을 코드로 막고 있습니다. 모델에게 "하지 마"라고만 쓰지 마십시오.
4. **임계값은 컨텍스트 윈도우 비율로 정의하라.** 모델 교체 시 망각 시점이 자동 조정되게 하고, 실제 비율은 지연·비용 실험으로 튜닝하십시오.
5. **도메인 언어로 시간 정규화 규칙을 확장하라.** 한국어 서비스라면 "~까지", "~부로", "~할 예정" 패턴과 `reference_time` 출처(수집 시각인지 원문 작성 시각인지)를 명시적으로 정의하십시오.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

**Q1. "에이전트가 자기 메모리를 직접 편집하게 하는 것과 별도 추출기에 맡기는 것, 어떤 기준으로 고르겠습니까?"**
- **사고 프레임:** 한쪽이 무조건 낫다고 답하지 말고 *제어력, 지연, 비용, 정합성* 네 축으로 분해하십시오.
- **답변 포인트:**
  - 자기편집은 **의도 정확도**가 높습니다. 사용자가 "기억해"라고 한 것을 바로 그 맥락에서 씁니다. 대신 주 턴 지연과 모델 준수 편차를 떠안습니다. Letta PR #4634가 바로 "부수적 기억 요청이 주 작업을 지연"시키는 문제에서 출발했습니다.
  - 외부 추출은 **지연을 숨기고** 일관된 규칙(Graphiti의 정규식 후처리 같은)을 적용하기 쉽습니다. 대신 별도 LLM 비용이 들고, 사용자 의도를 사후 추론해야 합니다. PR #5306 리뷰의 "transcript 추론만으로 정정을 반영할 수 있나" 질의가 이 약점을 보여줍니다.
  - 결론: **명시적 지시는 자기편집, 암묵적 사실은 외부 추출**로 나누고 항목별 쓰기 주체를 하나로 고정합니다.

**Q2. "Letta는 옛 메모리를 대화에서 지우지 않고 '새것이 이긴다'고만 선언합니다. 왜 이렇게 했고, 위험은 무엇입니까?"**
- **사고 프레임:** 캐시·토큰·정확도 트레이드오프로 설명하십시오.
- **답변 포인트:**
  - 지우려면 대화 기록을 재작성하거나 시스템 프롬프트를 재시작해야 합니다. 그러면 프롬프트 캐시가 깨지고 진행 중인 작업 맥락이 흔들립니다. append-only 주입은 앞부분을 보존합니다(캐시 측면은 구조 기반 추론임을 밝힐 것).
  - 위험은 두 가지입니다.
    - **토큰 중복 누적**
    - **모델이 우선순위 규칙을 장문 컨텍스트에서 실제로 지키는지에 대한 의존**
  - 완화책:
    - 일정 횟수 이상 갱신되면 compaction(Letta의 `compactForContextPressure` 경로)으로 옛 블록을 정리합니다.
    - revision 번호로 최신 블록을 식별하게 합니다.

**Q3. "Mastra의 deep merge Working Memory에서 사용자가 '나 이제 그 팀 아니야'라고 하면 어떻게 됩니까? 어떻게 고치겠습니까?"**
- **사고 프레임:** 병합 의미론의 한계를 정확히 짚고, 데이터 모델 차원의 해법을 제시하십시오.
- **답변 포인트:**
  - deep merge는 "추가·수정"에는 강하지만, 새 값을 주지 않은 필드를 그대로 두므로 **"삭제"에는 약합니다.** 모델이 해당 필드를 명시적으로 null로 보내지 않으면 옛 팀 정보가 잔존합니다.
  - 해법은 세 가지 수준이 있습니다.
    1. 스키마에 tombstone 규약(`null` = 삭제)을 두고 도구 설명에 명시
    2. 시간에 따라 바뀌는 사실은 WM에서 빼서 Graphiti식 `valid_at`/`invalid_at` 엣지로 이전
    3. 정정 시나리오를 회귀 테스트로 고정
  - 트레이드오프: 2번은 가장 정확하지만 추출 LLM 비용과 그래프 인프라가 추가됩니다.

**Q4. "Graphiti는 'by Friday'를 종료 시점으로 보지 않도록 정규식을 씁니다. LLM 프롬프트만 고치면 되지 않습니까?"**
- **사고 프레임:** 확률적 추출 + 결정적 후처리라는 계층화의 가치를 설명하십시오.
- **답변 포인트:**
  - 프롬프트 개선은 오류율을 낮추지만 **0으로 만들지 못하고**, 모델 교체 때마다 회귀할 수 있습니다. 코드 레벨 불변식(`normalize_future_temporal_bounds`)은 어떤 모델이 추출하든 동일하게 동작합니다.
  - docstring(L47-51)에 의도가 명시되어 있어, 이것이 **도메인 의미론**(계획의 `valid_at`은 진술 시점)을 고정하는 장치임을 알 수 있습니다.
  - 한계도 함께 말해야 합니다.
    - 영어 전용 정규식이라 다국어 환경에서는 규칙 세트를 확장해야 합니다.
    - 정규식은 오검출(예: "by"가 마감이 아닌 문맥)도 낼 수 있습니다.
  - 그래서 이상적 구조는 "LLM 추출 → 규칙 정규화 → 저신뢰 케이스만 LLM 재검증"의 3단계입니다. 비용은 재검증 비율로 통제합니다.
