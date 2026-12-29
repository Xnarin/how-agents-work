import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, ensureDir, parseArgs } from './lib/env.mjs';
import { MULTITURN_MANIFEST_PATH } from './17_multiturn_poc.mjs';

export function computeDirectoryTreeSha256(dirAbs) {
  const hash = crypto.createHash('sha256');
  const walk = (curr, relPrefix) => {
    const entries = fs.readdirSync(curr, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === '.git' || e.name === '__pycache__' || e.name === '.pytest_cache') continue;
      const abs = path.join(curr, e.name);
      const rel = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(abs, rel);
      } else if (e.isFile()) {
        const buf = fs.readFileSync(abs);
        const fileHash = crypto.createHash('sha256').update(buf).digest('hex');
        hash.update(`${rel}:${fileHash}\n`, 'utf8');
      }
    }
  };
  walk(dirAbs, '');
  return hash.digest('hex');
}

export function exportCommitTreeWithoutGit(cloneDir, commitSha, dstDir) {
  if (fs.existsSync(dstDir)) {
    fs.rmSync(dstDir, { recursive: true, force: true });
  }
  ensureDir(dstDir);
  const tmpIdx = path.join(os.tmpdir(), `gitself-git-idx-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  const env = {
    ...process.env,
    GIT_DIR: path.join(cloneDir, '.git'),
    GIT_INDEX_FILE: tmpIdx,
  };
  try {
    execFileSync('git', ['-c', 'core.autocrlf=false', 'read-tree', commitSha], { env, stdio: 'pipe' });
    const prefix = dstDir.replace(/\\/g, '/').replace(/\/?$/, '/');
    execFileSync('git', ['-c', 'core.autocrlf=false', 'checkout-index', '-a', '-f', `--prefix=${prefix}`], { env, stdio: 'pipe' });
  } finally {
    if (fs.existsSync(tmpIdx)) fs.rmSync(tmpIdx, { force: true });
  }
  // Double-check .git does not exist anywhere in dstDir
  if (fs.existsSync(path.join(dstDir, '.git'))) {
    throw new Error(`SECURITY_ERROR: .git unexpectedly present in ${dstDir}`);
  }
}

export function prepareSnapshots({ manifestPath = MULTITURN_MANIFEST_PATH, buildDocker = false } = {}) {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const clonesRoot = path.join(ROOT_DIR, 'evals', 'multiturn_poc', '.cache', '_clones');
  const results = [];

  for (const task of manifest.tasks) {
    const repoDirName = task.repo.split('/')[1];
    const cloneDir = path.join(clonesRoot, repoDirName);
    if (!fs.existsSync(cloneDir)) {
      throw new Error(`Missing local clone at ${cloneDir}. Clone ${task.repoUrl} first.`);
    }

    const t0Abs = path.join(ROOT_DIR, task.t0Dir);
    const t1Abs = path.join(ROOT_DIR, task.t1Dir);
    exportCommitTreeWithoutGit(cloneDir, task.baseCommitSha, t0Abs);
    exportCommitTreeWithoutGit(cloneDir, task.fixCommitSha, t1Abs);

    const t0TreeSha256 = computeDirectoryTreeSha256(t0Abs);
    const t1TreeSha256 = computeDirectoryTreeSha256(t1Abs);

    if (buildDocker) {
      const dockerfileAbs = path.join(ROOT_DIR, task.dockerfile);
      const contextDir = path.dirname(dockerfileAbs);
      execFileSync('docker', ['build', '-t', task.dockerImage, '-f', dockerfileAbs, contextDir], {
        stdio: 'inherit',
      });
    }

    results.push({
      slotId: task.slotId,
      repo: task.repo,
      baseCommitSha: task.baseCommitSha,
      fixCommitSha: task.fixCommitSha,
      t0TreeSha256,
      t1TreeSha256,
      dockerImage: task.dockerImage,
    });
  }

  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  const buildDocker = Boolean(args['build-docker']);
  const out = prepareSnapshots({ buildDocker });
  console.log(JSON.stringify(out, null, 2));
}
