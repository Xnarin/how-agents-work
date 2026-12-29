import { UsageTracker } from './context.mjs';

/**
 * Sequential reference execution: runs each task in order using ctx.
 */
export async function runTasksSequential(tasks, workerFn, ctx) {
  const results = [];
  for (let i = 0; i < tasks.length; i++) {
    const workerCtx = {
      ...ctx,
      metadata: structuredClone(ctx.metadata || {}),
    };
    results.push(await workerFn(tasks[i], workerCtx, i));
  }
  return results;
}

/**
 * TODO: Implement concurrent subtask execution honoring concurrency, order, isolation,
 * parent usageTracker totals, budget enforcement, and optional AbortSignal.
 */
export async function runTasksParallel(tasks, workerFn, ctx, { concurrency = 4, signal = null } = {}) {
  throw new Error('Not implemented');
}
