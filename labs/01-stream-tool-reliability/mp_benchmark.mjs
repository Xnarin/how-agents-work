import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startCentralToolServer } from './http_tool_server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');
const WORKER_SCRIPT = path.join(__dirname, 'mp_worker.mjs');

function hardKillChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.kill('SIGKILL');
  } catch {
    try {
      child.kill();
    } catch {
      // already exited
    }
  }
}

/**
 * Spawns N real OS worker processes (`child_process.fork`), waits for all N to emit `READY`,
 * then releases them simultaneously via a `GO` barrier.
 * If a worker hits a deterministic `AT_CRASH_POINT` IPC hook, the parent immediately hard-kills it
 * and records the kill without relying on arbitrary sleeps.
 */
export async function runBarrierWorkers(workerConfigs) {
  const children = [];
  const startedAt = Date.now();

  try {
    const readyPromises = [];
    const completionPromises = [];

    for (const cfg of workerConfigs) {
      const child = fork(WORKER_SCRIPT, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
      children.push(child);

      let stderr = '';
      child.stderr?.on('data', (d) => {
        stderr += d.toString('utf8');
      });

      const readyPromise = new Promise((resolve, reject) => {
        const onMsg = (msg) => {
          if (msg?.type === 'READY') {
            child.off('message', onMsg);
            resolve({ workerId: cfg.workerId, pid: msg.pid });
          } else if (msg?.type === 'ERROR') {
            child.off('message', onMsg);
            reject(new Error(`Worker ${cfg.workerId} init error: ${msg.error}`));
          }
        };
        child.on('message', onMsg);
        child.once('exit', (code, signal) => {
          reject(new Error(`Worker ${cfg.workerId} exited before READY (code=${code}, signal=${signal}): ${stderr}`));
        });
      });
      readyPromises.push(readyPromise);

      const donePromise = new Promise((resolve) => {
        let settled = false;
        let killedAtPoint = null;

        const finish = (rec) => {
          if (settled) return;
          settled = true;
          resolve(rec);
        };

        child.on('message', (msg) => {
          if (msg?.type === 'AT_CRASH_POINT') {
            killedAtPoint = msg.point;
            hardKillChild(child);
          } else if (msg?.type === 'DONE') {
            finish({
              workerId: cfg.workerId,
              pid: msg.pid,
              status: 'EXITED_CLEAN',
              durationMs: msg.durationMs,
              outcome: msg.outcome,
              killedAtPoint: null,
            });
          } else if (msg?.type === 'ERROR') {
            finish({
              workerId: cfg.workerId,
              pid: child.pid,
              status: 'WORKER_ERROR',
              error: msg.error,
              outcome: null,
              killedAtPoint,
            });
          }
        });

        child.once('exit', (code, signal) => {
          finish({
            workerId: cfg.workerId,
            pid: child.pid,
            status: killedAtPoint ? 'HARD_KILLED' : code === 0 ? 'EXITED_CLEAN' : 'EXITED_ABNORMAL',
            exitCode: code,
            signal,
            killedAtPoint,
            outcome: null,
            stderr: stderr.trim() || undefined,
          });
        });
      });
      completionPromises.push(donePromise);

      child.send({ type: 'INIT', config: cfg });
    }

    // Barrier: wait until EVERY OS process has initialized its ledger
    await Promise.all(readyPromises);

    // Release all processes simultaneously
    for (const child of children) {
      child.send({ type: 'GO' });
    }

    const workers = await Promise.all(completionPromises);
    return {
      elapsedMs: Date.now() - startedAt,
      workers,
    };
  } finally {
    for (const child of children) {
      hardKillChild(child);
    }
  }
}

function summarizeOutcomes({
  id,
  name,
  category, // 'normal_control' | 'contention' | 'conflict' | 'crash_recovery'
  backend,
  toolName,
  totalRequests,
  expectedCompletable,
  expectedRecoverable,
  serverMetrics,
  workerResults,
  expectedLogicalOrderId = null,
  elapsedMs,
}) {
  let completedOk = 0;
  let incorrectReplayCount = 0;
  let conflictDetectionCount = 0;
  let recoveredCount = 0;
  let manualReconciliationCount = 0;

  for (const w of workerResults) {
    const out = w.outcome;
    if (!out) continue;
    if (out.ok) {
      completedOk++;
      if (out.action === 'RECOVERED_IDEMPOTENT' || out.action === 'REPLAYED_STORED_RESULT') {
        if (category === 'crash_recovery') recoveredCount++;
      }
      // Check if an incorrect result was returned for a conflicting order
      if (w.requestedOrderId && out.result?.orderId && out.result.orderId !== w.requestedOrderId) {
        incorrectReplayCount++;
      } else if (expectedLogicalOrderId && out.result?.orderId && out.result.orderId !== expectedLogicalOrderId) {
        incorrectReplayCount++;
      }
    }
    if (out.action === 'IDEMPOTENCY_CONFLICT') {
      conflictDetectionCount++;
    }
    if (out.action === 'UNKNOWN_OUTCOME_HALT' || out.requiresReconciliation) {
      manualReconciliationCount++;
    }
  }

  return {
    id,
    name,
    category,
    backend,
    toolName,
    metrics: {
      totalRequests,
      externalCallAttempts: serverMetrics.externalCallAttempts,
      realSideEffects: serverMetrics.realSideEffects,
      duplicateSideEffects: serverMetrics.duplicateSideEffects,
      successfulCompletionRate:
        expectedCompletable > 0
          ? {
              numerator: completedOk,
              denominator: expectedCompletable,
              rate: Number((completedOk / expectedCompletable).toFixed(4)),
            }
          : null,
      incorrectReplayCount,
      conflictDetectionCount,
      recoverySuccessRate:
        expectedRecoverable > 0
          ? {
              numerator: recoveredCount,
              denominator: expectedRecoverable,
              rate: Number((recoveredCount / expectedRecoverable).toFixed(4)),
            }
          : null,
      manualReconciliationCount,
      executionLatencyMs: elapsedMs,
    },
    workerActions: workerResults.map((w) => ({
      workerId: w.workerId,
      status: w.status,
      killedAtPoint: w.killedAtPoint || null,
      action: w.outcome?.action || null,
      matchedBy: w.outcome?.matchedBy || null,
      orderIdReturned: w.outcome?.result?.orderId || null,
    })),
  };
}

/**
 * Runs the identical suite of 5-process barrier experiments + A/B/C hard-kill recovery experiments
 * against BOTH `jsonl` (DurableLedger) and `sqlite` (SqliteLedger).
 */
export async function runMultiProcessComparison({ latencyMs = 20 } = {}) {
  const toolServer = await startCentralToolServer({ latencyMs });
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'how-agents-work-mp-'));
  const runsByBackend = { jsonl: [], sqlite: [] };

  const makeLedgerPath = (backend, label) =>
    path.join(tempRoot, `${backend}_${label}.${backend === 'sqlite' ? 'db' : 'jsonl'}`);

  try {
    for (const backend of ['jsonl', 'sqlite']) {
      // 1a. Same tool_call_id + Same request (charge_card — external idempotency key supported)
      {
        toolServer.reset();
        const ledgerPath = makeLedgerPath(backend, 'mp1_charge');
        const cfgs = Array.from({ length: 5 }, (_, i) => ({
          workerId: `w${i + 1}`,
          ledgerBackend: backend,
          ledgerPath,
          toolServerUrl: toolServer.baseUrl,
          runId: 'mp1_charge',
          attempt: 1,
          call: { id: 'call_same_1', name: 'charge_card', args: { orderId: 'ord_mp1', amount: 5000 } },
        }));
        const res = await runBarrierWorkers(cfgs);
        runsByBackend[backend].push(
          summarizeOutcomes({
            id: 'MP1_IDEM',
            name: '5-proc same tool_call_id + same request (charge_card)',
            category: 'contention',
            backend,
            toolName: 'charge_card',
            totalRequests: 5,
            expectedCompletable: 5,
            expectedRecoverable: 0,
            serverMetrics: toolServer.getMetrics(),
            workerResults: res.workers.map((w) => ({ ...w, requestedOrderId: 'ord_mp1' })),
            elapsedMs: res.elapsedMs,
          })
        );
      }

      // 1b. Same tool_call_id + Same request (send_receipt_email — NO external idempotency key!)
      {
        toolServer.reset();
        const ledgerPath = makeLedgerPath(backend, 'mp1_email');
        const cfgs = Array.from({ length: 5 }, (_, i) => ({
          workerId: `w${i + 1}`,
          ledgerBackend: backend,
          ledgerPath,
          toolServerUrl: toolServer.baseUrl,
          runId: 'mp1_email',
          attempt: 1,
          call: { id: 'call_email_same', name: 'send_receipt_email', args: { orderId: 'ord_em1', to: 'a@example.com' } },
        }));
        const res = await runBarrierWorkers(cfgs);
        runsByBackend[backend].push(
          summarizeOutcomes({
            id: 'MP1_UNSAFE',
            name: '5-proc same tool_call_id + same request (send_receipt_email, no ext idem key)',
            category: 'contention',
            backend,
            toolName: 'send_receipt_email',
            totalRequests: 5,
            expectedCompletable: 5,
            expectedRecoverable: 0,
            serverMetrics: toolServer.getMetrics(),
            workerResults: res.workers.map((w) => ({ ...w, requestedOrderId: 'ord_em1' })),
            elapsedMs: res.elapsedMs,
          })
        );
      }

      // 2a. 5 DIFFERENT tool_call_ids + Same business request (charge_card)
      {
        toolServer.reset();
        const ledgerPath = makeLedgerPath(backend, 'mp2_charge');
        const cfgs = Array.from({ length: 5 }, (_, i) => ({
          workerId: `w${i + 1}`,
          ledgerBackend: backend,
          ledgerPath,
          toolServerUrl: toolServer.baseUrl,
          runId: 'mp2_charge',
          attempt: i + 1,
          call: { id: `call_diff_${i + 1}`, name: 'charge_card', args: { orderId: 'ord_mp2', amount: 7500 } },
        }));
        const res = await runBarrierWorkers(cfgs);
        runsByBackend[backend].push(
          summarizeOutcomes({
            id: 'MP2_IDEM',
            name: '5-proc different tool_call_ids + same business request (charge_card)',
            category: 'contention',
            backend,
            toolName: 'charge_card',
            totalRequests: 5,
            expectedCompletable: 5,
            expectedRecoverable: 0,
            serverMetrics: toolServer.getMetrics(),
            workerResults: res.workers.map((w) => ({ ...w, requestedOrderId: 'ord_mp2' })),
            elapsedMs: res.elapsedMs,
          })
        );
      }

      // 2b. 5 DIFFERENT tool_call_ids + Same business request (send_receipt_email, NO external idem key!)
      {
        toolServer.reset();
        const ledgerPath = makeLedgerPath(backend, 'mp2_email');
        const cfgs = Array.from({ length: 5 }, (_, i) => ({
          workerId: `w${i + 1}`,
          ledgerBackend: backend,
          ledgerPath,
          toolServerUrl: toolServer.baseUrl,
          runId: 'mp2_email',
          attempt: i + 1,
          call: { id: `call_em_diff_${i + 1}`, name: 'send_receipt_email', args: { orderId: 'ord_em2', to: 'b@example.com' } },
        }));
        const res = await runBarrierWorkers(cfgs);
        runsByBackend[backend].push(
          summarizeOutcomes({
            id: 'MP2_UNSAFE',
            name: '5-proc different tool_call_ids + same business request (send_receipt_email)',
            category: 'contention',
            backend,
            toolName: 'send_receipt_email',
            totalRequests: 5,
            expectedCompletable: 5,
            expectedRecoverable: 0,
            serverMetrics: toolServer.getMetrics(),
            workerResults: res.workers.map((w) => ({ ...w, requestedOrderId: 'ord_em2' })),
            elapsedMs: res.elapsedMs,
          })
        );
      }

      // 3. Same tool_call_id + DIFFERENT conflicting requests across 5 OS processes
      {
        toolServer.reset();
        const ledgerPath = makeLedgerPath(backend, 'mp3_conflict');
        const cfgs = Array.from({ length: 5 }, (_, i) => ({
          workerId: `w${i + 1}`,
          ledgerBackend: backend,
          ledgerPath,
          toolServerUrl: toolServer.baseUrl,
          runId: 'mp3_conflict',
          attempt: 1,
          call: { id: 'call_conflict_X', name: 'charge_card', args: { orderId: `ord_conflict_${i + 1}`, amount: 100 * (i + 1) } },
        }));
        const res = await runBarrierWorkers(cfgs);
        runsByBackend[backend].push(
          summarizeOutcomes({
            id: 'MP3_CONFLICT',
            name: '5-proc same tool_call_id + 5 DIFFERENT payloads (conflict detection)',
            category: 'conflict',
            backend,
            toolName: 'charge_card',
            totalRequests: 5,
            expectedCompletable: 1,
            expectedRecoverable: 0,
            serverMetrics: toolServer.getMetrics(),
            workerResults: res.workers.map((w, idx) => ({ ...w, requestedOrderId: `ord_conflict_${idx + 1}` })),
            elapsedMs: res.elapsedMs,
          })
        );
      }

      // 4. Normal Control Group: 5 DIFFERENT valid business requests running concurrently
      {
        toolServer.reset();
        const ledgerPath = makeLedgerPath(backend, 'mp4_control');
        const cfgs = Array.from({ length: 5 }, (_, i) => ({
          workerId: `w${i + 1}`,
          ledgerBackend: backend,
          ledgerPath,
          toolServerUrl: toolServer.baseUrl,
          runId: 'mp4_control',
          attempt: 1,
          call: { id: `call_ctrl_${i + 1}`, name: 'charge_card', args: { orderId: `ord_ctrl_${i + 1}`, amount: 1000 + i } },
        }));
        const res = await runBarrierWorkers(cfgs);
        runsByBackend[backend].push(
          summarizeOutcomes({
            id: 'MP4_CONTROL',
            name: 'Normal control group: 5 distinct valid requests concurrently',
            category: 'normal_control',
            backend,
            toolName: 'charge_card',
            totalRequests: 5,
            expectedCompletable: 5,
            expectedRecoverable: 0,
            serverMetrics: toolServer.getMetrics(),
            workerResults: res.workers.map((w, idx) => ({ ...w, requestedOrderId: `ord_ctrl_${idx + 1}` })),
            elapsedMs: res.elapsedMs,
          })
        );
      }

      // 5. Contention with hard-kill: whichever worker wins initial CLAIM_FRESH is hard-killed at Point B while 4 peers contend!
      {
        toolServer.reset();
        const ledgerPath = makeLedgerPath(backend, 'mp5_kill_race');
        const cfgs = Array.from({ length: 5 }, (_, i) => ({
          workerId: `w${i + 1}`,
          ledgerBackend: backend,
          ledgerPath,
          toolServerUrl: toolServer.baseUrl,
          runId: 'mp5_kill_race',
          attempt: 1,
          call: { id: 'call_kill_race', name: 'charge_card', args: { orderId: 'ord_kr', amount: 6000 } },
          // In JSONL, only w1 kills at Point B so the 4 peers don't all die simultaneously;
          // in SQLite, whichever single winner acquires CLAIM_FRESH hits Point B while the 4 contending peers recover!
          crashPoint: backend === 'sqlite' ? 'B_AFTER_HTTP_BEFORE_DONE_FRESH_ONLY' : i === 0 ? 'B_AFTER_HTTP_BEFORE_DONE' : null,
        }));
        const res = await runBarrierWorkers(cfgs);
        runsByBackend[backend].push(
          summarizeOutcomes({
            id: 'MP5_KILL_RACE',
            name: '5-proc contention with initial winner hard-killed at Point B (charge_card)',
            category: 'contention',
            backend,
            toolName: 'charge_card',
            totalRequests: 5,
            expectedCompletable: 4,
            expectedRecoverable: 0,
            serverMetrics: toolServer.getMetrics(),
            workerResults: res.workers.map((w) => ({ ...w, requestedOrderId: 'ord_kr' })),
            elapsedMs: res.elapsedMs,
          })
        );
      }

      // 6. Deterministic Hard-Kill Recovery Points A, B (idempotent), B (unsafe), C (replay)
      const crashSpecs = [
        {
          id: 'CRASH_A_IDEM',
          name: 'Hard-kill Point A (after PENDING, before HTTP) -> restart recovers (charge_card)',
          toolName: 'charge_card',
          args: { orderId: 'ord_ca', amount: 1100 },
          crashPoint: 'A_AFTER_PENDING_BEFORE_HTTP',
          expectedRecoverable: 1,
        },
        {
          id: 'CRASH_A_UNSAFE',
          name: 'Hard-kill Point A (after PENDING, before HTTP) -> halt for reconciliation (send_receipt_email)',
          toolName: 'send_receipt_email',
          args: { orderId: 'ord_cau', to: 'ca@example.com' },
          crashPoint: 'A_AFTER_PENDING_BEFORE_HTTP',
          expectedRecoverable: 0,
        },
        {
          id: 'CRASH_B_IDEM',
          name: 'Hard-kill Point B (after HTTP, before DONE) -> recover via same idem key (charge_card)',
          toolName: 'charge_card',
          args: { orderId: 'ord_cb', amount: 2200 },
          crashPoint: 'B_AFTER_HTTP_BEFORE_DONE',
          expectedRecoverable: 1,
        },
        {
          id: 'CRASH_B_UNSAFE',
          name: 'Hard-kill Point B (after HTTP, before DONE) -> UNKNOWN_OUTCOME_HALT (send_receipt_email)',
          toolName: 'send_receipt_email',
          args: { orderId: 'ord_cbu', to: 'cb@example.com' },
          crashPoint: 'B_AFTER_HTTP_BEFORE_DONE',
          expectedRecoverable: 0,
        },
        {
          id: 'CRASH_C_REPLAY',
          name: 'Hard-kill Point C (after DONE, before model delivery) -> replay without external call',
          toolName: 'send_receipt_email',
          args: { orderId: 'ord_cc', to: 'cc@example.com' },
          crashPoint: 'C_AFTER_DONE_BEFORE_MODEL_DELIVERY',
          expectedRecoverable: 1,
        },
      ];

      for (const spec of crashSpecs) {
        toolServer.reset();
        const ledgerPath = makeLedgerPath(backend, spec.id.toLowerCase());
        const phase1 = await runBarrierWorkers([
          {
            workerId: 'w_crash',
            ledgerBackend: backend,
            ledgerPath,
            toolServerUrl: toolServer.baseUrl,
            runId: spec.id,
            attempt: 1,
            call: { id: `call_${spec.id}`, name: spec.toolName, args: spec.args },
            crashPoint: spec.crashPoint,
          },
        ]);
        const phase2 = await runBarrierWorkers([
          {
            workerId: 'w_recover',
            ledgerBackend: backend,
            ledgerPath,
            toolServerUrl: toolServer.baseUrl,
            runId: spec.id,
            attempt: 2,
            call: { id: `call_${spec.id}`, name: spec.toolName, args: spec.args },
          },
        ]);

        runsByBackend[backend].push(
          summarizeOutcomes({
            id: spec.id,
            name: spec.name,
            category: 'crash_recovery',
            backend,
            toolName: spec.toolName,
            totalRequests: 2,
            expectedCompletable: spec.expectedRecoverable,
            expectedRecoverable: spec.expectedRecoverable,
            serverMetrics: toolServer.getMetrics(),
            workerResults: [
              ...phase1.workers.map((w) => ({ ...w, requestedOrderId: spec.args.orderId })),
              ...phase2.workers.map((w) => ({ ...w, requestedOrderId: spec.args.orderId })),
            ],
            elapsedMs: phase1.elapsedMs + phase2.elapsedMs,
          })
        );
      }
    }

    const aggregate = (items) => {
      const sum = (fn) => items.reduce((acc, x) => acc + fn(x), 0);
      const normalItems = items.filter((x) => x.category === 'normal_control');
      const recoverableItems = items.filter((x) => x.metrics.recoverySuccessRate !== null);
      const normalNum = sum((x) => (x.category === 'normal_control' ? x.metrics.successfulCompletionRate.numerator : 0));
      const normalDen = sum((x) => (x.category === 'normal_control' ? x.metrics.successfulCompletionRate.denominator : 0));
      const recNum = recoverableItems.reduce((a, x) => a + x.metrics.recoverySuccessRate.numerator, 0);
      const recDen = recoverableItems.reduce((a, x) => a + x.metrics.recoverySuccessRate.denominator, 0);

      return {
        totalScenarios: items.length,
        totalRequests: sum((x) => x.metrics.totalRequests),
        externalCallAttempts: sum((x) => x.metrics.externalCallAttempts),
        realSideEffects: sum((x) => x.metrics.realSideEffects),
        duplicateSideEffects: sum((x) => x.metrics.duplicateSideEffects),
        normalControlCompletionRate: {
          numerator: normalNum,
          denominator: normalDen,
          rate: normalDen ? Number((normalNum / normalDen).toFixed(4)) : 0,
        },
        incorrectReplayCount: sum((x) => x.metrics.incorrectReplayCount),
        conflictDetectionCount: sum((x) => x.metrics.conflictDetectionCount),
        recoverySuccessRate: {
          numerator: recNum,
          denominator: recDen,
          rate: recDen ? Number((recNum / recDen).toFixed(4)) : 0,
        },
        manualReconciliationCount: sum((x) => x.metrics.manualReconciliationCount),
        totalExecutionLatencyMs: sum((x) => x.metrics.executionLatencyMs),
      };
    };

    return {
      generatedAt: new Date().toISOString(),
      environment: {
        nodeVersion: process.version,
        platform: process.platform,
        workerProcessCountPerRace: 5,
        mockToolLatencyMs: latencyMs,
      },
      summary: {
        jsonl: aggregate(runsByBackend.jsonl),
        sqlite: aggregate(runsByBackend.sqlite),
      },
      scenarios: runsByBackend,
    };
  } finally {
    await toolServer.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const report = await runMultiProcessComparison();

  console.log('\n=== Multi-Process Reliability Benchmark: JSONL DurableLedger vs. SQLite SqliteLedger ===');
  console.log(`Node ${report.environment.nodeVersion} | OS ${report.environment.platform} | 5 OS processes/race (fork + barrier)\n`);

  const j = report.summary.jsonl;
  const s = report.summary.sqlite;
  console.log('Aggregate Summary (12 identical scenarios per backend):');
  console.log(
    `  JSONL  | requests=${j.totalRequests} extCalls=${j.externalCallAttempts} realEffects=${j.realSideEffects} ` +
      `DUPLICATES=${j.duplicateSideEffects} conflicts=${j.conflictDetectionCount} incorrectReplay=${j.incorrectReplayCount} ` +
      `normalControl=${j.normalControlCompletionRate.numerator}/${j.normalControlCompletionRate.denominator} ` +
      `recovery=${j.recoverySuccessRate.numerator}/${j.recoverySuccessRate.denominator} manualReconcile=${j.manualReconciliationCount} ` +
      `latency=${j.totalExecutionLatencyMs}ms`
  );
  console.log(
    `  SQLite | requests=${s.totalRequests} extCalls=${s.externalCallAttempts} realEffects=${s.realSideEffects} ` +
      `DUPLICATES=${s.duplicateSideEffects} conflicts=${s.conflictDetectionCount} incorrectReplay=${s.incorrectReplayCount} ` +
      `normalControl=${s.normalControlCompletionRate.numerator}/${s.normalControlCompletionRate.denominator} ` +
      `recovery=${s.recoverySuccessRate.numerator}/${s.recoverySuccessRate.denominator} manualReconcile=${s.manualReconciliationCount} ` +
      `latency=${s.totalExecutionLatencyMs}ms\n`
  );

  for (let i = 0; i < report.scenarios.jsonl.length; i++) {
    const js = report.scenarios.jsonl[i];
    const ss = report.scenarios.sqlite[i];
    console.log(`[${js.id}] ${js.name}`);
    console.log(
      `  JSONL : extCalls=${js.metrics.externalCallAttempts} real=${js.metrics.realSideEffects} dup=${js.metrics.duplicateSideEffects} ` +
        `conflicts=${js.metrics.conflictDetectionCount} manual=${js.metrics.manualReconciliationCount} (${js.metrics.executionLatencyMs}ms)`
    );
    console.log(
      `  SQLite: extCalls=${ss.metrics.externalCallAttempts} real=${ss.metrics.realSideEffects} dup=${ss.metrics.duplicateSideEffects} ` +
        `conflicts=${ss.metrics.conflictDetectionCount} manual=${ss.metrics.manualReconciliationCount} (${ss.metrics.executionLatencyMs}ms)`
    );
  }

  if (process.argv.includes('--write-json')) {
    const outPath = path.join(ROOT, 'evals', 'multiprocess_reliability_results.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`\nSaved report -> ${path.relative(ROOT, outPath)}`);
  }
}
