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
  buildDryRunPlan,
  buildIsolatedSandboxEnv,
  evaluateCandidateFiles,
  evaluatePhase4AGates,
  loadBuildV1Tasks,
  projectPilotCostUsd,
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

test('Phase 4A sandbox isolation: blocks host secrets (process.env), host FS reads, FS writes, child_process, and network access', () => {
  const prevApiKey = process.env.ANTHROPIC_API_KEY;
  const prevGhToken = process.env.GITHUB_TOKEN;
  process.env.ANTHROPIC_API_KEY = 'sk-ant-test-secret-should-never-leak';
  process.env.GITHUB_TOKEN = 'ghp_test_secret_should_never_leak';

  try {
    const env = buildIsolatedSandboxEnv('/tmp/isolated');
    assert.equal(env.ANTHROPIC_API_KEY, undefined);
    assert.equal(env.GITHUB_TOKEN, undefined);

    const t5 = loadBuildV1Tasks().find((t) => t.id === 't5_config_normal');
    const hostPkgPath = JSON.stringify(path.join(ROOT_DIR, 'package.json'));

    // 1. Secret env leakage check inside child process
    const envAttempt = evaluateCandidateFiles(
      t5,
      {
        'src/prompt_config.mjs': `
          if (process.env.ANTHROPIC_API_KEY || process.env.GITHUB_TOKEN) {
            throw new Error('SECRET_LEAKED_INTO_SANDBOX');
          }
          export const DEFAULT_CONFIG = {};
          export const PROFILES = { balanced: {}, fast: {}, thorough: {} };
          export function resolveConfig() { return { profile: 'balanced', model: 'standard-v1', temperature: 0.5, timeoutMs: 30000, headers: { 'x-client': 'agent-cli' } }; }
          export function formatConfigSummary() { return '[fast] lite-v1'; }
        `,
      },
      { runHidden: false }
    );
    assert.equal(envAttempt.publicOutput.includes('SECRET_LEAKED_INTO_SANDBOX'), false);

    // 2. Host filesystem read outside temp dir must be denied by --permission
    const fsReadAttempt = evaluateCandidateFiles(
      t5,
      {
        'src/prompt_config.mjs': `
          import fs from 'node:fs';
          fs.readFileSync(${hostPkgPath}, 'utf8');
          export function resolveConfig() {}
          export function formatConfigSummary() {}
        `,
      },
      { runHidden: false }
    );
    assert.equal(fsReadAttempt.publicPassed, false);
    assert.match(fsReadAttempt.publicOutput, /ERR_ACCESS_DENIED|FileSystemRead/);

    // 3. Filesystem write anywhere must be denied (no --allow-fs-write)
    const fsWriteAttempt = evaluateCandidateFiles(
      t5,
      {
        'src/prompt_config.mjs': `
          import fs from 'node:fs';
          fs.writeFileSync('./pwned.txt', 'x');
          export function resolveConfig() {}
          export function formatConfigSummary() {}
        `,
      },
      { runHidden: false }
    );
    assert.equal(fsWriteAttempt.publicPassed, false);
    assert.match(fsWriteAttempt.publicOutput, /ERR_ACCESS_DENIED|FileSystemWrite/);

    // 4. child_process execution must be denied by --permission
    const cpAttempt = evaluateCandidateFiles(
      t5,
      {
        'src/prompt_config.mjs': `
          import cp from 'node:child_process';
          cp.execFileSync(process.execPath, ['-v']);
          export function resolveConfig() {}
          export function formatConfigSummary() {}
        `,
      },
      { runHidden: false }
    );
    assert.equal(cpAttempt.publicPassed, false);
    assert.match(cpAttempt.publicOutput, /ERR_ACCESS_DENIED|ChildProcess/);

    // 5. Network module import (node:net) must be denied by preload guard
    const netAttempt = evaluateCandidateFiles(
      t5,
      {
        'src/prompt_config.mjs': `
          import net from 'node:net';
          net.connect(80, '127.0.0.1');
          export function resolveConfig() {}
          export function formatConfigSummary() {}
        `,
      },
      { runHidden: false }
    );
    assert.equal(netAttempt.publicPassed, false);
    assert.match(netAttempt.publicOutput, /ERR_NETWORK_DENIED/);

    // 6. globalThis.fetch must be denied by preload guard
    const fetchAttempt = evaluateCandidateFiles(
      t5,
      {
        'src/prompt_config.mjs': `
          await fetch('https://example.com');
          export function resolveConfig() {}
          export function formatConfigSummary() {}
        `,
      },
      { runHidden: false }
    );
    assert.equal(fetchAttempt.publicPassed, false);
    assert.match(fetchAttempt.publicOutput, /ERR_NETWORK_DENIED/);
  } finally {
    if (prevApiKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevApiKey;
    if (prevGhToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGhToken;
  }
});

test('Phase 4A cap and cost projection boundaries: rejects > $2.00 and uses protocol 1.30x multiplier', () => {
  assert.equal(BUILD_V1_HARD_CAP_USD, 2.0);
  assert.equal(BUILD_V1_REPAIR_PROJECTION_MULTIPLIER, 1.3);
  assert.equal(validatePhase4ACap(2.0), 2.0);
  assert.equal(validatePhase4ACap(1.5), 1.5);
  assert.throws(() => validatePhase4ACap(2.0001), /STAGE_CAP_EXCEEDS_HARD_LIMIT/);
  assert.throws(() => validatePhase4ACap(5.0), /STAGE_CAP_EXCEEDS_HARD_LIMIT/);
  assert.throws(() => validatePhase4ACap(0), /Budget/);
  assert.throws(() => validatePhase4ACap(-1), /Budget/);

  // 15 * 1.3 = 19.5; 0.1025 * 19.5 = 1.99875 -> 1.9988 (passes <= $2.00)
  // 0.1026 * 19.5 = 2.0007 (exceeds > $2.00)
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

test('Phase 4A Go/No-Go & Base >= 4/5 Hard Ceiling Stop decision logic covers all pre-registered cases', () => {
  const mk = (passFlags, publicFlags = null) =>
    passFlags.map((p, i) => ({
      id: `t${i + 1}`,
      isNormalControl: i === 4,
      publicPassed: publicFlags ? publicFlags[i] : true,
      taskPassed: p,
    }));

  assert.equal(
    evaluatePhase4AGates({
      resultsByArm: { A: mk([true, true, true, false, true]), G: [], S: [] },
      costByArm: { A: 0.3, G: 0, S: 0 },
    }).decision,
    'STOP_CEILING_EFFECT'
  );

  assert.equal(
    evaluatePhase4AGates({
      resultsByArm: {
        A: mk([false, false, true, false, true]),
        G: mk([false, false, true, false, true]),
        S: mk([true, true, true, false, true]),
      },
      costByArm: { A: 0.35, G: 0.38, S: 0.42 },
    }).decision,
    'GO_TO_PHASE_4B_UNSEEN'
  );

  assert.equal(
    evaluatePhase4AGates({
      resultsByArm: {
        A: mk([false, false, true, false, true]),
        G: mk([true, true, true, false, true]),
        S: mk([true, true, true, true, true]),
      },
      costByArm: { A: 0.35, G: 0.38, S: 0.42 },
    }).decision,
    'NO_GO_PILOT_STOP'
  );

  assert.equal(
    evaluatePhase4AGates({
      resultsByArm: {
        A: mk([false, false, false, false, true]),
        G: mk([false, false, false, false, true]),
        S: mk([true, true, true, true, false]),
      },
      costByArm: { A: 0.35, G: 0.38, S: 0.42 },
    }).decision,
    'NO_GO_PILOT_STOP'
  );

  assert.equal(
    evaluatePhase4AGates({
      resultsByArm: {
        A: mk([false, false, true, false, true]),
        G: mk([false, false, true, false, true]),
        S: mk([true, true, true, false, true]),
      },
      costByArm: { A: 0.3, G: 0.38, S: 0.5 },
    }).decision,
    'NO_GO_PILOT_STOP'
  );
});

test('Phase 4A mocked runner boundary tests ($0): cap rejection, 1.30x cost abort, Base=4/5 ceiling stop, and Base=2/5 full 3-arm run', async () => {
  const tasks = loadBuildV1Tasks();
  const refById = Object.fromEntries(tasks.map((t) => [t.id, fs.readFileSync(t.refPath, 'utf8')]));
  const naiveById = Object.fromEntries(tasks.map((t) => [t.id, fs.readFileSync(t.naivePath, 'utf8')]));
  const targetById = Object.fromEntries(tasks.map((t) => [t.id, t.targetFiles[0]]));

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'build-v1-mock-'));
  try {
    // 1. Rejects stageCapUsd > $2.00 before any call
    let called = 0;
    await assert.rejects(
      () =>
        runPhase4APilot({
          live: true,
          stageCapUsd: 2.5,
          globalCapUsd: 2.5,
          runDirOverride: path.join(tmpRoot, 'r0'),
          budgetDbPath: path.join(tmpRoot, 'b0.sqlite'),
          writeCanonicalSummary: false,
          skipCalibration: true,
          callClaudeImpl: async () => {
            called++;
            throw new Error('should not call');
          },
        }),
      /STAGE_CAP_EXCEEDS_HARD_LIMIT/
    );
    assert.equal(called, 0);

    // 2. Aborts after 1 call when T1*A * 15 * 1.30 > $2.00
    let abortCalls = 0;
    const abortRes = await runPhase4APilot({
      live: true,
      stageCapUsd: 2.0,
      globalCapUsd: 2.0,
      runDirOverride: path.join(tmpRoot, 'r1'),
      budgetDbPath: path.join(tmpRoot, 'b1.sqlite'),
      writeCanonicalSummary: false,
      skipCalibration: true,
      callClaudeImpl: async ({ taskLabel }) => {
        abortCalls++;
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
    assert.equal(abortRes.decision, 'ABORT_PROJECTED_COST_EXCEEDS_CAP');
    assert.equal(abortRes.projectionMultiplier, 1.3);

    // 3. Stops immediately at Base = 4/5 with ZERO calls to G or S
    const ceilingLabels = [];
    const ceilingRes = await runPhase4APilot({
      live: true,
      stageCapUsd: 2.0,
      globalCapUsd: 2.0,
      runDirOverride: path.join(tmpRoot, 'r2'),
      budgetDbPath: path.join(tmpRoot, 'b2.sqlite'),
      writeCanonicalSummary: false,
      skipCalibration: true,
      callClaudeImpl: async ({ taskLabel }) => {
        ceilingLabels.push(taskLabel);
        const [, id] = taskLabel.split(':');
        const code = id === 't4_history_trimmer' ? naiveById[id] : refById[id]; // 4/5 pass
        return {
          text: JSON.stringify({ files: { [targetById[id]]: code }, summary: 'mock', unverified_risks: [] }),
          costUsd: 0.03,
          latencyMs: 10,
          stopReason: 'end_turn',
          usage: {},
        };
      },
    });
    assert.equal(ceilingLabels.length, 5, 'must stop immediately after 5 Base calls');
    assert.equal(ceilingLabels.every((l) => l.includes(':A:')), true);
    assert.equal(ceilingRes.gate.decision, 'STOP_CEILING_EFFECT');

    // 4. Base = 2/5 proceeds to full 15-call 3-arm run and triggers GO when S=4/5 vs G=2/5
    const goLabels = [];
    const goRes = await runPhase4APilot({
      live: true,
      stageCapUsd: 2.0,
      globalCapUsd: 2.0,
      runDirOverride: path.join(tmpRoot, 'r3'),
      budgetDbPath: path.join(tmpRoot, 'b3.sqlite'),
      writeCanonicalSummary: false,
      skipCalibration: true,
      callClaudeImpl: async ({ taskLabel }) => {
        goLabels.push(taskLabel);
        const [, id, arm] = taskLabel.split(':');
        let pass = false;
        if (arm === 'A' || arm === 'G') pass = id === 't3_checkpoint_resume' || id === 't5_config_normal';
        if (arm === 'S') pass = id !== 't4_history_trimmer'; // 4/5 including T5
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
    assert.equal(goRes.gate.passA, 2);
    assert.equal(goRes.gate.passG, 2);
    assert.equal(goRes.gate.passS, 4);
    assert.equal(goRes.gate.decision, 'GO_TO_PHASE_4B_UNSEEN');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
