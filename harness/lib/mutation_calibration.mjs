import { isAuthenticTestBodyKill } from '../../evals/mutation_v1/scoring_rules.mjs';

export function calibrationNodeIds(run, target, witnessKill = false) {
  if (!run || run.timedOut !== false || run.infraError !== null ||
      run.exitCode !== (witnessKill ? 1 : 0) || !Number.isFinite(run.durationMs) ||
      run.durationMs < 0 || run.durationMs >= (witnessKill ? 30_000 : 60_000) ||
      !Array.isArray(run.collectionErrors) || run.collectionErrors.length ||
      !Array.isArray(run.collectedNodeIds) || !run.collectedNodeIds.length ||
      !Array.isArray(run.outcomes) || run.outcomes.length !== run.collectedNodeIds.length) return null;

  const nodes = new Set(run.collectedNodeIds);
  if (nodes.size !== run.collectedNodeIds.length) return null;
  for (const outcome of run.outcomes) {
    if (!outcome || typeof outcome.nodeid !== 'string' || !outcome.nodeid.startsWith(target + '::') ||
        outcome.nodeid.length <= target.length + 2 || outcome.filePath !== target ||
        !nodes.delete(outcome.nodeid) || outcome.wasxfail !== false ||
        outcome.setup !== 'passed' || outcome.teardown !== 'passed') return null;
    if (outcome.call === 'passed') {
      if (outcome.callErrorType != null || outcome.callLongrepr != null) return null;
    } else if (!witnessKill || typeof outcome.callLongrepr !== 'string' ||
               !outcome.callLongrepr.trim() || !isAuthenticTestBodyKill(outcome)) {
      return null;
    }
  }
  return [...run.collectedNodeIds].sort();
}

