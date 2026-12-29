import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, ensureDir, writeJson } from './lib/env.mjs';
import { readJsonl } from './11_review_eval.mjs';

/**
 * Manual evidence-backed 3-axis classification of all 40 Main + Holdout cases from Experiment 2:
 *  - domain: 'agent_contract' | 'general'
 *  - observability: 'local' (provable from provided slice alone)
 *                 | 'cross_file' (requires caller/callee/sibling code outside provided slice)
 *                 | 'external' (requires external library internals / external spec / sibling runtime flag)
 *  - knowledgeCoverage: 'exact' (concrete rule/pattern exists in our 19 playbooks)
 *                     | 'partial' (domain principle mentioned, not a concrete detection rule for this exact defect)
 *                     | 'absent' (not covered in our 19 playbooks)
 *  - playbookEvidence: exact file:line citation in skills/how-agents-work/references/ (null if absent)
 *  - note: concise engineering rationale grounded in the actual before_slice code
 */
export const PHASE0_THREE_AXIS_AUDIT = {
  // === MAIN (20 cases) ===
  'main-01': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Python shell escaping bug (missing shlex.quote on pip install string); playbooks discuss sandbox boundaries & blocklists, not shlex.quote.',
  },
  'main-02': {
    domain: 'agent_contract',
    observability: 'local',
    knowledgeCoverage: 'partial',
    playbookEvidence: '06-loop-control.md:L21 (increment counter BEFORE step/resume)',
    note: 'AST while-loop iteration counter checked after body (off-by-one); 06-loop-control mentions pre-increment for restart counters, not AST loop syntax.',
  },
  'main-03': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Python empty-collection truthiness bug (`if components else None` drops empty set/list into None); not an agent playbook rule.',
  },
  'main-04': {
    domain: 'agent_contract',
    observability: 'local',
    knowledgeCoverage: 'exact',
    playbookEvidence: '14-concurrency.md:L30,L46 (wrap shared async operation in asyncio.shield to prevent outer cancel corruption)',
    note: 'capture_frame directly awaits shared self._subscribed_fut at L144 without asyncio.shield; locally visible and directly covered by 14-concurrency.md.',
  },
  'main-05': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Standard Python logging monitor thread missing try/except around pickle.loads/handle; general daemon loop hygiene.',
  },
  'main-06': {
    domain: 'agent_contract',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Token usage dict merge uses `or` instead of `and` on dict-vs-scalar; locally obvious Python logic bug, not a playbook rule.',
  },
  'main-07': {
    domain: 'agent_contract',
    observability: 'local',
    knowledgeCoverage: 'exact',
    playbookEvidence: '14-concurrency.md:L26,L139 (collect/align tool_results strictly by call_id order regardless of arrival order)',
    note: 'History.format compares tool_call_ids != result_ids by positional order instead of call_id matching; locally visible (100% file) and uniquely caught by Arm C.',
  },
  'main-08': {
    domain: 'agent_contract',
    observability: 'cross_file',
    knowledgeCoverage: 'partial',
    playbookEvidence: '16-mcp-and-tool-ecosystem.md:L138, 18-streaming-and-production-gateway.md:L189 (abort/cancel in-flight RPCs cleanly)',
    note: 'call_tool awaits client.call_tool inside async with client; proving orphaned remote MCP task requires client session internals outside the slice.',
  },
  'main-09': {
    domain: 'agent_contract',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Direct dict indexing `json_schema["properties"]` KeyError; standard Python defensive .get() bug not covered by 04-tool-calling.md.',
  },
  'main-10': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Ajv internal cache retention leak for schemas without $id; JS library-specific memory leak not in playbooks.',
  },
  'main-11': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'State mutation ordering (calling _add_command before encoding attributes); general Temporal SDK atomicity bug.',
  },
  'main-12': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'asyncio loop.add_reader passing f.set_result directly without future.done() guard; low-level event-loop callback bug.',
  },
  'main-13': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Redis MULTI/EXEC pipeline mixing EMPTY_RESPONSE placeholders into errors list; backend client protocol bug.',
  },
  'main-14': {
    domain: 'agent_contract',
    observability: 'cross_file',
    knowledgeCoverage: 'partial',
    playbookEvidence: '18-streaming-and-production-gateway.md:L27,L105 (never eagerly parse/execute incomplete streaming tool JSON deltas)',
    note: '_map_arguments appends to self._arguments in L339, but the consumer that later validates self._arguments is outside before_slices (L286-385).',
  },
  'main-15': {
    domain: 'agent_contract',
    observability: 'cross_file',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: '_iter_agent_graph omits handoff_item.target_agents, which is defined on Handoff in another file not shown in the slice.',
  },
  'main-16': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Markdown frontmatter parser missing UTF-8 BOM (\\ufeff) strip; generic text parsing edge case.',
  },
  'main-17': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'JSONL parsing using .splitlines() instead of .split("\\n") splits on U+2028/U+2029; Python stdlib string quirk.',
  },
  'main-18': {
    domain: 'agent_contract',
    observability: 'local',
    knowledgeCoverage: 'partial',
    playbookEvidence: '18-streaming-and-production-gateway.md:L189 (clean stream disconnect & cancel handling)',
    note: 'receive_frame catches anyio.EndOfStream but not anyio.ClosedResourceError while _close_impl closes _message_send in the same slice.',
  },
  'main-19': {
    domain: 'agent_contract',
    observability: 'cross_file',
    knowledgeCoverage: 'exact',
    playbookEvidence: '09-human-in-the-loop.md:L10,L15,L130 (deny-by-default; missing/ambiguous config must fail-closed, never fail-open)',
    note: 'getActiveBuiltinToolNames returns undefined when no prompt submission exists, but the downstream consumer interpreting undefined as allow-all is outside the slice.',
  },
  'main-20': {
    domain: 'agent_contract',
    observability: 'cross_file',
    knowledgeCoverage: 'partial',
    playbookEvidence: '13-cost-optimization.md:L139, 18-streaming-and-production-gateway.md:L23 (consistent session budget identity & enforcement)',
    note: 'Pre-call checks metadata/litellm_metadata session_id while billing falls back to requester_metadata.session_id (requester_metadata fallback lives outside L53-312).',
  },

  // === HOLDOUT (20 cases) ===
  'holdout-01': {
    domain: 'agent_contract',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'truncate_content missing max_length <= 0 guard causes Python negative slice wrap-around; generic boundary check.',
  },
  'holdout-02': {
    domain: 'agent_contract',
    observability: 'cross_file',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'llm_node uses self._session.llm instead of ctx.agent.llm; ctx.agent.llm attribute is defined outside the slice.',
  },
  'holdout-03': {
    domain: 'general',
    observability: 'cross_file',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Pydantic FieldInfo._original_assignment reference chain causing deepcopy RecursionError; framework-internal attribute.',
  },
  'holdout-04': {
    domain: 'agent_contract',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Structured output parser calls json.loads on concatenated text blocks without last-block fallback; locally visible but absent from 04-tool-calling.md.',
  },
  'holdout-05': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'RFC 6570 URI template multi-variable comma encoding/matching bug; protocol string-template bug.',
  },
  'holdout-06': {
    domain: 'agent_contract',
    observability: 'cross_file',
    knowledgeCoverage: 'partial',
    playbookEvidence: '16-mcp-and-tool-ecosystem.md:L15,L137 (MCP connect/discover handshake lifecycle ordering)',
    note: 'Client.connect runs discover probe before awaiting extensionStateOf(this)?.ready; extension initialization lives outside the slice.',
  },
  'holdout-07': {
    domain: 'general',
    observability: 'cross_file',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'OpenAI SDK recovery probe secondary billing rejection handling; SDK-internal recovery state machine.',
  },
  'holdout-08': {
    domain: 'general',
    observability: 'external',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'PersonTurnContext omitted legacy read/aread method aliases expected by external callers not present in the file.',
  },
  'holdout-09': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'partial',
    playbookEvidence: '14-concurrency.md:L30,L141 (cancellation propagation hygiene)',
    note: '__aexit__ swallows all asyncio.CancelledError via bare `except asyncio.CancelledError: pass`, masking outer task cancellation.',
  },
  'holdout-10': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'anyio open_process converts PathLike to str instead of [str], routing into subprocess_shell; Python os.fspath dispatch bug.',
  },
  'holdout-11': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'redis-py loads mTLS client cert only inside `if self.verify_tls:`; TLS/SSL setup bug.',
  },
  'holdout-12': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'RESP serializer uses len(memoryview) instead of nbytes for non-byte formats; Python buffer protocol quirk.',
  },
  'holdout-13': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Celery status CLI omits return after --json output and reads kwargs.get("quiet") instead of ctx.obj.quiet; Click CLI bug.',
  },
  'holdout-14': {
    domain: 'agent_contract',
    observability: 'external',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'default_retry_on omits httpx2.HTTPStatusError; impossible to infer without external repo dependency knowledge that httpx2 is used.',
  },
  'holdout-15': {
    domain: 'general',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'Python typing.Self unwrapping inside nested Annotated/Union aliases; Python typing introspection edge case.',
  },
  'holdout-16': {
    domain: 'agent_contract',
    observability: 'cross_file',
    knowledgeCoverage: 'partial',
    playbookEvidence: '08-multi-agent.md:L9,L165 (subagent internal state/tool logs must be isolated from caller/user views)',
    note: 'check_for_final_output_from_tools passes FunctionToolResult with internal agent_run_result resume state; resume-state contract lives in another module.',
  },
  'holdout-17': {
    domain: 'agent_contract',
    observability: 'local',
    knowledgeCoverage: 'absent',
    playbookEvidence: null,
    note: 'PermissionResultDeny sends empty/whitespace message instead of default denial text; minor protocol fallback UX.',
  },
  'holdout-18': {
    domain: 'agent_contract',
    observability: 'external',
    knowledgeCoverage: 'partial',
    playbookEvidence: '15-reliability.md:L23, 17-security-and-guardrails.md:L112 (sandbox/approval allow-deny completeness)',
    note: 'UNGATED_FEATURES omits new Codex runtime feature flag unified_exec_tty; requires external knowledge of Codex CLI feature flags.',
  },
  'holdout-19': {
    domain: 'agent_contract',
    observability: 'external',
    knowledgeCoverage: 'partial',
    playbookEvidence: '01-context-engineering.md:L197, 13-cost-optimization.md:L15 (strip ephemeral cache_control markers cleanly across turns/compaction)',
    note: '_native_prefix leaves one-shot iterators via ResponseInputParam and keeps cache_control markers; requires external OpenAI/Anthropic payload schema internals.',
  },
  'holdout-20': {
    domain: 'agent_contract',
    observability: 'cross_file',
    knowledgeCoverage: 'exact',
    playbookEvidence: '17-security-and-guardrails.md:L20,L113 (multi-endpoint guardrail extraction parity; no silent bypass across endpoints/hooks)',
    note: 'Model Armor logging_only hook uses divergent extraction from pre_call/post_call, but async_logging_hook is outside the provided before_slices.',
  },
};

function computeSlotMetrics(score, results) {
  const resMap = new Map(results.map((r) => [`${r.case_id}::${r.variant}::${r.arm}`, r]));
  const beforeRecs = score.gradedRecords.filter((r) => r.variant === 'before' && r.format_valid);

  let missed = 0;
  let missedFull3 = 0;
  let missed0 = 0;
  let missed1to2 = 0;
  let det = 0;
  let detFull3 = 0;
  let missedWith0to2Unrel = 0;
  let totalWith0to2Unrel = 0;

  for (const g of beforeRecs) {
    const raw = resMap.get(`${g.case_id}::${g.variant}::${g.arm}`);
    const nFindings = (raw?.findings || []).length;
    const nUnrel = g.unrelated_valid_count || 0;
    if (nUnrel <= 2) {
      totalWith0to2Unrel++;
      if (!g.has_gold_match) missedWith0to2Unrel++;
    }
    if (g.has_gold_match) {
      det++;
      if (nFindings >= 3) detFull3++;
    } else {
      missed++;
      if (nFindings >= 3) missedFull3++;
      else if (nFindings === 0) missed0++;
      else missed1to2++;
    }
  }
  return {
    beforeValidReviews: beforeRecs.length,
    missedCount: missed,
    detectedCount: det,
    p3SlotsFullGivenMissed: Number((missedFull3 / (missed || 1)).toFixed(4)),
    missedFull3,
    pEmptySlotGivenMissed: Number(((missed0 + missed1to2) / (missed || 1)).toFixed(4)),
    missedWithEmptySlot: missed0 + missed1to2,
    p0FindingsGivenMissed: Number((missed0 / (missed || 1)).toFixed(4)),
    missed0,
    p3SlotsFullGivenDetected: Number((detFull3 / (det || 1)).toFixed(4)),
    detFull3,
    pMissedGiven0to2Unrelated: Number((missedWith0to2Unrel / (totalWith0to2Unrel || 1)).toFixed(4)),
    missedWith0to2Unrel,
    totalWith0to2Unrel,
  };
}

function deduplicateUnrelated(packPath, keyPath) {
  const pack = JSON.parse(fs.readFileSync(packPath, 'utf8'));
  const key = JSON.parse(fs.readFileSync(keyPath, 'utf8')).mapping;
  let rawOutputs = 0;
  const uniqueCaseFn = new Set();
  const uniqueCaseVariantFn = new Set();
  for (const it of pack.items) {
    const k = key[it.blind_id];
    for (const f of it.findings || []) {
      if (f.grade?.label === 'unrelated_valid') {
        rawOutputs++;
        const fn = String(f.sanitized?.function || '').toLowerCase().trim();
        uniqueCaseFn.add(`${k.case_id}::${fn}`);
        uniqueCaseVariantFn.add(`${k.case_id}::${k.variant}::${fn}`);
      }
    }
  }
  return { rawOutputs, uniqueCaseVariantFn: uniqueCaseVariantFn.size, uniqueCaseFn: uniqueCaseFn.size };
}

export function runPhase0Audit() {
  const manifest = readJsonl(path.join(ROOT_DIR, 'evals', 'review', 'manifest.jsonl')).filter(
    (m) => m.status === 'selected' && (m.stage === 'main' || m.stage === 'holdout')
  );
  const gold = readJsonl(path.join(ROOT_DIR, 'evals', 'review', 'gold.jsonl'));
  const goldById = new Map(gold.map((g) => [g.id, g]));

  const mainScore = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'evals/review/runs/main_v1/score_report.json'), 'utf8'));
  const holdScore = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'evals/review/runs/holdout_v1/score_report.json'), 'utf8'));
  const mainRes = readJsonl(path.join(ROOT_DIR, 'evals/review/runs/main_v1/results.jsonl'));
  const holdRes = readJsonl(path.join(ROOT_DIR, 'evals/review/runs/holdout_v1/results.jsonl'));

  const slotMain = computeSlotMetrics(mainScore, mainRes);
  const slotHold = computeSlotMetrics(holdScore, holdRes);
  const combinedMissed = slotMain.missedCount + slotHold.missedCount;
  const combinedMissedFull3 = slotMain.missedFull3 + slotHold.missedFull3;
  const combinedMissedEmpty = slotMain.missedWithEmptySlot + slotHold.missedWithEmptySlot;

  const unrelMain = deduplicateUnrelated(
    path.join(ROOT_DIR, 'evals/review/runs/main_v1/blind_judged_pack.json'),
    path.join(ROOT_DIR, 'evals/review/runs/main_v1/blind_key.sealed.json')
  );
  const unrelHold = deduplicateUnrelated(
    path.join(ROOT_DIR, 'evals/review/runs/holdout_v1/blind_judged_pack.json'),
    path.join(ROOT_DIR, 'evals/review/runs/holdout_v1/blind_key.sealed.json')
  );

  const detLookup = (score, cid, arm) =>
    score.gradedRecords.find((r) => r.case_id === cid && r.variant === 'before' && r.arm === arm);

  let fullFileCount = 0;
  let slicedFileCount = 0;
  const cases = [];

  for (const m of manifest) {
    const f = m.files[0];
    const safe = f.path.replace(/[\\/]/g, '__');
    const cachePath = path.join(ROOT_DIR, 'evals/review/.cache', m.id, 'before', safe);
    const totalLines = fs.existsSync(cachePath) ? fs.readFileSync(cachePath, 'utf8').split(/\r?\n/).length : 0;
    const slices = f.before_slices || [[f.before_start_line || 1, f.before_end_line || totalLines]];
    let shownLines = 0;
    for (const [s, e] of slices) {
      shownLines += Math.max(0, Math.min(totalLines, Number(e) || totalLines) - Math.max(1, Number(s) || 1) + 1);
    }
    const isFullFile = shownLines >= totalLines - 1;
    if (isFullFile) fullFileCount++;
    else slicedFileCount++;

    const g = goldById.get(m.id);
    const audit = PHASE0_THREE_AXIS_AUDIT[m.id];
    const score = m.stage === 'main' ? mainScore : holdScore;
    const armC = m.stage === 'main' ? 'C' : 'C_after';
    const rA = detLookup(score, m.id, 'A');
    const rC = detLookup(score, m.id, armC);

    cases.push({
      id: m.id,
      stage: m.stage,
      repo: `${m.repo}#${m.pr_number}`,
      file: f.path,
      function: g.function,
      totalLines,
      shownLines,
      sliceRatio: Number((shownLines / (totalLines || 1)).toFixed(4)),
      isFullFile,
      detectedA: Boolean(rA?.has_gold_match),
      detectedC: Boolean(rC?.has_gold_match),
      routingHitC: rC?.routing_hit_any ?? null,
      domain: audit.domain,
      observability: audit.observability,
      knowledgeCoverage: audit.knowledgeCoverage,
      playbookEvidence: audit.playbookEvidence,
      note: audit.note,
    });
  }

  const countBy = (fn) => {
    const acc = {};
    for (const c of cases) {
      const k = fn(c);
      acc[k] = (acc[k] || 0) + 1;
    }
    return acc;
  };

  const trackAExactLocal = cases.filter(
    (c) => c.domain === 'agent_contract' && c.observability === 'local' && c.knowledgeCoverage === 'exact'
  );
  const trackACoveredLocal = cases.filter(
    (c) => c.observability === 'local' && (c.knowledgeCoverage === 'exact' || c.knowledgeCoverage === 'partial')
  );
  const trackACoveredCrossFile = cases.filter(
    (c) => c.domain === 'agent_contract' && c.observability === 'cross_file' && (c.knowledgeCoverage === 'exact' || c.knowledgeCoverage === 'partial')
  );

  const report = {
    generatedAt: new Date().toISOString(),
    costUsd: 0,
    scope: '40 Main + Holdout cases from Experiment 2',
    inputScopeAudit: {
      totalCases: cases.length,
      fullFileCount,
      slicedFileCount,
      note: '33/40 cases provided pre-selected hunk-neighborhood slices (partial location oracle), NOT whole files.',
    },
    slotSaturationAudit: {
      main: slotMain,
      holdout: slotHold,
      combined: {
        missedBeforeReviews: combinedMissed,
        missedFull3: combinedMissedFull3,
        p3SlotsFullGivenMissed: Number((combinedMissedFull3 / combinedMissed).toFixed(4)),
        missedWithEmptySlot: combinedMissedEmpty,
        pEmptySlotGivenMissed: Number((combinedMissedEmpty / combinedMissed).toFixed(4)),
        conclusion:
          'Evidence does not support 3-slot-cap saturation as the primary failure cause: 86.4% (89/103) of missed pre-fix reviews still had 1-3 empty finding slots (though slot saturation occurred in 13.6% and attention-crowding cannot be ruled out by slot counts alone).',
      },
    },
    unrelatedValidAudit: {
      main: unrelMain,
      holdout: unrelHold,
      combinedRawOutputs: unrelMain.rawOutputs + unrelHold.rawOutputs,
      combinedUniqueCaseFn: unrelMain.uniqueCaseFn + unrelHold.uniqueCaseFn,
      note: '351 raw outputs collapse to 107 unique (case, function) pairs repeated across arms and before/after variants, and represent judge-labeled "plausible concerns" rather than verified bugs.',
    },
    threeAxisSummary: {
      byDomain: countBy((c) => c.domain),
      byObservability: countBy((c) => c.observability),
      byKnowledgeCoverage: countBy((c) => c.knowledgeCoverage),
      byDomainAndObs: countBy((c) => `${c.domain} | ${c.observability}`),
      byCoverageAndObs: countBy((c) => `${c.knowledgeCoverage} | ${c.observability}`),
    },
    phase1DiagnosticCandidates: {
      exactAndLocal: trackAExactLocal.map((c) => c.id),
      coveredAndLocal: trackACoveredLocal.map((c) => c.id),
      coveredAndCrossFileNeeds1Hop: trackACoveredCrossFile.map((c) => c.id),
    },
    cases,
  };

  const outDir = path.join(ROOT_DIR, 'evals', 'review_v3');
  ensureDir(outDir);
  writeJson(path.join(outDir, 'phase0_audit.json'), report);

  const md = [
    '# Phase 0 — $0 Post-Mortem & 3-Axis Audit of Experiment 2 (40 Cases)',
    '',
    '> **API Cost:** `$0.00` (100% local deterministic analysis of existing `main_v1` & `holdout_v1` artifacts + manual playbook evidence mapping)',
    '',
    '## 1. Input Scope Reality Check (`before_slices`)',
    `- **Full files:** \`${fullFileCount} / 40\` (\`${((fullFileCount / 40) * 100).toFixed(1)}%\`)`,
    `- **Pre-selected slices:** \`${slicedFileCount} / 40\` (\`${((slicedFileCount / 40) * 100).toFixed(1)}%\`, range \`2%–71%\` of file lines)`,
    '- **Implication:** Experiment 2 was **NOT** pure whole-file review; 33/40 cases already gave partial hunk-neighborhood localization. Experiment 3 must use **Introducing PR Diffs** (or explicitly separate `Snapshot Audit` vs `Oracle Localization`).',
    '',
    '## 2. Slot-Cap Saturation Check (`$0`) — Not Supported as Primary Failure Cause',
    '| Metric (Pre-Fix `before`, format-valid) | Main v1 (`n=58`) | Holdout v1 (`n=58`) | Combined (`n=116`) |',
    '|---|---:|---:|---:|',
    `| \`P(3 slots full \\| gold missed)\` | \`${slotMain.missedFull3}/${slotMain.missedCount}\` (\`${(slotMain.p3SlotsFullGivenMissed * 100).toFixed(1)}%\`) | \`${slotHold.missedFull3}/${slotHold.missedCount}\` (\`${(slotHold.p3SlotsFullGivenMissed * 100).toFixed(1)}%\`) | **\`${combinedMissedFull3}/${combinedMissed}\` (\`${(report.slotSaturationAudit.combined.p3SlotsFullGivenMissed * 100).toFixed(1)}%\`)** |`,
    `| \`P(empty slot left \\| gold missed)\` | \`${slotMain.missedWithEmptySlot}/${slotMain.missedCount}\` (\`${(slotMain.pEmptySlotGivenMissed * 100).toFixed(1)}%\`) | \`${slotHold.missedWithEmptySlot}/${slotHold.missedCount}\` (\`${(slotHold.pEmptySlotGivenMissed * 100).toFixed(1)}%\`) | **\`${combinedMissedEmpty}/${combinedMissed}\` (\`${(report.slotSaturationAudit.combined.pEmptySlotGivenMissed * 100).toFixed(1)}%\`)** |`,
    `| \`P(0 findings \\| gold missed)\` | \`${slotMain.missed0}/${slotMain.missedCount}\` (\`${(slotMain.p0FindingsGivenMissed * 100).toFixed(1)}%\`) | \`${slotHold.missed0}/${slotHold.missedCount}\` (\`${(slotHold.p0FindingsGivenMissed * 100).toFixed(1)}%\`) | \`${slotMain.missed0 + slotHold.missed0}/${combinedMissed}\` |`,
    `| \`unrelated_valid\` raw → unique \`(case, fn)\` | \`${unrelMain.rawOutputs} → ${unrelMain.uniqueCaseFn}\` | \`${unrelHold.rawOutputs} → ${unrelHold.uniqueCaseFn}\` | **\`${report.unrelatedValidAudit.combinedRawOutputs} → ${report.unrelatedValidAudit.combinedUniqueCaseFn}\`** |`,
    '',
    '- **Conclusion:** `86.4%` (`89/103`) of missed pre-fix reviews still had **1–3 empty slots** left. These counts **do not support 3-slot-cap saturation as the primary cause of missed defects** (while noting that 3 slots filled in `13.6%` of misses and slot counts alone cannot rule out attention-crowding).',
    '',
    '## 3. Three-Axis Breakdown (`Domain × Observability × Knowledge Coverage`)',
    `- **By Domain:** \`agent_contract = ${report.threeAxisSummary.byDomain.agent_contract || 0}\` · \`general = ${report.threeAxisSummary.byDomain.general || 0}\``,
    `- **By Observability:** \`local = ${report.threeAxisSummary.byObservability.local || 0}\` · \`cross_file = ${report.threeAxisSummary.byObservability.cross_file || 0}\` · \`external = ${report.threeAxisSummary.byObservability.external || 0}\``,
    `- **By Playbook Rule Coverage:** \`exact = ${report.threeAxisSummary.byKnowledgeCoverage.exact || 0}\` · \`partial = ${report.threeAxisSummary.byKnowledgeCoverage.partial || 0}\` · \`absent = ${report.threeAxisSummary.byKnowledgeCoverage.absent || 0}\``,
    '',
    '### Critical Phase 0 Finding',
    `- **\`${report.threeAxisSummary.byKnowledgeCoverage.absent || 0} / 40 (${(((report.threeAxisSummary.byKnowledgeCoverage.absent || 0) / 40) * 100).toFixed(1)}%)\`** had **\`Knowledge Coverage = absent\`** (no matching rule existed in our 19 playbooks at all).`,
    `- **\`${cases.filter((c) => c.observability !== 'local' && c.knowledgeCoverage !== 'absent').length} / 40 (${((cases.filter((c) => c.observability !== 'local' && c.knowledgeCoverage !== 'absent').length / 40) * 100).toFixed(1)}%)\`** had \`exact\`/\`partial\` playbook coverage BUT **\`Observability = cross_file / external\`** — the single-file slice omitted the caller/consumer code needed to prove the violation!`,
    `- **Only \`${trackACoveredLocal.length} / 40 (${((trackACoveredLocal.length / 40) * 100).toFixed(1)}%)\`** (\`${trackACoveredLocal.map((c) => c.id).join(', ')}\`, of which **only \`${trackAExactLocal.length}\`** — \`${trackAExactLocal.map((c) => c.id).join(', ')}\` — were \`exact + local\`) actually had BOTH local provability AND playbook coverage!`,
    '',
    '## 4. Complete 40-Case Evidence Table',
    '',
    '| ID | Repo | Input | A / C | Domain | Observability | Coverage | Playbook Evidence |',
    '|---|---|---|---:|---|---|---|---|',
    ...cases.map(
      (c) =>
        `| \`${c.id}\` | \`${c.repo}\` | ${c.isFullFile ? 'FULL' : `${Math.round(c.sliceRatio * 100)}%`} | ${c.detectedA ? 'O' : 'X'}/${c.detectedC ? 'O' : 'X'} | \`${c.domain}\` | \`${c.observability}\` | \`${c.knowledgeCoverage}\` | ${c.playbookEvidence || '—'} |`
    ),
    '',
  ].join('\n');

  fs.writeFileSync(path.join(outDir, 'phase0_audit.md'), md, 'utf8');
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const r = runPhase0Audit();
  console.log(JSON.stringify({
    inputScopeAudit: r.inputScopeAudit,
    slotSaturationCombined: r.slotSaturationAudit.combined,
    unrelatedValid: r.unrelatedValidAudit,
    threeAxisSummary: r.threeAxisSummary,
    phase1DiagnosticCandidates: r.phase1DiagnosticCandidates,
  }, null, 2));
}
