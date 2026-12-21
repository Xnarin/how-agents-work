---
chapter: "02"
title: "Memory — 실전 설계 플레이북"
repos: [mem0, crewai, lightrag, deepagents]
---

# Chapter 02. Memory — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 경계(Scope)는 **결정적(deterministic)** 으로 강제합니다. 파괴적 쓰기(UPDATE/DELETE/병합)는 쓰기 경로에서 빼고 **읽기 시점 랭킹과 비동기 consolidation**으로 미룹니다. 망각은 하나의 메커니즘으로 처리하지 말고 **트리거별로 분리**합니다: 단기 eviction, 갱신 시 supersede 배제, 노화 시 decay, 규제 삭제 시 다중 저장소 물리 삭제.

**설계를 나누는 3축 (Three Axes)**
- **Scope(경계):** 결정적 필드·prefix로 정할지, LLM 추론으로 정할지 고릅니다.
- **Forgetting(망각 방식):** eviction / decay / consolidation·요약 / lazy disclosure 중에서 고릅니다.
- **Trigger(시점):** write-time / read-time / threshold / explicit action 중에서 고릅니다.
- **출처 신뢰도 원칙:** 사람이 작성한 기억은 LLM 판정 없이 우선순위로 결정합니다. 자동 추출 기억은 랭킹과 consolidation으로 처리합니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 멀티테넌트 공유 백엔드이고 누출이 곧 보안 사고 | **Hard Scope Filter:** `user_id/agent_id/run_id`를 인증 계층에서 주입합니다. 생성·갱신 **양쪽 경로**에서 metadata의 식별 키를 제거합니다. LLM scope 추론은 경계 **안쪽** 하위 분류에만 씁니다 | Mem0 `_strip_identity_keys`(이슈 #4490·#6277·#6655 반복 보고), CrewAI `root_scope` prefix | LLM이 테넌트 scope를 추론하게 두기. 자유형 metadata에 `user_id` 허용 |
| **If** 기억 손실이 치명적(의료·계약·감사) | **ADD-only + Read-time Ranking:** 파괴적 정리는 사람 승인이 붙은 오프라인 배치(dream)로만 합니다 | Mem0 V3 PR #4811(ADD-only, multi-signal retrieval), PR #5459 `/mem0-dream` | 쓰기마다 LLM이 ADD/UPDATE/DELETE 판정하고, 오판 DELETE 시 복구 근거가 없는 구조 |
| **If** "현재 값 하나"만 유효한 슬롯형 사실(리전·테스트 프레임워크·담당자) | **Slot Supersede:** `(subject, attribute)` 키로 결정적 upsert합니다. 구값에는 `superseded_by`/`valid_to`를 붙여 soft 배제하고 history에 기록합니다 | LightRAG 키 단위 병합 + Mem0 `history`(old/new/event) | Recency decay만 사용. 감쇠는 최대 0.3점만 깎으므로 유사도 높은 낡은 사실이 계속 상위에 남음 |
| **If** 재시도·재개로 중복 쓰기가 구조적으로 불가피 | **At-least-once + 2단 Dedup:** ① content hash/idempotency key로 정확 중복 제거(LLM 0회) ② 유사도 ≥0.85 근접 이웃 ≤5개만 비동기 LLM consolidation | CrewAI PR #8142 "normally merges the repeat", PR #4420 ConsolidationFlow | consolidation(확률적)에만 멱등성을 맡기기 |
| **If** 문서가 계속 누적되는 지식 그래프 | **Threshold Summary + Source Cap:** 조각 8개 또는 1200토큰을 넘으면 요약합니다. 출처는 200개로 제한하고, 신선도가 중요하면 KEEP 대신 FIFO를 씁니다 | LightRAG constants, PR #3836 삭제 순서 고정 | 무한 append. 요약 후 주장과 출처의 정합성을 검증하지 않기 |
| **If** 사람이 작성한 규칙·런북이고 도구가 수십 개 이상 | **Deterministic Layering + Lazy Disclosure:** base→user→project→team 순으로 last one wins 처리합니다. 도구는 스킬을 읽은 뒤에만 공개합니다 | Deep Agents skills.py, PR #6552 `metadata.include_tools` | 자동 추출 기억이 사람 규칙을 덮어쓰기. 모든 도구 스키마 상시 노출 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **Mem0 (추출·충돌 판정):**
  - 추출은 `{"facts": [...]}` 스키마로 고정합니다. 화자는 분리합니다(USER/AGENT 프롬프트, 어시스턴트 발화 혼입 시 "PENALIZED").
  - UPDATE는 "keep the same ID / do not generate any new ID" 규칙을 따릅니다. 기존 메모리는 정수 ID(`'0'`,`'1'`)로 매핑해 UUID 환각을 차단합니다.
  - **PR #4811**로 ADD-only로 전환했습니다(breaking: ADD-only events, `top_k→limit`).
  - 교훈: 이 전환 이후 `history`의 의미가 "변경 추적"에서 "추가 로그"로 바뀝니다.
  - [prompts.py (L176-L234)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/configs/prompts.py#L176-L234)
- **Mem0 (단기 버퍼·감사):**
  - scope당 `LIMIT 10`을 넘는 메시지는 **같은 트랜잭션에서** 즉시 DELETE합니다. derived table로 ORDER BY를 먼저 materialize시킵니다.
  - `history` 컬럼: `memory_id, old_memory, new_memory, event, is_deleted, actor_id, role`. `DELETE_ALL_BATCH_SIZE=1000`.
  - 기본 `db_path=':memory:'`라서 재시작하면 이력이 소실됩니다.
  - **PR #5494**: OSS에는 decay가 없고, 반복·대량 삭제를 notice로 감지만 합니다.
  - [storage.py (L257-L296)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/storage.py#L257-L296)
- **Mem0 (스코프 격리):**
  - `ENTITY_PARAMS={'user_id','agent_id','run_id'}`, `_IDENTITY_KEYS = ENTITY_PARAMS | {'actor_id'}`.
  - 식별자에 대한 처리: int→str 변환, strip, 내부 공백 거부.
  - "freeform metadata cannot place a memory into an unrequested scope". 단, 예외가 아닌 warning이라 호출자 실수가 조용히 묻힐 수 있습니다.
  - [main.py (L314-L355)](https://github.com/mem0ai/mem0/blob/01e71093f862b7a76d83384433f7be3a955da06e/mem0/memory/main.py#L314-L355)
- **CrewAI (Unified Memory, PR #4420):**
  - 가중치: `semantic_weight=0.5`, `recency_weight=0.3`, `importance_weight=0.2`, `recency_half_life_days=30`.
  - consolidation: `consolidation_threshold=0.85`, `consolidation_limit=5`.
  - 회상 분기: `confidence_threshold_high/low=0.8/0.5`, `exploration_budget=1`.
  - 저장: `max_workers=1` 백그라운드 저장. `read_only`는 접근시간 갱신까지 막습니다.
  - 교훈: 반의 문장("치즈 좋아함/끊음")은 0.85 미만으로 판정되어 병합 후보에서 빠질 수 있습니다.
  - [unified_memory.py (L76-L164)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L76-L164)
- **LightRAG (지식 그래프 망각):**
  - 요약 트리거: `DEFAULT_FORCE_LLM_SUMMARY_ON_MERGE=8`, `DEFAULT_SUMMARY_MAX_TOKENS=1200`.
  - 요약 크기: `SUMMARY_CONTEXT_SIZE=12000`, `LENGTH_RECOMMENDED=600`.
  - 출처 상한: `MAX_SOURCE_IDS_PER_ENTITY/RELATION=200`, `SOURCE_IDS_LIMIT_METHOD='KEEP'`(가장 오래된 출처 유지, 쓰기 증폭 최소).
  - 기타: `MAX_FILE_PATHS=75`. `GRAPH_FIELD_SEP='<SEP>'`는 적재 후 변경할 수 없습니다.
  - **PR #3836**: 삭제 순서를 `그래프 commit → 추적 행 삭제·commit → 벡터 flush`로 고정했습니다. 순서가 틀리면 좀비 출처가 부활하거나 다른 문서 엔티티가 오삭제됩니다.
  - [constants.py (L87-L107)](https://github.com/HKUDS/LightRAG/blob/554ba3ade3143d0971dd546fb0764a71a2d1be47/lightrag/constants.py#L87-L107)
- **Deep Agents (절차 기억):**
  - "later sources overriding earlier ones (last one wins)". 충돌 해결에 LLM 호출이 0회입니다.
  - 상수: `MAX_SKILL_FILE_SIZE=10MB`(DoS 방지), `MAX_SKILL_NAME_LENGTH=64`, `MAX_SKILL_DESCRIPTION_LENGTH=1024`(상시 노출 비용 상한).
  - **PR #6552**: 스킬을 읽은 뒤에만 도구를 공개합니다.
  - 남은 한계: 공개된 도구를 다시 숨기는 정책이 없습니다. 리졸버 결과가 바뀌면 프롬프트 캐시가 깨집니다.
  - [skills.py (L1-L98)](https://github.com/langchain-ai/deepagents/blob/bd22f401582ee016cf9fa9354db3092551fd0dae/libs/deepagents/deepagents/middleware/skills.py#L1-L98)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

Mem0의 스코프 격리·단기 eviction·history, CrewAI의 복합 점수, LightRAG식 키 병합(supersede)을 결합했습니다.

```python
import hashlib, math, time, uuid
from dataclasses import dataclass, field

ENTITY_PARAMS = {"user_id", "agent_id", "run_id"}
IDENTITY_KEYS = ENTITY_PARAMS | {"actor_id"}            # Mem0 _IDENTITY_KEYS
W_SEM, W_REC, W_IMP, HALF_LIFE = 0.5, 0.3, 0.2, 30      # CrewAI defaults (days)
SHORT_TERM_LIMIT = 10                                   # Mem0 messages cap

@dataclass
class Record:
    id: str; scope: dict; text: str; importance: float
    attribute: str | None = None                        # slot key, e.g. "test_framework"
    created_at: float = field(default_factory=time.time)
    superseded_by: str | None = None

def cos(a, b):
    n = math.sqrt(sum(x*x for x in a)) * math.sqrt(sum(y*y for y in b))
    return sum(x*y for x, y in zip(a, b)) / n if n else 0.0

class MemoryStore:
    def __init__(self, embed, history: list):
        # history must be PERSISTENT in prod (Mem0 default ':memory:' loses audit on restart)
        self.embed, self.history = embed, history
        self.records: list[Record] = []; self.hashes: set[str] = set(); self.buffers = {}

    def append_message(self, scope_key: tuple, msg: dict):
        buf = self.buffers.setdefault(scope_key, [])
        buf.append(msg); del buf[:-SHORT_TERM_LIMIT]    # write-time eviction: bound w/o GC job

    def _scope(self, auth_scope: dict) -> dict:
        # Scope comes ONLY from auth layer; normalize like Mem0 (_validate_and_trim_entity_id)
        out = {}
        for k, v in auth_scope.items():
            if k in ENTITY_PARAMS:
                s = str(v).strip()
                if not s or " " in s: raise ValueError(f"invalid {k}")
                out[k] = s
        if not out: raise ValueError("at least one scope id required")  # no global writes
        return out

    def remember(self, auth_scope, text, importance=0.5, attribute=None, metadata=None):
        scope = self._scope(auth_scope)
        meta = {k: v for k, v in (metadata or {}).items() if k not in IDENTITY_KEYS}  # block scope escape
        norm = " ".join(text.lower().split())
        h = hashlib.sha256(f"{sorted(scope.items())}|{attribute}|{norm}".encode()).hexdigest()
        if h in self.hashes: return None                # stage-1 exact dedup (LLM 0 calls, at-least-once safe)
        self.hashes.add(h)
        rec = Record(str(uuid.uuid4()), scope, text, importance, attribute)
        if attribute:                                   # deterministic slot supersede (reversible, no LLM)
            for old in self._in_scope(scope):
                if old.attribute == attribute and old.superseded_by is None:
                    old.superseded_by = rec.id
                    self.history.append((old.id, old.text, text, "SUPERSEDE", time.time()))
        self.records.append(rec)
        self.history.append((rec.id, None, text, "ADD", time.time()))
        # stage-2 semantic consolidation (sim>=0.85, <=5 neighbors) -> async queue, log old/new
        return rec.id

    def _in_scope(self, scope):                         # hard filter: ALL scope keys must match
        return [r for r in self.records if all(r.scope.get(k) == v for k, v in scope.items())]

    def recall(self, auth_scope, query, k=8, now=None):
        now, q = now or time.time(), self.embed(query)
        scored = []
        for r in self._in_scope(self._scope(auth_scope)):
            if r.superseded_by: continue                # hard exclude: decay alone removes <=0.3
            age_days = max(0.0, (now - r.created_at) / 86400)
            s = W_SEM*cos(q, self.embed(r.text)) + W_REC*0.5**(age_days/HALF_LIFE) + W_IMP*r.importance
            scored.append((s, r))
        return [r for _, r in sorted(scored, key=lambda t: t[0], reverse=True)[:k]]
```

> 참고: 복합 점수 식의 형태는 AI 추론으로 재구성한 개념식입니다. 가중치와 반감기 값은 CrewAI 코드 필드에서 확인한 값입니다. `embed`는 레코드별로 캐시해야 합니다.

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **[Scope] 식별 키는 인증 계층에서만 주입되는가?**
  - metadata와 top-level kwargs 양쪽 경로에서 식별 키를 제거하고, 생성·갱신 **두 경로** 모두 테스트합니다.
  - 스코프 필드에 payload 인덱스가 있는지 확인합니다. 로컬 Qdrant는 이 인덱스를 생성하지 않습니다.
  - 팀별 canary 문자열로 cross-scope leakage를 점검하고, 목표는 0건입니다.
- [ ] **[Audit] 모든 비가역 연산에 old/new history가 영속 저장되는가?**
  - 대상 연산: LLM UPDATE/DELETE, consolidation 병합, 요약.
  - `':memory:'` 기본값을 반드시 덮어씁니다.
  - 스키마를 바꿀 때는 트랜잭션 안에서 교집합 컬럼만 복사해 마이그레이션합니다.
- [ ] **[Conflict] 모순 후보 선정이 유사도 하나에만 의존하지 않는가?**
  - 같은 attribute·엔티티 키를 가진 레코드는 유사도와 무관하게 후보에 포함합니다.
  - 반의 쌍·조건부 쌍 골든셋으로 후보 재현율과 false merge율을 **동시에** 측정합니다.
  - 화자 분리로 speaker leakage를 차단합니다.
- [ ] **[Forgetting] 계층별 "상한 + 트리거 + 가역성"이 표로 문서화되어 있는가?**
  - 단기: N개, 쓰기 시점.
  - 작업(`run_id`): TTL 이후 요약해 장기로 승격합니다. Mem0에는 run 만료 로직이 없으므로 직접 구현합니다.
  - 장기: decay와 supersede.
  - 지식 그래프: 8조각/1200토큰/출처 200개.
  - "상한 없음" 항목이 하나라도 있으면 비용 폭증 후보입니다.
- [ ] **[Delete] 규제 삭제 요청이 다중 저장소 전체에 고정 순서로 멱등하게 전파되는가?**
  - 대상: 벡터·history·요약 노드·출처 추적 전체.
  - 감쇠만으로는 GDPR 같은 규제 삭제 요건을 충족하지 못합니다.
  - PR #3836 순서를 따르고, 삭제 후 재삽입 시 좀비 기억이 부활하지 않는지 회귀 테스트합니다.
- [ ] **[Determinism] 판정 LLM 모델·프롬프트 버전을 고정했는가?**
  - 날짜는 모듈 로드 시점이 아니라 요청마다 주입합니다.
  - 사용자의 반복·대량 삭제 패턴을 "충족되지 않은 망각 요구" 신호로 모니터링합니다(PR #5494).
