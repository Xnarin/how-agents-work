import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  COLLECTED_DIR,
  WORKSPACE_REPOS_DIR,
  ensureDir,
  filterRepos,
  loadDotEnv,
  loadReposConfig,
  loadTaxonomyConfig,
  parseArgs,
  writeJson,
} from './lib/env.mjs';

loadDotEnv();

const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.py', '.rs', '.go']);
const IGNORE_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  'target',
  'vendor',
  'coverage',
  'docs',
  'examples',
  'benchmarks',
  'evals',
  'tests',
  'test',
  '__tests__',
  'fixtures',
  'migrations',
  'generated',
  '__generated__',
  'locales',
  'i18n',
]);

const MAX_FILE_BYTES = 350_000;
const MAX_FILES_PER_REPO = 16;
const MAX_TOTAL_CODE_CHARS = 120_000;
const MAX_LINES_FULL_FILE = 300;
const WINDOW_RADIUS = 50;

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function getGithubToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  try {
    const token = execFileSync('gh', ['auth', 'token'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return token || null;
  } catch {
    return null;
  }
}

function cloneOrOpenRepo(repo, shouldPull) {
  ensureDir(WORKSPACE_REPOS_DIR);
  const localDir = path.join(WORKSPACE_REPOS_DIR, repo.id);
  const url = `https://github.com/${repo.github}.git`;

  if (!fs.existsSync(path.join(localDir, '.git'))) {
    console.log(`  [git] cloning ${repo.github} -> workspace_repos/${repo.id} ...`);
    runGit(['clone', '-c', 'core.longpaths=true', '--depth', '1', url, localDir], WORKSPACE_REPOS_DIR);
  } else if (shouldPull) {
    console.log(`  [git] updating ${repo.id} ...`);
    try {
      runGit(['pull', '--ff-only'], localDir);
    } catch (err) {
      console.warn(`  [warn] pull skipped for ${repo.id}: ${err.message.split('\n')[0]}`);
    }
  }

  const commitSha = runGit(['rev-parse', 'HEAD'], localDir);
  const commitDate = runGit(['show', '-s', '--format=%cI', 'HEAD'], localDir);
  return { localDir, commitSha, commitDate };
}

function walkSourceFiles(baseDir, relPrefix, out = []) {
  if (!fs.existsSync(baseDir)) return out;
  const rootStat = fs.statSync(baseDir);
  if (rootStat.isFile()) {
    if (rootStat.size > 0 && rootStat.size <= MAX_FILE_BYTES) {
      out.push({ fullPath: baseDir, relPath: relPrefix, size: rootStat.size });
    }
    return out;
  }
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name.startsWith('.') && entry.name !== '.github') continue;
    const fullPath = path.join(baseDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;

    if (entry.isDirectory()) {
      if (IGNORE_DIRS.has(entry.name.toLowerCase())) continue;
      walkSourceFiles(fullPath, relPath, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!CODE_EXTENSIONS.has(ext)) continue;
      if (/\.(test|spec|d)\.[a-z]+$/i.test(entry.name) || /^test_/.test(entry.name)) continue;
      try {
        const stat = fs.statSync(fullPath);
        if (stat.size === 0 || stat.size > MAX_FILE_BYTES) continue;
        out.push({ fullPath, relPath, size: stat.size });
      } catch {
        // ignore unreadable files
      }
    }
  }
  return out;
}

function collectKeywordsForRepo(repo, taxonomy) {
  const kwSet = new Set((repo.prKeywords || []).map((k) => k.toLowerCase()));
  const focusSet = new Set(repo.focusChapters || []);
  for (const ch of taxonomy.chapters) {
    if (focusSet.has(ch.id)) {
      for (const kw of ch.keywords || []) {
        kwSet.add(kw.toLowerCase());
      }
    }
  }
  return [...kwSet];
}

function scoreAndSliceFile(fileInfo, keywords) {
  let content;
  try {
    content = fs.readFileSync(fileInfo.fullPath, 'utf8');
  } catch {
    return null;
  }
  const lowerPath = fileInfo.relPath.toLowerCase();
  const lines = content.split(/\r?\n/);

  let pathScore = 0;
  const matchedKeywords = new Set();
  for (const kw of keywords) {
    if (lowerPath.includes(kw)) {
      pathScore += 14;
      matchedKeywords.add(kw);
    }
  }

  const hitLines = [];
  const kwHits = new Map();
  for (let i = 0; i < lines.length; i++) {
    const lowerLine = lines[i].toLowerCase();
    let lineMatched = false;
    for (const kw of keywords) {
      if (lowerLine.includes(kw)) {
        matchedKeywords.add(kw);
        kwHits.set(kw, (kwHits.get(kw) || 0) + 1);
        lineMatched = true;
      }
    }
    if (lineMatched) hitLines.push(i + 1);
  }

  if (pathScore === 0 && hitLines.length === 0) return null;

  let bodyScore = 0;
  for (const count of kwHits.values()) {
    bodyScore += 3 + Math.min(8, Math.log2(count + 1) * 2);
  }
  const totalScore = Number((pathScore + bodyScore).toFixed(2));

  // Build numbered excerpts (exact 1-based line numbers preserved)
  let excerpts = [];
  if (lines.length <= MAX_LINES_FULL_FILE) {
    excerpts.push({
      startLine: 1,
      endLine: lines.length,
      code: formatNumberedLines(lines, 1, lines.length),
    });
  } else {
    const ranges = [];
    // Always include file header (imports / top constants)
    ranges.push([1, Math.min(35, lines.length)]);
    for (const ln of hitLines.slice(0, 60)) {
      const s = Math.max(1, ln - WINDOW_RADIUS);
      const e = Math.min(lines.length, ln + WINDOW_RADIUS);
      ranges.push([s, e]);
    }
    ranges.sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const [s, e] of ranges) {
      if (!merged.length || s > merged[merged.length - 1][1] + 5) {
        merged.push([s, e]);
      } else {
        merged[merged.length - 1][1] = Math.max(merged[merged.length - 1][1], e);
      }
    }
    // Cap total lines per large file to keep prompt dense
    let lineBudget = 320;
    for (const [s, e] of merged) {
      if (lineBudget <= 0) break;
      const cappedEnd = Math.min(e, s + lineBudget - 1);
      excerpts.push({
        startLine: s,
        endLine: cappedEnd,
        code: formatNumberedLines(lines, s, cappedEnd),
      });
      lineBudget -= cappedEnd - s + 1;
    }
  }

  const charCount = excerpts.reduce((sum, ex) => sum + ex.code.length, 0);
  return {
    filePath: fileInfo.relPath,
    totalLines: lines.length,
    score: totalScore,
    matchedKeywords: [...matchedKeywords].slice(0, 12),
    excerpts,
    charCount,
  };
}

function formatNumberedLines(lines, startLine, endLine) {
  const out = [];
  for (let ln = startLine; ln <= endLine; ln++) {
    const prefix = `L${String(ln).padStart(4, '0')}: `;
    out.push(prefix + (lines[ln - 1] ?? ''));
  }
  return out.join('\n');
}

async function fetchGithubJson(url, token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'User-Agent': 'Gitself-Research-Harness/0.1',
  };
  if (token) headers.Authorization = `Bearer ${token}`;

  const res = await fetch(url, { headers });
  if (!res.ok) {
    throw new Error(`GitHub API ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
  return res.json();
}

async function collectIssuesAndPrs(repo, token) {
  const keywords = (repo.prKeywords || []).slice(0, 6);
  if (!keywords.length) return [];

  const queryTerms = keywords.map((k) => `"${k}"`).join(' OR ');
  let items = [];

  // 1) Precision pass: match core keywords directly in PR title
  try {
    const titleQ = encodeURIComponent(`repo:${repo.github} is:pr is:merged in:title (${queryTerms})`);
    const titleUrl = `https://api.github.com/search/issues?q=${titleQ}&sort=comments&order=desc&per_page=8`;
    const data = await fetchGithubJson(titleUrl, token);
    items = data.items || [];
  } catch (err) {
    console.warn(`  [warn] PR title search failed for ${repo.id}: ${err.message}`);
  }

  // 2) Broad pass if title search returned fewer than 4 PRs
  if (items.length < 4) {
    try {
      const broadQ = encodeURIComponent(`repo:${repo.github} is:pr is:merged (${queryTerms})`);
      const broadUrl = `https://api.github.com/search/issues?q=${broadQ}&sort=comments&order=desc&per_page=8`;
      const data = await fetchGithubJson(broadUrl, token);
      const seen = new Set(items.map((it) => it.number));
      for (const it of data.items || []) {
        if (!seen.has(it.number)) items.push(it);
      }
    } catch (err) {
      console.warn(`  [warn] PR broad search failed for ${repo.id}: ${err.message}`);
    }
  }

  // Fallback to top-commented issues/PRs if keyword query returned very few
  if (items.length < 3) {
    try {
      const fallbackQ = encodeURIComponent(`repo:${repo.github} is:pr is:merged`);
      const fallbackUrl = `https://api.github.com/search/issues?q=${fallbackQ}&sort=comments&order=desc&per_page=6`;
      const data = await fetchGithubJson(fallbackUrl, token);
      const seen = new Set(items.map((it) => it.number));
      for (const it of data.items || []) {
        if (!seen.has(it.number)) items.push(it);
      }
    } catch {
      // ignore fallback errors
    }
  }

  const enriched = [];
  for (const item of items.slice(0, 6)) {
    let comments = [];
    if (item.comments > 0 && item.comments_url) {
      try {
        const rawComments = await fetchGithubJson(`${item.comments_url}?per_page=4`, token);
        comments = (rawComments || [])
          .filter((c) => c.user?.type !== 'Bot' && !(c.user?.login || '').endsWith('[bot]'))
          .slice(0, 3)
          .map((c) => ({
            author: c.user?.login || 'unknown',
            body: (c.body || '').slice(0, 800),
          }));
      } catch {
        // ignore comment fetch failure
      }
    }

    enriched.push({
      number: item.number,
      type: item.pull_request ? 'pr' : 'issue',
      title: item.title,
      url: item.html_url,
      state: item.state,
      author: item.user?.login || 'unknown',
      createdAt: item.created_at,
      commentsCount: item.comments,
      labels: (item.labels || []).map((l) => l.name),
      body: (item.body || '').slice(0, 1800),
      topComments: comments,
    });
  }
  return enriched;
}

async function collectRepo(repo, taxonomy, { shouldPull, skipPrs, githubToken }) {
  console.log(`\n=== [Collect] ${repo.name} (${repo.github}) [Wave ${repo.wave}] ===`);
  const { localDir, commitSha, commitDate } = cloneOrOpenRepo(repo, shouldPull);
  console.log(`  [sha] ${commitSha.slice(0, 12)} (${commitDate})`);

  // Scan target code roots (fallback to repo root if none exist)
  let files = [];
  const validRoots = (repo.codeRoots || []).filter((r) => fs.existsSync(path.join(localDir, r)));
  if (validRoots.length > 0) {
    for (const rootRel of validRoots) {
      walkSourceFiles(path.join(localDir, rootRel), rootRel.replace(/\\/g, '/'), files);
    }
  }
  if (files.length === 0) {
    walkSourceFiles(localDir, '', files);
  }
  console.log(`  [scan] ${files.length} source files found`);

  const keywords = collectKeywordsForRepo(repo, taxonomy);
  const scored = [];
  for (const f of files) {
    const res = scoreAndSliceFile(f, keywords);
    if (res) scored.push(res);
  }
  scored.sort((a, b) => b.score - a.score);

  const selectedFiles = [];
  let charBudget = MAX_TOTAL_CODE_CHARS;
  for (const item of scored) {
    if (selectedFiles.length >= MAX_FILES_PER_REPO) break;
    if (item.charCount > charBudget && selectedFiles.length >= 4) continue;
    selectedFiles.push({
      filePath: item.filePath,
      totalLines: item.totalLines,
      score: item.score,
      matchedKeywords: item.matchedKeywords,
      excerpts: item.excerpts,
    });
    charBudget -= item.charCount;
  }

  console.log(
    `  [select] ${selectedFiles.length} high-signal files (~${Math.round((MAX_TOTAL_CODE_CHARS - charBudget) / 1000)}k chars)`
  );

  let issuesAndPrs = [];
  if (!skipPrs) {
    issuesAndPrs = await collectIssuesAndPrs(repo, githubToken);
    console.log(`  [github] ${issuesAndPrs.length} merged PRs/issues collected`);
  }

  const outPath = path.join(COLLECTED_DIR, `${repo.id}.json`);
  writeJson(outPath, {
    collectedAt: new Date().toISOString(),
    repoId: repo.id,
    repoName: repo.name,
    github: repo.github,
    category: repo.category,
    wave: repo.wave,
    focusChapters: repo.focusChapters,
    analysisFocus: repo.analysisFocus,
    commitSha,
    commitDate,
    totalScannedFiles: files.length,
    topDirectorySample: files.slice(0, 80).map((f) => f.relPath),
    selectedFiles,
    issuesAndPrs,
  });
  console.log(`  [saved] data/collected/${repo.id}.json`);
}

async function main() {
  const args = parseArgs();
  const reposConfig = loadReposConfig();
  const taxonomy = loadTaxonomyConfig();
  const targets = filterRepos(reposConfig.repos, args);

  if (targets.length === 0) {
    console.error('대상 레포가 없습니다. --wave 1 | --repo opencode,deepagents | --all 옵션을 확인하세요.');
    process.exit(1);
  }

  const githubToken = args['skip-prs'] ? null : getGithubToken();
  if (!args['skip-prs']) {
    console.log(
      githubToken
        ? '[GitHub API] 인증 토큰 감지됨 (높은 Rate Limit 적용)'
        : '[GitHub API] 비인증 모드 (Rate Limit 낮음 — gh auth login 또는 GITHUB_TOKEN 설정 권장)'
    );
  }

  ensureDir(COLLECTED_DIR);
  for (const repo of targets) {
    try {
      await collectRepo(repo, taxonomy, {
        shouldPull: Boolean(args.pull),
        skipPrs: Boolean(args['skip-prs']),
        githubToken,
      });
    } catch (err) {
      console.error(`  [ERROR] ${repo.id} 수집 실패: ${err.message}`);
    }
  }
  console.log('\n[Collect 완료] 다음 단계: npm run pass1:wave1 (또는 node harness/02_pass1.mjs --wave 1)');
}

main();
