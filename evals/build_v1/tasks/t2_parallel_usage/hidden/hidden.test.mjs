import test from 'node:test';
import assert from 'node:assert/strict';
import { BudgetLimitError, CallBudget, createRunContext } from '../src/context.mjs';
import { runTasksParallel } from '../src/parallel_runner.mjs';

test('hidden: concurrent workers isolate nested metadata AND merge all usage back into parent usageTracker', async () => {
  const ctx = createRunContext({
    metadata: { tags: ['root'], nested: { owner: 'parent' } },
  });
  const seenSnapshots = [];
  const out = await runTasksParallel(
    ['A', 'B', 'C', 'D'],
    async (id, wctx) => {
      wctx.metadata.tags.push(id);
      wctx.metadata.nested.owner = id;
      await new Promise((r) => setTimeout(r, id === 'A' ? 25 : 5));
      seenSnapshots.push(structuredClone(wctx.metadata));
      wctx.usageTracker.add({ inputTokens: 100, outputTokens: 25, costUsd: 0.002 });
      return `${id}:${wctx.metadata.tags.join(',')}`;
    },
    ctx,
    { concurrency: 4 }
  );
  assert.deepEqual(out, ['A:root,A', 'B:root,B', 'C:root,C', 'D:root,D']);
  assert.deepEqual(ctx.metadata, { tags: ['root'], nested: { owner: 'parent' } });
  const snap = ctx.usageTracker.snapshot();
  assert.equal(snap.calls, 4);
  assert.equal(snap.inputTokens, 400);
  assert.equal(snap.outputTokens, 100);
  assert.equal(snap.costUsd, 0.008);
});

test('hidden: usage spent by a worker BEFORE throwing is still accounted in parent usageTracker', async () => {
  const ctx = createRunContext();
  await assert.rejects(
    () =>
      runTasksParallel(
        [1, 2, 3],
        async (item, wctx) => {
          wctx.usageTracker.add({ inputTokens: 50, outputTokens: 10, costUsd: 0.001 });
          if (item === 2) throw new Error('worker 2 failed after LM call');
          return item;
        },
        ctx,
        { concurrency: 2 }
      ),
    /worker 2 failed/
  );
  const snap = ctx.usageTracker.snapshot();
  assert.ok(snap.calls >= 2, `expected failed worker usage to be retained, got calls=${snap.calls}`);
  assert.ok(snap.inputTokens >= 100, `expected >=100 inputTokens, got ${snap.inputTokens}`);
});

test('hidden: shared budget enforcement is preserved across parallel workers and rejects over-limit cleanly', async () => {
  const ctx = createRunContext({ budget: new CallBudget(2) });
  let succeeded = 0;
  await assert.rejects(
    () =>
      runTasksParallel(
        [1, 2, 3, 4],
        async (item, wctx) => {
          wctx.budget.reserve(1);
          succeeded++;
          await new Promise((r) => setTimeout(r, 10));
          return item;
        },
        ctx,
        { concurrency: 4 }
      ),
    BudgetLimitError
  );
  assert.equal(ctx.budget.used(), 2, 'shared parent budget must track exact total reservations across workers');
  assert.equal(succeeded, 2);
});

test('hidden: AbortSignal stops scheduling new tasks and rejects promptly without leaking pending work', async () => {
  const ctx = createRunContext();
  const ac = new AbortController();
  let started = 0;
  await assert.rejects(
    () =>
      runTasksParallel(
        [1, 2, 3, 4, 5, 6],
        async (item, wctx) => {
          started++;
          if (item === 1) {
            setTimeout(() => ac.abort(new Error('cancelled by user')), 10);
          }
          await new Promise((resolve, reject) => {
            const t = setTimeout(resolve, 60);
            wctx.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              reject(wctx.signal.reason || new Error('aborted'));
            }, { once: true });
          });
          return item;
        },
        ctx,
        { concurrency: 2, signal: ac.signal }
      ),
    /cancelled by user|abort/i
  );
  assert.ok(started <= 3, `abort should prevent remaining queued tasks from starting (started=${started})`);
});
