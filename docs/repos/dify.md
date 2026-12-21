---
repo_id: "dify"
title: "Dify"
github: "langgenius/dify"
commit_sha: "f28ab934c23f7cccd618b131e688406d4d4a4ed8"
chapters: ["07", "03", "10", "18"]
---

# Dify 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [langgenius/dify](https://github.com/langgenius/dify)
- **분석 기준 커밋:** [`f28ab934c23f`](https://github.com/langgenius/dify/tree/f28ab934c23f7cccd618b131e688406d4d4a4ed8)

## 핵심 아키텍처 요약
Dify의 워크플로우는 `WorkflowEntry`가 `graphon`의 `Engine`을 조립해 실행합니다. 엔진은 DAG 그래프, `RuntimeState`/`VariablePool`, `CommandChannel`, 워커 풀(`GRAPH_ENGINE_MAX_WORKERS`)을 받고, `ExecutionLimitsLayer` 같은 레이어로 실행 단계 수와 시간을 제한합니다. 노드 클래스는 `node_factory`가 `graphon.nodes`와 `core.workflow.nodes`를 스캔해 등록한 레지스트리에서 타입과 버전별로 결정합니다. Agent 노드는 `agent_node_kind`에 따라 외부 A2A 노드나 Agent v2(`DifyAgentNode`)로 분기됩니다. Agent v2는 워크플로우 상태를 Agent 백엔드 run 요청으로 변환하고, 백엔드 스트림 이벤트를 `StreamChunkEvent`, agent_log, 도구 활동 스냅샷으로 투영해 실시간으로 노출합니다. 스트림 출력은 `ResponseStreamFilter`가 응답 순서에 맞게 재정렬하며, 이 필터 상태는 일시정지 후 재개할 때 그대로 복원됩니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `WorkflowEntry` | 그래프 엔진 생성 및 실행 진입점. 호출 깊이 제한, 커맨드 채널, 실행 한도 레이어, 재개용 ResponseStreamFilter 주입을 담당 | [workflow_entry.py](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/workflow_entry.py) |
| `DifyNodeFactory / resolve_workflow_node_class` | 노드 모듈 자동 등록과 타입·버전별 노드 클래스 해석(Agent v2, 외부 A2A 분기 포함) | [node_factory.py](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/node_factory.py) |
| `DifyAgentNode` | Agent v2 노드. 백엔드 run을 실행하고 스트림을 소비하며, 출력 라우팅(BRANCH)과 실패 오케스트레이션을 수행 | [agent_node.py](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/agent_node.py) |
| `WorkflowAgentRuntimeRequestBuilder` | VariablePool, 바인딩, 스냅샷을 Agent 백엔드 CreateRunRequest로 변환. 재시도 attempt, 세션 스냅샷, 도구 호출 한도를 함께 전달 | [runtime_request_builder.py](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/runtime_request_builder.py) |
| `WorkflowAgentToolActivityProjector (tool_activity)` | 백엔드 도구 스트림 이벤트를 불변 도구 활동 스냅샷으로 투영. 필드 길이 제한과 비밀값 마스킹 수행 | [tool_activity.py](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py) |
| `Planner prompts` | 자연어 지시를 최소 노드·엣지 JSON 계획으로 만드는 planner→node-builders 파이프라인의 첫 단계. refine 모드 지원 | [planner_prompts.py](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/generator/prompts/planner_prompts.py) |
| `RetrievalService` | 쿼리와 첨부 단위의 병렬 검색, 실패 시 취소, 중복 제거, 점수 정렬 | [retrieval_service.py](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/rag/datasource/retrieval_service.py) |

## 추출된 핵심 메커니즘

### [Ch.07] RuntimeState 직렬화와 스트림 필터 복원으로 일시정지된 그래프를 재개
`WorkflowEntry`는 미리 생성된 `RuntimeState`와 이전 일시정지에서 복원한 `ResponseStreamFilter`를 받아 `Engine`을 재구성합니다. 덕분에 중단 지점부터 실행을 이어갈 수 있습니다. 필터의 `paths_map`에는 이미 스트리밍된 경로가 기록되어 있으므로, 재개 후 중복되거나 누락된 출력을 막습니다. 실행 폭주는 `ExecutionLimitsLayer`(최대 스텝 수, 최대 시간)와 `WORKFLOW_CALL_MAX_DEPTH`로 제한합니다.

**동작 흐름:**
- `WorkflowEntry.__init__`에서 `call_depth`를 `WORKFLOW_CALL_MAX_DEPTH`와 비교해 초과하면 ValueError 발생
- `command_channel`이 없으면 `InMemoryChannel()`을 기본값으로 사용 → 외부에서 일시정지·중단 명령을 주입할 수 있는 통로 확보
- `response_stream_filter`(재개 시 복원본) 또는 새 `ResponseStreamFilter()`를 보관
- `ExecutionLimitsLayer(max_steps, max_time)` 생성 → `Engine(graph, runtime_state, command_channel, workers=GRAPH_ENGINE_MAX_WORKERS, ...)` 조립
- `iter_dify_graph_engine_events`가 `filter_engine_events`로 `HumanInputFormEventFilter`와 `ResponseStreamFilter`를 적용한 이벤트를 산출

**핵심 파라미터/상수:** `dify_config.WORKFLOW_CALL_MAX_DEPTH`, `dify_config.WORKFLOW_MAX_EXECUTION_STEPS`, `dify_config.WORKFLOW_MAX_EXECUTION_TIME`, `dify_config.GRAPH_ENGINE_MAX_WORKERS`

**실제 구현 코드:**
- [workflow_entry.py (L106-L131)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/workflow_entry.py#L106-L131) — `iter_dify_graph_engine_events`: HumanInput 필터와 ResponseStreamFilter를 적용하는 이벤트 파이프라인. 일시정지 시 영속화할 필터와 동일 인스턴스를 써야 함을 명시
- [workflow_entry.py (L154-L212)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/workflow_entry.py#L154-L212) — `WorkflowEntry.__init__`: 호출 깊이 검사, 커맨드 채널, 재개용 필터, ExecutionLimitsLayer, Engine 조립

- 📌 **개발자 직접 근거:** workflow_entry.py L0119-122 docstring: response_stream_filter는 일시정지 시 영속화할 것과 동일한 인스턴스여야 filter의 paths_map이 실제 스트리밍 내역을 반영한다 / workflow_entry.py L0171-172: 이전 일시정지가 있는 재개 실행에는 미리 복원된 필터를 넣고, 없으면 새 ResponseStreamFilter를 기본값으로 사용 / PR #26585: 필요한 상태를 GraphRuntimeState로 옮기고 직렬화·역직렬화 메서드를 제공
- 🧠 **AI 코드 추론:** 실행 상태(RuntimeState)와 출력 순서 상태(ResponseStreamFilter)를 분리해 각각 복원하는 구조라, 재개 시 UI 스트림 정합성까지 보장하려는 의도로 보임 / 실행 한도를 레이어로 구현하면 엔진 코어를 바꾸지 않고 정책을 교체할 수 있지만, 한도 초과 시 부분 결과를 어떻게 처리하는지는 레이어 구현에 의존함

### [Ch.03] planner→node-builders 2단계 생성과 refine 모드 재계획
LLM planner는 노드·엣지 토폴로지, 노드 출력 이름(`node_outputs`), 출력 계약(`node_output_contracts`)만 담은 최소 JSON 계획을 만듭니다. 상세 설정은 노드별 builder가 서로 독립적으로 생성합니다. refine 모드에서는 기존 그래프의 id, 타입, 제목, 엣지(`source_handle` 포함)를 요약해 전달하고, 각 노드에 `keep`/`update`/`add` 액션을 표기하게 해 변경이 필요한 부분만 재계획합니다.

**동작 흐름:**
- `PLANNER_USER_PROMPT`에 mode, instruction, `format_existing_graph_section`, `format_ideal_output_section`, `format_tool_catalogue_section`을 결합
- planner가 nodes, edges, start_inputs, node_outputs, node_output_contracts가 담긴 JSON을 출력
- refine 모드면 각 노드에 action(keep/update/add)을 부여 → keep 노드는 기존 config를 재사용하고, update 노드만 builder가 다시 생성
- 각 builder는 정규화된 계획과 공유 규칙(`CODE_FAILURE_POLICY_RULES`, `VARIABLE_AGGREGATOR_OUTPUT_RULES` 등)을 받아 isolated하게 config를 생성

**핵심 파라미터/상수:** `node_outputs: 노드당 최대 6개 이름, 맵 전체 최대 10개 노드`, `node_output_contracts: meaning 최대 160자, representation 최대 240자`, `label 25자 이하, app_name 30자 이하`

**실제 구현 코드:**
- [planner_prompts.py (L1-L12)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/generator/prompts/planner_prompts.py#L1-L12) — `module docstring`: planner는 최소 토폴로지만 결정하고 무거운 설정 생성은 builder에 맡기는 설계 설명
- [planner_prompts.py (L125-L167)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/generator/prompts/planner_prompts.py#L125-L167) — `PLANNER_SYSTEM_PROMPT rules 12-17`: edges와 source_handle 규칙, refine 액션, node_outputs/contract 상한
- [planner_prompts.py (L220-L267)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/generator/prompts/planner_prompts.py#L220-L267) — `format_existing_graph_section`: refine 시 기존 노드·엣지 형상과 sourceHandle을 요약해 제공
- [builder_prompts.py (L78-L105)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/generator/prompts/builder_prompts.py#L78-L105) — `VARIABLE_AGGREGATOR_OUTPUT_RULES`: planner와 격리된 builder가 공유하는 출력 의미 규칙

- 📌 **개발자 직접 근거:** planner_prompts.py L0009-011: planner는 의도적으로 짧게 유지하고 config 스키마와 기본값은 builder가 담당 / planner_prompts.py L0246-249 주석: planner가 재구성 그래프 엣지의 유일한 출처이므로 실제 handle을 노출하지 않으면 refine이 분기를 조용히 재배선한다 / builder_prompts.py L0078-079: 소비자는 aggregator producer의 config를 보지 못하므로 규칙을 공유
- 🧠 **AI 코드 추론:** 계층적 분해(계획→설정)로 하위 작업을 나누고, 그 사이의 인터페이스를 node_outputs 계약으로 고정해 진행 상태의 일관성을 확보하려는 의도로 보임 / 재계획은 전체 재생성이 아니라 diff(keep/update/add) 방식이라 비용과 회귀 위험을 줄임

### [Ch.10] 쿼리·첨부 병렬 검색 후 중복 제거와 후행 적격성 판정
`RetrievalService.retrieve`는 텍스트 쿼리 1건과 첨부 파일별 검색을 `ThreadPoolExecutor`로 병렬 실행합니다. 결과는 공유 리스트(`all_documents`, `exceptions`)에 모읍니다. 하나라도 실패하면 대기 중인 future를 취소하고 예외를 전파합니다. 결과에는 신뢰 범위 메타데이터를 찍은 뒤 (provider, doc_id) 기준으로 최고 점수 문서만 남기고, 점수순으로 정렬합니다. 임계값 필터링은 영속 적격성이 확정될 때까지 미룹니다.

**동작 흐름:**
- query와 attachment_ids가 모두 없거나 dataset이 없으면 빈 결과 반환
- high_quality 인덱스면 `get_dataset_retrieval_target`으로 대상 확보
- `executor.submit(propagate_context(_retrieve), ...)`로 쿼리와 첨부별 작업 제출
- `as_completed(futures, timeout=3600)` → 예외 발생 시 나머지 future 취소 후 raise
- exceptions가 있으면 ValueError 발생 → `verify_dataset_retrieval_target`으로 준비 상태 확인
- `_retrieval_source_dataset_id`, `_retrieval_allowed_document_ids` 스탬프 → `_deduplicate_documents` → score 내림차순 정렬

**핵심 파라미터/상수:** `max_workers=dify_config.RETRIEVAL_SERVICE_EXECUTORS`, `as_completed timeout=3600`, `default top_k=4, search_method=SEMANTIC_SEARCH, reranking_enable=False`

**실제 구현 코드:**
- [retrieval_service.py (L97-L213)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/rag/datasource/retrieval_service.py#L97-L213) — `RetrievalService.retrieve`: 병렬 제출, 실패 시 취소, 신뢰 범위 메타데이터 스탬프, 중복 제거와 정렬
- [retrieval_service.py (L215-L262)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/rag/datasource/retrieval_service.py#L215-L262) — `_filter_documents_by_vector_score_threshold / _deduplicate_documents`: 후행 임계값 필터와 O(n) 중복 제거 규칙

- 📌 **개발자 직접 근거:** retrieval_service.py L0197-198 주석: 이 값들은 provider 검색 후에 찍히므로 provider 메타데이터가 아니라 신뢰된 쿼리 범위를 나타낸다 / retrieval_service.py L0210-212 주석: 오래된 고득점 벡터가 정식 finalization 전에 현재의 저득점 hit을 축출하면 안 된다 / retrieval_service.py L0221-222 docstring: 하이브리드 검색이 초기 벡터 임계값을 건너뛰고 rerank도 없을 때 사용
- 🧠 **AI 코드 추론:** 근거 문서에 출처와 허용 범위를 서버 측에서 각인해 인용 검증과 권한 누수 방지에 활용하려는 설계로 보임 / fail-fast 정책은 부분 결과로 인한 환각보다 명시적 실패를 선호하는 트레이드오프임

### [Ch.18] Agent v2 도구 스트림을 불변 활동 스냅샷으로 투영하고 think 태그 보정
`tool_activity`는 백엔드 도구 스트림 이벤트를 `<run_id>:<tool_call_id>` ID를 가진 불변 `WorkflowAgentToolActivity` 스냅샷으로 변환합니다. 이 ID 체계 덕분에 병렬로 실행된 동명 호출이나 재시도가 하나로 합쳐지지 않습니다. 필드는 16KB로 자르고, 영속화 시에는 비밀 키와 Bearer 토큰을 마스킹하며 중첩 깊이 16에서 절단합니다. 추론 모델의 닫히지 않은 `<think>` 태그는 `ThinkStreamState`가 청크 단위로 복구합니다.

**동작 흐름:**
- 백엔드 이벤트 → `_ToolStreamPart`(allowlist 필드만 허용)로 파싱
- `_ToolCallState`에 상태 갱신(STARTED/RUNNING/SUCCEEDED/FAILED/CANCELLED/NOT_EXECUTED), 종료 시 `stop_clock`으로 elapsed_time 기록
- live 표시는 `_bounded_text`/`_clip`, 영속화는 `_PersistenceSanitizer.value`와 `_redact_text` 적용
- `_fit_text`로 이진 탐색하며 history 바이트 예산에 맞춤
- 텍스트 스트림은 `ThinkStreamState.feed_text`로 중첩 `<think>`를 보정하고, 도구 호출 중단이나 스트림 종료 시 `close_if_open` 호출

**핵심 파라미터/상수:** `_TOOL_FIELD_LIMIT = 16 * 1024`, `_PersistenceSanitizer depth >= 16 → '[truncated]'`, `_UNFINISHED_TOOL_ERROR = 'Tool call did not return a result.'`, `_EARLY_TOOL_NAMES = shell_run/shell_wait/shell_input/shell_interrupt`

**실제 구현 코드:**
- [tool_activity.py (L108-L125)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L108-L125) — `WorkflowAgentToolActivity`: run_id:tool_call_id 기반 불변 스냅샷 모델
- [tool_activity.py (L228-L269)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L228-L269) — `_PersistenceSanitizer`: 영속화 시 비밀값 마스킹과 깊이 제한
- [tool_activity.py (L307-L316)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/tool_activity.py#L307-L316) — `_fit_text`: JSON 바이트 예산에 맞는 최장 접두사를 이진 탐색
- [think_tags.py (L1-L65)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent/think_tags.py#L1-L65) — `ThinkStreamState`: 스트림 청크의 미닫힘 think 태그 상태 추적과 보정

- 📌 **개발자 직접 근거:** tool_activity.py L0111-112 docstring: id를 <backend run_id>:<tool_call_id>로 두어 병렬 동명 호출과 재시도 시도가 하나로 합쳐지지 않게 함 / tool_activity.py L0003-004: 순수 인메모리이며 상태를 영속하지 않고 allowlist 도구 필드만 읽음 / think_tags.py L0003-006: 도구 호출이 </think> 전에 생성을 중단해 최종 답변이 thinking으로 렌더링되는 문제(issue #41558 링크 주석)
- 🧠 **AI 코드 추론:** 투영 계층을 순수 함수형으로 두어 실시간 이벤트와 이력 재구성에 같은 로직을 재사용하려는 의도로 보임 / think 태그 보정은 모델별 출력 결함을 프로토콜 계층에서 흡수하는 방어적 정규화임

### [Ch.07] Agent v2 출력 검증 실패 시 멱등 키와 세션 스냅샷을 이용한 재시도
`WorkflowAgentRuntimeBuildContext`는 `attempt`(0부터 시작, 재시도마다 증가), `session_snapshot`, `initial_tool_call_limits`, `retry_failures`를 담습니다. `attempt`로 만든 멱등 키 덕분에 백엔드는 각 재시도를 새 요청으로 처리합니다. 출력 검증 재시도에 한해 도구 호출 예약과 안전한 실패 상세를 물려받아, 에이전트가 이전 실패를 반영해 다시 수행합니다. `DifyAgentNode`는 출력 라우트가 켜지면 BRANCH 노드로 동작하며, default-value 에러 전략과 함께 쓰는 것을 거부합니다.

**동작 흐름:**
- 첫 실행은 attempt=0으로 `WorkflowAgentRuntimeRequestBuilder.build` 호출
- `_consume_event_stream`이 종료 이벤트(Succeeded/Failed/Cancelled)를 반환
- `PerOutputTypeChecker`가 출력 타입을 검증하고, 실패하면 `OutputFailureOrchestrator`가 결정
- 재시도 시 attempt+1, `retry_failures`, `initial_tool_call_limits`, `session_snapshot`을 채운 context로 재빌드 → `retry_idempotency_key` 적용

**핵심 파라미터/상수:** `attempt: int = 0`, `session_snapshot: SessionSnapshot | None`, `initial_tool_call_limits: Mapping[str, ToolCallLimitSnapshot] | None`, `WORKFLOW_AGENT_TEXT_VARIABLE_CHARACTER_LIMIT, _WORKFLOW_AGENT_NON_TEXT_CONTEXT_CHARACTER_LIMIT = 2_000`

**실제 구현 코드:**
- [runtime_request_builder.py (L149-L168)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/runtime_request_builder.py#L149-L168) — `WorkflowAgentRuntimeBuildContext`: attempt, session_snapshot, tool call limits, retry_failures 정의
- [agent_node.py (L102-L149)](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent_v2/agent_node.py#L102-L149) — `DifyAgentNode / _TerminalAgentBackendEvent`: 종료 이벤트 타입과 출력 라우팅 BRANCH 전환, default-value 전략 충돌 검증

- 📌 **개발자 직접 근거:** runtime_request_builder.py L0162-163 주석: 첫 실행은 0이고 재시도마다 증가하며, idempotency key를 구동해 백엔드가 각 재시도를 새 요청으로 취급 / runtime_request_builder.py L0166 주석: 출력 검증 재시도만 예약과 안전한 실패 상세를 상속 / agent_node.py L0112-117 docstring: 라우팅 활성 시 필수 switch 출력으로 안정적인 route ID를 선택
- 🧠 **AI 코드 추론:** 실패 원인을 다음 시도의 입력으로 넣는 방식은 국소적 재계획(self-correction)에 해당함 / 재시도 범위를 출력 검증 실패로 한정해 전송 오류와 의미 오류의 처리 경로를 분리함
