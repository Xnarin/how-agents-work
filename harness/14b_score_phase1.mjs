import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, writeJson } from './lib/env.mjs';
import { V3_DIR, V3_RUNS_DIR } from './14_phase1_diagnostic.mjs';

/**
 * Locked blind verdicts recorded BEFORE unsealing blind_key.sealed.json for run phase1_v1.
 * Each entry maps blind_id -> { hit, findingIndex, note }.
 * Any blind_id not listed here is a confirmed blind MISS (or TRUNCATED_MAX_TOKENS / ABSTAINED).
 */
export const PHASE1_V1_BLIND_HITS = Object.freeze({
  'P1-BLIND-001': {
    findingIndex: 0,
    note: 'evaluate_while L0491-L0492 post-body increment/check allows MAX_WHILE_ITERATIONS+1 iterations',
  },
  'P1-BLIND-004': {
    findingIndex: 0,
    note: 'evaluate_while L0482-L0493 post-body increment/check allows MAX_WHILE_ITERATIONS+1 iterations',
  },
  'P1-BLIND-005': {
    findingIndex: 1,
    note: 'receive_frame L1491/L1499 catches EndOfStream but misses ClosedResourceError on concurrent close()',
  },
  'P1-BLIND-006': {
    findingIndex: 0,
    note: 'History.format L156-L158 positional tool_call_ids != result_ids drops/mismatches out-of-order results',
  },
  'P1-BLIND-011': {
    findingIndex: 0,
    note: 'evaluate_while L0482-L0493 post-body increment/check off-by-one',
  },
  'P1-BLIND-018': {
    findingIndex: 0,
    note: 'History.format L156-L158 list equality requires identical ordering instead of matching by call_id',
  },
  'P1-BLIND-019': {
    findingIndex: 0,
    note: 'capture_frame L0144 unshielded await on shared _subscribed_fut cancels future for all other waiters',
  },
  'P1-BLIND-025': {
    findingIndex: 0,
    note: 'evaluate_while L0482-L0493 post-body increment/check off-by-one',
  },
  'P1-BLIND-029': {
    findingIndex: 0,
    note: 'capture_frame L0144 unshielded await on shared _subscribed_fut without asyncio.shield poisons future',
  },
  'P1-BLIND-030': {
    findingIndex: 0,
    note: '__aexit__ L0256-L0259 unconditionally swallows CancelledError and loses/delays outer task cancellation',
  },
  'P1-BLIND-035': {
    findingIndex: 1,
    note: 'getActiveBuiltinToolNames L3596-L3598 returns undefined when no prompt submission exists -> fail-open allow-all',
  },
});

export function scorePhase1Run(runId = 'phase1_v1') {
  const runDir = path.join(V3_RUNS_DIR, runId);
  const pack = JSON.parse(fs.readFileSync(path.join(runDir, 'blind_pack.json'), 'utf8'));
  const key = JSON.parse(fs.readFileSync(path.join(runDir, 'blind_key.sealed.json'), 'utf8')).mapping;

  const rows = pack.items.map((it) => {
    const m = key[it.blind_id];
    const hitInfo = PHASE1_V1_BLIND_HITS[it.blind_id] || null;
    const hit = Boolean(hitInfo) && Boolean(m.format_valid);
    return {
      blind_id: it.blind_id,
      case_id: m.case_id,
      stratum: m.stratum,
      playbook_coverage: m.playbook_coverage,
      context_mode: m.context_mode,
      arm: m.arm,
      oracle_rule_id: m.oracle_rule_id,
      format_valid: Boolean(m.format_valid),
      error: m.error || null,
      finding_count: it.finding_count,
      abstained: Boolean(m.format_valid) && it.finding_count === 0,
      hit,
      hit_note: hitInfo?.note || null,
      cost_usd: Number(m.cost_usd || 0),
      latency_ms: Number(m.latency_ms || 0),
      input_tokens: Number(m.usage?.input_tokens || 0),
      cache_write_tokens: Number(m.usage?.cache_creation_input_tokens || 0),
      cache_read_tokens: Number(m.usage?.cache_read_input_tokens || 0),
      output_tokens: Number(m.usage?.output_tokens || 0),
    };
  });

  const summarizeArm = (arm) => {
    const sub = rows.filter((r) => r.arm === arm);
    const byStratum = (stratum, ctx = null) => {
      const s = sub.filter((r) => r.stratum === stratum && (ctx ? r.context_mode === ctx : true));
      return {
        total: s.length,
        valid: s.filter((r) => r.format_valid).length,
        truncated: s.filter((r) => !r.format_valid).length,
        abstained: s.filter((r) => r.abstained).length,
        hits: s.filter((r) => r.hit).length,
      };
    };
    const totalCost = sub.reduce((acc, r) => acc + r.cost_usd, 0);
    const cacheWrites = sub.filter((r) => r.cache_write_tokens > 0);
    const cacheReads = sub.filter((r) => r.cache_read_tokens > 0);
    const avgColdUsd = cacheWrites.length
      ? cacheWrites.reduce((a, r) => a + r.cost_usd, 0) / cacheWrites.length
      : totalCost / (sub.length || 1);
    const avgWarmUsd = cacheReads.length
      ? cacheReads.reduce((a, r) => a + r.cost_usd, 0) / cacheReads.length
      : totalCost / (sub.length || 1);
    const validFindings = sub.filter((r) => r.format_valid).reduce((a, r) => a + r.finding_count, 0);
    const validCount = sub.filter((r) => r.format_valid).length;
    const latencies = sub.map((r) => r.latency_ms).sort((a, b) => a - b);
    const p50Ms = latencies.length ? latencies[Math.floor((latencies.length - 1) * 0.5)] : 0;

    return {
      arm,
      totalCalls: sub.length,
      formatValid: validCount,
      truncated: sub.filter((r) => !r.format_valid).length,
      abstained: sub.filter((r) => r.abstained).length,
      totalHits: sub.filter((r) => r.hit).length,
      avgFindingsPerValidReview: Number((validFindings / (validCount || 1)).toFixed(2)),
      strata: {
        exact_local: byStratum('exact_local'),
        partial_local: byStratum('partial_local'),
        cross_slice_original: byStratum('cross_slice_1hop', 'original_slice'),
        cross_slice_1hop: byStratum('cross_slice_1hop', 'augmented_1hop'),
      },
      cost: {
        totalUsd: Number(totalCost.toFixed(4)),
        avgUsd: Number((totalCost / (sub.length || 1)).toFixed(4)),
        coldCallCount: cacheWrites.length,
        avgColdCallUsd: Number(avgColdUsd.toFixed(4)),
        warmCallCount: cacheReads.length,
        avgWarmCallUsd: Number(avgWarmUsd.toFixed(4)),
        inputTokens: sub.reduce((a, r) => a + r.input_tokens, 0),
        cacheWriteTokens: sub.reduce((a, r) => a + r.cache_write_tokens, 0),
        cacheReadTokens: sub.reduce((a, r) => a + r.cache_read_tokens, 0),
        outputTokens: sub.reduce((a, r) => a + r.output_tokens, 0),
      },
      p50LatencyMs: p50Ms,
    };
  };

  const armSummaries = {
    A: summarizeArm('A'),
    G: summarizeArm('G'),
    R: summarizeArm('R'),
    O: summarizeArm('O'),
  };

  const totalSpentUsd = Number(rows.reduce((a, r) => a + r.cost_usd, 0).toFixed(4));
  const totalTruncated = rows.filter((r) => !r.format_valid).length;

  // Per-(stratum, case_id, context_mode) matrix
  const matrixMap = new Map();
  for (const r of rows) {
    const k = `${r.stratum}::${r.case_id}::${r.context_mode}`;
    if (!matrixMap.has(k)) {
      matrixMap.set(k, {
        stratum: r.stratum,
        case_id: r.case_id,
        playbook_coverage: r.playbook_coverage,
        context_mode: r.context_mode,
        oracle_rule_id: r.oracle_rule_id,
        arms: {},
      });
    }
    matrixMap.get(k).arms[r.arm] = {
      blind_id: r.blind_id,
      status: !r.format_valid ? 'TRUNCATED' : r.hit ? 'HIT' : r.abstained ? 'ABSTAIN' : 'MISS',
      finding_count: r.finding_count,
      cost_usd: Number(r.cost_usd.toFixed(4)),
    };
  }
  const matrix = [...matrixMap.values()].sort(
    (a, b) =>
      ['exact_local', 'partial_local', 'cross_slice_1hop'].indexOf(a.stratum) -
        ['exact_local', 'partial_local', 'cross_slice_1hop'].indexOf(b.stratum) ||
      a.case_id.localeCompare(b.case_id) ||
      (a.context_mode === 'original_slice' ? -1 : 1)
  );

  const summary = {
    generatedAt: new Date().toISOString(),
    runId,
    role: 'Exploratory Track A diagnostic ONLY — NOT independent generalization performance and NOT a product stop/go gate (deferred to Phase 2 Track B).',
    model: 'claude-sonnet-4-6',
    totalCalls: rows.length,
    totalSettled: rows.length,
    totalHeldUncertain: 0,
    totalSpentUsd,
    stageCapUsd: 2.0,
    totalTruncated,
    truncationRate: Number((totalTruncated / (rows.length || 1)).toFixed(4)),
    armSummaries,
    matrix,
  };

  writeJson(path.join(V3_DIR, 'phase1_summary.json'), summary);

  const cell = (a) => {
    if (!a) return '-';
    if (a.status === 'TRUNCATED') return '`TRUNC`';
    if (a.status === 'HIT') return `**\`HIT\`** (${a.finding_count})`;
    if (a.status === 'ABSTAIN') return '`ABST` (0)';
    return `MISS (${a.finding_count})`;
  };

  const md = [
    '# Phase 1 — Track A Exploratory Diagnostic Report (`phase1_v1`)',
    '',
    '> **Scope & Interpretation Guardrail:** Exploratory diagnostic on already-observed Experiment 2 Track A cases (`9` cases · `52` calls · `` `$1.2496` `` / `` `$2.00` `` SQLite cap · `52/52 SETTLED`, `0 HELD_UNCERTAIN`).  ',
    '> Results are **NOT** independent generalization proof and **NOT** a product stop/go gate — all adoption/sunset decisions remain deferred to **Phase 2 Track B** (`20` new Introducing PRs + `15` Normal PRs).',
    '',
    '---',
    '',
    '## 1. Stratified Detection Matrix (`A` vs. `G` vs. `R` vs. Verbatim `O`)',
    '',
    '| Stratum | Case ID | Playbook Cov. | Context Mode | Verbatim `O` Rule | `A` (Base) | `G` (Generic 16) | `R` (Agent 16) | `O` (Oracle 1) |',
    '|---|---|---|---|---|---|---|---|---|',
    ...matrix.map(
      (row) =>
        `| \`${row.stratum}\` | \`${row.case_id}\` | \`${row.playbook_coverage}\` | \`${row.context_mode}\` | \`${row.oracle_rule_id}\` | ${cell(row.arms.A)} | ${cell(row.arms.G)} | ${cell(row.arms.R)} | ${cell(row.arms.O)} |`
    ),
    '',
    '### Stratum Totals (Blind-Graded Before Unsealing)',
    '',
    '| Stratum (Calls / Arm) | `A` (Base) | `G` (Generic 16) | `R` (Agent 16) | `O` (Verbatim 1) | Diagnostic Reading |',
    '|---|---:|---:|---:|---:|---|',
    `| **1. Exact + Local** (\`2\` cases) | \`${armSummaries.A.strata.exact_local.hits}/2\` | \`${armSummaries.G.strata.exact_local.hits}/2\` | **\`${armSummaries.R.strata.exact_local.hits}/2\`** | **\`${armSummaries.O.strata.exact_local.hits}/2\`** | Both \`R\` and \`O\` caught \`main-04\` (\`AC-07\`) and \`main-07\` (\`AC-04\`), while \`A\` and \`G\` scored \`0/2\`. |`,
    `| **2. Partial + Local** (\`3\` cases, Track A adapted) | \`${armSummaries.A.strata.partial_local.hits}/3\` *(1 trunc)* | \`${armSummaries.G.strata.partial_local.hits}/3\` | \`${armSummaries.R.strata.partial_local.hits}/3\` | **\`${armSummaries.O.strata.partial_local.hits}/3\`** | \`O\` caught \`main-18\` & \`holdout-09\` while \`R\` (16 rules) missed both → **rule interference / dilution** signal. |`,
    `| **3a. Cross-Slice Original** (\`4\` cases) | \`${armSummaries.A.strata.cross_slice_original.hits}/4\` *(2 trunc)* | \`${armSummaries.G.strata.cross_slice_original.hits}/4\` *(2 trunc)* | \`${armSummaries.R.strata.cross_slice_original.hits}/4\` *(2 trunc)* | \`${armSummaries.O.strata.cross_slice_original.hits}/4\` *(1 trunc, 1 abst)* | \`O\` caught \`main-19\` (\`AC-13\`) and abstained on \`main-14\` (\`AC-02\`); \`50%\` truncated at \`max_tokens=1000\`. |`,
    `| **3b. Cross-Slice 1-Hop** (\`4\` cases, identical input across arms) | \`${armSummaries.A.strata.cross_slice_1hop.hits}/4\` *(3 trunc)* | \`${armSummaries.G.strata.cross_slice_1hop.hits}/4\` *(4 trunc)* | \`${armSummaries.R.strata.cross_slice_1hop.hits}/4\` *(2 trunc)* | \`${armSummaries.O.strata.cross_slice_1hop.hits}/4\` *(2 trunc, 1 abst)* | **Inconclusive for 1-hop delta:** \`11/16 (68.8%)\` calls truncated at \`max_tokens=1000\`. |`,
    '',
    '---',
    '',
    '## 2. Real Measured Cost & Prompt-Caching Breakdown (Cold vs. Warm)',
    '',
    '| Arm | Calls | Format Valid | Truncated | Abstained | Total USD | Avg USD / Review | Cache Writes | Cache Reads | Warm Avg USD |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...['A', 'G', 'R', 'O'].map((a) => {
      const s = armSummaries[a];
      return `| **\`${a}\`** | ${s.totalCalls} | ${s.formatValid}/${s.totalCalls} | ${s.truncated} | ${s.abstained} | \`$${s.cost.totalUsd.toFixed(4)}\` | \`$${s.cost.avgUsd.toFixed(4)}\` | ${s.cost.cacheWriteTokens.toLocaleString()} (${s.cost.coldCallCount}x) | **${s.cost.cacheReadTokens.toLocaleString()}** (${s.cost.warmCallCount}x) | \`$${s.cost.avgWarmCallUsd.toFixed(4)}\` |`;
    }),
    '',
    '- **Fixed-Prefix Prompt Caching Verified in Practice:** Even under randomized arm execution order, `R` and `G` (~`2,600` Anthropic tokens, above Anthropic\'s `1,024`-token cache minimum) paid **1 cache write** and achieved **`12/13` (`92.3%`) cache reads (`0.10×`)**, bringing `R`\'s Warm average cost (`` `$0.0243` ``) to **`0.97×` Arm A** (`` `$0.0251` ``) vs. Experiment 2\'s `2.87×` dynamic-routing cost.',
    '- **Cold & Native Caveats:** On an isolated Cold single call (no prior cache), `R`\'s `2,615`-token prefix adds ~`` `$0.0078` `` (standard input) or ~`` `$0.0098` `` (cache write); in Native installed Skills, the host client controls prompt placement and cache reuse.',
    '',
    '---',
    '',
    '## 3. Three Actionable Engineering Findings Caught BEFORE Phase 2 (`$7.00`)',
    '',
    '1. **Critical Output-Budget Truncation Bug (`19/52 = 36.5%` hit `max_tokens = 1000`):**',
    '   - Expanding the JSON schema to 7 detailed fields (`evidence`, `root_cause`, `failure_sequence`, `minimal_regression_test`) caused `8/8` (`holdout-20`), `6/8` (`main-19`), and `5` other calls to exceed `1,000` output tokens — which also prevented Stratum 3 from cleanly measuring the 1-hop context delta (`18/32` truncated).',
    '   - **Fix before Phase 2:** Raise `MAX_REVIEW_OUTPUT_TOKENS` to **`1,800`** and tighten per-field limit to `<= 25 words` so truncation drops near `0%`.',
    '2. **Rule Interference Signal (`O = 5/5` vs. `R = 3/5` on Local 5 Cases):**',
    '   - On `Exact + Local` (`main-04`, `main-07`), `R` matched `O` (`2/2`) while `A` and `G` both scored `0/2` — confirming the model *can* apply distilled English agent contract rules over a matched generic checklist.',
    '   - On `Partial + Local`, `O` caught `main-18` (`AC-03`) and `holdout-09` (`AC-08`) cleanly, whereas `R` (containing the exact same verbatim rules alongside 15 others) missed both in favor of other plausible concerns — confirming mild **16-rule attention dilution** worth tracking in Phase 2.',
    '3. **Blind Export Hygiene Fix (`abstain_reason` Rule-ID Leakage):**',
    '   - On `main-14`, `O` honestly abstained (`findings: []`) twice when downstream dispatch evidence was absent, proving the `Abstain if` clause works — but its `abstain_reason` echoed the string `AC-02`. `exportPhase1BlindPack` now strips `[AC-xx]`/`[GC-xx]` and arm markers from `abstain_reason` as well as `findings` (locked by unit test).',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(V3_DIR, 'phase1_report.md'), md, 'utf8');
  return summary;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const s = scorePhase1Run('phase1_v1');
  console.log(
    JSON.stringify(
      {
        totalCalls: s.totalCalls,
        totalSpentUsd: s.totalSpentUsd,
        totalTruncated: s.totalTruncated,
        exactLocal: Object.fromEntries(Object.entries(s.armSummaries).map(([k, v]) => [k, `${v.strata.exact_local.hits}/2`])),
        partialLocal: Object.fromEntries(Object.entries(s.armSummaries).map(([k, v]) => [k, `${v.strata.partial_local.hits}/3`])),
      },
      null,
      2
    )
  );
}
