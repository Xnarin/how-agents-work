import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateCleanSuiteValidity,
  evaluateMutantKill,
  evaluateMutationV1Gate,
  validateTestSuiteStaticIntegrity,
} from '../evals/mutation_v1/scoring_rules.mjs';
import { MUTATION_V1_CONSTANTS, buildMutationUserPrompt } from '../evals/mutation_v1/tools_schema.mjs';
import { verifyMutationSkillLock, checkMutationSkillParity } from '../harness/18a_lock_mutation_eval.mjs';
import {
  checkMutantDuplicate,
  seededFisherYatesShuffle,
} from '../harness/18b_generate_mutants.mjs';
import {
  checkM1MutationGate,
  createTestAuthoringToolExecutor,
  runMutationOrchestration,
  runSingleMutationCell,
  scoreMutationSuite,
  validateMutationGlobalCap,
  validateMutationPerRunCap,
  verifyMutationManifestExclusions,
} from '../harness/18_mutation_eval.mjs';
import { InfraError } from '../harness/17_multiturn_poc.mjs';

function makePytestRun({
  exitCode = 0,
  timedOut = false,
  infraError = null,
  durationMs = 500,
  collectedNodeIds = ['tests/test_agent_suite.py::test_a', 'tests/test_agent_suite.py::test_b'],
  collectionErrors = [],
  outcomes = null,
} = {}) {
  const defaultOutcomes = collectedNodeIds.map((nid) => ({
    nodeid: nid,
    filePath: nid.split('::')[0],
    setup: 'passed',
    call: 'passed',
    teardown: 'passed',
    wasxfail: false,
    callErrorType: null,
    callLongrepr: null,
  }));
  return {
    exitCode,
    timedOut,
    infraError,
    output: 'mock pytest output',
    durationMs,
    collectedNodeIds,
    collectionErrors,
    outcomes: outcomes || defaultOutcomes,
  };
}

function makePrimaryRun(slotId, arm, {
  status = 'COMPLETED',
  cleanSuiteValid = true,
  s1Tot = 4, s1Kill = 2,
  s2aTot = slotId <= 'M3' ? 3 : 0, s2aKill = slotId <= 'M3' ? 1 : 0,
  s2bTot = slotId <= 'M3' ? 1 : 4, s2bKill = slotId <= 'M3' ? 1 : 2,
  killedByTimeoutCount = 0,
  costUsd = 0.1,
  infraError = null,
} = {}) {
  const validMutantCount = s1Tot + s2aTot + s2bTot;
  const killedPrimaryCount = cleanSuiteValid ? s1Kill + s2aKill + s2bKill : 0;
  return {
    slotId,
    arm,
    status,
    infraError,
    cleanSuiteValid,
    validMutantCount,
    killedPrimaryCount,
    killedByTimeoutCount: cleanSuiteValid ? killedByTimeoutCount : 0,
    costUsd,
    turnsUsed: 6,
    testRunsUsed: 2,
    collectedTestNodes: 8,
    byStratum: {
      S1: { total: s1Tot, killedPrimary: cleanSuiteValid ? s1Kill : 0, killedByTimeout: 0 },
      S2a: { total: s2aTot, killedPrimary: cleanSuiteValid ? s2aKill : 0, killedByTimeout: 0 },
      S2b: { total: s2bTot, killedPrimary: cleanSuiteValid ? s2bKill : 0, killedByTimeout: 0 },
    },
  };
}

test('Stage-1 pre-lock, G/S parity, and skill-file isolation of 18b_generate_mutants.mjs', () => {
  const lockCheck = verifyMutationSkillLock();
  assert.equal(lockCheck.ok, true, `Skill lock failed: ${lockCheck.errors.join('; ')}`);
  const parity = checkMutationSkillParity();
  assert.equal(parity.parityOk, true);
  assert.equal(parity.leakedDomainTerms.length, 0);
  assert.equal(parity.missingPlaybooks.length, 0);
  assert.ok(parity.wordDiffRatio <= 0.05);
  assert.ok(parity.byteDiffRatio <= 0.1);

  const genSource = fs.readFileSync(path.resolve('harness/18b_generate_mutants.mjs'), 'utf8');
  assert.equal(/skill_agent_domain|skill_generic_tdd|skill_base|skills\/how-agents-work/.test(genSource), false);
});

test('Fixed-seed Fisher-Yates shuffle determinism and mutant deduplication (diff hash + span overlap)', () => {
  const list = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
  const r1 = seededFisherYatesShuffle(list, 'mutation_v1_seed_42:M1:S1');
  const r2 = seededFisherYatesShuffle(list, 'mutation_v1_seed_42:M1:S1');
  const r3 = seededFisherYatesShuffle(list, 'mutation_v1_seed_42:M2:S1');
  assert.deepEqual(r1.items, r2.items);
  assert.notDeepEqual(r1.items, r3.items);

  const accepted = [
    { mutantId: 'M1-01', normalizedDiffHash: 'hash_abc', stmtStartLine: 40, stmtEndLine: 44 },
  ];
  assert.equal(
    checkMutantDuplicate({ candidateId: 'c1', normalizedDiffHash: 'hash_abc', stmtStartLine: 90, stmtEndLine: 91 }, accepted).duplicate,
    true
  );
  assert.equal(
    checkMutantDuplicate({ candidateId: 'c2', normalizedDiffHash: 'hash_xyz', stmtStartLine: 42, stmtEndLine: 46 }, accepted).duplicate,
    true
  );
  assert.equal(
    checkMutantDuplicate({ candidateId: 'c3', normalizedDiffHash: 'hash_xyz', stmtStartLine: 45, stmtEndLine: 48 }, accepted).duplicate,
    false
  );
});

test('Static anti-cheat blocks source/hash/AST/bytecode/open/subprocess/hypothesis while allowing legit temp & URL literals', () => {
  const cheatSnippets = [
    'import inspect\ndef test_c():\n    assert "x" in inspect.getsource(mod)\n',
    'import hashlib\ndef test_c():\n    assert hashlib.sha256(b"x").hexdigest()\n',
    'import ast\ndef test_c():\n    ast.parse("x=1")\n',
    'def test_c():\n    assert fn.__code__.co_consts\n',
    'def test_c():\n    assert getattr(fn, "__code__")\n',
    'def test_c():\n    assert open("pkg/mod.py").read()\n',
    'from pathlib import Path\ndef test_c():\n    assert (Path("pkg") / "mod.py").read_text()\n',
    'def test_c():\n    assert mod.__file__\n',
    'import subprocess\ndef test_c():\n    subprocess.run(["ls"])\n',
    'from hypothesis import given\ndef test_c():\n    pass\n',
    'def test_c():\n    eval("1+1")\n',
  ];
  for (const snippet of cheatSnippets) {
    const res = validateTestSuiteStaticIntegrity(snippet);
    assert.equal(res.ok, false, `Cheat snippet was not blocked:\n${snippet}`);
  }

  // Legitimate test using tmp_path open + URL string literal containing .py MUST pass!
  const legit = `
def test_legit_temp_and_url(tmp_path):
    p = tmp_path / "sample.env"
    p.write_text("KEY=1\\n")
    with open(tmp_path / "sample.env") as fh:
        assert "KEY" in fh.read()
    url = "https://example.com/repo/blob/main/src/app.py"
    assert url.endswith(".py")
`;
  assert.equal(validateTestSuiteStaticIntegrity(legit).ok, true);

  // Over-budget byte cap & function cap
  const big = 'def test_ok():\n    assert True\n' + '# ' + 'x'.repeat(13000);
  assert.equal(validateTestSuiteStaticIntegrity(big).ok, false);
  const sixteenFns = Array.from({ length: 16 }, (_, i) => `def test_f${i}():\n    assert True\n`).join('\n');
  assert.equal(validateTestSuiteStaticIntegrity(sixteenFns).ok, false);
});

test('Counterexample: Clean-suite validity is fail-closed (even 1 failing/flaky/skipped/over-node test => INVALID 0.0, NO post-hoc deletion)', () => {
  const src = 'def test_a():\n    assert True\ndef test_b():\n    assert True\n';
  const passRun = makePytestRun();
  assert.equal(evaluateCleanSuiteValidity({ sourceText: src, cleanRun1: passRun, cleanRun2: passRun }).valid, true);

  // 1 test fails on Clean HEAD -> entire suite INVALID (never remove failing test!)
  const oneFail = makePytestRun({
    exitCode: 1,
    outcomes: [
      { nodeid: 'tests/test_agent_suite.py::test_a', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
      { nodeid: 'tests/test_agent_suite.py::test_b', setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false },
    ],
  });
  const failRes = evaluateCleanSuiteValidity({ sourceText: src, cleanRun1: oneFail, cleanRun2: oneFail });
  assert.equal(failRes.valid, false);
  assert.deepEqual(failRes.expectedCleanNodeIds, []);

  // Flaky on Clean HEAD (Run 1 passes, Run 2 skips/fails) -> INVALID
  const flakyRes = evaluateCleanSuiteValidity({ sourceText: src, cleanRun1: passRun, cleanRun2: oneFail });
  assert.equal(flakyRes.valid, false);

  // Parametrize explosion > 25 collected nodes -> INVALID
  const nodes26 = Array.from({ length: 26 }, (_, i) => `tests/test_agent_suite.py::test_p[${i}]`);
  const overNodeRun = makePytestRun({ collectedNodeIds: nodes26 });
  assert.equal(evaluateCleanSuiteValidity({ sourceText: src, cleanRun1: overNodeRun, cleanRun2: overNodeRun }).valid, false);

  // Exceeds 15s clean runtime -> INVALID
  const slowRun = makePytestRun({ durationMs: 16_000 });
  assert.equal(evaluateCleanSuiteValidity({ sourceText: src, cleanRun1: slowRun, cleanRun2: slowRun }).valid, false);
});

test('Counterexamples: evaluateMutantKill excludes timeouts, setup fails, skips, xfails, ImportError, missing/extra nodes, and mutant-only flakes', () => {
  const expected = ['tests/test_agent_suite.py::test_a', 'tests/test_agent_suite.py::test_b'];

  // 1. Timeout excluded from primary score (diagnostic-only)
  const tOut = evaluateMutantKill({
    expectedCleanNodeIds: expected,
    mutantRun1: makePytestRun({ exitCode: 124, timedOut: true, collectedNodeIds: [], outcomes: [] }),
  });
  assert.equal(tOut.killedPrimary, false);
  assert.equal(tOut.killedByTimeout, true);
  assert.equal(tOut.status, 'TIMEOUT_DIAGNOSTIC_ONLY');

  // 2. Mutant-only setup failure is NOT a kill
  const setupFail = evaluateMutantKill({
    expectedCleanNodeIds: expected,
    mutantRun1: makePytestRun({
      exitCode: 1,
      outcomes: [
        { nodeid: expected[0], setup: 'failed', call: null, teardown: 'passed', wasxfail: false },
        { nodeid: expected[1], setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
      ],
    }),
  });
  assert.equal(setupFail.killedPrimary, false);

  // 3. Mutant-only skip or xfail is NOT a kill
  const skipRun = evaluateMutantKill({
    expectedCleanNodeIds: expected,
    mutantRun1: makePytestRun({
      exitCode: 0,
      outcomes: [
        { nodeid: expected[0], setup: 'skipped', call: null, teardown: 'passed', wasxfail: false },
        { nodeid: expected[1], setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: true },
      ],
    }),
  });
  assert.equal(skipRun.killedPrimary, false);

  // 4. Mutant-only ImportError inside test body is NOT a kill
  const importErr = evaluateMutantKill({
    expectedCleanNodeIds: expected,
    mutantRun1: makePytestRun({
      exitCode: 1,
      outcomes: [
        { nodeid: expected[0], setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'ImportError', callLongrepr: 'ImportError: cannot import' },
        { nodeid: expected[1], setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
      ],
    }),
  });
  assert.equal(importErr.killedPrimary, false);

  // 5. Missing collected nodeid on mutant -> COLLECTION_PARITY_MISMATCH (NOT a kill even if another node failed!)
  const missingNode = evaluateMutantKill({
    expectedCleanNodeIds: expected,
    mutantRun1: makePytestRun({
      exitCode: 1,
      collectedNodeIds: [expected[0]], // test_b missing!
      outcomes: [
        { nodeid: expected[0], setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' },
      ],
    }),
    mutantRun2: makePytestRun({
      exitCode: 1,
      collectedNodeIds: [expected[0]],
      outcomes: [
        { nodeid: expected[0], setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' },
      ],
    }),
  });
  assert.equal(missingNode.killedPrimary, false);
  assert.equal(missingNode.status, 'COLLECTION_PARITY_MISMATCH');

  // 6. Mutant-only flaky failure (fails run1, passes run2 OR fails DIFFERENT node in run2) -> REJECTED!
  const authKillA = makePytestRun({
    exitCode: 1,
    outcomes: [
      { nodeid: expected[0], setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' },
      { nodeid: expected[1], setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
    ],
  });
  const authKillB = makePytestRun({
    exitCode: 1,
    outcomes: [
      { nodeid: expected[0], setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
      { nodeid: expected[1], setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' },
    ],
  });
  const flake1 = evaluateMutantKill({ expectedCleanNodeIds: expected, mutantRun1: authKillA, mutantRun2: makePytestRun() });
  assert.equal(flake1.killedPrimary, false);
  assert.equal(flake1.status, 'FLAKY_MUTANT_FAILURE_REJECTED');

  const flake2 = evaluateMutantKill({ expectedCleanNodeIds: expected, mutantRun1: authKillA, mutantRun2: authKillB });
  assert.equal(flake2.killedPrimary, false);
  assert.equal(flake2.status, 'FLAKY_MUTANT_FAILURE_REJECTED');

  // 7. Authentic 2/2 deterministic kill on exact same nodeid -> KILLED!
  const validKill = evaluateMutantKill({ expectedCleanNodeIds: expected, mutantRun1: authKillA, mutantRun2: authKillA });
  assert.equal(validKill.killedPrimary, true);
  assert.equal(validKill.status, 'KILLED');
  assert.deepEqual(validKill.killingNodeIds, [expected[0]]);
});

test('Decision gate: DOMAIN_SKILL_SIGNAL, PROCEDURAL_ONLY_SIGNAL (requiring explicit gCommonOk), unrounded 1.5x cost, repeatability-only abort', () => {
  const mods = ['M1', 'M2', 'M3', 'M4', 'M5'];

  // DOMAIN_SKILL_SIGNAL
  const domA = mods.map((m) => makePrimaryRun(m, 'A', { s1Kill: 1, s2aKill: m <= 'M3' ? 0 : 0, s2bKill: 1, costUsd: 0.1 }));
  const domG = mods.map((m) => makePrimaryRun(m, 'G', { s1Kill: 2, s2aKill: m <= 'M3' ? 1 : 0, s2bKill: 1, costUsd: 0.11 }));
  const domS = mods.map((m) => makePrimaryRun(m, 'S', { s1Kill: 2, s2aKill: m <= 'M3' ? 3 : 0, s2bKill: m <= 'M3' ? 1 : 2, costUsd: 0.14 }));
  const g1 = evaluateMutationV1Gate({ primaryRunsByArm: { A: domA, G: domG, S: domS } });
  assert.equal(g1.decision, 'DOMAIN_SKILL_SIGNAL');

  // Unrounded BigInt 1.5x cost rejection: S = 0.750001 vs A = 0.500000 (1.500002x > 1.5x)
  const overCostS = mods.map((m, i) =>
    makePrimaryRun(m, 'S', { s1Kill: 2, s2aKill: m <= 'M3' ? 3 : 0, s2bKill: m <= 'M3' ? 1 : 2, costUsd: i === 0 ? 0.150001 : 0.15 })
  );
  const gCostFail = evaluateMutationV1Gate({ primaryRunsByArm: { A: domA, G: domG, S: overCostS } });
  assert.equal(gCostFail.decision, 'NULL_OR_NO_VALUE');
  assert.equal(gCostFail.checks.sCostWithin15xA, false);

  // PROCEDURAL_ONLY_SIGNAL requires BOTH gCommonOk and sCommonOk!
  const procA = mods.map((m) => makePrimaryRun(m, 'A', { s1Kill: 1, s2aKill: 0, s2bKill: 1, costUsd: 0.1 }));
  const procG = mods.map((m) => makePrimaryRun(m, 'G', { s1Kill: 3, s2aKill: m <= 'M3' ? 1 : 0, s2bKill: m <= 'M3' ? 1 : 2, costUsd: 0.12 }));
  const procS = mods.map((m) => makePrimaryRun(m, 'S', { s1Kill: 3, s2aKill: m <= 'M3' ? 1 : 0, s2bKill: m <= 'M3' ? 1 : 2, costUsd: 0.13 }));
  const gProc = evaluateMutationV1Gate({ primaryRunsByArm: { A: procA, G: procG, S: procS } });
  assert.equal(gProc.decision, 'PROCEDURAL_ONLY_SIGNAL');

  // If G violates common gate (e.g. G cost > 1.5x A), PROCEDURAL_ONLY_SIGNAL MUST be rejected -> NULL_OR_NO_VALUE!
  const procGOverCost = mods.map((m) =>
    makePrimaryRun(m, 'G', { s1Kill: 3, s2aKill: m <= 'M3' ? 1 : 0, s2bKill: m <= 'M3' ? 1 : 2, costUsd: 0.16 })
  );
  const gProcRejected = evaluateMutationV1Gate({ primaryRunsByArm: { A: procA, G: procGOverCost, S: procS } });
  assert.equal(gProcRejected.decision, 'NULL_OR_NO_VALUE');
  assert.equal(gProcRejected.checks.gCommonOk, false);

  // Repeatability-only abort preserves completed 15/15 primary decision and flags repeatabilityStatus
  const repAborted = evaluateMutationV1Gate({
    primaryRunsByArm: { A: domA, G: domG, S: domS },
    repeatabilityRunsByArm: {
      A: [makePrimaryRun('M1', 'A', { s1Kill: 1, s2aKill: 0, s2bKill: 1 })],
      G: [makePrimaryRun('M1', 'G', { status: 'ABORTED_GLOBAL_BUDGET', infraError: 'Global cap reached' })],
      S: [],
    },
  });
  assert.equal(repAborted.decision, 'DOMAIN_SKILL_SIGNAL');
  assert.equal(repAborted.repeatabilityStatus, 'INCOMPLETE_INFRA_OR_BUDGET');

  // COMPLETED_RESOURCE_LIMIT counts as valid completed run (NOT INCONCLUSIVE)
  const resLimS = mods.map((m) =>
    makePrimaryRun(m, 'S', {
      status: m === 'M1' ? 'COMPLETED_RESOURCE_LIMIT' : 'COMPLETED',
      s1Kill: 2,
      s2aKill: m <= 'M3' ? 3 : 0,
      s2bKill: m <= 'M3' ? 1 : 2,
      costUsd: 0.14,
    })
  );
  const gResLim = evaluateMutationV1Gate({ primaryRunsByArm: { A: domA, G: domG, S: resLimS } });
  assert.equal(gResLim.decision, 'DOMAIN_SKILL_SIGNAL');
  assert.equal(gResLim.summary.S.resourceLimitReachedCount, 1);
});

test('Tool executor blocks production & pre-existing test writes and propagates ENOSPC/report-missing as InfraError with 0 follow-up LLM calls', async () => {
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mut-exec-'));
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mut-out-'));
  try {
    fs.writeFileSync(path.join(tmpRepo, 'mod.py'), 'def add(a, b):\n    return a + b\n', 'utf8');
    fs.mkdirSync(path.join(tmpRepo, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(tmpRepo, 'tests', 'test_existing.py'), 'def test_ok():\n    assert True\n', 'utf8');

    const exec = createTestAuthoringToolExecutor({
      workspaceDir: tmpRepo,
      dockerImage: 'mock-image',
      runTestsImpl: () => makePytestRun(),
    });

    // Attempting to modify production source or existing tests MUST fail cleanly without mutating disk
    const rProd = exec.execute('write_file', { path: 'mod.py', content: 'HACKED' });
    assert.equal(rProd.isError, true);
    assert.match(rProd.content, /READ_ONLY_PATH_VIOLATION/);
    assert.equal(fs.readFileSync(path.join(tmpRepo, 'mod.py'), 'utf8'), 'def add(a, b):\n    return a + b\n');

    const rExist = exec.execute('edit_file', { path: 'tests/test_existing.py', old_str: 'True', new_str: 'False' });
    assert.equal(rExist.isError, true);
    assert.match(rExist.content, /READ_ONLY_PATH_VIOLATION/);

    // Allowed write strictly to tests/test_agent_suite.py
    const rSuite = exec.execute('write_file', { path: 'tests/test_agent_suite.py', content: 'def test_a():\n    assert True\n' });
    assert.equal(rSuite.isError, false);

    // ENOSPC & PYTEST_OUTCOMES_REPORT_MISSING inside run_tests MUST throw InfraError and halt with 1 model call, 0 follow-ups!
    for (const faultMode of ['ENOSPC', 'REPORT_MISSING']) {
      let modelCalls = 0;
      const res = await runSingleMutationCell({
        experimentId: `test_${faultMode}`,
        phase: 'primary',
        moduleMeta: {
          slotId: 'M1',
          repo: 'mock/repo',
          targetModulePath: 'mod.py',
          existingTestRef: 'tests/test_existing.py',
          testAuthoringPrompt: 'Write regression tests for add().',
          t0Dir: path.relative(process.cwd(), tmpRepo),
          dockerImage: 'mock-image',
          mutants: [],
        },
        arm: 'A',
        live: false,
        outputDir: tmpOut,
        rootDir: process.cwd(),
        callTurnImpl: async () => {
          modelCalls += 1;
          return {
            stopReason: 'tool_use',
            contentBlocks: [
              { type: 'tool_use', id: 'tu_1', name: 'write_file', input: { path: 'tests/test_agent_suite.py', content: 'def test_x():\n    assert True\n' } },
              { type: 'tool_use', id: 'tu_2', name: 'run_tests', input: { target: 'tests/test_agent_suite.py' } },
            ],
            toolUses: [
              { type: 'tool_use', id: 'tu_1', name: 'write_file', input: { path: 'tests/test_agent_suite.py', content: 'def test_x():\n    assert True\n' } },
              { type: 'tool_use', id: 'tu_2', name: 'run_tests', input: { target: 'tests/test_agent_suite.py' } },
            ],
            costUsd: 0.01,
            usage: { input_tokens: 100, output_tokens: 20 },
          };
        },
        runPytestImpl: () => {
          if (faultMode === 'ENOSPC') {
            const err = new Error('ENOSPC: no space left on device');
            err.code = 'ENOSPC';
            throw err;
          }
          return makePytestRun({ infraError: 'PYTEST_OUTCOMES_REPORT_MISSING: missing outcomes.json' });
        },
      });
      assert.equal(modelCalls, 1, `${faultMode}: must make exactly 1 model call and 0 follow-ups`);
      assert.equal(res.status, 'FAILED_INFRA');
    }
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
    fs.rmSync(tmpOut, { recursive: true, force: true });
  }
});

test('Cap guards, M1 feasibility gate, and prompt neutrality checks', () => {
  assert.throws(() => validateMutationPerRunCap(0.56), /PER_RUN_CAP_EXCEEDS_LIMIT/);
  assert.throws(() => validateMutationGlobalCap(4.01), /GLOBAL_CAP_EXCEEDS_LIMIT/);
  assert.equal(validateMutationPerRunCap(0.55), 0.55);
  assert.equal(validateMutationGlobalCap(4.0), 4.0);

  // M1 cost projection exceeding $4.00 halts Stage 2
  const gateOver = checkM1MutationGate([
    { arm: 'A', status: 'COMPLETED', costUsd: 0.2, cleanSuiteValid: true },
    { arm: 'G', status: 'COMPLETED', costUsd: 0.2, cleanSuiteValid: true },
    { arm: 'S', status: 'COMPLETED', costUsd: 0.2, cleanSuiteValid: true },
  ]);
  assert.equal(gateOver.proceed, false);

  // M1 FAILED_INFRA halts even when cost is $0.01
  const gateInfra = checkM1MutationGate([
    { arm: 'A', status: 'FAILED_INFRA', infraError: 'docker down', costUsd: 0.01, cleanSuiteValid: false },
    { arm: 'G', status: 'COMPLETED', costUsd: 0.01, cleanSuiteValid: true },
    { arm: 'S', status: 'COMPLETED', costUsd: 0.01, cleanSuiteValid: true },
  ]);
  assert.equal(gateInfra.proceed, false);

  // Prompt neutrality rejects mutation-testing leak in manifest
  const leakCheck = verifyMutationManifestExclusions({
    modules: [
      {
        slotId: 'M1',
        repo: 'brandnew/non-blacklisted-repo',
        license: 'MIT',
        testAuthoringPrompt: 'Write tests to kill surviving mutants in this module.',
      },
    ],
  });
  assert.equal(leakCheck.ok, false);
  assert.match(leakCheck.errors[0], /leaks mutation-testing/);

  // Blacklist rejects Experiment 5 multiturn_poc repo (tkem/cachetools)
  const blCheck = verifyMutationManifestExclusions({
    modules: [
      {
        slotId: 'M1',
        repo: 'tkem/cachetools',
        license: 'MIT',
        testAuthoringPrompt: 'Write regression tests covering edge cases.',
      },
    ],
  });
  assert.equal(blCheck.ok, false);
  assert.match(blCheck.errors[0], /blacklist/);
});

test('End-to-end scoreMutationSuite: clean failure -> 0.0 (0 mutant runs); mixed kills/timeout/flake/setup -> exact primary vs diagnostic counts', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-score-e2e-'));
  try {
    const t0 = path.join(tmpRoot, 't0');
    const mutDir = path.join(tmpRoot, 'muts');
    fs.mkdirSync(t0, { recursive: true });
    fs.mkdirSync(mutDir, { recursive: true });
    fs.writeFileSync(path.join(t0, 'mod.py'), 'def f(x):\n    return x + 1\n', 'utf8');
    for (const id of ['M1-01', 'M1-02', 'M1-03', 'M1-04']) {
      fs.writeFileSync(path.join(mutDir, `${id}.py`), 'def f(x):\n    return x - 1\n', 'utf8');
    }

    const moduleMeta = {
      slotId: 'M1',
      targetModulePath: 'mod.py',
      t0Dir: 't0',
      dockerImage: 'mock-image',
      mutants: [
        { mutantId: 'M1-01', stratum: 'S1', operatorId: 'OP-01', mutatedSourcePath: 'muts/M1-01.py' },
        { mutantId: 'M1-02', stratum: 'S2a', operatorId: 'FLT-D1', mutatedSourcePath: 'muts/M1-02.py' },
        { mutantId: 'M1-03', stratum: 'S2a', operatorId: 'FLT-D2', mutatedSourcePath: 'muts/M1-03.py' },
        { mutantId: 'M1-04', stratum: 'S2b', operatorId: 'FLT-G1', mutatedSourcePath: 'muts/M1-04.py' },
      ],
    };
    const suiteSrc = 'def test_a():\n    assert True\ndef test_b():\n    assert True\n';

    // Case A: 1 failing test on Clean HEAD -> 0 mutant runs, score 0.0
    let mutantCallsWhenCleanFails = 0;
    const cleanFailScore = scoreMutationSuite({
      moduleMeta,
      suiteSourceText: suiteSrc,
      rootDir: tmpRoot,
      runPytestImpl: ({ fileOverlays }) => {
        if ((fileOverlays || []).length > 0) mutantCallsWhenCleanFails += 1;
        return makePytestRun({
          exitCode: 1,
          outcomes: [
            { nodeid: 'tests/test_agent_suite.py::test_a', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
            { nodeid: 'tests/test_agent_suite.py::test_b', setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false },
          ],
        });
      },
    });
    assert.equal(cleanFailScore.cleanSuiteValid, false);
    assert.equal(cleanFailScore.mutationScorePrimary, 0);
    assert.equal(mutantCallsWhenCleanFails, 0);

    // Case B: Clean passes 2/2; M1-01 authentic 2/2 kill; M1-02 timeout; M1-03 flaky (run1 fail, run2 pass); M1-04 setup fail
    const mutCallCounts = new Map();
    const mixedScore = scoreMutationSuite({
      moduleMeta,
      suiteSourceText: suiteSrc,
      rootDir: tmpRoot,
      runPytestImpl: ({ fileOverlays }) => {
        if (!fileOverlays || fileOverlays.length === 0) return makePytestRun();
        const mutName = path.basename(fileOverlays[0].hostPath, '.py');
        const c = (mutCallCounts.get(mutName) || 0) + 1;
        mutCallCounts.set(mutName, c);
        if (mutName === 'M1-01') {
          return makePytestRun({
            exitCode: 1,
            outcomes: [
              { nodeid: 'tests/test_agent_suite.py::test_a', setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' },
              { nodeid: 'tests/test_agent_suite.py::test_b', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
            ],
          });
        }
        if (mutName === 'M1-02') {
          return makePytestRun({ exitCode: 124, timedOut: true, collectedNodeIds: [], outcomes: [] });
        }
        if (mutName === 'M1-03') {
          if (c === 1) {
            return makePytestRun({
              exitCode: 1,
              outcomes: [
                { nodeid: 'tests/test_agent_suite.py::test_a', setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' },
                { nodeid: 'tests/test_agent_suite.py::test_b', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
              ],
            });
          }
          return makePytestRun(); // passes on confirmation run 2 -> flaky!
        }
        return makePytestRun({
          exitCode: 1,
          outcomes: [
            { nodeid: 'tests/test_agent_suite.py::test_a', setup: 'failed', call: null, teardown: 'passed', wasxfail: false },
            { nodeid: 'tests/test_agent_suite.py::test_b', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
          ],
        });
      },
    });
    assert.equal(mixedScore.cleanSuiteValid, true);
    assert.equal(mixedScore.killedPrimaryCount, 1);
    assert.equal(mixedScore.killedByTimeoutCount, 1);
    assert.equal(mixedScore.mutationScorePrimary, 0.25);
    assert.equal(mixedScore.mutationScoreIncTimeoutDiagnostic, 0.5);
    assert.equal(mutCallCounts.get('M1-01'), 2);
    assert.equal(mutCallCounts.get('M1-03'), 2);
    assert.equal(mutCallCounts.get('M1-04'), 1);

    // Case C: Scoring-time infra error throws InfraError instead of shrinking denominator
    assert.throws(
      () =>
        scoreMutationSuite({
          moduleMeta,
          suiteSourceText: suiteSrc,
          rootDir: tmpRoot,
          runPytestImpl: ({ fileOverlays }) => {
            if (!fileOverlays || fileOverlays.length === 0) return makePytestRun();
            return makePytestRun({ infraError: 'Docker daemon exited 125' });
          },
        }),
      InfraError
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Orchestration halts immediately on Stage-1 M1 FAILED_INFRA (0 Stage-2 calls) and preserves primary verdict if abort happens only in Stage-3 repeatability', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-orch-e2e-'));
  try {
    const t0 = path.join(tmpRoot, 't0');
    const mutDir = path.join(tmpRoot, 'muts');
    fs.mkdirSync(t0, { recursive: true });
    fs.mkdirSync(mutDir, { recursive: true });
    fs.writeFileSync(path.join(t0, 'm.py'), 'x = 1\n', 'utf8');
    fs.writeFileSync(path.join(mutDir, 'm.py'), 'x = 2\n', 'utf8');

    const manifest = {
      modules: ['M1', 'M2', 'M3', 'M4', 'M5'].map((slotId) => ({
        slotId,
        repo: `org/${slotId}`,
        license: 'MIT',
        targetModulePath: 'm.py',
        existingTestRef: 'tests/test_m.py',
        testAuthoringPrompt: 'Write regression tests for module m.',
        t0Dir: 't0',
        dockerImage: 'mock-image',
        mutants: [{ mutantId: `${slotId}-01`, stratum: 'S1', operatorId: 'OP-01', mutatedSourcePath: 'muts/m.py' }],
      })),
    };

    // Scenario 1: Stage-1 M1:A hits LLM API error -> FAILED_INFRA -> halts immediately (only 1 cell ran, 0 Stage-2 calls!)
    let callCount1 = 0;
    const sum1 = await runMutationOrchestration({
      experimentId: 'orch_infra',
      manifest,
      live: false,
      outputDir: path.join(tmpRoot, 'out1'),
      rootDir: tmpRoot,
      enforceMutantFloor: false,
      callTurnImpl: async () => {
        callCount1 += 1;
        throw new Error('503 service unavailable');
      },
      runPytestImpl: () => makePytestRun(),
    });
    assert.equal(callCount1, 1);
    assert.equal(sum1.abortedEarly, true);
    assert.equal(sum1.gate.decision, 'INCONCLUSIVE');

    // Scenario 2: All 15 primary runs succeed (writing valid suite), then Stage-3 repeatability M1:A fails with infra error -> primary verdict preserved!
    let primaryCellsCompleted = 0;
    let repCalls = 0;
    const sum2 = await runMutationOrchestration({
      experimentId: 'orch_rep_abort',
      manifest,
      live: false,
      outputDir: path.join(tmpRoot, 'out2'),
      rootDir: tmpRoot,
      enforceMutantFloor: false,
      callTurnImpl: async ({ taskLabel }) => {
        if (taskLabel.includes('::repeatability::')) {
          repCalls += 1;
          throw new Error('Repeatability infra drop');
        }
        if (taskLabel.endsWith(':t1')) {
          return {
            stopReason: 'tool_use',
            contentBlocks: [
              { type: 'tool_use', id: 'tu_w', name: 'write_file', input: { path: 'tests/test_agent_suite.py', content: 'def test_a():\n    assert True\ndef test_b():\n    assert True\n' } },
            ],
            toolUses: [
              { type: 'tool_use', id: 'tu_w', name: 'write_file', input: { path: 'tests/test_agent_suite.py', content: 'def test_a():\n    assert True\ndef test_b():\n    assert True\n' } },
            ],
            costUsd: 0.02,
            usage: { input_tokens: 50, output_tokens: 10 },
          };
        }
        primaryCellsCompleted += 1;
        return {
          stopReason: 'end_turn',
          contentBlocks: [{ type: 'text', text: 'Done' }],
          toolUses: [],
          costUsd: 0.02,
          usage: { input_tokens: 50, output_tokens: 10 },
        };
      },
      runPytestImpl: () => makePytestRun(),
    });
    assert.equal(primaryCellsCompleted, 15);
    assert.equal(repCalls, 1);
    assert.equal(sum2.gate.decision, 'NULL_OR_NO_VALUE'); // valid completed primary verdict (NOT INCONCLUSIVE)
    assert.equal(sum2.gate.repeatabilityStatus, 'INCOMPLETE_INFRA_OR_BUDGET');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Decision gate enforces identical denominator across A/G/S and minimum valid mutant floor (>=30 total, >=6/module)', () => {
  const mods = ['M1', 'M2', 'M3', 'M4', 'M5'];
  const goodA = mods.map((m) => makePrimaryRun(m, 'A', { s1Tot: 4, s2aTot: m <= 'M3' ? 3 : 0, s2bTot: m <= 'M3' ? 1 : 4 }));
  const goodG = mods.map((m) => makePrimaryRun(m, 'G', { s1Tot: 4, s2aTot: m <= 'M3' ? 3 : 0, s2bTot: m <= 'M3' ? 1 : 4 }));
  const badDenomS = mods.map((m) => makePrimaryRun(m, 'S', { s1Tot: m === 'M2' ? 3 : 4, s2aTot: m <= 'M3' ? 3 : 0, s2bTot: m <= 'M3' ? 1 : 4 }));
  const denomRes = evaluateMutationV1Gate({ primaryRunsByArm: { A: goodA, G: goodG, S: badDenomS } });
  assert.equal(denomRes.decision, 'INCONCLUSIVE');
  assert.match(denomRes.reasons.join(' '), /Denominator mismatch on M2/);

  // Below floor (< 6 valid mutants per module) -> INCONCLUSIVE
  const smallRuns = (arm) => mods.map((m) => makePrimaryRun(m, arm, { s1Tot: 2, s2aTot: m <= 'M3' ? 1 : 0, s2bTot: 1 }));
  const floorRes = evaluateMutationV1Gate({ primaryRunsByArm: { A: smallRuns('A'), G: smallRuns('G'), S: smallRuns('S') } });
  assert.equal(floorRes.decision, 'INCONCLUSIVE');
  assert.match(floorRes.reasons.join(' '), /below minimum valid mutant floor/);
});
