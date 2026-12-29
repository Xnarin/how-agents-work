export class TransientToolError extends Error {
  constructor(message, { statusCode = 503 } = {}) {
    super(message);
    this.name = 'TransientToolError';
    this.retryable = true;
    this.statusCode = statusCode;
  }
}

export class ValidationToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationToolError';
    this.retryable = false;
  }
}

export class BudgetExceededError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BudgetExceededError';
    this.retryable = false;
  }
}

export class AmbiguousOutcomeError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AmbiguousOutcomeError';
    this.outcomeUncertain = true;
  }
}

export class IdempotencyConflictError extends Error {
  constructor(message) {
    super(message);
    this.name = 'IdempotencyConflictError';
  }
}

export class UnknownToolError extends Error {
  constructor(message) {
    super(message);
    this.name = 'UnknownToolError';
  }
}
