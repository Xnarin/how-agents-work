---
repo_id: "deepeval"
title: "DeepEval"
github: "confident-ai/deepeval"
commit_sha: "3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7"
chapters: ["11", "10"]
---

# DeepEval 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [confident-ai/deepeval](https://github.com/confident-ai/deepeval)
- **분석 기준 커밋:** [`3b6a94b1a5e8`](https://github.com/confident-ai/deepeval/tree/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7)

## 핵심 아키텍처 요약
DeepEval은 `LLMTestCase`/`ConversationalTestCase`를 입력으로 받아 `BaseMetric.measure()`/`a_measure()`가 점수(score), 사유(reason), 성공 여부(success)를 계산하는 메트릭 중심 평가 프레임워크입니다. 각 메트릭은 `prepare_measure`로 필수 파라미터를 검증합니다. 이후 `eval_mode`(LLM, HYBRID, SYSTEM_ONE, DETERMINISTIC 등)에 따라 LLM-as-judge 구조화 출력(`generate_with_schema_and_extract`)이나 결정론적 알고리즘으로 채점하고, `threshold`/`strict_mode`로 통과 여부를 판정합니다. 메트릭은 `evaluator_info`(EvaluatorInfo)로 자신의 용도, 회피 조건, 대상(SINGLE_TURN/TRAJECTORY/MULTI_TURN)을 서술해 시맨틱 레이어 카탈로그를 이룹니다. 상위 계층의 `AgentJudge`는 이 카탈로그를 검색해 자연어 요청에 맞는 평가기를 스스로 골라 실행합니다. RAG 영역에서는 claim-truth 분해 기반 Faithfulness, 인용 오귀속을 잡는 CitationFaithfulness, 멀티턴 슬라이딩 윈도우 TurnFaithfulness를 제공합니다. 에이전트 영역에서는 `@observe` 트레이스(`_trace_dict`)를 분석하는 궤적 메트릭을 제공합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `AgentJudge` | 자연어 평가 요청을 받아 고정된 소수의 도구(테스트케이스 읽기, 평가기 카탈로그 검색·설명·실행)로 적절한 평가기를 선택·실행하는 Agent-as-a-judge | [agent_judge.py](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py) |
| `AgentLoopDetectionMetric` | 트레이스에서 도구 호출 반복, 추론 정체, 호출 그래프 사이클을 LLM 없이 결정론적으로 탐지 | [agent_loop_detection.py](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py) |
| `FaithfulnessMetric` | retrieval_context에서 truths, actual_output에서 claims를 추출한 뒤 claim별 모순 여부를 판정하는 RAG 근거성 메트릭 | [faithfulness.py](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/faithfulness/faithfulness.py) |
| `CitationFaithfulnessMetric` | 답변의 [N] 인용 마커가 실제로 해당 claim을 뒷받침하는 passage를 가리키는지 이진 판정 | [citation_faithfulness.py](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/community/citation_faithfulness/citation_faithfulness.py) |
| `TurnFaithfulnessMetric` | 대화의 각 어시스턴트 턴을 해당 상호작용의 retrieval_context와 비교해 슬라이딩 윈도우 단위로 근거성을 평균 | [turn_faithfulness.py](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py) |
| `ExploitToolAgentMetric 등 Red Team 메트릭` | 턴 전체의 tools_called와 retrieval_context를 모아 에이전트의 도구 악용·드리프트를 LLM judge로 이진 채점 | [exploit_tool_agent.py](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/red_team/_metrics/exploit_tool_agent/exploit_tool_agent.py) |

## 추출된 핵심 메커니즘

### [Ch.11] 자연어 요청만으로 평가기를 스스로 고르는 Agent-as-a-judge
사용자가 'retrieval이 충분히 좋은지 평가하라'처럼 평이한 문장만 주면, 판정 에이전트가 테스트케이스 종류에 맞는 평가기를 고릅니다. 테스트케이스 종류는 단일 턴, 트레이스가 붙은 궤적, 대화 중 하나이며, 평가기 선택에는 `deepeval.semantic_layer.evaluator` 카탈로그를 씁니다. 평가기마다 도구를 하나씩 두지 않고 '읽기·검색·설명·실행'의 고정 도구 세트만 사용합니다. 모델이 네이티브 tool calling을 지원하지 않으면 매 단계를 structured-output 호출로 대체합니다.

**동작 흐름:**
- 입력 테스트케이스 타입 판별(ConversationalTestCase → MULTI_TURN, trace가 붙은 LLMTestCase → TRAJECTORY, 그 외 → SINGLE_TURN)
- → 에이전트가 테스트케이스를 읽고 `list_evaluators`/`describe_evaluator`로 카탈로그를 검색·조회
- → `CatalogEntry`(evaluator_class, eval_mode, arguments)를 만들되 `_JUDGE_SET_ARGUMENTS`에 속한 인자(model, threshold, strict_mode 등)는 judge가 직접 설정
- → 실행 가능한 eval mode가 여럿이면 `_MODE_PREFERENCE`(DETERMINISTIC → LLM → HYBRID → SYSTEM_ONE → DECISION_MODEL) 순으로 선택
- → 도구 결과를 `_MAX_RESULT_CHARS`/`_MAX_FIELD_CHARS`로 잘라 프롬프트에 누적
- → `give_verdict` 도구(`_FORCE_VERDICT`)로 최종 판정을 내리고 `AgentJudgeRun`에 score, reason, steps, checks 기록

**핵심 파라미터/상수:** `_MAX_RESULT_CHARS = 6000`, `_MAX_FIELD_CHARS = 2000`, `_MAX_PAGE_CHARS = 4500`, `_MAX_QUERY_ROWS = 25`, `_MAX_FLAGGED = 20`, `_VERDICT_TOOL = 'give_verdict'`, `_QUERY_OPS = ['=', '!=', '<', '<=', '>', '>=', 'contains']`

**실제 구현 코드:**
- [agent_judge.py (L1-L20)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L1-L20) — `module docstring`: Agent-as-a-judge 개념, 고정 도구 세트, tool calling 폴백 설명
- [agent_judge.py (L108-L176)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L108-L176) — `_MAX_RESULT_CHARS, _JUDGE_SET_ARGUMENTS, _TARGET_DESCRIPTIONS, _MODE_PREFERENCE`: 결과 크기 상한, judge 전용 인자, 대상 타입 설명, eval mode 우선순위
- [agent_judge.py (L179-L222)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L179-L222) — `JudgeTool, ArgumentSpec, CatalogEntry, AgentJudgeRun`: 도구, 인자 변환, 카탈로그 항목, 실행 결과 데이터 구조

- 📌 **개발자 직접 근거:** agent_judge.py docstring(L1-L20): 'It is a higher-level way to evaluate than picking metrics yourself' 및 'The agent works through a small, fixed set of tools rather than one tool per evaluator' / agent_judge.py 주석(L128-L129): 'Keep each tool result ... small enough that a long run still fits in the judge's prompt.' / agent_judge.py 주석(L168-L169): 'the judge prefers the one the user set globally, then this order: no model first, then the judge's own LLM.'
- 🧠 **AI 코드 추론:** 평가기마다 도구를 하나씩 두지 않고 카탈로그 검색 방식을 택해, 평가기 수가 늘어도 도구 스키마 크기가 일정하도록 설계한 것으로 보입니다. / threshold, strict_mode 등을 에이전트에게 숨긴 것은 판정 에이전트가 통과 기준을 조작하지 못하게 해 회귀 게이트의 일관성을 지키려는 의도로 추정됩니다.

### [Ch.11] 트레이스 기반 결정론적 에이전트 루프 탐지(도구 반복, 추론 정체, 호출 사이클)
`@observe`로 수집한 `_trace_dict`를 재귀 순회해 tool/llm span을 분리합니다. 이어서 세 개의 독립 신호를 계산해 0(심각한 루프)~1(정상) 사이의 가중 점수로 결합합니다. 세 신호는 동일 (name, args) 도구 호출 횟수, 연속 LLM 출력의 bigram Jaccard와 SequenceMatcher 중 최댓값, 그리고 `type:name:input_hash` 라벨에 대한 DFS 사이클 탐지입니다. LLM이나 API 키 없이 동작합니다.

**동작 흐름:**
- `_calculate_metric` 진입: `_trace_dict`가 None이면 score 0.0과 'No trace data found' 사유 반환
- → `_extract_all_spans`로 children 트리를 재귀 순회해 type=='tool'/'llm' span 분리
- → `_score_tool_repetition`(repetition_threshold 기준), `_score_reasoning_stagnation`(similarity_threshold, `_STOP_WORDS` 제거), `_score_call_graph_cycles` 순으로 각 신호 계산
- → `score_breakdown` 기록 후 `_combine_scores`로 결합
- → strict_mode에서 threshold 미달이면 0.0 처리
- → 1.0 미만인 신호의 사유만 모아 reason 생성

**핵심 파라미터/상수:** `repetition_threshold = 3 (docstring 기준: 이 값에서 신호 점수 0.5, 2배에서 0.0)`, `similarity_threshold = 0.85`, `threshold = 0.5`, `check_tool_repetition / check_reasoning_stagnation / check_call_graph_cycles = True`, `eval_modes=[EvaluatorEvalMode.DETERMINISTIC], requires_trace = True`

**실제 구현 코드:**
- [agent_loop_detection.py (L21-L69)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L21-L69) — `_STOP_WORDS`: Jaccard 유사도를 부풀리는 상투어 제거 목록
- [agent_loop_detection.py (L72-L119)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L72-L119) — `AgentLoopDetectionMetric docstring`: 세 신호, 설계 결정(결정론적, model 파라미터 없음), 한계
- [agent_loop_detection.py (L121-L171)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L121-L171) — `evaluator_info, __init__`: TRAJECTORY 대상, DETERMINISTIC 모드, 임계값 기본값
- [agent_loop_detection.py (L235-L316)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_loop_detection/agent_loop_detection.py#L235-L316) — `_calculate_metric, _extract_all_spans`: span 추출, 신호별 계산, 점수 결합, 사유 생성

- 📌 **개발자 직접 근거:** agent_loop_detection.py docstring(L99-L101): 'Fully deterministic — no LLM / API key required. This is intentional: the metric is designed to run in production pipelines at zero cost and zero latency.' / agent_loop_detection.py docstring(L84-L88): bigram Jaccard와 SequenceMatcher의 최댓값을 취해 단어 순서만 바뀐 정체도 잡고, stop word로 boilerplate의 점수 부풀림을 막는다고 명시 / agent_loop_detection.py docstring(L109-L118): span UUID 부재로 인한 사이클 오탐과 의미적 정체 미탐 한계, LLM judge 모드를 향후 옵션으로 언급
- 🧠 **AI 코드 추론:** 세 신호를 개별적으로 켜고 끌 수 있게 해 도메인에 따라 정당한 반복 호출(예: 폴링)이 있는 에이전트에서 오탐을 줄이도록 한 것으로 보입니다. / 트레이스가 없을 때 0점으로 처리하는 것은 '계측 누락도 실패'로 간주하는 보수적 선택입니다.

### [Ch.10] Truths/Claims 분해 후 claim별 모순 판정으로 RAG 환각 측정
`FaithfulnessMetric`은 retrieval_context에서 사실(truths)을, actual_output에서 주장(claims)을 각각 LLM으로 추출합니다. 이후 claim마다 verdict를 생성해 모순되지 않는 claim의 비율을 점수로 삼습니다. 비동기 모드에서는 truths와 claims 추출을 `asyncio.gather`로 병렬 실행합니다. SYSTEM_ONE 모드가 설정되면 `run_system_one_eval`이 먼저 전체 평가를 대체합니다.

**동작 흐름:**
- `prepare_measure`로 INPUT/ACTUAL_OUTPUT/RETRIEVAL_CONTEXT 검증
- → `a_run_system_one_eval`이 처리하면 즉시 반환
- → `retrieval_context_to_strings` 변환
- → `asyncio.gather(_a_generate_truths, _a_generate_claims)`로 병렬 추출
- → `_a_generate_verdicts`로 claim별 판정
- → `_calculate_score` → `_a_generate_reason` → `is_successful`
- → `construct_verbose_logs`에 Truths/Claims/Verdicts 기록

**핵심 파라미터/상수:** `threshold = 0.5`, `truths_extraction_limit = None (음수는 max(...,0)으로 보정)`, `penalize_ambiguous_claims = False`, `eval_modes = [LLM, HYBRID, SYSTEM_ONE]`

**실제 구현 코드:**
- [faithfulness.py (L50-L56)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/faithfulness/faithfulness.py#L50-L56) — `_faithfulness_truths_limit_phrase`: truths 추출 개수 제한 문구를 프롬프트에 주입
- [faithfulness.py (L76-L101)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/faithfulness/faithfulness.py#L76-L101) — `FaithfulnessMetric.evaluator_info`: 용도, 회피 조건, GROUNDING 관심사, 점수 의미 서술
- [faithfulness.py (L193-L228)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/faithfulness/faithfulness.py#L193-L228) — `a_measure`: truths/claims 병렬 추출 → verdict → score 파이프라인

- 📌 **개발자 직접 근거:** faithfulness.py evaluator_info(L100): 'claims the context does not mention are not penalized.' / faithfulness.py evaluator_info(L88-L91): retrieval_context가 없으면 hallucination, 검색 품질 판단에는 contextual_precision/recall/relevancy를 쓰라고 명시
- 🧠 **AI 코드 추론:** '모순 여부'만 보는 관대한 정의는 정상적인 일반 상식 보충을 환각으로 오판하지 않기 위한 트레이드오프로 보입니다. / 검색 품질(Contextual 계열)과 생성 근거성(Faithfulness)을 분리한 것은 RAG 실패 원인을 검색 단계와 생성 단계로 나눠 진단하게 하려는 설계입니다.

### [Ch.10] 번호 매긴 passage로 인용 오귀속(misattribution)을 잡는 CitationFaithfulness
retrieval_context를 [1], [2]... 로 번호 매겨 judge에 제시합니다. 답변의 각 [N] 마커가 붙은 claim을 passage N이 실제로 뒷받침하는지 검사합니다. 다른 passage가 그 claim을 지지하더라도 잘못된 번호를 인용했다면 unfaithful로 판정하는 이진(1.0/0.0) 메트릭입니다. SYSTEM_ONE 경로의 가중 평균 점수는 0.5 기준으로 반올림해 이진 판정과 일치시킵니다.

**동작 흐름:**
- `CitationFaithfulnessTemplate.number_passages`로 '[i] passage' 형식 생성
- → `generate_verdict` 프롬프트로 'faithful'/'unfaithful' 판정과 한 문장 reasoning을 받는 JSON 요청
- → `_calculate_score`: faithful이면 1.0, 아니면 0.0
- → SYSTEM_ONE 경로는 `_experimental_system_one_questions`(인용 정확성 문항 weight 2)로 채점
- → `_round_system_one_score`에서 raw >= 0.5이면 1.0으로 반올림하고 사유에 반올림 내역 추가

**핵심 파라미터/상수:** `threshold = 1.0 (faithful만 통과)`, `SYSTEM_ONE 반올림 기준 raw >= 0.5`, `인용 정확성 noul 문항 weight = 2`

**실제 구현 코드:**
- [citation_faithfulness.py (L35-L60)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/community/citation_faithfulness/citation_faithfulness.py#L35-L60) — `CitationFaithfulnessMetric`: FaithfulnessMetric과의 차이와 필수 파라미터 정의
- [citation_faithfulness.py (L159-L167)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/community/citation_faithfulness/citation_faithfulness.py#L159-L167) — `_build_prompt`: 번호 매긴 passage로 판정 프롬프트 구성
- [citation_faithfulness.py (L263-L281)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/community/citation_faithfulness/citation_faithfulness.py#L263-L281) — `_round_system_one_score, _calculate_score`: 가중 평균을 이진 점수로 반올림, strict_mode 처리
- [template.py (L4-L53)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/community/citation_faithfulness/template.py#L4-L53) — `CitationFaithfulnessTemplate.generate_verdict`: FAITHFUL/UNFAITHFUL 정의와 오귀속 예시가 담긴 프롬프트
- [template.py (L75-L91)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/community/citation_faithfulness/template.py#L75-L91) — `_experimental_system_one_questions`: 인용 정확성(weight 2), claim 근거성, 인용 비율 점수 문항

- 📌 **개발자 직접 근거:** citation_faithfulness.py docstring(L42-L45): 'This is stricter than FaithfulnessMetric ... additionally catches misattribution: a claim cited to passage [A] that does not support it, even when another passage [B] in the context would.' / citation_faithfulness.py docstring(L264-L265): 'Jev's score is a weighted mean; this metric is pass/fail, so it is rounded onto the same 1.0 / 0.0 the LLM verdict gives.'
- 🧠 **AI 코드 추론:** SYSTEM_ONE 문항에서 인용 정확성에 weight 2를 준 것은 이 메트릭의 핵심 관심사가 귀속 정확성임을 점수 구조에 반영한 것입니다. / 평가 모드와 무관하게 점수 공간을 1.0/0.0으로 통일해, 모드를 바꿔도 회귀 비교의 의미가 유지되도록 했습니다.

### [Ch.10] 멀티턴 RAG 챗봇의 턴별 근거성을 슬라이딩 윈도우로 평가
`TurnFaithfulnessMetric`은 대화를 `get_unit_interactions`로 사용자-어시스턴트 상호작용 단위로 나눕니다. 이를 `get_turns_in_sliding_window(window_size)`로 묶은 뒤, 각 윈도우에서 어시스턴트 응답이 해당 상호작용의 retrieval_context에 근거하는지 점수를 냅니다. 이렇게 얻은 점수를 대화 전체에 걸쳐 평균합니다. 비동기 모드에서는 윈도우별 평가를 태스크로 병렬 실행합니다.

**동작 흐름:**
- `prepare_measure`로 ROLE/CONTENT/RETRIEVAL_CONTEXT 검증
- → SYSTEM_ONE 경로가 처리하면 즉시 반환
- → `get_unit_interactions(test_case.turns)`
- → `get_turns_in_sliding_window(unit_interactions, window_size)`로 윈도우 생성
- → 윈도우별 `_a_get_faithfulness_scores` 태스크 생성 후 병렬 실행
- → `_calculate_score(scores)`로 평균 → reason과 verbose 로그 생성

**핵심 파라미터/상수:** `window_size = 10`, `threshold = 0.5`, `truths_extraction_limit = None`, `penalize_ambiguous_claims = False`, `targets = [EvaluatorTarget.MULTI_TURN]`

**실제 구현 코드:**
- [turn_faithfulness.py (L66-L91)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py#L66-L91) — `TurnFaithfulnessMetric.evaluator_info`: 멀티턴 RAG 근거성 용도와 대안 메트릭 안내
- [turn_faithfulness.py (L93-L135)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py#L93-L135) — `__init__`: window_size, truths_extraction_limit 등 설정
- [turn_faithfulness.py (L188-L221)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py#L188-L221) — `a_measure`: 상호작용 분할 → 슬라이딩 윈도우 → 병렬 점수 계산

- 📌 **개발자 직접 근거:** turn_faithfulness.py evaluator_info(L73-L80): 각 어시스턴트 응답의 claim 중 해당 상호작용 retrieval_context가 뒷받침하는 비율을 대화 전체로 평균하며, 단일 입출력이면 faithfulness를 쓰라고 명시
- 🧠 **AI 코드 추론:** 슬라이딩 윈도우는 앞선 턴의 맥락을 일부 포함하면서도 judge 프롬프트 길이를 제한하기 위한 절충으로 보입니다. / 단일 턴 Faithfulness와 동일한 truths/claims 스키마를 재사용해, 싱글턴과 멀티턴 평가 결과의 해석을 일관되게 유지합니다.
