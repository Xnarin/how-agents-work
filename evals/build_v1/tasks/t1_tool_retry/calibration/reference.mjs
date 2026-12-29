import {
  AmbiguousOutcomeError,
  IdempotencyConflictError,
  TransientToolError,
  UnknownToolError,
} from './errors.mjs';
import { InMemoryExecutionStore } from './store.mjs';

function canonicalJson(val) {
  if (val === null || typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return `[${val.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(val).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(val[k])}`).join(',')}}`;
}

function delay(ms) {
  return ms > 0 ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve();
}

export function createToolRunner({
  tools,
  store = new InMemoryExecutionStore(),
  maxRetries = 2,
  retryDelayMs = 0,
}) {
  const inflight = new Map();

  async function runTool({ callId, toolName, args = {} }) {
    const tool = tools[toolName];
    if (!tool) {
      throw new UnknownToolError(`Unknown tool: ${toolName}`);
    }
    const canonicalArgs = canonicalJson(args);

    const existing = store.get(callId);
    if (existing) {
      if (existing.toolName !== toolName || existing.canonicalArgs !== canonicalArgs) {
        throw new IdempotencyConflictError(
          `Idempotency conflict for callId=${callId}: payload or tool mismatch`
        );
      }
      if (existing.status === 'completed') {
        return {
          status: 'replayed',
          callId,
          toolName,
          result: existing.result,
          attempts: 0,
        };
      }
      if (existing.status === 'unknown' && tool.kind === 'non_idempotent_write') {
        throw new AmbiguousOutcomeError(
          `Refusing to re-execute non_idempotent_write ${toolName} for callId=${callId} with unknown prior outcome`
        );
      }
    }

    if (inflight.has(callId)) {
      const active = inflight.get(callId);
      if (active.toolName !== toolName || active.canonicalArgs !== canonicalArgs) {
        throw new IdempotencyConflictError(`Concurrent payload mismatch for callId=${callId}`);
      }
      const res = await active.promise;
      return { ...res, status: 'replayed', attempts: 0 };
    }

    const runPromise = (async () => {
      store.set(callId, { status: 'pending', toolName, canonicalArgs });
      let lastErr;
      for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
        try {
          const result = await tool.execute(args, { callId, attempt });
          store.set(callId, { status: 'completed', toolName, canonicalArgs, result });
          return { status: 'executed', callId, toolName, result, attempts: attempt };
        } catch (err) {
          lastErr = err;
          if (err instanceof AmbiguousOutcomeError || err?.outcomeUncertain) {
            if (tool.kind === 'non_idempotent_write') {
              store.set(callId, { status: 'unknown', toolName, canonicalArgs, errorName: err.name });
              throw err;
            }
            if (attempt <= maxRetries) {
              await delay(retryDelayMs);
              continue;
            }
            store.set(callId, { status: 'unknown', toolName, canonicalArgs, errorName: err.name });
            throw err;
          }
          if ((err instanceof TransientToolError || err?.retryable === true) && attempt <= maxRetries) {
            await delay(retryDelayMs);
            continue;
          }
          store.set(callId, { status: 'failed', toolName, canonicalArgs, errorName: err?.name || 'Error' });
          throw err;
        }
      }
      throw lastErr;
    })();

    inflight.set(callId, { toolName, canonicalArgs, promise: runPromise });
    try {
      return await runPromise;
    } finally {
      inflight.delete(callId);
    }
  }

  return { runTool, store };
}
