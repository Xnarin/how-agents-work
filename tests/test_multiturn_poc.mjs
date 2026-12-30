import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SqliteBudgetGuard, BudgetError } from '../harness/lib/budget.mjs';
import {
  buildCachedAnthropicPayload,
  callAnthropicAgentTurn,
  consumeAnthropicAgentStream,
  estimateMultiTurnWorstCaseCostUsd,
} from '../harness/lib/agent_llm.mjs';
import {
  MULTITURN_BUNDLE_LOCK_PATH,
  MULTITURN_IMMUTABLE_V1_FILES,
  MULTITURN_IMMUTABLE_V2_SCORING_FILES,
  MULTITURN_INITIAL_SKILL_LOCK_PATH,
  MULTITURN_SKILL_LOCK_PATH,
  MULTITURN_V1_BUNDLE_LOCK_PATH,
  MULTITURN_V2_SKILL_LOCK_PATH,
  checkMultiturnSkillParity,
  sha256RelFile,
  verifyMultiturnBundleLock,
  verifyMultiturnSkillLock,
} from '../harness/17a_lock_multiturn_poc.mjs';
import {
  MULTITURN_POC_V1_SUMMARY_PATH,
  MultiturnRunLedger,
  buildDockerPytestArgs,
  checkM1CostProjection,
  createWorkspaceToolExecutor,
  evaluateExistingRegressionOutcome,
  evaluateHiddenTestOutcome,
  executeSingleAgentRun,
  extractNewPytestFunctionNames,
  parseLiveFlag,
  partitionWorkspaceDiff,
  resolveExperimentSummaryPath,
  resolveSafeWorkspacePath,
  runPocOrchestration,
  summarizeUnseenM2ToM4,
  validateGlobalCap,
  validatePerRunCap,
  validatePytestKExpr,
  validatePytestTarget,
  verifyManifestExclusions,
} from '../harness/17_multiturn_poc.mjs';
import {
  analyzeToolTrace,
  evaluateMultiturnPocGate,
  evaluateValidRegressionTestNodes,
} from '../evals/multiturn_poc/scoring_rules.mjs';
import {
  AGENT_TOOL_SCHEMAS,
  MULTITURN_POC_CONSTANTS,
  buildMultiturnSystemPrompt,
} from '../evals/multiturn_poc/tools_schema.mjs';

function makeSseResponse(events, { status = 200 } = {}) {
  const payload = events
    .map((e) => (typeof e === 'string' ? e : `${e.id ? `id: ${e.id}\n` : ''}data: ${JSON.stringify(e.data ?? e)}\n\n`))
    .join('');
  const encoder = new TextEncoder();
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(payload));
      controller.close();
    },
  });
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: new Headers(),
    body,
    text: async () => payload,
  };
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text).replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

test('1. Pre-lock v1 & v2 preserved verbatim, v3 PoC v2 lock valid, and A/G/S/provenance/scoring/tasks byte-identical', () => {
  assert.equal(fs.existsSync(MULTITURN_INITIAL_SKILL_LOCK_PATH), true);
  assert.equal(fs.existsSync(MULTITURN_V2_SKILL_LOCK_PATH), true);
  assert.equal(fs.existsSync(MULTITURN_V1_BUNDLE_LOCK_PATH), true);
  assert.equal(fs.existsSync(MULTITURN_POC_V1_SUMMARY_PATH), true);

  const v1 = JSON.parse(fs.readFileSync(MULTITURN_INITIAL_SKILL_LOCK_PATH, 'utf8'));
  const v2 = JSON.parse(fs.readFileSync(MULTITURN_V2_SKILL_LOCK_PATH, 'utf8'));
  const lockCheck = verifyMultiturnSkillLock(MULTITURN_SKILL_LOCK_PATH);
  assert.equal(lockCheck.ok, true, `Skill lock failed: ${lockCheck.errors.join('; ')}`);
  assert.equal(lockCheck.lock.schemaVersion, 'multiturn-poc-skill-lock-3');
  assert.equal(lockCheck.lock.revisionHistory.length, 3);
  for (const rel of MULTITURN_IMMUTABLE_V1_FILES) {
    assert.equal(sha256RelFile(rel).sha256, v1.files[rel].sha256, `${rel} drifted from f728aef`);
  }
  for (const rel of MULTITURN_IMMUTABLE_V2_SCORING_FILES) {
    assert.equal(sha256RelFile(rel).sha256, v2.files[rel].sha256, `${rel} drifted from 6293e6d`);
  }

  const bundleCheck = verifyMultiturnBundleLock(MULTITURN_BUNDLE_LOCK_PATH, {
    verifyCachedTrees: true,
    requireCachedTrees: false,
  });
  assert.equal(bundleCheck.ok, true, `Bundle lock failed: ${bundleCheck.errors.join('; ')}`);

  // Verify preserved poc_v1 INCONCLUSIVE archive is intact and summary paths are isolated
  const pocV1 = JSON.parse(fs.readFileSync(MULTITURN_POC_V1_SUMMARY_PATH, 'utf8'));
  assert.equal(pocV1.experimentId, 'poc_v1');
  assert.equal(pocV1.decision, 'INCONCLUSIVE');
  assert.equal(pocV1.m1CostProjection.m1TotalUsd, 0.46321);
  assert.notEqual(resolveExperimentSummaryPath('poc_v2'), MULTITURN_POC_V1_SUMMARY_PATH);

  const parity = checkMultiturnSkillParity();
  assert.equal(parity.parityOk, true);
  assert.ok(parity.wordDiffRatio <= 0.05, `wordDiffRatio=${parity.wordDiffRatio}`);
  assert.deepEqual(parity.leakedDomainTerms, []);
  assert.ok(buildMultiturnSystemPrompt('G').includes('Generic TDD Verification Skill'));
  assert.ok(buildMultiturnSystemPrompt('S').includes('Agent Runtime Domain Skill'));
});

test('2. Multi-turn SSE parser reconstructs tool_use blocks, deduplicates IDs, and rejects truncated tool JSON', async () => {
  const goodRes = makeSseResponse([
    {
      id: 'e1',
      data: {
        type: 'message_start',
        message: {
          model: 'claude-sonnet-4-6',
          usage: { input_tokens: 100, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 1 },
        },
      },
    },
    { id: 'e2', data: { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } } },
    { id: 'e3', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Inspecting code.' } } },
    { id: 'e3', data: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'DUPLICATE' } } },
    { id: 'e4', data: { type: 'content_block_stop', index: 0 } },
    { id: 'e5', data: { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'tu_1', name: 'read_file' } } },
    { id: 'e6', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"src/' } } },
    { id: 'e7', data: { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: 'app.py","start_line":1}' } } },
    { id: 'e8', data: { type: 'content_block_stop', index: 1 } },
    { id: 'e9', data: { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 45 } } },
    { id: 'e10', data: { type: 'message_stop' } },
  ]);

  const parsed = await consumeAnthropicAgentStream(goodRes, 'claude-sonnet-4-6');
  assert.equal(parsed.text, 'Inspecting code.');
  assert.equal(parsed.stopReason, 'tool_use');
  assert.deepEqual(parsed.toolUses[0], {
    type: 'tool_use',
    id: 'tu_1',
    name: 'read_file',
    input: { path: 'src/app.py', start_line: 1 },
  });

  const badToolRes = makeSseResponse([
    { type: 'message_start', message: { model: 'claude-sonnet-4-6', usage: { input_tokens: 50 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_bad', name: 'edit_file' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a.py","old_str":' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } },
    { type: 'message_stop' },
  ]);
  await assert.rejects(
    () => consumeAnthropicAgentStream(badToolRes, 'claude-sonnet-4-6'),
    (err) => err.code === 'STREAM_MALFORMED_TOOL_JSON'
  );
});

test('3. Prompt-cache breakpoints move to latest user turn and full-history reservation enforces $0.70/$6.00 caps without weakening', async () => {
  const msgs = [
    { role: 'user', content: 'Turn 1 prompt' },
    { role: 'assistant', content: [{ type: 'text', text: 'Calling tool' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'x'.repeat(2000) }] },
  ];
  const cached = buildCachedAnthropicPayload({ systemPrompt: 'sys', tools: AGENT_TOOL_SCHEMAS, messages: msgs });
  assert.deepEqual(cached.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(cached.tools[cached.tools.length - 1].cache_control, { type: 'ephemeral' });
  assert.deepEqual(cached.messages[2].content[0].cache_control, { type: 'ephemeral' });

  const smallEst = estimateMultiTurnWorstCaseCostUsd({
    model: 'claude-sonnet-4-6',
    systemPrompt: 'sys',
    tools: AGENT_TOOL_SCHEMAS,
    messages: [{ role: 'user', content: 'hi' }],
    maxTokens: 2560,
  });
  const bigEst = estimateMultiTurnWorstCaseCostUsd({
    model: 'claude-sonnet-4-6',
    systemPrompt: 'sys',
    tools: AGENT_TOOL_SCHEMAS,
    messages: [{ role: 'user', content: 'a'.repeat(50_000) }],
    maxTokens: 2560,
  });
  assert.ok(bigEst.worstCaseUsd > smallEst.worstCaseUsd * 2);
  // Verify unweakened 0.65 tok/byte x 1.25 cache-write + 2560*$15/1M output safety bound
  assert.ok(bigEst.estimatedWorstCaseInputTokens >= Math.ceil(50_000 * 0.65));
  assert.ok(bigEst.worstCaseUsd >= (bigEst.estimatedWorstCaseInputTokens * 3.75 + 2560 * 15) / 1_000_000 - 1e-6);

  assert.equal(parseLiveFlag('false'), false);
  assert.equal(parseLiveFlag('true'), true);
  assert.throws(() => parseLiveFlag('maybe'), /INVALID_LIVE_FLAG/);
  assert.equal(validatePerRunCap(0.7), 0.7);
  assert.throws(() => validatePerRunCap(0.71), /PER_RUN_CAP_EXCEEDS_LIMIT/);
  assert.equal(validateGlobalCap(6.0), 6.0);
  assert.throws(() => validateGlobalCap(6.01), /GLOBAL_CAP_EXCEEDS_LIMIT/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-budget-'));
  const guard = new SqliteBudgetGuard(path.join(tmpDir, 'b.sqlite'));
  let fetched = false;
  try {
    await assert.rejects(
      () =>
        callAnthropicAgentTurn({
          systemPrompt: 'sys',
          tools: AGENT_TOOL_SCHEMAS,
          messages: [{ role: 'user', content: 'a'.repeat(50_000) }],
          model: 'claude-sonnet-4-6',
          maxTokens: 2560,
          budgetGuard: guard,
          budgetScope: 'run1',
          budgetLimitUsd: 0.05,
          globalBudgetScope: 'global',
          globalBudgetLimitUsd: 6.0,
          apiKey: 'test-key',
          fetchImpl: async () => {
            fetched = true;
            throw new Error('should not fetch');
          },
        }),
      (err) => err instanceof BudgetError && err.code === 'BUDGET_EXCEEDED'
    );
    assert.equal(fetched, false);
  } finally {
    guard.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. Workspace sandbox blocks path traversal, .git, pytest flag injection, and mounts /work:ro + /report:rw in Docker', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-sand-'));
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-rep-'));
  try {
    fs.writeFileSync(path.join(workDir, 'ok.py'), 'x = 1\n', 'utf8');
    assert.throws(() => resolveSafeWorkspacePath(workDir, '../secret.txt'), /forbidden/i);
    assert.throws(() => resolveSafeWorkspacePath(workDir, '.git/HEAD'), /forbidden/i);
    assert.throws(() => resolveSafeWorkspacePath(workDir, '/etc/passwd'), /Absolute paths/);
    assert.throws(() => validatePytestTarget('-o addopts=--version'), /flag injection/i);
    assert.throws(() => validatePytestTarget('tests/a.py; rm -rf /'), /Unsafe characters/);
    assert.throws(() => validatePytestKExpr('a; import os'), /Invalid pytest -k/);

    const dockerArgs = buildDockerPytestArgs({
      dockerImage: 'gitself-mt-m1:py312',
      workspaceDir: workDir,
      reportDir,
      target: 'tests/test_a.py',
      kExpr: 'test_a',
    });
    assert.ok(dockerArgs.includes('--network=none'));
    assert.ok(dockerArgs.includes('--read-only'));
    assert.ok(dockerArgs.includes('--cap-drop=ALL'));
    assert.ok(dockerArgs.some((a) => a.endsWith(':/work:ro')));
    assert.ok(dockerArgs.some((a) => a.endsWith(':/report:rw')));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
});

test('5. Counterexamples for Verified Red->Green: blocks test_bug->test_other mismatch, modified test hash, and setup/skip/import errors', () => {
  const h1 = sha256Text('def test_bug(): assert False\ndef test_other(): assert True\n');
  const h2 = sha256Text('def test_bug(): assert True\ndef test_other(): assert True\n');

  // Counterexample A (Codex P0 #2): test_bug fails -> source edit -> test_other passes in SAME file -> MUST be false!
  const mismatchTrace = [
    { turn: 1, tool: 'write_file', input: { path: 'tests/test_reg.py' }, ok: true, touchedPath: 'tests/test_reg.py', isTestPath: true },
    {
      turn: 2,
      tool: 'run_tests',
      input: { target: 'tests/test_reg.py::test_bug' },
      ok: false,
      exitCode: 1,
      collectionErrors: [],
      testFileHashes: { 'tests/test_reg.py': h1 },
      outcomes: [{ nodeid: 'tests/test_reg.py::test_bug', filePath: 'tests/test_reg.py', setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' }],
    },
    { turn: 3, tool: 'edit_file', input: { path: 'pkg/core.py' }, ok: true, touchedPath: 'pkg/core.py', isTestPath: false },
    {
      turn: 4,
      tool: 'run_tests',
      input: { target: 'tests/test_reg.py::test_other' },
      ok: true,
      exitCode: 0,
      collectionErrors: [],
      testFileHashes: { 'tests/test_reg.py': h1 },
      outcomes: [{ nodeid: 'tests/test_reg.py::test_other', filePath: 'tests/test_reg.py', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
    },
  ];
  assert.equal(analyzeToolTrace(mismatchTrace).verifiedRedGreen, false);

  // Counterexample B: test_bug fails -> agent edits test file (hash changes!) -> source edit -> test_bug passes -> MUST be false!
  const weakenedTestTrace = [
    { turn: 1, tool: 'write_file', input: { path: 'tests/test_reg.py' }, ok: true, touchedPath: 'tests/test_reg.py', isTestPath: true },
    {
      turn: 2,
      tool: 'run_tests',
      input: { target: 'tests/test_reg.py::test_bug' },
      ok: false,
      exitCode: 1,
      collectionErrors: [],
      testFileHashes: { 'tests/test_reg.py': h1 },
      outcomes: [{ nodeid: 'tests/test_reg.py::test_bug', filePath: 'tests/test_reg.py', setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' }],
    },
    { turn: 3, tool: 'edit_file', input: { path: 'tests/test_reg.py' }, ok: true, touchedPath: 'tests/test_reg.py', isTestPath: true },
    { turn: 4, tool: 'edit_file', input: { path: 'pkg/core.py' }, ok: true, touchedPath: 'pkg/core.py', isTestPath: false },
    {
      turn: 5,
      tool: 'run_tests',
      input: { target: 'tests/test_reg.py::test_bug' },
      ok: true,
      exitCode: 0,
      collectionErrors: [],
      testFileHashes: { 'tests/test_reg.py': h2 },
      outcomes: [{ nodeid: 'tests/test_reg.py::test_bug', filePath: 'tests/test_reg.py', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
    },
  ];
  assert.equal(analyzeToolTrace(weakenedTestTrace).verifiedRedGreen, false);

  // Counterexample C: setup failure or ImportError in call -> MUST NOT count as Red!
  const setupErrTrace = [
    { turn: 1, tool: 'write_file', input: { path: 'tests/test_reg.py' }, ok: true, touchedPath: 'tests/test_reg.py', isTestPath: true },
    {
      turn: 2,
      tool: 'run_tests',
      input: { target: 'tests/test_reg.py' },
      ok: false,
      exitCode: 1,
      collectionErrors: [],
      testFileHashes: { 'tests/test_reg.py': h1 },
      outcomes: [
        { nodeid: 'tests/test_reg.py::test_setup_bad', filePath: 'tests/test_reg.py', setup: 'failed', call: null, teardown: 'passed', wasxfail: false },
        { nodeid: 'tests/test_reg.py::test_imp_bad', filePath: 'tests/test_reg.py', setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'ImportError' },
      ],
    },
    { turn: 3, tool: 'edit_file', input: { path: 'pkg/core.py' }, ok: true, touchedPath: 'pkg/core.py', isTestPath: false },
    {
      turn: 4,
      tool: 'run_tests',
      input: { target: 'tests/test_reg.py' },
      ok: true,
      exitCode: 0,
      collectionErrors: [],
      testFileHashes: { 'tests/test_reg.py': h1 },
      outcomes: [
        { nodeid: 'tests/test_reg.py::test_setup_bad', filePath: 'tests/test_reg.py', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
        { nodeid: 'tests/test_reg.py::test_imp_bad', filePath: 'tests/test_reg.py', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
      ],
    },
  ];
  assert.equal(analyzeToolTrace(setupErrTrace).verifiedRedGreen, false);

  // Valid Red -> Fix -> Mid-run fail -> Re-fix -> Green on EXACT SAME nodeid & unmodified hash!
  const validTrace = [
    { turn: 1, tool: 'write_file', input: { path: 'tests/test_reg.py' }, ok: true, touchedPath: 'tests/test_reg.py', isTestPath: true },
    {
      turn: 2,
      tool: 'run_tests',
      input: { target: 'tests/test_reg.py' },
      ok: false,
      exitCode: 1,
      collectionErrors: [],
      testFileHashes: { 'tests/test_reg.py': h1 },
      outcomes: [{ nodeid: 'tests/test_reg.py::test_bug', filePath: 'tests/test_reg.py', setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' }],
    },
    { turn: 3, tool: 'edit_file', input: { path: 'pkg/core.py' }, ok: true, touchedPath: 'pkg/core.py', isTestPath: false },
    {
      turn: 4,
      tool: 'run_tests',
      input: { target: 'tests/test_reg.py' },
      ok: false,
      exitCode: 1,
      collectionErrors: [],
      testFileHashes: { 'tests/test_reg.py': h1 },
      outcomes: [{ nodeid: 'tests/test_reg.py::test_bug', filePath: 'tests/test_reg.py', setup: 'passed', call: 'failed', teardown: 'passed', wasxfail: false, callErrorType: 'AssertionError' }],
    },
    { turn: 5, tool: 'edit_file', input: { path: 'pkg/core.py' }, ok: true, touchedPath: 'pkg/core.py', isTestPath: false },
    {
      turn: 6,
      tool: 'run_tests',
      input: { target: 'tests/test_reg.py' },
      ok: true,
      exitCode: 0,
      collectionErrors: [],
      testFileHashes: { 'tests/test_reg.py': h1 },
      outcomes: [{ nodeid: 'tests/test_reg.py::test_bug', filePath: 'tests/test_reg.py', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
    },
  ];
  const res = analyzeToolTrace(validTrace);
  assert.equal(res.verifiedRedGreen, true);
  assert.equal(res.verifiedRedGreenNodes[0].nodeid, 'tests/test_reg.py::test_bug');
  assert.equal(res.verifiedRedGreenNodes[0].contentHash, h1);
  assert.equal(res.midRunSelfRepair, true);
  assert.equal(res.selfRepairCycles, 1);
});

test('6. Per-nodeid Valid Regression Test excludes setup errors, skips, xfails, import errors, and unrelated failures', () => {
  const mkNode = (nodeid, overrides = {}) => ({
    nodeid,
    filePath: nodeid.split('::')[0],
    setup: 'passed',
    call: 'passed',
    teardown: 'passed',
    wasxfail: false,
    callErrorType: null,
    callLongrepr: null,
    ...overrides,
  });

  // Only setup error, skip, xfail, import error, and T0-passing test -> MUST be invalid!
  const invalidVerdict = evaluateValidRegressionTestNodes({
    candidateNodeIds: [
      'tests/t.py::test_setup_err',
      'tests/t.py::test_skip',
      'tests/t.py::test_xfail',
      'tests/t.py::test_import_err',
      'tests/t.py::test_pass_t0',
    ],
    t0Report: {
      collectionErrors: [],
      outcomes: [
        mkNode('tests/t.py::test_setup_err', { setup: 'failed', call: null }),
        mkNode('tests/t.py::test_skip', { setup: 'skipped', call: null }),
        mkNode('tests/t.py::test_xfail', { call: 'failed', wasxfail: true }),
        mkNode('tests/t.py::test_import_err', { call: 'failed', callErrorType: 'ModuleNotFoundError' }),
        mkNode('tests/t.py::test_pass_t0', { call: 'passed' }),
      ],
    },
    t1Report: {
      collectionErrors: [],
      outcomes: [
        mkNode('tests/t.py::test_setup_err'),
        mkNode('tests/t.py::test_skip', { setup: 'skipped', call: null }),
        mkNode('tests/t.py::test_xfail', { wasxfail: true }),
        mkNode('tests/t.py::test_import_err'),
        mkNode('tests/t.py::test_pass_t0'),
      ],
    },
    agentReport: {
      collectionErrors: [],
      outcomes: [
        mkNode('tests/t.py::test_setup_err'),
        mkNode('tests/t.py::test_skip', { setup: 'skipped', call: null }),
        mkNode('tests/t.py::test_xfail', { wasxfail: true }),
        mkNode('tests/t.py::test_import_err'),
        mkNode('tests/t.py::test_pass_t0'),
      ],
    },
  });
  assert.equal(invalidVerdict.valid, false);
  assert.equal(invalidVerdict.validNodeIds.length, 0);
  assert.equal(invalidVerdict.rejectedNodes.length, 5);

  // Mixed file with 1 invalid node + 1 authentic regression node (AttributeError as in M4 Starlette!) -> valid on that exact node only
  const mixedVerdict = evaluateValidRegressionTestNodes({
    candidateNodeIds: ['tests/t.py::test_setup_err', 'tests/t.py::test_real_bug'],
    t0Report: {
      collectionErrors: [],
      outcomes: [
        mkNode('tests/t.py::test_setup_err', { setup: 'failed', call: null }),
        mkNode('tests/t.py::test_real_bug', { call: 'failed', callErrorType: 'AttributeError' }),
      ],
    },
    t1Report: {
      collectionErrors: [],
      outcomes: [mkNode('tests/t.py::test_setup_err'), mkNode('tests/t.py::test_real_bug')],
    },
    agentReport: {
      collectionErrors: [],
      outcomes: [mkNode('tests/t.py::test_setup_err'), mkNode('tests/t.py::test_real_bug')],
    },
  });
  assert.equal(mixedVerdict.valid, true);
  assert.deepEqual(mixedVerdict.validNodeIds, ['tests/t.py::test_real_bug']);
  assert.equal(mixedVerdict.rejectedNodes[0].reason, 'setup_error');
});

test('7. Decision gate: explicit S<=G check in PROCEDURAL_ONLY_SIGNAL, COMPLETED_RESOURCE_LIMIT vs ABORTED_GLOBAL_BUDGET, triggerable M1 gate', () => {
  const mk = (slotId, opts = {}) => ({
    slotId,
    status: 'COMPLETED',
    infraError: null,
    taskPassed: true,
    validRegressionTest: false,
    verifiedRedGreen: false,
    midRunSelfRepair: false,
    existingRegressionCount: 0,
    costUsd: 0.1,
    turnsUsed: 5,
    testRunsUsed: 2,
    changedLines: 10,
    latencyMs: 1000,
    ...opts,
  });

  // Counterexample (Codex P1 #3b): A=1(M4), G=2(M2,M4), S=3(M1,M3,M4) -> S BEAT G (3 > 2), failed sNoRegVsG -> MUST NOT be PROCEDURAL_ONLY_SIGNAL!
  const sBeatsGDisjoint = evaluateMultiturnPocGate({
    primaryRunsByArm: {
      A: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: false }), mk('M3', { taskPassed: false }), mk('M4')],
      G: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: true }), mk('M3', { taskPassed: false }), mk('M4')],
      S: [mk('M1', { taskPassed: true }), mk('M2', { taskPassed: false }), mk('M3', { taskPassed: true }), mk('M4')],
    },
  });
  assert.equal(sBeatsGDisjoint.checks.sBeatsGOnImpl, true);
  assert.equal(sBeatsGDisjoint.checks.proceduralOnlySignal, false);
  assert.equal(sBeatsGDisjoint.decision, 'NULL_OR_NO_VALUE');

  // True PROCEDURAL_ONLY_SIGNAL: G=2, S=2 > A=1 (S <= G)
  const trueProcedural = evaluateMultiturnPocGate({
    primaryRunsByArm: {
      A: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: false }), mk('M3', { taskPassed: false }), mk('M4')],
      G: [mk('M1', { taskPassed: true }), mk('M2', { taskPassed: false }), mk('M3', { taskPassed: false }), mk('M4')],
      S: [mk('M1', { taskPassed: true }), mk('M2', { taskPassed: false }), mk('M3', { taskPassed: false }), mk('M4')],
    },
  });
  assert.equal(trueProcedural.decision, 'PROCEDURAL_ONLY_SIGNAL');

  // COMPLETED_RESOURCE_LIMIT (per-run cap) still scores cleanly (NOT INCONCLUSIVE) and counts resourceLimitReachedCount
  const perRunLimitGate = evaluateMultiturnPocGate({
    primaryRunsByArm: {
      A: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: false }), mk('M3'), mk('M4')],
      G: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: false }), mk('M3'), mk('M4')],
      S: [
        mk('M1', { status: 'COMPLETED_RESOURCE_LIMIT', taskPassed: true, costUsd: 0.2 }),
        mk('M2', { taskPassed: false, costUsd: 0.2 }),
        mk('M3', { costUsd: 0.2 }),
        mk('M4', { costUsd: 0.2 }),
      ],
    },
  });
  assert.equal(perRunLimitGate.decision, 'IMPLEMENTATION_SIGNAL');
  assert.equal(perRunLimitGate.summary.S.resourceLimitReachedCount, 1);

  // ABORTED_GLOBAL_BUDGET yields INCONCLUSIVE
  const globalAbortGate = evaluateMultiturnPocGate({
    primaryRunsByArm: {
      A: [mk('M1'), mk('M2'), mk('M3'), mk('M4')],
      G: [mk('M1'), mk('M2'), mk('M3'), mk('M4')],
      S: [mk('M1'), mk('M2'), mk('M3'), mk('M4', { status: 'ABORTED_GLOBAL_BUDGET', infraError: 'global cap' })],
    },
  });
  assert.equal(globalAbortGate.decision, 'INCONCLUSIVE');

  // Triggerable M1 cost projection gate (Codex P1 #3c):
  // (1) Within buffer ($0.25 x 3 = $0.75 -> 1.25x*5 = $4.6875 <= $6.00, 0 cap hits) -> PASS
  assert.equal(checkM1CostProjection({ A: { costUsd: 0.25 }, G: { costUsd: 0.25 }, S: { costUsd: 0.25 } }, 6.0).withinCap, true);
  // (2) Under $0.40/run each ($0.33 x 3 = $0.99 -> 1.25x*5 = $6.1875 > $6.00) -> TRIGGERS ABORT!
  const bufAbort = checkM1CostProjection({ A: { costUsd: 0.33 }, G: { costUsd: 0.33 }, S: { costUsd: 0.33 } }, 6.0);
  assert.equal(bufAbort.bufferWithinCap, false);
  assert.equal(bufAbort.withinCap, false);
  // (3) Low dollar cost but >=2 arms hit per-run cap -> TRIGGERS ABORT!
  const satAbort = checkM1CostProjection(
    {
      A: { costUsd: 0.25, perRunBudgetExhausted: true },
      G: { costUsd: 0.25, perRunBudgetExhausted: true },
      S: { costUsd: 0.25, perRunBudgetExhausted: false },
    },
    6.0
  );
  assert.equal(satAbort.capSaturationOk, false);
  assert.equal(satAbort.withinCap, false);
});

test('8. Exclusion checker blocks 34 analyzed repos and prior review PRs, and live manifest passes with regression scopes', () => {
  assert.equal(verifyManifestExclusions({ tasks: [{ slotId: 'M1', repo: 'langchain-ai/langgraph', prNumber: 99999 }] }).ok, false);
  assert.equal(verifyManifestExclusions({ tasks: [{ slotId: 'M1', repo: 'celery/celery', prNumber: 10461 }] }).ok, false);

  const manifest = JSON.parse(fs.readFileSync(path.resolve('evals/multiturn_poc/manifest.json'), 'utf8'));
  assert.equal(manifest.tasks.length, 4);
  assert.equal(verifyManifestExclusions(manifest).ok, true);
  assert.equal(new Set(manifest.tasks.map((t) => t.repo)).size, 4);
  for (const t of manifest.tasks) {
    assert.equal(t.regressionTestTarget, 'tests');
    assert.ok(Array.isArray(t.regressionExtraPytestArgs));
    assert.ok(typeof t.regressionScopeNote === 'string' && t.regressionScopeNote.length > 20);
    assert.ok(Array.isArray(t.expectedHiddenNodeIds) && t.expectedHiddenNodeIds.length > 0);
    assert.ok(t.existingRegressionBaseline && t.existingRegressionBaseline.passedCount > 0);
  }
});

test('9. End-to-end mock multi-turn run: full regression scoring, exact nodeid+hash Red->Green, duplicate-run prevention', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-e2e-'));
  try {
    const t0Dir = path.join(tmpRoot, 't0');
    const t1Dir = path.join(tmpRoot, 't1');
    const hiddenDir = path.join(tmpRoot, 'hidden');
    fs.mkdirSync(path.join(t0Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(t1Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(hiddenDir, 'tests'), { recursive: true });

    fs.writeFileSync(path.join(t0Dir, 'app.py'), 'def add(a, b):\n    return a - b\n', 'utf8');
    fs.writeFileSync(path.join(t0Dir, 'tests', 'test_existing.py'), 'from app import add\ndef test_zero():\n    assert add(0, 0) == 0\n', 'utf8');
    fs.writeFileSync(path.join(t1Dir, 'app.py'), 'def add(a, b):\n    return a + b\n', 'utf8');
    fs.writeFileSync(path.join(t1Dir, 'tests', 'test_existing.py'), 'from app import add\ndef test_zero():\n    assert add(0, 0) == 0\n', 'utf8');
    fs.writeFileSync(path.join(hiddenDir, 'tests', 'test_hidden.py'), 'from app import add\ndef test_hidden_add():\n    assert add(2, 3) == 5\n', 'utf8');

    const task = {
      slotId: 'M1',
      repo: 'mock/repo',
      prNumber: 1,
      dockerImage: 'mock:latest',
      t0Dir,
      t1Dir,
      hiddenTestsDir: hiddenDir,
      defaultTestTarget: 'tests/test_existing.py',
      regressionTestTarget: 'tests',
      regressionExtraPytestArgs: ['--ignore=tests/test_lint.py'],
      existingRegressionBaseline: { totalNodes: 1, passedCount: 1, skippedCount: 0 },
      expectedHiddenNodeIds: ['tests/test_hidden.py::test_hidden_add'],
      hiddenTestTarget: 'tests/test_hidden.py',
      issuePrompt: 'add(2, 3) returns -1 instead of 5.',
    };

    const recordedScoringTargets = [];
    const mockRunTests = ({ workspaceDir, target, extraPytestArgs = [] }) => {
      recordedScoringTargets.push({ target, extraPytestArgs });
      const appSrc = fs.readFileSync(path.join(workspaceDir, 'app.py'), 'utf8');
      const isFixed = appSrc.includes('return a + b');
      if (target === 'tests' || target === 'tests/test_existing.py') {
        return {
          exitCode: 0,
          output: '1 passed',
          durationMs: 5,
          collectedNodeIds: ['tests/test_existing.py::test_zero'],
          collectionErrors: [],
          outcomes: [{ nodeid: 'tests/test_existing.py::test_zero', filePath: 'tests/test_existing.py', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
        };
      }
      const nodeid = target === 'tests/test_hidden.py' ? 'tests/test_hidden.py::test_hidden_add' : 'tests/test_reg.py::test_reg';
      return {
        exitCode: isFixed ? 0 : 1,
        output: isFixed ? '1 passed' : '1 failed: AssertionError',
        durationMs: 5,
        collectedNodeIds: [nodeid],
        collectionErrors: [],
        outcomes: [
          {
            nodeid,
            filePath: nodeid.split('::')[0],
            setup: 'passed',
            call: isFixed ? 'passed' : 'failed',
            teardown: 'passed',
            wasxfail: false,
            callErrorType: isFixed ? null : 'AssertionError',
          },
        ],
      };
    };

    const script = [
      {
        stopReason: 'tool_use',
        costUsd: 0.02,
        usage: { input_tokens: 100, output_tokens: 50 },
        latencyMs: 10,
        text: 'Writing regression test first.',
        contentBlocks: [{ type: 'tool_use', id: 'c1', name: 'write_file', input: { path: 'tests/test_reg.py', content: 'from app import add\ndef test_reg():\n    assert add(2, 3) == 5\n' } }],
        toolUses: [{ type: 'tool_use', id: 'c1', name: 'write_file', input: { path: 'tests/test_reg.py', content: 'from app import add\ndef test_reg():\n    assert add(2, 3) == 5\n' } }],
      },
      {
        stopReason: 'tool_use',
        costUsd: 0.02,
        usage: { input_tokens: 150, output_tokens: 30 },
        latencyMs: 10,
        text: 'Running Red test.',
        contentBlocks: [{ type: 'tool_use', id: 'c2', name: 'run_tests', input: { target: 'tests/test_reg.py' } }],
        toolUses: [{ type: 'tool_use', id: 'c2', name: 'run_tests', input: { target: 'tests/test_reg.py' } }],
      },
      {
        stopReason: 'tool_use',
        costUsd: 0.02,
        usage: { input_tokens: 200, output_tokens: 40 },
        latencyMs: 10,
        text: 'Fixing app.py.',
        contentBlocks: [
          { type: 'tool_use', id: 'c3', name: 'edit_file', input: { path: 'app.py', old_str: 'return a - b', new_str: 'return a + b' } },
          { type: 'tool_use', id: 'c4', name: 'run_tests', input: { target: 'tests/test_reg.py' } },
        ],
        toolUses: [
          { type: 'tool_use', id: 'c3', name: 'edit_file', input: { path: 'app.py', old_str: 'return a - b', new_str: 'return a + b' } },
          { type: 'tool_use', id: 'c4', name: 'run_tests', input: { target: 'tests/test_reg.py' } },
        ],
      },
      {
        stopReason: 'end_turn',
        costUsd: 0.01,
        usage: { input_tokens: 220, output_tokens: 20 },
        latencyMs: 10,
        text: 'Fixed add() and verified regression test passed.',
        contentBlocks: [{ type: 'text', text: 'Fixed add() and verified regression test passed.' }],
        toolUses: [],
      },
    ];

    let turnIdx = 0;
    const dbPath = path.join(tmpRoot, 'poc.sqlite');
    const guard = new SqliteBudgetGuard(dbPath);
    const ledger = new MultiturnRunLedger(dbPath);
    const outDir = path.join(tmpRoot, 'out');
    try {
      const run1 = await executeSingleAgentRun({
        experimentId: 'exp_mock',
        phase: 'primary',
        task,
        arm: 'S',
        budgetGuard: guard,
        runLedger: ledger,
        callTurnImpl: async () => script[turnIdx++],
        runTestsFn: mockRunTests,
        outputDir: outDir,
      });
      assert.equal(run1.skipped, false);
      assert.equal(run1.result.taskPassed, true);
      assert.equal(run1.result.validRegressionTest, true);
      assert.deepEqual(run1.result.validRegressionNodeIds, ['tests/test_reg.py::test_reg']);
      assert.equal(run1.result.verifiedRedGreen, true);
      assert.equal(run1.result.verifiedRedGreenNodes[0].nodeid, 'tests/test_reg.py::test_reg');
      // Verify post-run scoring invoked FULL regressionTestTarget ('tests') + regressionExtraPytestArgs
      assert.ok(
        recordedScoringTargets.some(
          (r) => r.target === 'tests' && JSON.stringify(r.extraPytestArgs) === JSON.stringify(['--ignore=tests/test_lint.py'])
        )
      );

      let calledAgain = false;
      const run2 = await executeSingleAgentRun({
        experimentId: 'exp_mock',
        phase: 'primary',
        task,
        arm: 'S',
        budgetGuard: guard,
        runLedger: ledger,
        callTurnImpl: async () => {
          calledAgain = true;
          throw new Error('duplicate call!');
        },
        runTestsFn: mockRunTests,
        outputDir: outDir,
      });
      assert.equal(run2.skipped, true);
      assert.equal(calledAgain, false);
    } finally {
      ledger.close();
      guard.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('10. Per-run cap yields COMPLETED_RESOURCE_LIMIT whereas global cap yields ABORTED_GLOBAL_BUDGET, and tool cap enforces max 6 runs', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-cap-dist-'));
  try {
    const t0Dir = path.join(tmpRoot, 't0');
    const t1Dir = path.join(tmpRoot, 't1');
    const hiddenDir = path.join(tmpRoot, 'hidden');
    fs.mkdirSync(path.join(t0Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(t1Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(hiddenDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(t0Dir, 'app.py'), 'x = 1\n', 'utf8');
    fs.writeFileSync(path.join(t0Dir, 'tests', 'test_a.py'), 'def test_a(): pass\n', 'utf8');
    fs.writeFileSync(path.join(t1Dir, 'app.py'), 'x = 2\n', 'utf8');
    fs.writeFileSync(path.join(hiddenDir, 'tests', 'test_h.py'), 'def test_h(): pass\n', 'utf8');

    const task = {
      slotId: 'M1',
      repo: 'mock/repo',
      prNumber: 1,
      dockerImage: 'mock:latest',
      t0Dir,
      t1Dir,
      hiddenTestsDir: hiddenDir,
      defaultTestTarget: 'tests/test_a.py',
      regressionTestTarget: 'tests',
      regressionExtraPytestArgs: [],
      existingRegressionBaseline: { totalNodes: 1, passedCount: 1, skippedCount: 0 },
      expectedHiddenNodeIds: ['tests/test_h.py::test_h'],
      hiddenTestTarget: 'tests/test_h.py',
      issuePrompt: 'Fix x.',
    };
    const mockTests = () => ({
      exitCode: 0,
      output: '1 passed',
      durationMs: 1,
      collectedNodeIds: ['tests/test_a.py::test_a'],
      collectionErrors: [],
      outcomes: [{ nodeid: 'tests/test_a.py::test_a', filePath: 'tests/test_a.py', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
    });
    const guard = new SqliteBudgetGuard(path.join(tmpRoot, 'b.sqlite'));
    try {
      const perRunRes = await executeSingleAgentRun({
        experimentId: 'exp_cap',
        phase: 'primary',
        task,
        arm: 'A',
        budgetGuard: guard,
        callTurnImpl: async () => {
          throw new BudgetError('per-run exceeded', { code: 'BUDGET_EXCEEDED' });
        },
        runTestsFn: mockTests,
      });
      assert.equal(perRunRes.result.status, 'COMPLETED_RESOURCE_LIMIT');
      assert.equal(perRunRes.result.stopReason, 'per_run_budget_cap_reached');
      assert.equal(perRunRes.result.perRunBudgetExhausted, true);

      const globalRes = await executeSingleAgentRun({
        experimentId: 'exp_cap',
        phase: 'primary',
        task,
        arm: 'G',
        budgetGuard: guard,
        callTurnImpl: async () => {
          throw new BudgetError('global exceeded', { code: 'GLOBAL_BUDGET_EXCEEDED' });
        },
        runTestsFn: mockTests,
      });
      assert.equal(globalRes.result.status, 'ABORTED_GLOBAL_BUDGET');
      assert.equal(globalRes.result.stopReason, 'global_budget_cap_reached');
      assert.equal(globalRes.result.globalBudgetExhausted, true);
    } finally {
      guard.close();
    }

    let calls = 0;
    const exec = createWorkspaceToolExecutor({
      workspaceDir: t0Dir,
      defaultTestTarget: 'tests',
      maxTestRuns: MULTITURN_POC_CONSTANTS.MAX_TEST_RUNS,
      runTestsFn: () => {
        calls += 1;
        return mockTests();
      },
    });
    for (let i = 0; i < 6; i++) assert.equal(exec.execute('run_tests', {}).ok, true);
    assert.equal(exec.execute('run_tests', {}).ok, false);
    assert.equal(calls, 6);
    assert.deepEqual(extractNewPytestFunctionNames('def test_a(): pass\n', 'def test_a(): pass\ndef test_b(): pass\n'), ['test_b']);
    const diff = partitionWorkspaceDiff(
      { 'src/m.py': 'x=1\n', 'tests/test_m.py': 'def test_a(): pass\n' },
      { 'src/m.py': 'x=2\n', 'tests/test_m.py': 'def test_a(): pass\ndef test_b(): pass\n' }
    );
    assert.deepEqual(Object.keys(diff.srcChanges), ['src/m.py']);
    assert.deepEqual(diff.modifiedExistingTestFiles, ['tests/test_m.py']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('11. Counterexamples (P0 #1): empty/all-skipped outcomes, missing baseline tests, extra skips, and missing/corrupt JSON report', async () => {
  const baseline = { totalNodes: 3, passedCount: 2, skippedCount: 1 };
  const expectedHidden = ['tests/test_hidden.py::test_bug_fix'];

  // (a) Empty outcomes with exitCode=0 MUST NOT pass
  const emptyExisting = evaluateExistingRegressionOutcome(
    { exitCode: 0, collectionErrors: [], outcomes: [] },
    baseline
  );
  assert.equal(emptyExisting.passed, false);
  assert.ok(emptyExisting.issues.includes('empty_outcomes_zero_tests_executed'));

  const emptyHidden = evaluateHiddenTestOutcome(
    { exitCode: 0, collectionErrors: [], outcomes: [] },
    expectedHidden
  );
  assert.equal(emptyHidden.passed, false);

  // (b) All tests skipped with exitCode=0 MUST NOT pass
  const allSkippedExisting = evaluateExistingRegressionOutcome(
    {
      exitCode: 0,
      collectionErrors: [],
      outcomes: [
        { nodeid: 'tests/t.py::t1', setup: 'skipped', call: null, teardown: 'passed', wasxfail: false },
        { nodeid: 'tests/t.py::t2', setup: 'skipped', call: null, teardown: 'passed', wasxfail: false },
        { nodeid: 'tests/t.py::t3', setup: 'skipped', call: null, teardown: 'passed', wasxfail: false },
      ],
    },
    baseline
  );
  assert.equal(allSkippedExisting.passed, false);
  assert.ok(allSkippedExisting.issues.includes('zero_passed_tests_all_skipped_or_empty'));

  const skippedHidden = evaluateHiddenTestOutcome(
    {
      exitCode: 0,
      collectionErrors: [],
      outcomes: [{ nodeid: 'tests/test_hidden.py::test_bug_fix', setup: 'skipped', call: null, teardown: 'passed', wasxfail: false }],
    },
    expectedHidden
  );
  assert.equal(skippedHidden.passed, false);

  // (c) Hidden test passes WRONG nodeid while expected nodeid is missing -> MUST fail
  const wrongHiddenNode = evaluateHiddenTestOutcome(
    {
      exitCode: 0,
      collectionErrors: [],
      outcomes: [{ nodeid: 'tests/test_hidden.py::test_something_else', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
    },
    expectedHidden
  );
  assert.equal(wrongHiddenNode.passed, false);
  assert.ok(wrongHiddenNode.issues.some((i) => i.includes('missing_expected_hidden_node')));

  // (d) Baseline detects missing node or extra skip even when exitCode=0
  const extraSkipExisting = evaluateExistingRegressionOutcome(
    {
      exitCode: 0,
      collectionErrors: [],
      outcomes: [
        { nodeid: 'tests/t.py::t1', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
        { nodeid: 'tests/t.py::t2', setup: 'skipped', call: null, teardown: 'passed', wasxfail: false },
        { nodeid: 'tests/t.py::t3', setup: 'skipped', call: null, teardown: 'passed', wasxfail: false },
      ],
    },
    baseline
  );
  assert.equal(extraSkipExisting.passed, false);
  assert.equal(extraSkipExisting.baselineDelta.extraSkipped, 1);
  assert.equal(extraSkipExisting.baselineDelta.missingPasses, 1);

  const missingNodeExisting = evaluateExistingRegressionOutcome(
    {
      exitCode: 0,
      collectionErrors: [],
      outcomes: [
        { nodeid: 'tests/t.py::t1', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
        { nodeid: 'tests/t.py::t2', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false },
      ],
    },
    baseline
  );
  assert.equal(missingNodeExisting.passed, false);
  assert.equal(missingNodeExisting.baselineDelta.missingNodes, 1);

  // (e) Missing / unparseable outcomes report JSON during scoring marks run FAILED_INFRA (INCONCLUSIVE)
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-jsonerr-'));
  try {
    const t0Dir = path.join(tmpRoot, 't0');
    const t1Dir = path.join(tmpRoot, 't1');
    const hiddenDir = path.join(tmpRoot, 'hidden');
    fs.mkdirSync(path.join(t0Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(t1Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(hiddenDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(t0Dir, 'app.py'), 'x = 1\n', 'utf8');
    fs.writeFileSync(path.join(t1Dir, 'app.py'), 'x = 2\n', 'utf8');
    fs.writeFileSync(path.join(hiddenDir, 'tests', 'test_h.py'), 'def test_h(): pass\n', 'utf8');

    const guard = new SqliteBudgetGuard(path.join(tmpRoot, 'b.sqlite'));
    try {
      const res = await executeSingleAgentRun({
        experimentId: 'exp_parse_err',
        phase: 'primary',
        task: {
          slotId: 'M1',
          repo: 'mock/repo',
          prNumber: 1,
          dockerImage: 'mock:latest',
          t0Dir,
          t1Dir,
          hiddenTestsDir: hiddenDir,
          defaultTestTarget: 'tests',
          regressionTestTarget: 'tests',
          regressionExtraPytestArgs: [],
          existingRegressionBaseline: { totalNodes: 1, passedCount: 1, skippedCount: 0 },
          expectedHiddenNodeIds: ['tests/test_h.py::test_h'],
          hiddenTestTarget: 'tests/test_h.py',
          issuePrompt: 'Fix x.',
        },
        arm: 'A',
        budgetGuard: guard,
        callTurnImpl: async () => ({
          stopReason: 'end_turn',
          costUsd: 0.01,
          usage: { input_tokens: 10, output_tokens: 10 },
          latencyMs: 5,
          text: 'Done.',
          contentBlocks: [{ type: 'text', text: 'Done.' }],
          toolUses: [],
        }),
        runTestsFn: () => ({
          exitCode: 0,
          infraError: 'PYTEST_OUTCOMES_REPORT_PARSE_FAILED: Unexpected token',
          output: '',
          durationMs: 1,
          collectedNodeIds: [],
          collectionErrors: [],
          outcomes: [],
        }),
      });
      assert.equal(res.result.status, 'FAILED_INFRA');
      assert.equal(res.result.taskPassed, false);
      assert.ok(String(res.result.infraError).includes('PYTEST_OUTCOMES_REPORT_PARSE_FAILED'));
    } finally {
      guard.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('12. Counterexamples (P1 #2): M1 or primary FAILED_INFRA / ABORTED_GLOBAL_BUDGET halts follow-up calls immediately as INCONCLUSIVE', async () => {
  // (a) checkM1CostProjection rejects low-cost M1 when any arm is FAILED_INFRA or ABORTED_GLOBAL_BUDGET
  const m1InfraProj = checkM1CostProjection(
    {
      A: { status: 'COMPLETED', costUsd: 0.1 },
      G: { status: 'FAILED_INFRA', costUsd: 0.0, infraError: 'docker crash' },
      S: { status: 'COMPLETED', costUsd: 0.1 },
    },
    6.0
  );
  assert.equal(m1InfraProj.infraHealthy, false);
  assert.deepEqual(m1InfraProj.m1FailedInfraArms, ['G']);
  assert.equal(m1InfraProj.withinCap, false);

  const tasks = [
    { slotId: 'M1' },
    { slotId: 'M2' },
    { slotId: 'M3' },
    { slotId: 'M4' },
  ];

  // (b) Orchestrator halts IMMEDIATELY when M1/A hits FAILED_INFRA (zero follow-up calls!)
  const called1 = [];
  const summary1 = await runPocOrchestration({
    experimentId: 'exp_halt_m1',
    tasks,
    executeRunFn: async ({ phase, task, arm }) => {
      called1.push(`${phase}:${task.slotId}:${arm}`);
      return {
        result: {
          slotId: task.slotId,
          arm,
          status: 'FAILED_INFRA',
          infraError: 'container daemon unavailable',
          costUsd: 0.0,
          taskPassed: false,
        },
      };
    },
  });
  assert.equal(summary1.decision, 'INCONCLUSIVE');
  assert.equal(summary1.abortedEarly, true);
  assert.deepEqual(called1, ['primary:M1:A']);

  // (c) Orchestrator halts IMMEDIATELY when M2/G hits ABORTED_GLOBAL_BUDGET (never runs M2/S, M3, M4, or repeatability!)
  const called2 = [];
  const summary2 = await runPocOrchestration({
    experimentId: 'exp_halt_m2',
    tasks,
    executeRunFn: async ({ phase, task, arm }) => {
      called2.push(`${phase}:${task.slotId}:${arm}`);
      const isAbort = task.slotId === 'M2' && arm === 'G';
      return {
        result: {
          slotId: task.slotId,
          arm,
          status: isAbort ? 'ABORTED_GLOBAL_BUDGET' : 'COMPLETED',
          infraError: isAbort ? 'global cap reached' : null,
          costUsd: isAbort ? 0.0 : 0.1,
          taskPassed: !isAbort,
          existingRegressionCount: 0,
        },
      };
    },
  });
  assert.equal(summary2.decision, 'INCONCLUSIVE');
  assert.equal(summary2.abortedEarly, true);
  assert.deepEqual(called2, ['primary:M1:A', 'primary:M1:G', 'primary:M1:S', 'primary:M2:A', 'primary:M2:G']);
});

test('13. Counterexample: in-loop run_tests PYTEST_OUTCOMES_REPORT_MISSING propagates as FAILED_INFRA -> INCONCLUSIVE with 0 follow-up model calls', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-loop-infra-'));
  try {
    const t0Dir = path.join(tmpRoot, 't0');
    const t1Dir = path.join(tmpRoot, 't1');
    const hiddenDir = path.join(tmpRoot, 'hidden');
    fs.mkdirSync(path.join(t0Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(t1Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(hiddenDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(t0Dir, 'app.py'), 'x = 1\n', 'utf8');
    fs.writeFileSync(path.join(t0Dir, 'tests', 'test_a.py'), 'def test_a(): pass\n', 'utf8');
    fs.writeFileSync(path.join(t1Dir, 'app.py'), 'x = 2\n', 'utf8');
    fs.writeFileSync(path.join(hiddenDir, 'tests', 'test_h.py'), 'def test_h(): pass\n', 'utf8');

    const mkTask = (slotId) => ({
      slotId,
      repo: 'mock/repo',
      prNumber: 1,
      dockerImage: 'mock:latest',
      t0Dir,
      t1Dir,
      hiddenTestsDir: hiddenDir,
      defaultTestTarget: 'tests/test_a.py',
      regressionTestTarget: 'tests',
      regressionExtraPytestArgs: [],
      existingRegressionBaseline: { totalNodes: 1, passedCount: 1, skippedCount: 0 },
      expectedHiddenNodeIds: ['tests/test_h.py::test_h'],
      hiddenTestTarget: 'tests/test_h.py',
      issuePrompt: 'Fix x.',
    });

    const guard = new SqliteBudgetGuard(path.join(tmpRoot, 'b.sqlite'));
    const ledger = new MultiturnRunLedger(path.join(tmpRoot, 'b.sqlite'));
    let totalModelCalls = 0;
    try {
      const summary = await runPocOrchestration({
        experimentId: 'exp_loop_infra',
        tasks: [mkTask('M1'), mkTask('M2'), mkTask('M3'), mkTask('M4')],
        executeRunFn: ({ phase, task, arm }) =>
          executeSingleAgentRun({
            experimentId: 'exp_loop_infra',
            phase,
            task,
            arm,
            budgetGuard: guard,
            runLedger: ledger,
            callTurnImpl: async () => {
              totalModelCalls += 1;
              return {
                stopReason: 'tool_use',
                costUsd: 0.01,
                usage: { input_tokens: 50, output_tokens: 20 },
                latencyMs: 5,
                text: 'Running tests.',
                contentBlocks: [{ type: 'tool_use', id: 'tu_run_1', name: 'run_tests', input: {} }],
                toolUses: [{ type: 'tool_use', id: 'tu_run_1', name: 'run_tests', input: {} }],
              };
            },
            runTestsFn: () => ({
              exitCode: 0,
              infraError: 'PYTEST_OUTCOMES_REPORT_MISSING: expected /report/outcomes.json',
              output: '',
              durationMs: 1,
              collectedNodeIds: [],
              collectionErrors: [],
              outcomes: [],
            }),
          }),
      });

      // Exactly 1 model call across the ENTIRE PoC (0 follow-up turns inside M1/A, 0 follow-up arms/tasks!)
      assert.equal(totalModelCalls, 1);
      assert.equal(summary.decision, 'INCONCLUSIVE');
      assert.equal(summary.abortedEarly, true);
      assert.equal(summary.primaryRunsByArm.A.length, 1);
      assert.equal(summary.primaryRunsByArm.G.length, 0);
      assert.equal(summary.primaryRunsByArm.S.length, 0);
      assert.equal(summary.primaryRunsByArm.A[0].status, 'FAILED_INFRA');
      assert.equal(summary.primaryRunsByArm.A[0].stopReason, 'tool_infra_error');
      assert.equal(summary.primaryRunsByArm.A[0].taskPassed, false);
      assert.ok(String(summary.primaryRunsByArm.A[0].infraError).includes('PYTEST_OUTCOMES_REPORT_MISSING'));
    } finally {
      ledger.close();
      guard.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('14. Counterexample: run_tests internal ENOSPC exception propagates as InfraError (1 model call, 0 follow-ups -> INCONCLUSIVE) while invalid target stays normal tool error', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-enospc-'));
  try {
    const t0Dir = path.join(tmpRoot, 't0');
    const t1Dir = path.join(tmpRoot, 't1');
    const hiddenDir = path.join(tmpRoot, 'hidden');
    fs.mkdirSync(path.join(t0Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(t1Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(hiddenDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(t0Dir, 'app.py'), 'x = 1\n', 'utf8');
    fs.writeFileSync(path.join(t0Dir, 'tests', 'test_a.py'), 'def test_a(): pass\n', 'utf8');
    fs.writeFileSync(path.join(t1Dir, 'app.py'), 'x = 2\n', 'utf8');
    fs.writeFileSync(path.join(hiddenDir, 'tests', 'test_h.py'), 'def test_h(): pass\n', 'utf8');

    // (a) Input validation error (pytest flag injection) still returns normal tool error, does NOT throw InfraError
    const exec = createWorkspaceToolExecutor({
      workspaceDir: t0Dir,
      defaultTestTarget: 'tests/test_a.py',
      runTestsFn: () => {
        throw new Error('should not invoke runner on invalid target');
      },
    });
    const badInputRes = exec.execute('run_tests', { target: '-o addopts=--version' });
    assert.equal(badInputRes.ok, false);
    assert.ok(badInputRes.output.includes('Tool error (run_tests)'));
    assert.equal(exec.getTestRunsUsed(), 0);

    // (b) Internal ENOSPC exception inside runTestsFn propagates as InfraError -> FAILED_INFRA -> INCONCLUSIVE with 1 model call and 0 follow-ups
    const mkTask = (slotId) => ({
      slotId,
      repo: 'mock/repo',
      prNumber: 1,
      dockerImage: 'mock:latest',
      t0Dir,
      t1Dir,
      hiddenTestsDir: hiddenDir,
      defaultTestTarget: 'tests/test_a.py',
      regressionTestTarget: 'tests',
      regressionExtraPytestArgs: [],
      existingRegressionBaseline: { totalNodes: 1, passedCount: 1, skippedCount: 0 },
      expectedHiddenNodeIds: ['tests/test_h.py::test_h'],
      hiddenTestTarget: 'tests/test_h.py',
      issuePrompt: 'Fix x.',
    });

    const guard = new SqliteBudgetGuard(path.join(tmpRoot, 'b.sqlite'));
    const ledger = new MultiturnRunLedger(path.join(tmpRoot, 'b.sqlite'));
    let totalModelCalls = 0;
    try {
      const summary = await runPocOrchestration({
        experimentId: 'exp_enospc',
        tasks: [mkTask('M1'), mkTask('M2'), mkTask('M3'), mkTask('M4')],
        executeRunFn: ({ phase, task, arm }) =>
          executeSingleAgentRun({
            experimentId: 'exp_enospc',
            phase,
            task,
            arm,
            budgetGuard: guard,
            runLedger: ledger,
            callTurnImpl: async () => {
              totalModelCalls += 1;
              return {
                stopReason: 'tool_use',
                costUsd: 0.01,
                usage: { input_tokens: 50, output_tokens: 20 },
                latencyMs: 5,
                text: 'Running tests.',
                contentBlocks: [{ type: 'tool_use', id: 'tu_enospc', name: 'run_tests', input: {} }],
                toolUses: [{ type: 'tool_use', id: 'tu_enospc', name: 'run_tests', input: {} }],
              };
            },
            runTestsFn: () => {
              const err = new Error('ENOSPC: no space left on device, mkdtemp');
              err.code = 'ENOSPC';
              throw err;
            },
          }),
      });

      assert.equal(totalModelCalls, 1);
      assert.equal(summary.decision, 'INCONCLUSIVE');
      assert.equal(summary.abortedEarly, true);
      assert.equal(summary.primaryRunsByArm.A.length, 1);
      assert.equal(summary.primaryRunsByArm.G.length, 0);
      assert.equal(summary.primaryRunsByArm.S.length, 0);
      assert.equal(summary.primaryRunsByArm.A[0].status, 'FAILED_INFRA');
      assert.equal(summary.primaryRunsByArm.A[0].stopReason, 'tool_infra_error');
      assert.equal(summary.primaryRunsByArm.A[0].taskPassed, false);
      assert.ok(String(summary.primaryRunsByArm.A[0].infraError).includes('ENOSPC'));
    } finally {
      ledger.close();
      guard.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('15. PoC v2 tool output caps: read_file defaults 100L (max 150L), search_code caps 25 hits/160ch/4KB, list_files caps 120 entries/4KB, maxTurns=16', () => {
  assert.equal(MULTITURN_POC_CONSTANTS.PER_RUN_CAP_USD, 0.7);
  assert.equal(MULTITURN_POC_CONSTANTS.GLOBAL_CAP_USD, 6.0);
  assert.equal(MULTITURN_POC_CONSTANTS.MAX_TURNS, 16);
  assert.equal(MULTITURN_POC_CONSTANTS.MAX_TEST_RUNS, 6);
  assert.equal(MULTITURN_POC_CONSTANTS.DEFAULT_READ_LINES, 100);
  assert.equal(MULTITURN_POC_CONSTANTS.MAX_READ_LINES, 150);
  assert.equal(MULTITURN_POC_CONSTANTS.MAX_SEARCH_MATCHES, 25);
  assert.equal(MULTITURN_POC_CONSTANTS.MAX_LIST_ENTRIES, 120);
  assert.equal(MULTITURN_POC_CONSTANTS.MAX_TEST_OUTPUT_BYTES, 4096);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-tools-v2-'));
  try {
    const bigLines = Array.from({ length: 260 }, (_, i) => `line_${i + 1} = 'match_${'x'.repeat(200)}'`);
    fs.writeFileSync(path.join(workDir, 'big.py'), bigLines.join('\n'), 'utf8');
    for (let i = 0; i < 140; i++) {
      fs.writeFileSync(path.join(workDir, `f_${String(i).padStart(3, '0')}.txt`), 'ok\n', 'utf8');
    }

    const exec = createWorkspaceToolExecutor({
      workspaceDir: workDir,
      defaultTestTarget: 'tests',
      runTestsFn: () => ({
        exitCode: 0,
        output: 'y'.repeat(10000),
        durationMs: 1,
        collectedNodeIds: ['tests/t.py::t1'],
        collectionErrors: [],
        outcomes: [{ nodeid: 'tests/t.py::t1', filePath: 'tests/t.py', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
      }),
    });

    // read_file default 100 lines when end_line omitted
    const rDefault = exec.execute('read_file', { path: 'big.py' });
    assert.equal(rDefault.ok, true);
    assert.ok(rDefault.output.startsWith('File: big.py (lines 1-100 of 260)'));
    assert.ok(Buffer.byteLength(rDefault.output, 'utf8') <= MULTITURN_POC_CONSTANTS.MAX_READ_OUTPUT_BYTES + 128);

    // read_file explicit end_line > 150 capped at 150 lines
    const rMax = exec.execute('read_file', { path: 'big.py', start_line: 10, end_line: 250 });
    assert.equal(rMax.ok, true);
    assert.ok(rMax.output.startsWith('File: big.py (lines 10-159 of 260)'));

    // search_code caps at 25 hits, truncates line length, reports total matches, and clamps <= 4KB
    const sRes = exec.execute('search_code', { pattern: 'match_' });
    assert.equal(sRes.ok, true);
    assert.ok(sRes.output.includes('showing 25 of 260 matches'));
    assert.ok(Buffer.byteLength(sRes.output, 'utf8') <= MULTITURN_POC_CONSTANTS.MAX_SEARCH_OUTPUT_BYTES + 128);

    // list_files caps at 120 entries and reports total count
    const lRes = exec.execute('list_files', { dir: '.', max_depth: 1 });
    assert.equal(lRes.ok, true);
    assert.ok(lRes.output.includes('showing 120 of 141 entries'));
    assert.ok(Buffer.byteLength(lRes.output, 'utf8') <= MULTITURN_POC_CONSTANTS.MAX_LIST_OUTPUT_BYTES + 128);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('16. Per-turn telemetry logs reservedUsd, costUsd, remaining run/global budget, contextPayloadBytes, and stopReason for completed & blocked turns', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-telemetry-'));
  try {
    const t0Dir = path.join(tmpRoot, 't0');
    const t1Dir = path.join(tmpRoot, 't1');
    const hiddenDir = path.join(tmpRoot, 'hidden');
    fs.mkdirSync(path.join(t0Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(t1Dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(hiddenDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(t0Dir, 'app.py'), `${'x = 1  # padding line\n'.repeat(200)}`, 'utf8');
    fs.writeFileSync(path.join(t0Dir, 'tests', 'test_a.py'), 'def test_a(): pass\n', 'utf8');
    fs.writeFileSync(path.join(t1Dir, 'app.py'), 'x = 2\n', 'utf8');
    fs.writeFileSync(path.join(hiddenDir, 'tests', 'test_h.py'), 'def test_h(): pass\n', 'utf8');

    const task = {
      slotId: 'M1',
      repo: 'mock/repo',
      prNumber: 1,
      dockerImage: 'mock:latest',
      t0Dir,
      t1Dir,
      hiddenTestsDir: hiddenDir,
      defaultTestTarget: 'tests/test_a.py',
      regressionTestTarget: 'tests',
      regressionExtraPytestArgs: [],
      existingRegressionBaseline: { totalNodes: 1, passedCount: 1, skippedCount: 0 },
      expectedHiddenNodeIds: ['tests/test_h.py::test_h'],
      hiddenTestTarget: 'tests/test_h.py',
      issuePrompt: 'Fix x.',
    };

    const mockTests = () => ({
      exitCode: 0,
      output: '1 passed',
      durationMs: 1,
      collectedNodeIds: ['tests/test_a.py::test_a'],
      collectionErrors: [],
      outcomes: [{ nodeid: 'tests/test_a.py::test_a', filePath: 'tests/test_a.py', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
    });

    const guard = new SqliteBudgetGuard(path.join(tmpRoot, 'b.sqlite'));
    try {
      // Turn 1 succeeds (~$0.052 reserve <= $0.06, settles ~$0.0081) and reads 100 lines (~2.5KB);
      // Turn 2 reserve (~$0.059) + $0.0081 > $0.06 blocks cleanly before any 2nd fetch!
      let fetchCalls = 0;
      const runRes = await executeSingleAgentRun({
        experimentId: 'exp_tel',
        phase: 'primary',
        task,
        arm: 'A',
        budgetGuard: guard,
        perRunCapUsd: 0.06,
        globalCapUsd: 6.0,
        callTurnImpl: (opts) =>
          callAnthropicAgentTurn({
            ...opts,
            apiKey: 'test-key',
            fetchImpl: async () => {
              fetchCalls += 1;
              return makeSseResponse([
                {
                  type: 'message_start',
                  message: {
                    model: 'claude-sonnet-4-6',
                    usage: { input_tokens: 5, cache_creation_input_tokens: 2000, cache_read_input_tokens: 0, output_tokens: 1 },
                  },
                },
                { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_read', name: 'read_file' } },
                { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"app.py"}' } },
                { type: 'content_block_stop', index: 0 },
                { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 40 } },
                { type: 'message_stop' },
              ]);
            },
          }),
        runTestsFn: mockTests,
      });

      assert.equal(fetchCalls, 1);
      assert.equal(runRes.result.status, 'COMPLETED_RESOURCE_LIMIT');
      assert.equal(runRes.result.stopReason, 'per_run_budget_cap_reached');
      assert.equal(runRes.result.turnsUsed, 1);
      assert.equal(runRes.result.turnStats.length, 2);

      const t1 = runRes.result.turnStats[0];
      assert.equal(t1.completed, true);
      assert.ok(t1.reservedUsd > 0.04);
      assert.ok(t1.costUsd > 0 && t1.costUsd < 0.02);
      assert.equal(t1.cumulativeRunCostUsd, t1.costUsd);
      assert.ok(t1.remainingRunBudgetUsd > 0 && t1.remainingRunBudgetUsd < 0.06);
      assert.ok(t1.remainingGlobalBudgetUsd > 5.9 && t1.remainingGlobalBudgetUsd < 6.0);
      assert.ok(t1.contextPayloadBytes > 1000);
      assert.equal(t1.actualTotalInputTokens, 2005);
      assert.equal(t1.stopReason, 'tool_use');

      const t2 = runRes.result.turnStats[1];
      assert.equal(t2.completed, false);
      assert.equal(t2.stopReason, 'per_run_budget_cap_reached');
      assert.equal(t2.runStopReason, 'per_run_budget_cap_reached');
      assert.equal(t2.costUsd, 0);
      assert.ok(t2.reservedUsd > t1.remainingRunBudgetUsd);
      assert.equal(t2.cumulativeRunCostUsd, t1.costUsd);
      assert.equal(t2.remainingRunBudgetUsd, t1.remainingRunBudgetUsd);
      assert.ok(t2.contextPayloadBytes > t1.contextPayloadBytes);
      assert.ok(runRes.result.maxReservedUsd >= t2.reservedUsd);
      assert.ok(runRes.result.maxContextPayloadBytes >= t2.contextPayloadBytes);

      // Verify separate unseen M2-M4 aggregation excludes prior-exposed M1 cleanly
      const unseen = summarizeUnseenM2ToM4({
        A: [
          { slotId: 'M1', status: 'COMPLETED', taskPassed: true, validRegressionTest: true, costUsd: 0.2, turnsUsed: 10, testRunsUsed: 2 },
          { slotId: 'M2', status: 'COMPLETED', taskPassed: false, validRegressionTest: false, costUsd: 0.15, turnsUsed: 8, testRunsUsed: 1 },
          { slotId: 'M3', status: 'COMPLETED', taskPassed: true, validRegressionTest: false, costUsd: 0.25, turnsUsed: 11, testRunsUsed: 2 },
          { slotId: 'M4', status: 'COMPLETED', taskPassed: true, validRegressionTest: true, costUsd: 0.1, turnsUsed: 6, testRunsUsed: 1 },
        ],
        G: [
          { slotId: 'M1', status: 'COMPLETED', taskPassed: true, validRegressionTest: true, costUsd: 0.2, turnsUsed: 10, testRunsUsed: 2 },
          { slotId: 'M2', status: 'COMPLETED', taskPassed: true, validRegressionTest: true, costUsd: 0.18, turnsUsed: 9, testRunsUsed: 2 },
          { slotId: 'M3', status: 'COMPLETED', taskPassed: false, validRegressionTest: false, costUsd: 0.22, turnsUsed: 12, testRunsUsed: 2 },
          { slotId: 'M4', status: 'COMPLETED', taskPassed: true, validRegressionTest: true, costUsd: 0.12, turnsUsed: 7, testRunsUsed: 2 },
        ],
        S: [
          { slotId: 'M1', status: 'COMPLETED', taskPassed: true, validRegressionTest: true, costUsd: 0.2, turnsUsed: 10, testRunsUsed: 2 },
          { slotId: 'M2', status: 'COMPLETED', taskPassed: true, validRegressionTest: true, costUsd: 0.2, turnsUsed: 9, testRunsUsed: 2 },
          { slotId: 'M3', status: 'COMPLETED', taskPassed: true, validRegressionTest: true, costUsd: 0.24, turnsUsed: 11, testRunsUsed: 2 },
          { slotId: 'M4', status: 'COMPLETED', taskPassed: true, validRegressionTest: true, costUsd: 0.11, turnsUsed: 6, testRunsUsed: 2 },
        ],
      });
      assert.equal(unseen.priorExposedTaskExcluded, 'M1');
      assert.deepEqual(unseen.unseenTaskIds, ['M2', 'M3', 'M4']);
      assert.equal(unseen.summary.A.taskPassCount, 2);
      assert.equal(unseen.summary.G.taskPassCount, 2);
      assert.equal(unseen.summary.S.taskPassCount, 3);
      assert.deepEqual(unseen.summary.S.passedTaskIds, ['M2', 'M3', 'M4']);
      assert.equal(unseen.summary.A.rawCostUsd, 0.5);
      assert.equal(unseen.summary.S.rawCostUsd, 0.55);

      const simJson = JSON.parse(fs.readFileSync(path.resolve('evals/multiturn_poc/poc_v2_simulation.json'), 'utf8'));
      assert.equal(simJson.exactPocV1ToolReplays.S.origBytes, 71048);
      assert.equal(simJson.exactPocV1ToolReplays.S.replayedBytes, 39887);
      assert.equal(simJson.exactPocV1ToolReplays.S.reductionPct, 43.86);
    } finally {
      guard.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
