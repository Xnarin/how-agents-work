/**
 * Checkpoint store persisting workflow snapshots as JSON-serializable records.
 */
export class InMemoryCheckpointStore {
  constructor() {
    this._snapshots = new Map();
  }

  async load(runId) {
    const raw = this._snapshots.get(runId);
    return raw ? JSON.parse(raw) : null;
  }

  async save(runId, snapshot) {
    // Real durable stores serialize to JSON; non-serializable transient values fail or corrupt.
    this._snapshots.set(runId, JSON.stringify(snapshot));
  }

  async clear(runId) {
    this._snapshots.delete(runId);
  }
}
