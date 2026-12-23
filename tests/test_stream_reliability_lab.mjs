import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildCanonicalTextEvents,
  buildCanonicalToolEvents,
  formatSse,
  startFaultSseServer,
} from '../labs/01-stream-tool-reliability/fault_sse_server.mjs';
import {
  buildExecutionKey,
  buildSemanticKey,
  DurableLedger,
  LedgerCorruptionError,
} from '../labs/01-stream-tool-reliability/ledger.mjs';
import { createMockToolSuite, SimulatedProcessCrashError } from '../labs/01-stream-tool-reliability/mock_tools.mjs';
import { runNaiveSingleTurn } from '../labs/01-stream-tool-reliability/naive_runner.mjs';
import {
  buildReplayMessages,
  callHardenedTurn,
  consumeHardenedStream,
  executeToolWithLedger,
  executeToolWithLedgerAsync,
  executeTurnToolsAsync,
} from '../labs/01-stream-tool-reliability/hardened_runner.mjs';
import { runSeededChaosFuzz } from '../labs/01-stream-tool-reliability/chaos_fuzz.mjs';

function makeSseRes(chunks) {
  const enc = new TextEncoder();
  const body = new ReadableStream({
    start(ctl) {
      for (const c of chunks) ctl.enqueue(enc.encode(c));
      ctl.close();
    },
  });
  return { ok: true, body };
}

function withTempDir(label, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `how-agents-work-${label}-`));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

let server;

before(async () => {
  server = await startFaultSseServer();
});

after(async () => {
  if (server) await server.close();
});

// ============================================================================
// Suite 1: Deterministic Core Scenarios (11 isolated tests)
// ============================================================================
describe('Suite 1 — Core 6 Feedback Cases + Dual-Key & Two-Generals', () => {
  test('S1a: Mid-text TCP disconnect is marked INCOMPLETE and never saved as final answer', async () => {
    const naiveTools = createMockToolSuite();
    const naive = await runNaiveSingleTurn({ serverUrl: server.url, scenario: 'S1_MID_TEXT_TCP_CUT', toolSuite: naiveTools });
    assert.ok(naive.savedFinalAnswer !== null, 'Naive should wrongly save truncated text');

    const hardTools = createMockToolSuite();
    const hard = await callHardenedTurn({ serverUrl: server.url, scenario: 'S1_MID_TEXT_TCP_CUT', toolSuite: hardTools });
    assert.equal(hard.ok, false);
    assert.equal(hard.status, 'INCOMPLETE');
    assert.equal(hard.savedFinalAnswer, null);
  });

  test('S1b: Clean EOF with message_stop but missing stop_reason is rejected (MISSING_STOP_REASON)', async () => {
    const hard = await callHardenedTurn({ serverUrl: server.url, scenario: 'S1b_NO_STOP_REASON', toolSuite: createMockToolSuite() });
    assert.equal(hard.ok, false);
    assert.equal(hard.code, 'MISSING_STOP_REASON');
    assert.equal(hard.savedFinalAnswer, null);
  });

  test('S2: Disconnect mid tool-call JSON never executes partial arguments (0 side effects)', async () => {
    const naiveTools = createMockToolSuite();
    await runNaiveSingleTurn({ serverUrl: server.url, scenario: 'S2_MID_TOOL_JSON', toolSuite: naiveTools });
    assert.equal(naiveTools.getStats().realSideEffects, 1, 'Naive wrongly executes truncated charge_card(50)');

    const hardTools = createMockToolSuite();
    const hard = await callHardenedTurn({ serverUrl: server.url, scenario: 'S2_MID_TOOL_JSON', toolSuite: hardTools });
    assert.equal(hard.ok, false);
    assert.equal(hard.toolCalls.length, 0);
    assert.equal(hardTools.getStats().realSideEffects, 0);
  });

  test('S3a: Post-exec crash before commit with same tool_call_id recovers via execution_key (1x side effect)', async () => {
    await withTempDir('s3a', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const tools = createMockToolSuite({ crashAfterExecOnce: true });
      const t1 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S3a_POST_EXEC_CRASH_SAME_ID', attempt: 1, toolSuite: tools });
      assert.throws(
        () => executeToolWithLedger({ runId: 'r_s3a', attempt: 1, call: t1.toolCalls[0], ledger: new DurableLedger(fp), toolSuite: tools }),
        SimulatedProcessCrashError
      );

      const t2 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S3a_POST_EXEC_CRASH_SAME_ID', attempt: 2, toolSuite: tools });
      const res2 = executeToolWithLedger({ runId: 'r_s3a', attempt: 2, call: t2.toolCalls[0], ledger: new DurableLedger(fp), toolSuite: tools });
      assert.equal(res2.action, 'RECOVERED_IDEMPOTENT');
      assert.equal(res2.matchedBy, 'execution_key');
      assert.equal(tools.getStats().realSideEffects, 1);
    });
  });

  test('S3b: Post-exec crash with regenerated tool_call_id breaks id-only ledger but passes dual-key semantic_key', async () => {
    await withTempDir('s3b', async (dir) => {
      // tool_call_id_only fails
      const fpIdOnly = path.join(dir, 'idonly.jsonl');
      const toolsIdOnly = createMockToolSuite({ crashAfterExecOnce: true });
      const a1 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S3b_POST_EXEC_CRASH_NEW_ID', attempt: 1, toolSuite: toolsIdOnly });
      assert.throws(
        () => executeToolWithLedger({ runId: 'r_idonly', attempt: 1, call: a1.toolCalls[0], ledger: new DurableLedger(fpIdOnly), toolSuite: toolsIdOnly, idempotencyMode: 'tool_call_id_only' }),
        SimulatedProcessCrashError
      );
      const a2 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S3b_POST_EXEC_CRASH_NEW_ID', attempt: 2, toolSuite: toolsIdOnly });
      executeToolWithLedger({ runId: 'r_idonly', attempt: 2, call: a2.toolCalls[0], ledger: new DurableLedger(fpIdOnly), toolSuite: toolsIdOnly, idempotencyMode: 'tool_call_id_only' });
      assert.equal(toolsIdOnly.getStats().realSideEffects, 2);

      // dual-key succeeds with 1x side effect
      const fpDual = path.join(dir, 'dual.jsonl');
      const toolsDual = createMockToolSuite({ crashAfterExecOnce: true });
      const b1 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S3b_POST_EXEC_CRASH_NEW_ID', attempt: 1, toolSuite: toolsDual });
      assert.throws(
        () => executeToolWithLedger({ runId: 'r_dual', attempt: 1, call: b1.toolCalls[0], ledger: new DurableLedger(fpDual), toolSuite: toolsDual, idempotencyMode: 'dual' }),
        SimulatedProcessCrashError
      );
      const b2 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S3b_POST_EXEC_CRASH_NEW_ID', attempt: 2, toolSuite: toolsDual });
      const exec2 = executeToolWithLedger({ runId: 'r_dual', attempt: 2, call: b2.toolCalls[0], ledger: new DurableLedger(fpDual), toolSuite: toolsDual, idempotencyMode: 'dual' });
      assert.equal(exec2.action, 'RECOVERED_IDEMPOTENT');
      assert.equal(exec2.matchedBy, 'semantic_key');
      assert.equal(toolsDual.getStats().realSideEffects, 1);
    });
  });

  test('S3c: Two Generals boundary — UNSAFE_WRITE crash halts with UNKNOWN_OUTCOME_HALT instead of re-executing', async () => {
    await withTempDir('s3c', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const tools = createMockToolSuite({ crashAfterExecOnce: true });
      const t1 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S3c_UNSAFE_WRITE_CRASH', attempt: 1, toolSuite: tools });
      assert.throws(
        () => executeToolWithLedger({ runId: 'r_s3c', attempt: 1, call: t1.toolCalls[0], ledger: new DurableLedger(fp), toolSuite: tools }),
        SimulatedProcessCrashError
      );
      const t2 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S3c_UNSAFE_WRITE_CRASH', attempt: 2, toolSuite: tools });
      const exec2 = executeToolWithLedger({ runId: 'r_s3c', attempt: 2, call: t2.toolCalls[0], ledger: new DurableLedger(fp), toolSuite: tools });
      assert.equal(exec2.action, 'UNKNOWN_OUTCOME_HALT');
      assert.equal(exec2.requiresReconciliation, true);
      assert.equal(tools.getStats().realSideEffects, 1);
    });
  });

  test('S4: Tool ran & saved, model missed result — replays stored result without re-executing', async () => {
    await withTempDir('s4', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const tools = createMockToolSuite();
      const baseMsgs = [{ role: 'user', content: 'Create ticket for inc_401' }];
      const l1 = new DurableLedger(fp);
      const t1 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S4_TOOL_DONE_MODEL_MISSED', attempt: 1, messages: baseMsgs, toolSuite: tools });
      executeToolWithLedger({ runId: 'r_s4', attempt: 1, call: t1.toolCalls[0], ledger: l1, toolSuite: tools });

      const t2 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S4_TOOL_DONE_MODEL_MISSED', attempt: 2, messages: buildReplayMessages(baseMsgs, l1, 'r_s4'), toolSuite: tools });
      assert.equal(t2.ok, false);

      const l2 = new DurableLedger(fp);
      const replay = executeToolWithLedger({ runId: 'r_s4', attempt: 2, call: t1.toolCalls[0], ledger: l2, toolSuite: tools });
      assert.equal(replay.action, 'REPLAYED_STORED_RESULT');

      const t3 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S4_TOOL_DONE_MODEL_MISSED', attempt: 3, messages: buildReplayMessages(baseMsgs, l2, 'r_s4'), toolSuite: tools });
      assert.equal(t3.ok, true);
      assert.ok(t3.savedFinalAnswer.includes('inc_401'));
      assert.equal(tools.getStats().realSideEffects, 1);
    });
  });

  test('S5 (Policy A — replay-first): injects Attempt 1 result so model confirms A1 without diverging', async () => {
    await withTempDir('s5-replay', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const tools = createMockToolSuite();
      const l = new DurableLedger(fp);
      const baseMsgs = [{ role: 'user', content: 'Reserve seat' }];
      const t1 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S5_DIVERGENT_RETRY', attempt: 1, messages: baseMsgs, toolSuite: tools });
      executeToolWithLedger({ runId: 'r_s5r', attempt: 1, call: t1.toolCalls[0], ledger: l, toolSuite: tools });

      const t2 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S5_DIVERGENT_RETRY', attempt: 2, messages: buildReplayMessages(baseMsgs, l, 'r_s5r'), toolSuite: tools });
      assert.equal(t2.ok, true);
      assert.deepEqual(tools.getStats().activeReservations, ['trip_501:A1']);
    });
  });

  test('S5 (Policy B — compensate/Saga): cancels A1 before reserving B2 (0 orphan seats)', async () => {
    await withTempDir('s5-comp', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const tools = createMockToolSuite();
      const l = new DurableLedger(fp);
      const baseMsgs = [{ role: 'user', content: 'Reserve seat' }];
      const t1 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S5_DIVERGENT_RETRY', attempt: 1, messages: baseMsgs, toolSuite: tools });
      executeToolWithLedger({ runId: 'r_s5c', attempt: 1, call: t1.toolCalls[0], ledger: l, toolSuite: tools });

      const t2 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S5_DIVERGENT_RETRY', attempt: 2, messages: baseMsgs, toolSuite: tools });
      const exec2 = executeToolWithLedger({ runId: 'r_s5c', attempt: 2, call: t2.toolCalls[0], ledger: l, toolSuite: tools, divergentPolicy: 'compensate' });
      assert.equal(exec2.action, 'COMPENSATED_AND_EXECUTED');
      assert.deepEqual(tools.getStats().activeReservations, ['trip_501:B2']);
      assert.equal(tools.getStats().compensations.length, 1);
    });
  });

  test('S5 (Policy C — halt): blocks divergent B2 execution and preserves A1 for HITL decision', async () => {
    await withTempDir('s5-halt', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const tools = createMockToolSuite();
      const l = new DurableLedger(fp);
      const baseMsgs = [{ role: 'user', content: 'Reserve seat' }];
      const t1 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S5_DIVERGENT_RETRY', attempt: 1, messages: baseMsgs, toolSuite: tools });
      executeToolWithLedger({ runId: 'r_s5h', attempt: 1, call: t1.toolCalls[0], ledger: l, toolSuite: tools });

      const t2 = await callHardenedTurn({ serverUrl: server.url, scenario: 'S5_DIVERGENT_RETRY', attempt: 2, messages: baseMsgs, toolSuite: tools });
      const exec2 = executeToolWithLedger({ runId: 'r_s5h', attempt: 2, call: t2.toolCalls[0], ledger: l, toolSuite: tools, divergentPolicy: 'halt' });
      assert.equal(exec2.action, 'HALTED_DIVERGENT_RETRY');
      assert.deepEqual(tools.getStats().activeReservations, ['trip_501:A1']);
    });
  });

  test('S6: Late and duplicate SSE chunks after reconnect are deduplicated cleanly by event id', async () => {
    const tools = createMockToolSuite();
    const out = await callHardenedTurn({ serverUrl: server.url, scenario: 'S6_DUPLICATE_LATE_CHUNKS', toolSuite: tools });
    assert.equal(out.ok, true);
    assert.equal(out.text, 'Order confirmed.');
    assert.equal(out.duplicatesDropped, 3);
    assert.equal(out.toolCalls.length, 1);
    assert.deepEqual(out.toolCalls[0].args, { orderId: 'ord_601' });
  });
});

// ============================================================================
// Suite 2: Stream & Schema Boundary Guards (6 tests)
// ============================================================================
describe('Suite 2 — Stream & Tool-Call Parse Boundary Guards', () => {
  test('Clean EOF with message_stop + tool_use but malformed tool JSON is rejected (INVALID_TOOL_JSON)', async () => {
    const toolSuite = createMockToolSuite();
    const res = makeSseRes([
      'id: e1\ndata: {"type":"message_start","message":{"model":"mock"}}\n\n',
      'id: e2\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"charge_card","input":{}}}\n\n',
      'id: e3\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"orderId\\":\\"o1\\",\\"amount\\":50"}}\n\n',
      'id: e4\ndata: {"type":"content_block_stop","index":0}\n\n',
      'id: e5\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
      'id: e6\ndata: {"type":"message_stop"}\n\n',
    ]);
    const out = await consumeHardenedStream(res, toolSuite);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'INVALID_TOOL_JSON');
    assert.equal(toolSuite.getStats().realSideEffects, 0);
  });

  test('Clean EOF with missing content_block_stop is rejected (UNCLOSED_TOOL_BLOCK)', async () => {
    const toolSuite = createMockToolSuite();
    const res = makeSseRes([
      'id: e1\ndata: {"type":"message_start","message":{"model":"mock"}}\n\n',
      'id: e2\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"charge_card","input":{}}}\n\n',
      'id: e3\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"orderId\\":\\"o1\\",\\"amount\\":500}"}}\n\n',
      'id: e5\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
      'id: e6\ndata: {"type":"message_stop"}\n\n',
    ]);
    const out = await consumeHardenedStream(res, toolSuite);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'UNCLOSED_TOOL_BLOCK');
  });

  test('Valid JSON missing a required tool parameter is rejected (INVALID_TOOL_SCHEMA)', async () => {
    const toolSuite = createMockToolSuite();
    const res = makeSseRes([
      'id: e1\ndata: {"type":"message_start","message":{"model":"mock"}}\n\n',
      'id: e2\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"charge_card","input":{}}}\n\n',
      'id: e3\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"orderId\\":\\"o1\\"}"}}\n\n',
      'id: e4\ndata: {"type":"content_block_stop","index":0}\n\n',
      'id: e5\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
      'id: e6\ndata: {"type":"message_stop"}\n\n',
    ]);
    const out = await consumeHardenedStream(res, toolSuite);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'INVALID_TOOL_SCHEMA');
  });

  test('Non-object JSON tool arguments (array) are rejected (INVALID_TOOL_SCHEMA)', async () => {
    const toolSuite = createMockToolSuite();
    const res = makeSseRes([
      'id: e1\ndata: {"type":"message_start","message":{"model":"mock"}}\n\n',
      'id: e2\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t1","name":"charge_card","input":{}}}\n\n',
      'id: e3\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"[1,2,3]"}}\n\n',
      'id: e4\ndata: {"type":"content_block_stop","index":0}\n\n',
      'id: e5\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
      'id: e6\ndata: {"type":"message_stop"}\n\n',
    ]);
    const out = await consumeHardenedStream(res, toolSuite);
    assert.equal(out.ok, false);
    assert.equal(out.code, 'INVALID_TOOL_SCHEMA');
  });

  test('Corrupted SSE JSON frame aborts stream instead of silently skipping', async () => {
    const res = makeSseRes([
      'id: e1\ndata: {"type":"message_start","message":{"model":"mock"}}\n\n',
      'id: e2\ndata: {"type":"content_block_delta","delta":{"text":"cut\n\n',
      'id: e3\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      'id: e4\ndata: {"type":"message_stop"}\n\n',
    ]);
    const out = await consumeHardenedStream(res, createMockToolSuite());
    assert.equal(out.ok, false);
    assert.equal(out.code, 'STREAM_MALFORMED_SSE_JSON');
  });

  test('Compensate policy fails closed (HALTED_NON_COMPENSABLE_DIVERGENCE) on irreversible Attempt 1 tool', async () => {
    await withTempDir('noncomp', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const toolSuite = createMockToolSuite();
      const first = executeToolWithLedger({
        runId: 'run_noncomp',
        attempt: 1,
        call: { id: 'toolu_email_1', name: 'send_receipt_email', args: { orderId: 'o9', to: 'a@b.com' } },
        ledger,
        toolSuite,
      });
      assert.equal(first.action, 'EXECUTED');

      const second = executeToolWithLedger({
        runId: 'run_noncomp',
        attempt: 2,
        call: { id: 'toolu_seat_2', name: 'reserve_seat', args: { tripId: 't9', seat: 'C3' } },
        ledger,
        toolSuite,
        divergentPolicy: 'compensate',
      });
      assert.equal(second.action, 'HALTED_NON_COMPENSABLE_DIVERGENCE');
      assert.equal(second.ok, false);
      assert.equal(toolSuite.getStats().activeReservations.length, 0);
    });
  });
});

// ============================================================================
// Suite 3: Exhaustive Event & Byte Cut Testing (Mastra PR #29520 methodology)
// ============================================================================
describe('Suite 3 — Exhaustive Chunk & Byte Cut Testing', () => {
  test('Text stream cut at EVERY event boundary (1..N-1) and 30 byte offsets produces 0 false final saves', async () => {
    const events = buildCanonicalTextEvents();
    const fullBytes = Buffer.from(events.map(formatSse).join(''), 'utf8');
    const tools = createMockToolSuite();

    // Every single event boundary prior to final message_stop
    for (let k = 1; k < events.length; k++) {
      const out = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'EXHAUSTIVE_CUT',
        faultSpec: { payloadType: 'text', cutAfterEventCount: k, cleanClose: true },
        toolSuite: tools,
      });
      assert.equal(out.ok, false, `Expected failure when cut after ${k}/${events.length} events`);
      assert.equal(out.savedFinalAnswer, null);
    }

    // 30 evenly spaced mid-byte TCP socket.destroy() cuts across the entire payload
    const step = Math.max(1, Math.floor((fullBytes.length - 1) / 30));
    let cutsTested = 0;
    for (let b = 1; b < fullBytes.length; b += step) {
      cutsTested++;
      const out = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'EXHAUSTIVE_CUT',
        faultSpec: { payloadType: 'text', cutAfterBytes: b, cleanClose: false },
        toolSuite: tools,
      });
      assert.equal(out.ok, false, `Expected failure at TCP byte cut ${b}/${fullBytes.length}`);
      assert.equal(out.savedFinalAnswer, null);
    }
    assert.ok(cutsTested >= 25);
  });

  test('Tool-call stream cut at EVERY event boundary (1..N-1) and 35 byte offsets produces 0 partial tool executions', async () => {
    const events = buildCanonicalToolEvents();
    const fullBytes = Buffer.from(events.map(formatSse).join(''), 'utf8');
    const tools = createMockToolSuite();

    for (let k = 1; k < events.length; k++) {
      const out = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'EXHAUSTIVE_CUT',
        faultSpec: { payloadType: 'tool_use', cutAfterEventCount: k, cleanClose: true },
        toolSuite: tools,
      });
      assert.equal(out.ok, false, `Expected failure when tool stream cut after ${k}/${events.length} events`);
      assert.equal(out.toolCalls.length, 0);
    }

    const step = Math.max(1, Math.floor((fullBytes.length - 1) / 35));
    let cutsTested = 0;
    for (let b = 1; b < fullBytes.length; b += step) {
      cutsTested++;
      const out = await callHardenedTurn({
        serverUrl: server.url,
        scenario: 'EXHAUSTIVE_CUT',
        faultSpec: { payloadType: 'tool_use', cutAfterBytes: b, cleanClose: false },
        toolSuite: tools,
      });
      assert.equal(out.ok, false, `Expected failure at tool TCP byte cut ${b}/${fullBytes.length}`);
      assert.equal(out.toolCalls.length, 0);
    }
    assert.ok(cutsTested >= 30);
    assert.equal(tools.getStats().realSideEffects, 0);
  });

  test('Unbroken complete text & tool_use streams at full byte length pass cleanly (no false negatives)', async () => {
    const tools = createMockToolSuite();
    const txtEvents = buildCanonicalTextEvents();
    const txtFull = await callHardenedTurn({
      serverUrl: server.url,
      scenario: 'EXHAUSTIVE_CUT',
      faultSpec: { payloadType: 'text', cutAfterEventCount: txtEvents.length, cleanClose: true },
      toolSuite: tools,
    });
    assert.equal(txtFull.ok, true);
    assert.equal(txtFull.stopReason, 'end_turn');
    assert.ok(txtFull.savedFinalAnswer.includes('Root cause verified'));

    const toolEvents = buildCanonicalToolEvents();
    const toolFull = await callHardenedTurn({
      serverUrl: server.url,
      scenario: 'EXHAUSTIVE_CUT',
      faultSpec: { payloadType: 'tool_use', cutAfterEventCount: toolEvents.length, cleanClose: true },
      toolSuite: tools,
    });
    assert.equal(toolFull.ok, true);
    assert.equal(toolFull.stopReason, 'tool_use');
    assert.equal(toolFull.toolCalls.length, 1);
    assert.equal(toolFull.toolCalls[0].args.amount, 5000);
  });
});

// ============================================================================
// Suite 4: Multi-Tool Turn Partial Crash & WAL Torn-Write Recovery (4 tests)
// ============================================================================
describe('Suite 4 — Multi-Tool Partial Crash & Disk WAL Durability', () => {
  test('3-tool turn crashing on tool #2 resumes cleanly: #1 REPLAYED, #2 RECOVERED, #3 EXECUTED (1x each)', async () => {
    await withTempDir('multi-tool', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const tools = createMockToolSuite({ crashAfterExecOnce: true, crashOnToolName: 'charge_card', asyncLatencyMs: 2 });

      const turn1 = await callHardenedTurn({ serverUrl: server.url, scenario: 'MULTI_TOOL_TURN', attempt: 1, toolSuite: tools });
      assert.equal(turn1.ok, true);
      assert.equal(turn1.toolCalls.length, 3);

      // Attempt 1 executes tool #1 (DONE), executes tool #2 -> crashes before DONE, never reaches #3
      await assert.rejects(
        () => executeTurnToolsAsync({ runId: 'run_mt', attempt: 1, toolCalls: turn1.toolCalls, ledger: new DurableLedger(fp), toolSuite: tools }),
        SimulatedProcessCrashError
      );
      assert.deepEqual(tools.getStats().sideEffectsByTool, { create_ticket: 1, charge_card: 1 });

      // Cold restart from disk WAL and resume same turn
      const outcomes = await executeTurnToolsAsync({
        runId: 'run_mt',
        attempt: 1,
        toolCalls: turn1.toolCalls,
        ledger: new DurableLedger(fp),
        toolSuite: tools,
      });
      assert.equal(outcomes[0].action, 'REPLAYED_STORED_RESULT');
      assert.equal(outcomes[1].action, 'RECOVERED_IDEMPOTENT');
      assert.equal(outcomes[2].action, 'EXECUTED');
      assert.deepEqual(tools.getStats().sideEffectsByTool, {
        create_ticket: 1,
        charge_card: 1,
        reserve_seat: 1,
      });
    });
  });

  test('WAL trailing torn-write line is auto-recovered without losing prior fsync records', async () => {
    await withTempDir('torn-tail', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const l1 = new DurableLedger(fp);
      const execKey = buildExecutionKey('r_torn', 'toolu_1');
      const semKey = buildSemanticKey('r_torn', 'charge_card', { orderId: 'o_torn', amount: 100 });
      l1.markPending({ runId: 'r_torn', attempt: 1, toolCallId: 'toolu_1', executionKey: execKey, semanticKey: semKey, toolName: 'charge_card', args: { orderId: 'o_torn', amount: 100 }, kind: 'IDEMPOTENT_WRITE' });
      l1.markDone({ executionKey: execKey, semanticKey: semKey, result: { chargeId: 'ch_ok' } });

      // Simulate power loss mid-append on a subsequent record
      fs.appendFileSync(fp, '{"runId":"r_torn","executionKey":"r_torn:toolu_2","sta', 'utf8');

      const recovered = new DurableLedger(fp);
      assert.ok(recovered.recoveredTornTail !== null, 'Expected torn tail recovery metadata');
      const hit = recovered.findExisting(execKey, semKey);
      assert.equal(hit.record.state, 'DONE');
      assert.equal(hit.record.result.chargeId, 'ch_ok');

      // Re-opening after recovery must be clean with zero corrupt tail remaining
      const reopened = new DurableLedger(fp);
      assert.equal(reopened.recoveredTornTail, null);
    });
  });

  test('WAL mid-file corruption fails closed with LedgerCorruptionError (never silently swallowed)', async () => {
    await withTempDir('mid-corrupt', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const validLine1 = JSON.stringify({ runId: 'r1', executionKey: 'r1:t1', semanticKey: 's1', state: 'PENDING' });
      const corruptLine2 = '{"runId":"r1", BROKEN_MID_FILE';
      const validLine3 = JSON.stringify({ runId: 'r1', executionKey: 'r1:t1', semanticKey: 's1', state: 'DONE' });
      fs.writeFileSync(fp, `${validLine1}\n${corruptLine2}\n${validLine3}\n`, 'utf8');

      assert.throws(() => new DurableLedger(fp), (err) => {
        assert.ok(err instanceof LedgerCorruptionError);
        assert.equal(err.code, 'LEDGER_MIDFILE_CORRUPTION');
        assert.equal(err.lineNumber, 2);
        return true;
      });
    });
  });

  test('Ledger CAS rejects duplicate markPending on an already active key', async () => {
    await withTempDir('cas', async (dir) => {
      const l = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const rec = { runId: 'r_cas', attempt: 1, toolCallId: 't1', executionKey: 'r_cas:t1', semanticKey: 'sem:1', toolName: 'charge_card', args: {}, kind: 'IDEMPOTENT_WRITE' };
      l.markPending(rec);
      assert.throws(() => l.markPending(rec), /Ledger CAS violation/);
    });
  });
});

// ============================================================================
// Suite 5: Async Concurrency Race Conditions (3 tests)
// ============================================================================
describe('Suite 5 — Async Concurrency & Race Condition Protection', () => {
  test('5 concurrent workers racing on same executionKey execute side effect exactly 1x', async () => {
    await withTempDir('race-exec', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const tools = createMockToolSuite({ asyncLatencyMs: 12 });
      const call = { id: 'toolu_race_1', name: 'charge_card', args: { orderId: 'ord_race_1', amount: 9900 } };

      const outcomes = await Promise.all(
        Array.from({ length: 5 }, () =>
          executeToolWithLedgerAsync({ runId: 'run_race_exec', attempt: 1, call, ledger, toolSuite: tools })
        )
      );

      assert.equal(tools.getStats().realSideEffects, 1);
      assert.equal(outcomes.filter((o) => o.action === 'EXECUTED').length, 1);
      assert.equal(outcomes.filter((o) => o.action === 'REPLAYED_STORED_RESULT').length, 4);
    });
  });

  test('5 concurrent workers racing with 5 DIFFERENT tool_call_ids on same semanticKey execute exactly 1x', async () => {
    await withTempDir('race-sem', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const tools = createMockToolSuite({ asyncLatencyMs: 12 });

      const outcomes = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          executeToolWithLedgerAsync({
            runId: 'run_race_sem',
            attempt: idx + 1,
            call: { id: `toolu_distinct_${idx}`, name: 'charge_card', args: { orderId: 'ord_race_2', amount: 8800 } },
            ledger,
            toolSuite: tools,
          })
        )
      );

      assert.equal(tools.getStats().realSideEffects, 1);
      assert.equal(outcomes.filter((o) => o.action === 'EXECUTED').length, 1);
      assert.equal(outcomes.filter((o) => o.action === 'REPLAYED_STORED_RESULT' && o.matchedBy === 'semantic_key').length, 4);
    });
  });

  test('5 concurrent workers racing on UNSAFE_WRITE email execute exactly 1x (zero duplicate emails)', async () => {
    await withTempDir('race-unsafe', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const tools = createMockToolSuite({ asyncLatencyMs: 12 });

      const outcomes = await Promise.all(
        Array.from({ length: 5 }, (_, idx) =>
          executeToolWithLedgerAsync({
            runId: 'run_race_email',
            attempt: idx + 1,
            call: { id: `toolu_em_${idx}`, name: 'send_receipt_email', args: { orderId: 'ord_race_3', to: 'race@example.com' } },
            ledger,
            toolSuite: tools,
          })
        )
      );

      assert.equal(tools.getStats().realSideEffects, 1);
      assert.equal(outcomes.filter((o) => o.action === 'EXECUTED').length, 1);
      assert.equal(outcomes.filter((o) => o.action === 'REPLAYED_STORED_RESULT').length, 4);
    });
  });
});

// ============================================================================
// Suite 6: Seeded 100-Run Chaos Fuzzing (1 stress suite, 100 episodes incl. Compound Faults)
// ============================================================================
describe('Suite 6 — Seeded 100-Run Monte Carlo Chaos Fuzzing (incl. Compound Faults)', () => {
  test('Hardened achieves 0/100 invariant violations across 100 randomized & compound fault episodes (seed=42)', async () => {
    const fuzz = await runSeededChaosFuzz({ serverUrl: server.url, runs: 100, seed: 42 });
    assert.equal(fuzz.runs, 100);
    assert.ok(fuzz.categoryCounts.compoundFault >= 10, `Expected >=10 compound fault episodes, got ${fuzz.categoryCounts.compoundFault}`);
    assert.ok(
      fuzz.naiveViolations.totalViolatingRuns >= 60,
      `Expected Naive to fail broadly under chaos fuzzing, got ${fuzz.naiveViolations.totalViolatingRuns}/100`
    );
    assert.equal(fuzz.hardenedViolations.totalViolatingRuns, 0);
    assert.equal(fuzz.hardenedViolations.falseFinalSaves, 0);
    assert.equal(fuzz.hardenedViolations.partialToolExecutions, 0);
    assert.equal(fuzz.hardenedViolations.duplicateSideEffects, 0);
    assert.equal(fuzz.hardenedViolations.unhandledOrphanEffects, 0);
    assert.equal(fuzz.hardenedViolations.corruptedOutputs, 0);
  });
});

// ============================================================================
// Suite 7: Senior Code-Review Regression Suite (10 targeted tests)
// ============================================================================
describe('Suite 7 — Senior Code-Review Regressions (Nested Key, Saga Atomicity, Stop Contracts, CRLF, Eager Cut)', () => {
  test('Review #1: buildSemanticKey recursively canonicalizes nested objects without dropping inner keys', () => {
    const k1 = buildSemanticKey('run_1', 'charge_card', { order: { id: 1, amount: 5000 }, meta: { b: 2, a: 1 } });
    const k2 = buildSemanticKey('run_1', 'charge_card', { order: { id: 2, amount: 9999 }, meta: { b: 2, a: 1 } });
    const k1Reordered = buildSemanticKey('run_1', 'charge_card', { meta: { a: 1, b: 2 }, order: { amount: 5000, id: 1 } });
    assert.notEqual(k1, k2, 'Distinct nested order IDs must NEVER collide');
    assert.equal(k1, k1Reordered, 'Identical nested structures with different key order must produce same semanticKey');
  });

  test('Review #2a: Saga pre-flight check prevents partial rollback when Attempt 1 mixes compensable + non-compensable tools', async () => {
    await withTempDir('saga-preflight', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const tools = createMockToolSuite();

      // Attempt 1 commits BOTH a compensable seat reservation AND an irreversible email
      executeToolWithLedger({
        runId: 'run_saga',
        attempt: 1,
        call: { id: 't_seat_1', name: 'reserve_seat', args: { tripId: 'trip_s', seat: 'A1' } },
        ledger,
        toolSuite: tools,
      });
      executeToolWithLedger({
        runId: 'run_saga',
        attempt: 1,
        call: { id: 't_email_1', name: 'send_receipt_email', args: { orderId: 'ord_s', to: 's@example.com' } },
        ledger,
        toolSuite: tools,
      });

      // Attempt 2 requests divergent seat B2 under compensate policy -> must fail closed with ZERO compensations run
      const res2 = executeToolWithLedger({
        runId: 'run_saga',
        attempt: 2,
        call: { id: 't_seat_2', name: 'reserve_seat', args: { tripId: 'trip_s', seat: 'B2' } },
        ledger,
        toolSuite: tools,
        divergentPolicy: 'compensate',
      });
      assert.equal(res2.action, 'HALTED_NON_COMPENSABLE_DIVERGENCE');
      assert.equal(tools.getStats().compensations.length, 0, 'Must NOT partially cancel seat A1 before halting');
      assert.deepEqual(tools.getStats().activeReservations, ['trip_s:A1']);
    });
  });

  test('Review #2b: Concurrent divergent retries under compensate serialize via runId lock (0 double compensations)', async () => {
    await withTempDir('saga-race', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const tools = createMockToolSuite({ asyncLatencyMs: 10 });
      await executeToolWithLedgerAsync({
        runId: 'run_sagarace',
        attempt: 1,
        call: { id: 't_a1', name: 'reserve_seat', args: { tripId: 'trip_sr', seat: 'A1' } },
        ledger,
        toolSuite: tools,
      });

      const [r1, r2] = await Promise.all([
        executeToolWithLedgerAsync({
          runId: 'run_sagarace',
          attempt: 2,
          call: { id: 't_b2_w1', name: 'reserve_seat', args: { tripId: 'trip_sr', seat: 'B2' } },
          ledger,
          toolSuite: tools,
          divergentPolicy: 'compensate',
        }),
        executeToolWithLedgerAsync({
          runId: 'run_sagarace',
          attempt: 2,
          call: { id: 't_b2_w2', name: 'reserve_seat', args: { tripId: 'trip_sr', seat: 'B2' } },
          ledger,
          toolSuite: tools,
          divergentPolicy: 'compensate',
        }),
      ]);

      assert.equal(tools.getStats().compensations.length, 1, 'Seat A1 must be compensated at most once');
      assert.deepEqual(tools.getStats().activeReservations, ['trip_sr:B2']);
      assert.equal([r1.action, r2.action].filter((a) => a === 'COMPENSATED_AND_EXECUTED').length, 1);
      assert.equal([r1.action, r2.action].filter((a) => a === 'REPLAYED_STORED_RESULT').length, 1);
    });
  });

  test('Review #3a: stop_reason=max_tokens is NEVER COMPLETE and blocks tool execution', async () => {
    const res = makeSseRes([
      'id: m1\ndata: {"type":"message_start","message":{"model":"mock"}}\n\n',
      'id: m2\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tm1","name":"charge_card","input":{}}}\n\n',
      'id: m3\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"orderId\\":\\"o1\\",\\"amount\\":100}"}}\n\n',
      'id: m4\ndata: {"type":"content_block_stop","index":0}\n\n',
      'id: m5\ndata: {"type":"message_delta","delta":{"stop_reason":"max_tokens"}}\n\n',
      'id: m6\ndata: {"type":"message_stop"}\n\n',
    ]);
    const out = await consumeHardenedStream(res, createMockToolSuite());
    assert.equal(out.ok, false);
    assert.equal(out.status, 'TRUNCATED_MAX_TOKENS');
    assert.equal(out.code, 'STOP_REASON_MAX_TOKENS');
    assert.equal(out.toolCalls.length, 0);
    assert.equal(out.savedFinalAnswer, null);
  });

  test('Review #3b: stop_reason=refusal returns REFUSED and never saves final answer', async () => {
    const res = makeSseRes([
      'id: r1\ndata: {"type":"message_start","message":{"model":"mock"}}\n\n',
      'id: r2\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Cannot comply"}}\n\n',
      'id: r3\ndata: {"type":"message_delta","delta":{"stop_reason":"refusal"}}\n\n',
      'id: r4\ndata: {"type":"message_stop"}\n\n',
    ]);
    const out = await consumeHardenedStream(res, createMockToolSuite());
    assert.equal(out.ok, false);
    assert.equal(out.status, 'REFUSED');
    assert.equal(out.savedFinalAnswer, null);
  });

  test('Review #3c: stop_reason <-> tool_use mismatch (empty tool_use / end_turn with tool_use) is rejected', async () => {
    const emptyToolRes = makeSseRes([
      'id: x1\ndata: {"type":"message_start","message":{"model":"mock"}}\n\n',
      'id: x2\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
      'id: x3\ndata: {"type":"message_stop"}\n\n',
    ]);
    const out1 = await consumeHardenedStream(emptyToolRes, createMockToolSuite());
    assert.equal(out1.ok, false);
    assert.equal(out1.code, 'EMPTY_TOOL_USE_TURN');

    const mismatchRes = makeSseRes([
      'id: y1\ndata: {"type":"message_start","message":{"model":"mock"}}\n\n',
      'id: y2\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"ty1","name":"charge_card","input":{}}}\n\n',
      'id: y3\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"orderId\\":\\"o1\\",\\"amount\\":100}"}}\n\n',
      'id: y4\ndata: {"type":"content_block_stop","index":0}\n\n',
      'id: y5\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
      'id: y6\ndata: {"type":"message_stop"}\n\n',
    ]);
    const out2 = await consumeHardenedStream(mismatchRes, createMockToolSuite());
    assert.equal(out2.ok, false);
    assert.equal(out2.code, 'STOP_REASON_TOOL_MISMATCH');
  });

  test('Review #4: DeterministicToolError marks ledger FAILED (not stuck PENDING), allowing corrected retry', async () => {
    await withTempDir('det-fail', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const tools = createMockToolSuite({ deterministicDeclineOrderIds: ['ord_bad'] });

      // Attempt 1 deterministically rejected before any side effect
      const r1 = executeToolWithLedger({
        runId: 'run_det',
        attempt: 1,
        call: { id: 't_bad', name: 'charge_card', args: { orderId: 'ord_bad', amount: 5000 } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(r1.action, 'FAILED_DETERMINISTIC');
      assert.equal(tools.getStats().realSideEffects, 0);

      // Same semanticKey can be retried after card issue resolved because state is FAILED (not PENDING)
      const toolsFixed = createMockToolSuite();
      const r2 = executeToolWithLedger({
        runId: 'run_det',
        attempt: 2,
        call: { id: 't_bad', name: 'charge_card', args: { orderId: 'ord_bad', amount: 5000 } },
        ledger,
        toolSuite: toolsFixed,
      });
      assert.equal(r2.action, 'EXECUTED');
      assert.equal(toolsFixed.getStats().realSideEffects, 1);
    });
  });

  test('Review #5a: CRLF (\\r\\n\\r\\n) SSE framing preserves leading whitespace in text deltas', async () => {
    const out = await callHardenedTurn({
      serverUrl: server.url,
      scenario: 'CRLF_SSE',
      toolSuite: createMockToolSuite(),
    });
    assert.equal(out.ok, true);
    assert.equal(out.text, '  leading space preserved in CRLF stream.');
  });

  test('Review #5b: Non-200 HTTP response (503) returns typed HTTP_ERROR instead of attempting SSE parse', async () => {
    const out = await callHardenedTurn({
      serverUrl: server.url,
      scenario: 'HTTP_ERROR_503',
      toolSuite: createMockToolSuite(),
    });
    assert.equal(out.ok, false);
    assert.equal(out.status, 'HTTP_ERROR');
    assert.equal(out.code, 'HTTP_503');
    assert.equal(out.httpStatus, 503);
  });

  test('Review #8: Eager mid-stream tool execution before message_stop fails on Naive but executes 0x on Hardened', async () => {
    const naiveTools = createMockToolSuite();
    await runNaiveSingleTurn({
      serverUrl: server.url,
      scenario: 'EAGER_DISPATCH_MID_CUT',
      toolSuite: naiveTools,
      eagerExecute: true,
    });
    assert.equal(naiveTools.getStats().realSideEffects, 1, 'Naive eager runner wrongly executed Tool #1 before message_stop');

    const hardTools = createMockToolSuite();
    const hardOut = await callHardenedTurn({
      serverUrl: server.url,
      scenario: 'EAGER_DISPATCH_MID_CUT',
      toolSuite: hardTools,
    });
    assert.equal(hardOut.ok, false);
    assert.equal(hardOut.toolCalls.length, 0);
    assert.equal(hardTools.getStats().realSideEffects, 0);
  });
});

// ============================================================================
// Suite 8: IDEMPOTENCY_CONFLICT & Cross-Key Protection (P1 Fix)
// ============================================================================
describe('Suite 8 — IDEMPOTENCY_CONFLICT (Payload Mismatch across DONE / PENDING / UNKNOWN / FAILED)', () => {
  test('Same executionKey + same tool + identical args (and reordered JSON keys incl. nested) replays cleanly', async () => {
    await withTempDir('idem-ok', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const tools = createMockToolSuite();

      const r1 = executeToolWithLedger({
        runId: 'run_ok',
        attempt: 1,
        call: { id: 'call_X', name: 'charge_card', args: { orderId: 'A', amount: 100, meta: { b: 2, a: 1 } } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(r1.action, 'EXECUTED');

      // Exact same args
      const r2 = executeToolWithLedger({
        runId: 'run_ok',
        attempt: 2,
        call: { id: 'call_X', name: 'charge_card', args: { orderId: 'A', amount: 100, meta: { b: 2, a: 1 } } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(r2.action, 'REPLAYED_STORED_RESULT');
      assert.equal(r2.ok, true);

      // Same args with reordered top-level & nested JSON keys
      const r3 = executeToolWithLedger({
        runId: 'run_ok',
        attempt: 3,
        call: { id: 'call_X', name: 'charge_card', args: { meta: { a: 1, b: 2 }, amount: 100, orderId: 'A' } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(r3.action, 'REPLAYED_STORED_RESULT');
      assert.equal(r3.ok, true);
      assert.equal(tools.getStats().realSideEffects, 1);
    });
  });

  test('DONE state: same executionKey with different orderId / amount / tool / nested value returns IDEMPOTENCY_CONFLICT', async () => {
    await withTempDir('idem-done-conflict', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const ledger = new DurableLedger(fp);
      const tools = createMockToolSuite();

      const first = executeToolWithLedger({
        runId: 'run_c',
        attempt: 1,
        call: { id: 'call_X', name: 'charge_card', args: { orderId: 'A', amount: 100, meta: { region: 'kr' } } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(first.action, 'EXECUTED');
      const walBefore = fs.readFileSync(fp, 'utf8');

      const conflictingCalls = [
        { label: 'different orderId', call: { id: 'call_X', name: 'charge_card', args: { orderId: 'B', amount: 100, meta: { region: 'kr' } } } },
        { label: 'different amount', call: { id: 'call_X', name: 'charge_card', args: { orderId: 'A', amount: 200, meta: { region: 'kr' } } } },
        { label: 'different tool', call: { id: 'call_X', name: 'reserve_seat', args: { tripId: 'T1', seat: 'A1' } } },
        { label: 'nested value changed', call: { id: 'call_X', name: 'charge_card', args: { orderId: 'A', amount: 100, meta: { region: 'us' } } } },
      ];

      for (const { label, call } of conflictingCalls) {
        for (const divergentPolicy of ['replay-first', 'halt', 'compensate']) {
          const out = executeToolWithLedger({
            runId: 'run_c',
            attempt: 2,
            call,
            ledger,
            toolSuite: tools,
            divergentPolicy,
          });
          assert.equal(out.action, 'IDEMPOTENCY_CONFLICT', `Expected IDEMPOTENCY_CONFLICT for ${label} (policy=${divergentPolicy}), got ${out.action}`);
          assert.equal(out.ok, false);
          assert.equal(out.result, undefined);
        }
      }

      // Must NOT re-execute external tool or overwrite existing WAL record
      assert.equal(tools.getStats().realSideEffects, 1);
      assert.equal(fs.readFileSync(fp, 'utf8'), walBefore);
    });
  });

  test('PENDING state: same executionKey with conflicting payload returns IDEMPOTENCY_CONFLICT without recovery or overwrite', async () => {
    await withTempDir('idem-pending-conflict', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const tools = createMockToolSuite({ crashAfterExecOnce: true });

      assert.throws(
        () =>
          executeToolWithLedger({
            runId: 'run_p',
            attempt: 1,
            call: { id: 'call_P', name: 'charge_card', args: { orderId: 'A', amount: 100 } },
            ledger: new DurableLedger(fp),
            toolSuite: tools,
          }),
        SimulatedProcessCrashError
      );
      const walAfterCrash = fs.readFileSync(fp, 'utf8');

      // Attempt 2 reuses call_P with Order B (200) -> must conflict, NOT recover Order A!
      const ledger2 = new DurableLedger(fp);
      const conflict = executeToolWithLedger({
        runId: 'run_p',
        attempt: 2,
        call: { id: 'call_P', name: 'charge_card', args: { orderId: 'B', amount: 200 } },
        ledger: ledger2,
        toolSuite: tools,
      });
      assert.equal(conflict.action, 'IDEMPOTENCY_CONFLICT');
      assert.equal(conflict.ok, false);
      assert.equal(tools.getStats().realSideEffects, 1);
      assert.equal(fs.readFileSync(fp, 'utf8'), walAfterCrash);
    });
  });

  test('UNKNOWN state: same executionKey with conflicting payload returns IDEMPOTENCY_CONFLICT without overwriting UNKNOWN record', async () => {
    await withTempDir('idem-unknown-conflict', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const tools = createMockToolSuite({ crashAfterExecOnce: true });

      assert.throws(
        () =>
          executeToolWithLedger({
            runId: 'run_u',
            attempt: 1,
            call: { id: 'call_U', name: 'send_receipt_email', args: { orderId: 'A', to: 'a@example.com' } },
            ledger: new DurableLedger(fp),
            toolSuite: tools,
          }),
        SimulatedProcessCrashError
      );

      // Transition to UNKNOWN via matching retry
      const l2 = new DurableLedger(fp);
      const halted = executeToolWithLedger({
        runId: 'run_u',
        attempt: 2,
        call: { id: 'call_U', name: 'send_receipt_email', args: { orderId: 'A', to: 'a@example.com' } },
        ledger: l2,
        toolSuite: tools,
      });
      assert.equal(halted.action, 'UNKNOWN_OUTCOME_HALT');
      const walWhenUnknown = fs.readFileSync(fp, 'utf8');

      // Now reuse call_U with DIFFERENT recipient/order -> IDEMPOTENCY_CONFLICT
      const conflict = executeToolWithLedger({
        runId: 'run_u',
        attempt: 3,
        call: { id: 'call_U', name: 'send_receipt_email', args: { orderId: 'B', to: 'b@example.com' } },
        ledger: l2,
        toolSuite: tools,
      });
      assert.equal(conflict.action, 'IDEMPOTENCY_CONFLICT');
      assert.equal(conflict.ok, false);
      assert.equal(tools.getStats().realSideEffects, 1);
      assert.equal(fs.readFileSync(fp, 'utf8'), walWhenUnknown);
    });
  });

  test('Different executionKey + identical business request replays via semanticKey; cross-key split returns IDEMPOTENCY_CONFLICT', async () => {
    await withTempDir('idem-cross-key', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const tools = createMockToolSuite();

      // Commit Order A under call_A, and Order B under call_B
      executeToolWithLedger({
        runId: 'run_x',
        attempt: 1,
        call: { id: 'call_A', name: 'charge_card', args: { orderId: 'A', amount: 100 } },
        ledger,
        toolSuite: tools,
      });
      executeToolWithLedger({
        runId: 'run_x',
        attempt: 1,
        call: { id: 'call_B', name: 'charge_card', args: { orderId: 'B', amount: 200 } },
        ledger,
        toolSuite: tools,
      });

      // Different ID + identical business request to Order A -> clean semantic_key replay
      const replay = executeToolWithLedger({
        runId: 'run_x',
        attempt: 2,
        call: { id: 'call_A_NEW', name: 'charge_card', args: { orderId: 'A', amount: 100 } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(replay.action, 'REPLAYED_STORED_RESULT');
      assert.equal(replay.matchedBy, 'semantic_key');

      // Cross-key collision: executionKey=call_A (points to A) + semanticKey of Order B (points to B)!
      const splitConflict = executeToolWithLedger({
        runId: 'run_x',
        attempt: 2,
        call: { id: 'call_A', name: 'charge_card', args: { orderId: 'B', amount: 200 } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(splitConflict.action, 'IDEMPOTENCY_CONFLICT');
      assert.equal(splitConflict.ok, false);
      assert.equal(tools.getStats().realSideEffects, 2);
    });
  });

  test('FAILED state policy: same executionKey with DIFFERENT payload is rejected as IDEMPOTENCY_CONFLICT; new executionKey with corrected args succeeds', async () => {
    await withTempDir('idem-failed-policy', async (dir) => {
      const ledger = new DurableLedger(path.join(dir, 'ledger.jsonl'));
      const tools = createMockToolSuite({ deterministicDeclineOrderIds: ['ord_bad'] });

      const failed = executeToolWithLedger({
        runId: 'run_fp',
        attempt: 1,
        call: { id: 'call_F', name: 'charge_card', args: { orderId: 'ord_bad', amount: 100 } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(failed.action, 'FAILED_DETERMINISTIC');

      // Reusing the SAME call_F for a different order/amount violates executionKey immutability -> conflict
      const badReuse = executeToolWithLedger({
        runId: 'run_fp',
        attempt: 2,
        call: { id: 'call_F', name: 'charge_card', args: { orderId: 'ord_good', amount: 200 } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(badReuse.action, 'IDEMPOTENCY_CONFLICT');
      assert.equal(badReuse.ok, false);
      assert.equal(tools.getStats().realSideEffects, 0);

      // Corrected retry with a NEW tool_call_id succeeds cleanly
      const goodRetry = executeToolWithLedger({
        runId: 'run_fp',
        attempt: 2,
        call: { id: 'call_F_FIXED', name: 'charge_card', args: { orderId: 'ord_good', amount: 200 } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(goodRetry.action, 'EXECUTED');
      assert.equal(tools.getStats().realSideEffects, 1);
    });
  });

  test('Async executor also enforces IDEMPOTENCY_CONFLICT without re-executing or mutating WAL', async () => {
    await withTempDir('idem-async-conflict', async (dir) => {
      const fp = path.join(dir, 'ledger.jsonl');
      const ledger = new DurableLedger(fp);
      const tools = createMockToolSuite({ asyncLatencyMs: 2 });

      await executeToolWithLedgerAsync({
        runId: 'run_ac',
        attempt: 1,
        call: { id: 'call_AC', name: 'charge_card', args: { orderId: 'A', amount: 100 } },
        ledger,
        toolSuite: tools,
      });
      const walBefore = fs.readFileSync(fp, 'utf8');

      const conflict = await executeToolWithLedgerAsync({
        runId: 'run_ac',
        attempt: 2,
        call: { id: 'call_AC', name: 'charge_card', args: { orderId: 'B', amount: 200 } },
        ledger,
        toolSuite: tools,
      });
      assert.equal(conflict.action, 'IDEMPOTENCY_CONFLICT');
      assert.equal(conflict.ok, false);
      assert.equal(tools.getStats().realSideEffects, 1);
      assert.equal(fs.readFileSync(fp, 'utf8'), walBefore);
    });
  });
});

// ============================================================================
// Baseline Limitation (NOT a safety pass): JSONL DurableLedger Multi-Instance Split
// Explicitly reproduces why in-memory Map + JSONL fails across 2 instances (motivates SqliteLedger in Commit 3)
// ============================================================================
describe('Baseline Limitation — JSONL DurableLedger Multi-Instance Split (Known Failure Mode)', () => {
  test('[Known Limitation Baseline] Two pre-created DurableLedger instances on the same JSONL file double-send UNSAFE_WRITE email (2x)', async () => {
    await withTempDir('jsonl-2inst', async (dir) => {
      const fp = path.join(dir, 'shared.jsonl');
      // Both instances load initial empty file into separate in-memory Maps
      const ledgerA = new DurableLedger(fp);
      const ledgerB = new DurableLedger(fp);
      const tools = createMockToolSuite();
      const emailCall = {
        id: 'toolu_email_dup',
        name: 'send_receipt_email',
        args: { orderId: 'ord_dup_email', to: 'user@example.com' },
      };

      const outA = executeToolWithLedger({ runId: 'run_2inst', attempt: 1, call: emailCall, ledger: ledgerA, toolSuite: tools });
      const outB = executeToolWithLedger({ runId: 'run_2inst', attempt: 1, call: emailCall, ledger: ledgerB, toolSuite: tools });

      // Documents the exact failure mode of JSONL + in-memory index: BOTH instances execute!
      assert.equal(outA.action, 'EXECUTED');
      assert.equal(outB.action, 'EXECUTED');
      assert.equal(tools.getStats().realSideEffects, 2, 'Expected JSONL 2-instance baseline to demonstrate 2x duplicate email');
    });
  });
});
