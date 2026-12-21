---
repo_id: "opencode"
title: "OpenCode"
github: "anomalyco/opencode"
commit_sha: "18fc8016096cb9ba352cfcc2f764d865a3049be1"
chapters: ["01", "06", "09", "13", "05"]
---

# OpenCode 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [anomalyco/opencode](https://github.com/anomalyco/opencode)
- **분석 기준 커밋:** [`18fc8016096c`](https://github.com/anomalyco/opencode/tree/18fc8016096cb9ba352cfcc2f764d865a3049be1)

## 핵심 아키텍처 요약
OpenCode는 Effect-TS 기반의 함수형 코딩 에이전트로, 세션 단위 실행 루프(SessionStep → SessionRestart → SessionCompaction)를 중심으로 동작한다. MCP 서버 연동, 도구 권한 승인(Permission), 컨텍스트 압축(Compaction)이 각각 독립 서비스로 분리되어 있으며, 모든 상태 변이는 Effect의 Fiber/Scope/Layer 시스템을 통해 구조화된다. 장기 작업은 Job/Background 시스템으로 관리되며, 서버 재시작 시 SessionRestart가 고아 실행을 복구한다. 컨텍스트 폭증은 다단계 요약(SUMMARY_TEMPLATE) + 백그라운드 사전 압축(precompute) + 미디어 예산 제한으로 제어된다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `SessionCompaction` | 컨텍스트 토큰 한계 도달 시 대화 히스토리를 구조화된 요약으로 압축하는 서비스. auto/manual/overflow 트리거를 지원하고 백그라운드 사전 압축도 수행 | [compaction.ts](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts) |
| `SessionStep` | 단일 LLM 스텝 실행 루프. 스트림 소비, 도구 병렬 실행, 오버플로우/미디어/서명 오류 복구 분기를 담당 | [step.ts](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/runner/step.ts) |
| `SessionRestart` | 프로세스 크래시/재시작 후 고아 실행을 복구하는 부트 스윕. maxAttempts 초과 시 터미널 이벤트로 종료 | [restart.ts](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts) |
| `SessionModelRequest` | LLM 요청 준비: 출력 토큰 한도 계산, 미디어 예산 적용, 메시지 변환, 도구 스냅샷 구성 | [model-request.ts](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/model-request.ts) |
| `Mcp / McpClient` | MCP 서버 연결 관리, 도구 목록 캐싱, OAuth 인증, 일시적 오류 재시도, 이벤트 스트림 구독 | [index.ts](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/index.ts) |
| `Permission` | 도구 실행 전 권한 검사 및 사용자 승인 게이트. agent create 시 permissions 필드로 deny 규칙 저장 | [permission.js](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/permission.ts) |
| `CodeModeAgentsPlugin` | Code Mode 스크립트에서 서브에이전트(agent()) 생성·대기·결과 수집을 담당하는 플러그인 | [codemode-agents.ts](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/tool/plugin/codemode-agents.ts) |

## 추출된 핵심 메커니즘

### [Ch.01] 다단계 요약 + 백그라운드 사전 압축으로 컨텍스트 폭증 제어
컨텍스트가 임계값에 근접하면 PRECOMPUTE_LEAD(60,000 토큰) 앞에서 백그라운드 Fiber로 요약을 미리 생성한다. 실제 압축 시점에는 이미 완성된 요약을 즉시 교체하여 지연을 최소화한다. 요약은 SUMMARY_TEMPLATE 구조(Objective/Requirements/Decisions/Work State/Next Move/Relevant Files/Important Context)를 강제하며, 최근 대화 일부(keep 토큰)는 원문 그대로 보존한다. 압축 실패 시 SHRINK_STEPS([0.85, 0.7, 0.5, 0.35])로 목표 크기를 단계적으로 줄여 재시도한다.

**동작 흐름:**
- estimatePrompt() → 현재 프롬프트 크기 추정 (측정값 + 문자 기반 추정, CHARS_PER_TOKEN=4)
- precompute() → 컨텍스트가 ceiling - PRECOMPUTE_LEAD(60,000) 토큰에 도달하면 백그라운드 Fiber 시작
- Background Fiber → SUMMARY_TEMPLATE 형식으로 요약 생성, Precomputed 구조체에 저장
- compact(trigger) → auto/overflow/manual 트리거 수신 시 Precomputed 요약 존재 여부 확인
- 요약 교체 → 기존 메시지 히스토리를 compaction 메시지로 대체, keep 토큰만큼 최근 원문 보존
- 실패 시 → SHRINK_STEPS 순서로 목표 크기 축소 후 재시도, PRECOMPUTE_MAX_FAILURES(2) 초과 시 중단

**핵심 파라미터/상수:** `PRECOMPUTE_LEAD = 60,000 토큰 (백그라운드 요약 시작 리드)`, `RESERVE_SHARE = 0.15 (자동 압축 전 여유 비율)`, `RESERVE_MIN = 16,000 토큰 (최소 여유 토큰)`, `SHRINK_STEPS = [0.85, 0.7, 0.5, 0.35] (압축 실패 시 목표 크기 단계)`, `SUMMARY_OUTPUT_FLOOR = 32,000 토큰 (요약 출력 최소 보장)`, `PRECOMPUTED_TAIL_SHARE = 0.4 (교체 시 허용 최대 tail 비율)`, `PRECOMPUTE_MAX_FAILURES = 2 (백그라운드 요약 최대 실패 횟수)`, `CACHE_LIFETIME = 5 * 60,000 ms (프롬프트 캐시 만료 시간)`, `CACHE_MARGIN = 30,000 ms (백그라운드 요약 시작 캐시 여유)`

**실제 구현 코드:**
- [compaction.ts (L122-L173)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L122-L173) — `SHRINK_STEPS, RESERVE_MIN, RESERVE_SHARE, PRECOMPUTE_LEAD, CACHE_LIFETIME, PRECOMPUTED_TAIL_SHARE`: 압축 임계값 및 백그라운드 사전 압축 관련 핵심 상수 정의
- [compaction.ts (L175-L248)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L175-L248) — `buildPrompt, SUMMARY_TEMPLATE, SUMMARY_RULES`: 요약 프롬프트 구조 정의. update 모드에서는 기존 체크포인트를 통합 업데이트
- [compaction.ts (L55-L120)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L55-L120) — `Estimate, Trigger, Outcome, Precomputed, Background`: 압축 트리거 타입(auto/overflow/manual)과 백그라운드 요약 상태 구조체
- [token.ts (L1-L6)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/util/token.ts#L1-L6) — `estimate, CHARS_PER_TOKEN`: 문자 수 기반 토큰 추정 (4자/토큰)

- 📌 **개발자 직접 근거:** compaction.ts L0127-L0132: 'Single steps grew by up to ~22k tokens at p99 in real sessions. How far ahead to start depends on that growth, not on the window, so the lead is fixed.' / compaction.ts L0155-L0164: 'Writing one takes 30-60 s, and in that time the conversation grows by a few thousand tokens at the median but by 25k or more one time in twenty' / plugin/provider/claude-context-caps.ts L0006-L0010: Claude 1M 모델의 실제 작동 창을 432k로 제한하는 이유 명시 ('a session left to grow to the usual 850k pays for about twice the context per step')
- 🧠 **AI 코드 추론:** CACHE_LIFETIME(5분)과 CACHE_MARGIN(30초)을 조합해 프롬프트 캐시가 만료되기 전에만 백그라운드 요약을 시작함으로써 캐시 무효화 없이 압축 준비 가능 / TRANSCRIPT_LEVELS([0, OUTPUTS_CLIPPED, OUTPUTS_REMOVED, USER_ONLY, OMITTED])는 요약 입력 자체가 너무 클 때 도구 출력을 단계적으로 잘라내는 폴백 메커니즘으로, 요약 요청 자체의 overflow를 방지

### [Ch.06] 내구성 있는 재시작 카운터로 크래시 루프 탐지 및 강제 종료
SessionRestart는 부트 시 고아 실행 클레임을 스윕하여 복구를 시도한다. 각 재시도 전 store.countResume()으로 내구성 카운터를 증가시키며, DEFAULT_MAX_ATTEMPTS(10) 초과 시 SessionEvent.Execution.Failed를 발행하고 클레임을 해제한다. 카운터는 SQLite에 영속화되어 프로세스 재시작을 넘어 누적되며, 터미널 이벤트만이 카운터를 리셋한다.

**동작 흐름:**
- 부트 시 resumeSuspendedSessions() 호출 → 고아 클레임 보유 세션 목록 조회
- prepareResume(sessionID) → store.countResume()으로 내구성 카운터 증가
- attempts > maxAttempts(10) → SessionEvent.Execution.Failed 발행 + store.release() + SessionDoorbell.silence() 원자적 실행
- attempts <= maxAttempts → SessionEvent.Synthetic('Continue after restart') 발행 후 세션 재개
- 재개된 세션이 정상 완료 → 터미널 이벤트가 카운터 리셋 및 클레임 해제

**핵심 파라미터/상수:** `DEFAULT_MAX_ATTEMPTS = 10 (최대 재시도 횟수)`, `RESUME_EXHAUSTED = { type: 'aborted', message: 'Execution was interrupted repeatedly and will not be resumed automatically.' }`

**실제 구현 코드:**
- [restart.ts (L52-L70)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L52-L70) — `RESUME_EXHAUSTED, DEFAULT_MAX_ATTEMPTS, Options`: 크래시 루프 종료 메시지와 최대 재시도 횟수 정의
- [restart.ts (L159-L183)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L159-L183) — `prepareResume`: 내구성 카운터 증가 및 임계값 초과 시 터미널 이벤트 발행 로직
- [restart.ts (L100-L117)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/execution/restart.ts#L100-L117) — `Service, resumeSuspendedSessions`: 고아 실행 복구 서비스 인터페이스 및 설계 의도 주석

- 📌 **개발자 직접 근거:** restart.ts L0060-L0067: 'The counter is durable and only a terminal event resets it, so a turn that keeps dying cannot crash-loop across restarts. Turns that complete never accumulate: the budget is per-turn, not per-session.' / restart.ts L0100-L0116: 'Recovery is at-least-once: local coordination prevents concurrent drains, not repeated external side effects after a crash.'
- 🧠 **AI 코드 추론:** store.release()와 SessionDoorbell.silence()를 commit 콜백으로 원자적으로 실행하여 터미널 이벤트 발행과 클레임 해제 사이의 경쟁 조건 방지 / CONTINUE_AFTER_SERVER_RESTART 합성 메시지를 인박스에 주입하여 LLM이 재시작 맥락을 인식하고 완료된 작업을 반복하지 않도록 유도

### [Ch.09] Permission 서비스 기반 도구별 승인 게이트와 deny 규칙 저장
모든 도구 실행 전 permission.assert()를 호출하여 action/resources/save 트리플렛으로 권한을 검사한다. 에이전트 생성 시 permissions 필드에 deny 문자열로 규칙을 저장하며, 런타임에 Permission 서비스가 이를 읽어 DeclinedError 또는 CancelledError를 발생시킨다. MCP 이벤트 도구(list_mcp_events)도 동일한 permission.assert() 패턴을 따른다.

**동작 흐름:**
- agent create → permissions 필드에 'deny' 문자열로 규칙 저장 (PR #24482에서 tools:false → permissions:deny로 수정)
- 도구 실행 시 permission.assert({ action, resources, save, metadata, ...invocation }) 호출
- Permission 서비스 → 저장된 규칙 조회, deny 매칭 시 Permission.DeclinedError 발생
- 사용자 승인 필요 시 UI 게이트 표시 → 승인/거절에 따라 실행 계속 또는 Permission.CancelledError
- SessionModelRequest.ExecuteError = Tool.Error | Permission.DeclinedError | Permission.CancelledError

**핵심 파라미터/상수:** `Permission.DeclinedError, Permission.CancelledError (SessionModelRequest.InteractionError 타입)`, `action: 'opencode_list_mcp_events' (MCP 이벤트 도구 권한 키)`

**실제 구현 코드:**
- [mcp-events.ts (L40-L67)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/tool/plugin/mcp-events.ts#L40-L67) — `permission.assert, list_mcp_events`: MCP 이벤트 목록 도구에서 permission.assert() 패턴 적용 예시
- [model-request.ts (L74-L76)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/model-request.ts#L74-L76) — `InteractionError, ExecuteError`: 권한 오류가 도구 실행 오류 타입 계층에 통합된 구조

- 📌 **개발자 직접 근거:** PR #24482: 'Because the tools field is no longer read by the permission system, any restrictions set during agent creation are silently ignored at runtime.'
- 🧠 **AI 코드 추론:** permission.assert()의 save 파라미터는 승인된 리소스 목록을 세션에 캐싱하여 동일 도구의 반복 호출 시 사용자 프롬프트 없이 통과시키는 메모이제이션 역할로 추정 / Permission.invocation(context)를 통해 호출 컨텍스트(세션ID, 에이전트ID 등)를 권한 검사에 포함시켜 세션별 권한 격리 가능

### [Ch.13] Claude 컨텍스트 창 상한 제한과 캐시 만료 타이밍 기반 압축 스케줄링
ClaudeContextCapsPlugin은 1M 창을 가진 Claude 모델의 실효 컨텍스트를 432,000 토큰으로 제한하여 비용을 절감한다. 백그라운드 압축 시작 조건에 CACHE_LIFETIME(5분)과 CACHE_MARGIN(30초)을 적용하여 프롬프트 캐시가 만료되기 직전에만 새 요약을 시작함으로써 캐시 적중률을 보호한다. 출력 토큰 한도는 outputLimit()에서 실제 입력 토큰 수와 WINDOW_HEADROOM(1%)을 반영하여 동적으로 계산된다.

**동작 흐름:**
- ClaudeContextCapsPlugin → Claude 패밀리 모델 중 창이 432k 초과인 경우 limit.context = 432,000으로 덮어씀
- outputLimit(limit, inputTokens) → min(catalog_limit, OUTPUT_TOKEN_MAX(256k))와 실제 남은 창 공간 중 작은 값 선택
- 남은 창 = floor(context * (1 - WINDOW_HEADROOM)) - measured - ceil(estimated * 1.15)
- 백그라운드 압축 시작 조건 → 캐시 만료까지 CACHE_MARGIN(30초) 이상 남은 경우에만 시작
- 압축 완료 후 새 컨텍스트는 캐시 친화적 구조(요약 + 최근 원문)로 재구성

**핵심 파라미터/상수:** `context = 432,000 (Claude 1M 모델 실효 창 상한, ClaudeContextCapsPlugin)`, `CACHE_LIFETIME = 5 * 60,000 ms = 5분`, `CACHE_MARGIN = 30,000 ms = 30초`, `WINDOW_HEADROOM = 0.01 (출력 한도 계산 시 1% 여유)`, `OUTPUT_TOKEN_MAX = 256,000`, `OUTPUT_TOKEN_MIN = 1,024`, `OUTPUT_TOKEN_FALLBACK = 32,000`, `ESTIMATE_ERROR = 0.15 (토큰 추정 오차율)`

**실제 구현 코드:**
- [claude-context-caps.ts (L1-L29)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/plugin/provider/claude-context-caps.ts#L1-L29) — `ClaudeContextCapsPlugin, context = 432_000`: Claude 1M 모델 컨텍스트 창을 432k로 제한하는 플러그인 전체
- [model-request.ts (L53-L113)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/model-request.ts#L53-L113) — `outputLimit, WINDOW_HEADROOM, OUTPUT_TOKEN_MAX, ESTIMATE_ERROR`: 동적 출력 토큰 한도 계산 함수 및 관련 상수
- [compaction.ts (L161-L164)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/compaction.ts#L161-L164) — `CACHE_LIFETIME, CACHE_MARGIN`: 캐시 만료 타이밍 기반 백그라운드 압축 스케줄링 상수

- 📌 **개발자 직접 근거:** claude-context-caps.ts L0006-L0010: 'a session left to grow to the usual 850k pays for about twice the context per step as one compacted near 367k. Anthropic's default for these models is to compact at 367k: a 400k working window, less 20k for the reply and a 13k buffer.' / compaction.ts L0161-L0164: 'Prompt caches expire this long after their last use unless the model sets cache.ttl. A background summary starts only while this much of the latest response's cache lifetime is left.'
- 🧠 **AI 코드 추론:** 432k 상한은 Anthropic의 기본 압축 임계값(367k)보다 약 65k 높게 설정되어, OpenCode의 RESERVE_SHARE(15%) 적용 시 367.2k에서 압축이 시작되도록 역산된 값 / outputLimit()에서 measured와 estimated를 별도로 처리하는 이유는 프로바이더가 보고한 측정값(정확)과 새 메시지의 추정값(부정확)을 다른 신뢰도로 취급하기 위함

### [Ch.05] MCP 일시적 오류와 논리적 실패 분류 및 차별화 복구
McpClient의 isTransient() 함수는 HTTP 408/429/5xx(501 제외)와 네트워크 TypeError를 일시적 오류로 분류하고, 그 외는 논리적 실패로 처리한다. 일시적 오류는 Schedule 기반 재시도로 복구하며, 논리적 실패(ToolCallError, NotFoundError 등)는 즉시 LLM에 오류 결과로 반환된다. MCP 서버 연결은 McpLifecycle 상태 머신으로 관리되며, 연결 후 404/410은 세션을 잊은 재시작으로 처리한다.

**동작 흐름:**
- MCP 도구 호출 → McpClient.callTool() 실행
- isTransient(error) 판별 → HTTP 408/429/5xx(501 제외) 또는 네트워크 TypeError
- 일시적 오류 → Schedule 재시도 (오버로드/재시작 서버는 보통 1초 내 복구)
- 논리적 실패 → ToolCallError/NotFoundError로 즉시 실패, LLM에 오류 결과 반환
- 연결 후 404/410 → 세션을 잊은 서버 재시작으로 처리 (connected 플래그 기반 구분)
- McpLifecycle.advance() → 모든 상태 전이를 단일 함수로 처리, 도구 목록 변경 시 ToolsChanged 이벤트 발행

**핵심 파라미터/상수:** `DEFAULT_STARTUP_TIMEOUT = 30,000 ms`, `DEFAULT_CATALOG_TIMEOUT = 30,000 ms`, `DEFAULT_EXECUTION_TIMEOUT = 12 * 60 * 60 * 1,000 ms (12시간)`, `ATTACHED_EXECUTION_TIMEOUT = 10 * 60 * 1,000 ms (10분)`, `STARTUP_GRACE_MS = 2,000 ms (모델 호출 시 연결 중 서버 대기)`, `FALLBACK_LIST_TIMEOUT = '5 seconds'`, `ProbeTimeout = 5,000 ms (버전 프로브 타임아웃)`

**실제 구현 코드:**
- [client.ts (L79-L111)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/client.ts#L79-L111) — `isTransient, DEFAULT_STARTUP_TIMEOUT, DEFAULT_EXECUTION_TIMEOUT`: 일시적 오류 분류 함수 및 타임아웃 상수 정의
- [index.ts (L143-L159)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/index.ts#L143-L159) — `advance, McpLifecycle`: MCP 서버 상태 전이 및 도구 목록 변경 감지 로직
- [index.ts (L173-L177)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/index.ts#L173-L177) — `STARTUP_GRACE_MS, FALLBACK_LIST_TIMEOUT`: 연결 중 서버 대기 및 폴백 목록 조회 타임아웃

- 📌 **개발자 직접 근거:** client.ts L0104-L0110: 'Overloaded or restarting servers and dropped connections usually recover within a second. Fetch reports network failures as a TypeError carrying a system error code. 501 means the server will never support the request.' / index.ts L0130-L0132: 'Set once the server connects: a remote server's 404 or 410 after that is a restart that forgot the session, not a server that's gone.'
- 🧠 **AI 코드 추론:** STARTUP_GRACE_MS(2초)는 모델 호출 시작 시점에 아직 연결 중인 MCP 서버를 짧게 기다려 첫 번째 도구 호출 실패를 방지하는 경쟁 조건 완화 장치 / tagged 캐시(ServerEntry.tagged)는 연결의 도구 목록이 변경될 때만 재빌드되어 반복적인 도구 목록 직렬화 비용을 절감
