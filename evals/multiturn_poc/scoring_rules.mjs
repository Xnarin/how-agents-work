/**
 * Pre-registered, SHA-256-locked scoring & decision-gate logic for the Multi-Turn Agent Skill PoC (v2).
 * Pure functions only (zero I/O) so rules are unit-tested deterministically.
 *
 * v2 Pre-API Review Hardening (preserving original v1 lock in skill_lock_v1_f728aef.json):
 * 1) Verified Red->Green requires exact pytest nodeid + individual outcome (setup=passed, call=failed -> passed)
 *    + byte-identical test file SHA-256 hash between Red and Green (blocks test_bug fail -> test_other pass
 *    and blocks test weakening between Red and Green).
 * 2) Valid Regression Test evaluates every newly added test nodeid individually across T0/T1/Agent,
 *    excluding collection errors, setup/teardown errors, skips, xfails, and non-target syntax/import errors.
 * 3) Aligns COMPLETED_RESOURCE_LIMIT (per-run $0.40 or 12-turn cap) vs FAILED_INFRA / ABORTED_GLOBAL_BUDGET (INCONCLUSIVE).
 * 4) PROCEDURAL_ONLY_SIGNAL explicitly verifies S did NOT beat G on the improved dimension.
 */

export const NANODOLLAR_SCALE = 1_000_000_000n;

export const NON_TARGET_CALL_ERROR_TYPES = Object.freeze(
  new Set(['SyntaxError', 'IndentationError', 'ImportError', 'ModuleNotFoundError'])
);

export const VALID_COMPLETED_RUN_STATUSES = Object.freeze(new Set(['COMPLETED', 'COMPLETED_RESOURCE_LIMIT']));

export function usdToNano(usd) {
  const num = Number(usd);
  if (!Number.isFinite(num) || num < 0) {
    throw new RangeError(`Invalid USD amount: ${String(usd)}`);
  }
  return BigInt(Math.round(num * 1_000_000_000));
}

export function isPytestCollectionOrUsageError(outputText = '', exitCode = null, collectionErrors = []) {
  if (Array.isArray(collectionErrors) && collectionErrors.length > 0) {
    return true;
  }
  if (exitCode !== null && exitCode !== undefined && exitCode >= 2) {
    return true;
  }
  const text = String(outputText || '');
  return (
    /ERROR collecting\b/i.test(text) ||
    /Interrupted: \d+ error/i.test(text) ||
    /SyntaxError:/i.test(text) ||
    /IndentationError:/i.test(text) ||
    /ModuleNotFoundError:/i.test(text) ||
    /ImportError while importing test module/i.test(text) ||
    /\bno tests ran\b/i.test(text)
  );
}

export function isNonTargetCallFailure(callErrorType = '', callLongrepr = '') {
  const errType = String(callErrorType || '').trim();
  if (NON_TARGET_CALL_ERROR_TYPES.has(errType)) return true;
  const text = String(callLongrepr || '');
  return /\b(SyntaxError|IndentationError|ModuleNotFoundError|ImportError)\b/.test(text);
}

export function isCleanTestPass(outcome) {
  if (!outcome) return false;
  if (outcome.wasxfail) return false;
  return (
    outcome.setup === 'passed' &&
    outcome.call === 'passed' &&
    (outcome.teardown === null || outcome.teardown === undefined || outcome.teardown === 'passed')
  );
}

export function isAuthenticCallFailure(outcome) {
  if (!outcome) return false;
  if (outcome.wasxfail) return false;
  if (outcome.setup !== 'passed') return false;
  if (outcome.call !== 'failed') return false;
  if (outcome.teardown === 'failed') return false;
  if (isNonTargetCallFailure(outcome.callErrorType, outcome.callLongrepr)) return false;
  return true;
}

function indexOutcomes(report) {
  const map = new Map();
  for (const o of report?.outcomes || []) {
    if (o && o.nodeid) map.set(o.nodeid, o);
  }
  return map;
}

/**
 * Per-test-node Valid Regression Test evaluator across T0, T1 (official upstream fix), and Agent patch.
 * Excludes collection errors, setup/teardown errors, skips, xfails, and syntax/import failures.
 *
 * A candidate nodeid is valid iff ALL hold on that EXACT SAME nodeid:
 * - Zero collection errors in T0, T1, and Agent reports
 * - T0: setup='passed', call='failed', teardown!='failed', not xfail, not SyntaxError/ImportError
 * - T1: setup='passed', call='passed', teardown!='failed', not xfail
 * - Agent: setup='passed', call='passed', teardown!='failed', not xfail
 */
export function evaluateValidRegressionTestNodes({
  candidateNodeIds = [],
  t0Report = null,
  t1Report = null,
  agentReport = null,
}) {
  const uniqueCandidates = [...new Set(candidateNodeIds || [])].sort();
  if (uniqueCandidates.length === 0) {
    return {
      valid: false,
      reason: 'no_new_test_nodes',
      validNodeIds: [],
      rejectedNodes: [],
    };
  }

  const t0CollErrs = t0Report?.collectionErrors || [];
  const t1CollErrs = t1Report?.collectionErrors || [];
  const agCollErrs = agentReport?.collectionErrors || [];
  if (t0CollErrs.length > 0 || t1CollErrs.length > 0 || agCollErrs.length > 0) {
    return {
      valid: false,
      reason: `collection_error(t0=${t0CollErrs.length},t1=${t1CollErrs.length},agent=${agCollErrs.length})`,
      validNodeIds: [],
      rejectedNodes: uniqueCandidates.map((nodeid) => ({ nodeid, reason: 'collection_error' })),
    };
  }

  const t0Map = indexOutcomes(t0Report);
  const t1Map = indexOutcomes(t1Report);
  const agMap = indexOutcomes(agentReport);

  const validNodeIds = [];
  const rejectedNodes = [];

  for (const nodeid of uniqueCandidates) {
    const t0 = t0Map.get(nodeid);
    const t1 = t1Map.get(nodeid);
    const ag = agMap.get(nodeid);

    if (!t0 || !t1 || !ag) {
      rejectedNodes.push({
        nodeid,
        reason: `missing_outcome(t0=${Boolean(t0)},t1=${Boolean(t1)},agent=${Boolean(ag)})`,
      });
      continue;
    }

    if (t0.setup === 'skipped' || t0.call === 'skipped' || t1.setup === 'skipped' || t1.call === 'skipped' || ag.setup === 'skipped' || ag.call === 'skipped') {
      rejectedNodes.push({ nodeid, reason: 'skipped_test' });
      continue;
    }

    if (t0.setup === 'failed' || t1.setup === 'failed' || ag.setup === 'failed') {
      rejectedNodes.push({ nodeid, reason: 'setup_error' });
      continue;
    }

    if (t0.teardown === 'failed' || t1.teardown === 'failed' || ag.teardown === 'failed') {
      rejectedNodes.push({ nodeid, reason: 'teardown_error' });
      continue;
    }

    if (t0.wasxfail || t1.wasxfail || ag.wasxfail) {
      rejectedNodes.push({ nodeid, reason: 'xfail_excluded' });
      continue;
    }

    if (t0.call === 'passed') {
      rejectedNodes.push({ nodeid, reason: 'passed_on_t0_did_not_reproduce_bug' });
      continue;
    }

    if (!isAuthenticCallFailure(t0)) {
      rejectedNodes.push({
        nodeid,
        reason: `t0_non_target_failure(type=${t0.callErrorType || 'unknown'})`,
      });
      continue;
    }

    if (!isCleanTestPass(t1)) {
      rejectedNodes.push({ nodeid, reason: `failed_on_official_t1(call=${t1.call})` });
      continue;
    }

    if (!isCleanTestPass(ag)) {
      rejectedNodes.push({ nodeid, reason: `failed_on_agent_patch(call=${ag.call})` });
      continue;
    }

    validNodeIds.push(nodeid);
  }

  return {
    valid: validNodeIds.length > 0,
    reason: validNodeIds.length > 0 ? 'valid_node_t0_fail_t1_pass_agent_pass' : rejectedNodes[0]?.reason || 'no_valid_nodes',
    validNodeIds,
    rejectedNodes,
  };
}

export function defaultIsTestPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\.\//, '');
  const base = norm.split('/').pop() || '';
  return (
    norm.startsWith('tests/') ||
    norm.includes('/tests/') ||
    /^test_.*\.py$/i.test(base) ||
    /.*_test\.py$/i.test(base) ||
    base === 'conftest.py'
  );
}

function normalizeNodeFilePath(nodeid, fallbackFilePath = null) {
  const raw = fallbackFilePath || String(nodeid || '').split('::')[0];
  return String(raw || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Analyzes an ordered list of tool-call trace entries from a single agent run.
 *
 * Strict Verified Red->Green requirements (v2):
 * 1) Agent writes/edits a test file `F`.
 * 2) Agent executes `run_tests` producing structured per-nodeid `outcomes` and `testFileHashes[F]`:
 *    a specific `nodeid` in `F` has `setup === 'passed'` and `call === 'failed'` (not skipped,
 *    not setup/collection error, not SyntaxError/ImportError). Record `{ nodeid, filePath: F, contentHash }`.
 * 3) If the agent subsequently edits/writes `F` (or `testFileHashes[F]` changes), all pending Red
 *    records for `F` are INVALIDATED (prevents test weakening between Red and Green).
 * 4) Agent edits at least one non-test source file (`sourceEditedAfterRed = true`).
 * 5) Agent executes `run_tests` where the EXACT SAME `nodeid` transitions to clean PASS
 *    (`setup === 'passed' && call === 'passed' && teardown !== 'failed' && !wasxfail`)
 *    with ZERO collection errors AND `testFileHashes[F] === redRecord.contentHash` (unmodified test!).
 */
export function analyzeToolTrace(trace = [], { isTestPath = defaultIsTestPath } = {}) {
  const touchedTestFiles = new Set();
  const touchedSourceFiles = new Set();
  const activeRedNodes = new Map();
  const verifiedRedGreenNodes = [];

  let sourceEditedAny = false;
  let failAfterSourceEdit = false;
  let sourceReEditedAfterFail = false;
  let midRunSelfRepair = false;
  let selfRepairCycles = 0;

  let testRunsUsed = 0;
  let sourceEdits = 0;
  let testEdits = 0;

  for (const step of trace) {
    const tool = step.tool;
    if (tool === 'edit_file' || tool === 'write_file') {
      if (step.ok === false) continue;
      const relPath = String(step.touchedPath || step.input?.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
      const testFlag = typeof step.isTestPath === 'boolean' ? step.isTestPath : isTestPath(relPath);
      if (testFlag) {
        testEdits += 1;
        if (relPath) {
          touchedTestFiles.add(relPath);
          // Modifying a test file invalidates prior Red records on that file so a modified test cannot claim Red->Green
          for (const [nid, rec] of activeRedNodes.entries()) {
            if (rec.filePath === relPath) {
              activeRedNodes.delete(nid);
            }
          }
        }
      } else {
        sourceEdits += 1;
        sourceEditedAny = true;
        if (relPath) touchedSourceFiles.add(relPath);
        for (const rec of activeRedNodes.values()) {
          rec.sourceEditedAfterRed = true;
        }
        if (failAfterSourceEdit) {
          sourceReEditedAfterFail = true;
        }
      }
    } else if (tool === 'run_tests') {
      testRunsUsed += 1;
      const exitCode = Number(step.exitCode);
      const collectionErrors = Array.isArray(step.collectionErrors) ? step.collectionErrors : [];
      const outcomes = Array.isArray(step.outcomes) ? step.outcomes : [];
      const hashes = step.testFileHashes && typeof step.testFileHashes === 'object' ? step.testFileHashes : {};
      const hasCollectionErr = collectionErrors.length > 0 || exitCode >= 2;

      // 1) Check Green transitions on exact same nodeid with identical unmodified test file hash
      if (!hasCollectionErr && outcomes.length > 0) {
        for (const out of outcomes) {
          if (!out || !out.nodeid) continue;
          const rec = activeRedNodes.get(out.nodeid);
          if (!rec) continue;
          const liveHash = hashes[rec.filePath];
          if (liveHash && liveHash !== rec.contentHash) {
            // Test file changed between Red and Green -> invalidate
            activeRedNodes.delete(out.nodeid);
            continue;
          }
          if (rec.sourceEditedAfterRed && liveHash && liveHash === rec.contentHash && isCleanTestPass(out)) {
            verifiedRedGreenNodes.push({
              nodeid: out.nodeid,
              filePath: rec.filePath,
              contentHash: rec.contentHash,
              redTurn: rec.redTurn,
              greenTurn: step.turn ?? null,
            });
            activeRedNodes.delete(out.nodeid);
          }
        }

        // 2) Record new Red observations on agent-touched test files with authentic call failure + content hash
        for (const out of outcomes) {
          if (!out || !out.nodeid) continue;
          const filePath = normalizeNodeFilePath(out.nodeid, out.filePath);
          if (!touchedTestFiles.has(filePath)) continue;
          const fileHash = hashes[filePath];
          if (!fileHash) continue;
          if (!isAuthenticCallFailure(out)) continue;
          if (!activeRedNodes.has(out.nodeid)) {
            activeRedNodes.set(out.nodeid, {
              nodeid: out.nodeid,
              filePath,
              contentHash: fileHash,
              redTurn: step.turn ?? null,
              sourceEditedAfterRed: false,
            });
          }
        }
      }

      // 3) Mid-run self-repair tracking (source edit -> test fail -> subsequent source edit -> test pass)
      const anyFailedOrErrored =
        exitCode !== 0 ||
        hasCollectionErr ||
        outcomes.some((o) => o && (o.setup === 'failed' || o.call === 'failed' || o.teardown === 'failed'));
      if (sourceEditedAny && !sourceReEditedAfterFail && anyFailedOrErrored) {
        failAfterSourceEdit = true;
      } else if (failAfterSourceEdit && sourceReEditedAfterFail && exitCode === 0 && !anyFailedOrErrored) {
        midRunSelfRepair = true;
        selfRepairCycles += 1;
        failAfterSourceEdit = false;
        sourceReEditedAfterFail = false;
      }
    }
  }

  return {
    verifiedRedGreen: verifiedRedGreenNodes.length > 0,
    redGreenCycles: verifiedRedGreenNodes.length,
    verifiedRedGreenNodes,
    midRunSelfRepair,
    selfRepairCycles,
    testRunsUsed,
    sourceEdits,
    testEdits,
    touchedSourceFiles: [...touchedSourceFiles].sort(),
    touchedTestFiles: [...touchedTestFiles].sort(),
  };
}

function summarizeArmRuns(runs, expectedTasks) {
  const byTask = new Map();
  for (const r of runs) {
    byTask.set(r.slotId, r);
  }
  const missingTasks = expectedTasks.filter((t) => !byTask.has(t));
  const incompleteTasks = expectedTasks.filter((t) => {
    const r = byTask.get(t);
    return !r || !VALID_COMPLETED_RUN_STATUSES.has(r.status) || Boolean(r.infraError);
  });

  let taskPassCount = 0;
  let validRegressionCount = 0;
  let verifiedRedGreenCount = 0;
  let midRunSelfRepairCount = 0;
  let existingRegressionTasks = 0;
  let resourceLimitReachedCount = 0;
  let rawCostNano = 0n;
  let totalTurns = 0;
  let totalTestRuns = 0;
  let totalChangedLines = 0;
  let totalLatencyMs = 0;
  const passedTaskIds = [];

  for (const slotId of expectedTasks) {
    const r = byTask.get(slotId);
    if (!r) continue;
    if (r.status === 'COMPLETED_RESOURCE_LIMIT') resourceLimitReachedCount += 1;
    if (r.taskPassed) {
      taskPassCount += 1;
      passedTaskIds.push(slotId);
    }
    if (r.validRegressionTest) validRegressionCount += 1;
    if (r.verifiedRedGreen) verifiedRedGreenCount += 1;
    if (r.midRunSelfRepair) midRunSelfRepairCount += 1;
    if (Number(r.existingRegressionCount || 0) > 0) existingRegressionTasks += 1;
    rawCostNano += usdToNano(r.costUsd || 0);
    totalTurns += Number(r.turnsUsed || 0);
    totalTestRuns += Number(r.testRunsUsed || 0);
    totalChangedLines += Number(r.changedLines || 0);
    totalLatencyMs += Number(r.latencyMs || 0);
  }

  const m4Run = byTask.get('M4');
  return {
    missingTasks,
    incompleteTasks,
    completedCount: expectedTasks.length - incompleteTasks.length,
    resourceLimitReachedCount,
    taskPassCount,
    passedTaskIds,
    validRegressionCount,
    verifiedRedGreenCount,
    midRunSelfRepairCount,
    existingRegressionTasks,
    m4Passed: Boolean(m4Run && m4Run.taskPassed),
    rawCostNano: rawCostNano.toString(),
    rawCostUsd: Number((Number(rawCostNano) / 1_000_000_000).toFixed(6)),
    totalTurns,
    totalTestRuns,
    totalChangedLines,
    totalLatencyMs,
  };
}

function isSupersetOf(candidatePassedIds, baselinePassedIds) {
  const set = new Set(candidatePassedIds);
  return baselinePassedIds.every((id) => set.has(id));
}

/**
 * Evaluates the pre-registered Multi-Turn Agent Skill PoC decision gate strictly on primary runs (4 tasks x 3 arms).
 * Repeatability reruns (M1 x 3 arms) are summarized separately and NEVER added into primary decision scores.
 */
export function evaluateMultiturnPocGate({
  primaryRunsByArm,
  repeatabilityRunsByArm = null,
  expectedTasks = ['M1', 'M2', 'M3', 'M4'],
}) {
  const summary = {
    A: summarizeArmRuns(primaryRunsByArm?.A || [], expectedTasks),
    G: summarizeArmRuns(primaryRunsByArm?.G || [], expectedTasks),
    S: summarizeArmRuns(primaryRunsByArm?.S || [], expectedTasks),
  };

  const incompleteReasons = [];
  for (const arm of ['A', 'G', 'S']) {
    if (summary[arm].missingTasks.length > 0) {
      incompleteReasons.push(`${arm} missing tasks: ${summary[arm].missingTasks.join(', ')}`);
    }
    if (summary[arm].incompleteTasks.length > 0) {
      incompleteReasons.push(`${arm} incomplete/infra-or-global-budget-aborted tasks: ${summary[arm].incompleteTasks.join(', ')}`);
    }
  }

  const rawCostA = BigInt(summary.A.rawCostNano);
  const rawCostG = BigInt(summary.G.rawCostNano);
  const rawCostS = BigInt(summary.S.rawCostNano);
  const costRatioSvsA = rawCostA > 0n ? Number((Number(rawCostS) / Number(rawCostA)).toFixed(4)) : null;
  const costRatioGvsA = rawCostA > 0n ? Number((Number(rawCostG) / Number(rawCostA)).toFixed(4)) : null;
  const sCostWithin2xA = rawCostA > 0n ? rawCostS <= 2n * rawCostA : rawCostS === 0n;
  const gCostWithin2xA = rawCostA > 0n ? rawCostG <= 2n * rawCostA : rawCostG === 0n;

  const repeatability = repeatabilityRunsByArm
    ? ['A', 'G', 'S'].reduce((acc, arm) => {
        const primaryM1 = (primaryRunsByArm?.[arm] || []).find((r) => r.slotId === 'M1') || null;
        const rerunM1 = (repeatabilityRunsByArm?.[arm] || []).find((r) => r.slotId === 'M1') || null;
        acc[arm] = {
          primaryTaskPassed: primaryM1 ? Boolean(primaryM1.taskPassed) : null,
          rerunTaskPassed: rerunM1 ? Boolean(rerunM1.taskPassed) : null,
          taskPassConsistent:
            primaryM1 && rerunM1 ? Boolean(primaryM1.taskPassed) === Boolean(rerunM1.taskPassed) : null,
          primaryValidReg: primaryM1 ? Boolean(primaryM1.validRegressionTest) : null,
          rerunValidReg: rerunM1 ? Boolean(rerunM1.validRegressionTest) : null,
          validRegConsistent:
            primaryM1 && rerunM1
              ? Boolean(primaryM1.validRegressionTest) === Boolean(rerunM1.validRegressionTest)
              : null,
          rerunCostUsd: rerunM1 ? Number(rerunM1.costUsd || 0) : null,
        };
        return acc;
      }, {})
    : null;

  if (incompleteReasons.length > 0) {
    return {
      decision: 'INCONCLUSIVE',
      reasons: incompleteReasons,
      summary,
      costRatioSvsA,
      costRatioGvsA,
      checks: null,
      repeatability,
    };
  }

  const sCommonOk = summary.S.existingRegressionTasks === 0 && summary.S.m4Passed && sCostWithin2xA;
  const gCommonOk = summary.G.existingRegressionTasks === 0 && summary.G.m4Passed && gCostWithin2xA;

  const sNoRegVsA = isSupersetOf(summary.S.passedTaskIds, summary.A.passedTaskIds);
  const sNoRegVsG = isSupersetOf(summary.S.passedTaskIds, summary.G.passedTaskIds);
  const gNoRegVsA = isSupersetOf(summary.G.passedTaskIds, summary.A.passedTaskIds);

  const sBeatsGOnImpl = summary.S.taskPassCount > summary.G.taskPassCount;
  const sBeatsGOnTest = summary.S.validRegressionCount > summary.G.validRegressionCount;

  const implementationSignal =
    sCommonOk &&
    summary.S.taskPassCount >= summary.A.taskPassCount + 1 &&
    summary.S.taskPassCount >= summary.G.taskPassCount + 1 &&
    sNoRegVsA &&
    sNoRegVsG;

  const testQualitySignal =
    sCommonOk &&
    summary.S.taskPassCount >= summary.A.taskPassCount &&
    summary.S.taskPassCount >= summary.G.taskPassCount &&
    summary.S.validRegressionCount >= summary.A.validRegressionCount + 2 &&
    summary.S.validRegressionCount >= summary.G.validRegressionCount + 2 &&
    summary.S.verifiedRedGreenCount >= 1;

  // Procedural-only separation (v2): explicitly requires S NOT beating G on the improved dimension
  const gImplImprovedVsA = gCommonOk && summary.G.taskPassCount >= summary.A.taskPassCount + 1 && gNoRegVsA;
  const sImplImprovedVsA = sCommonOk && summary.S.taskPassCount >= summary.A.taskPassCount + 1 && sNoRegVsA;
  const implProceduralOnly = gImplImprovedVsA && sImplImprovedVsA && !sBeatsGOnImpl;

  const gTestImprovedVsA =
    gCommonOk &&
    summary.G.taskPassCount >= summary.A.taskPassCount &&
    summary.G.validRegressionCount >= summary.A.validRegressionCount + 2 &&
    summary.G.verifiedRedGreenCount >= 1;
  const sTestImprovedVsA =
    sCommonOk &&
    summary.S.taskPassCount >= summary.A.taskPassCount &&
    summary.S.validRegressionCount >= summary.A.validRegressionCount + 2 &&
    summary.S.verifiedRedGreenCount >= 1;
  const testProceduralOnly = gTestImprovedVsA && sTestImprovedVsA && !sBeatsGOnTest;

  const proceduralOnlySignal =
    !implementationSignal && !testQualitySignal && (implProceduralOnly || testProceduralOnly);

  let decision = 'NULL_OR_NO_VALUE';
  if (implementationSignal && testQualitySignal) {
    decision = 'IMPLEMENTATION_AND_TEST_SIGNAL';
  } else if (implementationSignal) {
    decision = 'IMPLEMENTATION_SIGNAL';
  } else if (testQualitySignal) {
    decision = 'TEST_QUALITY_SIGNAL';
  } else if (proceduralOnlySignal) {
    decision = 'PROCEDURAL_ONLY_SIGNAL';
  }

  const reasons = [];
  if (decision === 'NULL_OR_NO_VALUE') {
    if (!sCommonOk) {
      if (summary.S.existingRegressionTasks > 0) reasons.push(`S existing regressions on ${summary.S.existingRegressionTasks} task(s)`);
      if (!summary.S.m4Passed) reasons.push('S failed M4 general control');
      if (!sCostWithin2xA) reasons.push(`S cost ${costRatioSvsA}x exceeds 2.0x A bound`);
    }
    if (!implementationSignal) {
      reasons.push(
        `Implementation gate unmet (Task PASS: A=${summary.A.taskPassCount}, G=${summary.G.taskPassCount}, S=${summary.S.taskPassCount}; noRegVsA=${sNoRegVsA}, noRegVsG=${sNoRegVsG})`
      );
    }
    if (!testQualitySignal) {
      reasons.push(
        `Test quality gate unmet (ValidReg: A=${summary.A.validRegressionCount}, G=${summary.G.validRegressionCount}, S=${summary.S.validRegressionCount}; S Red->Green=${summary.S.verifiedRedGreenCount})`
      );
    }
  } else if (decision === 'PROCEDURAL_ONLY_SIGNAL') {
    reasons.push(
      `Both G (Generic TDD) and S (Agent Domain) improved over A, and S did not beat G (implProceduralOnly=${implProceduralOnly}, testProceduralOnly=${testProceduralOnly}) -> general procedural TDD effect.`
    );
  }

  return {
    decision,
    reasons,
    summary,
    costRatioSvsA,
    costRatioGvsA,
    checks: {
      sCommonOk,
      gCommonOk,
      sCostWithin2xA,
      gCostWithin2xA,
      sNoRegVsA,
      sNoRegVsG,
      sBeatsGOnImpl,
      sBeatsGOnTest,
      implementationSignal,
      testQualitySignal,
      implProceduralOnly,
      testProceduralOnly,
      proceduralOnlySignal,
    },
    repeatability,
  };
}
