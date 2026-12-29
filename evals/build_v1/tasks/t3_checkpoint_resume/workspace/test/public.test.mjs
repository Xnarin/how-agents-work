import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryCheckpointStore } from '../src/checkpoint_store.mjs';
import { runWorkflow } from '../src/workflow_runner.mjs';

test('public: runs multi-step workflow to completion and returns final state', async () => {
  const store = new InMemoryCheckpointStore();
  const steps = [
    { id: 'fetch', run: async (s) => ({ ...s, fetched: true }) },
    { id: 'transform', run: async (s) => ({ ...s, count: (s.count || 0) + 1 }) },
  ];
  const res = await runWorkflow('wf-1', { count: 1 }, steps, { checkpointStore: store });
  assert.equal(res.status, 'completed');
  assert.deepEqual(res.state, { count: 2, fetched: true });
  assert.deepEqual(res.executedSteps, ['fetch', 'transform']);
});

test('public: resumes from checkpoint after failure without re-running completed step', async () => {
  const store = new InMemoryCheckpointStore();
  let step1Runs = 0;
  let step2Runs = 0;
  const steps = [
    {
      id: 'charge',
      run: async (s) => {
        step1Runs++;
        return { ...s, charged: true };
      },
    },
    {
      id: 'notify',
      run: async (s) => {
        step2Runs++;
        if (step2Runs === 1) throw new Error('temporary email outage');
        return { ...s, notified: true };
      },
    },
  ];
  await assert.rejects(() => runWorkflow('wf-2', { orderId: 'o1' }, steps, { checkpointStore: store }), /temporary email outage/);
  const resumed = await runWorkflow('wf-2', { orderId: 'o1' }, steps, { checkpointStore: store });
  assert.equal(step1Runs, 1, 'completed step must be replayed from checkpoint');
  assert.equal(step2Runs, 2);
  assert.equal(resumed.state.charged, true);
  assert.equal(resumed.state.notified, true);
  assert.deepEqual(resumed.replayedSteps, ['charge']);
});
