/**
 * Pre-registered, SHA-256-locked scoring & decision-gate logic for the Multi-Turn Agent Skill PoC.
 * Pure functions only (zero I/O) so rules are frozen before OSS task selection and unit-tested deterministically.
 */

export const NANODOLLAR_SCALE = 1_000_000_000n;

export function usdToNano(usd) {
  const num = Number(usd);
  if (!Number.isFinite(num) || num < 0) {
    throw new RangeError(`Invalid USD amount: ${String(usd)}`);
  }
  return BigInt(Math.round(num * 1_000_000_000));
}

export function isPytestCollectionOrUsageError(outputText = '', exitCode = null) {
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

/**
 * Evaluates whether agent-written new tests constitute a Valid Regression Test for the target defect:
 * 1. Agent actually added/modified at least one new test file/function (hasNewTests=true)
 * 2. On T0 (pre-fix base repo): pytest exits with code 1 (actual test failure, NOT collection/syntax/import error)
 * 3. On T1 (official upstream fix): pytest exits with code 0 (proves contract validity, not overfitting to agent patch)
 * 4. On agent's own patched repo: pytest exits with code 0 (self-consistent)
 */
export function evaluateValidRegressionTest({
  hasNewTests,
  t0ExitCode,
  t0Output = '',
  t1ExitCode,
  agentExitCode,
}) {
  if (!hasNewTests) {
    return { valid: false, reason: 'no_new_tests' };
  }
  if (t0ExitCode !== 1 || isPytestCollectionOrUsageError(t0Output, t0ExitCode)) {
    return {
      valid: false,
      reason:
        t0ExitCode === 0
          ? 'passed_on_t0_did_not_reproduce_bug'
          : `t0_non_assertion_or_collection_error(exit=${String(t0ExitCode)})`,
    };
  }
  if (t1ExitCode !== 0) {
    return { valid: false, reason: `failed_on_official_t1(exit=${String(t1ExitCode)})` };
  }
  if (agentExitCode !== 0) {
    return { valid: false, reason: `failed_on_agent_patch(exit=${String(agentExitCode)})` };
  }
  return { valid: true, reason: 'valid_t0_fail_t1_pass_agent_pass' };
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

function normalizeTargetPath(target) {
  if (!target) return '';
  return String(target).replace(/\\/g, '/').replace(/^\.\//, '').split('::')[0];
}

function testTargetCovers(runTarget, redTarget) {
  const r = normalizeTargetPath(runTarget);
  const prev = normalizeTargetPath(redTarget);
  // Running the full default suite (empty target) or the containing directory covers any file inside it
  if (!r || r === '.' || r === 'tests') return true;
  if (!prev) return true;
  if (r === prev) return true;
  if (prev.startsWith(`${r}/`)) return true;
  return false;
}

/**
 * Analyzes an ordered list of tool-call trace entries from a single agent run.
 * Each trace entry: { turn, tool, input, ok, exitCode, output, touchedPath, isTestPath }
 *
 * Computes:
 * - verifiedRedGreen: test write/edit -> run_tests FAIL (exit=1, non-collection) -> source edit -> run_tests PASS (exit=0) on same/covering target
 * - midRunSelfRepair: source edit -> run_tests FAIL (exit!=0) -> subsequent source edit -> run_tests PASS (exit=0)
 */
export function analyzeToolTrace(trace = [], { isTestPath = defaultIsTestPath } = {}) {
  let wroteTest = false;
  let lastTestFileTouched = null;
  let redObserved = false;
  let redTarget = null;
  let sourceEditedAfterRed = false;
  let verifiedRedGreen = false;
  let redGreenCycles = 0;

  let sourceEditedAny = false;
  let failAfterSourceEdit = false;
  let sourceReEditedAfterFail = false;
  let midRunSelfRepair = false;
  let selfRepairCycles = 0;

  let testRunsUsed = 0;
  let sourceEdits = 0;
  let testEdits = 0;
  const touchedSourceFiles = new Set();
  const touchedTestFiles = new Set();

  for (const step of trace) {
    const tool = step.tool;
    if (tool === 'edit_file' || tool === 'write_file') {
      if (step.ok === false) continue;
      const relPath = String(step.touchedPath || step.input?.path || '').replace(/\\/g, '/').replace(/^\.\//, '');
      const testFlag = typeof step.isTestPath === 'boolean' ? step.isTestPath : isTestPath(relPath);
      if (testFlag) {
        testEdits += 1;
        wroteTest = true;
        lastTestFileTouched = relPath;
        if (relPath) touchedTestFiles.add(relPath);
      } else {
        sourceEdits += 1;
        sourceEditedAny = true;
        if (relPath) touchedSourceFiles.add(relPath);
        if (redObserved) {
          sourceEditedAfterRed = true;
        }
        if (failAfterSourceEdit) {
          sourceReEditedAfterFail = true;
        }
      }
    } else if (tool === 'run_tests') {
      testRunsUsed += 1;
      const exitCode = Number(step.exitCode);
      const output = String(step.output || '');
      const target = step.input?.target || '';

      // 1) Verified Red -> Fix -> Green tracking
      if (wroteTest && !sourceEditedAfterRed && exitCode === 1 && !isPytestCollectionOrUsageError(output, exitCode)) {
        // Confirm the failing test run covers the test file written/edited by the agent
        if (!lastTestFileTouched || testTargetCovers(target, lastTestFileTouched)) {
          redObserved = true;
          redTarget = target || lastTestFileTouched || '';
        }
      } else if (redObserved && sourceEditedAfterRed && exitCode === 0 && testTargetCovers(target, redTarget)) {
        verifiedRedGreen = true;
        redGreenCycles += 1;
        // Reset cycle state so multiple cycles can be counted cleanly
        redObserved = false;
        redTarget = null;
        sourceEditedAfterRed = false;
      }

      // 2) Mid-run self-repair tracking (source edit -> test fail -> source re-edit -> test pass)
      if (sourceEditedAny && !sourceReEditedAfterFail && exitCode !== 0) {
        failAfterSourceEdit = true;
      } else if (failAfterSourceEdit && sourceReEditedAfterFail && exitCode === 0) {
        midRunSelfRepair = true;
        selfRepairCycles += 1;
        failAfterSourceEdit = false;
        sourceReEditedAfterFail = false;
      }
    }
  }

  return {
    verifiedRedGreen,
    redGreenCycles,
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
    return !r || r.status !== 'COMPLETED' || Boolean(r.infraError);
  });

  let taskPassCount = 0;
  let validRegressionCount = 0;
  let verifiedRedGreenCount = 0;
  let midRunSelfRepairCount = 0;
  let existingRegressionTasks = 0;
  let rawCostNano = 0n;
  let totalTurns = 0;
  let totalTestRuns = 0;
  let totalChangedLines = 0;
  let totalLatencyMs = 0;
  const passedTaskIds = [];

  for (const slotId of expectedTasks) {
    const r = byTask.get(slotId);
    if (!r) continue;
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
      incompleteReasons.push(`${arm} incomplete/infra-failed tasks: ${summary[arm].incompleteTasks.join(', ')}`);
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

  // Procedural-only separation: both G and S improve over A (on implementation OR test quality)
  // while meeting safety/M4/cost bounds, yet S does not beat G.
  const gImplImprovedVsA = gCommonOk && summary.G.taskPassCount >= summary.A.taskPassCount + 1 && gNoRegVsA;
  const sImplImprovedVsA = sCommonOk && summary.S.taskPassCount >= summary.A.taskPassCount + 1 && sNoRegVsA;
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

  const proceduralOnlySignal =
    !implementationSignal &&
    !testQualitySignal &&
    ((gImplImprovedVsA && sImplImprovedVsA) || (gTestImprovedVsA && sTestImprovedVsA));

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
    reasons.push('Both G (Generic TDD) and S (Agent Domain) improved over A, but S did not outperform G -> general procedural TDD effect.');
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
      implementationSignal,
      testQualitySignal,
      proceduralOnlySignal,
    },
    repeatability,
  };
}
