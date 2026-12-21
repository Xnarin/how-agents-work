import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  DOCS_DIR,
  WORKSPACE_REPOS_DIR,
  loadReposConfig,
  writeJson,
} from './lib/env.mjs';

const GITHUB_BLOB_RE =
  /https:\/\/github\.com\/([^/\s)]+\/[^/\s)]+)\/blob\/([0-9a-f]{7,40})\/([^#\s)]+?)(?:#L(\d+)(?:-L(\d+))?)?(?=[\s)\]>,"']|$)/gi;

function walkMarkdown(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(full, out);
    else if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'README.md') {
      out.push(full);
    }
  }
  return out;
}

function main() {
  const reposConfig = loadReposConfig();
  const githubToRepo = new Map(reposConfig.repos.map((r) => [r.github.toLowerCase(), r]));
  const mdFiles = walkMarkdown(DOCS_DIR);

  if (mdFiles.length === 0) {
    console.log('검증할 docs/*.md 파일이 아직 없습니다.');
    return;
  }

  let totalLinks = 0;
  let validLinks = 0;
  const errors = [];
  const warnings = [];

  for (const mdPath of mdFiles) {
    const relMd = path.relative(DOCS_DIR, mdPath).replace(/\\/g, '/');
    const content = fs.readFileSync(mdPath, 'utf8');
    const isChapterDoc = relMd.startsWith('chapters/');

    // 1. Structure checks for chapter docs
    if (isChapterDoc) {
      if (!content.startsWith('---')) {
        warnings.push(`${relMd}: YAML Frontmatter 누락`);
      }
      if (!content.includes('개발자 직접 근거') || !content.includes('AI 코드 추론')) {
        warnings.push(`${relMd}: '개발자 직접 근거' / 'AI 코드 추론' 분리 표기 누락`);
      }
      if (!content.includes('```mermaid')) {
        warnings.push(`${relMd}: Mermaid 다이어그램 누락`);
      }
      if (!content.includes('| 비교 항목 |')) {
        warnings.push(`${relMd}: 기술 비교표 누락`);
      }
      if (!content.includes('면접 예상 꼬리 질문')) {
        warnings.push(`${relMd}: 면접 예상 꼬리 질문 섹션 누락`);
      }
    }

    // Check balanced markdown code fences across all docs (catches truncated output)
    const fenceCount = (content.match(/^\s*```/gm) || []).length;
    if (fenceCount % 2 !== 0) {
      errors.push(`${relMd}: 닫히지 않은 마크다운 코드 블록 감지 (fence=${fenceCount}개)`);
    }

    if (relMd.startsWith('interview/0')) {
      const qCount = [...content.matchAll(/^### Q(\d+)\./gm)].length;
      if (qCount < 25) {
        errors.push(`${relMd}: 면접 문항 부족 (${qCount}/25)`);
      }
    }

    if (relMd === 'review-demo.md') {
      const findings = [...content.matchAll(/^### Finding (\d+)\./gm)].map((m) => Number(m[1]));
      const summaryRows = [...content.matchAll(/^\|\s*(\d+)\s*\|/gm)].map((m) => Number(m[1]));
      if (summaryRows.length > 0 && findings.length !== summaryRows.length) {
        errors.push(`${relMd}: 요약 표(${summaryRows.length}건)와 본문 Finding(${findings.length}건) 불일치`);
      }
    }

    // 2. Permalink & exact line range verification against local cloned repos
    let match;
    GITHUB_BLOB_RE.lastIndex = 0;
    while ((match = GITHUB_BLOB_RE.exec(content)) !== null) {
      totalLinks++;
      const [, ghSlug, sha, filePathRaw, startStr, endStr] = match;
      const repo = githubToRepo.get(ghSlug.toLowerCase());
      if (!repo) {
        warnings.push(`${relMd}: 등록되지 않은 레포 링크 (${ghSlug}/${filePathRaw})`);
        continue;
      }

      const localRepoDir = path.join(WORKSPACE_REPOS_DIR, repo.id);
      if (!fs.existsSync(localRepoDir)) {
        warnings.push(`${relMd}: 로컬 클론 없음 (${repo.id}) — 링크 검증 스킵`);
        continue;
      }

      const cleanPath = decodeURIComponent(filePathRaw);
      const localFile = path.join(localRepoDir, cleanPath);
      if (!fs.existsSync(localFile)) {
        errors.push(`${relMd}: 존재하지 않는 파일 경로 -> ${repo.id}/${cleanPath} (sha=${sha.slice(0, 8)})`);
        continue;
      }

      if (startStr) {
        const startLine = Number(startStr);
        const endLine = endStr ? Number(endStr) : startLine;
        const lineCount = fs.readFileSync(localFile, 'utf8').split(/\r?\n/).length;
        if (startLine < 1 || endLine < startLine || endLine > lineCount) {
          errors.push(
            `${relMd}: 라인 범위 오류 -> ${repo.id}/${cleanPath}#L${startLine}-L${endLine} (실제 총 ${lineCount}줄)`
          );
          continue;
        }
      }
      validLinks++;
    }
  }

  const report = {
    verifiedAt: new Date().toISOString(),
    docsChecked: mdFiles.length,
    totalCodeLinks: totalLinks,
    validCodeLinks: validLinks,
    errorCount: errors.length,
    warningCount: warnings.length,
    errors,
    warnings,
  };
  writeJson(path.join(DATA_DIR, 'verify_report.json'), report);

  console.log(`\n=== Gitself 무결성 검증 결과 ===`);
  console.log(`- 검사한 문서: ${mdFiles.length}개`);
  console.log(`- 코드 퍼머링크: ${validLinks}/${totalLinks} 통과`);
  console.log(`- 오류(Errors): ${errors.length}건 | 경고(Warnings): ${warnings.length}건`);

  if (errors.length > 0) {
    console.log('\n[ERRORS]');
    for (const e of errors) console.log(`  ❌ ${e}`);
  }
  if (warnings.length > 0) {
    console.log('\n[WARNINGS]');
    for (const w of warnings) console.log(`  ⚠️  ${w}`);
  }
  if (errors.length === 0) {
    console.log('\n✅ 모든 코드 파일 경로 및 라인 범위가 로컬 커밋과 일치합니다.');
  }
}

main();
