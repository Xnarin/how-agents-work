import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PHASE1_DIAGNOSTIC_CASES,
  buildPhase1Tasks,
  buildV3ArmSystemPrompt,
  extractVerbatimRuleCard,
  mergeSlices,
  sanitizeV3FindingForBlind,
  stripRuleAndArmMarkers,
  validateV3ReviewResponse,
} from '../harness/14_phase1_diagnostic.mjs';
import { PHASE2_LOCK_PATH, computeLivePhase2Hashes } from '../harness/15a_lock_phase2.mjs';
import { TRACK_B_CACHE_DIR, TRACK_B_GOLD_PATH, TRACK_B_MANIFEST_PATH } from '../harness/15b_build_track_b.mjs';
import { assertPhase2LockValid, buildPhase2Tasks } from '../harness/15_phase2_eval.mjs';
import { DEFAULT_GOLD_PATH, DEFAULT_MANIFEST_PATH, readJsonl } from '../harness/11_review_eval.mjs';

const ROOT = process.cwd();
const V3_DIR = path.join(ROOT, 'evals', 'review_v3');

function parseRuleCards(markdown) {
  const blocks = markdown.split(/^###\s+/m).slice(1);
  return blocks.map((block) => {
    const firstLine = block.split(/\r?\n/)[0].trim();
    const idMatch = firstLine.match(/^\[([A-Z]+-\d{2})\]\s+(.+)$/);
    return {
      raw: block,
      id: idMatch ? idMatch[1] : null,
      title: idMatch ? idMatch[2] : firstLine,
      hasWhen: /- \*\*When:\*\*/.test(block),
      hasVerify: /- \*\*Verify:\*\*/.test(block),
      hasDoNotFlag: /- \*\*Do not flag:\*\*/.test(block),
      hasEvidenceRequired: /- \*\*Evidence required:\*\*/.test(block),
      hasAbstainIf: /- \*\*Abstain if:\*\*/.test(block),
    };
  });
}

function countWords(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

test('R (Agent Contract Rules) and G (Generic Control) have exact 16-rule schema & length parity', () => {
  const rText = fs.readFileSync(path.join(V3_DIR, 'rules_agent_contracts.md'), 'utf8');
  const gText = fs.readFileSync(path.join(V3_DIR, 'rules_generic_control.md'), 'utf8');

  const rRules = parseRuleCards(rText);
  const gRules = parseRuleCards(gText);

  assert.equal(rRules.length, 16, `expected 16 agent contract rules, got ${rRules.length}`);
  assert.equal(gRules.length, 16, `expected 16 generic control rules, got ${gRules.length}`);

  for (const [label, list] of [['R', rRules], ['G', gRules]]) {
    for (const rule of list) {
      assert.ok(rule.id, `${label} rule missing [ID] header: ${rule.title}`);
      assert.equal(rule.hasWhen, true, `${label} ${rule.id} missing When`);
      assert.equal(rule.hasVerify, true, `${label} ${rule.id} missing Verify`);
      assert.equal(rule.hasDoNotFlag, true, `${label} ${rule.id} missing Do not flag`);
      assert.equal(rule.hasEvidenceRequired, true, `${label} ${rule.id} missing Evidence required`);
      assert.equal(rule.hasAbstainIf, true, `${label} ${rule.id} missing Abstain if`);
    }
  }

  // Runtime rule files must contain ZERO PR citations, GitHub URLs, or benchmark repo names
  for (const [label, txt] of [['R', rText], ['G', gText]]) {
    assert.doesNotMatch(txt, /https?:\/\//i, `${label} must not embed URLs in runtime prompt`);
    assert.doesNotMatch(txt, /\bPR\s*#\d+|#\d{3,5}\b/i, `${label} must not embed PR numbers in runtime prompt`);
    assert.doesNotMatch(txt, /\b(?:pydantic-ai|litellm|smolagents|fastmcp|livekit|dspy|langgraph|temporalio)\b/i, `${label} must not name specific OSS repos in runtime prompt`);
  }

  // Token / word / char parity within +-5%
  const rWords = countWords(rText);
  const gWords = countWords(gText);
  const wordDiffRatio = Math.abs(rWords - gWords) / Math.max(rWords, gWords);
  const charDiffRatio = Math.abs(rText.length - gText.length) / Math.max(rText.length, gText.length);
  const rApproxTok = Math.ceil(rText.length / 4);
  const gApproxTok = Math.ceil(gText.length / 4);

  assert.ok(
    wordDiffRatio <= 0.05,
    `R vs G word count mismatch exceeds 5%: R=${rWords}, G=${gWords} (${(wordDiffRatio * 100).toFixed(2)}%)`
  );
  assert.ok(
    charDiffRatio <= 0.05,
    `R vs G char count mismatch exceeds 5%: R=${rText.length} (~${rApproxTok} tok), G=${gText.length} (~${gApproxTok} tok) (${(charDiffRatio * 100).toFixed(2)}%)`
  );
  // Keep total rulebook compact (<= 2,200 approx tokens for 16 rules)
  assert.ok(rApproxTok <= 2200, `R too large (${rApproxTok} approx tokens)`);
  assert.ok(gApproxTok <= 2200, `G too large (${gApproxTok} approx tokens)`);
});

test('rules_provenance.json maps all 16 AC rules to existing repository playbooks', () => {
  const prov = JSON.parse(fs.readFileSync(path.join(V3_DIR, 'rules_provenance.json'), 'utf8'));
  assert.equal(prov.rules.length, 16);
  const ids = new Set(prov.rules.map((r) => r.id));
  for (let i = 1; i <= 16; i++) {
    const id = `AC-${String(i).padStart(2, '0')}`;
    assert.equal(ids.has(id), true, `missing provenance for ${id}`);
  }
  for (const r of prov.rules) {
    assert.ok(Array.isArray(r.playbooks) && r.playbooks.length >= 1, `${r.id} missing playbook source`);
    for (const ref of r.playbooks) {
      const relFile = ref.split(':')[0];
      assert.equal(fs.existsSync(path.join(ROOT, relFile)), true, `missing playbook file: ${relFile}`);
    }
  }
});

test('phase0_audit.json covers all 40 Main+Holdout cases with valid 3-axis values', () => {
  const audit = JSON.parse(fs.readFileSync(path.join(V3_DIR, 'phase0_audit.json'), 'utf8'));
  assert.equal(audit.costUsd, 0);
  assert.equal(audit.inputScopeAudit.totalCases, 40);
  assert.equal(audit.inputScopeAudit.fullFileCount + audit.inputScopeAudit.slicedFileCount, 40);
  assert.equal(audit.cases.length, 40);

  const validDomain = new Set(['agent_contract', 'general']);
  const validObs = new Set(['local', 'cross_file', 'external']);
  const validCov = new Set(['exact', 'partial', 'absent']);

  for (const c of audit.cases) {
    assert.ok(validDomain.has(c.domain), `invalid domain on ${c.id}: ${c.domain}`);
    assert.ok(validObs.has(c.observability), `invalid observability on ${c.id}: ${c.observability}`);
    assert.ok(validCov.has(c.knowledgeCoverage), `invalid coverage on ${c.id}: ${c.knowledgeCoverage}`);
    if (c.knowledgeCoverage !== 'absent') {
      assert.ok(c.playbookEvidence && c.playbookEvidence.includes('.md:L'), `${c.id} missing playbook line citation`);
    }
  }
});

test('Phase 1 Oracle (O) extracts 100% verbatim rule cards from R with zero rewriting & neutral headers', () => {
  const rText = fs.readFileSync(path.join(V3_DIR, 'rules_agent_contracts.md'), 'utf8').replace(/\r\n/g, '\n');
  const gText = fs.readFileSync(path.join(V3_DIR, 'rules_generic_control.md'), 'utf8').replace(/\r\n/g, '\n');

  for (const spec of PHASE1_DIAGNOSTIC_CASES) {
    const card = extractVerbatimRuleCard(rText, spec.oracleRuleId);
    assert.equal(rText.includes(card), true, `Oracle card ${spec.oracleRuleId} must be exact verbatim substring of R`);
    const oPrompt = buildV3ArmSystemPrompt({ arm: 'O', rulesRMarkdown: rText, rulesGMarkdown: gText, oracleRuleId: spec.oracleRuleId });
    assert.equal(oPrompt.includes(card), true);
    // Must contain only that single rule heading
    const acHeadings = oPrompt.match(/^### \[AC-\d{2}\]/gm) || [];
    assert.equal(acHeadings.length, 1, `Arm O should contain exactly 1 rule, got ${acHeadings.length}`);
  }

  const gPrompt = buildV3ArmSystemPrompt({ arm: 'G', rulesRMarkdown: rText, rulesGMarkdown: gText });
  const rPrompt = buildV3ArmSystemPrompt({ arm: 'R', rulesRMarkdown: rText, rulesGMarkdown: gText });
  assert.doesNotMatch(gPrompt, /Matched Control/i, 'G runtime prompt must not reveal control label');
  assert.doesNotMatch(rPrompt, /Fixed Prefix/i, 'R runtime prompt must not reveal experimental arm label');
});

test('Phase 1 helpers: mergeSlices, V3 response validator, and blind rule-ID sanitizer', () => {
  assert.deepEqual(mergeSlices([[286, 385], [189, 285]]), [[189, 385]]);
  assert.deepEqual(mergeSlices([[100, 120], [10, 20], [115, 140]]), [[10, 20], [100, 140]]);

  const okAbstain = validateV3ReviewResponse('{"findings": [], "abstain_reason": "Caller not visible"}', 'end_turn');
  assert.equal(okAbstain.format_valid, true);
  assert.equal(okAbstain.findings.length, 0);

  const trunc = validateV3ReviewResponse('{"findings": []}', 'max_tokens');
  assert.equal(trunc.format_valid, false);
  assert.equal(trunc.error, 'TRUNCATED_MAX_TOKENS');

  const san = sanitizeV3FindingForBlind({
    file: 'a.py',
    function: 'foo',
    severity: 'high',
    evidence: 'Per [AC-07] on L144 in Arm R, see https://github.com/x/y/pull/99',
    root_cause: 'Violates [GC-09] and Oracle-Rule',
    failure_sequence: 'Step 1 -> Step 2',
    minimal_regression_test: 'Test cancel',
  });
  assert.doesNotMatch(san.evidence, /AC-07|Arm R|https?:\/\//i);
  assert.doesNotMatch(san.root_cause, /GC-09|Oracle-Rule/i);
  const sanAbstain = stripRuleAndArmMarkers('The AC-02 rule in Arm O requires downstream consumer.');
  assert.doesNotMatch(sanAbstain, /AC-02|Arm O/i);
});

test('Phase 1 task builder guarantees byte-identical userPrompt across A/G/R/O per (case, context)', (t) => {
  const cacheProbe = path.join(ROOT, 'evals', 'review', '.cache', 'main-04');
  if (!fs.existsSync(cacheProbe)) {
    t.skip('Local .cache not present (CI environment)');
    return;
  }
  const manifestById = new Map(readJsonl(DEFAULT_MANIFEST_PATH).map((m) => [m.id, m]));
  const goldById = new Map(readJsonl(DEFAULT_GOLD_PATH).map((g) => [g.id, g]));
  const rulesRMarkdown = fs.readFileSync(path.join(V3_DIR, 'rules_agent_contracts.md'), 'utf8');
  const rulesGMarkdown = fs.readFileSync(path.join(V3_DIR, 'rules_generic_control.md'), 'utf8');

  const tasks = buildPhase1Tasks({ manifestById, goldById, rulesRMarkdown, rulesGMarkdown, seed: 42 });
  assert.equal(tasks.length, 52, `expected 52 Phase 1 calls (8 exact + 12 partial + 32 paired 1-hop), got ${tasks.length}`);

  const byCaseContext = new Map();
  for (const task of tasks) {
    const ck = `${task.case_id}::${task.context_mode}`;
    if (!byCaseContext.has(ck)) byCaseContext.set(ck, []);
    byCaseContext.get(ck).push(task);
  }
  assert.equal(byCaseContext.size, 13);
  for (const [ck, group] of byCaseContext.entries()) {
    assert.equal(group.length, 4, `${ck} should have all 4 arms`);
    const refPrompt = group[0].userPrompt;
    for (const item of group) {
      assert.equal(item.userPrompt, refPrompt, `${ck} arm ${item.arm} received different userPrompt!`);
    }
  }
  // Paired 1-hop contexts must strictly expand shown_lines over original_slice
  for (const id of ['main-14', 'main-19', 'holdout-16', 'holdout-20']) {
    const orig = byCaseContext.get(`${id}::original_slice`)[0];
    const aug = byCaseContext.get(`${id}::augmented_1hop`)[0];
    assert.ok(aug.shown_lines > orig.shown_lines, `${id} augmented_1hop must expand lines`);
  }
});

test('Phase 2 lock integrity: rules R, control G, provenance, protocol, and V3 prompt match frozen SHA-256 hashes', () => {
  assert.equal(fs.existsSync(PHASE2_LOCK_PATH), true, 'evals/review_v3/phase2_lock.json must exist');
  const lock = JSON.parse(fs.readFileSync(PHASE2_LOCK_PATH, 'utf8'));
  const live = computeLivePhase2Hashes();
  assert.equal(lock.lockedBeforeTrackBCuration, true);
  assert.equal(lock.modelConfiguration.maxTokens, 1800);
  assert.deepEqual(lock.hashes, live, 'Frozen Phase 2 rules/prompt/protocol drifted from phase2_lock.json!');
});

test('Track B manifest & gold invariants: 20 defects + 15 normals, zero overlap with Exp 2, max <= 3/repo', () => {
  const exp2 = readJsonl(DEFAULT_MANIFEST_PATH);
  const exp2Keys = new Set(exp2.map((r) => `${r.repo}#${r.pr_number}`));

  const tbManifest = readJsonl(TRACK_B_MANIFEST_PATH);
  const tbGold = readJsonl(TRACK_B_GOLD_PATH);
  const defects = tbManifest.filter((r) => r.status === 'selected' && r.kind === 'defect');
  const normals = tbManifest.filter((r) => r.status === 'selected' && r.kind === 'normal');
  const rejected = tbManifest.filter((r) => r.status === 'rejected');

  assert.equal(defects.length, 20, `expected 20 Track B defects, got ${defects.length}`);
  assert.equal(normals.length, 15, `expected 15 Track B normals, got ${normals.length}`);
  assert.equal(tbGold.length, 20, `expected 20 Track B gold rubrics, got ${tbGold.length}`);
  assert.ok(rejected.length >= 20, `expected logged rejections, got ${rejected.length}`);

  const defByRepo = new Map();
  const seenKeys = new Set();
  for (const r of [...defects, ...normals]) {
    const k = `${r.repo}#${r.pr_number}`;
    assert.equal(exp2Keys.has(k), false, `Track B PR overlaps Experiment 2: ${k}`);
    assert.equal(seenKeys.has(k), false, `Duplicate Track B PR: ${k}`);
    seenKeys.add(k);
    if (r.kind === 'defect') {
      defByRepo.set(r.repo, (defByRepo.get(r.repo) || 0) + 1);
      assert.equal(r.task_type, 'PR_REVIEW_INTRODUCING_DIFF');
      assert.ok(['high', 'medium'].includes(r.introducing_commit_confidence));
    }
  }
  for (const [repo, count] of defByRepo.entries()) {
    assert.ok(count <= 3, `Repo ${repo} exceeds max 3 defects (${count})`);
  }
  assert.ok(defByRepo.size >= 8, `Expected >= 8 distinct defect repos, got ${defByRepo.size}`);
  // Must include rule-absent defects (anti-selection-bias invariant)
  const absentCount = defects.filter((d) => d.expected_rule_coverage === 'absent').length;
  assert.ok(absentCount >= 5, `Expected >= 5 rule-absent defects to avoid selection bias, got ${absentCount}`);
});

test('Phase 2 task builder guarantees lock validity, zero leakage, and byte-identical A/G/R inputs across all 35 PRs', (t) => {
  if (!fs.existsSync(path.join(TRACK_B_CACHE_DIR, 'tb-def-01'))) {
    t.skip('Local Track B .cache not present (CI environment)');
    return;
  }
  assertPhase2LockValid();
  const manifestRows = readJsonl(TRACK_B_MANIFEST_PATH);
  const goldById = new Map(readJsonl(TRACK_B_GOLD_PATH).map((g) => [g.id, g]));
  const rulesRMarkdown = fs.readFileSync(path.join(V3_DIR, 'rules_agent_contracts.md'), 'utf8');
  const rulesGMarkdown = fs.readFileSync(path.join(V3_DIR, 'rules_generic_control.md'), 'utf8');

  const tasks = buildPhase2Tasks({ manifestRows, goldById, rulesRMarkdown, rulesGMarkdown, seed: 42 });
  assert.equal(tasks.length, 105, `expected 105 Phase 2 calls (35 PRs x 3 arms), got ${tasks.length}`);

  const byCase = new Map();
  for (const task of tasks) {
    if (!byCase.has(task.case_id)) byCase.set(task.case_id, []);
    byCase.get(task.case_id).push(task);
  }
  assert.equal(byCase.size, 35);
  for (const [cid, group] of byCase.entries()) {
    assert.equal(group.length, 3);
    const ref = group[0].userPrompt;
    for (const item of group) {
      assert.equal(item.userPrompt, ref, `${cid} arm ${item.arm} received different userPrompt!`);
    }
  }
});

test('Phase 2 post-hoc audit artifact has 60 defect items, explicit post-hoc mode, and populated function names', () => {
  const auditPath = path.join(V3_DIR, 'phase2_posthoc_audit.json');
  assert.equal(fs.existsSync(auditPath), true);
  const audit = JSON.parse(fs.readFileSync(auditPath, 'utf8'));
  assert.equal(audit.audit_mode, 'post_hoc_unsealed_reconstruction');
  assert.equal(audit.perItemDefectAudit60.length, 60);
  for (const item of audit.perItemDefectAudit60) {
    for (const f of item.findings_preview || []) {
      assert.ok(typeof f.function === 'string' && f.function.length > 0 && f.function !== '(unknown)', `Missing function name on ${item.case_id}/${item.arm}`);
    }
    if (item.post_hoc_verdict === 'miss') {
      assert.equal(item.rationale.includes('[,'), false, `Empty function placeholder in rationale on ${item.case_id}/${item.arm}`);
      assert.equal(item.rationale.includes('[]'), false, `Empty brackets in miss rationale on ${item.case_id}/${item.arm}`);
    }
  }
});
