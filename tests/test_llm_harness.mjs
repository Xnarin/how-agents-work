import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BudgetError,
  SqliteBudgetGuard,
  StreamError,
  callAnthropicApi,
  computeRetryDelayMs,
  consumeAnthropicStream,
  extractJsonObject,
  getStrictModelPricing,
  isRetryableStatus,
  validateBudgetLimit,
} from '../harness/lib/llm.mjs';
import { estimateWorstCaseCostUsd, removeBudgetDbFiles } from '../harness/lib/budget.mjs';

function makeSseResponse(chunks) {
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return { ok: true, body };
}

test('Finding 4: extractJsonObject parses plain JSON', () => {
  const parsed = extractJsonObject('{"status": "ok", "count": 3}');
  assert.deepEqual(parsed, { status: 'ok', count: 3 });
});

test('Finding 4: extractJsonObject handles triple-backtick code blocks inside JSON string values', () => {
  const raw = JSON.stringify({
    title: 'Context offloading',
    snippet: '```python\ndef f():\n    return {"a": 1}\n```',
    ok: true,
  });
  const parsed = extractJsonObject(raw);
  assert.equal(parsed.ok, true);
  assert.match(parsed.snippet, /```python/);
});

test('Finding 4: extractJsonObject handles outer ```json fence wrapping nested code blocks', () => {
  const inner = JSON.stringify({
    finding: 4,
    example: 'Here is code:\n```js\nconsole.log("{not outer}");\n```\nDone.',
  });
  const wrapped = `Here is the structured output:\n\`\`\`json\n${inner}\n\`\`\`\nThanks!`;
  const parsed = extractJsonObject(wrapped);
  assert.equal(parsed.finding, 4);
  assert.match(parsed.example, /console\.log/);
});

test('Finding 4: extractJsonObject skips prose braces and rejects unclosed JSON', () => {
  const withProse = 'Note {non-json prose} before result:\n{"valid": true}';
  assert.deepEqual(extractJsonObject(withProse), { valid: true });
  assert.throws(() => extractJsonObject('{"unclosed": [1, 2'), /완결된 JSON 객체/);
});

test('Finding 1: consumeAnthropicStream succeeds when message_stop is received', async () => {
  const res = makeSseResponse([
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":120}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello "}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":15}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]);
  const out = await consumeAnthropicStream(res, 'claude-sonnet-5-5');
  assert.equal(out.text, 'hello world');
  assert.equal(out.stopReason, 'end_turn');
  assert.equal(out.usage.input_tokens, 120);
  assert.equal(out.usage.output_tokens, 15);
});

test('Finding 1: consumeAnthropicStream rejects truncated stream missing message_stop and preserves usage', async () => {
  const res = makeSseResponse([
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":500}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"partial output..."}}\n\n',
  ]);
  await assert.rejects(
    () => consumeAnthropicStream(res, 'claude-sonnet-5-5'),
    (err) => {
      assert.ok(err instanceof StreamError);
      assert.equal(err.code, 'STREAM_TRUNCATED');
      assert.equal(err.retryable, true);
      assert.equal(err.usage.input_tokens, 500);
      return true;
    }
  );
});

test('Finding 1: consumeAnthropicStream classifies mid-stream overloaded_error as retryable with usage', async () => {
  const res = makeSseResponse([
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-opus-5-5","usage":{"input_tokens":900}}}\n\n',
    'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
  ]);
  await assert.rejects(
    () => consumeAnthropicStream(res, 'claude-opus-5-5'),
    (err) => {
      assert.ok(err instanceof StreamError);
      assert.equal(err.retryable, true);
      assert.equal(err.usage.input_tokens, 900);
      assert.equal(err.actualModel, 'claude-opus-5-5');
      return true;
    }
  );
});

test('Finding 5: retry policy excludes 501/505, includes 408/429/529, and caps huge retry-after', () => {
  assert.equal(isRetryableStatus(408), true);
  assert.equal(isRetryableStatus(429), true);
  assert.equal(isRetryableStatus(529), true);
  assert.equal(isRetryableStatus(503), true);
  assert.equal(isRetryableStatus(501), false);
  assert.equal(isRetryableStatus(505), false);

  const hugeHeaders = new Headers({ 'retry-after': '3600' });
  const capped = computeRetryDelayMs(1, hugeHeaders, () => 0.5);
  assert.ok(capped <= 60_000, `expected capped <= 60000, got ${capped}`);

  const smallHeaders = new Headers({ 'retry-after-ms': '1500' });
  const hinted = computeRetryDelayMs(1, smallHeaders, () => 0);
  assert.equal(hinted, 1500);
});

test('Rule of thumb: consumeAnthropicStream rejects message_stop without explicit stop_reason', async () => {
  const res = makeSseResponse([
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":200}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"partial without stop_reason"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]);
  await assert.rejects(
    () => consumeAnthropicStream(res, 'claude-sonnet-5-5'),
    (err) => {
      assert.ok(err instanceof StreamError);
      assert.equal(err.code, 'STREAM_NO_STOP_REASON');
      assert.equal(err.retryable, true);
      assert.equal(err.usage.input_tokens, 200);
      return true;
    }
  );
});

test('Rule of thumb: consumeAnthropicStream rejects unrecognized stop_reason', async () => {
  const res = makeSseResponse([
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":100}}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"bogus_reason"},"usage":{"output_tokens":5}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]);
  await assert.rejects(
    () => consumeAnthropicStream(res, 'claude-sonnet-5-5'),
    (err) => {
      assert.ok(err instanceof StreamError);
      assert.equal(err.code, 'STREAM_NO_STOP_REASON');
      return true;
    }
  );
});

test('Rule of thumb: consumeAnthropicStream rejects malformed SSE JSON payload instead of silently ignoring', async () => {
  const res = makeSseResponse([
    'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":80}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"text":"cut-off\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]);
  await assert.rejects(
    () => consumeAnthropicStream(res, 'claude-sonnet-5-5'),
    (err) => {
      assert.ok(err instanceof StreamError);
      assert.equal(err.code, 'STREAM_MALFORMED_SSE_JSON');
      assert.equal(err.retryable, true);
      return true;
    }
  );
});

test('SSE dedupe: consumeAnthropicStream deduplicates repeated SSE event ids', async () => {
  const res = makeSseResponse([
    'id: evt_1\nevent: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":50}}}\n\n',
    'id: evt_2\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello "}}\n\n',
    'id: evt_2\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"hello "}}\n\n',
    'id: evt_3\nevent: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"world"}}\n\n',
    'id: evt_4\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}\n\n',
    'id: evt_5\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
  ]);
  const out = await consumeAnthropicStream(res, 'claude-sonnet-5-5');
  assert.equal(out.text, 'hello world');
  assert.equal(out.stopReason, 'end_turn');
});

test('SSE spec: consumeAnthropicStream handles CRLF (\\r\\n\\r\\n) framing incrementally', async () => {
  const res = makeSseResponse([
    'id: c1\r\nevent: message_start\r\ndata: {"type":"message_start","message":{"model":"claude-sonnet-5-5","usage":{"input_tokens":30}}}\r\n\r\n',
    'id: c2\r\nevent: content_block_delta\r\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"  CRLF ok"}}\r\n\r\n',
    'id: c3\r\nevent: message_delta\r\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\r\n\r\n',
    'id: c4\r\nevent: message_stop\r\ndata: {"type":"message_stop"}\r\n\r\n',
  ]);
  const out = await consumeAnthropicStream(res, 'claude-sonnet-5-5');
  assert.equal(out.text, '  CRLF ok');
  assert.equal(out.stopReason, 'end_turn');
});

function makeTempBudgetGuard() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'haw-budget-'));
  const dbPath = path.join(dir, 'budget.sqlite');
  const guard = new SqliteBudgetGuard(dbPath);
  const cleanup = () => {
    guard.close();
    removeBudgetDbFiles(dbPath);
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { guard, dbPath, cleanup };
}

function makeOkStreamFetch({ text = '{"ok":true}', inputTokens = 100, outputTokens = 50, delayMs = 0 } = {}) {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    return makeSseResponse([
      `event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":${inputTokens}}}}\n\n`,
      `event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":${JSON.stringify(text)}}}\n\n`,
      `event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":${outputTokens}}}\n\n`,
      `event: message_stop\ndata: {"type":"message_stop"}\n\n`,
    ]);
  };
  return { fetchImpl, getCalls: () => calls };
}

test('Budget guard: rejects missing, zero, negative, NaN, and non-numeric budget limits', async () => {
  const badValues = [undefined, null, '', 0, -1, -0.01, Number.NaN, Infinity, '$25', 'abc', true];
  for (const val of badValues) {
    assert.throws(
      () => validateBudgetLimit(val),
      (err) => err instanceof BudgetError && err.code === 'INVALID_BUDGET_LIMIT',
      `expected INVALID_BUDGET_LIMIT for ${String(val)}`
    );
  }
  const { guard, cleanup } = makeTempBudgetGuard();
  try {
    const mock = makeOkStreamFetch();
    await assert.rejects(
      () =>
        callAnthropicApi({
          systemPrompt: 'sys',
          userPrompt: 'usr',
          model: 'claude-sonnet-4-6',
          maxTokens: 100,
          budgetLimitUsd: Number.NaN,
          budgetGuard: guard,
          apiKey: 'mock-key',
          fetchImpl: mock.fetchImpl,
          skipCostLedger: true,
        }),
      (err) => err instanceof BudgetError && err.code === 'INVALID_BUDGET_LIMIT'
    );
    assert.equal(mock.getCalls(), 0);
  } finally {
    cleanup();
  }
});

test('Budget guard: rejects unregistered models fail-closed before any HTTP call', async () => {
  assert.throws(
    () => getStrictModelPricing('claude-unknown-future-model'),
    (err) => err instanceof BudgetError && err.code === 'UNREGISTERED_MODEL'
  );
  const { guard, cleanup } = makeTempBudgetGuard();
  try {
    const mock = makeOkStreamFetch();
    await assert.rejects(
      () =>
        callAnthropicApi({
          systemPrompt: 'sys',
          userPrompt: 'usr',
          model: 'claude-unknown-future-model',
          maxTokens: 100,
          budgetLimitUsd: 5,
          budgetGuard: guard,
          apiKey: 'mock-key',
          fetchImpl: mock.fetchImpl,
          skipCostLedger: true,
        }),
      (err) => err instanceof BudgetError && err.code === 'UNREGISTERED_MODEL'
    );
    assert.equal(mock.getCalls(), 0);
  } finally {
    cleanup();
  }
});

test('Budget guard: reserves worst-case atomically under concurrency and refunds unused difference on settle', async () => {
  const { guard, cleanup } = makeTempBudgetGuard();
  try {
    const worstCase = estimateWorstCaseCostUsd({
      model: 'claude-sonnet-4-6',
      systemPrompt: 'system prompt',
      userPrompt: 'user prompt',
      maxTokens: 1000,
    });
    // Cap allows exactly 2 worst-case reservations simultaneously, NOT 3
    const tightCap = Number((worstCase * 2.2).toFixed(6));
    const mock = makeOkStreamFetch({ inputTokens: 200, outputTokens: 100, delayMs: 40 });

    const settled = await Promise.allSettled(
      [1, 2, 3, 4].map((i) =>
        callAnthropicApi({
          systemPrompt: 'system prompt',
          userPrompt: 'user prompt',
          model: 'claude-sonnet-4-6',
          maxTokens: 1000,
          taskLabel: `conc-${i}`,
          budgetLimitUsd: tightCap,
          budgetGuard: guard,
          budgetScope: 'conc-scope',
          apiKey: 'mock-key',
          fetchImpl: mock.fetchImpl,
          skipCostLedger: true,
        })
      )
    );

    const okCount = settled.filter((r) => r.status === 'fulfilled').length;
    const budgetBlocked = settled.filter(
      (r) => r.status === 'rejected' && r.reason instanceof BudgetError && r.reason.code === 'BUDGET_EXCEEDED'
    ).length;

    assert.equal(okCount, 2, `expected exactly 2 concurrent calls allowed under 2.2x cap, got ${okCount}`);
    assert.equal(budgetBlocked, 2, `expected 2 concurrent calls blocked by SQLite cap, got ${budgetBlocked}`);
    assert.equal(mock.getCalls(), 2, 'blocked calls must never hit fetch');

    // After settlement, unused reservation is refunded -> effective spend equals actual small cost (~$0.0021 * 2)
    const summary = guard.getSummary('conc-scope');
    assert.equal(summary.countsByStatus.RESERVED, 0);
    assert.equal(summary.countsByStatus.SETTLED, 2);
    assert.ok(summary.settledUsd < worstCase, `expected settled refund (${summary.settledUsd} < ${worstCase})`);

    // Because difference was refunded, a subsequent sequential call now succeeds!
    const followUp = await callAnthropicApi({
      systemPrompt: 'system prompt',
      userPrompt: 'user prompt',
      model: 'claude-sonnet-4-6',
      maxTokens: 1000,
      taskLabel: 'after-refund',
      budgetLimitUsd: tightCap,
      budgetGuard: guard,
      budgetScope: 'conc-scope',
      apiKey: 'mock-key',
      fetchImpl: mock.fetchImpl,
      skipCostLedger: true,
    });
    assert.equal(followUp.stopReason, 'end_turn');
    assert.equal(mock.getCalls(), 3);
  } finally {
    cleanup();
  }
});

test('Budget guard: retains full reservation on uncertain stream cut and re-checks budget on every retry', async () => {
  const { guard, cleanup } = makeTempBudgetGuard();
  try {
    const worstCase = estimateWorstCaseCostUsd({
      model: 'claude-sonnet-4-6',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      maxTokens: 1000,
    });
    // Allow 2 attempts worth of worst-case reservation, block the 3rd retry
    const capForTwo = Number((worstCase * 2.1).toFixed(6));
    let attemptsSeen = 0;
    const truncatedFetch = async () => {
      attemptsSeen++;
      return makeSseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"model":"claude-sonnet-4-6","usage":{"input_tokens":50}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"cut mid-way"}}\n\n',
      ]);
    };

    await assert.rejects(
      () =>
        callAnthropicApi({
          systemPrompt: 'sys',
          userPrompt: 'usr',
          model: 'claude-sonnet-4-6',
          maxTokens: 1000,
          taskLabel: 'retry-cut',
          budgetLimitUsd: capForTwo,
          budgetGuard: guard,
          budgetScope: 'uncertain-scope',
          maxRetries: 5,
          apiKey: 'mock-key',
          fetchImpl: truncatedFetch,
          sleepImpl: async () => {},
          skipCostLedger: true,
        }),
      (err) => err instanceof BudgetError && err.code === 'BUDGET_EXCEEDED'
    );

    // Must stop BEFORE 3rd attempt hits fetch because attempts 1 and 2 kept HELD_UNCERTAIN reservations!
    assert.equal(attemptsSeen, 2);
    const summary = guard.getSummary('uncertain-scope');
    assert.equal(summary.countsByStatus.HELD_UNCERTAIN, 2);
    assert.equal(summary.countsByStatus.RESERVED, 0);
    assert.ok(summary.heldUncertainUsd >= worstCase * 2 - 1e-6);
  } finally {
    cleanup();
  }
});

test('Budget guard: enforces both stage cap and global cap in one atomic SQLite transaction', async () => {
  const { guard, cleanup } = makeTempBudgetGuard();
  try {
    const worstCase = estimateWorstCaseCostUsd({
      model: 'claude-sonnet-4-6',
      systemPrompt: 'sys',
      userPrompt: 'usr',
      maxTokens: 1000,
    });
    const mock = makeOkStreamFetch({ inputTokens: 100, outputTokens: 100 });

    // Stage cap is generous ($10), but global cap only fits 1.5x worstCase
    await assert.rejects(
      () =>
        callAnthropicApi({
          systemPrompt: 'sys',
          userPrompt: 'usr',
          model: 'claude-sonnet-4-6',
          maxTokens: 1000,
          budgetLimitUsd: 10,
          globalBudgetScope: 'global-eval',
          globalBudgetLimitUsd: Number((worstCase * 0.5).toFixed(6)),
          budgetGuard: guard,
          budgetScope: 'stage-pilot',
          apiKey: 'mock-key',
          fetchImpl: mock.fetchImpl,
          skipCostLedger: true,
        }),
      (err) => err instanceof BudgetError && err.code === 'GLOBAL_BUDGET_EXCEEDED'
    );
    assert.equal(mock.getCalls(), 0);
  } finally {
    cleanup();
  }
});
