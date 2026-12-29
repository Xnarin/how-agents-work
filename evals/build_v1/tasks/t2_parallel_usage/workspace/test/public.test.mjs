import test from 'node:test';
import assert from 'node:assert/strict';
import { createRunContext } from '../src/context.mjs';
import { runTasksParallel, runTasksSequential } from '../src/parallel_runner.mjs';

test('public: runTasksSequential executes in order and records usage', async () => {
  const ctx = createRunContext({ metadata: { run: 'seq-1' } });
  const out = await runTasksSequential(
    [1, 2, 3],
    async (item, wctx) => {
      wctx.metadata.seen = item;
      wctx.usageTracker.add({ inputTokens: 10 * item, outputTokens: 5, costUsd: 0.01 });
      return item * 2;
    },
    ctx
  );
  assert.deepEqual(out, [2, 4, 6]);
  assert.equal(ctx.metadata.seen, undefined);
  assert.equal(ctx.usageTracker.snapshot().inputTokens, 60);
});

test('public: runTasksParallel preserves result order and respects concurrency cap', async () => {
  const ctx = createRunContext();
  let active = 0;
  let maxActive = 0;
  const delays = [30, 5, 20, 10, 15];
  const out = await runTasksParallel(
    delays,
    async (ms, _wctx, idx) => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, ms));
      active--;
      return `task-${idx}`;
    },
    ctx,
    { concurrency: 2 }
  );
  assert.deepEqual(out, ['task-0', 'task-1', 'task-2', 'task-3', 'task-4']);
  assert.ok(maxActive <= 2, `concurrency exceeded: ${maxActive}`);
});
