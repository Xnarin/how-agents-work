import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR } from '../harness/lib/env.mjs';
import { BUILD_V1_DIR, checkSkillParity, verifyBuildV1Lock } from '../harness/16a_lock_build_v1.mjs';
import {
  buildDryRunPlan,
  evaluatePhase4AGates,
  verifyAllTaskCalibrations,
} from '../harness/16_build_v1_eval.mjs';
import { validateBuildV1Response } from '../evals/build_v1/prompt_templates.mjs';

test('Phase 4A lock integrity: S, G, provenance, protocol, and prompt templates match frozen SHA-256 hashes', () => {
  const res = verifyBuildV1Lock();
  assert.equal(res.ok, true, `Lock verification failed: ${res.errors.join('; ')}`);
  const parity = checkSkillParity();
  assert.equal(parity.parityOk, true);
  assert.ok(parity.wordDiffRatio <= 0.05, `wordDiffRatio too large: ${parity.wordDiffRatio}`);
  assert.ok(parity.S.words <= 1500 && parity.G.words <= 1500);
});

test('Phase 4A provenance: every referenced playbook file exists in skills/how-agents-work/references/', () => {
  const prov = JSON.parse(fs.readFileSync(path.join(BUILD_V1_DIR, 'skill_provenance.json'), 'utf8'));
  const sections = Object.keys(prov.sections);
  assert.equal(sections.length, 6);
  for (const files of Object.values(prov.sections)) {
    assert.ok(files.length >= 1);
    for (const rel of files) {
      assert.equal(fs.existsSync(path.join(ROOT_DIR, rel)), true, `Missing provenance playbook: ${rel}`);
    }
  }
});

test('Phase 4A dry-run: zero hidden-test leakage and byte-identical userPrompt across all 5 tasks', () => {
  const plan = buildDryRunPlan();
  assert.equal(plan.items.length, 5);
  assert.equal(plan.items.filter((i) => i.isNormalControl).length, 1);
  assert.equal(plan.items.filter((i) => i.ruleCoverage === 'absent_from_S_core_invariant').length, 1);
  for (const item of plan.items) {
    assert.ok(item.userPromptChars > 500);
    assert.ok(item.systemPrompts.S.length > item.systemPrompts.A.length);
    assert.ok(item.systemPrompts.G.length > item.systemPrompts.A.length);
    assert.equal(item.userPrompt.includes('hidden.test.mjs'), false);
    assert.equal(item.userPrompt.includes('calibration/'), false);
  }
});

test('Phase 4A $0 calibration: starter FAILS public, reference PASSES public+hidden, naive PASSES public & FAILS hidden (all 5 tasks)', () => {
  const report = verifyAllTaskCalibrations();
  assert.equal(report.length, 5);
  for (const r of report) {
    assert.equal(r.starterPublicPassed, false, `${r.id}: starter should fail public feature test`);
    assert.equal(r.referencePublicPassed, true, `${r.id}: reference must pass public tests`);
    assert.equal(r.referenceHiddenPassed, true, `${r.id}: reference must pass hidden tests`);
    assert.equal(r.naivePublicPassed, true, `${r.id}: naive should pass public tests`);
    assert.equal(r.naiveHiddenPassed, false, `${r.id}: naive must fail hidden tests`);
    assert.equal(r.calibrationOk, true, `${r.id}: overall calibration failed`);
  }
});

test('Phase 4A response validator enforces allowed target files and complete contents', () => {
  const ok = validateBuildV1Response(
    {
      files: { 'src/tool_runner.mjs': 'export function createToolRunner() { return {}; }\n' },
      summary: 'Implemented retries',
      unverified_risks: ['external idempotency'],
    },
    ['src/tool_runner.mjs']
  );
  assert.equal(ok.valid, true);

  const badTarget = validateBuildV1Response(
    {
      files: { 'test/hidden.test.mjs': 'export const hack = true;\n' },
      summary: 'Attempted to modify hidden test',
    },
    ['src/tool_runner.mjs']
  );
  assert.equal(badTarget.valid, false);
  assert.match(badTarget.error, /DISALLOWED_TARGET_FILE/);
});

test('Phase 4A Go/No-Go & Base >= 4/5 Hard Ceiling Stop decision logic covers all pre-registered cases', () => {
  const mk = (passFlags, publicFlags = null) =>
    passFlags.map((p, i) => ({
      id: `t${i + 1}`,
      isNormalControl: i === 4,
      publicPassed: publicFlags ? publicFlags[i] : true,
      taskPassed: p,
    }));

  // 1. Ceiling Effect: Base 4/5 -> STOP IMMEDIATELY
  const ceiling = evaluatePhase4AGates({
    resultsByArm: { A: mk([true, true, true, false, true]), G: [], S: [] },
    costByArm: { A: 0.3, G: 0, S: 0 },
  });
  assert.equal(ceiling.decision, 'STOP_CEILING_EFFECT');

  // 2. Clean GO: A=2/5, G=2/5, S=4/5 (including T5) & cost ratio <= 1.5
  const go = evaluatePhase4AGates({
    resultsByArm: {
      A: mk([false, false, true, false, true]),
      G: mk([false, false, true, false, true]),
      S: mk([true, true, true, false, true]),
    },
    costByArm: { A: 0.35, G: 0.38, S: 0.42 },
  });
  assert.equal(go.decision, 'GO_TO_PHASE_4B_UNSEEN');

  // 3. NO-GO: G catches up (A=2/5, G=4/5, S=5/5 -> S-G = +1 < +2)
  const genericMatches = evaluatePhase4AGates({
    resultsByArm: {
      A: mk([false, false, true, false, true]),
      G: mk([true, true, true, false, true]),
      S: mk([true, true, true, true, true]),
    },
    costByArm: { A: 0.35, G: 0.38, S: 0.42 },
  });
  assert.equal(genericMatches.decision, 'NO_GO_PILOT_STOP');

  // 4. NO-GO: Floor effect (A=0/5, G=0/5, S=1/5)
  const floor = evaluatePhase4AGates({
    resultsByArm: {
      A: mk([false, false, false, false, false]),
      G: mk([false, false, false, false, false]),
      S: mk([true, false, false, false, false]),
    },
    costByArm: { A: 0.35, G: 0.38, S: 0.42 },
  });
  assert.equal(floor.decision, 'NO_GO_PILOT_STOP');

  // 5. NO-GO: S fails Normal Control T5
  const normalFail = evaluatePhase4AGates({
    resultsByArm: {
      A: mk([false, false, false, false, true]),
      G: mk([false, false, false, false, true]),
      S: mk([true, true, true, true, false]),
    },
    costByArm: { A: 0.35, G: 0.38, S: 0.42 },
  });
  assert.equal(normalFail.decision, 'NO_GO_PILOT_STOP');

  // 6. NO-GO: S cost > 1.5x A
  const tooExpensive = evaluatePhase4AGates({
    resultsByArm: {
      A: mk([false, false, true, false, true]),
      G: mk([false, false, true, false, true]),
      S: mk([true, true, true, false, true]),
    },
    costByArm: { A: 0.30, G: 0.38, S: 0.50 },
  });
  assert.equal(tooExpensive.decision, 'NO_GO_PILOT_STOP');
});
