import fs from 'node:fs';
import path from 'node:path';
import {
  COLLECTED_DIR,
  COST_LEDGER_PATH,
  DOCS_DIR,
  PASS1_DIR,
  loadDotEnv,
  loadReposConfig,
  loadTaxonomyConfig,
} from './lib/env.mjs';
import { getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

function countFiles(dir, ext) {
  if (!fs.existsSync(dir)) return 0;
  return fs.readdirSync(dir).filter((f) => f.endsWith(ext)).length;
}

function main() {
  const repos = loadReposConfig().repos;
  const taxonomy = loadTaxonomyConfig();
  const totalProblems = taxonomy.chapters.reduce((sum, ch) => sum + ch.problems.length, 0);

  let doneProblems = 0;
  for (const ch of taxonomy.chapters) {
    for (const p of ch.problems) {
      const docPath = path.join(DOCS_DIR, 'chapters', ch.slug, `${p.slug}.md`);
      if (fs.existsSync(docPath)) doneProblems++;
    }
  }

  const collected = countFiles(COLLECTED_DIR, '.json');
  const pass1 = countFiles(PASS1_DIR, '.json');
  const spent = getTotalSpentUsd();
  const budget = Number(process.env.BUDGET_LIMIT_USD || 95);

  let calls = 0;
  let totalIn = 0;
  let totalCacheRead = 0;
  let totalOut = 0;
  if (fs.existsSync(COST_LEDGER_PATH)) {
    const lines = fs.readFileSync(COST_LEDGER_PATH, 'utf8').split(/\r?\n/).filter(Boolean);
    calls = lines.length;
    for (const l of lines) {
      try {
        const row = JSON.parse(l);
        totalIn += row.inputTokens || 0;
        totalCacheRead += row.cacheReadTokens || 0;
        totalOut += row.outputTokens || 0;
      } catch {
        // ignore
      }
    }
  }

  console.log(`\n================ Gitself 진행 현황 ================`);
  console.log(`  대상 오픈소스 레포 : ${repos.length}개`);
  console.log(`  01. 코드/PR 수집   : ${collected} / ${repos.length}`);
  console.log(`  02. Pass 1 추출    : ${pass1} / ${repos.length}`);
  console.log(`  03. Pass 2 교과서  : ${doneProblems} / ${totalProblems} 문제 (${taxonomy.chapters.length} Chapters)`);
  console.log(`---------------------------------------------------`);
  console.log(`  API 호출 횟수      : ${calls}회`);
  console.log(`  누적 토큰          : in=${totalIn.toLocaleString()} | cache_read=${totalCacheRead.toLocaleString()} | out=${totalOut.toLocaleString()}`);
  console.log(`  추정 누적 비용     : $${spent.toFixed(2)} / 상한 $${budget.toFixed(2)} (잔여 $${Math.max(0, budget - spent).toFixed(2)})`);
  console.log(`===================================================\n`);
}

main();
