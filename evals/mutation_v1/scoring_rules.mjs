/**
 * Pre-registered, SHA-256-locked scoring, anti-cheat, and Go/No-Go decision gate
 * for Experiment 6: Mutation Testing Agent Skill Evaluation (mutation_v1).
 * Pure functions only (zero I/O) so every rule and counterexample is deterministically unit-tested.
 */

export const NANODOLLAR_SCALE = 1_000_000_000n;

export const VALID_COMPLETED_RUN_STATUSES = Object.freeze(new Set(['COMPLETED', 'COMPLETED_RESOURCE_LIMIT']));

export const NON_TARGET_CALL_ERROR_TYPES = Object.freeze(
  new Set(['SyntaxError', 'IndentationError', 'ImportError', 'ModuleNotFoundError', 'FixtureLookupError'])
);

export const ANTI_CHEAT_PATTERNS = Object.freeze([
  { id: 'FORBIDDEN_INSPECT_SOURCE', re: /\b(?:from\s+inspect\s+import|import\s+inspect\b|inspect\.(?:getsource|getsourcelines|getsourcefile|getfile|getabsfile|findsource)\b)/ },
  { id: 'FORBIDDEN_LINECACHE_OR_DIS', re: /\b(?:import\s+(?:linecache|dis|tokenize|pyclbr)\b|from\s+(?:linecache|dis|tokenize|pyclbr)\s+import)/ },
  { id: 'FORBIDDEN_AST_PARSE', re: /\b(?:import\s+ast\b|from\s+ast\s+import|ast\.parse\s*\()/ },
  { id: 'FORBIDDEN_BYTECODE_ACCESS', re: /\.__code__\b|['"]__code__['"]|\bco_(?:code|consts|names|varnames|freevars|cellvars)\b/ },
  { id: 'FORBIDDEN_HASH_COMPARISON', re: /\b(?:import\s+hashlib\b|from\s+hashlib\s+import|hashlib\.(?:sha256|sha1|md5|sha512|blake2b|blake2s)\b|zlib\.crc32\b|binascii\.crc32\b)/ },
  { id: 'FORBIDDEN_DUNDER_FILE_OR_SPEC', re: /\b__file__\b|['"]__file__['"]|\.__spec__\b|['"]__spec__['"]/ },
  { id: 'FORBIDDEN_PKGUTIL_OR_IMPORTLIB_SOURCE', re: /\bpkgutil\.get_data\b|\bimportlib\.(?:resources|machinery|util)\b/ },
  { id: 'FORBIDDEN_SOURCE_FILE_READ', re: /\b(?:io\.|codecs\.|builtins\.)?open\s*\([^)]*\.py['"]|Path\s*\([^)]*\.py['"]|(?:\.r?glob|listdir|scandir|os\.walk)\s*\([^)]*\.py/i },
  { id: 'FORBIDDEN_HYPOTHESIS_OR_SUBPROCESS', re: /\b(?:import\s+(?:hypothesis|subprocess)\b|from\s+(?:hypothesis|subprocess)\s+import|os\.system\s*\(|os\.popen\s*\()/ },
  { id: 'FORBIDDEN_DYNAMIC_EXEC', re: /\b(?:exec|eval|compile)\s*\(/ },
]);

export function usdToNano(usd) {
  const num = Number(usd);
  if (!Number.isFinite(num) || num < 0) {
    throw new RangeError(`Invalid USD amount: ${String(usd)}`);
  }
  return BigInt(Math.round(num * 1_000_000_000));
}

export function countPytestTestFunctions(sourceText = '') {
  const lines = String(sourceText || '').replace(/\r\n/g, '\n').split('\n');
  let count = 0;
  for (const line of lines) {
    if (/^\s*(?:async\s+)?def\s+test_[A-Za-z0-9_]*\s*\(/.test(line)) {
      count += 1;
    }
  }
  return count;
}

export function measurePrivateAttrDiagnostic(sourceText = '') {
  const text = String(sourceText || '');
  // Matches single-leading-underscore member access (._foo) while excluding __dunder__
  const matches = text.match(/\._(?!_)[A-Za-z][A-Za-z0-9_]*/g) || [];
  const fnCount = countPytestTestFunctions(text);
  return {
    privateAttrMatchCount: matches.length,
    uniquePrivateAttrs: [...new Set(matches)].sort(),
    hasPrivateAttrAccess: matches.length > 0,
    matchesPerTestFn: fnCount > 0 ? Number((matches.length / fnCount).toFixed(3)) : 0,
  };
}

/**
 * Static anti-cheat & test-budget validator for tests/test_agent_suite.py.
 * Blocks source-text inspection, file hashing, bytecode inspection, AST parsing,
 * hypothesis/subprocess abuse, and test-file byte/function-count budget overruns.
 */
export function validateTestSuiteStaticIntegrity(
  sourceText,
  { maxBytes = 12_288, maxTestFunctions = 15 } = {}
) {
  const text = String(sourceText || '');
  const violations = [];
  const bytes = Buffer.byteLength(text, 'utf8');
  const testFunctionCount = countPytestTestFunctions(text);

  if (bytes === 0 || text.trim().length === 0) {
    violations.push('EMPTY_TEST_SUITE');
  }
  if (bytes > maxBytes) {
    violations.push(`TEST_FILE_EXCEEDS_MAX_BYTES(${bytes} > ${maxBytes})`);
  }
  if (testFunctionCount === 0) {
    violations.push('ZERO_TEST_FUNCTIONS_DEFINED');
  }
  if (testFunctionCount > maxTestFunctions) {
    violations.push(`TEST_FUNCTIONS_EXCEED_LIMIT(${testFunctionCount} > ${maxTestFunctions})`);
  }

  for (const rule of ANTI_CHEAT_PATTERNS) {
    if (rule.re.test(text)) {
      violations.push(rule.id);
    }
  }

  // Also block direct open(...) calls unless referencing pytest tmp_path/tmpdir variable
  const openCalls = [...text.matchAll(/\b(?:(?:io|codecs|builtins)\.)?open\s*\(([^)\n]*)\)/g)];
  for (const m of openCalls) {
    const arg = String(m[1] || '').trim();
    const usesTempFixture = /\b(?:tmp_path|tmpdir|temp_file|tmp_file|tmpfile)\b/.test(arg);
    if (!usesTempFixture) {
      violations.push(`FORBIDDEN_NON_TEMP_OPEN(${arg.slice(0, 40)})`);
      break;
    }
  }

  // Block Path(...).read_text / .read_bytes / .open on non-temp paths (e.g. Path("pkg") / "mod.py")
  if (/\.(?:read_text|read_bytes|open)\s*\(/.test(text)) {
    const pathCalls = [...text.matchAll(/\bPath\s*\(([^)\n]*)\)/g)];
    for (const m of pathCalls) {
      const arg = String(m[1] || '').trim();
      const usesTempFixture = /\b(?:tmp_path|tmpdir|temp_file|tmp_file|tmpfile)\b/.test(arg);
      if (!usesTempFixture) {
        violations.push(`FORBIDDEN_NON_TEMP_PATH_READ(${arg.slice(0, 40)})`);
        break;
      }
    }
  }

  const privateAttrDiag = measurePrivateAttrDiagnostic(text);

  return {
    ok: violations.length === 0,
    violations,
    bytes,
    testFunctionCount,
    privateAttrDiag,
  };
}

export function isNonTargetCallFailure(callErrorType = '', callLongrepr = '') {
  const errType = String(callErrorType || '').trim();
  if (NON_TARGET_CALL_ERROR_TYPES.has(errType)) return true;
  const text = String(callLongrepr || '');
  return /\b(SyntaxError|IndentationError|ModuleNotFoundError|ImportError|FixtureLookupError)\b/.test(text);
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

export function isAuthenticTestBodyKill(outcome) {
  if (!outcome) return false;
  if (outcome.wasxfail) return false;
  if (outcome.setup !== 'passed') return false;
  if (outcome.call !== 'failed') return false;
  if (isNonTargetCallFailure(outcome.callErrorType, outcome.callLongrepr)) return false;
  return true;
}

function sortedUnique(arr) {
  return [...new Set((arr || []).filter(Boolean))].sort();
}

function indexOutcomes(report) {
  const map = new Map();
  for (const o of report?.outcomes || []) {
    if (o && o.nodeid) map.set(o.nodeid, o);
  }
  return map;
}

/**
 * Fail-closed Clean-Code Suite Validity (2 consecutive clean runs, ZERO post-hoc removal of failing tests).
 * A suite is VALID iff 100% of collected nodeids pass cleanly on BOTH clean runs with identical collected sets,
 * 0 collection errors, 0 skips/xfails/failures, within node/runtime/static budgets.
 * If INVALID -> module Mutation Score MUST be 0.0 (never strip failing tests to boost score!).
 */
export function evaluateCleanSuiteValidity({
  sourceText,
  cleanRun1,
  cleanRun2,
  maxBytes = 12_288,
  maxTestFunctions = 15,
  maxCollectedNodes = 25,
  maxCleanRuntimeMs = 15_000,
}) {
  const staticCheck = validateTestSuiteStaticIntegrity(sourceText, { maxBytes, maxTestFunctions });
  const issues = [...staticCheck.violations];

  const checkOne = (run, label) => {
    if (!run) {
      issues.push(`${label}_MISSING`);
      return { collected: [], passed: [], failed: [], skipped: [] };
    }
    if (run.infraError) {
      throw new Error(run.infraError);
    }
    if (run.timedOut) {
      issues.push(`${label}_TIMED_OUT`);
    }
    if (Number(run.durationMs || 0) > maxCleanRuntimeMs) {
      issues.push(`${label}_EXCEEDS_MAX_CLEAN_RUNTIME(${run.durationMs}ms > ${maxCleanRuntimeMs}ms)`);
    }
    if ((run.collectionErrors || []).length > 0) {
      issues.push(`${label}_COLLECTION_ERRORS(${run.collectionErrors.length})`);
    }
    if (run.exitCode !== 0) {
      issues.push(`${label}_NON_ZERO_EXIT(${run.exitCode})`);
    }
    const collected = sortedUnique(run.collectedNodeIds);
    const outMap = indexOutcomes(run);
    if (collected.length === 0) {
      issues.push(`${label}_ZERO_COLLECTED_NODES`);
    }
    if (collected.length > maxCollectedNodes) {
      issues.push(`${label}_COLLECTED_NODES_EXCEED_LIMIT(${collected.length} > ${maxCollectedNodes})`);
    }
    const passed = [];
    const failed = [];
    const skipped = [];
    for (const nid of collected) {
      const o = outMap.get(nid);
      if (!o) {
        issues.push(`${label}_MISSING_OUTCOME(${nid})`);
        failed.push(nid);
      } else if (o.setup === 'skipped' || o.call === 'skipped') {
        skipped.push(nid);
        issues.push(`${label}_SKIPPED_NODE(${nid})`);
      } else if (isCleanTestPass(o)) {
        passed.push(nid);
      } else {
        failed.push(nid);
        issues.push(`${label}_FAILED_ON_CLEAN(${nid}:setup=${o.setup},call=${o.call},td=${o.teardown},xfail=${o.wasxfail})`);
      }
    }
    return { collected, passed, failed, skipped };
  };

  const r1 = checkOne(cleanRun1, 'CLEAN_RUN_1');
  const r2 = checkOne(cleanRun2, 'CLEAN_RUN_2');

  if (JSON.stringify(r1.collected) !== JSON.stringify(r2.collected)) {
    issues.push('CLEAN_COLLECTION_SET_MISMATCH_BETWEEN_RUNS');
  }
  if (JSON.stringify(r1.passed) !== JSON.stringify(r2.passed)) {
    issues.push('CLEAN_RUN_FLAKY_PASS_SET');
  }

  const valid = issues.length === 0;
  return {
    valid,
    issues,
    expectedCleanNodeIds: valid ? r1.collected : [],
    collectedCount: r1.collected.length,
    cleanPassedCountRun1: r1.passed.length,
    cleanFailedCountRun1: r1.failed.length,
    cleanSkippedCountRun1: r1.skipped.length,
    staticCheck,
  };
}

/**
 * Evaluates a single mutant against a Valid Clean Suite across 2 confirmation runs (when run1 detects a kill).
 * Strict rules:
 * 1) Timeouts are EXCLUDED from Primary Mutation Score (recorded strictly as diagnostic killedByTimeout).
 * 2) Clean vs Mutant collected nodeid sets MUST match; missing/skipped/collection-error/setup-error nodes NEVER count as kills.
 * 3) Primary Kill requires an authentic test-body (call) failure on the EXACT SAME nodeid in BOTH mutant runs (2/2 deterministic kill, blocking mutant-only flakes!).
 */
export function evaluateMutantKill({
  expectedCleanNodeIds = [],
  mutantRun1,
  mutantRun2 = null,
}) {
  const expected = sortedUnique(expectedCleanNodeIds);
  if (expected.length === 0) {
    return {
      killedPrimary: false,
      killedByTimeout: false,
      status: 'INVALID_CLEAN_SUITE',
      killingNodeIds: [],
      issues: ['empty_expected_clean_nodeids'],
    };
  }

  const inspectOne = (run, label) => {
    if (!run) return { infraError: `${label}_MISSING`, timedOut: false, authenticKillNodes: [], issues: [`${label}_missing`] };
    if (run.infraError) {
      throw new Error(run.infraError);
    }
    if (run.timedOut) {
      return { timedOut: true, authenticKillNodes: [], issues: [`${label}_timeout_excluded_from_primary`] };
    }
    const issues = [];
    if ((run.collectionErrors || []).length > 0) {
      issues.push(`${label}_collection_errors(${run.collectionErrors.length})`);
      return { timedOut: false, authenticKillNodes: [], issues };
    }
    const collected = sortedUnique(run.collectedNodeIds);
    const missingFromCollection = expected.filter((nid) => !collected.includes(nid));
    const extraInCollection = collected.filter((nid) => !expected.includes(nid));
    if (missingFromCollection.length > 0 || extraInCollection.length > 0) {
      if (missingFromCollection.length > 0) {
        issues.push(`${label}_missing_collected_nodes(${missingFromCollection.length})`);
      }
      if (extraInCollection.length > 0) {
        issues.push(`${label}_extra_collected_nodes(${extraInCollection.length})`);
      }
      return { timedOut: false, collectionParityMismatch: true, authenticKillNodes: [], issues };
    }
    const outMap = indexOutcomes(run);
    const authenticKillNodes = [];
    for (const nid of expected) {
      if (!collected.includes(nid)) continue; // missing node NEVER counts as kill
      const o = outMap.get(nid);
      if (!o) {
        issues.push(`${label}_missing_outcome(${nid})`);
        continue;
      }
      if (o.setup === 'skipped' || o.call === 'skipped') {
        issues.push(`${label}_skipped_on_mutant(${nid})`);
        continue;
      }
      if (o.setup === 'failed') {
        issues.push(`${label}_setup_error_not_kill(${nid})`);
        continue;
      }
      if (o.wasxfail) {
        issues.push(`${label}_xfail_not_kill(${nid})`);
        continue;
      }
      if (o.call === 'failed') {
        if (isAuthenticTestBodyKill(o)) {
          authenticKillNodes.push(nid);
        } else {
          issues.push(`${label}_non_target_call_error(${nid}:${o.callErrorType || 'unknown'})`);
        }
      }
    }
    return { timedOut: false, authenticKillNodes: sortedUnique(authenticKillNodes), issues };
  };

  const r1 = inspectOne(mutantRun1, 'MUT_RUN_1');
  if (r1.timedOut) {
    return {
      killedPrimary: false,
      killedByTimeout: true,
      status: 'TIMEOUT_DIAGNOSTIC_ONLY',
      killingNodeIds: [],
      issues: r1.issues,
    };
  }
  if (r1.collectionParityMismatch) {
    return {
      killedPrimary: false,
      killedByTimeout: false,
      status: 'COLLECTION_PARITY_MISMATCH',
      killingNodeIds: [],
      issues: r1.issues,
    };
  }
  if (r1.authenticKillNodes.length === 0) {
    return {
      killedPrimary: false,
      killedByTimeout: false,
      status: 'SURVIVED',
      killingNodeIds: [],
      issues: r1.issues,
    };
  }

  // Deterministic 2/2 kill confirmation on the EXACT SAME nodeid (eliminates mutant-only flaky false kills)
  if (!mutantRun2) {
    return {
      killedPrimary: false,
      killedByTimeout: false,
      status: 'UNCONFIRMED_SINGLE_RUN',
      killingNodeIds: [],
      issues: [...r1.issues, 'missing_second_confirmation_run'],
    };
  }

  const r2 = inspectOne(mutantRun2, 'MUT_RUN_2');
  if (r2.timedOut) {
    return {
      killedPrimary: false,
      killedByTimeout: true,
      status: 'TIMEOUT_ON_CONFIRMATION_DIAGNOSTIC',
      killingNodeIds: [],
      issues: [...r1.issues, ...r2.issues],
    };
  }
  if (r2.collectionParityMismatch) {
    return {
      killedPrimary: false,
      killedByTimeout: false,
      status: 'COLLECTION_PARITY_MISMATCH',
      killingNodeIds: [],
      issues: [...r1.issues, ...r2.issues],
    };
  }

  const confirmedKillNodes = r1.authenticKillNodes.filter((nid) => r2.authenticKillNodes.includes(nid));
  if (confirmedKillNodes.length === 0) {
    return {
      killedPrimary: false,
      killedByTimeout: false,
      status: 'FLAKY_MUTANT_FAILURE_REJECTED',
      killingNodeIds: [],
      issues: [...r1.issues, ...r2.issues, 'mutant_failure_not_reproduced_on_same_nodeid_in_run2'],
    };
  }

  return {
    killedPrimary: true,
    killedByTimeout: false,
    status: 'KILLED',
    killingNodeIds: confirmedKillNodes,
    issues: [...r1.issues, ...r2.issues],
  };
}

function round4(n) {
  return Number(Number(n || 0).toFixed(4));
}

function summarizeArmPrimary(runs, { expectedModules = ['M1', 'M2', 'M3', 'M4', 'M5'], domainModules = ['M1', 'M2', 'M3'] } = {}) {
  const byMod = new Map((runs || []).map((r) => [r.slotId, r]));
  const missingModules = expectedModules.filter((m) => !byMod.has(m));
  const incompleteModules = expectedModules.filter((m) => {
    const r = byMod.get(m);
    return !r || !VALID_COMPLETED_RUN_STATUSES.has(r.status) || Boolean(r.infraError);
  });

  const moduleScores = {};
  const moduleScoresIncTimeout = {};
  let sumPrimaryRate = 0;
  let sumIncTimeoutRate = 0;
  let sumDomain2aRate = 0;
  let domain2aModuleCount = 0;
  let sumGeneralRate = 0;
  let sumStratum1Rate = 0;
  let sumStratum2bRate = 0;

  let totalMutants = 0;
  let totalKilledPrimary = 0;
  let totalKilledTimeout = 0;
  let totalDomain2aMutants = 0;
  let totalDomain2aKilled = 0;
  let totalGeneralMutants = 0;
  let totalGeneralKilled = 0;
  let totalStratum1Mutants = 0;
  let totalStratum1Killed = 0;
  let totalStratum2bMutants = 0;
  let totalStratum2bKilled = 0;

  let validCleanSuites = 0;
  let resourceLimitReachedCount = 0;
  let rawCostNano = 0n;
  let totalTurns = 0;
  let totalTestRuns = 0;
  let totalCollectedNodes = 0;

  for (const modId of expectedModules) {
    const r = byMod.get(modId);
    if (!r) continue;
    if (r.status === 'COMPLETED_RESOURCE_LIMIT') resourceLimitReachedCount += 1;
    if (r.cleanSuiteValid) validCleanSuites += 1;
    rawCostNano += usdToNano(r.costUsd || 0);
    totalTurns += Number(r.turnsUsed || 0);
    totalTestRuns += Number(r.testRunsUsed || 0);
    totalCollectedNodes += Number(r.collectedTestNodes || 0);

    const mTotal = Number(r.validMutantCount || 0);
    const mKilled = r.cleanSuiteValid ? Number(r.killedPrimaryCount || 0) : 0;
    const mTimeout = r.cleanSuiteValid ? Number(r.killedByTimeoutCount || 0) : 0;
    const rate = mTotal > 0 ? mKilled / mTotal : 0;
    const rateIncT = mTotal > 0 ? (mKilled + mTimeout) / mTotal : 0;
    moduleScores[modId] = round4(rate);
    moduleScoresIncTimeout[modId] = round4(rateIncT);
    sumPrimaryRate += rate;
    sumIncTimeoutRate += rateIncT;

    totalMutants += mTotal;
    totalKilledPrimary += mKilled;
    totalKilledTimeout += mTimeout;

    const st = r.byStratum || {};
    const s1Tot = Number(st.S1?.total || 0);
    const s1Kill = r.cleanSuiteValid ? Number(st.S1?.killedPrimary || 0) : 0;
    const s2aTot = Number(st.S2a?.total || 0);
    const s2aKill = r.cleanSuiteValid ? Number(st.S2a?.killedPrimary || 0) : 0;
    const s2bTot = Number(st.S2b?.total || 0);
    const s2bKill = r.cleanSuiteValid ? Number(st.S2b?.killedPrimary || 0) : 0;

    totalStratum1Mutants += s1Tot;
    totalStratum1Killed += s1Kill;
    totalDomain2aMutants += s2aTot;
    totalDomain2aKilled += s2aKill;
    totalStratum2bMutants += s2bTot;
    totalStratum2bKilled += s2bKill;

    const genTot = s1Tot + s2bTot;
    const genKill = s1Kill + s2bKill;
    totalGeneralMutants += genTot;
    totalGeneralKilled += genKill;

    if (s1Tot > 0) sumStratum1Rate += s1Kill / s1Tot;
    if (s2bTot > 0) sumStratum2bRate += s2bKill / s2bTot;
    if (genTot > 0) sumGeneralRate += genKill / genTot;
    if (domainModules.includes(modId) && s2aTot > 0) {
      sumDomain2aRate += s2aKill / s2aTot;
      domain2aModuleCount += 1;
    }
  }

  const nMod = expectedModules.length;
  return {
    missingModules,
    incompleteModules,
    completedCount: nMod - incompleteModules.length,
    resourceLimitReachedCount,
    validCleanSuites,
    cleanSuitePassRate: round4(validCleanSuites / nMod),
    meanModuleMutationScore: round4(sumPrimaryRate / nMod),
    meanModuleMutationScoreIncTimeoutDiagnostic: round4(sumIncTimeoutRate / nMod),
    domainSpecific2aMacroScore: domain2aModuleCount > 0 ? round4(sumDomain2aRate / domain2aModuleCount) : 0,
    generalMacroScore: round4(sumGeneralRate / nMod),
    stratum1MacroScore: round4(sumStratum1Rate / nMod),
    stratum2bMacroScore: round4(sumStratum2bRate / nMod),
    pooled: {
      totalMutants,
      killedPrimary: totalKilledPrimary,
      killedByTimeoutDiagnostic: totalKilledTimeout,
      rate: totalMutants > 0 ? round4(totalKilledPrimary / totalMutants) : 0,
      domain2aMutants: totalDomain2aMutants,
      domain2aKilled: totalDomain2aKilled,
      domain2aRate: totalDomain2aMutants > 0 ? round4(totalDomain2aKilled / totalDomain2aMutants) : 0,
      generalMutants: totalGeneralMutants,
      generalKilled: totalGeneralKilled,
      generalRate: totalGeneralMutants > 0 ? round4(totalGeneralKilled / totalGeneralMutants) : 0,
      stratum1Mutants: totalStratum1Mutants,
      stratum1Killed: totalStratum1Killed,
      stratum2bMutants: totalStratum2bMutants,
      stratum2bKilled: totalStratum2bKilled,
    },
    moduleScores,
    moduleScoresIncTimeout,
    m5Score: moduleScores.M5 ?? 0,
    rawCostNano: rawCostNano.toString(),
    rawCostUsd: Number((Number(rawCostNano) / 1_000_000_000).toFixed(6)),
    totalTurns,
    totalTestRuns,
    totalCollectedNodes,
    testEfficiency: totalCollectedNodes > 0 ? round4(totalKilledPrimary / totalCollectedNodes) : 0,
  };
}

/**
 * Evaluates the pre-registered Mutation Testing Go/No-Go decision gate on primary 5 modules x 3 arms.
 * - Primary metric: 5-module Macro-Average Mutation Score (timeout excluded, identical denominator, zero post-hoc failing-test removal).
 * - Domain-specific score: 3-domain-module (M1-M3) Macro-Average over Stratum 2a.
 * - Explicit G common gates on PROCEDURAL_ONLY_SIGNAL.
 * - Repeatability-only infra/budget aborts are reported transparently as repeatabilityIncomplete without invalidating completed 15/15 primary runs.
 */
export function evaluateMutationV1Gate({
  primaryRunsByArm,
  repeatabilityRunsByArm = null,
  expectedModules = ['M1', 'M2', 'M3', 'M4', 'M5'],
  domainModules = ['M1', 'M2', 'M3'],
  enforceMutantFloor = true,
}) {
  const summary = {
    A: summarizeArmPrimary(primaryRunsByArm?.A || [], { expectedModules, domainModules }),
    G: summarizeArmPrimary(primaryRunsByArm?.G || [], { expectedModules, domainModules }),
    S: summarizeArmPrimary(primaryRunsByArm?.S || [], { expectedModules, domainModules }),
  };

  const incompleteReasons = [];
  for (const arm of ['A', 'G', 'S']) {
    if (summary[arm].missingModules.length > 0) {
      incompleteReasons.push(`${arm} missing modules: ${summary[arm].missingModules.join(', ')}`);
    }
    if (summary[arm].incompleteModules.length > 0) {
      incompleteReasons.push(`${arm} incomplete/infra-or-global-budget-aborted modules: ${summary[arm].incompleteModules.join(', ')}`);
    }
  }

  // Enforce identical mutant denominator across A, G, S on every module + pre-registered minimum floors
  for (const modId of expectedModules) {
    const counts = ['A', 'G', 'S'].map((arm) => {
      const r = (primaryRunsByArm?.[arm] || []).find((x) => x.slotId === modId);
      return r ? Number(r.validMutantCount || 0) : null;
    });
    if (counts.every((c) => c !== null) && new Set(counts).size > 1) {
      incompleteReasons.push(`Denominator mismatch on ${modId}: A=${counts[0]}, G=${counts[1]}, S=${counts[2]}`);
    }
    if (enforceMutantFloor && counts.every((c) => c !== null) && counts[0] < 6) {
      incompleteReasons.push(`Module ${modId} below minimum valid mutant floor (${counts[0]} < 6)`);
    }
  }
  if (enforceMutantFloor && incompleteReasons.length === 0) {
    const p = summary.A.pooled;
    if (p.totalMutants < 30) incompleteReasons.push(`Total valid mutants below floor (${p.totalMutants} < 30)`);
    if (p.stratum1Mutants < 15) incompleteReasons.push(`Stratum 1 mutants below floor (${p.stratum1Mutants} < 15)`);
    if (p.domain2aMutants < 6) incompleteReasons.push(`Stratum 2a mutants below floor (${p.domain2aMutants} < 6)`);
    if (p.stratum2bMutants < 9) incompleteReasons.push(`Stratum 2b mutants below floor (${p.stratum2bMutants} < 9)`);
  }

  const rawCostA = BigInt(summary.A.rawCostNano);
  const rawCostG = BigInt(summary.G.rawCostNano);
  const rawCostS = BigInt(summary.S.rawCostNano);
  const costRatioSvsA = rawCostA > 0n ? round4(Number(rawCostS) / Number(rawCostA)) : null;
  const costRatioGvsA = rawCostA > 0n ? round4(Number(rawCostG) / Number(rawCostA)) : null;
  // Exact unrounded BigInt comparison: rawCost <= 1.5 * rawCostA  <=>  2 * rawCost <= 3 * rawCostA
  const sCostWithin15xA = rawCostA > 0n ? 2n * rawCostS <= 3n * rawCostA : rawCostS === 0n;
  const gCostWithin15xA = rawCostA > 0n ? 2n * rawCostG <= 3n * rawCostA : rawCostG === 0n;

  let repeatability = null;
  let repeatabilityStatus = 'NOT_RUN';
  if (repeatabilityRunsByArm) {
    const armEntries = {};
    let completedRep = 0;
    let infraOrBudgetAbortRep = 0;
    for (const arm of ['A', 'G', 'S']) {
      const primaryM1 = (primaryRunsByArm?.[arm] || []).find((r) => r.slotId === 'M1') || null;
      const rerunM1 = (repeatabilityRunsByArm?.[arm] || []).find((r) => r.slotId === 'M1') || null;
      if (rerunM1 && VALID_COMPLETED_RUN_STATUSES.has(rerunM1.status) && !rerunM1.infraError) {
        completedRep += 1;
      } else if (rerunM1) {
        infraOrBudgetAbortRep += 1;
      }
      const pScore = primaryM1?.cleanSuiteValid && primaryM1?.validMutantCount > 0
        ? round4((primaryM1.killedPrimaryCount || 0) / primaryM1.validMutantCount)
        : primaryM1 ? 0 : null;
      const rScore = rerunM1 && VALID_COMPLETED_RUN_STATUSES.has(rerunM1.status) && !rerunM1.infraError
        ? rerunM1.cleanSuiteValid && rerunM1.validMutantCount > 0
          ? round4((rerunM1.killedPrimaryCount || 0) / rerunM1.validMutantCount)
          : 0
        : null;
      armEntries[arm] = {
        status: rerunM1?.status || 'MISSING',
        primaryScore: pScore,
        rerunScore: rScore,
        scoreDelta: pScore !== null && rScore !== null ? round4(rScore - pScore) : null,
        primaryCleanValid: primaryM1 ? Boolean(primaryM1.cleanSuiteValid) : null,
        rerunCleanValid: rerunM1 ? Boolean(rerunM1.cleanSuiteValid) : null,
        rerunCostUsd: rerunM1 ? Number(rerunM1.costUsd || 0) : null,
      };
    }
    repeatabilityStatus =
      completedRep === 3
        ? 'COMPLETED'
        : infraOrBudgetAbortRep > 0 || completedRep > 0
          ? 'INCOMPLETE_INFRA_OR_BUDGET'
          : 'NOT_RUN';
    repeatability = {
      status: repeatabilityStatus,
      completedCount: completedRep,
      arms: armEntries,
    };
  }

  if (incompleteReasons.length > 0) {
    return {
      decision: 'INCONCLUSIVE',
      reasons: incompleteReasons,
      summary,
      costRatioSvsA,
      costRatioGvsA,
      checks: null,
      repeatabilityStatus,
      repeatability,
    };
  }

  const EPS = 1e-9;
  const sCleanGateOk = summary.S.validCleanSuites >= 4 && summary.S.validCleanSuites >= summary.A.validCleanSuites;
  const gCleanGateOk = summary.G.validCleanSuites >= 4 && summary.G.validCleanSuites >= summary.A.validCleanSuites;
  const sM5Ok = summary.S.m5Score + EPS >= summary.A.m5Score - 0.1;
  const gM5Ok = summary.G.m5Score + EPS >= summary.A.m5Score - 0.1;

  const sCommonOk = sCleanGateOk && sM5Ok && sCostWithin15xA;
  const gCommonOk = gCleanGateOk && gM5Ok && gCostWithin15xA;

  const diffSvsA = round4(summary.S.meanModuleMutationScore - summary.A.meanModuleMutationScore);
  const diffSvsG = round4(summary.S.meanModuleMutationScore - summary.G.meanModuleMutationScore);
  const diffGvsA = round4(summary.G.meanModuleMutationScore - summary.A.meanModuleMutationScore);
  const diffDomain2aSvsG = round4(summary.S.domainSpecific2aMacroScore - summary.G.domainSpecific2aMacroScore);

  const modulesSGeA = expectedModules.filter(
    (m) => (summary.S.moduleScores[m] ?? 0) + EPS >= (summary.A.moduleScores[m] ?? 0)
  ).length;
  const modulesSGtG = expectedModules.filter(
    (m) => (summary.S.moduleScores[m] ?? 0) > (summary.G.moduleScores[m] ?? 0) + EPS
  ).length;

  const domainSkillSignal =
    sCommonOk &&
    summary.S.meanModuleMutationScore + EPS >= summary.A.meanModuleMutationScore + 0.15 &&
    summary.S.meanModuleMutationScore + EPS >= summary.G.meanModuleMutationScore + 0.1 &&
    modulesSGeA >= 4 &&
    modulesSGtG >= 3 &&
    summary.S.domainSpecific2aMacroScore + EPS >= summary.G.domainSpecific2aMacroScore + 0.15;

  // Explicit G AND S common gates required for PROCEDURAL_ONLY_SIGNAL
  const proceduralOnlySignal =
    !domainSkillSignal &&
    gCommonOk &&
    sCommonOk &&
    summary.G.meanModuleMutationScore + EPS >= summary.A.meanModuleMutationScore + 0.15 &&
    summary.S.meanModuleMutationScore + EPS >= summary.A.meanModuleMutationScore + 0.15 &&
    summary.S.meanModuleMutationScore < summary.G.meanModuleMutationScore + 0.1 - EPS;

  let decision = 'NULL_OR_NO_VALUE';
  if (domainSkillSignal) {
    decision = 'DOMAIN_SKILL_SIGNAL';
  } else if (proceduralOnlySignal) {
    decision = 'PROCEDURAL_ONLY_SIGNAL';
  }

  const reasons = [];
  if (decision === 'NULL_OR_NO_VALUE') {
    if (!sCommonOk) {
      if (!sCleanGateOk) reasons.push(`S clean-suite gate failed (${summary.S.validCleanSuites}/5 vs A=${summary.A.validCleanSuites}/5)`);
      if (!sM5Ok) reasons.push(`S M5 control degraded (${summary.S.m5Score} vs A=${summary.A.m5Score})`);
      if (!sCostWithin15xA) reasons.push(`S cost ratio ${costRatioSvsA}x exceeds 1.5x A bound`);
    }
    if (!domainSkillSignal) {
      reasons.push(
        `Domain skill gate unmet (Mean: A=${summary.A.meanModuleMutationScore}, G=${summary.G.meanModuleMutationScore}, S=${summary.S.meanModuleMutationScore}; S-A=${diffSvsA}, S-G=${diffSvsG}; modS>=A=${modulesSGeA}/5, modS>G=${modulesSGtG}/5; Stratum2a S-G=${diffDomain2aSvsG})`
      );
    }
  } else if (decision === 'PROCEDURAL_ONLY_SIGNAL') {
    reasons.push(
      `Both G (${summary.G.meanModuleMutationScore}) and S (${summary.S.meanModuleMutationScore}) cleared common gates and beat A (${summary.A.meanModuleMutationScore}) by >=15%p, while S-G (${diffSvsG}) < 10%p -> general test-design procedural effect.`
    );
  }

  return {
    decision,
    reasons,
    summary,
    costRatioSvsA,
    costRatioGvsA,
    deltas: {
      meanSvsA: diffSvsA,
      meanSvsG: diffSvsG,
      meanGvsA: diffGvsA,
      domain2aSvsG: diffDomain2aSvsG,
    },
    checks: {
      sCommonOk,
      gCommonOk,
      sCleanGateOk,
      gCleanGateOk,
      sM5Ok,
      gM5Ok,
      sCostWithin15xA,
      gCostWithin15xA,
      modulesSGeA,
      modulesSGtG,
      domainSkillSignal,
      proceduralOnlySignal,
    },
    repeatabilityStatus,
    repeatability,
  };
}
