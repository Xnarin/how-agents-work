import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, writeJson } from './lib/env.mjs';

export const BUILD_V1_DIR = path.join(ROOT_DIR, 'evals', 'build_v1');
export const BUILD_V1_LOCK_PATH = path.join(BUILD_V1_DIR, 'skill_lock.json');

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
  const lock = {
    schemaVersion: 'build-v1-lock-1',
    lockedAt: new Date().toISOString(),
    lockedBeforeTasks: true,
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
  const parity = checkSkillParity();
  if (!parity.parityOk) {
    errors.push(`S/G parity out of bounds: wordDiff=${parity.wordDiffRatio}, byteDiff=${parity.byteDiffRatio}`);
  }
  return { ok: errors.length === 0, errors, lock };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.includes('--verify')) {
    const res = verifyBuildV1Lock();
    console.log(JSON.stringify({ ok: res.ok, errors: res.errors }, null, 2));
    if (!res.ok) process.exit(1);
  } else {
    const lock = createBuildV1Lock();
    console.log(JSON.stringify({ lockedAt: lock.lockedAt, parity: lock.parity }, null, 2));
  }
}
