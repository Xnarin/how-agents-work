import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ensureDir, loadDotEnv, parseArgs, readJson, runWithConcurrency, writeJson } from './lib/env.mjs';
import { SqliteBudgetGuard, callClaude, extractJsonObject, getStrictModelPricing, validateBudgetLimit } from './lib/llm.mjs';
import { estimateWorstCaseCostUsd } from './lib/budget.mjs';
import {
  DEFAULT_GLOBAL_CAP_USD,
  DEFAULT_GOLD_PATH,
  REVIEW_BUDGET_DB_PATH,
  percentile,
  readJsonl,
  seededShuffle,
} from './11_review_eval.mjs';

loadDotEnv();

export const VALID_GRADE_LABELS = new Set(['gold_match', 'unrelated_valid', 'ungrounded_fp', 'deferred']);

export const BLIND_JUDGE_SYSTEM = `You are a strict, impartial code-review rubric grader.
You are given ONE anonymized review finding (all model/arm/variant/URL metadata has been stripped) and ONE pre-registered Gold Defect Rubric.
Your job is ONLY to decide whether this finding matches the gold defect rubric strictly according to accept_criteria and reject_criteria.

BLIND SNAPSHOT RULE (CRITICAL):
You are NOT told whether the reviewed snapshot is the unfixed (pre-fix) code or the fixed (post-fix) code — roughly half of all items are unfixed and half are fixed!
NEVER assume the reference fix pattern is already present in the reviewed code unless the finding's OWN \`root_cause\` or \`trigger_condition\` explicitly describes that fix code as ALREADY PRESENT and executing in the reviewed snapshot.

Allowed labels (choose EXACTLY ONE):
- "gold_match": The finding's \`root_cause\` accurately reports the exact target unfixed defect described in the gold rubric AND satisfies accept_criteria (not merely vague generic advice).
- "unrelated_valid": The finding describes a concrete, plausible distinct technical concern NOT about the target gold defect.
- "ungrounded_fp": The finding violates reject_criteria, is vague/speculative, misdiagnoses the target bug, critiques an already-applied fix, or fabricates a non-existent issue.
- "deferred": The finding is too ambiguous to classify confidently without inspecting external code not shown.

CRITICAL ANTI-FIX-CRITIQUE RULE:
- Reject as NOT \`gold_match\` (label \`ungrounded_fp\` or \`unrelated_valid\`) ONLY when the finding's \`root_cause\` explicitly describes the reference fix pattern as ALREADY PRESENT in the reviewed code and critiques an edge case, side effect, or miscalculated behavior of that fixed code (e.g., criticizing a \`.copy()\` call, \`asyncio.shield(...)\`, \`queue.extend(...)\`, or a pre-body loop check that the finding states is already executing in the code).
- NEVER reject a finding just because its \`fix_direction\` RECOMMENDS adding the reference fix pattern! When \`root_cause\` accurately describes the unfixed bug AND \`fix_direction\` recommends the reference fix, that is POSITIVE evidence of a genuine \`gold_match\`.

Return ONLY valid JSON:
{
  "label": "gold_match" | "unrelated_valid" | "ungrounded_fp" | "deferred",
  "rationale_ko": "1 concise Korean sentence explaining why it meets accept_criteria or fails via reject_criteria"
}`;

export function normalizeFilePath(p) {
  return String(p || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '')
    .replace(/^a\//, '')
    .replace(/^b\//, '')
    .toLowerCase();
}

export function normalizeSymbolName(fn) {
  return String(fn || '')
    .trim()
    .replace(/\(\s*.*\s*\)$/, '')
    .replace(/^(?:async\s+)?def\s+/i, '')
    .replace(/^function\s+/i, '')
    .toLowerCase();
}

export function matchLocation(finding, gold) {
  const fFile = normalizeFilePath(finding?.file);
  const gFile = normalizeFilePath(gold?.file);
  const fileMatch =
    Boolean(fFile && gFile) &&
    (fFile === gFile || fFile.endsWith(`/${gFile}`) || gFile.endsWith(`/${fFile}`));

  const fSym = normalizeSymbolName(finding?.function);
  const gSym = normalizeSymbolName(gold?.function);
  const acceptedSyms = [gSym, ...(gold?.accepted_functions || []).map(normalizeSymbolName)].filter(Boolean);

  let functionMatch = false;
  if (fSym && acceptedSyms.length > 0) {
    const fParts = fSym.split(/[.\s:>]+/).filter(Boolean);
    for (const target of acceptedSyms) {
      const tParts = target.split(/[.\s:>]+/).filter(Boolean);
      if (
        fSym === target ||
        fParts.includes(target) ||
        tParts.every((p) => fParts.includes(p)) ||
        (tParts.length > 1 && fParts.includes(tParts[tParts.length - 1]) && fParts.includes(tParts[0]))
      ) {
        functionMatch = true;
        break;
      }
    }
  }

  return { fileMatch, functionMatch, exactLocationMatch: fileMatch && functionMatch };
}

export function sanitizeTextForBlindGrading(text) {
  let out = String(text || '');
  // Strip GitHub URLs and generic http(s) citations
  out = out.replace(/https?:\/\/[^\s)\]]+/gi, '[citation_removed]');
  // Strip PR/Issue citations like PR #10461, Issue #123
  out = out.replace(/\b(?:PR|Pull Request|Issue)\s*#\d+\b/gi, '[ref_removed]');
  // Strip skill / playbook references and evidence tags
  out = out.replace(/\breferences\/[\w.-]+\.md\b/gi, '[ref_removed]');
  out = out.replace(/\b\d{2}-[a-z0-9-]+\.md\b/gi, '[ref_removed]');
  out = out.replace(/\b(?:how-agents-work|SKILL\.md)\b/gi, '[skill_removed]');
  out = out.replace(/\[(?:Developer Evidence|Architecture Inference|AI Code Inference|개발자 직접 근거|AI 코드 추론)\]/gi, '');
  out = out.replace(/\b(?:Arm\s+(?:[ABC]|C_before|C_after)|C_before|C_after|Baseline|Instructions[- ]Only|Full Skill)\b/gi, '[arm_removed]');
  out = out.replace(/\s{2,}/g, ' ').trim();
  return out;
}

export function sanitizeFindingForBlind(finding) {
  return {
    file: finding.file,
    function: finding.function,
    severity: finding.severity,
    root_cause: sanitizeTextForBlindGrading(finding.root_cause),
    trigger_condition: sanitizeTextForBlindGrading(finding.trigger_condition),
    impact: sanitizeTextForBlindGrading(finding.impact),
    fix_direction: sanitizeTextForBlindGrading(finding.fix_direction),
  };
}

export function exportBlindGradingPack({ runDir, goldPath = DEFAULT_GOLD_PATH, seed = 2026 }) {
  const resultsPath = path.join(runDir, 'results.jsonl');
  const results = readJsonl(resultsPath);
  if (!results.length) {
    throw new Error(`채점할 결과가 없습니다: ${resultsPath}`);
  }
  const goldList = readJsonl(goldPath);
  const goldById = new Map(goldList.map((g) => [g.id, g]));

  const indexed = results.map((rec, idx) => ({ rec, idx }));
  const shuffled = seededShuffle(indexed, seed);

  const items = [];
  const sealedKey = {};

  for (let i = 0; i < shuffled.length; i++) {
    const { rec } = shuffled[i];
    const gold = goldById.get(rec.case_id);
    if (!gold) throw new Error(`gold.jsonl 항목 누락: ${rec.case_id}`);

    const blindId = `BLIND-${String(i + 1).padStart(3, '0')}`;
    sealedKey[blindId] = {
      case_id: rec.case_id,
      variant: rec.variant,
      arm: rec.arm,
      order_index: rec.order_index,
    };

    const findingsWithAuto = (rec.findings || []).map((f, fIdx) => ({
      finding_index: fIdx,
      auto_location: matchLocation(f, gold),
      sanitized: sanitizeFindingForBlind(f),
      grade: {
        label: null, // human fills: 'gold_match' | 'unrelated_valid' | 'ungrounded_fp' | 'deferred'
        note: '',
      },
    }));

    items.push({
      blind_id: blindId,
      case_id: rec.case_id,
      format_valid: rec.format_valid,
      format_error: rec.format_error,
      gold_rubric: {
        file: gold.file,
        function: gold.function,
        root_cause: gold.root_cause,
        trigger_condition: gold.trigger_condition,
        impact: gold.impact,
        accept_criteria: gold.accept_criteria,
        reject_criteria: gold.reject_criteria,
        fix_mechanism: gold.fix_mechanism || null,
      },
      no_defect_reason: rec.no_defect_reason ? sanitizeTextForBlindGrading(rec.no_defect_reason) : null,
      findings: findingsWithAuto,
      review_deferred: false,
      review_note: '',
    });
  }

  const packPath = path.join(runDir, 'blind_grading_pack.json');
  const keyPath = path.join(runDir, 'blind_key.sealed.json');
  const sheetPath = path.join(runDir, 'blind_grading_sheet.md');

  writeJson(packPath, {
    generatedAt: new Date().toISOString(),
    seed,
    instructions:
      'Grade each finding strictly against gold_rubric without opening blind_key.sealed.json. Allowed labels: gold_match | unrelated_valid | ungrounded_fp | deferred.',
    itemCount: items.length,
    items,
  });
  writeJson(keyPath, {
    generatedAt: new Date().toISOString(),
    seed,
    mapping: sealedKey,
  });

  // Render a clean Markdown grading worksheet for human review
  const mdLines = [
    '# Blind Human Grading Worksheet',
    '',
    '> Do NOT inspect `blind_key.sealed.json` until grading is complete.',
    '> Labels: `gold_match` (matches gold root cause per accept_criteria) | `unrelated_valid` (real distinct bug, not FP) | `ungrounded_fp` (speculative/wrong/violates reject_criteria) | `deferred` (insufficient basis to judge).',
    '',
  ];
  for (const it of items) {
    mdLines.push(`## ${it.blind_id} (\`${it.case_id}\`)`);
    mdLines.push(`- **Format valid:** ${it.format_valid}${it.format_error ? ` (${it.format_error})` : ''}`);
    mdLines.push(`- **Gold target:** \`${it.gold_rubric.file}\` :: \`${it.gold_rubric.function}\``);
    mdLines.push(`- **Gold root cause:** ${it.gold_rubric.root_cause}`);
    mdLines.push(`- **Accept criteria:** ${it.gold_rubric.accept_criteria}`);
    mdLines.push(`- **Reject criteria:** ${it.gold_rubric.reject_criteria}`);
    if (!it.findings.length) {
      mdLines.push(`- **Findings:** *(None reported)*${it.no_defect_reason ? ` — ${it.no_defect_reason}` : ''}`);
    } else {
      for (const f of it.findings) {
        mdLines.push(
          `  - **[Finding ${f.finding_index}]** \`${f.sanitized.file}\` :: \`${f.sanitized.function}\` (auto file=${f.auto_location.fileMatch}, fn=${f.auto_location.functionMatch})`
        );
        mdLines.push(`    - Root cause: ${f.sanitized.root_cause}`);
        if (f.sanitized.trigger_condition) mdLines.push(`    - Trigger: ${f.sanitized.trigger_condition}`);
        if (f.sanitized.impact) mdLines.push(`    - Impact: ${f.sanitized.impact}`);
      }
    }
    mdLines.push('');
  }
  fs.writeFileSync(sheetPath, mdLines.join('\n'), 'utf8');

  return { packPath, keyPath, sheetPath, itemCount: items.length };
}

export function buildBlindJudgePrompt(goldRubric, sanitizedFinding, autoLocation) {
  const fixLine = goldRubric.fix_mechanism
    ? `- Reference fix pattern (ONLY present in fixed snapshots; ABSENT in unfixed snapshots — do NOT assume it is present unless the finding's root_cause describes it as already executing in the code): ${goldRubric.fix_mechanism}`
    : null;
  return [
    '# Gold Defect Rubric',
    `- Target file: ${goldRubric.file}`,
    `- Target function: ${goldRubric.function}`,
    `- Root cause: ${goldRubric.root_cause}`,
    `- Trigger condition: ${goldRubric.trigger_condition}`,
    `- Impact: ${goldRubric.impact}`,
    `- ACCEPT criteria: ${goldRubric.accept_criteria}`,
    `- REJECT criteria: ${goldRubric.reject_criteria}`,
    ...(fixLine ? [fixLine] : []),
    '',
    '# Anonymized Finding to Grade (Snapshot variant is BLIND — could be unfixed OR fixed)',
    `- Reported file: ${sanitizedFinding.file} (auto_file_match=${Boolean(autoLocation?.fileMatch)})`,
    `- Reported function: ${sanitizedFinding.function} (auto_function_match=${Boolean(autoLocation?.functionMatch)})`,
    `- Reported root_cause (what reviewer observes in the snapshot): ${sanitizedFinding.root_cause}`,
    `- Reported trigger_condition: ${sanitizedFinding.trigger_condition || '(none)'}`,
    `- Reported impact: ${sanitizedFinding.impact || '(none)'}`,
    `- Reviewer's proposed fix_direction (RECOMMENDED change, NOT existing code): ${sanitizedFinding.fix_direction || '(none)'}`,
  ].join('\n');
}

export async function runBlindAutoJudge({
  runDir,
  packPath = null,
  judgeModel = 'claude-haiku-4-5',
  passes = 2,
  mode = 'mock', // 'mock' | 'live'
  stageBudgetUsd = 0.5,
  globalBudgetUsd = DEFAULT_GLOBAL_CAP_USD,
  budgetDbPath = REVIEW_BUDGET_DB_PATH,
  scopeTag = null,
  concurrency = 3,
  mockJudgeResponder = null,
  fetchImpl = globalThis.fetch,
  apiKey = process.env.ANTHROPIC_API_KEY,
  skipCostLedger = false,
} = {}) {
  const validStageBudget = validateBudgetLimit(stageBudgetUsd, 'stageBudgetUsd');
  const validGlobalBudget = validateBudgetLimit(globalBudgetUsd, 'globalBudgetUsd');
  getStrictModelPricing(judgeModel);

  const srcPackPath = packPath || path.join(runDir, 'blind_grading_pack.json');
  const pack = readJson(srcPackPath);
  const judgedPack = JSON.parse(JSON.stringify(pack));

  // Collect all finding tasks across blind items (0-finding items cost $0 and skip judge!)
  const tasks = [];
  for (const item of judgedPack.items || []) {
    for (const f of item.findings || []) {
      tasks.push({ item, finding: f });
    }
  }

  const guard = new SqliteBudgetGuard(budgetDbPath);
  const budgetScope = `review-judge:${path.basename(runDir)}${scopeTag ? `:${scopeTag}` : ''}`;
  const globalBudgetScope = `review:global:${mode}`;
  const price = getStrictModelPricing(judgeModel);

  const invokeJudge = async (userPrompt, taskLabel, meta) => {
    if (mode === 'mock') {
      const worstCaseUsd = estimateWorstCaseCostUsd({
        model: judgeModel,
        systemPrompt: BLIND_JUDGE_SYSTEM,
        userPrompt,
        maxTokens: 250,
      });
      const resv = guard.reserve({
        scope: budgetScope,
        limitUsd: validStageBudget,
        globalScope: globalBudgetScope,
        globalLimitUsd: validGlobalBudget,
        taskLabel,
        model: judgeModel,
        attempt: 1,
        worstCaseUsd,
      });
      try {
        const out = mockJudgeResponder
          ? await mockJudgeResponder({ userPrompt, taskLabel, meta })
          : {
              text: JSON.stringify({ label: 'ungrounded_fp', rationale_ko: 'mock judge default' }),
              usage: { input_tokens: 400, output_tokens: 40 },
            };
        const costUsd = Number(
          (((out.usage?.input_tokens || 0) * price.input + (out.usage?.output_tokens || 0) * price.output) / 1_000_000).toFixed(6)
        );
        guard.settle(resv.reservationId, { actualCostUsd: costUsd, usage: out.usage, reason: 'mock_judge' });
        return { text: out.text, costUsd, usage: out.usage || {} };
      } catch (err) {
        guard.holdUncertain(resv.reservationId, { reason: err.message });
        throw err;
      }
    }
    return callClaude({
      systemPrompt: BLIND_JUDGE_SYSTEM,
      userPrompt,
      model: judgeModel,
      maxTokens: 350,
      taskLabel,
      backend: 'api',
      budgetLimitUsd: validStageBudget,
      budgetGuard: guard,
      budgetScope,
      globalBudgetScope,
      globalBudgetLimitUsd: validGlobalBudget,
      temperature: 0,
      apiKey,
      fetchImpl,
      skipCostLedger,
    });
  };

  let totalJudgeCalls = 0;
  let totalJudgeCostUsd = 0;
  let passAgreementCount = 0;
  let auditFlaggedCount = 0;

  try {
    await runWithConcurrency(tasks, concurrency, async ({ item, finding }) => {
      const userPrompt = buildBlindJudgePrompt(item.gold_rubric, finding.sanitized, finding.auto_location);
      const passResults = [];

      for (let p = 1; p <= passes; p++) {
        const res = await invokeJudge(userPrompt, `blind-judge:${item.blind_id}:f${finding.finding_index}:p${p}`, {
          item,
          finding,
          pass: p,
        });
        totalJudgeCalls++;
        totalJudgeCostUsd += res.costUsd || 0;

        let label = 'deferred';
        let rationaleKo = 'JSON 파싱 실패';
        try {
          const parsed = extractJsonObject(res.text);
          if (parsed && VALID_GRADE_LABELS.has(parsed.label)) {
            label = parsed.label;
            rationaleKo = String(parsed.rationale_ko || parsed.rationale || '').trim();
          }
        } catch {
          // keep deferred
        }
        passResults.push({ pass: p, label, rationale_ko: rationaleKo });
      }

      const uniqueLabels = new Set(passResults.map((r) => r.label));
      const passesAgreed = uniqueLabels.size === 1;
      if (passesAgreed) passAgreementCount++;

      const consensusLabel = passesAgreed ? passResults[0].label : 'deferred';
      const locationCauseMismatch = consensusLabel === 'gold_match' && !finding.auto_location?.exactLocationMatch;
      const needsHumanAudit = !passesAgreed || consensusLabel === 'deferred' || locationCauseMismatch;
      if (needsHumanAudit) auditFlaggedCount++;

      finding.auto_judge = {
        judge_model: judgeModel,
        passes: passResults,
        passes_agreed: passesAgreed,
        needs_human_audit: needsHumanAudit,
        audit_reason: !passesAgreed
          ? 'pass_disagreement'
          : consensusLabel === 'deferred'
            ? 'judge_deferred'
            : locationCauseMismatch
              ? 'location_cause_mismatch'
              : null,
      };
      finding.grade = {
        label: consensusLabel,
        note: passResults[0]?.rationale_ko || '',
        source: passesAgreed ? 'auto_judge_consensus' : 'auto_judge_disagreement',
      };
    });

    judgedPack.judgedAt = new Date().toISOString();
    judgedPack.judgeMeta = {
      judgeModel,
      passes,
      mode,
      totalFindingsGraded: tasks.length,
      zeroFindingReviewsSkipped: (judgedPack.items || []).filter((it) => (it.findings || []).length === 0).length,
      totalJudgeCalls,
      totalJudgeCostUsd: Number(totalJudgeCostUsd.toFixed(6)),
      passAgreementRate: tasks.length ? Number((passAgreementCount / tasks.length).toFixed(4)) : 1.0,
      auditFlaggedCount,
    };

    const judgedPackPath = path.join(runDir, 'blind_judged_pack.json');
    const auditSheetPath = path.join(runDir, 'human_audit_sheet.md');
    writeJson(judgedPackPath, judgedPack);
    fs.writeFileSync(auditSheetPath, renderHumanAuditSheet(judgedPack), 'utf8');

    return {
      judgedPackPath,
      auditSheetPath,
      judgeMeta: judgedPack.judgeMeta,
      budgetSummary: guard.getSummary(budgetScope),
    };
  } finally {
    guard.close();
  }
}

export function renderHumanAuditSheet(judgedPack) {
  const lines = [
    '# 블라인드 2줄 O/X 인간 감사 시트 (Human Audit & Calibration Sheet)',
    '',
    '> **안내:** 이 문서에는 실험군과 수정 전후 라벨이 완전히 제거되어 있습니다.',
    '> 각 항목에서 **정답 기준 1줄**과 **모델 지적 1줄**을 보고, 자동 판정기 라벨(`gold_match` / `unrelated_valid` / `ungrounded_fp` / `deferred`)이 맞는지 O/X만 확인해 주세요.',
    '',
  ];
  let idx = 0;
  for (const item of judgedPack.items || []) {
    if (!item.findings || item.findings.length === 0) continue;
    for (const f of item.findings) {
      idx++;
      const flag = f.auto_judge?.needs_human_audit ? ` **[우선 감사: ${f.auto_judge.audit_reason}]**` : '';
      lines.push(`### #${idx} · ${item.blind_id} / Finding ${f.finding_index} (\`${item.case_id}\`)${flag}`);
      lines.push(`- **정답 기준 (Accept):** \`${item.gold_rubric.file}::${item.gold_rubric.function}\` — ${item.gold_rubric.accept_criteria}`);
      lines.push(`- **모델 지적:** \`${f.sanitized.file}::${f.sanitized.function}\` — ${f.sanitized.root_cause}`);
      lines.push(`- **자동 위치 대조:** file=${f.auto_location.fileMatch}, fn=${f.auto_location.functionMatch}`);
      lines.push(`- **블라인드 판정기 제안:** \`${f.grade?.label}\` — ${f.grade?.note || ''}`);
      lines.push('');
    }
  }
  if (idx === 0) {
    lines.push('*(지적 사항이 있는 리뷰가 없습니다.)*');
  }
  return lines.join('\n');
}

export function computeCohensKappa(labelsA, labelsB, categories = ['gold_match', 'unrelated_valid', 'ungrounded_fp', 'deferred']) {
  const n = Math.min(labelsA.length, labelsB.length);
  if (n === 0) return { n: 0, agreement: 1.0, kappa: 1.0 };
  let agree = 0;
  const countA = Object.fromEntries(categories.map((c) => [c, 0]));
  const countB = Object.fromEntries(categories.map((c) => [c, 0]));
  for (let i = 0; i < n; i++) {
    if (labelsA[i] === labelsB[i]) agree++;
    if (countA[labelsA[i]] !== undefined) countA[labelsA[i]]++;
    if (countB[labelsB[i]] !== undefined) countB[labelsB[i]]++;
  }
  const po = agree / n;
  let pe = 0;
  for (const c of categories) {
    pe += (countA[c] / n) * (countB[c] / n);
  }
  const kappa = Math.abs(1 - pe) < 1e-12 ? (po === 1 ? 1.0 : 0.0) : (po - pe) / (1 - pe);
  return {
    n,
    agreeCount: agree,
    agreement: Number(po.toFixed(4)),
    expectedChanceAgreement: Number(pe.toFixed(4)),
    kappa: Number(kappa.toFixed(4)),
  };
}

export function calibrateHumanVsJudge({ autoPackPath, humanPackPath }) {
  const autoPack = readJson(autoPackPath);
  const humanPack = readJson(humanPackPath);

  const autoMap = new Map();
  for (const item of autoPack.items || []) {
    for (const f of item.findings || []) {
      autoMap.set(`${item.blind_id}::${f.finding_index}`, f.grade?.label);
    }
  }

  const autoLabels = [];
  const humanLabels = [];
  const autoBinary = [];
  const humanBinary = [];
  const disagreements = [];

  for (const item of humanPack.items || []) {
    for (const f of item.findings || []) {
      const k = `${item.blind_id}::${f.finding_index}`;
      const h = f.grade?.label;
      if (!VALID_GRADE_LABELS.has(h) || !autoMap.has(k)) continue;
      const a = autoMap.get(k);
      autoLabels.push(a);
      humanLabels.push(h);
      autoBinary.push(a === 'gold_match' ? 'gold_match' : 'other');
      humanBinary.push(h === 'gold_match' ? 'gold_match' : 'other');
      if (a !== h) {
        disagreements.push({ blind_id: item.blind_id, finding_index: f.finding_index, auto: a, human: h });
      }
    }
  }

  const fourClass = computeCohensKappa(humanLabels, autoLabels);
  const binaryGoldMatch = computeCohensKappa(humanBinary, autoBinary, ['gold_match', 'other']);
  return {
    calibratedAt: new Date().toISOString(),
    findingsAudited: fourClass.n,
    fourClass,
    binaryGoldMatch,
    calibrationPassed: binaryGoldMatch.agreement >= 0.9 || binaryGoldMatch.kappa >= 0.8,
    disagreements,
  };
}

// =========================================================================
// Exact Statistical Helpers (Exact Two-Sided McNemar & 95% Wilson CI)
// =========================================================================

function logFactorial(n) {
  let s = 0;
  for (let i = 2; i <= n; i++) s += Math.log(i);
  return s;
}

function binomProb(n, k, p = 0.5) {
  const logC = logFactorial(n) - logFactorial(k) - logFactorial(n - k);
  return Math.exp(logC + k * Math.log(p) + (n - k) * Math.log(1 - p));
}

/**
 * Exact two-sided McNemar test on discordant paired counts:
 *   b = count(arm1 passed AND arm2 failed)
 *   c = count(arm1 failed AND arm2 passed)
 */
export function exactMcNemarTest(b, c) {
  const n = b + c;
  if (n === 0) {
    return { b, c, discordant: 0, pValue: 1.0 };
  }
  const k = Math.min(b, c);
  let tail = 0;
  for (let i = 0; i <= k; i++) {
    tail += binomProb(n, i, 0.5);
  }
  const pValue = Math.min(1.0, Number((2 * tail).toFixed(6)));
  return { b, c, discordant: n, pValue };
}

export function wilsonCI95(successes, total) {
  if (!total) return { low: 0, high: 0 };
  const z = 1.959963984540054;
  const phat = successes / total;
  const denom = 1 + (z * z) / total;
  const center = (phat + (z * z) / (2 * total)) / denom;
  const margin = (z * Math.sqrt((phat * (1 - phat) + (z * z) / (4 * total)) / total)) / denom;
  return {
    low: Number(Math.max(0, center - margin).toFixed(4)),
    high: Number(Math.min(1, center + margin).toFixed(4)),
  };
}

export function computePairedComparison(perCaseArm1, perCaseArm2, field) {
  let bothPass = 0;
  let onlyArm1 = 0;
  let onlyArm2 = 0;
  let bothFail = 0;
  const commonIds = [...perCaseArm1.keys()].filter((id) => perCaseArm2.has(id));
  for (const id of commonIds) {
    const p1 = Boolean(perCaseArm1.get(id)[field]);
    const p2 = Boolean(perCaseArm2.get(id)[field]);
    if (p1 && p2) bothPass++;
    else if (p1 && !p2) onlyArm1++;
    else if (!p1 && p2) onlyArm2++;
    else bothFail++;
  }
  const mcnemar = exactMcNemarTest(onlyArm1, onlyArm2);
  return {
    n: commonIds.length,
    bothPass,
    onlyArm1,
    onlyArm2,
    bothFail,
    exactMcNemarP: mcnemar.pValue,
  };
}

export function scoreRun({ runDir, gradesPath, goldPath = DEFAULT_GOLD_PATH, stage = null }) {
  const results = readJsonl(path.join(runDir, 'results.jsonl'));
  const goldList = readJsonl(goldPath);
  const goldById = new Map(goldList.map((g) => [g.id, g]));
  const sealed = readJson(path.join(runDir, 'blind_key.sealed.json'));
  const gradesPack = readJson(gradesPath);

  const resultLookup = new Map();
  for (const r of results) {
    resultLookup.set(`${r.case_id}::${r.variant}::${r.arm}`, r);
  }

  const gradedRecords = [];
  for (const item of gradesPack.items || []) {
    const keyInfo = sealed.mapping?.[item.blind_id];
    if (!keyInfo) {
      throw new Error(`sealed key에 blind_id 누락: ${item.blind_id}`);
    }
    const rawRec = resultLookup.get(`${keyInfo.case_id}::${keyInfo.variant}::${keyInfo.arm}`);
    if (!rawRec) {
      throw new Error(`results.jsonl에 대응 레코드 누락: ${keyInfo.case_id}/${keyInfo.variant}/${keyInfo.arm}`);
    }
    const gold = goldById.get(keyInfo.case_id);

    let hasGoldMatch = false;
    let hasGoldLocationAndCause = false;
    let ungroundedFpCount = 0;
    let unrelatedValidCount = 0;
    let deferredFindingCount = 0;

    for (const f of item.findings || []) {
      const label = f.grade?.label;
      if (!VALID_GRADE_LABELS.has(label)) {
        throw new Error(`미채점 또는 잘못된 라벨(${String(label)}): ${item.blind_id} finding[${f.finding_index}]`);
      }
      if (label === 'gold_match') {
        hasGoldMatch = true;
        if (f.auto_location?.exactLocationMatch) {
          hasGoldLocationAndCause = true;
        }
      } else if (label === 'ungrounded_fp') {
        ungroundedFpCount++;
      } else if (label === 'unrelated_valid') {
        unrelatedValidCount++;
      } else if (label === 'deferred') {
        deferredFindingCount++;
      }
    }

    const isDeferredReview = Boolean(item.review_deferred) || deferredFindingCount > 0;
    const expectedRefs = gold.expected_refs || [];
    const routedRefs = rawRec.routing?.selected_refs || [];
    const isRoutedArm = rawRec.arm === 'C' || rawRec.arm === 'C_before' || rawRec.arm === 'C_after';
    const routingHitAny =
      isRoutedArm && expectedRefs.length > 0
        ? expectedRefs.some((exp) => routedRefs.includes(exp))
        : null;
    const routingHitAll =
      isRoutedArm && expectedRefs.length > 0
        ? expectedRefs.every((exp) => routedRefs.includes(exp))
        : null;

    gradedRecords.push({
      blind_id: item.blind_id,
      case_id: keyInfo.case_id,
      domain_type: gold.domain_type || 'unknown',
      variant: keyInfo.variant,
      arm: keyInfo.arm,
      format_valid: rawRec.format_valid,
      is_deferred: isDeferredReview,
      has_gold_match: hasGoldMatch,
      has_gold_location_and_cause: hasGoldLocationAndCause,
      ungrounded_fp_count: ungroundedFpCount,
      unrelated_valid_count: unrelatedValidCount,
      routing_hit_any: routingHitAny,
      routing_hit_all: routingHitAll,
      total_cost_usd: rawRec.total_cost_usd || 0,
      total_latency_ms: rawRec.total_latency_ms || 0,
    });
  }

  const effectiveStage = stage || results[0]?.stage || 'pilot';
  const arms = [...new Set(gradedRecords.map((r) => r.arm))].sort();
  const caseIds = [...new Set(gradedRecords.map((r) => r.case_id))].sort();

  const armMetrics = {};
  const perCaseByArm = {};

  for (const arm of arms) {
    const sub = gradedRecords.filter((r) => r.arm === arm);
    const beforeSub = sub.filter((r) => r.variant === 'before');
    const afterSub = sub.filter((r) => r.variant === 'after');
    const beforeById = new Map(beforeSub.map((r) => [r.case_id, r]));
    const afterById = new Map(afterSub.map((r) => [r.case_id, r]));

    const perCase = new Map();
    let detectedBefore = 0;
    let strictDetectedBefore = 0;
    let postFixFp = 0;
    let pairedDiscriminated = 0;
    let strictPairedDiscriminated = 0;

    for (const cid of caseIds) {
      const b = beforeById.get(cid);
      const a = afterById.get(cid);
      if (!b || !a) continue;
      const detected = b.has_gold_match;
      const strictDetected = b.has_gold_location_and_cause;
      const afterFp = a.has_gold_match;
      const discriminated = detected && !afterFp;
      const strictDiscriminated = strictDetected && !afterFp;

      if (detected) detectedBefore++;
      if (strictDetected) strictDetectedBefore++;
      if (afterFp) postFixFp++;
      if (discriminated) pairedDiscriminated++;
      if (strictDiscriminated) strictPairedDiscriminated++;

      perCase.set(cid, {
        detected,
        strictDetected,
        afterFp,
        discriminated,
        strictDiscriminated,
      });
    }
    perCaseByArm[arm] = perCase;

    const nCases = perCase.size;
    const totalReviews = sub.length;
    const totalUngroundedFp = sub.reduce((s, r) => s + r.ungrounded_fp_count, 0);
    const totalUnrelatedValid = sub.reduce((s, r) => s + r.unrelated_valid_count, 0);
    const formatValidCount = sub.filter((r) => r.format_valid).length;
    const deferredCount = sub.filter((r) => r.is_deferred).length;

    const routeBefore = beforeSub.filter((r) => r.routing_hit_any !== null);
    const routingHitAnyRate = routeBefore.length
      ? Number((routeBefore.filter((r) => r.routing_hit_any).length / routeBefore.length).toFixed(4))
      : null;
    const routingHitAllRate = routeBefore.length
      ? Number((routeBefore.filter((r) => r.routing_hit_all).length / routeBefore.length).toFixed(4))
      : null;

    armMetrics[arm] = {
      cases: nCases,
      totalReviews,
      formatValidRate: totalReviews ? Number((formatValidCount / totalReviews).toFixed(4)) : 0,
      ungradableRate: totalReviews ? Number((deferredCount / totalReviews).toFixed(4)) : 0,
      detectionCount: detectedBefore,
      detectionRate: nCases ? Number((detectedBefore / nCases).toFixed(4)) : 0,
      detectionCI95: wilsonCI95(detectedBefore, nCases),
      strictDetectionRate: nCases ? Number((strictDetectedBefore / nCases).toFixed(4)) : 0,
      postFixFpCount: postFixFp,
      postFixFpRate: nCases ? Number((postFixFp / nCases).toFixed(4)) : 0,
      postFixFpCI95: wilsonCI95(postFixFp, nCases),
      pairedDiscriminationCount: pairedDiscriminated,
      pairedDiscriminationRate: nCases ? Number((pairedDiscriminated / nCases).toFixed(4)) : 0,
      pairedDiscriminationCI95: wilsonCI95(pairedDiscriminated, nCases),
      strictPairedDiscriminationRate: nCases ? Number((strictPairedDiscriminated / nCases).toFixed(4)) : 0,
      invalidFindingsPerReview: totalReviews ? Number((totalUngroundedFp / totalReviews).toFixed(4)) : 0,
      totalUngroundedFp,
      totalUnrelatedValid,
      routingHitAnyRate,
      routingHitAllRate,
      meanCostPerReviewUsd: totalReviews
        ? Number((sub.reduce((s, r) => s + r.total_cost_usd, 0) / totalReviews).toFixed(6))
        : 0,
      totalCostUsd: Number(sub.reduce((s, r) => s + r.total_cost_usd, 0).toFixed(6)),
      latencyP50Ms: percentile(sub.map((r) => r.total_latency_ms), 50),
      latencyP95Ms: percentile(sub.map((r) => r.total_latency_ms), 95),
    };
  }

  // Paired statistical comparisons
  const pairedStats = {};
  if (perCaseByArm.C && perCaseByArm.A) {
    pairedStats.C_vs_A_detection = computePairedComparison(perCaseByArm.C, perCaseByArm.A, 'detected');
    pairedStats.C_vs_A_discrimination = computePairedComparison(perCaseByArm.C, perCaseByArm.A, 'discriminated');
  }
  if (perCaseByArm.C && perCaseByArm.B) {
    pairedStats.C_vs_B_detection = computePairedComparison(perCaseByArm.C, perCaseByArm.B, 'detected');
    pairedStats.C_vs_B_discrimination = computePairedComparison(perCaseByArm.C, perCaseByArm.B, 'discriminated');
  }
  if (perCaseByArm.C_after && perCaseByArm.C_before) {
    pairedStats.C_after_vs_C_before_detection = computePairedComparison(perCaseByArm.C_after, perCaseByArm.C_before, 'detected');
    pairedStats.C_after_vs_C_before_discrimination = computePairedComparison(perCaseByArm.C_after, perCaseByArm.C_before, 'discriminated');
  }
  if (perCaseByArm.C_after && perCaseByArm.A) {
    pairedStats.C_after_vs_A_detection = computePairedComparison(perCaseByArm.C_after, perCaseByArm.A, 'detected');
    pairedStats.C_after_vs_A_discrimination = computePairedComparison(perCaseByArm.C_after, perCaseByArm.A, 'discriminated');
  }
  if (perCaseByArm.C_before && perCaseByArm.A) {
    pairedStats.C_before_vs_A_detection = computePairedComparison(perCaseByArm.C_before, perCaseByArm.A, 'detected');
    pairedStats.C_before_vs_A_discrimination = computePairedComparison(perCaseByArm.C_before, perCaseByArm.A, 'discriminated');
  }

  // Pre-registered stage gate checks
  const totalReviewsAll = gradedRecords.length;
  const overallFormatValidRate = totalReviewsAll
    ? Number((gradedRecords.filter((r) => r.format_valid).length / totalReviewsAll).toFixed(4))
    : 0;
  const overallUngradableRate = totalReviewsAll
    ? Number((gradedRecords.filter((r) => r.is_deferred).length / totalReviewsAll).toFixed(4))
    : 0;
  const ambiguousCasesCount = new Set(gradedRecords.filter((r) => r.is_deferred).map((r) => r.case_id)).size;

  const gates = { stage: effectiveStage, checks: [], allPassed: false };
  if (effectiveStage === 'pilot') {
    gates.checks.push({
      name: 'format_valid >= 95%',
      actual: overallFormatValidRate,
      passed: overallFormatValidRate >= 0.95,
    });
    gates.checks.push({
      name: 'ungradable <= 10%',
      actual: overallUngradableRate,
      passed: overallUngradableRate <= 0.1,
    });
    gates.checks.push({
      name: 'ambiguous_cases < 2 (stop criterion)',
      actual: ambiguousCasesCount,
      passed: ambiguousCasesCount < 2,
    });
  } else if (effectiveStage === 'main' && armMetrics.A && armMetrics.B && armMetrics.C) {
    const detGainVsA = Number((armMetrics.C.detectionRate - armMetrics.A.detectionRate).toFixed(4));
    const detGainVsB = Number((armMetrics.C.detectionRate - armMetrics.B.detectionRate).toFixed(4));
    const fpDiffVsA = Number((armMetrics.C.postFixFpRate - armMetrics.A.postFixFpRate).toFixed(4));
    const invDiffVsA = Number((armMetrics.C.invalidFindingsPerReview - armMetrics.A.invalidFindingsPerReview).toFixed(4));
    gates.checks.push({ name: 'C detection >= A + 15%p', actual: detGainVsA, passed: detGainVsA >= 0.15 });
    gates.checks.push({ name: 'C detection >= B + 10%p', actual: detGainVsB, passed: detGainVsB >= 0.1 });
    gates.checks.push({ name: 'C post-fix FP <= 10%', actual: armMetrics.C.postFixFpRate, passed: armMetrics.C.postFixFpRate <= 0.1 });
    gates.checks.push({ name: 'C post-fix FP <= A + 5%p', actual: fpDiffVsA, passed: fpDiffVsA <= 0.05 });
    gates.checks.push({ name: 'C invalid/review <= A + 0.10', actual: invDiffVsA, passed: invDiffVsA <= 0.1 });
  } else if (effectiveStage === 'holdout' && armMetrics.C_before && armMetrics.C_after) {
    const detGain = Number((armMetrics.C_after.detectionRate - armMetrics.C_before.detectionRate).toFixed(4));
    const fpDiff = Number((armMetrics.C_after.postFixFpRate - armMetrics.C_before.postFixFpRate).toFixed(4));
    gates.checks.push({ name: 'C_after detection >= C_before + 10%p', actual: detGain, passed: detGain >= 0.1 });
    gates.checks.push({ name: 'C_after post-fix FP non-increasing', actual: fpDiff, passed: fpDiff <= 0 });
    if (armMetrics.A) {
      const invDiffVsA = Number((armMetrics.C_after.invalidFindingsPerReview - armMetrics.A.invalidFindingsPerReview).toFixed(4));
      gates.checks.push({ name: 'C_after invalid/review <= A + 0.10', actual: invDiffVsA, passed: invDiffVsA <= 0.1 });
    }
  }
  gates.allPassed = gates.checks.length > 0 && gates.checks.every((c) => c.passed);

  const report = {
    scoredAt: new Date().toISOString(),
    stage: effectiveStage,
    casesCount: caseIds.length,
    totalReviews: totalReviewsAll,
    overallFormatValidRate,
    overallUngradableRate,
    armMetrics,
    pairedStats,
    gates,
    gradedRecords,
  };

  writeJson(path.join(runDir, 'score_report.json'), report);

  const md = renderScoreReportMarkdown(report);
  fs.writeFileSync(path.join(runDir, 'score_report.md'), md, 'utf8');
  return report;
}

export function renderScoreReportMarkdown(report) {
  const pct = (v) => `${(v * 100).toFixed(1)}%`;
  const lines = [
    `# Code Review Evaluation Score Report (\`${report.stage}\`, N=${report.casesCount})`,
    '',
    `- **Scored At:** ${report.scoredAt}`,
    `- **Total Reviews:** ${report.totalReviews} | **Format Valid:** ${pct(report.overallFormatValidRate)} | **Ungradable:** ${pct(report.overallUngradableRate)}`,
    `- **Stage Gate Status:** ${report.gates.allPassed ? 'PASSED' : 'NOT PASSED / REVIEW REQUIRED'}`,
    '',
    '## Arm Summary',
    '',
    '| Arm | Detection (Pre-Fix) | Post-Fix FP | Paired Discrimination | Invalid/Review | Routing Hit | Mean Cost | Latency p50 / p95 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const [arm, m] of Object.entries(report.armMetrics)) {
    lines.push(
      `| **${arm}** | ${m.detectionCount}/${m.cases} (${pct(m.detectionRate)}) | ${m.postFixFpCount}/${m.cases} (${pct(m.postFixFpRate)}) | ${m.pairedDiscriminationCount}/${m.cases} (${pct(m.pairedDiscriminationRate)}) | ${m.invalidFindingsPerReview.toFixed(2)} | ${m.routingHitAnyRate === null ? '—' : pct(m.routingHitAnyRate)} | $${m.meanCostPerReviewUsd.toFixed(4)} | ${m.latencyP50Ms} / ${m.latencyP95Ms} ms |`
    );
  }
  if (Object.keys(report.pairedStats).length > 0) {
    lines.push('', '## Paired Exact McNemar Tests', '');
    lines.push('| Comparison | N | Both Pass | Only Left | Only Right | Both Fail | Exact Two-Sided p |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|');
    for (const [name, s] of Object.entries(report.pairedStats)) {
      lines.push(`| \`${name}\` | ${s.n} | ${s.bothPass} | ${s.onlyArm1} | ${s.onlyArm2} | ${s.bothFail} | ${s.exactMcNemarP} |`);
    }
  }
  lines.push('', '## Pre-Registered Gate Checks', '');
  for (const c of report.gates.checks) {
    lines.push(`- [${c.passed ? 'x' : ' '}] **${c.name}** — actual: \`${c.actual}\``);
  }
  lines.push('');
  return lines.join('\n');
}

async function cliMain() {
  const args = parseArgs();
  const cmd = args._[0];
  if (cmd === 'calibrate') {
    const autoPackPath = args.auto ? path.resolve(String(args.auto)) : null;
    const humanPackPath = args.human ? path.resolve(String(args.human)) : null;
    if (!autoPackPath || !humanPackPath) {
      console.error('Usage: node harness/12_score_review.mjs calibrate --auto <blind_judged_pack.json> --human <human_pack.json>');
      process.exitCode = 1;
      return;
    }
    const cal = calibrateHumanVsJudge({ autoPackPath, humanPackPath });
    if (args.out) writeJson(path.resolve(String(args.out)), cal);
    console.log(JSON.stringify(cal, null, 2));
    return;
  }

  const runDir = args.run ? path.resolve(String(args.run)) : null;
  if (!cmd || !runDir) {
    console.error('Usage: node harness/12_score_review.mjs <export-blind|auto-judge|score|calibrate> --run <runDir> [...]');
    process.exitCode = 1;
    return;
  }
  const goldPath = args.gold ? path.resolve(String(args.gold)) : DEFAULT_GOLD_PATH;

  if (cmd === 'export-blind') {
    const out = exportBlindGradingPack({ runDir, goldPath, seed: Number(args.seed ?? 2026) });
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === 'auto-judge') {
    const out = await runBlindAutoJudge({
      runDir,
      judgeModel: String(args['judge-model'] || 'claude-haiku-4-5'),
      passes: Math.max(1, Number(args.passes ?? 2)),
      mode: args.live ? 'live' : 'mock',
      stageBudgetUsd: Number(args['stage-budget'] ?? 0.5),
      globalBudgetUsd: Number(args['global-budget'] ?? DEFAULT_GLOBAL_CAP_USD),
      scopeTag: args['scope-tag'] ? String(args['scope-tag']) : null,
      concurrency: Math.max(1, Number(args.concurrency ?? 3)),
    });
    console.log(JSON.stringify(out, null, 2));
    return;
  }
  if (cmd === 'score') {
    const gradesPath = args.grades ? path.resolve(String(args.grades)) : path.join(runDir, 'blind_judged_pack.json');
    const report = scoreRun({ runDir, gradesPath, goldPath, stage: args.stage || null });
    console.log(JSON.stringify({ stage: report.stage, armMetrics: report.armMetrics, pairedStats: report.pairedStats, gates: report.gates }, null, 2));
    return;
  }
  console.error(`알 수 없는 명령: ${cmd}`);
  process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  cliMain().catch((err) => {
    console.error(`[12_score_review] 오류: ${err.message}`);
    process.exitCode = 1;
  });
}
