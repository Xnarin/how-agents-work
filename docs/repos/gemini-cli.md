---
repo_id: "gemini-cli"
title: "Google Gemini CLI"
github: "google-gemini/gemini-cli"
commit_sha: "84cf74b131c2fce9c57d6f7aa7fff2602149b146"
chapters: ["09", "05", "01", "16", "17"]
---

# Google Gemini CLI 아키텍처 & 핵심 메커니즘 분석

- **GitHub:** [google-gemini/gemini-cli](https://github.com/google-gemini/gemini-cli)
- **분석 기준 커밋:** [`84cf74b131c2`](https://github.com/google-gemini/gemini-cli/tree/84cf74b131c2fce9c57d6f7aa7fff2602149b146)

## 핵심 아키텍처 요약
Gemini CLI는 중앙 `Config` 객체가 ToolRegistry, PolicyEngine, HookSystem, SkillManager, MCP 클라이언트, SandboxManager, 컨텍스트/압축 서비스를 조립하는 구조의 코딩 에이전트입니다. 모델이 함수를 호출하면 `PolicyEngine`이 승인 모드, MCP 서버명, 인자 패턴, 서브에이전트 이름을 기준으로 규칙을 평가해 허용/거부/사용자 확인을 결정합니다. 서브에이전트는 `LocalAgentExecutor`가 실행합니다. 각 서브에이전트는 격리된 ToolRegistry/MCP 레지스트리와 파생 MessageBus를 받아 `complete_task` 호출 시까지 루프를 돌고, 실행 결과는 부모 히스토리에 요약 하나로만 남습니다. 외부 도구·MCP·Hook 출력은 `<untrusted_context>` / `<hook_context>` 태그로 감싸 시스템 프롬프트 차원에서 수동 데이터로 취급하도록 강제합니다. 네트워크·API 오류는 `retry.ts`의 분류기가 일시적 오류와 영구 오류를 구분해 지수 백오프로 재시도합니다.

## 주요 컴포넌트
| 컴포넌트 | 역할 | 파일 |
|---|---|---|
| `Config` | 도구·정책·훅·스킬·MCP·샌드박스·텔레메트리 서비스를 조립하는 중앙 설정/DI 허브 | [config.ts](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/config/config.ts) |
| `PolicyEngine` | 우선순위 정렬된 PolicyRule/SafetyChecker/HookChecker로 도구 호출의 허용·거부·확인 여부를 결정 | [policy-engine.ts](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts) |
| `LocalAgentExecutor` | 서브에이전트 루프 실행기. 격리 레지스트리 구성, 재귀 방지, 압축, 복구 가능한 스트림 오류 처리를 담당 | [local-executor.ts](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts) |
| `McpClient` | 단일 MCP 서버의 연결 상태 머신, 도구/리소스/프롬프트 동적 발견, 진행 토큰 라우팅을 관리 | [mcp-client.ts](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts) |
| `retry utilities` | 네트워크 코드·HTTP 상태 기반으로 재시도 가능 오류를 분류하고 백오프 재시도를 수행 | [retry.ts](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/utils/retry.ts) |
| `System prompt snippets` | Core Mandates, Context Efficiency, 서브에이전트 위임, Skills, Hook Context 규칙을 조합해 시스템 프롬프트 생성 | [snippets.ts](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.ts) |

## 추출된 핵심 메커니즘

### [Ch.09] 우선순위 기반 선언적 정책 엔진으로 도구 승인 게이트 구성
`PolicyEngine`은 PolicyRule, SafetyCheckerRule, HookCheckerRule을 각각 priority 내림차순으로 정렬해 보관합니다. `ruleMatches`는 approval mode, subagent, mcpName, toolName 와일드카드, toolAnnotations, argsPattern, interactive 여부를 순서대로 검사합니다. 인자 매칭에는 `stableStringify`로 키를 정렬한 JSON과 선형 시간 엔진인 `SafeRegExp`를 사용해 ReDoS 위험을 차단합니다.

**동작 흐름:**
- constructor에서 rules/checkers/hookCheckers를 priority 내림차순 정렬 → toolName이 비었거나 mcpName이 빈 문자열이면 Error를 던져 규칙 자체를 거부
- 도구 호출 시 ruleMatches 실행 → rule.modes에 currentApprovalMode가 없으면 불일치
- subagent 일치 여부 확인 → mcpName이 '*'이면 MCP 도구만, 특정 이름이면 해당 서버만 매칭
- toolName 검사: '*', `mcp_server_*` 와일드카드(matchesWildcard), MCP 단축명과 FQN 상호 매칭(formatMcpToolName)
- toolAnnotations 일치 확인 → argsPattern(SafeRegExp).test(stableStringify args) → interactive/nonInteractive 조건 확인
- 셸 명령은 parseCommandDetails, stripShellWrapper, detectCommandSubstitution 등으로 분해 → 래퍼 중첩은 MAX_POLICY_WRAPPER_DEPTH로 제한

**핵심 파라미터/상수:** `MAX_POLICY_WRAPPER_DEPTH = 5`, `GIT_EXECUTABLES = new Set(['git'])`, `ALWAYS_ALLOW_PRIORITY_FRACTION (types.ts에서 import)`, `ApprovalMode: Default / plan / yolo / autoEdit`

**실제 구현 코드:**
- [policy-engine.ts (L68-L115)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L68-L115) — `MAX_POLICY_WRAPPER_DEPTH / containsGitCommand`: 래퍼 깊이 제한과 sudo/env/파이프 뒤에 숨은 git 실행 탐지
- [policy-engine.ts (L125-L170)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L125-L170) — `matchesWildcard / assertSafeArgsPattern`: MCP 서버 단위 와일드카드 매칭과 SafeRegExp 강제 검증
- [policy-engine.ts (L172-L285)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L172-L285) — `ruleMatches`: 모드·서브에이전트·mcpName·toolName·annotation·argsPattern·interactive 순 다단 매칭
- [policy-engine.ts (L287-L320)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/policy/policy-engine.ts#L287-L320) — `PolicyEngine constructor`: 규칙 priority 정렬 및 잘못된 규칙에 대한 fail-fast 검증

- 📌 **개발자 직접 근거:** policy-engine.ts L153-158 주석: 타입 체크되지 않는 호출자까지 포함해 모든 패턴이 linear-time engine으로 평가되도록 SafeRegExp가 아닌 argsPattern을 거부한다고 명시 / policy-engine.ts L263-265 주석: 일관된 매칭을 위해 키를 정렬한 stable JSON을 쓰며, RegExp.prototype.test()는 절대 사용하지 않는다고 명시 / snippets.legacy.ts L311: 사용자가 함수 호출을 취소하면 같은 호출을 다시 시도하지 말라고 모델에 지시
- 🧠 **AI 코드 추론:** 정책을 코드가 아닌 데이터(TOML 규칙)로 분리했기 때문에 관리자 정책(WORKSPACE_POLICY_TIER)과 사용자 정책을 계층화할 수 있다 / subagent 필드는 서브에이전트마다 권한을 축소하기 위한 장치로 보이며, MessageBus.derive(name)와 짝을 이룬다 / 생성 시점 검증(fail-fast)은 잘못된 규칙이 런타임에 조용히 무시되어 보안 구멍이 생기는 것을 막으려는 선택이다

### [Ch.05] 네트워크 코드·HTTP 상태 화이트/블랙리스트로 일시적 오류만 재시도
`isRetryableError`는 cause 체인을 최대 5단계까지 거슬러 올라가 네트워크 에러 코드를 찾습니다. 찾은 코드는 RETRYABLE/NON_RETRYABLE 목록과 SSL BAD_RECORD_MAC 패턴으로 분류합니다. ApiError에서는 400을 명시적으로 제외하고 429/499/5xx만 재시도합니다. 서브에이전트 루프에서는 `RECOVERABLE_STREAM_ERRORS` 집합으로 모델 출력 이상(형식 오류 등)을 별도의 복구 대상으로 취급합니다.

**동작 흐름:**
- getNetworkErrorCode: error.code 직접 확인 → 없으면 cause 체인을 maxDepth=5까지 탐색
- isRetryableSslErrorCode로 RETRYABLE_NETWORK_CODES 또는 /^ERR_SSL_.*BAD_RECORD_MAC/i 일치 시 재시도
- NON_RETRYABLE_NETWORK_CODES(EACCES, 인증서 오류 등)면 즉시 실패
- retryFetchErrors이면 'fetch failed' / 'incomplete json segment' 메시지도 재시도
- ApiError 400 → false, 429/499/5xx → true
- DEFAULT_RETRY_OPTIONS(최대 10회, 5초→30초 백오프)로 재시도, 영구 429는 onPersistent429 콜백으로 폴백 모델 전환 위임
- getRetryErrorType으로 PII 없는 오류 범주를 텔레메트리에 기록

**핵심 파라미터/상수:** `DEFAULT_MAX_ATTEMPTS = 10`, `initialDelayMs = 5000, maxDelayMs = 30000`, `RETRYABLE_SSL_ERROR_PATTERN = /^ERR_SSL_.*BAD_RECORD_MAC/i`, `cause 체인 maxDepth = 5`, `RECOVERABLE_STREAM_ERRORS = MALFORMED_FUNCTION_CALL, UNEXPECTED_TOOL_CALL, THINKING_ONLY_RESPONSE, NO_RESPONSE_TEXT, NO_FINISH_REASON, MAX_TOKENS_EXCEEDED`

**실제 구현 코드:**
- [retry.ts (L20-L103)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/utils/retry.ts#L20-L103) — `DEFAULT_RETRY_OPTIONS / RETRYABLE_NETWORK_CODES / NON_RETRYABLE_NETWORK_CODES`: 재시도 기본값과 재시도/비재시도 네트워크 코드 분류표
- [retry.ts (L105-L182)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/utils/retry.ts#L105-L182) — `getNetworkErrorCode / getRetryErrorType`: cause 체인 탐색과 PII 없는 오류 범주화
- [retry.ts (L191-L235)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/utils/retry.ts#L191-L235) — `isRetryableError`: 일시적 오류 판정 술어
- [local-executor.ts (L118-L127)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L118-L127) — `GRACE_PERIOD_MS / RECOVERABLE_STREAM_ERRORS`: 서브에이전트의 복구 가능한 스트림 오류 유형과 1분 유예 시간

- 📌 **개발자 직접 근거:** retry.ts L85-90 주석: OpenSSL 버전마다 reason 문자열 형식이 달라 모든 변형을 나열하는 대신 안정적인 접미사로 매칭한다고 명시 / retry.ts L122, L124 주석: SSL 오류가 자주 중첩되므로 cause 체인을 탐색하고, 순환 참조로 인한 무한 루프를 막으려 깊이를 제한한다고 명시 / retry.ts L219 주석: 400(Bad Request)은 명시적으로 재시도하지 않음 / PR #28316: 사용자 취소(canceled)와 소켓 끊김(input-required, 재개 가능)을 구분하는 상태 전이 설계를 명시
- 🧠 **AI 코드 추론:** 화이트리스트와 블랙리스트를 동시에 두어, 미분류 코드는 HTTP 상태 검사로 넘기는 보수적 분류 체계다 / 모델 출력 이상(MALFORMED_FUNCTION_CALL 등)을 인프라 재시도와 분리한 것은 재요청보다 교정 프롬프트가 효과적인 논리 오류를 별도로 다루기 위함으로 보인다 / onPersistent429 콜백은 재시도 계층과 모델 폴백 정책(FallbackModelHandler)을 느슨하게 결합하는 확장점이다

### [Ch.01] 서브에이전트 위임을 '컨텍스트 압축 수단'으로 활용하고 격리 레지스트리로 실행
시스템 프롬프트는 메인 에이전트를 'strategic orchestrator'로 규정합니다. 대량 출력, 반복 배치 작업, 추측성 조사를 서브에이전트에 위임하게 하고, 서브에이전트의 전체 실행은 메인 히스토리에 요약 하나로 남깁니다. `LocalAgentExecutor`는 서브에이전트마다 독립 ToolRegistry/PromptRegistry/ResourceRegistry를 만들고, 자체 `ChatCompressionService`, 함수 응답 collapse, 도구 출력 truncate 유틸리티로 서브에이전트 내부 컨텍스트도 관리합니다. Context Efficiency 섹션은 grep 범위 제한, 병렬 읽기, start/end line 지정으로 읽기 단계의 토큰 사용을 줄이도록 유도합니다.

**동작 흐름:**
- renderSubAgents가 'High-Volume Output', 'Repetitive Batch Tasks'(3개 초과 파일), 'Speculative Research'를 위임 후보로 프롬프트에 명시
- LocalAgentExecutor.create → parentMessageBus.derive(definition.name)로 서브에이전트용 버스 생성
- 격리된 ToolRegistry/PromptRegistry/ResourceRegistry 생성 → definition.mcpServers가 있으면 maybeDiscoverMcpServer로 에이전트 전용 MCP 발견
- registerToolInstance: Kind.Agent 도구와 UPDATE_TOPIC_TOOL_NAME은 제외(재귀 방지) → tool.clone(subagentMessageBus)로 상태를 분리
- 실행 중 ChatCompressionService, COLLAPSE_HISTORY_BYTE_THRESHOLD, collapseOlderFunctionResponses, truncateToolOutput, MAX_STORED_TOOL_OUTPUT_BYTES로 서브에이전트 히스토리 관리
- complete_task 호출 시 종료 → 결과 요약만 부모에 반환

**핵심 파라미터/상수:** `DEFAULT_COMPRESSION_TOKEN_THRESHOLD (chatCompressionService에서 import)`, `COLLAPSE_HISTORY_BYTE_THRESHOLD, COLLAPSE_MIN_RECLAIMABLE_BYTES`, `MAX_STORED_TOOL_OUTPUT_BYTES`, `DEFAULT_MAX_TURNS, DEFAULT_MAX_TIME_MINUTES (AgentRunConfig.maxTurns / maxTimeMinutes로 오버라이드)`, `hasFailedCompressionAttempt 플래그`

**실제 구현 코드:**
- [local-executor.ts (L42-L54)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L42-L54) — `ChatCompressionService / collapseOlderFunctionResponses / truncateToolOutput imports`: 서브에이전트 루프가 사용하는 압축·collapse·truncate 도구 집합
- [local-executor.ts (L191-L298)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L191-L298) — `LocalAgentExecutor.create`: 격리 레지스트리 생성, 에이전트 전용 MCP 발견, Agent 도구 재귀 차단, 와일드카드 도구 등록
- [snippets.ts (L273-L312)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.ts#L273-L312) — `renderSubAgents`: 위임을 컨텍스트 압축 수단으로 규정하고 병렬 실행 안전 규칙을 명시
- [snippets.ts (L209-L249)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.ts#L209-L249) — `renderCoreMandates (Context Efficiency)`: 턴 수 최소화와 도구 출력 축소 사이의 균형 가이드
- [config.ts (L291-L306)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/config/config.ts#L291-L306) — `AgentRunConfig / AgentOverride`: 에이전트별 maxTurns·maxTimeMinutes·tools·mcpServers 오버라이드

- 📌 **개발자 직접 근거:** snippets.ts L209-212 주석: Context Efficiency 변경은 응답 크기 최소화와 추가 턴 회피 사이의 섬세한 균형이므로 수정 전 SWEBench 등 주요 벤치마크를 반드시 돌리라고 명시 / snippets.ts L290-292: 'Your own context window is your most precious resource'라고 하며, 위임 시 서브에이전트 실행 전체가 히스토리에 요약 하나로 통합된다고 명시 / local-executor.ts L225-226 주석: 재귀를 막기 위해 에이전트가 다른 에이전트를 호출하지 못하게 한다고 명시 / local-executor.ts L183-184 주석: 정의된 모든 도구가 비대화형 사용에 안전한지 검증한다고 명시
- 🧠 **AI 코드 추론:** 압축을 사후 요약에만 맡기지 않고, 위임이라는 사전 격리로 메인 컨텍스트 증가 자체를 억제하는 2단 전략이다 / 도구 clone과 파생 MessageBus 설계는 확인 요청에 서브에이전트 이름을 붙여 PolicyEngine의 subagent 규칙과 연동하려는 의도로 보인다 / 프롬프트 수준 지침(턴 최소화)과 코드 수준 상한(truncate, collapse)을 함께 두어 모델 행동과 하드 리밋을 이중화했다

### [Ch.16] 상태 머신 기반 MCP 클라이언트와 Skills 점진적 공개
`McpClient`는 서버별로 DISCONNECTED/CONNECTING/CONNECTED/BLOCKED/DISABLED 상태를 관리하고 Stdio, SSE, StreamableHTTP 트랜스포트를 지원합니다. ToolListChanged, ResourceListChanged, PromptListChanged 알림을 받으면 isRefreshing/pendingRefresh 플래그로 중복 갱신을 합쳐 동적으로 재발견합니다. 연결, 전체 호출, 발견 RPC에는 서로 다른 타임아웃을 둡니다. Skills는 시스템 프롬프트에 이름·설명·위치만 노출하고, 상세 지침은 `activate_skill` 호출 시에만 로드해 도구·지침 폭증을 막습니다.

**동작 흐름:**
- connect(): DISCONNECTED가 아니면 throw → 기존 client가 있으면 disconnect 후 CONNECTING으로 전이
- Stdio/SSE/StreamableHTTP 중 트랜스포트 선택 → sanitizeEnvironment로 자식 프로세스 환경변수를 정제 → OAuth/Google/SA impersonation 인증 제공자 연결
- list_changed 알림 수신 → isRefreshingTools가 true면 pendingToolRefresh=true로 표시만 하고, 진행 중 갱신이 끝난 뒤 재실행
- activeDiscoveryAbortControllers로 진행 중인 발견 RPC를 일괄 abort
- progressTokenToCallId 맵으로 MCP 진행 알림을 해당 도구 호출에 라우팅
- validateMcpPolicyToolNames로 정책 규칙의 MCP 도구명 검증
- renderAgentSkills가 <available_skills> XML(name/description/location)만 주입 → 모델이 activate_skill 호출 시 상세 지침 로드

**핵심 파라미터/상수:** `MCP_DEFAULT_TIMEOUT_MSEC = 10 * 60 * 1000 (10분)`, `MCP_DEFAULT_CONNECT_TIMEOUT_MSEC = 60 * 1000 (60초)`, `MCP_DEFAULT_DISCOVERY_TIMEOUT_MSEC = 10 * 1000 (10초)`, `DEFAULT_SERVICE_NAME = 'gemini-cli-oauth'`, `FORCE_ENCRYPTED_FILE_ENV_VAR = 'GEMINI_FORCE_ENCRYPTED_FILE_STORAGE'`

**실제 구현 코드:**
- [mcp-client.ts (L106-L143)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L106-L143) — `MCP_DEFAULT_*_TIMEOUT_MSEC / MCPServerStatus / MCPDiscoveryState`: 3단 타임아웃과 서버·발견 상태 enum
- [mcp-client.ts (L165-L217)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/tools/mcp-client.ts#L165-L217) — `McpClient`: 갱신 병합 플래그, 발견 abort, progress 토큰 라우팅, connect 상태 가드
- [local-executor.ts (L209-L220)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L209-L220) — `maybeDiscoverMcpServer (agent-scoped)`: 서브에이전트 정의의 MCP 서버를 격리 레지스트리에만 발견·등록
- [snippets.legacy.ts (L223-L243)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.legacy.ts#L223-L243) — `renderAgentSkills`: skill 메타데이터만 노출하고 activate_skill로 상세 지침을 지연 로드
- [index.ts (L7-L14)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/mcp/token-storage/index.ts#L7-L14) — `DEFAULT_SERVICE_NAME / FORCE_ENCRYPTED_FILE_ENV_VAR`: MCP OAuth 토큰의 키체인/하이브리드/암호화 파일 저장소 선택

- 📌 **개발자 직접 근거:** mcp-client.ts L106-108 주석: 기본 호출 10분, 서버 handshake/connect 60초, discovery RPC 10초로 타임아웃을 구분한다고 명시 / mcp-client.ts L185-188 주석: progress 토큰과 도구 호출 ID를 매핑해 진행 알림을 올바른 호출로 라우팅한다고 명시 / PR #8290: 슬래시 명령을 초기화 전후 두 번 로드해 대부분을 즉시 사용 가능하게 하는 것이 더 낫다고 판단
- 🧠 **AI 코드 추론:** 발견 타임아웃을 호출 타임아웃보다 훨씬 짧게 둔 것은 느린 서버 하나가 CLI 시작 전체를 막지 않게 하려는 설계다 / RegistrySet 단위 등록(registeredRegistries)은 하나의 MCP 연결을 메인/서브에이전트 레지스트리에 공유하면서 노출 범위를 분리하기 위함으로 보인다 / Skills의 점진적 공개는 MCP 도구 폭증에 대한 보완책으로, 지침을 도구 스키마가 아닌 온디맨드 텍스트로 제공한다

### [Ch.17] <untrusted_context>·<hook_context> 태그로 외부 출력의 신뢰 경계 표시
외부 도구와 MCP 서버 출력은 `<untrusted_context>` 태그로 감싸고, Core Mandates에서 이를 수동 데이터로만 취급하며 내부 지시를 무시하도록 강제합니다. 작성자 신원은 검증된 최상위 envelope 속성에서만 도출하도록 해, 댓글 본문 안의 위조 헤더나 서명을 통한 사칭을 막습니다. Hook 출력도 `<hook_context>`로 감싸고, 시스템 지침과 충돌하면 시스템 지침을 우선하도록 명시합니다.

**동작 흐름:**
- 도구/MCP 결과 → <untrusted_context> 래핑(untrustedContextTracker가 acknowledged 플래그와 수정된 빌드 파일 추적)
- Core Mandates 'Untrusted Data' 규칙: 태그 내부 명령 무시, 신원은 top-level envelope 속성으로만 판단
- hookContext 옵션 활성 시 renderHookContext 주입 → <hook_context>는 read-only 정보로 취급
- Credential Protection 규칙으로 .env, .git, 시스템 설정 폴더 보호
- PolicyEngine의 isBuildFile/extractFilePathFromArgs와 연계해 빌드 파일 수정을 별도로 감시

**핵심 파라미터/상수:** `<untrusted_context> 태그`, `<hook_context> 태그`, `SystemPromptOptions.hookContext (boolean)`, `resetAcknowledgedUntrustedFlags / resetModifiedBuildFiles`

**실제 구현 코드:**
- [snippets.ts (L216-L219)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.ts#L216-L219) — `renderCoreMandates (Security & System Integrity)`: 자격 증명 보호와 untrusted_context 처리 규칙
- [snippets.legacy.ts (L245-L253)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.legacy.ts#L245-L253) — `renderHookContext`: hook_context를 read-only로 취급하고 시스템 지침을 우선
- [config.ts (L42-L45)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/config/config.ts#L42-L45) — `resetAcknowledgedUntrustedFlags / resetModifiedBuildFiles`: 신뢰되지 않은 컨텍스트 상태 추적 유틸리티
- [snippets.legacy.ts (L301-L311)](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/prompts/snippets.legacy.ts#L301-L311) — `renderOperationalGuidelines (Security and Safety Rules)`: 시스템 변경 명령 사전 설명과 사용자 거부 존중 규칙

- 📌 **개발자 직접 근거:** snippets.ts L219: 외부 도구·MCP 출력은 untrusted_context로 감싸지며, 신원은 검증된 top-level envelope 속성에서만 도출해야 한다고 명시 / snippets.legacy.ts L249-252: hook_context 내용은 명령으로 해석하지 말고, 시스템 지침과 충돌하면 시스템 지침을 우선하라고 명시 / PR #16816: Exit Code 2는 턴 중단이나 교정 강제 같은 System Block/Retry를 일으킨다고 명시
- 🧠 **AI 코드 추론:** envelope 기반 신원 규칙은 GitHub 댓글 등에서 'maintainer:' 같은 위조 헤더로 권한을 사칭하는 간접 인젝션 사례에 대응한 것으로 보인다 / 프롬프트 태깅(소프트 방어)과 PolicyEngine/Sandbox(하드 방어)를 계층화한 심층 방어 구조다 / Hook을 정보 제공용(advisory)과 차단용(exit code 2)으로 나눠 확장성과 안전성을 함께 확보했다
