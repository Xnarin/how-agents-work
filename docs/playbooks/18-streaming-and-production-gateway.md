---
chapter: "18"
title: "Streaming UX & Production Gateway — 실전 설계 플레이북"
repos: [vercel-ai, mastra, litellm, dify, gemini-cli]
---

# Chapter 18. Streaming UX & Production Gateway — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** 에이전트 스트리밍은 4계층으로 나눠 설계합니다. 각 계층은 독립적이라 단계적으로 도입할 수 있습니다.
> - **실행 계층:** 재시도 경계(retry boundary) 이후에만 부수효과를 실행합니다.
> - **전송 계층:** 재개 커서(resume cursor)는 서버가 부여한 로그 위치를 씁니다.
> - **작업 상태 계층:** 사용자 취소(canceled)와 연결 단절(input-required)을 구분합니다.
> - **게이트웨이 계층:** 재시도 상한의 곱을 `totalMs`로 묶습니다.

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)

| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
| **If** 비멱등 도구(결제·배포·롤백)가 있고 모델 스트림이 재시도될 수 있음 | **Retry-Boundary + Deferred Execution**<br>- 경계 파트를 받으면 `queue.length = 0`<br>- `model-call-end`에서 `splice(0)`로 일괄 실행 | Vercel `executeToolsFromStream`의 `isStreamRetryAttemptBoundaryPart`, `isToolExecutionAllowedFinishReason` | tool-call 청크를 받자마자 실행 → 재시도 시 도구가 두 번 실행됨 |
| **If** HITL 승인 상태가 클라이언트 대화 이력에 실려 돌아옴 | **HMAC-Signed Approval**<br>- 승인 요청에만 서명하고, `denied`에는 서명 금지<br>- 승인 4분기: `not-applicable / user-approval / denied / approved` | Vercel `experimental_toolApprovalSecret`, PR #11110(OpenAI MCP 승인 통합) | secret 미설정, 또는 거부된 호출에 서명 → 위조·재생 공격 가능 |
| **If** 런이 수 분 이상이거나 모바일/VPN처럼 재접속이 잦음 | **Server-Assigned Log Index Cursor**<br>- 재개 시 `offset = lastIndex + 1`<br>- index 공백은 정상으로 처리 | Mastra PR #29520<br>- 받은 개수로 재개하면 step마다 1씩 어긋남<br>- 3-step 루프의 절단 지점 28곳 중 16곳에서 재현 | 클라이언트가 받은 메시지 수로 offset 계산, 또는 매번 전체 재생(Vercel 기본 resume) |
| **If** 실행 워커와 세션 서버가 분리된 분산 구조(롤링 배포) | **Direct Publish**<br>- 워커가 thread stream에 먼저 쓰고, 그다음 run stream에 씀 | Mastra PR #32454<br>- 목표: "서버가 죽었는지 아무도 알아챌 필요가 없게"<br>- 계기: 런이 35분·73분 방치된 사례 | 시작 서버 relay에 heartbeat failover 추가 → 오탐·미탐 모두 발생 |
| **If** 여러 팀·가상 키가 하나의 프로바이더 TPM을 공유(noisy neighbor) | **Key > Team > Model-Group 한도 상속 + 포화 시 차용(borrowing)**<br>- 예산 초과는 오류가 아니라 라우팅 이벤트로 처리 | LiteLLM v3 limiter<br>- PR #43887: `team_member_model_max_budget`<br>- 폴백 모델에서도 예산·접근 규칙 재검사 | 팀별 고정 분할(유휴 용량 낭비), 재검사 없는 폴백(예산 우회) |
| **If** 10~20스텝 런 도중 모델 장애나 워커 크래시가 일상적임 | **Durable `modelList` Fallback + 3단 타임아웃**<br>- `stepMs` 초과 → 다음 모델로 폴백<br>- `totalMs` 초과 → 폴백 없이 런 실패 | Mastra<br>- `SerializableModelListEntry{maxRetries, enabled}`를 스냅샷에 저장<br>- `claimWorkflowRunOwnership` lease로 중복 재개 방지 | 폴백 정책과 signal을 프로세스 메모리에만 보관(PR #31481의 문제), 계층별 재시도 횟수가 곱으로 폭발 |

**보조 If-Then**
- **If** 스트림이 `message_stop` 또는 명시적 `stop_reason` 없이 끝나거나, `input_json_delta`가 닫히기 전에 끊김 → **Then** `INCOMPLETE` / `REJECTED_TOOL_CALL`로 처리하고 최종 답변 저장·부분 인자 실행을 절대 금지합니다 (`success = explicit stop_reason + valid complete parse`).
- **If** 도구가 실행 완료돼 원장에 `DONE`으로 기록됐는데 모델이 결과를 못 보고 끊김 → **Then** 재실행하지 말고 원장의 저장 결과를 `tool_result`로 **Replay**합니다.
- **If** 재시도(Attempt 2)가 Attempt 1의 커밋된 도구와 **다른 도구/인자**를 요청(Divergent Retry) → **Then** 암묵 실행을 막고 `replay-first`(기본) · `compensate`(Saga 취소 후 실행) · `halt`(보상 불가 시 중단) 중 명시적 정책을 적용합니다.
- **If** 추론 모델과 일반 모델을 섞어 쓰거나 폴백으로 교체함 → **Then** 서버에서 `<think>`를 보정합니다(`ThinkStreamState.close_if_open`).
- **If** 모델 출력 결함(`THINKING_ONLY_RESPONSE` 등)이 발생함 → **Then** 인프라 재시도와 별도 경로로 처리합니다.
- **If** `retry-after`가 60초를 넘음 → **Then** SDK에서 기다리지 말고 라우터 계층의 deployment 쿨다운으로 escalate합니다. 예: `enabled: false`로 N분 전환.

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)

- **Vercel AI SDK (실행 계층)**
  - 모든 청크를 먼저 `controller.enqueue`해서 토큰이 도구 처리에 막히지 않게 합니다.
  - 재시도 경계를 만나면 `toolCallsToExecute.length = 0`으로 이전 시도의 호출을 버립니다.
  - `toolCallConcurrency`의 기본값은 무제한이므로 쿼터 보호를 위해 반드시 제한하십시오.
  - 교훈: 스트림 재시도(멱등)와 도구 부수효과(비멱등)를 타입 수준에서 분리해야 합니다.
  - [코드 링크](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/generate-text/execute-tools-from-stream.ts#L88-L125)
- **Vercel AI SDK (게이트웨이 재시도)**
  - 대기 시간 결정 순서: `retry-after-ms` → `retry-after`(초 단위 숫자 또는 HTTP 날짜) → 지수 백오프.
  - 헤더 값은 `0 ≤ v && (v < 60_000 || v < backoff)`일 때만 채택합니다.
  - 기본값: `DEFAULT_INITIAL_RETRY_DELAY_IN_MS = 2000`, factor `2`, `maxRetries = 2`.
  - 재시도 대상 상태코드: `408 / 409 / 429 / ≥500`. `overloaded` 메시지는 503으로 매핑합니다.
  - 교훈: 409는 비멱등 요청에서 제외를 검토하십시오. 재시도는 "아직 출력이 없는 스트림"에만 허용합니다.
  - [코드 링크](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/util/retry-with-exponential-backoff.ts#L10-L66)
- **Mastra (전송 + 런타임)**
  - `AGENT_STREAM_TOPIC`에 발행하는 모든 업데이트에 런 로그 index를 부여합니다.
  - PR #29520: index를 실어 보내되, offset의 의미는 바꾸지 않고 하위 호환을 유지했습니다.
  - PR #32454: 실행 워커가 직접 발행합니다. 단, call-time `outputProcessors`가 있는 런은 relay를 유지합니다(COR-1705).
  - 남은 한계: index가 없는 synthesized abort는 중복 전달될 수 있습니다.
  - [코드 링크](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/workflows/durable-loop-builder.ts#L31-L55)
- **Mastra (폴백 영속화)**
  - `timeout{stepMs, totalMs, firstChunkMs}`를 스냅샷에 저장합니다.
  - `headers`(API 키, 가상 키)는 스냅샷에서 의도적으로 제외하고 in-process `RunRegistryEntry`에만 둡니다.
  - 교훈: total 타임아웃은 clean abort가 아니라 "런 실패"로 드러나야 하며, 재시도·폴백 대상이 아닙니다.
  - [코드 링크](https://github.com/mastra-ai/mastra/blob/f6f3123f985bee55ca8359e8ee8c6ffc8544bca2/packages/core/src/agent/durable/types.ts#L205-L231)
- **LiteLLM (테넌트 한도)**
  - 차용 주체: `BORROWER_KINDS = ('team','key','customer_org')`.
  - `MAX_BORROW_MULTIPLE_CEILING = 1_000_000`. 검증에 실패하면 예외 없이 경고만 남깁니다.
  - 조건이 하나라도 빠지면 `NO_BORROWING`으로 조용히 강등됩니다.
  - 모듈 docstring에 "not yet ready for production"이라고 명시되어 있습니다.
  - 교훈: 차용은 포화를 측정하는 `NativeDynamicRateLimiter`가 등록된 경우에만 켜고, 강등 여부를 메트릭으로 노출하십시오.
  - [코드 링크](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L274-L314)
- **Dify / Gemini CLI (표현 + 취소)**
  - Dify 활동 ID는 `run_id:tool_call_id`이고, live 출력은 `_TOOL_FIELD_LIMIT = 16KB`로 자릅니다.
  - Dify 영속 기록은 Bearer 토큰을 마스킹하고 중첩 깊이 16 이상을 `'[truncated]'`로 자릅니다.
  - Dify의 `<think>` 미닫힘 보정은 issue #41558에서 출발했습니다.
  - Gemini CLI PR #28316: taskId별 `Set<AbortController>`와 `try...finally`로 ghost execution과 unhandled rejection을 막습니다.
  - Gemini CLI의 `RECOVERABLE_STREAM_ERRORS`: `MALFORMED_FUNCTION_CALL`, `UNEXPECTED_TOOL_CALL`, `THINKING_ONLY_RESPONSE`, `NO_RESPONSE_TEXT`, `NO_FINISH_REASON`, `MAX_TOKENS_EXCEEDED`.
  - [Dify 코드](https://github.com/langgenius/dify/blob/f28ab934c23f7cccd618b131e688406d4d4a4ed8/api/core/workflow/nodes/agent/think_tags.py#L1-L65) · [Gemini 코드](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L118-L127)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)

```ts
// Stream pipeline (Vercel) + index cursor (Mastra) + fallback/timeout (Mastra) + retry-after (Vercel)
type ToolCall = { type: 'tool-call'; eventId?: string; id: string; name: string; rawJson: string; bizKey: string;
  needsApproval?: boolean; unsafeWrite?: boolean };
type Chunk = ToolCall | { type: 'retry-boundary'; eventId?: string } | { type: 'text' | 'reasoning'; eventId?: string; delta: string }
  | { type: 'model-call-end'; eventId?: string; finishReason: string | null };
type Model = { id: string; maxRetries: number; enabled: boolean };

const EXEC_ALLOWED = new Set(['tool-calls', 'stop', 'tool_use', 'end_turn']);
const isRetryable = (s?: number) => s === 408 || s === 429 || (s ?? 0) >= 500; // 409 제외: 비멱등 보호

// 1) 실행 계층: eventId dedupe, 재시도 경계에서 큐 폐기, 완전 파싱+명시적 finishReason에서만 실행, DONE은 Replay
export async function pipe(runId: string, src: AsyncIterable<Chunk>, log: RunLog,
                           exec: (c: ToolCall, args: unknown) => Promise<unknown>, signal: AbortSignal) {
  const queue: Array<{ call: ToolCall; args: unknown }> = [];
  const seenEventIds = new Set<string>();          // 재연결 후 중복·지연 청크 차단
  let sawValidFinish = false;

  for await (const c of src) {
    signal.throwIfAborted();                       // ghost execution 방지
    if (c.eventId) {                               // 동일 id 청크 중복 제거
      if (seenEventIds.has(c.eventId)) continue;
      seenEventIds.add(c.eventId);
    }
    await log.append(runId, c);                    // 서버가 index 부여 → 재개 커서
    if (c.type === 'retry-boundary') { queue.length = 0; continue; } // 이전 시도의 호출 폐기
    if (c.type === 'tool-call') {
      let args: unknown;
      try { args = JSON.parse(c.rawJson); }        // 불완전 JSON은 절대 실행 금지
      catch { await log.append(runId, { type: 'tool-rejected', id: c.id, reason: 'INVALID_JSON' }); continue; }
      if (c.needsApproval) {                       // 승인 요청에만 서명. denied에는 절대 서명 금지
        await log.append(runId, { type: 'tool-approval-request', id: c.id, sig: hmac(`${runId}:${c.id}`) });
        continue;
      }
      queue.push({ call: c, args });
    }
    if (c.type === 'model-call-end' && c.finishReason && EXEC_ALLOWED.has(c.finishReason)) {
      sawValidFinish = true;
      for (const { call, args } of queue.splice(0)) { // splice(0): 다른 finish 이벤트로 재실행되지 않음
        const prior = await log.getLedger(`${runId}:${call.id}`, call.bizKey); // executionKey + semanticKey 이중 조회
        if (prior?.state === 'DONE') {             // 도구는 이미 실행됨 → 재실행 없이 저장 결과 Replay
          await log.append(runId, { type: 'tool-result', id: call.id, out: prior.out, replayed: true });
          continue;
        }
        if (prior?.state === 'PENDING' && call.unsafeWrite) { // Two Generals 경계: 비멱등 쓰기 자동 재실행 금지
          await log.append(runId, { type: 'tool-unknown-outcome', id: call.id });
          continue;
        }
        await log.markPending(`${runId}:${call.id}`, call.bizKey); // 호출 전 원장 선기록
        try {
          const out = await exec(call, args);
          await log.markDone(`${runId}:${call.id}`, call.bizKey, out);
          await log.append(runId, { type: 'tool-result', id: call.id, out });
        } catch (e) {
          await log.append(runId, { type: 'tool-error', id: call.id, msg: String(e) });
        }
      }                                            // 순서가 중요한 도구 묶음은 순차 실행(concurrency=1)
    }
  }
  if (!sawValidFinish) throw new Error('STREAM_INCOMPLETE_NO_STOP_REASON'); // 종료 사유 없는 EOF는 성공 금지
}

// 2) 재개: 클라이언트는 개수를 세지 말고 마지막으로 받은 index + 1을 보냄. index 공백은 정상
export const resume = (log: RunLog, runId: string, lastIndex: number) => log.readFrom(runId, lastIndex + 1);

// 3) 게이트웨이: retry-after 존중(≤60s), stepMs 초과 → 다음 모델, totalMs 초과 → 런 실패
function delayMs(h: Headers | undefined, attempt: number): number {
  const backoff = 2000 * 2 ** attempt;
  let hint = Number(h?.get('retry-after-ms') ?? NaN);
  const ra = h?.get('retry-after');
  if (Number.isNaN(hint) && ra) hint = Number.isFinite(+ra) ? +ra * 1000 : Date.parse(ra) - Date.now();
  return hint >= 0 && (hint < 60_000 || hint < backoff) ? hint : backoff; // 60초 초과는 상위 쿨다운으로 escalate
}

export async function callWithFallback<T>(tenant: string, models: Model[], t: { stepMs: number; totalMs: number },
  startedAt: number, call: (id: string, s: AbortSignal) => Promise<T>): Promise<T> {
  for (const m of models.filter((x) => x.enabled)) {
    await assertBudgetAndAccess(tenant, m.id);     // 폴백 모델에서도 예산·접근 재검사 (LiteLLM #43887)
    for (let a = 0; a <= m.maxRetries; a++) {
      if (Date.now() - startedAt > t.totalMs) throw new Error('TOTAL_TIMEOUT'); // 폴백 없이 실패
      try { return await call(m.id, AbortSignal.timeout(t.stepMs)); }
      catch (e: any) {
        if (e?.name === 'TimeoutError') break;     // step 예산 초과 → 다음 모델로
        if (!isRetryable(e?.status)) throw e;      // 400/401/403은 즉시 실패
        await new Promise((r) => setTimeout(r, delayMs(e?.headers, a)));
      }
    }
  }
  throw new Error('ALL_MODELS_FAILED');
}

interface RunLog { append(run: string, p: unknown): Promise<number>; readFrom(run: string, i: number): AsyncIterable<unknown>;
  getLedger(execKey: string, bizKey: string): Promise<{ state: 'PENDING' | 'DONE' | 'UNKNOWN'; out?: unknown } | null>;
  markPending(execKey: string, bizKey: string): Promise<void>; markDone(execKey: string, bizKey: string, out: unknown): Promise<void>; }
declare function hmac(s: string): string;
declare function assertBudgetAndAccess(tenant: string, model: string): Promise<void>;
```

## 4. 프로덕션 체크리스트 (Ship Checklist)

- [ ] **도구 이중 실행 방지 & 스트림 완료 불변식 (Chaos Lab 검증: `npm run lab:reliability`)**
  - *(범위 명시: 외부 API가 서버 측 idempotency key를 지원하는 `IDEMPOTENT_WRITE`만 재시도 후 1회 수렴 가능하며, 미지원 `UNSAFE_WRITE`는 커밋 전 크래시 시 at-most-once + 수동 확인(`UNKNOWN_OUTCOME`)으로 전환합니다.)*
  - 명시적 `stop_reason` + `message_stop` + 완전한 JSON 파싱(`content_block_stop`) 없이는 최종 저장·도구 실행을 차단하는가?
  - 재시도 경계 이벤트와 `model-call-end` 지연 실행을 적용했는가?
  - `executionKey(run_id:tool_call_id)`와 `semanticKey(biz_key)` 이중 키 원장으로 LLM의 `tool_call_id` 재생성까지 막고, 동일 키에 다른 도구/인자가 오면 `IDEMPOTENCY_CONFLICT`로 차단하는가?
  - 도구는 실행됐으나 모델이 결과를 못 본 경우, 재실행 대신 원장의 저장 결과를 `tool_result`로 **Replay**하는가?
  - Attempt 2가 Attempt 1과 다른 도구를 요청할 때(Divergent Retry) `replay-first` / `compensate` / `halt` 중 명시적 정책이 있는가?
  - 프로바이더 5xx·TCP 절단을 주입했을 때 도구 중복 실행과 불완전 JSON 실행이 0건인가?
- [ ] **승인 위조 방지**
  - `experimental_toolApprovalSecret` 같은 HMAC secret이 설정되어 있는가?
  - denied 호출에 서명이 붙지 않는가?
  - 이전 세션의 승인을 재생 주입했을 때 100% 거부되는가?
- [ ] **재개와 취소의 정확성**
  - 재개 커서가 서버 index + 1이며, 소비자 측에서 중복·지연 청크를 `event_id`/`seq`로 dedupe하는가?
  - 청크 경계마다 전수 절단 테스트(PR #29520 방법론)를 해서 중복·누락이 0인가?
  - abort 같은 제어 이벤트에도 index를 부여했는가?
  - 취소를 `canceled`와 `input-required`로 분리했는가?
  - 모든 AbortController를 `Set`으로 추적하고 `finally`로 정리하는가?
- [ ] **재시도 폭주와 곱셈 폭발 방어**
  - 재시도 판정 테이블(408/429/5xx 재시도, 400/401/403 즉시 실패)을 고정했는가?
  - `overloaded` 같은 문구 매칭에 회귀 테스트가 있는가?
  - SDK 재시도 × 폴백 모델 수 × `maxRetries`의 곱보다 작은 `totalMs`와 런당 비용 상한을 두었는가?
  - 60초를 넘는 `retry-after`를 deployment 쿨다운으로 전파하는가?
- [ ] **테넌트 정책의 실제 활성 상태와 비밀값 보호**
  - `effective_limit`, `borrowing_active`, `NO_BORROWING` 강등 카운터를 메트릭으로 노출하는가?
  - 스냅샷에서 headers와 키를 제외했는가?
  - 영속 로그에 Bearer 토큰 마스킹과 크기 제한(16KB, 깊이 16)이 걸려 있는가?
  - `<think>` 미닫힘을 서버에서 보정하는가?
