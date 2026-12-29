import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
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
  validateBudgetLimit,
} from './lib/llm.mjs';
import { estimateWorstCaseCostUsd } from './lib/budget.mjs';
import { LeakageError, formatCodeSnapshot, readJsonl, seededShuffle } from './11_review_eval.mjs';
import { matchLocation } from './12_score_review.mjs';
import {
  MAX_V3_OUTPUT_TOKENS,
  PHASE2_ARMS,
  RULES_G_PATH,
  RULES_R_PATH,
  V3_BUDGET_DB_PATH,
  V3_GLOBAL_CAP_USD,
  V3_RUNS_DIR,
  buildV3ArmSystemPrompt,
  mergeSlices,
  sanitizeV3FindingForBlind,
  stripRuleAndArmMarkers,
  validateV3ReviewResponse,
} from './14_phase1_diagnostic.mjs';
import { PHASE2_LOCK_PATH, computeLivePhase2Hashes } from './15a_lock_phase2.mjs';
import { TRACK_B_CACHE_DIR, TRACK_B_GOLD_PATH, TRACK_B_MANIFEST_PATH } from './15b_build_track_b.mjs';

loadDotEnv();

export const PHASE2_DEFAULT_CAP_USD = 7.0;
export const MAX_TRACK_B_PROMPT_CHARS = 24_000;
export const MAX_TRACK_B_PATCH_CHARS = 14_000;

export function assertPhase2LockValid() {
  if (!fs.existsSync(PHASE2_LOCK_PATH)) {
    throw new Error(`Phase 2 lock file missing: ${PHASE2_LOCK_PATH}`);
  }
  const lock = JSON.parse(fs.readFileSync(PHASE2_LOCK_PATH, 'utf8'));
  const live = computeLivePhase2Hashes();
  for (const [k, expected] of Object.entries(lock.hashes || {})) {
    if (live[k] !== expected) {
      throw new Error(`Phase 2 lock drift detected on ${k}: expected ${expected}, got ${live[k]}`);
    }
  }
  return lock;
}

export function loadTrackBInput(manifestEntry) {
  const f = manifestEntry.files[0];
  const safeFile = f.path.replace(/[\\/]/g, '__');
  const caseDir = path.join(TRACK_B_CACHE_DIR, manifestEntry.id);
  const patchPath = path.join(caseDir, `${safeFile}.patch`);
  const codePath = path.join(caseDir, `${safeFile}.code`);

  if (!fs.existsSync(patchPath) || !fs.existsSync(codePath)) {
    throw new Error(`Cached Track B input missing for ${manifestEntry.id}: ${caseDir}`);
  }

  let patch = fs.readFileSync(patchPath, 'utf8');
  let patchTruncated = false;
  if (patch.length > MAX_TRACK_B_PATCH_CHARS) {
    patch = `${patch.slice(0, MAX_TRACK_B_PATCH_CHARS)}\n... [remaining diff lines clipped to input budget]`;
    patchTruncated = true;
  }

  const fullCode = fs.readFileSync(codePath, 'utf8');
  const totalLines = fullCode.split(/\r?\n/).length;
  const mergedRanges = mergeSlices(f.context_ranges || [[1, Math.min(totalLines, 160)]]);

  // Build surrounding context, progressively tightening if needed to stay <= MAX_TRACK_B_PROMPT_CHARS
  let contextBlock = formatCodeSnapshot([
    {
      path: f.path,
      language: f.language || '',
      content: fullCode,
      slices: mergedRanges,
    },
  ]);

  const remainingBudget = Math.max(2500, MAX_TRACK_B_PROMPT_CHARS - patch.length - 450);
  if (contextBlock.length > remainingBudget) {
    contextBlock = `${contextBlock.slice(0, remainingBudget)}\n... [remaining surrounding lines clipped to input budget]\n\`\`\``;
  }

  const userPrompt = [
    'Review the following pull request diff and its surrounding post-diff file context for concrete runtime, reliability, state, concurrency, streaming, lifecycle, security, or contract defects.',
    'Cite exact lines/symbols from the diff or context below. If no concrete defect is provable from the shown code, return `"findings": []`.',
    '',
    `### Pull Request Diff: ${f.path}`,
    '```diff',
    patch,
    '```',
    '',
    '### Post-Diff Surrounding Context',
    contextBlock,
  ].join('\n');

  return {
    userPrompt,
    patchChars: patch.length,
    totalPromptChars: userPrompt.length,
    patchTruncated,
    totalLines,
  };
}

export function assertTrackBNoLeakage({ systemPrompt, userPrompt, manifestEntry, goldEntry = null }) {
  const combined = `${systemPrompt || ''}\n${userPrompt || ''}`;
  const lower = combined.toLowerCase();
  const forbidden = [];

  if (manifestEntry?.pr_url) forbidden.push({ label: 'pr_url', token: manifestEntry.pr_url });
  if (manifestEntry?.pr_number) {
    forbidden.push({ label: 'pull_url_part', token: `/pull/${manifestEntry.pr_number}` });
    forbidden.push({ label: 'pr_number_hash', token: `#${manifestEntry.pr_number}` });
  }
  if (manifestEntry?.pr_title && manifestEntry.pr_title.length >= 14) {
    forbidden.push({ label: 'pr_title', token: manifestEntry.pr_title });
  }
  for (const shaKey of ['fix_base_sha', 'fix_merge_sha', 'intro_sha', 'intro_parent_sha', 'base_sha', 'head_sha']) {
    const sha = manifestEntry?.[shaKey];
    if (sha && sha.length >= 10) {
      forbidden.push({ label: shaKey, token: sha });
      forbidden.push({ label: `${shaKey}_short`, token: sha.slice(0, 10) });
    }
  }
  if (goldEntry?.regression_test_ref) {
    forbidden.push({ label: 'regression_test_ref', token: goldEntry.regression_test_ref });
  }
  forbidden.push({ label: 'internal_id', token: manifestEntry.id });
  forbidden.push({ label: 'task_type_defect', token: 'PR_REVIEW_INTRODUCING_DIFF' });
  forbidden.push({ label: 'task_type_normal', token: 'PR_REVIEW_NORMAL' });

  for (const item of forbidden) {
    if (item.token && lower.includes(String(item.token).toLowerCase())) {
      throw new LeakageError(
        `Track B leakage detected (${item.label}): forbidden token "${item.token}" found in prompt for ${manifestEntry.id}`,
        { caseId: manifestEntry.id, label: item.label, token: item.token }
      );
    }
  }
}

export function buildPhase2Tasks({
  manifestRows,
  goldById,
  rulesRMarkdown,
  rulesGMarkdown,
  arms = PHASE2_ARMS,
  seed = 42,
}) {
  const selected = manifestRows.filter((r) => r.status === 'selected');
  const tasks = [];
  for (const entry of selected) {
    const goldEntry = entry.kind === 'defect' ? goldById.get(entry.id) : null;
    if (entry.kind === 'defect' && !goldEntry) {
      throw new Error(`Missing Track B gold entry for ${entry.id}`);
    }
    const loaded = loadTrackBInput(entry);
    for (const arm of arms) {
      const systemPrompt = buildV3ArmSystemPrompt({ arm, rulesRMarkdown, rulesGMarkdown });
      assertTrackBNoLeakage({ systemPrompt, userPrompt: loaded.userPrompt, manifestEntry: entry, goldEntry });
      tasks.push({
        key: `${entry.id}::${arm}`,
        case_id: entry.id,
        kind: entry.kind,
        task_type: entry.task_type,
        introducing_commit_confidence: entry.introducing_commit_confidence || null,
        expected_rule_coverage: entry.expected_rule_coverage || null,
        arm,
        repo: entry.repo,
        pr_number: entry.pr_number,
        file: entry.files[0].path,
        prompt_chars: loaded.totalPromptChars,
        patch_truncated: loaded.patchTruncated,
        systemPrompt,
        userPrompt: loaded.userPrompt,
      });
    }
  }
  return seededShuffle(tasks, seed);
}

export function exportPhase2BlindPack(runDir, { goldById, seed = 313 } = {}) {
  const records = readJsonl(path.join(runDir, 'results.jsonl'));
  const shuffled = seededShuffle(records, seed);
  const items = [];
  const mapping = {};

  shuffled.forEach((rec, idx) => {
    const blindId = `P2-BLIND-${String(idx + 1).padStart(3, '0')}`;
    const gold = rec.kind === 'defect' ? goldById.get(rec.case_id) : null;

    mapping[blindId] = {
      key: rec.key,
      case_id: rec.case_id,
      kind: rec.kind,
      task_type: rec.task_type,
      introducing_commit_confidence: rec.introducing_commit_confidence,
      expected_rule_coverage: rec.expected_rule_coverage,
      arm: rec.arm,
      repo: rec.repo,
      pr_number: rec.pr_number,
      file: rec.file,
      format_valid: rec.format_valid,
      error: rec.error,
      cost_usd: rec.cost_usd,
      latency_ms: rec.latency_ms,
      usage: rec.usage,
    };

    const sanitizedFindings = (rec.findings || []).map((f, fIdx) => {
      const loc = gold ? matchLocation(f, gold) : { exactLocationMatch: false, fileMatch: false, functionMatch: false };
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
      kind: rec.kind,
      repo: rec.repo,
      file: rec.file,
      format_valid: rec.format_valid,
      error: rec.error || null,
      finding_count: sanitizedFindings.length,
      abstain_reason: stripRuleAndArmMarkers(rec.abstain_reason || ''),
      gold: gold
        ? {
            file: gold.file,
            function: gold.function,
            root_cause: gold.root_cause,
            accept_criteria: gold.accept_criteria,
            reject_criteria: gold.reject_criteria,
            fix_mechanism: gold.fix_mechanism,
          }
        : null,
      findings: sanitizedFindings,
    });
  });

  writeJson(path.join(runDir, 'blind_pack.json'), {
    generatedAt: new Date().toISOString(),
    totalItems: items.length,
    defectItems: items.filter((i) => i.kind === 'defect').length,
    normalItems: items.filter((i) => i.kind === 'normal').length,
    items,
  });
  writeJson(path.join(runDir, 'blind_key.sealed.json'), {
    generatedAt: new Date().toISOString(),
    mapping,
  });
  return { totalItems: items.length };
}

async function main() {
  const args = parseArgs();
  const isLive = Boolean(args.live);
  const runId = String(args['run-id'] || 'track_b_v1');
  const model = String(args.model || 'claude-sonnet-4-6');
  const stageCapUsd = validateBudgetLimit(args['stage-cap'] ?? PHASE2_DEFAULT_CAP_USD, 'stageCapUsd');
  const globalCapUsd = validateBudgetLimit(args['global-cap'] ?? V3_GLOBAL_CAP_USD, 'globalCapUsd');
  const concurrency = Math.max(1, Math.min(4, Number(args.concurrency || 3)));
  const seed = Number(args.seed || 42);

  // Enforce SHA-256 lock BEFORE running anything
  const lock = assertPhase2LockValid();
  const manifestRows = readJsonl(TRACK_B_MANIFEST_PATH);
  const goldRows = readJsonl(TRACK_B_GOLD_PATH);
  const goldById = new Map(goldRows.map((g) => [g.id, g]));
  const rulesRMarkdown = fs.readFileSync(RULES_R_PATH, 'utf8');
  const rulesGMarkdown = fs.readFileSync(RULES_G_PATH, 'utf8');

  const tasks = buildPhase2Tasks({
    manifestRows,
    goldById,
    rulesRMarkdown,
    rulesGMarkdown,
    seed,
  });

  let totalEstNoCacheUsd = 0;
  let totalEstWarmUsd = 0;
  const maxPromptChars = Math.max(...tasks.map((t) => t.prompt_chars));
  const clippedPatches = tasks.filter((t) => t.patch_truncated).length / PHASE2_ARMS.length;

  for (const t of tasks) {
    const sysTok = Math.ceil(Buffer.byteLength(t.systemPrompt, 'utf8') * 0.27);
    const usrTok = Math.ceil(Buffer.byteLength(t.userPrompt, 'utf8') * 0.27);
    const outTok = 850;
    totalEstNoCacheUsd += ((sysTok + usrTok) * 3.0 + outTok * 15.0) / 1_000_000;
    const warmSysRate = t.arm === 'A' ? 3.0 : 0.3;
    totalEstWarmUsd += (sysTok * warmSysRate + usrTok * 3.0 + outTok * 15.0) / 1_000_000;
  }

  console.log(`\n=== Experiment 3 Phase 2 Track B Evaluation (${isLive ? 'LIVE' : 'DRY-RUN'}) ===`);
  console.log(`- Lock verified: ${lock.lockedAt} | max_tokens=${MAX_V3_OUTPUT_TOKENS} | model=${model}`);
  console.log(`- Dataset: 20 Introducing-PR Defects + 15 Normal PRs = 35 PRs x 3 Arms (A/G/R) = ${tasks.length} calls`);
  console.log(`- Zero leakage verified on all ${tasks.length} prompts | max userPrompt=${maxPromptChars} chars | clippedPatches=${clippedPatches}`);
  console.log(`- Realistic est. cost: Warm ~$${totalEstWarmUsd.toFixed(4)} | No-cache upper ~$${totalEstNoCacheUsd.toFixed(4)}`);
  console.log(`- SQLite budget guard: stageCap=$${stageCapUsd.toFixed(2)}, globalCap=$${globalCapUsd.toFixed(2)}`);

  if (!isLive) {
    console.log('\n[DRY-RUN OK] Pass --live to execute Track B evaluation under the SQLite budget guard.');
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
  const budgetScope = `review_v3:phase2:${runId}`;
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
        taskLabel: `v3p2:${task.key}`,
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
        kind: task.kind,
        task_type: task.task_type,
        introducing_commit_confidence: task.introducing_commit_confidence,
        expected_rule_coverage: task.expected_rule_coverage,
        arm: task.arm,
        repo: task.repo,
        pr_number: task.pr_number,
        file: task.file,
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
        `  [${doneKeys.size + completedNow}/${tasks.length}] ${task.key} -> ${tag} | out=${res.usage?.output_tokens || 0} | $${res.costUsd.toFixed(4)} | ${(res.latencyMs / 1000).toFixed(1)}s`
      );
    });

    const budgetSummary = guard.getSummary(budgetScope);
    const globalSummary = guard.getSummary(globalBudgetScope, { byGlobalScope: true });
    const blindInfo = exportPhase2BlindPack(runDir, { goldById });
    console.log('\n=== Phase 2 Track B Live Run Complete ===');
    console.log(`- Stage ledger (${budgetScope}):`, JSON.stringify(budgetSummary));
    console.log(`- Global v3 ledger (${globalBudgetScope}):`, JSON.stringify(globalSummary));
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
