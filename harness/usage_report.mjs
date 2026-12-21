import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const LEDGER = path.join(os.homedir(), '.claude_usage.jsonl');
if (!fs.existsSync(LEDGER)) {
  console.log('장부 없음:', LEDGER);
  process.exit(0);
}

const by = new Map();
let totalCalls = 0;
let totalUsd = 0;
let unknown = 0;

let skippedLines = 0;
for (const line of fs.readFileSync(LEDGER, 'utf8').split(/\r?\n/)) {
  if (!line.trim()) continue;
  let r;
  try {
    r = JSON.parse(line);
  } catch {
    skippedLines++;
    continue;
  }
  const key = `${r.project}|||${r.model}`;
  const cur = by.get(key) || { project: r.project, model: r.model, calls: 0, usd: 0 };
  cur.calls++;
  totalCalls++;
  if (r.usd == null) {
    unknown++;
  } else {
    cur.usd += Number(r.usd);
    totalUsd += Number(r.usd);
  }
  by.set(key, cur);
}

const rows = [...by.values()].sort((a, b) => a.project.localeCompare(b.project) || b.usd - a.usd);
console.log('\n프로젝트              모델                      호출수         비용(USD)');
console.log('-'.repeat(76));
for (const r of rows) {
  console.log(
    `${r.project.padEnd(20)}  ${r.model.padEnd(24)}  ${String(r.calls).padStart(6)}회   $${r.usd.toFixed(4).padStart(9)}`
  );
}
console.log('-'.repeat(76));
console.log(`합계                                          ${String(totalCalls).padStart(6)}회   $${totalUsd.toFixed(4).padStart(9)}  (약 ${Math.round(totalUsd * 1450).toLocaleString()}원)`);
console.log(`$200 기준 잔여 추정: $${(200 - totalUsd).toFixed(2)}`);
if (unknown) console.log(`(단가 미지정 호출 ${unknown}회 제외)`);
if (skippedLines) console.log(`(손상된 JSON 줄 ${skippedLines}개 건너뜀)`);
