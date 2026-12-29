import { InMemoryCheckpointStore } from './checkpoint_store.mjs';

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
    const nextCompleted = [...completedIds, step.id];
    // Write-before-advance: persist checkpoint BEFORE updating local progress or advancing.
    await checkpointStore.save(runId, {
      runId,
      completedStepIds: nextCompleted,
      state: nextState,
    });
    completedIds.add(step.id);
    state = nextState;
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
