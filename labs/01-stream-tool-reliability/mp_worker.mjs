import { buildExecutionKey, buildSemanticKey, canonicalizeJson, DurableLedger } from './ledger.mjs';
import { SqliteLedger } from './sqlite_ledger.mjs';

const TOOL_KINDS = {
  charge_card: 'IDEMPOTENT_WRITE',
  send_receipt_email: 'UNSAFE_WRITE',
};

function businessTargetFor(toolName, args) {
  if (toolName === 'charge_card') return { orderId: args.orderId, amount: args.amount };
  if (toolName === 'send_receipt_email') return { orderId: args.orderId, to: args.to };
  return args;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function invokeExternalHttpTool({ toolServerUrl, toolName, args, idempotencyKey }) {
  const headers = { 'content-type': 'application/json' };
  if (idempotencyKey) headers['x-idempotency-key'] = idempotencyKey;
  const res = await fetch(`${toolServerUrl}/tools/${toolName}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ args, workerPid: process.pid }),
  });
  if (!res.ok) {
    throw new Error(`HTTP tool server error ${res.status}`);
  }
  return res.json();
}

/**
 * Deterministic crash hook: notifies parent that this OS process has reached the exact crash point
 * and pauses indefinitely until parent terminates this child with an untrapable hard kill.
 */
function waitForHardKill(point, detail = {}) {
  if (typeof process.send === 'function') {
    process.send({ type: 'AT_CRASH_POINT', point, pid: process.pid, detail });
  }
  return new Promise(() => {
    // Intentionally never resolves; parent hard-kills this OS process deterministically.
  });
}

async function runWithJsonlLedger(ledger, cfg) {
  const { runId, attempt = 1, call, toolServerUrl, crashPoint = null } = cfg;
  const kind = TOOL_KINDS[call.name];
  const executionKey = buildExecutionKey(runId, call.id);
  const semanticKey = buildSemanticKey(runId, call.name, businessTargetFor(call.name, call.args));
  const canonicalReq = `${call.name}:${canonicalizeJson(call.args)}`;

  const { execRecord, semRecord } = ledger.findByKeys(executionKey, semanticKey);
  if (execRecord && semRecord && execRecord.executionKey !== semRecord.executionKey) {
    return { action: 'IDEMPOTENCY_CONFLICT', ok: false, reason: 'CROSS_KEY_SPLIT' };
  }
  if (execRecord && `${execRecord.toolName}:${canonicalizeJson(execRecord.args)}` !== canonicalReq) {
    return { action: 'IDEMPOTENCY_CONFLICT', ok: false, reason: 'PAYLOAD_MISMATCH' };
  }
  if (!execRecord && semRecord && semRecord.state !== 'FAILED' && `${semRecord.toolName}:${canonicalizeJson(semRecord.args)}` !== canonicalReq) {
    return { action: 'IDEMPOTENCY_CONFLICT', ok: false, reason: 'SEMANTIC_PAYLOAD_MISMATCH' };
  }

  const hit = execRecord
    ? { matchedBy: 'execution_key', record: execRecord }
    : semRecord
      ? { matchedBy: 'semantic_key', record: semRecord }
      : null;

  if (hit && hit.record.state === 'DONE') {
    return { action: 'REPLAYED_STORED_RESULT', ok: true, matchedBy: hit.matchedBy, result: hit.record.result };
  }
  if (hit && (hit.record.state === 'PENDING' || hit.record.state === 'UNKNOWN')) {
    if (kind === 'IDEMPOTENT_WRITE') {
      const resp = await invokeExternalHttpTool({
        toolServerUrl,
        toolName: call.name,
        args: call.args,
        idempotencyKey: hit.record.semanticKey || executionKey,
      });
      ledger.markDone({ executionKey: hit.record.executionKey, semanticKey: hit.record.semanticKey, result: resp.result });
      return { action: 'RECOVERED_IDEMPOTENT', ok: true, matchedBy: hit.matchedBy, result: resp.result };
    }
    ledger.markUnknown({ executionKey: hit.record.executionKey, semanticKey: hit.record.semanticKey, reason: 'Non-idempotent PENDING' });
    return { action: 'UNKNOWN_OUTCOME_HALT', ok: false, matchedBy: hit.matchedBy, requiresReconciliation: true };
  }

  ledger.markPending({
    runId,
    attempt,
    toolCallId: call.id,
    executionKey,
    semanticKey,
    toolName: call.name,
    args: call.args,
    kind,
  });

  if (crashPoint === 'A_AFTER_PENDING_BEFORE_HTTP') {
    await waitForHardKill('A_AFTER_PENDING_BEFORE_HTTP', { executionKey });
  }

  const resp = await invokeExternalHttpTool({
    toolServerUrl,
    toolName: call.name,
    args: call.args,
    idempotencyKey: kind === 'IDEMPOTENT_WRITE' ? semanticKey : undefined,
  });

  if (
    crashPoint === 'B_AFTER_HTTP_BEFORE_DONE' ||
    (crashPoint === 'B_AFTER_HTTP_BEFORE_DONE_FRESH_ONLY' && !hit)
  ) {
    await waitForHardKill('B_AFTER_HTTP_BEFORE_DONE', { executionKey, result: resp.result });
  }

  ledger.markDone({ executionKey, semanticKey, result: resp.result });

  if (crashPoint === 'C_AFTER_DONE_BEFORE_MODEL_DELIVERY') {
    await waitForHardKill('C_AFTER_DONE_BEFORE_MODEL_DELIVERY', { executionKey, result: resp.result });
  }

  return { action: 'EXECUTED', ok: true, result: resp.result };
}

async function runWithSqliteLedger(ledger, cfg) {
  const { runId, attempt = 1, call, toolServerUrl, crashPoint = null, maxWaitAttempts = 80, waitPollMs = 15 } = cfg;
  const kind = TOOL_KINDS[call.name];
  const executionKey = buildExecutionKey(runId, call.id);
  const semanticKey = buildSemanticKey(runId, call.name, businessTargetFor(call.name, call.args));

  for (let poll = 0; poll <= maxWaitAttempts; poll++) {
    const claimed = ledger.claimExecution({
      runId,
      attempt,
      toolCallId: call.id,
      executionKey,
      semanticKey,
      toolName: call.name,
      args: call.args,
      kind,
      ownerPid: process.pid,
    });

    if (claimed.decision === 'IDEMPOTENCY_CONFLICT') {
      return { action: 'IDEMPOTENCY_CONFLICT', ok: false, reason: claimed.reason, matchedBy: claimed.matchedBy };
    }
    if (claimed.decision === 'REPLAYED_STORED_RESULT') {
      return { action: 'REPLAYED_STORED_RESULT', ok: true, matchedBy: claimed.matchedBy, result: claimed.record.result };
    }
    if (claimed.decision === 'UNKNOWN_OUTCOME_HALT') {
      return {
        action: 'UNKNOWN_OUTCOME_HALT',
        ok: false,
        matchedBy: claimed.matchedBy,
        reason: claimed.reason,
        requiresReconciliation: true,
      };
    }
    if (claimed.decision === 'IN_FLIGHT_WAIT') {
      await sleep(waitPollMs);
      continue;
    }

    // CLAIM_FRESH or RECOVER_IDEMPOTENT — SQLite write transaction is ALREADY committed & released!
    if (crashPoint === 'A_AFTER_PENDING_BEFORE_HTTP') {
      await waitForHardKill('A_AFTER_PENDING_BEFORE_HTTP', { executionKey: claimed.executionKey });
    }

    const resp = await invokeExternalHttpTool({
      toolServerUrl,
      toolName: call.name,
      args: call.args,
      idempotencyKey: kind === 'IDEMPOTENT_WRITE' ? claimed.idempotencyKey : undefined,
    });

    if (
      crashPoint === 'B_AFTER_HTTP_BEFORE_DONE' ||
      (crashPoint === 'B_AFTER_HTTP_BEFORE_DONE_FRESH_ONLY' && claimed.decision === 'CLAIM_FRESH')
    ) {
      await waitForHardKill('B_AFTER_HTTP_BEFORE_DONE', { executionKey: claimed.executionKey, result: resp.result });
    }

    ledger.completePending({
      executionKey: claimed.executionKey,
      ownerPid: process.pid,
      result: resp.result,
    });

    if (crashPoint === 'C_AFTER_DONE_BEFORE_MODEL_DELIVERY') {
      await waitForHardKill('C_AFTER_DONE_BEFORE_MODEL_DELIVERY', { executionKey: claimed.executionKey, result: resp.result });
    }

    return {
      action: claimed.decision === 'RECOVER_IDEMPOTENT' ? 'RECOVERED_IDEMPOTENT' : 'EXECUTED',
      ok: true,
      matchedBy: claimed.matchedBy || null,
      result: resp.result,
    };
  }

  return { action: 'IN_FLIGHT_TIMEOUT_HALT', ok: false, requiresReconciliation: true };
}

let activeLedger = null;
let workerCfg = null;

process.on('message', async (msg) => {
  if (!msg) return;

  if (msg.type === 'INIT') {
    workerCfg = msg.config;
    try {
      activeLedger =
        workerCfg.ledgerBackend === 'sqlite'
          ? new SqliteLedger(workerCfg.ledgerPath)
          : new DurableLedger(workerCfg.ledgerPath);
      process.send({ type: 'READY', workerId: workerCfg.workerId, pid: process.pid });
    } catch (err) {
      process.send({ type: 'ERROR', workerId: workerCfg?.workerId, error: err.message });
      process.exit(1);
    }
    return;
  }

  if (msg.type === 'GO') {
    const started = Date.now();
    try {
      const outcome =
        workerCfg.ledgerBackend === 'sqlite'
          ? await runWithSqliteLedger(activeLedger, workerCfg)
          : await runWithJsonlLedger(activeLedger, workerCfg);
      const durationMs = Date.now() - started;
      if (activeLedger && typeof activeLedger.close === 'function') {
        activeLedger.close();
      }
      process.send({ type: 'DONE', workerId: workerCfg.workerId, pid: process.pid, durationMs, outcome });
      process.exit(0);
    } catch (err) {
      if (activeLedger && typeof activeLedger.close === 'function') {
        activeLedger.close();
      }
      process.send({ type: 'ERROR', workerId: workerCfg.workerId, pid: process.pid, error: err.message });
      process.exit(1);
    }
  }
});
