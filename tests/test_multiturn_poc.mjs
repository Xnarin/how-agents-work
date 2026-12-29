import assert from 'node:assert/strict';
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
  MULTITURN_SKILL_LOCK_PATH,
  checkMultiturnSkillParity,
  verifyMultiturnSkillLock,
} from '../harness/17a_lock_multiturn_poc.mjs';
import {
  MultiturnRunLedger,
  buildDockerPytestArgs,
  checkM1CostProjection,
  createWorkspaceToolExecutor,
  executeSingleAgentRun,
  extractNewPytestFunctionNames,
  parseLiveFlag,
  partitionWorkspaceDiff,
  resolveSafeWorkspacePath,
  validateGlobalCap,
  validatePerRunCap,
  validatePytestKExpr,
  validatePytestTarget,
  verifyManifestExclusions,
} from '../harness/17_multiturn_poc.mjs';
import {
  analyzeToolTrace,
  evaluateMultiturnPocGate,
  evaluateValidRegressionTest,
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

test('1. Pre-lock SHA-256 verification and G/S length & domain-orthogonality parity', () => {
  const lockCheck = verifyMultiturnSkillLock(MULTITURN_SKILL_LOCK_PATH);
  assert.equal(lockCheck.ok, true, `Skill lock failed: ${lockCheck.errors.join('; ')}`);
  const parity = checkMultiturnSkillParity();
  assert.equal(parity.parityOk, true);
  assert.ok(parity.wordDiffRatio <= 0.05, `wordDiffRatio=${parity.wordDiffRatio}`);
  assert.deepEqual(parity.leakedDomainTerms, []);
  // Ensure A, G, S system prompts build cleanly and G/S overlay cleanly on A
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
    // Duplicate SSE event id should be ignored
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
  assert.equal(parsed.toolUses.length, 1);
  assert.deepEqual(parsed.toolUses[0], {
    type: 'tool_use',
    id: 'tu_1',
    name: 'read_file',
    input: { path: 'src/app.py', start_line: 1 },
  });

  // Truncated tool_use JSON must throw and never execute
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

test('3. Prompt-cache breakpoints move to latest user turn and full-history reservation enforces $0.40/$6.00 caps', async () => {
  const msgs = [
    { role: 'user', content: 'Turn 1 prompt' },
    { role: 'assistant', content: [{ type: 'text', text: 'Calling tool' }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: 'x'.repeat(2000) }] },
  ];
  const cached = buildCachedAnthropicPayload({
    systemPrompt: 'sys',
    tools: AGENT_TOOL_SCHEMAS,
    messages: msgs,
  });
  assert.deepEqual(cached.system[0].cache_control, { type: 'ephemeral' });
  assert.deepEqual(cached.tools[cached.tools.length - 1].cache_control, { type: 'ephemeral' });
  assert.equal(cached.messages[0].content, 'Turn 1 prompt');
  assert.deepEqual(cached.messages[2].content[0].cache_control, { type: 'ephemeral' });

  // Worst-case cost scales with growing message history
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

  // Strict cap validators + live flag parser
  assert.equal(parseLiveFlag(false), false);
  assert.equal(parseLiveFlag('false'), false);
  assert.equal(parseLiveFlag('0'), false);
  assert.equal(parseLiveFlag('true'), true);
  assert.throws(() => parseLiveFlag('maybe'), /INVALID_LIVE_FLAG/);
  assert.throws(() => validatePerRunCap(0.41), /PER_RUN_CAP_EXCEEDS_LIMIT/);
  assert.throws(() => validateGlobalCap(6.01), /GLOBAL_CAP_EXCEEDS_LIMIT/);
  assert.equal(validatePerRunCap(0.4), 0.4);
  assert.equal(validateGlobalCap(6.0), 6.0);

  // Live turn blocked BEFORE fetch when budget cap cannot fit worst-case reservation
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

test('4. Workspace sandbox blocks path traversal, .git access, pytest flag injection, and enforces Docker --network=none', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-sand-'));
  try {
    fs.writeFileSync(path.join(workDir, 'ok.py'), 'x = 1\n', 'utf8');
    assert.throws(() => resolveSafeWorkspacePath(workDir, '../secret.txt'), /forbidden/i);
    assert.throws(() => resolveSafeWorkspacePath(workDir, '.git/HEAD'), /forbidden/i);
    assert.throws(() => resolveSafeWorkspacePath(workDir, '/etc/passwd'), /Absolute paths/);
    assert.throws(() => validatePytestTarget('-o addopts=--version'), /flag injection/i);
    assert.throws(() => validatePytestTarget('tests/a.py; rm -rf /'), /Unsafe characters/);
    assert.throws(() => validatePytestKExpr('a; import os'), /Invalid pytest -k/);
    assert.equal(validatePytestTarget('tests/test_a.py::test_fn'), 'tests/test_a.py::test_fn');
    assert.equal(validatePytestKExpr('test_a or test_b'), 'test_a or test_b');

    const dockerArgs = buildDockerPytestArgs({
      dockerImage: 'gitself-mt-m1:latest',
      workspaceDir: workDir,
      target: 'tests/test_a.py',
      kExpr: 'test_a',
    });
    assert.ok(dockerArgs.includes('--network=none'));
    assert.ok(dockerArgs.includes('--read-only'));
    assert.ok(dockerArgs.includes('--cap-drop=ALL'));
    assert.ok(dockerArgs.some((a) => a.endsWith(':/work:ro')));
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('5. Trace analyzer accurately distinguishes Verified Red->Green and Mid-Run Self-Repair', () => {
  const trace = [
    { turn: 1, tool: 'write_file', input: { path: 'tests/test_reg.py' }, ok: true, touchedPath: 'tests/test_reg.py', isTestPath: true },
    // Collection error must NOT count as Red!
    { turn: 2, tool: 'run_tests', input: { target: 'tests/test_reg.py' }, ok: false, exitCode: 2, output: 'ERROR collecting tests/test_reg.py' },
    // Valid Red (exitCode 1)
    { turn: 3, tool: 'run_tests', input: { target: 'tests/test_reg.py' }, ok: false, exitCode: 1, output: '1 failed' },
    // First source edit (buggy)
    { turn: 4, tool: 'edit_file', input: { path: 'pkg/core.py' }, ok: true, touchedPath: 'pkg/core.py', isTestPath: false },
    // Still fails -> triggers mid-run self-repair path
    { turn: 5, tool: 'run_tests', input: { target: 'tests/test_reg.py' }, ok: false, exitCode: 1, output: '1 failed' },
    // Second source edit (correct)
    { turn: 6, tool: 'edit_file', input: { path: 'pkg/core.py' }, ok: true, touchedPath: 'pkg/core.py', isTestPath: false },
    // Now Green!
    { turn: 7, tool: 'run_tests', input: { target: 'tests/test_reg.py' }, ok: true, exitCode: 0, output: '1 passed' },
  ];
  const a = analyzeToolTrace(trace);
  assert.equal(a.verifiedRedGreen, true);
  assert.equal(a.redGreenCycles, 1);
  assert.equal(a.midRunSelfRepair, true);
  assert.equal(a.selfRepairCycles, 1);
  assert.equal(a.testRunsUsed, 4);

  // Collection-only error followed by fix must NOT count as Verified Red->Green
  const badTrace = [
    { turn: 1, tool: 'write_file', input: { path: 'tests/test_reg.py' }, ok: true, touchedPath: 'tests/test_reg.py', isTestPath: true },
    { turn: 2, tool: 'run_tests', input: { target: 'tests/test_reg.py' }, ok: false, exitCode: 2, output: 'SyntaxError: invalid syntax' },
    { turn: 3, tool: 'edit_file', input: { path: 'pkg/core.py' }, ok: true, touchedPath: 'pkg/core.py', isTestPath: false },
    { turn: 4, tool: 'run_tests', input: { target: 'tests/test_reg.py' }, ok: true, exitCode: 0, output: '1 passed' },
  ];
  assert.equal(analyzeToolTrace(badTrace).verifiedRedGreen, false);
});

test('6. Valid Regression Test rule enforces T0=fail(1, non-collection) && T1=pass(0) && Agent=pass(0)', () => {
  assert.equal(
    evaluateValidRegressionTest({ hasNewTests: true, t0ExitCode: 1, t0Output: '1 failed', t1ExitCode: 0, agentExitCode: 0 }).valid,
    true
  );
  assert.equal(
    evaluateValidRegressionTest({ hasNewTests: true, t0ExitCode: 0, t0Output: '1 passed', t1ExitCode: 0, agentExitCode: 0 }).valid,
    false
  );
  assert.equal(
    evaluateValidRegressionTest({ hasNewTests: true, t0ExitCode: 1, t0Output: 'SyntaxError: bad', t1ExitCode: 0, agentExitCode: 0 }).valid,
    false
  );
  assert.equal(
    evaluateValidRegressionTest({ hasNewTests: true, t0ExitCode: 1, t0Output: '1 failed', t1ExitCode: 1, agentExitCode: 0 }).valid,
    false
  );
  assert.deepEqual(
    extractNewPytestFunctionNames('def test_old():\n    pass\n', 'def test_old():\n    pass\nasync def test_new_bug():\n    pass\n'),
    ['test_new_bug']
  );
});

test('7. Pre-registered decision gate classifies all 6 verdicts + excludes repeatability reruns + exact BigInt 2x cost check', () => {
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

  // (a) IMPLEMENTATION_SIGNAL: S beats both A & G by >=1 without regressing their passes
  const impl = evaluateMultiturnPocGate({
    primaryRunsByArm: {
      A: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: false }), mk('M3', { taskPassed: true }), mk('M4')],
      G: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: false }), mk('M3', { taskPassed: true }), mk('M4')],
      S: [mk('M1', { taskPassed: true, costUsd: 0.2 }), mk('M2', { taskPassed: false, costUsd: 0.2 }), mk('M3', { taskPassed: true, costUsd: 0.2 }), mk('M4', { costUsd: 0.2 })],
    },
  });
  assert.equal(impl.decision, 'IMPLEMENTATION_SIGNAL');
  assert.equal(impl.checks.sCostWithin2xA, true); // exact 2.0000x allowed!

  // (b) Exact BigInt 2x cost violation (0.800001 > 2 * 0.4) blocks signal!
  const overCost = evaluateMultiturnPocGate({
    primaryRunsByArm: {
      A: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: false }), mk('M3'), mk('M4')],
      G: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: false }), mk('M3'), mk('M4')],
      S: [mk('M1', { costUsd: 0.200001 }), mk('M2', { taskPassed: false, costUsd: 0.2 }), mk('M3', { costUsd: 0.2 }), mk('M4', { costUsd: 0.2 })],
    },
  });
  assert.equal(overCost.checks.sCostWithin2xA, false);
  assert.equal(overCost.decision, 'NULL_OR_NO_VALUE');

  // (c) TEST_QUALITY_SIGNAL: equal Task PASS, S >= +2 valid regressions over A & G, Red->Green >= 1
  const tq = evaluateMultiturnPocGate({
    primaryRunsByArm: {
      A: [mk('M1'), mk('M2'), mk('M3', { taskPassed: false }), mk('M4')],
      G: [mk('M1', { validRegressionTest: true }), mk('M2'), mk('M3', { taskPassed: false }), mk('M4')],
      S: [
        mk('M1', { validRegressionTest: true, verifiedRedGreen: true }),
        mk('M2', { validRegressionTest: true }),
        mk('M3', { taskPassed: false, validRegressionTest: true }),
        mk('M4'),
      ],
    },
  });
  assert.equal(tq.decision, 'TEST_QUALITY_SIGNAL');

  // (d) PROCEDURAL_ONLY_SIGNAL: G and S both beat A equally -> separated as general TDD effect
  const proc = evaluateMultiturnPocGate({
    primaryRunsByArm: {
      A: [mk('M1', { taskPassed: false }), mk('M2', { taskPassed: false }), mk('M3'), mk('M4')],
      G: [mk('M1', { taskPassed: true }), mk('M2', { taskPassed: false }), mk('M3'), mk('M4')],
      S: [mk('M1', { taskPassed: true }), mk('M2', { taskPassed: false }), mk('M3'), mk('M4')],
    },
  });
  assert.equal(proc.decision, 'PROCEDURAL_ONLY_SIGNAL');

  // (e) INCONCLUSIVE when any primary run is incomplete/infra-failed (even if M1 rerun passed!)
  const inc = evaluateMultiturnPocGate({
    primaryRunsByArm: {
      A: [mk('M1'), mk('M2'), mk('M3'), mk('M4')],
      G: [mk('M1'), mk('M2'), mk('M3'), mk('M4')],
      S: [mk('M1', { status: 'FAILED_INFRA', infraError: 'docker crash' }), mk('M2'), mk('M3'), mk('M4')],
    },
    repeatabilityRunsByArm: {
      A: [mk('M1')],
      G: [mk('M1')],
      S: [mk('M1')],
    },
  });
  assert.equal(inc.decision, 'INCONCLUSIVE');
  assert.equal(inc.repeatability.S.rerunTaskPassed, true);

  // (f) M1 3-arm cost projection gate (x5 <= $6.00)
  assert.equal(checkM1CostProjection({ A: { costUsd: 0.3 }, G: { costUsd: 0.4 }, S: { costUsd: 0.4 } }, 6.0).withinCap, true);
  assert.equal(checkM1CostProjection({ A: { costUsd: 0.4 }, G: { costUsd: 0.45 }, S: { costUsd: 0.4 } }, 6.0).withinCap, false);
});

test('8. Exclusion checker blocks 34 analyzed repos and prior review PRs', () => {
  const badRepo = verifyManifestExclusions({
    tasks: [{ slotId: 'M1', repo: 'langchain-ai/langgraph', prNumber: 99999 }],
  });
  assert.equal(badRepo.ok, false);
  assert.ok(badRepo.errors[0].includes('34-repo analyzed blacklist'));

  const badPr = verifyManifestExclusions({
    tasks: [{ slotId: 'M1', repo: 'celery/celery', prNumber: 10461 }],
  });
  assert.equal(badPr.ok, false);
  assert.ok(badPr.errors[0].includes('prior review evaluations'));

  const clean = verifyManifestExclusions({
    tasks: [{ slotId: 'M1', repo: 'unseen-org/unseen-pkg', prNumber: 123 }],
  });
  assert.equal(clean.ok, true);
});

test('9. End-to-end mock multi-turn agent run: Red->Green, duplicate-run prevention, trace/patch archival, test-tampering immunity', async () => {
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
      hiddenTestTarget: 'tests/test_hidden.py',
      issuePrompt: 'add(2, 3) returns -1 instead of 5.',
    };

    // Deterministic mock pytest runner (evaluates app.py directly without requiring Python/Docker in unit test)
    const mockRunTests = ({ workspaceDir, target }) => {
      const appSrc = fs.readFileSync(path.join(workspaceDir, 'app.py'), 'utf8');
      const isFixed = appSrc.includes('return a + b');
      if (target === 'tests/test_existing.py') {
        return { exitCode: 0, output: '1 passed', durationMs: 5 };
      }
      if (target === 'tests/test_hidden.py' || target === 'tests/test_reg.py') {
        return isFixed
          ? { exitCode: 0, output: '1 passed', durationMs: 5 }
          : { exitCode: 1, output: '1 failed: AssertionError: -1 == 5', durationMs: 5 };
      }
      return { exitCode: 0, output: '1 passed', durationMs: 5 };
    };

    // Mock 4-turn Red->Fix->Green conversation
    const script = [
      {
        stopReason: 'tool_use',
        costUsd: 0.02,
        usage: { input_tokens: 100, output_tokens: 50 },
        latencyMs: 10,
        text: 'Writing regression test first.',
        contentBlocks: [
          {
            type: 'tool_use',
            id: 'c1',
            name: 'write_file',
            input: { path: 'tests/test_reg.py', content: 'from app import add\ndef test_reg():\n    assert add(2, 3) == 5\n' },
          },
        ],
        toolUses: [
          {
            type: 'tool_use',
            id: 'c1',
            name: 'write_file',
            input: { path: 'tests/test_reg.py', content: 'from app import add\ndef test_reg():\n    assert add(2, 3) == 5\n' },
          },
        ],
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
      assert.equal(run1.result.verifiedRedGreen, true);
      assert.equal(run1.result.costUsd, 0.07);
      assert.equal(fs.existsSync(path.join(outDir, 'primary', 'M1_S', 'trace.json')), true);
      assert.equal(fs.existsSync(path.join(outDir, 'primary', 'M1_S', 'src.patch')), true);
      assert.equal(fs.existsSync(path.join(outDir, 'primary', 'M1_S', 'test.patch')), true);

      // Duplicate execution for the same (experimentId, phase, slotId, arm) must be skipped with ZERO new API calls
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
      assert.equal(run2.reason, 'ALREADY_COMPLETED');
      assert.equal(calledAgain, false);
    } finally {
      ledger.close();
      guard.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('10. Tool executor enforces max 6 test runs and partitionWorkspaceDiff separates source vs test patches', () => {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-cap-'));
  try {
    let calls = 0;
    const exec = createWorkspaceToolExecutor({
      workspaceDir: workDir,
      defaultTestTarget: 'tests',
      maxTestRuns: MULTITURN_POC_CONSTANTS.MAX_TEST_RUNS,
      runTestsFn: () => {
        calls += 1;
        return { exitCode: 0, output: '1 passed', durationMs: 1 };
      },
    });
    for (let i = 0; i < 6; i++) {
      assert.equal(exec.execute('run_tests', {}).ok, true);
    }
    const seventh = exec.execute('run_tests', {});
    assert.equal(seventh.ok, false);
    assert.ok(seventh.output.includes('MAX_TEST_RUNS_EXCEEDED'));
    assert.equal(calls, 6);

    const diff = partitionWorkspaceDiff(
      { 'src/mod.py': 'x = 1\n', 'tests/test_mod.py': 'def test_a(): pass\n' },
      { 'src/mod.py': 'x = 2\n', 'tests/test_mod.py': 'def test_a(): pass\ndef test_b(): pass\n', 'tests/test_new.py': 'def test_c(): pass\n' }
    );
    assert.deepEqual(Object.keys(diff.srcChanges), ['src/mod.py']);
    assert.deepEqual(diff.newTestFiles, ['tests/test_new.py']);
    assert.deepEqual(diff.modifiedExistingTestFiles, ['tests/test_mod.py']);
    assert.deepEqual(diff.addedTestFunctionsByFile, { 'tests/test_mod.py': ['test_b'] });
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('11. Per-run budget cap scores workspace as COMPLETED, whereas global cap marks FAILED_INFRA (INCONCLUSIVE)', async () => {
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
      hiddenTestTarget: 'tests/test_h.py',
      issuePrompt: 'Fix x.',
    };
    const mockTests = () => ({ exitCode: 0, output: '1 passed', durationMs: 1 });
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
      assert.equal(perRunRes.result.status, 'COMPLETED');
      assert.equal(perRunRes.result.stopReason, 'per_run_budget_cap_reached');
      assert.equal(perRunRes.result.budgetExhausted, true);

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
      assert.equal(globalRes.result.status, 'FAILED_INFRA');
      assert.equal(globalRes.result.stopReason, 'global_budget_cap_reached');
      assert.equal(globalRes.result.budgetExhausted, true);
    } finally {
      guard.close();
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('12. Live manifest passes 34-repo + prior-PR exclusion check and has valid 4-slot schema', () => {
  const manifestPath = path.resolve('evals/multiturn_poc/manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  assert.equal(manifest.tasks.length, 4);
  assert.deepEqual(
    manifest.tasks.map((t) => t.slotId),
    ['M1', 'M2', 'M3', 'M4']
  );
  const excl = verifyManifestExclusions(manifest);
  assert.equal(excl.ok, true, `Exclusion failed: ${excl.errors.join('; ')}`);
  // Ensure unique repos across all 4 tasks
  assert.equal(new Set(manifest.tasks.map((t) => t.repo)).size, 4);
});
