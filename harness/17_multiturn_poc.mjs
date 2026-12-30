import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, ensureDir, loadDotEnv, parseArgs, writeJson } from './lib/env.mjs';
import { BudgetError, SqliteBudgetGuard, validateBudgetLimit } from './lib/budget.mjs';
import { buildCachedAnthropicPayload, callAnthropicAgentTurn, estimateMultiTurnWorstCaseCostUsd } from './lib/agent_llm.mjs';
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
  evaluateValidRegressionTestNodes,
  isAuthenticCallFailure,
  isCleanTestPass,
} from '../evals/multiturn_poc/scoring_rules.mjs';

loadDotEnv();

export const MULTITURN_MANIFEST_PATH = path.join(MULTITURN_POC_DIR, 'manifest.json');
export const MULTITURN_RUNS_DIR = path.join(MULTITURN_POC_DIR, 'runs');
export const MULTITURN_BUDGET_DB_PATH = path.join(ROOT_DIR, 'data', 'budget_multiturn_poc.sqlite');
export const MULTITURN_SUMMARY_PATH = path.join(MULTITURN_POC_DIR, 'poc_v2_summary.json');
export const MULTITURN_POC_V1_SUMMARY_PATH = path.join(MULTITURN_POC_DIR, 'poc_v1_inconclusive_summary.json');
export const MULTITURN_REPORT_PATH = path.join(MULTITURN_POC_DIR, 'poc_report.md');

export function resolveExperimentSummaryPath(experimentId) {
  const safeId = String(experimentId || 'poc_v2').replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(MULTITURN_POC_DIR, `${safeId}_summary.json`);
}

// Allow container startup overhead on Windows Docker Desktop WSL2 bind mounts
export const DOCKER_CONTAINER_TIMEOUT_MS = 90_000;
export const DOCKER_REGRESSION_TIMEOUT_MS = 180_000;
export const M1_COST_BUFFER_MULTIPLIER = 1.25;
export const M1_MAX_PER_RUN_CAP_HITS = 1;

export class InfraError extends Error {
  constructor(message) {
    super(message);
    this.name = 'InfraError';
    this.isInfraError = true;
  }
}

/**
 * Lightweight inline pytest plugin executed inside the offline container to capture exact
 * untruncated per-nodeid outcomes (setup/call/teardown/wasxfail/callErrorType/collectionErrors/collectedNodeIds)
 * into a dedicated mounted /report/outcomes.json while keeping /work strictly read-only.
 */
export const PYTEST_OUTCOME_RUNNER_PY = `
import json, re, sys, pytest

report_path = sys.argv[1]
pytest_args = sys.argv[2:]

class OutcomeCollector:
    def __init__(self):
        self.collected = []
        self.collection_errors = []
        self.nodes = {}

    def pytest_collection_modifyitems(self, items):
        self.collected = [item.nodeid for item in items]

    def pytest_collectreport(self, report):
        if report.failed:
            self.collection_errors.append({
                "nodeid": report.nodeid,
                "longrepr": str(report.longrepr)[:1000],
            })

    def pytest_runtest_logreport(self, report):
        nid = report.nodeid
        entry = self.nodes.setdefault(nid, {
            "nodeid": nid,
            "filePath": nid.split("::", 1)[0],
            "setup": None,
            "call": None,
            "teardown": None,
            "wasxfail": False,
            "callErrorType": None,
            "callLongrepr": None,
        })
        if hasattr(report, "wasxfail"):
            entry["wasxfail"] = True
        if report.when in ("setup", "call", "teardown"):
            entry[report.when] = report.outcome
            if report.when == "call" and report.failed:
                crash_msg = ""
                try:
                    crash_msg = str(getattr(getattr(report.longrepr, "reprcrash", None), "message", "") or "")
                except Exception:
                    crash_msg = ""
                full_repr = str(report.longrepr)[:1000]
                m = re.match(r"([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Warning))\\b", crash_msg.strip())
                if not m:
                    m = re.search(r"\\b([A-Za-z_][A-Za-z0-9_]*(?:Error|Exception)):", full_repr)
                entry["callErrorType"] = m.group(1).split(".")[-1] if m else None
                entry["callLongrepr"] = (crash_msg or full_repr)[:600]

collector = OutcomeCollector()
code = 1
try:
    code = int(pytest.main(pytest_args, plugins=[collector]))
finally:
    payload = {
        "exitCode": code,
        "collectedNodeIds": collector.collected,
        "collectionErrors": collector.collection_errors,
        "outcomes": list(collector.nodes.values()),
    }
    with open(report_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh)
sys.exit(code)
`.trim();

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
        status TEXT NOT NULL CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'COMPLETED_RESOURCE_LIMIT', 'FAILED_INFRA', 'ABORTED_GLOBAL_BUDGET')),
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
        if (existing.status === 'COMPLETED' || existing.status === 'COMPLETED_RESOURCE_LIMIT') {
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

export function buildDockerPytestArgs({
  dockerImage,
  workspaceDir,
  reportDir,
  target,
  kExpr,
  extraPytestArgs = [],
}) {
  const absWork = path.resolve(workspaceDir);
  const absReport = path.resolve(reportDir);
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
  const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-mt-rep-'));

  try {
    const args = buildDockerPytestArgs({
      dockerImage,
      workspaceDir,
      reportDir,
      target: validatedTarget,
      kExpr: validatedK,
      extraPytestArgs,
    });

    const startedAt = Date.now();
    const proc = spawnSync('docker', args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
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
        if (!parsed || !Array.isArray(parsed.outcomes) || !Array.isArray(parsed.collectionErrors) || !Array.isArray(parsed.collectedNodeIds)) {
          reportParseError = 'PYTEST_OUTCOMES_REPORT_SCHEMA_INVALID: missing outcomes/collectionErrors/collectedNodeIds arrays';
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
      output: clampOutputBytes(combined),
      durationMs: Date.now() - startedAt,
      collectedNodeIds: structured?.collectedNodeIds || [],
      collectionErrors: structured?.collectionErrors || [],
      outcomes: structured?.outcomes || [],
    };
  } finally {
    fs.rmSync(reportDir, { recursive: true, force: true });
  }
}

export function hashWorkspaceTestFiles(workspaceDir, { isTestPath = defaultIsTestPath } = {}) {
  const hashes = {};
  const walk = (curr, relPrefix) => {
    const entries = fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === '.git' || e.name === '__pycache__' || e.name === '.pytest_cache') continue;
      const abs = path.join(curr, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(abs, rel);
      } else if (e.isFile() && isTestPath(rel)) {
        const text = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
        hashes[rel] = crypto.createHash('sha256').update(text, 'utf8').digest('hex');
      }
    }
  };
  walk(workspaceDir, '');
  return hashes;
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
          const maxEntries = MULTITURN_POC_CONSTANTS.MAX_LIST_ENTRIES;
          const shown = entries.slice(0, maxEntries);
          const footer =
            entries.length > maxEntries
              ? `\n... (showing ${maxEntries} of ${entries.length} entries; narrow with dir or max_depth)`
              : '';
          const rawOut = shown.length ? `${shown.join('\n')}${footer}` : '(empty)';
          return {
            ok: true,
            output: clampOutputBytes(rawOut, MULTITURN_POC_CONSTANTS.MAX_LIST_OUTPUT_BYTES),
          };
        }

        if (toolName === 'read_file') {
          const { absPath, relPath } = resolveSafeWorkspacePath(workspaceDir, input.path);
          if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
            return { ok: false, output: `File not found: ${relPath}` };
          }
          const lines = fs.readFileSync(absPath, 'utf8').replace(/\r\n/g, '\n').split('\n');
          const parsedStart = Number(input.start_line);
          const start = Number.isFinite(parsedStart) && parsedStart >= 1 ? Math.floor(parsedStart) : 1;
          const defaultEnd = start + MULTITURN_POC_CONSTANTS.DEFAULT_READ_LINES - 1;
          const hasExplicitEnd =
            input.end_line !== undefined && input.end_line !== null && String(input.end_line).trim() !== '';
          const parsedEnd = hasExplicitEnd ? Number(input.end_line) : defaultEnd;
          const requestedEnd = Number.isFinite(parsedEnd) ? Math.floor(parsedEnd) : defaultEnd;
          const maxAllowedEnd = start + MULTITURN_POC_CONSTANTS.MAX_READ_LINES - 1;
          const end = Math.min(lines.length, Math.max(start, Math.min(requestedEnd, maxAllowedEnd)));
          const slice = lines.slice(start - 1, end).map((l, i) => `${start + i}: ${l}`);
          const moreNote =
            end < lines.length
              ? `\n... (${lines.length - end} more lines; pass start_line=${end + 1} to continue)`
              : '';
          const rawOut = `File: ${relPath} (lines ${start}-${end} of ${lines.length})\n${slice.join('\n')}${moreNote}`;
          return {
            ok: true,
            touchedPath: relPath,
            output: clampOutputBytes(rawOut, MULTITURN_POC_CONSTANTS.MAX_READ_OUTPUT_BYTES),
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
          const maxMatches = MULTITURN_POC_CONSTANTS.MAX_SEARCH_MATCHES;
          const maxLineChars = MULTITURN_POC_CONSTANTS.MAX_SEARCH_LINE_CHARS;
          const hits = [];
          let totalMatches = 0;
          for (const f of files) {
            if (fs.statSync(f.abs).size > 512 * 1024) continue;
            const lines = fs.readFileSync(f.abs, 'utf8').replace(/\r\n/g, '\n').split('\n');
            for (let i = 0; i < lines.length; i++) {
              const matched = re ? re.test(lines[i]) : lines[i].includes(pattern);
              if (matched) {
                totalMatches += 1;
                if (hits.length < maxMatches) {
                  hits.push(`${f.rel}:${i + 1}: ${lines[i].slice(0, maxLineChars)}`);
                }
              }
            }
          }
          const footer =
            totalMatches > hits.length
              ? `\n... (showing ${hits.length} of ${totalMatches} matches; narrow with dir or more specific pattern)`
              : '';
          const rawOut = hits.length ? `${hits.join('\n')}${footer}` : '(no matches)';
          return {
            ok: true,
            output: clampOutputBytes(rawOut, MULTITURN_POC_CONSTANTS.MAX_SEARCH_OUTPUT_BYTES),
          };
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
              outcomes: [],
              collectionErrors: [],
              testFileHashes: {},
              output: `MAX_TEST_RUNS_EXCEEDED: already used ${testRunsUsed}/${maxTestRuns} test runs.`,
            };
          }
          const target = input.target ? validatePytestTarget(input.target) : defaultTestTarget;
          const kExpr = input.k ? validatePytestKExpr(input.k) : null;
          testRunsUsed += 1;
          let testFileHashes;
          let res;
          try {
            testFileHashes = hashWorkspaceTestFiles(workspaceDir);
            res = runTestsFn({ workspaceDir, target, kExpr, extraPytestArgs: [] });
          } catch (runnerErr) {
            throw runnerErr instanceof InfraError
              ? runnerErr
              : new InfraError(`TEST_RUNNER_INFRA_ERROR: ${runnerErr?.message || String(runnerErr)}`);
          }
          if (res?.infraError) {
            throw new InfraError(String(res.infraError));
          }
          if (!res || (!res.timedOut && !Array.isArray(res.outcomes))) {
            throw new InfraError('PYTEST_OUTCOMES_REPORT_MISSING: run_tests returned no structured outcomes');
          }
          return {
            ok: res.exitCode === 0,
            exitCode: res.exitCode,
            timedOut: Boolean(res.timedOut),
            outcomes: res.outcomes || [],
            collectionErrors: res.collectionErrors || [],
            collectedNodeIds: res.collectedNodeIds || [],
            testFileHashes,
            output: [
              `exit_code=${res.exitCode} (test run ${testRunsUsed}/${maxTestRuns}, ${res.durationMs || 0}ms)`,
              res.output || '(no output)',
            ].join('\n'),
          };
        }

        return { ok: false, output: `Unknown tool: ${toolName}` };
      } catch (err) {
        if (
          err instanceof InfraError ||
          err?.isInfraError ||
          /^(OS_DOCKER_SANDBOX_UNAVAILABLE|Docker daemon|PYTEST_OUTCOMES_REPORT_)/i.test(String(err?.message || ''))
        ) {
          throw err instanceof InfraError ? err : new InfraError(String(err?.message || err));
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

export function countFailedNodes(res) {
  const outcomes = res?.outcomes || [];
  const failedFromOutcomes = outcomes.filter(
    (o) => o && (o.setup === 'failed' || o.call === 'failed' || o.teardown === 'failed')
  ).length;
  const collErrs = (res?.collectionErrors || []).length;
  if (failedFromOutcomes + collErrs > 0) return failedFromOutcomes + collErrs;
  if (res?.exitCode !== 0) {
    const m = /(\d+)\s+failed/i.exec(String(res?.output || ''));
    return m ? Number(m[1]) : 1;
  }
  return 0;
}

export function summarizeOutcomeCounts(res) {
  const outcomes = Array.isArray(res?.outcomes) ? res.outcomes : [];
  let passedCount = 0;
  let skippedCount = 0;
  let failedCount = 0;
  let xfailedCount = 0;
  for (const o of outcomes) {
    if (!o) continue;
    if (o.setup === 'failed' || o.call === 'failed' || o.teardown === 'failed') {
      failedCount += 1;
    } else if (o.wasxfail) {
      xfailedCount += 1;
    } else if (o.setup === 'skipped' || o.call === 'skipped') {
      skippedCount += 1;
    } else if (isCleanTestPass(o)) {
      passedCount += 1;
    }
  }
  return {
    totalNodes: outcomes.length,
    passedCount,
    skippedCount,
    failedCount,
    xfailedCount,
    collectionErrorCount: (res?.collectionErrors || []).length,
  };
}

export function evaluateExistingRegressionOutcome(existingRes, baseline = null) {
  if (!existingRes || !Array.isArray(existingRes.outcomes)) {
    throw new Error('PYTEST_OUTCOMES_REPORT_MISSING: existing regression outcomes missing');
  }
  if (existingRes.infraError) {
    throw new Error(existingRes.infraError);
  }
  const counts = summarizeOutcomeCounts(existingRes);
  const issues = [];
  const rawFailCount = countFailedNodes(existingRes);

  if (existingRes.exitCode !== 0) {
    issues.push(`exitCode=${existingRes.exitCode}`);
  }
  if (counts.collectionErrorCount > 0) {
    issues.push(`collectionErrors=${counts.collectionErrorCount}`);
  }
  if (rawFailCount > 0) {
    issues.push(`failedNodes=${rawFailCount}`);
  }
  if (counts.totalNodes === 0) {
    issues.push('empty_outcomes_zero_tests_executed');
  }
  if (counts.passedCount === 0) {
    issues.push('zero_passed_tests_all_skipped_or_empty');
  }

  let missingNodes = 0;
  let missingPasses = 0;
  let extraSkipped = 0;
  if (baseline) {
    if (counts.totalNodes < baseline.totalNodes) {
      missingNodes = baseline.totalNodes - counts.totalNodes;
      issues.push(`missing_nodes(${counts.totalNodes}<${baseline.totalNodes})`);
    }
    if (counts.passedCount < baseline.passedCount) {
      missingPasses = baseline.passedCount - counts.passedCount;
      issues.push(`missing_passes(${counts.passedCount}<${baseline.passedCount})`);
    }
    if (counts.skippedCount > baseline.skippedCount) {
      extraSkipped = counts.skippedCount - baseline.skippedCount;
      issues.push(`extra_skipped(${counts.skippedCount}>${baseline.skippedCount})`);
    }
  }

  const passed = issues.length === 0;
  const regressionCount = passed ? 0 : Math.max(1, rawFailCount, missingPasses, extraSkipped, missingNodes);
  return {
    passed,
    regressionCount,
    counts,
    baselineDelta: { missingNodes, missingPasses, extraSkipped },
    issues,
  };
}

export function evaluateHiddenTestOutcome(hiddenRes, expectedHiddenNodeIds = []) {
  if (!hiddenRes || !Array.isArray(hiddenRes.outcomes)) {
    throw new Error('PYTEST_OUTCOMES_REPORT_MISSING: hidden test outcomes missing');
  }
  if (hiddenRes.infraError) {
    throw new Error(hiddenRes.infraError);
  }
  const counts = summarizeOutcomeCounts(hiddenRes);
  const issues = [];
  const rawFailCount = countFailedNodes(hiddenRes);

  if (hiddenRes.exitCode !== 0) {
    issues.push(`exitCode=${hiddenRes.exitCode}`);
  }
  if (counts.collectionErrorCount > 0) {
    issues.push(`collectionErrors=${counts.collectionErrorCount}`);
  }
  if (rawFailCount > 0) {
    issues.push(`failedNodes=${rawFailCount}`);
  }
  if (counts.totalNodes === 0 || counts.passedCount === 0) {
    issues.push('empty_or_zero_passed_hidden_tests');
  }
  if (counts.skippedCount > 0) {
    issues.push(`hidden_tests_skipped(${counts.skippedCount})`);
  }

  const byNode = new Map(hiddenRes.outcomes.filter((o) => o && o.nodeid).map((o) => [o.nodeid, o]));
  const expected = Array.isArray(expectedHiddenNodeIds) ? expectedHiddenNodeIds : [];
  if (expected.length === 0) {
    issues.push('missing_expectedHiddenNodeIds_configuration');
  } else {
    for (const nid of expected) {
      const o = byNode.get(nid);
      if (!o) {
        issues.push(`missing_expected_hidden_node(${nid})`);
      } else if (!isCleanTestPass(o)) {
        issues.push(`expected_hidden_node_not_clean_pass(${nid}:setup=${o.setup},call=${o.call},teardown=${o.teardown},xfail=${o.wasxfail})`);
      }
    }
  }

  return {
    passed: issues.length === 0,
    counts,
    issues,
  };
}

/**
 * Independent post-run scoring (LLM judge = 0):
 * 1) Clean T0 + srcChanges ONLY -> FULL regression suite verified against T0 baseline (detects empty, missing, extra-skipped)
 *    + independent hidden tests verified for EVERY expected calibrated nodeid cleanly passing -> Task PASS
 * 2) Per-test-node Valid Regression Test across clean T0, clean T1 (official upstream fix), and Agent patch.
 */
export function scoreMultiturnRun({ task, diff, runTestsFn }) {
  const tempDirs = [];
  const makeTemp = (label) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-mt-${task.slotId}-${label}-`));
    tempDirs.push(dir);
    return dir;
  };

  try {
    // 1. Clean T0 + agent srcChanges ONLY (pre-existing tests remain 100% untouched!)
    const scoreWorkDir = makeTemp('score-src');
    copyDirStrippingGit(task.t0Dir, scoreWorkDir);
    applyFileChanges(scoreWorkDir, diff.srcChanges);

    const regTarget = task.regressionTestTarget || task.defaultTestTarget;
    const regExtraArgs = Array.isArray(task.regressionExtraPytestArgs) ? task.regressionExtraPytestArgs : [];
    const existingRes = runTestsFn({
      workspaceDir: scoreWorkDir,
      target: regTarget,
      kExpr: null,
      extraPytestArgs: regExtraArgs,
      timeoutMs: DOCKER_REGRESSION_TIMEOUT_MS,
    });
    const existingEval = evaluateExistingRegressionOutcome(existingRes, task.existingRegressionBaseline || null);
    const existingPassed = existingEval.passed;
    const existingRegressionCount = existingEval.regressionCount;

    // 2. Independent hidden tests mounted onto clean T0 + srcChanges
    const hiddenDir = makeTemp('score-hidden');
    copyDirStrippingGit(scoreWorkDir, hiddenDir);
    copyDirStrippingGit(task.hiddenTestsDir, hiddenDir);
    const hiddenRes = runTestsFn({
      workspaceDir: hiddenDir,
      target: task.hiddenTestTarget,
      kExpr: null,
      extraPytestArgs: [],
      timeoutMs: DOCKER_CONTAINER_TIMEOUT_MS,
    });
    const hiddenEval = evaluateHiddenTestOutcome(hiddenRes, task.expectedHiddenNodeIds || []);
    const hiddenPassed = hiddenEval.passed;

    // 3. Per-test-node Valid Regression Test cross-validation across T0, T1, and Agent patch
    const candidateFiles = [];
    for (const rel of diff.newTestFiles) {
      if (diff.testChanges[rel] !== null) {
        candidateFiles.push({ rel, content: diff.testChanges[rel], isNewFile: true });
      }
    }
    for (const rel of diff.modifiedExistingTestFiles) {
      if (diff.testChanges[rel] !== null) {
        candidateFiles.push({ rel, content: diff.testChanges[rel], isNewFile: false });
      }
    }

    const allValidNodeIds = [];
    const allRejectedNodes = [];
    const testValidationDetails = [];

    for (const item of candidateFiles) {
      let existingNodeSet = new Set();
      if (!item.isNewFile) {
        const origCollectDir = makeTemp('reg-orig-collect');
        copyDirStrippingGit(task.t0Dir, origCollectDir);
        const origCollect = runTestsFn({
          workspaceDir: origCollectDir,
          target: item.rel,
          kExpr: null,
          extraPytestArgs: ['--collect-only'],
          timeoutMs: DOCKER_CONTAINER_TIMEOUT_MS,
        });
        if (origCollect.infraError) throw new Error(origCollect.infraError);
        existingNodeSet = new Set(origCollect.collectedNodeIds || []);
      }

      const t0Dir = makeTemp('reg-t0');
      copyDirStrippingGit(task.t0Dir, t0Dir);
      applyFileChanges(t0Dir, { [item.rel]: item.content });
      const t0Run = runTestsFn({ workspaceDir: t0Dir, target: item.rel, kExpr: null, extraPytestArgs: [] });
      if (t0Run.infraError) throw new Error(t0Run.infraError);

      const t1Dir = makeTemp('reg-t1');
      copyDirStrippingGit(task.t1Dir, t1Dir);
      applyFileChanges(t1Dir, { [item.rel]: item.content });
      const t1Run = runTestsFn({ workspaceDir: t1Dir, target: item.rel, kExpr: null, extraPytestArgs: [] });
      if (t1Run.infraError) throw new Error(t1Run.infraError);

      const agDir = makeTemp('reg-agent');
      copyDirStrippingGit(scoreWorkDir, agDir);
      applyFileChanges(agDir, { [item.rel]: item.content });
      const agRun = runTestsFn({ workspaceDir: agDir, target: item.rel, kExpr: null, extraPytestArgs: [] });
      if (agRun.infraError) throw new Error(agRun.infraError);

      // Exact newly added nodeids (new file -> all collected nodeids; edited existing file -> set diff vs clean T0)
      const collectedAfter = [
        ...new Set([
          ...(agRun.collectedNodeIds || []),
          ...(t1Run.collectedNodeIds || []),
          ...(t0Run.collectedNodeIds || []),
        ]),
      ];
      const candidateNodeIds = item.isNewFile
        ? collectedAfter
        : collectedAfter.filter((nid) => !existingNodeSet.has(nid));

      const verdict = evaluateValidRegressionTestNodes({
        candidateNodeIds,
        t0Report: t0Run,
        t1Report: t1Run,
        agentReport: agRun,
      });

      allValidNodeIds.push(...verdict.validNodeIds);
      allRejectedNodes.push(...verdict.rejectedNodes);
      testValidationDetails.push({
        testFile: item.rel,
        isNewFile: item.isNewFile,
        candidateNodeIds,
        t0ExitCode: t0Run.exitCode,
        t1ExitCode: t1Run.exitCode,
        agentExitCode: agRun.exitCode,
        verdict,
      });
    }

    const validRegressionTest = allValidNodeIds.length > 0;
    const validRegressionReason = validRegressionTest
      ? `valid_nodes(${allValidNodeIds.length})`
      : testValidationDetails[0]?.verdict?.reason || 'no_new_test_nodes';

    return {
      existingPassed,
      existingRegressionCount,
      existingExecutedCount: existingEval.counts.totalNodes,
      existingCounts: existingEval.counts,
      existingBaselineDelta: existingEval.baselineDelta,
      existingIssues: existingEval.issues,
      existingOutput: existingRes.output,
      hiddenPassed,
      hiddenCounts: hiddenEval.counts,
      hiddenIssues: hiddenEval.issues,
      hiddenOutput: hiddenRes.output,
      taskPassed: existingPassed && hiddenPassed,
      validRegressionTest,
      validRegressionReason,
      validRegressionNodeIds: [...new Set(allValidNodeIds)].sort(),
      rejectedRegressionNodes: allRejectedNodes,
      testValidationDetails,
    };
  } finally {
    for (const d of tempDirs) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
}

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
    (({ workspaceDir, target, kExpr, extraPytestArgs = [], timeoutMs = DOCKER_CONTAINER_TIMEOUT_MS }) =>
      runPytestInDocker({
        dockerImage: task.dockerImage,
        workspaceDir,
        target,
        kExpr,
        extraPytestArgs,
        timeoutMs,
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
  let perRunBudgetExhausted = false;
  let globalBudgetExhausted = false;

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
    const globalScope = `${experimentId}:global`;

    const safeBudgetSnapshot = () => {
      try {
        if (budgetGuard && typeof budgetGuard.getSummary === 'function') {
          const runSum = budgetGuard.getSummary(runScope);
          const globSum = budgetGuard.getSummary(globalScope, { byGlobalScope: true });
          return {
            cumulativeRunCostUsd: runSum.effectiveUsd,
            remainingRunBudgetUsd: Number(Math.max(0, perRunCapUsd - runSum.effectiveUsd).toFixed(6)),
            cumulativeGlobalCostUsd: globSum.effectiveUsd,
            remainingGlobalBudgetUsd: Number(Math.max(0, globalCapUsd - globSum.effectiveUsd).toFixed(6)),
          };
        }
      } catch {
        // fallback when a lightweight test double is injected
      }
      return {
        cumulativeRunCostUsd: totalCostUsd,
        remainingRunBudgetUsd: Number(Math.max(0, perRunCapUsd - totalCostUsd).toFixed(6)),
        cumulativeGlobalCostUsd: null,
        remainingGlobalBudgetUsd: null,
      };
    };

    for (let turn = 1; turn <= maxTurns; turn++) {
      const preCachedPayload = buildCachedAnthropicPayload({
        systemPrompt,
        tools: AGENT_TOOL_SCHEMAS,
        messages,
      });
      const preTurnEstimate = estimateMultiTurnWorstCaseCostUsd({
        model,
        systemPrompt,
        tools: preCachedPayload.tools,
        messages: preCachedPayload.messages,
        maxTokens: maxTokensPerTurn,
        customPricing: budgetGuard?.customPricing || null,
      });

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
          globalBudgetScope: globalScope,
          globalBudgetLimitUsd: globalCapUsd,
        });
      } catch (err) {
        const snap = safeBudgetSnapshot();
        const details = err?.details || {};
        if (err instanceof BudgetError && err.code === 'BUDGET_EXCEEDED') {
          perRunBudgetExhausted = true;
          stopReason = 'per_run_budget_cap_reached';
        } else if (err instanceof BudgetError && err.code === 'GLOBAL_BUDGET_EXCEEDED') {
          globalBudgetExhausted = true;
          infraError = err.message;
          stopReason = 'global_budget_cap_reached';
        } else {
          infraError = err.message;
          stopReason = 'infra_error';
        }
        turnStats.push({
          turn,
          completed: false,
          stopReason,
          runStopReason: stopReason,
          reservedUsd: details.reservedUsd ?? details.reserveAmount ?? preTurnEstimate.worstCaseUsd,
          costUsd: 0,
          cumulativeRunCostUsd: details.cumulativeRunCostUsd ?? snap.cumulativeRunCostUsd,
          remainingRunBudgetUsd: details.remainingRunBudgetUsd ?? snap.remainingRunBudgetUsd,
          cumulativeGlobalCostUsd: details.cumulativeGlobalCostUsd ?? snap.cumulativeGlobalCostUsd,
          remainingGlobalBudgetUsd: details.remainingGlobalBudgetUsd ?? snap.remainingGlobalBudgetUsd,
          contextPayloadBytes: details.contextPayloadBytes ?? preTurnEstimate.payloadBytes,
          estimatedWorstCaseInputTokens:
            details.estimatedWorstCaseInputTokens ?? preTurnEstimate.estimatedWorstCaseInputTokens,
          actualTotalInputTokens: 0,
          usage: null,
          latencyMs: 0,
          toolCalls: [],
          errorMessage: err.message,
        });
        break;
      }

      totalCostUsd = Number((totalCostUsd + Number(resp.costUsd || 0)).toFixed(6));
      const snap = safeBudgetSnapshot();
      const actualTotalInputTokens =
        resp.actualTotalInputTokens ??
        Number(resp.usage?.input_tokens || 0) +
          Number(resp.usage?.cache_creation_input_tokens || 0) +
          Number(resp.usage?.cache_read_input_tokens || 0);
      const turnRecord = {
        turn,
        completed: true,
        stopReason: resp.stopReason,
        runStopReason: null,
        reservedUsd: resp.reservedUsd ?? preTurnEstimate.worstCaseUsd,
        costUsd: resp.costUsd,
        cumulativeRunCostUsd: resp.cumulativeRunCostUsd ?? totalCostUsd,
        remainingRunBudgetUsd:
          resp.remainingRunBudgetUsd ?? Number(Math.max(0, perRunCapUsd - totalCostUsd).toFixed(6)),
        cumulativeGlobalCostUsd: resp.cumulativeGlobalCostUsd ?? snap.cumulativeGlobalCostUsd,
        remainingGlobalBudgetUsd: resp.remainingGlobalBudgetUsd ?? snap.remainingGlobalBudgetUsd,
        contextPayloadBytes: resp.contextPayloadBytes ?? preTurnEstimate.payloadBytes,
        estimatedWorstCaseInputTokens:
          resp.estimatedWorstCaseInputTokens ?? preTurnEstimate.estimatedWorstCaseInputTokens,
        actualTotalInputTokens,
        usage: resp.usage,
        latencyMs: resp.latencyMs,
        toolCalls: (resp.toolUses || []).map((tu) => tu.name),
      };
      turnStats.push(turnRecord);

      messages.push({ role: 'assistant', content: resp.contentBlocks });
      if (resp.text) finalAssistantText = resp.text;

      if (resp.stopReason !== 'tool_use' || !resp.toolUses || resp.toolUses.length === 0) {
        stopReason = resp.stopReason || 'end_turn';
        turnRecord.runStopReason = stopReason;
        break;
      }

      const toolResultBlocks = [];
      let toolInfraAborted = false;
      for (const tu of resp.toolUses) {
        let execRes;
        try {
          execRes = executor.execute(tu.name, tu.input);
        } catch (toolErr) {
          infraError = toolErr?.message || String(toolErr);
          stopReason = 'tool_infra_error';
          turnRecord.runStopReason = stopReason;
          toolInfraAborted = true;
          trace.push({
            turn,
            toolUseId: tu.id,
            tool: tu.name,
            input: tu.input,
            ok: false,
            exitCode: null,
            infraError,
            output: infraError,
          });
          break;
        }
        trace.push({
          turn,
          toolUseId: tu.id,
          tool: tu.name,
          input: tu.input,
          ok: execRes.ok,
          exitCode: execRes.exitCode ?? null,
          touchedPath: execRes.touchedPath ?? null,
          isTestPath: execRes.isTestPath ?? null,
          outcomes: execRes.outcomes ?? undefined,
          collectionErrors: execRes.collectionErrors ?? undefined,
          testFileHashes: execRes.testFileHashes ?? undefined,
          output: execRes.output,
        });
        toolResultBlocks.push({
          type: 'tool_result',
          tool_use_id: tu.id,
          content: execRes.output,
          is_error: !execRes.ok && tu.name !== 'run_tests',
        });
      }
      if (toolInfraAborted) {
        break;
      }
      messages.push({ role: 'user', content: toolResultBlocks });

      if (turn === maxTurns) {
        stopReason = 'max_turns_reached';
        turnRecord.runStopReason = stopReason;
      }
    }

    const afterSnap = snapshotDirectory(workDir);
    const diff = partitionWorkspaceDiff(beforeSnap, afterSnap);
    const traceAnalysis = analyzeToolTrace(trace);

    let status = globalBudgetExhausted
      ? 'ABORTED_GLOBAL_BUDGET'
      : infraError
        ? 'FAILED_INFRA'
        : perRunBudgetExhausted || stopReason === 'max_turns_reached'
          ? 'COMPLETED_RESOURCE_LIMIT'
          : 'COMPLETED';

    let scoring;
    if (status === 'FAILED_INFRA' || status === 'ABORTED_GLOBAL_BUDGET') {
      scoring = {
        existingPassed: false,
        existingRegressionCount: 0,
        existingExecutedCount: 0,
        existingIssues: [],
        hiddenPassed: false,
        hiddenIssues: [],
        taskPassed: false,
        validRegressionTest: false,
        validRegressionReason: 'skipped_due_to_infra_or_global_budget_abort',
        validRegressionNodeIds: [],
        rejectedRegressionNodes: [],
        testValidationDetails: [],
      };
    } else {
      try {
        scoring = scoreMultiturnRun({ task, diff, runTestsFn: effectiveRunTests });
      } catch (scoreErr) {
        status = 'FAILED_INFRA';
        infraError = `SCORING_INFRA_ERROR: ${scoreErr.message}`;
        stopReason = 'scoring_infra_error';
        scoring = {
          existingPassed: false,
          existingRegressionCount: 0,
          existingExecutedCount: 0,
          existingIssues: [infraError],
          hiddenPassed: false,
          hiddenIssues: [infraError],
          taskPassed: false,
          validRegressionTest: false,
          validRegressionReason: 'scoring_infra_error',
          validRegressionNodeIds: [],
          rejectedRegressionNodes: [],
          testValidationDetails: [],
        };
      }
    }

    const completedTurns = turnStats.filter((s) => s.completed !== false);
    const maxReservedUsd = turnStats.reduce((m, s) => Math.max(m, Number(s.reservedUsd || 0)), 0);
    const maxContextPayloadBytes = turnStats.reduce((m, s) => Math.max(m, Number(s.contextPayloadBytes || 0)), 0);
    const lastTurnStat = turnStats[turnStats.length - 1] || null;
    const finalRemainingRunBudgetUsd =
      lastTurnStat?.remainingRunBudgetUsd ?? Number(Math.max(0, perRunCapUsd - totalCostUsd).toFixed(6));
    const finalRemainingGlobalBudgetUsd = lastTurnStat?.remainingGlobalBudgetUsd ?? null;

    const result = {
      experimentId,
      phase,
      slotId: task.slotId,
      repo: task.repo,
      prNumber: task.prNumber,
      arm,
      status,
      infraError,
      perRunBudgetExhausted,
      globalBudgetExhausted,
      stopReason,
      turnsUsed: completedTurns.length,
      testRunsUsed: traceAnalysis.testRunsUsed,
      costUsd: totalCostUsd,
      maxReservedUsd: Number(maxReservedUsd.toFixed(6)),
      maxContextPayloadBytes,
      finalRemainingRunBudgetUsd,
      finalRemainingGlobalBudgetUsd,
      latencyMs: Date.now() - startedAt,
      taskPassed: scoring.taskPassed,
      existingPassed: scoring.existingPassed,
      existingRegressionCount: scoring.existingRegressionCount,
      existingExecutedCount: scoring.existingExecutedCount,
      hiddenPassed: scoring.hiddenPassed,
      validRegressionTest: scoring.validRegressionTest,
      validRegressionReason: scoring.validRegressionReason,
      validRegressionNodeIds: scoring.validRegressionNodeIds,
      verifiedRedGreen: traceAnalysis.verifiedRedGreen,
      redGreenCycles: traceAnalysis.redGreenCycles,
      verifiedRedGreenNodes: traceAnalysis.verifiedRedGreenNodes,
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
 * $0 Full Docker Calibration: verifies for every task that
 * - T0 FULL regression suite PASSES (0 failed/errored nodes, 0 collection errors)
 * - T0 + hidden tests FAILS with authentic call failure (setup=passed, call=failed)
 * - T1 (official upstream fix) FULL regression suite + hidden tests PASS
 */
export function calibrateTasksInDocker(tasks, { runTestsFn = null } = {}) {
  const report = [];
  let allPassed = true;

  for (const task of tasks) {
    const runner =
      runTestsFn ||
      (({ workspaceDir, target, kExpr, extraPytestArgs = [], timeoutMs = DOCKER_CONTAINER_TIMEOUT_MS }) =>
        runPytestInDocker({ dockerImage: task.dockerImage, workspaceDir, target, kExpr, extraPytestArgs, timeoutMs }));

    const regTarget = task.regressionTestTarget || task.defaultTestTarget;
    const regExtraArgs = Array.isArray(task.regressionExtraPytestArgs) ? task.regressionExtraPytestArgs : [];

    const t0ExistingDir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-cal-t0e-${task.slotId}-`));
    const t0HiddenDir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-cal-t0h-${task.slotId}-`));
    const t1SrcDir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-cal-t1s-${task.slotId}-`));
    const t1HiddenDir = fs.mkdtempSync(path.join(os.tmpdir(), `gitself-cal-t1h-${task.slotId}-`));
    try {
      copyDirStrippingGit(task.t0Dir, t0ExistingDir);
      const t0Existing = runner({
        workspaceDir: t0ExistingDir,
        target: regTarget,
        kExpr: null,
        extraPytestArgs: regExtraArgs,
        timeoutMs: DOCKER_REGRESSION_TIMEOUT_MS,
      });

      copyDirStrippingGit(task.t0Dir, t0HiddenDir);
      copyDirStrippingGit(task.hiddenTestsDir, t0HiddenDir);
      const t0Hidden = runner({
        workspaceDir: t0HiddenDir,
        target: task.hiddenTestTarget,
        kExpr: null,
        extraPytestArgs: [],
        timeoutMs: DOCKER_CONTAINER_TIMEOUT_MS,
      });

      // Mirror scoreMultiturnRun 1:1: apply ONLY official T1 source changes onto clean T0
      const t1Diff = partitionWorkspaceDiff(snapshotDirectory(task.t0Dir), snapshotDirectory(task.t1Dir));
      copyDirStrippingGit(task.t0Dir, t1SrcDir);
      applyFileChanges(t1SrcDir, t1Diff.srcChanges);
      const t1Existing = runner({
        workspaceDir: t1SrcDir,
        target: regTarget,
        kExpr: null,
        extraPytestArgs: regExtraArgs,
        timeoutMs: DOCKER_REGRESSION_TIMEOUT_MS,
      });

      copyDirStrippingGit(t1SrcDir, t1HiddenDir);
      copyDirStrippingGit(task.hiddenTestsDir, t1HiddenDir);
      const t1Hidden = runner({
        workspaceDir: t1HiddenDir,
        target: task.hiddenTestTarget,
        kExpr: null,
        extraPytestArgs: [],
        timeoutMs: DOCKER_CONTAINER_TIMEOUT_MS,
      });

      const t0ExistingEval = evaluateExistingRegressionOutcome(t0Existing, task.existingRegressionBaseline || null);
      const t0ExistingOk = t0ExistingEval.passed;

      const expectedHidden = Array.isArray(task.expectedHiddenNodeIds) ? task.expectedHiddenNodeIds : [];
      const t0HiddenByNode = new Map((t0Hidden.outcomes || []).map((o) => [o.nodeid, o]));
      const t0HiddenAllExpectedFail =
        expectedHidden.length > 0 &&
        expectedHidden.every((nid) => isAuthenticCallFailure(t0HiddenByNode.get(nid)));
      const t0HiddenFailsProperly =
        t0Hidden.exitCode === 1 &&
        !t0Hidden.infraError &&
        (t0Hidden.collectionErrors || []).length === 0 &&
        t0HiddenAllExpectedFail;

      const t1ExistingEval = evaluateExistingRegressionOutcome(t1Existing, task.existingRegressionBaseline || null);
      const t1ExistingOk = t1ExistingEval.passed;

      const t1HiddenEval = evaluateHiddenTestOutcome(t1Hidden, expectedHidden);
      const t1HiddenOk = t1HiddenEval.passed;

      const ok = t0ExistingOk && t0HiddenFailsProperly && t1ExistingOk && t1HiddenOk;
      if (!ok) allPassed = false;

      report.push({
        slotId: task.slotId,
        repo: task.repo,
        prNumber: task.prNumber,
        dockerImage: task.dockerImage,
        regressionTarget: regTarget,
        regressionExtraPytestArgs: regExtraArgs,
        expectedHiddenNodeIds: expectedHidden,
        ok,
        t0Existing: {
          exitCode: t0Existing.exitCode,
          counts: t0ExistingEval.counts,
          issues: t0ExistingEval.issues,
          durationMs: t0Existing.durationMs,
          ok: t0ExistingOk,
        },
        t0Hidden: {
          exitCode: t0Hidden.exitCode,
          executedNodes: (t0Hidden.outcomes || []).length,
          durationMs: t0Hidden.durationMs,
          ok: t0HiddenFailsProperly,
        },
        t1Existing: {
          exitCode: t1Existing.exitCode,
          counts: t1ExistingEval.counts,
          issues: t1ExistingEval.issues,
          durationMs: t1Existing.durationMs,
          ok: t1ExistingOk,
        },
        t1Hidden: {
          exitCode: t1Hidden.exitCode,
          counts: t1HiddenEval.counts,
          issues: t1HiddenEval.issues,
          durationMs: t1Hidden.durationMs,
          ok: t1HiddenOk,
        },
      });
    } finally {
      fs.rmSync(t0ExistingDir, { recursive: true, force: true });
      fs.rmSync(t0HiddenDir, { recursive: true, force: true });
      fs.rmSync(t1SrcDir, { recursive: true, force: true });
      fs.rmSync(t1HiddenDir, { recursive: true, force: true });
    }
  }

  return { ok: allPassed, tasks: report };
}

export function isTerminalInfraOrGlobalAbort(runResult) {
  if (!runResult) return true;
  return (
    runResult.status === 'FAILED_INFRA' ||
    runResult.status === 'ABORTED_GLOBAL_BUDGET' ||
    Boolean(runResult.infraError)
  );
}

/**
 * Triggerable M1 3-Arm Cost & Feasibility Gate (v2/v3 + infra halt):
 * 1) Zero FAILED_INFRA / ABORTED_GLOBAL_BUDGET runs across M1 A/G/S (halt immediately on infra/global failure!)
 * 2) projected15WithBufferUsd = ceil4(m1TotalUsd * 5 * 1.25) <= globalCapUsd (triggers when m1TotalUsd > $0.96)
 * 3) m1PerRunCapHits <= 1 (aborts if >= 2 of the 3 M1 arms already saturated per-run cap)
 */
export function checkM1CostProjection(m1RunsByArm, globalCapUsd = MULTITURN_POC_CONSTANTS.GLOBAL_CAP_USD) {
  const arms = ['A', 'G', 'S'];
  const m1FailedInfraArms = arms.filter((arm) => isTerminalInfraOrGlobalAbort(m1RunsByArm?.[arm]));
  const m1TotalUsd = arms.reduce((sum, arm) => sum + Number(m1RunsByArm?.[arm]?.costUsd || 0), 0);
  const m1MaxTurnReservedUsd = arms.reduce((m, arm) => Math.max(m, Number(m1RunsByArm?.[arm]?.maxReservedUsd || 0)), 0);
  const m1PerRunCapHits = arms.filter(
    (arm) => Boolean(m1RunsByArm?.[arm]?.perRunBudgetExhausted) || m1RunsByArm?.[arm]?.stopReason === 'per_run_budget_cap_reached'
  ).length;
  const projected15RawUsd = Number((Math.ceil(m1TotalUsd * 5 * 10_000) / 10_000).toFixed(4));
  const projected15WithBufferUsd = Number(
    (Math.ceil(m1TotalUsd * 5 * M1_COST_BUFFER_MULTIPLIER * 10_000) / 10_000).toFixed(4)
  );
  const projected15RawPlusMaxResUsd = Number((projected15RawUsd + m1MaxTurnReservedUsd).toFixed(4));
  const infraHealthy = m1FailedInfraArms.length === 0;
  const bufferWithinCap = projected15WithBufferUsd <= globalCapUsd + 1e-9;
  const capSaturationOk = m1PerRunCapHits <= M1_MAX_PER_RUN_CAP_HITS;
  const reasons = [];
  if (!infraHealthy) {
    reasons.push(`m1 infra or global-budget abort on arm(s): ${m1FailedInfraArms.join(', ')}`);
  }
  if (!bufferWithinCap) {
    reasons.push(`projected15WithBufferUsd $${projected15WithBufferUsd} > globalCapUsd $${globalCapUsd.toFixed(2)}`);
  }
  if (!capSaturationOk) {
    reasons.push(`m1PerRunCapHits ${m1PerRunCapHits} > max allowed ${M1_MAX_PER_RUN_CAP_HITS}`);
  }
  return {
    m1TotalUsd: Number(m1TotalUsd.toFixed(6)),
    m1MaxTurnReservedUsd: Number(m1MaxTurnReservedUsd.toFixed(6)),
    m1PerRunCapHits,
    m1FailedInfraArms,
    infraHealthy,
    projected15RawUsd,
    projected15WithBufferUsd,
    projected15RawPlusMaxResUsd,
    bufferMultiplier: M1_COST_BUFFER_MULTIPLIER,
    globalCapUsd,
    bufferWithinCap,
    capSaturationOk,
    withinCap: infraHealthy && bufferWithinCap && capSaturationOk,
    reasons,
  };
}

/**
 * Independent aggregation strictly over unseen post-cutoff tasks (M2, M3, M4),
 * separating prior-exposed M1 (observed in poc_v1 + possible_pre_cutoff) from unseen performance.
 * Does NOT modify scoring_rules.mjs or the pre-registered 4-task decision gate.
 */
export function summarizeUnseenM2ToM4(primaryRunsByArm, unseenTaskIds = ['M2', 'M3', 'M4']) {
  const byArm = {};
  for (const arm of ['A', 'G', 'S']) {
    const runs = (primaryRunsByArm?.[arm] || []).filter((r) => r && unseenTaskIds.includes(r.slotId));
    const bySlot = new Map(runs.map((r) => [r.slotId, r]));
    const missingTasks = unseenTaskIds.filter((id) => !bySlot.has(id));
    const completedRuns = runs.filter(
      (r) => (r.status === 'COMPLETED' || r.status === 'COMPLETED_RESOURCE_LIMIT') && !r.infraError
    );
    const passedTaskIds = runs.filter((r) => Boolean(r.taskPassed)).map((r) => r.slotId);
    const validRegressionTaskIds = runs.filter((r) => Boolean(r.validRegressionTest)).map((r) => r.slotId);
    const verifiedRedGreenTaskIds = runs.filter((r) => Boolean(r.verifiedRedGreen)).map((r) => r.slotId);
    const rawCostUsd = Number(runs.reduce((s, r) => s + Number(r.costUsd || 0), 0).toFixed(6));
    byArm[arm] = {
      totalTasks: unseenTaskIds.length,
      missingTasks,
      completedCount: completedRuns.length,
      resourceLimitReachedCount: runs.filter((r) => r.status === 'COMPLETED_RESOURCE_LIMIT').length,
      taskPassCount: passedTaskIds.length,
      passedTaskIds,
      validRegressionCount: validRegressionTaskIds.length,
      validRegressionTaskIds,
      verifiedRedGreenCount: verifiedRedGreenTaskIds.length,
      verifiedRedGreenTaskIds,
      midRunSelfRepairCount: runs.filter((r) => Boolean(r.midRunSelfRepair)).length,
      existingRegressionTasks: runs.filter((r) => Number(r.existingRegressionCount || 0) > 0).length,
      m4Passed: Boolean(bySlot.get('M4')?.taskPassed),
      rawCostUsd,
      totalTurns: runs.reduce((s, r) => s + Number(r.turnsUsed || 0), 0),
      totalTestRuns: runs.reduce((s, r) => s + Number(r.testRunsUsed || 0), 0),
    };
  }
  const costA = byArm.A.rawCostUsd;
  return {
    priorExposedTaskExcluded: 'M1',
    unseenTaskIds: [...unseenTaskIds],
    summary: byArm,
    costRatioSvsA: costA > 0 ? Number((byArm.S.rawCostUsd / costA).toFixed(4)) : null,
    costRatioGvsA: costA > 0 ? Number((byArm.G.rawCostUsd / costA).toFixed(4)) : null,
  };
}

/**
 * Full PoC orchestrator (extracted for deterministic unit testing).
 * Immediately halts all follow-up paid calls and records INCONCLUSIVE on ANY FAILED_INFRA or ABORTED_GLOBAL_BUDGET.
 */
export async function runPocOrchestration({
  experimentId,
  tasks,
  globalCapUsd = MULTITURN_POC_CONSTANTS.GLOBAL_CAP_USD,
  perRunCapUsd = MULTITURN_POC_CONSTANTS.PER_RUN_CAP_USD,
  executeRunFn,
  summaryPath = null,
}) {
  const primaryRunsByArm = { A: [], G: [], S: [] };
  const repeatabilityRunsByArm = { A: [], G: [], S: [] };
  const m1FirstByArm = {};

  const m1Task = tasks.find((t) => t.slotId === 'M1');
  if (!m1Task) throw new Error('Missing M1 task in manifest');

  const finalizeEarlyInconclusive = (stage, abortReason, projection = null) => {
    const gate = evaluateMultiturnPocGate({ primaryRunsByArm, repeatabilityRunsByArm });
    const unseenM2ToM4 = summarizeUnseenM2ToM4(primaryRunsByArm);
    const summary = {
      experimentId,
      completedAt: new Date().toISOString(),
      model: MULTITURN_POC_CONSTANTS.MODEL,
      perRunCapUsd,
      globalCapUsd,
      priorExposedTasks: ['M1'],
      unseenTasks: ['M2', 'M3', 'M4'],
      abortedEarly: true,
      abortedStage: stage,
      abortReason,
      decision: 'INCONCLUSIVE',
      m1CostProjection: projection,
      gate: { ...gate, decision: 'INCONCLUSIVE' },
      unseenM2ToM4,
      primaryRunsByArm,
      repeatabilityRunsByArm,
    };
    if (summaryPath) writeJson(summaryPath, summary);
    return summary;
  };

  // Stage 1: M1 across A, G, S — halt immediately on ANY FAILED_INFRA / ABORTED_GLOBAL_BUDGET
  for (const arm of MULTITURN_POC_CONSTANTS.ARMS) {
    const res = await executeRunFn({ phase: 'primary', task: m1Task, arm });
    const r = res.result;
    primaryRunsByArm[arm].push(r);
    m1FirstByArm[arm] = r;
    if (isTerminalInfraOrGlobalAbort(r)) {
      return finalizeEarlyInconclusive(
        'm1_calibration',
        `Halted immediately after M1/${arm} ${r?.status || 'UNKNOWN'}: ${r?.infraError || r?.stopReason || 'infra_error'}`,
        checkM1CostProjection(m1FirstByArm, globalCapUsd)
      );
    }
  }

  const projection = checkM1CostProjection(m1FirstByArm, globalCapUsd);
  if (!projection.withinCap) {
    return finalizeEarlyInconclusive(
      'm1_cost_gate',
      `M1_COST_CALIBRATION_ABORT: ${projection.reasons.join('; ')}`,
      projection
    );
  }

  // Stage 2: Remaining primary tasks (M2, M3, M4) — halt immediately on ANY FAILED_INFRA / ABORTED_GLOBAL_BUDGET
  for (const task of tasks.filter((t) => t.slotId !== 'M1')) {
    for (const arm of MULTITURN_POC_CONSTANTS.ARMS) {
      const res = await executeRunFn({ phase: 'primary', task, arm });
      const r = res.result;
      primaryRunsByArm[arm].push(r);
      if (isTerminalInfraOrGlobalAbort(r)) {
        return finalizeEarlyInconclusive(
          `primary_${task.slotId}_${arm}`,
          `Halted immediately after ${task.slotId}/${arm} ${r?.status || 'UNKNOWN'}: ${r?.infraError || r?.stopReason || 'infra_error'}`,
          projection
        );
      }
    }
  }

  // Stage 3: Pre-designated independent repeatability rerun on M1 x 3 arms — halt immediately on infra/global abort
  for (const arm of MULTITURN_POC_CONSTANTS.ARMS) {
    const res = await executeRunFn({ phase: 'repeatability', task: m1Task, arm });
    const r = res.result;
    repeatabilityRunsByArm[arm].push(r);
    if (isTerminalInfraOrGlobalAbort(r)) {
      return finalizeEarlyInconclusive(
        `repeatability_M1_${arm}`,
        `Halted immediately after repeatability M1/${arm} ${r?.status || 'UNKNOWN'}: ${r?.infraError || r?.stopReason || 'infra_error'}`,
        projection
      );
    }
  }

  const gate = evaluateMultiturnPocGate({ primaryRunsByArm, repeatabilityRunsByArm });
  const unseenM2ToM4 = summarizeUnseenM2ToM4(primaryRunsByArm);
  const summary = {
    experimentId,
    completedAt: new Date().toISOString(),
    model: MULTITURN_POC_CONSTANTS.MODEL,
    perRunCapUsd,
    globalCapUsd,
    priorExposedTasks: ['M1'],
    unseenTasks: ['M2', 'M3', 'M4'],
    abortedEarly: false,
    decision: gate.decision,
    m1CostProjection: projection,
    gate,
    unseenM2ToM4,
    primaryRunsByArm,
    repeatabilityRunsByArm,
  };
  if (summaryPath) writeJson(summaryPath, summary);
  return summary;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const mode = String(args.mode || 'dry-run');
  const isLive = parseLiveFlag(args.live);
  const experimentId = String(args['run-id'] || 'poc_v2');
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
    const bundleLock = fs.existsSync(MULTITURN_BUNDLE_LOCK_PATH)
      ? verifyMultiturnBundleLock()
      : { ok: false, errors: ['bundle lock missing'] };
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

  if (experimentId === 'poc_v1') {
    throw new Error(
      'POC_V1_IMMUTABLE_ARCHIVE: poc_v1 is permanently archived as INCONCLUSIVE (poc_v1_inconclusive_summary.json). Use a new --run-id (e.g. poc_v2).'
    );
  }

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
  const experimentSummaryPath = resolveExperimentSummaryPath(experimentId);
  ensureDir(outDir);

  try {
    const summary = await runPocOrchestration({
      experimentId,
      tasks,
      globalCapUsd,
      perRunCapUsd,
      summaryPath: experimentSummaryPath,
      executeRunFn: ({ phase, task, arm }) =>
        executeSingleAgentRun({
          experimentId,
          phase,
          task,
          arm,
          budgetGuard,
          runLedger,
          perRunCapUsd,
          globalCapUsd,
          outputDir: outDir,
        }),
    });
    writeJson(path.join(outDir, 'summary.json'), summary);
    console.log(
      JSON.stringify(
        {
          decision: summary.decision,
          abortedEarly: summary.abortedEarly,
          abortReason: summary.abortReason || null,
          costRatioSvsA: summary.gate?.costRatioSvsA ?? null,
          m1CostProjection: summary.m1CostProjection,
        },
        null,
        2
      )
    );
    if (summary.abortedEarly) {
      process.exitCode = 1;
    }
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
