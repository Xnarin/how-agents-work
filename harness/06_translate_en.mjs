import fs from 'node:fs';
import path from 'node:path';
import {
  DOCS_DIR,
  ensureDir,
  loadDotEnv,
  loadTaxonomyConfig,
  parseArgs,
  runWithConcurrency,
} from './lib/env.mjs';
import { callClaude, getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

const EN_DOCS_DIR = path.join(DOCS_DIR, 'en');

const SYSTEM_PROMPT = `# Role
You are a principal AI Systems Engineer and technical editor translating a Korean AI Agent Engineering textbook chapter into crisp, publication-grade English for global engineers (Hacker News / Reddit / GitHub audience).

# Strict Rules
1. **100% Link & Code Fidelity:** Preserve EVERY GitHub URL, commit SHA, file path, line range (#L...-L...), PR/Issue number, constant name, and code identifier EXACTLY as written in the source. Do NOT alter, drop, or invent any URL.
2. **Preserve Structure:** Keep YAML frontmatter (translate \`title\` into clear English while keeping \`chapter\`, \`problem_id\`, \`repos\`, \`tags\` intact), all 7 sections, Markdown tables, and Mermaid diagrams (translate Mermaid node labels into natural English inside double quotes \`id["Label"]\`).
3. **Preserve Evidence Separation:** Translate \`📌 개발자 직접 근거\` as \`📌 Developer Evidence\` and \`🧠 AI 코드 추론\` as \`🧠 AI Code Inference\`.
4. **Natural Technical English:** Write concise, idiomatic engineering prose — no awkward literal translations.
5. Output raw Markdown starting directly with \`---\` (do NOT wrap in an outer \`\`\`markdown code fence).
`;

function updateEnIndex(taxonomy) {
  const lines = [
    `# Gitself — AI Agent Engineering Textbook (English Edition)`,
    ``,
    `> Built from **34 real open-source AI Agent repositories** (pinned commit SHAs) and their GitHub Issue/PR engineering decisions across **19 chapters and 41 production problems**.`,
    ``,
    `## Table of Contents`,
  ];

  for (const ch of taxonomy.chapters) {
    lines.push(``);
    lines.push(`### Chapter ${ch.id}. ${ch.title}`);
    for (const prob of ch.problems) {
      const rel = `chapters/${ch.slug}/${prob.slug}.md`;
      const abs = path.join(EN_DOCS_DIR, rel);
      let title = prob.title;
      if (fs.existsSync(abs)) {
        const m = fs.readFileSync(abs, 'utf8').match(/^title:\s*"([^"]+)"/m);
        if (m) title = m[1];
      }
      const badge = fs.existsSync(abs) ? '✅' : '⬜';
      lines.push(`- ${badge} [${prob.id} ${title}](./${rel})`);
    }
  }

  ensureDir(EN_DOCS_DIR);
  fs.writeFileSync(path.join(EN_DOCS_DIR, 'README.md'), lines.join('\n') + '\n', 'utf8');
}

async function main() {
  const args = parseArgs();
  const taxonomy = loadTaxonomyConfig();
  const model = args.model || 'claude-sonnet-5-5';
  const concurrency = Number(args.concurrency || 5);
  const budget = Number(args.budget || process.env.BUDGET_LIMIT_USD || 82);
  const force = Boolean(args.force);

  const chapterFilter = args.chapter
    ? new Set(String(args.chapter).split(',').map((s) => s.trim().padStart(2, '0')))
    : null;

  const tasks = [];
  for (const ch of taxonomy.chapters) {
    if (chapterFilter && !chapterFilter.has(ch.id)) continue;
    for (const prob of ch.problems) {
      const srcPath = path.join(DOCS_DIR, 'chapters', ch.slug, `${prob.slug}.md`);
      const outPath = path.join(EN_DOCS_DIR, 'chapters', ch.slug, `${prob.slug}.md`);
      if (fs.existsSync(srcPath)) {
        tasks.push({ ch, prob, srcPath, outPath });
      }
    }
  }

  console.log(`=== 영문판 번역 생성 (${tasks.length}편, concurrency=${concurrency}, model=${model}) ===`);

  const results = await runWithConcurrency(tasks, concurrency, async (t) => {
    if (!force && fs.existsSync(t.outPath)) {
      console.log(`[resume-skip] en/${t.prob.id}`);
      return { id: t.prob.id, status: 'skipped' };
    }
    const koContent = fs.readFileSync(t.srcPath, 'utf8');
    try {
      console.log(`[EN 시작] ${t.prob.id} (${t.ch.slug}/${t.prob.slug})`);
      const res = await callClaude({
        systemPrompt: SYSTEM_PROMPT,
        userPrompt: `Translate the following complete chapter into publication-grade English while preserving every GitHub permalink, line number, PR number, Mermaid block, table, and evidence label:\n\n${koContent}`,
        model,
        maxTokens: 32000,
        taskLabel: `en:${t.prob.id}`,
        backend: 'api',
        budgetLimitUsd: budget,
      });

      let md = res.text.trim();
      if (md.startsWith('```markdown') || md.startsWith('```md')) {
        md = md.replace(/^```(?:markdown|md)\s*\n/, '').replace(/\n```\s*$/, '');
      }
      ensureDir(path.dirname(t.outPath));
      fs.writeFileSync(t.outPath, md + '\n', 'utf8');
      console.log(
        `[EN 완료] ${t.prob.id} | 비용 $${res.costUsd.toFixed(3)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
      );
      return { id: t.prob.id, status: 'ok', costUsd: res.costUsd };
    } catch (err) {
      console.error(`[ERROR] EN 실패 (${t.prob.id}): ${err.message}`);
      return { id: t.prob.id, status: 'error', error: err.message };
    }
  });

  updateEnIndex(taxonomy);
  const ok = results.filter((r) => r?.status === 'ok').length;
  const errCount = results.filter((r) => r?.status === 'error').length;
  console.log(`\n[EN 종료] 성공 ${ok} / 오류 ${errCount} | 누적 비용 $${getTotalSpentUsd().toFixed(2)}`);
}

main();
