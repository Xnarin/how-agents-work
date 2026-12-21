import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { COST_LEDGER_PATH } from './lib/env.mjs';

const GLOBAL_LEDGER = path.join(os.homedir(), '.claude_usage.jsonl');
const PROJECT_NAME = process.env.USAGE_PROJECT_NAME || 'Gitself';

function formatLocalTime(isoStr) {
  const d = new Date(isoStr);
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
  );
}

function main() {
  if (!fs.existsSync(COST_LEDGER_PATH)) {
    console.log('data/cost_ledger.jsonl 없음');
    return;
  }

  const existing = new Set();
  if (fs.existsSync(GLOBAL_LEDGER)) {
    for (const line of fs.readFileSync(GLOBAL_LEDGER, 'utf8').split(/\r?\n/).filter(Boolean)) {
      try {
        const r = JSON.parse(line);
        existing.add(`${r.time}|${r.project}|${r.model}|${r.in}|${r.out}`);
      } catch {
        // ignore
      }
    }
  }

  const rows = fs.readFileSync(COST_LEDGER_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
  let added = 0;
  for (const line of rows) {
    const r = JSON.parse(line);
    if (r.backend !== 'api') continue;
    const rec = {
      time: formatLocalTime(r.ts),
      project: PROJECT_NAME,
      model: r.model,
      in: r.inputTokens || 0,
      out: r.outputTokens || 0,
      cache_read: r.cacheReadTokens || 0,
      cache_write: r.cacheWriteTokens || 0,
      usd: r.costUsd,
    };
    const key = `${rec.time}|${rec.project}|${rec.model}|${rec.in}|${rec.out}`;
    if (existing.has(key)) continue;
    fs.appendFileSync(GLOBAL_LEDGER, JSON.stringify(rec) + '\n', 'utf8');
    existing.add(key);
    added++;
  }
  console.log(`~/.claude_usage.jsonl 동기화 완료: ${added}건 추가 (장부: ${GLOBAL_LEDGER})`);
}

main();
