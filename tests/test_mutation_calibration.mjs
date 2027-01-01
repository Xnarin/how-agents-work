import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { calibrationNodeIds } from '../harness/lib/mutation_calibration.mjs';
import { calibrateAllModulesInDocker } from '../harness/18_mutation_eval.mjs';

const target = 'tests/test_existing.py';
function passed(filePath = target, name = 'test_ok') {
  const nodeid = filePath + '::' + name;
  return {
    exitCode: 0, timedOut: false, infraError: null, durationMs: 100,
    collectedNodeIds: [nodeid], collectionErrors: [],
    outcomes: [{ nodeid, filePath, setup: 'passed', call: 'passed', teardown: 'passed', wasxfail: false }],
  };
}

test('existing suite requires complete, unique, clean phase outcomes', () => {
  const run = passed();
  assert.deepEqual(calibrationNodeIds(run, target), run.collectedNodeIds);
  for (const change of [
    { exitCode: 1 }, { timedOut: true }, { infraError: 'missing' },
    { durationMs: 60_000 }, { collectionErrors: [{}] }, { outcomes: [] },
    { collectedNodeIds: [], outcomes: [] }, { outcomes: [null] },
    { collectedNodeIds: [run.collectedNodeIds[0], run.collectedNodeIds[0]], outcomes: [...run.outcomes, ...run.outcomes] },
  ]) assert.equal(calibrationNodeIds({ ...run, ...change }, target), null);
  for (const change of [
    { setup: 'skipped' }, { call: 'skipped' }, { wasxfail: true },
    { call: 'failed' }, { teardown: 'failed' }, { nodeid: 'other' }, { call: null },
  ]) assert.equal(calibrationNodeIds({ ...run, outcomes: [{ ...run.outcomes[0], ...change }] }, target), null);
});

test('witness kills require an authentic call failure with complete phases', () => {
  const run = passed();
  run.exitCode = 1;
  Object.assign(run.outcomes[0], { call: 'failed', callErrorType: 'AssertionError', callLongrepr: 'assert False' });
  assert.deepEqual(calibrationNodeIds(run, target, true), run.collectedNodeIds);
  for (const change of [
    { callLongrepr: null }, { callErrorType: 'ImportError' }, { teardown: 'failed' }, { wasxfail: true },
  ]) assert.equal(calibrationNodeIds({ ...run, outcomes: [{ ...run.outcomes[0], ...change }] }, target, true), null);
  assert.equal(calibrationNodeIds({ ...run, durationMs: 30_000 }, target, true), null);
});

test('collection drift and witness time limits invalidate calibration and its denominator', t => {
  const manifest = JSON.parse(fs.readFileSync(new URL('../evals/mutation_v1/manifest.json', import.meta.url)));
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitself-calibration-test-'));
  t.after(() => fs.rmSync(rootDir, { recursive: true, force: true }));
  const spec = 'evals/mutation_v1/mutant_generation_spec.json';
  fs.mkdirSync(path.dirname(path.join(rootDir, spec)), { recursive: true });
  fs.copyFileSync(new URL('../' + spec, import.meta.url), path.join(rootDir, spec));
  for (const mod of manifest.modules) {
    mod.mutants = mod.mutants.slice(0, 1);
    fs.mkdirSync(path.join(rootDir, mod.t0Dir), { recursive: true });
    const witness = path.join(rootDir, mod.mutants[0].witnessTestPath);
    fs.mkdirSync(path.dirname(witness), { recursive: true });
    fs.writeFileSync(witness, 'def test_ok():\n    assert True\n');
  }
  const cases = [
    ...[2, 3, 4, 5, 6, 7].map(at => ({ at, changeNode: true })),
    { at: 4, durationMs: 15_001 },
    { at: 6, durationMs: 30_000 },
  ];
  for (const { at, changeNode, durationMs } of cases) {
    let runs = 0;
    const report = calibrateAllModulesInDocker({
      manifest,
      rootDir,
      runPytestImpl({ target, fileOverlays, dockerImage }) {
        const inject = dockerImage === manifest.modules[0].dockerImage && ++runs === at;
        const run = passed(target, inject && changeNode ? 'test_changed' : 'test_ok');
        if (inject && durationMs) run.durationMs = durationMs;
        if (target === 'tests/test_agent_suite.py' && fileOverlays?.length) {
          run.exitCode = 1;
          Object.assign(run.outcomes[0], { call: 'failed', callErrorType: 'AssertionError', callLongrepr: 'assert False' });
        }
        return run;
      },
    });
    assert.equal(report.ok, false);
    assert.equal(report.modules[0].cleanExistingPassed, at !== 2);
    assert.equal(report.modules[0].mutants[0].gate2SurvivedExisting, at > 3);
    assert.equal(report.modules[0].mutants[0].gate3WitnessKilledMutant2of2, at <= 3);
    assert.equal(report.totals.all, 4);
    assert.ok(report.errors.some(error => error.includes('Total valid mutants')));
  }
});

