import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, writeJson } from './lib/env.mjs';

export const MULTITURN_POC_DIR = path.join(ROOT_DIR, 'evals', 'multiturn_poc');
export const MULTITURN_SKILL_LOCK_PATH = path.join(MULTITURN_POC_DIR, 'skill_lock.json');
export const MULTITURN_BUNDLE_LOCK_PATH = path.join(MULTITURN_POC_DIR, 'poc_bundle_lock.json');

export const MULTITURN_PRELOCK_FILES = Object.freeze([
  'evals/multiturn_poc/protocol.md',
  'evals/multiturn_poc/skill_base.md',
  'evals/multiturn_poc/skill_generic_tdd.md',
  'evals/multiturn_poc/skill_agent_domain.md',
  'evals/multiturn_poc/skill_provenance.json',
  'evals/multiturn_poc/tools_schema.mjs',
  'evals/multiturn_poc/scoring_rules.mjs',
]);

// Domain-specific keywords that must NOT leak into G (Generic TDD Control)
export const FORBIDDEN_G_DOMAIN_PATTERNS = Object.freeze([
  /\bidempoten/i,
  /\bfail[- ]?closed\b/i,
  /\bcheckpoint/i,
  /\bguardrail/i,
  /\bsubagent/i,
  /\bCancelledError\b/,
  /\bstop_reason\b/i,
  /\btool[- ]?call/i,
  /\ballowlist/i,
  /\bplaybook/i,
]);

export function sha256RelFile(relPath) {
  const abs = path.join(ROOT_DIR, relPath);
  const content = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
  return {
    sha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(content, 'utf8'),
    words: content.trim().split(/\s+/).filter(Boolean).length,
    lines: content.split('\n').length,
  };
}

export function checkMultiturnSkillParity() {
  const s = sha256RelFile('evals/multiturn_poc/skill_agent_domain.md');
  const g = sha256RelFile('evals/multiturn_poc/skill_generic_tdd.md');
  const gText = fs
    .readFileSync(path.join(ROOT_DIR, 'evals/multiturn_poc/skill_generic_tdd.md'), 'utf8')
    .replace(/\r\n/g, '\n');
  const leakedDomainTerms = FORBIDDEN_G_DOMAIN_PATTERNS.filter((re) => re.test(gText)).map((re) => String(re));

  const wordDiffRatio = Math.abs(s.words - g.words) / Math.max(s.words, g.words);
  const byteDiffRatio = Math.abs(s.bytes - g.bytes) / Math.max(s.bytes, g.bytes);

  return {
    S: s,
    G: g,
    wordDiffRatio: Number(wordDiffRatio.toFixed(4)),
    byteDiffRatio: Number(byteDiffRatio.toFixed(4)),
    leakedDomainTerms,
    parityOk:
      wordDiffRatio <= 0.05 &&
      byteDiffRatio <= 0.1 &&
      s.words <= 1200 &&
      g.words <= 1200 &&
      leakedDomainTerms.length === 0,
  };
}

export function createMultiturnSkillLock() {
  const parity = checkMultiturnSkillParity();
  if (!parity.parityOk) {
    throw new Error(`Multi-turn PoC G/S parity or orthogonality check failed: ${JSON.stringify(parity, null, 2)}`);
  }
  const files = {};
  for (const rel of MULTITURN_PRELOCK_FILES) {
    files[rel] = sha256RelFile(rel);
  }
  const lock = {
    schemaVersion: 'multiturn-poc-skill-lock-1',
    lockedAt: new Date().toISOString(),
    lockedBeforeOssTaskSelection: true,
    lockedBeforeLiveApiCalls: true,
    parity,
    files,
  };
  writeJson(MULTITURN_SKILL_LOCK_PATH, lock);
  return lock;
}

export function verifyMultiturnSkillLock(lockPath = MULTITURN_SKILL_LOCK_PATH) {
  if (!fs.existsSync(lockPath)) {
    return { ok: false, errors: [`Missing skill lock: ${lockPath}`] };
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const errors = [];
  for (const rel of MULTITURN_PRELOCK_FILES) {
    const expected = lock.files?.[rel];
    if (!expected) {
      errors.push(`Missing lock entry for ${rel}`);
      continue;
    }
    if (!fs.existsSync(path.join(ROOT_DIR, rel))) {
      errors.push(`Missing locked file: ${rel}`);
      continue;
    }
    const actual = sha256RelFile(rel);
    if (actual.sha256 !== expected.sha256) {
      errors.push(`SHA-256 mismatch for ${rel}: expected ${expected.sha256}, got ${actual.sha256}`);
    }
  }
  const parity = checkMultiturnSkillParity();
  if (!parity.parityOk) {
    errors.push(`G/S parity or orthogonality violated: ${JSON.stringify(parity)}`);
  }
  return { ok: errors.length === 0, errors, lock, parity };
}

function collectFilesRecursive(relDir, { ignoreDirs = new Set(['__pycache__', '.pytest_cache', '.git']) } = {}) {
  const absDir = path.join(ROOT_DIR, relDir);
  if (!fs.existsSync(absDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && ignoreDirs.has(entry.name)) continue;
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...collectFilesRecursive(rel, { ignoreDirs }));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function listMultiturnBundleFiles() {
  const fixed = [
    'evals/multiturn_poc/candidates_log.jsonl',
    'evals/multiturn_poc/manifest.json',
    'harness/lib/agent_llm.mjs',
    'harness/17a_lock_multiturn_poc.mjs',
    'harness/17b_prepare_multiturn_tasks.mjs',
    'harness/17_multiturn_poc.mjs',
  ].filter((rel) => fs.existsSync(path.join(ROOT_DIR, rel)));

  const dynamic = [...collectFilesRecursive('evals/multiturn_poc/tasks')];
  return [...new Set([...fixed, ...dynamic])].sort();
}

function computeCachedTreeSha256(absDir) {
  const hash = crypto.createHash('sha256');
  const walk = (curr, relPrefix) => {
    const entries = fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === '.git' || e.name === '__pycache__' || e.name === '.pytest_cache') continue;
      const abs = path.join(curr, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) walk(abs, rel);
      else if (e.isFile()) {
        const fh = crypto.createHash('sha256').update(fs.readFileSync(abs)).digest('hex');
        hash.update(`${rel}:${fh}\n`, 'utf8');
      }
    }
  };
  walk(absDir, '');
  return hash.digest('hex');
}

function getCachedSnapshotDigests() {
  const manifestPath = path.join(MULTITURN_POC_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return {};
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const out = {};
  for (const t of manifest.tasks || []) {
    const t0Abs = path.join(ROOT_DIR, t.t0Dir);
    const t1Abs = path.join(ROOT_DIR, t.t1Dir);
    if (fs.existsSync(t0Abs) && fs.existsSync(t1Abs)) {
      out[t.slotId] = {
        baseCommitSha: t.baseCommitSha,
        fixCommitSha: t.fixCommitSha,
        t0TreeSha256: computeCachedTreeSha256(t0Abs),
        t1TreeSha256: computeCachedTreeSha256(t1Abs),
      };
    }
  }
  return out;
}

export function createMultiturnBundleLock() {
  const skillCheck = verifyMultiturnSkillLock();
  if (!skillCheck.ok) {
    throw new Error(`Cannot create bundle lock while skill lock is invalid:\n${skillCheck.errors.join('\n')}`);
  }
  const files = {};
  for (const rel of listMultiturnBundleFiles()) {
    files[rel] = sha256RelFile(rel);
  }
  const cachedSnapshots = getCachedSnapshotDigests();
  const lock = {
    schemaVersion: 'multiturn-poc-bundle-lock-1',
    lockedAt: new Date().toISOString(),
    lockedBeforeLiveApiCalls: true,
    skillLockSha256: sha256RelFile('evals/multiturn_poc/skill_lock.json').sha256,
    fileCount: Object.keys(files).length,
    cachedSnapshots,
    files,
  };
  writeJson(MULTITURN_BUNDLE_LOCK_PATH, lock);
  return lock;
}

export function verifyMultiturnBundleLock(
  lockPath = MULTITURN_BUNDLE_LOCK_PATH,
  { verifyCachedTrees = true, requireCachedTrees = false } = {}
) {
  if (!fs.existsSync(lockPath)) {
    return { ok: false, errors: [`Missing bundle lock: ${lockPath}`] };
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const errors = [];
  const liveFiles = listMultiturnBundleFiles();
  const lockedFiles = Object.keys(lock.files || {}).sort();
  if (JSON.stringify(liveFiles) !== JSON.stringify(lockedFiles)) {
    errors.push(`Bundle file set mismatch: locked=${lockedFiles.length}, live=${liveFiles.length}`);
  }
  for (const rel of lockedFiles) {
    if (!fs.existsSync(path.join(ROOT_DIR, rel))) {
      errors.push(`Missing bundle file: ${rel}`);
      continue;
    }
    const actual = sha256RelFile(rel);
    if (actual.sha256 !== lock.files[rel].sha256) {
      errors.push(`Bundle SHA-256 mismatch for ${rel}`);
    }
  }
  const currentSkillLockSha = fs.existsSync(MULTITURN_SKILL_LOCK_PATH)
    ? sha256RelFile('evals/multiturn_poc/skill_lock.json').sha256
    : null;
  if (lock.skillLockSha256 && currentSkillLockSha !== lock.skillLockSha256) {
    errors.push(`skill_lock.json hash drift: bundle references ${lock.skillLockSha256}, live is ${currentSkillLockSha}`);
  }
  if (verifyCachedTrees && lock.cachedSnapshots) {
    const liveSnaps = getCachedSnapshotDigests();
    for (const [slotId, expected] of Object.entries(lock.cachedSnapshots)) {
      const actual = liveSnaps[slotId];
      if (!actual) {
        if (requireCachedTrees) {
          errors.push(`Missing cached T0/T1 snapshot tree for ${slotId}`);
        }
        continue;
      }
      if (actual.t0TreeSha256 !== expected.t0TreeSha256) {
        errors.push(`Cached T0 tree SHA-256 mismatch for ${slotId}`);
      }
      if (actual.t1TreeSha256 !== expected.t1TreeSha256) {
        errors.push(`Cached T1 tree SHA-256 mismatch for ${slotId}`);
      }
    }
  }
  return { ok: errors.length === 0, errors, lock };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--verify')) {
    const s = verifyMultiturnSkillLock();
    const b = fs.existsSync(MULTITURN_BUNDLE_LOCK_PATH) ? verifyMultiturnBundleLock() : { ok: null, errors: ['bundle lock not yet created'] };
    console.log(JSON.stringify({ skillLockOk: s.ok, skillErrors: s.errors, parity: s.parity, bundleLockOk: b.ok, bundleErrors: b.errors }, null, 2));
    if (!s.ok || b.ok === false) process.exit(1);
  } else if (process.argv.includes('--lock-bundle')) {
    const b = createMultiturnBundleLock();
    console.log(JSON.stringify({ lockedAt: b.lockedAt, fileCount: b.fileCount }, null, 2));
  } else {
    const s = createMultiturnSkillLock();
    console.log(JSON.stringify({ lockedAt: s.lockedAt, parity: s.parity }, null, 2));
  }
}
