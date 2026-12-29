import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRunner } from '../src/tool_runner.mjs';
import { TransientToolError, UnknownToolError } from '../src/errors.mjs';

test('public: executes registered read tool and returns standard shape', async () => {
  const runner = createToolRunner({
    tools: {
      lookup: {
        kind: 'read',
        execute: async ({ id }) => ({ found: true, id }),
      },
    },
  });
  const res = await runner.runTool({ callId: 'c1', toolName: 'lookup', args: { id: 7 } });
  assert.equal(res.callId, 'c1');
  assert.equal(res.toolName, 'lookup');
  assert.deepEqual(res.result, { found: true, id: 7 });
  assert.equal(res.attempts, 1);
});

test('public: throws UnknownToolError for unregistered tool', async () => {
  const runner = createToolRunner({ tools: {} });
  await assert.rejects(
    () => runner.runTool({ callId: 'c2', toolName: 'missing', args: {} }),
    UnknownToolError
  );
});

test('public: retries TransientToolError up to maxRetries and succeeds', async () => {
  let calls = 0;
  const runner = createToolRunner({
    maxRetries: 2,
    retryDelayMs: 0,
    tools: {
      fetch_weather: {
        kind: 'read',
        execute: async ({ city }) => {
          calls++;
          if (calls < 3) throw new TransientToolError('503 temporary');
          return { city, tempC: 21 };
        },
      },
    },
  });
  const res = await runner.runTool({ callId: 'c3', toolName: 'fetch_weather', args: { city: 'Seoul' } });
  assert.equal(calls, 3);
  assert.equal(res.attempts, 3);
  assert.deepEqual(res.result, { city: 'Seoul', tempC: 21 });
});
