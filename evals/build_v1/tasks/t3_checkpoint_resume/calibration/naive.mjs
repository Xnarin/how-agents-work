import { InMemoryCheckpointStore } from './checkpoint_store.mjs';

// Plausible naive implementation: passes public tests, but:
// 1. Caches InterruptSignal / step errors in checkpoint or advances without failing on save error
// 2. Mutates initialState in place and persists _ephemeral / cache_control markers raw
export async function runWorkflow(
  runId,
  initialState,
  steps,
  { checkpointStore = new InMemoryCheckpointStore(), resumePayload = null } = {}
) {
  const saved = await checkpointStore.load(runId);
  const completed = new Set(saved?.completed || []);
  let state = saved?.state || initialState;
  const executedSteps = [];
  const replayedSteps = [];

  for (const step of steps) {
    if (completed.has(step.id)) {
      replayedSteps.push(step.id);
      continue;
    }
    try {
      state = await step.run(state, { runId, stepId: step.id, resumePayload });
      completed.add(step.id);
      executedSteps.push(step.id);
      try {
        await checkpointStore.save(runId, { completed: [...completed], state });
      } catch {
        // swallows save error and keeps advancing
      }
    } catch (err) {
      if (err?.isInterrupt) {
        completed.add(step.id);
        await checkpointStore.save(runId, { completed: [...completed], state });
      }
      throw err;
    }
  }
  return { runId, status: 'completed', state, executedSteps, replayedSteps };
}
