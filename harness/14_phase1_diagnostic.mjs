import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DATA_DIR,
  ROOT_DIR,
  ensureDir,
  loadDotEnv,
  parseArgs,
  runWithConcurrency,
  writeJson,
} from './lib/env.mjs';
import {
  BudgetError,
  SqliteBudgetGuard,
  callClaude,
  extractJsonObject,
  validateBudgetLimit,
} from './lib/llm.mjs';
import { estimateWorstCaseCostUsd } from './lib/budget.mjs';
import {
  DEFAULT_GOLD_PATH,
  DEFAULT_MANIFEST_PATH,
  MAX_FINDINGS_PER_REVIEW,
  MAX_REVIEW_OUTPUT_TOKENS,
  REVIEW_CACHE_DIR,
  assertNoMetadataLeakage,
  formatCodeSnapshot,
  readJsonl,
  seededShuffle,
} from './11_review_eval.mjs';
import { matchLocation, sanitizeFindingForBlind } from './12_score_review.mjs';

loadDotEnv();

export const V3_DIR = path.join(ROOT_DIR, 'evals', 'review_v3');
export const V3_RUNS_DIR = path.join(V3_DIR, 'runs');
export const V3_BUDGET_DB_PATH = path.join(DATA_DIR, 'budget_review_v3.sqlite');
export const RULES_R_PATH = path.join(V3_DIR, 'rules_agent_contracts.md');
export const RULES_G_PATH = path.join(V3_DIR, 'rules_generic_control.md');

export const PHASE1_DEFAULT_CAP_USD = 2.0;
export const PHASE1_SMOKE_CAP_USD = 0.75;
export const V3_GLOBAL_CAP_USD = 15.0;
export const MAX_V3_OUTPUT_TOKENS = 1800;
export const PHASE1_ARMS = Object.freeze(['A', 'G', 'R', 'O']);
export const PHASE2_ARMS = Object.freeze(['A', 'G', 'R']);

export const TRUNCATION_SMOKE_CASES = Object.freeze([
  { id: 'holdout-20', contextMode: 'augmented_1hop' },
  { id: 'main-19', contextMode: 'augmented_1hop' },
  { id: 'holdout-16', contextMode: 'augmented_1hop' },
]);

/**
 * Pre-registered Phase 1 Track A exploratory diagnostic matrix.
 * - Stratum 1 (exact_local): 2 cases (original_slice)
 * - Stratum 2 (partial_local): 3 cases (original_slice)
 * - Stratum 3 (cross_slice_1hop): 4 same-file cross-slice cases, PAIRED original_slice vs augmented_1hop
 *   (identical code snapshot supplied to all 4 arms within each context mode).
 * Out-of-cache cross-file cases (main-08, main-20, holdout-06) are explicitly excluded.
 */
export const PHASE1_DIAGNOSTIC_CASES = Object.freeze([
  // Stratum 1: Exact + Local (2 cases)
  {
    id: 'main-04',
    stratum: 'exact_local',
    playbookCoverage: 'exact',
    oracleRuleId: 'AC-07',
    contexts: ['original_slice'],
    extra1HopSlices: [],
  },
  {
    id: 'main-07',
    stratum: 'exact_local',
    playbookCoverage: 'exact',
    oracleRuleId: 'AC-04',
    contexts: ['original_slice'],
    extra1HopSlices: [],
  },

  // Stratum 2: Partial + Local (3 cases)
  {
    id: 'main-02',
    stratum: 'partial_local',
    playbookCoverage: 'partial',
    oracleRuleId: 'AC-16',
    contexts: ['original_slice'],
    extra1HopSlices: [],
  },
  {
    id: 'main-18',
    stratum: 'partial_local',
    playbookCoverage: 'partial',
    oracleRuleId: 'AC-03',
    contexts: ['original_slice'],
    extra1HopSlices: [],
  },
  {
    id: 'holdout-09',
    stratum: 'partial_local',
    playbookCoverage: 'partial',
    oracleRuleId: 'AC-08',
    contexts: ['original_slice'],
    extra1HopSlices: [],
  },

  // Stratum 3: Same-File 1-Hop Cross-Slice Paired Before vs. After (4 cases)
  {
    id: 'main-14',
    stratum: 'cross_slice_1hop',
    playbookCoverage: 'partial',
    oracleRuleId: 'AC-02',
    contexts: ['original_slice', 'augmented_1hop'],
    extra1HopSlices: [[189, 285]],
  },
  {
    id: 'main-19',
    stratum: 'cross_slice_1hop',
    playbookCoverage: 'exact',
    oracleRuleId: 'AC-13',
    contexts: ['original_slice', 'augmented_1hop'],
    extra1HopSlices: [
      [2630, 2685],
      [4020, 4050],
      [4090, 4115],
    ],
  },
  {
    id: 'holdout-16',
    stratum: 'cross_slice_1hop',
    playbookCoverage: 'partial',
    oracleRuleId: 'AC-15',
    contexts: ['original_slice', 'augmented_1hop'],
    extra1HopSlices: [
      [260, 295],
      [3360, 3395],
    ],
  },
  {
    id: 'holdout-20',
    stratum: 'cross_slice_1hop',
    playbookCoverage: 'exact',
    oracleRuleId: 'AC-14',
    contexts: ['original_slice', 'augmented_1hop'],
    extra1HopSlices: [
      [209, 245],
      [776, 825],
    ],
  },
]);

export const V3_BASE_REVIEW_SYSTEM = `You are a precision software reliability code reviewer inspecting a code snapshot.
Identify ONLY concrete, high-impact runtime, state, concurrency, streaming, lifecycle, security, or contract bugs directly evidenced in the provided code.

Strict Rules:
1. Report AT MOST ${MAX_FINDINGS_PER_REVIEW} findings.
2. Evidence-First Abstention: If required evidence is missing (for example, unseen caller, consumer, or schema semantics) or no concrete defect is provable from the provided code, return "findings": [] and explain what evidence is missing in "abstain_reason". Do NOT speculate.
3. Every finding MUST cite concrete line numbers and symbols visible in the provided code, trace a concrete failure sequence, and propose a minimal regression test scenario.
4. Keep every text field strictly concise (1-2 short sentences, <= 25 words per field; no prose outside JSON) so the complete JSON finishes cleanly within ${MAX_V3_OUTPUT_TOKENS} tokens without truncation.
5. Every object in "findings" MUST include ALL 7 non-empty string keys (plain strings only, never arrays or omitted keys): "file", "function", "severity", "evidence", "root_cause", "failure_sequence", "minimal_regression_test".

Output ONLY valid JSON matching this schema:
{
  "findings": [
    {
      "file": "exact/relative/path",
      "function": "function_or_method_name",
      "severity": "high | medium | low",
      "evidence": "Concrete lines and symbols in the shown code proving the violation",
      "root_cause": "Exact causal defect grounded in the evidence",
      "failure_sequence": "Concrete step-by-step trigger and failure outcome",
      "minimal_regression_test": "Minimal test scenario that fails before fix and passes after"
    }
  ],
  "abstain_reason": "Empty string if findings present; otherwise why no violation could be established or what evidence was missing"
}`;

/**
 * Strip the top H1 label line (which contains arm metadata like "Matched Control" or "Fixed Prefix")
 * while keeping the entire body and all 16 rules 100% verbatim.
 */
export function stripTopHeading(markdown) {
  const normalized = String(markdown || '').replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines[0]?.startsWith('# ')) {
    return lines.slice(1).join('\n').trim();
  }
  return normalized.trim();
}

/**
 * Extract a single rule card verbatim from rules_agent_contracts.md by ID (e.g. "AC-07").
 * NEVER rewrites or paraphrases the rule card.
 */
export function extractVerbatimRuleCard(rulesMarkdown, ruleId) {
  const normalized = String(rulesMarkdown || '').replace(/\r\n/g, '\n');
  const marker = `### [${ruleId}] `;
  const startIdx = normalized.indexOf(marker);
  if (startIdx === -1) {
    throw new Error(`Verbatim rule card not found in rulebook: ${ruleId}`);
  }
  const rest = normalized.slice(startIdx + marker.length);
  const nextHeadingMatch = rest.match(/\n(?:##|###)\s+/);
  const endIdx = nextHeadingMatch ? startIdx + marker.length + nextHeadingMatch.index : normalized.length;
  return normalized.slice(startIdx, endIdx).trim();
}

export function buildV3ArmSystemPrompt({ arm, rulesRMarkdown, rulesGMarkdown, oracleRuleId = null }) {
  if (arm === 'A') {
    return V3_BASE_REVIEW_SYSTEM;
  }
  if (arm === 'G') {
    const body = stripTopHeading(rulesGMarkdown);
    return `${V3_BASE_REVIEW_SYSTEM}\n\n---\n\n# Review Rules (16 Rules)\n\n${body}`;
  }
  if (arm === 'R') {
    const body = stripTopHeading(rulesRMarkdown);
    return `${V3_BASE_REVIEW_SYSTEM}\n\n---\n\n# Review Rules (16 Rules)\n\n${body}`;
  }
  if (arm === 'O') {
    if (!oracleRuleId) {
      throw new Error('Arm O requires oracleRuleId');
    }
    const card = extractVerbatimRuleCard(rulesRMarkdown, oracleRuleId);
    return [
      V3_BASE_REVIEW_SYSTEM,
      '',
      '---',
      '',
      '# Review Rule (1 Rule)',
      '',
      'Apply ONLY this rule if its `When` trigger and `Evidence required` appear directly in the provided code.',
      'If required evidence is missing, **abstain** rather than speculating.',
      '',
      card,
    ].join('\n');
  }
  throw new Error(`Unknown v3 arm: ${arm}`);
}

export function mergeSlices(sliceLists) {
  const flat = [];
  for (const s of sliceLists) {
    if (!Array.isArray(s) || s.length < 2) continue;
    const start = Math.max(1, Number(s[0]));
    const end = Math.max(start, Number(s[1]));
    flat.push([start, end]);
  }
  if (flat.length === 0) return [];
  flat.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged = [flat[0]];
  for (let i = 1; i < flat.length; i++) {
    const prev = merged[merged.length - 1];
    const curr = flat[i];
    if (curr[0] <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], curr[1]);
    } else {
      merged.push([curr[0], curr[1]]);
    }
  }
  return merged;
}

export function loadBeforeCodeForContext(manifestEntry, contextMode, extra1HopSlices = []) {
  const f = manifestEntry.files[0];
  const safe = f.path.replace(/[\\/]/g, '__');
  const cachePath = path.join(REVIEW_CACHE_DIR, manifestEntry.id, 'before', safe);
  if (!fs.existsSync(cachePath)) {
    throw new Error(`Cached before snapshot missing: ${cachePath}`);
  }
  const content = fs.readFileSync(cachePath, 'utf8');
  const totalLines = content.split(/\r?\n/).length;
  const baseSlices =
    Array.isArray(f.before_slices) && f.before_slices.length > 0
      ? f.before_slices
      : [[f.before_start_line || 1, f.before_end_line || totalLines]];

  const slices =
    contextMode === 'augmented_1hop'
      ? mergeSlices([...baseSlices, ...extra1HopSlices])
      : mergeSlices(baseSlices);

  const shownLines = slices.reduce(
    (sum, [s, e]) => sum + Math.max(0, Math.min(totalLines, e) - Math.max(1, s) + 1),
    0
  );

  return {
    codeFiles: [
      {
        path: f.path,
        language: f.language || '',
        content,
        slices,
      },
    ],
    totalLines,
    shownLines,
    slices,
  };
}

export function buildV3UserPrompt(codeFiles) {
  return [
    'Review the following code snapshot for concrete runtime, reliability, state, concurrency, streaming, lifecycle, security, or contract defects.',
    'Cite exact lines/symbols from the code below. If no concrete violation can be proven from the shown code, return `"findings": []`.',
    '',
    formatCodeSnapshot(codeFiles),
  ].join('\n');
}

export function validateV3ReviewResponse(rawText, stopReason = null) {
  if (stopReason === 'max_tokens') {
    return {
      format_valid: false,
      error: 'TRUNCATED_MAX_TOKENS',
      findings: [],
      abstain_reason: '',
    };
  }
  let parsed;
  try {
    parsed = extractJsonObject(rawText);
  } catch (err) {
    return {
      format_valid: false,
      error: `JSON_PARSE_ERROR: ${err.message}`,
      findings: [],
      abstain_reason: '',
    };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.findings)) {
    return {
      format_valid: false,
      error: 'MISSING_FINDINGS_ARRAY',
      findings: [],
      abstain_reason: '',
    };
  }
  if (parsed.findings.length > MAX_FINDINGS_PER_REVIEW) {
    return {
      format_valid: false,
      error: `TOO_MANY_FINDINGS: ${parsed.findings.length}`,
      findings: parsed.findings,
      abstain_reason: String(parsed.abstain_reason || ''),
    };
  }
  const requiredFields = ['file', 'function', 'severity', 'evidence', 'root_cause', 'failure_sequence', 'minimal_regression_test'];
  const normalizedFindings = [];
  for (let i = 0; i < parsed.findings.length; i++) {
    const item = parsed.findings[i];
    if (!item || typeof item !== 'object') {
      return { format_valid: false, error: `FINDING_${i}_NOT_OBJECT`, findings: [], abstain_reason: '' };
    }
    const clean = { ...item };
    for (const k of requiredFields) {
      if (Array.isArray(clean[k]) && clean[k].length > 0 && clean[k].every((x) => typeof x === 'string' && x.trim())) {
        clean[k] = clean[k].map((x) => x.trim()).join(' ');
      }
      if (typeof clean[k] !== 'string' || !clean[k].trim()) {
        return { format_valid: false, error: `FINDING_${i}_MISSING_${k}`, findings: [], abstain_reason: '' };
      }
    }
    normalizedFindings.push(clean);
  }
  return {
    format_valid: true,
    error: null,
    findings: normalizedFindings,
    abstain_reason: String(parsed.abstain_reason || ''),
  };
}

export function stripRuleAndArmMarkers(text) {
  return String(text || '')
    .replace(/\[?(?:AC|GC)-\d{2}\]?/gi, '[RULE-REDACTED]')
    .replace(/\b(?:Arm\s+[AGRO]|Oracle(?:-Rule)?|Generic Control|Agent Contract Rules)\b/gi, '[REDACTED]')
    .trim();
}

export function sanitizeV3FindingForBlind(finding) {
  const base = sanitizeFindingForBlind({
    file: finding.file,
    function: finding.function,
    severity: finding.severity,
    root_cause: finding.root_cause,
    trigger_condition: finding.failure_sequence,
    impact: finding.evidence,
    fix_direction: finding.minimal_regression_test,
  });

  return {
    file: base.file,
    function: base.function,
    severity: base.severity,
    evidence: stripRuleAndArmMarkers(base.impact),
    root_cause: stripRuleAndArmMarkers(base.root_cause),
    failure_sequence: stripRuleAndArmMarkers(base.trigger_condition),
    minimal_regression_test: stripRuleAndArmMarkers(base.fix_direction),
  };
}

export function buildPhase1Tasks({
  manifestById,
  goldById,
  rulesRMarkdown,
  rulesGMarkdown,
  arms = PHASE1_ARMS,
  seed = 42,
}) {
  const tasks = [];
  for (const spec of PHASE1_DIAGNOSTIC_CASES) {
    const manifestEntry = manifestById.get(spec.id);
    const goldEntry = goldById.get(spec.id);
    if (!manifestEntry || !goldEntry) {
      throw new Error(`Missing manifest or gold entry for ${spec.id}`);
    }
    for (const contextMode of spec.contexts) {
      // Construct userPrompt ONCE per (case, contextMode) so all 4 arms get byte-identical code input!
      const loaded = loadBeforeCodeForContext(manifestEntry, contextMode, spec.extra1HopSlices);
      const userPrompt = buildV3UserPrompt(loaded.codeFiles);

      for (const arm of arms) {
        const systemPrompt = buildV3ArmSystemPrompt({
          arm,
          rulesRMarkdown,
          rulesGMarkdown,
          oracleRuleId: arm === 'O' ? spec.oracleRuleId : null,
        });
        assertNoMetadataLeakage({ systemPrompt, userPrompt, manifestEntry, goldEntry });
        tasks.push({
          key: `${spec.id}::${contextMode}::${arm}`,
          case_id: spec.id,
          stratum: spec.stratum,
          playbook_coverage: spec.playbookCoverage,
          context_mode: contextMode,
          arm,
          oracle_rule_id: spec.oracleRuleId,
          repo: `${manifestEntry.repo}#${manifestEntry.pr_number}`,
          file: manifestEntry.files[0].path,
          total_lines: loaded.totalLines,
          shown_lines: loaded.shownLines,
          slices: loaded.slices,
          systemPrompt,
          userPrompt,
        });
      }
    }
  }
  return seededShuffle(tasks, seed);
}

export function exportPhase1BlindPack(runDir, { goldById, seed = 109 } = {}) {
  const resultsPath = path.join(runDir, 'results.jsonl');
  const records = readJsonl(resultsPath);
  const shuffled = seededShuffle(records, seed);
  const items = [];
  const mapping = {};

  shuffled.forEach((rec, idx) => {
    const blindId = `P1-BLIND-${String(idx + 1).padStart(3, '0')}`;
    const gold = goldById.get(rec.case_id);
    mapping[blindId] = {
      key: rec.key,
      case_id: rec.case_id,
      stratum: rec.stratum,
      playbook_coverage: rec.playbook_coverage,
      context_mode: rec.context_mode,
      arm: rec.arm,
      oracle_rule_id: rec.oracle_rule_id,
      cost_usd: rec.cost_usd,
      latency_ms: rec.latency_ms,
      usage: rec.usage,
      format_valid: rec.format_valid,
      error: rec.error,
    };

    const sanitizedFindings = (rec.findings || []).map((f, fIdx) => {
      const loc = matchLocation(f, gold);
      return {
        finding_index: fIdx,
        exact_location_match: loc.exactLocationMatch,
        file_match: loc.fileMatch,
        function_match: loc.functionMatch,
        sanitized: sanitizeV3FindingForBlind(f),
      };
    });

    items.push({
      blind_id: blindId,
      case_id: rec.case_id,
      repo: rec.repo,
      format_valid: rec.format_valid,
      finding_count: sanitizedFindings.length,
      abstain_reason: stripRuleAndArmMarkers(rec.abstain_reason || ''),
      gold: {
        file: gold.file,
        function: gold.function,
        root_cause: gold.root_cause,
        accept_criteria: gold.accept_criteria,
        reject_criteria: gold.reject_criteria,
        fix_mechanism: gold.fix_mechanism,
      },
      findings: sanitizedFindings,
    });
  });

  writeJson(path.join(runDir, 'blind_pack.json'), {
    generatedAt: new Date().toISOString(),
    totalItems: items.length,
    items,
  });
  writeJson(path.join(runDir, 'blind_key.sealed.json'), {
    generatedAt: new Date().toISOString(),
    mapping,
  });
  return { totalItems: items.length };
}

async function runTruncationSmokeCheck({ isLive, model, stageCapUsd, globalCapUsd, concurrency, manifestById, goldById, rulesRMarkdown, rulesGMarkdown }) {
  const tasks = [];
  for (const target of TRUNCATION_SMOKE_CASES) {
    const spec = PHASE1_DIAGNOSTIC_CASES.find((c) => c.id === target.id);
    const manifestEntry = manifestById.get(spec.id);
    const goldEntry = goldById.get(spec.id);
    const loaded = loadBeforeCodeForContext(manifestEntry, target.contextMode, spec.extra1HopSlices);
    const userPrompt = buildV3UserPrompt(loaded.codeFiles);
    for (const arm of PHASE2_ARMS) {
      const systemPrompt = buildV3ArmSystemPrompt({ arm, rulesRMarkdown, rulesGMarkdown });
      assertNoMetadataLeakage({ systemPrompt, userPrompt, manifestEntry, goldEntry });
      tasks.push({
        key: `${spec.id}::${target.contextMode}::${arm}`,
        case_id: spec.id,
        context_mode: target.contextMode,
        arm,
        shown_lines: loaded.shownLines,
        systemPrompt,
        userPrompt,
      });
    }
  }

  console.log(`\n=== Phase 1 Truncation-Prevention Smoke Check (${isLive ? 'LIVE' : 'DRY-RUN'}) ===`);
  console.log(`- Cases: 3 worst previously-truncated snapshots (holdout-20, main-19, holdout-16 augmented_1hop) x A/G/R = ${tasks.length} calls`);
  console.log(`- Output limit: max_tokens=${MAX_V3_OUTPUT_TOKENS} | Cap: $${stageCapUsd.toFixed(2)} (remaining Phase 1 reserve)`);

  if (!isLive) {
    console.log('[DRY-RUN OK] Pass --smoke-truncation --live to execute.');
    return;
  }

  const guard = new SqliteBudgetGuard(V3_BUDGET_DB_PATH);
  const budgetScope = 'review_v3:phase1:truncation_smoke_v1';
  const globalBudgetScope = 'review_v3:global';
  const records = [];
  try {
    await runWithConcurrency(tasks, concurrency, async (task) => {
      const res = await callClaude({
        systemPrompt: task.systemPrompt,
        userPrompt: task.userPrompt,
        model,
        maxTokens: MAX_V3_OUTPUT_TOKENS,
        temperature: 0,
        taskLabel: `v3smoke:${task.key}`,
        budgetGuard: guard,
        budgetScope,
        budgetLimitUsd: stageCapUsd,
        globalBudgetScope,
        globalBudgetLimitUsd: globalCapUsd,
      });
      const validated = validateV3ReviewResponse(res.text, res.stopReason);
      const rec = {
        key: task.key,
        case_id: task.case_id,
        context_mode: task.context_mode,
        arm: task.arm,
        shown_lines: task.shown_lines,
        stop_reason: res.stopReason,
        format_valid: validated.format_valid,
        error: validated.error,
        finding_count: validated.findings.length,
        output_tokens: res.usage?.output_tokens || 0,
        input_tokens: res.usage?.input_tokens || 0,
        cache_write_tokens: res.usage?.cache_creation_input_tokens || 0,
        cache_read_tokens: res.usage?.cache_read_input_tokens || 0,
        cost_usd: res.costUsd,
        latency_ms: res.latencyMs,
      };
      records.push(rec);
      console.log(
        `  [${records.length}/${tasks.length}] ${task.key} -> ${validated.format_valid ? `OK(${validated.findings.length})` : `ERR(${validated.error})`} | out=${rec.output_tokens} tok | $${res.costUsd.toFixed(4)} | ${(res.latencyMs / 1000).toFixed(1)}s`
      );
    });

    const outTokens = records.map((r) => r.output_tokens).sort((a, b) => a - b);
    const summary = {
      generatedAt: new Date().toISOString(),
      purpose: 'Isolated truncation-prevention verification ONLY (never merged into phase1_v1 quality comparisons).',
      model,
      maxTokens: MAX_V3_OUTPUT_TOKENS,
      totalCalls: records.length,
      formatValidCount: records.filter((r) => r.format_valid).length,
      truncatedCount: records.filter((r) => r.error === 'TRUNCATED_MAX_TOKENS').length,
      maxOutputTokens: outTokens[outTokens.length - 1] || 0,
      p95OutputTokens: outTokens[Math.floor((outTokens.length - 1) * 0.95)] || 0,
      totalCostUsd: Number(records.reduce((s, r) => s + r.cost_usd, 0).toFixed(4)),
      budgetSummary: guard.getSummary(budgetScope),
      records,
    };
    writeJson(path.join(V3_DIR, 'phase1_truncation_smoke.json'), summary);
    console.log('\n=== Truncation Smoke Summary ===');
    console.log(JSON.stringify({
      formatValid: `${summary.formatValidCount}/${summary.totalCalls}`,
      truncated: summary.truncatedCount,
      maxOutputTokens: summary.maxOutputTokens,
      totalCostUsd: summary.totalCostUsd,
    }));
  } finally {
    guard.close();
  }
}

async function main() {
  const args = parseArgs();
  const isLive = Boolean(args.live);
  const isSmoke = Boolean(args['smoke-truncation']);
  const runId = String(args['run-id'] || 'phase1_v1');
  const model = String(args.model || 'claude-sonnet-4-6');
  const stageCapUsd = validateBudgetLimit(
    args['stage-cap'] ?? (isSmoke ? PHASE1_SMOKE_CAP_USD : PHASE1_DEFAULT_CAP_USD),
    'stageCapUsd'
  );
  const globalCapUsd = validateBudgetLimit(args['global-cap'] ?? V3_GLOBAL_CAP_USD, 'globalCapUsd');
  const concurrency = Math.max(1, Math.min(4, Number(args.concurrency || 3)));
  const seed = Number(args.seed || 42);

  const manifest = readJsonl(DEFAULT_MANIFEST_PATH);
  const gold = readJsonl(DEFAULT_GOLD_PATH);
  const manifestById = new Map(manifest.map((m) => [m.id, m]));
  const goldById = new Map(gold.map((g) => [g.id, g]));
  const rulesRMarkdown = fs.readFileSync(RULES_R_PATH, 'utf8');
  const rulesGMarkdown = fs.readFileSync(RULES_G_PATH, 'utf8');

  if (isSmoke) {
    await runTruncationSmokeCheck({
      isLive,
      model,
      stageCapUsd,
      globalCapUsd,
      concurrency,
      manifestById,
      goldById,
      rulesRMarkdown,
      rulesGMarkdown,
    });
    return;
  }

  const tasks = buildPhase1Tasks({
    manifestById,
    goldById,
    rulesRMarkdown,
    rulesGMarkdown,
    seed,
  });

  let totalWorstCaseUsd = 0;
  let totalEstNormalUsd = 0;
  for (const t of tasks) {
    totalWorstCaseUsd += estimateWorstCaseCostUsd({
      model,
      systemPrompt: t.systemPrompt,
      userPrompt: t.userPrompt,
      maxTokens: MAX_V3_OUTPUT_TOKENS,
      cacheWrite: true,
    });
    // Realistic expected cost estimate (~0.27 tok/byte input, ~500 output tokens)
    const inTok = Math.ceil((Buffer.byteLength(t.systemPrompt, 'utf8') + Buffer.byteLength(t.userPrompt, 'utf8')) * 0.27);
    totalEstNormalUsd += (inTok * 3.0 + 500 * 15.0) / 1_000_000;
  }

  console.log(`\n=== Experiment 3 Phase 1 Track A Diagnostic (${isLive ? 'LIVE' : 'DRY-RUN'}) ===`);
  console.log(`- Run ID: ${runId} | Model: ${model} | Seed: ${seed} | Concurrency: ${concurrency}`);
  console.log(`- Cases: ${PHASE1_DIAGNOSTIC_CASES.length} (2 exact_local + 3 partial_local + 4 cross_slice_1hop paired)`);
  console.log(`- Total review calls: ${tasks.length} (zero leakage verified on all ${tasks.length} prompts)`);
  console.log(`- Realistic est. cost (no-cache upper): $${totalEstNormalUsd.toFixed(4)} | Worst-case sum: $${totalWorstCaseUsd.toFixed(4)}`);
  console.log(`- SQLite budget guard: stageCap=$${stageCapUsd.toFixed(2)}, globalCap=$${globalCapUsd.toFixed(2)}`);

  if (!isLive) {
    console.log('\n[DRY-RUN OK] Pass --live to execute API calls under the SQLite budget guard.');
    return;
  }

  const runDir = path.join(V3_RUNS_DIR, runId);
  ensureDir(runDir);
  const resultsPath = path.join(runDir, 'results.jsonl');
  const existing = readJsonl(resultsPath);
  const doneKeys = new Set(existing.map((r) => r.key));
  const pending = tasks.filter((t) => !doneKeys.has(t.key));
  console.log(`- Already completed: ${doneKeys.size} | Pending: ${pending.length}`);

  const guard = new SqliteBudgetGuard(V3_BUDGET_DB_PATH);
  const budgetScope = `review_v3:phase1:${runId}`;
  const globalBudgetScope = 'review_v3:global';

  try {
    let completedNow = 0;
    await runWithConcurrency(pending, concurrency, async (task) => {
      const startedAt = new Date().toISOString();
      const res = await callClaude({
        systemPrompt: task.systemPrompt,
        userPrompt: task.userPrompt,
        model,
        maxTokens: MAX_V3_OUTPUT_TOKENS,
        temperature: 0,
        taskLabel: `v3p1:${task.key}`,
        budgetGuard: guard,
        budgetScope,
        budgetLimitUsd: stageCapUsd,
        globalBudgetScope,
        globalBudgetLimitUsd: globalCapUsd,
      });

      const validated = validateV3ReviewResponse(res.text, res.stopReason);
      const record = {
        key: task.key,
        case_id: task.case_id,
        stratum: task.stratum,
        playbook_coverage: task.playbook_coverage,
        context_mode: task.context_mode,
        arm: task.arm,
        oracle_rule_id: task.oracle_rule_id,
        repo: task.repo,
        file: task.file,
        total_lines: task.total_lines,
        shown_lines: task.shown_lines,
        slices: task.slices,
        model: res.actualModel || model,
        stop_reason: res.stopReason,
        format_valid: validated.format_valid,
        error: validated.error,
        findings: validated.findings,
        abstain_reason: validated.abstain_reason,
        usage: res.usage,
        cost_usd: res.costUsd,
        latency_ms: res.latencyMs,
        started_at: startedAt,
        completed_at: new Date().toISOString(),
      };

      fs.appendFileSync(resultsPath, JSON.stringify(record) + '\n', 'utf8');
      completedNow++;
      const tag = validated.format_valid ? `ok(${validated.findings.length})` : `ERR(${validated.error})`;
      console.log(
        `  [${doneKeys.size + completedNow}/${tasks.length}] ${task.key} -> ${tag} | $${res.costUsd.toFixed(4)} | ${(res.latencyMs / 1000).toFixed(1)}s`
      );
    });

    const budgetSummary = guard.getSummary(budgetScope);
    const blindInfo = exportPhase1BlindPack(runDir, { goldById });
    console.log('\n=== Phase 1 Live Run Complete ===');
    console.log(`- Budget ledger (${budgetScope}):`, JSON.stringify(budgetSummary));
    console.log(`- Blind pack exported: ${blindInfo.totalItems} items -> ${path.join(runDir, 'blind_pack.json')}`);
  } catch (err) {
    if (err instanceof BudgetError) {
      console.error(`\n[BUDGET STOP] ${err.message}`);
    }
    throw err;
  } finally {
    guard.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
