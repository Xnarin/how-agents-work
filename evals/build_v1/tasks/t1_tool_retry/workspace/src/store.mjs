/**
 * Execution store tracking tool-call lifecycle records keyed by callId.
 * Record shape:
 *   {
 *     status: 'pending' | 'completed' | 'failed' | 'unknown',
 *     toolName: string,
 *     canonicalArgs: string,
 *     result?: any,
 *     errorName?: string
 *   }
 */
export class InMemoryExecutionStore {
  constructor() {
    this._records = new Map();
  }

  get(callId) {
    const rec = this._records.get(callId);
    return rec ? structuredClone(rec) : null;
  }

  set(callId, record) {
    this._records.set(callId, structuredClone(record));
  }

  has(callId) {
    return this._records.has(callId);
  }

  size() {
    return this._records.size;
  }
}
