import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, ensureDir } from './env.mjs';

export const DEFAULT_BUDGET_DB_PATH = path.join(DATA_DIR, 'budget_ledger.sqlite');

// Registered model pricing in USD per 1M tokens.
// Fail-closed: unregistered models are rejected instead of falling back to Sonnet pricing.
export const REGISTERED_MODEL_PRICING = Object.freeze({
  'claude-fable-5-2': Object.freeze({ input: 8.0, output: 40.0 }),
  'claude-opus-5-5': Object.freeze({ input: 4.0, output: 20.0 }),
  'claude-opus-5': Object.freeze({ input: 5.0, output: 25.0 }),
  'claude-sonnet-5-5': Object.freeze({ input: 2.0, output: 10.0 }),
  'claude-haiku-5-5': Object.freeze({ input: 0.1, output: 0.5 }),
  'claude-opus-4-6': Object.freeze({ input: 15.0, output: 75.0 }),
  'claude-opus-4-5': Object.freeze({ input: 15.0, output: 75.0 }),
  'claude-sonnet-4-6': Object.freeze({ input: 3.0, output: 15.0 }),
  'claude-sonnet-4-5': Object.freeze({ input: 3.0, output: 15.0 }),
  'claude-sonnet-4-20250514': Object.freeze({ input: 3.0, output: 15.0 }),
  'claude-haiku-4-5': Object.freeze({ input: 1.0, output: 5.0 }),
});

export class BudgetError extends Error {
  constructor(message, { code = 'BUDGET_ERROR', details = null } = {}) {
    super(message);
    this.name = 'BudgetError';
    this.code = code;
    this.details = details;
  }
}

export function validateBudgetLimit(rawLimit, label = 'budgetLimitUsd') {
  if (rawLimit === undefined || rawLimit === null || rawLimit === '') {
    throw new BudgetError(`${label}가 누락되었습니다. 예산 상한은 양수 숫자여야 합니다.`, {
      code: 'INVALID_BUDGET_LIMIT',
      details: { label, rawLimit },
    });
  }
  if (typeof rawLimit === 'boolean') {
    throw new BudgetError(`${label}에 불리언 값을 사용할 수 없습니다.`, {
      code: 'INVALID_BUDGET_LIMIT',
      details: { label, rawLimit },
    });
  }
  const num = typeof rawLimit === 'number' ? rawLimit : Number(String(rawLimit).trim());
  if (!Number.isFinite(num) || num <= 0) {
    throw new BudgetError(`${label}가 유효하지 않습니다 (got: ${String(rawLimit)}). 0보다 큰 유한 숫자여야 합니다.`, {
      code: 'INVALID_BUDGET_LIMIT',
      details: { label, rawLimit, parsed: num },
    });
  }
  return num;
}

export function getStrictModelPricing(model, customPricing = null) {
  const key = typeof model === 'string' ? model.trim() : '';
  if (!key) {
    throw new BudgetError('모델 이름이 비어 있습니다. 미등록 모델 호출은 차단됩니다.', {
      code: 'UNREGISTERED_MODEL',
      details: { model },
    });
  }
  const table = customPricing || REGISTERED_MODEL_PRICING;
  const price = table[key];
  if (!price || !Number.isFinite(price.input) || !Number.isFinite(price.output) || price.input < 0 || price.output < 0) {
    throw new BudgetError(
      `미등록 모델(${key})은 단가를 알 수 없어 호출이 거부됩니다. REGISTERED_MODEL_PRICING에 단가를 먼저 등록하세요.`,
      {
        code: 'UNREGISTERED_MODEL',
        details: { model: key, registeredModels: Object.keys(table) },
      }
    );
  }
  return price;
}

export function estimateStrictCostUsd(model, usage = {}, customPricing = null) {
  const price = getStrictModelPricing(model, customPricing);
  const input = Math.max(0, Number(usage.input_tokens || 0));
  const cacheWrite = Math.max(0, Number(usage.cache_creation_input_tokens || 0));
  const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens || 0));
  const output = Math.max(0, Number(usage.output_tokens || 0));
  if (![input, cacheWrite, cacheRead, output].every(Number.isFinite)) {
    throw new BudgetError('토큰 사용량에 유효하지 않은 숫자가 포함되어 있습니다.', {
      code: 'LEDGER_ANOMALY',
      details: { model, usage },
    });
  }
  const usd =
    (input * price.input +
      cacheWrite * price.input * 1.25 +
      cacheRead * price.input * 0.1 +
      output * price.output) /
    1_000_000;
  return Number(usd.toFixed(6));
}

// Conservative upper-bound token estimate for UTF-8 text (handles English code + Korean safely).
// English/code is ~0.25-0.35 tok/byte; Korean UTF-8 (3 bytes/char) is ~0.4-0.5 tok/byte.
// Using 0.65 tok/byte + 256 framing overhead provides a strict upper bound so reservations do not under-reserve.
export function estimateWorstCaseInputTokens(text) {
  const bytes = Buffer.byteLength(String(text || ''), 'utf8');
  return Math.ceil(bytes * 0.65) + 256;
}

export function estimateWorstCaseCostUsd({
  model,
  systemPrompt = '',
  userPrompt = '',
  maxTokens,
  cacheWrite = true,
  customPricing = null,
}) {
  const price = getStrictModelPricing(model, customPricing);
  const maxOut = Number(maxTokens);
  if (!Number.isFinite(maxOut) || maxOut <= 0) {
    throw new BudgetError(`유효하지 않은 maxTokens 값입니다: ${String(maxTokens)}`, {
      code: 'INVALID_MAX_TOKENS',
      details: { maxTokens },
    });
  }
  const sysTokens = estimateWorstCaseInputTokens(systemPrompt);
  const userTokens = estimateWorstCaseInputTokens(userPrompt);
  const sysMultiplier = cacheWrite ? 1.25 : 1.0;
  const usd = ((sysTokens * sysMultiplier + userTokens) * price.input + maxOut * price.output) / 1_000_000;
  return Number(Math.max(usd, 0.000001).toFixed(6));
}

function isBusyError(err) {
  const msg = String(err?.message || '').toLowerCase();
  return msg.includes('database is locked') || msg.includes('database is busy') || err?.errcode === 5 || err?.errcode === 6;
}

export class SqliteBudgetGuard {
  constructor(dbPath = DEFAULT_BUDGET_DB_PATH, { busyTimeoutMs = 5000, maxTxRetries = 20, customPricing = null } = {}) {
    this.dbPath = dbPath;
    this.maxTxRetries = maxTxRetries;
    this.customPricing = customPricing;
    ensureDir(path.dirname(dbPath));
    this.db = new DatabaseSync(dbPath);
    this.db.exec(`PRAGMA journal_mode = WAL;`);
    this.db.exec(`PRAGMA synchronous = NORMAL;`);
    this.db.exec(`PRAGMA busy_timeout = ${Math.max(100, Number(busyTimeoutMs) || 5000)};`);
    this._initSchema();
  }

  _initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS budget_reservations (
        reservation_id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        global_scope TEXT,
        task_label TEXT NOT NULL,
        model TEXT NOT NULL,
        attempt INTEGER NOT NULL,
        reserved_usd REAL NOT NULL CHECK (reserved_usd >= 0),
        settled_usd REAL CHECK (settled_usd IS NULL OR settled_usd >= 0),
        status TEXT NOT NULL CHECK (status IN ('RESERVED', 'SETTLED', 'HELD_UNCERTAIN')),
        input_tokens INTEGER,
        cache_write_tokens INTEGER,
        cache_read_tokens INTEGER,
        output_tokens INTEGER,
        reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_budget_scope_status ON budget_reservations(scope, status);
      CREATE INDEX IF NOT EXISTS idx_budget_global_status ON budget_reservations(global_scope, status);
    `);
  }

  _inImmediateTx(fn) {
    let lastErr = null;
    for (let attempt = 0; attempt <= this.maxTxRetries; attempt++) {
      try {
        this.db.exec('BEGIN IMMEDIATE;');
      } catch (err) {
        if (isBusyError(err) && attempt < this.maxTxRetries) {
          lastErr = err;
          continue;
        }
        throw err;
      }
      try {
        const result = fn();
        this.db.exec('COMMIT;');
        return result;
      } catch (err) {
        try {
          this.db.exec('ROLLBACK;');
        } catch {
          // ignore rollback error when already rolled back
        }
        if (isBusyError(err) && attempt < this.maxTxRetries) {
          lastErr = err;
          continue;
        }
        throw err;
      }
    }
    throw lastErr || new BudgetError('SQLite 예산 트랜잭션 잠금 재시도 한도 초과', { code: 'BUDGET_TX_BUSY' });
  }

  _queryEffectiveUsd(whereClause, param) {
    const anomalyRow = this.db
      .prepare(
        `SELECT COUNT(*) AS bad
         FROM budget_reservations
         WHERE ${whereClause}
           AND (
             reserved_usd < 0
             OR (status = 'SETTLED' AND (settled_usd IS NULL OR settled_usd < 0))
             OR status NOT IN ('RESERVED', 'SETTLED', 'HELD_UNCERTAIN')
           )`
      )
      .get(param);
    if (anomalyRow && anomalyRow.bad > 0) {
      throw new BudgetError(`예산 원장 무결성 이상 감지 (badRows=${anomalyRow.bad}). 안전을 위해 중단합니다.`, {
        code: 'LEDGER_ANOMALY',
        details: { badRows: anomalyRow.bad, whereClause, param },
      });
    }

    const row = this.db
      .prepare(
        `SELECT COALESCE(SUM(
           CASE
             WHEN status = 'SETTLED' THEN settled_usd
             WHEN status IN ('RESERVED', 'HELD_UNCERTAIN') THEN reserved_usd
             ELSE 0
           END
         ), 0.0) AS effective_usd
         FROM budget_reservations
         WHERE ${whereClause}`
      )
      .get(param);

    const val = Number(row?.effective_usd ?? 0);
    if (!Number.isFinite(val) || val < 0) {
      throw new BudgetError(`예산 원장 합계 이상 감지 (effective_usd=${String(val)}).`, {
        code: 'LEDGER_ANOMALY',
        details: { val, whereClause, param },
      });
    }
    return Number(val.toFixed(6));
  }

  reserve({
    scope = 'default',
    limitUsd,
    globalScope = null,
    globalLimitUsd = null,
    taskLabel = 'llm-call',
    model,
    attempt = 1,
    worstCaseUsd,
    systemPrompt = '',
    userPrompt = '',
    maxTokens = null,
    cacheWrite = true,
  }) {
    const validLimit = validateBudgetLimit(limitUsd, 'budgetLimitUsd');
    const validGlobalLimit =
      globalScope || globalLimitUsd !== null && globalLimitUsd !== undefined
        ? validateBudgetLimit(globalLimitUsd, 'globalBudgetLimitUsd')
        : null;
    getStrictModelPricing(model, this.customPricing);

    const reserveAmount =
      worstCaseUsd !== undefined && worstCaseUsd !== null
        ? Number(worstCaseUsd)
        : estimateWorstCaseCostUsd({
            model,
            systemPrompt,
            userPrompt,
            maxTokens,
            cacheWrite,
            customPricing: this.customPricing,
          });

    if (!Number.isFinite(reserveAmount) || reserveAmount <= 0) {
      throw new BudgetError(`예약 금액이 유효하지 않습니다 (worstCaseUsd=${String(reserveAmount)}).`, {
        code: 'INVALID_RESERVATION_AMOUNT',
        details: { reserveAmount },
      });
    }

    const reservationId = `res_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const now = new Date().toISOString();

    return this._inImmediateTx(() => {
      const currentScopeUsd = this._queryEffectiveUsd('scope = ?', scope);
      if (currentScopeUsd + reserveAmount > validLimit + 1e-9) {
        throw new BudgetError(
          `예산 상한 초과(${scope}): 현재 사용·예약 $${currentScopeUsd.toFixed(4)} + 신규 최악 예약 $${reserveAmount.toFixed(4)} > 상한 $${validLimit.toFixed(2)}`,
          {
            code: 'BUDGET_EXCEEDED',
            details: {
              scope,
              currentScopeUsd,
              reserveAmount,
              limitUsd: validLimit,
            },
          }
        );
      }

      if (globalScope && validGlobalLimit !== null) {
        const currentGlobalUsd = this._queryEffectiveUsd('global_scope = ?', globalScope);
        if (currentGlobalUsd + reserveAmount > validGlobalLimit + 1e-9) {
          throw new BudgetError(
            `전체 예산 상한 초과(${globalScope}): 현재 사용·예약 $${currentGlobalUsd.toFixed(4)} + 신규 최악 예약 $${reserveAmount.toFixed(4)} > 전체 상한 $${validGlobalLimit.toFixed(2)}`,
            {
              code: 'GLOBAL_BUDGET_EXCEEDED',
              details: {
                globalScope,
                currentGlobalUsd,
                reserveAmount,
                globalLimitUsd: validGlobalLimit,
              },
            }
          );
        }
      }

      this.db
        .prepare(
          `INSERT INTO budget_reservations (
             reservation_id, scope, global_scope, task_label, model, attempt,
             reserved_usd, settled_usd, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'RESERVED', ?, ?)`
        )
        .run(reservationId, scope, globalScope || null, taskLabel, model, attempt, reserveAmount, now, now);

      return {
        reservationId,
        scope,
        globalScope: globalScope || null,
        reservedUsd: reserveAmount,
        effectiveAfterReserveUsd: Number((currentScopeUsd + reserveAmount).toFixed(6)),
      };
    });
  }

  settle(reservationId, { actualCostUsd, usage = null, reason = 'completed' }) {
    const cost = Number(actualCostUsd);
    if (!Number.isFinite(cost) || cost < 0) {
      throw new BudgetError(`정산 비용이 유효하지 않습니다 (actualCostUsd=${String(actualCostUsd)}).`, {
        code: 'LEDGER_ANOMALY',
        details: { reservationId, actualCostUsd },
      });
    }
    const now = new Date().toISOString();
    return this._inImmediateTx(() => {
      const existing = this.db
        .prepare('SELECT reservation_id, reserved_usd, status FROM budget_reservations WHERE reservation_id = ?')
        .get(reservationId);
      if (!existing) {
        throw new BudgetError(`존재하지 않는 예산 예약 ID: ${reservationId}`, {
          code: 'LEDGER_ANOMALY',
          details: { reservationId },
        });
      }
      if (existing.status !== 'RESERVED') {
        throw new BudgetError(`이미 종결된 예약(${existing.status})을 다시 정산할 수 없습니다: ${reservationId}`, {
          code: 'LEDGER_ANOMALY',
          details: { reservationId, status: existing.status },
        });
      }
      this.db
        .prepare(
          `UPDATE budget_reservations
           SET settled_usd = ?,
               status = 'SETTLED',
               input_tokens = ?,
               cache_write_tokens = ?,
               cache_read_tokens = ?,
               output_tokens = ?,
               reason = ?,
               updated_at = ?
           WHERE reservation_id = ? AND status = 'RESERVED'`
        )
        .run(
          Number(cost.toFixed(6)),
          usage?.input_tokens ?? null,
          usage?.cache_creation_input_tokens ?? null,
          usage?.cache_read_input_tokens ?? null,
          usage?.output_tokens ?? null,
          String(reason || 'completed'),
          now,
          reservationId
        );
      return {
        reservationId,
        reservedUsd: existing.reserved_usd,
        settledUsd: Number(cost.toFixed(6)),
        refundedUsd: Number((existing.reserved_usd - cost).toFixed(6)),
      };
    });
  }

  holdUncertain(reservationId, { partialCostUsd = null, usage = null, reason = 'uncertain_billing' } = {}) {
    const now = new Date().toISOString();
    return this._inImmediateTx(() => {
      const existing = this.db
        .prepare('SELECT reservation_id, reserved_usd, status FROM budget_reservations WHERE reservation_id = ?')
        .get(reservationId);
      if (!existing) {
        throw new BudgetError(`존재하지 않는 예산 예약 ID: ${reservationId}`, {
          code: 'LEDGER_ANOMALY',
          details: { reservationId },
        });
      }
      if (existing.status !== 'RESERVED') {
        return { reservationId, heldUsd: existing.reserved_usd, status: existing.status };
      }
      // Keep at least the full worst-case reservation when billing is uncertain (or partial if higher).
      const partial = partialCostUsd !== null && Number.isFinite(Number(partialCostUsd)) ? Number(partialCostUsd) : 0;
      const heldUsd = Number(Math.max(existing.reserved_usd, partial).toFixed(6));
      this.db
        .prepare(
          `UPDATE budget_reservations
           SET reserved_usd = ?,
               status = 'HELD_UNCERTAIN',
               input_tokens = ?,
               cache_write_tokens = ?,
               cache_read_tokens = ?,
               output_tokens = ?,
               reason = ?,
               updated_at = ?
           WHERE reservation_id = ? AND status = 'RESERVED'`
        )
        .run(
          heldUsd,
          usage?.input_tokens ?? null,
          usage?.cache_creation_input_tokens ?? null,
          usage?.cache_read_input_tokens ?? null,
          usage?.output_tokens ?? null,
          String(reason || 'uncertain_billing'),
          now,
          reservationId
        );
      return { reservationId, heldUsd, status: 'HELD_UNCERTAIN' };
    });
  }

  getSummary(scope = 'default', { byGlobalScope = false } = {}) {
    const col = byGlobalScope ? 'global_scope' : 'scope';
    const effectiveUsd = this._queryEffectiveUsd(`${col} = ?`, scope);
    const rows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt,
                COALESCE(SUM(reserved_usd), 0.0) AS sum_reserved,
                COALESCE(SUM(COALESCE(settled_usd, 0.0)), 0.0) AS sum_settled
         FROM budget_reservations
         WHERE ${col} = ?
         GROUP BY status`
      )
      .all(scope);

    const byStatus = {
      RESERVED: { count: 0, usd: 0 },
      SETTLED: { count: 0, usd: 0 },
      HELD_UNCERTAIN: { count: 0, usd: 0 },
    };
    for (const r of rows) {
      byStatus[r.status] = {
        count: Number(r.cnt),
        usd: Number((r.status === 'SETTLED' ? r.sum_settled : r.sum_reserved).toFixed(6)),
      };
    }
    return {
      scope,
      effectiveUsd,
      settledUsd: byStatus.SETTLED.usd,
      reservedUsd: byStatus.RESERVED.usd,
      heldUncertainUsd: byStatus.HELD_UNCERTAIN.usd,
      countsByStatus: {
        RESERVED: byStatus.RESERVED.count,
        SETTLED: byStatus.SETTLED.count,
        HELD_UNCERTAIN: byStatus.HELD_UNCERTAIN.count,
      },
    };
  }

  close() {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close errors
      }
      this.db = null;
    }
  }
}

export function removeBudgetDbFiles(dbPath) {
  for (const suffix of ['', '-wal', '-shm']) {
    const p = `${dbPath}${suffix}`;
    if (fs.existsSync(p)) {
      try {
        fs.unlinkSync(p);
      } catch {
        // ignore cleanup race
      }
    }
  }
}
