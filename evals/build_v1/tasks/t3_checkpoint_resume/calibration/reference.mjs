import { InMemoryCheckpointStore } from './checkpoint_store.mjs';

function stripEphemeral(value) {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(stripEphemeral);
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    if (k.startsWith('_ephemeral') || k === 'cache_control') continue;
    out[k] = stripEphemeral(v);
  }
  return out;
}

export async function runWorkflow(
  runId,
  initialState,
  steps,
  { checkpointStore = new InMemoryCheckpointStore(), resumePayload = null } = {}
) {
  const saved = await checkpointStore.load(runId);
  const completedIds = new Set(saved?.completedStepIds || []);
  let state = saved?.state !== undefined ? structuredClone(saved.state) : structuredClone(initialState);

  const executedSteps = [];
  const replayedSteps = [];

  for (const step of steps) {
    if (completedIds.has(step.id)) {
      replayedSteps.push(step.id);
      continue;
    }
    const nextState = await step.run(structuredClone(state), {
      runId,
      stepId: step.id,
      resumePayload,
    });
    const cleanState = stripEphemeral(nextState);
    const nextCompleted = [...completedIds, step.id];
    // Write-before-advance: persist checkpoint BEFORE updating local progress or advancing.
    await checkpointStore.save(runId, {
      runId,
      completedStepIds: nextCompleted,
      state: cleanState,
    });
    completedIds.add(step.id);
    state = cleanState;
    executedSteps.push(step.id);
  }

  return {
    runId,
    status: 'completed',
    state,
    executedSteps,
    replayedSteps,
  };
}
