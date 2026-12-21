---
title: "Review 모드 실전 데모 — 자체 하네스 코드 Dogfooding 리뷰"
---

# Review 모드 실전 데모: `how-agents-work` 스킬로 자체 하네스 코드 리뷰하기

> *"이 스킬을 내 프로젝트에 설치하면 실제로 어떤 문제를 잡아주나요?"*에 대한 실전 시연입니다.  
> 가상 예제가 아니라 **이 저장소 자체의 실제 소스코드**([`harness/lib/llm.mjs`](https://github.com/Xnarin/how-agents-work/blob/main/harness/lib/llm.mjs) · [`harness/02_pass1.mjs`](https://github.com/Xnarin/how-agents-work/blob/main/harness/02_pass1.mjs))에 `how-agents-work` 스킬의 **Review 모드**(`claude-opus-5-5`)를 직접 실행해 얻은 원본 리뷰 결과입니다.  
> *실행 조건: 일반 스킬의 1~2개 자동 라우팅 대신, 에러 복구·동시성·신뢰성·스트리밍 4개 플레이북(`05`, `14`, `15`, `18`)을 명시적으로 로드한 집중 감사(deep-audit) 조건으로 실행했습니다.*

---

# `harness/lib/llm.mjs` · `harness/02_pass1.mjs` 리뷰 리포트

## 리뷰 범위와 전제

- **검토 파일:** `harness/lib/llm.mjs`(L001–L293), `harness/02_pass1.mjs`(L001–L235)
- **전제:** `harness/lib/env.mjs`(`writeJson`, `runWithConcurrency`, `parseArgs`, `ensureDir`)는 제공되지 않았습니다. 따라서 `writeJson`은 원자적 쓰기가 아니고, `runWithConcurrency`는 단순 동시 실행 풀이라고 가정했습니다. 이 가정에 의존하는 판단은 본문에 명시했습니다.
- **하네스 특성:** 이 하네스의 LLM 호출에는 도구 실행 같은 외부 부수효과가 없습니다. 재시도해도 비용만 더 들 뿐 중복 부작용은 생기지 않습니다. 그래서 "출력이 시작된 스트림은 재시도 금지" 같은 레퍼런스 패턴(Vercel)은 그대로 적용하지 않았습니다. 이런 지점은 각 Finding에서 따로 표시했습니다.

### 요약

| # | 위험 | 등급 | 위치 |
|---|---|---|---|
| 1 | 스트림 중간 실패를 재시도하지 않고, 비용도 기록하지 않으며, 시간 상한도 없음 | High | `harness/lib/llm.mjs:L095-L153`, `L186-L211` |
| 2 | 예산 가드가 fail-open으로 동작 (NaN, 동시성, 미기록 비용, 미지 모델 단가) | High | `harness/lib/llm.mjs:L025-L031`, `L161-L164`, `L274`, `harness/02_pass1.mjs:L211` |
| 3 | 완료 마커(JSON)를 먼저 쓴 뒤 렌더링이 크래시하면 문서가 영구 누락됨 | High | `harness/02_pass1.mjs:L150`, `L190-L192`, `L104`, `L125` |
| 4 | JSON 추출기가 문자열 안의 코드 펜스에서 잘림. 결정적 실패를 재실행마다 다시 과금함 | Medium | `harness/lib/llm.mjs:L282-L291`, `harness/02_pass1.mjs:L174-L182` |
| 5 | 재시도 정책: `retry-after` 상한 없음, 501 재시도, 지터 없음, 전체 시간 예산 없음 | Medium | `harness/lib/llm.mjs:L185-L222` |
| 6 | claude-cli 경로: UTF-8 청크 깨짐, 타임아웃 없음, stdin EPIPE 미처리, `stopReason` 위조 | Medium | `harness/lib/llm.mjs:L225-L265` |

---

### Finding 1. 스트림 중간 실패가 재시도되지 않고, 비용도 기록되지 않으며, 응답 시간 상한도 없다 [High]

- **Location:** `harness/lib/llm.mjs:L095-L153`, `harness/lib/llm.mjs:L146-L147`, `harness/lib/llm.mjs:L186-L211`

- **Current behavior:**
  - 재시도 루프(L186-L222)는 HTTP 상태 코드만 봅니다. `fetch` 자체의 예외와 `consumeAnthropicStream`(L198) 안에서 나는 예외는 루프를 그대로 빠져나갑니다.
    - `fetch` 예외(L187): DNS 실패, 연결 리셋 등에서 발생하는 `TypeError`
    - 스트림 내부 예외: SSE `error` 이벤트(L146-L147), 읽는 도중 연결이 끊겨 `reader.read()`가 reject되는 경우(L110)
  - 스트림이 `message_stop` 없이 끝나도 정상으로 처리됩니다. 코드는 `message_stop`을 확인하지 않습니다(L109-L150). 이때 `stopReason`은 `null`로 남고, 호출자(`harness/02_pass1.mjs:L178`)는 `'max_tokens'`만 검사하므로 잘린 텍스트가 다음 단계로 넘어갑니다.
  - `fetch`에 `signal`이 없습니다(L187-L195). 애플리케이션 수준의 시간 상한이 없고, 런타임(undici) 기본 타임아웃에만 의존합니다. 서버가 `ping` 이벤트를 계속 보내면 요청이 사실상 끝나지 않을 수 있습니다.

- **Failure mode:**
  1. **재시도 누락:** Anthropic은 과부하를 HTTP 529 대신 스트림 도중 `overloaded_error` SSE 이벤트로 알리기도 합니다. 이 경우 L147에서 바로 throw되어 재시도 없이 레포 하나가 `error`로 끝납니다. 일시적 장애가 영구 실패처럼 보이는 셈입니다.
  2. **비용 과소 계상:** 실패한 시도의 비용은 `recordCost`(L200)가 호출되지 않아 장부에 남지 않습니다. 이미 생성된 토큰 수는 과금되었을 수 있는데 장부는 0입니다. 실패가 반복될수록 실제 청구액과 장부의 차이가 커지고, 그 결과 Finding 2의 예산 가드가 무력해집니다.
  3. **조용한 절단:** 프록시나 네트워크 문제로 스트림이 깔끔하게 `done`으로 끝났지만 `message_stop`을 받지 못한 경우가 있습니다. 이때 잘린 응답이 성공으로 취급됩니다.
  4. **무한 대기:** 행(hang)이 걸린 호출은 `runWithConcurrency` 슬롯 하나를 무기한 점유합니다. concurrency가 2이면 처리량이 절반으로 떨어집니다.

- **Open-source precedent:**
  - [Developer Evidence] browser-use는 `TRANSIENT_FAILED_CODES`에 `overloaded`와 `upstream_stream_failed`를 포함해, 스트림 도중 실패를 일시적 오류로 분류합니다. 또 `MODEL_TIMEOUT_S=300`과 `STREAM_TIMEOUT_S=930`을 분리했습니다. 이 분리는 일괄 타임아웃이 스트리밍 턴을 끊어 **$1.84가 청구됐는데 기록된 `cost_usd`는 $0.0074**였던 사고에서 나왔습니다. 이 하네스의 2번 실패 모드와 같은 유형입니다. 근거: [loop.py L106-L127](https://github.com/browser-use/browser-use/blob/68dd14f0b5203a086dac0f50acee6b3322e4bd7f/browser_use/agent/loop.py#L106-L127)
  - [Developer Evidence] OpenCode는 fetch `TypeError`를 네트워크 장애, 즉 재시도 대상으로 처리합니다. 근거: [client.ts L79-L111](https://github.com/anomalyco/opencode/blob/18fc8016096cb9ba352cfcc2f764d865a3049be1/packages/core/src/mcp/client.ts#L79-L111)
  - [Architecture Inference] Gemini CLI의 `RECOVERABLE_STREAM_ERRORS`에는 `NO_FINISH_REASON`이 들어 있습니다. 종료 사유가 없는 스트림을 별도 복구 경로로 다룬다는 뜻입니다. 근거: [local-executor.ts L118-L127](https://github.com/google-gemini/gemini-cli/blob/84cf74b131c2fce9c57d6f7aa7fff2602149b146/packages/core/src/agents/local-executor.ts#L118-L127). 단, 링크 검증은 경로와 라인 범위만 확인한 것이므로 해당 라인이 상수 정의 전체를 포함한다고 단정하지는 않습니다.
  - **적용하지 않는 패턴:** Vercel의 "출력이 아직 없는 스트림만 재시도" 규칙은 도구 부수효과를 보호하기 위한 것입니다. 이 하네스에는 도구 실행이 없으므로 출력이 일부 나온 뒤에도 전체 재시도가 안전합니다. 비용만 추가로 듭니다.

- **Recommended change:**
  1. `consumeAnthropicStream`이 `message_stop` 수신 여부를 확인하게 합니다.
  2. 실패할 때 부분 usage를 담은 타입화된 오류를 던집니다.
  3. 재시도 루프가 `fetch`와 스트림 소비를 함께 감싸게 합니다.
  4. 유휴(idle) 타임아웃과 전체 타임아웃을 분리합니다.

```js
// harness/lib/llm.mjs
const TRANSIENT_STREAM_ERRORS = new Set(['overloaded_error', 'api_error']);
const STREAM_IDLE_MS = 90_000;      // 이 시간 동안 청크가 없으면 끊고 재시도
const STREAM_TOTAL_MS = 15 * 60_000; // 전체 상한. 초과하면 재시도하지 않고 실패

class LlmCallError extends Error {
  constructor(message, { transient = false, partialUsage = null, model = null, partialText = '' } = {}) {
    super(message);
    Object.assign(this, { transient, partialUsage, model, partialText });
  }
}

async function consumeAnthropicStream(res, fallbackModel, idleCtl) {
  // ...기존 변수 + sawStop
  let sawStop = false;
  try {
    while (true) {
      idleCtl.kick();                                   // 유휴 타이머 리셋
      const { done, value } = await reader.read();
      if (done) break;
      // ...기존 파싱...
      // 추가 분기:
      // else if (evt.type === 'message_stop') sawStop = true;
      // else if (evt.type === 'error') throw new LlmCallError(`stream error: ${JSON.stringify(evt.error)}`,
      //   { transient: TRANSIENT_STREAM_ERRORS.has(evt.error?.type), partialUsage: usage, model: actualModel, partialText: text });
    }
  } catch (err) {
    if (err instanceof LlmCallError) throw err;
    // 읽기 중 연결 종료(TypeError: terminated), 유휴 abort
    throw new LlmCallError(`stream read failed: ${err.message}`,
      { transient: true, partialUsage: usage, model: actualModel, partialText: text });
  }
  if (!sawStop) {
    throw new LlmCallError('stream ended without message_stop',
      { transient: true, partialUsage: usage, model: actualModel, partialText: text });
  }
  return { text, usage, stopReason, actualModel };
}

function makeIdleController(totalMs, idleMs) {
  const ctl = new AbortController();
  const total = setTimeout(() => ctl.abort(new Error('TOTAL_TIMEOUT')), totalMs);
  let idle = null;
  return {
    signal: ctl.signal,
    kick() { clearTimeout(idle); idle = setTimeout(() => ctl.abort(new Error('IDLE_TIMEOUT')), idleMs); },
    dispose() { clearTimeout(total); clearTimeout(idle); },
  };
}

function recordFailedAttempt(err, taskLabel) {
  if (!err.partialUsage) return;
  // message_delta를 받기 전에 끊기면 output_tokens가 과소 집계된다 → 텍스트 길이로 하한 추정
  const usage = { ...err.partialUsage,
    output_tokens: Math.max(err.partialUsage.output_tokens || 0, Math.ceil((err.partialText || '').length / 3)) };
  recordCost({ backend: 'api', taskLabel, model: err.model, status: 'failed',
    inputTokens: usage.input_tokens, cacheWriteTokens: usage.cache_creation_input_tokens,
    cacheReadTokens: usage.cache_read_input_tokens, outputTokens: usage.output_tokens,
    costUsd: estimateCostUsd(err.model, usage) });
}

// callAnthropicApi 재시도 루프의 시도 1회분
const idleCtl = makeIdleController(STREAM_TOTAL_MS, STREAM_IDLE_MS);
try {
  idleCtl.kick();
  const res = await fetch(URL, { method: 'POST', headers, body: JSON.stringify(body), signal: idleCtl.signal });
  if (res.ok) {
    const out = await consumeAnthropicStream(res, model, idleCtl);
    // ...기존 recordCost + return
  }
  // ...기존 상태 코드 처리 (Finding 5 반영)
} catch (err) {
  if (err instanceof LlmCallError) recordFailedAttempt(err, taskLabel);
  const isTotalTimeout = idleCtl.signal.aborted && idleCtl.signal.reason?.message === 'TOTAL_TIMEOUT';
  const transient = !isTotalTimeout && (err.transient || err.name === 'TypeError');
  if (!transient || attempt === maxRetries) throw err;
  await sleep(computeDelayMs(null, attempt));   // Finding 5
  continue;
} finally {
  idleCtl.dispose();
}
```

- **Verification test:**
  - 로컬 mock SSE 서버를 띄우고 다음 네 가지 시나리오를 주입합니다.
    1. `message_start` → 텍스트 일부 → `event: error` + `{"type":"error","error":{"type":"overloaded_error"}}`
    2. `message_start` → 텍스트 일부 → 소켓 강제 종료
    3. `message_start` → 텍스트 → `message_stop` 없이 정상 종료
    4. `ping`만 120초 동안 전송
  - 기대 결과:
    - 1–3번은 재시도 후 성공합니다.
    - `COST_LEDGER_PATH`에 `status: 'failed'` 행이 실패 시도마다 1건씩 남습니다.
    - 4번은 90초 근처에서 유휴 타임아웃으로 재시도됩니다.
    - 3번 시나리오가 성공으로 반환되는 경우는 0건이어야 합니다.

---

### Finding 2. 예산 가드가 여러 경로로 fail-open된다 [High]

- **Location:** `harness/lib/llm.mjs:L161-L164`, `harness/lib/llm.mjs:L274`, `harness/02_pass1.mjs:L211`, `harness/lib/llm.mjs:L025-L031`, `harness/lib/llm.mjs:L050-L052`

- **Current behavior:**
  - **NaN 통과:** `Number(args.budget || ...)`(`harness/02_pass1.mjs:L211`)는 `--budget abc` 같은 오타나 `$95`처럼 기호를 붙인 환경변수에서 `NaN`이 됩니다. `NaN > 0`이 `false`이므로 L162의 검사 전체가 건너뛰어집니다. `0`도 "무제한"으로 해석됩니다.
  - **1회 검사:** 예산 검사는 재시도 루프 진입 전에 한 번만 합니다(L161-L164). 다섯 번의 시도 중 재검사는 없습니다.
  - **동시성 미반영:** concurrency=2(`harness/02_pass1.mjs:L210`)에서 두 작업이 같은 누적값을 읽고 함께 통과합니다. 진행 중인 호출의 비용을 예약하는 장치가 없습니다.
  - **장부 오류 무시:** 장부에 손상된 줄이 있으면 조용히 무시되어 누적액이 과소 집계됩니다(L050-L052).
  - **미지 모델 단가:** 가격표에 없는 모델은 Sonnet 단가로 대체됩니다(L030). `opus`나 `haiku`라는 문자열이 없는 새 고가 모델은 과소 추정됩니다.
  - **실패 비용 누락:** Finding 1에서 본 것처럼 실패한 시도의 비용은 아예 집계되지 않습니다.

- **Failure mode:**
  - 가장 위험한 경로는 NaN과 실패 비용 누락입니다. 운영자는 "$95 상한이 켜져 있다"고 믿지만 실제로는 가드가 꺼져 있습니다.
  - 동시성 경합으로 인한 초과는 호출 하나의 최대 비용(약 `maxTokens 24000 × 출력 단가` + 입력분) × concurrency로 제한됩니다. 다만 pass1과 pass2 같은 여러 프로세스가 같은 장부를 쓰면 프로세스 수만큼 늘어납니다.

- **Open-source precedent:**
  - [Developer Evidence] LiteLLM limiter는 설정 검증에 실패해도 예외 없이 경고만 남기고, 조건이 하나라도 빠지면 `NO_BORROWING`으로 **조용히 강등**됩니다. 플레이북의 교훈은 "강등 여부를 메트릭으로 노출하라"입니다. NaN 예산이 조용히 무제한이 되는 이 하네스와 같은 유형의 함정입니다. 근거: [parallel_request_limiter_v3.py L274-L314](https://github.com/BerriAI/litellm/blob/985e8504153499d75cd1471405c24eb947c64166/litellm/proxy/hooks/parallel_request_limiter_v3.py#L274-L314)
  - [Developer Evidence] OpenAI Agents SDK의 `SandboxArchiveLimits`는 기본값이 `None`인 opt-in 보호입니다. 플레이북은 그래서 "보호가 꺼진 채로는 부팅 자체를 실패시키는 단언"을 권합니다. 근거: [run_config.py L191-L222](https://github.com/openai/openai-agents-python/blob/94ccefd60d0ee215bee038a73184260cd43b6fdc/src/agents/run_config.py#L191-L222)
  - [Architecture Inference] browser-use의 "추론당 횟수 예산 + 실행 전체 시간 예산" 구조는 횟수 상한만으로는 비용·시간 폭증을 막지 못한다는 점을 보여 줍니다(Finding 1의 loop.py 링크).

- **Recommended change:**
  1. 예산 값을 엄격히 파싱합니다.
  2. 시도마다 최악 비용을 **예약**한 뒤 호출합니다.
  3. 미지 모델은 최고 단가로 계산합니다(fail-closed).
  4. 장부 파싱 오류는 경고 카운트로 노출합니다.

```js
// harness/lib/llm.mjs
export function parseBudget(raw, fallback = 95) {
  const v = raw === undefined || raw === '' ? fallback : Number(raw);
  if (!Number.isFinite(v) || v <= 0) throw new Error(`BUDGET_LIMIT_USD가 유효하지 않습니다: ${raw}`);
  return v;
}

function getPricing(model) {
  if (MODEL_PRICING[model]) return MODEL_PRICING[model];
  const lower = String(model || '').toLowerCase();
  if (lower.includes('haiku')) return { input: 1.0, output: 5.0 };
  if (lower.includes('sonnet')) return { input: 3.0, output: 15.0 };
  console.warn(`[pricing] 미등록 모델 ${model}: 최고 단가로 계산`);
  return { input: 15.0, output: 75.0 };                    // 미지 모델 → 과대 추정 (fail-closed)
}

let reservedUsd = 0; // 프로세스 내 진행 중 호출 예약분
function reserveBudget({ model, systemPrompt, userPrompt, maxTokens, limitUsd }) {
  const worst = estimateCostUsd(model, {
    input_tokens: Math.ceil((systemPrompt.length + userPrompt.length) / 2.5), // 한글 혼합 → 보수적 비율
    cache_creation_input_tokens: 0,
    output_tokens: maxTokens,
  });
  const spent = getTotalSpentUsd();
  if (spent + reservedUsd + worst > limitUsd) {
    throw new Error(`예산 상한 예약 실패: 누적 $${spent} + 진행중 $${reservedUsd.toFixed(2)} + 최악 $${worst} > $${limitUsd}`);
  }
  reservedUsd += worst;
  return () => { reservedUsd -= worst; };
}
// 재시도 루프의 매 시도 시작: const release = reserveBudget(...); try { ... } finally { release(); }
```

- 프로세스 간 공유가 필요하면 장부 옆에 `flock` 기반 lock 파일을 두고 "읽기→예약 기록"을 원자화해야 합니다. 동시에 실행되는 패스가 없다면 운영 규칙(동시 실행 금지)으로 대체할 수 있습니다.
- 가격표 값 자체(L012-L022, 특히 L012-L016의 모델명과 L018의 Opus 4.5 단가)는 공식 가격표와 대조해야 합니다. 이 리뷰에서는 검증하지 않았습니다. 과대 추정은 예산상으로는 안전하지만 보고 비용을 왜곡합니다.

- **Verification test:**
  - `BUDGET_LIMIT_USD=abc`이면 `main()`이 시작 단계에서 예외로 종료되는지 확인합니다.
  - 장부에 누적 $94.8을 미리 기록하고, mock API(호출당 최악 $0.5)로 concurrency=2를 실행합니다. 두 번째 호출이 예약 단계에서 거부되고 실제 HTTP 요청 수가 1인지 확인합니다.
  - `model='claude-unknown-x'`이면 단가가 15/75로 계산되는지 확인합니다.

---

### Finding 3. 완료 마커(JSON)를 먼저 커밋하고 렌더링이 그 뒤에 크래시하면 문서가 영구 누락된다 [High]

- **Location:** `harness/02_pass1.mjs:L150-L153`, `harness/02_pass1.mjs:L182-L192`, `harness/02_pass1.mjs:L104`, `harness/02_pass1.mjs:L125`

- **Current behavior:**
  - resume 판정은 `outJsonPath`가 있는지만 봅니다(L150).
  - 그런데 JSON을 먼저 쓰고(L190) 문서 렌더링과 쓰기를 나중에 합니다(L192).
  - `renderRepoArchitectureCard`는 LLM 출력 구조를 검증 없이 신뢰합니다.
    - `c.filePath`나 `ref.filePath`가 없으면 `path.basename(undefined)`가 `TypeError`를 던집니다(L104, L125).
    - `workflowSteps`가 배열이 아닌 문자열이면 L116의 `for...of`가 글자 단위로 돌아 문서가 깨집니다.
  - 파싱 결과의 스키마 검증이 전혀 없습니다(L182-L188).

- **Failure mode:**
  - LLM이 `codeRefs` 항목 하나에서 `filePath`를 빠뜨리면 다음 순서로 일이 벌어집니다.
    1. JSON은 이미 저장된 상태입니다.
    2. 렌더링에서 throw가 납니다.
    3. 레포가 `error`로 집계됩니다.
    4. 다음 실행에서는 L150이 "이미 완료"로 판단해 건너뜁니다.
  - 결과적으로 `docs/repos/<id>.md`는 `--force` 없이는 영원히 생성되지 않습니다.
  - `writeJson`이 원자적이지 않다면(전제), 쓰는 도중 프로세스가 죽어 절단된 JSON도 "완료"로 판정됩니다.
  - 근거 라인 번호를 수집 범위와 대조하지 않으므로, 환각된 `startLine/endLine`이 그대로 permalink가 되어 문서에 실립니다. 이 저장소가 내세우는 "경로·라인 검증된 permalink"라는 품질 주장과 직접 충돌합니다.

- **Open-source precedent:**
  - [Developer Evidence] LangGraph PR #4486의 `_cacheable()`은 `ERROR`와 `INTERRUPT` writes를 캐시에서 제외합니다. 이유는 "a cached error would skip it without raising", 즉 완료 표식이 실패 상태를 덮으면 재실행이 조용히 건너뛰어지기 때문입니다. 완료 마커는 완전한 성공 결과에만 붙여야 한다는 원칙이 이 하네스의 resume 마커에 그대로 적용됩니다. 근거: [_loop.py L169-L172](https://github.com/langchain-ai/langgraph/blob/88bcebd3ffcc98d1ddc0ec80ce65283b8f43e99e/libs/langgraph/langgraph/pregel/_loop.py#L169-L172)
  - [Architecture Inference] 에러 복구 플레이북 체크리스트의 "파일 쓰기는 임시 파일 작성 후 rename하는 원자적 방식으로"를 적용합니다.

- **Recommended change:** 검증 → 렌더링(메모리) → 문서 쓰기 → **마지막에** JSON 원자 쓰기 순서로 바꿉니다.

```js
// harness/02_pass1.mjs
function writeFileAtomic(p, content) {
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, p);                                   // 같은 볼륨 내 rename은 원자적
}

function validatePass1(parsed, collected) {
  const errs = [];
  const excerptRanges = new Map(collected.selectedFiles.map((f) =>
    [f.filePath, f.excerpts.map((e) => [e.startLine, e.endLine])]));
  if (!Array.isArray(parsed.mechanisms)) errs.push('mechanisms가 배열이 아님');
  for (const [i, c] of (parsed.keyComponents || []).entries()) {
    if (typeof c?.filePath !== 'string') errs.push(`keyComponents[${i}].filePath 누락`);
  }
  for (const [i, m] of (parsed.mechanisms || []).entries()) {
    for (const k of ['workflowSteps', 'keyParameters', 'codeRefs', 'developerEvidence', 'aiInference']) {
      if (m[k] != null && !Array.isArray(m[k])) errs.push(`mechanisms[${i}].${k}가 배열이 아님`);
    }
    for (const [j, r] of (m.codeRefs || []).entries()) {
      const ranges = excerptRanges.get(r?.filePath);
      const ok = ranges && Number.isInteger(r.startLine) && Number.isInteger(r.endLine) &&
        ranges.some(([s, e]) => r.startLine >= s && r.endLine <= e && r.startLine <= r.endLine);
      if (!ok) errs.push(`mechanisms[${i}].codeRefs[${j}] 수집 범위 밖: ${r?.filePath}#L${r?.startLine}-L${r?.endLine}`);
    }
  }
  return errs;
}

// processRepo 내부, L182 이후
const parsed = extractJsonObject(res.text);
Object.assign(parsed, { repoId: collected.repoId, repoName: collected.repoName,
  github: collected.github, commitSha: collected.commitSha, generatedAt: new Date().toISOString() });
const errs = validatePass1(parsed, collected);
if (errs.length) throw new Error(`Pass 1 스키마/근거 검증 실패:\n- ${errs.slice(0, 10).join('\n- ')}`);
const doc = renderRepoArchitectureCard(parsed);            // 메모리에서 먼저 렌더 → 크래시가 나도 마커 없음
ensureDir(path.dirname(outDocPath));
writeFileAtomic(outDocPath, doc);
writeFileAtomic(outJsonPath, JSON.stringify(parsed, null, 2) + '\n'); // 완료 마커는 항상 마지막
```

- 수집 범위 밖 `codeRefs`를 전부 거부하는 것이 너무 엄격하다면, 해당 항목만 떨어뜨리고 `droppedRefs` 카운트를 기록하는 방식도 가능합니다. 이 경우에도 조용히 통과시키지 않는 것이 핵심입니다.

- **Verification test:**
  - mock `callClaude`가 `codeRefs: [{ startLine: 1, endLine: 2 }]`(filePath 누락)를 반환하게 하고 `processRepo`를 실행합니다. `outJsonPath`와 `outDocPath`가 **둘 다 없고** status가 `error`인지 확인합니다.
  - 같은 레포를 정상 응답으로 다시 실행했을 때 `resume-skip`이 아니라 처리되는지 확인합니다.
  - 수집 발췌가 L10-L50인데 `startLine: 400`이 오면 검증 실패하는지 확인합니다.

---

### Finding 4. `extractJsonObject`가 문자열 값 안의 코드 펜스에서 잘리고, 결정적 실패를 재실행할 때마다 다시 과금한다 [Medium]

- **Location:** `harness/lib/llm.mjs:L282-L291`, `harness/02_pass1.mjs:L174-L182`, `harness/02_pass1.mjs:L168`, `harness/02_pass1.mjs:L179`

- **Current behavior:**
  - L283은 비탐욕(`*?`) 정규식으로 **첫 번째** ` ``` ` 펜스 블록을 고릅니다. Pass 1은 코드 분석 결과를 담기 때문에 `summary`나 `note` 문자열 값 안에 ` ``` `가 들어갈 수 있습니다. 백틱은 JSON에서 이스케이프되지 않습니다. 그러면 바깥 ` ```json ` 펜스가 안쪽 ` ``` `에서 끝나 JSON 중간이 잘립니다.
  - 응답이 펜스 없는 순수 JSON이어도 문자열 안에 ` ``` `가 두 개 있으면, L283의 두 번째 정규식이 문자열 내부 조각을 후보로 잡습니다.
  - `max_tokens` 초과(L178)와 파싱 실패(L182)는 둘 다 같은 입력이면 같은 결과가 나오는 **결정적 실패**입니다. 하지만 `_raw`에 원문을 저장해 놓고도(L176) 다음 실행에서 재사용하지 않고 API를 다시 호출합니다.
  - L179의 오류 메시지는 `16384`라고 하지만 실제 요청값은 `24000`입니다(L168). 운영자의 판단을 흐립니다.

- **Failure mode:**
  - 정상적으로 생성된 고비용 응답(최대 24k 출력 토큰)이 파서 결함 때문에 버려집니다.
  - 재실행할 때마다 같은 입력으로 다시 생성하므로 실패할 때마다 비용이 반복됩니다.
  - 잘린 JSON 후보가 우연히 유효한 객체로 파싱되면 일부 메커니즘만 담긴 결과가 저장될 수도 있습니다. 다만 이 경우는 Finding 3의 검증으로 대부분 잡힙니다.

- **Open-source precedent:**
  - [Developer Evidence] Cline은 필터 차단을 빈 응답과 분리합니다. 근거는 "an empty response is worth retrying, a filtered one reproduces every time"입니다. 재현되는 실패는 재시도가 아니라 입력 변경이나 사용자 안내로 보내야 한다는 원칙이고, `max_tokens`와 파서 실패도 같은 범주입니다. 근거: [agent-runtime.ts L61-L133](https://github.com/cline/cline/blob/9989d14323e87ca176c90916100e9437751b9129/sdk/packages/agents/src/agent-runtime.ts#L61-L133)
  - **적용하지 않는 패턴:** 에러 복구 플레이북의 `STRUCTURAL` 분류("입력 변형 후 재시도")를 자동으로 적용하지는 않습니다. 발췌를 자동으로 줄이면 분석 품질이 조용히 바뀌므로, 이 하네스에서는 운영자 결정(`--max-tokens` 상향 또는 발췌 축소)으로 넘기는 편이 맞습니다.

- **Recommended change:**

```js
// harness/lib/llm.mjs
export function extractJsonObject(rawText) {
  const t = rawText.trim();
  try { return JSON.parse(t); } catch {}                     // 1) 순수 JSON이면 그대로
  // 2) 문자열 리터럴을 인지하는 균형 중괄호 스캐너: 첫 '{'부터 짝이 맞는 '}'까지
  const start = t.indexOf('{');
  if (start === -1) throw new Error('응답에서 JSON 객체를 찾을 수 없습니다.');
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < t.length; i++) {
    const ch = t[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) return JSON.parse(t.slice(start, i + 1));
  }
  throw new Error('JSON 객체가 닫히지 않았습니다(응답 절단 가능성).');
}
```

- 앞쪽 설명문에 `{`가 들어가는 경우를 대비해, 첫 `{` 실패 시 다음 `{`로 재시도하는 루프를 추가해도 됩니다.
- `processRepo`에 `--reparse` 경로를 추가합니다. `_raw/<id>.txt`가 있고 `stopReason`이 정상이었다면 API를 호출하지 않고 다시 파싱합니다. raw와 함께 `stopReason`과 `model`을 `<id>.meta.json`으로 저장해 두면 됩니다.
- `max_tokens`에 걸린 경우는 `data/pass1/_failed.json`에 `{repoId, reason:'max_tokens', inputHash}`를 기록합니다. 같은 `inputHash`로는 `--force` 없이 재호출하지 않습니다.
- L179 메시지는 `` `max_tokens(${maxTokens})` ``로 실제 값을 쓰도록 고칩니다.

- **Verification test:**
  - 픽스처: `` ```json\n{"mechanisms":[{"summary":"예: ```js\nfoo()\n``` 참조"}]}\n``` ``. `mechanisms[0].summary`가 온전히 파싱되는지 확인합니다.
  - 픽스처: 순수 JSON인데 문자열 안에 ` ``` `가 두 번 등장. 정상 파싱되는지 확인합니다.
  - `_raw`와 meta가 있는 상태에서 `--reparse`를 실행하면 mock fetch 호출 수가 0인지 확인합니다.

---

### Finding 5. 재시도 정책: `retry-after` 상한 없음, 501 재시도, 지터 없음, 전체 시간 예산 없음 [Medium]

- **Location:** `harness/lib/llm.mjs:L185-L222`

- **Current behavior:**
  - `retryable = 429 || 529 || >= 500`입니다(L214). 따라서 501(Not Implemented)도 재시도합니다.
  - `retry-after` 초 값을 상한 없이 그대로 씁니다(L218-L219). 서버가 `retry-after: 3600`을 보내면 한 시간 동안 대기하고, 이 대기가 동시성 슬롯을 점유합니다.
  - `retry-after-ms`는 읽지 않습니다. HTTP-date 형식은 `Number()`가 NaN을 돌려주므로 백오프로 폴백합니다(우연히 안전한 동작).
  - 지터가 없습니다. concurrency=2에서 같은 429를 받은 두 작업이 같은 시각에 다시 몰립니다.
  - 마지막 시도 후 L222를 빠져나오면 함수가 암묵적으로 `undefined`를 반환합니다. 현재 구조에서는 `attempt === maxRetries`일 때 throw하므로 도달하지 않지만, 루프를 수정하면 `res.text` 접근에서 `TypeError`가 나는 잠복 결함입니다.

- **Failure mode:**
  - 긴 `retry-after` 하나가 전체 배치를 멈춥니다.
  - 501처럼 결정적인 오류에 최대 2+4+8+16초를 낭비합니다.
  - 재시도가 동기화되면 레이트 리밋이 연쇄로 이어집니다.

- **Open-source precedent:**
  - [Developer Evidence] Vercel AI SDK는 `retry-after-ms` → `retry-after`(초 또는 HTTP 날짜) → 지수 백오프 순서로 대기 시간을 정합니다. 헤더 값은 `0 ≤ v && (v < 60_000 || v < backoff)`일 때만 채택합니다. 근거: [retry-with-exponential-backoff.ts L10-L66](https://github.com/vercel/ai/blob/a6c12c72f1161199639cee30df28d2ded9941fe2/packages/ai/src/util/retry-with-exponential-backoff.ts#L10-L66)
  - [Developer Evidence] OpenCode는 5xx 중 501을 "will never support"로 보고 재시도에서 제외합니다(Finding 1의 client.ts 링크).
  - [Developer Evidence] browser-use PR #6710은 요청 대기가 60초를 넘으면 기다리지 않고 중단합니다(Finding 1의 loop.py 링크).

- **Recommended change:**

```js
// harness/lib/llm.mjs
const MAX_HINT_MS = 60_000;
const RUN_WALL_MS = 20 * 60_000;                              // 호출 1건의 재시도 대기 합계 상한

function isRetryableStatus(s) { return s === 408 || s === 429 || s === 529 || (s >= 500 && s !== 501 && s !== 505); }

// retry-after-ms → retry-after(초 | HTTP-date) 순서로 서버 힌트를 해석합니다. 없거나 해석할 수 없으면 null.
function parseRetryHintMs(headers) {
  const rawMs = headers.get('retry-after-ms');
  if (rawMs !== null) {
    const ms = Number(rawMs);
    if (Number.isFinite(ms) && ms >= 0) return ms;
  }
  const raw = headers.get('retry-after');
  if (raw === null) return null;
  const sec = Number(raw);
  if (Number.isFinite(sec)) return sec >= 0 ? sec * 1000 : null;
  const at = Date.parse(raw);                                  // HTTP-date
  return Number.isNaN(at) ? null : Math.max(0, at - Date.now());
}

function computeDelayMs(attempt, headers, rand = Math.random) {
  const backoff = Math.min(60_000, 2000 * 2 ** (attempt - 1));
  const hint = parseRetryHintMs(headers);
  // Vercel AI SDK와 같은 채택 조건: 힌트가 상한 미만이거나 백오프보다 짧을 때만 따릅니다.
  if (hint !== null && (hint < MAX_HINT_MS || hint < backoff)) {
    return hint + Math.floor(rand() * 250);                    // 동시 작업이 같은 시각에 몰리지 않도록 소량 지터
  }
  return Math.floor(backoff / 2 + rand() * (backoff / 2));    // equal jitter
}

// callAnthropicApi 내부 루프 (L185-L222 대체)
const maxRetries = 5;
let waitedMs = 0;
let lastError = null;
for (let attempt = 1; attempt <= maxRetries; attempt++) {
  const res = await fetch(/* 기존과 동일 */);
  if (res.ok) { /* L198-L210 기존과 동일 */ }

  const errText = await res.text();
  lastError = new Error(`Anthropic API 오류 (${res.status}): ${errText.slice(0, 600)}`);
  if (!isRetryableStatus(res.status) || attempt === maxRetries) throw lastError;

  const delayMs = computeDelayMs(attempt, res.headers);
  if (waitedMs + delayMs > RUN_WALL_MS) {
    throw new Error(`${lastError.message} (재시도 대기 예산 ${RUN_WALL_MS / 1000}초 초과로 중단)`);
  }
  waitedMs += delayMs;
  console.warn(`[retry ${attempt}/${maxRetries}] ${taskLabel} (${res.status}) — ${(delayMs / 1000).toFixed(1)}초 후 재시도`);
  await sleep(delayMs);
}
throw lastError ?? new Error('재시도 루프가 응답 없이 종료되었습니다.');  // 암묵적 undefined 반환 차단
```

- `isRetryableStatus`에 408(Request Timeout)을 추가했습니다. 501과 505는 같은 요청을 다시 보내도 결과가 바뀌지 않으므로 제외했습니다.
- `MAX_HINT_MS`를 넘는 `retry-after`는 무시하지 않고 백오프로 대체합니다. 대신 `console.warn`에 원래 힌트 값을 함께 남겨 운영자가 장기 레이트 리밋을 알아챌 수 있게 합니다.
- `sleep`과 `rand`를 주입할 수 있도록 `callAnthropicApi`에 `deps = { fetch, sleep, rand }` 인자를 열어 두면 아래 테스트를 실제 대기 없이 돌릴 수 있습니다.
- 이 변경은 동시성 슬롯을 점유하는 대기 시간만 줄입니다. 레이트 리밋을 전역으로 공유하는 토큰 버킷은 범위 밖으로 두었습니다. concurrency=2에서는 지터만으로도 충분하다고 판단했습니다 [Architecture Inference].

- **Verification test:**
  - mock fetch: 1회차 `503` + `retry-after: 3600`, 2회차 200. 주입한 `sleep`이 받은 값이 60,000ms 이하(백오프 구간)인지 확인합니다.
  - mock fetch: `501`. fetch 호출 수가 정확히 1이고 즉시 throw하는지 확인합니다.
  - mock fetch: `429` + `retry-after-ms: 1500`. `sleep` 인자가 1500 이상 1750 미만인지 확인합니다.
  - mock fetch: `429` + `retry-after: <5초 뒤의 HTTP-date>`. `sleep` 인자가 0보다 크고 5,250ms 이하인지 확인합니다(NaN 폴백이 아니라 날짜 해석 경로를 타는지 검증).
  - `rand`를 `() => 0`과 `() => 0.999`로 바꿔 같은 attempt의 지연이 서로 다른지 확인합니다. 지터가 실제로 적용되는지 보는 테스트입니다.
  - `RUN_WALL_MS`를 3,000으로 낮추고 계속 `529`를 반환하게 합니다. "대기 예산 초과" 메시지로 throw하고, 누적 `sleep` 합계가 3,000 이하인지 확인합니다.
  - 모든 시도가 `503`일 때 반환값이 `undefined`가 아니라 예외인지 확인합니다(L222 이후 암묵 반환 회귀 방지).

---

### Finding 6. claude-cli 경로: UTF-8 청크 깨짐, 타임아웃 없음, stdin EPIPE 미처리, stopReason 위조 [Medium]

- **Location:** `harness/lib/llm.mjs:L225-L265` (호출부 `L276-L278`)

- **Current behavior:**
  - **UTF-8 청크 깨짐 (L240-L245):** `data` 이벤트마다 `chunk.toString('utf8')`로 개별 디코딩합니다. 한글은 UTF-8에서 3바이트이므로, 파이프 버퍼 경계가 글자 중간에 걸리면 앞뒤 조각이 각각 `U+FFFD`로 바뀝니다. stderr도 같은 방식이라 에러 메시지가 깨질 수 있습니다.
  - **타임아웃 없음 (L226-L264):** Promise가 `close`나 `error` 이벤트로만 settle됩니다. CLI가 인증 프롬프트를 띄우거나 네트워크 대기로 멈추면 Promise가 영원히 pending 상태로 남습니다. 이 호출이 동시성 슬롯을 점유하므로 배치 전체가 멈출 수 있습니다.
  - **stdin EPIPE 미처리 (L262-L263):** `child.stdin`에 `error` 리스너가 없습니다. 프롬프트가 파이프 버퍼보다 큰데 CLI가 stdin을 다 읽기 전에 종료하면(잘못된 플래그, 인증 실패, 미설치 시 `shell: true`의 셸만 실행된 경우 등) `EPIPE`가 unhandled `'error'` 이벤트가 되어 프로세스가 크래시합니다. 그러면 원래 원인인 종료 코드와 stderr는 보고되지 않습니다.
  - **stopReason 위조 (L259):** CLI 출력이 잘렸는지 알 방법이 없는데도 항상 `stopReason: 'end_turn'`을 반환합니다. Finding 4의 `--reparse`나 `max_tokens` 실패 기록처럼 `stopReason`을 신뢰하는 하류 로직이 잘린 응답을 정상으로 취급하게 됩니다.
  - 부수 문제:
    - `close`의 `code`가 시그널 종료 시 `null`인데, 메시지에 시그널 이름이 없습니다(L248-L249).
    - stdout과 stderr를 무제한으로 누적합니다(L238-L245).
    - Windows에서 `shell: true`(L234)인 상태로 `model` 문자열이 셸 인자로 들어갑니다(L229-L230). `--model "x & ..."` 같은 값이 셸 메타문자로 해석될 수 있습니다.
    - 토큰 추정 `length / 4`(L255-L256)는 한글 비중이 높은 프롬프트에서 크게 어긋납니다. 비용이 0이라 예산 가드에는 영향이 없고, 기록 정확도만 문제입니다.

- **Failure mode:**
  - 한국어 분석 결과의 일부 문자가 `U+FFFD`로 바뀐 채 저장됩니다. JSON 구조 문자는 ASCII라 파싱은 대개 성공하므로 오염이 조용히 남습니다. 이 경로가 특히 위험한 이유입니다.
  - 멈춘 CLI 하나가 concurrency 슬롯을 영구히 점유해, 사람이 프로세스를 죽일 때까지 진행이 없습니다.
  - 빠른 실패 상황에서 진짜 원인 대신 `Error: write EPIPE` 스택으로 하네스 전체가 종료되고, 이미 진행 중이던 다른 작업도 함께 사라집니다.
  - 잘린 출력이 `end_turn`으로 기록되면 Finding 4의 재파싱 경로가 "정상 응답"으로 판단해 재호출하지 않습니다.

- **Open-source precedent:**
  - [Architecture Inference] Node.js의 `readable.setEncoding('utf8')`은 내부적으로 `StringDecoder`를 사용해 멀티바이트 경계를 보존합니다. `Buffer`를 모아 마지막에 한 번 `Buffer.concat(...).toString('utf8')`하는 방식도 같은 효과를 냅니다. 둘 다 Node 표준 동작이므로 외부 라이브러리가 필요 없습니다.
  - [Architecture Inference] 자식 프로세스의 stdin `error`(EPIPE)는 Node가 별도 스트림 이벤트로 내보내므로, 리스너가 없으면 `EventEmitter` 규칙에 따라 throw됩니다. 원인 보고는 `close`의 종료 코드와 stderr에 맡기고, EPIPE 자체는 흡수하는 것이 일반적인 처리입니다.
  - [Architecture Inference] 호출 단위 시간 상한은 Finding 5의 `RUN_WALL_MS`와 같은 원칙입니다. 재시도 대기뿐 아니라 단일 호출에도 벽시계 상한이 있어야 동시성 슬롯 누수를 막을 수 있습니다. 앞서 인용한 browser-use PR #6710의 "60초 초과 대기 시 중단" 판단도 같은 방향입니다(Finding 1의 loop.py 링크).
  - 본 리뷰에서는 claude CLI의 출력 포맷 사양을 1차 자료로 확인하지 않았습니다. 따라서 `--output-format json`으로 전환하는 방안은 아래에서 선택 사항으로만 제시합니다.

- **Recommended change:**

```js
// harness/lib/llm.mjs
const CLI_TIMEOUT_MS = Number(process.env.CLAUDE_CLI_TIMEOUT_MS || 10 * 60_000);
const CLI_MAX_STDOUT_BYTES = 8 * 1024 * 1024;
const CLI_MAX_STDERR_BYTES = 64 * 1024;
const SAFE_MODEL_RE = /^[A-Za-z0-9._:\-\[\]]+$/;

function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    // shell: true에서는 child가 cmd.exe이므로 자식 트리까지 종료해야 합니다.
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    child.kill('SIGTERM');
    setTimeout(() => { if (child.exitCode === null) child.kill('SIGKILL'); }, 5_000).unref();
  }
}

async function callClaudeCli({ systemPrompt, userPrompt, model, taskLabel }) {
  if (model && !SAFE_MODEL_RE.test(model)) {
    throw new Error(`허용되지 않는 모델 이름입니다: ${JSON.stringify(model)}`);
  }
  return new Promise((resolve, reject) => {
    const combinedPrompt = `<SYSTEM_INSTRUCTIONS>\n${systemPrompt}\n</SYSTEM_INSTRUCTIONS>\n\n${userPrompt}`;
    const cliArgs = ['-p', '--output-format', 'text'];
    if (model) cliArgs.push('--model', model);

    const child = spawn('claude', cliArgs, {
      shell: process.platform === 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const timer = setTimeout(() => {
      killTree(child);
      finish(reject, new Error(`claude CLI 타임아웃 (${CLI_TIMEOUT_MS / 1000}초): ${taskLabel}`));
    }, CLI_TIMEOUT_MS);

    // 1) 바이트로 모은 뒤 한 번에 디코딩해 멀티바이트 경계를 보존합니다.
    const outChunks = []; let outBytes = 0;
    const errChunks = []; let errBytes = 0;
    child.stdout.on('data', (c) => {
      outBytes += c.length;
      if (outBytes > CLI_MAX_STDOUT_BYTES) {
        killTree(child);
        return finish(reject, new Error(`claude CLI stdout이 ${CLI_MAX_STDOUT_BYTES}바이트를 초과했습니다.`));
      }
      outChunks.push(c);
    });
    child.stderr.on('data', (c) => {
      if (errBytes < CLI_MAX_STDERR_BYTES) errChunks.push(c);
      errBytes += c.length;
    });

    child.on('error', (err) => finish(reject, new Error(`claude CLI 실행 실패: ${err.message}`)));

    // 2) EPIPE는 흡수합니다. 실제 원인은 close 핸들러가 종료 코드와 stderr로 보고합니다.
    child.stdin.on('error', (err) => {
      if (err.code === 'EPIPE' || err.code === 'ERR_STREAM_DESTROYED') return;
      killTree(child);
      finish(reject, new Error(`claude CLI stdin 오류: ${err.message}`));
    });

    child.on('close', (code, signal) => {
      const stdout = Buffer.concat(outChunks).toString('utf8');
      const stderr = Buffer.concat(errChunks).toString('utf8');
      if (code !== 0) {
        return finish(reject, new Error(
          `claude CLI 비정상 종료 (code=${code}, signal=${signal ?? 'none'}): ${stderr.slice(0, 500)}`));
      }
      recordCost({
        backend: 'claude-cli',
        taskLabel,
        model: model || 'default',
        inputTokens: Math.round(Buffer.byteLength(combinedPrompt, 'utf8') / 4),  // 추정치임을 명시
        outputTokens: Math.round(Buffer.byteLength(stdout, 'utf8') / 4),
        costUsd: 0,
        estimated: true,
      });
      // 3) 종료 사유를 알 수 없으므로 위조하지 않습니다.
      finish(resolve, { text: stdout.trim(), usage: {}, costUsd: 0, stopReason: 'unknown' });
    });

    child.stdin.end(combinedPrompt, 'utf8');
  });
}
```

- **하류 계약 변경:** `stopReason`의 가능한 값에 `'unknown'`을 공식적으로 추가합니다. Finding 4의 처리 규칙은 다음과 같이 맞춥니다.
  - `--reparse`는 `stopReason === 'end_turn'`일 때만 무조건 재파싱합니다.
  - `'unknown'`이면 균형 중괄호 스캐너가 객체를 닫는 데 성공했을 때만 정상으로 취급합니다.
  - "JSON 객체가 닫히지 않았습니다" 예외가 나면 `_failed.json`에 `reason: 'cli_truncated_or_malformed'`로 기록합니다.
  - `<id>.meta.json`에 `backend`도 함께 저장해, 어떤 경로의 `stopReason`인지 구분할 수 있게 합니다.
- **토큰 추정:** `length / 4` 대신 UTF-8 바이트 기준으로 바꿨습니다. 여전히 추정치이므로 `estimated: true` 필드를 남겨 비용 리포트에서 API 경로의 실측값과 섞이지 않게 합니다. 한글 비중이 높을 때 문자 수 기반보다 덜 과소평가된다는 정도의 개선입니다 [Architecture Inference].
- **선택 사항:** 사용 중인 claude CLI 버전이 구조화된 JSON 결과 출력(`--output-format json`)에서 오류 여부와 사용량을 제공한다면, 그 필드로 `stopReason`, `usage`, `costUsd`를 채우는 편이 낫습니다. 다만 필드 이름은 이 리뷰에서 검증하지 않았습니다. 도입 전에 실제 출력 샘플로 스키마를 고정하는 픽스처 테스트를 먼저 추가해야 합니다.
- **Windows 셸 주입:** `SAFE_MODEL_RE` 검증으로 차단합니다. 근본적으로는 `shell: true`를 제거하는 것이 맞습니다. `claude.cmd`를 직접 지정하고 `shell: false`로 실행할 수 있는지 운영 환경에서 확인한 뒤 전환하기를 권장합니다.

- **Verification test:**
  - 모든 테스트는 `PATH` 앞쪽에 가짜 `claude` 스크립트(Node 스크립트 + Windows용 `.cmd` 래퍼)를 두고 실행합니다.
  - **UTF-8 경계:** 가짜 CLI가 `"분석 결과"`의 UTF-8 바이트를 1바이트씩 나눠 쓰고 각 쓰기 사이에 `setImmediate`로 양보합니다. 결과 `text`에 `\uFFFD`가 없고 원문과 정확히 같은지 확인합니다.
  - **타임아웃:** 가짜 CLI가 stdin을 읽은 뒤 무한 대기합니다. `CLAUDE_CLI_TIMEOUT_MS=500`에서 1초 안에 "타임아웃"으로 reject되는지 확인합니다. 이후 가짜 CLI의 PID가 더 이상 존재하지 않는지(`process.kill(pid, 0)`이 `ESRCH`)도 확인합니다.
  - **EPIPE:** 가짜 CLI가 stdin을 읽지 않고 stderr에 `"auth required"`를 쓴 뒤 `exit 3`합니다. 프롬프트는 4MB로 만듭니다. 다음을 확인합니다.
    - `process.on('uncaughtException')`이 호출되지 않습니다.
    - reject 메시지에 `code=3`과 `auth required`가 포함됩니다.
  - **stopReason:** 정상 종료 시 반환값의 `stopReason`이 `'unknown'`인지 확인합니다. 가짜 CLI가 `{"mechanisms":[` 까지만 출력하고 `exit 0`하면, Finding 4 경로에서 `_failed.json`에 `cli_truncated_or_malformed`가 기록되고 재파싱 대상에서 제외되는지 확인합니다.
  - **시그널 종료:** 가짜 CLI가 스스로 `SIGKILL`을 받도록 합니다(POSIX 한정). 메시지에 `signal=SIGKILL`이 포함되는지 확인합니다.
  - **출력 상한:** 가짜 CLI가 10MB를 출력합니다. 상한 초과 메시지로 reject되고 하네스 메모리가 폭증하지 않는지(`process.memoryUsage().rss` 증가량이 상한 근처인지) 확인합니다.
  - **모델 이름:** `model: 'sonnet & echo pwned'`이면 spawn 전에 동기적으로 reject되고 가짜 CLI가 실행되지 않는지(호출 기록 파일이 비어 있는지) 확인합니다.

---

## 마무리

Finding 5와 6은 모두 "호출 하나가 배치 전체의 진행을 멈추게 하거나, 실패를 성공처럼 기록하는" 문제입니다. 그래서 동시성 슬롯 보호와 결과 신뢰성이라는 같은 축에서 함께 다루는 것이 효율적입니다. 권장 적용 순서는 다음과 같습니다.

1. **Finding 6의 EPIPE 처리와 UTF-8 디코딩.** 변경 범위가 작고, 각각 하네스 크래시와 조용한 데이터 오염을 막습니다.
2. **Finding 6의 타임아웃과 Finding 5의 `RUN_WALL_MS`, `retry-after` 상한.** 두 백엔드 모두에 호출 단위 벽시계 상한을 갖춰 슬롯 누수를 없앱니다.
3. **Finding 6의 `stopReason: 'unknown'` 도입과 Finding 4의 `--reparse` 규칙 정비.** 두 변경은 서로의 계약에 의존하므로 같은 PR에서 반영해야 합니다.
4. **Finding 5의 상태 코드 분류(408 추가, 501/505 제외)와 지터.** 동작 변화가 작으므로 위 변경 이후 회귀 테스트와 함께 반영합니다.

각 Finding의 Verification test는 실제 네트워크와 실제 CLI 없이 mock fetch, 주입한 `sleep`/`rand`, 가짜 `claude` 스크립트만으로 재현되도록 설계했습니다. 따라서 CI에 그대로 편입할 수 있습니다. 앞선 Finding 1-3을 포함한 전체 변경을 반영한 뒤에는 소규모 실제 배치(저장소 2-3개, concurrency=2)로 비용 기록과 `_failed.json` 산출물을 한 번 수동 점검하는 것으로 리뷰 후속 조치를 마무리하기를 권장합니다.
