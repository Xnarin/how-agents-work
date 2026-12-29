export class InterruptSignal extends Error {
  constructor(prompt, { metadata = {} } = {}) {
    super(prompt);
    this.name = 'InterruptSignal';
    this.isInterrupt = true;
    this.prompt = prompt;
    this.metadata = metadata;
  }
}

export class CheckpointWriteError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CheckpointWriteError';
  }
}
