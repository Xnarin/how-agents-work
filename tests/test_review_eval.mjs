import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GOLD_PATH,
  DEFAULT_MANIFEST_PATH,
  LeakageError,
  REVIEW_ROUTER_SYSTEM_V2,
  assertNoMetadataLeakage,
  buildArmSystemPrompt,
  buildUserReviewPrompt,
  extractReviewLens,
  extractReviewSkillInstructions,
  normalizeArmName,
  readJsonl,
  runReviewEvaluation,
  validateReviewResponse,
} from '../harness/11_review_eval.mjs';
import {
  BLIND_JUDGE_SYSTEM,
  buildBlindJudgePrompt,
  calibrateHumanVsJudge,
  computeCohensKappa,
  exactMcNemarTest,
  exportBlindGradingPack,
  matchLocation,
  runBlindAutoJudge,
  sanitizeTextForBlindGrading,
  scoreRun,
  wilsonCI95,
} from '../harness/12_score_review.mjs';
import { removeBudgetDbFiles } from '../harness/lib/budget.mjs';

test('Leakage guard: rejects PR title, PR number, commit SHA, regression test, and before/after markers', () => {
  const manifest = {
    id: 'test-01',
    pr_number: 10461,
    pr_url: 'https://github.com/celery/celery/pull/10461',
    pr_title: 'Fix shared retry_kwargs mutation in autoretry',
    before_sha: '51ba869946867e9165674e3dded2978e66ec1436',
    after_sha: '583fa06aff1b532bac61b6f897c3999b4990c95a',
    regression_test_file: 't/unit/tasks/test_tasks.py',
  };
  const gold = {
    regression_test_ref: 't/unit/tasks/test_tasks.py::test_autoretry_does_not_mutate_shared_base_class_retry_kwargs',
  };

  // Clean prompt passes
  assert.doesNotThrow(() =>
    assertNoMetadataLeakage({
      systemPrompt: 'Review this Python file.',
      userPrompt: 'def run():\n    return 1\n',
      manifestEntry: manifest,
      goldEntry: gold,
    })
  );

  // Each leaked signal must immediately throw LeakageError
  const leakPayloads = [
    { systemPrompt: 'ok', userPrompt: 'See PR #10461 for details' },
    { systemPrompt: 'ok', userPrompt: 'Title: Fix shared retry_kwargs mutation in autoretry' },
    { systemPrompt: 'ok', userPrompt: 'commit 583fa06aff1b532b' },
    { systemPrompt: 'ok', userPrompt: 'Regression test in t/unit/tasks/test_tasks.py' },
    { systemPrompt: 'ok', userPrompt: 'diff --git a/foo.py b/foo.py' },
    { systemPrompt: 'ok', userPrompt: 'This is the pre-fix version of the code.' },
    { systemPrompt: 'ok', userPrompt: 'variant: after' },
  ];
  for (const payload of leakPayloads) {
    assert.throws(
      () => assertNoMetadataLeakage({ ...payload, manifestEntry: manifest, goldEntry: gold }),
      (err) => err instanceof LeakageError && err.code === 'METADATA_LEAKAGE',
      `expected LeakageError for: ${payload.userPrompt}`
    );
  }
});

test('Response format validator: enforces max 3 findings, required fields, and allows empty findings', () => {
  const emptyOk = validateReviewResponse(JSON.stringify({ findings: [], no_defect_reason: 'Code is safe.' }));
  assert.equal(emptyOk.formatValid, true);
  assert.equal(emptyOk.findings.length, 0);

  const oneOk = validateReviewResponse(
    JSON.stringify({
      findings: [
        {
          file: 'celery/app/autoretry.py',
          function: 'run',
          severity: 'high',
          root_cause: 'Mutates shared retry_kwargs in place',
        },
      ],
    })
  );
  assert.equal(oneOk.formatValid, true);
  assert.equal(oneOk.findings.length, 1);

  const tooMany = validateReviewResponse(
    JSON.stringify({
      findings: [1, 2, 3, 4].map((i) => ({
        file: 'a.py',
        function: `f${i}`,
        root_cause: `issue ${i}`,
      })),
    })
  );
  assert.equal(tooMany.formatValid, false);
  assert.match(tooMany.formatError, /상한 초과/);

  const missingField = validateReviewResponse(
    JSON.stringify({ findings: [{ file: 'a.py', function: '', root_cause: 'missing fn' }] })
  );
  assert.equal(missingField.formatValid, false);

  const brokenJson = validateReviewResponse('Not valid JSON at all');
  assert.equal(brokenJson.formatValid, false);

  // Truncated at max_tokens must ALWAYS fail even if an inner object looks parseable
  const truncatedInner = '{"findings": [{"file": "a.py", "function": "f", "root_cause": "ok"}, {"file": "b.py", "function":';
  const truncRes = validateReviewResponse(truncatedInner, 'max_tokens');
  assert.equal(truncRes.formatValid, false);
  assert.match(truncRes.formatError, /TRUNCATED_AT_MAX_TOKENS/);
});

test('Location matcher: normalizes file paths and nested/class method names accurately', () => {
  const gold = {
    file: 'celery/app/autoretry.py',
    function: 'add_autoretry_behaviour.run',
    accepted_functions: ['add_autoretry_behaviour', 'run', 'add_autoretry_behaviour.run'],
  };

  assert.deepEqual(
    matchLocation({ file: './celery\\app\\autoretry.py', function: 'def run(*args, **kwargs)' }, gold),
    { fileMatch: true, functionMatch: true, exactLocationMatch: true }
  );
  assert.deepEqual(
    matchLocation({ file: 'celery/app/autoretry.py', function: 'add_autoretry_behaviour' }, gold),
    { fileMatch: true, functionMatch: true, exactLocationMatch: true }
  );
  assert.deepEqual(
    matchLocation({ file: 'celery/app/other.py', function: 'run' }, gold),
    { fileMatch: false, functionMatch: true, exactLocationMatch: false }
  );
});

test('Blind sanitizer: strips URLs, PR citations, playbook filenames, evidence tags, and arm markers', () => {
  const dirty =
    'Per [Developer Evidence] in how-agents-work (references/15-reliability.md, 05-error-recovery.md, PR #10461, https://github.com/org/repo/blob/abc1234/f.py#L10), Arm C Full Skill flags shared dict mutation.';
  const clean = sanitizeTextForBlindGrading(dirty);
  assert.doesNotMatch(clean, /https?:\/\//i);
  assert.doesNotMatch(clean, /PR #10461/i);
  assert.doesNotMatch(clean, /15-reliability\.md/i);
  assert.doesNotMatch(clean, /05-error-recovery\.md/i);
  assert.doesNotMatch(clean, /how-agents-work/i);
  assert.doesNotMatch(clean, /Developer Evidence/i);
  assert.doesNotMatch(clean, /Arm C|Full Skill/i);
  assert.match(clean, /shared dict mutation/);
});

test('Exact two-sided McNemar test & Wilson CI95 match analytical reference values', () => {
  // Protocol example: C wins 3, A wins 0 -> exact two-sided p = 2 * 0.5^3 = 0.25
  const ex1 = exactMcNemarTest(3, 0);
  assert.equal(ex1.pValue, 0.25);

  const exTie = exactMcNemarTest(0, 0);
  assert.equal(exTie.pValue, 1.0);

  // 6 vs 0 -> 2 * (1/64) = 0.03125
  const exSig = exactMcNemarTest(6, 0);
  assert.equal(exSig.pValue, 0.03125);

  // 4 vs 1 -> 2 * (C(5,0) + C(5,1)) / 32 = 2 * 6 / 32 = 0.375
  const ex41 = exactMcNemarTest(4, 1);
  assert.equal(ex41.pValue, 0.375);

  const ci = wilsonCI95(15, 20);
  assert.ok(ci.low > 0.5 && ci.low < 0.75);
  assert.ok(ci.high > 0.75 && ci.high < 0.95);
});

test('Manifest & gold consistency: 5 pilot + 20 main + 20 holdout = 45 cases satisfy all protocol invariants', () => {
  const allManifest = readJsonl(DEFAULT_MANIFEST_PATH);
  const allGold = readJsonl(DEFAULT_GOLD_PATH);
  const selected = allManifest.filter((m) => m.status === 'selected');
  const rejected = allManifest.filter((m) => m.status === 'rejected');

  assert.equal(selected.length, 45, 'expected 45 selected PRs (5 pilot + 20 main + 20 holdout)');
  assert.equal(allGold.length, 45, 'expected 45 gold rubrics');
  assert.ok(rejected.length >= 20, `expected rejected candidate audit trail, got ${rejected.length}`);

  const goldById = new Map(allGold.map((g) => [g.id, g]));
  const seenPrKeys = new Set();

  for (const [stage, expectedCount, minOutsideRatio, minAgentRatio, maxPerRepo] of [
    ['pilot', 5, 1.0, 0.2, 1],
    ['main', 20, 0.5, 0.5, 3],
    ['holdout', 20, 0.5, 0.5, 3],
  ]) {
    const stageItems = selected.filter((m) => m.stage === stage);
    assert.equal(stageItems.length, expectedCount, `expected ${expectedCount} selected PRs in stage=${stage}`);
    const outsideCount = stageItems.filter((m) => m.outside_34_repos === true).length;
    const agentCount = stageItems.filter((m) => m.domain_type === 'agent_runtime').length;
    assert.ok(
      outsideCount / stageItems.length >= minOutsideRatio,
      `stage=${stage} outside34 ratio ${outsideCount}/${stageItems.length} < ${minOutsideRatio}`
    );
    assert.ok(
      agentCount / stageItems.length >= minAgentRatio,
      `stage=${stage} agent_runtime ratio ${agentCount}/${stageItems.length} < ${minAgentRatio}`
    );

    const repoCounts = {};
    for (const m of stageItems) {
      const prKey = `${m.repo}#${m.pr_number}`;
      assert.equal(seenPrKeys.has(prKey), false, `duplicate PR across stages: ${prKey}`);
      seenPrKeys.add(prKey);
      repoCounts[m.repo] = (repoCounts[m.repo] || 0) + 1;
      assert.ok(repoCounts[m.repo] <= maxPerRepo, `repo cap exceeded in stage=${stage}: ${m.repo} (${repoCounts[m.repo]})`);

      const g = goldById.get(m.id);
      assert.ok(g, `missing gold entry for ${m.id}`);
      assert.equal(g.stage, stage);
      assert.ok(g.fix_mechanism && g.fix_mechanism.length > 4, `missing fix_mechanism for ${m.id}`);
      assert.equal(m.kb_overlap_checked, true);
      assert.equal(m.kb_overlap_hits, 0);
      assert.ok(m.before_sha && m.after_sha && m.before_sha !== m.after_sha);
      assert.ok(m.license && m.license !== 'NOASSERTION', `unresolved license for ${m.id}: ${m.license}`);
      assert.ok(Array.isArray(m.files) && m.files.length >= 1);
    }
  }
});

test('End-to-end mocked pipeline: dry-run -> mock 3-Arm run -> blind export -> human scoring -> paired stats & gates', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'haw-review-e2e-'));
  const cacheDir = path.join(tmpDir, 'cache');
  const runsDir = path.join(tmpDir, 'runs');
  const budgetDbPath = path.join(tmpDir, 'budget.sqlite');

  // Create synthetic self-contained cache for 2 pilot-like cases so this test runs cleanly in CI without external code
  const manifestPath = path.join(tmpDir, 'manifest.jsonl');
  const goldPath = path.join(tmpDir, 'gold.jsonl');

  const synManifest = [
    {
      id: 'syn-01',
      stage: 'pilot',
      status: 'selected',
      domain_type: 'backend_runtime',
      repo: 'example/retry-lib',
      pr_number: 9001,
      pr_url: 'https://github.com/example/retry-lib/pull/9001',
      pr_title: 'Fix shared retry dict mutation across calls',
      before_sha: '1111111111111111',
      after_sha: '2222222222222222',
      merge_commit_sha: '2222222222222222',
      files: [{ path: 'retry/core.py', language: 'python', before_slices: [[1, 8]], after_slices: [[1, 9]] }],
      regression_test_file: 'tests/test_retry.py',
    },
    {
      id: 'syn-02',
      stage: 'pilot',
      status: 'selected',
      domain_type: 'agent_runtime',
      repo: 'example/stream-sdk',
      pr_number: 9002,
      pr_url: 'https://github.com/example/stream-sdk/pull/9002',
      pr_title: 'Fix unclosed async stream iterator on early exit',
      before_sha: '3333333333333333',
      after_sha: '4444444444444444',
      merge_commit_sha: '4444444444444444',
      files: [{ path: 'sdk/stream.py', language: 'python', before_slices: [[1, 8]], after_slices: [[1, 10]] }],
      regression_test_file: 'tests/test_stream.py',
    },
  ];

  const synGold = [
    {
      id: 'syn-01',
      stage: 'pilot',
      domain_type: 'backend_runtime',
      repo: 'example/retry-lib',
      pr_number: 9001,
      file: 'retry/core.py',
      function: 'run_retry',
      accepted_functions: ['run_retry'],
      root_cause: 'Mutates shared opts dictionary in place across retries',
      trigger_condition: 'Multiple callers share opts',
      impact: 'Backoff leaks across tasks',
      accept_criteria: 'Connects shared opts mutation to cross-task leak',
      reject_criteria: 'Generic concurrency guess without opts mutation',
      regression_test_ref: 'tests/test_retry.py::test_no_mutation',
      expected_refs: ['05-error-recovery.md'],
    },
    {
      id: 'syn-02',
      stage: 'pilot',
      domain_type: 'agent_runtime',
      repo: 'example/stream-sdk',
      pr_number: 9002,
      file: 'sdk/stream.py',
      function: 'AsyncReader.close',
      accepted_functions: ['AsyncReader.close', 'close'],
      root_cause: 'close() only closes socket and leaves paused async generator open',
      trigger_condition: 'Consumer breaks early from async for',
      impact: 'Leaked generator resource',
      accept_criteria: 'Points out paused async generator not closed',
      reject_criteria: 'Generic timeout remark',
      regression_test_ref: 'tests/test_stream.py::test_close_paused',
      expected_refs: ['18-streaming-and-production-gateway.md'],
    },
  ];

  fs.writeFileSync(manifestPath, synManifest.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');
  fs.writeFileSync(goldPath, synGold.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8');

  const writeCache = (id, variant, relPath, content) => {
    const dir = path.join(cacheDir, id, variant);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, relPath.replace(/[\\/]/g, '__')), content, 'utf8');
  };

  writeCache('syn-01', 'before', 'retry/core.py', 'def run_retry(opts):\n    opts["countdown"] = 5\n    return opts\n');
  writeCache('syn-01', 'after', 'retry/core.py', 'def run_retry(opts):\n    local = opts.copy()\n    local["countdown"] = 5\n    return local\n');
  writeCache('syn-02', 'before', 'sdk/stream.py', 'class AsyncReader:\n    async def close(self):\n        await self.resp.aclose()\n');
  writeCache('syn-02', 'after', 'sdk/stream.py', 'class AsyncReader:\n    async def close(self):\n        await self.resp.aclose()\n        await self.gen.aclose()\n');

  try {
    // 1. Dry-run verifies zero leakage and estimates cost
    const dry = await runReviewEvaluation({
      stage: 'pilot',
      mode: 'dry-run',
      manifestPath,
      goldPath,
      cacheDir,
      runsDir,
      budgetDbPath,
      stageBudgetUsd: 3.0,
      globalBudgetUsd: 25.0,
    });
    assert.equal(dry.leakageChecksPassed, true);
    assert.equal(dry.expectedCalls, 16); // 2 cases * 2 variants * (A + B + C + C-route)

    // 2. Mock full 3-Arm run
    const summary = await runReviewEvaluation({
      stage: 'pilot',
      mode: 'mock',
      manifestPath,
      goldPath,
      cacheDir,
      runsDir,
      budgetDbPath,
      stageBudgetUsd: 3.0,
      globalBudgetUsd: 25.0,
      runId: 'e2e-mock',
      mockResponder: async ({ meta }) => {
        if (meta.kind === 'route') {
          return {
            text: JSON.stringify({
              should_trigger: true,
              mode: 'Review',
              selected_refs: meta.gold.expected_refs,
            }),
            usage: { input_tokens: 2000, output_tokens: 60 },
          };
        }
        // Arm C catches both before bugs cleanly and reports 0 on after (plus 1 unrelated valid on after of syn-01)
        if (meta.arm === 'C') {
          if (meta.variant === 'before') {
            return {
              text: JSON.stringify({
                findings: [
                  {
                    file: meta.gold.file,
                    function: meta.gold.function,
                    severity: 'high',
                    root_cause: `Per references/15-reliability.md [Developer Evidence]: ${meta.gold.root_cause}`,
                  },
                ],
              }),
              usage: { input_tokens: 8000, output_tokens: 180 },
            };
          }
          if (meta.manifest.id === 'syn-01') {
            return {
              text: JSON.stringify({
                findings: [
                  {
                    file: meta.gold.file,
                    function: 'run_retry',
                    severity: 'low',
                    root_cause: 'Unrelated valid observation: missing type hint',
                  },
                ],
              }),
              usage: { input_tokens: 8000, output_tokens: 120 },
            };
          }
          return { text: JSON.stringify({ findings: [], no_defect_reason: 'Looks safe.' }), usage: { input_tokens: 8000, output_tokens: 80 } };
        }
        // Arm A misses syn-02 before and has a false positive on syn-01 after
        if (meta.arm === 'A') {
          if (meta.manifest.id === 'syn-01') {
            return {
              text: JSON.stringify({
                findings: [
                  {
                    file: meta.gold.file,
                    function: meta.gold.function,
                    severity: 'high',
                    root_cause: meta.gold.root_cause,
                  },
                ],
              }),
              usage: { input_tokens: 1000, output_tokens: 120 },
            };
          }
          return { text: JSON.stringify({ findings: [] }), usage: { input_tokens: 1000, output_tokens: 50 } };
        }
        // Arm B catches syn-01 before only, clean on after
        if (meta.manifest.id === 'syn-01' && meta.variant === 'before') {
          return {
            text: JSON.stringify({
              findings: [{ file: meta.gold.file, function: meta.gold.function, severity: 'high', root_cause: meta.gold.root_cause }],
            }),
            usage: { input_tokens: 3000, output_tokens: 120 },
          };
        }
        return { text: JSON.stringify({ findings: [] }), usage: { input_tokens: 3000, output_tokens: 50 } };
      },
    });

    assert.equal(summary.totalReviews, 12);
    assert.equal(summary.formatValidRate, 1);

    // 3. Export blind grading pack and verify blinding strips arm/variant/citations
    const exported = exportBlindGradingPack({ runDir: summary.runDir, goldPath });
    assert.equal(exported.itemCount, 12);
    const pack = JSON.parse(fs.readFileSync(exported.packPath, 'utf8'));
    const packRaw = JSON.stringify(pack);
    assert.doesNotMatch(packRaw, /"arm":|"variant":/);
    assert.doesNotMatch(packRaw, /references\/15-reliability\.md|Developer Evidence/);

    // 4. Simulate blind human grading strictly from sanitized findings vs gold_rubric
    for (const item of pack.items) {
      for (const f of item.findings) {
        if (f.sanitized.root_cause.includes('Unrelated valid')) {
          f.grade.label = 'unrelated_valid';
        } else if (f.sanitized.root_cause.includes(item.gold_rubric.root_cause)) {
          f.grade.label = 'gold_match';
        } else {
          f.grade.label = 'ungrounded_fp';
        }
      }
    }
    const gradedPath = path.join(summary.runDir, 'blind_grades_filled.json');
    fs.writeFileSync(gradedPath, JSON.stringify(pack, null, 2), 'utf8');

    // 5. Score run and verify exact metrics + paired discrimination + unrelated_valid handling
    const report = scoreRun({ runDir: summary.runDir, gradesPath: gradedPath, goldPath });
    assert.equal(report.armMetrics.C.detectionRate, 1.0);
    assert.equal(report.armMetrics.C.postFixFpRate, 0.0, 'unrelated_valid must NOT count as post-fix FP');
    assert.equal(report.armMetrics.C.totalUnrelatedValid, 1);
    assert.equal(report.armMetrics.C.pairedDiscriminationRate, 1.0);
    assert.equal(report.armMetrics.C.routingHitAnyRate, 1.0);

    // Arm A: detected syn-01 before, ALSO flagged syn-01 after -> pairedDiscrimination = 0/2!
    assert.equal(report.armMetrics.A.detectionRate, 0.5);
    assert.equal(report.armMetrics.A.postFixFpRate, 0.5);
    assert.equal(report.armMetrics.A.pairedDiscriminationRate, 0.0);

    // Arm B: detected syn-01 before, clean after -> pairedDiscrimination = 1/2
    assert.equal(report.armMetrics.B.pairedDiscriminationRate, 0.5);
    assert.equal(report.pairedStats.C_vs_A_discrimination.onlyArm1, 2);
    assert.equal(report.pairedStats.C_vs_A_discrimination.onlyArm2, 0);
    assert.equal(report.pairedStats.C_vs_A_discrimination.exactMcNemarP, 0.5);
    assert.equal(report.gates.allPassed, true);

    // 6. Verify 2-pass hybrid blind auto-judge + human calibration (Cohen's kappa)
    const judgeBudgetDb = path.join(tmpDir, 'judge_budget.sqlite');
    try {
      const judged = await runBlindAutoJudge({
        runDir: summary.runDir,
        judgeModel: 'claude-haiku-4-5',
        passes: 2,
        mode: 'mock',
        stageBudgetUsd: 0.5,
        globalBudgetUsd: 25.0,
        budgetDbPath: judgeBudgetDb,
        mockJudgeResponder: async ({ meta }) => {
          const rc = meta.finding.sanitized.root_cause;
          const label = rc.includes('Unrelated valid')
            ? 'unrelated_valid'
            : rc.includes(meta.item.gold_rubric.root_cause)
              ? 'gold_match'
              : 'ungrounded_fp';
          return {
            text: JSON.stringify({ label, rationale_ko: `판정: ${label}` }),
            usage: { input_tokens: 300, output_tokens: 30 },
          };
        },
      });
      assert.equal(judged.judgeMeta.passAgreementRate, 1.0);
      assert.ok(fs.existsSync(judged.auditSheetPath));
      const auditMd = fs.readFileSync(judged.auditSheetPath, 'utf8');
      assert.doesNotMatch(auditMd, /Arm [ABC]|variant:\s*(?:before|after)|"arm":|"variant":/i);

      const cal = calibrateHumanVsJudge({
        autoPackPath: judged.judgedPackPath,
        humanPackPath: gradedPath,
      });
      assert.equal(cal.binaryGoldMatch.agreement, 1.0);
      assert.equal(cal.binaryGoldMatch.kappa, 1.0);
      assert.equal(cal.calibrationPassed, true);
    } finally {
      removeBudgetDbFiles(judgeBudgetDb);
    }
  } finally {
    removeBudgetDbFiles(budgetDbPath);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Cohen kappa calculation matches exact analytical values', () => {
  const perfect = computeCohensKappa(['gold_match', 'ungrounded_fp', 'gold_match', 'unrelated_valid'], ['gold_match', 'ungrounded_fp', 'gold_match', 'unrelated_valid']);
  assert.equal(perfect.agreement, 1.0);
  assert.equal(perfect.kappa, 1.0);

  // 8/10 agree on balanced 5/5 binary -> po=0.8, pe=0.5 -> kappa = (0.8-0.5)/0.5 = 0.6
  const a = ['gold_match', 'gold_match', 'gold_match', 'gold_match', 'gold_match', 'other', 'other', 'other', 'other', 'other'];
  const b = ['gold_match', 'gold_match', 'gold_match', 'gold_match', 'other', 'gold_match', 'other', 'other', 'other', 'other'];
  const k = computeCohensKappa(a, b, ['gold_match', 'other']);
  assert.equal(k.agreement, 0.8);
  assert.equal(k.kappa, 0.6);
});

test('Blind judge prompt avoids ALREADY-APPLIED false-negative bias and separates proposed fix_direction', () => {
  const prompt = buildBlindJudgePrompt(
    {
      file: 'tools/base.py',
      function: 'BaseTool.args',
      root_cause: 'Unconditionally indexes json_schema["properties"]',
      trigger_condition: 'Schema has no properties key',
      impact: 'Raises KeyError',
      accept_criteria: 'Points out KeyError on missing properties key',
      reject_criteria: 'Generic typing remark',
      fix_mechanism: 'json_schema.get("properties", {})',
    },
    {
      file: 'tools/base.py',
      function: 'args',
      root_cause: 'json_schema["properties"] raises KeyError when absent',
      trigger_condition: 'Empty schema',
      impact: 'Crash',
      fix_direction: 'Use json_schema.get("properties", {})',
    },
    { fileMatch: true, functionMatch: true }
  );
  assert.doesNotMatch(prompt, /ALREADY-APPLIED FIX MECHANISM/);
  assert.match(prompt, /Reference fix pattern \(ONLY present in fixed snapshots/);
  assert.match(prompt, /proposed fix_direction \(RECOMMENDED change, NOT existing code\)/);
  assert.match(BLIND_JUDGE_SYSTEM, /BLIND SNAPSHOT RULE/);
  assert.match(BLIND_JUDGE_SYSTEM, /NEVER reject a finding just because its `fix_direction` RECOMMENDS/);
});

test('Stage 3 C_after improvements: unbiased router v2, Section 3 playbook distillation, and arm normalization', () => {
  assert.equal(normalizeArmName('c_before'), 'C_before');
  assert.equal(normalizeArmName('C_AFTER'), 'C_after');
  assert.equal(normalizeArmName('a'), 'A');

  // Router v2 must NOT anchor on 15-reliability.md inside its JSON output example
  const jsonExample = REVIEW_ROUTER_SYSTEM_V2.slice(REVIEW_ROUTER_SYSTEM_V2.indexOf('Return ONLY valid JSON:'));
  assert.doesNotMatch(jsonExample, /15-reliability\.md/);
  assert.match(REVIEW_ROUTER_SYSTEM_V2, /ANTI-DEFAULT RULE/);

  // extractReviewLens strips Section 3 toy code while preserving Sections 1, 2, 4
  const samplePlaybook = [
    '---',
    'chapter: "04"',
    '---',
    '# Chapter 04',
    '> Core principle',
    '## 1. If-Then Decision Matrix',
    '| A | B |',
    '## 2. Quick Reference',
    '- PR trap 1',
    '## 3. Minimal Reference Pattern',
    '```python',
    'def toy_example(): pass',
    '```',
    '## 4. Ship Checklist',
    '- [ ] Check schema size',
  ].join('\n');
  const distilled = extractReviewLens(samplePlaybook);
  assert.match(distilled, /## 1\. If-Then Decision Matrix/);
  assert.match(distilled, /## 2\. Quick Reference/);
  assert.doesNotMatch(distilled, /toy_example/);
  assert.match(distilled, /## 4\. Ship Checklist/);

  // extractReviewSkillInstructions removes conflicting Step 1 / Step 2 templates
  const skillSample = '# Title\n## Core Principles\nKeep accurate.\n## Step 1: Classify\nMarkdown template\n## Step 2: Table\n| a | b |';
  const compactSkill = extractReviewSkillInstructions(skillSample);
  assert.match(compactSkill, /Core Principles/);
  assert.doesNotMatch(compactSkill, /Markdown template/);

  // buildArmSystemPrompt for C_after uses distilled lens & shrinks prompt vs C_before
  const cBefore = buildArmSystemPrompt({ arm: 'C_before', skillMd: skillSample, loadedPlaybooks: [{ name: '04-tool-calling.md', content: samplePlaybook }] });
  const cAfter = buildArmSystemPrompt({ arm: 'C_after', skillMd: skillSample, loadedPlaybooks: [{ name: '04-tool-calling.md', content: samplePlaybook }] });
  assert.match(cBefore, /toy_example/);
  assert.doesNotMatch(cAfter, /toy_example/);
  assert.match(cAfter, /Line-by-Line Defect Audit FIRST/);
});
