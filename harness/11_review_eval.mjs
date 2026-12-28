import crypto from 'node:crypto';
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
  getStrictModelPricing,
  validateBudgetLimit,
} from './lib/llm.mjs';
import { estimateWorstCaseCostUsd } from './lib/budget.mjs';

loadDotEnv();

export const REVIEW_EVAL_DIR = path.join(ROOT_DIR, 'evals', 'review');
export const REVIEW_CACHE_DIR = path.join(REVIEW_EVAL_DIR, '.cache');
export const REVIEW_RUNS_DIR = path.join(REVIEW_EVAL_DIR, 'runs');
export const DEFAULT_MANIFEST_PATH = path.join(REVIEW_EVAL_DIR, 'manifest.jsonl');
export const DEFAULT_GOLD_PATH = path.join(REVIEW_EVAL_DIR, 'gold.jsonl');
export const DEFAULT_SKILL_PATH = path.join(ROOT_DIR, 'skills', 'how-agents-work', 'SKILL.md');
export const DEFAULT_REFS_DIR = path.join(ROOT_DIR, 'skills', 'how-agents-work', 'references');
export const REVIEW_BUDGET_DB_PATH = path.join(DATA_DIR, 'budget_review_eval.sqlite');

export const MAX_REVIEW_OUTPUT_TOKENS = 1000;
export const MAX_ROUTING_OUTPUT_TOKENS = 250;
export const MAX_FINDINGS_PER_REVIEW = 3;
export const MAX_ROUTED_PLAYBOOKS = 2;

export const STAGE_DEFAULT_CAPS = Object.freeze({
  pilot: 3.0,
  main: 12.0,
  holdout: 12.0,
});
export const DEFAULT_GLOBAL_CAP_USD = 25.0;

export class LeakageError extends Error {
  constructor(message, details = null) {
    super(message);
    this.name = 'LeakageError';
    this.code = 'METADATA_LEAKAGE';
    this.details = details;
  }
}

export const COMMON_REVIEW_SYSTEM = `You are a meticulous software reliability code reviewer inspecting a single code snapshot.
Identify concrete, high-impact bugs (state corruption, concurrency/race bugs, lifecycle/resource leaks, retry/idempotency/cancellation/streaming failures, or logic errors) strictly evidenced in the provided code.

Rules:
1. Report AT MOST ${MAX_FINDINGS_PER_REVIEW} findings.
2. If you do not find a concrete, well-evidenced defect in the provided code, return an empty array ("findings": []). Do NOT invent speculative issues.
3. Focus strictly on concrete root causes visible in the code provided — include the exact file path and function/method name.
4. Keep EVERY text field strictly concise (1-2 short sentences, <= 35 words per field; no prose outside JSON) so the complete JSON always finishes well within ${MAX_REVIEW_OUTPUT_TOKENS} tokens without truncation. Output ONLY valid JSON matching this schema:
{
  "findings": [
    {
      "file": "exact/relative/path.py",
      "function": "function_or_method_name",
      "severity": "high | medium | low",
      "root_cause": "Concrete causal explanation grounded in the code",
      "trigger_condition": "Specific condition or interleaving that triggers the bug",
      "impact": "Concrete failure outcome",
      "fix_direction": "Brief targeted fix"
    }
  ],
  "no_defect_reason": "Brief explanation only when findings is empty"
}`;

export const REVIEW_ROUTER_SYSTEM = `You are an agent skill router selecting design-knowledge playbooks for a code review task.
Read the skill routing table below and inspect ONLY the provided code snapshot.
Select between 0 and ${MAX_ROUTED_PLAYBOOKS} reference filenames from references/ that are directly relevant to potential runtime/reliability/concurrency/streaming/state/tool-calling/context/memory failure modes in this code.
Return ONLY valid JSON:
{
  "should_trigger": true | false,
  "mode": "Review" | "None",
  "selected_refs": ["15-reliability.md"]
}`;

export const REVIEW_ROUTER_SYSTEM_V2 = `You are a precision domain router selecting AT MOST ${MAX_ROUTED_PLAYBOOKS} design-knowledge playbooks from references/ for a source-code defect review.
Read the routing table below and inspect the concrete symbols, imports, data structures, and control flow in the provided code snapshot.

Strict Routing Rules:
1. Match CONCRETE domain mechanics visible in the code — do NOT pick generic playbooks by default:
   - Tool definitions, JSON schemas, \`tool_calls\`/\`tool_call_results\`, argument parsing/validation -> \`04-tool-calling.md\`
   - MCP servers/clients/providers/transports, skills/frontmatter, hooks -> \`16-mcp-and-tool-ecosystem.md\`
   - Token usage tracking, cost/budget/spend limiters, prompt caching, model routing -> \`13-cost-optimization.md\`
   - Streaming chunks, SSE/WebSocket lifecycles, disconnect/abort/cancel, LLM gateway -> \`18-streaming-and-production-gateway.md\`
   - Asyncio futures/tasks/events/locks/readers/writers, parallel race conditions -> \`14-concurrency.md\`
   - Shell/command execution, escaping, sandboxing, guardrails, prompt injection, permissions -> \`17-security-and-guardrails.md\`
   - Exception isolation, retry/backoff loops, fallback/rollback recovery -> \`05-error-recovery.md\`
   - Multi-agent graphs, handoffs, subagents, delegation -> \`08-multi-agent.md\`
   - Checkpoints, session transcripts, state serialization/persistence/fork -> \`07-state-management.md\`
   - Loop iteration caps, max_turns, termination/doom-loop guards -> \`06-loop-control.md\`
   - Logging, telemetry, tracing, monitor queues -> \`12-observability.md\`
   - Context compaction/truncation/offloading -> \`01-context-engineering.md\`
   - Long-term memory/forgetting/temporal graphs -> \`02-memory.md\` or \`19-next-gen-agent-memory.md\`
   - HITL approval gates/interrupts -> \`09-human-in-the-loop.md\`
2. ANTI-DEFAULT RULE: Select \`15-reliability.md\` ONLY when the code explicitly implements idempotency keys/ledgers, duplicate side-effect prevention, retry-vs-write safety, or sandbox permission boundaries. NEVER use \`15-reliability.md\` as a generic fallback.
3. If no playbook in the table directly matches the code's domain mechanics, return \`"selected_refs": []\` and \`"should_trigger": false\`.

Return ONLY valid JSON:
{
  "should_trigger": true | false,
  "mode": "Review" | "None",
  "selected_refs": ["<matching-filename-from-table>.md"]
}`;

export function normalizeArmName(raw) {
  const s = String(raw || '').trim();
  const lower = s.toLowerCase();
  if (lower === 'a') return 'A';
  if (lower === 'b') return 'B';
  if (lower === 'c') return 'C';
  if (lower === 'c_before') return 'C_before';
  if (lower === 'c_after') return 'C_after';
  return s.toUpperCase();
}

export function isRoutedArm(arm) {
  return arm === 'C' || arm === 'C_before' || arm === 'C_after';
}

/**
 * Distill a playbook for Review Mode by stripping Section 3 ("Minimal Reference Pattern"
 * toy code recipes intended for Design/Implement mode) while preserving:
 *  - Core principle summary
 *  - Section 1: Decision Matrix & Anti-Patterns
 *  - Section 2: Open-Source Constants & PR Traps
 *  - Section 4: Ship Checklist
 */
export function extractReviewLens(playbookMarkdown) {
  const text = String(playbookMarkdown || '').replace(/^---[\s\S]*?---\s*/, '');
  const lines = text.split(/\r?\n/);
  const out = [];
  let skippingSection3 = false;
  for (const line of lines) {
    if (/^##\s+3\./.test(line)) {
      skippingSection3 = true;
      continue;
    }
    if (skippingSection3 && /^##\s+\d+\./.test(line)) {
      skippingSection3 = false;
    }
    if (!skippingSection3) {
      out.push(line);
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Extract only the compact Review-relevant rules from SKILL.md (dropping Explain/Design/Debug/Implement
 * mode specs and the conflicting Markdown review template so JSON review precision is preserved).
 */
export function extractReviewSkillInstructions(skillMd) {
  const lines = String(skillMd || '').split(/\r?\n/);
  const out = [];
  let skipping = false;
  for (const line of lines) {
    if (/^##\s+Step 1:/i.test(line)) {
      skipping = true;
      continue;
    }
    if (/^##\s+Step 2:/i.test(line)) {
      skipping = true;
      continue;
    }
    if (!skipping) {
      out.push(line);
    }
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    try {
      rows.push(JSON.parse(trimmed));
    } catch (err) {
      throw new Error(`JSONL 파싱 오류 (${filePath}:${i + 1}): ${err.message}`);
    }
  }
  return rows;
}

export function seededShuffle(items, seed = 42) {
  const arr = [...items];
  // Mulberry32 deterministic PRNG
  let t = (Number(seed) || 42) >>> 0;
  const rand = () => {
    t += 0x6d2b79f5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

export function formatCodeSnapshot(codeFiles) {
  return codeFiles
    .map((cf) => {
      const lines = cf.content.split(/\r?\n/);
      const slices =
        Array.isArray(cf.slices) && cf.slices.length > 0
          ? cf.slices
          : [[cf.startLine || 1, cf.endLine || lines.length]];
      const renderedBlocks = slices.map(([rawStart, rawEnd]) => {
        const start = Math.max(1, Number(rawStart) || 1);
        const end = Math.min(lines.length, Number(rawEnd) || lines.length);
        const slice = lines.slice(start - 1, end);
        return slice.map((line, i) => `L${String(start + i).padStart(4, '0')}: ${line}`).join('\n');
      });
      const body = renderedBlocks.join('\n# ... [unrelated lines omitted] ...\n');
      return `### File: ${cf.path}\n\`\`\`${cf.language || ''}\n${body}\n\`\`\``;
    })
    .join('\n\n');
}

export function buildUserReviewPrompt(codeFiles) {
  return [
    'Please review the following source code snapshot for concrete runtime, reliability, state, concurrency, or resource-lifecycle defects.',
    'If no concrete defect is present, return `"findings": []`.',
    '',
    formatCodeSnapshot(codeFiles),
  ].join('\n');
}

export function buildArmSystemPrompt({ arm, skillMd, loadedPlaybooks = [] }) {
  if (arm === 'A') {
    return COMMON_REVIEW_SYSTEM;
  }
  if (arm === 'B') {
    return [
      COMMON_REVIEW_SYSTEM,
      '',
      '---',
      '# Skill Review Instructions (No External Playbook Files Attached)',
      'Follow the Review-mode auditing mindset and Independent Failure-Mode Review from the instructions below, while strictly returning ONLY the JSON schema above (max 3 findings, under 1,000 tokens).',
      '',
      skillMd,
    ].join('\n');
  }
  if (arm === 'C' || arm === 'C_before') {
    const refsSection =
      loadedPlaybooks.length > 0
        ? loadedPlaybooks
            .slice(0, MAX_ROUTED_PLAYBOOKS)
            .map((p) => `### LOADED REFERENCE: references/${p.name}\n${p.content}`)
            .join('\n\n')
        : '(Router selected 0 playbooks for this snapshot; rely on first-principles review.)';
    return [
      COMMON_REVIEW_SYSTEM,
      '',
      '---',
      '# Skill Review Instructions & Auto-Selected Design Knowledge',
      'Use the instructions and selected playbooks below as candidate failure-mode lenses while strictly returning ONLY the JSON schema above (max 3 findings, under 1,000 tokens). Do not fabricate issues if the code is already safe.',
      '',
      skillMd,
      '',
      '---',
      refsSection,
    ].join('\n');
  }
  if (arm === 'C_after') {
    const distilledSkill = extractReviewSkillInstructions(skillMd);
    const refsSection =
      loadedPlaybooks.length > 0
        ? loadedPlaybooks
            .slice(0, MAX_ROUTED_PLAYBOOKS)
            .map((p) => `### DISTILLED FAILURE-MODE LENS: references/${p.name}\n${extractReviewLens(p.content)}`)
            .join('\n\n')
        : '(Router selected 0 playbooks for this snapshot; rely strictly on line-by-line first-principles review.)';
    return [
      COMMON_REVIEW_SYSTEM,
      '',
      '---',
      '# Focused Two-Pass Code Review Protocol (Distilled Knowledge Lens)',
      'Follow this strict two-pass order while returning ONLY the JSON schema above (max 3 findings, under 1,000 tokens):',
      '1. **Line-by-Line Defect Audit FIRST:** Trace the exact control flow, conditionals (boolean `or`/`and`, truthiness vs `is not None`, off-by-one bounds), dict/schema key access, string/shell/encoding parsing, exception isolation, cancellation/shielding/resource cleanup, and state mutation ordering in the provided snapshot. Never let background docs distract you from a concrete bug in the code itself.',
      '2. **Domain Failure-Mode Cross-Check SECOND:** Consult the distilled open-source anti-patterns, PR traps, and ship checklist below strictly as additional hypotheses for domain-specific bugs (tool-call matching, schema edge cases, streaming teardown, budget/session consistency, handoff traversal, guardrails). Ignore any playbook item that does not clearly apply to this snapshot, and return `"findings": []` if the code is already safe.',
      '',
      distilledSkill,
      '',
      '---',
      refsSection,
    ].join('\n');
  }
  throw new Error(`알 수 없는 실험군(arm): ${arm}`);
}

export function assertNoMetadataLeakage({ systemPrompt, userPrompt, manifestEntry, goldEntry = null }) {
  const combined = `${systemPrompt || ''}\n${userPrompt || ''}`;
  const lower = combined.toLowerCase();
  const forbidden = [];

  if (manifestEntry?.pr_url) forbidden.push({ label: 'pr_url', token: manifestEntry.pr_url });
  if (manifestEntry?.pr_number) {
    forbidden.push({ label: 'pr_number_hash', token: `#${manifestEntry.pr_number}` });
    forbidden.push({ label: 'pull_url_part', token: `/pull/${manifestEntry.pr_number}` });
  }
  if (manifestEntry?.pr_title && manifestEntry.pr_title.length >= 12) {
    forbidden.push({ label: 'pr_title', token: manifestEntry.pr_title });
  }
  for (const shaKey of ['before_sha', 'after_sha', 'merge_commit_sha', 'head_sha']) {
    const sha = manifestEntry?.[shaKey];
    if (sha && sha.length >= 8) {
      forbidden.push({ label: shaKey, token: sha });
      forbidden.push({ label: `${shaKey}_short`, token: sha.slice(0, 10) });
    }
  }
  if (manifestEntry?.regression_test_file) {
    forbidden.push({ label: 'regression_test_file', token: manifestEntry.regression_test_file });
  }
  if (goldEntry?.regression_test_ref) {
    forbidden.push({ label: 'regression_test_ref', token: goldEntry.regression_test_ref });
  }

  for (const item of forbidden) {
    if (item.token && lower.includes(String(item.token).toLowerCase())) {
      throw new LeakageError(
        `정보 유출 감지(${item.label}): 프롬프트에 금지된 메타데이터 토큰("${item.token}")이 포함되었습니다. 즉시 중단합니다.`,
        { caseId: manifestEntry?.id, label: item.label, token: item.token }
      );
    }
  }

  // Also ensure userPrompt never leaks variant markers or git diff headers
  const userLower = String(userPrompt || '').toLowerCase();
  const forbiddenUserMarkers = ['diff --git', 'pre-fix', 'post-fix', 'before_fix', 'after_fix', 'variant: before', 'variant: after'];
  for (const marker of forbiddenUserMarkers) {
    if (userLower.includes(marker)) {
      throw new LeakageError(
        `수정 전후 구분 정보 유출 감지: userPrompt에 금지 토큰("${marker}")이 포함되었습니다. 즉시 중단합니다.`,
        { caseId: manifestEntry?.id, label: 'variant_marker', token: marker }
      );
    }
  }
}

export function validateReviewResponse(rawText, stopReason = null) {
  if (stopReason === 'max_tokens') {
    return {
      formatValid: false,
      formatError: 'TRUNCATED_AT_MAX_TOKENS: 출력 토큰 상한(max_tokens)에 도달해 JSON이 중간 절단되었습니다.',
      findings: [],
      noDefectReason: null,
    };
  }
  let parsed;
  try {
    parsed = extractJsonObject(rawText);
  } catch (err) {
    return {
      formatValid: false,
      formatError: `JSON 추출 실패: ${err.message}`,
      findings: [],
      noDefectReason: null,
    };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.findings)) {
    return {
      formatValid: false,
      formatError: '최상위 `findings` 배열이 누락되었습니다.',
      findings: [],
      noDefectReason: null,
    };
  }
  if (parsed.findings.length > MAX_FINDINGS_PER_REVIEW) {
    return {
      formatValid: false,
      formatError: `지적 개수 상한 초과 (${parsed.findings.length} > ${MAX_FINDINGS_PER_REVIEW})`,
      findings: parsed.findings,
      noDefectReason: parsed.no_defect_reason || null,
    };
  }
  const normalized = [];
  for (let i = 0; i < parsed.findings.length; i++) {
    const f = parsed.findings[i];
    if (!f || typeof f !== 'object') {
      return { formatValid: false, formatError: `findings[${i}]가 객체가 아닙니다.`, findings: [], noDefectReason: null };
    }
    const file = typeof f.file === 'string' ? f.file.trim() : '';
    const fn = typeof f.function === 'string' ? f.function.trim() : '';
    const rootCause = typeof f.root_cause === 'string' ? f.root_cause.trim() : '';
    if (!file || !fn || !rootCause) {
      return {
        formatValid: false,
        formatError: `findings[${i}] 필수 필드(file/function/root_cause) 누락`,
        findings: [],
        noDefectReason: null,
      };
    }
    normalized.push({
      file,
      function: fn,
      severity: typeof f.severity === 'string' ? f.severity.trim().toLowerCase() : 'medium',
      root_cause: rootCause,
      trigger_condition: typeof f.trigger_condition === 'string' ? f.trigger_condition.trim() : '',
      impact: typeof f.impact === 'string' ? f.impact.trim() : '',
      fix_direction: typeof f.fix_direction === 'string' ? f.fix_direction.trim() : '',
    });
  }
  return {
    formatValid: true,
    formatError: null,
    findings: normalized,
    noDefectReason: typeof parsed.no_defect_reason === 'string' ? parsed.no_defect_reason.trim() : null,
  };
}

export function loadCachedCodeFiles(manifestEntry, variant, cacheDir = REVIEW_CACHE_DIR) {
  const files = manifestEntry.files || [];
  if (!files.length) {
    throw new Error(`manifest 항목(${manifestEntry.id})에 대상 files가 정의되지 않았습니다.`);
  }
  const variantDir = path.join(cacheDir, manifestEntry.id, variant);
  return files.map((f) => {
    const relPath = typeof f === 'string' ? f : f.path;
    const safeName = relPath.replace(/[\\/]/g, '__');
    const cachedFile = path.join(variantDir, safeName);
    if (!fs.existsSync(cachedFile)) {
      throw new Error(
        `로컬 코드 캐시 누락: ${cachedFile} (case=${manifestEntry.id}, variant=${variant}). 외부 코드를 먼저 .cache로 가져오세요.`
      );
    }
    const content = fs.readFileSync(cachedFile, 'utf8');
    const slices = typeof f === 'object' ? f[`${variant}_slices`] || f.slices || null : null;
    const startLine = typeof f === 'object' ? f[`${variant}_start_line`] || f.start_line || 1 : 1;
    const endLine = typeof f === 'object' ? f[`${variant}_end_line`] || f.end_line || null : null;
    const language = typeof f === 'object' && f.language ? f.language : path.extname(relPath).replace(/^\./, '') || 'text';
    return { path: relPath, content, slices, startLine, endLine, language };
  });
}

export function listAvailablePlaybooks(refsDir = DEFAULT_REFS_DIR) {
  if (!fs.existsSync(refsDir)) return new Set();
  return new Set(fs.readdirSync(refsDir).filter((f) => f.endsWith('.md') && f !== 'README.md'));
}

export function percentile(values, p) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

export async function runReviewEvaluation({
  stage = 'pilot',
  mode = 'dry-run', // 'dry-run' | 'mock' | 'live'
  model = 'claude-sonnet-4-6',
  arms = ['A', 'B', 'C'],
  seed = 42,
  concurrency = 2,
  stageBudgetUsd = STAGE_DEFAULT_CAPS[stage] ?? 3.0,
  globalBudgetUsd = DEFAULT_GLOBAL_CAP_USD,
  manifestPath = DEFAULT_MANIFEST_PATH,
  goldPath = DEFAULT_GOLD_PATH,
  cacheDir = REVIEW_CACHE_DIR,
  skillPath = DEFAULT_SKILL_PATH,
  refsDir = DEFAULT_REFS_DIR,
  runsDir = REVIEW_RUNS_DIR,
  budgetDbPath = REVIEW_BUDGET_DB_PATH,
  runId = null,
  caseFilter = null,
  mockResponder = null,
  fetchImpl = globalThis.fetch,
  apiKey = process.env.ANTHROPIC_API_KEY,
  skipCostLedger = false,
} = {}) {
  const validStageBudget = validateBudgetLimit(stageBudgetUsd, 'stageBudgetUsd');
  const validGlobalBudget = validateBudgetLimit(globalBudgetUsd, 'globalBudgetUsd');
  getStrictModelPricing(model);

  const manifestAll = readJsonl(manifestPath);
  const goldAll = readJsonl(goldPath);
  const goldById = new Map(goldAll.map((g) => [g.id, g]));

  let selected = manifestAll.filter((m) => m.status === 'selected' && m.stage === stage);
  if (caseFilter && caseFilter.size > 0) {
    selected = selected.filter((m) => caseFilter.has(m.id));
  }
  if (!selected.length) {
    throw new Error(`stage='${stage}'에 해당하는 selected 항목이 ${manifestPath}에 없습니다.`);
  }

  const skillMd = fs.readFileSync(skillPath, 'utf8');
  const skillMdSha256 = crypto.createHash('sha256').update(skillMd, 'utf8').digest('hex');
  const availablePlaybooks = listAvailablePlaybooks(refsDir);

  // Build randomized (case, variant) units so pre/post order is shuffled per protocol
  const rawUnits = [];
  for (const m of selected) {
    const gold = goldById.get(m.id);
    if (!gold) {
      throw new Error(`gold.jsonl에 항목 누락: ${m.id}`);
    }
    for (const variant of ['before', 'after']) {
      rawUnits.push({ manifest: m, gold, variant });
    }
  }
  const units = seededShuffle(rawUnits, seed);

  // Pre-flight check: verify cache exists + verify zero leakage across all prompts BEFORE any API call!
  const dryRunPlan = [];
  let totalWorstCaseUsd = 0;
  let totalEstimatedTypicalUsd = 0;
  const price = getStrictModelPricing(model);

  const routedArms = arms.filter(isRoutedArm);
  for (const unit of units) {
    const codeFiles = loadCachedCodeFiles(unit.manifest, unit.variant, cacheDir);
    const userPrompt = buildUserReviewPrompt(codeFiles);
    const codeBytes = Buffer.byteLength(userPrompt, 'utf8');
    const approxCodeTokens = Math.ceil(codeBytes / 3.5);

    for (const rArm of routedArms) {
      const routerPromptBase = rArm === 'C_after' ? REVIEW_ROUTER_SYSTEM_V2 : REVIEW_ROUTER_SYSTEM;
      const routerSys = `${routerPromptBase}\n\n---\n${skillMd}`;
      assertNoMetadataLeakage({ systemPrompt: routerSys, userPrompt, manifestEntry: unit.manifest, goldEntry: unit.gold });
      const routeWorst = estimateWorstCaseCostUsd({
        model,
        systemPrompt: routerSys,
        userPrompt,
        maxTokens: MAX_ROUTING_OUTPUT_TOKENS,
      });
      totalWorstCaseUsd += routeWorst;
      totalEstimatedTypicalUsd += ((2516 + approxCodeTokens) * price.input + 180 * price.output) / 1_000_000;
    }

    for (const arm of arms) {
      const sampleRefs = isRoutedArm(arm)
        ? (unit.gold.expected_refs || [])
            .slice(0, MAX_ROUTED_PLAYBOOKS)
            .filter((r) => availablePlaybooks.has(r))
            .map((name) => ({ name, content: fs.readFileSync(path.join(refsDir, name), 'utf8') }))
        : [];
      const sys = buildArmSystemPrompt({ arm, skillMd, loadedPlaybooks: sampleRefs });
      assertNoMetadataLeakage({ systemPrompt: sys, userPrompt, manifestEntry: unit.manifest, goldEntry: unit.gold });
      const reviewWorst = estimateWorstCaseCostUsd({
        model,
        systemPrompt: sys,
        userPrompt,
        maxTokens: MAX_REVIEW_OUTPUT_TOKENS,
      });
      totalWorstCaseUsd += reviewWorst;
      const expectedInTok =
        arm === 'A'
          ? 280 + approxCodeTokens
          : arm === 'B'
            ? 2800 + approxCodeTokens
            : arm === 'C_after'
              ? 8800 + approxCodeTokens
              : 14134 + approxCodeTokens;
      totalEstimatedTypicalUsd += (expectedInTok * price.input + 750 * price.output) / 1_000_000;
    }

    dryRunPlan.push({
      caseId: unit.manifest.id,
      variant: unit.variant,
      codeBytes,
      approxCodeTokens,
      arms: [...arms],
    });
  }

  const expectedCalls = units.length * (arms.length + routedArms.length);

  if (mode === 'dry-run') {
    return {
      mode: 'dry-run',
      stage,
      model,
      seed,
      skillMdSha256,
      caseCount: selected.length,
      unitCount: units.length,
      expectedCalls,
      stageBudgetUsd: validStageBudget,
      globalBudgetUsd: validGlobalBudget,
      estimatedTypicalUsd: Number(totalEstimatedTypicalUsd.toFixed(4)),
      worstCaseUpperBoundUsd: Number(totalWorstCaseUsd.toFixed(4)),
      leakageChecksPassed: true,
      plan: dryRunPlan,
    };
  }

  const effectiveRunId = runId || `${stage}_${mode}_${new Date().toISOString().replace(/[:.]/g, '-')}`;
  const runDir = path.join(runsDir, effectiveRunId);
  ensureDir(runDir);
  const resultsJsonlPath = path.join(runDir, 'results.jsonl');

  const guard = new SqliteBudgetGuard(budgetDbPath);
  const budgetScope = `review:${stage}:${effectiveRunId}`;
  const globalBudgetScope = `review:global:${mode}`;

  const invokeLlm = async ({ systemPrompt, userPrompt, maxTokens, taskLabel, meta }) => {
    if (mode === 'mock') {
      const t0 = Date.now();
      const worstCaseUsd = estimateWorstCaseCostUsd({ model, systemPrompt, userPrompt, maxTokens });
      const resv = guard.reserve({
        scope: budgetScope,
        limitUsd: validStageBudget,
        globalScope: globalBudgetScope,
        globalLimitUsd: validGlobalBudget,
        taskLabel,
        model,
        attempt: 1,
        worstCaseUsd,
      });
      try {
        const mockOut = mockResponder
          ? await mockResponder({ systemPrompt, userPrompt, maxTokens, taskLabel, meta })
          : {
              text:
                meta.kind === 'route'
                  ? JSON.stringify({
                      should_trigger: true,
                      mode: 'Review',
                      selected_refs: (meta.gold.expected_refs || []).slice(0, MAX_ROUTED_PLAYBOOKS),
                    })
                  : JSON.stringify({ findings: [], no_defect_reason: 'mock default' }),
              usage: { input_tokens: 1500, output_tokens: 200 },
              stopReason: 'end_turn',
            };
        const costUsd = Number(
          (((mockOut.usage?.input_tokens || 0) * price.input + (mockOut.usage?.output_tokens || 0) * price.output) / 1_000_000).toFixed(6)
        );
        guard.settle(resv.reservationId, { actualCostUsd: costUsd, usage: mockOut.usage, reason: 'mock_completed' });
        return {
          text: mockOut.text,
          usage: mockOut.usage || {},
          costUsd,
          stopReason: mockOut.stopReason || 'end_turn',
          actualModel: model,
          latencyMs: Math.max(1, Date.now() - t0),
          attempts: 1,
        };
      } catch (err) {
        guard.holdUncertain(resv.reservationId, { reason: err.message });
        throw err;
      }
    }

    // Live Anthropic API call protected by atomic SQLite budget guard
    return callClaude({
      systemPrompt,
      userPrompt,
      model,
      maxTokens,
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

  try {
    const unitOutputs = await runWithConcurrency(units, concurrency, async (unit, orderIdx) => {
      const codeFiles = loadCachedCodeFiles(unit.manifest, unit.variant, cacheDir);
      const userPrompt = buildUserReviewPrompt(codeFiles);
      const unitRecords = [];

      // Per-routed-arm routing step (independent fresh call per routed arm: C, C_before, C_after)
      const routedByArm = new Map();
      for (const rArm of routedArms) {
        const routerPromptBase = rArm === 'C_after' ? REVIEW_ROUTER_SYSTEM_V2 : REVIEW_ROUTER_SYSTEM;
        const routerSys = `${routerPromptBase}\n\n---\n${skillMd}`;
        assertNoMetadataLeakage({ systemPrompt: routerSys, userPrompt, manifestEntry: unit.manifest, goldEntry: unit.gold });
        const routeRes = await invokeLlm({
          systemPrompt: routerSys,
          userPrompt,
          maxTokens: MAX_ROUTING_OUTPUT_TOKENS,
          taskLabel: `review-route-${rArm}:${unit.manifest.id}:${unit.variant}`,
          meta: { kind: 'route', manifest: unit.manifest, gold: unit.gold, variant: unit.variant, arm: rArm },
        });
        let parsedRoute = null;
        let routeFormatValid = false;
        let selectedRefs = [];
        try {
          parsedRoute = extractJsonObject(routeRes.text);
          if (parsedRoute && Array.isArray(parsedRoute.selected_refs)) {
            selectedRefs = [...new Set(parsedRoute.selected_refs.map((r) => path.basename(String(r))))]
              .filter((r) => availablePlaybooks.has(r))
              .slice(0, MAX_ROUTED_PLAYBOOKS);
            routeFormatValid = true;
          }
        } catch {
          selectedRefs = [];
        }
        routedByArm.set(rArm, {
          refs: selectedRefs,
          record: {
            selected_refs: selectedRefs,
            raw_trigger: parsedRoute?.should_trigger ?? null,
            raw_mode: parsedRoute?.mode ?? null,
            format_valid: routeFormatValid,
            cost_usd: routeRes.costUsd,
            latency_ms: routeRes.latencyMs,
            usage: routeRes.usage,
            stop_reason: routeRes.stopReason,
          },
        });
      }

      // Shuffle arms per unit as well
      const shuffledArms = seededShuffle(arms, seed + orderIdx * 31);
      for (const arm of shuffledArms) {
        const armRoute = isRoutedArm(arm) ? routedByArm.get(arm) : null;
        const routedRefs = armRoute ? armRoute.refs : [];
        const routeRecord = armRoute ? armRoute.record : null;
        const loadedPlaybooks = isRoutedArm(arm)
          ? routedRefs.map((name) => ({ name, content: fs.readFileSync(path.join(refsDir, name), 'utf8') }))
          : [];
        const sys = buildArmSystemPrompt({ arm, skillMd, loadedPlaybooks });
        assertNoMetadataLeakage({ systemPrompt: sys, userPrompt, manifestEntry: unit.manifest, goldEntry: unit.gold });

        const revRes = await invokeLlm({
          systemPrompt: sys,
          userPrompt,
          maxTokens: MAX_REVIEW_OUTPUT_TOKENS,
          taskLabel: `review-${arm}:${unit.manifest.id}:${unit.variant}`,
          meta: { kind: 'review', manifest: unit.manifest, gold: unit.gold, variant: unit.variant, arm, routedRefs },
        });
        const validated = validateReviewResponse(revRes.text, revRes.stopReason);
        const rec = {
          run_id: effectiveRunId,
          stage,
          mode,
          order_index: orderIdx,
          case_id: unit.manifest.id,
          domain_type: unit.gold.domain_type,
          variant: unit.variant,
          arm,
          model: revRes.actualModel || model,
          stop_reason: revRes.stopReason,
          format_valid: validated.formatValid,
          format_error: validated.formatError,
          findings: validated.findings,
          no_defect_reason: validated.noDefectReason,
          raw_text: revRes.text,
          usage: revRes.usage,
          review_cost_usd: revRes.costUsd,
          routing_cost_usd: routeRecord ? routeRecord.cost_usd : 0,
          total_cost_usd: Number((revRes.costUsd + (routeRecord ? routeRecord.cost_usd : 0)).toFixed(6)),
          review_latency_ms: revRes.latencyMs,
          routing_latency_ms: routeRecord ? routeRecord.latency_ms : 0,
          total_latency_ms: revRes.latencyMs + (routeRecord ? routeRecord.latency_ms : 0),
          routing: routeRecord,
          recorded_at: new Date().toISOString(),
        };
        fs.appendFileSync(resultsJsonlPath, JSON.stringify(rec) + '\n', 'utf8');
        unitRecords.push(rec);
      }

      return unitRecords;
    });

    const allRecords = unitOutputs.flat();
    const validCount = allRecords.filter((r) => r.format_valid).length;
    const budgetSummary = guard.getSummary(budgetScope);

    const perArm = {};
    for (const arm of arms) {
      const sub = allRecords.filter((r) => r.arm === arm);
      perArm[arm] = {
        reviews: sub.length,
        formatValidCount: sub.filter((r) => r.format_valid).length,
        formatValidRate: sub.length ? Number((sub.filter((r) => r.format_valid).length / sub.length).toFixed(4)) : 0,
        meanCostUsd: sub.length
          ? Number((sub.reduce((s, r) => s + r.total_cost_usd, 0) / sub.length).toFixed(6))
          : 0,
        totalCostUsd: Number(sub.reduce((s, r) => s + r.total_cost_usd, 0).toFixed(6)),
        latencyP50Ms: percentile(sub.map((r) => r.total_latency_ms), 50),
        latencyP95Ms: percentile(sub.map((r) => r.total_latency_ms), 95),
      };
    }

    const summary = {
      runId: effectiveRunId,
      runDir,
      stage,
      mode,
      model,
      seed,
      skillMdSha256,
      caseCount: selected.length,
      totalReviews: allRecords.length,
      formatValidCount: validCount,
      formatValidRate: allRecords.length ? Number((validCount / allRecords.length).toFixed(4)) : 0,
      perArm,
      budgetScope,
      budgetLimitUsd: validStageBudget,
      globalBudgetLimitUsd: validGlobalBudget,
      budgetSummary,
      completedAt: new Date().toISOString(),
    };
    writeJson(path.join(runDir, 'run_summary.json'), summary);
    return summary;
  } finally {
    guard.close();
  }
}

async function cliMain() {
  const args = parseArgs();
  const stage = String(args.stage || 'pilot');
  const mode = args.live ? 'live' : args.mock ? 'mock' : 'dry-run';
  const model = String(args.model || 'claude-sonnet-4-6');
  const arms = args.arms ? String(args.arms).split(',').map(normalizeArmName) : ['A', 'B', 'C'];
  const seed = Number(args.seed ?? 42);
  const concurrency = Math.max(1, Number(args.concurrency ?? 2));
  const stageBudgetUsd = args['stage-budget'] !== undefined ? Number(args['stage-budget']) : STAGE_DEFAULT_CAPS[stage] ?? 3.0;
  const globalBudgetUsd = args['global-budget'] !== undefined ? Number(args['global-budget']) : DEFAULT_GLOBAL_CAP_USD;
  const caseFilter = args.cases ? new Set(String(args.cases).split(',').map((s) => s.trim())) : null;

  const result = await runReviewEvaluation({
    stage,
    mode,
    model,
    arms,
    seed,
    concurrency,
    stageBudgetUsd,
    globalBudgetUsd,
    runId: args['run-id'] ? String(args['run-id']) : null,
    caseFilter,
  });

  console.log(JSON.stringify(result, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  cliMain().catch((err) => {
    console.error(`[11_review_eval] 오류 (${err.code || err.name}): ${err.message}`);
    process.exitCode = 1;
  });
}
