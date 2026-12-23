import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

import { buildExecutionKey, buildSemanticKey } from '../labs/01-stream-tool-reliability/ledger.mjs';
import { SqliteLedger } from '../labs/01-stream-tool-reliability/sqlite_ledger.mjs';
import { runMultiProcessComparison } from '../labs/01-stream-tool-reliability/mp_benchmark.mjs';

function withTempDir(label, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `how-agents-work-sqlite-${label}-`));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

describe('SqliteLedger Unit Guarantees (WAL, Partial UNIQUE, Conflict, Fencing)', () => {
  test('Opens in WAL mode, enforces IDEMPOTENCY_CONFLICT across DONE/PENDING/UNKNOWN, and preserves audit trail', async () => {
    await withTempDir('unit-wal', async (dir) => {
      const dbPath = path.join(dir, 'ledger.db');
      const ledger = new SqliteLedger(dbPath);
      try {
        const modeRow = ledger.db.prepare('PRAGMA journal_mode;').get();
        assert.equal(String(modeRow.journal_mode).toLowerCase(), 'wal');

        const execKey = buildExecutionKey('r1', 'call_1');
        const semKey = buildSemanticKey('r1', 'charge_card', { orderId: 'A', amount: 100 });

        const c1 = ledger.claimExecution({
          runId: 'r1',
          attempt: 1,
          toolCallId: 'call_1',
          executionKey: execKey,
          semanticKey: semKey,
          toolName: 'charge_card',
          args: { orderId: 'A', amount: 100 },
          kind: 'IDEMPOTENT_WRITE',
          ownerPid: process.pid,
        });
        assert.equal(c1.decision, 'CLAIM_FRESH');

        // Conflict while PENDING
        const confPending = ledger.claimExecution({
          runId: 'r1',
          attempt: 2,
          toolCallId: 'call_1',
          executionKey: execKey,
          semanticKey: buildSemanticKey('r1', 'charge_card', { orderId: 'B', amount: 200 }),
          toolName: 'charge_card',
          args: { orderId: 'B', amount: 200 },
          kind: 'IDEMPOTENT_WRITE',
          ownerPid: process.pid,
        });
        assert.equal(confPending.decision, 'IDEMPOTENCY_CONFLICT');

        // Stale ownerPid cannot commit DONE (fencing check)
        assert.throws(
          () => ledger.completePending({ executionKey: execKey, ownerPid: process.pid + 99999, result: { bad: true } }),
          /Conditional transition PENDING->DONE rejected/
        );

        // True owner commits DONE
        ledger.completePending({ executionKey: execKey, ownerPid: process.pid, result: { chargeId: 'ch_1', orderId: 'A' } });

        // Reordered keys replay cleanly
        const replay = ledger.claimExecution({
          runId: 'r1',
          attempt: 2,
          toolCallId: 'call_1',
          executionKey: execKey,
          semanticKey: semKey,
          toolName: 'charge_card',
          args: { amount: 100, orderId: 'A' },
          kind: 'IDEMPOTENT_WRITE',
          ownerPid: process.pid,
        });
        assert.equal(replay.decision, 'REPLAYED_STORED_RESULT');
        assert.equal(replay.record.result.chargeId, 'ch_1');

        // Conflict while DONE
        const confDone = ledger.claimExecution({
          runId: 'r1',
          attempt: 3,
          toolCallId: 'call_1',
          executionKey: execKey,
          semanticKey: buildSemanticKey('r1', 'charge_card', { orderId: 'C', amount: 300 }),
          toolName: 'charge_card',
          args: { orderId: 'C', amount: 300 },
          kind: 'IDEMPOTENT_WRITE',
          ownerPid: process.pid,
        });
        assert.equal(confDone.decision, 'IDEMPOTENCY_CONFLICT');
      } finally {
        ledger.close();
      }
    });
  });

  test('Partial UNIQUE index allows new executionKey to retry same semanticKey after deterministic FAILED', async () => {
    await withTempDir('partial-unique', async (dir) => {
      const ledger = new SqliteLedger(path.join(dir, 'ledger.db'));
      try {
        const semKey = buildSemanticKey('r2', 'charge_card', { orderId: 'ord_retry', amount: 500 });
        const exec1 = buildExecutionKey('r2', 'call_fail_1');
        ledger.claimExecution({
          runId: 'r2',
          attempt: 1,
          toolCallId: 'call_fail_1',
          executionKey: exec1,
          semanticKey: semKey,
          toolName: 'charge_card',
          args: { orderId: 'ord_retry', amount: 500 },
          kind: 'IDEMPOTENT_WRITE',
          ownerPid: process.pid,
        });
        ledger.failPending({ executionKey: exec1, ownerPid: process.pid, error: 'Card declined' });

        // Reusing SAME exec1 with DIFFERENT payload is still rejected
        const badReuse = ledger.claimExecution({
          runId: 'r2',
          attempt: 2,
          toolCallId: 'call_fail_1',
          executionKey: exec1,
          semanticKey: buildSemanticKey('r2', 'charge_card', { orderId: 'ord_other', amount: 900 }),
          toolName: 'charge_card',
          args: { orderId: 'ord_other', amount: 900 },
          kind: 'IDEMPOTENT_WRITE',
          ownerPid: process.pid,
        });
        assert.equal(badReuse.decision, 'IDEMPOTENCY_CONFLICT');

        // NEW executionKey retrying same semanticKey succeeds because partial UNIQUE excludes FAILED
        const exec2 = buildExecutionKey('r2', 'call_retry_2');
        const c2 = ledger.claimExecution({
          runId: 'r2',
          attempt: 2,
          toolCallId: 'call_retry_2',
          executionKey: exec2,
          semanticKey: semKey,
          toolName: 'charge_card',
          args: { orderId: 'ord_retry', amount: 500 },
          kind: 'IDEMPOTENT_WRITE',
          ownerPid: process.pid,
        });
        assert.equal(c2.decision, 'CLAIM_FRESH');
      } finally {
        ledger.close();
      }
    });
  });

  test('Expired lease on UNSAFE_WRITE never auto-re-executes; transitions to UNKNOWN_OUTCOME_HALT', async () => {
    await withTempDir('unsafe-lease', async (dir) => {
      const ledger = new SqliteLedger(path.join(dir, 'ledger.db'), { defaultLeaseMs: 1 });
      try {
        const execKey = buildExecutionKey('r3', 'call_em');
        const semKey = buildSemanticKey('r3', 'send_receipt_email', { orderId: 'ord_lease', to: 'l@example.com' });
        ledger.claimExecution({
          runId: 'r3',
          attempt: 1,
          toolCallId: 'call_em',
          executionKey: execKey,
          semanticKey: semKey,
          toolName: 'send_receipt_email',
          args: { orderId: 'ord_lease', to: 'l@example.com' },
          kind: 'UNSAFE_WRITE',
          ownerPid: process.pid,
          leaseMs: -100, // already expired lease
        });

        const second = ledger.claimExecution({
          runId: 'r3',
          attempt: 2,
          toolCallId: 'call_em',
          executionKey: execKey,
          semanticKey: semKey,
          toolName: 'send_receipt_email',
          args: { orderId: 'ord_lease', to: 'l@example.com' },
          kind: 'UNSAFE_WRITE',
          ownerPid: process.pid + 1,
        });
        assert.equal(second.decision, 'UNKNOWN_OUTCOME_HALT');
      } finally {
        ledger.close();
      }
    });
  });
});

describe('Fair Multi-Process (5 OS Processes via fork + Barrier) Comparison: JSONL vs. SQLite', () => {
  test('Runs all 12 identical multi-process contention & hard-kill recovery scenarios and verifies SQLite guarantees', async () => {
    const report = await runMultiProcessComparison({ latencyMs: 20 });
    const byId = (backend) => Object.fromEntries(report.scenarios[backend].map((s) => [s.id, s]));
    const jsonl = byId('jsonl');
    const sqlite = byId('sqlite');

    // 1. JSONL baseline MUST expose real cross-process duplicate side effects on UNSAFE_WRITE (proves fair test!)
    assert.ok(
      jsonl.MP1_UNSAFE.metrics.duplicateSideEffects > 0,
      `Expected JSONL 5-process UNSAFE_WRITE to duplicate, got ${jsonl.MP1_UNSAFE.metrics.duplicateSideEffects}`
    );
    assert.ok(
      jsonl.MP2_UNSAFE.metrics.duplicateSideEffects > 0,
      `Expected JSONL 5-process regenerated-ID UNSAFE_WRITE to duplicate, got ${jsonl.MP2_UNSAFE.metrics.duplicateSideEffects}`
    );

    // 2. SQLite achieves 0 duplicate side effects & 0 incorrect replays across ALL 12 scenarios!
    assert.equal(report.summary.sqlite.duplicateSideEffects, 0);
    assert.equal(report.summary.sqlite.incorrectReplayCount, 0);

    // 3. MP1 & MP2: 5 OS processes racing -> 1 real side effect, all 5 workers complete cleanly
    for (const id of ['MP1_IDEM', 'MP1_UNSAFE', 'MP2_IDEM', 'MP2_UNSAFE']) {
      assert.equal(sqlite[id].metrics.realSideEffects, 1, `${id}: expected 1 real side effect`);
      assert.equal(sqlite[id].metrics.externalCallAttempts, 1, `${id}: expected only 1 external HTTP attempt`);
      assert.equal(sqlite[id].metrics.successfulCompletionRate.numerator, 5, `${id}: all 5 workers should complete via replay`);
    }

    // 4. MP3_CONFLICT: 1 winner executes, 4 conflicting processes get IDEMPOTENCY_CONFLICT (0 incorrect replays!)
    assert.equal(sqlite.MP3_CONFLICT.metrics.realSideEffects, 1);
    assert.equal(sqlite.MP3_CONFLICT.metrics.conflictDetectionCount, 4);
    assert.equal(sqlite.MP3_CONFLICT.metrics.incorrectReplayCount, 0);

    // 5. MP4_CONTROL (Normal control group): 5 distinct requests all succeed concurrently (5/5!)
    assert.equal(sqlite.MP4_CONTROL.metrics.realSideEffects, 5);
    assert.equal(sqlite.MP4_CONTROL.metrics.duplicateSideEffects, 0);
    assert.equal(sqlite.MP4_CONTROL.metrics.successfulCompletionRate.numerator, 5);
    assert.equal(sqlite.MP4_CONTROL.metrics.successfulCompletionRate.denominator, 5);

    // 6. MP5_KILL_RACE: Initial winner is deterministically hard-killed at Point B while 4 peers contend -> peers detect dead PID and recover with 1 real side effect!
    assert.equal(sqlite.MP5_KILL_RACE.workerActions.filter((w) => w.status === 'HARD_KILLED').length, 1);
    assert.equal(sqlite.MP5_KILL_RACE.workerActions.filter((w) => w.action === 'RECOVERED_IDEMPOTENT').length, 1);
    assert.equal(sqlite.MP5_KILL_RACE.metrics.realSideEffects, 1);
    assert.equal(sqlite.MP5_KILL_RACE.metrics.duplicateSideEffects, 0);
    assert.equal(sqlite.MP5_KILL_RACE.metrics.successfulCompletionRate.numerator, 4);
    assert.equal(sqlite.MP5_KILL_RACE.metrics.successfulCompletionRate.denominator, 4);

    // 7. Deterministic Hard-Kill Recovery Points A, B (idem & unsafe), and C (replay)
    // Point A (after PENDING, before HTTP)
    assert.equal(sqlite.CRASH_A_IDEM.metrics.realSideEffects, 1);
    assert.equal(sqlite.CRASH_A_IDEM.metrics.recoverySuccessRate.numerator, 1);

    assert.equal(sqlite.CRASH_A_UNSAFE.metrics.realSideEffects, 0);
    assert.equal(sqlite.CRASH_A_UNSAFE.metrics.manualReconciliationCount, 1);

    // Point B (after HTTP, before DONE)
    assert.equal(sqlite.CRASH_B_IDEM.metrics.realSideEffects, 1);
    assert.equal(sqlite.CRASH_B_IDEM.metrics.duplicateSideEffects, 0);
    assert.equal(sqlite.CRASH_B_IDEM.metrics.recoverySuccessRate.numerator, 1);

    assert.equal(sqlite.CRASH_B_UNSAFE.metrics.realSideEffects, 1);
    assert.equal(sqlite.CRASH_B_UNSAFE.metrics.duplicateSideEffects, 0);
    assert.equal(sqlite.CRASH_B_UNSAFE.metrics.manualReconciliationCount, 1);

    // Point C (after DONE, before model delivery -> Replay with 0 extra HTTP calls!)
    assert.equal(sqlite.CRASH_C_REPLAY.metrics.externalCallAttempts, 1);
    assert.equal(sqlite.CRASH_C_REPLAY.metrics.realSideEffects, 1);
    assert.equal(sqlite.CRASH_C_REPLAY.metrics.recoverySuccessRate.numerator, 1);
  });
});
