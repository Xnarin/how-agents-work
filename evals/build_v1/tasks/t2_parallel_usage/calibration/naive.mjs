import { UsageTracker } from './context.mjs';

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

// Plausible naive bug (mirrors dspy#11285): isolates worker context by cloning usageTracker & budget
// without merging usage back or sharing parent budget, and ignores AbortSignal.
export async function runTasksParallel(tasks, workerFn, ctx, { concurrency = 4 } = {}) {
  const limit = Math.max(1, Math.min(concurrency, tasks.length));
  const results = new Array(tasks.length);
  let idx = 0;
  async function worker() {
    while (idx < tasks.length) {
      const i = idx++;
      const workerCtx = {
        ...ctx,
        metadata: structuredClone(ctx.metadata || {}),
        usageTracker: new UsageTracker(),
      };
      results[i] = await workerFn(tasks[i], workerCtx, i);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}
