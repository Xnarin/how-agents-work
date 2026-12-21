---
chapter: "11"
chapter_title: "Evaluation"
problem_id: "11-02"
title: "비결정적 에이전트 출력을 자동 채점하고 프롬프트/모델 변경 시 회귀를 막는다"
repos: ["phoenix", "langfuse", "deepeval", "adk-python"]
tags: ["LLM-as-a-Judge", "regression-testing", "dataset-experiment", "online-evaluation", "evaluator-versioning", "trajectory-evaluation"]
---

# Chapter 11. Evaluation — 문제 02. 비결정적 에이전트 출력을 자동 채점하고 프롬프트/모델 변경 시 회귀를 막는다

> **핵심 질문:** 에이전트의 수행 과정을 어떻게 평가하는가?

## 1. 발생 상황 (Problem Statement)

시스템 프롬프트에 "답변 전에 계획을 먼저 제시하라"는 한 줄을 추가했다고 해 봅시다. 이 변경으로 계획 품질은 좋아졌을 수 있습니다. 하지만 동시에 다음 일들이 생길 수 있습니다.

- 도구 호출 순서가 바뀌어 기존 골든 케이스의 `final_response`가 달라집니다.
- 계획 텍스트가 도구 호출 **이전** 중간 응답으로 빠지면서, 최종 응답만 보는 루브릭이 계속 실패합니다. 실제로 ADK PR #5316이 이 문제를 다뤘습니다.
- 모델을 교체하면 judge 점수 분포 자체가 이동합니다. "진짜 회귀"인지 "채점기 노이즈"인지 구분하기 어렵습니다.

이 문제는 아래 네 가지 조건이 겹칠 때 터집니다.

1. **출력이 비결정적입니다.** 같은 입력에도 매번 다른 텍스트와 궤적이 나옵니다. 그래서 문자열 일치 기반 테스트가 무의미해집니다.
2. **채점기 자체도 LLM입니다.** LLM-as-a-Judge 역시 비결정적입니다. 채점기 정의(프롬프트, 모델, threshold)가 실험 도중에 바뀌면 이전 결과와 비교할 수 없게 됩니다.
3. **평가 실행 경로가 프로덕션과 다릅니다.** 평가 하니스가 컨텍스트 캐시나 재개(resumability) 설정을 빠뜨리면, 프로덕션에 없는 "거짓 회귀"가 생깁니다.
4. **평가 인프라 자체가 장애를 만듭니다.**
   - 데이터셋 수백 건 × 평가자 N개를 돌리다 레이트리밋에 걸리면 실험 전체가 멈춥니다.
   - 추론이 실패한 케이스에서 `inferences=None`에 접근하면 평가 전체가 예외로 중단됩니다(ADK #2729).
   - 평가 트레이스가 다시 평가를 트리거하는 무한 루프가 생길 수 있습니다(Langfuse).

이를 방치하면 "프롬프트 수정 → 감으로 몇 개 돌려 봄 → 배포 → 사용자 리포트로 회귀 발견"이라는 사이클이 반복됩니다. 또는 judge 비용이 데이터셋 크기 × 평가자 수 × 재시도 횟수로 폭증하는데, 정작 어느 케이스가 나빠졌는지는 드릴다운하지 못하는 상태가 됩니다.

이 장에서는 4개 오픈소스가 이 문제를 서로 다른 층위에서 공략하는 방식을 해부합니다.

| 층위 | 오픈소스 |
|---|---|
| 실행 인프라 | Phoenix |
| 파이프라인 격리 + 비교 UI | Langfuse |
| 채점기 선택 로직 | DeepEval |
| 실행 경로 동일성 | ADK |

---

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Arize Phoenix — "평가 우선 스케줄링 + DB 재구성 가능한 실험 러너 + fingerprint 기반 온라인 평가 큐"

Phoenix는 두 개의 축으로 회귀를 막습니다.

- **오프라인 축:** 데이터셋 실험을 서버 데몬(`ExperimentRunner`)이 장시간 안정적으로 돌립니다.
- **온라인 축:** 프로덕션 스팬과 세션을 DB 작업 큐(`SpanEvaluationProducer` / `SessionEvaluationProducer` / `EvaluationConsumer`)로 지속 평가합니다.

#### A-1. `ExperimentRunner` 상태 머신 (오프라인 데이터셋 실험)

- **동작 흐름:**
  `실험 row claim → RunningExperiment 생성 → 전역 Semaphore 좌석 획득 → 버퍼 refill → eval > retry > task 순 작업 선택 → _run_and_release(취소 스코프 등록·실행·해제·좌석 반환)`

- **핵심 구현 디테일:**
  - **세마포어를 먼저 획득합니다.** 작업을 고르기 *전에* 전역 동시성 좌석부터 확보합니다. 아직 실행할 수 없는 작업을 미리 집어 들어 버퍼에 묶어 두는 일을 막기 위해서입니다.
  - **작업 선택 우선순위는 `eval 큐 > 준비된 재시도 > 태스크 큐`입니다.**
    - 평가 결과는 사용자가 보는 피드백이므로 신선도를 우선합니다.
    - 재시도는 이미 정해 둔 백오프 시점을 지켜야 하므로 새 태스크보다 먼저 처리합니다.
  - **2단계 시퀀싱으로 재조정과 반응형 생산을 분리합니다.**
    - 1단계: `_ensure_eval_buffer`가 "태스크는 성공했지만 평가가 누락된 run"을 `experiment_run.id` 기준으로 페이지네이션하며 **소진될 때까지** enqueue합니다.
    - 2단계: 그 스캔이 끝난 뒤에야 `_ensure_task_buffer`로 넘어가 태스크를 생성합니다. 이후 `on_task_success`가 eval 작업을 반응형으로 enqueue합니다.
    - 이렇게 두 단계로 나누어, 재조정 스캔과 반응형 생산자가 같은 run을 이중으로 넣지 않게 합니다.
  - **레이트리밋은 키별로 격리합니다.**
    - `AutoCreateTokenBucketRegistry(maxsize=100)`가 프로바이더 키마다 `AdaptiveTokenBucket`을 LRU 방식으로 자동 생성합니다.
    - 토큰이 없으면 **블로킹하지 않고 skip**합니다. 따라서 한 실험이 레이트리밋에 걸려도 다른 실험은 막히지 않습니다.
  - **재시도는 min-heap 지수 백오프로 처리합니다.** 재시도 가능한 오류는 `RetryItem` 형태로 heap에 등록됩니다.
  - **에러 메시지를 정화합니다.** `_sanitize_error_message`는 사용자에게 예외 **클래스명만** 노출합니다. 서드파티 SDK 오류 문자열에 섞일 수 있는 내부 경로나 API 키 유출을 막기 위해서입니다.
  - **평가자 정의를 고정합니다.** `EvaluatorRunSpec`은 실험 시작 시점에 평가자 입력 매핑, 출력 설정, 평가 트레이스를 기록할 `evaluator_project_id`를 고정합니다.
  - 그 밖의 상수로 `_EXPERIMENT_STREAM_BUFFER_SIZE = 1000`, `EXPERIMENT_STALE_CLAIM_TIMEOUT`(stale claim 복구 기준)이 있습니다.

- **실제 구현 코드:**
  - [experiment_runner.py (L1-L72)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L1-L72) — 디스패치 모델, 2단계 시퀀싱, 재시도·완료 규칙
  - [experiment_runner.py (L202-L212)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L202-L212) — `_sanitize_error_message`
  - [experiment_runner.py (L253-L270)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L253-L270) — `EvaluatorRunSpec`
  - [experiment_runner.py (L279-L288)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/daemons/experiment_runner.py#L279-L288) — `AutoCreateTokenBucketRegistry`

#### A-2. 온라인 평가 큐 (프로덕션 회귀 감시)

- **동작 흐름:**
  `스팬 수집 → project_sessions.last_span_ingested_at 단조 갱신(배치당 1회) → Producer가 eligible criteria + 구성 fingerprint로 멱등 작업 생성 → 세션은 evaluationDelaySeconds 경과 + content_complete 확인 후 스케줄 → EvaluationConsumer claim → 세션 hydration → 평가자 실행 → 세션 어노테이션 게시 → evaluate-once 키 닫음`

- **핵심 구현 디테일:**
  - **평가 시점이 대상 단위에 따라 다릅니다.**

    | 대상 | 평가 시점 |
    |---|---|
    | 스팬 | 도착 즉시 평가 (지연값으로 0 저장) |
    | 트레이스·세션 | quiet period 경과 후 평가 |

    quiet period 상수는 `DEFAULT_EVALUATION_DELAY_SECONDS = 300`, `MINIMUM_EVALUATION_DELAY_SECONDS = 10`입니다.
  - **"평가되지 않은 이유"까지 상태로 구분합니다.** `EvalWorkStatus`는 `PENDING/RUNNING/DONE/ERROR/FAILED/EXPIRED/DROPPED/CONTENT_LOST/FILTERED_OUT/SAMPLED_OUT`로 나뉩니다.
  - **구성 fingerprint에 builtin 평가자 구현 버전이 포함됩니다.** 따라서 평가자 구현이 바뀌면 재평가가 자동으로 스케줄됩니다.
  - **세션 hydration 방식:** 트레이스별 최초 root span을 골라 **최대 1,000 트레이스**의 User/Assistant 전사를 구성합니다.
  - **오류 처리 규칙:**
    - 일시적 프로바이더 오류는 시도 횟수(attempt)를 소모하지 않습니다.
    - `TRANSCRIPT_TOO_LARGE` 같은 결정적 상태는 카운트하지 않습니다.
  - **운영 토글:** `PHOENIX_ONLINE_EVAL_SESSION_ENABLED`, `PHOENIX_ONLINE_EVAL_MAX_EVALUATOR_CONCURRENCY`

- **실제 구현 코드:**
  - [models.py (L222-L243)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/db/models.py#L222-L243) — `EvalWorkStatus` / `EvaluationTarget` / quiet-period 상수
  - [app.py (L175-L185)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/src/phoenix/server/app.py#L175-L185) — 생산자·소비자 서버 연결

#### A-3. 클라이언트 실험의 트레이스 귀속 (`capture_spans`)

- **동작 흐름:**
  `capture_spans(resource) 진입 → SpanModifier 생성 → _monkey_patch_span_init(첫 호출에서만 ReadableSpan.__init__ 교체) → _ACTIVE_MODIFIER(ContextVar) 설정 → 스팬 생성 시 span._resource.merge(resource) → 종료 시 ContextVar 리셋, 참조 카운트 0이면 원본 복원`

- **핵심 구현 디테일:**
  - 패치 설치와 해제는 `_SPAN_INIT_MONKEY_PATCH_LOCK`과 참조 카운트로 보호됩니다.
  - `INVALID_SPAN_ID` 스팬은 건너뜁니다.
  - 효과: 사용자가 어떤 TracerProvider를 쓰든, 태스크 실행 스팬이 실험 프로젝트로 귀속됩니다. 그래서 "점수가 떨어진 run → 그 run의 실제 궤적"으로 바로 드릴다운할 수 있습니다.
  - 관련 상수로 `DEFAULT_TIMEOUT_IN_SECONDS = 60`이 있습니다.

- **실제 구현 코드:**
  - [experiments/\_\_init\_\_.py (L93-L125)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L93-L125) — `SpanModifier` / `_patched_span_init`
  - [experiments/\_\_init\_\_.py (L128-L166)](https://github.com/Arize-ai/phoenix/blob/a268d093e8d42601825c3abb468b2bb0ea8096ac/packages/phoenix-client/src/phoenix/client/resources/experiments/__init__.py#L128-L166) — `_monkey_patch_span_init` / `capture_spans`

#### 장점 / 단점 / 적용하기 좋은 상황

- **장점**
  - 큐 상태를 DB에서 재구성하므로 서버가 재시작돼도 실험이 이어집니다.
  - 레이트리밋이 실험 간에 격리됩니다.
  - 평가자 구현이 바뀌면 fingerprint 덕분에 재평가가 자동으로 일어납니다.
  - 다중 턴 세션 전체 궤적을 평가할 수 있습니다.
- **단점**
  - 메모리 큐가 일시적이라, stop 시 진행 중이던 재시도 상태는 사라집니다.
  - `on_done`의 DB 상태 업데이트가 best-effort입니다.
  - 세션은 v1 기준 evaluate-once입니다. 이후 활동이 생겨도 재평가하지 않습니다(#14903로 이연).
  - TRACE 타겟 실행은 아직 미지원입니다.
  - 몽키패치가 OTel SDK의 private 속성(`_context`, `_resource`)에 의존합니다.
- **적용하기 좋은 상황:** 데이터셋 전체에 LLM 태스크와 다수 평가자를 서버 측에서 장시간 돌려 회귀를 확인하는 경우, 그리고 같은 평가자를 프로덕션 세션에도 붙여 지속 모니터링하려는 경우.

#### 설계 의도 분리

- 📌 **개발자 직접 근거:**
  - `experiment_runner.py` docstring:
    - 선택 시점에 전역 동시성을 제한하기 위해 세마포어를 먼저 획득한다고 명시합니다.
    - 평가 출력은 사용자에게 보이는 피드백이므로 신선도를 위해 우선 처리하고, 백오프를 지키기 위해 재시도를 새 태스크보다 먼저 처리한다고 명시합니다.
    - 재조정 단계와 반응형 eval 생산자가 겹치지 않도록 2단계 시퀀싱을 둔다고 명시합니다.
  - `_sanitize_error_message` docstring: SDK 오류 문자열에 내부 경로나 API 키가 섞일 수 있어 클래스명만 반환한다고 밝힙니다.
  - `models.py` 주석(L238-239): 트레이스·세션은 quiet period를 두고, 스팬은 즉시 평가하며 0을 저장한다고 적혀 있습니다.
  - `_monkey_patch_span_init` 주석: 첫 호출자가 패치를 설치하고 마지막 호출자가 원본을 복원한다고 적혀 있습니다.
  - PR #14460 / #14467 / #14501의 결정 내용은 3장에서 자세히 다룹니다.
- 🧠 **AI 코드 추론:**
  - **완료 판정이 데이터 기반입니다.** 큐, 재시도 heap, in-flight, DB 소진 플래그를 조합해 완료를 판정합니다. 분산 재시작에 강한 eventual consistency 모델로 보입니다.
  - **`EvaluatorRunSpec`은 일종의 스냅샷입니다.** 이를 frozen dataclass로 둔 것은, 실험 도중 평가자 정의가 바뀌어도 그 실험의 점수가 하나의 채점기 버전에서 나왔음을 보장하려는 장치로 보입니다. 회귀 비교의 전제 조건을 인프라 차원에서 지키는 셈입니다.
  - **quiet period는 실용적 절충입니다.** 세션 종료 신호가 없는 대화형 에이전트에서 "완료된 궤적"을 휴리스틱으로 정의하는 방법입니다.
  - **`TracerProvider`를 교체하지 않고 생성자 단계에 개입합니다.** 사용자가 이미 설정한 전역 프로바이더와 공존하려는 선택으로 보입니다.

---

### 해결 방식 B. Langfuse — "LLM/CODE 이중 평가 파이프라인을 내부 환경으로 격리하고, 실험 테이블의 베이스라인 diff 필터로 회귀를 드릴다운"

#### B-1. 이중 평가 파이프라인과 무한 루프 차단

- **동작 흐름:**
  `트레이스 ingestion 완료 → TraceUpsertQueue 발행 → createEvalJobs() → isInternalEvalEnvironment() 검사('langfuse-' 환경이면 잡 생성 차단) → EvalTemplateType 분기(LLM → executeLlmEvaluator / CODE → Local·Lambda 디스패처) → completeEvalExecution() → scoreRecordInsertSchema 검증 → ClickHouse scores 기록`

  평가 실행의 트레이스 처리 흐름은 별도로 다음과 같습니다.
  `createAiSdkTelemetryCapture() → publishInternalOtelSpans() → 동일 ingestion 파이프라인`

- **핵심 구현 디테일:**
  - **세 이벤트 소스를 하나로 통합합니다.** `createEvalJobs()`는 `TraceQueue`, `DatasetRunItemUpsert`, `CreateEvalQueue`를 한 진입점에서 처리합니다. 덕분에 "라이브 트레이스 평가"와 "데이터셋 실험 run 평가"가 같은 잡 생성 로직을 탑니다.
  - **라이브와 히스토리컬 배치를 구분합니다.** `JobTimeScope: 'NEW' | 'EXISTING'`이 그 기준입니다.
  - **내부 평가 트레이스는 반드시 전용 enum 환경을 씁니다.** `LangfuseInternalTraceEnvironment.LLMJudge` / `.CodeEval` 값만 허용됩니다. 그리고 `'langfuse-'` 접두사를 가진 환경의 트레이스는 평가 잡 생성 대상에서 빠집니다.
  - **큐 메시지에 내부 플래그를 전파합니다.** `isLangfuseInternal: true`가 실린 메시지는 소비자가 내부 ingestion 스키마로 파싱합니다. 그래야 예약된 `langfuse-` 접두사가 보존됩니다.
  - **CODE 평가자는 LLM 평가자와 저장 경로를 공유합니다.** PR #13685로 추가된 CODE 템플릿은 별도 실행 큐를 쓰지만, 스코어 저장·재시도는 `completeEvalExecution()`을 함께 씁니다.
  - **UI에서도 평가 실행 트레이스를 식별합니다.** `isEvaluatorExecution`은 LLMJudge/CodeEval 환경의 관측에 evaluator 링크를 표시합니다.

- **실제 구현 코드:**
  - [evalService.ts (L105-L156)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/worker/src/features/evaluation/evalService.ts#L105-L156) — `createEvalJobs` 이벤트 소스 통합
  - [telemetry.ts (L90-L128)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/packages/shared/src/server/llm/ai-sdk/telemetry.ts#L90-L128) — `createAiSdkTelemetryCapture`, 무한 평가 루프 방지
  - [ObservationDetailViewHeader.tsx (L115-L127)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/traces/components/ObservationDetailView/components/ObservationDetailViewHeader/ObservationDetailViewHeader.tsx#L115-L127) — `isEvaluatorExecution`

#### B-2. 실험 테이블의 회귀 필터

- **동작 흐름:**
  `실험 런 로드 → collectPresentScoreKeys()(실존 스코어 키만 수집) → createScoreColumns()(키별 LangfuseColumnDef + ScoreColumnHeaderSummary) → summariseScoreColumn()(컬럼별 평균/분포) → useScoreComparisonFilters() → rowPassesScoreComparisonFilters()(회귀 행 필터) → computeScoreDiffs() + calculateNumericDiff() → DiffLabel(베이스라인 대비 증감)`

- **핵심 구현 디테일:**
  - **스코어 컬럼을 동적으로 만듭니다.** 실제 데이터에 존재하는 스코어 키만 컬럼이 됩니다. 평가자를 추가하거나 제거해도 마이그레이션 없이 바로 반영됩니다.
  - **비교 필터를 씁니다.** `COMPARISON_OPERATOR_PROPERTY`로 비교 연산자를 지정해 "베이스라인보다 점수가 떨어진 행"만 남길 수 있습니다.
  - **표시 정밀도를 통일합니다.** `formatScoreValue`는 `value.toFixed(2)`로 테이블 전체의 스코어 표기를 맞춥니다. 실험 입출력은 `EXPERIMENT_IO_TRUNCATE_LENGTH`로 잘립니다.

- **실제 구현 코드:**
  - [ExperimentItemsTable.tsx (L86-L131)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/experiments/components/table/ExperimentItemsTable.tsx#L86-L131) — `collectPresentScoreKeys` / `useScoreComparisonFilters`
  - [formatScoreValue.ts (L1-L2)](https://github.com/langfuse/langfuse/blob/e0b416bccfdd68e3287a3d529816338a340502b1/web/src/features/experiments/fns/formatScoreValue.ts#L1-L2)

#### 장점 / 단점 / 적용하기 좋은 상황

- **장점**
  - judge 실행 자체도 같은 관측 파이프라인에 들어가므로, 평가 비용·지연·오류까지 추적됩니다.
  - 결정론적 체크(정규식, JSON 스키마)와 LLM judge가 같은 스코어 모델을 공유합니다.
  - 베이스라인 diff 필터 덕분에 수백 건 중 망가진 케이스만 즉시 골라낼 수 있습니다.
- **단점**
  - 평가가 TraceQueue 처리 뒤 비동기로 실행되어 결과 확인에 지연이 있습니다.
  - Lambda 디스패처를 쓰면 콜드 스타트가 처리량에 영향을 줍니다.
  - 회귀 필터는 수치형 스코어 중심입니다. 카테고리형 스코어는 별도 처리가 필요합니다.
  - CODE 템플릿은 공개 API 계약이 준비될 때까지 내부 전용입니다.
- **적용하기 좋은 상황:** 여러 프롬프트 버전이나 모델을 동시에 비교하는 A/B 실험 워크플로우. 그리고 "어떤 케이스에서 어떤 평가자가 얼마나 나빠졌는가"를 사람이 직접 리뷰해야 하는 팀.

#### 설계 의도 분리

- 📌 **개발자 직접 근거:**
  - `telemetry.ts` L102-L104 주석:
    > "Safeguard: All internal traces must use LangfuseInternalTraceEnvironment enum values / This prevents infinite eval loops (user trace → eval → eval trace → another eval)"
  - `OtelIngestionProcessorConfig` 주석(L136-L142): LLM-as-a-judge / prompt-experiment 실행을 Langfuse-internal telemetry로 표시합니다. 이 표시는 ingestion 큐를 통해 전파되어 예약된 `langfuse-` 환경 접두사를 보존합니다.
  - PR #13685, #2743, #2772의 결정 내용은 3장에서 다룹니다.
  - 실험 테이블 회귀 필터 자체의 설계 근거는 **수집된 PR/Issue 데이터에 명시적 언급 없음**입니다.
- 🧠 **AI 코드 추론:**
  - **자기 참조적 관측성 패턴입니다.** 평가 트레이스를 같은 OTel ingestion으로 흘려, "채점기도 관측 대상"으로 만들었습니다.
  - **`isLangfuseInternal` 전파는 W3C TraceContext와 비슷한 구조입니다.** 큐 경계를 넘어 메타데이터를 들고 다니는 방식입니다.
  - **`collectPresentScoreKeys()`는 schema-on-read입니다.** 평가자 스키마를 미리 정의하지 않아도 됩니다.
  - **`DiffLabel` + 회귀 필터는 RCA형 워크플로우를 지원합니다.** "평균 점수 하락"이라는 집계 신호를 케이스 단위 근본 원인 분석으로 내려가게 해 줍니다.

---

### 해결 방식 C. DeepEval — "메트릭 카탈로그(시맨틱 레이어) + 결정론 우선 모드 선택 + judge 비공개 threshold를 가진 Agent-as-a-Judge"

#### C-1. `AgentJudge`: 자연어 요청으로 평가기 선택

- **동작 흐름:**
  `테스트케이스 타입 판별(ConversationalTestCase → MULTI_TURN / trace 붙은 LLMTestCase → TRAJECTORY / 그 외 → SINGLE_TURN) → list_evaluators / describe_evaluator로 카탈로그 검색 → CatalogEntry(evaluator_class, eval_mode, arguments) 구성 → _MODE_PREFERENCE 순으로 eval mode 선택 → 도구 결과를 길이 상한으로 잘라 누적 → give_verdict(_FORCE_VERDICT)로 최종 판정 → AgentJudgeRun에 score/reason/steps/checks 기록`

- **핵심 구현 디테일:**
  - **도구 세트가 고정되어 있습니다.** 평가기마다 도구를 하나씩 두지 않고 "읽기·검색·설명·실행"이라는 작은 고정 도구 세트만 씁니다. 평가기 선택은 `deepeval.semantic_layer.evaluator` 카탈로그 검색으로 처리합니다.
  - **eval mode 우선순위는 `DETERMINISTIC → LLM → HYBRID → SYSTEM_ONE → DECISION_MODEL`입니다.** 사용자가 전역으로 지정한 모드가 있으면 그것이 먼저입니다. 그다음은 "모델이 필요 없는 모드 → judge 자신의 LLM" 순서입니다.
  - **judge가 손댈 수 없는 인자가 있습니다.** `_JUDGE_SET_ARGUMENTS`에 속한 `model`, `threshold`, `strict_mode` 등은 에이전트가 아니라 judge 프레임워크가 직접 설정합니다.
  - **프롬프트 예산을 상수로 관리합니다.**

    | 상수 | 값 |
    |---|---|
    | `_MAX_RESULT_CHARS` | 6000 |
    | `_MAX_FIELD_CHARS` | 2000 |
    | `_MAX_PAGE_CHARS` | 4500 |
    | `_MAX_QUERY_ROWS` | 25 |
    | `_MAX_FLAGGED` | 20 |

    쿼리 연산자는 `_QUERY_OPS = ['=', '!=', '<', '<=', '>', '>=', 'contains']`로 제한됩니다.
  - **tool calling 폴백이 있습니다.** 네이티브 tool calling을 지원하지 않는 모델에서는 매 단계를 structured-output 호출로 대체합니다.

- **실제 구현 코드:**
  - [agent_judge.py (L1-L20)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L1-L20) — 개념, 고정 도구 세트, 폴백
  - [agent_judge.py (L108-L176)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L108-L176) — 크기 상한, `_JUDGE_SET_ARGUMENTS`, `_TARGET_DESCRIPTIONS`, `_MODE_PREFERENCE`
  - [agent_judge.py (L179-L222)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/agent_judge/agent_judge.py#L179-L222) — `JudgeTool`, `ArgumentSpec`, `CatalogEntry`, `AgentJudgeRun`

#### C-2. `TurnFaithfulnessMetric`: 멀티턴 근거성 회귀 테스트

- **동작 흐름:**
  `prepare_measure(ROLE/CONTENT/RETRIEVAL_CONTEXT 검증) → SYSTEM_ONE 경로가 처리하면 즉시 반환 → get_unit_interactions(test_case.turns) → get_turns_in_sliding_window(unit_interactions, window_size) → 윈도우별 _a_get_faithfulness_scores 태스크 병렬 실행 → _calculate_score(scores) 평균 → reason/verbose 로그`

- **핵심 구현 디테일:**
  - 기본 설정: `window_size = 10`, `threshold = 0.5`, `truths_extraction_limit = None`, `penalize_ambiguous_claims = False`, `targets = [EvaluatorTarget.MULTI_TURN]`
  - 단일 턴 Faithfulness와 같은 truths/claims 스키마를 재사용합니다.
  - `evaluator_info`에는 "단일 입출력이면 faithfulness를 쓰라"는 회피 조건이 적혀 있습니다. 이 정보가 AgentJudge 카탈로그의 선택 근거가 됩니다.

- **실제 구현 코드:**
  - [turn_faithfulness.py (L66-L91)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py#L66-L91) — `evaluator_info`
  - [turn_faithfulness.py (L93-L135)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py#L93-L135) — `__init__`
  - [turn_faithfulness.py (L188-L221)](https://github.com/confident-ai/deepeval/blob/3b6a94b1a5e84e13b7fe40cf6a3f43b4d97524e7/deepeval/metrics/turn_faithfulness/turn_faithfulness.py#L188-L221) — `a_measure`

#### 장점 / 단점 / 적용하기 좋은 상황

- **장점**
  - 메트릭을 직접 고르지 않아도 되어 평가 진입 장벽이 낮습니다.
  - 결정론적 모드를 우선해 비용과 비결정성을 줄입니다.
  - 모든 `DeepEvalBaseLLM`에서 동작합니다.
  - 각 메트릭이 `score`, `reason`, `success`를 함께 반환하므로, CI 실패 시 사유를 바로 읽을 수 있습니다.
- **단점**
  - **평가기 선택 자체가 LLM에 의존합니다.** 실행마다 다른 메트릭 조합이 선택될 수 있습니다. 회귀 게이트로 쓰기에는 치명적인 변동성입니다.
  - 긴 트레이스는 `_MAX_*_CHARS` 상한 때문에 잘립니다.
  - TurnFaithfulness의 평균 점수는 소수 턴의 심각한 환각을 희석합니다.
- **적용하기 좋은 상황:** 평가 기준이 아직 정형화되지 않은 초기 탐색 단계. 그리고 RAG 챗봇의 턴별 근거성 회귀 테스트(`window_size`를 실험 간에 고정한다는 전제).

#### 설계 의도 분리

- 📌 **개발자 직접 근거:**
  - `agent_judge.py` docstring(L1-L20):
    > "It is a higher-level way to evaluate than picking metrics yourself" / "The agent works through a small, fixed set of tools rather than one tool per evaluator"
  - 주석(L128-L129):
    > "Keep each tool result ... small enough that a long run still fits in the judge's prompt."
  - 주석(L168-L169):
    > "the judge prefers the one the user set globally, then this order: no model first, then the judge's own LLM."
  - `turn_faithfulness.py` `evaluator_info`(L73-L80): 응답 claim 중 retrieval_context가 뒷받침하는 비율을 대화 전체로 평균한다고 설명합니다.
  - PR/Issue 근거는 **수집된 PR/Issue 데이터에 명시적 언급 없음**입니다.
- 🧠 **AI 코드 추론:**
  - **카탈로그 검색 방식은 도구 스키마 크기를 O(1)로 유지합니다.** 평가기 수가 늘어도 도구 스키마가 커지지 않습니다.
  - **`threshold`/`strict_mode`를 에이전트에게서 숨긴 것은 회귀 게이트 보호 장치로 보입니다.** 판정 에이전트가 통과 기준을 스스로 낮추는 "자기 채점 조작"을 막으려는 의도로 추정됩니다.
  - **슬라이딩 윈도우는 절충입니다.** 이전 턴 맥락을 일부 포함하면서 judge 프롬프트 길이를 제한하려는 선택입니다.

---

### 해결 방식 D. Google ADK (Python) — "프로덕션과 동일한 Runner/App 복사본에 내부 eval 플러그인을 주입해 궤적을 생성하고 채점"

- **동작 흐름:**
  `_get_or_create_eval_session(pinned session_id면 재사용, 아니면 생성 후 initial_session.events 깊은 복사 + mark_restored로 append) → _build_eval_runner_kwargs(app.model_copy(plugins + internal_eval_plugins, root_agent=대상) / app 없으면 App.model_construct) → 실행 → _TURN_ENDING_FUNCTION_CALLS로 턴 분할 → 채점(필요 시 중간 텍스트 포함) → InferenceStatus.FAILURE는 not-evaluated로 저장`

- **핵심 구현 디테일:**
  - **App을 복사해 평가합니다.** `app.model_copy(...)`로 사용자 App의 복사본에 내부 eval 플러그인을 합칩니다. 그 결과 `context_cache_config`, `resumability_config` 같은 앱 전역 설정이 평가 실행에도 그대로 적용됩니다. 원본 App 인스턴스는 건드리지 않습니다. 평가 대상은 서브에이전트일 수도 있습니다(`root_agent=대상`).
  - **턴 종료를 함수 호출로 판정합니다.** `_TURN_ENDING_FUNCTION_CALLS = {'finish_task', 'transfer_to_agent', 'task_completed'}`입니다. 즉 멀티에이전트 핸드오프가 일어나면 그 지점에서 턴이 끝난 것으로 봅니다.
  - **기본 식별자:** 기본 앱/사용자는 `('EvaluationGenerator', 'test_user_id')`입니다.
  - **Live(오디오) 평가:** `_AUDIO_CHUNK_BYTES = 16000` 단위로 처리합니다.
  - **중간 응답 포함 옵션이 있습니다.** `include_intermediate_responses_in_final: bool = False`는 `BaseCriterion` 수준 플래그입니다(PR #5316 → #5698). 켜면 도구 호출 전 텍스트와 레거시 `intermediate_responses`까지 judge 입력에 들어갑니다. 누락된 텍스트는 `None` 대신 빈 문자열로 처리됩니다.
  - **추론 실패를 안전하게 기록합니다.** `_build_not_evaluated_eval_case_result`가 실패 케이스를 템플릿 결과로 저장합니다.
  - **서버에 평가 관리 기능이 내장되어 있습니다.** `create_eval_managers`가 EvalSets/EvalSetResults 매니저를 서버에 붙입니다.

- **실제 구현 코드:**
  - [evaluation_generator.py (L86-L93)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L86-L93) — `_TURN_ENDING_FUNCTION_CALLS`
  - [evaluation_generator.py (L151-L181)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/evaluation/evaluation_generator.py#L151-L181) — `_get_or_create_eval_session`
  - [evaluation_generator.py (L190-L231)](https://github.com/google/adk-python/blob/cabb13699c4c83bdced476b2dcc622174eab9f9b/src/google/adk/
evaluation/evaluation_generator.py#L190-L231) — `_build_eval_runner_kwargs` (App 복사 + 내부 eval 플러그인 주입)

#### 장점 / 단점 / 적용하기 좋은 상황

- **장점**
  - 평가 실행이 프로덕션과 같은 `App` 설정을 공유합니다. 그래서 컨텍스트 캐시나 재개 설정을 빠뜨려 생기는 "거짓 회귀"가 구조적으로 줄어듭니다.
  - 서브에이전트만 떼어 평가할 수 있습니다(`root_agent=대상`). 멀티에이전트 시스템에서 회귀 원인을 에이전트 단위로 좁힐 수 있습니다.
  - 추론이 실패해도 평가 전체가 중단되지 않습니다. 실패 케이스는 not-evaluated로 남아 집계에서 따로 분리됩니다.
  - pinned `session_id`와 `initial_session.events` 복원 덕분에 "대화 중간 상태에서 시작하는" 회귀 케이스를 재현할 수 있습니다.
- **단점**
  - 턴 분할이 `_TURN_ENDING_FUNCTION_CALLS`라는 고정된 함수명 집합에 의존합니다. 커스텀 핸드오프 도구명을 쓰면 턴 경계가 어긋날 수 있습니다.
  - `include_intermediate_responses_in_final`의 기본값이 `False`입니다. 계획을 먼저 출력하는 에이전트에서는 사용자가 이 플래그를 명시적으로 켜야 루브릭이 정상 동작합니다.
  - 채점기 스냅샷이나 레이트리밋 격리 같은 **실행 인프라** 기능은 Phoenix보다 얕습니다. 대규모 데이터셋에서는 외부 오케스트레이션이 필요합니다.
- **적용하기 좋은 상황:** ADK로 만든 에이전트를 CI에서 골든 eval set으로 회귀 테스트하는 경우. 특히 앱 전역 설정(캐시, 재개, 플러그인)이 에이전트 동작에 영향을 주는 경우에 적합합니다.

#### 설계 의도 분리

- 📌 **개발자 직접 근거:**
  - PR #5316 → #5698: 도구 호출 이전에 나온 중간 텍스트가 최종 응답 루브릭에서 누락되는 문제를 다뤘습니다. 해결책은 `BaseCriterion` 수준의 `include_intermediate_responses_in_final` 플래그입니다.
  - Issue #2729: 추론이 실패한 케이스에서 `inferences=None`에 접근해 평가 전체가 예외로 중단되는 문제가 보고되었습니다. 실패 케이스를 not-evaluated 결과로 저장하는 경로가 이 문제와 연결됩니다.
  - 그 밖에 `app.model_copy(...)` 방식을 택한 이유는 **수집된 PR/Issue 데이터에 명시적 언급 없음**입니다.
- 🧠 **AI 코드 추론:**
  - **"평가 하니스 = 프로덕션 하니스의 복사본"이라는 원칙입니다.** `App.model_construct`를 새로 만들지 않고 사용자 App을 복사하는 것은, 평가 결과가 실제 배포 구성의 동작을 반영하도록 하려는 선택으로 보입니다.
  - **턴 종료를 함수 호출로 판정하는 것은 멀티에이전트 궤적을 "핸드오프 단위의 서브 궤적"으로 나누려는 장치로 보입니다.** 덕분에 궤적 평가를 턴 단위로 정렬할 수 있습니다.
  - **누락 텍스트를 `None` 대신 빈 문자열로 처리하는 것은 judge 프롬프트 템플릿이 깨지지 않게 하려는 방어 코드로 보입니다.**

---

## 3. Issue · PR 의사결정 과정 추적

이 장의 네 오픈소스는 모두 "평가가 실패하는 방식"을 겪은 뒤에 설계를 고쳤습니다. 아래는 수집된 PR/Issue 데이터를 기준으로 정리한 의사결정 흐름입니다. PR 본문에서 직접 확인한 내용과, 코드 변화로부터 추론한 내용을 구분해 적습니다.

### 3-1. ADK: "최종 응답만 본다"는 가정이 깨졌다 (#5316 → #5698)

- **문제:** 에이전트가 "계획 → 도구 호출 → 최종 답변" 순서로 움직이면, 계획 텍스트는 도구 호출 **이전**의 중간 응답으로 빠집니다. 최종 응답만 judge에게 넘기면 "계획을 제시했는가?" 같은 루브릭이 항상 실패합니다.
- **결정:** 특정 메트릭에 예외 처리를 붙이지 않았습니다. 대신 `BaseCriterion` 수준 플래그(`include_intermediate_responses_in_final`)로 올려 모든 criterion이 같은 방식으로 선택하게 했습니다. 기본값은 `False`로 두어 기존 eval set의 점수가 바뀌지 않게 했습니다.
- 📌 **개발자 직접 근거:** PR #5316에서 문제 제기와 1차 구현이 이루어졌고, #5698에서 criterion 공통 플래그로 정리되었습니다(1장·2장 D 절 참조).
- 🧠 **AI 코드 추론:** 기본값 `False`는 **하위 호환이 곧 회귀 방지**라는 판단으로 보입니다. 채점 입력이 바뀌면 과거 점수와 비교할 수 없게 되기 때문입니다.

### 3-2. ADK: 추론 실패 1건이 실험 전체를 죽였다 (#2729)

- **문제:** 추론 단계에서 실패한 케이스가 `inferences=None`인 채로 채점 단계에 들어가면서 예외가 발생했습니다. 그 결과 나머지 케이스의 평가까지 중단되었습니다.
- **결정:** 실패 케이스를 `InferenceStatus.FAILURE` → `_build_not_evaluated_eval_case_result`로 저장하는 경로를 두었습니다.
- 🧠 **AI 코드 추론:** "점수 0"이 아니라 "not-evaluated"로 기록하는 것이 핵심입니다. 실패를 0점으로 넣으면 평균이 내려가 **추론 인프라 장애가 품질 회귀로 둔갑**합니다.

### 3-3. Langfuse: 평가가 평가를 부르는 무한 루프 (#2743, #2772 → telemetry 안전장치)

- **문제:** LLM judge 실행도 트레이스를 만듭니다. 이 트레이스가 다시 평가 잡 생성 조건에 걸리면 `user trace → eval → eval trace → another eval` 루프가 생깁니다.
- **결정:** 내부 트레이스는 반드시 `LangfuseInternalTraceEnvironment` enum 값만 쓰게 했습니다. 그리고 `'langfuse-'` 접두사 환경은 `isInternalEvalEnvironment()`에서 잡 생성 대상에서 제외됩니다. 큐 경계를 넘을 때는 `isLangfuseInternal` 플래그로 이 표시를 보존합니다.
- 📌 **개발자 직접 근거:** `telemetry.ts` L102-L104 주석이 무한 평가 루프 방지를 명시합니다. PR #2743 / #2772는 초기 평가 파이프라인과 환경 기반 분리 결정의 맥락으로 수집되었습니다.
- 🧠 **AI 코드 추론:** 문자열 접두사 하나에 의존하지 않고 enum과 큐 플래그를 **이중으로** 둔 것은, 사용자가 우연히 `langfuse-`로 시작하는 환경명을 쓰는 경우와 ingestion 스키마 검증이 접두사를 거부하는 경우를 모두 막기 위한 것으로 보입니다.

### 3-4. Langfuse: 결정론적 체크를 judge와 같은 스코어 모델로 (#13685)

- **문제:** JSON 스키마 준수나 금지어 포함 여부처럼 LLM 없이 판단할 수 있는 항목까지 LLM judge로 채점하면 비용과 비결정성이 함께 늘어납니다.
- **결정:** CODE 템플릿을 추가했습니다. 실행 큐는 Local/Lambda 디스패처로 분리하되, 저장·재시도는 `completeEvalExecution()`으로 LLM 평가자와 공유합니다.
- 📌 **개발자 직접 근거:** PR #13685에서 CODE 템플릿이 도입되었고, 공개 API 계약이 준비될 때까지 내부 전용이라는 제한이 함께 명시되었습니다.

### 3-5. Phoenix: 서버 측 실험 러너와 온라인 평가 큐 (#14460 / #14467 / #14501 → #14903 이연)

- **문제:** 클라이언트에서 실험을 돌리면 노트북 세션이 끊기거나 레이트리밋에 걸릴 때 실험 전체가 멈춥니다. 프로덕션 세션은 "언제 끝났는지" 신호가 없어 평가 시점을 정하기 어렵습니다.
- **결정:**
  - 실험 실행을 서버 데몬(`ExperimentRunner`)으로 옮기고, 큐 상태를 DB에서 재구성할 수 있게 했습니다.
  - 평가 우선 스케줄링, 키별 토큰 버킷, 2단계 시퀀싱을 docstring에 설계 규칙으로 명시했습니다.
  - 온라인 평가는 fingerprint 기반 멱등 작업 + quiet period로 설계했습니다.
  - 세션 재평가(evaluate-once 이후 활동이 생긴 경우)는 v1 범위에서 빼고 #14903으로 이연했습니다.
- 📌 **개발자 직접 근거:** `experiment_runner.py` docstring(L1-L72)과 `models.py` L238-239 주석이 위 규칙을 직접 설명합니다. 세션 재평가 이연은 #14903으로 확인됩니다.
- 🧠 **AI 코드 추론:** 세 PR은 "실행 인프라 → 온라인 큐 → 세션 타겟"의 단계적 확장으로 읽힙니다. evaluate-once를 먼저 택한 것은 **재평가 폭주로 judge 비용이 통제되지 않는 상황**을 v1에서 피하려는 보수적 선택으로 보입니다.

### 3-6. 의사결정 흐름 요약

```mermaid
flowchart LR
    P1["증상: 프롬프트 변경 후<br/>루브릭 대량 실패"] --> Q1{"원인이 에이전트인가<br/>채점 입력인가?"}
    Q1 -- "채점 입력 누락" --> D1["ADK #5316 → #5698<br/>include_intermediate_responses_in_final<br/>(기본 False로 하위 호환)"]
    Q1 -- "실행 경로 차이" --> D2["ADK app.model_copy<br/>프로덕션 설정 상속"]

    P2["증상: 실험 중단 / 점수 왜곡"] --> Q2{"인프라 장애인가?"}
    Q2 -- "추론 실패 1건" --> D3["ADK #2729<br/>not-evaluated로 분리 저장"]
    Q2 -- "레이트리밋/재시작" --> D4["Phoenix ExperimentRunner<br/>DB 재구성 + 키별 토큰 버킷"]

    P3["증상: judge 비용 폭증"] --> Q3{"어디서 새는가?"}
    Q3 -- "평가가 평가를 트리거" --> D5["Langfuse internal env<br/>+ isLangfuseInternal 전파"]
    Q3 -- "결정론 항목까지 LLM 채점" --> D6["Langfuse #13685 CODE 템플릿<br/>DeepEval _MODE_PREFERENCE"]
    Q3 -- "세션 재평가 폭주 우려" --> D7["Phoenix evaluate-once<br/>재평가는 #14903 이연"]

    D1 & D2 & D3 & D4 & D5 & D6 & D7 --> G["회귀 비교의 전제:<br/>같은 채점기 · 같은 실행 경로 · 실패 분리"]
```

---

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Phoenix | Langfuse | DeepEval | ADK (Python) |
|---|---|---|---|---|
| **공략 층위** | 실행 인프라(스케줄링·재시도·레이트리밋) | 파이프라인 격리 + 비교 UI | 채점기 선택 로직·메트릭 카탈로그 | 평가 실행 경로의 프로덕션 동일성 |
| **채점기 버전 고정** | `EvaluatorRunSpec` frozen 스냅샷, 온라인은 구성 fingerprint | 평가자 템플릿 단위(스냅샷 강제는 코드상 확인 범위 밖) | 메트릭 인스턴스 인자 고정, 단 AgentJudge는 선택 자체가 가변 | criterion 설정을 eval set과 함께 관리 |
| **비결정성 대응** | 재시도 heap + 실패 사유 상태 분리 | LLM/CODE 이중 평가로 결정론 항목 분리 | `DETERMINISTIC` 우선 모드 선택, judge 비공개 threshold | not-evaluated 분리, 중간 응답 포함 옵션 |
| **온라인(프로덕션) 평가** | ✅ 스팬 즉시 / 세션 quiet period | ✅ TraceQueue 기반 비동기 | ❌ (오프라인 테스트 중심) | ❌ (eval set 중심) |
| **멀티턴/궤적 평가** | 세션 hydration(최대 1,000 트레이스) | 트레이스 단위 | `TurnFaithfulnessMetric` 슬라이딩 윈도우, TRAJECTORY 타겟 | 함수 호출 기반 턴 분할 |
| **회귀 드릴다운** | run → 실제 궤적(`capture_spans`) | 베이스라인 diff 필터 + `DiffLabel` | 메트릭별 `reason` | eval case 결과 + 세션 이벤트 |
| **무한 루프/자기 참조 방어** | 평가 트레이스를 `evaluator_project_id`로 분리 | internal env enum + 큐 플래그 | 해당 없음 | 내부 eval 플러그인 분리 |
| **주요 한계** | 메모리 재시도 상태 휘발, 세션 evaluate-once | 결과 지연, 수치형 중심 필터 | 평가기 선택 변동성, 긴 트레이스 절단 | 고정 함수명 턴 분할, 대규모 오케스트레이션 부족 |

### If-Then 아키텍처 선택 가이드

- **If** 데이터셋 수백~수천 건에 평가자 여러 개를 붙여 장시간 돌려야 하고, 레이트리밋과 서버 재시작에도 실험이 이어져야 한다면
  → **Then** Phoenix식 서버 측 실험 러너(DB 재구성 + 키별 토큰 버킷 + 평가 우선 스케줄링)를 기반으로 삼으십시오.
- **If** 여러 프롬프트/모델 버전을 나란히 놓고 "어떤 케이스가 나빠졌는지"를 사람이 리뷰해야 한다면
  → **Then** Langfuse식 베이스라인 diff 필터와 동적 스코어 컬럼을 우선 도입하십시오.
- **If** 평가 기준이 아직 정해지지 않은 초기 탐색 단계라면
  → **Then** DeepEval `AgentJudge`로 메트릭 후보를 탐색하십시오. 단, 탐색이 끝나면 선택된 메트릭 조합을 **코드로 고정**하고 나서 CI 게이트로 쓰십시오.
- **If** 에이전트 동작이 컨텍스트 캐시·재개·플러그인 같은 앱 전역 설정에 영향을 받는다면
  → **Then** ADK식 "프로덕션 App 복사본으로 평가" 원칙을 반드시 지키십시오. 프레임워크가 ADK가 아니어도 평가 하니스는 프로덕션 팩토리 함수를 그대로 호출해야 합니다.
- **If** judge 비용이 예산을 넘는다면
  → **Then** 결정론적으로 판정 가능한 항목(스키마, 금지어, 도구 호출 여부)을 CODE 평가자로 먼저 분리하십시오. LLM judge는 남은 항목에만 쓰십시오.
- **If** 평가 실행 자체가 관측 대상이고 같은 관측 파이프라인을 공유한다면
  → **Then** 내부 환경 표시를 enum + 큐 메타데이터로 이중 전파해 평가 무한 루프를 막으십시오.

---

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**사내 IT 헬프데스크 에이전트**를 가정합니다.

- 구성: 라우터 에이전트 → (계정 잠금 해제 / VPN 장애 진단 / 장비 신청) 서브에이전트로 핸드오프
- 도구: 사내 디렉터리 조회, 티켓 생성, 지식 베이스 검색(RAG)
- 변경 이벤트: 시스템 프롬프트에 "도구 호출 전에 진단 계획을 먼저 사용자에게 설명하라"를 추가하고, 동시에 라우터 모델을 더 저렴한 모델로 교체하려 합니다.
- 질문: **이 두 변경을 배포해도 되는가? 나빠졌다면 어느 서브에이전트의 어느 케이스에서인가?**

골든 데이터셋은 프로덕션 세션에서 추출한 300건(단일 턴 180, 멀티턴 120)이며, 그중 40건은 "대화 중간 상태에서 시작"하는 케이스입니다.

### 5-2. 실험군

| 실험군 | 구성 | 의도 |
|---|---|---|
| **A (Baseline)** | 최종 응답만 LLM judge 1개로 채점. 평가 하니스가 에이전트를 직접 생성(프로덕션 설정 일부 누락). 실패 케이스는 0점 처리 | 많은 팀이 처음 만드는 형태. "거짓 회귀"의 크기를 재는 기준선 |
| **B (실행 경로 동일화)** | A + 프로덕션 App 팩토리로 평가 실행(ADK식 복사본), 중간 응답 포함 옵션 ON, 추론 실패는 not-evaluated로 분리 | 채점 입력과 실행 경로 차이로 생기는 노이즈 제거 효과 측정 |
| **C (채점기 분리·고정)** | A + 결정론 체크(티켓 스키마, 필수 도구 호출, PII 미노출)를 CODE 평가자로 분리, LLM judge는 고정 스냅샷(프롬프트·모델·threshold 해시), judge 3회 샘플 다수결 | 채점기 자체의 비결정성과 비용 측정 |
| **D (하이브리드)** | B + C + 서버 측 실험 러너(키별 레이트리밋, 평가 우선 스케줄링) + 베이스라인 diff 필터 + 프로덕션 세션 온라인 평가(quiet period 300초) | 오프라인 게이트와 온라인 감시를 같은 채점기 스냅샷으로 연결 |

### 5-3. 측정 지표

- **거짓 회귀율(False Regression Rate):** 동일 에이전트·동일 프롬프트로 두 번 실행했을 때 "회귀"로 판정되는 케이스 비율. 0에 가까워야 합니다.
- **탐지 재현율(Detection Recall):** 의도적으로 주입한 회귀(예: 특정 서브에이전트 프롬프트에서 필수 확인 절차 삭제) 20건 중 게이트가 잡아낸 비율.
- **judge 점수 분산:** 같은 케이스를 5회 채점했을 때 점수의 표준편차.
- **평가 1회당 비용과 실행 시간:** 300건 × 평가자 수 기준 토큰 비용, 벽시계 시간, 레이트리밋으로 인한 중단 횟수.
- **드릴다운 시간:** "평균 점수 하락" 알림에서 원인 케이스와 해당 궤적을 찾기까지 걸린 시간(사람 측정).
- **오프라인-온라인 정합도:** 오프라인 게이트 점수 변화량과 배포 후 1주 온라인 평가 점수 변화량의 방향 일치율.

### 5-4. 검증 가설

1. **H1:** B는 A 대비 거짓 회귀율을 크게 줄입니다. 특히 "계획 먼저 설명" 변경에서 A가 보고하는 회귀의 상당 부분은 중간 응답 누락과 설정 차이 때문일 것입니다.
2. **H2:** C는 A 대비 judge 비용을 줄이면서 점수 분산도 줄입니다. 결정론 항목을 CODE로 빼면 LLM judge 호출 수가 줄고, 다수결이 단일 샘플 노이즈를 흡수할 것입니다.
3. **H3:** 모델 교체로 인한 judge 점수 분포 이동은, 채점기 스냅샷을 고정한 C/D에서만 "에이전트 회귀"로 해석할 수 있습니다. A에서는 채점기와 에이전트 변화가 섞여 구분할 수 없습니다.
4. **H4:** D는 드릴다운 시간을 가장 크게 줄이고, 오프라인-온라인 정합도가 가장 높을 것입니다. 단, 비용은 C보다 높을 수 있으므로 온라인 평가에는 샘플링 비율을 별도로 정해야 합니다.

> **판정 규칙 예시:** 결정론 평가자 중 하나라도 통과율이 베이스라인보다 낮으면 즉시 차단합니다. LLM judge 평가자는 "다수결 점수 하락 ≥ 0.1이면서, 같은 케이스 재실행에서도 재현됨"일 때만 차단합니다.

---

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **judge 모델과 피평가 모델이 같은 계열일 때:** 자기 선호 편향이 생길 수 있습니다. 모델 교체 실험에서 judge가 "자기와 비슷한 문체"에 점수를 더 줄 가능성을 배제할 수 없습니다. 이 장의 네 오픈소스 모두 이 편향을 자동 보정하지 않습니다.
- **세션이 quiet period 이후 재개될 때:** Phoenix v1은 evaluate-once라 후속 활동을 재평가하지 않습니다(#14903 이연). 긴 상담형 세션에서는 "앞부분만 평가된" 점수가 남을 수 있습니다.
- **커스텀 핸드오프 도구명:** ADK의 턴 분할은 `_TURN_ENDING_FUNCTION_CALLS` 집합에 의존합니다. `escalate_to_human` 같은 자체 도구로 넘기면 턴 경계가 어긋날 수 있습니다.
- **긴 트레이스 절단:** DeepEval AgentJudge는 `_MAX_*_CHARS` 상한으로 도구 결과를 잘라 냅니다. 회귀가 잘린 구간에 숨어 있으면 judge가 보지 못합니다.
- **평균에 묻히는 치명적 실패:** `TurnFaithfulnessMetric`처럼 윈도우 점수를 평균하면, 20턴 중 한 턴의 심각한 환각이 희석됩니다. 안전 관련 항목은 평균이 아니라 "최솟값" 또는 "실패 턴 수"로 판정해야 합니다.

### 6-2. 프로덕션 체크리스트

1. **[ ] 채점기 스냅샷이 결과와 함께 저장되는가?** judge 프롬프트, 모델, threshold, 평가자 구현 버전의 해시가 모든 점수 레코드에 붙어 있어야 합니다. 해시가 다른 두 실험의 점수는 비교하지 않습니다.
2. **[ ] 평가 하니스가 프로덕션 팩토리를 그대로 호출하는가?** 캐시, 재개, 플러그인, 도구 목록 설정이 평가에서 빠지지 않았는지 diff로 확인하십시오.
3. **[ ] 추론 실패와 품질 실패가 분리 집계되는가?** not-evaluated 케이스 비율이 임계치를 넘으면 품질 판정 자체를 보류해야 합니다.
4. **[ ] 평가 트레이스가 평가 대상에서 제외되는가?** 내부 환경 표시가 큐 경계를 넘어 전파되는지 통합 테스트로 확인하십시오.
5. **[ ] 레이트리밋과 비용 상한이 실험별로 격리되는가?** 한 실험의 재시도 폭주가 다른 실험이나 온라인 평가를 막지 않아야 합니다. 예산 초과 시 중단 대신 샘플링으로 낮추는 정책도 정해 두십시오.

---

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "LLM judge도 비결정적인데, judge 점수가 0.05 떨어졌다면 그게 회귀인지 노이즈인지 어떻게 판단합니까?"

**모범 사고 흐름:**
1. 먼저 **채점기를 고정했는지** 확인합니다. 프롬프트·모델·threshold 해시가 같지 않으면 비교 자체가 무효입니다. Phoenix의 `EvaluatorRunSpec`이나 온라인 fingerprint가 이 역할을 합니다.
2. 같은 에이전트 출력을 judge로 여러 번 채점해 **채점 노이즈의 분포**를 먼저 측정합니다. 그 분포 폭보다 작은 하락은 회귀로 보지 않습니다.
3. 에이전트 쪽 비결정성도 분리해야 합니다. 같은 입력으로 에이전트를 재실행해 하락이 재현되는 케이스만 회귀 후보로 남깁니다.
4. **트레이드오프:** 다수결 샘플과 재실행을 늘리면 신뢰도는 오르지만 비용이 선형으로 늘어납니다. 그래서 결정론 항목은 CODE 평가자로 빼고, LLM judge는 정말 필요한 항목에만 반복 샘플링을 적용합니다.

### Q2. "DeepEval AgentJudge처럼 judge가 메트릭을 직접 고르게 하면 편한데, 왜 CI 게이트로 쓰면 안 됩니까?"

**모범 사고 흐름:**
1. 회귀 게이트의 전제는 **"두 실험이 같은 자로 재어졌다"**는 것입니다. 메트릭 선택이 LLM에 맡겨지면 실행마다 자 자체가 바뀔 수 있습니다.
2. DeepEval도 이 위험을 일부 인식하고 있습니다. `threshold`, `strict_mode`를 `_JUDGE_SET_ARGUMENTS`로 묶어 judge 에이전트가 건드리지 못하게 한 것이 그 근거입니다. 그러나 "어떤 메트릭을 쓰는가"는 여전히 가변입니다.
3. **실무 해법:** AgentJudge는 탐색 단계에서 후보 메트릭을 찾는 데 쓰고, 선택 결과(`CatalogEntry`의 evaluator_class와 arguments)를 코드로 고정해 CI에 넣습니다.
4. **트레이드오프:** 고정하면 새로운 유형의 실패를 놓칠 수 있습니다. 그래서 주기적으로 AgentJudge를 다시 돌려 메트릭 세트를 갱신하는 "탐색 트랙"을 게이트와 별도로 운영합니다.

### Q3. "온라인 평가를 붙였더니 judge 비용이 트래픽에 비례해 폭증했습니다. 어떻게 설계를 바꾸겠습니까?"

**모범 사고 흐름:**
1. **자기 참조 루프부터 의심합니다.** 평가 트레이스가 다시 평가를 트리거하면 비용이 기하급수로 늘어납니다. Langfuse의 internal env enum + `isLangfuseInternal` 전파처럼 내부 트레이스를 구조적으로 제외해야 합니다.
2. **평가 단위를 바꿉니다.** 스팬마다 평가하는 대신 세션 단위로 묶고 quiet period(Phoenix 기본 300초) 뒤에 한 번 평가하면 호출 수가 줄어듭니다.
3. **멱등성과 샘플링을 둡니다.** 구성 fingerprint로 중복 작업을 막고, `SAMPLED_OUT`·`FILTERED_OUT` 같은 상태로 "평가하지 않은 이유"를 기록합니다. 그래야 나중에 커버리지를 설명할 수 있습니다.
4. **트레이드오프:** evaluate-once와 샘플링은 비용을 통제하지만, 세션 후반 회귀나 드문 실패를 놓칩니다. 고위험 의도(결제, 계정 권한 변경)는 샘플링 대상에서 빼고 전수 평가하는 계층형 정책이 현실적입니다.

### Q4. "평가에서는 통과했는데 프로덕션에서 회귀가 났습니다. 평가 하니스 쪽에서 가장 먼저 무엇을 의심합니까?"

**모범 사고 흐름:**
1. **실행 경로 차이**를 먼저 봅니다. 평가 하니스가 에이전트를 따로 생성하면서 컨텍스트 캐시, 재개 설정, 플러그인을 빠뜨리지 않았는지 확인합니다. ADK가 `app.model_copy(...)`로 프로덕션 App 복사본에 내부 플러그인만 얹는 이유가 이것입니다.
2. **채점 입력 누락**을 봅니다. 최종 응답만 judge에 넘기고 있다면, 도구 호출 전 중간 텍스트에서 생긴 문제(잘못된 안내, 정책 위반)를 볼 수 없습니다(ADK #5316 → #5698).
3. **데이터셋 분포 차이**를 봅니다. 골든 셋이 단일 턴 위주라면 멀티턴·중간 상태 재개 케이스의 회귀는 잡히지 않습니다. pinned session과 이벤트 복원으로 "대화 중간에서 시작하는" 케이스를 추가합니다.
4. **트레이드오프:** 프로덕션과 완전히 같은 경로로 평가하면 외부 도구 호출, 상태 변경 같은 부작용 위험이 생깁니다. 그래서 도구 계층만 샌드박스/모킹으로 바꾸고, 나머지 앱 설정은 그대로 상속하는 경계 설정이 핵심입니다. 이 경계를 어디에 두었는지가 곧 "평가가 보증하는 범위"입니다.
