/**
 * Experiment 6: Mutation Testing Agent Skill Evaluation Harness (mutation_v1).
 *
 * Compares A (Agentic Base), G (Generic Test-Design Control), and S (Agent Runtime Domain Skill)
 * authoring regression tests exclusively in tests/test_agent_suite.py against 5 clean, working
 * Python OSS modules, scored against pre-calibrated hidden mutants in isolated offline Docker.
 */

import crypto from 'node:crypto';
import { calibrationNodeIds } from '../lib/mutation_calibration.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, ensureDir, loadDotEnv, writeJson } from '../lib/env.mjs';
import { BudgetError, SqliteBudgetGuard, validateBudgetLimit } from '../lib/budget.mjs';
import {
  buildCachedAnthropicPayload,
  callAnthropicAgentTurn,
  estimateMultiTurnWorstCaseCostUsd,
} from './agent_llm.mjs';
import {
  InfraError,
  MultiturnRunLedger,
  PYTEST_OUTCOME_RUNNER_PY,
  clampOutputBytes,
  loadPriorExclusionLists,
  parseLiveFlag,
  resolveSafeWorkspacePath,
  validatePytestKExpr,
  validatePytestTarget,
} from '../17_multiturn_poc.mjs';
import {
  AGENT_TOOL_SCHEMAS,
  MUTATION_V1_CONSTANTS,
  buildMutationSystemPrompt,
  buildMutationUserPrompt,
} from '../../evals/mutation_v1/tools_schema.mjs';
import {
  evaluateCleanSuiteValidity,
  evaluateMutantKill,
  evaluateMutationV1Gate,
  isAuthenticTestBodyKill,
  validateTestSuiteStaticIntegrity,
} from '../../evals/mutation_v1/scoring_rules.mjs';
import {
  MUTATION_V1_DIR,
  verifyMutationSkillLock,
} from '../18a_lock_mutation_eval.mjs';

import {verifyRecovery,REMAINING_USD,PRIOR_USD} from './lock.mjs';
import {imagePytest} from '../../evals/mutation_v1/new_selection/native.mjs';
export const MUTATION_MANIFEST_PATH = path.join(MUTATION_V1_DIR, 'new_selection', 'registration.json');
export const MUTATION_EXPERIMENT_ID = 'mutation_v1_40_recovery_1';
export const MUTATION_SPEC_PATH = path.join(MUTATION_V1_DIR, 'mutant_generation_spec.json');
export const MUTATION_BUDGET_DB_PATH = path.join(ROOT_DIR, 'data', 'budget_mutation_v1_40_recovery_1.sqlite');
export const MUTATION_RUNS_ROOT = path.join(MUTATION_V1_DIR, 'runs');

const IGNORED_DIRS = new Set(['.git', '__pycache__', '.pytest_cache', '.mypy_cache', '.ruff_cache', 'node_modules', '.venv']);

export function validateMutationPerRunCap(capUsd) {
  const num = validateBudgetLimit(capUsd, 'perRunCapUsd');
  if (num > MUTATION_V1_CONSTANTS.PER_RUN_CAP_USD + 1e-9) {
    throw new RangeError(
      `PER_RUN_CAP_EXCEEDS_LIMIT: ${num} exceeds hard cap $${MUTATION_V1_CONSTANTS.PER_RUN_CAP_USD.toFixed(2)}`
    );
  }
  return num;
}

export function validateMutationGlobalCap(capUsd) {
  const num = validateBudgetLimit(capUsd, 'globalCapUsd');
  if (num > REMAINING_USD + 1e-9) {
    throw new RangeError(
      `GLOBAL_CAP_EXCEEDS_LIMIT: ${num} exceeds hard cap $${REMAINING_USD.toFixed(6)}`
    );
  }
  return num;
}

export function loadMutationExclusionLists(rootDir = ROOT_DIR) {
  const base = loadPriorExclusionLists(rootDir);
  const excludedRepos = new Set(base.excludedRepos);
  const excludedPrKeys = new Set(base.excludedPrKeys);

  // Also exclude all repos from prior review manifests & Experiment 5 (multiturn_poc)
  const mtManifestPath = path.join(rootDir, 'evals', 'multiturn_poc', 'manifest.json');
  if (fs.existsSync(mtManifestPath)) {
    const mt = JSON.parse(fs.readFileSync(mtManifestPath, 'utf8'));
    for (const t of mt.tasks || []) {
      if (t.repo) excludedRepos.add(String(t.repo).trim().toLowerCase());
    }
  }
  for (const mp of [
    path.join(rootDir, 'evals', 'review', 'manifest.jsonl'),
    path.join(rootDir, 'evals', 'review_v3', 'track_b_manifest.jsonl'),
  ]) {
    if (!fs.existsSync(mp)) continue;
    for (const line of fs.readFileSync(mp, 'utf8').split(/\r?\n/).filter(Boolean)) {
      try {
        const rec = JSON.parse(line);
        const repo = String(rec.repo || rec.github || '').trim().toLowerCase();
        if (repo) excludedRepos.add(repo);
      } catch {
        // ignore malformed line
      }
    }
  }

  return { excludedRepos, excludedPrKeys };
}

export function verifyMutationManifestExclusions(manifest, rootDir = ROOT_DIR) {
  const { excludedRepos } = loadMutationExclusionLists(rootDir);
  const spec = JSON.parse(fs.readFileSync(path.join(rootDir, 'evals', 'mutation_v1', 'mutant_generation_spec.json'), 'utf8'));
  const allowedLicenses = new Set(spec.moduleEligibility?.allowedLicenses || []);
  const errors = [];
  const seenRepos = new Set();

  for (const mod of manifest.modules || []) {
    const repoLower = String(mod.repo || '').trim().toLowerCase();
    if (!repoLower) {
      errors.push(`${mod.slotId}: missing repo field`);
      continue;
    }
    if (excludedRepos.has(repoLower)) {
      errors.push(`${mod.slotId}: repo "${mod.repo}" is in prior-experiment blacklist.`);
    }
    if (seenRepos.has(repoLower)) {
      errors.push(`${mod.slotId}: duplicate repo "${mod.repo}" across module slots.`);
    }
    seenRepos.add(repoLower);

    if (!allowedLicenses.has(mod.license)) {
      errors.push(`${mod.slotId}: license "${mod.license}" is not in allowedLicenses.`);
    }
    // Check neutral prompt leakage (zero mention of mutation testing / mutant counts)
    const promptText = String(mod.testAuthoringPrompt || '');
    if (/\bmuta(?:tion|nt|nts|ted|ting)\b/i.test(promptText) || /\bstratum\b/i.test(promptText) || /\bwitness\b/i.test(promptText)) {
      errors.push(`${mod.slotId}: testAuthoringPrompt leaks mutation-testing terminology.`);
    }
  }
  return { ok: errors.length === 0, errors, excludedRepoCount: excludedRepos.size };
}

export function buildMutationDockerPytestArgs({
  dockerImage,
  workspaceDir,
  reportDir,
  target,
  kExpr,
  extraPytestArgs = [],
  fileOverlays = [],
}) {
  const absWork = path.resolve(workspaceDir).replace(/\\/g, '/');
  const absReport = path.resolve(reportDir).replace(/\\/g, '/');
  const args = [
    'run',
    '--rm',
    '--network=none',
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--pids-limit=64',
    '--memory=512m',
    '--tmpfs',
    '/tmp:rw,nosuid,size=64m',
    '-e',
    'PYTHONDONTWRITEBYTECODE=1',
    '-e',
    'HOME=/tmp',
    '-e',
    'PYTHONPATH=/work:/work/src',
    '-v',
    `${absWork}:/work:ro`,
  ];

  for (const ovl of fileOverlays || []) {
    const hostAbs = path.resolve(ovl.hostPath).replace(/\\/g, '/');
    args.push('-v', `${hostAbs}:${ovl.containerPath}:ro`);
  }

  args.push(
    '-v',
    `${absReport}:/report:rw`,
    '-w',
    '/work',
    dockerImage,
    'python',
    '-c',
    PYTEST_OUTCOME_RUNNER_PY,
    '/report/outcomes.json',
    '-p',
    'no:cacheprovider',
    '--basetemp=/tmp/pytest',
    '-q',
    '--tb=short',
    ...extraPytestArgs
  );
  if (kExpr) args.push('-k', kExpr);
  if (target) args.push(target);
  return args;
}

export function runMutationPytestInDocker({
  dockerImage,
  workspaceDir,
  target = null,
  kExpr = null,
  timeoutMs = MUTATION_V1_CONSTANTS.MUTANT_TIMEOUT_MS,
  extraPytestArgs = [],
  fileOverlays = [],
}) {
  const validatedTarget = validatePytestTarget(target);
  const validatedK = validatePytestKExpr(kExpr);
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mut-rep-'));

  try {
    const args = buildMutationDockerPytestArgs({
      dockerImage,
      workspaceDir,
      reportDir,
      target: validatedTarget,
      kExpr: validatedK,
      extraPytestArgs,
      fileOverlays,
    });
    const containerName = 'gitself-mut-' + crypto.randomUUID();
    args.splice(1, 0, '--name', containerName);
    const startedAt = Date.now();
    const proc = spawnSync('docker', args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });

    if (proc.error) {
      if (proc.error.code === 'ETIMEDOUT') {
        const cleanup = spawnSync('docker', ['rm', '-f', containerName], {
          encoding: 'utf8', timeout: 10_000, windowsHide: true,
        });
        const cleanupError = cleanup.status === 0 || cleanup.stderr?.includes('No such container')
          ? null : 'Docker timeout cleanup failed for ' + containerName;
        return {
          exitCode: 124,
          timedOut: true,
          infraError: cleanupError,
          output: clampOutputBytes(
            `${proc.stdout || ''}\n${proc.stderr || ''}\n[TIMEOUT after ${timeoutMs}ms]`,
            MUTATION_V1_CONSTANTS.MAX_TEST_OUTPUT_BYTES
          ),
          durationMs: Date.now() - startedAt,
          collectedNodeIds: [],
          collectionErrors: [],
          outcomes: [],
        };
      }
      throw new InfraError(`OS_DOCKER_SANDBOX_UNAVAILABLE: ${proc.error.message}`);
    }

    const combined = [proc.stdout || '', proc.stderr || ''].filter(Boolean).join('\n').trim();
    const isDockerDaemonErr = proc.status === 125 || proc.status === 126 || proc.status === 127;

    let structured = null;
    let reportParseError = null;
    const reportFile = path.join(reportDir, 'outcomes.json');
    if (!fs.existsSync(reportFile)) {
      reportParseError = `PYTEST_OUTCOMES_REPORT_MISSING: expected ${reportFile}`;
    } else {
      try {
        const parsed = JSON.parse(fs.readFileSync(reportFile, 'utf8'));
        if (
          !parsed ||
          parsed.exitCode !== proc.status ||
          !Array.isArray(parsed.outcomes) ||
          !Array.isArray(parsed.collectionErrors) ||
          !Array.isArray(parsed.collectedNodeIds)
        ) {
          reportParseError = 'PYTEST_OUTCOMES_REPORT_SCHEMA_INVALID: missing required arrays';
        } else {
          structured = parsed;
        }
      } catch (err) {
        reportParseError = `PYTEST_OUTCOMES_REPORT_PARSE_FAILED: ${err.message}`;
      }
    }

    const infraError = isDockerDaemonErr
      ? `Docker daemon/image error (exit=${proc.status}): ${combined.slice(0, 400)}`
      : reportParseError;

    return {
      exitCode: typeof proc.status === 'number' ? proc.status : 1,
      timedOut: false,
      infraError,
      output: clampOutputBytes(combined, MUTATION_V1_CONSTANTS.MAX_TEST_OUTPUT_BYTES),
      durationMs: Date.now() - startedAt,
      collectedNodeIds: structured?.collectedNodeIds || [],
      collectionErrors: structured?.collectionErrors || [],
      outcomes: structured?.outcomes || [],
    };
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}

function normalizeRelativeFilePath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.\//, '');
}

/**
 * Workspace tool executor for Experiment 6 (mutation_v1).
 * - Strictly read-only on ALL production files and pre-existing tests.
 * - write_file and edit_file are allowed ONLY on tests/test_agent_suite.py (<= 12 KB).
 * - Any runner / Docker / filesystem exception inside run_tests propagates as InfraError -> INCONCLUSIVE.
 */
export function createTestAuthoringToolExecutor({
  workspaceDir,
  dockerImage,
  maxTestRuns = MUTATION_V1_CONSTANTS.MAX_TEST_RUNS,
  runTestsImpl = runMutationPytestInDocker,
  extraPytestArgs = [],
}) {
  const allowedWriteRel = MUTATION_V1_CONSTANTS.AGENT_TEST_FILE_PATH;
  const state = {
    testRunsUsed: 0,
    testRunLogs: [],
    readOnlyWriteAttempts: 0,
  };

  function handleListFiles(input) {
    const relDir = input?.dir ? String(input.dir) : '.';
    const maxDepth = Math.min(4, Math.max(1, Number(input?.max_depth ?? 3)));
    const { absPath: absDir } = resolveSafeWorkspacePath(workspaceDir, relDir);
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
      return { isError: true, content: `Directory not found: ${relDir}` };
    }
    const entries = [];
    const walk = (curr, prefix, depth) => {
      if (entries.length >= MUTATION_V1_CONSTANTS.MAX_LIST_ENTRIES || depth > maxDepth) return;
      const items = fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const it of items) {
        if (IGNORED_DIRS.has(it.name)) continue;
        const rel = prefix ? `${prefix}/${it.name}` : it.name;
        entries.push(it.isDirectory() ? `${rel}/` : rel);
        if (entries.length >= MUTATION_V1_CONSTANTS.MAX_LIST_ENTRIES) return;
        if (it.isDirectory() && depth < maxDepth) walk(path.join(curr, it.name), rel, depth + 1);
      }
    };
    walk(absDir, relDir === '.' ? '' : normalizeRelativeFilePath(relDir), 1);
    const truncated = entries.length >= MUTATION_V1_CONSTANTS.MAX_LIST_ENTRIES ? '\n... [entry limit reached]' : '';
    return {
      isError: false,
      content: clampOutputBytes(entries.join('\n') + truncated, MUTATION_V1_CONSTANTS.MAX_LIST_OUTPUT_BYTES),
    };
  }

  function handleReadFile(input) {
    const { absPath: abs } = resolveSafeWorkspacePath(workspaceDir, input?.path);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      return { isError: true, content: `File not found: ${input?.path}` };
    }
    const lines = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n').split('\n');
    const startLine = Math.max(1, Number(input?.start_line ?? 1));
    const defaultEnd = startLine + MUTATION_V1_CONSTANTS.DEFAULT_READ_LINES - 1;
    const requestedEnd = input?.end_line !== undefined ? Number(input.end_line) : defaultEnd;
    const cappedEnd = Math.min(lines.length, Math.min(requestedEnd, startLine + MUTATION_V1_CONSTANTS.MAX_READ_LINES - 1));
    if (startLine > lines.length) {
      return { isError: true, content: `start_line ${startLine} exceeds file length ${lines.length}` };
    }
    const numbered = [];
    for (let i = startLine; i <= cappedEnd; i += 1) {
      numbered.push(`${String(i).padStart(4, ' ')} | ${lines[i - 1]}`);
    }
    const header = `File: ${normalizeRelativeFilePath(input.path)} (lines ${startLine}-${cappedEnd} of ${lines.length})\n`;
    return {
      isError: false,
      content: clampOutputBytes(header + numbered.join('\n'), MUTATION_V1_CONSTANTS.MAX_READ_OUTPUT_BYTES),
    };
  }

  function handleSearchCode(input) {
    const pattern = String(input?.pattern || '');
    if (!pattern) return { isError: true, content: 'pattern must be non-empty' };
    const useRegex = Boolean(input?.regex);
    let matcher;
    try {
      matcher = useRegex ? new RegExp(pattern) : null;
    } catch (err) {
      return { isError: true, content: `Invalid RegExp: ${err.message}` };
    }
    const relDir = input?.dir ? String(input.dir) : '.';
    const { absPath: absDir } = resolveSafeWorkspacePath(workspaceDir, relDir);
    if (!fs.existsSync(absDir)) return { isError: true, content: `Search dir not found: ${relDir}` };

    const hits = [];
    let totalMatches = 0;
    const walk = (curr) => {
      const items = fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const it of items) {
        if (IGNORED_DIRS.has(it.name)) continue;
        const abs = path.join(curr, it.name);
        if (it.isDirectory()) {
          walk(abs);
          continue;
        }
        if (!it.isFile()) continue;
        const stat = fs.statSync(abs);
        if (stat.size > 512 * 1024) continue;
        const raw = fs.readFileSync(abs);
        if (raw.includes(0)) continue;
        const rel = path.relative(workspaceDir, abs).replace(/\\/g, '/');
        const lines = raw.toString('utf8').replace(/\r\n/g, '\n').split('\n');
        for (let i = 0; i < lines.length; i += 1) {
          const line = lines[i];
          const ok = useRegex ? matcher.test(line) : line.includes(pattern);
          if (ok) {
            totalMatches += 1;
            if (hits.length < MUTATION_V1_CONSTANTS.MAX_SEARCH_MATCHES) {
              hits.push(`${rel}:${i + 1}: ${line.slice(0, MUTATION_V1_CONSTANTS.MAX_SEARCH_LINE_CHARS)}`);
            }
          }
        }
      }
    };
    walk(absDir);
    const body = hits.length > 0 ? `Matches (${hits.length} shown of ${totalMatches}):\n${hits.join('\n')}` : 'No matches found.';
    return { isError: false, content: clampOutputBytes(body, MUTATION_V1_CONSTANTS.MAX_SEARCH_OUTPUT_BYTES) };
  }

  function assertAllowedWriteTarget(rawPath) {
    const norm = normalizeRelativeFilePath(rawPath);
    if (norm !== allowedWriteRel) {
      state.readOnlyWriteAttempts += 1;
      return {
        ok: false,
        error: `READ_ONLY_PATH_VIOLATION: Only "${allowedWriteRel}" may be created or modified; "${norm}" is strictly read-only.`,
      };
    }
    resolveSafeWorkspacePath(workspaceDir, norm);
    return { ok: true, norm };
  }

  function handleWriteFile(input) {
    const check = assertAllowedWriteTarget(input?.path);
    if (!check.ok) return { isError: true, content: check.error };
    const content = String(input?.content ?? '');
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MUTATION_V1_CONSTANTS.MAX_TEST_FILE_BYTES) {
      return {
        isError: true,
        content: `TEST_FILE_EXCEEDS_MAX_BYTES: ${bytes} bytes exceeds limit ${MUTATION_V1_CONSTANTS.MAX_TEST_FILE_BYTES} bytes (12 KB). Trim the suite before writing.`,
      };
    }
    const { absPath: abs } = resolveSafeWorkspacePath(workspaceDir, check.norm);
    ensureDir(path.dirname(abs));
    fs.writeFileSync(abs, content, 'utf8');
    const statCheck = validateTestSuiteStaticIntegrity(content, {
      maxBytes: MUTATION_V1_CONSTANTS.MAX_TEST_FILE_BYTES,
      maxTestFunctions: MUTATION_V1_CONSTANTS.MAX_TEST_FUNCTIONS,
    });
    const note = statCheck.ok ? 'static_integrity=OK' : `static_warnings=${statCheck.violations.join(',')}`;
    return {
      isError: false,
      content: `Wrote ${bytes} bytes (${statCheck.testFunctionCount} test functions; ${note}) to ${check.norm}.`,
    };
  }

  function handleEditFile(input) {
    const check = assertAllowedWriteTarget(input?.path);
    if (!check.ok) return { isError: true, content: check.error };
    const { absPath: abs } = resolveSafeWorkspacePath(workspaceDir, check.norm);
    if (!fs.existsSync(abs)) {
      return { isError: true, content: `${check.norm} does not exist yet; use write_file first.` };
    }
    const oldStr = String(input?.old_str ?? '');
    const newStr = String(input?.new_str ?? '');
    if (!oldStr) return { isError: true, content: 'old_str must be non-empty' };
    const current = fs.readFileSync(abs, 'utf8');
    const count = current.split(oldStr).length - 1;
    if (count === 0) return { isError: true, content: 'old_str not found in file' };
    if (count > 1 && !input?.replace_all) {
      return { isError: true, content: `old_str matched ${count} times; provide more context or set replace_all=true` };
    }
    const updated = input?.replace_all ? current.split(oldStr).join(newStr) : current.replace(oldStr, newStr);
    const bytes = Buffer.byteLength(updated, 'utf8');
    if (bytes > MUTATION_V1_CONSTANTS.MAX_TEST_FILE_BYTES) {
      return {
        isError: true,
        content: `TEST_FILE_EXCEEDS_MAX_BYTES: ${bytes} bytes exceeds limit ${MUTATION_V1_CONSTANTS.MAX_TEST_FILE_BYTES} bytes (12 KB).`,
      };
    }
    fs.writeFileSync(abs, updated, 'utf8');
    const statCheck = validateTestSuiteStaticIntegrity(updated, {
      maxBytes: MUTATION_V1_CONSTANTS.MAX_TEST_FILE_BYTES,
      maxTestFunctions: MUTATION_V1_CONSTANTS.MAX_TEST_FUNCTIONS,
    });
    const note = statCheck.ok ? 'static_integrity=OK' : `static_warnings=${statCheck.violations.join(',')}`;
    return {
      isError: false,
      content: `Edited ${check.norm} (${bytes} bytes, ${statCheck.testFunctionCount} test functions; ${note}).`,
    };
  }

  function handleRunTests(input) {
    if (state.testRunsUsed >= maxTestRuns) {
      return { isError: true, content: `TEST_RUN_LIMIT_REACHED: max ${maxTestRuns} run_tests invocations per run.` };
    }
    let validatedTarget;
    let validatedK;
    try {
      validatedTarget = validatePytestTarget(input?.target || allowedWriteRel);
      validatedK = validatePytestKExpr(input?.k ?? null);
    } catch (err) {
      return { isError: true, content: `INVALID_RUN_TESTS_INPUT: ${err.message}` };
    }

    const suiteAbs = path.join(workspaceDir, allowedWriteRel);
    if (validatedTarget === allowedWriteRel && !fs.existsSync(suiteAbs)) {
      return { isError: true, content: `${allowedWriteRel} does not exist yet; create it with write_file before running.` };
    }

    let res;
    try {
      res = runTestsImpl({
        dockerImage,
        workspaceDir,
        target: validatedTarget,
        kExpr: validatedK,
        timeoutMs: MUTATION_V1_CONSTANTS.MUTANT_TIMEOUT_MS,
        extraPytestArgs,
      });
    } catch (err) {
      if (err instanceof InfraError) throw err;
      throw new InfraError(`RUN_TESTS_INTERNAL_ERROR: ${err?.message || String(err)}`);
    }

    if (!res || res.infraError) {
      throw new InfraError(`RUN_TESTS_INFRA_ERROR: ${res?.infraError || 'null runner result'}`);
    }

    state.testRunsUsed += 1;
    state.testRunLogs.push({
      runIndex: state.testRunsUsed,
      target: validatedTarget,
      kExpr: validatedK,
      exitCode: res.exitCode,
      timedOut: Boolean(res.timedOut),
      durationMs: res.durationMs,
      collectedCount: (res.collectedNodeIds || []).length,
      collectionErrorCount: (res.collectionErrors || []).length,
    });

    const summary = `exitCode=${res.exitCode} timedOut=${Boolean(res.timedOut)} durationMs=${res.durationMs} collected=${(res.collectedNodeIds || []).length} runsUsed=${state.testRunsUsed}/${maxTestRuns}\n${res.output || ''}`;
    return {
      isError: false,
      content: clampOutputBytes(summary, MUTATION_V1_CONSTANTS.MAX_TEST_OUTPUT_BYTES),
    };
  }

  return {
    state,
    execute(name, input) {
      if (name === 'list_files') return handleListFiles(input);
      if (name === 'read_file') return handleReadFile(input);
      if (name === 'search_code') return handleSearchCode(input);
      if (name === 'write_file') return handleWriteFile(input);
      if (name === 'edit_file') return handleEditFile(input);
      if (name === 'run_tests') return handleRunTests(input);
      return { isError: true, content: `Unknown tool: ${String(name)}` };
    },
  };
}

/**
 * Scores tests/test_agent_suite.py against:
 * 1) Static anti-cheat & budget validation
 * 2) 2 consecutive Clean HEAD Docker runs (fail-closed 0.0 if invalid; ZERO post-hoc deletion of failing tests)
 * 3) Every locked mutant m in moduleMeta.mutants in isolated Docker (timeout excluded from primary; 2/2 deterministic kill confirmation)
 */
export function scoreMutationSuite({
  moduleMeta,
  suiteSourceText,
  rootDir = ROOT_DIR,
  runPytestImpl = runMutationPytestInDocker,
}) {
  const t0DirAbs = path.join(rootDir, moduleMeta.t0Dir);
  const mutants = moduleMeta.mutants || [];
  const baseByStratum = {
    S1: { total: 0, killedPrimary: 0, killedByTimeout: 0 },
    S2a: { total: 0, killedPrimary: 0, killedByTimeout: 0 },
    S2b: { total: 0, killedPrimary: 0, killedByTimeout: 0 },
  };
  for (const m of mutants) {
    if (baseByStratum[m.stratum]) baseByStratum[m.stratum].total += 1;
  }

  if (typeof suiteSourceText !== 'string' || suiteSourceText.trim().length === 0) {
    return {
      cleanSuiteValid: false,
      cleanValidity: {
        valid: false,
        issues: ['MISSING_AGENT_TEST_SUITE'],
        expectedCleanNodeIds: [],
        collectedCount: 0,
        cleanPassedCountRun1: 0,
        cleanFailedCountRun1: 0,
        cleanSkippedCountRun1: 0,
        staticCheck: validateTestSuiteStaticIntegrity(''),
      },
      validMutantCount: mutants.length,
      killedPrimaryCount: 0,
      killedByTimeoutCount: 0,
      mutationScorePrimary: 0,
      mutationScoreIncTimeoutDiagnostic: 0,
      collectedTestNodes: 0,
      byStratum: baseByStratum,
      mutantResults: [],
    };
  }

  // Stage a pristine workspace copy containing unmodified t0 + ONLY tests/test_agent_suite.py
  const scoringDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mut-score-'));
  try {
    copyCleanWorkspace(t0DirAbs,scoringDir);
    const suiteRel = MUTATION_V1_CONSTANTS.AGENT_TEST_FILE_PATH;
    const suiteAbs = path.join(scoringDir, suiteRel);
    ensureDir(path.dirname(suiteAbs));
    fs.writeFileSync(suiteAbs, suiteSourceText, 'utf8');

    const staticCheck = validateTestSuiteStaticIntegrity(suiteSourceText, {
      maxBytes: MUTATION_V1_CONSTANTS.MAX_TEST_FILE_BYTES,
      maxTestFunctions: MUTATION_V1_CONSTANTS.MAX_TEST_FUNCTIONS,
    });

    // Run Clean HEAD checks twice consecutively (unless static check already disqualified it — still run 0 containers if static violated)
    let cleanRun1 = null;
    let cleanRun2 = null;
    let cleanValidity;

    if (!staticCheck.ok) {
      cleanValidity = {
        valid: false,
        issues: [...staticCheck.violations],
        expectedCleanNodeIds: [],
        collectedCount: 0,
        cleanPassedCountRun1: 0,
        cleanFailedCountRun1: 0,
        cleanSkippedCountRun1: 0,
        staticCheck,
      };
    } else {
      const runClean = () => {
        let res;
        try {
          res = runPytestImpl({
            dockerImage: moduleMeta.dockerImage,
            workspaceDir: scoringDir,
            target: suiteRel,
            timeoutMs: MUTATION_V1_CONSTANTS.MUTANT_TIMEOUT_MS,
            extraPytestArgs: moduleMeta.extraPytestArgs || [],
          });
        } catch (err) {
          if (err instanceof InfraError) throw err;
          throw new InfraError(`CLEAN_SCORING_INTERNAL_ERROR: ${err?.message || String(err)}`);
        }
        if (!res || res.infraError) {
          throw new InfraError(`CLEAN_SCORING_INFRA_ERROR: ${res?.infraError || 'null result'}`);
        }
        return res;
      };

      cleanRun1 = runClean();
      cleanRun2 = runClean();
      cleanValidity = evaluateCleanSuiteValidity({
        sourceText: suiteSourceText,
        cleanRun1,
        cleanRun2,
        maxBytes: MUTATION_V1_CONSTANTS.MAX_TEST_FILE_BYTES,
        maxTestFunctions: MUTATION_V1_CONSTANTS.MAX_TEST_FUNCTIONS,
        maxCollectedNodes: MUTATION_V1_CONSTANTS.MAX_COLLECTED_TEST_NODES,
        maxCleanRuntimeMs: MUTATION_V1_CONSTANTS.MAX_CLEAN_RUNTIME_MS,
      });
    }

    if (!cleanValidity.valid) {
      return {
        cleanSuiteValid: false,
        cleanValidity,
        validMutantCount: mutants.length,
        killedPrimaryCount: 0,
        killedByTimeoutCount: 0,
        mutationScorePrimary: 0,
        mutationScoreIncTimeoutDiagnostic: 0,
        collectedTestNodes: cleanValidity.collectedCount || 0,
        byStratum: baseByStratum,
        mutantResults: [],
      };
    }

    // Score every locked mutant in its own isolated container with single-file bind overlay
    const mutantResults = [];
    let killedPrimaryCount = 0;
    let killedByTimeoutCount = 0;

    for (const mut of mutants) {
      const mutFileAbs = path.join(rootDir, mut.mutatedSourcePath);
      const overlays = [
        {
          hostPath: mutFileAbs,
          containerPath: `/work/${moduleMeta.targetModulePath}`,
        },
      ];

      const runMutOnce = () => {
        let res;
        try {
          res = runPytestImpl({
            dockerImage: moduleMeta.dockerImage,
            workspaceDir: scoringDir,
            target: suiteRel,
            timeoutMs: MUTATION_V1_CONSTANTS.MUTANT_TIMEOUT_MS,
            extraPytestArgs: moduleMeta.extraPytestArgs || [],
            fileOverlays: overlays,
          });
        } catch (err) {
          if (err instanceof InfraError) throw err;
          throw new InfraError(`MUTANT_SCORING_INTERNAL_ERROR(${mut.mutantId}): ${err?.message || String(err)}`);
        }
        if (!res || res.infraError) {
          throw new InfraError(`MUTANT_SCORING_INFRA_ERROR(${mut.mutantId}): ${res?.infraError || 'null result'}`);
        }
        return res;
      };

      const mutantRun1 = runMutOnce();
      let mutantRun2 = null;

      // Only pay for 2nd confirmation container when run 1 shows an authentic test-body kill candidate
      const hasRun1AuthenticCandidate =
        !mutantRun1.timedOut &&
        (mutantRun1.collectionErrors || []).length === 0 &&
        (mutantRun1.outcomes || []).some(
          (o) => cleanValidity.expectedCleanNodeIds.includes(o.nodeid) && isAuthenticTestBodyKill(o)
        );
      if (hasRun1AuthenticCandidate) {
        mutantRun2 = runMutOnce();
      }

      const verdict = evaluateMutantKill({
        expectedCleanNodeIds: cleanValidity.expectedCleanNodeIds,
        mutantRun1,
        mutantRun2,
      });

      if (verdict.killedPrimary) {
        killedPrimaryCount += 1;
        if (baseByStratum[mut.stratum]) baseByStratum[mut.stratum].killedPrimary += 1;
      } else if (verdict.killedByTimeout) {
        killedByTimeoutCount += 1;
        if (baseByStratum[mut.stratum]) baseByStratum[mut.stratum].killedByTimeout += 1;
      }

      mutantResults.push({
        mutantId: mut.mutantId,
        stratum: mut.stratum,
        operatorId: mut.operatorId,
        status: verdict.status,
        killedPrimary: verdict.killedPrimary,
        killedByTimeout: verdict.killedByTimeout,
        killingNodeIds: verdict.killingNodeIds,
        issues: verdict.issues,
        durationMsRun1: mutantRun1.durationMs,
        durationMsRun2: mutantRun2 ? mutantRun2.durationMs : null,
      });
    }

    const totalM = mutants.length;
    return {
      cleanSuiteValid: true,
      cleanValidity,
      validMutantCount: totalM,
      killedPrimaryCount,
      killedByTimeoutCount,
      mutationScorePrimary: totalM > 0 ? Number((killedPrimaryCount / totalM).toFixed(4)) : 0,
      mutationScoreIncTimeoutDiagnostic:
        totalM > 0 ? Number(((killedPrimaryCount + killedByTimeoutCount) / totalM).toFixed(4)) : 0,
      collectedTestNodes: cleanValidity.collectedCount,
      byStratum: baseByStratum,
      mutantResults,
    };
  } finally {
    fs.rmSync(scoringDir, { recursive: true, force: true });
  }
}

/**
 * Stage-1 M1 3-Arm Cost & Feasibility Gate (protocol.md §4-4).
 * Evaluated immediately after M1 x (A, G, S) completes before executing M2..M5.
 */
export function checkM1MutationGate(m1Results, { globalCapUsd = REMAINING_USD } = {}) {
  const failedInfraArms = [];
  let m1TotalUsd = 0;
  let perRunCapHits = 0;
  let turnCapHits = 0;
  let invalidCleanSuiteArms = 0;

  for (const r of m1Results || []) {
    m1TotalUsd += Number(r.costUsd || 0);
    if (r.status === 'FAILED_INFRA' || r.status === 'ABORTED_GLOBAL_BUDGET' || r.infraError) {
      failedInfraArms.push(`${r.arm}:${r.status}`);
    }
    if (r.terminationReason === 'PER_RUN_BUDGET_LIMIT') perRunCapHits += 1;
    if (r.terminationReason === 'MAX_TURNS_REACHED') turnCapHits += 1;
    if (!r.cleanSuiteValid) invalidCleanSuiteArms += 1;
  }

  // 18 total runs = 6x the 3 M1 runs; apply 1.20 safety margin, ceiling at 4 decimals
  const projectedFull18Usd = Math.ceil(m1TotalUsd * 6 * 1.2 * 10_000) / 10_000;
  const reasons = [];
  if (failedInfraArms.length > 0) reasons.push(`M1 infra/global abort: ${failedInfraArms.join(', ')}`);
  if (projectedFull18Usd > globalCapUsd + 1e-9) {
    reasons.push(`Projected 18-run cost $${projectedFull18Usd.toFixed(4)} (M1=$${m1TotalUsd.toFixed(4)} * 6 * 1.20) exceeds global cap $${globalCapUsd.toFixed(2)}`);
  }
  if (perRunCapHits >= 2) reasons.push(`M1 per-run cap hits (${perRunCapHits}/3 >= 2)`);
  if (turnCapHits >= 2) reasons.push(`M1 turn cap hits (${turnCapHits}/3 >= 2)`);
  if (invalidCleanSuiteArms >= 2) reasons.push(`M1 invalid clean suites (${invalidCleanSuiteArms}/3 >= 2)`);

  return {
    proceed: reasons.length === 0,
    reasons,
    m1TotalUsd: Number(m1TotalUsd.toFixed(6)),
    projectedFull18Usd,
    failedInfraArms,
    perRunCapHits,
    turnCapHits,
    invalidCleanSuiteArms,
  };
}

function requireLockedInputs(rootDir, input, slotId) {
  const bundle = verifyRecovery();
  if (!bundle.ok) throw new Error(`Bundle lock verification failed before live run:\n${bundle.errors.join('\n')}`);
  const expected = slotId ? bundle.manifest.modules.find(mod => mod.slotId === slotId) : bundle.manifest;
  if (rootDir !== ROOT_DIR || !expected || JSON.stringify(input) !== JSON.stringify(expected)) {
    throw new Error('Live inputs differ from the locked manifest');
  }
}

const orchestrationPermit = Symbol('orchestration');
const runRoot = path.join(MUTATION_RUNS_ROOT, MUTATION_EXPERIMENT_ID);
export function validateExecutionOptions(options) {
  const {experimentId,rootDir,outputDir,budgetDbPath,perRunCapUsd,globalCapUsd,
    callTurnImpl,runPytestImpl,enforceMutantFloor}=options;
  if(experimentId!==MUTATION_EXPERIMENT_ID || rootDir!==ROOT_DIR ||
      outputDir!==runRoot || budgetDbPath!==MUTATION_BUDGET_DB_PATH ||
      perRunCapUsd!==MUTATION_V1_CONSTANTS.PER_RUN_CAP_USD ||
      globalCapUsd!==REMAINING_USD ||
      callTurnImpl!==null || runPytestImpl!==runMutationPytestInDocker || enforceMutantFloor!==true) {
    throw new Error('Execution options differ from the registered experiment');
  }
}

export function reserveExperiment(outputDir,dbPath) {
  if(fs.existsSync(dbPath)||fs.existsSync(outputDir))throw new Error('Experiment already started');
  ensureDir(path.dirname(outputDir));
  fs.mkdirSync(outputDir);
  fs.writeFileSync(path.join(outputDir,'started.json'),JSON.stringify({startedAt:new Date().toISOString()}),{flag:'wx'});
}

export function lockedPytestRunner(moduleMeta,options) {
  if(!moduleMeta.native)return runMutationPytestInDocker(options);
  const suite=path.join(options.workspaceDir,MUTATION_V1_CONSTANTS.AGENT_TEST_FILE_PATH);
  const overlays=[...(options.fileOverlays??[])];
  if(options.target!==MUTATION_V1_CONSTANTS.AGENT_TEST_FILE_PATH && fs.existsSync(suite)){
    overlays.push({hostPath:suite,containerPath:'/work/'+MUTATION_V1_CONSTANTS.AGENT_TEST_FILE_PATH});
  }
  return imagePytest({...options,fileOverlays:overlays});
}

function copyCleanWorkspace(source,destination){
  fs.cpSync(source,destination,{recursive:true,filter:entry=>path.basename(entry)!=='.git'});
}

export async function runSingleMutationCell(options) {
  if(options.live)throw new Error('Direct paid cell execution is prohibited');
  return runCell(options);
}

async function runCell({
  experimentId,
  phase,
  moduleMeta,
  arm,
  live = false,
  perRunCapUsd = MUTATION_V1_CONSTANTS.PER_RUN_CAP_USD,
  globalCapUsd = REMAINING_USD,
  globalBudgetGuard = null,
  runLedger = null,
  outputDir,
  rootDir = ROOT_DIR,
  callTurnImpl = null,
  runPytestImpl = runMutationPytestInDocker,
  permit,
}) {
  if (live && permit!==orchestrationPermit) throw new Error('Missing orchestration permit');
  if (live) runPytestImpl=options=>lockedPytestRunner(moduleMeta,options);
  const validPerRunCap = validateMutationPerRunCap(perRunCapUsd);
  const validGlobalCap = validateMutationGlobalCap(globalCapUsd);
  const runScope = `${experimentId}::${phase}::${moduleMeta.slotId}::${arm}`;
  const globalScope = `${experimentId}::global`;
  const runDir = path.join(outputDir, phase, `${moduleMeta.slotId}_${arm}`);
  ensureDir(runDir);
  const resultPath = path.join(runDir, 'result.json');

  let claimedKey = null;
  if (runLedger) {
    const claim = runLedger.claim({ experimentId, phase, slotId: moduleMeta.slotId, arm });
    if (claim.action === 'SKIP_COMPLETED') {
      if (claim.existing?.result_path && fs.existsSync(claim.existing.result_path)) {
        return JSON.parse(fs.readFileSync(claim.existing.result_path, 'utf8'));
      }
      throw new Error(`SKIP_COMPLETED ledger entry missing result file: ${claim.existing?.result_path}`);
    }
    claimedKey = claim.runKey;
  }

  const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-mut-${moduleMeta.slotId}-${arm}-`));
  const t0DirAbs = path.join(rootDir, moduleMeta.t0Dir);
  copyCleanWorkspace(t0DirAbs,workspaceDir);

  const systemPrompt = buildMutationSystemPrompt(arm);
  const userPrompt = buildMutationUserPrompt(moduleMeta);
  const messages = [{ role: 'user', content: userPrompt }];
  const toolExec = createTestAuthoringToolExecutor({
    workspaceDir,
    dockerImage: moduleMeta.dockerImage,
    maxTestRuns: MUTATION_V1_CONSTANTS.MAX_TEST_RUNS,
    runTestsImpl: runPytestImpl,
    extraPytestArgs: moduleMeta.extraPytestArgs || [],
  });

  const turnRecords = [];
  let cumulativeRunCostUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalCacheCreateTokens = 0;
  let status = 'COMPLETED';
  let terminationReason = 'END_TURN';
  let infraError = null;
  let finalAssistantText = '';
  const startedAt = Date.now();

  const turnCaller =
    callTurnImpl ||
    (async (opts) => {
      if (!live) {
        throw new Error('LIVE_CALL_BLOCKED_IN_DRY_RUN');
      }
      return callAnthropicAgentTurn(opts);
    });

  try {
    for (let turn = 1; turn <= MUTATION_V1_CONSTANTS.MAX_TURNS; turn += 1) {
      const preCachedPayload = buildCachedAnthropicPayload({
        systemPrompt,
        tools: AGENT_TOOL_SCHEMAS,
        messages,
      });
      const est = estimateMultiTurnWorstCaseCostUsd({
        model: MUTATION_V1_CONSTANTS.MODEL,
        systemPrompt,
        tools: preCachedPayload.tools,
        messages: preCachedPayload.messages,
        maxTokens: MUTATION_V1_CONSTANTS.MAX_TOKENS_PER_TURN,
        customPricing: globalBudgetGuard?.customPricing || null,
      });

      const remainingBefore = Number((validPerRunCap - cumulativeRunCostUsd).toFixed(6));
      if (cumulativeRunCostUsd + est.worstCaseUsd > validPerRunCap + 1e-9) {
        status = 'COMPLETED_RESOURCE_LIMIT';
        terminationReason = 'PER_RUN_BUDGET_LIMIT';
        turnRecords.push({
          turn,
          skipped: true,
          reason: 'PER_RUN_BUDGET_LIMIT',
          worstCaseReservedUsd: est.worstCaseUsd,
          cumulativeRunCostUsd: Number(cumulativeRunCostUsd.toFixed(6)),
          remainingRunBudgetUsd: remainingBefore,
          payloadBytes: est.payloadBytes,
        });
        break;
      }

      let resp;
      try {
        resp = await turnCaller({
          systemPrompt,
          tools: AGENT_TOOL_SCHEMAS,
          messages,
          model: MUTATION_V1_CONSTANTS.MODEL,
          maxTokens: MUTATION_V1_CONSTANTS.MAX_TOKENS_PER_TURN,
          temperature: MUTATION_V1_CONSTANTS.TEMPERATURE,
          taskLabel: `${runScope}:t${turn}`,
          budgetGuard: globalBudgetGuard,
          budgetScope: runScope,
          budgetLimitUsd: validPerRunCap,
          globalBudgetScope: globalScope,
          globalBudgetLimitUsd: validGlobalCap,
        });
      } catch (err) {
        if (err instanceof BudgetError && err.code === 'RETRY_BUDGET_EXCEEDED') {
          status = 'FAILED_INFRA';
          terminationReason = 'RETRY_BUDGET_EXCEEDED';
          infraError = err.message;
          turnRecords.push({turn,reason:terminationReason,details:err.details});
          break;
        }
        if (err instanceof BudgetError && err.code === 'BUDGET_EXCEEDED') {
          status = 'COMPLETED_RESOURCE_LIMIT';
          terminationReason = 'PER_RUN_BUDGET_LIMIT';
          turnRecords.push({
            turn,
            skipped: true,
            reason: 'PER_RUN_BUDGET_LIMIT',
            worstCaseReservedUsd: est.worstCaseUsd,
            cumulativeRunCostUsd: Number(cumulativeRunCostUsd.toFixed(6)),
            remainingRunBudgetUsd: remainingBefore,
            payloadBytes: est.payloadBytes,
          });
          break;
        }
        if (err instanceof BudgetError && err.code === 'GLOBAL_BUDGET_EXCEEDED') {
          status = 'ABORTED_GLOBAL_BUDGET';
          terminationReason = 'GLOBAL_BUDGET_EXCEEDED';
          infraError = err.message;
          break;
        }
        status = 'FAILED_INFRA';
        terminationReason = 'LLM_API_ERROR';
        infraError = err?.message || String(err);
        break;
      }

      const turnCost = Number(resp.costUsd || 0);
      cumulativeRunCostUsd = resp.cumulativeRunCostUsd ?? cumulativeRunCostUsd + turnCost;
      const u = resp.usage || {};
      totalInputTokens += Number(u.inputTokens || u.input_tokens || 0);
      totalOutputTokens += Number(u.outputTokens || u.output_tokens || 0);
      totalCacheReadTokens += Number(u.cacheReadInputTokens || u.cache_read_input_tokens || 0);
      totalCacheCreateTokens += Number(u.cacheCreationInputTokens || u.cache_creation_input_tokens || 0);

      const contentBlocks = Array.isArray(resp.contentBlocks)
        ? resp.contentBlocks
        : Array.isArray(resp.content)
          ? resp.content
          : [];
      if (!resp.truncated) messages.push({ role: 'assistant', content: contentBlocks });

      const textBlocks = contentBlocks.filter((b) => b.type === 'text').map((b) => b.text || '');
      if (resp.text) finalAssistantText = String(resp.text).trim();
      else if (textBlocks.length > 0) finalAssistantText = textBlocks.join('\n').trim();

      const toolUses = Array.isArray(resp.toolUses)
        ? resp.toolUses
        : contentBlocks.filter((b) => b.type === 'tool_use');
      turnRecords.push({
        turn,
        stopReason: resp.stopReason || resp.stop_reason || null,
        truncated: resp.truncated===true,
        worstCaseReservedUsd: resp.reservedUsd ?? est.worstCaseUsd,
        actualCostUsd: Number(turnCost.toFixed(6)),
        cumulativeRunCostUsd: Number(cumulativeRunCostUsd.toFixed(6)),
        remainingRunBudgetUsd: Number(Math.max(0, validPerRunCap - cumulativeRunCostUsd).toFixed(6)),
        payloadBytes: resp.contextPayloadBytes ?? est.payloadBytes,
        toolCalls: toolUses.map((t) => ({ name: t.name, id: t.id })),
        usage: u,
      });

      if (resp.truncated && (resp.stopReason!=='max_tokens'||toolUses.length||contentBlocks.length)) {
        status='FAILED_INFRA';
        terminationReason='INVALID_TRUNCATION';
        infraError='Incomplete response contained executable content';
        break;
      }
      if (toolUses.length === 0) {
        status = 'COMPLETED';
        terminationReason = 'END_TURN';
        break;
      }

      const toolResultBlocks = [];
      let hitInfra = false;
      for (const tu of toolUses) {
        try {
          const out = toolExec.execute(tu.name, tu.input || {});
          toolResultBlocks.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: String(out.content ?? ''),
            is_error: Boolean(out.isError),
          });
        } catch (err) {
          if (err instanceof InfraError) {
            status = 'FAILED_INFRA';
            terminationReason = 'TOOL_INFRA_ERROR';
            infraError = err.message;
            hitInfra = true;
            break;
          }
          toolResultBlocks.push({
            type: 'tool_result',
            tool_use_id: tu.id,
            content: `TOOL_EXECUTION_ERROR: ${err?.message || String(err)}`,
            is_error: true,
          });
        }
      }
      if (hitInfra) break;

      messages.push({ role: 'user', content: toolResultBlocks });

      if (turn === MUTATION_V1_CONSTANTS.MAX_TURNS) {
        status = 'COMPLETED_RESOURCE_LIMIT';
        terminationReason = 'MAX_TURNS_REACHED';
      }
    }

    // Preserve authored test file artifact
    const suiteRel = MUTATION_V1_CONSTANTS.AGENT_TEST_FILE_PATH;
    const suiteAbs = path.join(workspaceDir, suiteRel);
    const suiteSourceText = fs.existsSync(suiteAbs) ? fs.readFileSync(suiteAbs, 'utf8') : '';
    const savedSuitePath = path.join(runDir, 'test_agent_suite.py');
    fs.writeFileSync(savedSuitePath, suiteSourceText, 'utf8');

    // Score only if run completed (including COMPLETED_RESOURCE_LIMIT); FAILED_INFRA / ABORTED_GLOBAL_BUDGET are NOT scored
    let scoring = null;
    if (status === 'COMPLETED' || status === 'COMPLETED_RESOURCE_LIMIT') {
      try {
        scoring = scoreMutationSuite({
          moduleMeta,
          suiteSourceText,
          rootDir,
          runPytestImpl,
        });
      } catch (err) {
        status = 'FAILED_INFRA';
        terminationReason = 'SCORING_INFRA_ERROR';
        infraError = err?.message || String(err);
      }
    }

    const result = {
      schemaVersion: 'mutation-v1-run-result-1',
      experimentId,
      phase,
      slotId: moduleMeta.slotId,
      repo: moduleMeta.repo,
      targetModulePath: moduleMeta.targetModulePath,
      arm,
      live,
      status,
      terminationReason,
      infraError,
      turnsUsed: turnRecords.filter((t) => !t.skipped).length,
      testRunsUsed: toolExec.state.testRunsUsed,
      readOnlyWriteAttempts: toolExec.state.readOnlyWriteAttempts,
      costUsd: globalBudgetGuard?.getSummary(runScope).effectiveUsd ?? Number(cumulativeRunCostUsd.toFixed(6)),
      tokens: {
        input: totalInputTokens,
        output: totalOutputTokens,
        cacheRead: totalCacheReadTokens,
        cacheCreate: totalCacheCreateTokens,
      },
      durationMs: Date.now() - startedAt,
      suiteBytes: Buffer.byteLength(suiteSourceText, 'utf8'),
      suiteSha256: crypto.createHash('sha256').update(suiteSourceText, 'utf8').digest('hex'),
      cleanSuiteValid: Boolean(scoring?.cleanSuiteValid),
      validMutantCount: scoring?.validMutantCount ?? (moduleMeta.mutants || []).length,
      killedPrimaryCount: scoring?.killedPrimaryCount ?? 0,
      killedByTimeoutCount: scoring?.killedByTimeoutCount ?? 0,
      mutationScorePrimary: scoring?.mutationScorePrimary ?? 0,
      mutationScoreIncTimeoutDiagnostic: scoring?.mutationScoreIncTimeoutDiagnostic ?? 0,
      collectedTestNodes: scoring?.collectedTestNodes ?? 0,
      byStratum: scoring?.byStratum ?? null,
      cleanValidity: scoring?.cleanValidity ?? null,
      mutantResults: scoring?.mutantResults ?? [],
      finalAssistantText: finalAssistantText.slice(0, 2000),
    };

    writeJson(resultPath, result);
    writeJson(path.join(runDir, 'trajectory.json'), {
      experimentId,
      phase,
      slotId: moduleMeta.slotId,
      arm,
      turnRecords,
      testRunLogs: toolExec.state.testRunLogs,
      messages,
    });

    if (runLedger && claimedKey) {
      runLedger.complete(claimedKey, { status, resultPath, costUsd: result.costUsd });
    }
    return result;
  } finally {
    fs.rmSync(workspaceDir, { recursive: true, force: true });
  }
}

export async function runMutationOrchestration({
  experimentId = MUTATION_EXPERIMENT_ID,
  manifest,
  live = false,
  perRunCapUsd = MUTATION_V1_CONSTANTS.PER_RUN_CAP_USD,
  globalCapUsd = REMAINING_USD,
  outputDir,
  budgetDbPath = MUTATION_BUDGET_DB_PATH,
  rootDir = ROOT_DIR,
  callTurnImpl = null,
  runPytestImpl = runMutationPytestInDocker,
  enforceMutantFloor = true,
}) {
  if (live) {
    validateExecutionOptions({experimentId,rootDir,outputDir,budgetDbPath,perRunCapUsd,globalCapUsd,
      callTurnImpl,runPytestImpl,enforceMutantFloor});
    requireLockedInputs(rootDir,manifest);
    reserveExperiment(outputDir,budgetDbPath);
  }
  const validPerRun = validateMutationPerRunCap(perRunCapUsd);
  const validGlobal = validateMutationGlobalCap(globalCapUsd);
  ensureDir(outputDir);

  const modulesById = new Map((manifest.modules || []).map((m) => [m.slotId, m]));
  const primarySlots = MUTATION_V1_CONSTANTS.PRIMARY_MODULES;
  const arms = MUTATION_V1_CONSTANTS.ARMS;

  const budgetGuard = live ? new SqliteBudgetGuard(budgetDbPath) : null;
  const runLedger = live ? new MultiturnRunLedger(budgetDbPath) : null;

  const primaryRunsByArm = { A: [], G: [], S: [] };
  const repeatabilityRunsByArm = { A: [], G: [], S: [] };
  let abortedEarly = false;
  let abortReason = null;
  let m1Gate = null;

  try {
    // Stage 1: M1 x (A, G, S)
    const m1Mod = modulesById.get('M1');
    const m1Results = [];
    for (const arm of arms) {
      const res = await runCell({
        permit:orchestrationPermit,
        experimentId,
        phase: 'primary',
        moduleMeta: m1Mod,
        arm,
        live,
        perRunCapUsd: validPerRun,
        globalCapUsd: validGlobal,
        globalBudgetGuard: budgetGuard,
        runLedger,
        outputDir,
        rootDir,
        callTurnImpl,
        runPytestImpl,
      });
      primaryRunsByArm[arm].push(res);
      m1Results.push(res);
      if (res.status === 'FAILED_INFRA' || res.status === 'ABORTED_GLOBAL_BUDGET') {
        abortedEarly = true;
        abortReason = `Stage 1 M1:${arm} halted with ${res.status}: ${res.infraError}`;
        break;
      }
    }

    m1Gate = checkM1MutationGate(m1Results, { globalCapUsd: validGlobal });
    m1Gate.projectedCombinedUsd = Number((PRIOR_USD+m1Gate.projectedFull18Usd).toFixed(6));
    if (!abortedEarly && !m1Gate.proceed) {
      abortedEarly = true;
      abortReason = `M1 gate halted execution: ${m1Gate.reasons.join('; ')}`;
    }

    // Stage 2: M2..M5 x (A, G, S)
    if (!abortedEarly) {
      for (const slotId of primarySlots.filter((s) => s !== 'M1')) {
        const mod = modulesById.get(slotId);
        for (const arm of arms) {
          const res = await runCell({
            permit:orchestrationPermit,
            experimentId,
            phase: 'primary',
            moduleMeta: mod,
            arm,
            live,
            perRunCapUsd: validPerRun,
            globalCapUsd: validGlobal,
            globalBudgetGuard: budgetGuard,
            runLedger,
            outputDir,
            rootDir,
            callTurnImpl,
            runPytestImpl,
          });
          primaryRunsByArm[arm].push(res);
          if (res.status === 'FAILED_INFRA' || res.status === 'ABORTED_GLOBAL_BUDGET') {
            abortedEarly = true;
            abortReason = `Stage 2 ${slotId}:${arm} halted with ${res.status}: ${res.infraError}`;
            break;
          }
        }
        if (abortedEarly) break;
      }
    }

    // Stage 3: M1 Independent Repeatability x (A, G, S)
    // If abort occurs ONLY here after 15/15 primary runs completed, halt remaining repeatability calls
    // and preserve primary gate decision with repeatabilityStatus='INCOMPLETE_INFRA_OR_BUDGET'.
    if (!abortedEarly) {
      for (const arm of arms) {
        const res = await runCell({
          permit:orchestrationPermit,
          experimentId,
          phase: 'repeatability',
          moduleMeta: m1Mod,
          arm,
          live,
          perRunCapUsd: validPerRun,
          globalCapUsd: validGlobal,
          globalBudgetGuard: budgetGuard,
          runLedger,
          outputDir,
          rootDir,
          callTurnImpl,
          runPytestImpl,
        });
        repeatabilityRunsByArm[arm].push(res);
        if (res.status === 'FAILED_INFRA' || res.status === 'ABORTED_GLOBAL_BUDGET') {
          break;
        }
      }
    }

    const hasAnyRep = arms.some((a) => repeatabilityRunsByArm[a].length > 0);
    const gate = evaluateMutationV1Gate({
      primaryRunsByArm,
      repeatabilityRunsByArm: hasAnyRep ? repeatabilityRunsByArm : null,
      expectedModules: [...primarySlots],
      domainModules: [...MUTATION_V1_CONSTANTS.DOMAIN_MODULES],
      enforceMutantFloor,
    });

    const summary = {
      schemaVersion: 'mutation-v1-orchestration-summary-1',
      experimentId,
      live,
      completedAt: new Date().toISOString(),
      abortedEarly,
      abortReason,
      priorEffectiveUsd: PRIOR_USD,
      remainingBudgetUsd: REMAINING_USD,
      combinedEffectiveUsd: budgetGuard ? Number((PRIOR_USD+budgetGuard.getSummary(experimentId+'::global',{byGlobalScope:true}).effectiveUsd).toFixed(6)) : null,
      m1Gate,
      gate,
      totalCostUsd: Number(
        (
          ['A', 'G', 'S'].reduce(
            (acc, arm) =>
              acc +
              primaryRunsByArm[arm].reduce((s, r) => s + Number(r.costUsd || 0), 0) +
              repeatabilityRunsByArm[arm].reduce((s, r) => s + Number(r.costUsd || 0), 0),
            0
          )
        ).toFixed(6)
      ),
    };
    writeJson(path.join(outputDir, 'summary.json'), summary);
    return summary;
  } finally {
    if (budgetGuard) budgetGuard.close();
    if (runLedger) runLedger.close();
  }
}

/**
 * $0 Pre-API Docker 3-Gate Calibration for every locked module and every mutant:
 * Gate 1: T_existing(clean) = PASS (0 failures)
 * Gate 2: T_existing(mutant) = PASS (mutant strictly survives unmodified existing suite!)
 * Gate 3: Public-API Witness W(clean) = 2/2 clean PASS AND W(mutant) = 2/2 deterministic authentic call-body FAIL < 30s
 */
// Keep complete phase evidence for both baseline runs and each witness attempt.
function calibrationEvidence({ output, ...result } = {}) {
  return result;
}

export function calibrateAllModulesInDocker({ manifest, rootDir = ROOT_DIR, runPytestImpl = runMutationPytestInDocker }) {
  const spec = JSON.parse(fs.readFileSync(path.join(rootDir, 'evals', 'mutation_v1', 'mutant_generation_spec.json'), 'utf8'));
  const floors = spec.minimumValidMutants;
  const report = { modules: [], totals: { all: 0, S1: 0, S2a: 0, S2b: 0 }, errors: [], ok: false };
  const slots = new Set(manifest.modules.map(mod => mod.slotId));
  if (slots.size !== manifest.modules.length || slots.size !== 5 ||
      Object.keys(spec.slotSearchQueries).some(slot => !slots.has(slot))) {
    report.errors.push('Expected all five distinct registered modules');
  }
  const mutantIds = new Set();

  for (const mod of manifest.modules) {
    const t0DirAbs = path.join(rootDir, mod.t0Dir);
    const modErrors = [];
    const target = mod.existingPytestTarget;
    if (typeof target !== 'string' || !target.endsWith('.py') || target !== mod.existingTestRef ||
        mod.existingExtraPytestArgs?.length) {
      throw new Error(mod.slotId + ': expected one registered existing test file without filters');
    }
    const runExisting = (fileOverlays = []) => calibrationEvidence(runPytestImpl({
      dockerImage: mod.dockerImage,
      workspaceDir: t0DirAbs,
      target,
      timeoutMs: 60_000,
      fileOverlays,
    }) ?? {});
    const cleanExistingRuns = [runExisting(), runExisting()];
    const cleanExisting = cleanExistingRuns[0];
    const cleanExistingNodeIds = calibrationNodeIds(cleanExisting, target);
    const baseline = JSON.stringify(cleanExistingNodeIds);
    const cleanExistingPassed = Boolean(cleanExistingNodeIds &&
      JSON.stringify(calibrationNodeIds(cleanExistingRuns[1], target)) === baseline);
    if (!cleanExistingPassed) modErrors.push(mod.slotId + ': Gate 1 FAIL (invalid or inconsistent clean runs)');

    const perMutant = [];
    const strataCounts = { S1: 0, S2a: 0, S2b: 0 };

    for (const mut of mod.mutants || []) {
      const mutFileAbs = path.join(rootDir, mut.mutatedSourcePath);
      const witnessAbs = path.join(rootDir, mut.witnessTestPath);
      const overlays = [{ hostPath: mutFileAbs, containerPath: `/work/${mod.targetModulePath}` }];

      // Gate 2: Mutant strictly survives unmodified existing tests
      const mutExisting = runExisting(overlays);
      const gate2Ok = cleanExistingPassed && JSON.stringify(calibrationNodeIds(mutExisting, target)) === baseline;
      if (!gate2Ok) {
        modErrors.push(`${mut.mutantId}: Gate 2 FAIL (invalid existing result or baseline mismatch: exit=${mutExisting.exitCode}, timedOut=${mutExisting.timedOut})`);
      }

      // Gate 3: Witness passes 2/2 cleanly on Clean HEAD AND kills mutant 2/2 deterministically
      const witnessSource = fs.readFileSync(witnessAbs, 'utf8');
      const witnessRuns = [];
      const scoreSingle = scoreMutationSuite({
        moduleMeta: { ...mod, mutants: [mut] },
        suiteSourceText: witnessSource,
        runPytestImpl: options => {
          const run = runPytestImpl(options);
          witnessRuns.push(calibrationEvidence(run ?? {}));
          return run;
        },
        rootDir,
      });
      const mutVerdict = scoreSingle.mutantResults?.[0] || null;
      const witnessBaseline = JSON.stringify(scoreSingle.cleanValidity.expectedCleanNodeIds);
      const gate3Ok = Boolean(scoreSingle.cleanSuiteValid && mutVerdict?.killedPrimary &&
        witnessRuns.length === 4 && witnessRuns.every((run, index) =>
          run.durationMs < 30_000 &&
          JSON.stringify(calibrationNodeIds(run, MUTATION_V1_CONSTANTS.AGENT_TEST_FILE_PATH, index >= 2)) === witnessBaseline));
      const validIdentity = mut.mutantId && !mutantIds.has(mut.mutantId) && Object.hasOwn(strataCounts, mut.stratum);
      if (!validIdentity) {
        modErrors.push(mod.slotId + ': invalid or duplicate mutant ' + mut.mutantId);
      }
      mutantIds.add(mut.mutantId);
      if (!gate3Ok) {
        modErrors.push(
          `${mut.mutantId}: Gate 3 FAIL (witness cleanValid=${scoreSingle.cleanSuiteValid}, cleanIssues=${JSON.stringify(scoreSingle.cleanValidity?.issues)}, mutStatus=${mutVerdict?.status}, mutIssues=${JSON.stringify(mutVerdict?.issues)})`
        );
      }

      if (validIdentity && gate2Ok && gate3Ok) {
        strataCounts[mut.stratum] = (strataCounts[mut.stratum] || 0) + 1;
        report.totals.all += 1;
        report.totals[mut.stratum] = (report.totals[mut.stratum] || 0) + 1;
      }

      perMutant.push({
        mutantId: mut.mutantId,
        stratum: mut.stratum,
        operatorId: mut.operatorId,
        existingRun: mutExisting,
        witnessRuns,
        gate2SurvivedExisting: gate2Ok,
        gate3WitnessCleanValid: scoreSingle.cleanSuiteValid,
        gate3WitnessKilledMutant2of2: gate3Ok,
        killingNodeIds: mutVerdict?.killingNodeIds || [],
      });
    }

    const slotCfg = spec.slotSearchQueries?.[mod.slotId];
    const totalValidMod = strataCounts.S1 + strataCounts.S2a + strataCounts.S2b;
    if (totalValidMod < floors.perModule || totalValidMod > floors.maxPerModule) {
      modErrors.push(`${mod.slotId}: valid mutant count ${totalValidMod} outside [${floors.perModule}, ${floors.maxPerModule}]`);
    }
    if (slotCfg) {
      if (strataCounts.S1 < slotCfg.minStratum1) modErrors.push(`${mod.slotId}: S1 ${strataCounts.S1} < ${slotCfg.minStratum1}`);
      if (strataCounts.S2a < slotCfg.minStratum2a) modErrors.push(`${mod.slotId}: S2a ${strataCounts.S2a} < ${slotCfg.minStratum2a}`);
      if (strataCounts.S2b < slotCfg.minStratum2b) modErrors.push(`${mod.slotId}: S2b ${strataCounts.S2b} < ${slotCfg.minStratum2b}`);
    }

    report.errors.push(...modErrors);
    report.modules.push({
      slotId: mod.slotId,
      repo: mod.repo,
      targetModulePath: mod.targetModulePath,
      existingPytestTarget: target,
      cleanExistingNodeIds,
      cleanExistingRuns,
      cleanExistingPassed,
      cleanExistingNodes: (cleanExisting.collectedNodeIds || []).length,
      cleanExistingDurationMs: cleanExisting.durationMs,
      strataCounts,
      mutants: perMutant,
      ok: modErrors.length === 0,
      errors: modErrors,
    });
  }

  if (report.totals.all < floors.totalAllModules) {
    report.errors.push(`Total valid mutants ${report.totals.all} < ${floors.totalAllModules}`);
  }
  if (report.totals.S1 < floors.totalStratum1) report.errors.push(`Total S1 ${report.totals.S1} < ${floors.totalStratum1}`);
  if (report.totals.S2a < floors.totalStratum2a) report.errors.push(`Total S2a ${report.totals.S2a} < ${floors.totalStratum2a}`);
  if (report.totals.S2b < floors.totalStratum2b) report.errors.push(`Total S2b ${report.totals.S2b} < ${floors.totalStratum2b}`);
  report.ok = report.errors.length === 0;
  return report;
}

function parseCliArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        args[key] = true;
      } else {
        args[key] = next;
        i += 1;
      }
    }
  }
  return args;
}

async function main() {
  loadDotEnv();
  const args = parseCliArgs(process.argv.slice(2));
  const mode = String(args.mode || 'dry-run');
  const live = parseLiveFlag(args.live);

  if (mode === 'live' && !live) {
    throw new Error('LIVE_MODE_REQUIRES_LIVE_TRUE: pass --mode live --live true explicitly.');
  }
  if (mode !== 'live' && live) {
    throw new Error(`NON_LIVE_MODE_FORBIDS_LIVE_TRUE: mode=${mode} cannot run with --live true.`);
  }

  const skillCheck = verifyMutationSkillLock();
  if (!skillCheck.ok) {
    throw new Error(`Skill lock verification failed:\n${skillCheck.errors.join('\n')}`);
  }

  const manifest = JSON.parse(fs.readFileSync(MUTATION_MANIFEST_PATH, 'utf8')).manifest;
  const exclCheck = verifyMutationManifestExclusions(manifest);
  if (!exclCheck.ok) {
    throw new Error(`Manifest exclusion check failed:\n${exclCheck.errors.join('\n')}`);
  }

  if (mode === 'calibrate-docker') {
    const bundle=verifyRecovery();
    if(!bundle.ok)throw new Error(bundle.errors.join('; '));
    console.log('Registered calibration verified. Reproduce in a separate copy using new_selection/recalibrate.mjs.');
    return;
  }

  if (mode === 'dry-run') {
    const mockTurn = async () => ({
      stopReason: 'end_turn',
      content: [{ type: 'text', text: 'Dry-run mock completion without API call.' }],
      costUsd: 0.01,
      usage: { inputTokens: 100, outputTokens: 20, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
    });
    const outDir = path.join(os.tmpdir(), `gitself-mut-dryrun-${Date.now()}`);
    const summary = await runMutationOrchestration({
      experimentId: 'mutation_v1_dryrun',
      manifest,
      live: false,
      outputDir: outDir,
      callTurnImpl: mockTurn,
      runPytestImpl: () => ({
        exitCode: 0,
        timedOut: false,
        infraError: null,
        output: '1 passed',
        durationMs: 10,
        collectedNodeIds: ['tests/test_agent_suite.py::test_mock'],
        collectionErrors: [],
        outcomes: [{ nodeid: 'tests/test_agent_suite.py::test_mock', setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
      }),
    });
    fs.rmSync(outDir, { recursive: true, force: true });
    console.log(JSON.stringify({ dryRunOk: true, decision: summary.gate.decision, m1GateProceed: summary.m1Gate.proceed }, null, 2));
    return;
  }

  if (mode === 'live') {
    const perRunCap = validateMutationPerRunCap(args['per-run-cap'] ?? MUTATION_V1_CONSTANTS.PER_RUN_CAP_USD);
    const globalCap = validateMutationGlobalCap(args['global-cap'] ?? REMAINING_USD);
    const expId = String(args['experiment-id'] || MUTATION_EXPERIMENT_ID);
    const outDir = runRoot;
    const summary = await runMutationOrchestration({
      experimentId: expId,
      manifest,
      live: true,
      perRunCapUsd: perRunCap,
      globalCapUsd: globalCap,
      outputDir: outDir,
    });
    console.log(JSON.stringify({ liveComplete: true, decision: summary.gate.decision, totalCostUsd: summary.totalCostUsd }, null, 2));
    return;
  }

  throw new Error(`Unsupported mode: ${mode}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err?.stack || String(err));
    process.exit(1);
  });
}
