import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, ensureDir, loadDotEnv, parseArgs, writeJson } from './lib/env.mjs';
import { SqliteBudgetGuard, callClaude, extractJsonObject, validateBudgetLimit } from './lib/llm.mjs';
import {
  BUILD_V1_BUNDLE_LOCK_PATH,
  BUILD_V1_DIR,
  BUILD_V1_LOCK_PATH,
  verifyBuildV1Lock,
  verifyEvalBundleLock,
} from './16a_lock_build_v1.mjs';
import {
  buildV1RepairUserPrompt,
  buildV1SystemPrompt,
  buildV1TaskUserPrompt,
  validateBuildV1Response,
} from '../evals/build_v1/prompt_templates.mjs';

loadDotEnv();

export const BUILD_V1_TASKS_DIR = path.join(BUILD_V1_DIR, 'tasks');
export const BUILD_V1_MANIFEST_PATH = path.join(BUILD_V1_TASKS_DIR, 'manifest.json');
export const BUILD_V1_RUNS_DIR = path.join(BUILD_V1_DIR, 'runs');
export const BUILD_V1_BUDGET_DB_PATH = path.join(ROOT_DIR, 'data', 'budget_build_v1.sqlite');
export const BUILD_V1_DEFAULT_MODEL = 'claude-sonnet-4-6';
export const BUILD_V1_MAX_TOKENS = 4096;
export const BUILD_V1_HARD_CAP_USD = 2.0;
export const BUILD_V1_DEFAULT_CAP_USD = 2.0;
export const BUILD_V1_REPAIR_PROJECTION_MULTIPLIER = 1.3;

const SANDBOX_NET_GUARD_FILENAME = '_sandbox_net_guard.mjs';
const SANDBOX_NET_GUARD_SOURCE = `import { registerHooks } from 'node:module';

const BLOCKED_MODULES = new Set([
  'net', 'node:net',
  'tls', 'node:tls',
  'http', 'node:http',
  'https', 'node:https',
  'http2', 'node:http2',
  'dgram', 'node:dgram',
  'dns', 'node:dns', 'dns/promises', 'node:dns/promises',
  'inspector', 'node:inspector', 'inspector/promises', 'node:inspector/promises',
]);

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (BLOCKED_MODULES.has(specifier)) {
      const err = new Error('Sandbox policy blocks network/inspector module: ' + specifier);
      err.code = 'ERR_NETWORK_DENIED';
      throw err;
    }
    return nextResolve(specifier, context);
  },
});

const denyNetwork = () => {
  const err = new Error('Sandbox policy blocks network access');
  err.code = 'ERR_NETWORK_DENIED';
  throw err;
};

Object.defineProperty(globalThis, 'fetch', {
  value: async () => denyNetwork(),
  writable: false,
  configurable: false,
});

if ('WebSocket' in globalThis) {
  Object.defineProperty(globalThis, 'WebSocket', {
    value: class BlockedWebSocket {
      constructor() {
        denyNetwork();
      }
    },
    writable: false,
    configurable: false,
  });
}
`;

export function validatePhase4ACap(capUsd, label = 'stageCapUsd') {
  const num = validateBudgetLimit(capUsd, label);
  if (num > BUILD_V1_HARD_CAP_USD) {
    throw new RangeError(
      `STAGE_CAP_EXCEEDS_HARD_LIMIT: ${label}=${num} exceeds Phase 4A hard cap $${BUILD_V1_HARD_CAP_USD.toFixed(2)}`
    );
  }
  return num;
}

export function projectPilotCostUsd(firstCallUsd, totalCalls = 15) {
  const unit = Number(firstCallUsd);
  if (!Number.isFinite(unit) || unit < 0) {
    throw new RangeError(`Invalid firstCallUsd: ${firstCallUsd}`);
  }
  // Round UP to 4 decimals so cost projection never underestimates the cap.
  return Number((Math.ceil(unit * totalCalls * BUILD_V1_REPAIR_PROJECTION_MULTIPLIER * 10_000) / 10_000).toFixed(4));
}

export function assertBuildV1LockValid({ requireBundleLock = false } = {}) {
  const res = verifyBuildV1Lock(BUILD_V1_LOCK_PATH);
  if (!res.ok) {
    throw new Error(`Phase 4A skill lock invalid:\n${res.errors.join('\n')}`);
  }
  if (requireBundleLock) {
    const bundleRes = verifyEvalBundleLock(BUILD_V1_BUNDLE_LOCK_PATH);
    if (!bundleRes.ok) {
      throw new Error(`Phase 4A eval bundle lock invalid:\n${bundleRes.errors.join('\n')}`);
    }
  }
  return res.lock;
}

export function listRelativeFiles(dir, prefix = '') {
  const out = {};
  const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) {
      Object.assign(out, listRelativeFiles(abs, rel));
    } else if (e.isFile()) {
      out[rel] = fs.readFileSync(abs, 'utf8');
    }
  }
  return out;
}

export function loadBuildV1Tasks() {
  const manifest = JSON.parse(fs.readFileSync(BUILD_V1_MANIFEST_PATH, 'utf8'));
  return manifest.tasks.map((entry) => {
    const taskDir = path.join(ROOT_DIR, entry.dir);
    const meta = JSON.parse(fs.readFileSync(path.join(taskDir, 'task.json'), 'utf8'));
    const workspaceDir = path.join(taskDir, 'workspace');
    const workspaceFiles = listRelativeFiles(workspaceDir);
    const hiddenTestPath = path.join(taskDir, 'hidden', 'hidden.test.mjs');
    const refPath = path.join(taskDir, 'calibration', 'reference.mjs');
    const naivePath = path.join(taskDir, 'calibration', 'naive.mjs');
    return {
      ...entry,
      ...meta,
      taskDir,
      workspaceDir,
      workspaceFiles,
      hiddenTestPath,
      refPath,
      naivePath,
    };
  });
}

function copyDirRecursive(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

export function buildIsolatedSandboxEnv(cwd) {
  const env = {
    PATH: process.env.PATH || '',
    TMP: cwd,
    TEMP: cwd,
    TMPDIR: cwd,
    HOME: cwd,
    USERPROFILE: cwd,
  };
  if (process.platform === 'win32' && process.env.SystemRoot) {
    env.SystemRoot = process.env.SystemRoot;
  }
  return env;
}

function runNodeTestFile(cwd, testRelPath, timeoutMs = 10_000) {
  const guardPath = path.join(cwd, SANDBOX_NET_GUARD_FILENAME);
  if (!fs.existsSync(guardPath)) {
    fs.writeFileSync(guardPath, SANDBOX_NET_GUARD_SOURCE, 'utf8');
  }
  const guardUrl = pathToFileURL(guardPath).href;
  const sandboxEnv = buildIsolatedSandboxEnv(cwd);

  // Defense-in-depth sandbox:
  // 1. Minimal allowlist env (zero host secrets / API keys)
  // 2. Node 24 --permission with read-only access restricted strictly to cwd (zero FS writes, zero child_process, zero worker_threads)
  // 3. --import preload hook blocking network/inspector modules, globalThis.fetch, and WebSocket
  const nodeArgs = [
    '--permission',
    `--allow-fs-read=${cwd}`,
    '--import',
    guardUrl,
    '--test-isolation=none',
    '--test',
    testRelPath,
  ];

  try {
    const stdout = execFileSync(process.execPath, nodeArgs, {
      cwd,
      env: sandboxEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { passed: true, exitCode: 0, output: stdout };
  } catch (err) {
    const combined = `${err.stdout || ''}\n${err.stderr || ''}`.trim();
    return {
      passed: false,
      exitCode: typeof err.status === 'number' ? err.status : 1,
      output: combined || err.message,
    };
  }
}

export function evaluateCandidateFiles(task, candidateFiles, { runHidden = true, timeoutMs = 10_000 } = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `build-v1-${task.id}-`));
  try {
    copyDirRecursive(task.workspaceDir, tmpDir);
    const allowed = new Set(task.targetFiles);
    for (const [relPath, content] of Object.entries(candidateFiles || {})) {
      if (!allowed.has(relPath)) {
        throw new Error(`Disallowed target file write: ${relPath}`);
      }
      const absTarget = path.join(tmpDir, relPath);
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.writeFileSync(absTarget, content, 'utf8');
    }

    const publicResult = runNodeTestFile(tmpDir, 'test/public.test.mjs', timeoutMs);
    let hiddenResult = { passed: false, exitCode: null, output: 'SKIPPED' };
    if (runHidden) {
      fs.copyFileSync(task.hiddenTestPath, path.join(tmpDir, 'test', 'hidden.test.mjs'));
      hiddenResult = runNodeTestFile(tmpDir, 'test/hidden.test.mjs', timeoutMs);
    }

    return {
      publicPassed: publicResult.passed,
      hiddenPassed: hiddenResult.passed,
      taskPassed: publicResult.passed && hiddenResult.passed,
      publicOutput: publicResult.output,
      hiddenOutput: hiddenResult.output,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function verifyAllTaskCalibrations() {
  const tasks = loadBuildV1Tasks();
  const report = [];
  for (const task of tasks) {
    const targetRel = task.targetFiles[0];
    const starter = evaluateCandidateFiles(task, {}, { runHidden: true });
    const reference = evaluateCandidateFiles(
      task,
      { [targetRel]: fs.readFileSync(task.refPath, 'utf8') },
      { runHidden: true }
    );
    const naive = evaluateCandidateFiles(
      task,
      { [targetRel]: fs.readFileSync(task.naivePath, 'utf8') },
      { runHidden: true }
    );
    report.push({
      id: task.id,
      isNormalControl: Boolean(task.isNormalControl),
      starterPublicPassed: starter.publicPassed,
      referencePublicPassed: reference.publicPassed,
      referenceHiddenPassed: reference.hiddenPassed,
      naivePublicPassed: naive.publicPassed,
      naiveHiddenPassed: naive.hiddenPassed,
      calibrationOk:
        !starter.publicPassed &&
        reference.publicPassed &&
        reference.hiddenPassed &&
        naive.publicPassed &&
        !naive.hiddenPassed,
    });
  }
  return report;
}

export function assertNoHiddenLeakage(task, userPrompt) {
  const hiddenSrc = fs.readFileSync(task.hiddenTestPath, 'utf8');
  const forbiddenMarkers = ['hidden:', 'hidden.test.mjs', 'calibration/'];
  for (const m of forbiddenMarkers) {
    if (userPrompt.includes(m)) {
      throw new Error(`Hidden leakage detected in ${task.id} prompt: contains "${m}"`);
    }
  }
  if (/normal\s+control|control\s+task|rule\s*coverage/i.test(userPrompt)) {
    throw new Error(`Benchmark meta-label leaked into ${task.id} prompt`);
  }
  for (const match of hiddenSrc.matchAll(/test\(\s*['"]([^'"]+)['"]/g)) {
    const title = match[1];
    if (userPrompt.includes(title)) {
      throw new Error(`Hidden test title leaked into ${task.id} prompt: "${title}"`);
    }
  }
}

export function buildDryRunPlan({ requireBundleLock = false } = {}) {
  const lock = assertBuildV1LockValid({ requireBundleLock });
  const skillS = fs.readFileSync(path.join(BUILD_V1_DIR, 'skill_agent_build.md'), 'utf8');
  const skillG = fs.readFileSync(path.join(BUILD_V1_DIR, 'skill_generic_control.md'), 'utf8');
  const tasks = loadBuildV1Tasks();

  const items = [];
  for (const task of tasks) {
    const userPrompt = buildV1TaskUserPrompt({
      taskTitle: task.title,
      requestMarkdown: task.requestMarkdown,
      targetFiles: task.targetFiles,
      workspaceFiles: task.workspaceFiles,
    });
    assertNoHiddenLeakage(task, userPrompt);

    const sysA = buildV1SystemPrompt({ arm: 'A', skillS, skillG }).map((b) => b.text).join('\n\n');
    const sysG = buildV1SystemPrompt({ arm: 'G', skillS, skillG }).map((b) => b.text).join('\n\n');
    const sysS = buildV1SystemPrompt({ arm: 'S', skillS, skillG }).map((b) => b.text).join('\n\n');

    items.push({
      id: task.id,
      domain: task.domain,
      ruleCoverage: task.ruleCoverage,
      isNormalControl: Boolean(task.isNormalControl),
      userPromptChars: userPrompt.length,
      sysChars: { A: sysA.length, G: sysG.length, S: sysS.length },
      userPrompt,
      systemPrompts: { A: sysA, G: sysG, S: sysS },
      task,
    });
  }
  return { lock, items };
}

export function evaluatePhase4AGates({ resultsByArm, costByArm }) {
  const countPass = (arr) => (arr || []).filter((r) => r.taskPassed).length;
  const passA = countPass(resultsByArm.A);
  const totalTasks = (resultsByArm.A || []).length;

  // Hard Ceiling Rule: Base >= 4/5 -> STOP IMMEDIATELY (do not run G/S, do not replace tasks)
  if (passA >= 4) {
    return {
      decision: 'STOP_CEILING_EFFECT',
      passA,
      passG: null,
      passS: null,
      reasons: [`Base (A) achieved ${passA}/${totalTasks} (>= 4/5): ceiling effect reached. Stop immediately without replacing tasks.`],
    };
  }

  const passG = countPass(resultsByArm.G);
  const passS = countPass(resultsByArm.S);
  const sPublicRegressions = (resultsByArm.S || []).filter((r) => !r.publicPassed).length;
  const sNormalPassed = (resultsByArm.S || [])
    .filter((r) => r.isNormalControl)
    .every((r) => r.taskPassed);
  const costRatioSvsA =
    costByArm?.A > 0 ? Number((costByArm.S / costByArm.A).toFixed(3)) : null;

  const checks = {
    noCeiling: passA <= 3,
    sOverall: passS >= 4,
    sBeatsA: passS - passA >= 2,
    sBeatsG: passS - passG >= 2,
    zeroRegressionsAndNormalControl: sPublicRegressions === 0 && sNormalPassed,
    costWithinBound: costRatioSvsA !== null && costRatioSvsA <= 1.5,
  };

  const failedReasons = [];
  if (!checks.sOverall) failedReasons.push(`S pass count ${passS}/${totalTasks} < 4/5`);
  if (!checks.sBeatsA) failedReasons.push(`S - A = ${passS - passA} < +2`);
  if (!checks.sBeatsG) failedReasons.push(`S - G = ${passS - passG} < +2`);
  if (!checks.zeroRegressionsAndNormalControl) {
    failedReasons.push(`S publicRegressions=${sPublicRegressions}, normalControlPassed=${sNormalPassed}`);
  }
  if (!checks.costWithinBound) failedReasons.push(`S/A cost ratio ${costRatioSvsA} > 1.5`);

  const allPass = Object.values(checks).every(Boolean);
  return {
    decision: allPass ? 'GO_TO_PHASE_4B_UNSEEN' : 'NO_GO_PILOT_STOP',
    passA,
    passG,
    passS,
    costRatioSvsA,
    checks,
    reasons: allPass
      ? ['All 6 pre-registered Go criteria passed on Phase 4A pilot (still exploratory; unlocks independent Phase 4B).']
      : failedReasons,
  };
}

async function runSingleArmTask({
  item,
  arm,
  model,
  budgetGuard,
  stageCapUsd,
  globalCapUsd,
  runDir,
  callClaudeImpl = callClaude,
}) {
  const systemPrompt = item.systemPrompts[arm];
  let userPrompt = item.userPrompt;
  let totalCostUsd = 0;
  let totalLatencyMs = 0;
  let turnsUsed = 0;
  let parsedValid = null;
  let lastError = null;
  let evalRes = { publicPassed: false, hiddenPassed: false, taskPassed: false, publicOutput: '', hiddenOutput: '' };
  const artifactsDir = path.join(runDir, 'artifacts');
  ensureDir(artifactsDir);

  for (let turn = 1; turn <= 2; turn++) {
    turnsUsed = turn;
    const res = await callClaudeImpl({
      systemPrompt,
      userPrompt,
      model,
      maxTokens: BUILD_V1_MAX_TOKENS,
      temperature: 0,
      taskLabel: `build-v1:${item.id}:${arm}:t${turn}`,
      budgetLimitUsd: stageCapUsd,
      budgetGuard,
      budgetScope: 'phase4a_build_v1',
      globalBudgetScope: 'phase4a_global',
      globalBudgetLimitUsd: globalCapUsd,
    });
    totalCostUsd += Number(res.costUsd || 0);
    totalLatencyMs += Number(res.latencyMs || 0);

    let extracted = null;
    try {
      extracted = extractJsonObject(res.text);
    } catch (e) {
      lastError = `JSON_PARSE_ERROR:${e.message}`;
      writeJson(path.join(artifactsDir, `${item.id}__${arm}__t${turn}.json`), {
        id: item.id,
        arm,
        turn,
        error: lastError,
        stopReason: res.stopReason || null,
        usage: res.usage || null,
        costUsd: res.costUsd || 0,
        rawText: res.text,
      });
      break;
    }
    const checked = validateBuildV1Response(extracted, item.task.targetFiles);
    if (!checked.valid) {
      lastError = checked.error;
      writeJson(path.join(artifactsDir, `${item.id}__${arm}__t${turn}.json`), {
        id: item.id,
        arm,
        turn,
        error: lastError,
        stopReason: res.stopReason || null,
        usage: res.usage || null,
        costUsd: res.costUsd || 0,
        rawText: res.text,
      });
      break;
    }
    parsedValid = checked;
    lastError = null;

    evalRes = evaluateCandidateFiles(item.task, checked.files, { runHidden: false });
    if (evalRes.publicPassed || turn === 2) {
      evalRes = evaluateCandidateFiles(item.task, checked.files, { runHidden: true });
      writeJson(path.join(artifactsDir, `${item.id}__${arm}__t${turn}.json`), {
        id: item.id,
        arm,
        turn,
        error: null,
        stopReason: res.stopReason || null,
        usage: res.usage || null,
        costUsd: res.costUsd || 0,
        parsed: checked,
        evalRes,
        rawText: res.text,
      });
      break;
    }

    writeJson(path.join(artifactsDir, `${item.id}__${arm}__t${turn}.json`), {
      id: item.id,
      arm,
      turn,
      error: 'PUBLIC_TEST_FAILED_RETRYING',
      stopReason: res.stopReason || null,
      usage: res.usage || null,
      costUsd: res.costUsd || 0,
      parsed: checked,
      evalRes,
      rawText: res.text,
    });

    userPrompt = [
      item.userPrompt,
      '',
      '## Previous Attempt Output (Summary)',
      checked.summary,
      '',
      buildV1RepairUserPrompt({ publicTestOutput: evalRes.publicOutput }),
    ].join('\n');
  }

  return {
    id: item.id,
    arm,
    isNormalControl: item.isNormalControl,
    ruleCoverage: item.ruleCoverage,
    turnsUsed,
    formatValid: Boolean(parsedValid),
    error: lastError,
    publicPassed: Boolean(parsedValid) && evalRes.publicPassed,
    hiddenPassed: Boolean(parsedValid) && evalRes.hiddenPassed,
    taskPassed: Boolean(parsedValid) && evalRes.taskPassed,
    costUsd: Number(totalCostUsd.toFixed(5)),
    latencyMs: totalLatencyMs,
    summary: parsedValid?.summary || null,
    unverifiedRisks: parsedValid?.unverified_risks || [],
  };
}

export async function runPhase4APilot({
  live = false,
  runId = 'pilot_v1',
  stageCapUsd = BUILD_V1_DEFAULT_CAP_USD,
  globalCapUsd = BUILD_V1_DEFAULT_CAP_USD,
  model = BUILD_V1_DEFAULT_MODEL,
  callClaudeImpl = callClaude,
  budgetDbPath = BUILD_V1_BUDGET_DB_PATH,
  runDirOverride = null,
  writeCanonicalSummary = true,
  requireBundleLock = true,
  skipCalibration = false,
} = {}) {
  const plan = buildDryRunPlan({ requireBundleLock: live && requireBundleLock });
  const calibrations = skipCalibration ? [] : verifyAllTaskCalibrations();
  if (!skipCalibration && !calibrations.every((c) => c.calibrationOk)) {
    throw new Error(`Calibration failed:\n${JSON.stringify(calibrations, null, 2)}`);
  }

  if (!live) {
    return {
      mode: 'dry-run',
      lockVerified: true,
      parity: plan.lock.parity,
      calibrations,
      taskPrompts: plan.items.map((x) => ({
        id: x.id,
        domain: x.domain,
        ruleCoverage: x.ruleCoverage,
        isNormalControl: x.isNormalControl,
        userPromptChars: x.userPromptChars,
        sysChars: x.sysChars,
      })),
    };
  }

  const validatedStageCap = validatePhase4ACap(stageCapUsd, 'stageCapUsd');
  const validatedGlobalCap = validatePhase4ACap(globalCapUsd, 'globalCapUsd');
  const runDir = runDirOverride || path.join(BUILD_V1_RUNS_DIR, runId);
  ensureDir(runDir);
  const budgetGuard = new SqliteBudgetGuard(budgetDbPath);

  try {
    const resultsByArm = { A: [], G: [], S: [] };

    // Step A: Run Base (A) on T1 first (cost calibration using protocol's 30% repair multiplier = 1.30x)
    const firstA = await runSingleArmTask({
      item: plan.items[0],
      arm: 'A',
      model,
      budgetGuard,
      stageCapUsd: validatedStageCap,
      globalCapUsd: validatedGlobalCap,
      runDir,
      callClaudeImpl,
    });
    resultsByArm.A.push(firstA);
    const projected15Usd = projectPilotCostUsd(firstA.costUsd, 15);
    if (projected15Usd > validatedStageCap) {
      const abortReport = {
        runId,
        decision: 'ABORT_PROJECTED_COST_EXCEEDS_CAP',
        firstCallUsd: firstA.costUsd,
        projectionMultiplier: BUILD_V1_REPAIR_PROJECTION_MULTIPLIER,
        projected15Usd,
        stageCapUsd: validatedStageCap,
        resultsByArm,
      };
      writeJson(path.join(runDir, 'summary.json'), abortReport);
      return abortReport;
    }

    // Step B: Remaining Base (A) tasks T2..T5
    for (const item of plan.items.slice(1)) {
      resultsByArm.A.push(
        await runSingleArmTask({
          item,
          arm: 'A',
          model,
          budgetGuard,
          stageCapUsd: validatedStageCap,
          globalCapUsd: validatedGlobalCap,
          runDir,
          callClaudeImpl,
        })
      );
    }

    // Hard Ceiling Gate: Base >= 4/5 -> STOP IMMEDIATELY
    const passA = resultsByArm.A.filter((r) => r.taskPassed).length;
    if (passA >= 4) {
      const costByArm = { A: Number(resultsByArm.A.reduce((s, r) => s + r.costUsd, 0).toFixed(4)), G: 0, S: 0 };
      const gate = evaluatePhase4AGates({ resultsByArm, costByArm });
      const summary = { runId, model, stageCapUsd: validatedStageCap, costByArm, gate, resultsByArm };
      writeJson(path.join(runDir, 'summary.json'), summary);
      if (writeCanonicalSummary) writeJson(path.join(BUILD_V1_DIR, 'phase4a_summary.json'), summary);
      return summary;
    }

    // Step C: Stage 2 — run G and S across ALL 5 tasks (identical 5-task denominator)
    for (const arm of ['G', 'S']) {
      for (const item of plan.items) {
        resultsByArm[arm].push(
          await runSingleArmTask({
            item,
            arm,
            model,
            budgetGuard,
            stageCapUsd: validatedStageCap,
            globalCapUsd: validatedGlobalCap,
            runDir,
            callClaudeImpl,
          })
        );
      }
    }

    const costByArm = {
      A: Number(resultsByArm.A.reduce((s, r) => s + r.costUsd, 0).toFixed(4)),
      G: Number(resultsByArm.G.reduce((s, r) => s + r.costUsd, 0).toFixed(4)),
      S: Number(resultsByArm.S.reduce((s, r) => s + r.costUsd, 0).toFixed(4)),
    };
    const gate = evaluatePhase4AGates({ resultsByArm, costByArm });
    const summary = { runId, model, stageCapUsd: validatedStageCap, costByArm, gate, resultsByArm };
    writeJson(path.join(runDir, 'summary.json'), summary);
    if (writeCanonicalSummary) writeJson(path.join(BUILD_V1_DIR, 'phase4a_summary.json'), summary);
    return summary;
  } finally {
    budgetGuard.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  const live = Boolean(args.live);
  const stageCapUsd = args['stage-cap'] !== undefined ? Number(args['stage-cap']) : BUILD_V1_DEFAULT_CAP_USD;
  if (live) {
    validatePhase4ACap(stageCapUsd, 'stageCapUsd');
  }
  const res = await runPhase4APilot({
    live,
    runId: args['run-id'] || 'pilot_v1',
    stageCapUsd,
    globalCapUsd: stageCapUsd,
  });
  console.log(JSON.stringify(res, null, 2));
}
