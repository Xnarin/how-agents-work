import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, writeJson } from './lib/env.mjs';
import {
  MAX_V3_OUTPUT_TOKENS,
  PHASE2_ARMS,
  RULES_G_PATH,
  RULES_R_PATH,
  V3_BASE_REVIEW_SYSTEM,
  V3_DIR,
} from './14_phase1_diagnostic.mjs';

export const PHASE2_LOCK_PATH = path.join(V3_DIR, 'phase2_lock.json');

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || '').replace(/\r\n/g, '\n'), 'utf8').digest('hex');
}

export function sha256File(filePath) {
  return sha256Text(fs.readFileSync(filePath, 'utf8'));
}

export function computeLivePhase2Hashes() {
  return {
    'evals/review_v3/rules_agent_contracts.md': sha256File(RULES_R_PATH),
    'evals/review_v3/rules_generic_control.md': sha256File(RULES_G_PATH),
    'evals/review_v3/rules_provenance.json': sha256File(path.join(V3_DIR, 'rules_provenance.json')),
    'evals/review_v3/protocol.md': sha256File(path.join(V3_DIR, 'protocol.md')),
    V3_BASE_REVIEW_SYSTEM: sha256Text(V3_BASE_REVIEW_SYSTEM),
  };
}

export function generatePhase2Lock() {
  const smokePath = path.join(V3_DIR, 'phase1_truncation_smoke.json');
  const smoke = fs.existsSync(smokePath) ? JSON.parse(fs.readFileSync(smokePath, 'utf8')) : null;

  const lock = {
    schemaVersion: 1,
    lockedAt: new Date().toISOString(),
    lockedBeforeTrackBCuration: true,
    hashes: computeLivePhase2Hashes(),
    modelConfiguration: {
      model: 'claude-sonnet-4-6',
      temperature: 0,
      maxTokens: MAX_V3_OUTPUT_TOKENS,
      arms: [...PHASE2_ARMS],
      seed: 42,
      stageCapUsd: 7.0,
      globalCapUsd: 15.0,
      promptCaching: 'ephemeral_system_prefix',
    },
    truncationSmokeVerification: smoke
      ? {
          totalCalls: smoke.totalCalls,
          truncatedCount: smoke.truncatedCount,
          maxOutputTokens: smoke.maxOutputTokens,
          totalCostUsd: smoke.totalCostUsd,
        }
      : null,
    selectionCriteria: {
      defectPRsTarget: 20,
      normalPRsTarget: 15,
      maxDefectsPerRepo: 3,
      domainRule: 'Select strictly by Domain = agent_contract (streaming, tool-calling, retries/idempotency, cancellation/concurrency, context compaction, checkpoints/replay, permissions/guardrails, multi-agent handoff, loop/budget control). NEVER filter candidates by whether our 16 rules can detect them; bugs absent from our 16 rules MUST be included.',
      nonOverlapRule: 'Zero PR overlap with Experiment 2 (45 selected + 80 rejected PRs in evals/review/manifest.jsonl) and zero defect overlap with existing 34-repo KB (skills/, docs/, data/pass1/).',
      requiredEvidence: 'Merged fix PR with clear root cause, regression test, permissive SPDX license, and verifiable code difference.',
      normalPRRule: 'Ordinary merged non-fix feature/refactor/chore PRs from the same agent repositories with no known target contract defect (treated as natural sample without known target defect, NOT asserted 100% bug-free).',
      allCandidatesLogged: true,
    },
    contextBuilderPolicy: {
      primaryTaskType: 'PR_REVIEW_INTRODUCING_DIFF',
      introducingDiffRule: 'Prefer real bug-introducing commit/PR diff (T0 -> T1) plus T1-accessible 1-hop context where verifiable (record introducing_commit_confidence: high | medium | low).',
      fallbackTaskType: 'SNAPSHOT_AUDIT',
      fallbackRule: 'If the introducing commit cannot be reliably isolated (e.g., missing check added later or multi-commit refactor), explicitly label task_type = SNAPSHOT_AUDIT using fix-independent file/module context — never mislabel as PR Review.',
      armInputIdentity: 'All 3 arms (A, G, R) receive byte-identical userPrompt for every PR.',
      maxInputCharsPerPR: 24000,
    },
    scoringRubric: {
      blindSanitization: 'Strip arm labels, rule IDs ([AC-xx]/[GC-xx]), URLs, PR numbers, and commit SHAs from both findings and abstain_reason before grading.',
      labels: ['gold_match', 'unrelated_plausible', 'ungrounded_fp', 'abstain'],
      humanAuditRequirement: '100% blind review of all gold_match items, all cross-arm disagreement cases, and a random audit sample of gold_miss items + Normal-PR warnings.',
    },
    analysisPlan: {
      primaryComparison: 'R vs G (paired exact two-sided McNemar test on 20 defect PRs)',
      secondaryComparison: 'R vs A and G vs A (paired exact two-sided McNemar test)',
      noiseMetrics: 'Ungrounded/spurious warnings per PR and total warnings per PR on 15 Normal PRs, plus USD per valid detection.',
      costReporting: 'Report Cold (1st cache-write call), Pure Warm Non-Truncated (matched pairs with cache_read > 0), All-Calls Avg, and Native Skill caveats separately.',
      repoSensitivity: 'Report per-repo breakdown and leave-one-repo-out sensitivity.',
      productGoGate: 'R beats G by net >= +3 detections on 20 Track B defect PRs without warning-fatigue spike on 15 Normal PRs.',
    },
  };

  writeJson(PHASE2_LOCK_PATH, lock);
  return lock;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const lock = generatePhase2Lock();
  console.log('Generated Phase 2 Lock:', PHASE2_LOCK_PATH);
  console.log(JSON.stringify(lock.hashes, null, 2));
}
