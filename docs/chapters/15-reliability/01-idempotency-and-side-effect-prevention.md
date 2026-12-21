---
chapter: "15"
chapter_title: "Reliability"
problem_id: "15-01"
title: "재시도·재개 시 외부 API 중복 호출과 부작용(Side Effect)을 방지한다"
repos: ["openhands", "langgraph", "openai-agents-python", "codex"]
tags: ["idempotency", "retry-policy", "distributed-lock", "node-cache", "guardrail", "resume-consistency"]
---

# Chapter 15. Reliability — 문제 01. 재시도·재개 시 외부 API 중복 호출과 부작용(Side Effect)을 방지한다

> **핵심 질문:** 중복 실행과 부작용을 어떻게 방지하는가?

## 1. 발생 상황 (Problem Statement)

에이전트는 일반 웹 서버보다 "다시 실행하는" 경로가 많습니다. 대표적인 경로는 다음과 같습니다.

| 재실행 경로 | 구체적 트리거 | 대표 부작용 |
|---|---|---|
| **네트워크 재시도** | `tools/call` 응답 직전에 연결이 끊김(타임아웃, 5xx, TCP reset) | 요청은 서버에서 처리됐는데 클라이언트가 실패로 보고 재전송함 → **결제 2회, 이메일 2통** |
| **체크포인트 재개** | 프로세스 크래시나 배포 후 마지막 체크포인트에서 슈퍼스텝을 다시 돌림 | 체크포인트 이후에 이미 실행된 도구가 다시 실행됨 → **파일 패치 이중 적용, 티켓 중복 생성** |
| **사용자 중단 / fork / 재개** | 사용자가 턴 도중 ESC를 누르고 다시 입력하거나, 과거 시점에서 fork함 | 초기 입력이 두 번 기록되거나 유실됨. 미완 도구 호출의 의미가 모호해짐 |
| **다중 프로세스 경합** | 같은 자격증명을 여러 탭이나 프로세스가 동시에 갱신함 | **단일 사용(one-time) 토큰**(OAuth refresh token)이 이중 소비됨 → 세션 전체 revoke |
| **승인(HITL) 대기 후 재개** | 승인을 기다리는 동안 상태가 바뀜(TOCTOU) | 승인 당시에는 안전했던 호출이 실행 시점에는 위험한 호출이 됨 |

방치하면 결과는 두 갈래로 나뉩니다.

- **비가역적 외부 장애:** 결제, 메일, 배포, 외부 티켓은 되돌릴 수 없습니다. 고객 신뢰 손실이나 금전 손실로 바로 이어집니다.
- **조용한 상태 오염:** 같은 패치가 두 번 적용돼 코드가 깨집니다. refresh token 이중 소비로 인증이 연쇄적으로 실패합니다. 오류 결과가 캐시돼 노드가 영원히 건너뛰어지기도 합니다. 장애 원인을 추적하기 어려운 2차 장애가 됩니다.

핵심은 **"재실행 자체를 막는 것"이 아니라 "재실행해도 안전한 것과 안전하지 않은 것을 구분하는 것"** 입니다. 이번 장에서 비교할 4개 레포는 이 구분을 서로 다른 계층에서 합니다.

- **OpenHands:** 자원 소비 지점의 분산 잠금
- **LangGraph:** 노드 결과 캐시
- **OpenAI Agents SDK:** 실행 전 차단 게이트
- **Codex CLI:** 프로토콜 계층의 재시도 범위 제한과 입력 park

## 2. 오픈소스별 해결 방식 해부

### 해결 방식 A. OpenHands — "단일 사용 자원은 Promise 합치기 + 분산 잠금 + 잠금 안에서 재확인으로 정확히 한 번만 소비한다"

- **동작 흐름:**
  `tokenFor(id)` → `refreshDue(grant)`로 만료 60초 전인지 판정 → `refresh(id)` → `refreshing` Map에서 같은 id의 pending Promise를 재사용 → `store.withGrantLock(id)` 획득 → 잠금 안에서 `readGrant()`로 최신 grant 재확인 → `refreshGrant()` → `store.updateGrant(id, grant, {replacing: current.refreshToken})` → 저장 실패 시 `store.keepUnsaved(id, grant)` + `setTimeout(UNSAVED_RETRY_MS)` → revoked 에러 시 `updateGrant(id, null)`로 재인증 유도

- **핵심 구현 디테일:**
  - **선제 갱신 임계값:** `REFRESH_EARLY_MS = 60_000`. 만료 60초 전부터 갱신 대상으로 봅니다. 그래서 "만료된 토큰으로 호출 → 401 → 재시도" 경로가 생기는 것을 줄입니다.
  - **1차 방어 — 프로세스 내 중복 제거:** `refreshing` Map이 연결 id마다 진행 중인 갱신 Promise를 하나만 유지합니다. 같은 프로세스에서 동시에 들어온 N개 요청은 하나의 네트워크 호출로 합쳐집니다(single-flight 패턴).
  - **2차 방어 — 프로세스 간 중복 제거:** `store.withGrantLock(id)`가 같은 store를 공유하는 모든 Canvas 프로세스를 직렬화합니다. 잠금을 얻은 뒤 `readGrant()`로 **다시 읽는 것**이 핵심입니다. 다른 프로세스가 먼저 갱신을 끝냈다면 이미 쓰인 refresh token을 또 쓰지 않습니다. 잠금 전 확인과 잠금 후 재확인을 함께 쓰는 double-checked 구조입니다.
  - **3차 방어 — 늦은 응답의 덮어쓰기 방지:** `{replacing: current.refreshToken}` 조건을 붙여 저장합니다. 그 사이 새 로그인이 grant를 교체했다면 늦게 도착한 갱신 결과가 이를 덮어쓰지 않습니다.
  - **저장 실패 시 복구:** 키체인이나 파일 잠금이 실패해도 새 토큰을 버리지 않습니다. 이미 서버에서 refresh token을 소비했으므로 새 토큰을 버리면 복구할 수 없기 때문입니다. `keepUnsaved()`로 메모리에 보관하고 `UNSAVED_RETRY_MS = 10_000` 뒤에 다시 저장합니다.

- **실제 구현 코드:**
  [mars-tunnel-bridge.mjs (L173-L204)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/scripts/mars-tunnel-bridge.mjs#L173-L204) · [mars-tunnel-bridge.mjs (L212-L272)](https://github.com/OpenHands/OpenHands/blob/e0e833d08c8694f62eed11fe80cf8715852c5023/scripts/mars-tunnel-bridge.mjs#L212-L272)

- **장점 / 단점 / 적용하기 좋은 상황**
  - ✅ 장점
    - 프로세스 내(Map)와 프로세스 간(lock)을 이중으로 방어해 단일 사용 자원의 이중 소비를 구조적으로 막습니다.
    - 잠금 안에서 재확인하므로 잠금 대기자가 깨어났을 때 불필요한 외부 호출을 하지 않습니다.
  - ❌ 단점
    - 새 토큰이 메모리에만 있는 동안 프로세스가 재시작하면 토큰을 잃습니다. 이미 소비된 refresh token은 되살릴 수 없으므로 재인증이 필요합니다.
    - 범용 도구 호출 프레임워크가 아니라 **OAuth 갱신이라는 특정 부작용 하나**에 맞춘 해법입니다.
  - 🎯 적용하기 좋은 상황
    - 여러 탭, 워커, 프로세스가 하나의 자격증명이나 외부 리소스(예: 일회성 결제 토큰, 예약 슬롯)를 공유하는 환경입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - L173 주석: *"One refresh per connection at a time: a refresh token works only once."*
    - L207-210 주석: *"Every Canvas process sharing the store takes the same lock and re-reads the grant under it, so a refresh token is spent once. A grant replaced meanwhile, by a new sign-in for the team, is never overwritten or forgotten by this late answer."*
    - 관련 Issue/PR은 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - `replacing: current.refreshToken`은 CAS(compare-and-swap)형 낙관적 잠금입니다. 저장 시점에 "내가 교체하려던 값이 아직 그대로인가"를 검증하는 충돌 해결 장치로 해석됩니다.
    - `REFRESH_EARLY_MS = 60초`는 네트워크 지연과 잠금 대기 시간을 흡수하는 안전 마진으로 보입니다.
    - 이 패턴의 본질은 **"비가역 연산 직전에 잠금을 잡고, 잠금 안에서 사전 조건을 다시 검증한다"** 입니다. 결제, 메일 발송 도구에도 그대로 옮길 수 있는 일반 원칙입니다.

---

### 해결 방식 B. LangGraph — "같은 입력의 노드/태스크 결과를 캐시해, 재실행 시 노드를 건너뛰고 저장된 writes를 재적용한다"

- **동작 흐름:**
  `@task(cache_policy=CachePolicy(ttl=300))` 또는 `add_node(..., cache_policy=...)`로 설정 → PregelRunner 실행 전 `cache.get([(namespace, cache_key)])` → **히트:** 저장된 writes를 `apply_writes()`에 바로 적용하고 노드 실행 생략 → **미스:** 노드 실행 → `_cacheable(writes)` 검사 → INTERRUPT/ERROR가 없으면 `cache.set()`

- **핵심 구현 디테일:**
  - **캐시 키:**
    - 기본값은 입력의 pickle 해시입니다. `key_func`로 오버라이드할 수 있습니다.
    - 네임스페이스는 `CACHE_NS_WRITES` 상수로 분리합니다.
  - **오류·중단은 캐시하지 않음:** `_cacheable()`은 writes에 `INTERRUPT`나 `ERROR`가 있으면 캐시 대상에서 뺍니다. 캐시 히트는 노드를 *건너뛰기* 때문에, 오류가 캐시되면 예외도 없이 해당 노드가 영원히 스킵되는 "조용한 실패"가 생깁니다. 이를 막는 장치입니다.
  - **동시성 / 만료:**
    - `InMemoryCache`는 `threading.RLock`(`_lock`)으로 get/set을 직렬화합니다.
    - TTL(초 단위)이 지난 항목은 만료 처리합니다.
  - **선택적 무효화:** `_TaskFunction.clear_cache()` / `aclear_cache()`로 특정 태스크 캐시만 비울 수 있습니다.
  - **Durability 모드:** `Durability='exit'`는 그래프 종료 시점에만 체크포인트를 저장합니다. 중간 단계의 저장 비용을 줄이는 옵션입니다. (단, 아래 추론 참조)

- **실제 구현 코드:**
  [_loop.py (L169-L172)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L169-L172) · [func/\_\_init\_\_.py (L96-L106)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/func/__init__.py#L96-L106) · [cache/memory/\_\_init\_\_.py (L11-L53)](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/checkpoint/langgraph/cache/memory/__init__.py#L11-L53)

- **장점 / 단점 / 적용하기 좋은 상황**
  - ✅ 장점
    - 프레임워크 레벨에서 선언적으로 켤 수 있습니다(노드 코드 수정 불필요).
    - 오류·인터럽트 결과를 캐시에서 빼서 "에러가 굳는" 문제를 막습니다.
    - TTL과 선택적 무효화로 stale 데이터를 관리할 수 있습니다.
  - ❌ 단점
    - pickle 해시 기본 키는 타임스탬프, 랜덤 ID가 섞인 입력에서 캐시 미스가 과다하게 발생합니다.
    - PR #4486 리뷰에서 지적된 대로, 통계 기반 회귀 테스트에서는 캐시가 분산을 평탄화해 실제 성능 변화를 가립니다.
    - 핵심 한계로, **캐시는 "결과를 재사용"할 뿐 "외부 호출이 정확히 한 번 일어났음"을 보장하지 않습니다.**
      - 노드가 외부 API를 호출한 뒤 `cache.set()` 전에 크래시하면, 재개 시 캐시 미스가 나서 외부 호출이 다시 일어납니다.
      - `InMemoryCache`는 프로세스 재시작을 넘어 살아남지 못합니다.
  - 🎯 적용하기 좋은 상황
    - 비싼 LLM 호출이나 **읽기성** 외부 API 조회를 재시도·재개 시 다시 하지 않으려는 경우입니다.
    - 쓰기성 부작용 방지의 1차 수단으로 쓰기엔 부족합니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `_loop.py` L169-172 주석: *"A cache hit skips the node, so a cached error would skip it without raising: only a node that finished goes to the cache."*
    - PR #4486 "Cache nodes/tasks"에서 BaseCache 인터페이스, FileCache, pickle 해시 기본 키, PregelLoop/PregelRunner 통합이 도입됐습니다. RedisCache는 TODO로 남았습니다.
  - 🧠 **AI 코드 추론:**
    - `_cacheable()`은 INTERRUPT와 ERROR 두 가지만 제외합니다. 일부 채널만 쓰고 끝난 **부분 성공**을 어떻게 다룰지는 코드상 정책이 드러나지 않습니다.
    - `key_func` 오버라이드는 비결정론적 입력 문제를 사용자에게 위임하는 실용적 탈출구입니다. 바꿔 말해 **멱등성 키 설계 책임이 사용자에게 있습니다.**
    - `Durability='exit'`는 저장 횟수를 줄이는 대신, 크래시 시 되돌아가는 지점이 더 앞쪽이 됩니다. 그만큼 재실행 범위가 넓어집니다. 그래서 부작용이 있는 그래프에서는 오히려 중복 실행 위험을 키울 수 있습니다. "중복 저장 방지"와 "중복 실행 방지"는 서로 다른 축입니다.

---

### 해결 방식 C. OpenAI Agents SDK — "부작용이 일어나기 전에 차단한다: tripwire guardrail + 승인 전후 재검사 + 샌드박스 한도"

> ⚠️ 범위 주의: 이 레포의 수집된 메커니즘은 **중복 실행 자체를 제거하는 장치(멱등성 키, 캐시, 재시도 제한)가 아닙니다.** 부작용이 일어날 수 있는 실행을 사전에 차단하고, 승인 후 재개 시점에 다시 검증하는 장치입니다. 15-02(위험 행위 방지)에 더 가까운 해법입니다. 15-01 관점에서는 "재개 시 TOCTOU 방어"와 "거부 시 진행 중 도구 취소"가 관련 지점입니다.

- **동작 흐름:**
  `run_input_guardrails_with_queue`가 모델 호출과 **병렬로** input guardrail 실행 → tripwire 발동 시 `InputGuardrailTripwireTriggered` 예외와 함께 `cancel_tools_on_input_guardrail_rejection`으로 진행 중 도구 취소 → (도구 승인 경로) `pre_approval_tool_input_guardrails=True`면 승인 인터럽트 전에 1차 검사 → 승인 후 실행 직전에 다시 검사 → 최종 출력은 `run_output_guardrails`를 거치고, 차단 시 `OUTPUT_GUARDRAIL_BLOCKED_TOOL_OUTPUT` 또는 `_resolve_output_guardrail_blocked_message`로 교체

- **핵심 구현 디테일:**
  - **기본값:** `ToolExecutionConfig.pre_approval_tool_input_guardrails = False`입니다. 켜면 승인 전후로 두 번 검사합니다.
  - **차단 메시지 포매터 동기 강제:** `OutputGuardrailBlockedMessageFormatter`는 동기 함수여야 합니다. 경계에서 `await`하는 동안 취소가 일어나면 거부된 출력이 traceback 로컬이나 반쯤 sanitize된 상태로 남을 수 있기 때문입니다.
  - **샌드박스 리소스 한도(`SandboxArchiveLimits`):**
    - `DEFAULT_MAX_ARCHIVE_INPUT_BYTES = 1 GiB`
    - `DEFAULT_MAX_ARCHIVE_EXTRACTED_BYTES = 4 GiB`
    - `DEFAULT_MAX_ARCHIVE_MEMBERS = 100_000`
    - `DEFAULT_MAX_MANIFEST_ENTRY_CONCURRENCY = 4`
    - 단, 한도 객체 기본값은 None이라 명시적으로 켜야 합니다.
  - **`SandboxRunConfig.cwd`는 격리 경계가 아님:** 상대경로 해석 기준만 바꿉니다.

- **실제 구현 코드:**
  [run_loop.py (L141-L151)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_internal/run_loop.py#L141-L151) · [run_config.py (L132-L139)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L132-L139) · [run_config.py (L191-L222)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L191-L222) · [run_config.py (L261-L272)](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L261-L272)

- **장점 / 단점 / 적용하기 좋은 상황**
  - ✅ 장점
    - 에이전트 단위와 도구 단위의 이원화된 방어 계층을 제공합니다.
    - 승인 대기 후 재개 시점에 다시 검사해, "승인 당시와 실행 시점의 상태가 다른" 재개 경로의 위험을 줄입니다.
    - 차단된 출력이 히스토리, 재생, 영속화 경로에 남지 않습니다. 그래서 **재개 시 차단된 내용이 다시 실행 컨텍스트로 들어가는 것**을 막습니다.
  - ❌ 단점
    - 같은 도구 호출이 네트워크 재시도로 두 번 나가는 문제는 다루지 않습니다.
    - 병렬 guardrail은 발동 시 이미 시작된 도구를 취소해야 합니다. 그런데 **취소는 이미 외부로 나간 요청을 되돌리지 못합니다.**
    - LLM 기반 guardrail은 지연과 비용을 늘립니다.
  - 🎯 적용하기 좋은 상황
    - 고객 대면 에이전트나 셸·파일 도구를 가진 코딩 에이전트에서, "실행해서는 안 되는 호출"을 걸러내야 할 때입니다.
    - 다른 멱등성 장치와 **반드시 함께** 쓰는 보조 계층입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `run_config.py` L132-136: *"Awaiting application code at that boundary can leave the rejected output reachable through cancellation traceback locals or partially sanitized state."*
    - L155-156: *"The same guardrails still run again immediately before tool execution after approval."*
    - L269-271: *"This setting changes relative-path resolution only. It does not confine the run to cwd..."*
    - 관련 Issue/PR은 수집된 PR/Issue 데이터에 명시적 언급 없음.
  - 🧠 **AI 코드 추론:**
    - input guardrail을 모델 호출과 병렬로 돌리는 것은 지연을 숨기기 위한 선택입니다. 그 대가로 "발동 시 진행 중 작업 취소"라는 복잡성을 받아들였습니다. **병렬 guardrail과 비가역 도구가 겹치면 취소가 늦을 수 있다**는 것이 이 설계의 구조적 약점입니다.
    - 승인 전후 이중 실행은 승인 대기 중 상태 변화(TOCTOU)를 막기 위한 장치로 보입니다. 재개 시점 재검증이라는 점에서 OpenHands의 "잠금 안에서 재확인"과 같은 계열의 원칙입니다.

---

### 해결 방식 D. OpenAI Codex CLI — "재시도는 부작용 없는 프로토콜 메서드로 한정하고, 중단·재개 경로는 락 규약과 interrupt 마커로 일관되게 만든다"

- **동작 흐름:**
  `preserve_initial_input_during`: `can_block`이고 입력이 있으면 `park_initial_input(take(input))` → `lock_active_turn`: active_turn의 task가 같은 `turn_context`인지 `Arc::ptr_eq`로 확인하고, 아니면 `TurnAborted` 반환 → prepare 완료 후 같은 락을 다시 잡고 입력 회수(**승자만 기록**) → fork는 `ForkSnapshot::TruncateBeforeNthUserMessage(n)`(미완 턴 절단) 또는 `ForkSnapshot::Interrupted`(`<turn_aborted>` 마커 추가) → `approval_publications: TaskTracker`로 rollout을 닫기 전에 승인 결과와 설정 쓰기를 drain → RMCP streamable HTTP는 initialize 실패 시 transport를 재생성해 재시도하고, 이후에는 `tools/list`만 재시도

- **핵심 구현 디테일:**
  - **입력 park & 승자 기록:**
    - 시작 단계가 블록될 수 있으면, 락을 잡기 *전에* suspension이 task를 detach할 수 있습니다. 그래서 입력을 먼저 TurnContext에 park합니다.
    - 이후 같은 락 아래에서 턴 정체성(`Arc::ptr_eq`)이 일치하는 쪽만 입력을 기록합니다.
    - 결과적으로 유실(중단이 먼저 일어난 경우)과 중복(두 경로가 모두 기록하는 경우)을 동시에 막습니다.
  - **fork 의미의 일관성:** `Interrupted` 모드는 실제 interrupt와 **동일한** `<turn_aborted>` 마커를 붙입니다. 모델은 fork된 히스토리를 "실제로 중단된 턴"과 똑같이 해석합니다. 미완 도구 호출을 완료된 것으로 오해해 다시 실행하거나, 실행되지 않았다고 오해하는 모호성이 줄어듭니다.
  - **종료 전 drain:**
    - `approval_publications` TaskTracker가 승인 결과와 설정 쓰기를 rollout 종료 전에 모두 흘려보냅니다.
    - `preserve_review_writes: bool`은 중단되더라도 리뷰 증거 저장을 마치게 합니다.
  - **재시도 범위의 프로토콜 계층 제한:**
    - 재시도 대상은 `initialize`(transport 재생성과 함께)와 읽기 전용 `tools/list`뿐입니다.
    - **부작용 가능성이 있는 `tools/call`은 재시도하지 않습니다.**
    - 재시도는 retryable HTTP status와 status 없는 요청 계층 실패에만 적용됩니다.

- **실제 구현 코드:**
  [turn.rs (L183-L219)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/turn.rs#L183-L219) · [thread_manager.rs (L231-L274)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/thread_manager.rs#L231-L274) · [session.rs (L84-L90)](https://github.com/openai/codex/blob/6d5485746bb95778e985fd7045971805cf0fa73e/codex-rs/core/src/session/session.rs#L84-L90)

- **장점 / 단점 / 적용하기 좋은 상황**
  - ✅ 장점
    - 도구마다 idempotency key가 없어도 "재시도 = 읽기 전용만"이라는 단순하고 보수적인 규칙으로 중복 부작용을 원천 차단합니다.
    - 중단이 락 획득 전에 일어나도 입력이 cleanup 경로에서 복구됩니다.
    - fork와 실제 interrupt가 같은 마커를 쓰므로 재개 후 모델의 해석이 일관됩니다.
  - ❌ 단점
    - `tools/call`의 일시적 실패는 자동 복구되지 않습니다. 사용자나 모델이 다시 판단해야 합니다(가용성 희생).
    - mid-turn fork에 비중단 스냅샷 옵션이 아직 없습니다(TODO).
  - 🎯 적용하기 좋은 상황
    - 사용자가 수시로 중단·재개·fork하는 대화형 에이전트입니다.
    - 도구 서버(MCP)의 멱등성을 통제할 수 없는 환경입니다.

- **설계 의도 분리:**
  - 📌 **개발자 직접 근거:**
    - `turn.rs` L183 주석: *"Keep the initial input recoverable while a startup step can block."*
    - L202-203, L217 주석: *"Suspension can detach the task before we acquire the lock. Park the input first"* / *"Only the winner records the input."*
    - `thread_manager.rs` L255-257: Interrupted 모드는 *"appends the same <turn_aborted> marker produced by a real interrupt"*
    - PR #25147: *"Retrying hosted_apps_bridge tools/call ... would risk replaying side-effecting tool calls"*
  - 🧠 **AI 코드 추론:**
    - `Arc::ptr_eq`는 값 비교가 아니라 **인스턴스 정체성**을 비교합니다. 같은 세션의 새 턴이 이전 턴의 입력을 가로채는 ABA형 경합을 막는 장치로 해석됩니다.
    - 멱등성을 "도구별 키"가 아니라 "프로토콜 메서드의 읽기/쓰기 성격"으로 판정합니다. 서버 협조 없이 클라이언트 측에서만 안전성을 확보하는 보수적 전략입니다.

## 3. Issue · PR 의사결정 과정 추적

수집된 Issue/PR 데이터는 **2건**입니다(LangGraph PR #4486, Codex PR #25147). OpenHands와 OpenAI Agents SDK는 코드 주석만 근거로 확보됐습니다.

### 3-1. Codex PR #25147 — "무엇을 재시도할 것인가"를 프로토콜 계층에서 결정

```mermaid
flowchart LR
  A["문제 제기: codex_apps의 RMCP initialize 또는 첫 tools/list 일시 실패"] --> B["기존 한계: handshake 실패 시 복구 경로 없음"]
  B --> C1["대안 1: hosted_apps_bridge의 tools/call 재시도"]
  B --> C2["대안 2: handshake 자체를 transport 재생성과 함께 재시도"]
  C1 --> X["기각: initialize 실패를 못 다루고 부작용 tool call 재실행 위험"]
  C2 --> D["채택 PR #25147: initialize + tools/list만 재시도"]
  D --> E["남은 한계: retryable status와 status 없는 요청 계층 실패만 대상, tools/call 자동 복구 없음"]
```

- 링크: [PR #25147 — [codex] Retry streamable HTTP initialize failures](https://github.com/openai/codex/pull/25147)
- 📌 **개발자 직접 근거:**
  - tools/call 재시도안은 두 가지 이유로 기각됐습니다.
    - (1) 실제 실패 지점인 initialize를 다루지 못합니다.
    - (2) *"would risk replaying side-effecting tool calls"*.
  - 그래서 handshake 재시도(transport 재생성)와 이후 `tools/list` 한정 재시도로 결정했습니다.
  - non-retryable status는 재시도하지 않습니다.
- 🧠 **AI 코드 추론:**
  - 이 PR은 "증상이 나타난 곳(tools/call)"이 아니라 **"원인이 있는 곳(handshake)"과 "안전하게 반복할 수 있는 곳(읽기 메서드)"** 에 재시도를 둔 사례입니다.
  - 재시도 위치를 고를 때 기준이 "실패 빈도"가 아니라 **"반복 실행의 의미론적 안전성"** 임을 보여줍니다.

### 3-2. LangGraph PR #4486 — 노드 캐시 도입과 "오류를 캐시하지 말 것"

```mermaid
flowchart LR
  A["문제 제기: 동일 입력 노드/태스크 반복 실행으로 외부 API 호출과 비용 증가"] --> B["기존 한계: 재시도/재개 시 노드가 항상 재실행"]
  B --> C["설계: BaseCache 인터페이스, FileCache, pickle 해시 기본 키"]
  C --> D["채택 PR #4486: PregelLoop/PregelRunner에 cache get/set 통합"]
  D --> F["후속 방어: _cacheable로 INTERRUPT/ERROR writes 제외"]
  D --> E["남은 한계: RedisCache TODO, 통계 테스트에서 분산 평탄화"]
```

- 링크: [PR #4486 — Cache nodes/tasks](https://github.com/langchain-ai/langgraph/pull/4486)
- 📌 **개발자 직접 근거:**
  - PR #4486에서 BaseCache, FileCache, pickle 해시 키, 루프 통합이 이뤄졌습니다.
  - RedisCache는 TODO로 남았습니다.
  - 리뷰어는 통계 기반 회귀 테스트에서 캐시가 분산을 평탄화한다고 지적했습니다.
  - `_loop.py` L169-172 주석이 "에러를 캐시하면 노드가 예외 없이 스킵된다"는 이유로 완료된 노드만 캐시한다고 명시합니다.
- 🧠 **AI 코드 추론:**
  - 공유 백엔드(RedisCache)가 TODO라는 것은, 수집 시점 기준으로 **여러 워커나 프로세스에 걸친 중복 방지**는 사용자가 BaseCache를 직접 구현해야 한다는 뜻으로 읽힙니다.
  - 다만 `_cacheable` 필터가 PR #4486에서 함께 도입됐는지 이후에 추가됐는지는 수집 데이터로 확인할 수 없습니다. 위 다이어그램의 "후속 방어"는 논리적 순서이지 시간 순서가 보장된 것은 아닙니다.

### 3-3. PR 데이터가 없는 레포의 추가 조사 키워드

- **OpenHands:** `mars-tunnel-bridge refresh token`, `withGrantLock`, `keepUnsaved`, `refresh token reuse revoked`
- **OpenAI Agents SDK:** `pre_approval_tool_input_guardrails`, `cancel_tools_on_input_guardrail_rejection`, `RunState resume duplicate tool call`, `idempotency`
- **공통:** `idempotency key tool call`, `at-least-once tool execution`, `checkpoint resume side effect`

## 4. 기술 비교표 및 선택 기준

| 비교 항목 | OpenHands | LangGraph | OpenAI Agents SDK | Codex CLI |
|---|---|---|---|---|
| 핵심 메커니즘 | single-flight Map + 분산 잠금 + 잠금 내 재확인 + CAS형 저장(`replacing`) | 노드/태스크 결과 캐시(`CachePolicy`, `_cacheable`) | tripwire guardrail + 승인 전후 재검사 + 샌드박스 한도 | 읽기 전용 메서드만 재시도 + 입력 park/승자 기록 + `<turn_aborted>` 마커 fork |
| 판단 기준 / 트리거 | 만료 `REFRESH_EARLY_MS = 60_000` 이내 | 캐시 키(pickle 해시 또는 `key_func`) 히트 여부, TTL | guardrail tripwire 발동, 승인 인터럽트 | 메서드 종류(`initialize`/`tools/list` vs `tools/call`), retryable status, `Arc::ptr_eq` 턴 정체성 |
| 처리 시점 | 비가역 연산 **직전**(잠금 안) | 노드 실행 **전**(조회) / **후**(저장) | 모델 호출과 **병렬**, 승인 **전후**, 출력 **후** | 실패 **후** 재시도 여부 결정, 중단·fork **시점** |
| 원본 재참조 가능 여부 | 잠금 안에서 `readGrant()`로 최신 상태 재조회 | 캐시된 writes 재적용(원본 호출 안 함), `clear_cache()`로 강제 재실행 가능 | 차단 출력은 sanitize되어 재참조 불가(의도적) | park된 입력을 cleanup 경로에서 회수, fork 시 히스토리 절단 또는 마커 |
| 추가 LLM 호출 비용 | 없음 | 없음(오히려 절감) | LLM 기반 guardrail이면 추가 발생 | 없음 |
| 예상 위험 / 실패 모드 | 저장 실패 중 재시작 시 토큰 유실, 잠금 장기 점유 시 갱신 지연 | 호출 후 `cache.set` 전 크래시 → 재실행, 키 충돌/비결정 입력, InMemory는 재시작 시 소실, stale 데이터 | 취소는 이미 나간 요청을 못 되돌림, guardrail 지연, cwd 오인 | `tools/call` 일시 실패 미복구, 읽기 전용 판정 오류 시 부작용, 락 규약 위반 시 입력 중복 |
| 커버하는 재실행 경로 | 다중 프로세스 경합 | 체크포인트 재개, 반복 실행 | HITL 승인 후 재개 | 네트워크 재시도, 사용자 중단/fork |

### 아키텍처 선택 가이드 (If-Then)

- **If** 외부 자원이 *단일 사용*(refresh token, 일회성 결제 승인 코드, 예약 슬롯)이고 여러 워커가 공유한다
  → **Then** OpenHands 방식을 씁니다. single-flight, 분산 잠금, 잠금 안 재확인, CAS 저장이 필수입니다. 재시도보다 "누가 소비하는가"를 먼저 결정해야 합니다.
- **If** 도구 서버의 멱등성을 통제할 수 없다(서드파티 MCP, 레거시 API)
  → **Then** Codex 방식을 씁니다. 쓰기성 호출은 자동 재시도하지 않습니다. 실패는 모델이나 사용자에게 "결과 불명(unknown outcome)"으로 보고하고, 읽기 호출만 재시도합니다.
- **If** 비싼 *읽기성/계산성* 노드가 재개·재시도 때마다 다시 돌아 비용이 문제다
  → **Then** LangGraph 캐시를 씁니다. 단, 쓰기성 노드에는 캐시를 멱등성 장치로 믿지 말고, `key_func`로 타임스탬프 같은 비결정 필드를 제거합니다.
- **If** 승인(HITL) 후 재개하는 흐름이 있다
  → **Then** OpenAI Agents SDK의 승인 전후 이중 검사를 추가합니다. 승인 시점과 실행 시점 사이의 상태 변화를 다시 검증합니다.
- **If** 결제·메일·배포처럼 비가역이면서 *반드시 성공해야* 하는 쓰기 도구다
  → **Then** **하이브리드**가 답입니다. 네 레포 모두 범용 idempotency key를 제공하지 않으므로, 아래를 직접 결합해야 합니다.
  1. 도구 호출 ID 기반 idempotency key를 외부 API에 전달합니다(서버 측 중복 제거).
  2. 로컬 "실행 원장(ledger)"에 키와 상태(`pending`/`done`/`unknown`)를 기록합니다. LangGraph 캐시를 영속 백엔드로 확장한 형태입니다.
  3. 실행 직전에 잠금을 잡고 원장을 재확인합니다(OpenHands).
  4. 키를 지원하지 않는 API는 자동 재시도를 금지합니다(Codex).

## 5. 내 프로젝트에 적용한다면? (실험 설계)

### 시나리오: 사내 장애 대응(RCA) + 조치 자동화 에이전트

에이전트의 작업 순서는 다음과 같습니다.

1. 로그와 메트릭을 조회합니다(읽기).
2. 원인을 분석합니다(LLM).
3. Jira 인시던트 티켓을 생성합니다(쓰기).
4. Slack 온콜 채널에 알림을 보냅니다(쓰기).
5. 설정 롤백 PR을 생성합니다(쓰기, 승인 필요).

워커는 3대이고 체크포인트 기반으로 재개됩니다. 외부 API의 p99 타임아웃은 30초입니다.

**장애 주입(카오스) 조건**은 매 실행마다 무작위로 하나를 적용합니다.

- (a) 쓰기 API 응답 직전 연결 종료
- (b) 쓰기 도구 실행 직후, 체크포인트 저장 전 워커 kill
- (c) 승인 대기 중 대상 설정이 다른 사람에 의해 이미 롤백됨
- (d) 두 워커가 같은 인시던트를 동시에 처리

### 비교 실험군

| 실험군 | 구성 |
|---|---|
| **Baseline (A)** | 모든 도구 호출에 지수 백오프로 3회 재시도. 체크포인트는 슈퍼스텝마다 저장. 별도 중복 방지 없음 |
| **후보 B (Codex식)** | 읽기 도구만 재시도. 쓰기 도구 실패는 `unknown_outcome` 결과로 모델에 반환하고, 모델이 조회 도구로 확인한 뒤 판단 |
| **후보 C (LangGraph식)** | 모든 노드에 `CachePolicy(ttl=600)` + `key_func`(타임스탬프 제거). 영속 캐시 백엔드 사용. 쓰기도 캐시로 스킵 |
| **하이브리드 (D)** | 쓰기 도구마다 `idempotency_key = hash(thread_id, step, tool_call_id)`. 영속 ledger(`pending`→`done`). 실행 직전 `withLock(key)` + ledger 재확인(OpenHands). 키를 지원하지 않는 API는 재시도 금지(Codex). 승인 후 실행 직전 사전 조건 재검사(Agents SDK). 읽기·LLM 노드에만 캐시(LangGraph) |

### 측정 지표

- **중복 부작용률:** 인시던트 1건당 Jira 티켓 수가 2개 이상, Slack 메시지가 2개 이상, 롤백 PR이 2개 이상인 비율
- **누락률:** 반드시 생성돼야 할 티켓·알림이 없는 비율
- **불필요 실행률:** (c) 조건에서 이미 롤백된 설정에 대해 PR이 생성된 비율
- **비용·지연:** 실행당 토큰 비용, 외부 API 호출 수, 장애 주입 시 p95 완료 지연
- **사람 개입률:** `unknown_outcome`으로 사람이 확인해야 했던 비율

### 반증 가능한 가설

- **H1:** Baseline(A)는 장애 조건 (a)와 (b)에서 중복 부작용률이 **10% 이상** 나올 것입니다. 하이브리드(D)는 같은 조건에서 **0.5% 이하**로 떨어질 것입니다.
  - 근거: A는 응답 유실을 "실패"로 보고 쓰기 API를 다시 호출합니다. D는 서버 측 idempotency key와 로컬 ledger로 두 번째 호출을 흡수합니다.
  - 반증 조건: D의 중복률이 0.5%를 넘는다면 다음 중 하나가 실패한 것입니다. 각각을 분리해서 원인을 찾아야 합니다.
    - 외부 API가 idempotency key를 실제로는 무시함
    - ledger의 `pending` 기록이 실제 호출보다 늦게 영속화됨
- **H2:** 후보 B(Codex식)는 중복 부작용률을 D 수준으로 낮출 것입니다. 대신 **누락률과 사람 개입률이 D보다 높을 것**입니다.
  - 예상 수치: 누락률은 D 대비 3배 이상 높을 것입니다.
  - 근거: 쓰기 실패를 자동 복구하지 않고 `unknown_outcome`으로 넘기기 때문입니다. 확인 조회를 모델이 빠뜨리거나 잘못 해석하면 그대로 누락이 됩니다.
  - 반증 조건: 누락률 차이가 1.5배 미만이라면 B 단독으로도 충분합니다. 이 경우 D의 ledger 복잡도는 정당화되지 않습니다.
- **H3:** 후보 C(LangGraph식)는 LLM 비용과 읽기 API 호출 수를 가장 크게 줄일 것입니다. 그러나 장애 조건 (b)에서는 중복 부작용률이 **A와 통계적으로 구분되지 않을 것**입니다.
  - 근거: 외부 호출 이후 `cache.set()` 이전에 크래시하면 캐시 미스가 나서 재실행됩니다. 캐시는 "결과 재사용" 장치이지 "실행 정확히 한 번" 장치가 아니기 때문입니다.
  - 반증 조건: C의 (b) 조건 중복률이 A 대비 절반 이하로 떨어진다면, 크래시가 실제로는 대부분 `cache.set()` 이후에 일어나고 있다는 뜻입니다. 이 경우 kill 타이밍 분포부터 재검토해야 합니다.
- **H4:** 장애 조건 (c)에서 불필요 실행률은 다음처럼 나뉠 것입니다.
  - 승인 후 재검사가 있는 D: 0%에 수렴
  - 재검사가 없는 A·B·C: 승인 대기 시간에 비례해 증가
- **H5:** 장애 조건 (d)에서 D의 실행 직전 잠금은 **티켓 중복을 0으로** 만들 것입니다. 대가로 p95 완료 지연은 A 대비 **잠금 대기 시간만큼만** 늘어날 것입니다. 목표치는 +2초 이내입니다.
  - 반증 조건: 지연이 크게 늘어난다면 잠금 범위가 "외부 호출 1회"보다 넓게 잡힌 것입니다. 예를 들어 LLM 분석 단계까지 잠금 안에 들어간 경우입니다.

**판정 규칙:** 1차 지표는 중복 부작용률과 누락률의 합입니다. 비용과 지연은 제약 조건으로 둡니다.

- D의 p95 지연이 A 대비 20% 이상 늘거나 운영 복잡도(ledger 장애 건수)가 감당 불가 수준이면, B를 기본값으로 채택합니다.
- 그다음 "중복이 치명적인 도구(롤백 PR)"에만 D를 선택적으로 적용하는 축소안으로 재실험합니다.

## 6. 적용 조건 및 남은 한계

### 엣지 케이스

1. **"결과 불명(unknown outcome)"은 제거할 수 없습니다.**
   - 쓰기 요청이 나간 뒤 응답이 유실되면, 클라이언트는 원리적으로 성공과 실패를 구분할 수 없습니다(Two Generals 문제).
   - 네 레포 모두 이 상태를 *없애지* 않습니다. 각자 다른 방식으로 *다룰* 뿐입니다.
     - Codex는 재시도하지 않습니다.
     - OpenHands는 잠금 안에서 상태를 다시 조회합니다.
     - LangGraph는 결과가 저장된 경우에만 스킵합니다.
   - 🧠 **AI 코드 추론:** 그래서 프로덕션에서는 "확인 조회(reconciliation) API"가 있는지가 멱등성 설계의 전제 조건입니다. 조회 API도 idempotency key도 없는 외부 시스템에는 at-most-once(재시도 금지)만이 안전한 선택입니다.
2. **잠금과 캐시의 수명이 프로세스 수명과 다릅니다.**
   - LangGraph의 `InMemoryCache`는 `threading.RLock`으로 같은 프로세스 안의 경합만 직렬화합니다. 재시작이나 다중 워커에는 효과가 없습니다.
   - 📌 **개발자 직접 근거:** PR #4486에서 RedisCache는 TODO로 남았습니다.
   - OpenHands의 `keepUnsaved()`도 메모리 보관이라, 재저장 전에 재시작하면 토큰이 유실됩니다.
   - 영속 백엔드 없이 이 패턴을 다중 워커에 그대로 옮기면 "잠금은 잡았는데 다른 워커는 모르는" 상태가 됩니다.
3. **비결정적 입력으로 키가 흔들립니다.**
   - pickle 해시 기본 키나 `hash(..., tool_call_id)` 같은 키는 입력에 타임스탬프, 랜덤 ID, LLM이 매번 다르게 생성한 인자 순서가 섞이면 매번 달라집니다.
   - 키가 달라지면 중복 제거가 조용히 무력화됩니다.
   - 특히 재개 시 LLM이 **같은 의도의 도구 호출을 다른 `tool_call_id`로 재생성**하면, 호출 ID 기반 키는 이를 같은 호출로 인식하지 못합니다.
   - 🧠 **AI 코드 추론:** 키는 "모델이 생성한 ID"가 아니라 **비즈니스 의미 단위로 정규화한 값**으로 만들어야 합니다. 예를 들면 `(incident_id, action_type, target)`입니다.
4. **부분 성공을 표현할 방법이 없습니다.**
   - 도구 하나가 여러 외부 호출을 묶고 있으면(예: 티켓 생성 + 담당자 할당 + 라벨 부착), 중간 실패 시 무엇이 끝났는지 원장에 남지 않습니다.
   - 🧠 **AI 코드 추론:** LangGraph `_cacheable()`의 판단 대상은 INTERRUPT와 ERROR뿐입니다. 부분 성공 정책은 코드상 드러나지 않습니다. 비가역 도구는 **외부 호출 1회 = 도구 1개**로 잘게 나누는 것이 안전합니다.
5. **병렬 guardrail의 취소는 늦을 수 있습니다.**
   - `cancel_tools_on_input_guardrail_rejection`은 진행 중인 도구를 취소합니다. 하지만 이미 소켓을 떠난 요청은 되돌리지 못합니다.
   - 비가역 도구가 guardrail 판정보다 먼저 시작될 수 있는 구성이라면 병렬 모드는 부적합합니다. 해당 도구만이라도 guardrail 완료 후 순차 실행으로 바꿔야 합니다.

### 프로덕션 체크리스트

- [ ] **도구 분류표:** 모든 도구를 `read` / `idempotent-write`(키 지원) / `non-idempotent-write`로 분류했는가?
  - 자동 재시도는 앞의 두 종류에만 허용하는가? (Codex PR #25147 원칙)
- [ ] **원장 선기록:** 비가역 호출 **전에** ledger에 `pending`을 영속 기록하는가?
  - 재개 시 `pending` 상태를 "완료"나 "미실행"으로 추정하지 않고, `unknown`으로 분류해 확인 조회부터 하는가?
- [ ] **잠금 안 재확인:** 공유 자원을 소비하기 직전에 잠금을 잡고 최신 상태를 다시 읽는가?
  - 저장은 CAS 조건(`replacing` 방식)으로 하는가?
  - 잠금 범위는 외부 호출 1회로 최소화했는가?
- [ ] **오류 비캐시:** 캐시나 ledger의 `done` 상태에 오류·인터럽트 결과가 기록되지 않는가?
  - 특정 키를 강제로 무효화하는 운영 경로(`clear_cache()`와 같은 기능)가 있는가?
- [ ] **카오스 회귀 테스트:** 5장의 장애 조건 (a)~(d)를 CI 또는 스테이징에서 정기적으로 주입하는가?
  - 중복 부작용률이 0이 아닌 경우 배포를 차단하는가?
  - 캐시가 통계 테스트의 분산을 가리지 않도록 측정 시 캐시를 끄는가? (PR #4486 리뷰 지적 사항)

## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)

### Q1. "재시도에 지수 백오프와 최대 횟수를 넣었으니 안전하지 않나요?"

- **함정:** 백오프는 **부하**를 다루는 장치입니다. **의미론적 안전성**은 다루지 않습니다. 쓰기 요청이 서버에서 처리된 뒤 응답만 유실됐다면, 백오프를 아무리 길게 해도 두 번째 호출은 두 번째 결제가 됩니다.
- **모범 사고 흐름:**
  1. 재시도 정책을 정하기 전에 먼저 "이 호출을 반복하면 결과가 같은가?"를 묻고, 메서드나 도구를 분류합니다.
  2. Codex PR #25147은 `tools/call` 재시도를 *"would risk replaying side-effecting tool calls"* 라는 이유로 기각했습니다. 대신 `initialize`와 읽기 전용 `tools/list`에만 재시도를 두었습니다.
  3. 트레이드오프를 짚습니다. 쓰기 재시도를 막으면 가용성이 떨어집니다(일시 장애가 사용자에게 노출됨). 이를 메우려면 서버 측 idempotency key로 "재시도해도 안전한 쓰기"를 만들거나, 확인 조회 후 수동 재실행 경로를 둬야 합니다.
- **꼬리 질문 대비:** "그럼 idempotency key는 누가 생성하나요?"
  - 클라이언트가 **재시도 전에** 생성해 고정해야 합니다. 재시도마다 새로 만들면 의미가 없습니다.
  - 에이전트라면 LLM이 재생성할 수 있는 `tool_call_id`보다 비즈니스 의미 단위의 키가 더 안정적입니다.

### Q2. "LangGraph 노드 캐시를 켜면 체크포인트 재개 시 중복 실행이 해결되지 않나요?"

- **모범 사고 흐름:**
  1. 캐시가 언제 쓰이는지 시점을 짚습니다. `cache.set()`은 노드가 **완료된 후**에 일어납니다. "외부 호출 성공 → 캐시 저장 전 크래시" 구간에서는 재개 시 캐시 미스가 나서 외부 호출이 반복됩니다.
  2. 📌 `_loop.py` L169-172 주석이 말하듯 캐시 히트는 노드를 *건너뛰는* 장치입니다. 그래서 오류를 캐시하지 않습니다. 즉 캐시는 "결과 재사용"을 위한 최적화이고, exactly-once 보장 장치가 아닙니다.
  3. `Durability='exit'`처럼 체크포인트 저장을 줄이면 재개 지점이 앞당겨집니다. 그만큼 재실행 범위가 넓어집니다. "저장 비용 절감"과 "재실행 범위 최소화"가 서로 상충한다는 점을 함께 언급합니다.
  4. 결론은 이렇습니다. 읽기·LLM 노드에는 캐시를 쓰고, 쓰기 노드에는 **호출 전 `pending` 기록 + 서버 측 키**를 씁니다. 캐시는 원장을 대체할 수 없습니다.
- **평가 포인트:** "중복 저장 방지"와 "중복 실행 방지"를 구분하는지, 크래시 타이밍 창(window)을 구체적으로 짚는지를 봅니다.

### Q3. "분산 잠금만 있으면 되는데, OpenHands는 왜 잠금 안에서 다시 읽고 CAS까지 하나요?"

- **모범 사고 흐름:**
  1. 잠금이 보장하는 것은 **"동시에 하나만 실행"** 까지입니다. 대기하던 프로세스가 잠금을 얻었을 때, 앞선 프로세스가 이미 refresh token을 소비했을 수 있습니다. 잠금 전에 읽은 값으로 진행하면 소비된 토큰을 또 쓰게 됩니다. 그래서 잠금 안에서 `readGrant()`로 다시 읽습니다(double-checked).
  2. CAS(`replacing: current.refreshToken`)는 다른 문제를 막습니다. 잠금 바깥의 경로(예: 사용자의 새 로그인)가 grant를 교체한 경우, 늦게 도착한 갱신 결과가 이를 덮어쓰는 것을 막습니다.
     - 📌 L207-210 주석: *"A grant replaced meanwhile, by a new sign-in for the team, is never overwritten or forgotten by this late answer."*
  3. 트레이드오프를 정리합니다.
     - 잠금을 잡고 있는 동안 외부 호출을 하면, 그 지연이 모든 대기자에게 전파됩니다.
     - 잠금 TTL이 외부 호출 시간보다 짧으면 잠금이 풀린 상태에서 두 번째 소비가 일어납니다.
     - 따라서 잠금 TTL은 외부 호출의 p99 타임아웃보다 길게 잡아야 합니다. 동시에 fencing token(CAS 조건)으로 "잠금이 만료된 늦은 쓰기"를 거절해야 합니다.
- **꼬리 질문 대비:** "Map 기반 single-flight는 왜 따로 있나요?"
  - 같은 프로세스 안의 N개 요청을 잠금 경합 없이 하나로 합쳐 store 부하를 줄이기 위해서입니다.
  - 1차(프로세스 내)와 2차(프로세스 간) 방어는 비용 구조가 다르기 때문에 분리합니다.

### Q4. "HITL 승인 후 재개할 때 무엇이 위험하고, 어떻게 막나요?"

- **모범 사고 흐름:**
  1. 위험은 TOCTOU입니다. 승인 시점에 검증한 사전 조건이 실행 시점에는 더 이상 참이 아닐 수 있습니다. 예를 들어 이미 다른 사람이 롤백했거나, 대상 리소스가 바뀐 경우입니다.
  2. 📌 OpenAI Agents SDK는 `pre_approval_tool_input_guardrails=True`일 때 승인 전에 검사하고, *"The same guardrails still run again immediately before tool execution after approval."* 즉 실행 직전에 다시 검사합니다. 이는 OpenHands의 "잠금 안 재확인"과 같은 원칙입니다. **검증은 사용 직전에, 가능하면 같은 원자적 구간 안에서** 해야 합니다.
  3. 재개 시 히스토리 일관성도 함께 다룹니다. Codex는 fork 시 실제 interrupt와 **같은** `<turn_aborted>` 마커를 붙입니다. 그래서 모델이 미완 도구 호출을 "완료됨"으로 오해해 건너뛰거나, "미실행"으로 오해해 다시 실행하는 모호성을 줄입니다.
  4. 트레이드오프를 정리합니다.
     - 재검사는 지연을 늘리고, LLM guardrail이라면 비용도 늘립니다.
     - 승인 후 재검사에서 거부되면 사용자가 승인한 작업이 실행되지 않습니다. 이때 UX상 "왜 실행되지 않았는지"를 설명할 수 있어야 합니다.
     - 결론적으로 비가역 도구에만 재검사를 선택 적용하는 것이 현실적입니다.
- **평가 포인트:** guardrail을 "중복 방지"로 오해하지 않는지 봅니다. guardrail은 *실행해서는 안 되는 호출의 차단*이고, 중복 제거는 별도 장치(키·원장·재시도 범위 제한)가 맡는다는 **계층 분리**를 설명할 수 있어야 합니다.
