import fs from 'node:fs';
import path from 'node:path';
import {
  DOCS_DIR,
  PASS1_DIR,
  PROMPTS_DIR,
  ensureDir,
  loadDotEnv,
  loadTaxonomyConfig,
  parseArgs,
  readJson,
  runWithConcurrency,
} from './lib/env.mjs';
import { callClaude, getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

function loadAllPass1() {
  if (!fs.existsSync(PASS1_DIR)) return [];
  return fs
    .readdirSync(PASS1_DIR)
    .filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(PASS1_DIR, f)));
}

function matchReposForProblem(chapter, problem, allPass1, maxRepos = 4) {
  const candidateSet = new Set(problem.candidateRepos || []);
  const scored = [];

  for (const p1 of allPass1) {
    const exactMechs = (p1.mechanisms || []).filter(
      (m) => (m.problemIds || []).includes(problem.id)
    );
    const chapterMechs = (p1.mechanisms || []).filter(
      (m) => String(m.chapterId).padStart(2, '0') === chapter.id
    );
    // Fallback for candidateRepos whose Pass 1 ran before newer chapters were added
    const kwList = (chapter.keywords || []).map((k) => k.toLowerCase());
    const candidateFallbackMechs =
      exactMechs.length === 0 && chapterMechs.length === 0 && candidateSet.has(p1.repoId)
        ? (p1.mechanisms || []).filter((m) => {
            const blob = `${m.title || ''} ${m.summary || ''}`.toLowerCase();
            return kwList.some((kw) => blob.includes(kw));
          }).slice(0, 2)
        : [];
    const matchedMechs =
      exactMechs.length > 0
        ? exactMechs
        : chapterMechs.length > 0
          ? chapterMechs
          : candidateFallbackMechs;
    if (matchedMechs.length === 0) continue;

    const score =
      exactMechs.length * 20 +
      chapterMechs.length * 5 +
      (candidateSet.has(p1.repoId) ? 10 : 0);

    scored.push({
      repoId: p1.repoId,
      repoName: p1.repoName,
      github: p1.github,
      commitSha: p1.commitSha,
      architectureSummary: p1.architectureSummary,
      mechanisms: matchedMechs,
      score,
    });
  }

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, maxRepos);
}

function buildPass2UserPrompt(chapter, problem, matchedRepos) {
  const problemNumber = problem.id.split('-')[1] || '01';
  return [
    `# 교과서 집필 대상`,
    `- chapterId: ${chapter.id}`,
    `- chapterTitle: ${chapter.title}`,
    `- coreQuestion: ${chapter.coreQuestion}`,
    `- problemId: ${problem.id}`,
    `- problemNumber: ${problemNumber}`,
    `- problemTitle: ${problem.title}`,
    `- 기본 발생 상황: ${problem.scenario}`,
    ``,
    `# 비교 분석할 오픈소스 Pass 1 검증 데이터 (${matchedRepos.length}개 레포)`,
    `아래 JSON에 포함된 github, commitSha, filePath, startLine, endLine, issuePrDecisions, developerEvidence만 실제 근거로 사용하십시오.`,
    ``,
    '```json',
    JSON.stringify(matchedRepos, null, 2),
    '```',
  ].join('\n');
}

function updateDocsIndex(taxonomy) {
  const lines = [
    `# AI Agent Engineering 실전 교과서 (Gitself)`,
    ``,
    `> 실제 오픈소스 AI Agent 코드베이스(고정 커밋 SHA)와 GitHub Issue·PR 의사결정 과정을 해부해 정리한 엔지니어링 교과서입니다.`,
    ``,
    `## 챕터별 목차`,
  ];

  for (const ch of taxonomy.chapters) {
    lines.push(``);
    lines.push(`### Chapter ${ch.id}. ${ch.title} — *${ch.coreQuestion}*`);
    for (const prob of ch.problems) {
      const rel = `chapters/${ch.slug}/${prob.slug}.md`;
      const abs = path.join(DOCS_DIR, rel);
      const badge = fs.existsSync(abs) ? '✅' : '⬜';
      lines.push(`- ${badge} [${prob.id} ${prob.title}](./${rel})`);
    }
  }

  const reposDir = path.join(DOCS_DIR, 'repos');
  if (fs.existsSync(reposDir)) {
    const repoDocs = fs.readdirSync(reposDir).filter((f) => f.endsWith('.md')).sort();
    if (repoDocs.length > 0) {
      lines.push(``);
      lines.push(`## 오픈소스별 아키텍처 카드 (${repoDocs.length}개)`);
      for (const f of repoDocs) {
        lines.push(`- [${f.replace(/\.md$/, '')}](./repos/${f})`);
      }
    }
  }

  ensureDir(DOCS_DIR);
  fs.writeFileSync(path.join(DOCS_DIR, 'README.md'), lines.join('\n') + '\n', 'utf8');
}

async function processProblem(chapter, problem, allPass1, systemPrompt, opts) {
  const outPath = path.join(DOCS_DIR, 'chapters', chapter.slug, `${problem.slug}.md`);

  if (!opts.force && fs.existsSync(outPath)) {
    console.log(`[resume-skip] ${problem.id}: 이미 생성됨 (재실행은 --force)`);
    return { problemId: problem.id, status: 'skipped' };
  }

  const matched = matchReposForProblem(chapter, problem, allPass1, opts.maxRepos);
  if (matched.length < opts.minRepos) {
    console.warn(
      `[skip] ${problem.id} (${problem.title}): 매칭 레포 ${matched.length}개 < 최소 ${opts.minRepos}개 (더 많은 레포 Pass 1 필요 또는 --min-repos 1)`
    );
    return { problemId: problem.id, status: 'insufficient_repos', matched: matched.length };
  }

  const userPrompt = buildPass2UserPrompt(chapter, problem, matched);
  if (opts.dryRun) {
    console.log(
      `[dry-run] ${problem.id}: ${matched.map((m) => m.repoId).join(', ')} (~${Math.round(userPrompt.length / 4)} tokens)`
    );
    return { problemId: problem.id, status: 'dry_run' };
  }

  console.log(
    `[Pass 2 시작] ${problem.id} (${problem.title}) ← [${matched.map((m) => m.repoId).join(', ')}]`
  );
  const res = await callClaude({
    systemPrompt,
    userPrompt,
    model: opts.model,
    maxTokens: 32000,
    taskLabel: `pass2:${problem.id}`,
    backend: opts.backend,
    budgetLimitUsd: opts.budget,
  });

  // Strip accidental outer markdown fence if present
  let md = res.text.trim();
  if (md.startsWith('```markdown') || md.startsWith('```md')) {
    md = md.replace(/^```(?:markdown|md)\s*\n/, '').replace(/\n```\s*$/, '');
  }

  ensureDir(path.dirname(outPath));
  fs.writeFileSync(outPath, md + '\n', 'utf8');
  console.log(
    `[Pass 2 완료] docs/chapters/${chapter.slug}/${problem.slug}.md | 이번 비용 $${res.costUsd.toFixed(3)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
  );
  return { problemId: problem.id, status: 'ok', costUsd: res.costUsd };
}

async function main() {
  const args = parseArgs();
  const taxonomy = loadTaxonomyConfig();
  const allPass1 = loadAllPass1();

  if (allPass1.length === 0) {
    console.error('data/pass1/*.json 파일이 없습니다. 먼저 Pass 1을 실행하세요.');
    process.exit(1);
  }

  const chapterFilter = args.chapter
    ? new Set(String(args.chapter).split(',').map((s) => s.trim().padStart(2, '0')))
    : null;
  const problemFilter = args.problem
    ? new Set(String(args.problem).split(',').map((s) => s.trim()))
    : null;

  const tasks = [];
  for (const ch of taxonomy.chapters) {
    if (chapterFilter && !chapterFilter.has(ch.id)) continue;
    for (const prob of ch.problems) {
      if (problemFilter && !problemFilter.has(prob.id)) continue;
      if (!args.all && !chapterFilter && !problemFilter && ch.id !== '01') continue;
      tasks.push({ chapter: ch, problem: prob });
    }
  }

  const opts = {
    backend: args.backend || process.env.LLM_BACKEND || 'api',
    model: args.model || process.env.PASS2_MODEL || 'claude-sonnet-4-6',
    concurrency: Number(args.concurrency || 2),
    budget: Number(args.budget || process.env.BUDGET_LIMIT_USD || 95),
    minRepos: Number(args['min-repos'] || 2),
    maxRepos: Number(args['max-repos'] || 4),
    force: Boolean(args.force),
    dryRun: Boolean(args['dry-run']),
  };

  const systemPrompt = fs.readFileSync(path.join(PROMPTS_DIR, 'pass2_problem.md'), 'utf8');
  console.log(
    `=== Pass 2 실행 (${tasks.length}개 문제, Pass 1 보유 레포 ${allPass1.length}개, model=${opts.model}) ===`
  );

  const results = await runWithConcurrency(tasks, opts.concurrency, async ({ chapter, problem }) => {
    try {
      return await processProblem(chapter, problem, allPass1, systemPrompt, opts);
    } catch (err) {
      console.error(`[ERROR] Pass 2 실패 (${problem.id}): ${err.message}`);
      return { problemId: problem.id, status: 'error', error: err.message };
    }
  });

  updateDocsIndex(taxonomy);
  const ok = results.filter((r) => r?.status === 'ok').length;
  const errCount = results.filter((r) => r?.status === 'error').length;
  console.log(`\n[Pass 2 종료] 성공 ${ok} / 오류 ${errCount} | 누적 비용 $${getTotalSpentUsd().toFixed(2)}`);
  console.log('[Index 갱신] docs/README.md 업데이트 완료');
}

main();
