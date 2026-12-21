---
chapter: "07"
title: "State Management — 실전 설계 플레이북"
repos: [langgraph, adk-python, autogen, cline, openhands]
---

# Chapter 07. State Management — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** **불변 원본(append-only event log)** 을 진실 소스로 두고, 스냅샷과 압축본은 언제든 버릴 수 있는 **투영(projection)** 으로 취급합니다. 재개(resume)는 "같은 미래를 이어가기", 포크(fork)는 "다른 미래를 만들기"로 엄격히 구분하고, 브랜치 경계에서는 반드시 **seal(전체 스냅샷)** 합니다. 체크포인트는 내부 상태만 지키므로, 외부 부작용은 **idempotency key** 로 따로 막아야 합니다.

**3가지 설계 축:**
- **Addressing:** 어떤 키로 과거 시점을 가리키는가. 예: `thread_id` + `checkpoint_id`, `seq`
- **Reconstruction:** 스냅샷에 이벤트 재생(replay)을 더해 그 시점의 상태를 다시 만드는가
- **Branch isolation:** 새 브랜치가 옛 브랜치의 잔여 writes를 어떻게 끊어내는가

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 명시적 그래프(분기·병렬·승인 게이트)이고 크래시 복구 정밀도와 A/B 포크가 모두 필요할 때 | **Superstep Checkpoint + Fork**: `thread_id`/`checkpoint_id` 주소 지정, `source: 'fork'` 계보 기록 | LangGraph `Checkpoint{channel_values, channel_versions, versions_seen}`. `versions_seen` 덕분에 다음 실행 노드를 결정적으로 재계산함 | `checkpoint_id` 없이 "과거에서 재개"를 시도함. 최신 체크포인트가 기준이 되어 상태를 덮어씀 |
| **If** HITL 승인처럼 수 시간 대기가 주된 중단 원인일 때 | **Terminate → Persist → Re-enter**: 실행을 종료하고 라우팅 커서만 보존함 | AutoGen `save_state`/`load_state`, `HandoffTermination` → 새 `HandoffMessage`로 재개. 커서 예: `next_speaker_index`, `current_speaker` | 승인을 기다리는 동안 프로세스와 커넥션을 블로킹으로 붙잡아 둠 |
| **If** 사람 응답(FunctionResponse)을 원래 FunctionCall을 낸 에이전트로 정확히 돌려보내야 할 때 | **Route on a copy**: `model_copy` 세션에 응답을 임시로 붙여 판단하고, 영속화는 확정 후에 함 | ADK `_session_for_routing`. 이유: `_find_agent_to_run`이 append보다 먼저 실행됨 | 원본 세션을 먼저 변경함. 라우팅이 실패하면 로그가 반쯤 쓰인 채 오염됨 |
| **If** 컨텍스트 압축(compaction)이 상시 일어나는데 롤백도 필요할 때 | **Canonical + Sidecar**: `messages.json` append-only, 압축본은 prefix-hash로 검증하는 sidecar | Cline PR #10651. stale sidecar면 전체 히스토리로 폴백 | 압축 결과로 원본 히스토리를 교체함. 체크포인트 좌표계가 파괴됨 |
| **If** 델타/증분 저장으로 공간을 아끼는데 포크가 잦을 때 | **Seal at fork + walk 상한**: 포크 첫 체크포인트에서 해당 채널을 전체 스냅샷 | LangGraph PR #8548, `DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT`(기본 5000) | ancestor walk가 버려진 브랜치의 pending writes까지 재조합함 |
| **If** 롤백 후 감사와 사후 비교가 필요하고, 클라이언트에 타임라인 UI를 보여줘야 할 때 | **Logical rewind (active view) + monotonic `seq` cursor** | ADK `get_active_events`, OpenHands `SeqCursor`. durable 프레임만 커서를 전진시킴 | 이벤트를 물리 삭제함. "되감기 전 무엇이 잘못됐나"를 비교할 수 없게 됨 |

**하이브리드 기본값:** 아래처럼 책임을 나눕니다.

| 계층 | 출처 | 책임 |
|---|---|---|
| append-only event log | ADK / Cline | 정확성 |
| N-step snapshot + fork seal | LangGraph | 복원 속도 |
| routing cursor field | AutoGen | 재개 후 발화 순서 보존 |
| hash-bound sidecar | Cline | 토큰 비용 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **LangGraph — Durability:**
  - 세 모드 `'sync' | 'async' | 'exit'` 는 "복구 지점 밀도 ↔ 쓰기 지연"을 고르는 다이얼입니다.
  - `exit` 은 그 실행의 **Time Travel 해상도를 0으로** 만듭니다.
  - 부작용 직전에는 `sync`, 읽기 전용 수집 구간에는 `async` 를 씁니다.
  - [types.py L100-L106](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/types.py#L100-L106)
- **LangGraph — 내구성 불변식과 PR #8548:**
  - 불변식: *"a checkpoint never becomes durable before the writes that produced it."*
  - PR #8548: 새 브랜치 첫 체크포인트가 base의 pending-write 델타 채널을 스냅샷해 walk를 브랜치 안에서 멈춥니다.
  - plain resume에는 seal이 필요 없지만, `checkpoint_id` 지정 resume은 태스크를 재실행하므로 seal이 필요합니다.
  - [_loop.py L175-L282](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L175-L282)
  - 데이터 구조: [checkpoint/base L101-L155](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/base/__init__.py#L101-L155)
- **ADK — 세션 서비스와 PR #1644:**
  - `session_service_uri` 는 `memory:// | sqlite:// | postgresql:// | mysql:// | agentengine://` 중 하나이며, `None` 이면 에이전트별 로컬 SQLite입니다.
  - 기타 파라미터: `plugin_close_timeout=5.0`, `auto_create_session=False`.
  - PR #1644: DB 세션 서비스의 이벤트 누출(issue 1641)을 수정했습니다.
  - 교훈: 이벤트 소싱에서는 **저장소 격리가 곧 재개 정확성**입니다. 모든 백엔드에 공통 conformance 테스트를 돌려야 합니다.
  - [runners.py L145-L166](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/runners.py#L145-L166)
- **AutoGen — BaseState:**
  - 모든 상태에 `type` / `version` 필드가 있습니다(`BaseState.version='1.0.0'`).
  - 매니저별 최소 커서: `next_speaker_index`, `previous_speaker`, `current_speaker`. MagenticOne은 `task/facts/plan/n_rounds/n_stalls` 까지 보존합니다.
  - 메시지는 `dump()` dict로 저장하고 `MessageFactory` 로 복원합니다. `custom_message_types` 를 등록하지 않으면 **재개 시점에야** 실패합니다.
  - 마이그레이션 로직은 확인되지 않았습니다.
  - PR #4005(.NET): `AgentState` 를 독립 런타임 서비스로 분리하는 방향입니다.
  - [_states.py L6-L80](https://github.com/microsoft/autogen/blob/8390985108cb1e3881f5f7297765758d8ad2540c/python/packages/autogen-agentchat/src/autogen_agentchat/state/_states.py#L6-L80)
- **Cline — 원본/투영 분리와 PR #10651:**
  - PR #10651: *"Resume/start paths preserve canonical history and use only the latest valid sidecar projection."*
  - hub sidecar 소유권 경쟁 조건은 별도 커밋으로 처리했습니다.
  - 상수: `IDLE_CONNECTION_TTL_MS = 5 * 60_000`, `CLOUD_SANDBOX_IDLE_HOURS = 24`. 대화는 복원돼도 **실행 환경은 만료**됩니다.
  - [SdkController.ts L9-L24](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/SdkController.ts#L9-L24)
  - ⚠️ 위 링크는 임포트 구문이며, 복원 함수의 본문은 수집 범위 밖입니다.

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
# Hybrid: append-only log (ADK/Cline) + snapshot & fork seal (LangGraph)
#         + routing cursor (AutoGen) + idempotent side effects
import hashlib, json, copy
from dataclasses import dataclass, field

SCHEMA_VERSION = "1.0.0"          # AutoGen BaseState.version 아이디어
SNAPSHOT_EVERY = 10               # replay 길이 상한 (cf. DELTA_MAX_SUPERSTEPS_SINCE_SNAPSHOT)

@dataclass
class Event:
    seq: int; branch: str; kind: str; data: dict   # kind: msg|tool_done|rewind|snapshot

@dataclass
class Store:
    log: list[Event] = field(default_factory=list)  # 원본: append-only, 절대 수정 금지

    def append(self, branch, kind, data, expected_seq):
        # 낙관적 동시성(cf. ADK StaleSessionError): 웹훅 중복·동시 재개 방어
        if len(self.log) != expected_seq:
            raise RuntimeError("StaleSession: reload and retry")
        self.log.append(Event(len(self.log), branch, kind, copy.deepcopy(data)))
        return len(self.log)

    def active(self, branch, upto=None):
        # 논리적 rewind(ADK get_active_events): 물리 삭제 없이 읽기 시점에 필터
        evs = [e for e in self.log if e.branch == branch and (upto is None or e.seq <= upto)]
        cut = max((e.data["to"] for e in evs if e.kind == "rewind"), default=None)
        return [e for e in evs if e.kind != "rewind" and (cut is None or e.seq <= cut)]

def restore(store, branch, upto=None):
    evs = store.active(branch, upto)
    snaps = [e for e in evs if e.kind == "snapshot"]
    # 스냅샷이 없거나 version 불일치 → 원본 로그 처음부터 재구성(정확성 유지, 성능만 저하)
    base = snaps[-1] if snaps and snaps[-1].data["v"] == SCHEMA_VERSION else None
    state = copy.deepcopy(base.data["state"]) if base else {"msgs": [], "cursor": None, "done": {}}
    for e in evs:
        if base and e.seq <= base.seq: continue
        if e.kind == "msg": state["msgs"].append(e.data["m"]); state["cursor"] = e.data.get("agent")
        if e.kind == "tool_done": state["done"][e.data["key"]] = e.data["result"]
    return state

def fork(store, src, upto, new_branch):
    # FORK SEAL(PR #8548 교훈): 새 브랜치 첫 이벤트는 반드시 전체 스냅샷.
    # replay가 src 브랜치의 이후/버려진 writes를 절대 따라가지 않게 경계를 만든다.
    state = restore(store, src, upto)          # upto 필수: 최신으로 덮어쓰는 사고 방지
    store.append(new_branch, "snapshot", {"v": SCHEMA_VERSION, "state": state,
                 "parent": [src, upto], "source": "fork"}, len(store.log))
    return new_branch

def run_side_effect(store, branch, key, fn, replay=False):
    st = restore(store, branch)
    if key in st["done"]: return st["done"][key]      # 완료 이벤트 선조회 → 중복 실행 0
    if replay: raise RuntimeError("replay mode: irreversible call blocked")
    result = fn()                                     # fn 자체도 key로 멱등해야 함(kill 직후 대비)
    store.append(branch, "tool_done", {"key": key, "result": result}, len(store.log))
    return result

def sidecar_valid(store, branch, sidecar):
    # Cline식 prefix-hash: 압축본은 원본 범위에 묶인 투영. 불일치 시 폴백 + 메트릭 기록
    prefix = [e.data for e in store.active(branch, sidecar["upto"])]
    h = hashlib.sha256(json.dumps(prefix, sort_keys=True).encode()).hexdigest()
    return h == sidecar["hash"]
```

**연결 규칙:**
- **스냅샷 주기:** `len(active) % SNAPSHOT_EVERY == 0` 이면 `snapshot` 이벤트를 append합니다.
- **승인 응답 라우팅:** `pending_tool_call_id` 와 `state["cursor"]` 로 매칭합니다. 매칭에 실패하면 재개하지 말고 사람에게 다시 확인합니다.

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **재개 키 고정:** `thread_id`/`session_id` 를 도메인 키(예: `incident_id`)에 결정론적으로 매핑했습니다. 서브그래프와 중첩 팀(`CONFIG_KEY_CHECKPOINT_NS`, `inner_team_state`)이 서로 격리됩니다.
- [ ] **Resume ≠ Fork API 분리:** "최신에서 재개"와 "과거에서 포크"를 다른 엔드포인트로 나눴고, 포크는 `checkpoint_id` 를 필수 인자로 받습니다. 회귀 테스트에 "포크의 포크"와 "pending writes가 있는 base에서의 포크"의 상태 해시 비교가 포함됩니다(#8548).
- [ ] **부작용 가역성 등급:** 도구마다 `read-only / idempotent / irreversible` 등급을 매기고 `idempotency_key` 와 완료 이벤트 선조회를 붙였습니다. replay 모드에서는 로그의 결과를 재사용하고, 포크 후 `irreversible` 도구는 HITL 승인을 강제합니다.
- [ ] **위험도별 저장 시점:** 부작용 직전에는 `Durability='sync'` 또는 명시적 `save_state` 를 씁니다. 디버깅 대상 워크플로에서는 `exit` 을 금지합니다. 호출자가 저장 시점을 정하는 구조(AutoGen)라면 턴 종료 훅에서 저장을 강제합니다.
- [ ] **백엔드 conformance 테스트:** `memory://`, `sqlite://`, `postgresql://` 모두에 같은 테스트를 돌립니다.
  - 다른 세션의 이벤트를 반환하지 않음
  - 동시 쓰기 시 하나는 실패함
  - 재시작 후 동일한 활성 뷰를 계산함
  - 근거: ADK #1644
- [ ] **원본/투영 분리 검증:** 압축이 원본을 교체하지 않습니다. sidecar 해시가 불일치하면 폴백하고, 폴백률을 메트릭으로 수집해 급증 시 알림을 보냅니다(#10651).
- [ ] **스키마와 환경 만료:** 상태에 `version` 을 넣고, 구버전 스냅샷으로 장애 주입 테스트를 합니다. 체크포인트 TTL과 샌드박스 만료(예: 24h)를 사용자에게 노출합니다. 재개 직후에는 핵심 전제(메트릭, 배포 버전)를 재검증합니다. 장기 메모리에는 원본 `seq` 를 태깅해 rewind 시 무효화할 수 있게 합니다.
- [ ] **장애 주입 항목:** 아래 4가지 시나리오에서 중복 부작용이 0건이어야 합니다.
  - N번째 도구 호출에서 `SIGKILL`
  - 스냅샷 커밋 직전 Pod 종료
  - 도구 성공 직후, 결과 기록 직전 kill
  - 승인 대기 중 워커 2회 재배포
