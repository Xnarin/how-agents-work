import fs from 'node:fs';
import path from 'node:path';
import {
  COLLECTED_DIR,
  DOCS_DIR,
  PASS1_DIR,
  PROMPTS_DIR,
  ensureDir,
  filterRepos,
  loadDotEnv,
  loadReposConfig,
  loadTaxonomyConfig,
  parseArgs,
  readJson,
  runWithConcurrency,
  writeJson,
} from './lib/env.mjs';
import { callClaude, extractJsonObject, getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

function buildPass1UserPrompt(collected, taxonomy) {
  const focusChapters = taxonomy.chapters.filter((ch) => (collected.focusChapters || []).includes(ch.id));
  const chapterBrief = focusChapters
    .map(
      (ch) =>
        `- Chapter ${ch.id} (${ch.title}): ${ch.coreQuestion}\n` +
        ch.problems.map((p) => `  - ${p.id}: ${p.title}`).join('\n')
    )
    .join('\n');

  const filesSection = collected.selectedFiles
    .map((f) => {
      const blocks = f.excerpts
        .map((ex) => `--- lines ${ex.startLine}-${ex.endLine} (of ${f.totalLines}) ---\n${ex.code}`)
        .join('\n\n');
      return `### FILE: ${f.filePath} (keywords: ${f.matchedKeywords.join(', ')})\n${blocks}`;
    })
    .join('\n\n');

  const prsSection =
    collected.issuesAndPrs && collected.issuesAndPrs.length > 0
      ? collected.issuesAndPrs
          .map((pr) => {
            const comments = (pr.topComments || [])
              .map((c) => `  - @${c.author}: ${c.body}`)
              .join('\n');
            return [
              `### ${pr.type.toUpperCase()} #${pr.number}: ${pr.title}`,
              `- URL: ${pr.url}`,
              `- Labels: ${(pr.labels || []).join(', ')}`,
              `- Body:\n${pr.body || '(empty)'}`,
              comments ? `- Top Comments:\n${comments}` : '',
            ]
              .filter(Boolean)
              .join('\n');
          })
          .join('\n\n')
      : '(수집된 PR/Issue 데이터 없음 — developerEvidence는 코드 주석/docstring에서 확인된 것만 적고 없으면 빈 배열로 둘 것)';

  return [
    `# 분석 대상 레포지토리`,
    `- repoId: ${collected.repoId}`,
    `- repoName: ${collected.repoName}`,
    `- github: ${collected.github}`,
    `- category: ${collected.category}`,
    `- commitSha: ${collected.commitSha}`,
    `- 중점 분석 포인트: ${collected.analysisFocus}`,
    ``,
    `# 우선 매핑할 챕터 및 문제 목록 (Taxonomy)`,
    chapterBrief,
    ``,
    `# 실제 소스코드 발췌 (모든 라인 번호는 1-based 실제 파일 라인 번호)`,
    filesSection,
    ``,
    `# 실제 GitHub PR / Issue 논의`,
    prsSection,
  ].join('\n');
}

function renderRepoArchitectureCard(pass1) {
  const lines = [
    `---`,
    `repo_id: "${pass1.repoId}"`,
    `title: "${pass1.repoName}"`,
    `github: "${pass1.github}"`,
    `commit_sha: "${pass1.commitSha}"`,
    `chapters: [${[...new Set((pass1.mechanisms || []).map((m) => `"${m.chapterId}"`))].join(', ')}]`,
    `---`,
    ``,
    `# ${pass1.repoName} 아키텍처 & 핵심 메커니즘 분석`,
    ``,
    `- **GitHub:** [${pass1.github}](https://github.com/${pass1.github})`,
    `- **분석 기준 커밋:** [\`${pass1.commitSha.slice(0, 12)}\`](https://github.com/${pass1.github}/tree/${pass1.commitSha})`,
    ``,
    `## 핵심 아키텍처 요약`,
    pass1.architectureSummary || '',
    ``,
    `## 주요 컴포넌트`,
    `| 컴포넌트 | 역할 | 파일 |`,
    `|---|---|---|`,
    ...(pass1.keyComponents || []).map(
      (c) =>
        `| \`${c.name}\` | ${c.role} | [${path.basename(c.filePath)}](https://github.com/${pass1.github}/blob/${pass1.commitSha}/${c.filePath}) |`
    ),
    ``,
    `## 추출된 핵심 메커니즘`,
  ];

  for (const m of pass1.mechanisms || []) {
    lines.push(``);
    lines.push(`### [Ch.${m.chapterId}] ${m.title}`);
    lines.push(m.summary || '');
    if (m.workflowSteps?.length) {
      lines.push(`\n**동작 흐름:**`);
      for (const s of m.workflowSteps) lines.push(`- ${s}`);
    }
    if (m.keyParameters?.length) {
      lines.push(`\n**핵심 파라미터/상수:** ${m.keyParameters.map((p) => `\`${p}\``).join(', ')}`);
    }
    if (m.codeRefs?.length) {
      lines.push(`\n**실제 구현 코드:**`);
      for (const ref of m.codeRefs) {
        const url = `https://github.com/${pass1.github}/blob/${pass1.commitSha}/${ref.filePath}#L${ref.startLine}-L${ref.endLine}`;
        lines.push(`- [${path.basename(ref.filePath)} (L${ref.startLine}-L${ref.endLine})](${url}) — \`${ref.symbol || ''}\`: ${ref.note || ''}`);
      }
    }
    if (m.developerEvidence?.length) {
      lines.push(`\n- 📌 **개발자 직접 근거:** ${m.developerEvidence.join(' / ')}`);
    } else {
      lines.push(`\n- 📌 **개발자 직접 근거:** 수집된 PR/Issue·주석에 명시적 언급 없음`);
    }
    if (m.aiInference?.length) {
      lines.push(`- 🧠 **AI 코드 추론:** ${m.aiInference.join(' / ')}`);
    }
  }

  return lines.join('\n') + '\n';
}

async function processRepo(repo, systemPrompt, taxonomy, opts) {
  const collectedPath = path.join(COLLECTED_DIR, `${repo.id}.json`);
  const outJsonPath = path.join(PASS1_DIR, `${repo.id}.json`);
  const outDocPath = path.join(DOCS_DIR, 'repos', `${repo.id}.md`);

  if (!fs.existsSync(collectedPath)) {
    console.warn(`[skip] ${repo.id}: data/collected/${repo.id}.json 없음 (먼저 01_collect 실행 필요)`);
    return { repoId: repo.id, status: 'missing_collected' };
  }
  if (!opts.force && fs.existsSync(outJsonPath)) {
    console.log(`[resume-skip] ${repo.id}: 이미 Pass 1 완료 (재실행은 --force)`);
    return { repoId: repo.id, status: 'skipped' };
  }

  const collected = readJson(collectedPath);
  const userPrompt = buildPass1UserPrompt(collected, taxonomy);

  if (opts.dryRun) {
    console.log(`[dry-run] ${repo.id}: prompt ~${Math.round(userPrompt.length / 4)} tokens`);
    return { repoId: repo.id, status: 'dry_run' };
  }

  console.log(`[Pass 1 시작] ${repo.name} (${opts.backend} / ${opts.model}) ...`);
  const res = await callClaude({
    systemPrompt,
    userPrompt,
    model: opts.model,
    maxTokens: 24000,
    taskLabel: `pass1:${repo.id}`,
    backend: opts.backend,
    budgetLimitUsd: opts.budget,
  });

  const rawDir = path.join(PASS1_DIR, '_raw');
  ensureDir(rawDir);
  fs.writeFileSync(path.join(rawDir, `${repo.id}.txt`), res.text, 'utf8');

  if (res.stopReason === 'max_tokens') {
    throw new Error(`응답이 max_tokens(16384)에 도달해 잘렸습니다. data/pass1/_raw/${repo.id}.txt 확인 필요`);
  }

  const parsed = extractJsonObject(res.text);
  // Enforce exact ground-truth metadata
  parsed.repoId = collected.repoId;
  parsed.repoName = collected.repoName;
  parsed.github = collected.github;
  parsed.commitSha = collected.commitSha;
  parsed.generatedAt = new Date().toISOString();

  writeJson(outJsonPath, parsed);
  ensureDir(path.dirname(outDocPath));
  fs.writeFileSync(outDocPath, renderRepoArchitectureCard(parsed), 'utf8');

  const mechCount = (parsed.mechanisms || []).length;
  console.log(
    `[Pass 1 완료] ${repo.name}: 메커니즘 ${mechCount}개 추출 | 이번 비용 $${res.costUsd.toFixed(3)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
  );
  return { repoId: repo.id, status: 'ok', mechCount, costUsd: res.costUsd };
}

async function main() {
  const args = parseArgs();
  const reposConfig = loadReposConfig();
  const taxonomy = loadTaxonomyConfig();
  const targets = filterRepos(reposConfig.repos, args);

  const opts = {
    backend: args.backend || process.env.LLM_BACKEND || 'api',
    model: args.model || process.env.PASS1_MODEL || 'claude-sonnet-4-6',
    concurrency: Number(args.concurrency || 2),
    budget: Number(args.budget || process.env.BUDGET_LIMIT_USD || 95),
    force: Boolean(args.force),
    dryRun: Boolean(args['dry-run']),
  };

  const systemPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'pass1_repo.md'), 'utf8');
  ensureDir(PASS1_DIR);

  console.log(`=== Pass 1 실행 (${targets.length}개 레포, concurrency=${opts.concurrency}, backend=${opts.backend}, model=${opts.model}) ===`);
  const results = await runWithConcurrency(targets, opts.concurrency, async (repo) => {
    try {
      return await processRepo(repo, systemPrompt, taxonomy, opts);
    } catch (err) {
      console.error(`[ERROR] Pass 1 실패 (${repo.id}): ${err.message}`);
      return { repoId: repo.id, status: 'error', error: err.message };
    }
  });

  const ok = results.filter((r) => r?.status === 'ok').length;
  const errCount = results.filter((r) => r?.status === 'error').length;
  console.log(`\n[Pass 1 종료] 성공 ${ok} / 오류 ${errCount} | 누적 비용 $${getTotalSpentUsd().toFixed(2)}`);
}

main();
