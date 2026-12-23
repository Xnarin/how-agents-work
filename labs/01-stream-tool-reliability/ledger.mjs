import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class LedgerCorruptionError extends Error {
  constructor(message, { lineNumber, rawLine } = {}) {
    super(message);
    this.name = 'LedgerCorruptionError';
    this.code = 'LEDGER_MIDFILE_CORRUPTION';
    this.lineNumber = lineNumber;
    this.rawLine = rawLine;
  }
}

/**
 * Recursively canonicalizes arbitrary JSON values with sorted object keys.
 * Fixes the classic `JSON.stringify(obj, Object.keys(obj).sort())` bug that drops nested object keys.
 */
export function canonicalizeJson(value) {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(',')}]`;
  }
  const keys = Object.keys(value).sort();
  const pairs = [];
  for (const k of keys) {
    if (value[k] === undefined) continue;
    pairs.push(`${JSON.stringify(k)}:${canonicalizeJson(value[k])}`);
  }
  return `{${pairs.join(',')}}`;
}

export function buildExecutionKey(runId, toolCallId) {
  return `${runId}:${toolCallId}`;
}

export function buildSemanticKey(runId, toolName, businessTarget) {
  const canonical = typeof businessTarget === 'string' ? businessTarget : canonicalizeJson(businessTarget);
  const digest = crypto.createHash('sha256').update(`${runId}|${toolName}|${canonical}`).digest('hex').slice(0, 24);
  return `sem:${toolName}:${digest}`;
}

/**
 * Append-only disk WAL ledger with:
 *  - Dual-key indexing (`executionKey` + recursively canonicalized `semanticKey`)
 *  - Trailing torn-write recovery (fsync'd temp rewrite quarantining truncated crash tail)
 *  - Fail-closed detection on mid-file corruption (`LedgerCorruptionError`)
 *  - Deadlock-free canonical-order **in-process** async mutex (`withKeyLock`).
 *    NOTE: `withKeyLock` serializes concurrent async workers within a single Node.js process.
 *    For multi-process / distributed workers, back the ledger with SQLite `BEGIN IMMEDIATE`,
 *    Postgres advisory locks / unique constraints, or a Redis lease with fencing tokens.
 */
export class DurableLedger {
  constructor(filePath) {
    this.filePath = filePath;
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.byExecutionKey = new Map();
    this.bySemanticKey = new Map();
    this.entries = [];
    this.recoveredTornTail = null;
    this._keyLocks = new Map();
    this._reloadFromDisk();
  }

  _reloadFromDisk() {
    this.byExecutionKey.clear();
    this.bySemanticKey.clear();
    this.entries = [];
    this.recoveredTornTail = null;
    if (!fs.existsSync(this.filePath)) return;

    const raw = fs.readFileSync(this.filePath, 'utf8');
    if (!raw) return;

    const rawLines = raw.split(/\r?\n/);
    if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') {
      rawLines.pop();
    }

    const validLines = [];
    for (let i = 0; i < rawLines.length; i++) {
      const line = rawLines[i];
      if (!line.trim()) continue;
      try {
        const rec = JSON.parse(line);
        this._applyInMemory(rec);
        validLines.push(line);
      } catch (err) {
        const isLastLine = i === rawLines.length - 1;
        if (isLastLine) {
          this.recoveredTornTail = { lineNumber: i + 1, rawLine: line, reason: err.message };
          const cleaned = validLines.length ? `${validLines.join('\n')}\n` : '';
          const tmp = `${this.filePath}.${process.pid}.recover.tmp`;
          const fd = fs.openSync(tmp, 'w');
          try {
            fs.writeSync(fd, cleaned, null, 'utf8');
            fs.fsyncSync(fd);
          } finally {
            fs.closeSync(fd);
          }
          fs.renameSync(tmp, this.filePath);
        } else {
          throw new LedgerCorruptionError(
            `Corrupt WAL record at line ${i + 1} (mid-file corruption): ${err.message}`,
            { lineNumber: i + 1, rawLine: line }
          );
        }
      }
    }
  }

  _applyInMemory(rec) {
    const existing =
      (rec.executionKey && this.byExecutionKey.get(rec.executionKey)) ||
      (rec.semanticKey && this.bySemanticKey.get(rec.semanticKey)) ||
      {};
    const merged = { ...existing, ...rec };
    if (merged.executionKey) {
      this.byExecutionKey.set(merged.executionKey, merged);
    }
    if (merged.semanticKey) {
      this.bySemanticKey.set(merged.semanticKey, merged);
    }
    this.entries.push(rec);
  }

  _appendDurable(rec) {
    const line = `${JSON.stringify({ ts: new Date().toISOString(), ...rec })}\n`;
    const fd = fs.openSync(this.filePath, 'a');
    try {
      fs.writeSync(fd, line, null, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this._applyInMemory(rec);
    return this.byExecutionKey.get(rec.executionKey);
  }

  /**
   * Acquires in-process per-key async locks in canonical sorted order to prevent deadlocks
   * when concurrent async workers overlap on `runId`, `executionKey`, or `semanticKey`.
   */
  async withKeyLock(keys, fn) {
    const ordered = [...new Set((keys || []).filter(Boolean))].sort();
    const releases = [];
    try {
      for (const key of ordered) {
        const prev = this._keyLocks.get(key) || Promise.resolve();
        let releaseNext;
        const next = new Promise((resolve) => {
          releaseNext = resolve;
        });
        const chained = prev.then(() => next);
        this._keyLocks.set(key, chained);
        await prev;
        releases.push(() => {
          releaseNext();
          if (this._keyLocks.get(key) === chained) {
            this._keyLocks.delete(key);
          }
        });
      }
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]();
      }
    }
  }

  findByKeys(executionKey, semanticKey) {
    const execRecord = executionKey ? this.byExecutionKey.get(executionKey) || null : null;
    const semRecord = semanticKey ? this.bySemanticKey.get(semanticKey) || null : null;
    return { execRecord, semRecord };
  }

  findExisting(executionKey, semanticKey) {
    const { execRecord, semRecord } = this.findByKeys(executionKey, semanticKey);
    if (execRecord) {
      return { matchedBy: 'execution_key', record: execRecord };
    }
    if (semRecord) {
      return { matchedBy: 'semantic_key', record: semRecord };
    }
    return null;
  }

  markPending({ runId, attempt, toolCallId, executionKey, semanticKey, toolName, args, kind }) {
    const hit = this.findExisting(executionKey, semanticKey);
    if (hit && hit.record.state !== 'FAILED') {
      throw new Error(`Ledger CAS violation: record already exists in state=${hit.record.state} (${hit.matchedBy})`);
    }
    return this._appendDurable({
      runId,
      attempt,
      toolCallId,
      executionKey,
      semanticKey,
      toolName,
      args,
      kind,
      state: 'PENDING',
    });
  }

  markDone({ executionKey, semanticKey, result }) {
    return this._appendDurable({
      executionKey,
      semanticKey,
      state: 'DONE',
      result,
    });
  }

  markUnknown({ executionKey, semanticKey, reason }) {
    return this._appendDurable({
      executionKey,
      semanticKey,
      state: 'UNKNOWN',
      reason,
    });
  }

  markCompensated({ executionKey, semanticKey, compensationResult }) {
    return this._appendDurable({
      executionKey,
      semanticKey,
      state: 'COMPENSATED',
      compensationResult,
    });
  }

  markFailed({ executionKey, semanticKey, error }) {
    return this._appendDurable({
      executionKey,
      semanticKey,
      state: 'FAILED',
      error: String(error),
    });
  }

  getActiveRecordsForRun(runId) {
    const seen = new Set();
    const out = [];
    for (const rec of this.byExecutionKey.values()) {
      if (rec.runId !== runId) continue;
      if (seen.has(rec.executionKey)) continue;
      seen.add(rec.executionKey);
      if (rec.state === 'DONE' || rec.state === 'PENDING' || rec.state === 'UNKNOWN') {
        out.push(rec);
      }
    }
    return out;
  }
}
