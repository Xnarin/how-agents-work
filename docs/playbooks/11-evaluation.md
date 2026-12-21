---
chapter: "11"
title: "Evaluation — 실전 설계 플레이북"
repos: [deepeval, phoenix, adk-python, langfuse]
---

# Chapter 11. Evaluation — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 평가 단위를 답변에서 스팬, 트레이스, 세션 순으로 세분화하십시오(Answer → Span → Trajectory → Session).
> 회귀 비교의 전제 세 가지는 다음과 같습니다.
> 1. **같은 채점기(Frozen Evaluator Spec)**
> 2. **같은 실행 경로(Production-identical Runner)**
> 3. **실패 분리("평가 불가(NOT_EVALUATED)" ≠ "점수 나쁨")**
>
> 결정론 평가(Deterministic-first)를 먼저 돌리고, LLM judge는 그다음에 씁니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 최종 답은 맞는데 같은 도구를 반복 호출해 비용이 폭증함 (lucky success) | **Deterministic Loop Gate**: `(name,args)` 반복, bigram Jaccard와 `SequenceMatcher` 중 최댓값, 호출 그래프 DFS 사이클 | DeepEval `AgentLoopDetectionMetric`: LLM 없이 0원·0ms로 동작하며 신호별 on/off 가능 | 최종 답변 `==` 비교만 수행. 폴링처럼 정당한 반복까지 무조건 실패 처리 |
| **If** 정답이지만 검색 근거가 엉터리이거나, 회귀가 어느 스텝에서 났는지 모름 | **Step-keyed Eval**: 평가 결과를 `context.span_id`와 `document_position` 키에 부착 | Phoenix `SpanEvaluations` / `DocumentEvaluations` | 트레이스와 조인할 수 없는 별도 점수 테이블에 저장 |
| **If** 평가 하니스는 통과하는데 프로덕션에서만 궤적이 깨짐 | **Production App Copy + Plugin Injection**: `app.model_copy(plugins+eval_plugins, root_agent=target)` | ADK `_build_eval_runner_kwargs`: context cache·resumability 설정 상속, 원본 App 무변경 | 평가 전용으로 에이전트를 새로 생성(설정 누락으로 거짓 회귀 발생) |
| **If** 루브릭이 "계획을 먼저 제시했는가"처럼 *과정*을 물음 | **Judge Visibility = Rubric Scope**: 중간 응답을 judge 입력에 포함 | ADK `include_intermediate_responses_in_final`(기본 `False`). #5316 → #5698에서 `BaseCriterion`으로 승격 | 최종 텍스트만 judge에 전달(과정형 루브릭이 항상 실패) |
| **If** 종료 신호가 없는 대화형 세션을 온라인으로 평가해야 함 | **Quiet-period Session Eval** + fingerprint 기반 멱등 작업 + 상태 세분화 | Phoenix `DEFAULT_EVALUATION_DELAY_SECONDS=300`, 최소 `10`, `content_complete`, evaluate-once | 스팬마다 LLM judge 실행. 미완료 세션을 평가해 영구 오점수를 남김 |
| **If** 프로덕션 트래픽에 LLM judge를 자동으로 붙임 | **Internal Env Isolation**: enum 환경 + 큐 플래그를 이중 전파하고, 잡 생성 단계에서 차단 | Langfuse `LangfuseInternalTraceEnvironment`, `isLangfuseInternal`, `langfuse-` 접두사 예약 | judge 트레이스가 다시 평가를 트리거하는 무한 루프 |
| **If** 평가 지표가 아직 정해지지 않은 탐색 단계 | **Agent-as-a-Judge 탐색 → 고정 메트릭 목록으로 굳혀 CI 투입** | DeepEval `AgentJudge`: `_MODE_PREFERENCE` 결정론 우선, `_JUDGE_SET_ARGUMENTS`로 threshold 은닉 | 실행마다 메트릭 조합이 바뀌는 상태 그대로 CI 게이트에 사용 |

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **DeepEval (Loop Detection)**
  - 상수: `threshold=0.5`, `repetition_threshold=3`(3회에서 신호 0.5, 6회에서 0.0), `similarity_threshold=0.85`.
  - `_STOP_WORDS`를 제거해 "Let me check…" 같은 상투어가 유사도를 부풀리지 않게 합니다.
  - 트레이스가 없으면 `0.0`과 `'No trace data found'`를 반환합니다. 이 때문에 계측 누락과 실제 루프가 같은 점수로 보이므로 따로 집계해야 합니다.
  - [agent_loop_detection.py L72-L119](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L72-L119)
- **DeepEval (AgentJudge)**
  - 모드 순서: `DETERMINISTIC → LLM → HYBRID → SYSTEM_ONE → DECISION_MODEL`.
  - 프롬프트 예산: `_MAX_RESULT_CHARS=6000`, `_MAX_FIELD_CHARS=2000`, `_MAX_QUERY_ROWS=25`.
  - `model`, `threshold`, `strict_mode`는 judge 에이전트가 바꿀 수 없습니다. 자기 채점 조작을 막기 위해서입니다.
  - [agent_judge.py L108-L176](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L108-L176)
- **Phoenix (Online Eval Queue)**
  - `EvalWorkStatus` 10종: `PENDING/RUNNING/DONE/ERROR/FAILED/EXPIRED/DROPPED/CONTENT_LOST/FILTERED_OUT/SAMPLED_OUT`. "왜 평가하지 않았는가"까지 기록합니다.
  - 평가자 구현 버전이 fingerprint에 들어가므로, 구현이 바뀌면 자동으로 재평가됩니다.
  - PR #14501: 일시적인 프로바이더 오류는 attempt를 소모하지 않습니다.
  - PR #14460: liveness 갱신을 savepoint로 격리해, 평가 실패가 수집 실패로 번지지 않게 했습니다.
  - PR #14467: 수집 비용 오버헤드는 최악 약 1%입니다. 세션 재평가는 #14903으로 이연되었습니다.
  - [models.py L222-L243](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/db/models.py#L222-L243)
- **Phoenix (ExperimentRunner)**
  - 세마포어를 먼저 획득한 뒤 작업을 선택하며, 우선순위는 `eval > retry > task`입니다.
  - 2단계 시퀀싱으로 이중 enqueue를 막습니다.
  - `AutoCreateTokenBucketRegistry(maxsize=100)`: 키별 버킷을 두고, 토큰이 없으면 블로킹하지 않고 skip합니다.
  - `EvaluatorRunSpec`(frozen): 채점기 스냅샷을 고정합니다.
  - `_sanitize_error_message`: 예외 클래스명만 노출해 API 키 유출을 막습니다.
  - [experiment_runner.py L1-L72](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L1-L72)
- **ADK**
  - `_TURN_ENDING_FUNCTION_CALLS={'finish_task','transfer_to_agent','task_completed'}`: 핸드오프 지점에서 턴을 분할합니다.
  - Issue #2729 / PR #3805: `inferences=None` 예외 때문에 실험 전체가 중단되던 문제를 고쳤습니다. 이제 `FAILURE`는 not-evaluated로 저장됩니다.
  - #5316 → #5698: judge가 어디까지 보는지를 criterion 공통 계약으로 정했습니다.
  - [evaluation_generator.py L190-L231](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L190-L231)
- **Langfuse**
  - 주석 원문: *"prevents infinite eval loops (user trace → eval → eval trace → another eval)"*.
  - PR #13685: CODE 템플릿(정규식, JSON 스키마 검증)을 추가했습니다. LLM 평가와 `completeEvalExecution()` 저장·재시도 경로를 공유합니다.
  - `JobTimeScope: 'NEW'|'EXISTING'`: 과거 트레이스에도 새 지표를 소급 적용할 수 있습니다.
  - [telemetry.ts L90-L128](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/llm/ai-sdk/telemetry.ts#L90-L128)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

아래 코드는 위 오픈소스들의 아이디어를 결합한 **참조 패턴**이며, 각 라이브러리의 실제 구현과 동일하지 않습니다.

```python
import hashlib, json
from collections import Counter
from dataclasses import dataclass, asdict
from difflib import SequenceMatcher
from enum import Enum

INTERNAL_ENV_PREFIX = "eval-internal-"       # Langfuse 패턴: 예약 접두사 + 큐 플래그 이중 전파
REPETITION_THRESHOLD, SIM_THRESHOLD, PASS_THRESHOLD = 3, 0.85, 0.5   # DeepEval 기본값 참조
STOP = {"let", "me", "i", "will", "now", "the", "a", "to", "check"}  # 상투어가 유사도 부풀리는 것 방지

class Status(str, Enum):            # Phoenix/ADK: "평가 불가" ≠ "나쁨"
    PASS = "pass"; FAIL = "fail"
    NOT_EVALUATED = "not_evaluated"  # 트레이스 누락·추론 실패·judge 프로바이더 장애
    SKIPPED_INTERNAL = "skipped_internal"

@dataclass(frozen=True)              # Phoenix EvaluatorRunSpec: 실험 중 채점기 변경 금지
class EvaluatorSpec:
    name: str; impl_version: str; judge_model: str | None; prompt: str | None; threshold: float
    def fingerprint(self) -> str:    # 구현/프롬프트/모델 변경 → 다른 fingerprint → 점수 비교 금지·재평가
        return hashlib.sha256(json.dumps(asdict(self), sort_keys=True).encode()).hexdigest()[:16]

def _bigrams(t: str) -> set:
    w = [x for x in t.lower().split() if x not in STOP]
    return set(zip(w, w[1:]))

def _sim(a: str, b: str) -> float:   # 단어 순서 변경(Jaccard) + 문자열 반복(SequenceMatcher) 중 max
    A, B = _bigrams(a), _bigrams(b)
    jac = len(A & B) / len(A | B) if A | B else 0.0
    return max(jac, SequenceMatcher(None, a, b).ratio())

def loop_score(trace: dict | None, allow_repeat_tools: frozenset = frozenset()) -> tuple[Status, float, dict]:
    if trace is None or trace.get("env", "").startswith(INTERNAL_ENV_PREFIX):
        # 계측 누락을 0점으로 집계하면 SDK 업그레이드가 품질 회귀로 둔갑 → NOT_EVALUATED로 분리
        return (Status.SKIPPED_INTERNAL if trace else Status.NOT_EVALUATED), float("nan"), {}
    spans = trace["spans"]
    tools = [(s["name"], json.dumps(s.get("args", {}), sort_keys=True))
             for s in spans if s["type"] == "tool" and s["name"] not in allow_repeat_tools]  # 폴링/페이지네이션 예외
    max_rep = max(Counter(tools).values(), default=0)
    rep = 1.0 if max_rep < REPETITION_THRESHOLD else max(0.0, 1 - max_rep / (2 * REPETITION_THRESHOLD))  # 3→0.5, 6→0.0
    llm = [s["output"] for s in spans if s["type"] == "llm" and s.get("output")]
    stagnant = sum(_sim(a, b) >= SIM_THRESHOLD for a, b in zip(llm, llm[1:]))
    stag = 1.0 if len(llm) < 2 else 1 - stagnant / (len(llm) - 1)
    breakdown = {"tool_repetition": rep, "reasoning_stagnation": stag}
    score = min(breakdown.values())   # 가장 나쁜 신호 우선(평균이 치명적 루프를 희석하지 않게)
    return (Status.PASS if score >= PASS_THRESHOLD else Status.FAIL), score, breakdown

def regression_gate(base: dict, cand: dict, spec: EvaluatorSpec, noise_band: float = 0.05,
                    max_not_eval_ratio: float = 0.05) -> str:
    if base["fingerprint"] != cand["fingerprint"] != spec.fingerprint():
        return "INVALID: evaluator changed"            # 다른 자로 잰 점수는 비교 불가
    if cand["not_evaluated"] / cand["total"] > max_not_eval_ratio:
        return "HOLD: coverage loss"                   # 인프라 장애를 품질 판정으로 오인 금지
    if cand["deterministic_pass_rate"] < base["deterministic_pass_rate"]:
        return "BLOCK: deterministic regression"       # 결정론 지표는 즉시 차단
    drop = base["judge_mean"] - cand["judge_mean"]     # 분모에서 NOT_EVALUATED 제외된 평균
    return "BLOCK: judge regression" if drop > noise_band and cand.get("reproduced") else "PASS"
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **실패 분류 분리**
  - 결과 스키마에 `NOT_EVALUATED`(트레이스 누락, `inferences=None`, judge 5xx, `TRANSCRIPT_TOO_LARGE`)와 `FAIL`을 따로 둡니다.
  - 평가 불가 건은 품질 지표 분모에서 빼고, 커버리지 지표로 별도 노출합니다.
  - 일시적인 프로바이더 오류는 재시도 예산을 소모하지 않게 합니다.
- [ ] **채점기 고정(Frozen Spec)**
  - judge 프롬프트, 모델, threshold, 구현 버전의 해시를 모든 점수 레코드에 붙입니다. 해시가 다르면 비교하지 않습니다.
  - AgentJudge 같은 동적 선택기는 탐색 트랙에서만 씁니다.
  - 노이즈 밴드는 같은 출력을 N회 재채점해 측정한 뒤 정합니다.
- [ ] **실행 경로 동일성**
  - 평가는 프로덕션 App 팩토리의 복사본에 eval 플러그인만 주입해 실행합니다.
  - 캐시, 재개, 플러그인, 도구 목록의 설정 diff를 CI에서 검사합니다.
  - 부작용이 있는 도구 계층만 샌드박스나 모킹으로 교체합니다.
- [ ] **judge 시야 명세(Visibility Contract)**
  - 지표별로 입력 범위를 문서화하고 테스트합니다. 범위는 최종 텍스트, 중간 응답, 도구 결과, 문서 position 중에서 정합니다.
  - 과정형 루브릭은 중간 응답 포함 플래그가 *실제로 적용되는지* 테스트합니다(#5698 이전에는 플래그가 무효였습니다).
  - 커스텀 핸드오프 도구명은 턴 종료 집합에 등록합니다.
- [ ] **재귀 평가 차단 + 비용 계단화(Cascade)**
  - judge 트레이스를 예약 환경(enum)과 큐 플래그로 격리하고, 잡 생성 단계에서 제외합니다. 평가 비용은 이 분리된 트레이스로 별도 집계합니다.
  - 결정론 평가는 전수 실행하고, LLM judge는 의심 건과 무작위 샘플에만 붙입니다(`SAMPLED_OUT`으로 기록).
  - 세션은 quiet period를 사용자 턴 간격 p95보다 길게 잡습니다.
  - 레이트리밋 토큰 버킷은 실험·키별로 격리합니다.
  - 고위험 의도(결제, 권한 변경)는 샘플링하지 않고 전수 평가합니다.
