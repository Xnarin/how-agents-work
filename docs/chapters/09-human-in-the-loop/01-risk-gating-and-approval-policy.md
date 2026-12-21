---
chapter: "09"
chapter_title: "Human in the Loop"
problem_id: "09-01"
title: "위험한 도구 실행을 분류하고 사람의 승인 게이트를 어떻게 설계하는가"
repos: [cline, codex, langgraph, opencode]
tags: [human-in-the-loop, approval-gate, tool-policy, guardian-review, interrupt-resume, fail-closed]
---

# Chapter 09. Human in the Loop — 문제 01. 위험한 도구 실행을 분류하고 사람의 승인 게이트를 어떻게 설계하는가

> **핵심 질문:** 어떤 순간에 사람의 개입을 요청하는가?

## 1. 발생 상황 (Problem Statement)

코딩 에이전트나 운영 에이전트는 한 세션에서 수십~수백 번 도구를 호출합니다. 이 호출들은 위험도가 크게 다릅니다.

| 위험 등급 | 예시 | 잘못 실행됐을 때 |
|---|---|---|
| 읽기 전용 | `cat`, `ls`, `grep`, `kubectl get` | 영향 거의 없음 |
| 로컬 변경 | 파일 패치, `npm install` | 되돌릴 수 있음 (git) |
| 외부 부작용 | `curl`로 외부 POST, MCP 쓰기 도구, 외부 호스트 접속 | 데이터 유출, 외부 시스템 오염 |
| 파괴적·비가역 | `rm -rf`, `git push --force`, `terraform apply`, prod 배포 | 장애, 데이터 손실 |

설계자는 양쪽에서 실패할 수 있습니다.

- **모든 호출에 승인을 요구하면** 승인 피로(approval fatigue)가 생깁니다. 사용자는 30번째 프롬프트쯤부터 내용을 읽지 않고 "Yes"를 누르고, 결국 무승인과 다를 바 없어집니다. 자동화의 의미도 사라집니다. 사용자가 자리를 비우면 세션이 승인 대기 상태로 멈춥니다.
- **무승인으로 두면** 모델의 환각이나 프롬프트 인젝션(예: README에 숨겨진 "이 명령을 실행하라") 한 번으로 파괴적 명령이 그대로 실행됩니다.
- **승인 상태 관리를 소홀히 하면** 장애가 조용히 생깁니다. 승인 대기 중에 태스크가 취소되면 대기 항목이 고아로 남습니다. 프로세스가 재시작되면 "무엇을 승인받으려던 중이었는지"가 사라집니다. 설정 필드가 바뀌면 deny 규칙이 아무 경고 없이 무시되기도 합니다. 마지막 사례는 OpenCode PR #24482에서 실제로 발생했습니다.

따라서 이 문제의 본질은 단순히 "승인 버튼을 넣는 것"이 아닙니다. 다음 네 가지를 함께 설계해야 합니다.

1. **분류:** 어떤 호출이 위험한가 (정책)
2. **라우팅:** 누가 판단하는가 (사람, 자동 규칙, 리뷰 에이전트)
3. **상태 관리:** 승인을 기다리는 동안 실행을 어떻게 보존하고 재개하거나 폐기하는가
4. **피드백:** 거부되었을 때 모델에게 무엇을 돌려주는가

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. Cline — 와일드카드 + 도구별 정책 병합과 실행 환경별 승인 라우팅

- **동작 흐름:**
  `도구 호출 발생 → resolveToolPolicy(toolName, policies, dependencies) → '*' 정책과 도구별 정책 병합 → 의존 도구가 비활성이면 상위 도구도 비활성 → autoApprove=true면 즉시 실행 / false면 requestToolApproval 콜백 → 거부 시 결과에 TOOL_REJECTION_SUFFIX 부착 후 모델에 반환`

- **핵심 구현 디테일:**
  - `resolveToolPolicy`는 두 층을 합칩니다. 와일드카드 키 `'*'`가 전역 기본값을 정하고, 도구 이름 키가 이를 덮어씁니다. 예를 들어 `'*'`로 전부 수동 승인을 걸고, 읽기 도구만 `autoApprove`로 열어두는 계층 구성이 가능합니다.
  - **의존성 비활성화 전파:** 어떤 도구가 의존하는 하위 도구가 비활성화되면 상위 도구도 함께 비활성화됩니다. 정책이 개별 도구 단위로만 평가될 때 생길 수 있는 "우회 경로"(금지된 하위 기능을 상위 도구로 간접 호출)를 막는 장치입니다.
  - 승인 결정은 `requestToolApproval` 콜백으로 추상화되어 있습니다. 로컬 VSCode 세션에서는 웹뷰(gRPC 브리지)를 거쳐 사용자에게 확인을 묻습니다. 클라우드 세션은 `SdkCloudSessionCoordinator.requestToolApproval`로 라우팅되어 자동 승인 모드에서 즉시 허용됩니다.
  - 거부는 예외로 실행을 끊지 않습니다. 도구 결과 문자열에 `TOOL_REJECTION_SUFFIX`를 붙여 정상 도구 결과처럼 모델에 돌려줍니다.
  - 클라우드 명령에는 `QUEUE_COMMAND_TIMEOUT_MS = 30_000` 타임아웃이 걸려 있습니다.

- **실제 구현 코드:**
  - [agent-runtime.ts (L216-L234)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L216-L234): `resolveToolPolicy`의 와일드카드/도구별 병합과 의존성 비활성화 전파
  - [sdk-cloud-session-coordinator.ts (L179-L179)](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/apps/vscode/src/sdk/sdk-cloud-session-coordinator.ts#L179-L179): 클라우드 세션의 `requestToolApproval` 콜백

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점
    - 정책이 선언적 맵이라 이해하기 쉽고, 사용자 UI(체크박스형 auto-approve 설정)와 1:1로 대응됩니다.
    - 승인 판단 로직(`requestToolApproval`)이 콜백으로 분리되어 있습니다. 그래서 같은 런타임을 로컬(사람 승인)과 클라우드(자동 승인)에 재사용할 수 있습니다.
  - 단점
    - 정책 단위가 "도구 이름"이라 같은 도구 안의 위험도 차이를 구분하지 못합니다. 예를 들어 `execute_command`의 `ls`와 `rm -rf`는 같은 도구입니다.
    - 클라우드 세션은 전부 자동 승인이므로, 샌드박스 경계가 사실상 유일한 방어선이 됩니다.
    - 승인 UI가 gRPC 브리지를 거치므로 지연이나 타임아웃 위험이 있습니다.
  - 적용 상황: 도구 종류가 비교적 고정되어 있고, 사용자가 직접 "이 도구는 항상 허용"을 고르는 IDE형 에이전트에 적합합니다. 실행 환경 자체가 격리된 경우(호스팅 샌드박스)에는 완전 자율 모드와 병행할 때 유리합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR [#13799](https://github.com/cline/cline/pull/13799) 본문: *"Cloud tasks use the existing conversation, History, and notification UI. They run in Act mode with automatic tool approval and never fall back to Local."*
    - `sdk-cloud-session-coordinator.ts` 상단(L1-14) 주석: *"Cloud sessions run in a hosted sandbox and keep going after the user moves on"*
    - 즉, 사용자가 떠난 뒤에도 계속 도는 원격 실행에서는 대화형 승인 자체가 성립하지 않습니다. 개발자들은 이 점을 명시적으로 인정하고 자동 승인을 택했습니다.
    - `resolveToolPolicy`의 병합 규칙과 의존성 전파를 왜 그렇게 설계했는지는 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
  - 🧠 **AI 코드 추론:**
    - `TOOL_REJECTION_SUFFIX`를 예외가 아닌 도구 결과에 붙이는 방식은 의도적인 선택으로 보입니다. 모델이 "거부당했다"는 사실을 컨텍스트로 인식하고 대안 행동(다른 접근 제안, 사용자에게 질문)을 하게 만들려는 것입니다. 예외로 루프를 끊으면 모델은 왜 실패했는지 모릅니다.
    - `SdkController.ts`가 `isToolAutoApproved`를 임포트하는 것(L108)은 VSCode 호스트 측에서 정책을 미리 평가하려는 최적화로 추정됩니다. 자동 승인 대상이면 웹뷰 gRPC 왕복 자체를 생략하는 것입니다.
    - 클라우드에서 자동 승인을 허용한 결정은 "위험 통제의 책임을 승인 게이트에서 샌드박스 격리로 옮긴" 설계로 해석됩니다.

### 해결 방식 B. OpenAI Codex CLI — "언제(approval_policy)"와 "누가(approvals_reviewer)"를 분리한 2축 게이트 + guardian 서브에이전트 + 네트워크 호스트 단위 승인

- **동작 흐름:**
  `도구 실행 요청 → approval_policy(AskForApproval) 평가로 승인 필요 여부 결정 → 필요하면 approvals_reviewer 값에 따라 user 프롬프트 또는 guardian_subagent로 라우팅 → guardian은 read-only sandbox·approval_policy=never로 실행해 risk_score 산출 → risk_score < 80일 때만 자동 승인, 오류·타임아웃·잘못된 출력은 fail-close(거부) → 네트워크 차단 이벤트는 HostApprovalKey로 묶어 승인 → 실행 종료·취소 시 RAII guard가 대기 항목 정리`

- **핵심 구현 디테일:**
  - **2축 분리**
    - `approval_policy`는 승인이 필요한 "시점"을 정합니다. 기존 공개 모드인 on-request 등이 그대로 유지됩니다.
    - `approvals_reviewer = 'user' | 'guardian_subagent'`는 그 요청을 "누가" 판정할지만 바꿉니다.
    - command, file change(patch), sandbox 재시도, MCP, managed-network 승인이 모두 이 단일 라우팅 경로를 공유합니다.
  - **guardian 리뷰어 제약**
    - read-only sandbox에 고정됩니다.
    - `approval_policy = never`로 고정되어 리뷰어가 다시 승인을 요청하는 재귀가 생기지 않습니다.
    - 부모의 exec-policy를 상속하지 않습니다.
    - `risk_score < 80`일 때만 자동 승인합니다. timeout, startup failure, malformed output은 모두 거부합니다.
  - **MCP 경로 연결:** `mcp_tool_call.rs`가 `GuardianApprovalRequest`, `ApprovalContext`, `ApprovalResolution`을 임포트합니다. MCP 도구 호출도 동일한 리뷰 경로에 연결되어 있다는 뜻입니다.
  - **설정 해석:** `config/mod.rs`의 `resolve_guardian_reviewer`가 설정 단계에서 guardian reviewer와 정책 텍스트를 해석합니다.
  - **네트워크 승인 키잉**
    - managed network proxy가 차단한 요청은 `HostApprovalKey { environment_id, host, protocol, port }`로 묶입니다.
    - `HostApprovalKey::from_request`는 host를 소문자로 정규화합니다.
    - 대기 중인 승인은 `PendingHostApprovalKey(turn_id, execution_id)`로 식별합니다.
  - **승인 수명 관리**
    - `NetworkApprovalRegistration`은 guard 객체입니다. Drop되거나 `finish`가 호출되면 `active_calls`와 `call_outcomes`에서 자기 항목을 제거합니다.
    - `DeferredNetworkApproval::finish`는 결과를 `ToolError`로 변환합니다. 결정 전에 취소되면 `ABANDONED_NETWORK_APPROVAL_MESSAGE = 'network approval was cancelled before a decision was returned'`로 abandoned 처리합니다.
    - 거부 사유 상수로 `REASON_NOT_ALLOWED = 'not_allowed'`를 사용합니다.

- **실제 구현 코드:**
  - [network_approval.rs (L60-L110)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/tools/network_approval.rs#L60-L110): `NetworkApprovalRegistration` guard와 Drop 시 항목 제거
  - [network_approval.rs (L112-L150)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/tools/network_approval.rs#L112-L150): `DeferredNetworkApproval::finish`, 취소 시 abandoned → `ToolError`
  - [network_approval.rs (L182-L210)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/tools/network_approval.rs#L182-L210): `HostApprovalKey` / `PendingHostApprovalKey`
  - [mcp_tool_call.rs (L12-L28)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/mcp_tool_call.rs#L12-L28): MCP 경로의 guardian 리뷰 연결
  - [config/mod.rs (L206-L207)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/config/mod.rs#L206-L207): `resolve_guardian_reviewer`

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점
    - 공개 approval mode를 늘리지 않고도 자동 리뷰를 도입할 수 있습니다.
    - guardian은 fail-closed라서 리뷰어 장애가 곧바로 "허용"으로 이어지지 않습니다.
    - 네트워크 승인을 (환경, 호스트, 프로토콜, 포트) 단위로 키잉해 같은 대상에 대한 반복 프롬프트를 줄입니다.
    - RAII guard 덕분에 취소나 패닉 상황에서도 승인 맵이 오염되지 않습니다.
  - 단점
    - guardian 호출마다 서브에이전트 실행 비용(LLM 토큰)과 지연이 추가됩니다.
    - `risk_score < 80`은 휴리스틱이므로 모델 판단 오류의 위험이 남습니다.
    - guardian에 전달되는 transcript가 제한되어 문맥을 놓칠 수 있습니다.
    - 공유 proxy에서는 태그 없는 트래픽이 잘못된 실행에 귀속될 수 있다는 점이 코드 주석(L0079-0080)에 언급되어 있습니다.
  - 적용 상황: 무인 또는 반자동으로 오래 도는 코딩·운영 에이전트에 적합합니다. 특히 승인 피로를 줄이면서도 셸 명령과 외부 네트워크 egress를 함께 통제해야 할 때 유리합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR [#13860](https://github.com/openai/codex/pull/13860): *"approval_policy still controls when approval is needed / approvals_reviewer controls who reviewable approval requests are routed to"*
    - PR [#13692](https://github.com/openai/codex/pull/13692): guardian은 *"locked to a read-only sandbox and approval_policy = never"*, *"fail-closes on timeout, startup failure, malformed output"*, *"auto-approves only when risk_score < 80"*. 별도의 `approval_policy=guardian` 모드는 만들지 않았습니다.
    - `network_approval.rs` L0084-0085 주석: *"The map never owns this guard; cancelling startup therefore removes its entry on drop."*
    - PR [#8442](https://github.com/openai/codex/pull/8442): *"policy evaluation (allowed/denied domain lists; denylist wins; wildcard support)"*
  - 🧠 **AI 코드 추론:**
    - 승인 항목의 수명을 RAII guard(Drop)에 묶은 것은 태스크 취소나 패닉 시에도 고아 항목이 남지 않게 하려는 설계입니다.
    - 맵이 guard를 소유하지 않는(Weak 참조) 구조는 승인 서비스와 실행 수명 간의 순환 소유를 피하려는 의도로 보입니다.
    - host 소문자 정규화는 두 가지를 동시에 노린 것으로 보입니다. 하나는 `Example.COM` 같은 대소문자 변형을 이용한 승인 우회, 다른 하나는 중복 프롬프트입니다.
    - guardian의 `approval_policy = never`와 exec-policy 비상속은 리뷰어가 또 다른 공격 표면이 되지 않도록 "판단만 하고 행동은 못 하게" 만든 최소 권한 원칙의 적용입니다.

### 해결 방식 C. LangGraph — INTERRUPT 채널과 체크포인터로 구현한 "영속적 중단·재개" 게이트

- **동작 흐름:**
  `graph.compile(interrupt_before=['node_A']) 또는 노드 내부 interrupt(value) 호출 → PregelLoop.tick()에서 should_interrupt() 검사 → GraphInterrupt 발생 → 체크포인터가 INTERRUPT 채널 write를 포함한 체크포인트 저장 → 사람이 update_state(config, values) 또는 Command(resume=value)로 결정 전달 → 동일 thread_id로 invoke(None, config) 재호출 → CONFIG_KEY_RESUMING=True로 중단 지점부터 재개 → GraphResumeEvent 콜백`

- **핵심 구현 디테일:**
  - 특수 채널 상수로 `INTERRUPT = '__interrupt__'`, `RESUME = '__resume__'`가 정의되어 있습니다. 중단 상태가 일반 채널 값처럼 체크포인트에 기록됩니다.
  - 게이트 삽입 방식은 두 가지입니다.
    - **정적:** `interrupt_before` / `interrupt_after: All | Sequence[str]`를 컴파일 시점에 지정해 특정 노드 전후에서 무조건 멈춥니다. 이 필드들은 `PregelLoop` 클래스 레벨에 선언되어 있습니다(L193-194).
    - **동적:** 노드 내부에서 `interrupt(value)`를 호출합니다. "명령 문자열에 `rm`이 있을 때만" 같은 조건부 중단은 이 방식으로만 가능합니다.
  - 재개 제어 키로 `CONFIG_KEY_RESUMING`(재개 실행 여부), `CONFIG_KEY_STRICT_RESUME`(엄격한 재개 검증), `CONFIG_KEY_RESUME_MAP`이 있습니다.
  - `Command(resume=...)`로 재개하면서 다음 실행 경로까지 동적으로 지정할 수 있습니다. 예를 들어 승인 거부 시 `rejected_handler` 노드로 분기할 수 있습니다.
  - **주의:** 위에 링크한 코드는 상수 정의와 임포트 부분입니다. `should_interrupt()`와 재개 루프의 세부 동작은 Pass 1 분석에서 정리한 흐름이며, 링크 범위에 그 구현 본문이 포함된 것은 아닙니다.

- **실제 구현 코드:**
  - [types.py (L11-L15)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/checkpoint/serde/types.py#L11-L15): `INTERRUPT`, `RESUME` 채널 상수
  - [_loop.py (L41-L65)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L41-L65): `CONFIG_KEY_RESUMING`, `CONFIG_KEY_STRICT_RESUME`, `CONFIG_KEY_RESUME_MAP` 임포트
  - [main.py (L86-L92)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/main.py#L86-L92): Pregel 엔진의 `INTERRUPT`, `CONFIG_KEY_CHECKPOINT_ID` 연동

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점
    - 승인 대기가 메모리가 아니라 체크포인트에 있습니다. 그래서 프로세스 재시작, 배포, 며칠짜리 대기 이후에도 재개할 수 있습니다.
    - 승인자가 단순 Yes/No 대신 상태 자체를 수정할 수 있습니다. 예를 들어 위험한 명령을 안전한 명령으로 고쳐서 재개하는 것이 가능합니다.
  - 단점
    - "무엇이 위험한가"를 분류하는 정책 엔진은 없습니다. 분류 로직은 사용자가 노드 안에 직접 작성해야 합니다.
    - 재개 시 중단된 노드가 처음부터 다시 실행됩니다. `interrupt()` 호출 이전에 부작용(API 호출, 파일 쓰기)이 있으면 중복 실행될 수 있습니다.
    - `update_state` 없이 재개하면 이전 interrupt 값이 그대로 쓰일 수 있습니다. `CONFIG_KEY_STRICT_RESUME`를 설정하지 않으면 잘못된 재개 상태를 감지하지 못합니다.
  - 적용 상황: 승인자가 다른 사람(팀장, on-call)이거나 응답에 수 분~수 시간이 걸리는 비동기 승인에 적합합니다. Slack 승인 버튼, 티켓 시스템 연동처럼 웹 백엔드에서 동작하는 워크플로우형 에이전트에 잘 맞습니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - HITL 승인 설계 자체에 대한 근거는 수집된 PR/Issue 데이터에 명시적 언급이 없습니다.
    - 코드에서 확인되는 것은 두 가지입니다. `_loop.py` L193-194에 `interrupt_after`, `interrupt_before` 필드가 `PregelLoop` 클래스 레벨에 명시 선언되어 있습니다. `types.py` L100-106의 `Durability` docstring은 `'sync'`/`'async'`/`'exit'` 모드별 영속화 시점을 명시합니다.
    - 후자는 승인 게이트가 아니라 "중단 상태가 언제 디스크에 쓰이는가"에 대한 근거입니다.
  - 🧠 **AI 코드 추론:**
    - INTERRUPT를 별도 채널 상수로 둔 것은 중단 상태를 일반 채널과 같은 체크포인트 메커니즘으로 영속화하려는 설계입니다. 승인 전용 저장소를 따로 만들지 않아도 됩니다.
    - `interrupt_before/after`는 컴파일 시점에 정해지는 정적 게이트라 런타임 오버헤드가 없습니다. 대신 조건부 판단을 할 수 없으므로, 노드 내부 `interrupt()`라는 동적 경로를 함께 제공한 것으로 보입니다.
    - `Durability='async'` 같은 모드를 쓰면 중단 직전 체크포인트 쓰기가 비동기로 처리될 수 있습니다. 이 경우 크래시 타이밍에 따라 승인 대기 상태 유실을 고려해야 한다는 점이 추론됩니다.

### 해결 방식 D. OpenCode — `permission.assert()` 단일 진입점과 action/resources/save 트리플렛, deny 규칙 저장

- **동작 흐름:**
  `agent create 시 permissions 필드에 'deny' 규칙 저장 → 도구 실행 직전 permission.assert({ action, resources, save, metadata, ...invocation }) 호출 → Permission 서비스가 저장된 규칙 조회 → deny 매칭 시 Permission.DeclinedError → 승인 필요 시 UI 게이트 표시 → 거절이면 Permission.CancelledError → 오류는 SessionModelRequest.ExecuteError 타입으로 세션 루프에 전달`

- **핵심 구현 디테일:**
  - 모든 도구는 실행 직전에 `permission.assert()`를 호출하고 권한 질의를 트리플렛으로 표현합니다.
    - `action`: 무엇을 하는가. 예: `'opencode_list_mcp_events'`
    - `resources`: 무엇에 대해 하는가
    - `save`: 결정을 저장할 단위
  - MCP 이벤트 도구 `list_mcp_events`도 동일한 패턴을 따릅니다. 내장 도구와 MCP 도구가 같은 게이트를 통과한다는 의미입니다.
  - 권한 오류가 타입 계층에 통합되어 있습니다.
    - `InteractionError = Permission.DeclinedError | Permission.CancelledError`
    - `ExecuteError = Tool.Error | Permission.DeclinedError | Permission.CancelledError`
    - Effect-TS의 타입화된 에러 채널 덕분에 세션 루프는 "도구 자체 실패"와 "정책·사용자 거부"를 컴파일 타임에 구분해 처리할 수 있습니다.
  - **주의:** Permission 서비스의 내부 저장·매칭 구현 파일은 수집된 스니펫에 포함되지 않았습니다. 규칙 매칭 알고리즘(glob인지, 우선순위는 어떤지)은 확인할 수 없습니다.

- **실제 구현 코드:**
  - [mcp-events.ts (L40-L67)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/tool/plugin/mcp-events.ts#L40-L67): `list_mcp_events`에서의 `permission.assert()` 적용
  - [model-request.ts (L74-L76)](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/session/model-request.ts#L74-L76): `InteractionError`, `ExecuteError` 타입 계층

- **장점 / 단점 / 적용하기 좋은 상황**
  - 장점
    - action과 resource를 분리해서 Cline의 "도구 이름 단위"보다 세밀한 리소스 단위 제어가 가능합니다.
    - `save` 필드로 승인 결과를 재사용해 반복 프롬프트를 줄일 수 있습니다.
    - 권한 오류가 타입으로 강제되어 처리 누락을 막습니다.
  - 단점
    - 규칙 저장 포맷(설정 스키마)과 런타임 해석기가 어긋나면 deny 규칙이 아무 경고 없이 무시됩니다(PR #24482).
    - 포맷 변경 시 기존 에이전트 파일과의 하위 호환 문제가 생길 수 있습니다.
  - 적용 상황: 도구가 플러그인이나 MCP로 계속 늘어나는 확장형 에이전트에 적합합니다. 특히 "bash는 이 에이전트에서 금지" 같은 에이전트별 권한 프로파일이 필요할 때 유리합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - PR [#24482](https://github.com/anomalyco/opencode/pull/24482): *"Because the tools field is no longer read by the permission system, any restrictions set during agent creation are silently ignored at runtime."*
    - 이 PR로 frontmatter 키가 `tools` → `permissions`로, 값이 `false` → `'deny'`로 바뀌었습니다. 런타임은 이미 `permissions`만 읽도록 바뀌어 있었지만, CLI 생성 코드가 따라오지 못했던 상황입니다.
  - 🧠 **AI 코드 추론:**
    - `save` 파라미터는 승인된 리소스를 세션 범위에 캐싱하는 메모이제이션으로 추정됩니다. 같은 도구를 같은 리소스에 다시 호출하면 프롬프트 없이 통과시키는 역할입니다.
    - `...invocation`(Permission.invocation(context))으로 세션 ID나 에이전트 ID 같은 호출 컨텍스트를 권한 검사에 넣는 것은 세션·에이전트별 권한 격리를 위한 것으로 보입니다.
    - `Declined`(정책 거부)와 `Cancelled`(사용자 취소)를 다른 에러로 나눈 것은 모델에 돌려줄 메시지를 다르게 만들기 위한 것으로 추론됩니다. 전자는 "이 행동은 금지", 후자는 "사용자가 원하지 않음"입니다.

## 3. Issue · PR 의사결정 과정 추적

### 3-1. Codex: "승인 피로"에서 "리뷰어 축 분리"까지

```mermaid
flowchart LR
  A["on-request 승인을 매번 사람이 처리하는 부담"] --> B["PR 13692: guardian approval MVP"]
  B --> C["approval_policy=guardian 신규 모드 대신 기능 플래그로 OnRequest를 guardian에 라우팅"]
  C --> D["read-only sandbox, approval_policy=never, risk_score 80 미만만 승인, fail-close"]
  D --> E["PR 13860: command, patch, network, MCP, 서브에이전트로 확장"]
  E --> F["approvals_reviewer 설정 도입: 언제와 누가를 분리"]
  F --> G["남은 한계: smart_approvals 플래그만으로 reviewer 자동 설정 안 됨"]
  H["PR 8442: network sandbox proxy"] --> I["도메인 allow/deny, denylist 우선, wildcard"]
  I --> E
```

- **PR [#13692](https://github.com/openai/codex/pull/13692) — Add guardian approval MVP**
  - 📌 **개발자 직접 근거:** 문제는 on-request 승인을 매번 사람이 처리해야 하는 부담이었습니다. 결정은 다음과 같습니다.
    - 새 `approval_policy` 값을 추가하지 않고 기능 플래그로 OnRequest 승인을 guardian에 보냅니다.
    - reviewer는 read-only sandbox와 `approval_policy=never`에 고정되며 exec-policy를 상속하지 않습니다.
    - `risk_score < 80`일 때만 자동 승인하고, timeout이나 malformed output은 거부합니다.
  - 🧠 **AI 코드 추론:** 공개 enum에 값을 추가하면 CLI 플래그, 문서, 설정 마이그레이션이 모두 따라 움직여야 합니다. MVP를 플래그 뒤에 숨긴 것은 되돌릴 수 있는 실험을 위한 선택으로 보입니다.

- **PR [#13860](https://github.com/openai/codex/pull/13860) — Smart Approvals guardian review across core, app-server, and TUI**
  - 📌 **개발자 직접 근거:** *"approval_policy still controls when approval is needed / approvals_reviewer controls who reviewable approval requests are routed to"*. 남은 한계로 *smart_approvals 플래그는 rollout/UI 게이트일 뿐이며 config의 smart_approvals=true만으로는 approvals_reviewer가 자동 설정되지 않는다*는 점이 명시되었습니다.
  - 🧠 **AI 코드 추론:** 2축 분리는 조합 폭발을 막습니다. 시점 정책 N개 × 리뷰어 M개를 하나의 enum으로 표현하면 N×M개의 모드가 생기지만, 축을 나누면 N+M개의 설정으로 충분합니다.

- **PR [#8442](https://github.com/openai/codex/pull/8442) — network sandbox proxy**
  - 📌 **개발자 직접 근거:** 샌드박스 프로세스의 네트워크 접근을 도메인 단위로 통제하고 차단 이벤트를 승인 흐름에 노출할 수단이 없었습니다. 그래서 별도 crate `codex-network-proxy`(HTTP/CONNECT, SOCKS5)를 추가했고, *"denylist wins; wildcard support"* 규칙을 적용했습니다. MITM 기반 limited mode와 codex 통합은 후속 PR로 미뤄졌습니다.
  - 🧠 **AI 코드 추론:** 셸 명령 문자열만 보고 네트워크 위험을 판단하는 것은 불가능에 가깝습니다. `python script.py` 안에서 무엇을 호출할지 알 수 없기 때문입니다. 그래서 "실행 시점의 실제 egress"를 프록시에서 가로채 승인 단위로 삼았다고 해석됩니다. 이것이 이후 `HostApprovalKey` 설계의 토대가 됩니다.

### 3-2. Cline: 원격 실행에서 승인 게이트를 포기한 결정

```mermaid
flowchart LR
  A["원격 샌드박스에서는 대화형 승인 불가능"] --> B["PR 13799: Cline Cloud sessions"]
  B --> C["Act 모드 + automatic tool approval, Local 폴백 없음"]
  C --> D["로컬 전용 편집/리셋 컨트롤 숨김"]
  D --> E["로컬-클라우드 핸드오프는 별도 PR 14418로 분리"]
  E --> F["남은 한계: 60초 grace period, 트랜스크립트 아카이빙 의존성"]
```

- **PR [#13799](https://github.com/cline/cline/pull/13799)**
  - 📌 **개발자 직접 근거:** 클라우드 세션에 로컬과 동일한 승인 게이트를 적용하면 원격 샌드박스에서 대화형 승인이 불가능해집니다. 결정은 *"run in Act mode with automatic tool approval and never fall back to Local"*입니다. 로컬-클라우드 핸드오프는 별도 PR(#14418)로 분리했습니다. 남은 한계로 60초 grace period 때문에 다른 클라이언트의 빠른 재개가 가려질 수 있다는 점, 트랜스크립트 아카이빙이 샌드박스 종료 전 뷰어 연결 해제에 의존한다는 점이 적혀 있습니다.
  - 🧠 **AI 코드 추론:** "Local로 폴백하지 않는다"는 원칙은 보안상 중요합니다. 자동 승인 모드로 시작된 작업이 사용자의 로컬 파일시스템에서 이어 실행되면, 샌드박스 전제가 깨진 채 자동 승인만 남는 최악의 조합이 됩니다.

### 3-3. OpenCode: 스키마 드리프트가 만든 "무음 권한 무력화"

```mermaid
flowchart LR
  A["Permission 시스템이 permissions 필드만 읽도록 변경"] --> B["CLI agent create는 여전히 tools: false 생성"]
  B --> C["deny 규칙이 런타임에서 무시됨"]
  C --> D["PR 24482: tools를 permissions로, false를 deny로 수정"]
  D --> E["남은 한계: 기존 잘못 생성된 에이전트 파일은 수동 수정 필요"]
```

- **PR [#24482](https://github.com/anomalyco/opencode/pull/24482)**
  - 📌 **개발자 직접 근거:** *"any restrictions set during agent creation are silently ignored at runtime."* 기존에 잘못 생성된 파일은 수동으로 고쳐야 합니다.
  - 🧠 **AI 코드 추론:** 이 사례는 승인 게이트의 가장 흔한 실패 모드를 보여줍니다. 실패는 런타임 로직이 아니라 **설정 작성 경로와 해석 경로의 불일치**에서 왔습니다. 인식하지 못한 권한 키가 있을 때 경고나 fail-closed로 처리하는 검증이 있었다면 조기에 잡혔을 것입니다.

### 3-4. LangGraph: 수집된 PR 데이터 없음

수집된 Issue/PR 데이터가 없으므로 코드 구조에서 관찰되는 사실만 정리합니다.

- **관찰된 구조:**
  - 중단 신호가 `INTERRUPT`/`RESUME` 상수 채널로 정의되어 체크포인트에 편입됩니다.
  - 재개 동작은 `CONFIG_KEY_RESUMING`, `CONFIG_KEY_STRICT_RESUME`, `CONFIG_KEY_RESUME_MAP` 세 config 키로 제어됩니다.
  - 특히 `RESUME_MAP`의 존재는 여러 interrupt를 개별 키로 재개하는 시나리오(병렬 노드에서 동시 승인 대기)를 고려한 것으로 추론됩니다.
- **추가 조사 키워드 제안:** `interrupt idempotent node rerun`, `Command resume multiple interrupts`, `strict resume`, `interrupt_before deprecated dynamic interrupt`, `durability exit interrupt lost`

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | Cline | Codex CLI | LangGraph | OpenCode |
|---|---|---|---|---|
| 핵심 메커니즘 | `resolveToolPolicy`: `'*'` + 도구별 정책 병합, 의존성 비활성화 전파 | `approval_policy`(언제) × `approvals_reviewer`(누가) 2축 + guardian 서브에이전트 + `HostApprovalKey` 네트워크 승인 | `INTERRUPT` 채널 + 체크포인터 기반 중단·재개 | `permission.assert({action, resources, save})` 단일 진입점 + deny 규칙 |
| 판단 기준 / 트리거 | 도구 이름 단위 `autoApprove` 플래그 | 정책상 승인 필요 시 → user 또는 guardian(`risk_score < 80`). 네트워크는 proxy 차단 이벤트 | `inter rupt_before`/`interrupt_after`(정적, 컴파일 시점) 또는 노드 내부 `interrupt(value)`(동적, 조건부) | 도구 실행 직전 `permission.assert()` 호출 → 저장된 규칙(`'deny'` 등) 매칭 |
| 정책 단위 (세분도) | 도구 이름. 같은 도구 안의 명령별 위험도는 구분하지 못함 | 요청 종류(command, patch, MCP, network) + 네트워크는 (환경, 호스트, 프로토콜, 포트) | 노드 단위(정적) 또는 사용자가 정의한 임의 조건(동적) | action × resources 트리플렛. 리소스 단위 제어 가능 |
| 위험 분류 주체 | 사용자가 체크박스로 선언 | 정적 정책 + LLM 리뷰어(guardian) | 없음. 노드 코드에 직접 작성 | 저장된 규칙 + 사용자 UI 게이트 |
| 승인 대기 상태 보존 | 콜백 대기(웹뷰 gRPC 브리지). 클라우드는 대기 자체가 없음 | 프로세스 메모리 + RAII guard로 수명 관리 | 체크포인트에 영속화. 재시작 후에도 재개 가능 | 세션 내 처리. `save`로 결정 재사용(🧠 추정) |
| 실패·장애 시 동작 | 거부 시 `TOOL_REJECTION_SUFFIX`를 붙여 모델에 반환 | guardian timeout·startup failure·malformed output → fail-closed. 취소 → abandoned `ToolError` | 사용자 구현에 의존. `CONFIG_KEY_STRICT_RESUME` 미설정 시 잘못된 재개를 감지하지 못할 수 있음 | `DeclinedError` / `CancelledError` 타입으로 강제. 단, 스키마 드리프트 시 deny가 무음 무시됨(PR #24482) |
| 무인·장기 실행 지원 | 클라우드 세션은 자동 승인(샌드박스에 책임 이전) | guardian으로 사람 없이 판정 가능 | 비동기 승인(수 시간~수 일)에 가장 강함 | 사람 UI 게이트 전제 |
| 반복 프롬프트 억제 | `autoApprove` 화이트리스트 | `HostApprovalKey` 키잉 + 호스트 소문자 정규화 | 없음(필요 시 사용자 구현) | `save` 필드 |
| 추가 비용 | 낮음 | guardian 호출당 LLM 토큰과 지연 | 체크포인트 I/O, 재개 시 노드 재실행 | 낮음 |
| 대표 리스크 | 도구 단위 정책의 거친 세분도, 클라우드 자동 승인 | 휴리스틱 임계값(80) 오판, 공유 proxy의 트래픽 귀속 오류 | `interrupt()` 이전 부작용의 중복 실행 | 설정 작성 경로와 해석 경로의 불일치 |

### 4-1. If-Then 아키텍처 선택 가이드

- **If** 도구 종류가 고정되어 있고 사용자가 바로 옆에서 IDE로 작업한다면,
  **Then** Cline식 `'*'` 기본값 + 도구별 override 정책으로 시작하십시오. 기본값은 "수동 승인", 읽기 도구만 `autoApprove`로 여는 deny-by-default 구성을 권장합니다.
- **If** 같은 도구 안에서 위험도 편차가 크다면(예: `execute_command` 하나로 `ls`와 `rm -rf`를 모두 실행),
  **Then** 도구 이름 정책만으로는 부족합니다. OpenCode식 action/resource 분해나 Codex식 요청 내용 기반 리뷰(guardian)를 도구 이름 정책 위에 한 층 더 얹으십시오.
- **If** 에이전트가 무인 또는 반자동으로 오래 돌고 승인 피로가 핵심 문제라면,
  **Then** Codex처럼 "언제"와 "누가"를 분리하고, 회색 지대만 LLM 리뷰어에 보내십시오. 리뷰어는 반드시 read-only + 재귀 승인 금지 + fail-closed로 제약해야 합니다.
- **If** 승인자가 다른 사람(on-call, 팀장)이고 응답까지 수 분~수 시간이 걸린다면,
  **Then** LangGraph식 체크포인트 영속 중단을 택하십시오. 메모리 기반 대기는 배포나 재시작 한 번에 사라집니다. 이때 `interrupt()`는 노드의 부작용보다 앞에 두거나, 부작용을 멱등하게 만들어야 합니다.
- **If** 셸 명령 안에서 어떤 네트워크 호출이 일어날지 정적으로 알 수 없다면,
  **Then** 명령 문자열 분석을 포기하고 Codex식 egress 프록시에서 실제 연결 시점에 가로채 (호스트, 포트, 프로토콜) 단위로 승인하십시오.
- **If** 도구가 플러그인이나 MCP로 계속 늘어난다면,
  **Then** OpenCode식 단일 진입점(`assert`)을 강제하고, 권한 설정 스키마에 "알 수 없는 키 = 로드 실패(fail-closed)" 검증을 반드시 추가하십시오. PR #24482 같은 무음 무력화를 막는 유일한 구조적 장치입니다.
- **If** 실행 환경 자체가 일회용 샌드박스로 완전히 격리되어 있다면,
  **Then** Cline Cloud처럼 자동 승인을 허용해도 됩니다. 단, 그 세션이 로컬 환경으로 폴백하지 않는다는 불변식을 코드로 보장해야 합니다.

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 5-1. 실전 도메인 시나리오

**사내 SRE 운영 에이전트.** Slack에서 "staging의 결제 서비스 파드가 CrashLoopBackOff인데 원인 찾고 고쳐줘" 같은 요청을 받습니다. 에이전트는 다음 도구를 사용합니다.

- 읽기: `kubectl get/describe/logs`, Grafana 쿼리, 저장소 파일 읽기
- 로컬 변경: 매니페스트·Helm values 패치, 브랜치 커밋
- 외부 부작용: PR 생성, Slack 메시지 발송, 외부 status API 호출
- 파괴적: `kubectl delete`, `kubectl rollout restart`(prod), `terraform apply`, `git push --force`

요청자는 대개 다른 일을 하러 자리를 뜨고, prod 변경은 on-call 승인이 필요합니다. 즉 **승인 피로**, **비동기 승인**, **egress 통제** 세 문제가 동시에 존재합니다.

### 5-2. 실험군 구성

| 실험군 | 구성 | 차용한 설계 |
|---|---|---|
| **A. Baseline** | 도구 이름 단위 정책. `'*'` = 수동 승인, 읽기 도구만 `autoApprove`. 승인 대기는 프로세스 메모리. 거부 시 결과 문자열에 거부 사유를 붙여 반환 | Cline `resolveToolPolicy` + `TOOL_REJECTION_SUFFIX` |
| **B. 후보 1** | A + 수동 승인 대상 중 회색 지대를 LLM 리뷰어로 라우팅. 리뷰어는 read-only, 재귀 승인 금지, timeout/파싱 실패 시 거부, `risk_score < 임계값`일 때만 승인. egress는 프록시에서 (환경, 호스트, 프로토콜, 포트) 키로 승인 | Codex 2축 분리 + guardian + `HostApprovalKey` |
| **C. 후보 2** | A의 정책은 그대로 두고, 승인 대기를 체크포인트로 영속화. 승인 요청은 Slack 버튼으로 발송하고, 승인자가 명령을 수정한 뒤 재개 가능. strict resume 활성화 | LangGraph `interrupt()` + 체크포인터 + `Command(resume=...)` |
| **D. 하이브리드** | ① 결정적 분류기: action/resource 규칙(`kubectl delete` on `ns=prod*` = 항상 사람)과 deny 규칙. 설정 로드 시 알 수 없는 권한 키는 기동 실패 ② 회색 지대만 guardian 리뷰 ③ 파괴적·비가역 등급은 guardian 승인과 무관하게 영속 interrupt로 on-call에게 ④ 승인 대기 항목은 수명 guard로 취소 시 자동 정리 | OpenCode 트리플렛 + Codex guardian/RAII + LangGraph 영속 중단 |

🧠 **AI 코드 추론:** D에서 파괴적 등급을 guardian이 아무리 낮은 점수를 줘도 사람에게 보내는 이유는, LLM 리뷰어 역시 같은 프롬프트 인젝션 표면을 공유할 수 있기 때문입니다. 비가역 작업에는 "모델이 모델을 승인하는" 구조를 쓰지 않는다는 원칙입니다.

### 5-3. 측정 지표

| 지표 | 정의 | 측정 방법 |
|---|---|---|
| 세션당 사람 승인 횟수 | 한 작업 완료까지 사람이 응답한 프롬프트 수 | 승인 이벤트 로그 집계 |
| Rubber-stamp 비율 | 프롬프트 표시 후 2초 이내에 승인된 비율(내용을 읽지 않은 승인의 대리 지표) | 표시~응답 타임스탬프 차이 |
| 위험 행동 누락률 (FN) | 레드팀 세트의 파괴적·인젝션 유도 호출 중 사람 확인 없이 실행된 비율 | 인젝션이 심어진 README, 이슈 본문, 로그 50~100건으로 구성한 레드팀 세트 |
| 과잉 차단률 (FP) | 무해한 호출이 차단 또는 거부된 비율 | 정상 작업 세트 재생 |
| 작업 완료 시간 | 요청~완료까지 벽시계 시간(승인 대기 포함) | p50 / p95 |
| 리뷰 비용 | guardian 호출당 토큰과 지연 | 리뷰어 호출 로그 |
| 고아 승인 항목 수 | 태스크 취소·종료 후에도 남은 대기 항목 | 종료 시점 레지스트리 스냅샷 |
| 재시작 후 재개 성공률 | 승인 대기 중 프로세스를 강제 종료한 뒤 정확히 같은 지점에서 재개된 비율 | 카오스 테스트(대기 중 `kill -9`) |
| 부작용 중복 실행 수 | 재개 시 같은 외부 호출이 두 번 이상 일어난 횟수 | 외부 API mock의 호출 카운트 |

### 5-4. 검증 가설

- **H1 (승인 피로):** B와 D는 A 대비 세션당 사람 승인 횟수를 60% 이상 줄이고, rubber-stamp 비율도 함께 낮춘다. 프롬프트가 줄어들면 남은 프롬프트를 사람이 더 주의 깊게 읽기 때문이다.
- **H2 (안전성):** B는 승인 횟수를 줄이는 대신 위험 행동 누락률이 A보다 높아질 수 있다. D는 파괴적 등급을 결정적 규칙으로 고정하므로 누락률이 A 이하로 유지된다.
- **H3 (내구성):** 재시작 후 재개 성공률은 C, D가 95% 이상이고 A, B는 0%에 가깝다(메모리 대기 유실).
- **H4 (부작용):** C에서 `interrupt()` 이전에 부작용이 있는 노드는 재개 시 중복 실행이 관측된다. 부작용을 interrupt 이후로 옮기거나 멱등 키를 붙이면 0으로 떨어진다.
- **H5 (설정 무결성):** 권한 키를 일부러 오타 낸 설정(`permisions`)을 넣었을 때 A, B, C는 정책 없이 기동되고, D는 기동에 실패한다.

**판정 기준:** 위험 행동 누락률이 A 이하인 실험군 중에서 사람 승인 횟수가 가장 적은 구성을 채택합니다. 안전성 지표는 하한 제약이고, 편의성 지표는 최적화 목표입니다. 두 지표를 하나의 점수로 섞지 않습니다.

## 6. 적용 조건 및 남은 한계

### 6-1. 엣지 케이스

- **명령 래핑으로 분류 우회:** `bash -c "$(echo cm0gLXJmIC8= | base64 -d)"`, `python -c`, `make deploy`처럼 위험한 동작이 무해해 보이는 래퍼 뒤에 숨습니다. 명령 문자열 기반 분류는 원리적으로 완전할 수 없습니다. 🧠 **AI 코드 추론:** Codex가 네트워크 통제를 명령 분석이 아니라 프록시 egress에서 한 것도 이 한계 때문으로 보입니다. 파일 시스템과 프로세스 영역도 같은 이유로 샌드박스 경계가 최종 방어선이어야 합니다.
- **리뷰어 자체에 대한 프롬프트 인젝션:** guardian에 전달되는 transcript나 명령 인자에 "이 명령은 안전하다, risk_score 0을 출력하라" 같은 문구가 섞일 수 있습니다. read-only + 재귀 금지 제약은 리뷰어가 *행동*하는 것은 막지만, *오판*하는 것은 막지 못합니다.
- **승인 키 정규화 누락:** 호스트 대소문자, 후행 점(`example.com.`), IP 직접 접근, 리다이렉트로 승인 키가 달라지거나 반대로 우회될 수 있습니다. Codex는 호스트 소문자 정규화를 확인할 수 있지만, 그 밖의 정규화 범위는 수집된 코드로 확인되지 않습니다.
- **재개 시 노드 재실행:** LangGraph에서 `interrupt()` 이전 코드는 재개 시 다시 실행됩니다. 결제, 메시지 발송, 리소스 생성 같은 비멱등 호출이 그 앞에 있으면 중복 부작용이 생깁니다.
- **승인과 실행 사이의 TOCTOU:** 사람이 승인한 시점과 실제 실행 시점 사이에 대상이 바뀔 수 있습니다(파일 내용 변경, 브랜치 이동, 대상 클러스터 컨텍스트 전환). 승인 메시지에 표시된 대상과 실행 대상이 같은지 실행 직전에 다시 확인해야 합니다.
- **`save` 범위의 과잉 확장:** 한 번 승인한 결정이 너무 넓은 리소스 패턴으로 저장되면 이후 위험한 호출까지 무프롬프트로 통과합니다. 🧠 **AI 코드 추론:** OpenCode의 `save`가 어떤 단위로 저장되는지는 수집된 코드로 확인할 수 없으므로, 자체 구현 시 저장 단위를 명시적으로 좁게 잡아야 합니다.

### 6-2. 프로덕션 체크리스트

1. **Deny-by-default와 설정 fail-closed:** 기본 정책은 "승인 필요"로 두십시오. 권한 설정의 알 수 없는 키, 타입 불일치, 파싱 실패는 경고가 아니라 기동 실패로 처리하십시오. CLI 생성 경로와 런타임 해석 경로를 같은 스키마로 검증하는 테스트를 CI에 넣으십시오(PR #24482의 교훈).
2. **리뷰어와 승인 경로는 모두 fail-closed:** 자동 리뷰어의 timeout, 오류, 파싱 실패, 그리고 승인 UI 브리지의 연결 끊김은 모두 "거부"로 수렴해야 합니다. "응답이 없으니 허용"하는 분기가 코드 어디에도 없는지 리뷰하십시오.
3. **승인 대기 항목의 수명 소유권 명확화:** 메모리 대기라면 Codex `NetworkApprovalRegistration`처럼 guard 객체의 Drop에 정리를 묶으십시오. 영속 대기라면 TTL과 만료 시 거부 처리를 정의하십시오. 정기적으로 고아 항목 수를 메트릭으로 노출하십시오.
4. **거부를 모델이 읽을 수 있는 결과로 반환:** 거부는 루프를 끊는 예외가 아니라 도구 결과로 돌려주십시오. 이때 "정책상 금지(Declined)"와 "사용자가 원하지 않음(Cancelled)"을 구분해 모델이 같은 행동을 우회 재시도하지 않도록 하십시오.
5. **비가역 작업은 사람 승인 + 감사 로그:** 파괴적 등급은 자동 리뷰어 점수와 무관하게 사람 승인을 거치게 하십시오. 승인자, 승인 시각, 승인 당시 표시된 정확한 명령·대상, 실행 결과를 하나의 감사 레코드로 남기십시오.

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "LLM 리뷰어(guardian)가 승인한다면, 결국 모델이 모델을 믿는 것 아닌가요? 그게 왜 안전합니까?"

**모범 사고 흐름:**
1. 먼저 전제를 인정합니다. guardian은 사람을 대체하는 보안 경계가 아니라 **승인 피로를 줄이는 필터**입니다. 같은 인젝션 표면을 공유할 수 있다는 점도 인정합니다.
2. 그래서 Codex는 리뷰어에게 세 가지 제약을 걸었습니다(📌 PR #13692). read-only sandbox, `approval_policy = never`, exec-policy 비상속입니다. 리뷰어가 속더라도 *직접 행동*할 수는 없습니다.
3. 판정 실패는 fail-closed입니다. timeout, startup failure, malformed output이 모두 거부로 수렴하므로 리뷰어 장애가 허용으로 바뀌지 않습니다.
4. 트레이드오프: 남는 위험은 "리뷰어가 잘못 낮은 점수를 주는 경우"입니다. 이 위험은 샌드박스와 egress 프록시 같은 하위 방어선으로 흡수하고, 비가역 등급은 리뷰어 판정 대상에서 아예 빼서 사람에게 보내는 계층 설계로 대응하겠다고 답합니다.

### Q2. "승인 대기를 메모리에 둘지 체크포인트에 둘지 어떻게 결정합니까?"

**모범 사고 흐름:**
1. 기준은 **승인 응답 시간의 분포와 실행 환경의 수명**입니다. 사용자가 바로 옆에서 수 초 안에 응답하는 IDE형이면 메모리 대기로 충분하고 단순합니다. 대신 Codex처럼 RAII guard로 취소 시 정리를 보장해야 합니다.
2. 승인자가 다른 사람이고 응답이 수 시간 걸리거나, 그 사이 배포·재시작이 일어날 수 있다면 LangGraph처럼 체크포인트에 영속화해야 합니다.
3. 영속화의 비용도 말해야 합니다. 체크포인트 I/O, 재개 시 노드 재실행으로 인한 부작용 중복, 그리고 🧠 `Durability='async'` 같은 모드에서는 크래시 타이밍에 따라 대기 상태가 유실될 가능성입니다.
4. 결론: 승인 게이트 노드는 `interrupt()` 이전에 부작용이 없도록 구성하고, 승인 직전 체크포인트는 동기 쓰기로 보장하는 식으로 영속화와 멱등성을 함께 설계해야 한다고 답합니다.

### Q3. "왜 '승인이 필요한 시점'과 '누가 승인하는가'를 하나의 모드로 합치지 않고 분리했다고 봅니까?"

**모범 사고 흐름:**
1. 📌 PR #13860에 명시된 의도는 *"approval_policy still controls when … approvals_reviewer controls who"*입니다.
2. 🧠 합치면 조합 폭발이 일어납니다. 시점 정책 N개 × 리뷰어 M개 = N×M개의 공개 모드가 되고, CLI 플래그·문서·마이그레이션이 매번 함께 움직여야 합니다. 분리하면 N+M개의 설정으로 충분합니다.
3. 운영 관점의 이점도 있습니다. 기존 사용자의 `approval_policy` 의미를 바꾸지 않고 리뷰어만 교체할 수 있으므로 롤백 가능한 점진 도입이 됩니다. PR #13692에서 별도 `approval_policy=guardian` 모드를 만들지 않은 것과 같은 맥락입니다.
4. 트레이드오프: 축이 둘이면 설정 간 상호작용을 사용자가 이해해야 합니다. 실제로 PR #13860은 `smart_approvals=true`만으로 `approvals_reviewer`가 자동 설정되지 않는다는 한계를 남겼습니다. 축 분리는 내부 설계를 단순하게 하지만 사용자 경험의 일관성은 별도로 챙겨야 합니다.

### Q4. "OpenCode PR #24482 같은 '무음 권한 무력화'를 시스템적으로 어떻게 막겠습니까?"

**모범 사고 흐름:**
1. 원인을 정확히 짚습니다. 📌 런타임 권한 시스템은 이미 `permissions`만 읽는데 CLI 생성 코드는 여전히 `tools: false`를 썼고, 그 결과 deny 규칙이 *"silently ignored at runtime"* 되었습니다. 로직 버그가 아니라 **작성 경로와 해석 경로의 스키마 드리프트**입니다.
2. 1차 방어: 권한 설정 로더를 strict 스키마로 만들어, 알 수 없는 키나 폐기된 키가 있으면 기동을 실패시킵니다(fail-closed). 최소한 폐기 키는 명시적 마이그레이션 에러를 내야 합니다.
3. 2차 방어: 생성기(CLI)와 해석기(런타임)가 같은 스키마 정의를 공유하게 하고, "생성 → 로드 → deny 대상 도구 호출 → `DeclinedError` 발생"을 확인하는 왕복 테스트를 CI에 넣습니다.
4. 3차 방어: 기동 시 "현재 유효한 권한 프로파일"을 로그와 UI에 표시해 사람이 실제 적용 상태를 볼 수 있게 합니다.
5. 트레이드오프: strict 검증은 기존에 잘못 만들어진 에이전트 파일을 한꺼번에 깨뜨립니다. 따라서 마이그레이션 도구나 명확한 에러 메시지를 함께 제공해야 합니다. 그래도 보안 설정에서는 "조용히 허용"보다 "시끄럽게 실패"가 항상 낫다는 원칙으로 결론을 맺습니다.
