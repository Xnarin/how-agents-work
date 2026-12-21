---
repo_id: "codex"
title: "OpenAI Codex CLI"
github: "openai/codex"
commit_sha: "6d5485746bb95778e985fd7045971805cf0fa73e"
chapters: ["09", "01", "15", "14"]
---

# OpenAI Codex CLI 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [openai/codex](https://github.com/openai/codex)
- **분석 기준 커밋:** [`6d5485746bb9`](https://github.com/openai/codex/tree/6d5485746bb95778e985fd7045971805cf0fa73e)

## 핵심 아키텍처 요약
Codex CLI의 Rust 코어(codex-rs/core)는 ThreadManager가 스레드(세션)를 만들고 관리하는 구조입니다. 각 Session은 한 번에 최대 1개의 실행 태스크만 가지며, 사용자 입력이 들어오면 중단될 수 있습니다. 턴 루프(session/turn.rs)는 ToolRouter와 tools::parallel::ToolCallRuntime으로 도구 호출을 처리하고, 토큰 한도에 가까워지면 inline auto compact(로컬 또는 remote v2)로 히스토리를 압축합니다. 모든 셸·파일·네트워크 실행은 PermissionProfile 기반 FileSystemSandboxContext와 managed network proxy를 거칩니다. 위험 행위는 approval_policy가 '언제 승인할지'를, approvals_reviewer가 '누가 승인할지(user 또는 guardian_subagent)'를 결정하는 2축 구조로 게이팅됩니다. 상태 일관성은 Session 내부의 여러 목적별 Semaphore, TaskTracker, CancellationToken으로 보장합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Session` | 스레드별 런타임 상태를 담습니다. 단일 활성 턴, 입력 큐, MCP 갱신, 승인 결과 발행, 설정 영속화 직렬화를 담당합니다. | [session.rs](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs) |
| `Turn loop (run_turn 관련)` | 샘플링, 도구 라우팅·병렬 실행, auto compaction, 재시도와 중단 처리를 수행하는 턴 실행 루프입니다. | [turn.rs](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs) |
| `TurnEnvironment / sandbox_context` | 선택된 실행 환경의 권한 프로필과 추가 grant를 병합해 파일시스템 샌드박스 컨텍스트를 만듭니다. | [turn_context.rs](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn_context.rs) |
| `Network approval` | managed network proxy에서 차단된 요청을 host/protocol/port 단위 승인 흐름으로 연결합니다. | [network_approval.rs](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/tools/network_approval.rs) |
| `MCP tool call` | MCP 도구 호출의 승인(guardian 포함), 결과 truncation, elicitation을 처리합니다. | [mcp_tool_call.rs](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/mcp_tool_call.rs) |
| `ThreadManager` | 스레드 생성·fork·종료를 관리하고 MCP 런타임 갱신 사유를 추적합니다. | [thread_manager.rs](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/thread_manager.rs) |
| `compact_retained_tool_outputs` | compaction 윈도우를 넘어 보존해야 할 도구 출력을 식별합니다. | [compact_retained_tool_outputs.rs](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/compact_retained_tool_outputs.rs) |

## 추출된 핵심 메커니즘

### [Ch.09] approval_policy(언제)와 approvals_reviewer(누가)를 분리한 2축 승인 게이트 + 네트워크 호스트 단위 승인
approval_policy는 승인이 필요한 시점을 정합니다. approvals_reviewer는 그 요청을 사람(user)에게 보낼지, 읽기 전용 guardian 서브에이전트에게 보낼지를 정합니다. 명령, 패치, sandbox 재시도, MCP, managed-network 승인이 모두 같은 경로로 라우팅됩니다. 네트워크 접근은 proxy가 차단한 요청을 environment_id·host·protocol·port 키로 묶어 승인합니다.

**동작 흐름:**
- 도구 실행 요청 → approval_policy(AskForApproval) 평가로 승인 필요 여부 결정
- 승인 필요 → approvals_reviewer에 따라 user 프롬프트 또는 guardian_subagent(GuardianApprovalRequest, GuardianReviewContext)로 라우팅
- guardian 리뷰: read-only sandbox와 approval_policy=never로 실행하고, risk_score < 80일 때만 자동 승인하며, 오류나 타임아웃 시 fail-close
- 네트워크 요청 차단 → HostApprovalKey::from_request(host를 소문자로 정규화) → PendingHostApprovalKey(turn_id, execution_id)로 대기 중인 승인을 식별
- 실행 종료 또는 취소 → NetworkApprovalRegistration::finish/Drop이 active_calls에서 항목 제거 → DeferredNetworkApproval::finish가 결과를 ToolError로 변환하고, 취소된 경우 abandoned 결과를 반환

**핵심 파라미터/상수:** `approvals_reviewer = 'user' | 'guardian_subagent' (PR #13860)`, `guardian 자동 승인 조건 risk_score < 80 (PR #13692)`, `REASON_NOT_ALLOWED = 'not_allowed'`, `ABANDONED_NETWORK_APPROVAL_MESSAGE = 'network approval was cancelled before a decision was returned'`, `HostApprovalKey { environment_id, host, protocol, port }`

**실제 구현 코드:**
- [network_approval.rs (L60-L110)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/tools/network_approval.rs#L60-L110) — `NetworkApprovalRegistration`: registration guard가 Drop 시 active_calls와 call_outcomes에서 자신의 항목을 제거합니다.
- [network_approval.rs (L112-L150)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/tools/network_approval.rs#L112-L150) — `DeferredNetworkApproval::finish`: 취소된 승인은 abandoned 결과로 처리해 ToolError로 변환합니다.
- [network_approval.rs (L182-L210)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/tools/network_approval.rs#L182-L210) — `HostApprovalKey / PendingHostApprovalKey`: environment, host, protocol, port 단위의 승인 키와 turn·execution 단위의 대기 키를 정의합니다.
- [mcp_tool_call.rs (L12-L28)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/mcp_tool_call.rs#L12-L28) — `GuardianApprovalRequest imports`: MCP 도구 호출 경로가 guardian 리뷰와 ApprovalContext/ApprovalResolution에 연결되어 있음을 보여줍니다.
- [mod.rs (L206-L207)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/config/mod.rs#L206-L207) — `resolve_guardian_reviewer`: 설정 단계에서 guardian reviewer와 정책 텍스트를 해석합니다.

- 📌 **개발자 직접 근거:** PR #13860: 'approval_policy still controls when approval is needed / approvals_reviewer controls who reviewable approval requests are routed to' / PR #13692: guardian은 'locked to a read-only sandbox and approval_policy = never', 'fail-closes on timeout, startup failure, malformed output', 'auto-approves only when risk_score < 80' / network_approval.rs L0084-0085 주석: 'The map never owns this guard; cancelling startup therefore removes its entry on drop.' / PR #8442: 'policy evaluation (allowed/denied domain lists; denylist wins; wildcard support)'
- 🧠 **AI 코드 추론:** 승인 항목의 수명을 RAII guard(Drop)에 묶어, 태스크가 취소되거나 패닉이 나도 승인 맵에 고아 항목이 남지 않도록 설계했습니다. / map이 Weak 참조만 보유하게 해 승인 서비스와 실행 수명 간의 순환 소유를 피했습니다. / host를 소문자로 정규화한 키 사용은 대소문자 변형을 이용한 승인 우회와 중복 프롬프트를 동시에 막는 의도로 보입니다.

### [Ch.01] 로컬/원격 inline auto-compaction과 윈도우 간 보존 도구 출력
턴 루프는 토큰 사용량을 추정하다가 한도에 가까워지면 run_inline_auto_compact_task(로컬) 또는 compact_remote_v2(원격)로 히스토리를 압축합니다. 원격 압축이 실패하면 CompactionFallback으로 대체합니다. 압축 시 client_authored이거나 retain_across_windows로 표시된 독립 도구 출력은 다음 윈도우로 보존됩니다. MCP 도구 결과는 truncate_mcp_tool_result로 잘라 히스토리 유입량을 제한합니다.

**동작 흐름:**
- 샘플링 후 approx_tokens_from_byte_count로 토큰 추정 (trace target POST_SAMPLING_TOKEN_ESTIMATE_TARGET)
- AutoCompactTokenLimitScope 기준 초과 → RemoteCompactionSupport 확인 → run_inline_remote_auto_compact_task_v2 또는 run_inline_auto_compact_task 실행
- 원격 실패 시 CompactionFallback 적용, 백그라운드 후보는 BackgroundCompactionCandidate로 관리
- 압축 대상 선정 시 is_retained_tool_output(envelope)이 true인 FunctionCallOutput(call_id None, name Some)을 보존
- compaction 이후 reference_context_item을 비워 다음 정규 턴에서 전체 컨텍스트를 재주입 (PR #12252)

**핵심 파라미터/상수:** `AutoCompactTokenLimitScope`, `retain_across_windows.unwrap_or(client_authored)`, `TruncationPolicy / truncate_mcp_tool_result / DEFAULT_OUTPUT_BYTES_CAP`, `POST_SAMPLING_TOKEN_ESTIMATE_TARGET = 'codex_core::post_sampling_token_estimate'`

**실제 구현 코드:**
- [compact_retained_tool_outputs.rs (L1-L20)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/compact_retained_tool_outputs.rs#L1-L20) — `is_retained_tool_output`: 윈도우를 넘어 보존할 독립 도구 출력을 판별합니다.
- [turn.rs (L15-L18)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L15-L18) — `run_inline_auto_compact_task / CompactionFallback`: 로컬 압축, 원격 v2 압축, fallback 진입점을 가져옵니다.
- [turn.rs (L174-L174)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L174-L174) — `POST_SAMPLING_TOKEN_ESTIMATE_TARGET`: 샘플링 후 토큰 추정에 쓰는 trace 타깃입니다.
- [mcp_tool_call.rs (L113-L118)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/mcp_tool_call.rs#L113-L118) — `truncate_mcp_tool_result`: MCP 결과 truncation 정책과 출력 바이트 상한을 가져옵니다.
- [session.rs (L100-L102)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L100-L102) — `thread_settings_persistence`: 설정, 보존 컨텍스트, realtime carryover 기록을 compaction 체크포인트와 순서화합니다.

- 📌 **개발자 직접 근거:** PR #12252: 'pre-turn compaction requests accidentally include incoming context diffs without the new user message' / session.rs L0100-0101 주석: 'Orders settings, retained context and realtime carryover with compaction checkpoints. Keep this separate from state so storage I/O does not block runtime state access.' / compact_retained_tool_outputs.rs L0001 주석: 'Identifies standalone retained tool outputs in model history.'
- 🧠 **AI 코드 추론:** call_id가 없는 FunctionCallOutput만 보존 대상으로 삼는 것은, 짝이 되는 FunctionCall 없이 독립적으로 존재해도 API 제약을 깨지 않는 항목만 남기려는 의도로 보입니다. / 압축 체크포인트 직렬화용 Semaphore를 SessionState Mutex와 분리해, 디스크 I/O가 런타임 상태 접근을 막지 않도록 하는 트레이드오프를 택했습니다.

### [Ch.15] PermissionProfile + 추가 grant 병합으로 환경별 파일시스템 샌드박스 컨텍스트 생성
각 TurnEnvironment는 자기 PermissionProfile을 기준선으로 갖습니다. 승인된 추가 권한(AdditionalPermissionProfile)은 effective_permission_profile로 병합해 FileSystemSandboxContext를 만듭니다. 경로와 sandbox 백엔드 설정(Windows sandbox level/type, legacy landlock)은 환경이 소유하고, grant는 권한만 덮어씁니다. 셸 스냅샷 캐시 키에 sandbox 식별자를 넣어 서로 다른 샌드박스 간 스냅샷 재사용을 막습니다.

**동작 흐름:**
- TurnEnvironment::permission_profile()로 기준 프로필 조회 (BUILT_IN_READ_ONLY_PROFILE / BUILT_IN_WORKSPACE_PROFILE 등)
- sandbox_context(additional_permissions) → effective_permission_profile(base, grants)
- FileSystemSandboxContext 구성: SandboxOverride::NoOverride, cwd, workspace_roots, executor_windows_sandbox_selection, use_legacy_landlock
- fs_accessor()가 FileSystemEnvironmentAccessor로 모든 파일 접근을 샌드박스 컨텍스트에 묶음
- has_denied_reads()로 플랫폼 경로 규칙(PathConvention)에 맞는 읽기 거부 규칙 확인
- shell_snapshot: credential broker가 켜져 있으면 sandbox.cache_key()를 포함한 ShellSnapshotCacheKey로 캐시 조회 → 없으면 최대 2회 빌드 → 캐시가 32개 이상이면 비움

**핵심 파라미터/상수:** `SandboxOverride::NoOverride`, `ShellSnapshotCacheKey { cwd, shell_path, allow_login_shell, sandbox }`, `shell snapshot cache 상한 32 (초과 시 clear)`, `brokerage 변경 대응 재시도 for _ in 0..2`

**실제 구현 코드:**
- [turn_context.rs (L266-L310)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn_context.rs#L266-L310) — `TurnEnvironment::sandbox_context`: 기본 프로필과 추가 grant를 병합하고 FileSystemSandboxContext를 구성합니다.
- [turn_context.rs (L159-L240)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn_context.rs#L159-L240) — `TurnEnvironment::shell_snapshot`: sandbox 키 기반 셸 스냅샷 캐시, 2회 재시도, 32개 상한을 구현합니다.
- [session.rs (L160-L170)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L160-L170) — `SessionConfiguration::permission_profile_state`: 권한 프로필 상태의 동기화 규약과 legacy sandbox 필드를 정의합니다.
- [mod.rs (L182-L186)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/config/mod.rs#L182-L186) — `BUILT_IN_READ_ONLY_PROFILE / BUILT_IN_WORKSPACE_PROFILE`: 내장 권한 프로필 상수를 가져옵니다.

- 📌 **개발자 직접 근거:** turn_context.rs L0289-0290 주석: 'Grant-adjusted permissions take precedence over the environment's baseline; paths and sandbox backend settings remain environment-owned.' / turn_context.rs L0209-0210 주석: 'Retry once if brokerage changes during startup, without retrying failed or cancelled captures.' / session.rs L0160-0162 주석: 'Keep the constrained profile, active profile id, and profile-defined workspace roots in sync by using the methods below' / session.rs L0166-0167 TODO: legacy thread defaults와 TurnEnvironment::sandbox_context의 정합화 필요
- 🧠 **AI 코드 추론:** 모든 파일 접근을 fs_accessor로 강제해, 도구 구현체가 샌드박스를 우회해 직접 파일시스템에 접근할 여지를 줄였습니다. / 캐시 키에 sandbox 식별자를 넣은 것은 권한 수준이 다른 실행 간에 환경 스냅샷(자격증명 broker 포함)이 섞이지 않게 하려는 보안상 결정으로 보입니다.

### [Ch.14] 세션당 단일 활성 턴과 목적별 Semaphore로 상태 경합 직렬화
Session은 동시에 최대 1개의 태스크만 실행합니다. 도구 호출은 tools::parallel::ToolCallRuntime으로 병렬 실행하되, 결과는 FuturesOrdered로 순서를 보존하는 것으로 보입니다. 공유 자원마다 별도 Semaphore를 둬 각 경쟁 구간을 독립적으로 직렬화합니다. 대상은 초기 prefix 발행, 설정 영속화, network proxy 재빌드입니다.

**동작 흐름:**
- active_turn: Mutex<Option<ActiveTurn>>로 단일 활성 턴 보장
- 모델 출력의 도구 호출 → ToolCallRuntime(parallel)로 실행, SharedTurnDiffTracker로 파일 변경 누적
- initial_context_publication Semaphore: 기준 컨텍스트 설치 전까지 prefix 발행 직렬화
- managed_network_proxy_refresh_lock: 현재 SessionState에서 proxy를 재빌드·적용하는 사이클 직렬화
- mcp_refresh: invalidation 소유 및 refresh 직렬화, 이미 캡처된 호출은 차단하지 않음
- mcp_tool_approval_metadata: 실행 중 MCP 호출의 승인 데이터를 Weak 참조로 조회

**핵심 파라미터/상수:** `initial_context_publication: Semaphore`, `thread_settings_persistence: Arc<Semaphore>`, `managed_network_proxy_refresh_lock: Semaphore`, `McpToolApprovalMetadataMap = HashMap<(McpServerKey, String), Weak<McpToolApprovalContext>>`

**실제 구현 코드:**
- [session.rs (L76-L138)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L76-L138) — `Session`: 단일 태스크 규약과 목적별 Semaphore, TaskTracker, Weak 승인 맵을 정의합니다.
- [turn.rs (L74-L82)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L74-L82) — `ToolRouter / ToolCallRuntime / SharedTurnDiffTracker`: 병렬 도구 런타임과 턴 단위 diff tracker를 가져옵니다.
- [turn.rs (L162-L162)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L162-L162) — `FuturesOrdered`: 순서를 보존하는 future 집합을 가져옵니다.

- 📌 **개발자 직접 근거:** session.rs L0078 주석: 'A session has at most 1 running task at a time, and can be interrupted by user input.' / session.rs L0104-0105 주석: 'Serializes rebuild/apply cycles for the running proxy; each cycle rebuilds from the current SessionState while holding this lock.' / session.rs L0116 주석: 'Owns invalidation and serializes refreshes without blocking captured calls.'
- 🧠 **AI 코드 추론:** FuturesOrdered 사용으로 미루어 보아, 병렬로 실행된 도구 결과를 원래 호출 순서대로 히스토리에 기록해 모델의 call_id 순서 기대를 지키는 것으로 추정됩니다(구현 본문은 제공되지 않음). / proxy refresh를 '현재 상태로부터 매번 재빌드'하는 방식으로 직렬화해, 증분 패치 간 경합 대신 멱등적인 재구성을 택했습니다.

### [Ch.15] 중단·일시정지 시 입력 보존, interrupt 마커 기반 fork, 부작용 없는 요청만 재시도
시작 단계가 블록될 수 있으면 사용자 초기 입력을 TurnContext에 먼저 park합니다. 같은 락 아래에서 '승자'만 입력을 기록하도록 해 중단과 재개 시 입력 유실이나 중복을 막습니다. fork는 미완 턴을 잘라내거나 실제 interrupt와 동일한 <turn_aborted> 마커를 붙여 일관된 상태에서 재개합니다. MCP 재시도는 initialize와 읽기 전용 tools/list로 한정하고, 부작용 가능성이 있는 tools/call은 재시도하지 않습니다.

**동작 흐름:**
- preserve_initial_input_during: can_block이고 입력이 있으면 park_initial_input(take(input))
- lock_active_turn: active_turn의 task가 같은 turn_context(Arc::ptr_eq)인지 확인하고, 아니면 TurnAborted 반환
- prepare 완료 → 같은 락을 다시 획득 → 입력 회수 (승자만 기록)
- ForkSnapshot::TruncateBeforeNthUserMessage(n) 또는 ForkSnapshot::Interrupted(<turn_aborted> 마커 추가)
- approval_publications TaskTracker로 rollout을 닫기 전에 승인 결과와 설정 쓰기를 drain
- RMCP streamable HTTP: initialize 실패 시 transport를 재생성해 재시도, tools/list만 재시도

**핵심 파라미터/상수:** `ForkSnapshot::{TruncateBeforeNthUserMessage, Interrupted}`, `CodexErrorDetails::TurnAborted`, `approval_publications: TaskTracker`, `preserve_review_writes: bool`

**실제 구현 코드:**
- [turn.rs (L183-L219)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L183-L219) — `preserve_initial_input_during`: 블로킹 시작 단계 동안 초기 입력을 park하고 같은 락에서 회수합니다.
- [thread_manager.rs (L231-L274)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/thread_manager.rs#L231-L274) — `ForkSnapshot`: 미완 턴 절단 또는 <turn_aborted> 마커 기반 fork 모드를 정의합니다.
- [session.rs (L84-L90)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L84-L90) — `approval_publications / preserve_review_writes`: 종료 전에 승인 결과를 drain하고, 중단되더라도 리뷰 증거 저장을 마칩니다.

- 📌 **개발자 직접 근거:** turn.rs L0183 주석: 'Keep the initial input recoverable while a startup step can block.' / turn.rs L0202-0203, L0217 주석: 'Suspension can detach the task before we acquire the lock. Park the input first' / 'Only the winner records the input.' / thread_manager.rs L0255-0257 주석: Interrupted 모드는 'appends the same <turn_aborted> marker produced by a real interrupt' / PR #25147: 'Retrying hosted_apps_bridge tools/call ... would risk replaying side-effecting tool calls'
- 🧠 **AI 코드 추론:** Arc::ptr_eq로 턴의 정체성을 비교해, 같은 세션의 새 턴이 이전 턴의 입력을 가로채는 ABA형 경합을 막습니다. / 멱등성을 프로토콜 계층(읽기 전용 메서드)에서 판정해, 도구별 idempotency key 없이도 중복 부작용을 막는 보수적 전략을 택했습니다.
