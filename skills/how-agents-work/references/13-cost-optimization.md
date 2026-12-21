---
chapter: "13"
title: "Cost Optimization — 실전 설계 플레이북"
repos: [swe-agent, aider, opencode, lightrag, gpt-researcher, graphrag, langfuse]
---

# Chapter 13. Cost Optimization — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 비용 최적화는 **계측(Ledger) → 호출 제거(Cache) → 라우팅(Routing) → 차단(Budget Cap)** 순서로 층을 쌓습니다. 캐시는 **바이트 단위로 동일한 프리픽스(byte-identical prefix)** 에서만 적중합니다. 따라서 "변하는 것은 뒤로, 고정된 것은 앞으로" 배치하는 것이 모든 최적화의 전제입니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 자동 루프가 빠르게 돌고 히스토리가 단조 증가함 | **Rolling Ephemeral Breakpoints**: 매 턴 마킹을 전부 지우고, 마지막 N개 user/tool에만 다시 마킹(stateless) | SWE-agent `CacheControlHistoryProcessor`, `last_n_messages=2` (재샘플링·동시 실행 시 1) | 이전 마킹 위치를 추적하는 stateful 마킹. 압축 후 위치가 어긋나고 마킹이 누적되어 상한을 초과함 |
| **If** 압축(compaction)이 불가피함 | **Cache-aware Compaction**: 경계 이동 빈도는 `polling`으로 낮추고, 캐시 잔여 수명이 `CACHE_MARGIN` 이상일 때만 요약 실행 | SWE-agent `LastNObservations.polling`, OpenCode `CACHE_LIFETIME=5min`, `CACHE_MARGIN=30s`, 창 상한 `432_000` | 매 턴 1칸씩 이동하는 슬라이딩 윈도우. 히스토리 전체를 매번 다시 캐시 쓰기함 |
| **If** 사람이 루프에 개입해 턴 간격이 TTL(5분)을 자주 넘음 | **Opt-in Keepalive Ping**: 5분 간격 최대 N회. 모드 전환 시 이전 워밍 중단 | Aider `--cache-keepalive-pings` (기본값 0), `ok_to_warm_cache=False` | keepalive 기본 ON. 재방문 확률을 고려하지 않으면 ping 비용이 그대로 손실됨 |
| **If** 다중 API 키로 배치를 병렬 실행함 | **Thread-pinned API Key**: `thread_idx % len(api_keys)` | SWE-agent `choose_api_key_by_thread=True` | 라운드로빈 키 순환. 키마다 캐시가 분산되어 적중률이 1/k로 떨어짐 |
| **If** 호출 유형이 "추론"과 "형식 변환"(커밋 메시지, 요약, 제목)으로 갈림 | **Role-based Static Routing**: main / weak / editor, strategic / smart | Aider `ModelSettings.weak_model_name`, GPT Researcher `strategic_llm_model` | 모든 호출을 frontier 단일 모델로 처리. 또는 계측 없이 모델만 교체해 절감액을 증명할 수 없음 |
| **If** 동일 프롬프트가 반복되거나(재인덱싱), 앱 레벨 응답 캐시를 둠 | **Deterministic Assembly + Versioned Cache Key**: 컨텍스트를 정렬하고, 키에 `corpus_version`·모델 ID·템플릿 버전 포함 | GraphRAG PR #1456 (리포트 컨텍스트 정렬), LightRAG PR #4875 (uuid4 버전 토큰, O(1) 무효화) | 스캔·삭제 방식 무효화, 비결정적 정렬, 입력 정규화가 키를 바꾸는 경우 |
| **If** 프롬프트 캐시와 멀티 provider를 함께 씀 | **TTL-split Accounting**: 5m/1h 쓰기를 분리하고 aggregate에는 remainder만 남김 | Langfuse `splitAnthropicCacheCreation`, `splitOpenAICacheWriteDetails` | `input_tokens × 단가` 단순 계산. 캐시 쓰기를 aggregate와 세부 버킷에서 이중 과금함 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **SWE-agent:** `last_n_messages=2`, `tagged_roles=['user','tool']`, `polling=1`
  - 매 질의마다 `_clear_cache_control` 후 역순으로 재마킹합니다(idempotent). 마킹 프로세서는 체인의 **마지막**에 두어야 합니다.
  - [CacheControlHistoryProcessor](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/history_processors.py#L261-L302)
  - 배치에서는 스레드별로 키를 고정해 캐시 지역성(cache locality)을 지킵니다: [choose_api_key](https://github.com/SWE-agent/SWE-agent/blob/3ea751c087f32b16e039a2233dd6eefecef325d5/sweagent/agent/models.py#L172-L190)
- **OpenCode:** `CACHE_LIFETIME=5*60_000ms`, `CACHE_MARGIN=30_000ms`, `context=432_000`, `WINDOW_HEADROOM=0.01`, `ESTIMATE_ERROR=0.15`, `OUTPUT_TOKEN_MAX=256_000`
  - 요약도 기존 프리픽스를 입력으로 씁니다. 따라서 **따뜻한 캐시 위에서** 요약해야 캐시 읽기 단가로 처리됩니다.
  - 850k까지 키운 세션은 367k 근처에서 압축한 세션보다 스텝당 약 2배 비용을 냅니다.
  - [compaction.ts](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L161-L164)
- **Aider:** `--cache-keepalive-pings` 기본값 0, `ANTHROPIC_BETA_HEADER='prompt-caching-2024-07-31,pdfs-2024-09-25'`, 가격 JSON `CACHE_TTL=60*60*24`
  - **PR #1397:** 캐싱을 켜는 것과 비용을 정확히 세는 것은 별개입니다. 정확한 계산에는 `cache_creation_input_token_cost`와 `cache_read_input_token_cost`가 필요합니다.
  - 가격 fetch에 실패하면 `'{}'`가 24시간 고착됩니다.
  - [--cache-prompts / keepalive](https://github.com/Aider-AI/aider/blob/5dc9490bb35f9729ef2c95d00a19ccd30c26339c/aider/args.py#L231-L243)
- **LightRAG:**
  - **PR #4875:** workspace별 `corpus_version`(uuid4)을 답변 캐시 키에 넣어 O(1)로 무효화합니다. keywords 캐시는 버전에서 제외합니다.
  - **PR #3916:** 참조(`llm_cache_list`)를 **먼저** commit한 뒤 캐시 행을 기록합니다. 실패 시 남는 상태가 고아 행이 아니라 무해한 dangling reference가 됩니다.
  - 이 결정의 비용 근거는 `DEFAULT_MAX_GLEANING=1`입니다. 이 상수를 올리면 결정을 재검토해야 합니다.
- **GPT Researcher:** `research_costs` + `step_costs[_current_step]`, `COMPRESSION_THRESHOLD=8000`, `SIMILARITY_THRESHOLD=0.35`, `_MAX_CONTENT_CHARS=50000`, `mcp_strategy='fast'`
  - 임베딩 비용까지 같은 `add_costs`로 흘려보내 원장 하나로 모읍니다.
  - **PR #1019:** 설정 해석 순서 버그로 tavily 기본값이 적용되어 API 한도가 소진되었습니다. 우선순위는 단일 함수로 명시해야 합니다.
  - [step_costs](https://github.com/assafelovic/gpt-researcher/blob/972de01cdb27dd5008f165d54cf813189b2a2d2e/gpt_researcher/agent.py#L186-L188)
- **Langfuse:** `input_cache_creation_5m` / `input_cache_creation_1h` 분리 후 aggregate에서 차감합니다(unattributed remainder).
  - 알 수 없는 TTL 필드는 remainder로 떨어져 잘못된 단가가 적용됩니다. 스키마 변경을 감시해야 합니다.
  - [splitAnthropicCacheCreation](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/ingestion/types.ts#L118-L152)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```python
import time, threading
from dataclasses import dataclass, field

CACHE_TTL_S, CACHE_MARGIN_S = 300, 30      # OpenCode 기본값. TTL은 모델 메타데이터로 덮어쓸 것
MAX_BREAKPOINTS = 4                         # provider 상한(설정값)을 assert로 강제
ROUTES = {"plan": "strong", "write": "strong", "summarize": "weak", "commit_msg": "weak"}

def apply_rolling_cache(history: list[dict], last_n: int = 2) -> list[dict]:
    """SWE-agent식 stateless 재마킹. 반드시 프로세서 체인의 마지막에 실행한다."""
    for m in history:                       # 1) 전부 제거: 앞단 압축이 위치를 바꿔도 안전
        m.pop("cache_control", None)
    tagged = 0
    for m in reversed(history):             # 2) 마지막 N개 user/tool에만 다시 마킹
        if tagged >= last_n:
            break
        if m["role"] in ("user", "tool"):
            m["cache_control"] = {"type": "ephemeral"}
            tagged += 1
    # 고정 프리픽스 마킹은 system/tools 블록에 두어 롤링 제거 대상과 분리할 것
    assert tagged <= MAX_BREAKPOINTS
    return history

def can_compact(last_response_ts: float, ttl_s: float = CACHE_TTL_S) -> bool:
    """캐시 잔여 수명이 margin 이상일 때만 요약한다. 요약 입력을 캐시 읽기 단가로 처리하기 위함."""
    return (last_response_ts + ttl_s) - time.time() >= CACHE_MARGIN_S

def pick_key(api_keys: list[str], _seen: dict = {}) -> str:
    """스레드별 키 고정. 라운드로빈은 캐시를 키 수만큼 분산시킨다."""
    name = threading.current_thread().name
    idx = _seen.setdefault(name, len(_seen))
    return api_keys[idx % len(api_keys)]

class BudgetExceeded(Exception): ...

@dataclass
class CostLedger:
    budget_usd: float
    step_costs: dict[str, float] = field(default_factory=dict)
    total: float = 0.0

    def price(self, u: dict, p: dict) -> float:
        # Langfuse식: TTL 버킷은 aggregate에서 차감한 뒤 각각 한 번만 과금(이중 과금 방지)
        w5, w1h = u.get("cache_write_5m", 0), u.get("cache_write_1h", 0)
        remainder = max(u.get("cache_write_total", 0) - w5 - w1h, 0)
        if "cache_read" not in p:
            # Aider PR #1397 교훈: 단가가 없으면 0원 처리 대신 오류로 '알 수 없음'을 드러낸다
            raise ValueError("missing cache price metadata")
        return (u["input"] * p["input"] + u.get("cache_read", 0) * p["cache_read"]
                + w5 * p["cache_write_5m"] + w1h * p["cache_write_1h"]
                + remainder * p["cache_write_5m"] + u["output"] * p["output"])

    def guard(self, est_next: float) -> None:
        # 호출 '전' 검사. 사후 누적만으로는 마지막 큰 호출이 예산을 넘어간다
        if self.total + est_next > self.budget_usd:
            raise BudgetExceeded(f"{self.total:.4f}/{self.budget_usd}")

    def add(self, step: str, u: dict, p: dict) -> float:
        c = self.price(u, p)                # 임베딩·재시도·ping도 같은 경로로 기록할 것
        self.step_costs[step] = self.step_costs.get(step, 0.0) + c
        self.total += c
        return c

def route(step: str, ledger: CostLedger) -> str:
    # 예산이 80%를 넘으면 강등한다: strong → weak (이후 단계는 부분 결과 반환 → 중단)
    tier = ROUTES.get(step, "weak")
    return "weak" if ledger.total > 0.8 * ledger.budget_usd else tier
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **프리픽스 안정성 회귀 테스트**
  - 같은 상태를 두 번 직렬화했을 때 브레이크포인트 직전까지의 바이트 해시가 동일해야 합니다.
  - 시스템 프롬프트에서 시각·세션 ID를 제거하고, 도구 JSON 키 순서와 파일 목록 정렬을 고정합니다.
  - 미스가 나면 프리픽스 해시를 로깅해 원인을 구분합니다: 해시 변동이면 프리픽스 변동, 해시 동일이면 TTL 만료나 키 분산입니다.
- [ ] **브레이크포인트 개수·소유권 assert**
  - 롤링 마킹과 고정 마킹(system/tools)을 분리합니다.
  - 요청 직전 `cache_control` 총개수가 provider 상한 이하인지 확인해 요청 거부를 막습니다.
  - 동시 팬아웃 전에 프라이밍 요청 1건을 먼저 보내 캐시 경합을 막습니다.
- [ ] **단일 원장 + 단가 메타데이터 검증**
  - LLM·임베딩·재시도·keepalive·검색 API 비용이 모두 `step` 키로 한 원장에 모이게 합니다.
  - TTL별로 분리 집계해 이중 과금이 없는지 단위 테스트합니다.
  - 가격표가 비어 있으면(`'{}'`) 경고하거나 실행을 거부합니다.
  - 월 1회 청구서와 대조해 계측 오차율을 추적합니다.
- [ ] **응답 캐시 정합성**
  - 키에 데이터 버전·모델 ID·템플릿 버전을 포함합니다.
  - 버전 쓰기가 실패하면 ERROR 로그로 끝내지 말고 **알람과 캐시 우회(bypass)** 로 처리합니다.
  - 참조를 먼저 commit하는 쓰기 순서를 지킵니다(PR #3916).
- [ ] **차단 계층과 보수적 기본값**
  - pre-call budget guard와 단계적 강등을 둡니다: 비싼 옵션 OFF → weak 모델 → 부분 결과 반환 → 중단.
  - 유료 경로 기본값은 OFF 또는 최소로 둡니다(`mcp_strategy='fast'`, keepalive 0).
  - 설정 우선순위(env → config → default)는 단일 함수로 결정하고, 시작 시 결과를 로그로 남깁니다.
- [ ] **품질 가드레일**
  - 라우팅·압축(`polling`, 432k류 상한) 변경은 하류 작업 성공률로 평가합니다.
  - 정답률이 사전 허용치(예: 2%p) 넘게 하락하면 비용 절감 폭과 관계없이 롤백합니다.
