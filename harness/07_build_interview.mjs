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

const INTERVIEW_DIR = path.join(DOCS_DIR, 'interview');

const TRACKS = [
  {
    id: '01-context-memory-planning',
    title: 'Part 1. Context, Memory & Planning (Ch.01~03, 19)',
    chapters: ['01', '02', '03', '19'],
    questionCount: 25,
  },
  {
    id: '02-tools-recovery-loop-state',
    title: 'Part 2. Tool Calling, Recovery, Loop & State (Ch.04~07, 16)',
    chapters: ['04', '05', '06', '07', '16'],
    questionCount: 25,
  },
  {
    id: '03-multiagent-hitl-rag-security',
    title: 'Part 3. Multi-Agent, HITL, RAG & Security (Ch.08~10, 17)',
    chapters: ['08', '09', '10', '17'],
    questionCount: 25,
  },
  {
    id: '04-eval-obs-cost-concurrency-reliability',
    title: 'Part 4. Evaluation, Observability, Cost, Streaming & Reliability (Ch.11~15, 18)',
    chapters: ['11', '12', '13', '14', '15', '18'],
    questionCount: 25,
  },
];

const SYSTEM_PROMPT = `# Role
당신은 빅테크·AI 스타트업의 Staff AI Agent Engineer 면접관입니다.
제공된 오픈소스 분석 교과서(실제 커밋·상수·PR 근거 포함)만을 바탕으로, **AI Agent 엔지니어 기술 면접에서 합격/불합격을 가르는 실전 심층 질문집**을 작성하십시오.

# 절대 규칙
1. 모든 질문의 모범 답변에는 **반드시 입력 문서에서 확인된 실제 오픈소스 사례 2개 이상(함수명·상수·PR 번호 등)**을 트레이드오프 근거로 포함하십시오.
2. 입력에 없는 상수나 PR 번호를 창작하지 마십시오.
3. 단순 정의 질문("RAG란 무엇인가?")은 금지합니다. **"프로덕션 장애 상황 → 설계 선택 → 트레이드오프 → 꼬리 질문"** 구조의 시니어/미드레벨 실전 질문만 출제하십시오.
4. 바깥쪽 \`\`\`markdown 펜스로 감싸지 말고 \`---\` YAML Frontmatter로 시작하십시오.

# 출력 포맷
---
track: "{trackId}"
title: "{trackTitle} — AI Agent 기술 면접 25선"
---

# {trackTitle} — 실전 기술 면접 25문 25답

각 문항을 아래 형식으로 25개 작성하십시오:

### Q{번호}. {실전 면접 질문}
- **출제 의도:** 면접관이 확인하려는 핵심 역량 1줄
- **모범 답변 구조 (트레이드오프 중심):**
  - 핵심 결론 + 실제 오픈소스 비교 근거 (예: Deep Agents vs OpenCode vs Cline 등 구체적 상수/PR 포함)
- **단골 꼬리 질문:** "그럼 만약 ... 상황이라면 어떻게 바꾸시겠습니까?" + 핵심 방어 포인트 2줄
- **감점 답변 (주의):** 초보가 흔히 하는 피상적 답변 1줄
`;

async function main() {
  const args = parseArgs();
  const taxonomy = loadTaxonomyConfig();
  const model = args.model || 'claude-opus-5-5';
  const concurrency = Number(args.concurrency || 4);
  const budget = Number(args.budget || process.env.BUDGET_LIMIT_USD || 82);
  const force = Boolean(args.force);

  ensureDir(INTERVIEW_DIR);
  console.log(`=== AI Agent 기술 면접 100문 100답 생성 (4개 트랙 × 25문항, model=${model}) ===`);

  const results = await runWithConcurrency(TRACKS, concurrency, async (track) => {
    const outPath = path.join(INTERVIEW_DIR, `${track.id}.md`);
    if (!force && fs.existsSync(outPath)) {
      console.log(`[resume-skip] interview/${track.id}`);
      return { id: track.id, status: 'skipped' };
    }

    const snippets = [];
    for (const chId of track.chapters) {
      const ch = taxonomy.chapters.find((c) => c.id === chId);
      if (!ch) continue;
      // Prefer playbooks if built, else extract condensed chapter sections
      const pbPath = path.join(DOCS_DIR, 'playbooks', `${ch.slug}.md`);
      if (fs.existsSync(pbPath)) {
        snippets.push(`=== PLAYBOOK Ch.${ch.id} ${ch.title} ===\n${fs.readFileSync(pbPath, 'utf8')}`);
      }
      for (const prob of ch.problems) {
        const pPath = path.join(DOCS_DIR, 'chapters', ch.slug, `${prob.slug}.md`);
        if (fs.existsSync(pPath)) {
          const text = fs.readFileSync(pPath, 'utf8');
          // Take key highlights: comparison table + interview section + first 4500 chars
          const interviewIdx = text.indexOf('## 7.');
          const tableIdx = text.indexOf('## 4.');
          const excerpt =
            text.slice(0, 4000) +
            (tableIdx > 0 ? '\n...\n' + text.slice(tableIdx, tableIdx + 3500) : '') +
            (interviewIdx > 0 ? '\n...\n' + text.slice(interviewIdx) : '');
          snippets.push(`=== CHAPTER ${prob.id}: ${prob.title} ===\n${excerpt}`);
        }
      }
    }

    const combined = snippets.join('\n\n').slice(0, 160_000);
    const userPrompt = [
      `# 트랙 정보`,
      `- trackId: ${track.id}`,
      `- trackTitle: ${track.title}`,
      `- 출제 문항 수: 정확히 ${track.questionCount}문항 (Q1 ~ Q${track.questionCount})`,
      ``,
      `# 근거 교과서 자료`,
      combined,
    ].join('\n');

    try {
      console.log(`[Interview 시작] ${track.title}`);
      const res = await callClaude({
        systemPrompt: SYSTEM_PROMPT,
        userPrompt,
        model,
        maxTokens: 28000,
        taskLabel: `interview:${track.id}`,
        backend: 'api',
        budgetLimitUsd: budget,
      });

      let md = res.text.trim();
      if (md.startsWith('```markdown') || md.startsWith('```md')) {
        md = md.replace(/^```(?:markdown|md)\s*\n/, '').replace(/\n```\s*$/, '');
      }
      fs.writeFileSync(outPath, md + '\n', 'utf8');
      console.log(
        `[Interview 완료] docs/interview/${track.id}.md | 비용 $${res.costUsd.toFixed(3)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
      );
      return { id: track.id, status: 'ok', costUsd: res.costUsd };
    } catch (err) {
      console.error(`[ERROR] Interview 실패 (${track.id}): ${err.message}`);
      return { id: track.id, status: 'error', error: err.message };
    }
  });

  // Write index
  const idxLines = [
    `# AI Agent 엔지니어 기술 면접 100문 100답 (실제 오픈소스 근거판)`,
    ``,
    `> 34개 오픈소스 AI Agent 코드베이스와 PR 의사결정에 기반한 실전 면접 Q&A 100선입니다.`,
    ``,
    ...TRACKS.map((t) => `- [${t.title}](./${t.id}.md)`),
  ];
  fs.writeFileSync(path.join(INTERVIEW_DIR, 'README.md'), idxLines.join('\n') + '\n', 'utf8');

  const ok = results.filter((r) => r?.status === 'ok').length;
  const errCount = results.filter((r) => r?.status === 'error').length;
  console.log(`\n[Interview 종료] 성공 ${ok} / 오류 ${errCount} | 누적 비용 $${getTotalSpentUsd().toFixed(2)}`);
}

main();
