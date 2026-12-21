import fs from 'node:fs';
import path from 'node:path';
import {
  DOCS_DIR,
  ROOT_DIR,
  ensureDir,
  loadDotEnv,
  loadTaxonomyConfig,
  parseArgs,
  runWithConcurrency,
} from './lib/env.mjs';
import { callClaude, getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

const PLAYBOOKS_DIR = path.join(DOCS_DIR, 'playbooks');
const SKILL_REFS_DIR = path.join(ROOT_DIR, 'skills', 'how-agents-work', 'references');

const SYSTEM_PROMPT = `# Role
당신은 실제 34개 AI Agent 오픈소스 코드를 분석해 완성한 교과서를, **엔지니어와 코딩 에이전트(Agent Skill)가 즉시 참고할 수 있는 초고밀도 1장짜리 실전 플레이북**으로 압축하는 시니어 AI 시스템 아키텍트입니다.

# 목표
주어진 챕터의 전체 분석 문서들을 바탕으로, 중복을 제거하고 **실제 구현과 설계 의사결정에 바로 쓰이는 핵심만** 정제해 작성하십시오.

# 절대 규칙
1. 입력 문서에 없는 오픈소스 상수, PR 번호, 코드 퍼머링크를 절대 창작하지 마십시오.
2. 입력 문서에 등장한 **가장 핵심적인 GitHub 퍼머링크 4~6개**를 정확히 그대로 유지해 인용하십시오.
3. 전체 길이는 에이전트 스킬이 컨텍스트 부담 없이 1초 만에 읽을 수 있도록 **140~220줄 내외의 초고밀도 마크다운**으로 유지하십시오.
4. 한국어 중심이되, 글로벌 Agent Skill 호환을 위해 핵심 패턴명·상수·코드·If-Then 키워드는 영문 병기하십시오.
5. 바깥쪽 \`\`\`markdown 펜스로 감싸지 말고 \`---\` YAML Frontmatter로 시작하십시오.

# 출력 포맷
---
chapter: "{chapterId}"
title: "{chapterTitle} — 실전 설계 플레이북"
repos: [핵심 참조 레포 목록]
---

# Chapter {chapterId}. {chapterTitle} — 실전 플레이북 (Decision & Code Recipe)

> **한 줄 핵심 원칙:** ...

## 1. If-Then 아키텍처 의사결정 트리 (Decision Matrix)
| 상황 / 제약 조건 | 권장 패턴 | 대표 오픈소스 & 실제 근거 | 피해야 할 안티패턴 |
|---|---|---|---|
(4~6개 구체적 조건)

## 2. 오픈소스 검증 핵심 상수 & PR 교훈 (Quick Reference)
- **Repo명:** 핵심 상수/임계값, 실제 PR 번호(있는 경우), 실전 교훈 1줄 + [코드 링크](원본 퍼머링크)
(4~6개 불릿)

## 3. 최소 실행 참조 구현 패턴 (Minimal Reference Pattern)
- 위 오픈소스들의 검증된 아이디어를 결합해 내 프로젝트에 바로 옮길 수 있는 **깔끔한 Python 또는 TypeScript 핵심 패턴 코드 (40~70줄)** — 엣지 케이스 방어 주석 포함.

## 4. 프로덕션 체크리스트 (Ship Checklist)
- [ ] 체크항목 1 (구체적 실패 모드 방어)
- [ ] 체크항목 2
- [ ] 체크항목 3
- [ ] 체크항목 4
- [ ] 체크항목 5
`;

async function main() {
  const args = parseArgs();
  const taxonomy = loadTaxonomyConfig();
  const model = args.model || 'claude-opus-5-5';
  const concurrency = Number(args.concurrency || 4);
  const budget = Number(args.budget || process.env.BUDGET_LIMIT_USD || 82);
  const force = Boolean(args.force);

  ensureDir(PLAYBOOKS_DIR);
  ensureDir(SKILL_REFS_DIR);

  const chapterFilter = args.chapter
    ? new Set(String(args.chapter).split(',').map((s) => s.trim().padStart(2, '0')))
    : null;
  const targets = taxonomy.chapters.filter((ch) => !chapterFilter || chapterFilter.has(ch.id));

  console.log(`=== 19개 챕터 실전 플레이북 생성 (${targets.length}개, concurrency=${concurrency}, model=${model}) ===`);

  const results = await runWithConcurrency(targets, concurrency, async (ch) => {
    const outPath = path.join(PLAYBOOKS_DIR, `${ch.slug}.md`);
    const skillRefPath = path.join(SKILL_REFS_DIR, `${ch.slug}.md`);

    if (!force && fs.existsSync(outPath)) {
      fs.copyFileSync(outPath, skillRefPath);
      console.log(`[resume-skip] ${ch.slug}`);
      return { id: ch.id, status: 'skipped' };
    }

    const sourceDocs = [];
    for (const p of ch.problems) {
      const pPath = path.join(DOCS_DIR, 'chapters', ch.slug, `${p.slug}.md`);
      if (fs.existsSync(pPath)) {
        sourceDocs.push(`=== PROBLEM ${p.id}: ${p.title} ===\n${fs.readFileSync(pPath, 'utf8')}`);
      }
    }
    if (!sourceDocs.length) return { id: ch.id, status: 'missing' };

    // Keep user prompt focused if huge
    const combined = sourceDocs.join('\n\n').slice(0, 140_000);
    const userPrompt = [
      `# 대상 챕터: Chapter ${ch.id}. ${ch.title}`,
      `- 핵심 질문: ${ch.coreQuestion}`,
      `- 포함 문제: ${ch.problems.map((p) => `${p.id} ${p.title}`).join(' | ')}`,
      ``,
      `# 원천 교과서 문서`,
      combined,
    ].join('\n');

    try {
      console.log(`[Playbook 시작] Ch.${ch.id} ${ch.title}`);
      const res = await callClaude({
        systemPrompt: SYSTEM_PROMPT,
        userPrompt,
        model,
        maxTokens: 10240,
        taskLabel: `playbook:${ch.id}`,
        backend: 'api',
        budgetLimitUsd: budget,
      });

      let md = res.text.trim();
      if (md.startsWith('```markdown') || md.startsWith('```md')) {
        md = md.replace(/^```(?:markdown|md)\s*\n/, '').replace(/\n```\s*$/, '');
      }
      fs.writeFileSync(outPath, md + '\n', 'utf8');
      fs.writeFileSync(skillRefPath, md + '\n', 'utf8');
      console.log(
        `[Playbook 완료] docs/playbooks/${ch.slug}.md | 비용 $${res.costUsd.toFixed(3)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
      );
      return { id: ch.id, status: 'ok', costUsd: res.costUsd };
    } catch (err) {
      console.error(`[ERROR] Playbook 실패 (Ch.${ch.id}): ${err.message}`);
      return { id: ch.id, status: 'error', error: err.message };
    }
  });

  const ok = results.filter((r) => r?.status === 'ok').length;
  const errCount = results.filter((r) => r?.status === 'error').length;
  console.log(`\n[Playbook 종료] 성공 ${ok} / 오류 ${errCount} | 누적 비용 $${getTotalSpentUsd().toFixed(2)}`);
}

main();
