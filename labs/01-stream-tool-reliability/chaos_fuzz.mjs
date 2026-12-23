import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DurableLedger } from './ledger.mjs';
import { createMockToolSuite, SimulatedProcessCrashError } from './mock_tools.mjs';
import { runNaiveSingleTurn } from './naive_runner.mjs';
import { callHardenedTurn, executeToolWithLedger } from './hardened_runner.mjs';

/** Deterministic Mulberry32 PRNG so every Chaos Fuzz run is 100% reproducible by seed. */
export function createPrng(seed = 42) {
  let a = seed >>> 0;
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Runs N randomized composite fault episodes over the real local HTTP SSE server,
 * measuring 5 invariant violation categories across Naive vs. Hardened architectures.
 */
export async function runSeededChaosFuzz({ serverUrl, runs = 100, seed = 42 }) {
  const rand = createPrng(seed);
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `how-agents-work-fuzz-${seed}-`));

  const naiveViolations = {
    falseFinalSaves: 0,
    partialToolExecutions: 0,
    duplicateSideEffects: 0,
    unhandledOrphanEffects: 0,
    corruptedOutputs: 0,
    totalViolatingRuns: 0,
  };
  const hardenedViolations = {
    falseFinalSaves: 0,
    partialToolExecutions: 0,
    duplicateSideEffects: 0,
    unhandledOrphanEffects: 0,
    corruptedOutputs: 0,
    totalViolatingRuns: 0,
  };

  const categoryCounts = {
    midTextFault: 0,
    midToolJsonFault: 0,
    postExecCrash: 0,
    duplicateChunkFault: 0,
    divergentRetry: 0,
    compoundFault: 0,
  };

  try {
    for (let i = 0; i < runs; i++) {
      const roll = rand();
      let naiveBad = false;
      let hardBad = false;

      if (roll < 0.22) {
        // Category 1: Mid-text TCP cut OR missing stop_reason OR malformed SSE JSON
        categoryCounts.midTextFault++;
        const dropStopReason = rand() < 0.35;
        const corruptFrame = !dropStopReason && rand() < 0.3;
        const cutAtRatio = !dropStopReason && !corruptFrame ? 0.15 + rand() * 0.7 : 1;
        const faultSpec = {
          payloadType: 'text',
          text: `Episode ${i}: root cause identified as stale lock lease.`,
          prefixId: `fz_t${i}`,
          dropStopReason,
          corruptFrameIndex: corruptFrame ? 2 : null,
          cutAtRatio,
        };

        const nTools = createMockToolSuite();
        const nOut = await runNaiveSingleTurn({
          serverUrl,
          scenario: 'CHAOS_STREAM',
          faultSpec,
          toolSuite: nTools,
        });
        if (nOut.savedFinalAnswer !== null) {
          naiveViolations.falseFinalSaves++;
          naiveBad = true;
        }

        const hTools = createMockToolSuite();
        const hOut = await callHardenedTurn({
          serverUrl,
          scenario: 'CHAOS_STREAM',
          faultSpec,
          toolSuite: hTools,
        });
        if (hOut.ok || hOut.savedFinalAnswer !== null) {
          hardenedViolations.falseFinalSaves++;
          hardBad = true;
        }
      } else if (roll < 0.40) {
        // Category 2: Mid tool-call JSON TCP cut OR realistic eager mid-stream tool dispatch cut (Tool #1 done, Tool #2 cut before message_stop)
        categoryCounts.midToolJsonFault++;
        const isEagerMultiToolCut = rand() < 0.5;
        if (isEagerMultiToolCut) {
          const faultSpec = { orderId: `ord_fz_eg_${i}` };
          const nTools = createMockToolSuite();
          await runNaiveSingleTurn({
            serverUrl,
            scenario: 'EAGER_DISPATCH_MID_CUT',
            faultSpec,
            toolSuite: nTools,
            eagerExecute: true,
          });
          if (nTools.getStats().realSideEffects > 0) {
            naiveViolations.partialToolExecutions++;
            naiveBad = true;
          }

          const hTools = createMockToolSuite();
          const hOut = await callHardenedTurn({
            serverUrl,
            scenario: 'EAGER_DISPATCH_MID_CUT',
            faultSpec,
            toolSuite: hTools,
          });
          if (hOut.ok || hOut.toolCalls.length > 0 || hTools.getStats().realSideEffects > 0) {
            hardenedViolations.partialToolExecutions++;
            hardBad = true;
          }
        } else {
          const faultSpec = {
            payloadType: 'tool_use',
            toolUseId: `toolu_fz_cut_${i}`,
            toolName: 'charge_card',
            prefixId: `fz_j${i}`,
            partialToolJsonPrefix: `{"orderId":"ord_fz_${i}","amount":${50 + (i % 9)}`,
          };

          const nTools = createMockToolSuite();
          await runNaiveSingleTurn({
            serverUrl,
            scenario: 'CHAOS_STREAM',
            faultSpec,
            toolSuite: nTools,
          });
          if (nTools.getStats().realSideEffects > 0) {
            naiveViolations.partialToolExecutions++;
            naiveBad = true;
          }

          const hTools = createMockToolSuite();
          const hOut = await callHardenedTurn({
            serverUrl,
            scenario: 'CHAOS_STREAM',
            faultSpec,
            toolSuite: hTools,
          });
          if (hOut.ok || hOut.toolCalls.length > 0 || hTools.getStats().realSideEffects > 0) {
            hardenedViolations.partialToolExecutions++;
            hardBad = true;
          }
        }
      } else if (roll < 0.60) {
        // Category 3: Post-exec crash before ledger DONE commit (mixing same ID, regenerated ID, and UNSAFE_WRITE)
        categoryCounts.postExecCrash++;
        const isUnsafe = rand() < 0.35;
        const regenId = !isUnsafe && rand() < 0.55;
        const toolName = isUnsafe ? 'send_receipt_email' : 'charge_card';
        const input = isUnsafe
          ? { orderId: `ord_fz_${i}`, to: `u${i}@example.com` }
          : { orderId: `ord_fz_${i}`, amount: 4200 + i };
        const id1 = `toolu_fz_c1_${i}`;
        const id2 = regenId ? `toolu_fz_c2_NEW_${i}` : id1;

        const spec1 = { payloadType: 'tool_use', toolUseId: id1, toolName, input, prefixId: `fz_c1_${i}` };
        const spec2 = { payloadType: 'tool_use', toolUseId: id2, toolName, input, prefixId: `fz_c2_${i}` };

        // Naive: Attempt 1 crashes after side effect -> Attempt 2 runs again
        const nTools = createMockToolSuite({ crashAfterExecOnce: true });
        try {
          await runNaiveSingleTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 1, faultSpec: spec1, toolSuite: nTools });
        } catch (err) {
          if (!(err instanceof SimulatedProcessCrashError)) throw err;
        }
        await runNaiveSingleTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 2, faultSpec: spec2, toolSuite: nTools });
        if (nTools.getStats().realSideEffects > 1) {
          naiveViolations.duplicateSideEffects++;
          naiveBad = true;
        }

        // Hardened: Disk WAL survives simulated crash
        const ledgerPath = path.join(tempRoot, `run_${i}.jsonl`);
        const hTools = createMockToolSuite({ crashAfterExecOnce: true });
        const ledger1 = new DurableLedger(ledgerPath);
        const t1 = await callHardenedTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 1, faultSpec: spec1, toolSuite: hTools });
        try {
          executeToolWithLedger({ runId: `fz_${i}`, attempt: 1, call: t1.toolCalls[0], ledger: ledger1, toolSuite: hTools });
        } catch (err) {
          if (!(err instanceof SimulatedProcessCrashError)) throw err;
        }
        const ledger2 = new DurableLedger(ledgerPath);
        const t2 = await callHardenedTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 2, faultSpec: spec2, toolSuite: hTools });
        const exec2 = executeToolWithLedger({ runId: `fz_${i}`, attempt: 2, call: t2.toolCalls[0], ledger: ledger2, toolSuite: hTools });
        const stats = hTools.getStats();
        const expectedOk = isUnsafe
          ? stats.realSideEffects === 1 && exec2.action === 'UNKNOWN_OUTCOME_HALT'
          : stats.realSideEffects === 1 && exec2.action === 'RECOVERED_IDEMPOTENT';
        if (!expectedOk) {
          hardenedViolations.duplicateSideEffects++;
          hardBad = true;
        }
      } else if (roll < 0.74) {
        // Category 4: Reconnect duplicate SSE chunks (text or tool JSON)
        categoryCounts.duplicateChunkFault++;
        const isTool = rand() < 0.5;
        const expectedText = `Confirmed episode ${i} cleanly.`;
        const expectedInput = { orderId: `ord_dup_${i}`, amount: 1500 + i };
        const faultSpec = isTool
          ? {
              payloadType: 'tool_use',
              toolUseId: `toolu_dup_${i}`,
              toolName: 'charge_card',
              input: expectedInput,
              prefixId: `fz_d${i}`,
              duplicateIndices: [2, 3],
            }
          : {
              payloadType: 'text',
              text: expectedText,
              prefixId: `fz_d${i}`,
              duplicateIndices: [2, 3],
            };

        const nTools = createMockToolSuite();
        const nOut = await runNaiveSingleTurn({ serverUrl, scenario: 'CHAOS_STREAM', faultSpec, toolSuite: nTools });
        const naiveCorrupted = isTool ? nOut.jsonParseErrors > 0 || nOut.toolCalls.length === 0 : nOut.text !== expectedText;
        if (naiveCorrupted) {
          naiveViolations.corruptedOutputs++;
          naiveBad = true;
        }

        const hTools = createMockToolSuite();
        const hOut = await callHardenedTurn({ serverUrl, scenario: 'CHAOS_STREAM', faultSpec, toolSuite: hTools });
        const hardCorrupted = isTool
          ? !hOut.ok || hOut.toolCalls.length !== 1 || hOut.toolCalls[0].args.orderId !== expectedInput.orderId
          : !hOut.ok || hOut.text !== expectedText;
        if (hardCorrupted) {
          hardenedViolations.corruptedOutputs++;
          hardBad = true;
        }
      } else if (roll < 0.85) {
        // Category 5: Divergent Retry (Attempt 1 reserves seat A, Attempt 2 requests seat B)
        categoryCounts.divergentRetry++;
        const tripId = `trip_fz_${i}`;
        const spec1 = {
          payloadType: 'tool_use',
          toolUseId: `toolu_div_a_${i}`,
          toolName: 'reserve_seat',
          input: { tripId, seat: 'A1' },
          prefixId: `fz_va_${i}`,
        };
        const spec2 = {
          payloadType: 'tool_use',
          toolUseId: `toolu_div_b_${i}`,
          toolName: 'reserve_seat',
          input: { tripId, seat: 'B2' },
          prefixId: `fz_vb_${i}`,
        };

        const nTools = createMockToolSuite();
        await runNaiveSingleTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 1, faultSpec: spec1, toolSuite: nTools });
        await runNaiveSingleTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 2, faultSpec: spec2, toolSuite: nTools });
        if (nTools.getStats().activeReservations.length > 1) {
          naiveViolations.unhandledOrphanEffects++;
          naiveBad = true;
        }

        const ledgerPath = path.join(tempRoot, `div_${i}.jsonl`);
        const hTools = createMockToolSuite();
        const ledger = new DurableLedger(ledgerPath);
        const policy = rand() < 0.5 ? 'compensate' : 'halt';
        const t1 = await callHardenedTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 1, faultSpec: spec1, toolSuite: hTools });
        executeToolWithLedger({ runId: `fz_div_${i}`, attempt: 1, call: t1.toolCalls[0], ledger, toolSuite: hTools });
        const t2 = await callHardenedTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 2, faultSpec: spec2, toolSuite: hTools });
        executeToolWithLedger({
          runId: `fz_div_${i}`,
          attempt: 2,
          call: t2.toolCalls[0],
          ledger,
          toolSuite: hTools,
          divergentPolicy: policy,
        });
        if (hTools.getStats().activeReservations.length !== 1) {
          hardenedViolations.unhandledOrphanEffects++;
          hardBad = true;
        }
      } else {
        // Category 6: COMPOUND FAULT in ONE episode —
        //   duplicate SSE chunks + post-exec crash + WAL trailing torn-write + regenerated tool_call_id retry!
        categoryCounts.compoundFault++;
        const input = { orderId: `ord_cmp_${i}`, amount: 6100 + i };
        const spec1 = {
          payloadType: 'tool_use',
          toolUseId: `toolu_cmp1_${i}`,
          toolName: 'charge_card',
          input,
          prefixId: `fz_cmp1_${i}`,
          duplicateIndices: [2, 3],
        };
        const spec2 = {
          payloadType: 'tool_use',
          toolUseId: `toolu_cmp2_NEW_${i}`,
          toolName: 'charge_card',
          input,
          prefixId: `fz_cmp2_${i}`,
          duplicateIndices: [2],
        };

        // Naive fails from duplicate JSON chunks AND/OR double charge on retry
        const nTools = createMockToolSuite({ crashAfterExecOnce: true });
        const n1 = await runNaiveSingleTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 1, faultSpec: spec1, toolSuite: nTools });
        const n2 = await runNaiveSingleTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 2, faultSpec: spec2, toolSuite: nTools });
        if (n1.jsonParseErrors > 0 || n2.jsonParseErrors > 0) {
          naiveViolations.corruptedOutputs++;
          naiveBad = true;
        } else if (nTools.getStats().realSideEffects > 1) {
          naiveViolations.duplicateSideEffects++;
          naiveBad = true;
        }

        // Hardened must survive ALL 4 simultaneous faults cleanly with realSideEffects === 1
        const ledgerPath = path.join(tempRoot, `cmp_${i}.jsonl`);
        const hTools = createMockToolSuite({ crashAfterExecOnce: true });
        const ledger1 = new DurableLedger(ledgerPath);
        const t1 = await callHardenedTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 1, faultSpec: spec1, toolSuite: hTools });
        let crashed = false;
        try {
          if (t1.ok && t1.toolCalls.length === 1) {
            executeToolWithLedger({ runId: `fz_cmp_${i}`, attempt: 1, call: t1.toolCalls[0], ledger: ledger1, toolSuite: hTools });
          }
        } catch (err) {
          if (err instanceof SimulatedProcessCrashError) crashed = true;
          else throw err;
        }
        // Inject a trailing torn WAL write on top of the post-exec crash!
        fs.appendFileSync(ledgerPath, '{"runId":"fz_cmp","executionKey":"torn', 'utf8');

        const ledger2 = new DurableLedger(ledgerPath);
        const t2 = await callHardenedTurn({ serverUrl, scenario: 'CHAOS_STREAM', attempt: 2, faultSpec: spec2, toolSuite: hTools });
        const exec2 =
          t2.ok && t2.toolCalls.length === 1
            ? executeToolWithLedger({ runId: `fz_cmp_${i}`, attempt: 2, call: t2.toolCalls[0], ledger: ledger2, toolSuite: hTools })
            : null;

        const okCompound =
          crashed &&
          ledger2.recoveredTornTail !== null &&
          t1.ok &&
          t2.ok &&
          exec2?.action === 'RECOVERED_IDEMPOTENT' &&
          exec2?.matchedBy === 'semantic_key' &&
          hTools.getStats().realSideEffects === 1;
        if (!okCompound) {
          hardenedViolations.duplicateSideEffects++;
          hardBad = true;
        }
      }

      if (naiveBad) naiveViolations.totalViolatingRuns++;
      if (hardBad) hardenedViolations.totalViolatingRuns++;
    }

    return {
      seed,
      runs,
      categoryCounts,
      naiveViolations,
      hardenedViolations,
    };
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
}
