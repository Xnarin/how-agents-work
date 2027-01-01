import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR } from '../harness/lib/env.mjs';
import { MUTATION_PRELOCK_FILES, listMutationBundleFiles } from '../harness/18a_lock_mutation_eval.mjs';

test('incomplete evidence blocks the bundle', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mutation-lock-fixture-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = 'evals/mutation_v1/';
  const copy = rel => {
    const dest = path.join(root, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.cpSync(path.join(ROOT_DIR, rel), dest, { recursive: true });
  };
  const read = name => JSON.parse(fs.readFileSync(path.join(root, dir, name)));
  const files = [...listMutationBundleFiles(), ...MUTATION_PRELOCK_FILES, dir + 'skill_lock.json'];
  for (const rel of files) {
    if (rel !== dir + 'calibration_report.json') copy(rel);
  }
  for (const rel of Object.values(read('skill_provenance.json').sections).flat()) copy(rel);
  const manifest = read('manifest.json');
  for (const mod of manifest.modules) copy(mod.t0Dir);
  const script = path.join(root, 'harness/18a_lock_mutation_eval.mjs');
  const cli = flag => spawnSync(process.execPath, [script, flag], { cwd: root, encoding: 'utf8' });
  assert.equal(cli('--verify-skill').status, 0);
  const missing = cli('--verify');
  assert.equal(missing.status, 1);
  assert.equal(JSON.parse(missing.stdout).bundleLockOk, false);
  const lock = await import(pathToFileURL(script).href);
  assert.throws(() => lock.createMutationBundleLock(), /calibration_report/);
  fs.writeFileSync(path.join(root, dir, 'calibration_report.json'), '{"ok":false}');
  fs.writeFileSync(lock.MUTATION_BUNDLE_LOCK_PATH, '{}');
  const reject = (rel, replacement, reason) => {
    const file = path.join(root, rel);
    const saved = fs.readFileSync(file);
    if (replacement === null) fs.unlinkSync(file);
    else fs.writeFileSync(file, replacement);
    assert.throws(() => lock.createMutationBundleLock(), reason);
    assert.equal(lock.verifyMutationBundleLock().ok, false);
    fs.writeFileSync(file, saved);
  };
  for (const name of ['candidates_log.jsonl', 'mutant_selection_log.jsonl', 'selection_audit.md', 'skill_lock_v1.json']) {
    reject(dir + name, null, new RegExp(name));
  }
  const mod = manifest.modules[0];
  reject(mod.mutants[0].witnessTestPath, null, /witness/);
  reject(mod.mutants[0].mutatedSourcePath, '# changed', /Source or patch mismatch/);
  reject(dir + 'manifest.json', JSON.stringify({ modules: [] }), /Manifest slots/);
  reject(dir + 'mutant_selection_log.jsonl', '{}', /selection row/);
  const inputs = lock.mutationCalibrationInputs();
  assert.throws(() => lock.checkCalibration(manifest, { ok: false, errors: [], inputs }), /calibration/);
  assert.throws(() => lock.checkCalibration(manifest, { ok: true, errors: [], inputs, modules: [] }), /slots/);
  fs.appendFileSync(path.join(root, mod.t0Dir, mod.existingTestRef), '\n# changed');
  assert.throws(() => lock.checkCalibration(manifest, { ok: true, errors: [], inputs }), /stale calibration/);
  assert.equal(lock.verifyMutationBundleLock().ok, false);
});
