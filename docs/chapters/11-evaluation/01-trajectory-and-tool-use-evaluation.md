---
chapter: "11"
chapter_title: "Evaluation"
problem_id: "11-01"
title: "최종 답변뿐 아니라 에이전트의 도구 선택과 중간 수행 궤적(Trajectory)을 평가한다"
repos: [deepeval, phoenix, adk-python, langfuse]
tags: [trajectory-evaluation, span-level-eval, loop-detection, agent-as-a-judge, online-evaluation, llm-as-judge]
---

# Chapter 11. Evaluation — 문제 01. 최종 답변뿐 아니라 에이전트의 도구 선택과 중간 수행 궤적(Trajectory)을 평가한다

> **핵심 질문:** 에이전트의 수행 과정을 어떻게 평가하는가?

## 1. 발생 상황 (Problem Statement)

최종 답변만 채점하는 평가 체계(`final_response == expected` 또는 "답변이 질문에 맞는가"를 묻는 LLM judge)에는 구조적인 맹점이 있습니다. 실제 운영에서는 다음과 같은 상황이 반복해서 나타납니다.

- **우연한 정답 (lucky success):** 장애 분석 에이전트가 같은 `search_logs(query="timeout")`를 인자 그대로 15번 호출합니다. 그러다 컨텍스트 마지막에 남은 로그 한 줄에서 정답을 맞힙니다. 최종 답변 점수는 1.0이지만 토큰 비용은 정상 경로의 5~10배이고, 다음 배포에서는 같은 루프가 타임아웃으로 끝날 수 있습니다.
- **잘못된 근거로 맞힌 답:** RAG 에이전트가 관련 없는 문서 3개를 검색한 뒤, 모델의 사전 지식으로 정답을 씁니다. 최종 답변 평가는 통과합니다. 하지만 검색 스팬(retriever span)의 문서별 relevance를 보지 않으면 "검색 파이프라인이 망가졌다"는 사실을 놓칩니다.
- **중간 행동이 judge에 보이지 않음:** 에이전트가 "1) 로그 확인 → 2) 메트릭 확인 → 3) 결론" 같은 계획을 *도구 호출 전* 텍스트로 출력합니다. 그런데 judge는 마지막 텍스트만 받습니다. 그러면 "계획을 제시했는가"라는 루브릭은 언제나 실패합니다. ADK PR #5316이 정확히 이 사례입니다.
- **멀티턴·멀티에이전트 경계:** `transfer_to_agent`로 서브에이전트에 넘긴 뒤의 행동이 어느 턴, 어느 에이전트의 책임인지 끊어서 볼 수 없습니다. 대화가 언제 "끝났는지" 알 수 없는 채팅 세션에서는 평가 시점부터 정의되지 않습니다.

이를 방치하면 세 가지 장애가 생깁니다. ① **비용 폭증**: 도구 루프가 회귀 테스트를 통과한 채 배포됩니다. ② **정확도의 착시**: 근거 없는 정답이 쌓이다가 데이터 분포가 바뀌는 순간 무너집니다. ③ **회귀 원인 추적 불가**: 점수가 떨어져도 어느 스텝이 원인인지 모릅니다. 따라서 평가 단위를 **답변 → 스팬(스텝) → 트레이스(궤적) → 세션(다중 턴)** 으로 세분화하는 체계가 필요합니다.

이 장에서는 네 오픈소스가 이 문제를 서로 다른 층위에서 어떻게 푸는지 해부합니다.
- **DeepEval:** 궤적을 *채점하는 알고리즘*을 제공합니다.
- **Phoenix:** 평가 결과를 *스팬/세션 키에 붙이는 데이터 모델과 운영 큐*를 제공합니다.
- **ADK:** 궤적을 *프로덕션과 동일한 경로로 생성*합니다.
- **Langfuse:** 평가 파이프라인 *자체의 격리와 관측*을 다룹니다.

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. DeepEval — 트레이스를 결정론적으로 분석하는 루프 탐지 메트릭과 평가기를 스스로 고르는 Agent-as-a-judge

DeepEval은 두 메커니즘을 함께 제공합니다. **(A-1)** LLM 없이 트레이스만으로 "불필요한 반복"을 잡는 `AgentLoopDetectionMetric`과 **(A-2)** 궤적 평가기 자체를 고르는 `AgentJudge`입니다.

#### A-1. `AgentLoopDetectionMetric` — 0원, 0ms의 궤적 퇴행 감시

- **동작 흐름:**
  `_calculate_metric` 진입 → `_trace_dict`가 `None`이면 즉시 score `0.0`, 사유 `'No trace data found'` 반환 → `_extract_all_spans`로 `children` 트리를 재귀 순회하며 `type=='tool'` / `type=='llm'` 스팬 분리 → `_score_tool_repetition` → `_score_reasoning_stagnation` → `_score_call_graph_cycles` → `score_breakdown` 기록 → `_combine_scores`로 가중 결합 → `strict_mode`에서 threshold 미달이면 `0.0` → 1.0 미만인 신호의 사유만 모아 `reason` 생성

- **핵심 구현 디테일:**
  - **신호 1 — 도구 반복:** 동일한 `(name, args)` 도구 호출 횟수를 셉니다. docstring 기준으로 `repetition_threshold = 3`에서 신호 점수가 0.5, 그 2배(6회)에서 0.0이 됩니다. 1장의 "같은 도구 15번 호출" 사례는 이 신호가 바로 0.0으로 떨어지는 경우입니다.
  - **신호 2 — 추론 정체:** 연속된 LLM 출력 사이에서 **bigram Jaccard**와 **`SequenceMatcher`** 유사도를 각각 구해 *최댓값*을 씁니다. Jaccard는 단어 순서만 바뀐 정체를, SequenceMatcher는 문자열 수준의 반복을 잡습니다. `similarity_threshold = 0.85`이고, 계산 전에 `_STOP_WORDS`를 제거합니다. "Let me check…", "I will now…" 같은 상투어가 유사도를 부풀리는 것을 막기 위해서입니다.
  - **신호 3 — 호출 그래프 사이클:** 각 스팬에 `type:name:input_hash` 라벨을 붙이고 DFS로 사이클을 탐지합니다.
  - 세 신호는 `check_tool_repetition` / `check_reasoning_stagnation` / `check_call_graph_cycles`(기본값 모두 `True`)로 개별적으로 끌 수 있습니다. 메트릭 통과 기준은 `threshold = 0.5`입니다.
  - `evaluator_info`에는 `eval_modes=[EvaluatorEvalMode.DETERMINISTIC]`, `requires_trace = True`, 대상은 TRAJECTORY로 선언되어 있습니다. 그래서 A-2의 Agent Judge 카탈로그에서 "궤적용 결정론적 평가기"로 검색됩니다.

- **실제 구현 코드:**
  - [agent_loop_detection.py (L21-L69)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L21-L69) — `_STOP_WORDS`
  - [agent_loop_detection.py (L72-L119)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L72-L119) — 세 신호, 설계 결정, 한계를 담은 docstring
  - [agent_loop_detection.py (L121-L171)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L121-L171) — `evaluator_info`, `__init__` 기본값
  - [agent_loop_detection.py (L235-L316)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L235-L316) — `_calculate_metric`, `_extract_all_spans`

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: API 키, 비용, 지연 없이 CI와 프로덕션 파이프라인에서 매번 돌릴 수 있습니다. 같은 트레이스면 항상 같은 점수가 나와 회귀 비교에 적합합니다. `score_breakdown`으로 "도구 반복"인지 "추론 정체"인지 즉시 진단할 수 있습니다.
  - 단점: 의미는 같지만 표현이 크게 다른 출력(패러프레이즈 루프)은 잡지 못합니다. span UUID 없이 `type:name:input_hash`로 노드를 식별하므로, 같은 라벨을 가진 *서로 다른* 스팬을 사이클로 오탐할 수 있습니다.
  - 적용 상황: 매 배포마다 "같은 도구 반복", "같은 생각 반복" 퇴행을 저비용으로 막는 1차 게이트.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - docstring(L99-L101): *"Fully deterministic — no LLM / API key required. This is intentional: the metric is designed to run in production pipelines at zero cost and zero latency."*
    - docstring(L84-L88): Jaccard와 SequenceMatcher의 최댓값으로 단어 순서만 바뀐 정체도 잡고, stop word로 boilerplate의 점수 부풀림을 막는다고 명시.
    - docstring(L109-L118): span UUID 부재로 인한 사이클 오탐과 의미적 정체 미탐을 한계로 인정하고, LLM judge 모드를 향후 옵션으로 언급.
    - Issue/PR: 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - 세 신호를 개별적으로 켜고 끌 수 있게 한 것은 폴링처럼 *정당한 반복*이 있는 에이전트에서 오탐을 줄이려는 장치로 보입니다.
    - 트레이스가 없을 때 0점을 주는 것은 "계측 누락도 실패"로 간주하는 보수적 선택입니다. 반대로 이 때문에 계측 누락과 실제 루프가 같은 0점으로 보이는 진단 모호성이 생깁니다.

#### A-2. `AgentJudge` — 자연어 요청으로 궤적 평가기를 고르는 판정 에이전트

- **동작 흐름:**
  테스트케이스 타입 판별(`ConversationalTestCase` → MULTI_TURN, trace가 붙은 `LLMTestCase` → TRAJECTORY, 그 외 → SINGLE_TURN) → 에이전트가 `list_evaluators` / `describe_evaluator`로 `deepeval.semantic_layer.evaluator` 카탈로그를 검색 → `CatalogEntry(evaluator_class, eval_mode, arguments)` 구성 → 실행 가능한 모드가 여럿이면 `_MODE_PREFERENCE` 순으로 선택 → 도구 결과를 잘라 프롬프트에 누적 → `give_verdict` 도구(`_FORCE_VERDICT`)로 최종 판정 → `AgentJudgeRun`에 `score`, `reason`, `steps`, `checks` 기록

- **핵심 구현 디테일:**
  - 모드 우선순위 `_MODE_PREFERENCE`: `DETERMINISTIC → LLM → HYBRID → SYSTEM_ONE → DECISION_MODEL`. 모델이 필요 없는 평가기를 가장 먼저 씁니다.
  - `_JUDGE_SET_ARGUMENTS`(`model`, `threshold`, `strict_mode` 등)는 에이전트가 정하지 않고 judge가 직접 설정합니다.
  - 컨텍스트 폭주를 막는 상한: `_MAX_RESULT_CHARS = 6000`, `_MAX_FIELD_CHARS = 2000`, `_MAX_PAGE_CHARS = 4500`, `_MAX_QUERY_ROWS = 25`, `_MAX_FLAGGED = 20`.
  - 트레이스를 조회하는 쿼리 연산자는 `_QUERY_OPS = ['=', '!=', '<', '<=', '>', '>=', 'contains']`로 제한됩니다.
  - 모델이 네이티브 tool calling을 지원하지 않으면 매 단계를 structured-output 호출로 대체합니다.

- **실제 구현 코드:**
  - [agent_judge.py (L1-L20)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L1-L20) — 모듈 docstring
  - [agent_judge.py (L108-L176)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L108-L176) — 상한 상수, `_JUDGE_SET_ARGUMENTS`, `_TARGET_DESCRIPTIONS`, `_MODE_PREFERENCE`
  - [agent_judge.py (L179-L222)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L179-L222) — `JudgeTool`, `ArgumentSpec`, `CatalogEntry`, `AgentJudgeRun`

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: 메트릭을 몰라도 평가를 시작할 수 있습니다. 결정론적 모드를 우선해 비용과 비결정성을 줄입니다. 평가기가 늘어나도 도구 스키마 크기는 일정합니다.
  - 단점: 평가기 *선택*이 LLM에 의존하므로 실행마다 다른 조합이 나올 수 있습니다. 결과 상한(6,000자) 때문에 긴 궤적의 세부 정보가 잘릴 수 있습니다.
  - 적용 상황: 평가 기준이 아직 정형화되지 않은 탐색 단계. 회귀 게이트로 쓰려면 선택된 조합을 고정해야 합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - docstring(L1-L20): *"It is a higher-level way to evaluate than picking metrics yourself"*, *"The agent works through a small, fixed set of tools rather than one tool per evaluator"*
    - 주석(L128-L129): *"Keep each tool result ... small enough that a long run still fits in the judge's prompt."*
    - 주석(L168-L169): *"the judge prefers the one the user set globally, then this order: no model first, then the judge's own LLM."*
    - Issue/PR: 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - threshold와 strict_mode를 판정 에이전트에게 숨긴 것은 judge가 통과 기준을 조작하지 못하게 해 게이트의 일관성을 지키려는 의도로 추정됩니다.
    - 카탈로그 검색형 도구 설계는 "평가기 N개 = 도구 N개"로 프롬프트가 커지는 문제를 피하려는 선택으로 보입니다.

---

### 해결 방식 B. Arize Phoenix — 평가 결과를 `span_id`·문서 position·세션 키에 붙이고, DB 작업 큐로 온라인 궤적을 평가

Phoenix는 "어떻게 채점하는가"보다 **"평가 결과를 궤적의 어느 지점에 붙이고, 언제 평가할 것인가"** 에 집중합니다.

#### B-1. `SpanEvaluations` / `DocumentEvaluations` — 중간 스텝 단위 평가 컨테이너

- **동작 흐름:**
  평가 결과 DataFrame 입력 → `_clean_dataframe`에서 `find_valid_index_names`로 인덱스 자동 설정 → `is_valid_result_columns`로 결과 열 dtype 검증 → 별칭 `span_id`를 `context.span_id`로 정규화(unalias)하고 결과 열만 남김 → `to_pyarrow_table`에서 `b'arize'` 메타데이터(eval_id, eval_name, eval_type) 기록 → `save`가 `evaluations-{id}.parquet`로 저장

- **핵심 구현 디테일:**
  - `NeedsResultColumns`는 `score`가 numeric, `label` / `explanation`이 string인지 검증합니다.
  - 인덱스 스키마: `SpanEvaluations`는 `('context.span_id', 'span_id')`, `DocumentEvaluations`는 여기에 `('document_position', 'position')`을 더합니다. 그래서 **"이 검색 스팬의 3번째 문서는 irrelevant"** 수준까지 궤적에 기록할 수 있습니다.
  - 컬럼 접두사는 `EVAL_NAME_COLUMN_PREFIX = 'eval.'`, 파일명 규칙은 `EVAL_PARQUET_FILE_NAME = 'evaluations-{id}.parquet'`입니다.

- **실제 구현 코드:**
  - [span_evaluations.py (L61-L81)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py#L61-L81) — `NeedsResultColumns`
  - [span_evaluations.py (L125-L156)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py#L125-L156) — `Evaluations._clean_dataframe`
  - [span_evaluations.py (L252-L319)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/trace/span_evaluations.py#L252-L319) — `SpanEvaluations` / `DocumentEvaluations`

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:** `SpanEvaluations` docstring은 이 클래스를 toxicity, hallucination 같은 단일 평가 작업의 스팬별 어노테이션으로 설명하고, `TraceDatasets`에 붙여 스팬과 함께 조인·분석할 수 있다고 명시합니다. `DocumentEvaluations` docstring은 relevance 같은 문서 단위 평가용 컨테이너라고 명시합니다. Issue/PR은 수집된 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:** `__init_subclass__`로 인덱스 스키마를 선언적으로 주입해 평가 대상 단위를 쉽게 확장하도록 만든 구조입니다. 평가 결과를 트레이스와 **같은 키 체계(`context.span_id`)** 로 맞춘 것이 "궤적 위 어느 스텝이 틀렸는가"를 조회할 수 있게 하는 기반입니다.

#### B-2. 스팬·세션 단위 온라인 평가 큐와 quiet-period 스케줄링

- **동작 흐름:**
  스팬 수집 → `project_sessions.last_span_ingested_at`를 배치당 1회 단조 증가로 갱신 → `SpanEvaluationProducer` / `SessionEvaluationProducer`가 eligible criteria와 구성 fingerprint로 **멱등 작업** 생성 → 세션은 `evaluationDelaySeconds` 경과와 `content_complete` 조건을 확인한 뒤 스케줄 → `EvaluationConsumer`가 claim → 세션 hydration(트레이스별 최초 root span, 최대 1,000 트레이스로 User/Assistant 전사 구성) → LLM/CODE/BUILTIN 평가자 실행 → 세션 어노테이션으로 게시 → evaluate-once 키를 닫음

- **핵심 구현 디테일:**
  - `EvaluationTarget`은 SPAN / TRACE / SESSION입니다. 스팬은 도착 즉시 평가(delay 0)하고, 세션은 `DEFAULT_EVALUATION_DELAY_SECONDS = 300` 동안 새 스팬이 없으면 "끝난 궤적"으로 간주합니다. 하한은 `MINIMUM_EVALUATION_DELAY_SECONDS = 10`입니다.
  - `EvalWorkStatus`는 `PENDING / RUNNING / DONE / ERROR / FAILED / EXPIRED / DROPPED / CONTENT_LOST / FILTERED_OUT / SAMPLED_OUT`로 세분화되어 있어 **"왜 평가되지 않았는지"** 까지 기록됩니다.
  - 평가자 구현 버전이 fingerprint에 들어가므로, builtin 평가자 구현이 바뀌면 재평가가 자동으로 스케줄됩니다.
  - 운영 토글: `PHOENIX_ONLINE_EVAL_SESSION_ENABLED`, `PHOENIX_ONLINE_EVAL_MAX_EVALUATOR_CONCURRENCY`.

- **실제 구현 코드:**
  - [models.py (L222-L243)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/db/models.py#L222-L243) — `EvalWorkStatus` / `EvaluationTarget` / `DEFAULT_EVALUATION_DELAY_SECONDS`
  - [app.py (L175-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/app.py#L175-L185) — 생산자·소비자와 동시성 메트릭의 서버 연결

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: 다중 턴 세션 전체를 하나의 궤적으로 평가할 수 있습니다. DB 시간 기반 claim과 재시도 덕분에 복제본이 여러 개여도 안전합니다. 중간 스텝 평가를 트레이스에 정확히 조인할 수 있습니다.
  - 단점: v1은 세션당 evaluate-once라 이후 활동이 생겨도 재평가하지 않습니다(#14903로 이연). TRACE 타겟 실행은 아직 미지원입니다. B-1 컨테이너는 pandas/pyarrow 배치 방식이고, eval_name 하나당 객체 하나라 다중 지표를 담으려면 객체를 여러 개 만들어야 합니다.
  - 적용 상황: 프로덕션 채팅·에이전트 세션을 지속적으로 LLM-as-judge로 모니터링하고, RAG 검색 문서 relevance를 스텝 단위로 추적할 때.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - models.py 주석(L238-L239): 트레이스와 세션은 평가 전 quiet period를 두고, 스팬은 도착 즉시 평가해 0을 저장한다고 명시.
    - PR #14501: 일시적 프로바이더 실패는 attempt를 소모하지 않고, stale 구성은 실행 전에 만료시킨다고 명시.
    - PR #14460: liveness 쓰기 실패가 이미 삽입된 스팬을 롤백하지 않도록 savepoint로 격리한다고 명시.
  - 🧠 **AI 코드 추론:** 대화형 에이전트에는 명시적인 "세션 종료" 신호가 없습니다. 그래서 *지연 기반 휴리스틱*으로 "완료된 궤적"을 정의한 실용적 절충으로 보입니다. `SAMPLED_OUT`, `CONTENT_LOST` 같은 상태 세분화는 평가 커버리지 자체를 관측 가능한 지표로 만들려는 의도로 보입니다.

---

### 해결 방식 C. Google ADK (Python) — 프로덕션과 동일한 Runner/App에 eval 플러그인을 얹어 궤적을 생성하고, 중간 텍스트까지 judge에 전달

ADK는 "궤적을 *어떻게 만들어야* 평가가 의미 있는가"에서 출발합니다. 평가용 하니스가 프로덕션과 다른 설정으로 돌면, 그 궤적은 프로덕션 궤적이 아니기 때문입니다.

- **동작 흐름:**
  `_get_or_create_eval_session`: pinned `session_id`가 있으면 `get_session`으로 재사용하고, 없으면 `create_session` 후 `initial_session.events`를 깊은 복사·`mark_restored`해 append → `_build_eval_runner_kwargs`: app이 있으면 `app.model_copy(plugins + internal_eval_plugins, root_agent=대상)`, 없으면 `App.model_construct`로 래핑 → 실행 중 `_TURN_ENDING_FUNCTION_CALLS`로 턴 경계를 판정해 궤적 분할 → `InferenceStatus.FAILURE`는 not-evaluated 결과로 저장 → `include_intermediate_responses_in_final`이 켜져 있으면 도구 호출 전 텍스트까지 judge 프롬프트에 포함

- **핵심 구현 디테일:**
  - `_TURN_ENDING_FUNCTION_CALLS = {'finish_task', 'transfer_to_agent', 'task_completed'}`: 멀티에이전트 핸드오프(`transfer_to_agent`)를 턴 종료로 보므로, 서브에이전트로 넘어간 뒤의 행동이 이전 에이전트의 궤적에 섞이지 않습니다.
  - 평가 대상을 `root_agent=대상`으로 바꿔 끼우므로 **서브에이전트 단독 평가**가 가능합니다.
  - 기본 앱/사용자는 `('EvaluationGenerator', 'test_user_id')`이고, Live(오디오) 평가는 `_AUDIO_CHUNK_BYTES = 16000` 단위로 처리합니다.
  - `include_intermediate_responses_in_final: bool = False`: 처음에는 `RubricsBasedCriterion`에 추가됐다가(#5316), `BaseCriterion`으로 승격됐습니다(#5698).
  - 서버(`fast_api.py`)에는 EvalSets / EvalSetResults 매니저가 내장되어 있습니다.

- **실제 구현 코드:**
  - [evaluation_generator.py (L86-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L86-L93) — `_TURN_ENDING_FUNCTION_CALLS`
  - [evaluation_generator.py (L151-L181)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L151-L181) — `_get_or_create_eval_session`
  - [evaluation_generator.py (L190-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L190-L231) — `_build_eval_runner_kwargs`
  - [fast_api.py (L252-L265)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/cli/fast_api.py#L252-L265) — `create_eval_managers`

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: 평가와 프로덕션이 같은 실행 경로를 써서, 컨텍스트 캐시나 재개 설정 차이로 생기는 거짓 회귀를 줄입니다. copy 기반이라 사용자 App 인스턴스에 부작용이 없습니다. 사용자 시뮬레이터와 Live 드라이버로 멀티턴 궤적까지 다룹니다.
  - 단점: LLM-as-judge 지표는 비결정적이어서 threshold 설정에 의존합니다. 중간 응답 포함이 기본 off라, 지표가 무엇을 보고 있는지 사용자가 정확히 이해해야 합니다.
  - 적용 상황: 프롬프트나 모델을 바꿀 때 서브에이전트 단위로 도구 궤적과 최종 응답을 회귀 테스트해야 하는 경우.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_build_eval_runner_kwargs` docstring: *"the App's context_cache_config, resumability_config, and any other application-wide configuration participate in the eval run. The copy leaves the caller's App instance untouched"*
    - 주석: *"A pinned id may name a session the caller prepared, so reuse it instead of replacing it"*
    - PR #5316: *"From the user's perspective this is one continuous response. But the rubric evaluator only judges step 3."*
    - PR #3805: 추론 실패 시 `inferences=None` 접근으로 생기는 예외(#2729)를 defense-in-depth로 처리.
  - 🧠 **AI 코드 추론:** 평가를 별도 하니스가 아닌 **플러그인 주입**으로 구현해, 콜백·플러그인 체계가 관측과 평가의 공통 확장점이 되게 했습니다. `transfer_to_agent`를 턴 종료로 처리한 것은 멀티에이전트 핸드오프 궤적을 평가 단위로 정확히 끊기 위한 설계로 보입니다.

---

### 해결 방식 D. Langfuse — LLM-as-a-Judge와 코드 평가를 격리된 내부 환경에서 실행하는 이중 파이프라인

Langfuse는 궤적 *채점 알고리즘*보다 **트레이스 단위 평가를 비동기 파이프라인으로 안전하게 운영하는 문제**를 풉니다. 궤적 평가를 프로덕션에 붙이는 순간 생기는 "평가가 평가를 부르는" 재귀를 막는 것이 핵심입니다.

- **동작 흐름:**
  트레이스 ingestion 완료 → TraceUpsertQueue 발행 → `createEvalJobs()` 호출(TraceQueue / DatasetRunItemUpsert / CreateEvalQueue 세 소스 통합) → `isInternalEvalEnvironment()` 검사: `langfuse-` 접두사 환경이면 평가 잡 생성 차단 → `EvalTemplateType` 분기: LLM은 `executeLlmEvaluator()`, CODE는 코드 eval 디스패처(Local/Lambda) → `completeEvalExecution()` → `scoreRecordInsertSchema` 검증 → ClickHouse scores 테이블 기록 → 평가 실행 자체의 트레이스는 `createAiSdkTelemetryCapture()` → `publishInternalOtelSpans()` → 동일 ingestion 파이프라인

- **핵심 구현 디테일:**
  - 내부 환경 enum `LangfuseInternalTraceEnvironment.LLMJudge` / `.CodeEval`을 씁니다. 큐 메시지에 `isLangfuseInternal: true`가 전파되어, consumer가 내부 ingestion 스키마로 파싱하고 예약된 `langfuse-` 접두사를 보존합니다.
  - `JobTimeScope: 'NEW' | 'EXISTING'`으로 라이브 트레이스 평가와 과거 트레이스 배치 평가를 구분합니다. 새 궤적 지표를 도입할 때 과거 궤적에 소급 적용할 수 있습니다.
  - UI는 `isEvaluatorExecution`으로 LLMJudge/CodeEval 환경 관측에 evaluator 링크를 표시해, 평가 실행 트레이스를 사용자 트레이스와 구분합니다.

- **실제 구현 코드:**
  - [evalService.ts (L105-L156)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/features/evaluation/evalService.ts#L105-L156) — `createEvalJobs`
  - [telemetry.ts (L90-L128)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/llm/ai-sdk/telemetry.ts#L90-L128) — `createAiSdkTelemetryCapture`
  - [ObservationDetailViewHeader.tsx (L115-L127)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/traces/components/ObservationDetailView/components/ObservationDetailViewHeader/ObservationDetailViewHeader.tsx#L115-L127) — `isEvaluatorExecution`

- **장점 / 단점 / 적용하기 좋은 상황:**
  - 장점: judge 실행 트레이스도 같은 파이프라인으로 관측되므로 *평가 비용·지연*이 추적됩니다. LLM 평가와 CODE 평가가 스코어 저장과 재시도 경로를 공유합니다. 루프 방지가 환경 스키마 수준에서 강제됩니다.
  - 단점: TraceQueue 이후 비동기로 실행되므로 실시간 결과 확인에 지연이 있습니다. Lambda 디스패처는 콜드 스타트가 처리량에 영향을 줍니다. 궤적 특화 지표(루프 탐지 등)는 사용자가 템플릿으로 직접 만들어야 합니다.
  - 적용 상황: 프롬프트나 모델 변경 시 자동 회귀 감지가 필요한 프로덕션 파이프라인, 데이터셋 기반 실험.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - telemetry.ts L102-L104 주석: *"Safeguard: All internal traces must use LangfuseInternalTraceEnvironment enum values / This prevents infinite eval loops (user trace → eval → eval trace → another eval)"*
    - OtelIngestionProcessorConfig 주석(L136-L142): *"Marks Langfuse-internal telemetry (e.g. LLM-as-a-judge / prompt-experiment executions). Propagated through the ingestion queue … preserving the reserved langfuse- environment prefix"*
    - PR #13685: LLM judge만으로는 결정론적 로직(정규식, JSON 스키마 검증)을 평가할 수 없어 CODE 템플릿을 추가.
  - 🧠 **AI 코드 추론:** 평가 인프라 자체를 같은 관측성 도구로 모니터링하는 *자기 참조적 관측성* 패턴입니다. `isLangfuseInternal` 플래그 전파는 W3C TraceContext와 비슷한 메타데이터 전파 방식입니다.

---

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Phoenix: "스팬 즉시 평가"에서 "세션 궤적 평가"로

```mermaid
flowchart LR
  A["문제: 온라인 스팬 평가에 내구성 있는 조정 장치 없음, 세션 활동 시점 미추적"] --> B["PR #14460: leased cursor 워터마크와 멱등 작업 단위, fingerprint에 builtin 버전 포함"]
  B --> C["PR #14467: quiet delay 300s/10s, content_complete, evaluate-once"]
  C --> D["리뷰 후 last_activity_at와 evaluated_through 워터마크로 재작업, 수집 비용 최악 약 1%"]
  D --> E["PR #14501: SPAN/SESSION 공통 claim-to-terminal, root span 최대 1,000 트레이스 전사"]
  E --> F["남은 한계: 재평가와 revision fencing은 #14903, TRACE 타겟 미지원"]
```

- [PR #14460 — feat(online-eval): session eval queue](https://github.com/Arize-ai/phoenix/pull/14460)
  - 📌 **개발자 직접 근거:** leased cursor 워터마크와 멱등 작업 단위를 도입했습니다. builtin 구현 버전을 fingerprint에 포함했습니다. 세션 liveness 갱신은 savepoint로 격리해, 실패해도 스팬 삽입을 롤백하지 않습니다. `evaluation_delay_seconds`와 세션 작업 테이블은 #14467로 분리했습니다.
  - 🧠 **AI 코드 추론:** "평가 실패가 수집 실패로 번지지 않게 한다"는 원칙입니다. 평가 계층이 관측 계층의 가용성을 해치면 안 된다는 우선순위가 드러납니다.
- [PR #14467 — session evaluation sweep and evaluation-delay API](https://github.com/Arize-ai/phoenix/pull/14467)
  - 📌 **개발자 직접 근거:** 세션 단위 평가는 세션이 끝난 시점을 판단해야 하고, 부분 삭제된 세션은 평가하지 않아야 합니다. 이를 위해 기본 300초/최소 10초 quiet delay, `content_complete`, evaluate-once 계약을 채택했습니다. 리뷰 후 `last_activity_at`와 `evaluated_through` 워터마크 구조로 재작업했고, 수집 비용은 최악 약 1%로 벤치마크됐습니다. 필터나 샘플링이 있는 세션 기준은 스윕 대상에서 제외했습니다.
  - 🧠 **AI 코드 추론:** 수집 경로에 세션 활동 갱신을 넣는 비용을 정량화(약 1%)한 뒤에야 채택한 것은, 궤적 평가가 hot path에 부담을 준다는 우려를 데이터로 정리한 사례입니다.
- [PR #14501 — execute session evaluations](https://github.com/Arize-ai/phoenix/pull/14501)
  - 📌 **개발자 직접 근거:** SPAN과 SESSION이 같은 claim-to-terminal 수명주기를 공유합니다. 일시적 프로바이더 오류는 시도 횟수를 소모하지 않습니다. `TRANSCRIPT_TOO_LARGE` 등은 카운트하지 않는 결정적 상태로 처리합니다.
  - 🧠 **AI 코드 추론:** "판정 모델 장애"와 "평가 대상 결함"을 다른 실패로 분류한 것입니다. judge 프로바이더가 흔들려도 궤적 평가 커버리지가 무너지지 않게 합니다.

### 3-2. ADK: "judge가 보는 범위"를 둘러싼 두 번의 수정

```mermaid
flowchart LR
  A["Issue #2729: 추론 실패 시 inferences None 접근 예외"] --> B["PR #3805: FAILURE 필터와 not-evaluated 결과 저장"]
  C["문제: 도구 호출 전 계획 텍스트가 judge에 전달 안 됨"] --> D["PR #5316: RubricsBasedCriterion에 include_intermediate_responses_in_final"]
  D --> E["리뷰: get_text_from_content가 Invocation을 받도록 일반화"]
  E --> F["PR #5698: final_response_match_v2에서 플래그 무효 문제, BaseCriterion으로 승격"]
  F --> G["남은 한계: 기본값 false, 실패 케이스 재시도 없음"]
```

- [PR #3805 — Handle None inferences in eval results for issue #2729](https://github.com/google/adk-python/pull/3805)
  - 📌 **개발자 직접 근거:** `evaluate()`에서 FAILURE를 걸러 경고를 남기고 템플릿 `eval_case_result`를 저장합니다. `_build_not_evaluated_eval_case_result`로 안전장치를 한 겹 더 두는 defense-in-depth 방식이며, 리뷰 후 간결하게 정리됐습니다. 실패 케이스는 "평가되지 않음"으로만 기록되고 재시도하지 않습니다.
  - 🧠 **AI 코드 추론:** "궤적 생성 실패"를 "궤적이 나쁨(0점)"과 "궤적 생성 실패"를 "궤적이 나쁨(0점)"과 구분한 결정입니다. 추론이 실패한 케이스를 0점으로 집계하면 프로바이더 장애가 품질 회귀처럼 보입니다. 반대로 실패를 조용히 버리면 커버리지 손실이 드러나지 않습니다. not-evaluated 결과를 별도로 남기는 방식은 이 두 오류를 모두 피합니다. Phoenix의 `CONTENT_LOST`와 `ERROR` 상태 분리와 같은 계열의 판단입니다.

- PR #5316 — `RubricsBasedCriterion`에 `include_intermediate_responses_in_final` 추가
  - 📌 **개발자 직접 근거:**
    - PR 본문: *"From the user's perspective this is one continuous response. But the rubric evaluator only judges step 3."*
    - 리뷰 과정에서 `get_text_from_content`가 `Invocation` 단위 입력을 받도록 일반화됐습니다. 그래서 최종 응답과 중간 응답을 같은 경로로 추출할 수 있습니다.
  - 🧠 **AI 코드 추론:**
    - 기본값을 `False`로 둔 것은 기존 평가 결과와의 하위 호환을 지키려는 선택으로 보입니다.
    - 그 대가로 "계획 제시" 같은 과정형 루브릭을 쓰는 사용자는 이 플래그를 명시적으로 켜야 합니다. 켜지 않으면 루브릭이 계속 실패합니다.
- PR #5698 — 플래그를 `BaseCriterion`으로 승격
  - 📌 **개발자 직접 근거:** `final_response_match_v2` 같은 다른 지표에서는 이 플래그가 효과가 없었습니다. 이 문제를 해결하려고 `BaseCriterion`으로 끌어올렸습니다.
  - 🧠 **AI 코드 추론:** "judge가 궤적의 어디까지 보는가"를 지표별 옵션이 아닌 **평가 기준 공통 계약**으로 만든 것입니다. 앞으로 추가될 LLM 기반 지표도 같은 시야 설정을 상속합니다.

### 3-3. Langfuse: "평가가 평가를 부르는" 재귀 차단과 CODE 평가 추가

```mermaid
flowchart LR
  A["문제: judge 실행도 트레이스로 수집되면 다시 평가 대상이 됨"] --> B["LangfuseInternalTraceEnvironment enum 강제, langfuse- 접두사 예약"]
  B --> C["isLangfuseInternal 플래그를 ingestion 큐로 전파"]
  C --> D["createEvalJobs에서 isInternalEvalEnvironment 검사로 잡 생성 차단"]
  E["문제: LLM judge로는 정규식/JSON 스키마 같은 결정론적 검증 불가"] --> F["PR #13685: CODE 평가 템플릿, Local/Lambda 디스패처"]
  D --> G["LLM과 CODE가 completeEvalExecution, 스코어 저장 경로 공유"]
  F --> G
  G --> H["남은 한계: 비동기 지연, Lambda 콜드 스타트, 궤적 특화 지표는 사용자 정의"]
```

- PR #13685 — CODE 평가 템플릿 도입
  - 📌 **개발자 직접 근거:** LLM judge만으로는 정규식, JSON 스키마 검증 같은 결정론적 로직을 평가할 수 없다는 점이 도입 동기로 명시됐습니다.
  - 🧠 **AI 코드 추론:** DeepEval이 메트릭 *내부*에서 결정론적 모드를 우선한 것과 같은 방향입니다. Langfuse는 이를 *파이프라인 수준*의 실행 타입으로 풀었습니다. 그 결과 사용자는 루프 탐지 같은 궤적 규칙을 CODE 평가자로 직접 구현해 같은 스코어 저장소에 쌓을 수 있습니다.
- telemetry.ts 안전장치 주석
  - 📌 **개발자 직접 근거:** *"This prevents infinite eval loops (user trace → eval → eval trace → another eval)"* — [telemetry.ts (L90-L128)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/llm/ai-sdk/telemetry.ts#L90-L128)
  - 🧠 **AI 코드 추론:** 재귀 차단을 런타임 if문 하나에 맡기지 않았습니다. **환경 이름 스키마(enum + 예약 접두사)** 와 큐 메시지 플래그라는 두 겹으로 강제했습니다. 새로운 내부 실행 타입을 추가하는 개발자가 실수로 루프를 만들기 어렵게 하는 구조입니다.

### 3-4. 네 프로젝트를 관통하는 의사결정 패턴

```mermaid
flowchart LR
  A["궤적 생성 (ADK: 프로덕션 동일 Runner/App)"] --> B["결정론적 1차 게이트 (DeepEval LoopDetection, Langfuse CODE)"]
  B --> C["스텝/문서 단위 LLM 평가 (Phoenix Span/DocumentEvaluations)"]
  C --> D["세션 궤적 온라인 평가 (Phoenix quiet period)"]
  D --> E["평가 파이프라인 자체 관측과 격리 (Langfuse internal env)"]
  E -.회귀 원인 스텝 피드백.-> A
```

- 🧠 **AI 코드 추론:** 네 프로젝트의 PR 흐름에는 공통 원칙 세 가지가 보입니다.
  - ① **실패 분류의 세분화:** not-evaluated, `CONTENT_LOST`, 일시 오류 비소모가 여기에 해당합니다. "평가하지 못했다"와 "나쁘다"를 구분합니다.
  - ② **결정론 우선:** `_MODE_PREFERENCE`, CODE 템플릿이 여기에 해당합니다.
  - ③ **평가 계층이 관측·실행 계층을 해치지 않게 하는 격리:** savepoint, copy 기반 App, internal environment가 여기에 해당합니다.

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | DeepEval | Arize Phoenix | Google ADK (Python) | Langfuse |
|---|---|---|---|---|
| 해결하는 층위 | 궤적 **채점 알고리즘** | 평가 결과의 **부착 위치(키)와 온라인 스케줄링** | 평가용 궤적의 **생성 경로** | 평가 파이프라인의 **운영·격리·관측** |
| 평가 단위 | 트레이스(TRAJECTORY), 단일 턴, 멀티턴 | SPAN, 문서 position, SESSION (TRACE 실행 미지원) | Invocation(턴), 서브에이전트, 멀티턴 시뮬레이션 | 트레이스, 데이터셋 런 아이템 |
| 결정론적 평가 | `AgentLoopDetectionMetric` (LLM 불필요) | CODE/BUILTIN 평가자 | 도구 궤적 매칭 계열 지표 + LLM 지표 혼합 | CODE 템플릿 (PR #13685) |
| LLM judge 시야 제어 | `AgentJudge`가 카탈로그에서 평가기 선택, 결과 6,000자 상한 | 세션 hydration (root span 기반 전사, 최대 1,000 트레이스) | `include_intermediate_responses_in_final` (기본 False) | 템플릿 변수 매핑으로 사용자가 정의 |
| "궤적 완료" 정의 | 입력된 트레이스 전체 | quiet period 300s (최소 10s) + `content_complete` | `_TURN_ENDING_FUNCTION_CALLS` | 트레이스 ingestion 완료 후 큐 |
| 실패 분류 | 트레이스 없음 → 0.0 (계측 누락과 루프가 같은 점수) | 10종 `EvalWorkStatus` | FAILURE → not-evaluated | 내부 환경 차단, 재시도 경로 공유 |
| 비용·지연 | 결정론 메트릭은 0원·0ms에 가까움, AgentJudge는 다단계 LLM 호출 | 수집 경로 오버헤드 최악 약 1%, 세션은 최소 지연 존재 | 평가 = 실제 에이전트 실행이므로 프로덕션과 동일한 비용 | 비동기, Lambda 콜드 스타트 |
| 재현성 | 결정론 메트릭은 완전 재현, AgentJudge는 선택 조합이 변동 | fingerprint로 구성 변경 감지, evaluate-once | LLM 지표는 threshold 의존 | 템플릿 버전과 스코어 이력 |
| 대표 한계 | 패러프레이즈 루프 미탐, 라벨 충돌로 사이클 오탐 | 세션 재평가 미지원(#14903) | 중간 응답 포함 기본 off, 실패 재시도 없음 | 궤적 특화 지표는 사용자 구현 |
| 가장 잘 맞는 단계 | CI 회귀 게이트, 탐색적 평가 | 프로덕션 모니터링, RAG 스텝 진단 | 개발 중 회귀 테스트, 서브에이전트 단위 검증 | 프로덕션 자동 평가 운영, 실험 관리 |

### If-Then 아키텍처 선택 가이드

- **If** 매 PR마다 "같은 도구 반복·같은 생각 반복" 퇴행을 비용 없이 막고 싶다면
  **Then** DeepEval `AgentLoopDetectionMetric`을 CI 1차 게이트로 둡니다. 폴링처럼 정당한 반복이 있는 에이전트는 `check_tool_repetition`을 끄거나 해당 도구를 계측에서 분리합니다.
- **If** 정답은 맞는데 검색 근거가 엉터리인 케이스를 잡아야 한다면
  **Then** Phoenix `DocumentEvaluations`로 `(span_id, document_position)` 단위 relevance를 기록합니다. "최종 정답 ∧ 검색 relevance 낮음"을 별도 경보로 만듭니다.
- **If** 평가 하니스에서는 통과하는데 프로덕션에서만 궤적이 깨진다면
  **Then** ADK의 `_build_eval_runner_kwargs` 패턴을 따릅니다. 평가 실행이 프로덕션 App 설정(context cache, resumability, plugins)을 그대로 쓰게 하고, 평가 플러그인만 *주입*합니다.
- **If** 루브릭에 "계획을 먼저 제시했는가"처럼 *과정*을 묻는 항목이 있다면
  **Then** judge 입력에 중간 응답을 포함합니다. ADK라면 `include_intermediate_responses_in_final=True`입니다. 플래그가 실제로 해당 지표에 적용되는지(#5698 이전의 무효 문제)를 테스트로 확인합니다.
- **If** 대화형 세션 전체를 하나의 궤적으로 온라인 평가해야 한다면
  **Then** Phoenix 방식의 quiet period 기반 세션 평가를 씁니다. 지연 값은 실제 사용자 턴 간격의 분포(예: p95)보다 길게 잡습니다.
- **If** 프로덕션 트래픽에 LLM judge를 자동으로 붙인다면
  **Then** Langfuse처럼 judge 실행 트레이스를 예약된 환경으로 격리합니다. 평가 잡 생성 단계에서 내부 환경을 차단해 재귀 평가를 막습니다.
- **If** 아직 어떤 궤적 지표가 필요한지 모른다면
  **Then** DeepEval `AgentJudge`로 탐색합니다. 유효한 조합을 찾으면 **고정된 메트릭 목록으로 굳혀** 게이트에 넣습니다. 매 실행마다 평가기 선택이 바뀌는 상태를 게이트로 쓰면 안 됩니다.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**SRE 장애 분석 에이전트:** 알림 한 건을 받으면 에이전트가 `search_logs`, `query_metrics`, `get_deploy_history`, `search_runbook`(RAG) 도구를 조합해 원인 가설과 조치안을 냅니다. 1장의 증상이 실제로 관찰된 상태라고 가정합니다.
- 최종 답변 정확도 대시보드는 85%로 안정적입니다.
- 그런데 월간 LLM 비용이 40% 올랐습니다.
- 지난 두 번의 배포에서 "타임아웃으로 답변 없음" 케이스가 늘었습니다.
- 런북 검색 결과가 실제 답변에 쓰였는지 아무도 모릅니다.

평가 데이터셋은 과거 장애 티켓 300건으로 구성합니다. 각 건에 정답 원인, 정답 도구 경로(최소 경로), 정답 런북 문서 ID를 사람이 라벨링합니다. 별도로 프로덕션 세션 2주분을 온라인 평가 대상으로 둡니다.

### 5-2. 실험군 설계

| 실험군 | 구성 | 의도 |
|---|---|---|
| **A (Baseline)** | 최종 답변만 LLM judge로 채점 (정답 원인과 일치하는가) | 현재 상태. 궤적 정보 미사용 |
| **B (결정론 궤적 게이트)** | A + DeepEval `AgentLoopDetectionMetric` (기본 `threshold=0.5`, `repetition_threshold=3`, `similarity_threshold=0.85`) + 정답 도구 경로 대비 스텝 수 비율 | LLM 추가 비용 없이 루프·비효율을 잡을 수 있는가 |
| **C (스텝 단위 LLM 평가)** | A + Phoenix `SpanEvaluations`(도구 선택 적절성)·`DocumentEvaluations`(런북 relevance) + 중간 응답 포함 루브릭 judge | "잘못된 근거로 맞힌 답"과 "잘못된 도구 선택"을 잡을 수 있는가 |
| **D (하이브리드)** | ADK 방식의 프로덕션 동일 실행 경로로 궤적 생성 → B를 1차 게이트로 실행(실패 시 LLM 평가 생략) → 통과 건만 C의 스텝 단위 judge → 프로덕션은 세션 quiet period 온라인 평가 + judge 트레이스 내부 환경 격리(Langfuse 패턴) | 비용 대비 탐지력을 최대화하고 운영 안전성을 확보 |

### 5-3. 측정 지표

- **Lucky success 탐지율:** 최종 답변은 정답이지만 사람이 "궤적 불량"으로 라벨링한 케이스 중, 각 실험군이 실패로 판정한 비율. 궤적 불량은 루프, 근거 부재, 불필요한 도구 호출을 말합니다.
- **오탐률(False Positive Rate):** 사람이 "정상 궤적"으로 라벨링한 케이스를 실패로 판정한 비율. 특히 폴링성 재조회(`query_metrics`를 시간 범위만 바꿔 반복)를 따로 집계합니다.
- **정답당 비용(Cost per Correct Answer):** 에이전트 실행 비용과 평가 비용을 합산합니다. 평가 비용은 judge 트레이스를 내부 환경으로 분리해 따로 측정합니다.
- **회귀 위치 특정 시간(MTTL, Mean Time To Localize):** 의도적으로 주입한 회귀를 엔지니어가 원인 스텝까지 찾아가는 데 걸린 시간. 주입 회귀는 프롬프트에서 런북 검색 지시를 삭제하거나, 도구 설명을 모호하게 바꾸는 방식입니다.
- **평가 재현성:** 같은 300건을 3회 반복 평가했을 때 통과/실패 판정이 바뀐 비율.
- **온라인 평가 커버리지:** 전체 세션 대비 DONE 비율. `SAMPLED_OUT` / `CONTENT_LOST` / `ERROR`의 분포도 함께 봅니다.

### 5-4. 검증 가설

- **H1:** B는 A 대비 lucky success 탐지율을 크게 높입니다. 특히 비용 폭증 원인인 도구 반복 케이스에서 그렇습니다. 평가 비용 증가는 사실상 0이고, 재현성은 100%입니다.
  - 반증 조건: 폴링성 정상 반복의 오탐률이 10%를 넘으면, B를 단독 게이트로 쓸 수 없습니다.
- **H2:** C는 "근거 없는 정답"(런북 relevance 낮음 ∧ 최종 정답) 탐지에서 B보다 우월합니다. 대신 평가 비용이 에이전트 실행 비용의 상당 비율까지 올라가고, 재현성이 떨어집니다.
- **H3:** D는 B 게이트로 명백한 실패를 먼저 걸러내 LLM judge 호출 수를 줄입니다. 그 결과 C와 비슷한 탐지율을 더 낮은 평가 비용으로 달성합니다. MTTL은 스팬 키 기반 조회 덕분에 A 대비 크게 줄어듭니다.
- **H4:** 평가 실행 경로를 프로덕션과 맞추면(D의 ADK 패턴) "평가에서는 통과, 프로덕션에서는 실패"하는 불일치 케이스가 줄어듭니다. 대조군은 별도 하니스입니다.
- **판정 규칙:** 1순위는 lucky success 탐지율과 오탐률의 균형(F1)입니다. 2순위는 정답당 비용, 3순위는 MTTL입니다. D가 C 대비 F1 손실 5%p 이내에서 비용을 의미 있게 줄이면 D를 채택합니다.

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **정당한 반복 vs 루프:** 배포 상태 폴링, 페이지네이션, 재시도는 동일한 `(name, args)` 반복으로 보일 수 있습니다. DeepEval 신호 1은 이를 구분하지 못합니다. 신호를 끄거나, 도구 인자에 커서·타임스탬프를 포함시켜 "같은 호출"이 되지 않게 계측해야 합니다.
  - 🧠 **AI 코드 추론:** 신호별 on/off 플래그가 있다는 것은 이런 정당한 반복이 실제로 존재한다는 전제로 보입니다.
- **계측 누락과 실제 실패의 혼동:** 트레이스가 없으면 `AgentLoopDetectionMetric`은 0.0을 반환합니다. 계측 SDK 버전 업이나 샘플링으로 트레이스가 빠지면, 품질 회귀로 오인될 수 있습니다.
  - 📌 **개발자 직접 근거:** 사유 문자열 `'No trace data found'`.
  - 대책: 게이트에서 이 사유를 따로 집계합니다.
- **끝나지 않는 세션 / 재개되는 세션:** quiet period가 지난 뒤 사용자가 돌아와 대화를 이어 가면, Phoenix v1의 evaluate-once 정책 때문에 후반 궤적이 평가되지 않습니다.
  - 📌 **개발자 직접 근거:** 재평가와 revision fencing은 #14903로 이연됐습니다.
- **긴 궤적의 잘림:** AgentJudge의 결과 상한(6,000자), Phoenix 세션 전사의 트레이스 상한(1,000), `TRANSCRIPT_TOO_LARGE` 상태 때문에 장기 실행 에이전트의 후반부가 judge 시야 밖으로 밀려날 수 있습니다. "후반에 생긴 루프"가 가장 놓치기 쉬운 패턴이 됩니다.
- **멀티에이전트 경계의 책임 소재:** ADK는 `transfer_to_agent`를 턴 종료로 처리합니다. 따라서 서브에이전트가 잘못 수행한 경우, 이를 "잘못된 위임"(부모 책임)과 "잘못된 수행"(자식 책임)으로 나누려면 두 궤적을 모두 평가해야 합니다. 이 연결은 사용자가 설계해야 합니다.

### 6-2. 프로덕션 체크리스트

1. **실패 분류 분리:** 평가 결과 스키마를 "평가 불가"와 "평가 결과 나쁨"으로 나눠 저장하고 있습니까? 평가 불가에는 트레이스 누락, judge 프로바이더 오류, 전사 초과가 포함됩니다. 대시보드의 품질 지표 분모에서 평가 불가 건을 제외하고, 커버리지 지표로 따로 노출해야 합니다.
2. **실행 경로 동일성:** 평가 시 에이전트가 프로덕션과 같은 App 설정(플러그인, 캐시, 재개 설정)을 쓰고, 평가 전용 플러그인만 추가 주입되는지 확인합니까? 별도 하니스라면 설정 diff를 CI에서 검사합니다.
3. **judge 시야 명세:** 각 LLM 지표가 *무엇을 입력으로 받는지* 문서화하고 테스트하고 있습니까? 최종 텍스트만 받는지, 중간 응답을 포함하는지, 도구 결과를 포함하는지를 정해야 합니다. 과정형 루브릭인데 중간 응답이 빠져 있다면, 그 지표는 항상 실패하는 가짜 신호입니다.
4. **재귀 평가 차단:** judge·평가기 실행 트레이스가 별도 환경이나 태그로 수집되고, 평가 잡 생성 단계에서 제외됩니까? 평가 비용은 이 분리된 트레이스로 따로 추적합니까?
5. **게이트 고정성:** CI 회귀 게이트에 들어가는 평가기 조합과 threshold가 버전 고정되어 있습니까? AgentJudge 같은 동적 선택기는 탐색 용도로만 씁니다. 평가자 구현이 바뀌었을 때 과거 결과와 비교 가능한지도 fingerprint나 버전 태그로 관리해야 합니다.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "궤적 평가가 중요하다면, 정답 도구 경로(golden trajectory)와 exact match로 비교하면 되지 않나요?"

- **모범 사고 흐름:**
  - exact match는 재현성이 높고 비용이 0이라는 장점이 분명합니다. 하지만 에이전트 경로에는 **정당한 다양성**이 있습니다. 로그를 먼저 보든 메트릭을 먼저 보든 둘 다 합리적일 수 있습니다. exact match는 이런 경로를 회귀로 오탐해 모델 개선을 막습니다.
  - 그래서 "무엇이 틀렸다고 확실히 말할 수 있는가"를 기준으로 층을 나눕니다.
    - ① 명백한 퇴행(동일 호출 반복, 사이클, 추론 정체)은 golden 없이도 결정론적으로 잡힙니다. DeepEval 루프 탐지가 여기에 해당합니다.
    - ② 필수 도구 포함 여부나 금지 도구 미사용은 집합/순서 제약으로 검사합니다.
    - ③ 경로의 *적절성*처럼 판단이 필요한 부분만 LLM judge에 맡깁니다.
  - 트레이드오프: golden 엄격도를 높이면 재현성은 오르지만 오탐이 늘고, 낮추면 반대가 됩니다. 저라면 exact match는 결제·삭제처럼 *순서가 안전성과 직결되는 고위험 경로*에만 씁니다.

### Q2. "LLM judge에 전체 궤적을 다 넣으면 가장 정확하지 않나요? 왜 굳이 잘라서 봅니까?"

- **모범 사고 흐름:**
  - 전체 궤적을 넣으면 세 가지 문제가 생깁니다.
    - 비용이 궤적 길이에 비례합니다.
    - 긴 컨텍스트에서 judge의 주의가 분산됩니다.
    - 컨텍스트 한도에 걸리면 *조용히* 잘리거나 실패합니다.
  - 그래서 DeepEval AgentJudge는 결과 크기에 상한을 두었습니다. Phoenix는 루트 스팬 중심으로 전사를 구성하고, 초과 시 `TRANSCRIPT_TOO_LARGE`라는 *명시적 상태*로 남깁니다. 잘림 자체를 관측 가능하게 만든 것이 핵심입니다.
  - 반대로 너무 적게 보여 주는 실패도 있습니다. ADK #5316이 그 사례입니다. 최종 텍스트만 보여 주면 과정형 루브릭이 체계적으로 실패합니다.
  - 결론: judge 입력은 **루브릭이 묻는 범위와 정확히 일치**해야 합니다. 스텝 적절성은 스팬 단위로, 세션 목표 달성은 요약된 전사로, 근거 품질은 문서 position 단위로 나눠 평가합니다. 각각을 같은 키(`span_id` 등)로 조인하는 설계가 정확도와 비용을 동시에 잡습니다.

### Q3. "온라인 세션 평가에서 '세션이 끝났다'는 것은 어떻게 판단합니까? quiet period를 짧게 잡으면 안 되나요?"

- **모범 사고 흐름:**
  - 대화형 에이전트에는 명시적 종료 신호가 없는 경우가 대부분입니다. 그래서 Phoenix는 "일정 시간 새 스팬이 없으면 완료"라는 휴리스틱을 씁니다. 기본값은 300초, 하한은 10초입니다.
  - 짧게 잡으면 평가 결과는 빨리 나오지만, 미완료 궤적을 평가하게 됩니다. evaluate-once 정책과 결합하면 *영구적으로 잘못된 점수*가 남습니다. 길게 잡으면 정확해지지만 피드백이 늦고, 대기 중인 작업 상태가 늘어납니다.
  - 실무 판단:
    - delay는 실제 사용자 턴 간격 분포의 상위 분위수를 근거로 정합니다.
    - 명시적 종료 이벤트(ADK의 `finish_task`, `task_completed` 같은 턴 종료 호출이나 UI의 "해결됨" 버튼)가 있으면 그것을 우선 신호로 씁니다.
    - quiet period는 폴백으로 둡니다.
  - 또 하나: 세션 활동 갱신을 수집 경로(hot path)에 넣는 비용을 반드시 측정해야 합니다. Phoenix가 최악 약 1% 오버헤드를 벤치마크한 뒤 채택한 이유이고, 평가가 관측 가용성을 해치면 본말전도이기 때문입니다.

### Q4. "프로덕션 트래픽 전체에 LLM-as-judge를 돌리면 비용이 감당되나요? 어떻게 설계하겠습니까?"

- **모범 사고 흐름:**
  - 전수 LLM 평가는 대부분의 서비스에서 에이전트 실행 비용에 버금가는 부담이 됩니다. 그래서 **계단식(cascade) 설계**를 씁니다.
    - ① 결정론적 평가를 전수 실행합니다. 루프 탐지, 스키마 검증, 금지 도구 검사가 여기에 해당하며, Langfuse CODE 평가자나 DeepEval 결정론 메트릭처럼 비용이 거의 0입니다.
    - ② 1단계에서 의심 신호가 나온 건, 그리고 무작위 샘플만 LLM judge로 보냅니다.
    - ③ 샘플링으로 제외된 건은 `SAMPLED_OUT`처럼 상태로 남겨, 통계적 대표성을 계산할 수 있게 합니다.
  - 운영 안전장치:
    - judge 실행 트레이스를 내부 환경으로 격리해, 평가의 평가가 일어나는 재귀를 막습니다. 동시에 평가 비용을 따로 집계합니다(Langfuse 패턴).
    - judge 프로바이더의 일시 장애가 재시도 예산을 갉아먹지 않게 분류합니다(Phoenix #14501).
  - 트레이드오프: 의심 신호 기반 라우팅은 "결정론 신호에 안 걸리는 실패"(패러프레이즈 루프, 근거 없는 정답)에 대한 커버리지를 낮춥니다. 그래서 무작위 샘플 비율을 0으로 두지 않습니다. 샘플에서 발견된 새 실패 유형을 결정론 규칙으로 승격하는 피드백 루프를 만듭니다. 이 루프가 장기적으로 평가 비용을 낮추면서 탐지 범위를 넓히는 핵심입니다.
