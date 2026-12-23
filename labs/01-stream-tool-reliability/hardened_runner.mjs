import { buildExecutionKey, buildSemanticKey, canonicalizeJson } from './ledger.mjs';
import { DeterministicToolError, ToolKind } from './mock_tools.mjs';

export const VALID_STOP_REASONS = new Set([
  'end_turn',
  'max_tokens',
  'stop_sequence',
  'tool_use',
  'pause_turn',
  'refusal',
]);

export const COMPLETE_TEXT_STOP_REASONS = new Set(['end_turn', 'stop_sequence']);
export const TOOL_EXEC_STOP_REASONS = new Set(['tool_use']);

function makeFailureResult({ status, code, reason = null, text, stopReason, sawMessageStop, duplicatesDropped, httpStatus = null }) {
  return {
    ok: false,
    status,
    code,
    ...(reason ? { reason } : {}),
    ...(httpStatus != null ? { httpStatus } : {}),
    text,
    stopReason,
    sawMessageStop,
    duplicatesDropped,
    toolCalls: [],
    savedFinalAnswer: null,
  };
}

/**
 * Strict SSE consumer enforcing:
 *  - CRLF (`\r\n\r\n`) and LF (`\n\n`) streaming event framing
 *  - W3C SSE spec `data:` single leading-space stripping
 *  - Chunk deduplication by SSE event `id:`
 *  - Strict SSE JSON parsing & mid-stream `error` frame rejection
 *  - Explicit stop-reason contract (`end_turn`/`stop_sequence` vs `tool_use`; `max_tokens`/`refusal` never complete or execute tools)
 *  - Deferred, strict tool-call JSON parsing (`content_block_stop` + `JSON.parse` + schema check)
 */
export async function consumeHardenedStream(res, toolSuite) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  let text = '';
  let stopReason = null;
  let sawMessageStop = false;
  let duplicatesDropped = 0;
  const seenEventIds = new Set();
  const blocks = new Map();

  const processRawEvent = (rawEvent) => {
    const lines = rawEvent.split(/\r?\n/);
    let eventId = null;
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith('id:')) {
        const v = line.slice(3).trim();
        if (v) eventId = v;
      } else if (line.startsWith('data:')) {
        const rawVal = line.slice(5);
        dataLines.push(rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal);
      }
    }
    if (!dataLines.length) return;

    if (eventId !== null) {
      if (seenEventIds.has(eventId)) {
        duplicatesDropped++;
        return;
      }
      seenEventIds.add(eventId);
    }

    const payload = dataLines.join('\n');
    if (payload === '[DONE]') return;

    let evt;
    try {
      evt = JSON.parse(payload);
    } catch (err) {
      const e = new Error(`Malformed SSE JSON frame: ${err.message}`);
      e.code = 'STREAM_MALFORMED_SSE_JSON';
      throw e;
    }

    if (evt.type === 'error') {
      const errType = evt.error?.type || 'STREAM_API_ERROR';
      const e = new Error(`Mid-stream API error: ${errType}`);
      e.code = errType;
      throw e;
    }

    if (evt.type === 'content_block_start') {
      const cb = evt.content_block || {};
      blocks.set(evt.index, {
        type: cb.type,
        id: cb.id || null,
        name: cb.name || null,
        rawJson: '',
        closed: false,
      });
    } else if (evt.type === 'content_block_delta') {
      if (evt.delta?.type === 'text_delta') {
        text += evt.delta.text || '';
      } else if (evt.delta?.type === 'input_json_delta') {
        const b = blocks.get(evt.index);
        if (b) b.rawJson += evt.delta.partial_json || '';
      }
    } else if (evt.type === 'content_block_stop') {
      const b = blocks.get(evt.index);
      if (b) b.closed = true;
    } else if (evt.type === 'message_delta') {
      if (evt.delta?.stop_reason) stopReason = evt.delta.stop_reason;
    } else if (evt.type === 'message_stop') {
      sawMessageStop = true;
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let match;
      while ((match = /\r?\n\r?\n/.exec(buffer)) !== null) {
        processRawEvent(buffer.slice(0, match.index));
        buffer = buffer.slice(match.index + match[0].length);
      }
    }
  } catch (err) {
    return makeFailureResult({
      status: 'INCOMPLETE',
      code: err.code || 'STREAM_READ_ERROR',
      text,
      stopReason,
      sawMessageStop,
      duplicatesDropped,
    });
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    try {
      for (const part of buffer.split(/\r?\n\r?\n/)) {
        if (part.trim()) processRawEvent(part);
      }
    } catch (err) {
      return makeFailureResult({
        status: 'INCOMPLETE',
        code: err.code || 'STREAM_MALFORMED_SSE_JSON',
        text,
        stopReason,
        sawMessageStop,
        duplicatesDropped,
      });
    }
  }

  // Gate 1: explicit stop signal + valid stop_reason
  if (!sawMessageStop) {
    return makeFailureResult({
      status: 'INCOMPLETE',
      code: 'MISSING_MESSAGE_STOP',
      text,
      stopReason,
      sawMessageStop,
      duplicatesDropped,
    });
  }
  if (!stopReason || !VALID_STOP_REASONS.has(stopReason)) {
    return makeFailureResult({
      status: 'INCOMPLETE',
      code: 'MISSING_STOP_REASON',
      text,
      stopReason,
      sawMessageStop,
      duplicatesDropped,
    });
  }

  // Gate 2: non-terminal / non-executable stop reasons must NEVER be treated as COMPLETE or execute tools
  if (stopReason === 'max_tokens') {
    return makeFailureResult({
      status: 'TRUNCATED_MAX_TOKENS',
      code: 'STOP_REASON_MAX_TOKENS',
      text,
      stopReason,
      sawMessageStop,
      duplicatesDropped,
    });
  }
  if (stopReason === 'refusal') {
    return makeFailureResult({
      status: 'REFUSED',
      code: 'STOP_REASON_REFUSAL',
      text,
      stopReason,
      sawMessageStop,
      duplicatesDropped,
    });
  }
  if (stopReason === 'pause_turn') {
    return makeFailureResult({
      status: 'PAUSED',
      code: 'STOP_REASON_PAUSE_TURN',
      text,
      stopReason,
      sawMessageStop,
      duplicatesDropped,
    });
  }

  // Gate 3: strict complete parse & schema validation for every tool_use block
  const toolCalls = [];
  for (const b of blocks.values()) {
    if (b.type !== 'tool_use') continue;
    if (!b.closed) {
      return makeFailureResult({
        status: 'REJECTED_TOOL_CALL',
        code: 'UNCLOSED_TOOL_BLOCK',
        text,
        stopReason,
        sawMessageStop,
        duplicatesDropped,
      });
    }
    let parsedArgs;
    try {
      parsedArgs = JSON.parse(b.rawJson);
    } catch {
      return makeFailureResult({
        status: 'REJECTED_TOOL_CALL',
        code: 'INVALID_TOOL_JSON',
        text,
        stopReason,
        sawMessageStop,
        duplicatesDropped,
      });
    }
    if (toolSuite) {
      const check = toolSuite.validateArgs(b.name, parsedArgs);
      if (!check.ok) {
        return makeFailureResult({
          status: 'REJECTED_TOOL_CALL',
          code: 'INVALID_TOOL_SCHEMA',
          reason: check.reason,
          text,
          stopReason,
          sawMessageStop,
          duplicatesDropped,
        });
      }
    }
    toolCalls.push({ id: b.id, name: b.name, args: parsedArgs });
  }

  // Gate 4: stop_reason <-> tool_use structural consistency
  if (TOOL_EXEC_STOP_REASONS.has(stopReason) && toolCalls.length === 0) {
    return makeFailureResult({
      status: 'REJECTED_TOOL_CALL',
      code: 'EMPTY_TOOL_USE_TURN',
      text,
      stopReason,
      sawMessageStop,
      duplicatesDropped,
    });
  }
  if (COMPLETE_TEXT_STOP_REASONS.has(stopReason) && toolCalls.length > 0) {
    return makeFailureResult({
      status: 'REJECTED_TOOL_CALL',
      code: 'STOP_REASON_TOOL_MISMATCH',
      text,
      stopReason,
      sawMessageStop,
      duplicatesDropped,
    });
  }

  return {
    ok: true,
    status: 'COMPLETE',
    code: 'OK',
    text,
    stopReason,
    sawMessageStop,
    duplicatesDropped,
    toolCalls,
    savedFinalAnswer: COMPLETE_TEXT_STOP_REASONS.has(stopReason) ? text : null,
  };
}

function payloadMatchesRecord(rec, call) {
  return rec.toolName === call.name && canonicalizeJson(rec.args) === canonicalizeJson(call.args);
}

/**
 * Shared planning step for both sync and async executors — single source of truth for:
 *  - IDEMPOTENCY_CONFLICT detection (cross-key split + payload mismatch across DONE/PENDING/UNKNOWN/FAILED)
 *  - DONE stored-result replay (only when toolName & canonicalized args match)
 *  - PENDING / UNKNOWN recovery vs UNSAFE_WRITE Two-Generals halt
 *  - Divergent retry detection + Saga pre-flight compensability check
 *
 * FAILED state policy:
 *  - Reusing the SAME `executionKey` (`runId:toolCallId`) with DIFFERENT toolName/args is rejected
 *    with `IDEMPOTENCY_CONFLICT` to preserve immutable per-call auditability in the ledger.
 *  - Retrying the SAME `executionKey` with the IDENTICAL payload (after fixing an external precondition)
 *    or issuing a NEW `tool_call_id` with corrected arguments is permitted.
 */
function planExecution({ runId, attempt, call, ledger, toolSuite, executionKey, semanticKey, serverIdemKey, divergentPolicy }) {
  const tool = toolSuite.tools[call.name];
  const { execRecord, semRecord } =
    typeof ledger.findByKeys === 'function'
      ? ledger.findByKeys(executionKey, semanticKey)
      : (() => {
          const single = ledger.findExisting(executionKey, semanticKey);
          if (!single) return { execRecord: null, semRecord: null };
          return single.matchedBy === 'execution_key'
            ? { execRecord: single.record, semRecord: null }
            : { execRecord: null, semRecord: single.record };
        })();

  // 0a. Cross-key split: executionKey points to Record A while semanticKey points to a different Record B
  if (execRecord && semRecord && execRecord.executionKey !== semRecord.executionKey) {
    return {
      decision: 'SHORT_CIRCUIT',
      response: {
        action: 'IDEMPOTENCY_CONFLICT',
        ok: false,
        reason: 'CROSS_KEY_SPLIT',
        matchedBy: 'cross_key',
        existingExecutionKey: execRecord.executionKey,
        conflictingSemanticExecutionKey: semRecord.executionKey,
      },
    };
  }

  // 0b. executionKey hit: payload MUST match regardless of state (DONE, PENDING, UNKNOWN, FAILED, COMPENSATED)
  if (execRecord && !payloadMatchesRecord(execRecord, call)) {
    return {
      decision: 'SHORT_CIRCUIT',
      response: {
        action: 'IDEMPOTENCY_CONFLICT',
        ok: false,
        reason: 'PAYLOAD_MISMATCH',
        matchedBy: 'execution_key',
        existingState: execRecord.state,
        existingTool: execRecord.toolName,
        requestedTool: call.name,
      },
    };
  }

  // 0c. semanticKey hit (different executionKey): active states (DONE/PENDING/UNKNOWN) must also match full canonical args
  if (!execRecord && semRecord && semRecord.state !== 'FAILED' && semRecord.state !== 'COMPENSATED' && !payloadMatchesRecord(semRecord, call)) {
    return {
      decision: 'SHORT_CIRCUIT',
      response: {
        action: 'IDEMPOTENCY_CONFLICT',
        ok: false,
        reason: 'SEMANTIC_PAYLOAD_MISMATCH',
        matchedBy: 'semantic_key',
        existingState: semRecord.state,
        existingTool: semRecord.toolName,
        requestedTool: call.name,
      },
    };
  }

  const hit = execRecord
    ? { matchedBy: 'execution_key', record: execRecord }
    : semRecord
      ? { matchedBy: 'semantic_key', record: semRecord }
      : null;

  if (hit && hit.record.state === 'DONE') {
    return {
      decision: 'SHORT_CIRCUIT',
      response: {
        action: 'REPLAYED_STORED_RESULT',
        ok: true,
        matchedBy: hit.matchedBy,
        result: hit.record.result,
      },
    };
  }

  if (hit && (hit.record.state === 'PENDING' || hit.record.state === 'UNKNOWN')) {
    if (tool.kind === ToolKind.IDEMPOTENT_WRITE) {
      return {
        decision: 'RECOVER_IDEMPOTENT',
        hit,
        idempotencyKey: hit.record.semanticKey || serverIdemKey,
      };
    }
    if (tool.kind === ToolKind.UNSAFE_WRITE) {
      ledger.markUnknown({
        executionKey: hit.record.executionKey,
        semanticKey: hit.record.semanticKey,
        reason: 'Prior execution crashed before commit; external API lacks idempotency key',
      });
      return {
        decision: 'SHORT_CIRCUIT',
        response: {
          action: 'UNKNOWN_OUTCOME_HALT',
          ok: false,
          matchedBy: hit.matchedBy,
          requiresReconciliation: true,
        },
      };
    }
  }

  const priorActive = ledger
    .getActiveRecordsForRun(runId)
    .filter((r) => r.attempt < attempt && r.executionKey !== executionKey && r.semanticKey !== semanticKey);

  if (priorActive.length > 0) {
    if (divergentPolicy === 'halt') {
      return {
        decision: 'SHORT_CIRCUIT',
        response: {
          action: 'HALTED_DIVERGENT_RETRY',
          ok: false,
          priorCommitted: priorActive,
          requestedCall: call,
        },
      };
    }
    if (divergentPolicy === 'compensate') {
      // Pre-flight check ALL prior active records BEFORE executing any compensation (prevents partial Saga rollback!)
      for (const prior of priorActive) {
        const priorTool = toolSuite.tools[prior.toolName];
        if (!priorTool?.compensable || typeof priorTool.compensate !== 'function') {
          return {
            decision: 'SHORT_CIRCUIT',
            response: {
              action: 'HALTED_NON_COMPENSABLE_DIVERGENCE',
              ok: false,
              priorCommitted: priorActive,
              requestedCall: call,
            },
          };
        }
      }
      return { decision: 'COMPENSATE_THEN_EXECUTE', priorActive };
    }
  }

  return { decision: 'EXECUTE_FRESH' };
}

function runCompensations(priorActive, ledger, toolSuite) {
  const compensated = [];
  for (const prior of priorActive) {
    const priorTool = toolSuite.tools[prior.toolName];
    const compRes = priorTool.compensate(prior.args);
    ledger.markCompensated({
      executionKey: prior.executionKey,
      semanticKey: prior.semanticKey,
      compensationResult: compRes,
    });
    compensated.push({ priorExecutionKey: prior.executionKey, compRes });
  }
  return compensated;
}

/**
 * Synchronous ledger-backed executor sharing the exact same state machine as the async executor.
 */
export function executeToolWithLedger({
  runId,
  attempt,
  call,
  ledger,
  toolSuite,
  idempotencyMode = 'dual',
  divergentPolicy = 'replay-first',
}) {
  const tool = toolSuite.tools[call.name];
  if (!tool) return { action: 'REJECTED_UNKNOWN_TOOL', ok: false };

  const executionKey = buildExecutionKey(runId, call.id);
  const semanticKey =
    idempotencyMode === 'dual' ? buildSemanticKey(runId, call.name, tool.businessTarget(call.args)) : null;
  const serverIdemKey = semanticKey || executionKey;

  const plan = planExecution({
    runId,
    attempt,
    call,
    ledger,
    toolSuite,
    executionKey,
    semanticKey,
    serverIdemKey,
    divergentPolicy,
  });

  if (plan.decision === 'SHORT_CIRCUIT') return plan.response;

  if (plan.decision === 'RECOVER_IDEMPOTENT') {
    const recovered = tool.execute(call.args, { idempotencyKey: plan.idempotencyKey });
    ledger.markDone({
      executionKey: plan.hit.record.executionKey,
      semanticKey: plan.hit.record.semanticKey,
      result: recovered,
    });
    return { action: 'RECOVERED_IDEMPOTENT', ok: true, matchedBy: plan.hit.matchedBy, result: recovered };
  }

  const compensated = plan.decision === 'COMPENSATE_THEN_EXECUTE' ? runCompensations(plan.priorActive, ledger, toolSuite) : null;

  ledger.markPending({
    runId,
    attempt,
    toolCallId: call.id,
    executionKey,
    semanticKey,
    toolName: call.name,
    args: call.args,
    kind: tool.kind,
  });

  try {
    const result = tool.execute(call.args, {
      idempotencyKey: tool.kind === ToolKind.IDEMPOTENT_WRITE ? serverIdemKey : undefined,
    });
    ledger.markDone({ executionKey, semanticKey, result });
    return compensated
      ? { action: 'COMPENSATED_AND_EXECUTED', ok: true, compensated, result }
      : { action: 'EXECUTED', ok: true, result };
  } catch (err) {
    if (err instanceof DeterministicToolError) {
      ledger.markFailed({ executionKey, semanticKey, error: err.message });
      return { action: 'FAILED_DETERMINISTIC', ok: false, code: err.code, error: err.message };
    }
    throw err;
  }
}

/**
 * Concurrency-safe async executor using canonical-order in-process locking (`run:${runId}`, `executionKey`, `semanticKey`)
 * + double-checked ledger lookup. Shares identical planning & Saga pre-flight rules with sync executor.
 */
export async function executeToolWithLedgerAsync({
  runId,
  attempt,
  call,
  ledger,
  toolSuite,
  idempotencyMode = 'dual',
  divergentPolicy = 'replay-first',
}) {
  const tool = toolSuite.tools[call.name];
  if (!tool) return { action: 'REJECTED_UNKNOWN_TOOL', ok: false };

  const executionKey = buildExecutionKey(runId, call.id);
  const semanticKey =
    idempotencyMode === 'dual' ? buildSemanticKey(runId, call.name, tool.businessTarget(call.args)) : null;
  const serverIdemKey = semanticKey || executionKey;
  const lockKeys =
    divergentPolicy === 'compensate' || divergentPolicy === 'halt'
      ? [`run:${runId}`, executionKey, semanticKey]
      : [executionKey, semanticKey];

  return ledger.withKeyLock(lockKeys, async () => {
    const plan = planExecution({
      runId,
      attempt,
      call,
      ledger,
      toolSuite,
      executionKey,
      semanticKey,
      serverIdemKey,
      divergentPolicy,
    });

    if (plan.decision === 'SHORT_CIRCUIT') return plan.response;

    if (plan.decision === 'RECOVER_IDEMPOTENT') {
      const recovered = await tool.executeAsync(call.args, { idempotencyKey: plan.idempotencyKey });
      ledger.markDone({
        executionKey: plan.hit.record.executionKey,
        semanticKey: plan.hit.record.semanticKey,
        result: recovered,
      });
      return { action: 'RECOVERED_IDEMPOTENT', ok: true, matchedBy: plan.hit.matchedBy, result: recovered };
    }

    const compensated =
      plan.decision === 'COMPENSATE_THEN_EXECUTE' ? runCompensations(plan.priorActive, ledger, toolSuite) : null;

    ledger.markPending({
      runId,
      attempt,
      toolCallId: call.id,
      executionKey,
      semanticKey,
      toolName: call.name,
      args: call.args,
      kind: tool.kind,
    });

    try {
      const result = await tool.executeAsync(call.args, {
        idempotencyKey: tool.kind === ToolKind.IDEMPOTENT_WRITE ? serverIdemKey : undefined,
      });
      ledger.markDone({ executionKey, semanticKey, result });
      return compensated
        ? { action: 'COMPENSATED_AND_EXECUTED', ok: true, compensated, result }
        : { action: 'EXECUTED', ok: true, result };
    } catch (err) {
      if (err instanceof DeterministicToolError) {
        ledger.markFailed({ executionKey, semanticKey, error: err.message });
        return { action: 'FAILED_DETERMINISTIC', ok: false, code: err.code, error: err.message };
      }
      throw err;
    }
  });
}

export function buildReplayMessages(baseMessages, ledger, runId) {
  const messages = [...baseMessages];
  const committed = ledger.getActiveRecordsForRun(runId).filter((r) => r.state === 'DONE');
  for (const rec of committed) {
    const alreadyInMessages = messages.some(
      (m) => Array.isArray(m.content) && m.content.some((b) => b.type === 'tool_result' && b.tool_use_id === rec.toolCallId)
    );
    if (alreadyInMessages) continue;
    messages.push({
      role: 'assistant',
      content: [{ type: 'tool_use', id: rec.toolCallId, name: rec.toolName, input: rec.args }],
    });
    messages.push({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: rec.toolCallId, content: JSON.stringify(rec.result) }],
    });
  }
  return messages;
}

export async function callHardenedTurn({ serverUrl, scenario, attempt = 1, messages = [], faultSpec = null, toolSuite }) {
  const res = await fetch(serverUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ scenario, attempt, messages, faultSpec }),
  });
  if (!res.ok) {
    const errBody = await res.text().catch(() => '');
    return makeFailureResult({
      status: 'HTTP_ERROR',
      code: `HTTP_${res.status}`,
      reason: errBody.slice(0, 300),
      httpStatus: res.status,
      text: '',
      stopReason: null,
      sawMessageStop: false,
      duplicatesDropped: 0,
    });
  }
  return consumeHardenedStream(res, toolSuite);
}

export async function executeTurnToolsAsync({ runId, attempt, toolCalls, ledger, toolSuite, divergentPolicy = 'replay-first' }) {
  const outcomes = [];
  for (const call of toolCalls) {
    const out = await executeToolWithLedgerAsync({
      runId,
      attempt,
      call,
      ledger,
      toolSuite,
      divergentPolicy,
    });
    outcomes.push({ callId: call.id, toolName: call.name, ...out });
  }
  return outcomes;
}
