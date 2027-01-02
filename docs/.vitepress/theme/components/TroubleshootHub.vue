<script setup>
import { ref, computed } from 'vue';
import { withBase } from 'vitepress';

const issues = [
  {
    id: 'duplicate-tool',
    category: 'Tool Calling · Idempotency',
    title: '도구가 두 번 실행돼요 (중복 결제·이메일)',
    symptoms: [
      'API 재시도 후 동일한 이메일·웹훅·결제가 두 번 실행됨',
      '프로세스 재시작 후 이미 끝난 도구가 다시 호출됨',
      '병렬 워커가 같은 주문을 동시에 처리함',
    ],
    diagnostics: [
      {
        label: '재시도마다 tool_call_id가 바뀜',
        advice: 'tool_call_id만으로는 부족합니다. executionKey(호출 ID)와 semanticKey(도구명 + 정규화 인자 해시)를 이중 키로 저장하고 SQLite partial UNIQUE 제약으로 막으세요.',
      },
      {
        label: '외부 서비스가 멱등 키를 미지원 (이메일 등)',
        advice: 'Two Generals 경계입니다. 커밋 전 크래시 시 타임아웃만으로 자동 재실행하지 말고 UNKNOWN_OUTCOME_HALT로 중단한 뒤 외부 조회·수동 확인으로 전환하세요.',
      },
      {
        label: '여러 프로세스/워커가 동시에 실행됨',
        advice: '메모리 Map이나 JSONL 파일 락은 다중 프로세스에서 깨집니다. 단일 호스트면 SQLite WAL + BEGIN IMMEDIATE, 멀티노드면 Postgres/Redis 분산 원장을 사용하세요.',
      },
    ],
    badCode: `// ❌ Bad: 실행 전 기록 없이 바로 외부 도구 호출
async function runTool(call) {
  return await paymentApi.charge(call.args);
}`,
    goodCode: `// ✅ Good: BEGIN IMMEDIATE로 PENDING 선점 후 멱등 실행
const claim = ledger.claim(call.id, semanticKey(call.name, call.args));
if (claim.status === 'DONE') return claim.result;       // Replay
if (claim.status === 'CONFLICT') throw new Error('IDEMPOTENCY_CONFLICT');
const res = await paymentApi.charge(call.args, { idempotencyKey: claim.key });
ledger.complete(claim.key, res);
return res;`,
    tests: {
      python: `# 👇 아래 execute_once를 내 프로젝트의 실제 도구 실행기/원장으로 교체하세요
def execute_once(semantic_key: str, fn, ledger: dict):
    if semantic_key in ledger:
        return ledger[semantic_key]
    result = fn()
    ledger[semantic_key] = result
    return result

def test_retry_does_not_duplicate_side_effect():
    ledger, calls = {}, []

    def charge():
        calls.append("charged")
        return {"ok": True, "receipt": "rcpt_1"}

    r1 = execute_once("charge:order-123:5000", charge, ledger)
    r2 = execute_once("charge:order-123:5000", charge, ledger)

    assert len(calls) == 1
    assert r1 == r2`,
      ts: `import test from 'node:test';
import assert from 'node:assert/strict';

// 👇 아래 executeOnce를 내 프로젝트의 실제 도구 실행기/원장으로 교체하세요
async function executeOnce(semanticKey, fn, ledger) {
  if (ledger.has(semanticKey)) return ledger.get(semanticKey);
  const res = await fn();
  ledger.set(semanticKey, res);
  return res;
}

test('retry does not duplicate side-effecting tool call', async () => {
  const ledger = new Map();
  let executions = 0;

  const charge = async () => ({ ok: true, count: ++executions });
  const r1 = await executeOnce('charge:order-123:5000', charge, ledger);
  const r2 = await executeOnce('charge:order-123:5000', charge, ledger);

  assert.equal(executions, 1);
  assert.deepEqual(r1, r2);
});`,
    },
    links: [
      { text: 'Chaos Lab에서 직접 재현 (S3a/S3b/S3c)', href: '/chaos-lab?scenario=S3a' },
      { text: 'Playbook 15: 신뢰성 & 멱등성', href: '/playbooks/15-reliability' },
      { text: 'Case Study #1 (JSONL vs SQLite)', href: '/case-studies/01-stream-tool-reliability' },
    ],
  },
  {
    id: 'truncated-stream',
    category: 'Streaming · Parsing',
    title: '스트림이 중간에 끊겼는데 성공으로 처리돼요',
    symptoms: [
      '네트워크가 끊긴 잘린 문장이 최종 답변으로 DB에 저장됨',
      '불완전한 tool-call JSON이 파싱 보정되어 엉뚱한 인자로 실행됨',
      '재연결 후 같은 청크가 중복되어 문장이 깨짐',
    ],
    diagnostics: [
      {
        label: '응답 텍스트가 중간에 잘려 저장됨',
        advice: '"스트림이 끝났다(EOF)"를 성공으로 취급하면 안 됩니다. 명시적 message_stop + 유효한 stop_reason(end_turn / tool_use) 둘 다 확인될 때만 최종 커밋하세요.',
      },
      {
        label: '부분 JSON으로 도구가 실행됨',
        advice: '도구 인자 델타는 스트림 완료 시점까지 버퍼링만 하고, stop_reason === "tool_use" 확인 후 strict JSON.parse와 스키마 검증을 통과한 경우에만 실행하세요.',
      },
      {
        label: '재연결 후 중복 청크가 섞임',
        advice: 'SSE event id를 seenIds Set으로 추적해 이미 처리한 id는 즉시 drop하세요.',
      },
    ],
    badCode: `// ❌ Bad: 스트림 종료 = 성공으로 간주
let text = '';
for await (const chunk of sseStream) {
  text += chunk.delta;
}
await db.saveFinalAnswer(text); // EOF로 끊겨도 저장됨!`,
    goodCode: `// ✅ Good: message_delta.delta.stop_reason + message_stop + id 중복 제거
let text = '', stopReason = null, sawStop = false;
const seen = new Set();
for await (const ev of sseStream) {
  if (ev.id && seen.has(ev.id)) continue;
  if (ev.id) seen.add(ev.id);
  if (ev.type === 'content_block_delta') text += ev.delta?.text ?? '';
  if (ev.type === 'message_delta') stopReason = ev.delta?.stop_reason ?? stopReason;
  if (ev.type === 'message_stop') sawStop = true;
}
if (!sawStop || !['end_turn', 'tool_use'].includes(stopReason)) {
  throw new Error('STREAM_INCOMPLETE');
}`,
    tests: {
      python: `import pytest

# 👇 아래 consume_stream을 내 프로젝트의 실제 SSE 파서로 교체하세요
def consume_stream(events):
    text, stop_reason, saw_stop = [], None, False
    seen_ids = set()
    for ev in events:
        if ev.get("id") in seen_ids:
            continue
        if ev.get("id"):
            seen_ids.add(ev["id"])
        if ev["type"] == "content_block_delta":
            text.append(ev.get("delta", {}).get("text", ""))
        elif ev["type"] == "message_delta":
            stop_reason = ev.get("delta", {}).get("stop_reason") or stop_reason
        elif ev["type"] == "message_stop":
            saw_stop = True
    if not saw_stop or stop_reason not in ("end_turn", "tool_use"):
        raise RuntimeError("STREAM_INCOMPLETE")
    return "".join(text)

def test_truncated_stream_rejected_and_valid_stream_accepted():
    truncated = [{"id": "1", "type": "content_block_delta", "delta": {"text": "부분 응답"}}]
    with pytest.raises(RuntimeError, match="STREAM_INCOMPLETE"):
        consume_stream(truncated)

    valid = [
        {"id": "1", "type": "content_block_delta", "delta": {"text": "완료"}},
        {"id": "1", "type": "content_block_delta", "delta": {"text": "완료"}},
        {"id": "2", "type": "message_delta", "delta": {"stop_reason": "end_turn"}},
        {"id": "3", "type": "message_stop"},
    ]
    assert consume_stream(valid) == "완료"`,
      ts: `import test from 'node:test';
import assert from 'node:assert/strict';

// 👇 아래 consumeStream을 내 프로젝트의 실제 SSE 파서로 교체하세요
function consumeStream(events) {
  let text = '', stopReason = null, sawStop = false;
  const seen = new Set();
  for (const ev of events) {
    if (ev.id && seen.has(ev.id)) continue;
    if (ev.id) seen.add(ev.id);
    if (ev.type === 'content_block_delta') text += ev.delta?.text ?? '';
    if (ev.type === 'message_delta') stopReason = ev.delta?.stop_reason ?? stopReason;
    if (ev.type === 'message_stop') sawStop = true;
  }
  if (!sawStop || !['end_turn', 'tool_use'].includes(stopReason)) {
    throw new Error('STREAM_INCOMPLETE');
  }
  return text;
}

test('rejects truncated stream and accepts valid message_delta + message_stop', () => {
  assert.throws(
    () => consumeStream([{ id: '1', type: 'content_block_delta', delta: { text: 'partial' } }]),
    /STREAM_INCOMPLETE/
  );
  const valid = [
    { id: '1', type: 'content_block_delta', delta: { text: 'done' } },
    { id: '1', type: 'content_block_delta', delta: { text: 'done' } },
    { id: '2', type: 'message_delta', delta: { stop_reason: 'end_turn' } },
    { id: '3', type: 'message_stop' },
  ];
  assert.equal(consumeStream(valid), 'done');
});`,
    },
    links: [
      { text: 'Chaos Lab에서 직접 재현 (S1/S2/S6)', href: '/chaos-lab?scenario=S1' },
      { text: 'Playbook 18: 스트리밍 & 프로덕션 게이트웨이', href: '/playbooks/18-streaming-and-production-gateway' },
      { text: '자체 하네스 Dogfooding 수정 사례', href: '/review-demo' },
    ],
  },
  {
    id: 'doom-loop',
    category: 'Loop Control',
    title: '에이전트가 무한 루프(Doom Loop)에 빠져요',
    symptoms: [
      '같은 파일 읽기·같은 검색을 5~10턴 연속 반복함',
      'A 에러 수정 → B 에러 발생 → 다시 A로 되돌리는 진동 루프',
      'max_turns에 도달할 때까지 비용만 태우고 종료됨',
    ],
    diagnostics: [
      {
        label: '동일 도구 + 동일 인자를 연속 호출함',
        advice: '최근 N턴의 (toolName, normalizedArgs) 시그니처를 기록해 동일 호출이 3회 반복되면 도구 실행을 차단하고 다른 전략을 요구하거나 중단하세요.',
      },
      {
        label: '서로 다른 두 상태를 오가며 진동(A→B→A)함',
        advice: '단순 연속 중복뿐 아니라 2-cycle 패턴(최근 4~6회 창에서 A-B-A-B 반복)을 감지해 강제 탈출 또는 사람 승인(HITL)으로 전환하세요.',
      },
    ],
    badCode: `// ❌ Bad: 턴 수 상한만 두고 반복 호출을 방치
while (turn < 30) {
  const call = await llm.nextAction(history);
  history.push(await runTool(call));
}`,
    goodCode: `// ✅ Good: 시그니처 창으로 연속 반복·진동 조기 차단
const sig = \`\${call.name}:\${canonicalJson(call.args)}\`;
recentSigs.push(sig);
const repeats = recentSigs.slice(-6).filter((s) => s === sig).length;
if (repeats >= 3) {
  return { status: 'STUCK_LOOP_HALT', reason: 'repeated_tool_signature' };
}`,
    tests: {
      python: `# 👇 아래 detect_doom_loop를 내 프로젝트의 실제 루프 가드로 교체하세요
def detect_doom_loop(signatures: list[str], window: int = 6, threshold: int = 3) -> bool:
    if not signatures:
        return False
    latest = signatures[-1]
    return signatures[-window:].count(latest) >= threshold

def test_detects_oscillation_and_repeat_loop():
    assert detect_doom_loop(["read:a", "edit:a", "read:a", "edit:a", "read:a"]) is True
    assert detect_doom_loop(["read:a", "read:b", "edit:c"]) is False`,
      ts: `import test from 'node:test';
import assert from 'node:assert/strict';

// 👇 아래 detectDoomLoop를 내 프로젝트의 실제 루프 가드로 교체하세요
function detectDoomLoop(sigs, window = 6, threshold = 3) {
  if (!sigs.length) return false;
  const latest = sigs[sigs.length - 1];
  return sigs.slice(-window).filter((s) => s === latest).length >= threshold;
}

test('detects repeated and oscillating tool-call loops', () => {
  assert.equal(detectDoomLoop(['read:a', 'edit:a', 'read:a', 'edit:a', 'read:a']), true);
  assert.equal(detectDoomLoop(['read:a', 'read:b', 'edit:c']), false);
});`,
    },
    links: [
      { text: 'Ch.06 Doom Loop 탐지와 안전한 탈출', href: '/chapters/06-loop-control/01-stuck-and-doom-loop-detection' },
      { text: 'Playbook 06: 루프 제어', href: '/playbooks/06-loop-control' },
    ],
  },
  {
    id: 'context-bloat',
    category: 'Context Engineering',
    title: '컨텍스트가 너무 빨리 차고 토큰이 폭증해요',
    symptoms: [
      '로그·파일 읽기 2~3번 만에 컨텍스트 윈도우가 가득 참',
      '대화를 자르다가 tool_use와 tool_result 쌍이 깨져 400 에러 발생',
      '요약(compaction) 호출 자체가 컨텍스트 초과로 실패함',
    ],
    diagnostics: [
      {
        label: '도구 출력이 너무 커서 몇 턴 만에 포화됨',
        advice: '도구 반환 단계에서 줄 수·바이트 상한(예: 100~150줄)을 강제하고, 원본은 파일에 저장해 경로와 요약만 반환하세요.',
      },
      {
        label: '히스토리 트리밍 후 API 400 (orphan tool_result) 에러',
        advice: '메시지를 단순 인덱스 슬라이싱하면 tool_use와 tool_result 쌍이 끊어집니다. 반드시 (assistant tool_use + user tool_result)를 원자적 그룹 단위로 제거하세요.',
      },
    ],
    badCode: `// ❌ Bad: 단순 슬라이싱으로 tool_use/tool_result 쌍 파괴
const trimmed = messages.slice(-10); // 첫 메시지가 고아 tool_result일 수 있음`,
    goodCode: `// ✅ Good: 앞쪽 고아 tool_result를 함께 정리해 API 계약 보존
let start = Math.max(0, messages.length - limit);
while (start < messages.length && messages[start].role === 'tool') {
  start++; // 짝 없는 tool_result 제거
}
const trimmed = messages.slice(start);`,
    tests: {
      python: `# 👇 아래 trim_preserving_tool_pairs를 내 프로젝트의 실제 히스토리 트리머로 교체하세요
def trim_preserving_tool_pairs(messages: list[dict], max_len: int) -> list[dict]:
    start = max(0, len(messages) - max_len)
    while start < len(messages) and messages[start]["role"] == "tool":
        start += 1
    return messages[start:]

def test_trim_never_leaves_orphan_tool_message():
    msgs = [
        {"role": "user", "content": "hi"},
        {"role": "assistant", "tool_calls": ["c1"]},
        {"role": "tool", "tool_call_id": "c1", "content": "ok"},
        {"role": "assistant", "content": "done"},
    ]
    trimmed = trim_preserving_tool_pairs(msgs, max_len=2)
    assert trimmed[0]["role"] != "tool"`,
      ts: `import test from 'node:test';
import assert from 'node:assert/strict';

// 👇 아래 trimPreservingToolPairs를 내 프로젝트의 실제 히스토리 트리머로 교체하세요
function trimPreservingToolPairs(messages, maxLen) {
  let start = Math.max(0, messages.length - maxLen);
  while (start < messages.length && messages[start].role === 'tool') start++;
  return messages.slice(start);
}

test('trim never leaves an orphan tool message at the head', () => {
  const msgs = [
    { role: 'user', content: 'hi' },
    { role: 'assistant', toolCalls: ['c1'] },
    { role: 'tool', toolCallId: 'c1', content: 'ok' },
    { role: 'assistant', content: 'done' },
  ];
  const trimmed = trimPreservingToolPairs(msgs, 2);
  assert.notEqual(trimmed[0].role, 'tool');
});`,
    },
    links: [
      { text: 'Ch.01 도구 출력 폭증 & 장기 대화 압축', href: '/chapters/01-context-engineering/01-tool-output-bloat' },
      { text: 'Playbook 01: 컨텍스트 엔지니어링', href: '/playbooks/01-context-engineering' },
    ],
  },
  {
    id: 'cost-runaway',
    category: 'Cost · Budget Guard',
    title: 'API 비용이 예상보다 훨씬 많이 나와요',
    symptoms: [
      '재시도·병렬 호출이 겹치며 예산 상한을 훌쩍 넘겨 과금됨',
      '스트림 중 오류로 중단된 호출의 토큰 비용이 누락됨',
      '동적 프롬프트 변경으로 Prompt Cache 적중률이 급락함',
    ],
    diagnostics: [
      {
        label: '병렬 호출이나 재시도 중 예산 상한을 초과함',
        advice: '호출 후에 합산하지 말고, 호출 직전에 최악 비용(max_tokens 기준)을 SQLite 트랜잭션으로 선예약(reserve)하고 응답 후 실비 정산(settle)하세요.',
      },
      {
        label: '토큰은 줄였는데 비용이 안 줄어듦',
        advice: '시스템 프롬프트 앞부분이 매 요청 바뀌면 Prompt Cache가 깨집니다. 정적 지침은 고정 프리픽스(Fixed Prefix)로 두고 동적 입력은 뒤쪽에 배치하세요.',
      },
    ],
    badCode: `// ❌ Bad: 사후 합산만 체크 → 병렬 요청이 상한 동시 돌파
if (spentUsd < capUsd) {
  const res = await callLlm(req);
  spentUsd += calcCost(res.usage);
}`,
    goodCode: `// ✅ Good: 호출 전 최악 비용 원자적 선예약 → 완료 후 차액 환불
const ticket = budget.reserve(worstCaseUsd, capUsd); // 상한 초과 시 즉시 거부
try {
  const res = await callLlm(req);
  budget.settle(ticket.id, calcCost(res.usage));     // 실비 정산
} catch (err) {
  budget.holdUncertain(ticket.id); // 과금 불확실 시 예약 유지(보수적)
  throw err;
}`,
    tests: {
      python: `import pytest

# 👇 아래 BudgetGuard를 내 프로젝트의 실제 예산 가드/원장 클래스로 교체하세요
class BudgetGuard:
    def __init__(self, cap: float):
        self.cap = cap
        self.reserved = 0.0

    def reserve(self, worst_case: float) -> float:
        if self.reserved + worst_case > self.cap:
            raise RuntimeError("BUDGET_CAP_EXCEEDED")
        self.reserved += worst_case
        return worst_case

    def settle(self, reserved_amt: float, actual: float):
        self.reserved += actual - reserved_amt

def test_budget_guard_blocks_before_exceeding_cap():
    g = BudgetGuard(cap=1.0)
    r = g.reserve(0.6)
    with pytest.raises(RuntimeError, match="BUDGET_CAP_EXCEEDED"):
        g.reserve(0.5)
    g.settle(r, 0.2)
    assert g.reserve(0.5) == 0.5`,
      ts: `import test from 'node:test';
import assert from 'node:assert/strict';

// 👇 아래 BudgetGuard를 내 프로젝트의 실제 예산 가드/원장 클래스로 교체하세요
class BudgetGuard {
  constructor(cap) { this.cap = cap; this.reserved = 0; }
  reserve(worstCase) {
    if (this.reserved + worstCase > this.cap) throw new Error('BUDGET_CAP_EXCEEDED');
    this.reserved += worstCase;
    return worstCase;
  }
  settle(reservedAmt, actual) { this.reserved += actual - reservedAmt; }
}

test('reserves worst-case before call and refunds unused diff on settle', () => {
  const g = new BudgetGuard(1.0);
  const r = g.reserve(0.6);
  assert.throws(() => g.reserve(0.5), /BUDGET_CAP_EXCEEDED/);
  g.settle(r, 0.2);
  assert.equal(g.reserve(0.5), 0.5);
});`,
    },
    links: [
      { text: 'Playbook 13: 비용 최적화 & Prompt Cache', href: '/playbooks/13-cost-optimization' },
      { text: 'Case Study #2 (캐시 역설 실측)', href: '/case-studies/02-review-evaluation' },
    ],
  },
  {
    id: 'state-checkpoint',
    category: 'State · Multi-Worker',
    title: '병렬 워커나 체크포인트 재개 시 상태가 꼬여요',
    symptoms: [
      '병렬 워커 중 하나가 예외를 던지면 실패 직전 사용량/결과가 유실됨',
      '체크포인트 재개 시 완료된 스텝이 처음부터 다시 실행됨',
      '초기 상태 객체를 직접 변이(mutate)해 다음 실행이 오염됨',
    ],
    diagnostics: [
      {
        label: '실패한 병렬 워커의 사용량/상태가 누락됨',
        advice: 'Promise.all 대신 Promise.allSettled(또는 개별 try/finally)로 모든 워커의 usage와 오류를 수집해 집계하세요.',
      },
      {
        label: '완료 후 재개 요청 시 작업이 처음부터 다시 실행됨',
        advice: '완료 시 체크포인트를 무조건 clear()하지 말고 terminal(COMPLETED) 상태로 보존해 재개 요청에 저장된 최종 상태를 반환하세요.',
      },
    ],
    badCode: `// ❌ Bad: 완료 즉시 체크포인트 삭제 + 원본 상태 직접 변이
const state = initialState; // 원본 오염!
state.step = 'done';
checkpointStore.clear(runId); // 재개 요청 시 처음부터 재실행됨`,
    goodCode: `// ✅ Good: 불변 복사본 사용 + 완료 상태 보존
const existing = checkpointStore.get(runId);
if (existing?.status === 'COMPLETED') return structuredClone(existing.state);
const state = structuredClone(existing?.state ?? initialState);
// ... step 실행 ...
checkpointStore.save(runId, { status: 'COMPLETED', state });`,
    tests: {
      python: `import copy

# 👇 아래 resume_or_run을 내 프로젝트의 실제 체크포인트 실행기로 교체하세요
def resume_or_run(store: dict, run_id: str, initial_state: dict, run_fn):
    saved = store.get(run_id)
    if saved and saved["status"] == "COMPLETED":
        return copy.deepcopy(saved["state"])
    state = copy.deepcopy(saved["state"] if saved else initial_state)
    state = run_fn(state)
    store[run_id] = {"status": "COMPLETED", "state": copy.deepcopy(state)}
    return state

def test_completed_checkpoint_does_not_rerun_or_mutate_initial():
    store, runs = {}, 0
    init = {"items": []}

    def step(s):
        nonlocal runs
        runs += 1
        s["items"].append("done")
        return s

    r1 = resume_or_run(store, "run-1", init, step)
    r2 = resume_or_run(store, "run-1", init, step)
    assert runs == 1 and r1 == r2 and init == {"items": []}`,
      ts: `import test from 'node:test';
import assert from 'node:assert/strict';

// 👇 아래 resumeOrRun을 내 프로젝트의 실제 체크포인트 실행기로 교체하세요
function resumeOrRun(store, runId, initialState, runFn) {
  const saved = store.get(runId);
  if (saved?.status === 'COMPLETED') return structuredClone(saved.state);
  const state = structuredClone(saved?.state ?? initialState);
  const next = runFn(state);
  store.set(runId, { status: 'COMPLETED', state: structuredClone(next) });
  return next;
}

test('completed checkpoint returns stored result without rerunning or mutating initialState', () => {
  const store = new Map();
  const init = { items: [] };
  let runs = 0;
  const step = (s) => { runs++; s.items.push('done'); return s; };

  const r1 = resumeOrRun(store, 'run-1', init, step);
  const r2 = resumeOrRun(store, 'run-1', init, step);
  assert.equal(runs, 1);
  assert.deepEqual(r1, r2);
  assert.deepEqual(init, { items: [] });
});`,
    },
    links: [
      { text: 'Ch.07 체크포인팅과 내구성 있는 재개', href: '/chapters/07-state-management/01-checkpointing-and-durable-resume' },
      { text: 'Playbook 07: 상태 관리', href: '/playbooks/07-state-management' },
      { text: 'Playbook 14: 동시성 & 병렬 도구 실행', href: '/playbooks/14-concurrency' },
    ],
  },
];

const selectedId = ref(issues[0].id);
const selectedDiagIdx = ref(0);
const lang = ref('python');
const copied = ref(false);

const current = computed(() => issues.find((i) => i.id === selectedId.value) || issues[0]);
const activeDiag = computed(() => current.value.diagnostics[selectedDiagIdx.value] || current.value.diagnostics[0]);

function pickIssue(id) {
  selectedId.value = id;
  selectedDiagIdx.value = 0;
  copied.value = false;
}

async function copyTest() {
  const code = current.value.tests[lang.value];
  try {
    await navigator.clipboard.writeText(code);
    copied.value = true;
    setTimeout(() => {
      copied.value = false;
    }, 1800);
  } catch {
    copied.value = false;
  }
}
</script>

<template>
  <div class="haw-ts">
    <div class="haw-issue-grid" role="tablist" aria-label="장애 증상 선택">
      <button
        v-for="item in issues"
        :key="item.id"
        type="button"
        role="tab"
        :aria-selected="selectedId === item.id"
        :class="['haw-issue-card', { active: selectedId === item.id }]"
        @click="pickIssue(item.id)"
      >
        <span class="haw-issue-cat">{{ item.category }}</span>
        <span class="haw-issue-title">{{ item.title }}</span>
      </button>
    </div>

    <div class="haw-panel">
      <div class="haw-panel-head">
        <span class="haw-issue-cat">{{ current.category }}</span>
        <h2 class="haw-panel-title">{{ current.title }}</h2>
      </div>

      <div class="haw-block">
        <h3>대표 증상</h3>
        <ul class="haw-symptoms">
          <li v-for="(s, idx) in current.symptoms" :key="idx">{{ s }}</li>
        </ul>
      </div>

      <div class="haw-block">
        <h3>빠른 원인 진단 (내 상황 선택)</h3>
        <div class="haw-diag-tabs">
          <button
            v-for="(d, idx) in current.diagnostics"
            :key="idx"
            type="button"
            :class="['haw-diag-btn', { active: selectedDiagIdx === idx }]"
            @click="selectedDiagIdx = idx"
          >
            {{ d.label }}
          </button>
        </div>
        <div class="haw-diag-box">
          <strong>권장 해결책:</strong> {{ activeDiag.advice }}
        </div>
      </div>

      <div class="haw-block">
        <h3>문제 코드 vs 개선 패턴</h3>
        <div class="haw-code-pair">
          <div class="haw-code-card bad">
            <div class="haw-code-cap">Before (취약한 구현)</div>
            <pre><code>{{ current.badCode }}</code></pre>
          </div>
          <div class="haw-code-card good">
            <div class="haw-code-cap">After (방어 패턴)</div>
            <pre><code>{{ current.goodCode }}</code></pre>
          </div>
        </div>
      </div>

      <div class="haw-block">
        <div class="haw-test-head">
          <h3>복사해서 바로 쓰는 회귀 테스트 ($0 · API 키 불필요)</h3>
          <div class="haw-test-actions">
            <button
              type="button"
              :class="['haw-lang-btn', { active: lang === 'python' }]"
              @click="lang = 'python'"
            >
              Python (pytest)
            </button>
            <button
              type="button"
              :class="['haw-lang-btn', { active: lang === 'ts' }]"
              @click="lang = 'ts'"
            >
              TypeScript / Node
            </button>
            <button type="button" class="haw-copy-btn" @click="copyTest">
              {{ copied ? '복사됨 ✓' : '테스트 복사' }}
            </button>
          </div>
        </div>
        <div class="haw-test-box">
          <pre><code>{{ current.tests[lang] }}</code></pre>
        </div>
      </div>

      <div class="haw-links">
        <a
          v-for="link in current.links"
          :key="link.href"
          :href="withBase(link.href)"
          class="haw-ref-link"
        >
          {{ link.text }} →
        </a>
      </div>
    </div>
  </div>
</template>

<style scoped>
.haw-ts {
  margin: 1.4rem 0 2.5rem;
}

.haw-issue-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(250px, 1fr));
  gap: 0.65rem;
  margin-bottom: 1.25rem;
}

.haw-issue-card {
  text-align: left;
  background: var(--vp-c-bg-elv);
  border: 1px solid var(--vp-c-border);
  border-radius: 10px;
  padding: 0.8rem 0.9rem;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 0.3rem;
  transition: border-color 0.15s ease, background-color 0.15s ease;
}

.haw-issue-card:hover {
  border-color: var(--vp-c-brand-1);
}

.haw-issue-card.active {
  border-color: var(--vp-c-brand-1);
  background: var(--vp-c-brand-soft);
}

.haw-issue-cat {
  font-family: var(--vp-font-family-mono);
  font-size: 0.72rem;
  font-weight: 600;
  color: var(--vp-c-brand-1);
}

.haw-issue-title {
  font-size: 0.92rem;
  font-weight: 700;
  color: var(--vp-c-text-1);
  line-height: 1.38;
}

.haw-panel {
  background: var(--vp-c-bg-elv);
  border: 1px solid var(--vp-c-border);
  border-radius: 12px;
  padding: 1.35rem;
}

.haw-panel-head {
  margin-bottom: 1rem;
  padding-bottom: 0.8rem;
  border-bottom: 1px solid var(--vp-c-divider);
}

.haw-panel-title {
  margin: 0.25rem 0 0 !important;
  border: none !important;
  padding: 0 !important;
  font-size: 1.25rem !important;
}

.haw-block {
  margin-bottom: 1.25rem;
}

.haw-block h3 {
  margin: 0 0 0.55rem !important;
  font-size: 0.96rem !important;
  font-weight: 700;
  color: var(--vp-c-text-1);
}

.haw-symptoms {
  margin: 0;
  padding-left: 1.2rem;
  color: var(--vp-c-text-2);
  font-size: 0.9rem;
}

.haw-diag-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
  margin-bottom: 0.65rem;
}

.haw-diag-btn {
  font-size: 0.83rem;
  padding: 0.38rem 0.7rem;
  border-radius: 999px;
  border: 1px solid var(--vp-c-border);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  cursor: pointer;
}

.haw-diag-btn.active {
  background: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
  color: #ffffff;
  font-weight: 600;
}

.haw-diag-box {
  background: var(--vp-c-bg-soft);
  border-left: 3px solid var(--vp-c-brand-1);
  padding: 0.75rem 0.9rem;
  border-radius: 6px;
  font-size: 0.9rem;
  line-height: 1.65;
  color: var(--vp-c-text-1);
}

.haw-code-pair {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 0.85rem;
}

@media (max-width: 820px) {
  .haw-code-pair {
    grid-template-columns: 1fr;
  }
}

.haw-code-card {
  border: 1px solid var(--vp-c-border);
  border-radius: 8px;
  overflow: hidden;
  background: var(--vp-code-block-bg);
}

.haw-code-card.bad {
  border-top: 3px solid #dc2626;
}

.haw-code-card.good {
  border-top: 3px solid #16a34a;
}

.haw-code-cap {
  font-size: 0.78rem;
  font-weight: 700;
  padding: 0.4rem 0.75rem;
  border-bottom: 1px solid var(--vp-c-divider);
  color: var(--vp-c-text-2);
}

.haw-code-card pre,
.haw-test-box pre {
  margin: 0;
  padding: 0.8rem 0.9rem;
  overflow-x: auto;
  font-family: var(--vp-font-family-mono);
  font-size: 0.81rem;
  line-height: 1.55;
  color: var(--vp-code-color);
  background: transparent;
}

.haw-test-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.5rem;
  margin-bottom: 0.55rem;
}

.haw-test-head h3 {
  margin: 0 !important;
}

.haw-test-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 0.4rem;
}

.haw-lang-btn,
.haw-copy-btn {
  font-size: 0.8rem;
  padding: 0.32rem 0.65rem;
  border-radius: 6px;
  border: 1px solid var(--vp-c-border);
  background: var(--vp-c-bg-soft);
  color: var(--vp-c-text-1);
  cursor: pointer;
}

.haw-lang-btn.active {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1);
  font-weight: 600;
}

.haw-copy-btn {
  background: var(--vp-c-brand-1);
  border-color: var(--vp-c-brand-1);
  color: #ffffff;
  font-weight: 600;
}

.haw-test-box {
  border: 1px solid var(--vp-c-border);
  border-radius: 8px;
  background: var(--vp-code-block-bg);
}

.haw-links {
  padding-top: 0.9rem;
  border-top: 1px solid var(--vp-c-divider);
  display: flex;
  flex-wrap: wrap;
  gap: 0.6rem;
}

.haw-ref-link {
  font-size: 0.84rem;
  font-weight: 600;
  padding: 0.38rem 0.72rem;
  border-radius: 7px;
  background: var(--vp-c-bg-soft);
  border: 1px solid var(--vp-c-border);
  color: var(--vp-c-text-1) !important;
  text-decoration: none;
}

.haw-ref-link:hover {
  border-color: var(--vp-c-brand-1);
  color: var(--vp-c-brand-1) !important;
}
</style>
