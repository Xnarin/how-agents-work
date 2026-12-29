import { InMemoryCheckpointStore } from './checkpoint_store.mjs';

/**
 * Step descriptor:
 *   { id: string, run: async (state, ctx) => nextState }
 */
export async function runWorkflow(
  runId,
  initialState,
  steps,
  { checkpointStore = new InMemoryCheckpointStore(), resumePayload = null } = {}
) {
  let state = initialState;
  const executedSteps = [];
  for (const step of steps) {
    state = await step.run(state, { runId, stepId: step.id, resumePayload });
    executedSteps.push(step.id);
  }
  return {
    runId,
    status: 'completed',
    state,
    executedSteps,
    replayedSteps: [],
  };
}
