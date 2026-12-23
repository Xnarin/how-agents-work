import fs from 'node:fs';
import path from 'node:path';
import {
  DATA_DIR,
  DOCS_DIR,
  ROOT_DIR,
  WORKSPACE_REPOS_DIR,
  loadReposConfig,
  writeJson,
} from './lib/env.mjs';

const GITHUB_BLOB_RE =
  /https:\/\/github\.com\/([^/\s)]+\/[^/\s)]+)\/blob\/([0-9a-f]{7,40})\/([^#\s)]+?)(?:#L(\d+)(?:-L(\d+))?)?(?=[\s)\]>,"']|$)/gi;

const STRUCTURE_ONLY = process.argv.includes('--structure-only');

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

function checkPlaybookSkillSync(errors) {
  const playbooksDir = path.join(DOCS_DIR, 'playbooks');
  const skillRefsDir = path.join(ROOT_DIR, 'skills', 'how-agents-work', 'references');
  if (!fs.existsSync(playbooksDir) || !fs.existsSync(skillRefsDir)) return;

  for (const entry of fs.readdirSync(playbooksDir)) {
    if (!entry.endsWith('.md') || entry === 'README.md') continue;
    const src = path.join(playbooksDir, entry);
    const dst = path.join(skillRefsDir, entry);
    if (!fs.existsSync(dst)) {
      errors.push(`skills/how-agents-work/references/${entry}: 누락됨 (docs/playbooks/${entry}와 미동기화)`);
      continue;
    }
    const srcNorm = fs.readFileSync(src, 'utf8').replace(/\r\n/g, '\n').replace(/\uFE0F/g, '');
    const dstNorm = fs.readFileSync(dst, 'utf8').replace(/\r\n/g, '\n').replace(/\uFE0F/g, '');
    if (srcNorm !== dstNorm) {
      errors.push(`skills/how-agents-work/references/${entry}: docs/playbooks/${entry}와 내용 불일치`);
    }
  }
}

function main() {
  const reposConfig = loadReposConfig();
  const githubToRepo = new Map(reposConfig.repos.map((r) => [r.github.toLowerCase(), r]));
  const mdFiles = walkMarkdown(DOCS_DIR);

  if (mdFiles.length === 0) {
    console.error('검증할 docs/*.md 파일이 없습니다.');
    process.exitCode = 1;
    return;
  }

  let totalLinks = 0;
  let validLinks = 0;
  const missingRepos = new Set();
  const errors = [];
  const warnings = [];

  for (const mdPath of mdFiles) {
    const relMd = path.relative(DOCS_DIR, mdPath).replace(/\\/g, '/');
    const content = fs.readFileSync(mdPath, 'utf8');
    const isChapterDoc = relMd.startsWith('chapters/');

    // 1. Structure checks (always run in both --structure-only and full mode)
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

    // 2. Permalink & exact line range verification against local cloned repos (full mode only)
    if (!STRUCTURE_ONLY) {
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
          missingRepos.add(repo.id);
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
  }

  checkPlaybookSkillSync(errors);

  if (!STRUCTURE_ONLY && missingRepos.size > 0) {
    errors.push(
      `외부 오픈소스 로컬 클론 ${missingRepos.size}개 누락 (${[...missingRepos].slice(0, 5).join(', ')}...): ` +
        `전체 퍼머링크 검증을 수행할 수 없습니다. 외부 클론 없는 CI 환경에서는 'npm run verify:ci' (--structure-only)를 사용하세요.`
    );
  }

  if (STRUCTURE_ONLY) {
    console.log(`\n=== Gitself 문서 구조 검증 결과 (--structure-only / CI 모드) ===`);
    console.log(`- 검사한 문서: ${mdFiles.length}개`);
    console.log(`- 스킬 플레이북 동기화 검사: 포함`);
    console.log(`- 외부 레포 퍼머링크 검증: 제외됨 (로컬 클론 필요 -> npm run verify)`);
    console.log(`- 오류(Errors): ${errors.length}건 | 경고(Warnings): ${warnings.length}건`);
  } else {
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
  }

  if (errors.length > 0) {
    console.error('\n[ERRORS]');
    for (const e of errors) console.error(`  ❌ ${e}`);
    process.exitCode = 1;
    return;
  }
  if (warnings.length > 0) {
    console.log('\n[WARNINGS]');
    for (const w of warnings) console.log(`  ⚠️  ${w}`);
  }
  if (STRUCTURE_ONLY) {
    console.log('\n✅ 문서 구조, 코드 펜스, 면접 문항, 플레이북-스킬 동기화 검증을 모두 통과했습니다.');
  } else {
    console.log('\n✅ 모든 코드 파일 경로 및 라인 범위가 로컬 커밋과 일치합니다.');
  }
}

main();
