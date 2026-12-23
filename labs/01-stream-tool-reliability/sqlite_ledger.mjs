import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { canonicalizeJson } from './ledger.mjs';

const MAX_BUSY_RETRIES = 12;

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means process exists but we lack signal permission
    if (err && err.code === 'EPERM') return true;
    return false;
  }
}

function isBusyError(err) {
  const msg = String(err?.message || err || '');
  return msg.includes('SQLITE_BUSY') || msg.includes('database is locked') || msg.includes('SQLITE_LOCKED');
}

function sleepSync(ms) {
  const buf = new SharedArrayBuffer(4);
  const arr = new Int32Array(buf);
  Atomics.wait(arr, 0, 0, ms);
}

function rowToRecord(row) {
  if (!row) return null;
  return {
    runId: row.run_id,
    attempt: row.attempt,
    toolCallId: row.tool_call_id,
    executionKey: row.execution_key,
    semanticKey: row.semantic_key,
    toolName: row.tool_name,
    args: JSON.parse(row.args_json),
    canonicalRequest: row.canonical_request,
    kind: row.kind,
    state: row.state,
    ownerPid: row.owner_pid,
    leaseExpiresAt: row.lease_expires_at,
    result: row.result_json != null ? JSON.parse(row.result_json) : undefined,
    reason: row.reason ?? undefined,
    compensationResult: row.compensation_json != null ? JSON.parse(row.compensation_json) : undefined,
    error: row.error ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Single-host, multi-process durable ledger backed by Node.js 24 built-in `node:sqlite` (`DatabaseSync`).
 *
 * Design guarantees & boundaries:
 *  - WAL mode (`journal_mode = WAL`, `synchronous = FULL`, `busy_timeout = 5000`)
 *  - Short `BEGIN IMMEDIATE` transactions acquire/update ownership atomically and COMMIT BEFORE any external HTTP call
 *    (SQLite write lock is NEVER held across external network I/O)
 *  - Hard DB uniqueness: `execution_key PRIMARY KEY` + partial UNIQUE index on active `semantic_key`
 *    (`WHERE semantic_key IS NOT NULL AND state IN ('PENDING', 'DONE', 'UNKNOWN')`)
 *  - Live vs. crashed worker distinction via `owner_pid` (`isProcessAlive`) + `lease_expires_at`
 *  - UNSAFE_WRITE is NEVER auto-re-executed on dead PID or lease expiry (transitions to `UNKNOWN` for manual reconciliation)
 *  - Scope boundary: solves single-host multi-process concurrency only; multi-host distributed workers require
 *    Postgres/network DB unique constraints + fencing tokens.
 */
export class SqliteLedger {
  constructor(dbPath, { busyTimeoutMs = 5000, defaultLeaseMs = 30_000 } = {}) {
    this.dbPath = dbPath;
    this.defaultLeaseMs = defaultLeaseMs;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this._initWithRetry(busyTimeoutMs);
  }

  _initWithRetry(busyTimeoutMs) {
    this._withBusyRetry(() => {
      this.db.exec(`PRAGMA busy_timeout = ${Number(busyTimeoutMs) || 5000};`);
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = FULL;');
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS ledger_records (
          execution_key TEXT PRIMARY KEY,
          semantic_key TEXT,
          run_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          tool_call_id TEXT NOT NULL,
          tool_name TEXT NOT NULL,
          args_json TEXT NOT NULL,
          canonical_request TEXT NOT NULL,
          kind TEXT NOT NULL,
          state TEXT NOT NULL,
          owner_pid INTEGER,
          lease_expires_at INTEGER,
          result_json TEXT,
          reason TEXT,
          compensation_json TEXT,
          error TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE UNIQUE INDEX IF NOT EXISTS ux_ledger_active_semantic
          ON ledger_records(semantic_key)
          WHERE semantic_key IS NOT NULL AND state IN ('PENDING', 'DONE', 'UNKNOWN');
        CREATE INDEX IF NOT EXISTS idx_ledger_run_state
          ON ledger_records(run_id, state);
        CREATE INDEX IF NOT EXISTS idx_ledger_semantic_all
          ON ledger_records(semantic_key);
      `);
    });
  }

  _withBusyRetry(fn) {
    let lastErr;
    for (let attempt = 0; attempt <= MAX_BUSY_RETRIES; attempt++) {
      try {
        return fn();
      } catch (err) {
        if (!isBusyError(err) || attempt === MAX_BUSY_RETRIES) {
          throw err;
        }
        lastErr = err;
        sleepSync(10 + attempt * 15);
      }
    }
    throw lastErr;
  }

  _inImmediateTx(fn) {
    return this._withBusyRetry(() => {
      this.db.exec('BEGIN IMMEDIATE');
      try {
        const result = fn();
        this.db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore rollback error if tx already aborted
        }
        throw err;
      }
    });
  }

  findByKeys(executionKey, semanticKey) {
    const execRow = executionKey
      ? this.db.prepare('SELECT * FROM ledger_records WHERE execution_key = ?').get(executionKey)
      : null;
    // Prefer active semantic record; fall back to latest historical semantic record
    let semRow = null;
    if (semanticKey) {
      semRow =
        this.db
          .prepare(
            "SELECT * FROM ledger_records WHERE semantic_key = ? AND state IN ('PENDING', 'DONE', 'UNKNOWN') LIMIT 1"
          )
          .get(semanticKey) ||
        this.db
          .prepare('SELECT * FROM ledger_records WHERE semantic_key = ? ORDER BY rowid DESC LIMIT 1')
          .get(semanticKey);
    }
    return {
      execRecord: rowToRecord(execRow),
      semRecord: rowToRecord(semRow),
    };
  }

  findExisting(executionKey, semanticKey) {
    const { execRecord, semRecord } = this.findByKeys(executionKey, semanticKey);
    if (execRecord) return { matchedBy: 'execution_key', record: execRecord };
    if (semRecord) return { matchedBy: 'semantic_key', record: semRecord };
    return null;
  }

  /**
   * Atomically inspects existing state, checks IDEMPOTENCY_CONFLICT, distinguishes live vs dead PENDING owners,
   * and claims PENDING ownership in a short `BEGIN IMMEDIATE` transaction (releasing lock before external HTTP I/O).
   */
  claimExecution({
    runId,
    attempt,
    toolCallId,
    executionKey,
    semanticKey,
    toolName,
    args,
    kind,
    ownerPid = process.pid,
    leaseMs = this.defaultLeaseMs,
  }) {
    const canonicalRequest = `${toolName}:${canonicalizeJson(args)}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseExpiresAt = nowMs + leaseMs;

    return this._inImmediateTx(() => {
      const { execRecord, semRecord } = this.findByKeys(executionKey, semanticKey);

      // 1. Cross-key split conflict
      if (execRecord && semRecord && execRecord.executionKey !== semRecord.executionKey) {
        return {
          decision: 'IDEMPOTENCY_CONFLICT',
          reason: 'CROSS_KEY_SPLIT',
          matchedBy: 'cross_key',
          existingExecutionKey: execRecord.executionKey,
          conflictingSemanticExecutionKey: semRecord.executionKey,
        };
      }

      // 2. Payload mismatch on executionKey (all states)
      if (execRecord && execRecord.canonicalRequest !== canonicalRequest) {
        return {
          decision: 'IDEMPOTENCY_CONFLICT',
          reason: 'PAYLOAD_MISMATCH',
          matchedBy: 'execution_key',
          existingState: execRecord.state,
          existingTool: execRecord.toolName,
          requestedTool: toolName,
        };
      }

      // 3. Payload mismatch on active semanticKey (different executionKey)
      if (
        !execRecord &&
        semRecord &&
        semRecord.state !== 'FAILED' &&
        semRecord.state !== 'COMPENSATED' &&
        semRecord.canonicalRequest !== canonicalRequest
      ) {
        return {
          decision: 'IDEMPOTENCY_CONFLICT',
          reason: 'SEMANTIC_PAYLOAD_MISMATCH',
          matchedBy: 'semantic_key',
          existingState: semRecord.state,
          existingTool: semRecord.toolName,
          requestedTool: toolName,
        };
      }

      const hit = execRecord
        ? { matchedBy: 'execution_key', record: execRecord }
        : semRecord
          ? { matchedBy: 'semantic_key', record: semRecord }
          : null;

      // 4. Already committed DONE -> Replay without external call
      if (hit && hit.record.state === 'DONE') {
        return {
          decision: 'REPLAYED_STORED_RESULT',
          matchedBy: hit.matchedBy,
          record: hit.record,
        };
      }

      // 5. Already UNKNOWN -> halt for manual reconciliation (or idempotent recovery)
      if (hit && hit.record.state === 'UNKNOWN') {
        if (kind === 'IDEMPOTENT_WRITE') {
          const upd = this.db
            .prepare(
              `UPDATE ledger_records
               SET state = 'PENDING', owner_pid = ?, lease_expires_at = ?, updated_at = ?
               WHERE execution_key = ? AND state = 'UNKNOWN'`
            )
            .run(ownerPid, leaseExpiresAt, nowIso, hit.record.executionKey);
          if (upd.changes === 1) {
            return {
              decision: 'RECOVER_IDEMPOTENT',
              matchedBy: hit.matchedBy,
              executionKey: hit.record.executionKey,
              idempotencyKey: hit.record.semanticKey || hit.record.executionKey,
              ownerPid,
              record: hit.record,
            };
          }
        }
        return {
          decision: 'UNKNOWN_OUTCOME_HALT',
          matchedBy: hit.matchedBy,
          record: hit.record,
        };
      }

      // 6. Existing PENDING -> distinguish LIVE in-flight worker vs DEAD crashed worker
      if (hit && hit.record.state === 'PENDING') {
        const ownerAlive = hit.record.ownerPid !== ownerPid && isProcessAlive(hit.record.ownerPid);
        const leaseActive = typeof hit.record.leaseExpiresAt === 'number' && nowMs < hit.record.leaseExpiresAt;

        if (ownerAlive && leaseActive) {
          return {
            decision: 'IN_FLIGHT_WAIT',
            matchedBy: hit.matchedBy,
            ownerPid: hit.record.ownerPid,
            leaseExpiresAt: hit.record.leaseExpiresAt,
            record: hit.record,
          };
        }

        // Owner died (or lease expired):
        //  - IDEMPOTENT_WRITE: take over ownership atomically and recover via persisted server idempotency key
        //  - UNSAFE_WRITE: NEVER auto-re-execute solely on dead PID or timeout -> transition to UNKNOWN!
        if (kind === 'IDEMPOTENT_WRITE') {
          const upd = this.db
            .prepare(
              `UPDATE ledger_records
               SET owner_pid = ?, lease_expires_at = ?, updated_at = ?
               WHERE execution_key = ? AND state = 'PENDING'`
            )
            .run(ownerPid, leaseExpiresAt, nowIso, hit.record.executionKey);
          if (upd.changes === 1) {
            return {
              decision: 'RECOVER_IDEMPOTENT',
              matchedBy: hit.matchedBy,
              executionKey: hit.record.executionKey,
              idempotencyKey: hit.record.semanticKey || hit.record.executionKey,
              ownerPid,
              record: hit.record,
            };
          }
        }

        const reason = ownerAlive
          ? 'PENDING lease expired while owner PID still alive; refusing to auto-re-execute non-idempotent write'
          : `Owner process (pid=${hit.record.ownerPid}) terminated before DONE commit; manual reconciliation required`;
        this.db
          .prepare(
            `UPDATE ledger_records
             SET state = 'UNKNOWN', reason = ?, updated_at = ?
             WHERE execution_key = ? AND state = 'PENDING'`
          )
          .run(reason, nowIso, hit.record.executionKey);

        return {
          decision: 'UNKNOWN_OUTCOME_HALT',
          matchedBy: hit.matchedBy,
          reason,
          record: { ...hit.record, state: 'UNKNOWN', reason },
        };
      }

      // 7. Retrying same executionKey after deterministic FAILED (same payload already verified above)
      if (execRecord && execRecord.state === 'FAILED') {
        const upd = this.db
          .prepare(
            `UPDATE ledger_records
             SET state = 'PENDING', attempt = ?, owner_pid = ?, lease_expires_at = ?, error = NULL, updated_at = ?
             WHERE execution_key = ? AND state = 'FAILED'`
          )
          .run(attempt, ownerPid, leaseExpiresAt, nowIso, executionKey);
        if (upd.changes !== 1) {
          throw new Error(`Conditional transition FAILED->PENDING failed for ${executionKey}`);
        }
        return {
          decision: 'CLAIM_FRESH',
          executionKey,
          idempotencyKey: semanticKey || executionKey,
          ownerPid,
        };
      }

      // 8. Brand-new claim (protected by PRIMARY KEY on execution_key + partial UNIQUE index on active semantic_key)
      this.db
        .prepare(
          `INSERT INTO ledger_records (
            execution_key, semantic_key, run_id, attempt, tool_call_id,
            tool_name, args_json, canonical_request, kind, state,
            owner_pid, lease_expires_at, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?, ?)`
        )
        .run(
          executionKey,
          semanticKey || null,
          runId,
          attempt,
          toolCallId,
          toolName,
          JSON.stringify(args),
          canonicalRequest,
          kind,
          ownerPid,
          leaseExpiresAt,
          nowIso,
          nowIso
        );

      return {
        decision: 'CLAIM_FRESH',
        executionKey,
        idempotencyKey: semanticKey || executionKey,
        ownerPid,
      };
    });
  }

  /** Conditional state update: only the current PENDING owner can commit DONE. */
  completePending({ executionKey, ownerPid = process.pid, result }) {
    const nowIso = new Date().toISOString();
    return this._inImmediateTx(() => {
      const res = this.db
        .prepare(
          `UPDATE ledger_records
           SET state = 'DONE', result_json = ?, updated_at = ?
           WHERE execution_key = ? AND state = 'PENDING' AND owner_pid = ?`
        )
        .run(JSON.stringify(result), nowIso, executionKey, ownerPid);
      if (res.changes !== 1) {
        throw new Error(`Conditional transition PENDING->DONE rejected (executionKey=${executionKey}, ownerPid=${ownerPid})`);
      }
      return true;
    });
  }

  /** Conditional state update: deterministic pre-effect failure moves PENDING -> FAILED. */
  failPending({ executionKey, ownerPid = process.pid, error }) {
    const nowIso = new Date().toISOString();
    return this._inImmediateTx(() => {
      const res = this.db
        .prepare(
          `UPDATE ledger_records
           SET state = 'FAILED', error = ?, updated_at = ?
           WHERE execution_key = ? AND state = 'PENDING' AND owner_pid = ?`
        )
        .run(String(error), nowIso, executionKey, ownerPid);
      if (res.changes !== 1) {
        throw new Error(`Conditional transition PENDING->FAILED rejected (executionKey=${executionKey}, ownerPid=${ownerPid})`);
      }
      return true;
    });
  }

  // ---- DurableLedger-compatible convenience methods ----
  markPending(params) {
    const claimed = this.claimExecution({ ...params, ownerPid: process.pid });
    if (claimed.decision !== 'CLAIM_FRESH') {
      throw new Error(`Ledger CAS violation: cannot markPending (${claimed.decision})`);
    }
    return this.findByKeys(params.executionKey, params.semanticKey).execRecord;
  }

  markDone({ executionKey, result }) {
    this.completePending({ executionKey, ownerPid: process.pid, result });
    return this.findByKeys(executionKey, null).execRecord;
  }

  markUnknown({ executionKey, reason }) {
    const nowIso = new Date().toISOString();
    this._inImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE ledger_records SET state = 'UNKNOWN', reason = ?, updated_at = ?
           WHERE execution_key = ? AND state IN ('PENDING', 'UNKNOWN')`
        )
        .run(reason || 'Unknown outcome', nowIso, executionKey);
    });
    return this.findByKeys(executionKey, null).execRecord;
  }

  markCompensated({ executionKey, compensationResult }) {
    const nowIso = new Date().toISOString();
    this._inImmediateTx(() => {
      this.db
        .prepare(
          `UPDATE ledger_records SET state = 'COMPENSATED', compensation_json = ?, updated_at = ?
           WHERE execution_key = ? AND state = 'DONE'`
        )
        .run(JSON.stringify(compensationResult), nowIso, executionKey);
    });
    return this.findByKeys(executionKey, null).execRecord;
  }

  markFailed({ executionKey, error }) {
    this.failPending({ executionKey, ownerPid: process.pid, error });
    return this.findByKeys(executionKey, null).execRecord;
  }

  getActiveRecordsForRun(runId) {
    const rows = this.db
      .prepare("SELECT * FROM ledger_records WHERE run_id = ? AND state IN ('PENDING', 'DONE', 'UNKNOWN')")
      .all(runId);
    return rows.map(rowToRecord);
  }

  close() {
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }
}
