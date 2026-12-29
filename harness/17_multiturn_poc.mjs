import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, ensureDir, loadDotEnv, parseArgs, writeJson } from './lib/env.mjs';
import { BudgetError, SqliteBudgetGuard, validateBudgetLimit } from './lib/budget.mjs';
import { callAnthropicAgentTurn } from './lib/agent_llm.mjs';
import {
  MULTITURN_BUNDLE_LOCK_PATH,
  MULTITURN_POC_DIR,
  MULTITURN_SKILL_LOCK_PATH,
  verifyMultiturnBundleLock,
  verifyMultiturnSkillLock,
} from './17a_lock_multiturn_poc.mjs';
import {
  AGENT_TOOL_SCHEMAS,
  MULTITURN_POC_CONSTANTS,
  buildMultiturnSystemPrompt,
  buildMultiturnUserPrompt,
} from '../evals/multiturn_poc/tools_schema.mjs';
import {
  analyzeToolTrace,
  defaultIsTestPath,
  evaluateMultiturnPocGate,
  evaluateValidRegressionTest,
  isPytestCollectionOrUsageError,
} from '../evals/multiturn_poc/scoring_rules.mjs';

loadDotEnv();

export const MULTITURN_MANIFEST_PATH = path.join(MULTITURN_POC_DIR, 'manifest.json');
export const MULTITURN_RUNS_DIR = path.join(MULTITURN_POC_DIR, 'runs');
export const MULTITURN_BUDGET_DB_PATH = path.join(ROOT_DIR, 'data', 'budget_multiturn_poc.sqlite');
export const MULTITURN_SUMMARY_PATH = path.join(MULTITURN_POC_DIR, 'poc_summary.json');
export const MULTITURN_REPORT_PATH = path.join(MULTITURN_POC_DIR, 'poc_report.md');

export function parseLiveFlag(raw) {
  if (raw === undefined || raw === false || raw === 'false' || raw === '0') return false;
  if (raw === true || raw === 'true' || raw === '1') return true;
  throw new RangeError(`INVALID_LIVE_FLAG: expected boolean true/false, received ${JSON.stringify(raw)}`);
}

export function validatePerRunCap(capUsd) {
  const num = validateBudgetLimit(capUsd, 'perRunCapUsd');
  if (num > MULTITURN_POC_CONSTANTS.PER_RUN_CAP_USD + 1e-9) {
    throw new RangeError(
      `PER_RUN_CAP_EXCEEDS_LIMIT: ${num} exceeds hard cap $${MULTITURN_POC_CONSTANTS.PER_RUN_CAP_USD.toFixed(2)}`
    );
  }
  return num;
}

export function validateGlobalCap(capUsd) {
  const num = validateBudgetLimit(capUsd, 'globalCapUsd');
  if (num > MULTITURN_POC_CONSTANTS.GLOBAL_CAP_USD + 1e-9) {
    throw new RangeError(
      `GLOBAL_CAP_EXCEEDS_LIMIT: ${num} exceeds hard cap $${MULTITURN_POC_CONSTANTS.GLOBAL_CAP_USD.toFixed(2)}`
    );
  }
  return num;
}

/**
 * Atomic SQLite idempotent execution ledger to prevent duplicate paid runs
 * across retries or restarts for the same (experiment_id, phase, slot_id, arm).
 */
export class MultiturnRunLedger {
  constructor(dbPath = MULTITURN_BUDGET_DB_PATH) {
    ensureDir(path.dirname(dbPath));
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS poc_runs (
        run_key TEXT PRIMARY KEY,
        experiment_id TEXT NOT NULL,
        phase TEXT NOT NULL,
        slot_id TEXT NOT NULL,
        arm TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED_INFRA')),
        result_path TEXT,
        cost_usd REAL,
        started_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);
  }

  static makeKey(experimentId, phase, slotId, arm) {
    return `${experimentId}::${phase}::${slotId}::${arm}`;
  }

  claim({ experimentId, phase, slotId, arm }) {
    const runKey = MultiturnRunLedger.makeKey(experimentId, phase, slotId, arm);
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const existing = this.db.prepare('SELECT * FROM poc_runs WHERE run_key = ?').get(runKey);
      if (existing) {
        this.db.exec('COMMIT;');
        if (existing.status === 'COMPLETED') {
          return { action: 'SKIP_COMPLETED', runKey, existing };
        }
        throw new Error(
          `DUPLICATE_OR_UNCERTAIN_RUN(${runKey}): existing status=${existing.status}. Refusing blind duplicate paid call.`
        );
      }
      this.db
        .prepare(
          `INSERT INTO poc_runs (run_key, experiment_id, phase, slot_id, arm, status, started_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 'IN_PROGRESS', ?, ?)`
        )
        .run(runKey, experimentId, phase, slotId, arm, now, now);
      this.db.exec('COMMIT;');
      return { action: 'CLAIMED', runKey };
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  complete(runKey, { status = 'COMPLETED', resultPath = null, costUsd = 0 }) {
    const now = new Date().toISOString();
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      this.db
        .prepare(
          `UPDATE poc_runs
           SET status = ?, result_path = ?, cost_usd = ?, updated_at = ?
           WHERE run_key = ?`
        )
        .run(status, resultPath, Number(costUsd || 0), now, runKey);
      this.db.exec('COMMIT;');
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // ignore
      }
      throw err;
    }
  }

  close() {
    this.db.close();
  }
}

/**
 * Loads exclusion blacklists from the 34 analyzed OSS repos and prior review eval manifests.
 */
export function loadPriorExclusionLists(rootDir = ROOT_DIR) {
  const excludedRepos = new Set();
  const excludedPrKeys = new Set();

  const reposJsonPath = path.join(rootDir, 'config', 'repos.json');
  if (fs.existsSync(reposJsonPath)) {
    const data = JSON.parse(fs.readFileSync(reposJsonPath, 'utf8'));
    for (const r of data.repos || []) {
      if (r.github) excludedRepos.add(String(r.github).trim().toLowerCase());
    }
  }

  const manifestPaths = [
    path.join(rootDir, 'evals', 'review', 'manifest.jsonl'),
    path.join(rootDir, 'evals', 'review_v3', 'track_b_manifest.jsonl'),
  ];
  for (const mp of manifestPaths) {
    if (!fs.existsSync(mp)) continue;
    const lines = fs.readFileSync(mp, 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const rec = JSON.parse(line);
        const repo = String(rec.repo || rec.github || '').trim().toLowerCase();
        const pr = rec.pr_number ?? rec.prNumber ?? rec.pr ?? rec.fix_pr ?? null;
        if (repo && pr !== null && pr !== undefined) {
          excludedPrKeys.add(`${repo}#${String(pr).replace(/^#/, '')}`);
        }
        const introPr = rec.introducing_pr ?? rec.introducingPr ?? null;
        if (repo && introPr !== null && introPr !== undefined) {
          excludedPrKeys.add(`${repo}#${String(introPr).replace(/^#/, '')}`);
        }
      } catch {
        // ignore malformed line
      }
    }
  }

  return { excludedRepos, excludedPrKeys };
}

export function verifyManifestExclusions(manifest, rootDir = ROOT_DIR) {
  const { excludedRepos, excludedPrKeys } = loadPriorExclusionLists(rootDir);
  const errors = [];
  const seenPrs = new Set();

  for (const task of manifest.tasks || []) {
    const repoLower = String(task.repo || '').trim().toLowerCase();
    const prKey = `${repoLower}#${String(task.prNumber || '').replace(/^#/, '')}`;
    if (excludedRepos.has(repoLower)) {
      errors.push(`${task.slotId}: repo "${task.repo}" is in the 34-repo analyzed blacklist (config/repos.json).`);
    }
    if (excludedPrKeys.has(prKey)) {
      errors.push(`${task.slotId}: PR "${prKey}" was already used/logged in prior review evaluations.`);
    }
    if (seenPrs.has(prKey)) {
      errors.push(`${task.slotId}: duplicate PR "${prKey}" in manifest.`);
    }
    seenPrs.add(prKey);
  }
  return { ok: errors.length === 0, errors, excludedRepoCount: excludedRepos.size, excludedPrCount: excludedPrKeys.size };
}

export function resolveSafeWorkspacePath(workspaceDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim()) {
    throw new Error('Path must be a non-empty relative string');
  }
  if (path.isAbsolute(relPath)) {
    throw new Error(`Absolute paths are forbidden: ${relPath}`);
  }
  const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((s) => s === '..' || s === '.git')) {
    throw new Error(`Path traversal or .git access forbidden: ${relPath}`);
  }
  const rootReal = fs.realpathSync(workspaceDir);
  const target = path.resolve(rootReal, normalized);
  if (target !== rootReal && !target.startsWith(rootReal + path.sep)) {
    throw new Error(`Resolved path escapes workspace: ${relPath}`);
  }
  // Check symlink escape for existing files/ancestors
  let cursor = target;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const cursorReal = fs.realpathSync(cursor);
  if (cursorReal !== rootReal && !cursorReal.startsWith(rootReal + path.sep)) {
    throw new Error(`Symlink escapes workspace: ${relPath}`);
  }
  return { absPath: target, relPath: normalized };
}

export function validatePytestTarget(rawTarget) {
  if (rawTarget === undefined || rawTarget === null || String(rawTarget).trim() === '') {
    return null;
  }
  const str = String(rawTarget).trim();
  if (str.startsWith('-')) {
    throw new Error(`Pytest flag injection forbidden in target: ${str}`);
  }
  if (str.includes('..') || /[;&|`$<>\\]/.test(str)) {
    throw new Error(`Unsafe characters in pytest target: ${str}`);
  }
  const [filePart, ...nodeParts] = str.split('::');
  if (!filePart || path.isAbsolute(filePart)) {
    throw new Error(`Invalid relative pytest target: ${str}`);
  }
  for (const np of nodeParts) {
    if (!/^[A-Za-z0-9_.\[\]-]+$/.test(np)) {
      throw new Error(`Invalid pytest node id segment: ${np}`);
    }
  }
  return str;
}

export function validatePytestKExpr(rawK) {
  if (rawK === undefined || rawK === null || String(rawK).trim() === '') {
    return null;
  }
  const str = String(rawK).trim();
  if (str.length > 200 || !/^[A-Za-z0-9_ ()-]+$/.test(str)) {
    throw new Error(`Invalid pytest -k expression: ${str}`);
  }
  return str;
}

export function clampOutputBytes(text, maxBytes = MULTITURN_POC_CONSTANTS.MAX_TEST_OUTPUT_BYTES) {
  const buf = Buffer.from(String(text || ''), 'utf8');
  if (buf.length <= maxBytes) return String(text || '');
  const headBytes = Math.floor(maxBytes * 0.4);
  const tailBytes = maxBytes - headBytes - 64;
  const head = buf.subarray(0, headBytes).toString('utf8');
  const tail = buf.subarray(buf.length - Math.max(0, tailBytes)).toString('utf8');
  return `${head}\n... [truncated ${buf.length - maxBytes} bytes] ...\n${tail}`;
}

export function buildDockerPytestArgs({ dockerImage, workspaceDir, target, kExpr, extraPytestArgs = [] }) {
  const absWork = path.resolve(workspaceDir);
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
    '-w',
    '/work',
    dockerImage,
    'pytest',
    '-p',
    'no:cacheprovider',
    '--basetemp=/tmp/pytest',
    '-q',
    '--tb=short',
    ...extraPytestArgs,
  ];
  if (kExpr) {
    args.push('-k', kExpr);
  }
  if (target) {
    args.push(target);
  }
  return args;
}

// Allow extra container startup overhead on Windows Docker Desktop WSL2 bind mounts
export const DOCKER_CONTAINER_TIMEOUT_MS = 90_000;

export function runPytestInDocker({
  dockerImage,
  workspaceDir,
  target = null,
  kExpr = null,
  timeoutMs = DOCKER_CONTAINER_TIMEOUT_MS,
  extraPytestArgs = [],
}) {
  const validatedTarget = validatePytestTarget(target);
  const validatedK = validatePytestKExpr(kExpr);
  const args = buildDockerPytestArgs({
    dockerImage,
    workspaceDir,
    target: validatedTarget,
    kExpr: validatedK,
    extraPytestArgs,
  });

  const startedAt = Date.now();
  const proc = spawnSync('docker', args, {
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });

  if (proc.error) {
    if (proc.error.code === 'ETIMEDOUT') {
      return {
        exitCode: 124,
        timedOut: true,
        infraError: null,
        output: clampOutputBytes(`${proc.stdout || ''}\n${proc.stderr || ''}\n[TIMEOUT after ${timeoutMs}ms]`),
        durationMs: Date.now() - startedAt,
      };
    }
    throw new Error(`OS_DOCKER_SANDBOX_UNAVAILABLE: ${proc.error.message}`);
  }

  const combined = [proc.stdout || '', proc.stderr || ''].filter(Boolean).join('\n').trim();
  // Exit codes 125/126/127 from docker daemon itself indicate infra failure, not test failure
  const isDockerDaemonErr = proc.status === 125 || proc.status === 126 || proc.status === 127;
  return {
    exitCode: typeof proc.status === 'number' ? proc.status : 1,
    timedOut: false,
    infraError: isDockerDaemonErr ? `Docker daemon/image error (exit=${proc.status}): ${combined.slice(0, 400)}` : null,
    output: clampOutputBytes(combined),
    durationMs: Date.now() - startedAt,
  };
}

export function createWorkspaceToolExecutor({
  workspaceDir,
  defaultTestTarget,
  runTestsFn,
  maxTestRuns = MULTITURN_POC_CONSTANTS.MAX_TEST_RUNS,
}) {
  let testRunsUsed = 0;

  function listRecursive(dirAbs, relPrefix, depth, maxDepth, out) {
    if (depth > maxDepth) return;
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === '.git' || e.name === '__pycache__' || e.name === '.pytest_cache') continue;
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        out.push(`${rel}/`);
        listRecursive(path.join(dirAbs, e.name), rel, depth + 1, maxDepth, out);
      } else if (e.isFile()) {
        out.push(rel);
      }
    }
  }

  function collectTextFiles(dirAbs, relPrefix, out) {
    const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === '.git' || e.name === '__pycache__' || e.name === '.pytest_cache') continue;
      const abs = path.join(dirAbs, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) collectTextFiles(abs, rel, out);
      else if (e.isFile()) out.push({ abs, rel });
    }
  }

  return {
    getTestRunsUsed: () => testRunsUsed,
    execute(toolName, input = {}) {
      try {
        if (toolName === 'list_files') {
          const dirArg = input.dir ? String(input.dir) : '.';
          const maxDepth = Math.min(4, Math.max(1, Number(input.max_depth || 3)));
          const { absPath, relPath } =
            dirArg === '.' ? { absPath: fs.realpathSync(workspaceDir), relPath: '' } : resolveSafeWorkspacePath(workspaceDir, dirArg);
          const entries = [];
          listRecursive(absPath, relPath, 1, maxDepth, entries);
          return { ok: true, output: entries.slice(0, 300).join('\n') || '(empty)' };
        }

        if (toolName === 'read_file') {
          const { absPath, relPath } = resolveSafeWorkspacePath(workspaceDir, input.path);
          if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
            return { ok: false, output: `File not found: ${relPath}` };
          }
          const lines = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n').split('\n');
          const start = Math.max(1, Number(input.start_line || 1));
          const requestedEnd = Number(input.end_line || start + MULTITURN_POC_CONSTANTS.MAX_READ_LINES - 1);
          const end = Math.min(lines.length, Math.max(start, Math.min(requestedEnd, start + MULTITURN_POC_CONSTANTS.MAX_READ_LINES - 1)));
          const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`);
          return {
            ok: true,
            touchedPath: relPath,
            output: `File: ${relPath} (lines ${start}-${end} of ${lines.length})\n${slice.join('\n')}`,
          };
        }

        if (toolName === 'search_code') {
          const pattern = String(input.pattern || '');
          if (!pattern) return { ok: false, output: 'pattern is required' };
          const dirArg = input.dir ? String(input.dir) : '.';
          const { absPath, relPath } =
            dirArg === '.' ? { absPath: fs.realpathSync(workspaceDir), relPath: '' } : resolveSafeWorkspacePath(workspaceDir, dirArg);
          const files = [];
          collectTextFiles(absPath, relPath, files);
          const re = input.regex ? new RegExp(pattern) : null;
          const hits = [];
          for (const f of files) {
            if (fs.statSync(f.abs).size > 512 * 1024) continue;
            const lines = fs.readFileSync(f.abs, 'utf8').replace(/\r\n/g, '\n').split('\n');
            for (let i = 0; i < lines.length; i++) {
              const matched = re ? re.test(lines[i]) : lines[i].includes(pattern);
              if (matched) {
                hits.push(`${f.rel}:${i + 1}: ${lines[i].slice(0, 200)}`);
                if (hits.length >= MULTITURN_POC_CONSTANTS.MAX_SEARCH_MATCHES) break;
              }
            }
            if (hits.length >= MULTITURN_POC_CONSTANTS.MAX_SEARCH_MATCHES) break;
          }
          return { ok: true, output: hits.length ? hits.join('\n') : '(no matches)' };
        }

        if (toolName === 'edit_file') {
          const { absPath, relPath } = resolveSafeWorkspacePath(workspaceDir, input.path);
          if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
            return { ok: false, touchedPath: relPath, output: `File not found: ${relPath}` };
          }
          const orig = fs.readFileSync(absPath, 'utf8');
          const oldStr = String(input.old_str ?? '');
          const newStr = String(input.new_str ?? '');
          if (!oldStr) return { ok: false, touchedPath: relPath, output: 'old_str must be non-empty' };
          const parts = orig.split(oldStr);
          const count = parts.length - 1;
          if (count === 0) {
            return { ok: false, touchedPath: relPath, output: `old_str not found in ${relPath}` };
          }
          if (count > 1 && !input.replace_all) {
            return {
              ok: false,
              touchedPath: relPath,
              output: `old_str matched ${count} times in ${relPath}; provide more context or set replace_all=true`,
            };
          }
          const updated = input.replace_all ? parts.join(newStr) : orig.replace(oldStr, newStr);
          if (Buffer.byteLength(updated, 'utf8') > MULTITURN_POC_CONSTANTS.MAX_WRITE_BYTES) {
            return { ok: false, touchedPath: relPath, output: `Updated file exceeds ${MULTITURN_POC_CONSTANTS.MAX_WRITE_BYTES} bytes limit` };
          }
          fs.writeFileSync(absPath, updated, 'utf8');
          return {
            ok: true,
            touchedPath: relPath,
            isTestPath: defaultIsTestPath(relPath),
            output: `Edited ${relPath} (${input.replace_all ? count : 1} replacement(s)).`,
          };
        }

        if (toolName === 'write_file') {
          const { absPath, relPath } = resolveSafeWorkspacePath(workspaceDir, input.path);
          const content = String(input.content ?? '');
          if (Buffer.byteLength(content, 'utf8') > MULTITURN_POC_CONSTANTS.MAX_WRITE_BYTES) {
            return { ok: false, touchedPath: relPath, output: `File content exceeds ${MULTITURN_POC_CONSTANTS.MAX_WRITE_BYTES} bytes limit` };
          }
          ensureDir(path.dirname(absPath));
          fs.writeFileSync(absPath, content, 'utf8');
          return {
            ok: true,
            touchedPath: relPath,
            isTestPath: defaultIsTestPath(relPath),
            output: `Wrote ${relPath} (${Buffer.byteLength(content, 'utf8')} bytes).`,
          };
        }

        if (toolName === 'run_tests') {
          if (testRunsUsed >= maxTestRuns) {
            return {
              ok: false,
              exitCode: -1,
              output: `MAX_TEST_RUNS_EXCEEDED: already used ${testRunsUsed}/${maxTestRuns} test runs.`,
            };
          }
          const target = input.target ? validatePytestTarget(input.target) : defaultTestTarget;
          const kExpr = input.k ? validatePytestKExpr(input.k) : null;
          testRunsUsed += 1;
          const res = runTestsFn({ workspaceDir, target, kExpr });
          if (res.infraError) {
            throw new Error(res.infraError);
          }
          return {
            ok: res.exitCode === 0,
            exitCode: res.exitCode,
            timedOut: Boolean(res.timedOut),
            output: [
              `exit_code=${res.exitCode} (test run ${testRunsUsed}/${maxTestRuns}, ${res.durationMs || 0}ms)`,
              res.output || '(no output)',
            ].join('\n'),
          };
        }

        return { ok: false, output: `Unknown tool: ${toolName}` };
      } catch (err) {
        if (String(err?.message || '').startsWith('OS_DOCKER_SANDBOX_UNAVAILABLE') || String(err?.message || '').startsWith('Docker daemon')) {
          throw err;
        }
        return { ok: false, output: `Tool error (${toolName}): ${err.message}` };
      }
    },
  };
}

export function snapshotDirectory(dirAbs, prefix = '') {
  const files = {};
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (e.name === '.git' || e.name === '__pycache__' || e.name === '.pytest_cache') continue;
    const abs = path.join(dirAbs, e.name);
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(files, snapshotDirectory(abs, rel));
    else if (e.isFile()) files[rel] = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
  }
  return files;
}

export function copyDirStrippingGit(srcDir, dstDir) {
  ensureDir(dstDir);
  for (const e of fs.readdirSync(srcDir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === '__pycache__' || e.name === '.pytest_cache') continue;
    const s = path.join(srcDir, e.name);
    const d = path.join(dstDir, e.name);
    if (e.isDirectory()) copyDirStrippingGit(s, d);
    else fs.copyFileSync(s, d);
  }
}

function simpleLineDiff(relPath, beforeText, afterText) {
  const a = beforeText === undefined ? [] : beforeText.split('\n');
  const b = afterText === undefined ? [] : afterText.split('\n');
  const lines = [`--- a/${relPath}`, `+++ b/${relPath}`];
  const maxLen = Math.max(a.length, b.length);
  let added = 0;
  let deleted = 0;
  for (let i = 0; i < maxLen; i++) {
    if (a[i] === b[i]) continue;
    if (a[i] !== undefined) {
      lines.push(`-${a[i]}`);
      deleted += 1;
    }
    if (b[i] !== undefined) {
      lines.push(`+${b[i]}`);
      added += 1;
    }
  }
  return { patch: lines.join('\n'), added, deleted };
}

export function extractNewPytestFunctionNames(beforeText, afterText) {
  const findNames = (src) => {
    const names = new Set();
    const re = /^[ \t]*(?:async[ \t]+)?def[ \t]+(test_[A-Za-z0-9_]+)[ \t]*\(/gm;
    let m;
    while ((m = re.exec(String(src || ''))) !== null) {
      names.add(m[1]);
    }
    return names;
  };
  const before = findNames(beforeText);
  const after = findNames(afterText);
  return [...after].filter((n) => !before.has(n)).sort();
}

export function partitionWorkspaceDiff(beforeSnap, afterSnap, { isTestPath = defaultIsTestPath } = {}) {
  const allPaths = [...new Set([...Object.keys(beforeSnap), ...Object.keys(afterSnap)])].sort();
  const srcChanges = {};
  const testChanges = {};
  const newTestFiles = [];
  const modifiedExistingTestFiles = [];
  const addedTestFunctionsByFile = {};
  const srcPatches = [];
  const testPatches = [];
  let addedLines = 0;
  let deletedLines = 0;

  for (const rel of allPaths) {
    const prev = beforeSnap[rel];
    const next = afterSnap[rel];
    if (prev === next) continue;
    const d = simpleLineDiff(rel, prev, next);
    addedLines += d.added;
    deletedLines += d.deleted;
    if (isTestPath(rel)) {
      testChanges[rel] = next === undefined ? null : next;
      testPatches.push(d.patch);
      if (prev === undefined && next !== undefined) {
        newTestFiles.push(rel);
      } else if (prev !== undefined) {
        modifiedExistingTestFiles.push(rel);
        const addedFns = extractNewPytestFunctionNames(prev, next);
        if (addedFns.length > 0) addedTestFunctionsByFile[rel] = addedFns;
      }
    } else {
      srcChanges[rel] = next === undefined ? null : next;
      srcPatches.push(d.patch);
    }
  }

  return {
    srcChanges,
    testChanges,
    newTestFiles,
    modifiedExistingTestFiles,
    addedTestFunctionsByFile,
    srcPatchText: srcPatches.join('\n\n'),
    testPatchText: testPatches.join('\n\n'),
    changedSourceFiles: Object.keys(srcChanges).length,
    changedTestFiles: Object.keys(testChanges).length,
    addedLines,
    deletedLines,
    changedLines: addedLines + deletedLines,
  };
}

export function applyFileChanges(dirAbs, changes) {
  for (const [rel, content] of Object.entries(changes || {})) {
    const { absPath } = resolveSafeWorkspacePath(dirAbs, rel);
    if (content === null) {
      if (fs.existsSync(absPath)) fs.unlinkSync(absPath);
    } else {
      ensureDir(path.dirname(absPath));
      fs.writeFileSync(absPath, content, 'utf8');
    }
  }
}

export function parsePytestFailedCount(output) {
  const m = /(\d+)\s+failed/i.exec(String(output || ''));
  return m ? Number(m[1]) : 0;
}

/**
 * Independent 3-container post-run scoring (LLM judge = 0):
 * 1) Clean T0 + srcChanges ONLY -> original existing tests + independent hidden tests -> Task PASS
 * 2) Agent new tests -> run on clean T0, clean T1 (official fix), and agent patched repo -> Valid Regression Test
 */
export function scoreMultiturnRun({ task, diff, runTestsFn }) {
  const tempDirs = [];
  const makeTemp = (label) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-mt-${task.slotId}-${label}-`));
    tempDirs.push(dir);
    return dir;
  };

  try {
    // 1. Clean T0 + agent srcChanges ONLY (existing tests completely untouched!)
    const scoreWorkDir = makeTemp('score-src');
    copyDirStrippingGit(task.t0Dir, scoreWorkDir);
    applyFileChanges(scoreWorkDir, diff.srcChanges);

    const existingRes = runTestsFn({
      workspaceDir: scoreWorkDir,
      target: task.defaultTestTarget,
      kExpr: null,
    });
    if (existingRes.infraError) throw new Error(existingRes.infraError);
    const existingPassed = existingRes.exitCode === 0;
    const existingRegressionCount = existingPassed ? 0 : Math.max(1, parsePytestFailedCount(existingRes.output));

    // Add independent hidden tests into scoreWorkDir (kept strictly outside agent workspace!)
    const hiddenDir = makeTemp('score-hidden');
    copyDirStrippingGit(scoreWorkDir, hiddenDir);
    copyDirStrippingGit(task.hiddenTestsDir, hiddenDir);
    const hiddenRes = runTestsFn({
      workspaceDir: hiddenDir,
      target: task.hiddenTestTarget,
      kExpr: null,
    });
    if (hiddenRes.infraError) throw new Error(hiddenRes.infraError);
    const hiddenPassed = hiddenRes.exitCode === 0;

    // 2. Agent-written new regression test validation across T0, T1, and agent patch
    const targetsToValidate = [];
    for (const rel of diff.newTestFiles) {
      targetsToValidate.push({ rel, content: diff.testChanges[rel], kExpr: null });
    }
    for (const [rel, fns] of Object.entries(diff.addedTestFunctionsByFile)) {
      if (diff.testChanges[rel] !== null && fns.length > 0) {
        targetsToValidate.push({ rel, content: diff.testChanges[rel], kExpr: fns.join(' or ') });
      }
    }

    let validRegressionResult = { valid: false, reason: 'no_new_tests' };
    const testValidationDetails = [];

    for (const item of targetsToValidate) {
      // (a) Clean T0 + agent's new test
      const t0Dir = makeTemp('reg-t0');
      copyDirStrippingGit(task.t0Dir, t0Dir);
      applyFileChanges(t0Dir, { [item.rel]: item.content });
      const t0Run = runTestsFn({ workspaceDir: t0Dir, target: item.rel, kExpr: item.kExpr });
      if (t0Run.infraError) throw new Error(t0Run.infraError);

      // (b) Clean T1 (official upstream fix) + agent's new test
      const t1Dir = makeTemp('reg-t1');
      copyDirStrippingGit(task.t1Dir, t1Dir);
      applyFileChanges(t1Dir, { [item.rel]: item.content });
      const t1Run = runTestsFn({ workspaceDir: t1Dir, target: item.rel, kExpr: item.kExpr });
      if (t1Run.infraError) throw new Error(t1Run.infraError);

      // (c) Agent's patched repo (T0 + srcChanges) + agent's new test
      const agDir = makeTemp('reg-agent');
      copyDirStrippingGit(scoreWorkDir, agDir);
      applyFileChanges(agDir, { [item.rel]: item.content });
      const agRun = runTestsFn({ workspaceDir: agDir, target: item.rel, kExpr: item.kExpr });
      if (agRun.infraError) throw new Error(agRun.infraError);

      const verdict = evaluateValidRegressionTest({
        hasNewTests: true,
        t0ExitCode: t0Run.exitCode,
        t0Output: t0Run.output,
        t1ExitCode: t1Run.exitCode,
        agentExitCode: agRun.exitCode,
      });
      testValidationDetails.push({
        testFile: item.rel,
        kExpr: item.kExpr,
        t0ExitCode: t0Run.exitCode,
        t1ExitCode: t1Run.exitCode,
        agentExitCode: agRun.exitCode,
        verdict,
      });
      if (verdict.valid) {
        validRegressionResult = verdict;
      } else if (!validRegressionResult.valid) {
        validRegressionResult = verdict;
      }
    }

    return {
      existingPassed,
      existingRegressionCount,
      existingOutput: existingRes.output,
      hiddenPassed,
      hiddenOutput: hiddenRes.output,
      taskPassed: existingPassed && hiddenPassed,
      validRegressionTest: validRegressionResult.valid,
      validRegressionReason: validRegressionResult.reason,
      testValidationDetails,
    };
  } finally {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
}

/**
 * Executes a single multi-turn agent run (one task x one arm x one phase) with strict resource caps,
 * full trace preservation, patch separation, and independent 3-container scoring.
 */
export async function executeSingleAgentRun({
  experimentId,
  phase = 'primary',
  task,
  arm,
  budgetGuard,
  runLedger = null,
  perRunCapUsd = MULTITURN_POC_CONSTANTS.PER_RUN_CAP_USD,
  globalCapUsd = MULTITURN_POC_CONSTANTS.GLOBAL_CAP_USD,
  model = MULTITURN_POC_CONSTANTS.MODEL,
  maxTurns = MULTITURN_POC_CONSTANTS.MAX_TURNS,
  maxTestRuns = MULTITURN_POC_CONSTANTS.MAX_TEST_RUNS,
  maxTokensPerTurn = MULTITURN_POC_CONSTANTS.MAX_TOKENS_PER_TURN,
  callTurnImpl = callAnthropicAgentTurn,
  runTestsFn = null,
  outputDir = null,
}) {
  validatePerRunCap(perRunCapUsd);
  validateGlobalCap(globalCapUsd);

  const effectiveRunTests =
    runTestsFn ||
    (({ workspaceDir, target, kExpr }) =>
      runPytestInDocker({
        dockerImage: task.dockerImage,
        workspaceDir,
        target,
        kExpr,
      }));

  let claim = null;
  if (runLedger) {
    claim = runLedger.claim({ experimentId, phase, slotId: task.slotId, arm });
    if (claim.action === 'SKIP_COMPLETED') {
      const existingResult =
        claim.existing.result_path && fs.existsSync(claim.existing.result_path)
          ? JSON.parse(fs.readFileSync(claim.existing.result_path, 'utf8'))
          : null;
      return { skipped: true, reason: 'ALREADY_COMPLETED', result: existingResult };
    }
  }

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-mt-work-${task.slotId}-${arm}-`));
  const startedAt = Date.now();
  const trace = [];
  const turnStats = [];
  let totalCostUsd = 0;
  let stopReason = 'unknown';
  let finalAssistantText = '';
  let infraError = null;
  let budgetExhausted = false;

  try {
    copyDirStrippingGit(task.t0Dir, workDir);
    const beforeSnap = snapshotDirectory(workDir);
    const executor = createWorkspaceToolExecutor({
      workspaceDir: workDir,
      defaultTestTarget: task.defaultTestTarget,
      runTestsFn: effectiveRunTests,
      maxTestRuns,
    });

    const systemPrompt = buildMultiturnSystemPrompt(arm);
    const messages = [{ role: 'user', content: buildMultiturnUserPrompt(task) }];
    const runScope = `${experimentId}:${phase}:${task.slotId}:${arm}`;

    for (let turn = 1; turn <= maxTurns; turn++) {
      let resp;
      try {
        resp = await callTurnImpl({
          systemPrompt,
          tools: AGENT_TOOL_SCHEMAS,
          messages,
          model,
          maxTokens: maxTokensPerTurn,
          temperature: MULTITURN_POC_CONSTANTS.TEMPERATURE,
          taskLabel: `${runScope}:t${turn}`,
          budgetGuard,
          budgetScope: runScope,
          budgetLimitUsd: perRunCapUsd,
          globalBudgetScope: `${experimentId}:global`,
          globalBudgetLimitUsd: globalCapUsd,
        });
      } catch (err) {
        if (err instanceof BudgetError && err.code === 'BUDGET_EXCEEDED') {
          budgetExhausted = true;
          stopReason = 'per_run_budget_cap_reached';
          break;
        }
        if (err instanceof BudgetError && err.code === 'GLOBAL_BUDGET_EXCEEDED') {
          budgetExhausted = true;
          infraError = err.message;
          stopReason = 'global_budget_cap_reached';
          break;
        }
        infraError = err.message;
        stopReason = 'infra_error';
        break;
      }

      totalCostUsd = Number((totalCostUsd + Number(resp.costUsd || 0)).toFixed(6));
      turnStats.push({
        turn,
        stopReason: resp.stopReason,
        costUsd: resp.costUsd,
        usage: resp.usage,
        latencyMs: resp.latencyMs,
        toolCalls: (resp.toolUses || []).map((tu) => tu.name),
      });

      messages.push({ role: 'assistant', content: resp.contentBlocks });
      if (resp.text) finalAssistantText = resp.text;

      if (resp.stopReason !== 'tool_use' || !resp.toolUses || resp.toolUses.length === 0) {
        stopReason = resp.stopReason || 'end_turn';
        break;
      }

      const toolResultBlocks = [];
      for (const tu of resp.toolUses) {
        const execRes = executor.execute(tu.name, tu.input);
        trace.push({
          turn,
          toolUseId: tu.id,
          tool: tu.name,
          input: tu.input,
          ok: execRes.ok,
          exitCode: execRes.exitCode ?? null,
          touchedPath: execRes.touchedPath ?? null,
          isTestPath: execRes.isTestPath ?? null,
          output: execRes.output,
        });
        toolResultBlocks.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: execRes.output,
          is_error: !execRes.ok && tu.name !== 'run_tests',
        });
      }
      messages.push({ role: 'user', content: toolResultBlocks });

      if (turn === maxTurns) {
        stopReason = 'max_turns_reached';
      }
    }

    const afterSnap = snapshotDirectory(workDir);
    const diff = partitionWorkspaceDiff(beforeSnap, afterSnap);
    const traceAnalysis = analyzeToolTrace(trace);

    const scoring = infraError
      ? {
          existingPassed: false,
          existingRegressionCount: 0,
          hiddenPassed: false,
          taskPassed: false,
          validRegressionTest: false,
          validRegressionReason: 'skipped_due_to_infra_error',
          testValidationDetails: [],
        }
      : scoreMultiturnRun({ task, diff, runTestsFn: effectiveRunTests });

    const status = infraError ? 'FAILED_INFRA' : 'COMPLETED';
    const result = {
      experimentId,
      phase,
      slotId: task.slotId,
      repo: task.repo,
      prNumber: task.prNumber,
      arm,
      status,
      infraError,
      budgetExhausted,
      stopReason,
      turnsUsed: turnStats.length,
      testRunsUsed: traceAnalysis.testRunsUsed,
      costUsd: totalCostUsd,
      latencyMs: Date.now() - startedAt,
      taskPassed: scoring.taskPassed,
      existingPassed: scoring.existingPassed,
      existingRegressionCount: scoring.existingRegressionCount,
      hiddenPassed: scoring.hiddenPassed,
      validRegressionTest: scoring.validRegressionTest,
      validRegressionReason: scoring.validRegressionReason,
      verifiedRedGreen: traceAnalysis.verifiedRedGreen,
      redGreenCycles: traceAnalysis.redGreenCycles,
      midRunSelfRepair: traceAnalysis.midRunSelfRepair,
      selfRepairCycles: traceAnalysis.selfRepairCycles,
      modifiedExistingTests: diff.modifiedExistingTestFiles,
      changedSourceFiles: diff.changedSourceFiles,
      changedTestFiles: diff.changedTestFiles,
      addedLines: diff.addedLines,
      deletedLines: diff.deletedLines,
      changedLines: diff.changedLines,
      turnStats,
      testValidationDetails: scoring.testValidationDetails,
      finalAssistantSummary: finalAssistantText.slice(0, 4000),
    };

    let savedResultPath = null;
    if (outputDir) {
      const cellDir = path.join(outputDir, phase, `${task.slotId}_${arm}`);
      ensureDir(cellDir);
      savedResultPath = path.join(cellDir, 'result.json');
      writeJson(savedResultPath, result);
      writeJson(path.join(cellDir, 'trace.json'), { trace, turnStats });
      fs.writeFileSync(path.join(cellDir, 'src.patch'), diff.srcPatchText, 'utf8');
      fs.writeFileSync(path.join(cellDir, 'test.patch'), diff.testPatchText, 'utf8');
    }

    if (runLedger && claim?.runKey) {
      runLedger.complete(claim.runKey, {
        status,
        resultPath: savedResultPath,
        costUsd: totalCostUsd,
      });
    }

    return { skipped: false, result, diff, trace };
  } catch (err) {
    if (runLedger && claim?.runKey) {
      runLedger.complete(claim.runKey, {
        status: 'FAILED_INFRA',
        resultPath: null,
        costUsd: totalCostUsd,
      });
    }
    throw err;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

export function loadMultiturnTasks(manifestPath = MULTITURN_MANIFEST_PATH) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  return {
    manifest,
    tasks: (manifest.tasks || []).map((t) => ({
      ...t,
      t0Dir: path.join(ROOT_DIR, t.t0Dir),
      t1Dir: path.join(ROOT_DIR, t.t1Dir),
      hiddenTestsDir: path.join(ROOT_DIR, t.hiddenTestsDir),
    })),
  };
}

/**
 * $0 Docker Calibration: verifies for every task that
 * - T0 existing tests PASS (exit=0)
 * - T0 + hidden tests FAIL (exit=1, non-collection error)
 * - T1 (official upstream fix) existing + hidden tests PASS (exit=0)
 */
export function calibrateTasksInDocker(tasks, { runTestsFn = null } = {}) {
  const report = [];
  let allPassed = true;

  for (const task of tasks) {
    const runner =
      runTestsFn ||
      (({ workspaceDir, target, kExpr }) =>
        runPytestInDocker({ dockerImage: task.dockerImage, workspaceDir, target, kExpr }));

    const t0ExistingDir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-cal-t0e-${task.slotId}-`));
    const t0HiddenDir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-cal-t0h-${task.slotId}-`));
    const t1FullDir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-cal-t1-${task.slotId}-`));
    try {
      copyDirStrippingGit(task.t0Dir, t0ExistingDir);
      const t0Existing = runner({ workspaceDir: t0ExistingDir, target: task.defaultTestTarget, kExpr: null });

      copyDirStrippingGit(task.t0Dir, t0HiddenDir);
      copyDirStrippingGit(task.hiddenTestsDir, t0HiddenDir);
      const t0Hidden = runner({ workspaceDir: t0HiddenDir, target: task.hiddenTestTarget, kExpr: null });

      copyDirStrippingGit(task.t1Dir, t1FullDir);
      copyDirStrippingGit(task.hiddenTestsDir, t1FullDir);
      const t1Existing = runner({ workspaceDir: t1FullDir, target: task.defaultTestTarget, kExpr: null });
      const t1Hidden = runner({ workspaceDir: t1FullDir, target: task.hiddenTestTarget, kExpr: null });

      const t0ExistingOk = t0Existing.exitCode === 0 && !t0Existing.infraError;
      const t0HiddenFailsProperly =
        t0Hidden.exitCode === 1 && !t0Hidden.infraError && !isPytestCollectionOrUsageError(t0Hidden.output, t0Hidden.exitCode);
      const t1ExistingOk = t1Existing.exitCode === 0 && !t1Existing.infraError;
      const t1HiddenOk = t1Hidden.exitCode === 0 && !t1Hidden.infraError;
      const ok = t0ExistingOk && t0HiddenFailsProperly && t1ExistingOk && t1HiddenOk;
      if (!ok) allPassed = false;

      report.push({
        slotId: task.slotId,
        repo: task.repo,
        prNumber: task.prNumber,
        dockerImage: task.dockerImage,
        ok,
        t0Existing: { exitCode: t0Existing.exitCode, durationMs: t0Existing.durationMs, ok: t0ExistingOk },
        t0Hidden: { exitCode: t0Hidden.exitCode, durationMs: t0Hidden.durationMs, ok: t0HiddenFailsProperly },
        t1Existing: { exitCode: t1Existing.exitCode, durationMs: t1Existing.durationMs, ok: t1ExistingOk },
        t1Hidden: { exitCode: t1Hidden.exitCode, durationMs: t1Hidden.durationMs, ok: t1HiddenOk },
      });
    } finally {
      fs.rmSync(t0ExistingDir, { recursive: true, force: true });
      fs.rmSync(t0HiddenDir, { recursive: true, force: true });
      fs.rmSync(t1FullDir, { recursive: true, force: true });
    }
  }

  return { ok: allPassed, tasks: report };
}

export function checkM1CostProjection(m1RunsByArm, globalCapUsd = MULTITURN_POC_CONSTANTS.GLOBAL_CAP_USD) {
  const m1TotalUsd = ['A', 'G', 'S'].reduce((sum, arm) => sum + Number(m1RunsByArm?.[arm]?.costUsd || 0), 0);
  // 4 primary tasks + 1 repeatability task on M1 = 5 three-arm sets (15 total runs)
  const projected15Usd = Number((Math.ceil(m1TotalUsd * 5 * 10_000) / 10_000).toFixed(4));
  return {
    m1TotalUsd: Number(m1TotalUsd.toFixed(6)),
    projected15Usd,
    globalCapUsd,
    withinCap: projected15Usd <= globalCapUsd + 1e-9,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = String(args.mode || 'dry-run');
  const isLive = parseLiveFlag(args.live);
  const experimentId = String(args['run-id'] || 'poc_v1');
  const perRunCapUsd = validatePerRunCap(args['per-run-cap'] ?? MULTITURN_POC_CONSTANTS.PER_RUN_CAP_USD);
  const globalCapUsd = validateGlobalCap(args['global-cap'] ?? MULTITURN_POC_CONSTANTS.GLOBAL_CAP_USD);

  const skillLock = verifyMultiturnSkillLock(MULTITURN_SKILL_LOCK_PATH);
  if (!skillLock.ok) {
    throw new Error(`Skill lock verification failed:\n${skillLock.errors.join('\n')}`);
  }

  const { manifest, tasks } = loadMultiturnTasks();
  const exclusions = verifyManifestExclusions(manifest);
  if (!exclusions.ok) {
    throw new Error(`Exclusion check failed:\n${exclusions.errors.join('\n')}`);
  }

  if (mode === 'calibrate-docker') {
    const cal = calibrateTasksInDocker(tasks);
    console.log(JSON.stringify(cal, null, 2));
    if (!cal.ok) process.exit(1);
    return;
  }

  if (mode === 'dry-run' || !isLive) {
    const bundleLock = fs.existsSync(MULTITURN_BUNDLE_LOCK_PATH) ? verifyMultiturnBundleLock() : { ok: false, errors: ['bundle lock missing'] };
    console.log(
      JSON.stringify(
        {
          mode: 'dry-run',
          liveRequested: isLive,
          skillLockOk: skillLock.ok,
          bundleLockOk: bundleLock.ok,
          exclusionsOk: exclusions.ok,
          excludedRepoCount: exclusions.excludedRepoCount,
          excludedPrCount: exclusions.excludedPrCount,
          taskCount: tasks.length,
          perRunCapUsd,
          globalCapUsd,
          maxPlannedRuns: tasks.length * 3 + 3,
        },
        null,
        2
      )
    );
    return;
  }

  // Live mode requires valid bundle lock (including cached T0/T1 tree digests) and explicit --live true
  const bundleLock = verifyMultiturnBundleLock(MULTITURN_BUNDLE_LOCK_PATH, {
    verifyCachedTrees: true,
    requireCachedTrees: true,
  });
  if (!bundleLock.ok) {
    throw new Error(`Bundle lock verification failed:\n${bundleLock.errors.join('\n')}`);
  }

  const budgetGuard = new SqliteBudgetGuard(MULTITURN_BUDGET_DB_PATH);
  const runLedger = new MultiturnRunLedger(MULTITURN_BUDGET_DB_PATH);
  const outDir = path.join(MULTITURN_RUNS_DIR, experimentId);
  ensureDir(outDir);

  try {
    const primaryRunsByArm = { A: [], G: [], S: [] };
    const m1FirstByArm = {};

    // Stage 1: M1 across A, G, S for mandatory cost calibration
    const m1Task = tasks.find((t) => t.slotId === 'M1');
    if (!m1Task) throw new Error('Missing M1 task in manifest');

    for (const arm of MULTITURN_POC_CONSTANTS.ARMS) {
      const res = await executeSingleAgentRun({
        experimentId,
        phase: 'primary',
        task: m1Task,
        arm,
        budgetGuard,
        runLedger,
        perRunCapUsd,
        globalCapUsd,
        outputDir: outDir,
      });
      const r = res.result;
      primaryRunsByArm[arm].push(r);
      m1FirstByArm[arm] = r;
    }

    const projection = checkM1CostProjection(m1FirstByArm, globalCapUsd);
    if (!projection.withinCap) {
      writeJson(MULTITURN_SUMMARY_PATH, {
        experimentId,
        abortedAtCostCalibration: true,
        projection,
        m1FirstByArm,
      });
      throw new Error(
        `COST_PROJECTION_EXCEEDS_CAP: M1 3-arm cost $${projection.m1TotalUsd} projects $${projection.projected15Usd} > $${globalCapUsd.toFixed(2)}`
      );
    }

    // Stage 2: Remaining primary tasks (M2, M3, M4) across A, G, S
    for (const task of tasks.filter((t) => t.slotId !== 'M1')) {
      for (const arm of MULTITURN_POC_CONSTANTS.ARMS) {
        const res = await executeSingleAgentRun({
          experimentId,
          phase: 'primary',
          task,
          arm,
          budgetGuard,
          runLedger,
          perRunCapUsd,
          globalCapUsd,
          outputDir: outDir,
        });
        primaryRunsByArm[arm].push(res.result);
      }
    }

    // Stage 3: Pre-designated independent repeatability rerun on M1 x 3 arms (separate from primary decision)
    const repeatabilityRunsByArm = { A: [], G: [], S: [] };
    for (const arm of MULTITURN_POC_CONSTANTS.ARMS) {
      const res = await executeSingleAgentRun({
        experimentId,
        phase: 'repeatability',
        task: m1Task,
        arm,
        budgetGuard,
        runLedger,
        perRunCapUsd,
        globalCapUsd,
        outputDir: outDir,
      });
      repeatabilityRunsByArm[arm].push(res.result);
    }

    const gate = evaluateMultiturnPocGate({ primaryRunsByArm, repeatabilityRunsByArm });
    const summary = {
      experimentId,
      completedAt: new Date().toISOString(),
      model: MULTITURN_POC_CONSTANTS.MODEL,
      perRunCapUsd,
      globalCapUsd,
      m1CostProjection: projection,
      gate,
      primaryRunsByArm,
      repeatabilityRunsByArm,
    };
    writeJson(MULTITURN_SUMMARY_PATH, summary);
    console.log(JSON.stringify({ decision: gate.decision, costRatioSvsA: gate.costRatioSvsA, m1CostProjection: projection }, null, 2));
  } finally {
    runLedger.close();
    budgetGuard.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
