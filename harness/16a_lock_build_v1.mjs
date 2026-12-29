import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, writeJson } from './lib/env.mjs';

export const BUILD_V1_DIR = path.join(ROOT_DIR, 'evals', 'build_v1');
export const BUILD_V1_LOCK_PATH = path.join(BUILD_V1_DIR, 'skill_lock.json');
export const BUILD_V1_INITIAL_LOCK_PATH = path.join(BUILD_V1_DIR, 'skill_lock_v1_06d4162.json');
export const BUILD_V1_BUNDLE_LOCK_PATH = path.join(BUILD_V1_DIR, 'eval_bundle_lock.json');

export const BUILD_V1_LOCKED_FILES = Object.freeze([
  'evals/build_v1/skill_agent_build.md',
  'evals/build_v1/skill_generic_control.md',
  'evals/build_v1/skill_provenance.json',
  'evals/build_v1/protocol.md',
  'evals/build_v1/prompt_templates.mjs',
]);

export function sha256File(relPath) {
  const abs = path.join(ROOT_DIR, relPath);
  const content = fs.readFileSync(abs, 'utf8').replace(/\r\n/g, '\n');
  return {
    sha256: crypto.createHash('sha256').update(content, 'utf8').digest('hex'),
    bytes: Buffer.byteLength(content, 'utf8'),
    words: content.trim().split(/\s+/).filter(Boolean).length,
    lines: content.split('\n').length,
  };
}

export function checkSkillParity() {
  const s = sha256File('evals/build_v1/skill_agent_build.md');
  const g = sha256File('evals/build_v1/skill_generic_control.md');
  const wordDiffRatio = Math.abs(s.words - g.words) / Math.max(s.words, g.words);
  const byteDiffRatio = Math.abs(s.bytes - g.bytes) / Math.max(s.bytes, g.bytes);
  return {
    S: s,
    G: g,
    wordDiffRatio: Number(wordDiffRatio.toFixed(4)),
    byteDiffRatio: Number(byteDiffRatio.toFixed(4)),
    parityOk: wordDiffRatio <= 0.05 && byteDiffRatio <= 0.1 && s.words <= 1500 && g.words <= 1500,
  };
}

export function createBuildV1Lock() {
  const parity = checkSkillParity();
  if (!parity.parityOk) {
    throw new Error(`S/G parity check failed: ${JSON.stringify(parity)}`);
  }
  const files = {};
  for (const rel of BUILD_V1_LOCKED_FILES) {
    files[rel] = sha256File(rel);
  }
  const initialLock = fs.existsSync(BUILD_V1_INITIAL_LOCK_PATH)
    ? JSON.parse(fs.readFileSync(BUILD_V1_INITIAL_LOCK_PATH, 'utf8'))
    : null;

  const lock = {
    schemaVersion: 'build-v1-lock-2',
    lockedAt: new Date().toISOString(),
    lockedBeforeLiveApiCalls: true,
    originalSkillLockedBeforeTasksCommit: '06d4162',
    preservedInitialLockFile: 'evals/build_v1/skill_lock_v1_06d4162.json',
    revisionHistory: [
      {
        version: 'v1',
        commit: '06d4162',
        lockedAt: initialLock?.lockedAt || '2026-12-29T05:28:19.596Z',
        note: 'Initial SHA-256 lock of S, G, provenance, protocol, and prompt_templates prior to designing tasks.',
      },
      {
        version: 'v2',
        lockedAt: new Date().toISOString(),
        changedFiles: ['evals/build_v1/skill_generic_control.md'],
        unchangedFromV1: [
          'evals/build_v1/skill_agent_build.md',
          'evals/build_v1/skill_provenance.json',
          'evals/build_v1/protocol.md',
          'evals/build_v1/prompt_templates.mjs',
        ],
        reason:
          'Pre-API code review caught that G v1 paraphrased S agent-runtime contracts (idempotency conflict, ambiguous write halt, worker metric merging, interrupt/ephemeral checkpointing). Replaced G with an independent general software engineering checklist while preserving S, provenance, protocol, and prompt templates byte-identical to 06d4162.',
      },
    ],
    parity,
    files,
  };
  writeJson(BUILD_V1_LOCK_PATH, lock);
  return lock;
}

export function verifyBuildV1Lock(lockPath = BUILD_V1_LOCK_PATH) {
  if (!fs.existsSync(lockPath)) {
    return { ok: false, errors: [`Missing lock file: ${lockPath}`] };
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const errors = [];
  for (const rel of BUILD_V1_LOCKED_FILES) {
    const expected = lock.files?.[rel];
    if (!expected) {
      errors.push(`Missing hash entry in lock for ${rel}`);
      continue;
    }
    const actual = sha256File(rel);
    if (actual.sha256 !== expected.sha256) {
      errors.push(`SHA-256 mismatch for ${rel}: expected ${expected.sha256}, got ${actual.sha256}`);
    }
  }
  // Verify S and other v1 files remain byte-identical to preserved 06d4162 lock
  if (fs.existsSync(BUILD_V1_INITIAL_LOCK_PATH)) {
    const v1 = JSON.parse(fs.readFileSync(BUILD_V1_INITIAL_LOCK_PATH, 'utf8'));
    for (const rel of [
      'evals/build_v1/skill_agent_build.md',
      'evals/build_v1/skill_provenance.json',
      'evals/build_v1/protocol.md',
      'evals/build_v1/prompt_templates.mjs',
    ]) {
      const actual = sha256File(rel);
      if (actual.sha256 !== v1.files[rel].sha256) {
        errors.push(`Unexpected drift from preserved 06d4162 lock on ${rel}`);
      }
    }
  }
  const parity = checkSkillParity();
  if (!parity.parityOk) {
    errors.push(`S/G parity out of bounds: wordDiff=${parity.wordDiffRatio}, byteDiff=${parity.byteDiffRatio}`);
  }
  return { ok: errors.length === 0, errors, lock };
}

function collectFilesRecursive(relDir) {
  const absDir = path.join(ROOT_DIR, relDir);
  const out = [];
  for (const entry of fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) out.push(...collectFilesRecursive(rel));
    else if (entry.isFile()) out.push(rel);
  }
  return out;
}

export function listEvalBundleFiles() {
  return [
    ...collectFilesRecursive('evals/build_v1/tasks'),
    'harness/16_build_v1_eval.mjs',
    'harness/16a_lock_build_v1.mjs',
  ].sort();
}

export function createEvalBundleLock() {
  const files = {};
  for (const rel of listEvalBundleFiles()) {
    files[rel] = sha256File(rel);
  }
  const bundleLock = {
    schemaVersion: 'build-v1-eval-bundle-lock-1',
    lockedAt: new Date().toISOString(),
    lockedBeforeLiveApiCalls: true,
    fileCount: Object.keys(files).length,
    files,
  };
  writeJson(BUILD_V1_BUNDLE_LOCK_PATH, bundleLock);
  return bundleLock;
}

export function verifyEvalBundleLock(lockPath = BUILD_V1_BUNDLE_LOCK_PATH) {
  if (!fs.existsSync(lockPath)) {
    return { ok: false, errors: [`Missing eval bundle lock: ${lockPath}`] };
  }
  const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
  const errors = [];
  const liveFiles = listEvalBundleFiles();
  const lockedFiles = Object.keys(lock.files || {}).sort();
  if (JSON.stringify(liveFiles) !== JSON.stringify(lockedFiles)) {
    errors.push(`Eval bundle file set mismatch: locked=${lockedFiles.length}, live=${liveFiles.length}`);
  }
  for (const rel of lockedFiles) {
    if (!fs.existsSync(path.join(ROOT_DIR, rel))) {
      errors.push(`Missing bundle file: ${rel}`);
      continue;
    }
    const actual = sha256File(rel);
    if (actual.sha256 !== lock.files[rel].sha256) {
      errors.push(`Bundle SHA-256 mismatch for ${rel}`);
    }
  }
  return { ok: errors.length === 0, errors, lock };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--verify')) {
    const s = verifyBuildV1Lock();
    const b = verifyEvalBundleLock();
    console.log(JSON.stringify({ skillLockOk: s.ok, skillErrors: s.errors, bundleLockOk: b.ok, bundleErrors: b.errors }, null, 2));
    if (!s.ok || !b.ok) process.exit(1);
  } else if (process.argv.includes('--lock-bundle')) {
    const b = createEvalBundleLock();
    console.log(JSON.stringify({ lockedAt: b.lockedAt, fileCount: b.fileCount }, null, 2));
  } else {
    const lock = createBuildV1Lock();
    console.log(JSON.stringify({ lockedAt: lock.lockedAt, parity: lock.parity }, null, 2));
  }
}
