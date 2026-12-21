---
chapter: "19"
title: "Next-Gen Agent Memory — 실전 설계 플레이북"
repos: [letta-ai/letta-code, mastra-ai/mastra, getzep/graphiti]
---

# Chapter 19. Next-Gen Agent Memory — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 메모리 항목마다 **쓰기 주체(single writer)**를 하나로 고정하십시오. 바뀌는 사실은 **덮어쓰지 말고 구간을 닫으십시오(soft invalidation)**. 불변식은 프롬프트가 아니라 **코드로 강제(code-level invariant)**하십시오.

> ⚠️ 범위: 원천 분석에 Mem0 레포 데이터가 없습니다. 그래서 외부 추출(external extraction) 계열은 **Graphiti**로 대표합니다. Mem0 고유 로직(ADD/UPDATE/DELETE 판정)은 이 플레이북에서 다루지 않습니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **IF** 사용자가 메모리를 직접 열어보고 고쳐야 함, 단위가 "문서"(페르소나·선호·컨벤션), 수백 줄 이하, 대부분 "현재 값"만 중요 | **Self-editing MemFS (Git)**: 에이전트가 편집 → 명시 경로로 stage/commit → prompt recompile → `<memory_update>` 주입("newer wins") | **Letta Code**: `promptRecompile=true`, `localMemfs=true`. PR #5306에서 "에이전트 직접 편집 + 하네스는 repair 전용"으로 정리 | `git add -A`로 무관한 변경이 메모리 커밋에 섞임. read-only 블록 편집 허용 |
| **IF** 상태를 스키마로 정의할 수 있음(`{user:{tz}, task:{goal,blockers}}`), 세션이 수십만 토큰 | **Working Memory(도구 + deep merge) + Observational Memory(Observer/Reflector 비율 임계값)** | **Mastra**: Observer 15%, Reflector 20%(PR #33141). 메모리를 processor로 통일(PR #9254) | deep merge만 쓰고 삭제 규약이 없음 → 정정 후에도 옛 값이 잔존(stale) |
| **IF** 사실이 시간에 따라 바뀜(담당자·직책·계약) + "그때 무엇이 참이었나"를 질의 + 감사 요구 | **Bi-temporal edge**(`valid_at/invalid_at` + `created_at/expired_at`) + LLM 모순 판정 → `EndEdge` 소프트 무효화 | **Graphiti**: `apply_temporal_invalidation`, `EndEdge(only_if_open)`. PR #1224에서 중복 후보도 모순 판정 대상에 포함 | update-in-place 덮어쓰기 → 과거 시점 질의와 감사 추적이 불가능해짐 |
| **IF** 부수적인 "기억해줘"가 주 작업 지연을 유발 | 주 요청이면 직접 편집, 부수 요청이면 백그라운드 처리. 단, **쓰기 주체 중복 금지** | **Letta** PR #4634(위임) → #5306(위임 경로 숨김). 모델별 정책 준수 편차(`letta/auto`) 때문에 왕복 | 주 에이전트·reflection·repair worker가 락 없이 같은 체크아웃에 동시에 씀 |
| **IF** 동시 수집 워커가 같은 사실을 갱신하거나 삭제 | **분석/커밋 분리 + 스냅샷 기록 + MATCH 기반 갱신**(삭제된 엣지 부활 금지) | **Graphiti**: `ResolutionTrace`, `watch_stored_edges`, `get_entity_edge_update_bulk_query`(MERGE→MATCH) | MERGE/upsert로 갱신 → 다른 writer가 지운 엣지가 되살아남 |
| **IF** 한국어 등 비영어 + 마감·미래형 표현이 잦음 | LLM 추출 뒤 **언어별 결정적 정규화 규칙**(`~까지`, `~할 예정`, `~부로 종료`) | **Graphiti** 정규식은 영어 전용(`_DEADLINE_RE` 등) | "금요일까지 할게요"의 금요일을 `invalid_at`으로 기록 → 조기 무효화 |

**하이브리드 기본형 (대부분의 프로덕션):**
- 명시적 사용자 지시는 에이전트 self-edit(A / B-WM)로 처리합니다.
- 암묵적으로 드러난 사실은 외부 추출기가 bi-temporal edge(C)로 기록합니다.
- 대화 원문은 압축 + recall(B-OM)로 다룹니다.
- 매 턴 프롬프트에는 `invalid_at IS NULL AND expired_at IS NULL`인 **열린 엣지 스냅샷만** "newer wins" 규칙과 함께 주입합니다.

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **Letta Code — `formatMidConversationMemoryUpdate` / `LocalBackend.capabilities`**
  - 주입 블록 문구: *"…where it conflicts with earlier memory context, this newer memory context wins."*
  - 교훈: 옛 컨텍스트를 지우지 않고 우선순위만 선언하므로 앞부분 프롬프트가 보존됩니다(캐시 보존은 구조 기반 추론). 대가는 토큰 중복 누적과 장문에서의 모델 준수 의존입니다.
  - [코드 링크](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/backend/local/local-backend.ts#L126-L144)
- **Letta Code — `READ_ONLY_BLOCK_LABELS = ['memory_filesystem']`, PR #4634 → #5306**
  - 하네스가 생성한 인덱스 블록은 상수로 편집 금지 처리합니다.
  - PR #5306 리뷰의 열린 질문 두 가지: 동시 writer 경고 문구 제거, transcript 추론만으로 사용자 정정 반영이 가능한가.
  - [코드 링크](https://github.com/letta-ai/letta-code/blob/18e61fb3017af71b6ba4157391ca0be3d8ae03f0/src/agent/memory-constants.ts#L1-L1)
- **Mastra — Observer 15% / Reflector 20%** (200k 윈도우 기준 30,000 / 40,000 토큰, PR #33141)
  - 임계값을 **윈도우 비율**로 두면 모델 교체 시 압축 시점이 자동 조정됩니다.
  - `deepMergeWorkingMemory`는 부분 갱신에 강하지만 삭제 표현이 약합니다.
  - `resolveThreadTitleUpdate`: `candidate.length < 3`이거나 `titlePinned`이면 갱신하지 않습니다. 사용자의 명시적 결정이 자동 메모리보다 우선합니다.
  - [코드 링크](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/memory/src/index.ts#L112-L128)
- **Graphiti — `normalize_future_temporal_bounds`**
  - `_FUTURE_ASSERTION_RE`(will, going to, plans to, scheduled to, 'll)가 매치되면 `valid_at ≤ reference_time`으로 클램프합니다.
  - 미래 `invalid_at`이면서 `_DEADLINE_RE`(by, before, due by…)는 매치되고 `_ONGOING_STATE_END_RE`(until, through, expires, no longer…)는 매치되지 않으면 `invalid_at=None`으로 지웁니다.
  - 교훈: **마감일 ≠ 종료일**. 타임스탬프 파싱 실패는 debug 로그만 남고 값이 조용히 누락됩니다.
  - [코드 링크](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/utils/maintenance/temporal_edge_utils.py#L39-L71)
- **Graphiti — `EndEdge(invalid_at, expired_at, only_if_open=False)` / `AddEpisodesToEdge`, PR #1224**
  - 중복이면 출처 에피소드만 누적하고, 모순이면 엣지를 삭제하지 않고 구간을 닫습니다.
  - PR #1224: 중복 후보와 무효화 후보에 **연속 인덱싱**을 적용하고 `contradicted_facts` 필드로 통합했습니다("allow duplicate candidates to also be contradicted").
  - 관측 카운터: `REPORT_KEYS`의 `edge.ended`, `edge.deduplicated`.
  - [코드 링크](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/ingestion/change_set.py#L30-L74)
- **Graphiti — `get_entity_edge_update_bulk_query`**
  - 일반 저장 쿼리의 MERGE를 MATCH로 바꿨습니다. 동시 수집 중 다른 writer가 삭제한 엣지는 되살아나지 않고, 갱신 연산이 drop됩니다("삭제가 이긴다").
  - [코드 링크](https://github.com/getzep/graphiti/blob/2019b9229f3a7a32ffe1d760da53235dc66ad4f4/graphiti_core/models/edges/edge_db_queries.py#L138-L148)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

Graphiti식 bi-temporal 소프트 무효화, 한국어 규칙 확장, Letta식 "newer wins" 스냅샷 주입을 결합한 패턴입니다.

```python
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone

# 결정적 후처리 규칙 (Graphiti 정규식 아이디어 + 한국어 확장; 한국어 패턴은 직접 정의한 예시)
FUTURE_RE   = re.compile(r"\b(will|going to|plans to|scheduled to)\b|'ll|할 예정|하겠|ㄹ게요|할게요")
DEADLINE_RE = re.compile(r"\b(by|before|no later than|deadline|due by|due on)\b|까지|기한|마감")
STATE_END_RE = re.compile(r"\b(until|through|expires|ends|no longer)\b|부로 종료|만료|더 이상")

@dataclass
class Edge:
    id: str; src: str; rel: str; dst: str; fact: str
    reference_time: datetime                # 진술 시점: 누락 시 수집 거부 (backfill 오염 방지)
    valid_at: datetime | None = None        # 사건 시간축
    invalid_at: datetime | None = None
    created_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))  # 기록 시간축
    expired_at: datetime | None = None
    episodes: list[str] = field(default_factory=list)

def normalize_temporal(e: Edge) -> Edge:
    # 미래형 진술: '계획이 있다'는 사실은 지금부터 유효 → valid_at을 reference_time 이하로 클램프
    if FUTURE_RE.search(e.fact) and e.valid_at and e.valid_at > e.reference_time:
        e.valid_at = e.reference_time
    # 마감 표현만 있고 상태 종료 표현이 없으면 invalid_at 제거 (조기 무효화 방지)
    if (e.invalid_at and e.invalid_at > e.reference_time
            and DEADLINE_RE.search(e.fact) and not STATE_END_RE.search(e.fact)):
        e.invalid_at = None
    return e

class TemporalStore:
    def __init__(self): self.edges: dict[str, Edge] = {}; self.metrics = {"ended": 0, "dedup": 0, "dropped": 0}

    def end_edge(self, edge_id: str, invalid_at: datetime, only_if_open: bool = True) -> None:
        e = self.edges.get(edge_id)
        if e is None:                        # MATCH 의미론: 다른 writer가 삭제 → 부활시키지 않고 drop
            self.metrics["dropped"] += 1; return
        if only_if_open and e.expired_at:    # 멱등성: 처음 기록된 종료 시점 보존
            return
        e.invalid_at = invalid_at; e.expired_at = datetime.now(timezone.utc)  # 삭제 대신 구간 닫기
        self.metrics["ended"] += 1

    def ingest(self, new: Edge, judge) -> None:
        new = normalize_temporal(new)
        cands = [e for e in self.edges.values()                       # 같은 노드 쌍 + 열린 엣지만 후보
                 if (e.src, e.dst) == (new.src, new.dst) and e.expired_at is None]
        exact = next((e for e in cands if e.fact == new.fact), None)  # 정확 일치는 LLM 호출 생략
        if exact:
            exact.episodes += new.episodes; self.metrics["dedup"] += 1; return
        # judge = LLM resolve_edge: 중복·모순을 하나의 연속 인덱스로 판정 (PR #1224 아이디어)
        dup_idx, contradicted_idx = judge(new, cands)
        for i in contradicted_idx:
            self.end_edge(cands[i].id, new.valid_at or new.reference_time)
        if dup_idx is not None and dup_idx not in contradicted_idx:
            cands[dup_idx].episodes += new.episodes; self.metrics["dedup"] += 1; return
        self.edges[new.id] = new

    def as_of(self, t: datetime) -> list[Edge]:     # 과거 시점 질의: valid_at ≤ t < invalid_at
        return [e for e in self.edges.values()
                if (e.valid_at or e.reference_time) <= t and (e.invalid_at is None or t < e.invalid_at)]

    def render_snapshot(self, revision: int) -> str:  # 매 턴 주입: 열린 엣지만 (Letta식 newer-wins)
        live = [e.fact for e in self.edges.values() if e.invalid_at is None and e.expired_at is None]
        return (f"<memory_update revision={revision}>\nTreat this as authoritative; where it conflicts "
                f"with earlier memory context, this newer context wins.\n- " + "\n- ".join(live) + "\n</memory_update>")
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **Single-writer 매트릭스:** 메모리 항목마다 쓰기 주체를 하나로 고정했다(에이전트 self-edit, 외부 추출기, 압축기 중 하나). 동시 writer가 불가피하면 분석/커밋 분리와 MATCH 기반 갱신 또는 파일 락을 적용했다. Letta PR #5306 리뷰의 열린 질문을 방어하는 항목입니다.
- [ ] **정정·삭제 회귀 테스트:** "아까 말한 거 틀렸어" 시나리오가 각 계층에서 옛 값을 실제로 무효화하는지 확인한다. 대상은 deep merge의 tombstone(`null`=삭제), "newer wins" 블록, `EndEdge`입니다. 실패 모드는 stale 응답입니다.
- [ ] **불변식을 코드로 강제:** read-only 블록(`READ_ONLY_BLOCK_LABELS`), 사용자 고정값(`titlePinned`), typed 시간 필드 보호(`_entity_edge_record`가 stale `attributes`로 덮어쓰기 방지)를 프롬프트가 아닌 코드로 막았다.
- [ ] **`reference_time` 계약 + 언어별 시간 규칙:** 실시간·backfill·재처리별로 `reference_time` 출처를 명시하고, 누락 시 수집을 거부한다. 한국어 미래형·마감·상태 종료 패턴과 "~까지" 구분 테스트 케이스를 확보했다. 실패 모드는 조기 무효화와 무효화 순서 역전입니다.
- [ ] **무효화 관측성과 복구:** `edge.ended`, `edge.deduplicated`, drop 건수, 타임스탬프 파싱 실패를 대시보드에 올렸다(debug 로그로 묻히지 않게). 종료 비율이 급증하면 알람을 건다. 오판 복구 도구를 갖췄다(`invalid_at/expired_at` 해제, `git revert`).
- [ ] **임계값은 윈도우 비율:** 압축 트리거를 절대 토큰이 아닌 컨텍스트 비율로 정의했다(기본 15% / 20%). recall 도구로 손실 압축된 원문을 재조회할 수 있다. `<memory_update>` 누적이 커지면 compaction으로 옛 블록을 정리한다.
