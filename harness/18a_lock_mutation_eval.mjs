import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, writeJson } from './lib/env.mjs';

export const MUTATION_V1_DIR = path.join(ROOT_DIR, 'evals', 'mutation_v1');
export const MUTATION_SKILL_LOCK_PATH = path.join(MUTATION_V1_DIR, 'skill_lock.json');
export const MUTATION_INITIAL_SKILL_LOCK_PATH = path.join(MUTATION_V1_DIR, 'skill_lock_v1.json');
export const MUTATION_BUNDLE_LOCK_PATH = path.join(MUTATION_V1_DIR, 'bundle_lock.json');

export const MUTATION_PRELOCK_FILES = Object.freeze([
  'evals/mutation_v1/protocol.md',
  'evals/mutation_v1/skill_base.md',
  'evals/mutation_v1/skill_generic_tdd.md',
  'evals/mutation_v1/skill_agent_domain.md',
  'evals/mutation_v1/skill_provenance.json',
  'evals/mutation_v1/mutant_generation_spec.json',
  'evals/mutation_v1/tools_schema.mjs',
  'evals/mutation_v1/scoring_rules.mjs',
]);

// Domain-specific terms forbidden in G (Generic Test-Design Control)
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

export function checkMutationSkillParity() {
  const s = sha256RelFile('evals/mutation_v1/skill_agent_domain.md');
  const g = sha256RelFile('evals/mutation_v1/skill_generic_tdd.md');
  const gText = fs
    .readFileSync(path.join(ROOT_DIR, 'evals/mutation_v1/skill_generic_tdd.md'), 'utf8')
    .replace(/\r\n/g, '\n');
  const leakedDomainTerms = FORBIDDEN_G_DOMAIN_PATTERNS.filter((re) => re.test(gText)).map((re) => String(re));

  const prov = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'evals/mutation_v1/skill_provenance.json'), 'utf8'));
  const missingPlaybooks = [];
  for (const files of Object.values(prov.sections || {})) {
    for (const rel of files || []) {
      if (!fs.existsSync(path.join(ROOT_DIR, rel))) missingPlaybooks.push(rel);
    }
  }

  const wordDiffRatio = Math.abs(s.words - g.words) / Math.max(s.words, g.words);
  const byteDiffRatio = Math.abs(s.bytes - g.bytes) / Math.max(s.bytes, g.bytes);

  return {
    S: s,
    G: g,
    wordDiffRatio: Number(wordDiffRatio.toFixed(4)),
    byteDiffRatio: Number(byteDiffRatio.toFixed(4)),
    leakedDomainTerms,
    missingPlaybooks,
    parityOk:
      wordDiffRatio <= 0.05 &&
      byteDiffRatio <= 0.1 &&
      s.words <= 1200 &&
      g.words <= 1200 &&
      leakedDomainTerms.length === 0 &&
      missingPlaybooks.length === 0,
  };
}

export function createMutationSkillLock() {
  const parity = checkMutationSkillParity();
  if (!parity.parityOk) {
    throw new Error(`Mutation v1 G/S parity or provenance check failed: ${JSON.stringify(parity, null, 2)}`);
  }
  const files = {};
  for (const rel of MUTATION_PRELOCK_FILES) {
    files[rel] = sha256RelFile(rel);
  }
  const nowIso = new Date().toISOString();
  const lock = {
    schemaVersion: 'mutation-v1-skill-lock-1',
    lockedAt: nowIso,
    lockedBeforeOssModuleSearch: true,
    lockedBeforeLiveApiCalls: true,
    parity,
    files,
  };
  writeJson(MUTATION_SKILL_LOCK_PATH, lock);
  if (!fs.existsSync(MUTATION_INITIAL_SKILL_LOCK_PATH)) {
    writeJson(MUTATION_INITIAL_SKILL_LOCK_PATH, lock);
  }
  return lock;
}

export function verifyMutationSkillLock(lockPath = MUTATION_SKILL_LOCK_PATH) {
  if (!fs.existsSync(lockPath)) {
    return { ok: false, errors: [`Missing skill lock: ${lockPath}`] };
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const errors = [];
  for (const rel of MUTATION_PRELOCK_FILES) {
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
  if (fs.existsSync(MUTATION_INITIAL_SKILL_LOCK_PATH)) {
    const v1 = JSON.parse(fs.readFileSync(MUTATION_INITIAL_SKILL_LOCK_PATH, 'utf8'));
    for (const rel of MUTATION_PRELOCK_FILES) {
      const actual = sha256RelFile(rel);
      if (v1.files?.[rel] && actual.sha256 !== v1.files[rel].sha256) {
        errors.push(`Immutable v1 pre-lock drift on ${rel}`);
      }
    }
  }
  const parity = checkMutationSkillParity();
  if (!parity.parityOk) {
    errors.push(`G/S parity or provenance violated: ${JSON.stringify(parity)}`);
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

export function listMutationBundleFiles() {
  const fixed = [
    'evals/mutation_v1/candidates_log.jsonl',
    'evals/mutation_v1/mutant_selection_log.jsonl',
    'evals/mutation_v1/manifest.json',
    'evals/mutation_v1/skill_lock_v1.json',
    'harness/lib/agent_llm.mjs',
    'harness/lib/budget.mjs',
    'harness/18a_lock_mutation_eval.mjs',
    'harness/18b_generate_mutants.mjs',
    'harness/18_mutation_eval.mjs',
  ].filter((rel) => fs.existsSync(path.join(ROOT_DIR, rel)));

  const dynamic = [...collectFilesRecursive('evals/mutation_v1/modules')];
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

function getCachedModuleDigests() {
  const manifestPath = path.join(MUTATION_V1_DIR, 'manifest.json');
  if (!fs.existsSync(manifestPath)) return {};
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const out = {};
  for (const m of manifest.modules || []) {
    const t0Abs = path.join(ROOT_DIR, m.t0Dir);
    if (fs.existsSync(t0Abs)) {
      out[m.slotId] = {
        commitSha: m.commitSha,
        t0TreeSha256: computeCachedTreeSha256(t0Abs),
      };
    }
  }
  return out;
}

export function createMutationBundleLock() {
  const skillCheck = verifyMutationSkillLock();
  if (!skillCheck.ok) {
    throw new Error(`Cannot create bundle lock while skill lock is invalid:\n${skillCheck.errors.join('\n')}`);
  }
  const files = {};
  for (const rel of listMutationBundleFiles()) {
    files[rel] = sha256RelFile(rel);
  }
  const cachedSnapshots = getCachedModuleDigests();
  const lock = {
    schemaVersion: 'mutation-v1-bundle-lock-1',
    lockedAt: new Date().toISOString(),
    lockedBeforeLiveApiCalls: true,
    skillLockSha256: sha256RelFile('evals/mutation_v1/skill_lock.json').sha256,
    fileCount: Object.keys(files).length,
    cachedSnapshots,
    files,
  };
  writeJson(MUTATION_BUNDLE_LOCK_PATH, lock);
  return lock;
}

export function verifyMutationBundleLock(
  lockPath = MUTATION_BUNDLE_LOCK_PATH,
  { verifyCachedTrees = true, requireCachedTrees = false } = {}
) {
  if (!fs.existsSync(lockPath)) {
    return { ok: false, errors: [`Missing bundle lock: ${lockPath}`] };
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const errors = [];
  const liveFiles = listMutationBundleFiles();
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
  const currentSkillLockSha = fs.existsSync(MUTATION_SKILL_LOCK_PATH)
    ? sha256RelFile('evals/mutation_v1/skill_lock.json').sha256
    : null;
  if (lock.skillLockSha256 && currentSkillLockSha !== lock.skillLockSha256) {
    errors.push(`skill_lock.json hash drift: bundle references ${lock.skillLockSha256}, live is ${currentSkillLockSha}`);
  }
  if (verifyCachedTrees && lock.cachedSnapshots) {
    const liveSnaps = getCachedModuleDigests();
    for (const [slotId, expected] of Object.entries(lock.cachedSnapshots)) {
      const actual = liveSnaps[slotId];
      if (!actual) {
        if (requireCachedTrees) errors.push(`Missing cached T0 snapshot tree for ${slotId}`);
        continue;
      }
      if (actual.t0TreeSha256 !== expected.t0TreeSha256) {
        errors.push(`Cached T0 tree SHA-256 mismatch for ${slotId}`);
      }
    }
  }
  return { ok: errors.length === 0, errors, lock };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--verify')) {
    const s = verifyMutationSkillLock();
    const b = fs.existsSync(MUTATION_BUNDLE_LOCK_PATH)
      ? verifyMutationBundleLock()
      : { ok: null, errors: ['bundle lock not yet created'] };
    console.log(
      JSON.stringify(
        { skillLockOk: s.ok, skillErrors: s.errors, parity: s.parity, bundleLockOk: b.ok, bundleErrors: b.errors },
        null,
        2
      )
    );
    if (!s.ok || b.ok === false) process.exit(1);
  } else if (process.argv.includes('--lock-bundle')) {
    const b = createMutationBundleLock();
    console.log(JSON.stringify({ schemaVersion: b.schemaVersion, lockedAt: b.lockedAt, fileCount: b.fileCount }, null, 2));
  } else {
    const s = createMutationSkillLock();
    console.log(JSON.stringify({ schemaVersion: s.schemaVersion, lockedAt: s.lockedAt, parity: s.parity }, null, 2));
  }
}
