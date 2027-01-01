import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, writeJson } from './lib/env.mjs';
import { calibrationNodeIds } from './lib/mutation_calibration.mjs';
import { MUTATION_V1_CONSTANTS } from '../evals/mutation_v1/tools_schema.mjs';
import { buildUnifiedDiff, computeNormalizedDiffHash } from './18b_generate_mutants.mjs';
import { validateSelection } from './18c_selection_audit.mjs';

export const MUTATION_V1_DIR = path.join(ROOT_DIR, 'evals', 'mutation_v1');
export const MUTATION_SKILL_LOCK_PATH = path.join(MUTATION_V1_DIR, 'skill_lock.json');
export const MUTATION_INITIAL_SKILL_LOCK_PATH = path.join(MUTATION_V1_DIR, 'skill_lock_v1.json');
export const MUTATION_BUNDLE_LOCK_PATH = path.join(MUTATION_V1_DIR, 'bundle_lock.json');
const HISTORY = {
  'evals/mutation_v1/skill_lock_spec_amendment.json': '5a468fdb3965be6f6dffc92134e950d6dd740bcf8fb01d4dfa8ad68f766d75d5',
  'evals/mutation_v1/skill_lock_v1.json': '009afa9facd4a2ba7899be8f391c10e291c22e1d7aa92036e7d5430ed17c3fba',
  'evals/mutation_v1/skill_lock_query_amendment.json': 'e1bc75be64381348b928f5ee3a822a67725d0905bfea352da8cdc0b6aa9c6f70',
  'evals/mutation_v1/skill_lock_protocol_amendment.json': 'e02fc9ce20367a7d56df76e843e00c50c0031e4a448e7777c25944afe3141da6',
};
const PREVIOUS = 'evals/mutation_v1/skill_lock_spec_amendment.json';
const REGISTERED_LOCK = '305bcdd11c83127c7ffb1c9946fbb72074648d533cebe92366469504be37174c';
const REGISTERED_PROTOCOL = '982fdd05fa455ee8c1da5147e371791ce29bc39f3794ba400e1109c1671be3e4';
const REGISTERED_SPEC = '1cd5469bcff4f5e666dc53cf35a4aec6a96526dd4334f629b497e271cc5e13e8';
const PROTOCOL = 'evals/mutation_v1/protocol.md';
const SPEC = 'evals/mutation_v1/mutant_generation_spec.json';
const AMENDMENT = 'Post-selection re-registration before paid calls. M2/M4 changed candidate pools. Single-file calibration, M3 FLT-D6 concentration and retrospective evidence limitations are disclosed in protocol.md.';

function checkHistory() {
  for (const [rel, expected] of Object.entries(HISTORY)) {
    if (sha256RelFile(rel).sha256 !== expected) throw new Error(`Historical lock mismatch: ${rel}`);
  }
  return JSON.parse(fs.readFileSync(path.join(ROOT_DIR, PREVIOUS), 'utf8'));
}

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

export function createMutationSkillLock({ amendmentNote = null } = {}) {
  const previous = checkHistory();
  if (amendmentNote !== AMENDMENT || sha256RelFile('evals/mutation_v1/skill_lock.json').sha256 !== HISTORY[PREVIOUS]) {
    throw new Error('Refusing to overwrite an existing registration');
  }
  const parity = checkMutationSkillParity();
  if (!parity.parityOk) {
    throw new Error(`Mutation v1 G/S parity or provenance check failed: ${JSON.stringify(parity, null, 2)}`);
  }
  const files = {};
  for (const rel of MUTATION_PRELOCK_FILES) {
    files[rel] = sha256RelFile(rel);
  }
  const nowIso = new Date().toISOString();
  const isAmendment = fs.existsSync(MUTATION_INITIAL_SKILL_LOCK_PATH) && Boolean(amendmentNote);
  let amendedFiles = [];
  if (isAmendment) {
    const v1 = JSON.parse(fs.readFileSync(MUTATION_INITIAL_SKILL_LOCK_PATH, 'utf8'));
    for (const rel of MUTATION_PRELOCK_FILES) {
      if (v1.files?.[rel] && files[rel].sha256 !== v1.files[rel].sha256) {
        amendedFiles.push(rel);
      }
    }
    const disallowed = amendedFiles.filter((f) => f !== SPEC && f !== PROTOCOL);
    if (REGISTERED_PROTOCOL !== files[PROTOCOL].sha256 || files[SPEC].sha256 !== REGISTERED_SPEC) {
      throw new Error('Unexpected registration contents');
    }
    if (disallowed.length > 0) {
      throw new Error(`Refusing Stage-1 lock amendment on immutable skill/scoring files: ${disallowed.join(', ')}`);
    }
  }
  const lock = {
    schemaVersion: isAmendment ? 'mutation-v1-skill-lock-1-amended' : 'mutation-v1-skill-lock-1',
    lockedAt: nowIso,
    lockedBeforeOssModuleSearch: !isAmendment,
    lockedBeforeLiveApiCalls: true,
    ...(isAmendment
      ? {
          immutableV1LockRef: 'evals/mutation_v1/skill_lock_v1.json',
          amendedFiles,
          amendmentReason: amendmentNote,
          previousLockRef: PREVIOUS,
          registrationCorrection: 'Reconciled protocol section 2 with the retrospective selection order and actual 38-mutant allocation.',
          registeredAfterSelection: true,
        }
      : {}),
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
  const previous = checkHistory();
  if (sha256RelFile(path.relative(ROOT_DIR, lockPath)).sha256 !== REGISTERED_LOCK) {
    errors.push('Current registration hash mismatch');
  }
  if (lock.registeredAfterSelection !== true || lock.lockedBeforeOssModuleSearch !== false ||
      lock.lockedBeforeLiveApiCalls !== true || lock.amendmentReason !== AMENDMENT ||
      lock.previousLockRef !== PREVIOUS ||
      Date.parse(lock.lockedAt) <= Date.parse(previous.lockedAt) || !Number.isFinite(Date.parse(lock.lockedAt)) ||
      lock.files?.[SPEC]?.sha256 !== REGISTERED_SPEC || lock.files?.[PROTOCOL]?.sha256 !== REGISTERED_PROTOCOL) {
    errors.push('Invalid post-selection registration');
  }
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
    const allowedAmended = new Set(Array.isArray(lock.amendedFiles) ? lock.amendedFiles : []);
    for (const rel of MUTATION_PRELOCK_FILES) {
      const actual = sha256RelFile(rel);
      if (v1.files?.[rel] && actual.sha256 !== v1.files[rel].sha256) {
        if (!([SPEC, PROTOCOL].includes(rel) && allowedAmended.has(rel) && lock.amendmentReason)) {
          errors.push(`Immutable v1 pre-lock drift on ${rel}`);
        }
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
    else throw new Error(`Unexpected module entry: ${rel}`);
  }
  return out;
}

export function listMutationBundleFiles() {
  const fixed = [
    'evals/mutation_v1/candidates_log.jsonl',
    'evals/mutation_v1/mutant_selection_log.jsonl',
    'evals/mutation_v1/manifest.json',
    ...Object.keys(HISTORY),
    'evals/mutation_v1/selection_audit.md',
    'evals/mutation_v1/calibration_report.json',
    'harness/lib/env.mjs',
    'harness/lib/mutation_calibration.mjs',
    'harness/17_multiturn_poc.mjs',
    'harness/17a_lock_multiturn_poc.mjs',
    'evals/multiturn_poc/tools_schema.mjs',
    'evals/multiturn_poc/scoring_rules.mjs',
    'harness/18c_selection_audit.mjs',
    'tests/test_mutation_eval.mjs',
    'tests/test_mutation_calibration.mjs',
    'tests/test_mutation_lock.mjs',
    'tests/test_mutant_selection.mjs',
    'harness/lib/agent_llm.mjs',
    'harness/lib/budget.mjs',
    'harness/18a_lock_mutation_eval.mjs',
    'harness/18b_generate_mutants.mjs',
    'harness/18_mutation_eval.mjs',
  ];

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
      } else throw new Error(`Unexpected cached entry: ${rel}`);
    }
  };
  walk(absDir, '');
  return hash.digest('hex');
}

function getCachedModuleDigests() {
  const manifestPath = path.join(MUTATION_V1_DIR, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const out = {};
  for (const m of manifest.modules || []) {
    const t0Abs = path.join(ROOT_DIR, m.t0Dir);
    if (m.t0Dir !== `evals/mutation_v1/.cache/${m.slotId}/t0` || !fs.lstatSync(t0Abs).isDirectory()) {
      throw new Error(`Invalid cached tree: ${m.slotId}`);
    }
    {
      out[m.slotId] = {
        commitSha: m.commitSha,
        t0TreeSha256: computeCachedTreeSha256(t0Abs),
      };
    }
  }
  return out;
}

function requiredBytes(rel) {
  const file = path.join(ROOT_DIR, rel);
  if (!fs.lstatSync(file).isFile()) throw new Error(`Expected regular file: ${rel}`);
  const bytes = fs.readFileSync(file);
  if (!bytes.length) throw new Error(`Empty file: ${rel}`);
  return bytes;
}

function digest(rel) {
  return crypto.createHash('sha256').update(requiredBytes(rel)).digest('hex');
}

function readEvidence(name) {
  return requiredBytes(`evals/mutation_v1/${name}`).toString('utf8');
}

export function mutationCalibrationInputs() {
  const paths = [
    ...MUTATION_PRELOCK_FILES, 'evals/mutation_v1/manifest.json',
    'harness/18_mutation_eval.mjs', 'harness/lib/mutation_calibration.mjs',
    ...collectFilesRecursive('evals/mutation_v1/modules'),
  ];
  return {
    files: Object.fromEntries(paths.map(rel => [rel, digest(rel)])),
    trees: getCachedModuleDigests(),
  };
}

function requireEvidence(condition, message) {
  if (!condition) throw new Error(message);
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

export function checkCalibration(manifest, report) {
  requireEvidence(report.ok === true && same(report.errors, []) &&
    same(report.inputs, mutationCalibrationInputs()), 'Invalid or stale calibration');
  requireEvidence(same(report.modules.map(m => m.slotId), manifest.modules.map(m => m.slotId)), 'Calibration slots mismatch');
  for (const mod of manifest.modules) {
    const result = report.modules.find(m => m.slotId === mod.slotId);
    const target = mod.existingPytestTarget;
    const baseline = result.cleanExistingNodeIds;
    const survives = run => same(calibrationNodeIds(run, target), baseline);
    requireEvidence(result.ok === true && same(result.errors, []) && result.cleanExistingPassed === true &&
      result.repo === mod.repo && result.targetModulePath === mod.targetModulePath &&
      result.existingPytestTarget === target && target === mod.existingTestRef &&
      Array.isArray(baseline) && baseline.length > 0 && result.cleanExistingNodes === baseline.length &&
      result.cleanExistingRuns.length === 2 && result.cleanExistingRuns.every(survives) &&
      same(result.mutants.map(m => m.mutantId), mod.mutants.map(m => m.mutantId)), `Calibration mismatch: ${mod.slotId}`);
    for (const mutant of mod.mutants) {
      const item = result.mutants.find(m => m.mutantId === mutant.mutantId);
      const witness = MUTATION_V1_CONSTANTS.AGENT_TEST_FILE_PATH;
      requireEvidence(item.stratum === mutant.stratum && item.operatorId === mutant.operatorId &&
        item.gate2SurvivedExisting === true && item.gate3WitnessCleanValid === true &&
        item.gate3WitnessKilledMutant2of2 === true && survives(item.existingRun) &&
        item.witnessRuns.length === 4 && item.killingNodeIds.length > 0, `Failed calibration: ${mutant.mutantId}`);
      const nodes = calibrationNodeIds(item.witnessRuns[0], witness);
      requireEvidence(nodes && nodes.length <= MUTATION_V1_CONSTANTS.MAX_COLLECTED_TEST_NODES &&
        item.witnessRuns.every((run, i) =>
        run.durationMs <= (i < 2 ? MUTATION_V1_CONSTANTS.MAX_CLEAN_RUNTIME_MS : MUTATION_V1_CONSTANTS.MUTANT_TIMEOUT_MS) &&
        same(calibrationNodeIds(run, witness, i >= 2), nodes) &&
        (i < 2 || item.killingNodeIds.every(id => run.outcomes.some(o => o.nodeid === id && o.call === 'failed')))),
      `Invalid witness evidence: ${mutant.mutantId}`);
    }
  }
  requireEvidence(same(report.totals, { all: 38, S1: 20, S2a: 9, S2b: 9 }), 'Calibration totals mismatch');
}

function checkManifest(manifest) {
  const candidates = readEvidence('candidates_log.jsonl').trim().split(/\r?\n/).map(line => JSON.parse(line));
  const spec = JSON.parse(readEvidence('mutant_generation_spec.json'));
  const ids = new Set();
  const totals = { S1: 0, S2a: 0, S2b: 0 };
  requireEvidence(same(manifest.modules.map(m => m.slotId), Object.keys(spec.slotSearchQueries)), 'Manifest slots mismatch');
  for (const mod of manifest.modules) {
    const slot = spec.slotSearchQueries[mod.slotId];
    const rows = candidates.filter(row => row.slotId === mod.slotId);
    const accepted = rows.at(-1);
    requireEvidence(rows.length <= slot.maxInspect && rows.every((row, i) => row.rank === i + 1 &&
      row.decision === (i === rows.length - 1 ? 'ACCEPTED' : 'REJECTED')) &&
      accepted.repo === mod.repo && /^[a-f0-9]{8,40}$/.test(accepted.commitSha) &&
      /^[a-f0-9]{40}$/.test(mod.commitSha) && mod.commitSha.startsWith(accepted.commitSha) &&
      accepted.license === mod.license &&
      accepted.selectedModule === mod.targetModulePath && accepted.pairedTestFile === mod.existingPytestTarget &&
      slot.category === mod.category && slot.domainCoveredByS === mod.domainCoveredByS, `Candidate mismatch: ${mod.slotId}`);
    const prefix = `evals/mutation_v1/modules/${mod.slotId}`;
    requireEvidence(mod.dockerfile === `${prefix}/Dockerfile`, 'Dockerfile mismatch');
    const original = requiredBytes(`${mod.t0Dir}/${mod.targetModulePath}`).toString('utf8');
    for (const m of mod.mutants) {
      const id = m.mutantId;
      requireEvidence(!ids.has(id) && id.startsWith(mod.slotId + '-') && /^M[1-5]-\d{2}$/.test(id) &&
        m.mutatedSourcePath === `${prefix}/mutants/${id}.py` && m.unifiedDiffPath === `${prefix}/mutants/${id}.patch` &&
        m.witnessTestPath === `${prefix}/witness/test_witness_${id.toLowerCase().replace('-', '_')}.py`, `Invalid mutant: ${id}`);
      ids.add(id);
      totals[m.stratum]++;
      const mutated = requiredBytes(m.mutatedSourcePath).toString('utf8');
      requireEvidence(computeNormalizedDiffHash(original, mutated) === m.normalizedDiffHash &&
        buildUnifiedDiff(mod.targetModulePath, original, mutated) === requiredBytes(m.unifiedDiffPath).toString('utf8').replace(/\r\n/g, '\n'),
      `Source or patch mismatch: ${id}`);
      requiredBytes(m.witnessTestPath);
    }
  }
  requireEvidence(ids.size === 38 && same(totals, { S1: 20, S2a: 9, S2b: 9 }), 'Manifest totals mismatch');
}

function checkBundleEvidence() {
  const skill = verifyMutationSkillLock();
  requireEvidence(skill.ok, skill.errors.join('\n'));
  const manifest = JSON.parse(readEvidence('manifest.json'));
  for (const rel of listMutationBundleFiles()) requiredBytes(rel);
  checkManifest(manifest);
  const rows = readEvidence('mutant_selection_log.jsonl').trim().split(/\r?\n/).map(line => JSON.parse(line));
  const audit = validateSelection(rows, manifest, JSON.parse(readEvidence('mutant_generation_spec.json')), ROOT_DIR);
  checkCalibration(manifest, JSON.parse(readEvidence('calibration_report.json')));
  requireEvidence(audit.unresolved === 0 && audit.selected === 38, 'Unresolved selection evidence');
  return manifest;
}

export function createMutationBundleLock() {
  checkBundleEvidence();
  const files = {};
  for (const rel of listMutationBundleFiles()) {
    files[rel] = { sha256: digest(rel) };
  }
  const cachedSnapshots = getCachedModuleDigests();
  const lock = {
    schemaVersion: 'mutation-v1-bundle-lock-2',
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

export function verifyMutationBundleLock(lockPath = MUTATION_BUNDLE_LOCK_PATH) {
  try {
    return verifyBundle(lockPath);
  } catch (error) {
    return { ok: false, errors: [error.message] };
  }
}

function verifyBundle(lockPath) {
  if (!fs.existsSync(lockPath)) {
    return { ok: false, errors: [`Missing bundle lock: ${lockPath}`] };
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const manifest = checkBundleEvidence();
  const errors = [];
  const liveFiles = listMutationBundleFiles();
  if (lock.schemaVersion !== 'mutation-v1-bundle-lock-2' || lock.lockedBeforeLiveApiCalls !== true ||
      lock.fileCount !== liveFiles.length || !Number.isFinite(Date.parse(lock.lockedAt))) {
    errors.push('Invalid bundle metadata');
  }
  const lockedFiles = Object.keys(lock.files || {}).sort();
  if (JSON.stringify(liveFiles) !== JSON.stringify(lockedFiles)) {
    errors.push(`Bundle file set mismatch: locked=${lockedFiles.length}, live=${liveFiles.length}`);
  }
  for (const rel of liveFiles) {
    if (!fs.existsSync(path.join(ROOT_DIR, rel))) {
      errors.push(`Missing bundle file: ${rel}`);
      continue;
    }
    if (digest(rel) !== lock.files?.[rel]?.sha256) {
      errors.push(`Bundle SHA-256 mismatch for ${rel}`);
    }
  }
  const currentSkillLockSha = fs.existsSync(MUTATION_SKILL_LOCK_PATH)
    ? sha256RelFile('evals/mutation_v1/skill_lock.json').sha256
    : null;
  if (currentSkillLockSha !== lock.skillLockSha256) {
    errors.push(`skill_lock.json hash drift: bundle references ${lock.skillLockSha256}, live is ${currentSkillLockSha}`);
  }
  if (!same(lock.cachedSnapshots, getCachedModuleDigests())) {
    errors.push('Cached snapshots mismatch');
  }
  return { ok: errors.length === 0, errors, lock, manifest };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--verify-skill')) {
    const skill = verifyMutationSkillLock();
    console.log(JSON.stringify({ skillLockOk: skill.ok, skillErrors: skill.errors }));
    if (!skill.ok) process.exit(1);
  } else if (process.argv.includes('--verify')) {
    const s = verifyMutationSkillLock();
    const b = verifyMutationBundleLock();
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
    const amendmentNote = process.argv.includes('--register-after-selection') ? AMENDMENT : null;
    const s = createMutationSkillLock({ amendmentNote });
    console.log(JSON.stringify({ schemaVersion: s.schemaVersion, lockedAt: s.lockedAt, amendedFiles: s.amendedFiles || [], parity: s.parity }, null, 2));
  }
}
