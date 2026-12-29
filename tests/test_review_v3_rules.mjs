import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';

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
