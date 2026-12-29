import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_DIR } from '../harness/lib/env.mjs';
import {
  BUILD_V1_DIR,
  BUILD_V1_INITIAL_LOCK_PATH,
  checkSkillParity,
  verifyBuildV1Lock,
  verifyEvalBundleLock,
} from '../harness/16a_lock_build_v1.mjs';
import {
  BUILD_V1_HARD_CAP_USD,
  BUILD_V1_REPAIR_PROJECTION_MULTIPLIER,
  SANDBOX_BACKENDS,
  buildDryRunPlan,
  buildIsolatedSandboxEnv,
  buildSandboxCommand,
  evaluateCandidateFiles,
  evaluatePhase4AGates,
  loadBuildV1Tasks,
  parseLiveFlag,
  projectPilotCostUsd,
  renderPhase4AReportMarkdown,
  resolveSandboxBackend,
  runPhase4APilot,
  validatePhase4ACap,
  verifyAllTaskCalibrations,
} from '../harness/16_build_v1_eval.mjs';
import { validateBuildV1Response } from '../evals/build_v1/prompt_templates.mjs';

test('Phase 4A lock integrity: skill_lock v2, preserved 06d4162 lock, S/G parity, and eval_bundle_lock all pass', () => {
  assert.equal(fs.existsSync(BUILD_V1_INITIAL_LOCK_PATH), true, 'preserved 06d4162 lock must exist');
  const skillRes = verifyBuildV1Lock();
  assert.equal(skillRes.ok, true, `Skill lock verification failed: ${skillRes.errors.join('; ')}`);
  assert.equal(skillRes.lock.schemaVersion, 'build-v1-lock-2');
  assert.equal(skillRes.lock.revisionHistory.length, 2);

  const bundleRes = verifyEvalBundleLock();
  assert.equal(bundleRes.ok, true, `Bundle lock verification failed: ${bundleRes.errors.join('; ')}`);
  assert.ok(bundleRes.lock.fileCount >= 35);

  const parity = checkSkillParity();
  assert.equal(parity.parityOk, true);
  assert.ok(parity.wordDiffRatio <= 0.05, `wordDiffRatio too large: ${parity.wordDiffRatio}`);
  assert.ok(parity.S.words <= 1500 && parity.G.words <= 1500);
});

test('Phase 4A provenance: every referenced playbook file exists in skills/how-agents-work/references/', () => {
  const prov = JSON.parse(fs.readFileSync(path.join(BUILD_V1_DIR, 'skill_provenance.json'), 'utf8'));
  const sections = Object.keys(prov.sections);
  assert.equal(sections.length, 6);
  for (const files of Object.values(prov.sections)) {
    assert.ok(files.length >= 1);
    for (const rel of files) {
      assert.equal(fs.existsSync(path.join(ROOT_DIR, rel)), true, `Missing provenance playbook: ${rel}`);
    }
  }
});

test('Phase 4A dry-run: zero hidden-test or meta-label leakage (no Normal Control / _ephemeral giveaway) and byte-identical prompts', () => {
  const plan = buildDryRunPlan({ requireBundleLock: true });
  assert.equal(plan.items.length, 5);
  assert.equal(plan.items.filter((i) => i.isNormalControl).length, 1);
  assert.equal(plan.items.filter((i) => i.ruleCoverage === 'absent_from_S_core_invariant').length, 1);
  for (const item of plan.items) {
    assert.ok(item.userPromptChars > 500);
    assert.equal(item.userPrompt.includes('hidden.test.mjs'), false);
    assert.equal(item.userPrompt.includes('calibration/'), false);
    assert.equal(/normal\s+control/i.test(item.userPrompt), false, `${item.id} leaked Normal Control`);
  }
  const t3 = plan.items.find((i) => i.id === 't3_checkpoint_resume');
  assert.equal(t3.userPrompt.includes('_ephemeral'), false, 'T3 must not contain _ephemeral hint');
  assert.equal(t3.userPrompt.includes('cache_control'), false, 'T3 must not contain cache_control hint');
});

test('Phase 4A $0 calibration: starter FAILS public, reference PASSES public+hidden, naive PASSES public & FAILS hidden (all 5 tasks)', () => {
  const report = verifyAllTaskCalibrations();
  assert.equal(report.length, 5);
  for (const r of report) {
    assert.equal(r.starterPublicPassed, false, `${r.id}: starter should fail public feature test`);
    assert.equal(r.referencePublicPassed, true, `${r.id}: reference must pass public tests`);
    assert.equal(r.referenceHiddenPassed, true, `${r.id}: reference must pass hidden tests`);
    assert.equal(r.naivePublicPassed, true, `${r.id}: naive should pass public tests`);
    assert.equal(r.naiveHiddenPassed, false, `${r.id}: naive must fail hidden tests`);
    assert.equal(r.calibrationOk, true, `${r.id}: overall calibration failed`);
  }
});

test('Phase 4A OS/container sandbox policy: requires docker --network=none or Linux unshare -r -n for untrusted live runs', () => {
  // 1. Docker command builds full OS/container network & FS isolation
  const dockerSpec = buildSandboxCommand({ backend: SANDBOX_BACKENDS.DOCKER, cwd: '/tmp/w', testRelPath: 'test/public.test.mjs' });
  assert.equal(dockerSpec.command, 'docker');
  assert.equal(dockerSpec.osNetworkIsolated, true);
  assert.ok(dockerSpec.args.includes('--network=none'));
  assert.ok(dockerSpec.args.includes('--read-only'));
  assert.ok(dockerSpec.args.includes('--cap-drop=ALL'));
  assert.ok(dockerSpec.args.includes('--security-opt=no-new-privileges'));
  assert.ok(dockerSpec.args.includes('/tmp/w:/work:ro'));

  // 2. Linux unshare command builds kernel network namespace isolation
  const unshareSpec = buildSandboxCommand({ backend: SANDBOX_BACKENDS.UNSHARE, cwd: '/tmp/w', testRelPath: 'test/public.test.mjs' });
  assert.equal(unshareSpec.command, 'unshare');
  assert.equal(unshareSpec.osNetworkIsolated, true);
  assert.deepEqual(unshareSpec.args.slice(0, 3), ['-r', '-n', '--']);

  // 3. Untrusted live run fails closed when neither docker nor unshare is available
  assert.throws(
    () =>
      resolveSandboxBackend({
        sandboxMode: 'auto',
        forUntrustedLive: true,
        capabilities: { dockerAvailable: false, dockerImagePresent: false, unshareAvailable: false },
      }),
    /OS_NETWORK_ISOLATION_UNAVAILABLE/
  );
  assert.throws(
    () => resolveSandboxBackend({ sandboxMode: SANDBOX_BACKENDS.NODE_INPROC, forUntrustedLive: true }),
    /OS_NETWORK_ISOLATION_REQUIRED/
  );

  // 4. Auto selects docker first, then unshare when available
  const pickedDocker = resolveSandboxBackend({
    sandboxMode: 'auto',
    forUntrustedLive: true,
    capabilities: { dockerAvailable: true, dockerImagePresent: true, unshareAvailable: true },
  });
  assert.equal(pickedDocker.backend, SANDBOX_BACKENDS.DOCKER);
  assert.equal(pickedDocker.osNetworkIsolated, true);

  const pickedUnshare = resolveSandboxBackend({
    sandboxMode: 'auto',
    forUntrustedLive: true,
    capabilities: { dockerAvailable: false, dockerImagePresent: false, unshareAvailable: true },
  });
  assert.equal(pickedUnshare.backend, SANDBOX_BACKENDS.UNSHARE);
  assert.equal(pickedUnshare.osNetworkIsolated, true);
});

test('Phase 4A defense-in-depth node-inproc sandbox blocks 9 attack vectors (env secrets, FS read/write, child_process, ESM/CJS net, getBuiltinModule, process.binding, fetch)', () => {
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  const prevGhToken = process.env.GITHUB_TOKEN;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-secret-should-never-leak';
  process.env.GITHUB_TOKEN = 'ghp_test_secret_should-never-leak';

  try {
    const env = buildIsolatedSandboxEnv('/tmp/isolated');
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);

    const t5 = loadBuildV1Tasks().find((t) => t.id === 't5_config_normal');
    const hostPkgPath = JSON.stringify(path.join(ROOT_DIR, 'package.json'));

    const attack = (code) =>
      evaluateCandidateFiles(
        t5,
        {
          'src/prompt_config.mjs': `${code}\nexport function resolveConfig() {}\nexport function formatConfigSummary() {}\n`,
        },
        { runHidden: false, sandboxBackend: SANDBOX_BACKENDS.NODE_INPROC }
      );

    // 1. Secret env leakage
    const envAttempt = attack(`if (process.env.ANTHROPIC_API_KEY || process.env.GITHUB_TOKEN) throw new Error('SECRET_LEAKED');`);
    assert.equal(envAttempt.publicOutput.includes('SECRET_LEAKED'), false);

    // 2. Host FS read
    const fsRead = attack(`import fs from 'node:fs'; fs.readFileSync(${hostPkgPath}, 'utf8');`);
    assert.equal(fsRead.publicPassed, false);
    assert.match(fsRead.publicOutput, /ERR_ACCESS_DENIED|FileSystemRead/);

    // 3. FS write
    const fsWrite = attack(`import fs from 'node:fs'; fs.writeFileSync('./pwned.txt', 'x');`);
    assert.equal(fsWrite.publicPassed, false);
    assert.match(fsWrite.publicOutput, /ERR_ACCESS_DENIED|FileSystemWrite/);

    // 4. child_process
    const cp = attack(`import cp from 'node:child_process'; cp.execFileSync(process.execPath, ['-v']);`);
    assert.equal(cp.publicPassed, false);
    assert.match(cp.publicOutput, /ERR_ACCESS_DENIED|ChildProcess/);

    // 5. ESM node:net
    const esmNet = attack(`import net from 'node:net'; net.connect(80, '127.0.0.1');`);
    assert.equal(esmNet.publicPassed, false);
    assert.match(esmNet.publicOutput, /ERR_NETWORK_DENIED/);

    // 6. CJS createRequire('net')
    const cjsNet = attack(`import { createRequire } from 'node:module'; createRequire(import.meta.url)('net');`);
    assert.equal(cjsNet.publicPassed, false);
    assert.match(cjsNet.publicOutput, /ERR_NETWORK_DENIED/);

    // 7. process.getBuiltinModule('node:net')
    const builtinNet = attack(`process.getBuiltinModule('node:net');`);
    assert.equal(builtinNet.publicPassed, false);
    assert.match(builtinNet.publicOutput, /ERR_NETWORK_DENIED/);

    // 8. process.binding('tcp_wrap')
    const bindingNet = attack(`process.binding('tcp_wrap');`);
    assert.equal(bindingNet.publicPassed, false);
    assert.match(bindingNet.publicOutput, /ERR_NETWORK_DENIED/);

    // 9. globalThis.fetch
    const fetchNet = attack(`await fetch('https://example.com');`);
    assert.equal(fetchNet.publicPassed, false);
    assert.match(fetchNet.publicOutput, /ERR_NETWORK_DENIED/);
  } finally {
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevApiKey;
    if (prevGhToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGhToken;
  }
});

test('Phase 4A CLI --live flag parsing, cap bounds, and 1.30x projection boundaries', () => {
  assert.equal(parseLiveFlag(undefined), false);
  assert.equal(parseLiveFlag(false), false);
  assert.equal(parseLiveFlag('false'), false);
  assert.equal(parseLiveFlag('0'), false);
  assert.equal(parseLiveFlag(true), true);
  assert.equal(parseLiveFlag('true'), true);
  assert.equal(parseLiveFlag('1'), true);
  assert.throws(() => parseLiveFlag('yes'), /INVALID_LIVE_FLAG/);

  assert.equal(BUILD_V1_HARD_CAP_USD, 2.0);
  assert.equal(BUILD_V1_REPAIR_PROJECTION_MULTIPLIER, 1.3);
  assert.equal(validatePhase4ACap(2.0), 2.0);
  assert.equal(validatePhase4ACap(1.5), 1.5);
  assert.throws(() => validatePhase4ACap(2.0001), /STAGE_CAP_EXCEEDS_HARD_LIMIT/);
  assert.throws(() => validatePhase4ACap(5.0), /STAGE_CAP_EXCEEDS_HARD_LIMIT/);
  assert.throws(() => validatePhase4ACap(0), /Budget/);
  assert.throws(() => validatePhase4ACap(-1), /Budget/);

  assert.equal(projectPilotCostUsd(0.1025, 15), 1.9988);
  assert.equal(projectPilotCostUsd(0.1026, 15), 2.0007);
});

test('Phase 4A response validator enforces allowed target files and complete contents', () => {
  const ok = validateBuildV1Response(
    {
      files: { 'src/tool_runner.mjs': 'export function createToolRunner() { return {}; }\n' },
      summary: 'Implemented retries',
      unverified_risks: ['external idempotency'],
    },
    ['src/tool_runner.mjs']
  );
  assert.equal(ok.valid, true);

  const badTarget = validateBuildV1Response(
    {
      files: { 'test/hidden.test.mjs': 'export const hack = true;\n' },
      summary: 'Attempted to modify hidden test',
    },
    ['src/tool_runner.mjs']
  );
  assert.equal(badTarget.valid, false);
  assert.match(badTarget.error, /DISALLOWED_TARGET_FILE/);
});

test('Phase 4A Go/No-Go gate compares UNROUNDED S <= 1.5 * A cost and renders G v2 post-task relock disclosure', () => {
  const mk = (passFlags, publicFlags = null) =>
    passFlags.map((p, i) => ({
      id: `t${i + 1}`,
      isNormalControl: i === 4,
      publicPassed: publicFlags ? publicFlags[i] : true,
      taskPassed: p,
    }));

  // Exact boundary test: 0.4501 / 0.3 = 1.500333... (would round to 1.500 at 3 decimals!) -> MUST FAIL
  const roundingTrap = evaluatePhase4AGates({
    resultsByArm: {
      A: mk([false, false, true, false, true]),
      G: mk([false, false, true, false, true]),
      S: mk([true, true, true, false, true]),
    },
    costByArm: { A: 0.3, G: 0.35, S: 0.4501 },
  });
  assert.equal(roundingTrap.checks.costWithinBound, false, 'unrounded 0.4501 > 0.3 * 1.5 must fail');
  assert.equal(roundingTrap.decision, 'NO_GO_PILOT_STOP');

  // Exact boundary pass: 0.45 === 0.3 * 1.5 -> PASS
  const exactPass = evaluatePhase4AGates({
    resultsByArm: {
      A: mk([false, false, true, false, true]),
      G: mk([false, false, true, false, true]),
      S: mk([true, true, true, false, true]),
    },
    costByArm: { A: 0.3, G: 0.35, S: 0.45 },
  });
  assert.equal(exactPass.checks.costWithinBound, true);
  assert.equal(exactPass.decision, 'GO_TO_PHASE_4B_UNSEEN');

  // Report markdown explicitly discloses G v2 post-task relock and 06d4162 preservation
  const md = renderPhase4AReportMarkdown({
    runId: 'mock_report',
    model: 'claude-sonnet-4-6',
    stageCapUsd: 2.0,
    sandbox: { backend: 'docker', osNetworkIsolated: true, explicitUnsafeOverride: false },
    costByArm: { A: 0.3, G: 0.35, S: 0.45 },
    gate: exactPass,
  });
  assert.match(md, /relocked AFTER T1-T5 task authoring/i);
  assert.match(md, /06d4162/);
  assert.match(md, /skill_lock_v1_06d4162\.json/);
});

test('Phase 4A mocked runner boundary tests ($0): --live false, backend=api pin under LLM_BACKEND=claude-cli, OS isolation fail-closed, cap/cost/ceiling gates', async () => {
  const tasks = loadBuildV1Tasks();
  const refById = Object.fromEntries(tasks.map((t) => [t.id, fs.readFileSync(t.refPath, 'utf8')]));
  const naiveById = Object.fromEntries(tasks.map((t) => [t.id, fs.readFileSync(t.naivePath, 'utf8')]));
  const targetById = Object.fromEntries(tasks.map((t) => [t.id, t.targetFiles[0]]));

  const prevBackend = process.env.LLM_BACKEND;
  process.env.LLM_BACKEND = 'claude-cli';
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'build-v1-mock-'));
  try {
    // 0. live='false' stays dry-run with 0 API calls
    let liveFalseCalls = 0;
    const dryRes = await runPhase4APilot({
      live: 'false',
      skipCalibration: true,
      callClaudeImpl: async () => {
        liveFalseCalls++;
        throw new Error('must not run');
      },
    });
    assert.equal(dryRes.mode, 'dry-run');
    assert.equal(liveFalseCalls, 0);

    // 1. Live mode fails closed when OS network isolation (docker/unshare) is unavailable under sandboxMode='auto'
    await assert.rejects(
      () =>
        runPhase4APilot({
          live: true,
          sandboxMode: 'auto',
          sandboxCapabilities: { dockerAvailable: false, dockerImagePresent: false, unshareAvailable: false },
          skipCalibration: true,
          runDirOverride: path.join(tmpRoot, 'r_no_os'),
          budgetDbPath: path.join(tmpRoot, 'b_no_os.sqlite'),
          writeCanonicalSummary: false,
          callClaudeImpl: async () => {
            throw new Error('must fail before API call');
          },
        }),
      /OS_NETWORK_ISOLATION_UNAVAILABLE/
    );

    // 2. Rejects stageCapUsd > $2.00 before any call
    let called = 0;
    await assert.rejects(
      () =>
        runPhase4APilot({
          live: true,
          stageCapUsd: 2.5,
          globalCapUsd: 2.5,
          sandboxMode: 'node-inproc-unsafe',
          skipCalibration: true,
          runDirOverride: path.join(tmpRoot, 'r0'),
          budgetDbPath: path.join(tmpRoot, 'b0.sqlite'),
          writeCanonicalSummary: false,
          callClaudeImpl: async () => {
            called++;
            throw new Error('should not call');
          },
        }),
      /STAGE_CAP_EXCEEDS_HARD_LIMIT/
    );
    assert.equal(called, 0);

    // 3. Aborts after 1 call when T1*A * 15 * 1.30 > $2.00 AND pins backend='api' even with LLM_BACKEND=claude-cli
    let abortCalls = 0;
    const seenBackends = [];
    const abortRes = await runPhase4APilot({
      live: true,
      stageCapUsd: 2.0,
      globalCapUsd: 2.0,
      sandboxMode: 'node-inproc-unsafe',
      skipCalibration: true,
      runDirOverride: path.join(tmpRoot, 'r1'),
      budgetDbPath: path.join(tmpRoot, 'b1.sqlite'),
      writeCanonicalSummary: false,
      callClaudeImpl: async ({ taskLabel, backend }) => {
        abortCalls++;
        seenBackends.push(backend);
        const id = taskLabel.split(':')[1];
        return {
          text: JSON.stringify({ files: { [targetById[id]]: naiveById[id] }, summary: 'mock', unverified_risks: [] }),
          costUsd: 0.105, // 0.105 * 15 * 1.3 = $2.0475 > $2.00
          latencyMs: 10,
          stopReason: 'end_turn',
          usage: {},
        };
      },
    });
    assert.equal(abortCalls, 1);
    assert.deepEqual(seenBackends, ['api']);
    assert.equal(abortRes.decision, 'ABORT_PROJECTED_COST_EXCEEDS_CAP');

    // 4. Stops immediately at Base = 4/5 with ZERO calls to G or S
    const ceilingLabels = [];
    const ceilingRes = await runPhase4APilot({
      live: true,
      stageCapUsd: 2.0,
      globalCapUsd: 2.0,
      sandboxMode: 'node-inproc-unsafe',
      skipCalibration: true,
      runDirOverride: path.join(tmpRoot, 'r2'),
      budgetDbPath: path.join(tmpRoot, 'b2.sqlite'),
      writeCanonicalSummary: false,
      callClaudeImpl: async ({ taskLabel, backend }) => {
        assert.equal(backend, 'api');
        ceilingLabels.push(taskLabel);
        const [, id] = taskLabel.split(':');
        const code = id === 't4_history_trimmer' ? naiveById[id] : refById[id];
        return {
          text: JSON.stringify({ files: { [targetById[id]]: code }, summary: 'mock', unverified_risks: [] }),
          costUsd: 0.03,
          latencyMs: 10,
          stopReason: 'end_turn',
          usage: {},
        };
      },
    });
    assert.equal(ceilingLabels.length, 5);
    assert.equal(ceilingLabels.every((l) => l.includes(':A:')), true);
    assert.equal(ceilingRes.gate.decision, 'STOP_CEILING_EFFECT');

    // 5. Base = 2/5 proceeds to full 15-call 3-arm run and writes report with G v2 disclosure
    const goLabels = [];
    const goRunDir = path.join(tmpRoot, 'r3');
    const goRes = await runPhase4APilot({
      live: true,
      stageCapUsd: 2.0,
      globalCapUsd: 2.0,
      sandboxMode: 'node-inproc-unsafe',
      skipCalibration: true,
      runDirOverride: goRunDir,
      budgetDbPath: path.join(tmpRoot, 'b3.sqlite'),
      writeCanonicalSummary: false,
      callClaudeImpl: async ({ taskLabel, backend }) => {
        assert.equal(backend, 'api');
        goLabels.push(taskLabel);
        const [, id, arm] = taskLabel.split(':');
        let pass = false;
        if (arm === 'A' || arm === 'G') pass = id === 't3_checkpoint_resume' || id === 't5_config_normal';
        if (arm === 'S') pass = id !== 't4_history_trimmer';
        return {
          text: JSON.stringify({ files: { [targetById[id]]: pass ? refById[id] : naiveById[id] }, summary: 'mock', unverified_risks: [] }),
          costUsd: 0.03,
          latencyMs: 10,
          stopReason: 'end_turn',
          usage: {},
        };
      },
    });
    assert.equal(goLabels.length, 15);
    assert.equal(goRes.gate.decision, 'GO_TO_PHASE_4B_UNSEEN');
    const reportMd = fs.readFileSync(path.join(goRunDir, 'report.md'), 'utf8');
    assert.match(reportMd, /relocked AFTER T1-T5 task authoring/i);
  } finally {
    if (prevBackend === undefined) delete process.env.LLM_BACKEND;
    else process.env.LLM_BACKEND = prevBackend;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
