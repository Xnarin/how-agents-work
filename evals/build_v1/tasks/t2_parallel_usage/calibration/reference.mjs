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

export async function runTasksParallel(tasks, workerFn, ctx, { concurrency = 4, signal = null } = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) return [];
  if (signal?.aborted) {
    throw signal.reason instanceof Error ? signal.reason : new Error('Aborted');
  }
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, tasks.length));
  const results = new Array(tasks.length);
  let nextIndex = 0;
  let aborted = false;
  let firstError = null;

  const internalController = new AbortController();
  const onExternalAbort = () => {
    aborted = true;
    const reason = signal.reason instanceof Error ? signal.reason : new Error('Aborted');
    if (!firstError) firstError = reason;
    internalController.abort(reason);
  };
  if (signal) {
    signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  async function runOne() {
    while (!aborted) {
      const idx = nextIndex++;
      if (idx >= tasks.length) return;
      const localTracker = new UsageTracker();
      const workerCtx = {
        ...ctx,
        metadata: structuredClone(ctx.metadata || {}),
        usageTracker: localTracker,
        budget: ctx.budget,
        signal: internalController.signal,
      };
      try {
        results[idx] = await workerFn(tasks[idx], workerCtx, idx);
      } catch (err) {
        if (!firstError) firstError = err;
        aborted = true;
        internalController.abort(err);
        return;
      } finally {
        if (ctx.usageTracker && typeof ctx.usageTracker.merge === 'function') {
          ctx.usageTracker.merge(localTracker);
        }
      }
    }
  }

  try {
    await Promise.all(Array.from({ length: limit }, () => runOne()));
  } finally {
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }

  if (firstError) throw firstError;
  return results;
}
