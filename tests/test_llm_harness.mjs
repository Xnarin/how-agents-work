import test from 'node:test';
import assert from 'node:assert/strict';
import {
  StreamError,
  computeRetryDelayMs,
  consumeAnthropicStream,
  extractJsonObject,
  isRetryableStatus,
} from '../harness/lib/llm.mjs';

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
