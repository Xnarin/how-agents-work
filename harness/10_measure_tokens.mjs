import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, ensureDir, loadDotEnv, writeJson } from './lib/env.mjs';

loadDotEnv();

const SKILL_DIR = path.join(ROOT_DIR, 'skills', 'how-agents-work');
const REFS_DIR = path.join(SKILL_DIR, 'references');
const EVALS_DIR = path.join(ROOT_DIR, 'evals');

const API_KEY = process.env.ANTHROPIC_API_KEY;
const BASE_URL = (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
const MODEL = process.env.TOKEN_COUNT_MODEL || 'claude-sonnet-4-6';

async function countTokens(text) {
  const res = await fetch(`${BASE_URL}/v1/messages/count_tokens`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: MODEL,
      messages: [{ role: 'user', content: text }],
    }),
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error(`count_tokens failed (${res.status}): ${err}`);
  }
  const data = await res.json();
  // Subtract the tiny fixed message-wrapper overhead by measuring an empty baseline separately
  return data.input_tokens;
}

async function main() {
  if (!API_KEY) throw new Error('ANTHROPIC_API_KEY not found in .env');

  const skillMdPath = path.join(SKILL_DIR, 'SKILL.md');
  const skillMd = fs.readFileSync(skillMdPath, 'utf8');
  const skillSha256 = crypto.createHash('sha256').update(skillMd, 'utf8').digest('hex');

  // Extract YAML frontmatter (what agent runtimes keep in system prompt while idle)
  const fmMatch = skillMd.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  const frontmatter = fmMatch ? fmMatch[0] : '';
  const descMatch = frontmatter.match(/^description:\s*(.+)$/m);
  const descriptionOnly = descMatch ? descMatch[1].trim() : '';

  // Measure minimal wrapper overhead with single char vs empty-ish baseline
  const baseOverhead = await countTokens('a') - 1;
  const measure = async (text) => Math.max(0, (await countTokens(text)) - baseOverhead);

  const frontmatterTokens = await measure(frontmatter);
  const descriptionTokens = await measure(descriptionOnly);
  const skillMdTokens = await measure(skillMd);

  const refFiles = fs
    .readdirSync(REFS_DIR)
    .filter((f) => f.endsWith('.md'))
    .sort();

  const playbooks = [];
  for (const file of refFiles) {
    const content = fs.readFileSync(path.join(REFS_DIR, file), 'utf8');
    const tokens = await measure(content);
    playbooks.push({
      file,
      bytes: Buffer.byteLength(content, 'utf8'),
      chars: content.length,
      tokens,
    });
  }

  const sortedTok = playbooks.map((p) => p.tokens).sort((a, b) => a - b);
  const sum = sortedTok.reduce((a, b) => a + b, 0);
  const mean = Math.round(sum / sortedTok.length);
  const median = sortedTok[Math.floor(sortedTok.length / 2)];
  const min = sortedTok[0];
  const max = sortedTok[sortedTok.length - 1];

  const report = {
    measuredAt: new Date().toISOString(),
    tokenizerModel: MODEL,
    endpoint: '/v1/messages/count_tokens',
    wrapperOverheadSubtracted: baseOverhead,
    skillMd: {
      sha256: skillSha256,
      bytes: Buffer.byteLength(skillMd, 'utf8'),
      chars: skillMd.length,
      tokens: skillMdTokens,
      frontmatterTokens,
      descriptionOnlyTokens: descriptionTokens,
      descriptionChars: descriptionOnly.length,
    },
    playbooksSummary: {
      count: playbooks.length,
      totalAll19Tokens: sum,
      minTokens: min,
      medianTokens: median,
      meanTokens: mean,
      maxTokens: max,
    },
    typicalLoadScenarios: {
      idleMetadataOnlyTokens: frontmatterTokens,
      triggeredWith1PlaybookMedianTokens: skillMdTokens + median,
      triggeredWith1PlaybookRangeTokens: [skillMdTokens + min, skillMdTokens + max],
      triggeredWith2PlaybooksMedianTokens: skillMdTokens + median * 2,
      triggeredWith2PlaybooksRangeTokens: [
        skillMdTokens + sortedTok[0] + sortedTok[1],
        skillMdTokens + sortedTok[sortedTok.length - 1] + sortedTok[sortedTok.length - 2],
      ],
    },
    playbooks,
  };

  ensureDir(EVALS_DIR);
  writeJson(path.join(EVALS_DIR, 'token_budget.json'), report);

  console.log('=== Exact Claude Tokenizer Measurement ===');
  console.log(`Model: ${MODEL} | SKILL.md SHA-256: ${skillSha256.slice(0, 16)}...`);
  console.log(`Idle frontmatter: ${frontmatterTokens} tok (description only: ${descriptionTokens} tok, ${descriptionOnly.length} chars)`);
  console.log(`Full SKILL.md:    ${skillMdTokens} tok`);
  console.log(`19 Playbooks:     min=${min}, median=${median}, mean=${mean}, max=${max}, sum=${sum} tok`);
  console.log(`Triggered (1 pb): ${skillMdTokens + median} tok median (range ${skillMdTokens + min}–${skillMdTokens + max})`);
  console.log(
    `Triggered (2 pb): ${skillMdTokens + median * 2} tok median (range ${
      report.typicalLoadScenarios.triggeredWith2PlaybooksRangeTokens[0]
    }–${report.typicalLoadScenarios.triggeredWith2PlaybooksRangeTokens[1]})`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
