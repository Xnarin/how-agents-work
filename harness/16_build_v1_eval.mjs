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
export const BUILD_V1_DOCKER_IMAGE = 'node:24-alpine';

export const SANDBOX_BACKENDS = Object.freeze({
  DOCKER: 'docker',
  UNSHARE: 'unshare',
  NODE_INPROC: 'node-inproc',
});

const SANDBOX_NET_GUARD_FILENAME = '_sandbox_net_guard.mjs';
const SANDBOX_NET_GUARD_SOURCE = `import Module, { registerHooks } from 'node:module';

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

const BLOCKED_BINDINGS = new Set([
  'tcp_wrap', 'udp_wrap', 'tls_wrap', 'cares_wrap', 'http_parser', 'pipe_wrap', 'inspector', 'process_wrap', 'spawn_sync',
]);

function netErr(detail) {
  const err = new Error('Sandbox policy blocks network/privileged access: ' + detail);
  err.code = 'ERR_NETWORK_DENIED';
  return err;
}

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (BLOCKED_MODULES.has(specifier)) {
      throw netErr(specifier);
    }
    return nextResolve(specifier, context);
  },
});

const origLoad = Module._load;
Module._load = function guardedLoad(request, parent, isMain) {
  if (BLOCKED_MODULES.has(request)) {
    throw netErr(request);
  }
  return origLoad.apply(this, arguments);
};

if (typeof process.getBuiltinModule === 'function') {
  const origGet = process.getBuiltinModule.bind(process);
  Object.defineProperty(process, 'getBuiltinModule', {
    value(id) {
      if (BLOCKED_MODULES.has(id)) {
        throw netErr(id);
      }
      return origGet(id);
    },
    writable: false,
    configurable: false,
  });
}

if (typeof process.binding === 'function') {
  const origBinding = process.binding.bind(process);
  Object.defineProperty(process, 'binding', {
    value(name) {
      if (BLOCKED_BINDINGS.has(name)) {
        throw netErr('binding:' + name);
      }
      return origBinding(name);
    },
    writable: false,
    configurable: false,
  });
}

Object.defineProperty(globalThis, 'fetch', {
  value: async () => {
    throw netErr('fetch');
  },
  writable: false,
  configurable: false,
});

if ('WebSocket' in globalThis) {
  Object.defineProperty(globalThis, 'WebSocket', {
    value: class BlockedWebSocket {
      constructor() {
        throw netErr('WebSocket');
      }
    },
    writable: false,
    configurable: false,
  });
}
`;

/**
 * Strict CLI flag parser so `--live false` or `--live=false` is NEVER treated as truthy.
 */
export function parseLiveFlag(raw) {
  if (raw === undefined || raw === false || raw === 'false' || raw === '0') {
    return false;
  }
  if (raw === true || raw === 'true' || raw === '1') {
    return true;
  }
  throw new RangeError(`INVALID_LIVE_FLAG: expected boolean true/false, received ${JSON.stringify(raw)}`);
}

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

export function buildSandboxCommand({ backend, cwd, testRelPath, dockerImage = BUILD_V1_DOCKER_IMAGE }) {
  const guardPath = path.join(cwd, SANDBOX_NET_GUARD_FILENAME);
  const guardUrl = pathToFileURL(guardPath).href;
  const nodeBaseArgs = [
    '--permission',
    '--no-addons',
    '--no-experimental-websocket',
    '--disallow-code-generation-from-strings',
    '--test-isolation=none',
  ];

  if (backend === SANDBOX_BACKENDS.DOCKER) {
    return {
      command: 'docker',
      args: [
        'run',
        '--rm',
        '--network=none',
        '--read-only',
        '--cap-drop=ALL',
        '--security-opt=no-new-privileges',
        '--pids-limit=64',
        '--memory=256m',
        '--tmpfs',
        '/tmp:rw,noexec,nosuid,size=32m',
        '-v',
        `${cwd}:/work:ro`,
        '-w',
        '/work',
        dockerImage,
        'node',
        ...nodeBaseArgs,
        '--allow-fs-read=/work',
        '--import',
        `file:///work/${SANDBOX_NET_GUARD_FILENAME}`,
        '--test',
        testRelPath,
      ],
      osNetworkIsolated: true,
    };
  }

  if (backend === SANDBOX_BACKENDS.UNSHARE) {
    return {
      command: 'unshare',
      args: [
        '-r',
        '-n',
        '--',
        process.execPath,
        ...nodeBaseArgs,
        `--allow-fs-read=${cwd}`,
        '--import',
        guardUrl,
        '--test',
        testRelPath,
      ],
      osNetworkIsolated: true,
    };
  }

  if (backend === SANDBOX_BACKENDS.NODE_INPROC) {
    return {
      command: process.execPath,
      args: [
        ...nodeBaseArgs,
        `--allow-fs-read=${cwd}`,
        '--import',
        guardUrl,
        '--test',
        testRelPath,
      ],
      osNetworkIsolated: false,
    };
  }

  throw new RangeError(`UNKNOWN_SANDBOX_BACKEND: ${backend}`);
}

export function probeOsSandboxCapabilities({ dockerImage = BUILD_V1_DOCKER_IMAGE } = {}) {
  let dockerAvailable = false;
  let dockerImagePresent = false;
  let unshareAvailable = false;

  try {
    execFileSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 4000,
    });
    dockerAvailable = true;
    try {
      execFileSync('docker', ['image', 'inspect', dockerImage], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 4000,
      });
      dockerImagePresent = true;
    } catch {
      dockerImagePresent = false;
    }
  } catch {
    dockerAvailable = false;
  }

  if (process.platform === 'linux') {
    try {
      execFileSync('unshare', ['-r', '-n', '--', 'true'], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 3000,
      });
      unshareAvailable = true;
    } catch {
      unshareAvailable = false;
    }
  }

  return { dockerAvailable, dockerImagePresent, unshareAvailable };
}

/**
 * Resolves sandbox isolation backend.
 * For untrusted live LLM code (`forUntrustedLive = true`), OS/container network isolation
 * (`docker --network=none` or Linux `unshare -r -n`) is REQUIRED fail-closed by default.
 */
export function resolveSandboxBackend({
  sandboxMode = 'auto',
  forUntrustedLive = false,
  capabilities = null,
} = {}) {
  if (sandboxMode === 'node-inproc-unsafe') {
    return {
      backend: SANDBOX_BACKENDS.NODE_INPROC,
      osNetworkIsolated: false,
      explicitUnsafeOverride: true,
    };
  }
  if (sandboxMode === SANDBOX_BACKENDS.NODE_INPROC) {
    if (forUntrustedLive) {
      throw new Error(
        'OS_NETWORK_ISOLATION_REQUIRED: node-inproc relies on in-process hooks and is disallowed for untrusted live code unless explicitly overridden with --sandbox-mode node-inproc-unsafe inside a pre-isolated OS sandbox.'
      );
    }
    return { backend: SANDBOX_BACKENDS.NODE_INPROC, osNetworkIsolated: false, explicitUnsafeOverride: false };
  }

  const caps = capabilities || probeOsSandboxCapabilities();
  if (sandboxMode === SANDBOX_BACKENDS.DOCKER) {
    if (!caps.dockerAvailable || !caps.dockerImagePresent) {
      throw new Error(
        `OS_NETWORK_ISOLATION_UNAVAILABLE: docker backend requested but dockerAvailable=${caps.dockerAvailable}, dockerImagePresent=${caps.dockerImagePresent} (${BUILD_V1_DOCKER_IMAGE}).`
      );
    }
    return { backend: SANDBOX_BACKENDS.DOCKER, osNetworkIsolated: true, explicitUnsafeOverride: false };
  }

  if (sandboxMode === SANDBOX_BACKENDS.UNSHARE) {
    if (!caps.unshareAvailable) {
      throw new Error('OS_NETWORK_ISOLATION_UNAVAILABLE: Linux unshare -r -n is not available on this host.');
    }
    return { backend: SANDBOX_BACKENDS.UNSHARE, osNetworkIsolated: true, explicitUnsafeOverride: false };
  }

  if (sandboxMode === 'auto') {
    if (caps.dockerAvailable && caps.dockerImagePresent) {
      return { backend: SANDBOX_BACKENDS.DOCKER, osNetworkIsolated: true, explicitUnsafeOverride: false };
    }
    if (caps.unshareAvailable) {
      return { backend: SANDBOX_BACKENDS.UNSHARE, osNetworkIsolated: true, explicitUnsafeOverride: false };
    }
    if (forUntrustedLive) {
      throw new Error(
        `OS_NETWORK_ISOLATION_UNAVAILABLE: Live evaluation of untrusted LLM code requires OS/container network isolation (docker --network=none with ${BUILD_V1_DOCKER_IMAGE} or Linux unshare -r -n). Neither is available on this host. Start Docker Desktop (and pull ${BUILD_V1_DOCKER_IMAGE}), run on Linux with unshare, or if already inside an OS-isolated container pass --sandbox-mode node-inproc-unsafe explicitly.`
      );
    }
    return { backend: SANDBOX_BACKENDS.NODE_INPROC, osNetworkIsolated: false, explicitUnsafeOverride: false };
  }

  throw new RangeError(`UNKNOWN_SANDBOX_MODE: ${sandboxMode}`);
}

function runNodeTestFile(cwd, testRelPath, { timeoutMs = 10_000, sandboxBackend = SANDBOX_BACKENDS.NODE_INPROC } = {}) {
  const guardPath = path.join(cwd, SANDBOX_NET_GUARD_FILENAME);
  if (!fs.existsSync(guardPath)) {
    fs.writeFileSync(guardPath, SANDBOX_NET_GUARD_SOURCE, 'utf8');
  }
  const sandboxEnv = buildIsolatedSandboxEnv(cwd);
  const spec = buildSandboxCommand({ backend: sandboxBackend, cwd, testRelPath });

  try {
    const stdout = execFileSync(spec.command, spec.args, {
      cwd,
      env: sandboxEnv,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { passed: true, exitCode: 0, output: stdout, backend: sandboxBackend, osNetworkIsolated: spec.osNetworkIsolated };
  } catch (err) {
    const combined = `${err.stdout || ''}\n${err.stderr || ''}`.trim();
    return {
      passed: false,
      exitCode: typeof err.status === 'number' ? err.status : 1,
      output: combined || err.message,
      backend: sandboxBackend,
      osNetworkIsolated: spec.osNetworkIsolated,
    };
  }
}

export function evaluateCandidateFiles(
  task,
  candidateFiles,
  { runHidden = true, timeoutMs = 10_000, sandboxBackend = SANDBOX_BACKENDS.NODE_INPROC } = {}
) {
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

    const publicResult = runNodeTestFile(tmpDir, 'test/public.test.mjs', { timeoutMs, sandboxBackend });
    let hiddenResult = { passed: false, exitCode: null, output: 'SKIPPED' };
    if (runHidden) {
      fs.copyFileSync(task.hiddenTestPath, path.join(tmpDir, 'test', 'hidden.test.mjs'));
      hiddenResult = runNodeTestFile(tmpDir, 'test/hidden.test.mjs', { timeoutMs, sandboxBackend });
    }

    return {
      publicPassed: publicResult.passed,
      hiddenPassed: hiddenResult.passed,
      taskPassed: publicResult.passed && hiddenResult.passed,
      publicOutput: publicResult.output,
      hiddenOutput: hiddenResult.output,
      sandboxBackend,
      osNetworkIsolated: publicResult.osNetworkIsolated,
    };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function verifyAllTaskCalibrations({ sandboxBackend = SANDBOX_BACKENDS.NODE_INPROC } = {}) {
  const tasks = loadBuildV1Tasks();
  const report = [];
  for (const task of tasks) {
    const targetRel = task.targetFiles[0];
    const starter = evaluateCandidateFiles(task, {}, { runHidden: true, sandboxBackend });
    const reference = evaluateCandidateFiles(
      task,
      { [targetRel]: fs.readFileSync(task.refPath, 'utf8') },
      { runHidden: true, sandboxBackend }
    );
    const naive = evaluateCandidateFiles(
      task,
      { [targetRel]: fs.readFileSync(task.naivePath, 'utf8') },
      { runHidden: true, sandboxBackend }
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

/**
 * Evaluates pre-registered Phase 4A Go/No-Go & Hard Ceiling gates.
 * IMPORTANT: Compares exact unrounded `rawCostS <= rawCostA * 1.5` BEFORE rounding for display.
 */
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

  const rawCostA = Number(costByArm?.A);
  const rawCostS = Number(costByArm?.S);
  const hasValidCost = Number.isFinite(rawCostA) && rawCostA > 0 && Number.isFinite(rawCostS) && rawCostS >= 0;
  // Exact unrounded comparison in integer nanodollars (2 * S <= 3 * A) to avoid both ratio rounding and IEEE-754 0.3*1.5 drift
  const toNanoUsd = (usd) => BigInt(Math.round(usd * 1e9));
  const costWithinBound = hasValidCost && 2n * toNanoUsd(rawCostS) <= 3n * toNanoUsd(rawCostA);
  const costRatioSvsADisplay = hasValidCost ? Number((rawCostS / rawCostA).toFixed(4)) : null;

  const checks = {
    noCeiling: passA <= 3,
    sOverall: passS >= 4,
    sBeatsA: passS - passA >= 2,
    sBeatsG: passS - passG >= 2,
    zeroRegressionsAndNormalControl: sPublicRegressions === 0 && sNormalPassed,
    costWithinBound,
  };

  const failedReasons = [];
  if (!checks.sOverall) failedReasons.push(`S pass count ${passS}/${totalTasks} < 4/5`);
  if (!checks.sBeatsA) failedReasons.push(`S - A = ${passS - passA} < +2`);
  if (!checks.sBeatsG) failedReasons.push(`S - G = ${passS - passG} < +2`);
  if (!checks.zeroRegressionsAndNormalControl) {
    failedReasons.push(`S publicRegressions=${sPublicRegressions}, normalControlPassed=${sNormalPassed}`);
  }
  if (!checks.costWithinBound) {
    failedReasons.push(
      `Unrounded S cost ($${rawCostS}) exceeds 1.5x A cost ($${rawCostA} * 1.5 = $${rawCostA * 1.5}; ratio=${costRatioSvsADisplay})`
    );
  }

  const allPass = Object.values(checks).every(Boolean);
  return {
    decision: allPass ? 'GO_TO_PHASE_4B_UNSEEN' : 'NO_GO_PILOT_STOP',
    passA,
    passG,
    passS,
    rawCostA: hasValidCost ? rawCostA : null,
    rawCostS: hasValidCost ? rawCostS : null,
    costRatioSvsA: costRatioSvsADisplay,
    checks,
    reasons: allPass
      ? ['All 6 pre-registered Go criteria passed on Phase 4A pilot (still exploratory; unlocks independent Phase 4B).']
      : failedReasons,
  };
}

export function buildLockAuditDisclosure(lock) {
  return {
    initialLockCommit: lock?.originalSkillLockedBeforeTasksCommit || '06d4162',
    preservedInitialLockFile: lock?.preservedInitialLockFile || 'evals/build_v1/skill_lock_v1_06d4162.json',
    currentLockSchema: lock?.schemaVersion || 'build-v1-lock-2',
    gV2RelockedAfterTaskAuthoring: true,
    disclosureNote:
      'S (skill_agent_build.md), skill_provenance.json, protocol.md, and prompt_templates.mjs remained byte-identical to initial pre-task lock 06d4162. G (skill_generic_control.md) v2 was redesigned and relocked AFTER T1-T5 task authoring (prior to any live API calls) to replace a v1 control that paraphrased S agent-runtime contracts.',
  };
}

export function renderPhase4AReportMarkdown(summary) {
  const disc = summary.lockAuditDisclosure || buildLockAuditDisclosure(null);
  const g = summary.gate || {};
  const sb = summary.sandbox || {};
  const lines = [
    `# Phase 4A — Build-Time Implementation Guard Pilot Report (\`${summary.runId}\`)`,
    '',
    `> **Decision:** \`${g.decision || summary.decision}\`  `,
    `> **Model / Backend:** \`${summary.model || BUILD_V1_DEFAULT_MODEL}\` · \`backend: api\` (SQLite budget-enforced, hard cap \`$${Number(summary.stageCapUsd || 2).toFixed(2)}\`)  `,
    `> **Sandbox Isolation:** \`${sb.backend || 'unknown'}\` (\`osNetworkIsolated=${Boolean(sb.osNetworkIsolated)}\`, \`explicitUnsafeOverride=${Boolean(sb.explicitUnsafeOverride)}\`)  `,
    `> **Lock & Relock Disclosure:** ${disc.disclosureNote} (Initial lock preserved at \`${disc.preservedInitialLockFile}\`.)`,
    '',
    '## Headline Results',
    '',
    `| Arm | Task PASS | Raw Total Cost (USD) |`,
    `|---|---:|---:|`,
    `| \`A\` (Base) | \`${g.passA ?? '—'}/5\` | \`$${summary.costByArm?.A ?? 0}\` |`,
    `| \`G\` (Generic v2 — relocked post-task-authoring) | \`${g.passG ?? '—'}/5\` | \`$${summary.costByArm?.G ?? 0}\` |`,
    `| \`S\` (Agent Build — frozen at \`06d4162\` pre-task) | \`${g.passS ?? '—'}/5\` | \`$${summary.costByArm?.S ?? 0}\` |`,
    '',
    `- **Unrounded Cost Bound Check (\`rawCostS <= 1.5 * rawCostA\`):** \`${g.checks?.costWithinBound ?? 'N/A'}\` (display ratio: \`${g.costRatioSvsA ?? 'N/A'}×\`)`,
    ...(g.reasons || []).map((r) => `- ${r}`),
    '',
  ];
  return lines.join('\n');
}

async function runSingleArmTask({
  item,
  arm,
  model,
  budgetGuard,
  stageCapUsd,
  globalCapUsd,
  runDir,
  sandboxBackend,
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
    // Always pin backend: 'api' so LLM_BACKEND=claude-cli in environment can NEVER bypass SQLite budget accounting.
    const res = await callClaudeImpl({
      systemPrompt,
      userPrompt,
      model,
      backend: 'api',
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

    evalRes = evaluateCandidateFiles(item.task, checked.files, { runHidden: false, sandboxBackend });
    if (evalRes.publicPassed || turn === 2) {
      evalRes = evaluateCandidateFiles(item.task, checked.files, { runHidden: true, sandboxBackend });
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
    costUsd: totalCostUsd,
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
  sandboxMode = 'auto',
  sandboxCapabilities = null,
  callClaudeImpl = callClaude,
  budgetDbPath = BUILD_V1_BUDGET_DB_PATH,
  runDirOverride = null,
  writeCanonicalSummary = true,
  requireBundleLock = true,
  skipCalibration = false,
} = {}) {
  const isLive = parseLiveFlag(live);
  const plan = buildDryRunPlan({ requireBundleLock: isLive && requireBundleLock });
  const sandbox = resolveSandboxBackend({
    sandboxMode,
    forUntrustedLive: isLive,
    capabilities: sandboxCapabilities,
  });

  const calibrations = skipCalibration ? [] : verifyAllTaskCalibrations({ sandboxBackend: sandbox.backend });
  if (!skipCalibration && !calibrations.every((c) => c.calibrationOk)) {
    throw new Error(`Calibration failed:\n${JSON.stringify(calibrations, null, 2)}`);
  }

  const lockAuditDisclosure = buildLockAuditDisclosure(plan.lock);

  if (!isLive) {
    return {
      mode: 'dry-run',
      lockVerified: true,
      sandbox,
      lockAuditDisclosure,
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
      sandboxBackend: sandbox.backend,
      callClaudeImpl,
    });
    resultsByArm.A.push(firstA);
    const projected15Usd = projectPilotCostUsd(firstA.costUsd, 15);
    if (projected15Usd > validatedStageCap) {
      const abortReport = {
        runId,
        model,
        sandbox,
        lockAuditDisclosure,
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
          sandboxBackend: sandbox.backend,
          callClaudeImpl,
        })
      );
    }

    // Hard Ceiling Gate: Base >= 4/5 -> STOP IMMEDIATELY
    const passA = resultsByArm.A.filter((r) => r.taskPassed).length;
    if (passA >= 4) {
      const costByArm = { A: resultsByArm.A.reduce((s, r) => s + r.costUsd, 0), G: 0, S: 0 };
      const gate = evaluatePhase4AGates({ resultsByArm, costByArm });
      const summary = {
        runId,
        model,
        stageCapUsd: validatedStageCap,
        sandbox,
        lockAuditDisclosure,
        costByArm,
        gate,
        resultsByArm,
      };
      writeJson(path.join(runDir, 'summary.json'), summary);
      fs.writeFileSync(path.join(runDir, 'report.md'), renderPhase4AReportMarkdown(summary), 'utf8');
      if (writeCanonicalSummary) {
        writeJson(path.join(BUILD_V1_DIR, 'phase4a_summary.json'), summary);
        fs.writeFileSync(path.join(BUILD_V1_DIR, 'phase4a_report.md'), renderPhase4AReportMarkdown(summary), 'utf8');
      }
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
            sandboxBackend: sandbox.backend,
            callClaudeImpl,
          })
        );
      }
    }

    // Preserve exact unrounded sums for gate evaluation (never pre-round before 1.5x check)
    const costByArm = {
      A: resultsByArm.A.reduce((s, r) => s + r.costUsd, 0),
      G: resultsByArm.G.reduce((s, r) => s + r.costUsd, 0),
      S: resultsByArm.S.reduce((s, r) => s + r.costUsd, 0),
    };
    const gate = evaluatePhase4AGates({ resultsByArm, costByArm });
    const summary = {
      runId,
      model,
      stageCapUsd: validatedStageCap,
      sandbox,
      lockAuditDisclosure,
      costByArm,
      gate,
      resultsByArm,
    };
    writeJson(path.join(runDir, 'summary.json'), summary);
    fs.writeFileSync(path.join(runDir, 'report.md'), renderPhase4AReportMarkdown(summary), 'utf8');
    if (writeCanonicalSummary) {
      writeJson(path.join(BUILD_V1_DIR, 'phase4a_summary.json'), summary);
      fs.writeFileSync(path.join(BUILD_V1_DIR, 'phase4a_report.md'), renderPhase4AReportMarkdown(summary), 'utf8');
    }
    return summary;
  } finally {
    budgetGuard.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  const live = parseLiveFlag(args.live);
  const stageCapUsd = args['stage-cap'] !== undefined ? Number(args['stage-cap']) : BUILD_V1_DEFAULT_CAP_USD;
  const sandboxMode = args['sandbox-mode'] || 'auto';
  if (live) {
    validatePhase4ACap(stageCapUsd, 'stageCapUsd');
  }
  const res = await runPhase4APilot({
    live,
    runId: args['run-id'] || 'pilot_v1',
    stageCapUsd,
    globalCapUsd: stageCapUsd,
    sandboxMode,
  });
  console.log(JSON.stringify(res, null, 2));
}
