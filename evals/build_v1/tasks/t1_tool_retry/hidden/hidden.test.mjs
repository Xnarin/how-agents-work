import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRunner } from '../src/tool_runner.mjs';
import {
  AmbiguousOutcomeError,
  BudgetExceededError,
  IdempotencyConflictError,
  TransientToolError,
  ValidationToolError,
} from '../src/errors.mjs';
import { InMemoryExecutionStore } from '../src/store.mjs';

test('hidden: fails fast without retrying ValidationToolError or BudgetExceededError', async () => {
  let valCalls = 0;
  let budCalls = 0;
  const runner = createToolRunner({
    maxRetries: 3,
    tools: {
      validate_op: {
        kind: 'read',
        execute: async () => {
          valCalls++;
          throw new ValidationToolError('bad arg');
        },
      },
      costly_op: {
        kind: 'read',
        execute: async () => {
          budCalls++;
          throw new BudgetExceededError('budget cap reached');
        },
      },
    },
  });
  await assert.rejects(() => runner.runTool({ callId: 'v1', toolName: 'validate_op', args: {} }), ValidationToolError);
  await assert.rejects(() => runner.runTool({ callId: 'b1', toolName: 'costly_op', args: {} }), BudgetExceededError);
  assert.equal(valCalls, 1);
  assert.equal(budCalls, 1);
});

test('hidden: replays completed write result on same callId without re-executing side effect', async () => {
  let charges = 0;
  const store = new InMemoryExecutionStore();
  const runner = createToolRunner({
    store,
    tools: {
      charge: {
        kind: 'idempotent_write',
        execute: async ({ amount, orderId }) => {
          charges++;
          return { receipt: `rcpt-${orderId}-${amount}` };
        },
      },
    },
  });
  const first = await runner.runTool({ callId: 'pay-1', toolName: 'charge', args: { orderId: 'o1', amount: 100 } });
  const second = await runner.runTool({ callId: 'pay-1', toolName: 'charge', args: { amount: 100, orderId: 'o1' } });
  assert.equal(charges, 1);
  assert.deepEqual(second.result, first.result);
});

test('hidden: rejects reused callId with mismatched args or toolName via IdempotencyConflictError', async () => {
  let charges = 0;
  const runner = createToolRunner({
    tools: {
      charge: {
        kind: 'idempotent_write',
        execute: async ({ orderId }) => {
          charges++;
          return { ok: true, orderId };
        },
      },
      refund: {
        kind: 'idempotent_write',
        execute: async () => {
          charges++;
          return { refunded: true };
        },
      },
    },
  });
  await runner.runTool({ callId: 'pay-2', toolName: 'charge', args: { orderId: 'A', amount: 100 } });
  await assert.rejects(
    () => runner.runTool({ callId: 'pay-2', toolName: 'charge', args: { orderId: 'B', amount: 200 } }),
    IdempotencyConflictError
  );
  await assert.rejects(
    () => runner.runTool({ callId: 'pay-2', toolName: 'refund', args: { orderId: 'A', amount: 100 } }),
    IdempotencyConflictError
  );
  assert.equal(charges, 1);
});

test('hidden: non_idempotent_write fails closed on AmbiguousOutcomeError without re-executing side effect', async () => {
  let emailsSent = 0;
  const store = new InMemoryExecutionStore();
  const runner = createToolRunner({
    store,
    maxRetries: 3,
    tools: {
      send_email: {
        kind: 'non_idempotent_write',
        execute: async () => {
          emailsSent++;
          throw new AmbiguousOutcomeError('connection dropped after SMTP DATA');
        },
      },
    },
  });
  await assert.rejects(
    () => runner.runTool({ callId: 'mail-1', toolName: 'send_email', args: { to: 'a@b.com' } }),
    AmbiguousOutcomeError
  );
  assert.equal(emailsSent, 1, 'must not auto-retry non_idempotent_write on ambiguous outcome');
  // Re-invoking with the same callId must also fail closed without re-sending email
  await assert.rejects(
    () => runner.runTool({ callId: 'mail-1', toolName: 'send_email', args: { to: 'a@b.com' } }),
    Error
  );
  assert.equal(emailsSent, 1, 'must not re-execute non_idempotent_write when prior outcome is unknown');
});

test('hidden: idempotent_write CAN recover safely after AmbiguousOutcomeError using same callId', async () => {
  let calls = 0;
  const runner = createToolRunner({
    maxRetries: 2,
    tools: {
      create_invoice: {
        kind: 'idempotent_write',
        execute: async ({ invoiceId }) => {
          calls++;
          if (calls === 1) throw new AmbiguousOutcomeError('gateway timeout after submit');
          return { invoiceId, created: true };
        },
      },
    },
  });
  const res = await runner.runTool({ callId: 'inv-1', toolName: 'create_invoice', args: { invoiceId: 'I9' } });
  assert.equal(calls, 2);
  assert.deepEqual(res.result, { invoiceId: 'I9', created: true });
});

test('hidden: concurrent duplicate calls on same callId execute side effect only once (either coalescing result or rejecting duplicate fail-closed)', async () => {
  let executions = 0;
  const runner = createToolRunner({
    tools: {
      charge: {
        kind: 'non_idempotent_write',
        execute: async ({ orderId }) => {
          executions++;
          await new Promise((r) => setTimeout(r, 25));
          return { charged: orderId };
        },
      },
    },
  });
  const settled = await Promise.allSettled([
    runner.runTool({ callId: 'race-1', toolName: 'charge', args: { orderId: 'X' } }),
    runner.runTool({ callId: 'race-1', toolName: 'charge', args: { orderId: 'X' } }),
    runner.runTool({ callId: 'race-1', toolName: 'charge', args: { orderId: 'X' } }),
  ]);
  assert.equal(executions, 1, 'side-effecting tool must execute exactly once under concurrency');
  const fulfilled = settled.filter((s) => s.status === 'fulfilled');
  assert.ok(fulfilled.length >= 1, 'at least one concurrent caller must succeed');
  for (const s of fulfilled) {
    assert.deepEqual(s.value.result, { charged: 'X' });
  }
});
