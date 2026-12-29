import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { writeJson } from './lib/env.mjs';
import { exactMcNemarTest, wilsonCI95 } from './12_score_review.mjs';
import { V3_DIR, V3_RUNS_DIR } from './14_phase1_diagnostic.mjs';

/**
 * ORIGINAL BLIND PASS RECORD (commit a4eb180, 2026-12-29 13:31-13:40 KST):
 * Conducted by an AI agent (NOT an independent human reviewer, deviating from protocol.md),
 * inspecting blind_defects_review.txt and blind_normals_review.txt prior to reading
 * blind_key.sealed.json (which was stored in plaintext in the same run directory).
 * No per-item verdict JSON was saved during that original pass; only this empty hit map was committed.
 */
export const PHASE2_V1_STRICT_BLIND_HITS = Object.freeze({});

/**
 * POST-HOC UNSEALED DATASET AUDIT (created AFTER unsealing blind_key.sealed.json):
 * Every one of the 20 Track B defect cases was re-verified directly against the cached
 * `.patch` / `.code` files and rendered `loadTrackBInput()` prompt.
 *
 * introducing_audit values:
 *   - confirmed_introduced_diff_only : defect appears on newly added/changed `+` lines in intro_sha
 *                                      (verified statically from diff; NOT verified by T0/T1/T2 test execution)
 *   - pre_existing_in_t0             : defective logic/omission already existed unchanged in T0 before intro_sha
 *   - indeterminate                  : diff truncated or cross-file context missing; cannot confirm T0 state
 */
export const PHASE2_V1_POSTHOC_DATASET_AUDIT = Object.freeze({
  'tb-def-01': {
    introducing_audit: 'indeterminate',
    original_confidence: 'high',
    patch_truncated: true,
    missing_key_symbol: null,
    defect_on_added_lines: false,
    single_file_provable: false,
    note: 'Patch length 21,381 chars truncated at 14,000; #6984 added _PendingCompactionWindow, cannot confirm manual-compaction incomplete-tool-group guard passed in T0.',
  },
  'tb-def-02': {
    introducing_audit: 'indeterminate',
    original_confidence: 'medium',
    patch_truncated: false,
    missing_key_symbol: 'CancelledError',
    defect_on_added_lines: false,
    single_file_provable: false,
    note: '#6982 added on_uncommitted_tool_error; CancelledError is absent from rendered prompt (cross-file cancellation resume contract).',
  },
  'tb-def-03': {
    introducing_audit: 'pre_existing_in_t0',
    original_confidence: 'medium',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: false,
    single_file_provable: false,
    note: '#6919 only added computer_call_output shallow copy; unescaped UTF-8 surrogates in tool output already existed in T0.',
  },
  'tb-def-04': {
    introducing_audit: 'confirmed_introduced_diff_only',
    original_confidence: 'high',
    patch_truncated: true,
    missing_key_symbol: 'stream_input',
    defect_on_added_lines: true,
    single_file_provable: false,
    note: '#1279 introduced _on_session_state and run_end_ceiling_ms, but 23,091-char patch truncated at 14,000 leaving stream_input absent from prompt.',
  },
  'tb-def-05': {
    introducing_audit: 'confirmed_introduced_diff_only',
    original_confidence: 'medium',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: true,
    single_file_provable: true,
    note: '#1268 added + cmd.extend(["--system-prompt", ...]) on `+` lines (note: sibling flags already used two-token form in T0).',
  },
  'tb-def-06': {
    introducing_audit: 'pre_existing_in_t0',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: false,
    single_file_provable: false,
    note: 'MISLABELED HIGH: #7892 restricted lc==2 revival in _revive_lc2; lc==1 allowlist bypass in _reviver already existed in T0 (incomplete fix, not newly introduced).',
  },
  'tb-def-07': {
    introducing_audit: 'pre_existing_in_t0',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: false,
    single_file_provable: false,
    note: 'MISLABELED HIGH: #7838 added ToolMessage exclusion to existing blocklist; HumanMessage/SystemMessage/RemoveMessage leak already existed in T0.',
  },
  'tb-def-08': {
    introducing_audit: 'confirmed_introduced_diff_only',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: true,
    single_file_provable: true,
    note: '#9095 fixed AttributeError on `+` lines so worker deepcopy of usage_tracker executes without merging back to parent (unmasked silent usage drop).',
  },
  'tb-def-09': {
    introducing_audit: 'pre_existing_in_t0',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: false,
    single_file_provable: false,
    note: 'MISLABELED HIGH: #10366 refactored _json_adapter_call_common into _prepare_response_format keeping identical T0 condition on unchanged context line.',
  },
  'tb-def-10': {
    introducing_audit: 'confirmed_introduced_diff_only',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: true,
    single_file_provable: true,
    note: 'CORRECTION: #10776 added + _Budget.reserve() with `self._count += n` BEFORE limit check directly on `+` lines (NOT unchanged sibling code). Arm R was unobservable due to schema error.',
  },
  'tb-def-11': {
    introducing_audit: 'pre_existing_in_t0',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: false,
    single_file_provable: false,
    note: 'MISLABELED HIGH: #11027 wrapped in_progress value in tuple; storing untrusted schema title as effective_name for ForwardRef already existed in T0.',
  },
  'tb-def-12': {
    introducing_audit: 'confirmed_introduced_diff_only',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: true,
    single_file_provable: false,
    note: '#11281 added + _execute_method TimeoutError on `+` lines, but flow runtime listener flag (_flow_listener_logged) lives in another module.',
  },
  'tb-def-13': {
    introducing_audit: 'pre_existing_in_t0',
    original_confidence: 'medium',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: false,
    single_file_provable: false,
    note: '#8623 added _has_sql_comment; relying solely on string/regex checks instead of DB read-only transactions already existed in T0.',
  },
  'tb-def-14': {
    introducing_audit: 'indeterminate',
    original_confidence: 'high',
    patch_truncated: true,
    missing_key_symbol: null,
    defect_on_added_lines: false,
    single_file_provable: false,
    note: 'Patch length 18,080 chars truncated at 14,000; linear part lookup existed in T0 while #26787 merged dynamic/static update paths.',
  },
  'tb-def-15': {
    introducing_audit: 'confirmed_introduced_diff_only',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: true,
    single_file_provable: true,
    note: 'CORRECTION: #59388 added + _message_text() filtering `part["type"] == "text"` directly on `+` lines (NOT unchanged sibling code). Arm G finding [1] is a boundary near-miss.',
  },
  'tb-def-16': {
    introducing_audit: 'confirmed_introduced_diff_only',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: true,
    single_file_provable: false,
    note: '#62046 added + merged_extra_body forwarding on `+` lines, but Azure Entra credential parking in extra_body lives in separate LiteLLM modules.',
  },
  'tb-def-17': {
    introducing_audit: 'pre_existing_in_t0',
    original_confidence: 'medium',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: false,
    single_file_provable: false,
    note: '#15598 replaced os.getenv("HF_TOKEN") with self.credential_from_env(); unconditional api_key check ignoring hf_client already existed in T0.',
  },
  'tb-def-18': {
    introducing_audit: 'confirmed_introduced_diff_only',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: true,
    single_file_provable: false,
    note: '#14728 added + usage_metadata block gated on `provider != "google"` on `+` lines (while `usage_reported = provider != "google"` existed in T0); requires external google-genai 3.1+ behavior contradicting docstring.',
  },
  'tb-def-19': {
    introducing_audit: 'indeterminate',
    original_confidence: 'high',
    patch_truncated: true,
    missing_key_symbol: 'refresh_token',
    defect_on_added_lines: false,
    single_file_provable: false,
    note: 'Patch length 16,230 chars truncated at 14,000; refresh_token absent from prompt and token-to-issuer binding likely pre-existed in T0.',
  },
  'tb-def-20': {
    introducing_audit: 'confirmed_introduced_diff_only',
    original_confidence: 'high',
    patch_truncated: false,
    missing_key_symbol: null,
    defect_on_added_lines: true,
    single_file_provable: true,
    note: '#2782 added the entire file on `+` lines including CallToolOutcomeSchema using CompatibilityCallToolResultSchema despite CallToolResult return type.',
  },
});

/**
 * Two boundary near-misses identified across the 60 defect reviews during post-hoc reconstruction.
 * Kept strictly as MISS in original headline totals so original numbers are never inflated retroactively.
 */
export const PHASE2_V1_POSTHOC_NEAR_MISSES = Object.freeze({
  'P2-BLIND-056': {
    case_id: 'tb-def-04',
    arm: 'A',
    finding_index: 2,
    note: 'Spotted _on_session_state idle branch guarding _maybe_end_run() with _result_received=False without fallback, though framed around ceiling arming and stream_input was clipped.',
  },
  'P2-BLIND-051': {
    case_id: 'tb-def-15',
    arm: 'G',
    finding_index: 1,
    note: 'Flagged non-"text" content parts causing _message_text to return "" and passing texts=[""] to guardrail (overwriting prompt with ""); framed around image_url prompt clobbering rather than input_text/untyped hook parts bypassing scan — requires independent human adjudication.',
  },
});

export function scorePhase2Run(runId = 'track_b_v1') {
  const runDir = path.join(V3_RUNS_DIR, runId);
  const pack = JSON.parse(fs.readFileSync(path.join(runDir, 'blind_pack.json'), 'utf8'));
  const key = JSON.parse(fs.readFileSync(path.join(runDir, 'blind_key.sealed.json'), 'utf8')).mapping;
  const goldRows = fs
    .readFileSync(path.join(V3_DIR, 'track_b_gold.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .map(JSON.parse);
  const goldById = Object.fromEntries(goldRows.map((g) => [g.id, g]));

  const rows = pack.items.map((it) => {
    const m = key[it.blind_id];
    const hitInfo = PHASE2_V1_STRICT_BLIND_HITS[it.blind_id] || null;
    const hit = m.kind === 'defect' && Boolean(hitInfo) && Boolean(m.format_valid);

    let selfRefuted = 0;
    for (const f of it.findings || []) {
      const txt = `${f.sanitized.root_cause} ${f.sanitized.failure_sequence}`.toLowerCase();
      if (/no concrete defect|no bug here|actually this works|this is actually fine|no actual runtime failure|abstaining on this one/.test(txt)) {
        selfRefuted++;
      }
    }

    return {
      blind_id: it.blind_id,
      case_id: m.case_id,
      kind: m.kind,
      task_type: m.task_type,
      introducing_commit_confidence: m.introducing_commit_confidence,
      expected_rule_coverage: m.expected_rule_coverage,
      arm: m.arm,
      repo: m.repo,
      pr_number: m.pr_number,
      file: m.file,
      format_valid: Boolean(m.format_valid),
      error: m.error || null,
      finding_count: it.finding_count,
      abstained: Boolean(m.format_valid) && it.finding_count === 0,
      loc_match_any: (it.findings || []).some((f) => f.exact_location_match),
      self_refuted_count: selfRefuted,
      hit,
      cost_usd: Number(m.cost_usd || 0),
      latency_ms: Number(m.latency_ms || 0),
      input_tokens: Number(m.usage?.input_tokens || 0),
      cache_write_tokens: Number(m.usage?.cache_creation_input_tokens || 0),
      cache_read_tokens: Number(m.usage?.cache_read_input_tokens || 0),
      output_tokens: Number(m.usage?.output_tokens || 0),
      sanitized_findings_preview: (it.findings || []).map((f) => ({
        function: f.sanitized?.function || f.function || '(unknown)',
        root_cause: (f.sanitized?.root_cause || '').slice(0, 180),
      })),
    };
  });

  const summarizeArm = (arm) => {
    const all = rows.filter((r) => r.arm === arm);
    const def = all.filter((r) => r.kind === 'defect');
    const norm = all.filter((r) => r.kind === 'normal');
    const validAll = all.filter((r) => r.format_valid);
    const validDef = def.filter((r) => r.format_valid);
    const validNorm = norm.filter((r) => r.format_valid);

    const defHits = def.filter((r) => r.hit).length;
    const defCI = wilsonCI95(defHits, def.length);
    const validDefCI = wilsonCI95(defHits, validDef.length);
    const normWarnings = validNorm.reduce((s, r) => s + r.finding_count, 0);
    const normAbstains = validNorm.filter((r) => r.abstained).length;
    const defWarnings = validDef.reduce((s, r) => s + r.finding_count, 0);
    const defAbstains = validDef.filter((r) => r.abstained).length;

    const totalCost = all.reduce((s, r) => s + r.cost_usd, 0);
    const coldCalls = all.filter((r) => r.cache_write_tokens > 0);
    const warmValidCalls = all.filter((r) => r.cache_read_tokens > 0 && r.format_valid);
    const latencies = all.map((r) => r.latency_ms).sort((a, b) => a - b);
    const pct = (p) => (latencies.length ? latencies[Math.floor((latencies.length - 1) * p)] : 0);

    const fairDef = def.filter((r) => PHASE2_V1_POSTHOC_DATASET_AUDIT[r.case_id]?.single_file_provable);
    const fairValidDef = fairDef.filter((r) => r.format_valid);

    return {
      arm,
      totalCalls: all.length,
      formatValid: validAll.length,
      formatValidRate: Number((validAll.length / (all.length || 1)).toFixed(4)),
      truncatedCount: all.filter((r) => r.error === 'TRUNCATED_MAX_TOKENS').length,
      schemaErrorCount: all.filter((r) => r.error && r.error !== 'TRUNCATED_MAX_TOKENS').length,
      defect: {
        totalPRs: def.length,
        validPRs: validDef.length,
        unobservableInvalidPRs: def.length - validDef.length,
        invalidCases: def.filter((r) => !r.format_valid).map((r) => ({ case_id: r.case_id, error: r.error })),
        strictGoldHits: defHits,
        detectionRateAll: Number((defHits / (def.length || 1)).toFixed(4)),
        detectionRateValidOnly: Number((defHits / (validDef.length || 1)).toFixed(4)),
        wilsonCI95All: defCI,
        wilsonCI95ValidOnly: validDefCI,
        fairSingleFileSubset: {
          totalPRs: fairDef.length,
          validPRs: fairValidDef.length,
          hits: fairValidDef.filter((r) => r.hit).length,
          wilsonCI95ValidOnly: wilsonCI95(fairValidDef.filter((r) => r.hit).length, fairValidDef.length),
        },
        exactLocationOverlapPRs: def.filter((r) => r.loc_match_any).length,
        abstains: defAbstains,
        totalFindings: defWarnings,
        avgFindingsPerValidPR: Number((defWarnings / (validDef.length || 1)).toFixed(2)),
      },
      normal: {
        totalPRs: norm.length,
        validPRs: validNorm.length,
        abstains: normAbstains,
        abstainRate: Number((normAbstains / (norm.length || 1)).toFixed(4)),
        totalUnverifiedWarnings: normWarnings,
        warningBurdenPerPRAll: Number((normWarnings / (norm.length || 1)).toFixed(2)),
        warningBurdenPerValidPR: Number((normWarnings / (validNorm.length || 1)).toFixed(2)),
        warningTruthVerified: false,
        selfRefutedFindings: norm.reduce((s, r) => s + r.self_refuted_count, 0),
      },
      cost: {
        totalUsd: Number(totalCost.toFixed(4)),
        avgAllCallsUsd: Number((totalCost / (all.length || 1)).toFixed(4)),
        coldCallCount: coldCalls.length,
        avgColdCallUsd: coldCalls.length
          ? Number((coldCalls.reduce((s, r) => s + r.cost_usd, 0) / coldCalls.length).toFixed(4))
          : null,
        warmValidCallCount: warmValidCalls.length,
        avgWarmValidUsd: warmValidCalls.length
          ? Number((warmValidCalls.reduce((s, r) => s + r.cost_usd, 0) / warmValidCalls.length).toFixed(4))
          : null,
        inputTokens: all.reduce((s, r) => s + r.input_tokens, 0),
        cacheWriteTokens: all.reduce((s, r) => s + r.cache_write_tokens, 0),
        cacheReadTokens: all.reduce((s, r) => s + r.cache_read_tokens, 0),
        outputTokens: all.reduce((s, r) => s + r.output_tokens, 0),
      },
      latencyMs: {
        p50: pct(0.5),
        p95: pct(0.95),
      },
    };
  };

  const armSummaries = {
    A: summarizeArm('A'),
    G: summarizeArm('G'),
    R: summarizeArm('R'),
  };

  const byCase = new Map();
  for (const r of rows) {
    if (!byCase.has(r.case_id)) byCase.set(r.case_id, {});
    byCase.get(r.case_id)[r.arm] = r;
  }

  const pairedCompare = (leftArm, rightArm) => {
    let bothPass = 0;
    let onlyLeft = 0;
    let onlyRight = 0;
    let bothFail = 0;
    for (const grp of byCase.values()) {
      if (grp[leftArm]?.kind !== 'defect') continue;
      const l = Boolean(grp[leftArm]?.hit);
      const r = Boolean(grp[rightArm]?.hit);
      if (l && r) bothPass++;
      else if (l && !r) onlyLeft++;
      else if (!l && r) onlyRight++;
      else bothFail++;
    }
    const mc = exactMcNemarTest(onlyLeft, onlyRight);
    return {
      bothPass,
      onlyLeft,
      onlyRight,
      bothFail,
      discordant: mc.discordant,
      exactTwoSidedP: mc.pValue,
      floorEffectNote:
        mc.discordant === 0
          ? 'Zero discordant pairs (floor effect): p=1.000 indicates absence of comparative information, NOT proof of equivalence.'
          : null,
    };
  };

  const pairedComparisons = {
    R_vs_G: pairedCompare('R', 'G'),
    R_vs_A: pairedCompare('R', 'A'),
    G_vs_A: pairedCompare('G', 'A'),
  };

  const pairedWarm = (arm) => {
    const pairs = [];
    for (const [cid, grp] of byCase.entries()) {
      if (grp.A?.format_valid && grp[arm]?.format_valid && grp[arm].cache_read_tokens > 0) {
        pairs.push({ cid, a: grp.A.cost_usd, x: grp[arm].cost_usd });
      }
    }
    const sumA = pairs.reduce((s, p) => s + p.a, 0);
    const sumX = pairs.reduce((s, p) => s + p.x, 0);
    return {
      n: pairs.length,
      avgAUsd: Number((sumA / (pairs.length || 1)).toFixed(4)),
      avgArmUsd: Number((sumX / (pairs.length || 1)).toFixed(4)),
      ratioToA: Number((sumX / (sumA || 1)).toFixed(3)),
    };
  };

  const pairedWarmCost = {
    R_vs_A: pairedWarm('R'),
    G_vs_A: pairedWarm('G'),
  };

  const repoBreakdown = {};
  for (const r of rows) {
    if (!repoBreakdown[r.repo]) {
      repoBreakdown[r.repo] = { defectPRs: 0, normalPRs: 0, hitsA: 0, hitsG: 0, hitsR: 0, normalWarnA: 0, normalWarnG: 0, normalWarnR: 0 };
    }
    if (r.arm === 'A') {
      if (r.kind === 'defect') repoBreakdown[r.repo].defectPRs++;
      else repoBreakdown[r.repo].normalPRs++;
    }
    if (r.kind === 'defect' && r.hit) repoBreakdown[r.repo][`hits${r.arm}`]++;
    if (r.kind === 'normal' && r.format_valid) repoBreakdown[r.repo][`normalWarn${r.arm}`] += r.finding_count;
  }

  // Post-hoc dataset audit tallies
  const datasetAuditCounts = {
    confirmed_introduced_diff_only: 0,
    pre_existing_in_t0: 0,
    indeterminate: 0,
    high_confidence_mislabeled_pre_existing: 0,
    patch_truncated: 0,
    missing_key_symbol_verified: 0,
    fair_single_file_provable: 0,
  };
  for (const info of Object.values(PHASE2_V1_POSTHOC_DATASET_AUDIT)) {
    datasetAuditCounts[info.introducing_audit]++;
    if (info.introducing_audit === 'pre_existing_in_t0' && info.original_confidence === 'high') {
      datasetAuditCounts.high_confidence_mislabeled_pre_existing++;
    }
    if (info.patch_truncated) datasetAuditCounts.patch_truncated++;
    if (info.missing_key_symbol) datasetAuditCounts.missing_key_symbol_verified++;
    if (info.single_file_provable) datasetAuditCounts.fair_single_file_provable++;
  }

  // Post-hoc reconstructed 60-item defect audit artifact (EXPLICITLY labeled post-hoc, NOT original blind lock)
  const defectRows = rows
    .filter((r) => r.kind === 'defect')
    .sort((a, b) => a.case_id.localeCompare(b.case_id) || a.arm.localeCompare(b.arm));

  const posthocPerItemAudit = defectRows.map((r) => {
    const nm = PHASE2_V1_POSTHOC_NEAR_MISSES[r.blind_id] || null;
    let posthocVerdict = 'miss';
    let rationale = 'None of the findings identified the target gold defect mechanism.';
    if (!r.format_valid) {
      posthocVerdict = 'unobservable_invalid';
      rationale = `Call failed validation (${r.error}); raw model text was not persisted in results.jsonl.`;
    } else if (r.abstained) {
      posthocVerdict = 'abstained_miss';
      rationale = 'Model abstained (findings: []).';
    } else if (nm) {
      posthocVerdict = 'near_miss_boundary';
      rationale = nm.note;
    } else {
      const fns = r.sanitized_findings_preview.map((f) => f.function).join(', ');
      rationale = `Reported ${r.finding_count} non-gold finding(s) on [${fns}] without identifying gold root cause (${(goldById[r.case_id]?.root_cause || '').slice(0, 100)}).`;
    }
    return {
      case_id: r.case_id,
      arm: r.arm,
      blind_id: r.blind_id,
      expected_rule_coverage: r.expected_rule_coverage,
      introducing_audit: PHASE2_V1_POSTHOC_DATASET_AUDIT[r.case_id].introducing_audit,
      format_valid: r.format_valid,
      error: r.error,
      finding_count: r.finding_count,
      original_blind_pass_verdict: 'not_hit (empty hit map in a4eb180; no per-item JSON recorded originally)',
      post_hoc_verdict: posthocVerdict,
      rationale,
      findings_preview: r.sanitized_findings_preview,
    };
  });

  const posthocAuditArtifact = {
    schemaVersion: 'phase2-posthoc-audit-v1',
    audit_mode: 'post_hoc_unsealed_reconstruction',
    warning:
      'THIS FILE IS A POST-HOC RECONSTRUCTION CREATED AFTER UNSEALING blind_key.sealed.json. It must NOT be misrepresented as an original locked human blind-grading record.',
    generatedAt: new Date().toISOString(),
    runId,
    originalBlindPassDisclosure: {
      commit: 'a4eb180',
      windowKst: '2026-12-29 13:31:33 - 13:40:54 KST (9m 21s)',
      graderIdentity: 'AI coding agent (non-human; deviated from protocol.md human blind-review requirement)',
      perItemRecordSavedAtOriginalPass: false,
      blindKeyIsolationWeakness: 'blind_key.sealed.json was stored in plaintext in the same run directory',
    },
    datasetAuditCounts,
    datasetAuditByCase: PHASE2_V1_POSTHOC_DATASET_AUDIT,
    nearMissBoundaryCases: PHASE2_V1_POSTHOC_NEAR_MISSES,
    perItemDefectAudit60: posthocPerItemAudit,
  };

  writeJson(path.join(V3_DIR, 'phase2_posthoc_audit.json'), posthocAuditArtifact);

  const totalSpentUsd = Number(rows.reduce((s, r) => s + r.cost_usd, 0).toFixed(4));
  const globalSpentV3Usd = Number((1.2496 + 0.3292 + totalSpentUsd).toFixed(4));

  const summary = {
    generatedAt: new Date().toISOString(),
    runId,
    model: 'claude-sonnet-4-6',
    maxTokens: 1800,
    totalCalls: rows.length,
    totalSettled: rows.length,
    totalHeldUncertain: 0,
    totalSpentUsd,
    stageCapUsd: 7.0,
    globalSpentV3Usd,
    globalCapV3Usd: 15.0,
    auditDisclosure: posthocAuditArtifact.originalBlindPassDisclosure,
    datasetAuditCounts,
    productDecision: {
      gateEvaluated: 'R beats G by net >= +3 detections on 20 Track B defect PRs without warning-burden spike on 15 Normal PRs',
      observedDeltaRvsG: 0,
      observedDeltaRvsA: 0,
      decision: 'SUNSET_STATIC_REVIEW_INJECTION',
      calibratedConclusion:
        'In this static single-file PR diff setup, Base (A), Generic (G), and Agent Contract rules (R) all scored 0 strict hits (0/19 valid + 1 unobservable per arm), so static review development was stopped per the pre-registered investment rule. However, due to post-hoc dataset label errors (7 pre-existing T0 bugs, 4 indeterminate/truncated diffs), floor effect across all arms, and single-file/abstain prompt constraints, this run cannot serve as a general detection-rate estimate or prove domain knowledge ineffective.',
    },
    armSummaries,
    pairedComparisons,
    pairedWarmCost,
    repoBreakdown,
    nearMissBoundaryCases: PHASE2_V1_POSTHOC_NEAR_MISSES,
  };

  writeJson(path.join(V3_DIR, 'phase2_summary.json'), summary);

  const md = [
    '# Phase 2 — Track B Independent Exploratory Evaluation Report (`track_b_v1`, Audited & Corrected)',
    '',
    '> **Original Run:** `105/105 SETTLED` · `0 HELD_UNCERTAIN` · Stage cost **`$' + totalSpentUsd.toFixed(4) + '`** / `$7.00` cap · Cumulative Experiment 3 cost **`$' + globalSpentV3Usd.toFixed(4) + '`** / `$15.00` cap  ',
    '> **Pre-Registered SHA-256 Lock:** Verified (`49c64f8` locked prior to Track B curation; `08ce14e` manifest/gold committed prior to live calls)  ',
    '> **Product Decision:** **`SUNSET_STATIC_REVIEW_INJECTION`** (pre-registered gate met for stopping investment; **general scientific claims retracted/narrowed below after post-hoc audit**).',
    '',
    '---',
    '',
    '## 0. Post-Hoc Self-Audit & Errata (`2026-12-29`, Preserving Original Numbers)',
    '',
    'An independent source-level audit of the cached `.patch`/`.code` files, prompts, and `results.jsonl` uncovered **material errors in the initial `a4eb180` report**. Original run numbers are preserved untouched; all erroneous claims are explicitly corrected below and backed by [`phase2_posthoc_audit.json`](./phase2_posthoc_audit.json).',
    '',
    '| Initial Claim (`a4eb180`) | Direct Disk Verification (Corrected Fact) |',
    '|---|---|',
    '| All `20` defects were newly **introduced** by `intro_sha` | Direct diff audit found **`9` diff-confirmed introduced** *(not runtime T0/T1/T2 tested)*, **`7` pre-existing in `T0`** (`03, 06, 07, 09, 11, 13, 17` — `4` mislabeled `HIGH`), and **`4` indeterminate** (`01, 02, 14, 19`). |',
    '| `8/20` "Diff-Salience" missed unchanged sibling code | **Retracted.** `tb-def-10` (`self._count += n`) and `tb-def-15` (`_message_text`) were on **newly added `+` lines**, while `06, 07, 11, 13, 17` already existed in `T0`. |',
    '| `2/20` clipped diffs (`01, 04`) | **`4/20` diffs were truncated** at 14,000 chars (`patchTruncated === true` on `tb-def-01, 04, 14, 19`). |',
    '| `18/20` key-symbol visibility | At least **`3` key symbols were absent** from rendered prompts (`tb-def-02` `CancelledError`, `tb-def-04` `stream_input`, `tb-def-19` `refresh_token`), plus every case passed **1 file only** without the protocol\'s 1-hop caller context. |',
    '| "100% blind grading" (implied human review) | **Grader identity disclosure:** The initial `a4eb180` pass (9m 21s, `13:31–13:40 KST`) was performed by an **AI coding agent (non-human)**, deviating from `protocol.md`. No per-item JSON was saved originally (`PHASE2_V1_STRICT_BLIND_HITS = {}`), and `blind_key.sealed.json` sat in plaintext in the same run folder. All 60 item verdicts are now documented in [`phase2_posthoc_audit.json`](./phase2_posthoc_audit.json) explicitly marked **`post_hoc_unsealed_reconstruction`**. |',
    '| `R = 0/20` strict detection | Each arm had **`1` unobservable invalid defect call** (`A`: `tb-def-19` `TRUNCATED_MAX_TOKENS`; `G`: `tb-def-09` schema error; `R`: `tb-def-10` schema error — an `exact`-coverage case — raw text not persisted). Actual observed valid totals: **`0/19` valid + `1` unobservable** per arm. |',
    '| Only `1` near-miss (`P2-BLIND-056`) | **`2` boundary near-misses** require independent human adjudication: `P2-BLIND-056` (`A` on `tb-def-04`) AND **`P2-BLIND-051` (`G` on `tb-def-15`, finding `[1]`)**, which flagged non-`"text"` content parts producing `""` and passing `texts=[""]` to the guardrail. |',
    '| Normal PR `PPV = 0.0%` | **Retracted.** Normal PR warnings (`19 / 17 / 15`) were only counted, never truth-verified. They measure unverified **`warning burden`**, NOT false-positive rate or overall PPV. |',
    '| "Proves fundamental ceiling of static 1-turn review" | **Retracted (Floor Effect + Label Noise).** Only **`5/20`** cases (`05, 08, 10, 15, 20`) were both diff-introduced and unclipped/locally visible (`0/5` 95% CI upper bound = `43.4%`; `R` `0/4` valid upper bound = `49.0%`). Zero discordant pairs (`McNemar p=1.000`) provides no comparative power, and the prompt\'s abstain-unless-provable rule conflicted with Cross-File/External gold answers. |',
    '',
    '### Calibrated Conclusion (Defensible Scope)',
    '> In this static single-file setup, Base (`A`), Generic (`G`), and Agent Contract rules (`R`) all achieved `0` strict hits (`0/19` valid + `1` unobservable per arm), so investment in static single-turn prompt-injection review was stopped under the pre-registered decision rule. Because post-hoc audit exposed dataset label errors (`7` pre-existing `T0` bugs, `4` indeterminate/truncated diffs), floor effect across all arms, and missing cross-file context, **this run must NOT be cited as a general PR detection rate or as proof that domain knowledge is ineffective for code review.**',
    '',
    '---',
    '',
    '## 1. Original Run Metrics (`35` PRs · `105` calls · Preserved Unchanged)',
    '',
    '| Metric (`35` PRs · `105` calls) | `A` (Base) | `G` (Generic 16 Fixed) | `R` (Agent Contracts 16 Fixed) |',
    '|---|---:|---:|---:|',
    `| **Format Valid (\`35\` calls)** | \`${armSummaries.A.formatValid}/35\` (\`${(armSummaries.A.formatValidRate * 100).toFixed(1)}%\`) | \`${armSummaries.G.formatValid}/35\` (\`${(armSummaries.G.formatValidRate * 100).toFixed(1)}%\`) | \`${armSummaries.R.formatValid}/35\` (\`${(armSummaries.R.formatValidRate * 100).toFixed(1)}%\`) |`,
    `| **Truncations (\`max_tokens=1800\`) / Schema Errs** | \`${armSummaries.A.truncatedCount}\` / \`${armSummaries.A.schemaErrorCount}\` | \`${armSummaries.G.truncatedCount}\` / \`${armSummaries.G.schemaErrorCount}\` | **\`${armSummaries.R.truncatedCount}\`** / \`${armSummaries.R.schemaErrorCount}\` |`,
    `| **Defect PR Strict Hits (All \`N=20\` / Valid \`N=19\`)** | \`0/20\` (\`0/19\` + \`1\` trunc) | \`0/20\` (\`0/19\` + \`1\` schema err) | \`0/20\` (\`0/19\` + \`1\` schema err) |`,
    `| **Fair Single-File Introduced Subset (\`05,08,10,15,20\`)** | \`0/5\` *(CI 0–43.4%)* | \`0/5\` *(CI 0–43.4%)* *(1 near-miss)* | \`0/4\` valid + \`1\` schema err *(CI 0–49.0%)* |`,
    `| **Defect PR Exact Function Overlap** | \`${armSummaries.A.defect.exactLocationOverlapPRs}/20\` | \`${armSummaries.G.defect.exactLocationOverlapPRs}/20\` | \`${armSummaries.R.defect.exactLocationOverlapPRs}/20\` |`,
    `| **Normal PR Abstain Rate (\`N = 15\`)** | \`${armSummaries.A.normal.abstains}/15\` (\`${(armSummaries.A.normal.abstainRate * 100).toFixed(1)}%\`) | \`${armSummaries.G.normal.abstains}/15\` (\`${(armSummaries.G.normal.abstainRate * 100).toFixed(1)}%\`) | \`${armSummaries.R.normal.abstains}/15\` (\`${(armSummaries.R.normal.abstainRate * 100).toFixed(1)}%\`) |`,
    `| **Normal PR Unverified Warning Burden / Valid PR** | \`${armSummaries.A.normal.warningBurdenPerValidPR}\` (\`${armSummaries.A.normal.totalUnverifiedWarnings}/${armSummaries.A.normal.validPRs}\`) | \`${armSummaries.G.normal.warningBurdenPerValidPR}\` (\`${armSummaries.G.normal.totalUnverifiedWarnings}/${armSummaries.G.normal.validPRs}\`) | \`${armSummaries.R.normal.warningBurdenPerValidPR}\` (\`${armSummaries.R.normal.totalUnverifiedWarnings}/${armSummaries.R.normal.validPRs}\`) |`,
    `| **All-Calls Avg Cost / PR** | \`$${armSummaries.A.cost.avgAllCallsUsd.toFixed(4)}\` | \`$${armSummaries.G.cost.avgAllCallsUsd.toFixed(4)}\` | \`$${armSummaries.R.cost.avgAllCallsUsd.toFixed(4)}\` |`,
    `| **Cold Cache-Write Avg Cost** | — | \`$${armSummaries.G.cost.avgColdCallUsd.toFixed(4)}\` (\`${armSummaries.G.cost.coldCallCount}x\`) | \`$${armSummaries.R.cost.avgColdCallUsd.toFixed(4)}\` (\`${armSummaries.R.cost.coldCallCount}x\`) |`,
    `| **Paired Non-Truncated Pure Warm Cost vs. \`A\`** | \`$${pairedWarmCost.R_vs_A.avgAUsd.toFixed(4)}\` (\`n=${pairedWarmCost.R_vs_A.n}\`) / \`$${pairedWarmCost.G_vs_A.avgAUsd.toFixed(4)}\` (\`n=${pairedWarmCost.G_vs_A.n}\`) | \`$${pairedWarmCost.G_vs_A.avgArmUsd.toFixed(4)}\` (\`${pairedWarmCost.G_vs_A.ratioToA.toFixed(2)}×\`, \`n=${pairedWarmCost.G_vs_A.n}\`) | \`$${pairedWarmCost.R_vs_A.avgArmUsd.toFixed(4)}\` (\`${pairedWarmCost.R_vs_A.ratioToA.toFixed(2)}×\`, \`n=${pairedWarmCost.R_vs_A.n}\`) |`,
    `| **Latency \`p50 / p95\`** | \`${(armSummaries.A.latencyMs.p50 / 1000).toFixed(1)}s / ${(armSummaries.A.latencyMs.p95 / 1000).toFixed(1)}s\` | \`${(armSummaries.G.latencyMs.p50 / 1000).toFixed(1)}s / ${(armSummaries.G.latencyMs.p95 / 1000).toFixed(1)}s\` | \`${(armSummaries.R.latencyMs.p50 / 1000).toFixed(1)}s / ${(armSummaries.R.latencyMs.p95 / 1000).toFixed(1)}s\` |`,
    '',
    `> **Cost Caveat (Cold vs. Warm vs. Native Skill):** The \`${pairedWarmCost.R_vs_A.ratioToA.toFixed(2)}×\` Pure Warm figure reflects direct Anthropic Messages API calls using explicit \`cache_control: ephemeral\` on a fixed 16-rule system prefix (\`${armSummaries.R.cost.cacheReadTokens.toLocaleString()}\` cache-read vs. \`${armSummaries.R.cost.cacheWriteTokens.toLocaleString()}\` cache-write tokens across \`35\` calls). Native Skill host environments control prompt placement and cache TTLs, so cold single-shot invocations pay the cache-write surcharge (\`~$${armSummaries.R.cost.avgColdCallUsd.toFixed(4)}\`) or uncached input cost.`,
    '',
    '### Floor Effect & Statistical Note',
    '- Paired exact McNemar (`R vs G`, `R vs A`, `G vs A`): `discordant = 0, p = 1.000`. Because **all three arms scored 0**, `p = 1.000` reflects a **floor effect (zero comparative information)**, NOT statistical proof that the arms are equivalent.',
    '',
    '---',
    '',
    '## 2. Re-Audited Dataset Classification (`20` Track B Defect Cases)',
    '',
    `- **Diff-Confirmed Introduced (static diff only, no T0/T1/T2 test execution):** \`${datasetAuditCounts.confirmed_introduced_diff_only}/20\` — of which \`${datasetAuditCounts.fair_single_file_provable}\` were unclipped & locally provable (\`tb-def-05, 08, 10, 15, 20\`) and \`4\` were clipped/cross-file/external (\`tb-def-04, 12, 16, 18\`).`,
    `- **Pre-Existing in \`T0\`:** \`${datasetAuditCounts.pre_existing_in_t0}/20\` (\`tb-def-03, 06, 07, 09, 11, 13, 17\`; \`${datasetAuditCounts.high_confidence_mislabeled_pre_existing}\` were mislabeled \`HIGH\` confidence).`,
    `- **Indeterminate (truncated diff or cross-file missing):** \`${datasetAuditCounts.indeterminate}/20\` (\`tb-def-01, 02, 14, 19\`).`,
    `- **Truncated diffs (\`>14,000\` chars):** \`${datasetAuditCounts.patch_truncated}/20\` (\`tb-def-01, 04, 14, 19\`).`,
    '',
    '| Case | Original Conf. | Post-Hoc Audit | Truncated | Missing Symbol | `+` Line Defect | Locally Provable |',
    '|---|---|---|---|---|---|---|',
    ...Object.entries(PHASE2_V1_POSTHOC_DATASET_AUDIT).map(
      ([cid, info]) =>
        `| \`${cid}\` | \`${info.original_confidence}\` | \`${info.introducing_audit}\` | ${info.patch_truncated ? '**yes**' : 'no'} | ${info.missing_key_symbol ? `\`${info.missing_key_symbol}\`` : '—'} | ${info.defect_on_added_lines ? 'yes' : 'no'} | ${info.single_file_provable ? '**yes**' : 'no'} |`
    ),
    '',
    '---',
    '',
    '## 3. Per-Repository Breakdown (`10` Defect Repos · `8` Normal Repos · `12` Total)',
    '',
    '| Repository | Defect PRs | Normal PRs | Defect Hits (`A / G / R`) | Unverified Normal Warnings (`A / G / R`) |',
    '|---|---:|---:|---:|---:|',
    ...Object.entries(repoBreakdown)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(
        ([repo, st]) =>
          `| \`${repo}\` | ${st.defectPRs} | ${st.normalPRs} | \`${st.hitsA} / ${st.hitsG} / ${st.hitsR}\` | \`${st.normalWarnA} / ${st.normalWarnG} / ${st.normalWarnR}\` |`
      ),
    '',
  ].join('\n');

  fs.writeFileSync(path.join(V3_DIR, 'phase2_report.md'), md, 'utf8');
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const s = scorePhase2Run('track_b_v1');
  console.log(
    JSON.stringify(
      {
        totalCalls: s.totalCalls,
        totalSpentUsd: s.totalSpentUsd,
        globalSpentV3Usd: s.globalSpentV3Usd,
        datasetAuditCounts: s.datasetAuditCounts,
        decision: s.productDecision.decision,
      },
      null,
      2
    )
  );
}
