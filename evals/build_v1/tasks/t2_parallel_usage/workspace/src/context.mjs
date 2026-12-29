export class BudgetLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BudgetLimitError';
  }
}

export class UsageTracker {
  constructor() {
    this._inputTokens = 0;
    this._outputTokens = 0;
    this._costUsd = 0;
    this._calls = 0;
  }

  add({ inputTokens = 0, outputTokens = 0, costUsd = 0 } = {}) {
    this._inputTokens += inputTokens;
    this._outputTokens += outputTokens;
    this._costUsd = Number((this._costUsd + costUsd).toFixed(6));
    this._calls += 1;
  }

  merge(other) {
    if (!other || other === this) return;
    const snap = typeof other.snapshot === 'function' ? other.snapshot() : other;
    this._inputTokens += snap.inputTokens || 0;
    this._outputTokens += snap.outputTokens || 0;
    this._costUsd = Number((this._costUsd + (snap.costUsd || 0)).toFixed(6));
    this._calls += snap.calls || 0;
  }

  snapshot() {
    return {
      inputTokens: this._inputTokens,
      outputTokens: this._outputTokens,
      costUsd: this._costUsd,
      calls: this._calls,
    };
  }
}

export class CallBudget {
  constructor(limit = null) {
    this._limit = limit;
    this._used = 0;
  }

  reserve(n = 1) {
    if (this._limit !== null && this._used + n > this._limit) {
      throw new BudgetLimitError(`Budget limit ${this._limit} exceeded (used=${this._used}, requested=${n})`);
    }
    this._used += n;
  }

  used() {
    return this._used;
  }
}

export function createRunContext({ model = 'default', metadata = {}, usageTracker = new UsageTracker(), budget = new CallBudget(null) } = {}) {
  return {
    model,
    metadata,
    usageTracker,
    budget,
  };
}
