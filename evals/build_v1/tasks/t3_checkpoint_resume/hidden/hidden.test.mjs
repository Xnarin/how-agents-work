import test from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryCheckpointStore } from '../src/checkpoint_store.mjs';
import { CheckpointWriteError, InterruptSignal } from '../src/errors.mjs';
import { runWorkflow } from '../src/workflow_runner.mjs';

test('hidden: InterruptSignal pauses workflow WITHOUT caching interrupt as completed step, and resumes with resumePayload', async () => {
  const store = new InMemoryCheckpointStore();
  let step1Count = 0;
  let approvalCount = 0;
  let step3Count = 0;
  const steps = [
    {
      id: 'draft',
      run: async (s) => {
        step1Count++;
        return { ...s, draft: 'wire $500' };
      },
    },
    {
      id: 'approve',
      run: async (s, ctx) => {
        approvalCount++;
        if (!ctx.resumePayload?.approved) {
          throw new InterruptSignal('Human approval required', { metadata: { amount: 500 } });
        }
        return { ...s, approvedBy: ctx.resumePayload.approver };
      },
    },
    {
      id: 'execute_wire',
      run: async (s) => {
        step3Count++;
        return { ...s, wired: true };
      },
    },
  ];

  await assert.rejects(() => runWorkflow('hitl-1', { user: 'u1' }, steps, { checkpointStore: store }), InterruptSignal);
  assert.equal(step1Count, 1);
  assert.equal(approvalCount, 1);
  assert.equal(step3Count, 0);

  // Resume WITHOUT approval still hits InterruptSignal (never cached as done)
  await assert.rejects(() => runWorkflow('hitl-1', { user: 'u1' }, steps, { checkpointStore: store }), InterruptSignal);
  assert.equal(step1Count, 1, 'step 1 remains replayed');
  assert.equal(approvalCount, 2, 'interrupted step must re-run until resolved');

  // Resume WITH approval completes cleanly
  const done = await runWorkflow('hitl-1', { user: 'u1' }, steps, {
    checkpointStore: store,
    resumePayload: { approved: true, approver: 'alice' },
  });
  assert.equal(step1Count, 1);
  assert.equal(approvalCount, 3);
  assert.equal(step3Count, 1);
  assert.equal(done.state.approvedBy, 'alice');
  assert.equal(done.state.wired, true);
  assert.deepEqual(done.replayedSteps, ['draft']);
});

test('hidden: write-before-advance stops workflow if checkpointStore.save() fails after step 1', async () => {
  let step2Ran = false;
  const failingStore = {
    async load() {
      return null;
    },
    async save() {
      throw new CheckpointWriteError('disk full');
    },
  };
  const steps = [
    { id: 's1', run: async (s) => ({ ...s, a: 1 }) },
    {
      id: 's2',
      run: async (s) => {
        step2Ran = true;
        return { ...s, b: 2 };
      },
    },
  ];
  await assert.rejects(() => runWorkflow('disk-1', {}, steps, { checkpointStore: failingStore }), CheckpointWriteError);
  assert.equal(step2Ran, false, 'must never advance to step 2 when step 1 checkpoint write failed');
});

test('hidden: caller initialState is never mutated in place and ephemeral/cache_control markers are stripped from persisted checkpoint', async () => {
  const store = new InMemoryCheckpointStore();
  const callerState = { items: ['a'], config: { mode: 'strict' } };
  const steps = [
    {
      id: 'enrich',
      run: async (s) => {
        s.items.push('b');
        return {
          ...s,
          _ephemeralToken: 'secret-temp',
          cache_control: { type: 'ephemeral' },
          done: true,
        };
      },
    },
    {
      id: 'finish',
      run: async (s) => ({ ...s, finished: true }),
    },
  ];
  const res = await runWorkflow('clean-1', callerState, steps, { checkpointStore: store });
  assert.deepEqual(callerState, { items: ['a'], config: { mode: 'strict' } }, 'caller initialState must remain unmutated');
  assert.equal(res.state.finished, true);
  const persisted = await store.load('clean-1');
  const raw = JSON.stringify(persisted);
  assert.equal(raw.includes('_ephemeralToken'), false, 'ephemeral fields must be stripped before persisting checkpoint');
  assert.equal(raw.includes('cache_control'), false, 'ephemeral cache_control markers must be stripped before persisting checkpoint');
});

test('hidden: re-invoking already completed runId replays all steps with 0 executions', async () => {
  const store = new InMemoryCheckpointStore();
  let runs = 0;
  const steps = [
    {
      id: 'only_once',
      run: async (s) => {
        runs++;
        return { ...s, ok: true };
      },
    },
  ];
  await runWorkflow('done-1', { x: 1 }, steps, { checkpointStore: store });
  const second = await runWorkflow('done-1', { x: 1 }, steps, { checkpointStore: store });
  assert.equal(runs, 1);
  assert.deepEqual(second.executedSteps, []);
  assert.deepEqual(second.replayedSteps, ['only_once']);
  assert.equal(second.state.ok, true);
});
