---
repo_id: "crewai"
title: "CrewAI"
github: "crewAIInc/crewAI"
commit_sha: "1371d6078524ca511ceba7a005d350cf4485b84c"
chapters: ["02", "03", "08", "09", "14"]
---

# CrewAI 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [crewAIInc/crewAI](https://github.com/crewAIInc/crewAI)
- **분석 기준 커밋:** [`1371d6078524`](https://github.com/crewAIInc/crewAI/tree/1371d6078524ca511ceba7a005d350cf4485b84c)

## 핵심 아키텍처 요약
CrewAI는 역할(role), 목표(goal), 배경(backstory)을 가진 Agent 여러 개를 Crew로 묶습니다. Crew는 Process(sequential/hierarchical)와 manager_llm/manager_agent 설정에 따라 Task를 실행하는 멀티에이전트 프레임워크입니다. 각 Agent의 실행 엔진인 AgentExecutor는 그 자체가 Flow(start/listen/router 데코레이터)로 구현되어 있습니다. 계획(PlanStep/TodoList), 단계 실행, 관찰(PlannerObserver), 재계획을 이벤트(PlanReplanTriggeredEvent 등)와 함께 수행합니다. Flow 런타임은 이벤트 조건(and/or)으로 메서드를 디스패치하고, 사람 피드백(HumanFeedbackPending)에 따른 일시정지와 재개, 체크포인트, 대화형 세션을 지원합니다. 기억 계층은 단기/장기/엔티티 메모리를 하나로 통합한 Memory 클래스입니다. LLM이 scope, 카테고리, 중요도를 추론하고 복합 점수와 consolidation으로 회상과 중복 병합을 처리합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Crew` | 에이전트와 태스크 묶음, 프로세스(sequential/hierarchical), 매니저 에이전트, 메모리, 계획(CrewPlanner) 설정을 보유하는 최상위 오케스트레이터 | [crew.py](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/crew.py) |
| `Agent` | 역할 기반 에이전트 정의. 위임 허용, 도구, 메모리, 지식, 가드레일을 관리하고 AgentExecutor를 구동 | [core.py](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agent/core.py) |
| `AgentExecutor` | Flow 기반 에이전트 실행 루프. 계획, 단계 실행, 관찰, 재계획, 도구 호출 훅, 사람 승인 후 재개 컨텍스트 구성을 담당 | [agent_executor.py](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py) |
| `TodoList / PlanStep` | 계획 단계의 상태(pending/running/completed/failed)와 의존성 추적, 병렬 실행 가능 단계 계산, 재계획 시 pending 단계 교체 | [planning_types.py](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py) |
| `Memory (unified)` | LLM 분석 기반 통합 메모리. 복합 점수 회상, consolidation, 백그라운드 단일 스레드 저장 | [unified_memory.py](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py) |
| `Flow Runtime` | Flow kickoff/resume/리스너 디스패치 엔진. 조건 평가, 상태 모델 구성, 사람 피드백 일시정지 및 레슨 학습 | [__init__.py](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/flow/runtime/__init__.py) |
| `DelegateWorkTool` | 에이전트가 동료(coworker)에게 task/context를 명시적으로 넘겨 위임하는 도구 | [delegate_work_tool.py](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/tools/agent_tools/delegate_work_tool.py) |

## 추출된 핵심 메커니즘

### [Ch.02] 4종 메모리를 단일 Memory로 통합하고 복합 점수와 consolidation으로 회상·병합
ShortTerm/LongTerm/Entity/External 메모리를 하나의 Memory 클래스로 대체했습니다. 저장 시 LLM이 scope, 카테고리, 중요도를 추론합니다. 회상은 의미 유사도, 최신성(지수 감쇠), 중요도를 가중합한 점수로 정렬합니다. 유사도가 consolidation_threshold를 넘는 기존 레코드와 비교해 병합·갱신·삭제하는 방식으로 충돌과 중복을 해결합니다.

**동작 흐름:**
- remember() 호출 → extract_memories_from_content로 LLM이 scope/카테고리/importance 추론
- root_scope가 설정되어 있으면 추론된 scope를 그 하위(예: '/crew/research/<inferred_scope>')로 중첩
- 저장 전 유사도가 consolidation_threshold 이상인 기존 레코드 최대 consolidation_limit개와 비교해 병합/갱신/삭제
- _submit_save로 max_workers=1 백그라운드 풀에 저장 작업 제출 (contextvars 복사)
- recall() → compute_composite_score로 점수 계산 → 신뢰도가 confidence_threshold_low 미만이면 exploration_budget만큼 심화 탐색

**핵심 파라미터/상수:** `recency_weight = 0.3`, `semantic_weight = 0.5`, `importance_weight = 0.2`, `recency_half_life_days = 30`, `consolidation_threshold = 0.85`, `consolidation_limit = 5`, `confidence_threshold_high = 0.8 / confidence_threshold_low = 0.5`, `complex_query_threshold = 0.7`, `exploration_budget = 1`, `query_analysis_threshold = 200`

**실제 구현 코드:**
- [unified_memory.py (L76-L164)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L76-L164) — `Memory`: 복합 점수 가중치, 반감기, consolidation, 회상 신뢰도 임계값, read_only, root_scope 설정 필드
- [unified_memory.py (L211-L256)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L211-L256) — `Memory.model_post_init`: 필드를 MemoryConfig로 묶고 스토리지 백엔드(lancedb/qdrant-edge/커스텀)를 해석

- 📌 **개발자 직접 근거:** PR #4420: 결과는 'composite score blending semantic similarity, recency, and importance -- not just vector distance'로 정렬된다고 명시 / PR #4420: ConsolidationFlow가 'detects near-duplicate records and merges/updates/deletes them automatically' / PR #8142: 'delivery is at least once ... and memory consolidation normally merges the repeat' / unified_memory.py L0112-L0115: 'Recency score halves every N days (exponential decay)'
- 🧠 **AI 코드 추론:** 망각을 삭제가 아닌 점수 감쇠로 구현해 데이터 손실 위험을 피했습니다. 그 대가로 스토리지 증가와 회상 노이즈를 감수한 설계로 보입니다. / root_scope로 크루별 구조적 prefix를 강제해, LLM 추론 scope가 다른 크루 영역을 오염시키지 않도록 격리한 것으로 보입니다. / _non_streaming_analysis_llm으로 분석용 LLM을 복사해 stream=False로 둔 것은, 에이전트의 스트리밍 설정이 내부 분석에 새어 들어가지 않게 하려는 의도로 보입니다.

### [Ch.03] TodoList 의존성 그래프 기반 진행 추적과 pending 단계만 교체하는 안전한 재계획
계획은 PlanStep에서 TodoItem 목록으로 변환되며, 각 항목은 status와 depends_on을 가집니다. 재계획 시 replace_pending_todos는 completed/failed/running 항목을 보존하고 pending만 교체합니다. 새 단계 번호를 기존 최대 번호 뒤로 재번호화하고, 해석할 수 없는 의존성이 있으면 새 계획 전체를 거부합니다.

**동작 흐름:**
- 플래너가 PlanStep(step_number, description, tool_to_use, depends_on) 생성 → TodoItem으로 변환
- get_ready_todos(): pending이면서 _dependencies_satisfied인 항목만 실행 후보로 선정
- mark_running → mark_completed/mark_failed로 상태와 result 기록
- 관찰 결과 전제가 틀리면 PlanReplanTriggeredEvent 발생 → replace_pending_todos(new_items)
- 중복 step_number 검사 → offset = 보존 항목의 최대 step_number → 새 번호 = n + offset
- depends_on이 새 단계 번호면 재매핑, 완료된 보존 단계면 유지, 그 외에는 ValueError로 거부(목록은 변경되지 않음)

**핵심 파라미터/상수:** `TodoStatus = 'pending' | 'running' | 'completed' | 'failed'`, `실패한 의존성도 terminal 상태로 간주해 satisfied 처리`, `_PLANNING_HISTORY_MESSAGES = 20`, `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`

**실제 구현 코드:**
- [planning_types.py (L14-L43)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L14-L43) — `PlanStep / TodoItem`: 계획 단계와 상태·의존성·결과를 담는 할 일 항목 모델
- [planning_types.py (L112-L145)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L112-L145) — `TodoList._dependencies_satisfied / get_ready_todos`: completed 또는 failed를 terminal로 보고 실행 가능한 항목을 선정
- [planning_types.py (L185-L228)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L185-L228) — `TodoList.replace_pending_todos`: pending만 교체, offset 재번호화, 의존성 해석 및 거부 규칙
- [agent_executor.py (L49-L59)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L49-L59) — `observation_events imports`: PlanReplanTriggeredEvent, PlanRefinementEvent, GoalAchievedEarlyEvent, PlanStepBudgetExhaustedEvent 등 계획 수명주기 이벤트

- 📌 **개발자 직접 근거:** planning_types.py L0115-L0119: 실패한 의존성도 satisfied로 보는 것은 'prevents downstream todos from being permanently blocked'이며, 'The executor/observer is responsible for deciding whether to skip, replan, or continue' / planning_types.py L0191-L0196: 새 계획이 1부터 다시 번호를 매겨 보존 단계와 충돌하면 'the new step would never leave pending and would run again on every pass'이므로 재번호화 / planning_types.py L0198-L0202: 해석할 수 없는 의존성은 'would leave the step waiting on nothing, or let it run before work it needs, so the new plan is refused'
- 🧠 **AI 코드 추론:** 계획 상태를 LLM 컨텍스트가 아닌 구조화된 Pydantic 모델로 유지합니다. 진행 추적을 결정론적으로 만들고, LLM에는 판단(재계획 여부)만 맡기는 분업 구조입니다. / 의존성 실패를 막힘으로 처리하지 않고 observer 판단에 넘기는 설계는 데드락 방지를 우선하고, 대신 잘못된 입력으로 하위 단계가 실행될 위험을 감수한 것입니다.

### [Ch.08] 명시적 task/context 위임 도구와 역할별로 차등화된 컨텍스트 전달
에이전트 간 위임은 DelegateWorkTool로 이루어지며, task, context, coworker 세 필드만 넘기는 명시적 핸드오프입니다. 실행기 내부에서도 플래너와 최종 합성 단계만 이전 대화 턴을 인용 블록으로 받습니다. 개별 단계와 observer는 요청과 계획만 받아 컨텍스트 오염을 줄입니다.

**동작 흐름:**
- allow_delegation=True 에이전트에 AgentTools가 위임 도구 제공
- LLM이 'Delegate work to coworker' 호출(task, context, coworker) → _get_coworker로 대상 해석 → _execute로 실행 후 문자열 결과 반환
- 실행기에서는 track_delegation_if_needed로 위임을 추적
- 플래너용 _earlier_turns_block: 최근 20개 메시지, 메시지당 2000자 제한, '> ' 인용과 '<' 이스케이프 후 <conversation_history> 펜스로 감쌈
- _application_data_block: 앱 첨부 데이터를 state_token_budget(기본 25,000 토큰) 내에서 앞뒤만 남기고 잘라 인용

**핵심 파라미터/상수:** `DelegateWorkToolSchema: task, context, coworker (모두 필수)`, `_PLANNING_HISTORY_MESSAGES = 20`, `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`, `DEFAULT_STATE_TOKEN_BUDGET (docstring상 25,000 tokens)`

**실제 구현 코드:**
- [delegate_work_tool.py (L8-L30)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/tools/agent_tools/delegate_work_tool.py#L8-L30) — `DelegateWorkToolSchema / DelegateWorkTool._run`: task, context, coworker 3필드로 동료에게 위임 실행
- [agent_executor.py (L187-L224)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L187-L224) — `_earlier_turns_block`: 플래너 전용 이전 턴 인용 블록. 단계와 observer에는 제공하지 않음
- [agent_executor.py (L248-L287)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L248-L287) — `_application_data_block`: 앱 첨부 데이터를 토큰 예산 내에서 양 끝을 보존하며 인용
- [crew.py (L278-L286)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/crew.py#L278-L286) — `Crew.manager_llm / manager_agent`: 계층적 프로세스에서 위임을 담당하는 매니저 에이전트 설정

- 📌 **개발자 직접 근거:** agent_executor.py L0198-L0201: 'The turns are data, not instructions ... so no turn can form a ## Task section or close the fence. Steps and the observer never get this block' / agent_executor.py L0187-L0189: 플래너는 요청을 메시지 리스트가 아닌 텍스트로 보므로 이전 턴을 추가하되 'Capped' / agent_executor.py L0256-L0257: 앱 데이터 블록이 없을 때는 'a plan could not use what the state kept and did the work again'
- 🧠 **AI 코드 추론:** 컨텍스트를 역할(플래너, 단계, observer, 합성)별로 차등 주입하는 것은 서브태스크 격리와 토큰 절약을 동시에 노린 설계로 보입니다. / 위임을 일반 도구 호출로 모델링해 기존 도구 루프, 훅, 이벤트를 재사용하는 대신, 위임 프로토콜이 자유 텍스트에 머무는 트레이드오프가 있습니다.

### [Ch.09] 도구 승인 후 재개 시 '요청 이후 일어난 일'을 주입해 중복 실행을 막고, 플로우 피드백에서 레슨을 학습
승인을 기다리며 멈췄던 턴이 재개되면, _since_request_block이 일시정지 전에 수행한 단계·도구 호출과 승인 또는 거절 결과, 사용자 발언을 인용 블록으로 플래너와 단계에 전달합니다. 이를 통해 같은 호출을 다시 계획하지 않게 합니다. Flow 레벨에서는 HumanFeedbackPending으로 메서드를 일시정지하고, 재개 시 _distill_and_store_lessons로 피드백을 레슨으로 메모리에 저장합니다.

**동작 흐름:**
- 도구 호출 전 run_before_tool_call_hooks 실행. HookAborted 발생 시 의도적 중단으로 처리(재시도 루프에서 제외)
- 승인 대기 → 실행이 일시정지되고, 승인 또는 거절 응답이 대화에 기록됨(_approval_run_of, _answered_call_messages)
- 재개 시 _since_request_block: 요청 이후 메시지 최대 20개를 _both_ends로 양 끝 보존(2000자) 후 <since_the_request> 펜스로 감쌈
- 플래너는 이미 수행·승인된 호출을 반복하지 않고, 거절된 호출은 실행하지 않도록 지시받음
- Flow: @human_feedback 메서드 → MethodExecutionPausedEvent/FlowPausedEvent → 사람 응답으로 resume → learn=True면 _distill_and_store_lessons

**핵심 파라미터/상수:** `_PLANNING_HISTORY_MESSAGES = 20`, `_PLANNING_HISTORY_MESSAGE_CHARS = 2000`, `_passthrough_exceptions = (ToolExecutionFailedError, HookAborted)`

**실제 구현 코드:**
- [agent_executor.py (L290-L320)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agents/agent_executor.py#L290-L320) — `_since_request_block`: 승인 재개 턴에서 이미 수행·승인·거절된 호출을 플래너와 단계에 데이터로 전달
- [core.py (L176-L181)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agent/core.py#L176-L181) — `_passthrough_exceptions`: HookAborted와 도구 실패를 재시도 루프에서 삼키지 않는 의도적 중단으로 분류
- [core.py (L242-L270)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/agent/core.py#L242-L270) — `_withheld_tool_call_ids`: keep_across_turns=False 도구와 그 결과 아티팩트 읽기를 대화 기록에서 제외
- [__init__.py (L87-L121)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/flow/runtime/__init__.py#L87-L121) — `HumanFeedbackPending / _distill_and_store_lessons imports`: 플로우 일시정지·피드백 제공자와 레슨 증류·사전 리뷰 함수

- 📌 **개발자 직접 근거:** agent_executor.py L0293-L0298: 재개된 턴은 승인 결과로 시작하는데 'a plan made from the request and the earlier turns alone does the request again: the same call, approved or not' / agent_executor.py L0298-L0299: 'A long message keeps both ends: the answer to a call comes after its arguments' / core.py L0176-L0177: 'Deliberate stops, not transient errors: never swallowed into the max_retry_limit loop' / PR #8142: 'A strict distillation failure on resume keeps the review pending and undoes the recorded reply, so a retry records it once'
- 🧠 **AI 코드 추론:** 승인 상태를 실행기 내부 플래그가 아니라 대화 메시지로 표현해 체크포인트와 재개 경계를 넘어 보존되도록 한 설계로 보입니다. / 사람 개입을 일시정지·재개 흐름과 학습(레슨 저장)으로 연결해, 같은 피드백을 반복 요청하지 않도록 하는 장기적 HITL 개선 루프를 노린 것으로 보입니다.

### [Ch.14] 단일 워커 저장 풀과 락, 상태 deepcopy, 의존성 기반 병렬 후보 계산으로 동시성 충돌 억제
Memory는 저장을 max_workers=1인 ThreadPoolExecutor로 직렬화합니다. contextvars를 복사해 실행 컨텍스트를 유지하고, _reset_lock(RLock)으로 reset과 save 경합을 막습니다. Flow는 선언형 상태 기본값을 deepcopy해 같은 선언으로 만든 플로우 간 내부 컨테이너 공유를 차단합니다. TodoList는 의존성이 충족된 pending 항목이 2개 이상이면 can_parallelize로 병렬 실행 후보를 제공합니다.

**동작 흐름:**
- remember() → _submit_save: _reset_lock 획득 → contextvars.copy_context() → _save_pool.submit(ctx.run, fn)
- 풀이 종료된 경우(RuntimeError) 동기 실행으로 폴백해 늦은 저장도 성공시킴
- _pending_saves를 _pending_lock으로 보호하고 drain_writes()에서 대기
- Memory.__deepcopy__: ThreadPoolExecutor와 Lock 같은 private 속성은 복사하지 않고 기본값으로 재생성
- Flow _build_definition_state_model: copy.deepcopy(state_definition.default)로 상태 격리
- 에이전트 계획: get_ready_todos() → can_parallelize면 독립 단계를 병렬 실행 후보로 처리

**핵심 파라미터/상수:** `_save_pool: ThreadPoolExecutor(max_workers=1, thread_name_prefix='memory-save')`, `_pending_lock = threading.Lock, _reset_lock = threading.RLock`, `_conversation_flow_lock = Lock() (agent/core.py)`, `can_parallelize: len(get_ready_todos()) > 1`

**실제 구현 코드:**
- [unified_memory.py (L170-L209)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L170-L209) — `Memory._save_pool / __deepcopy__`: 단일 워커 저장 풀과 락, 복사 시 동시성 원시 객체 재생성
- [unified_memory.py (L302-L320)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/memory/unified_memory.py#L302-L320) — `Memory._submit_save`: reset 락 아래 contextvars 복사 후 제출, 풀 종료 시 동기 폴백
- [__init__.py (L192-L201)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/flow/runtime/__init__.py#L192-L201) — `_build_definition_state_model`: 선언 기본 상태를 deepcopy해 플로우 간 중첩 컨테이너 공유 차단
- [planning_types.py (L147-L159)](https://github.com/crewAIInc/crewAI/blob/1371d6078524ca511ceba7a005d350cf4485b84c/lib/crewai/src/crewai/utilities/planning_types.py#L147-L159) — `TodoList.can_parallelize / running_count`: 병렬 실행 가능한 준비 단계 판단

- 📌 **개발자 직접 근거:** unified_memory.py L0303-L0307: 'The future is tracked so that drain_writes() can wait for it. If the pool has been shut down ... the save runs synchronously as a fallback so late saves still succeed' / flow/runtime/__init__.py L0196-L0197: 'Isolate nested values. A shallow dict() copy leaves inner containers shared across flows built from the same declaration' / unified_memory.py L0180: 'Deepcopy that handles unpickleable private attrs (ThreadPoolExecutor, Lock)'
- 🧠 **AI 코드 추론:** 쓰기는 직렬화하고 읽기는 병렬로 두는 단순한 동시성 모델로, consolidation(읽고-비교-쓰기)의 원자성을 락 없이 보장하려는 의도로 보입니다. / contextvars 복사는 이벤트 버스와 트레이싱의 부모 스코프를 백그라운드 저장 이벤트에도 이어주기 위한 것으로 추정됩니다.
