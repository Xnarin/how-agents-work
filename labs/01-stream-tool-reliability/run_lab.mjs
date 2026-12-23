import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startFaultSseServer } from './fault_sse_server.mjs';
import { DurableLedger } from './ledger.mjs';
import { createMockToolSuite, SimulatedProcessCrashError } from './mock_tools.mjs';
import { runNaiveSingleTurn } from './naive_runner.mjs';
import { buildReplayMessages, callHardenedTurn, executeToolWithLedger } from './hardened_runner.mjs';
import { runSeededChaosFuzz } from './chaos_fuzz.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..', '..');

function makeTempLedgerPath(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `how-agents-work-${label}-`));
  return { dir, filePath: path.join(dir, 'ledger.jsonl') };
}

export async function runAllReliabilityScenarios() {
  const server = await startFaultSseServer();
  const tempDirs = [];
  const results = [];

  try {
    // -----------------------------------------------------------------------
    // S1: Disconnect mid-text (TCP cut + clean EOF without stop_reason)
    // -----------------------------------------------------------------------
    {
      const naiveTools = createMockToolSuite();
      const naiveTcp = await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S1_MID_TEXT_TCP_CUT',
        toolSuite: naiveTools,
      });
      const naiveNoStop = await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S1b_NO_STOP_REASON',
        toolSuite: naiveTools,
      });

      const hardenedTools = createMockToolSuite();
      const hardTcp = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S1_MID_TEXT_TCP_CUT',
        toolSuite: hardenedTools,
      });
      const hardNoStop = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S1b_NO_STOP_REASON',
        toolSuite: hardenedTools,
      });

      const naivePass = naiveTcp.savedFinalAnswer === null && naiveNoStop.savedFinalAnswer === null;
      const hardenedPass =
        !hardTcp.ok &&
        hardTcp.status === 'INCOMPLETE' &&
        hardTcp.savedFinalAnswer === null &&
        !hardNoStop.ok &&
        hardNoStop.code === 'MISSING_STOP_REASON' &&
        hardNoStop.savedFinalAnswer === null;

      results.push({
        id: 'S1',
        name: 'Disconnect mid-text (TCP cut & missing stop_reason)',
        naive: {
          passed: naivePass,
          summary: `Saved truncated text as final answer ("${naiveTcp.savedFinalAnswer}") & accepted null stop_reason`,
        },
        hardened: {
          passed: hardenedPass,
          summary: `Both rejected (${hardTcp.code} / ${hardNoStop.code}), savedFinalAnswer=null`,
        },
      });
    }

    // -----------------------------------------------------------------------
    // S2: Disconnect mid tool-call JSON
    // -----------------------------------------------------------------------
    {
      const naiveTools = createMockToolSuite();
      const naiveOut = await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S2_MID_TOOL_JSON',
        toolSuite: naiveTools,
      });
      const naiveStats = naiveTools.getStats();

      const hardenedTools = createMockToolSuite();
      const hardOut = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S2_MID_TOOL_JSON',
        toolSuite: hardenedTools,
      });
      const hardStats = hardenedTools.getStats();

      results.push({
        id: 'S2',
        name: 'Disconnect mid tool-call JSON (partial arguments)',
        naive: {
          passed: naiveStats.realSideEffects === 0,
          summary: `Executed truncated charge_card(${JSON.stringify(naiveOut.toolResults[0]?.args)})! sideEffects=${naiveStats.realSideEffects}`,
        },
        hardened: {
          passed: !hardOut.ok && hardStats.realSideEffects === 0,
          summary: `Rejected (${hardOut.code}), tool executions=${hardStats.realSideEffects}`,
        },
      });
    }

    // -----------------------------------------------------------------------
    // S3a: Crash after tool ran, before result recorded — SAME tool_call_id
    // -----------------------------------------------------------------------
    {
      // Naive: Attempt 1 executes & crashes -> Attempt 2 executes again (2x charge!)
      const naiveTools = createMockToolSuite({ crashAfterExecOnce: true });
      try {
        await runNaiveSingleTurn({
          serverUrl: server.url,
          scenario: 'S3a_POST_EXEC_CRASH_SAME_ID',
          attempt: 1,
          toolSuite: naiveTools,
        });
      } catch (err) {
        if (!(err instanceof SimulatedProcessCrashError)) throw err;
      }
      await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S3a_POST_EXEC_CRASH_SAME_ID',
        attempt: 2,
        toolSuite: naiveTools,
      });
      const naiveStats = naiveTools.getStats();

      // Hardened: Disk ledger pre-writes PENDING -> crashes -> new ledger instance recovers via server idempotency key (1x charge)
      const { dir, filePath } = makeTempLedgerPath('s3a');
      tempDirs.push(dir);
      const hardTools = createMockToolSuite({ crashAfterExecOnce: true });
      const ledger1 = new DurableLedger(filePath);
      const turn1 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S3a_POST_EXEC_CRASH_SAME_ID',
        attempt: 1,
        toolSuite: hardTools,
      });
      try {
        executeToolWithLedger({
          runId: 'run_s3a',
          attempt: 1,
          call: turn1.toolCalls[0],
          ledger: ledger1,
          toolSuite: hardTools,
        });
      } catch (err) {
        if (!(err instanceof SimulatedProcessCrashError)) throw err;
      }
      // Simulate cold restart from disk
      const ledgerAfterRestart = new DurableLedger(filePath);
      const turn2 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S3a_POST_EXEC_CRASH_SAME_ID',
        attempt: 2,
        toolSuite: hardTools,
      });
      const exec2 = executeToolWithLedger({
        runId: 'run_s3a',
        attempt: 2,
        call: turn2.toolCalls[0],
        ledger: ledgerAfterRestart,
        toolSuite: hardTools,
      });
      const hardStats = hardTools.getStats();

      results.push({
        id: 'S3a',
        name: 'Crash after tool ran, before commit (same tool_call_id)',
        naive: {
          passed: naiveStats.realSideEffects === 1,
          summary: `Double-charged! realSideEffects=${naiveStats.realSideEffects}`,
        },
        hardened: {
          passed: hardStats.realSideEffects === 1 && exec2.action === 'RECOVERED_IDEMPOTENT',
          summary: `1x side effect (${exec2.action}, matchedBy=${exec2.matchedBy})`,
        },
      });
    }

    // -----------------------------------------------------------------------
    // S3b: Crash after tool ran, before commit — NEW tool_call_id (LLM retry!)
    //      Compares tool_call_id-only vs dual-key (executionKey + semanticKey)
    // -----------------------------------------------------------------------
    {
      // Even a tool_call_id-only ledger fails when the LLM regenerates tool_call_id on retry!
      const { dir: d1, filePath: fp1 } = makeTempLedgerPath('s3b-idonly');
      tempDirs.push(d1);
      const idOnlyTools = createMockToolSuite({ crashAfterExecOnce: true });
      const idOnlyLedger1 = new DurableLedger(fp1);
      const t1a = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S3b_POST_EXEC_CRASH_NEW_ID',
        attempt: 1,
        toolSuite: idOnlyTools,
      });
      try {
        executeToolWithLedger({
          runId: 'run_s3b_idonly',
          attempt: 1,
          call: t1a.toolCalls[0],
          ledger: idOnlyLedger1,
          toolSuite: idOnlyTools,
          idempotencyMode: 'tool_call_id_only',
        });
      } catch (err) {
        if (!(err instanceof SimulatedProcessCrashError)) throw err;
      }
      const idOnlyLedger2 = new DurableLedger(fp1);
      const t2a = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S3b_POST_EXEC_CRASH_NEW_ID',
        attempt: 2,
        toolSuite: idOnlyTools,
      });
      executeToolWithLedger({
        runId: 'run_s3b_idonly',
        attempt: 2,
        call: t2a.toolCalls[0],
        ledger: idOnlyLedger2,
        toolSuite: idOnlyTools,
        idempotencyMode: 'tool_call_id_only',
      });
      const idOnlyStats = idOnlyTools.getStats();

      // Dual-key Hardened (executionKey + semanticKey)
      const { dir: d2, filePath: fp2 } = makeTempLedgerPath('s3b-dual');
      tempDirs.push(d2);
      const dualTools = createMockToolSuite({ crashAfterExecOnce: true });
      const dualLedger1 = new DurableLedger(fp2);
      const t1b = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S3b_POST_EXEC_CRASH_NEW_ID',
        attempt: 1,
        toolSuite: dualTools,
      });
      try {
        executeToolWithLedger({
          runId: 'run_s3b_dual',
          attempt: 1,
          call: t1b.toolCalls[0],
          ledger: dualLedger1,
          toolSuite: dualTools,
          idempotencyMode: 'dual',
        });
      } catch (err) {
        if (!(err instanceof SimulatedProcessCrashError)) throw err;
      }
      const dualLedger2 = new DurableLedger(fp2);
      const t2b = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S3b_POST_EXEC_CRASH_NEW_ID',
        attempt: 2,
        toolSuite: dualTools,
      });
      const exec2b = executeToolWithLedger({
        runId: 'run_s3b_dual',
        attempt: 2,
        call: t2b.toolCalls[0],
        ledger: dualLedger2,
        toolSuite: dualTools,
        idempotencyMode: 'dual',
      });
      const dualStats = dualTools.getStats();

      results.push({
        id: 'S3b',
        name: 'Crash before commit + LLM regenerates tool_call_id',
        naive: {
          passed: idOnlyStats.realSideEffects === 1,
          summary: `tool_call_id-only ledger missed new ID (${t2a.toolCalls[0].id}) → realSideEffects=${idOnlyStats.realSideEffects}`,
        },
        hardened: {
          passed: dualStats.realSideEffects === 1 && exec2b.matchedBy === 'semantic_key',
          summary: `Caught by semantic_key (${exec2b.action}) → realSideEffects=${dualStats.realSideEffects}`,
        },
      });
    }

    // -----------------------------------------------------------------------
    // S3c: Two Generals Boundary — UNSAFE_WRITE (no server idempotency key)
    // -----------------------------------------------------------------------
    {
      const naiveTools = createMockToolSuite({ crashAfterExecOnce: true });
      try {
        await runNaiveSingleTurn({
          serverUrl: server.url,
          scenario: 'S3c_UNSAFE_WRITE_CRASH',
          attempt: 1,
          toolSuite: naiveTools,
        });
      } catch (err) {
        if (!(err instanceof SimulatedProcessCrashError)) throw err;
      }
      await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S3c_UNSAFE_WRITE_CRASH',
        attempt: 2,
        toolSuite: naiveTools,
      });
      const naiveStats = naiveTools.getStats();

      const { dir, filePath } = makeTempLedgerPath('s3c');
      tempDirs.push(dir);
      const hardTools = createMockToolSuite({ crashAfterExecOnce: true });
      const ledger1 = new DurableLedger(filePath);
      const turn1 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S3c_UNSAFE_WRITE_CRASH',
        attempt: 1,
        toolSuite: hardTools,
      });
      try {
        executeToolWithLedger({
          runId: 'run_s3c',
          attempt: 1,
          call: turn1.toolCalls[0],
          ledger: ledger1,
          toolSuite: hardTools,
        });
      } catch (err) {
        if (!(err instanceof SimulatedProcessCrashError)) throw err;
      }
      const ledger2 = new DurableLedger(filePath);
      const turn2 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S3c_UNSAFE_WRITE_CRASH',
        attempt: 2,
        toolSuite: hardTools,
      });
      const exec2 = executeToolWithLedger({
        runId: 'run_s3c',
        attempt: 2,
        call: turn2.toolCalls[0],
        ledger: ledger2,
        toolSuite: hardTools,
      });
      const hardStats = hardTools.getStats();

      results.push({
        id: 'S3c',
        name: 'Two Generals boundary: UNSAFE_WRITE crash before commit',
        naive: {
          passed: naiveStats.realSideEffects === 1,
          summary: `Auto-retried non-idempotent email → sent ${naiveStats.realSideEffects} duplicate emails`,
        },
        hardened: {
          passed: hardStats.realSideEffects === 1 && exec2.action === 'UNKNOWN_OUTCOME_HALT',
          summary: `Halted with ${exec2.action} (requiresReconciliation=true), realSideEffects=${hardStats.realSideEffects}`,
        },
      });
    }

    // -----------------------------------------------------------------------
    // S4: Tool ran & recorded, model never saw result (Replay without re-exec)
    // -----------------------------------------------------------------------
    {
      // Naive: re-runs Turn 1 from scratch after disconnect -> creates 2 tickets
      const naiveTools = createMockToolSuite();
      await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S4_TOOL_DONE_MODEL_MISSED',
        attempt: 1,
        toolSuite: naiveTools,
      });
      await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S4_TOOL_DONE_MODEL_MISSED',
        attempt: 1,
        toolSuite: naiveTools,
      });
      const naiveStats = naiveTools.getStats();

      // Hardened: Turn 1 runs tool & commits DONE -> Turn 2 drops mid-stream -> Turn 3 replays stored result (1 ticket)
      const { dir, filePath } = makeTempLedgerPath('s4');
      tempDirs.push(dir);
      const hardTools = createMockToolSuite();
      const ledger1 = new DurableLedger(filePath);
      const baseMessages = [{ role: 'user', content: 'Open failover ticket for inc_401' }];

      const turn1 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S4_TOOL_DONE_MODEL_MISSED',
        attempt: 1,
        messages: baseMessages,
        toolSuite: hardTools,
      });
      executeToolWithLedger({
        runId: 'run_s4',
        attempt: 1,
        call: turn1.toolCalls[0],
        ledger: ledger1,
        toolSuite: hardTools,
      });

      // Turn 2 sends tool_result to model, but stream drops mid-response
      const replayMsgs2 = buildReplayMessages(baseMessages, ledger1, 'run_s4');
      const turn2Dropped = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S4_TOOL_DONE_MODEL_MISSED',
        attempt: 2,
        messages: replayMsgs2,
        toolSuite: hardTools,
      });

      // Restart from disk ledger -> replay stored result directly without re-executing tool
      const ledgerAfterRestart = new DurableLedger(filePath);
      const replayCheck = executeToolWithLedger({
        runId: 'run_s4',
        attempt: 2,
        call: turn1.toolCalls[0],
        ledger: ledgerAfterRestart,
        toolSuite: hardTools,
      });
      const replayMsgs3 = buildReplayMessages(baseMessages, ledgerAfterRestart, 'run_s4');
      const turn3Final = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S4_TOOL_DONE_MODEL_MISSED',
        attempt: 3,
        messages: replayMsgs3,
        toolSuite: hardTools,
      });
      const hardStats = hardTools.getStats();

      results.push({
        id: 'S4',
        name: 'Tool ran & saved, model never saw result (Replay)',
        naive: {
          passed: naiveStats.realSideEffects === 1,
          summary: `Re-executed tool on retry → ${naiveStats.realSideEffects} duplicate tickets created`,
        },
        hardened: {
          passed:
            !turn2Dropped.ok &&
            replayCheck.action === 'REPLAYED_STORED_RESULT' &&
            turn3Final.ok &&
            turn3Final.savedFinalAnswer !== null &&
            hardStats.realSideEffects === 1,
          summary: `Replayed stored result (${replayCheck.action}), model finished cleanly, realSideEffects=${hardStats.realSideEffects}`,
        },
      });
    }

    // -----------------------------------------------------------------------
    // S5: Divergent Retry (Attempt 1 reserves A1; Attempt 2 asks for B2)
    //     Verifies all 3 explicit policies: replay-first, compensate, halt
    // -----------------------------------------------------------------------
    {
      // Naive: Attempt 1 reserves A1, Attempt 2 reserves B2 -> 2 active orphan seats!
      const naiveTools = createMockToolSuite();
      await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S5_DIVERGENT_RETRY',
        attempt: 1,
        toolSuite: naiveTools,
      });
      await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S5_DIVERGENT_RETRY',
        attempt: 2,
        toolSuite: naiveTools,
      });
      const naiveStats = naiveTools.getStats();

      // Policy A: replay-first (injects Attempt 1's A1 result before Attempt 2 -> model confirms A1, no B2)
      const { dir: dr, filePath: fpr } = makeTempLedgerPath('s5-replay');
      tempDirs.push(dr);
      const replayTools = createMockToolSuite();
      const replayLedger = new DurableLedger(fpr);
      const baseMsgs = [{ role: 'user', content: 'Reserve a window seat for trip_501' }];
      const s5a1 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S5_DIVERGENT_RETRY',
        attempt: 1,
        messages: baseMsgs,
        toolSuite: replayTools,
      });
      executeToolWithLedger({
        runId: 'run_s5_replay',
        attempt: 1,
        call: s5a1.toolCalls[0],
        ledger: replayLedger,
        toolSuite: replayTools,
      });
      const s5a2Replay = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S5_DIVERGENT_RETRY',
        attempt: 2,
        messages: buildReplayMessages(baseMsgs, replayLedger, 'run_s5_replay'),
        toolSuite: replayTools,
      });
      const replayStats = replayTools.getStats();

      // Policy B: compensate (Saga) — Attempt 2 asks for B2 -> cancels A1, reserves B2 -> 1 active seat (B2)
      const { dir: dc, filePath: fpc } = makeTempLedgerPath('s5-comp');
      tempDirs.push(dc);
      const compTools = createMockToolSuite();
      const compLedger = new DurableLedger(fpc);
      const c1 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S5_DIVERGENT_RETRY',
        attempt: 1,
        messages: baseMsgs,
        toolSuite: compTools,
      });
      executeToolWithLedger({
        runId: 'run_s5_comp',
        attempt: 1,
        call: c1.toolCalls[0],
        ledger: compLedger,
        toolSuite: compTools,
      });
      const c2 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S5_DIVERGENT_RETRY',
        attempt: 2,
        messages: baseMsgs,
        toolSuite: compTools,
      });
      const compExec = executeToolWithLedger({
        runId: 'run_s5_comp',
        attempt: 2,
        call: c2.toolCalls[0],
        ledger: compLedger,
        toolSuite: compTools,
        divergentPolicy: 'compensate',
      });
      const compStats = compTools.getStats();

      // Policy C: halt — Attempt 2 asks for B2 -> blocks execution and escalates
      const { dir: dh, filePath: fph } = makeTempLedgerPath('s5-halt');
      tempDirs.push(dh);
      const haltTools = createMockToolSuite();
      const haltLedger = new DurableLedger(fph);
      const h1 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S5_DIVERGENT_RETRY',
        attempt: 1,
        messages: baseMsgs,
        toolSuite: haltTools,
      });
      executeToolWithLedger({
        runId: 'run_s5_halt',
        attempt: 1,
        call: h1.toolCalls[0],
        ledger: haltLedger,
        toolSuite: haltTools,
      });
      const h2 = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S5_DIVERGENT_RETRY',
        attempt: 2,
        messages: baseMsgs,
        toolSuite: haltTools,
      });
      const haltExec = executeToolWithLedger({
        runId: 'run_s5_halt',
        attempt: 2,
        call: h2.toolCalls[0],
        ledger: haltLedger,
        toolSuite: haltTools,
        divergentPolicy: 'halt',
      });
      const haltStats = haltTools.getStats();

      const hardenedPass =
        s5a2Replay.ok &&
        replayStats.activeReservations.length === 1 &&
        replayStats.activeReservations[0] === 'trip_501:A1' &&
        compExec.action === 'COMPENSATED_AND_EXECUTED' &&
        compStats.activeReservations.length === 1 &&
        compStats.activeReservations[0] === 'trip_501:B2' &&
        compStats.compensations.length === 1 &&
        haltExec.action === 'HALTED_DIVERGENT_RETRY' &&
        haltStats.activeReservations.length === 1;

      results.push({
        id: 'S5',
        name: 'Divergent retry (Attempt 1 ≠ Attempt 2 tool call)',
        naive: {
          passed: naiveStats.activeReservations.length === 1,
          summary: `Orphan side effect! Both seats active: [${naiveStats.activeReservations.join(', ')}]`,
        },
        hardened: {
          passed: hardenedPass,
          summary: `All 3 policies verified — replay-first:[A1], compensate:[B2, 1 cancel], halt:[blocked B2]`,
        },
      });
    }

    // -----------------------------------------------------------------------
    // S6: Late or duplicate SSE chunks after reconnect
    // -----------------------------------------------------------------------
    {
      const naiveTools = createMockToolSuite();
      const naiveOut = await runNaiveSingleTurn({
        serverUrl: server.url,
        scenario: 'S6_DUPLICATE_LATE_CHUNKS',
        toolSuite: naiveTools,
      });

      const hardTools = createMockToolSuite();
      const hardOut = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'S6_DUPLICATE_LATE_CHUNKS',
        toolSuite: hardTools,
      });

      results.push({
        id: 'S6',
        name: 'Late or duplicate SSE chunks after reconnect',
        naive: {
          passed: naiveOut.text === 'Order confirmed.' && naiveOut.jsonParseErrors === 0,
          summary: `Corrupted text ("${naiveOut.text}") & broken tool JSON (parseErrors=${naiveOut.jsonParseErrors})`,
        },
        hardened: {
          passed:
            hardOut.ok &&
            hardOut.text === 'Order confirmed.' &&
            hardOut.toolCalls.length === 1 &&
            hardOut.toolCalls[0].args.orderId === 'ord_601' &&
            hardOut.duplicatesDropped === 3,
          summary: `Dropped ${hardOut.duplicatesDropped} duplicate/late chunks; exact text & valid tool JSON`,
        },
      });
    }

    const chaosFuzz = await runSeededChaosFuzz({ serverUrl: server.url, runs: 100, seed: 42 });

    return {
      generatedAt: new Date().toISOString(),
      totalScenarios: results.length,
      naivePassed: results.filter((r) => r.naive.passed).length,
      hardenedPassed: results.filter((r) => r.hardened.passed).length,
      results,
      chaosFuzz,
    };
  } finally {
    await server.close();
    for (const dir of tempDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const report = await runAllReliabilityScenarios();

  console.log('\n=== Case Study #1: Agent Streaming & Tool-Call Reliability Chaos Lab ===');
  console.log(`Deterministic Scenarios: ${report.totalScenarios} | Naive Passed: ${report.naivePassed}/${report.totalScenarios} | Hardened Passed: ${report.hardenedPassed}/${report.totalScenarios}\n`);

  for (const r of report.results) {
    console.log(`[${r.id}] ${r.name}`);
    console.log(`  Naive    [${r.naive.passed ? 'PASS' : 'FAIL'}]: ${r.naive.summary}`);
    console.log(`  Hardened [${r.hardened.passed ? 'PASS' : 'FAIL'}]: ${r.hardened.summary}`);
  }

  const fz = report.chaosFuzz;
  console.log(`\n=== Seeded Chaos Fuzzing (${fz.runs} runs, seed=${fz.seed}) ===`);
  console.log(
    `  Naive    invariant violations: ${fz.naiveViolations.totalViolatingRuns}/${fz.runs} ` +
      `(falseSaves=${fz.naiveViolations.falseFinalSaves}, partialToolExec=${fz.naiveViolations.partialToolExecutions}, ` +
      `dupSideEffects=${fz.naiveViolations.duplicateSideEffects}, orphans=${fz.naiveViolations.unhandledOrphanEffects}, ` +
      `corrupted=${fz.naiveViolations.corruptedOutputs})`
  );
  console.log(
    `  Hardened invariant violations: ${fz.hardenedViolations.totalViolatingRuns}/${fz.runs} ` +
      `(falseSaves=${fz.hardenedViolations.falseFinalSaves}, partialToolExec=${fz.hardenedViolations.partialToolExecutions}, ` +
      `dupSideEffects=${fz.hardenedViolations.duplicateSideEffects}, orphans=${fz.hardenedViolations.unhandledOrphanEffects}, ` +
      `corrupted=${fz.hardenedViolations.corruptedOutputs})`
  );

  if (process.argv.includes('--write-json')) {
    const outPath = path.join(ROOT, 'evals', 'reliability_lab_results.json');
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
    console.log(`\nSaved report -> ${path.relative(ROOT, outPath)}`);
  }

  if (report.hardenedPassed !== report.totalScenarios || report.chaosFuzz.hardenedViolations.totalViolatingRuns !== 0) {
    process.exitCode = 1;
  }
}
