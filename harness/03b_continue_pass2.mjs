import fs from 'node:fs';
import path from 'node:path';
import {
  DOCS_DIR,
  PASS1_DIR,
  loadDotEnv,
  loadTaxonomyConfig,
  parseArgs,
  readJson,
  runWithConcurrency,
} from './lib/env.mjs';
import { callClaude, getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

const CONTINUATION_SYSTEM_PROMPT = `# Role
당신은 실제 오픈소스 코드를 해부해 『AI Agent Engineering 실전 교과서』를 집필 중인 수석 AI 시스템 엔지니어입니다.

# 작업 지시
사용자가 제공하는 마크다운 문서는 앞서 집필하다가 출력 길이 한도로 **정확히 마지막 줄에서 중단된 미완성 원고**입니다.
당신의 임무는 **이미 작성된 앞부분을 절대 반복하지 말고**, 중단된 지점 바로 다음부터 자연스럽게 이어서 문서의 마지막 섹션까지 완결하는 것입니다.

# 필수 규칙
1. 앞부분의 제목, YAML Frontmatter, 이미 완료된 섹션을 다시 출력하지 마십시오.
2. 마지막 줄이 문장 중간에서 끊겼다면 그 문장/불릿을 자연스럽게 마무리한 뒤 다음 섹션으로 넘어가십시오.
3. 아래 미완성 섹션들 중 기존 원고에 아직 나오지 않은 섹션을 빠짐없이 작성하십시오:
   - (미완성인 경우) \`## 3. Issue · PR 의사결정 과정 추적\` 마무리 (Mermaid \`flowchart LR\` 최소 1개 포함)
   - \`## 4. 기술 비교표 및 선택 기준\` — 반드시 \`| 비교 항목 |\`으로 시작하는 마크다운 비교표 + If-Then 아키텍처 선택 가이드 포함
   - \`## 5. 내 프로젝트에 적용한다면? (실험 설계)\` — 실전 도메인 시나리오, Baseline(A)/후보(B, C)/하이브리드(D) 실험군, 측정 지표 및 검증 가설
   - \`## 6. 적용 조건 및 남은 한계\` — 엣지 케이스 및 프로덕션 체크리스트 3~5개
   - \`## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)\` — 시니어 면접 꼬리 질문 3~4개 + 트레이드오프 중심 모범 사고 흐름
4. 근거 분리 규칙 유지: PR/Issue/주석 확인 사실은 \`📌 개발자 직접 근거:\`, 코드 추론은 \`🧠 AI 코드 추론:\`으로 구분하십시오.
5. 코드 링크를 새로 추가할 때는 기존 원고에 이미 등장한 정확한 퍼머링크만 재참조하고, 없는 파일 경로나 라인 번호를 창작하지 마십시오.
6. 바깥쪽 \`\`\`markdown 펜스로 감싸지 말고 순수 마크다운 이어쓰기 텍스트만 출력하십시오.
`;

function needsContinuation(content) {
  const hasInterview = content.includes('면접 예상 꼬리 질문');
  const hasTable = content.includes('| 비교 항목 |');
  return !hasInterview || !hasTable;
}

function smartJoin(existing, addition) {
  const trimmedAdd = addition.replace(/^```(?:markdown|md)\s*\n/, '').replace(/\n```\s*$/, '');
  const trimmedEnd = existing.trimEnd();
  // If continuation starts with a heading or newline, separate cleanly with blank line
  if (/^\s*#{1,4}\s/.test(trimmedAdd) || /^\s*---/.test(trimmedAdd)) {
    return trimmedEnd + '\n\n' + trimmedAdd.trimStart() + '\n';
  }
  // If existing ended mid-line (e.g. ending with ':' or Korean syllable without punctuation)
  const lastLine = trimmedEnd.split('\n').pop() || '';
  if (lastLine.endsWith(':') || lastLine.endsWith('**') || /[가-힣a-zA-Z0-9,(\[]$/.test(lastLine)) {
    const needsSpace = !lastLine.endsWith(' ') && !trimmedAdd.startsWith(' ') && !trimmedAdd.startsWith('\n');
    return trimmedEnd + (needsSpace ? ' ' : '') + trimmedAdd + '\n';
  }
  return trimmedEnd + '\n' + trimmedAdd + '\n';
}

async function main() {
  const args = parseArgs();
  const taxonomy = loadTaxonomyConfig();
  const model = args.model || process.env.PASS2_MODEL || 'claude-opus-5-5';
  const concurrency = Number(args.concurrency || 5);
  const budget = Number(args.budget || process.env.BUDGET_LIMIT_USD || 95);

  const targets = [];
  for (const ch of taxonomy.chapters) {
    for (const prob of ch.problems) {
      const docPath = path.join(DOCS_DIR, 'chapters', ch.slug, `${prob.slug}.md`);
      if (!fs.existsSync(docPath)) continue;
      const content = fs.readFileSync(docPath, 'utf8');
      if (needsContinuation(content)) {
        targets.push({ chapter: ch, problem: prob, docPath, content });
      }
    }
  }

  console.log(`=== Pass 2 이어쓰기 완결 (${targets.length}개 미완성 문서, concurrency=${concurrency}, model=${model}) ===`);
  if (targets.length === 0) {
    console.log('모든 문서가 이미 완결되어 있습니다.');
    return;
  }

  const results = await runWithConcurrency(targets, concurrency, async (t) => {
    try {
      const missingParts = [];
      if (!t.content.includes('```mermaid')) missingParts.push('Mermaid 흐름도');
      if (!t.content.includes('| 비교 항목 |')) missingParts.push('## 4. 기술 비교표 및 선택 기준 (| 비교 항목 | 헤더 필수)');
      if (!t.content.includes('내 프로젝트에 적용한다면')) missingParts.push('## 5. 내 프로젝트에 적용한다면? (실험 설계)');
      if (!t.content.includes('적용 조건 및 남은 한계')) missingParts.push('## 6. 적용 조건 및 남은 한계');
      if (!t.content.includes('면접 예상 꼬리 질문')) missingParts.push('## 7. 면접 예상 꼬리 질문 (Deep-Dive Q&A)');

      console.log(`[이어쓰기 시작] ${t.problem.id} (누락: ${missingParts.length}개 섹션)`);
      const userPrompt = [
        `# 미완성 원고 (${t.problem.id}: ${t.problem.title})`,
        `아래 원고가 마지막 줄에서 끊겼습니다. 누락된 섹션 [${missingParts.join(', ')}]을 빠짐없이 포함해 정확히 끊긴 지점 다음부터 자연스럽게 이어서 완결하십시오.`,
        ``,
        `--- EXISTING DOCUMENT START ---`,
        t.content,
        `--- EXISTING DOCUMENT END (여기서 끊김 — 여기 바로 다음부터 이어쓰기) ---`,
      ].join('\n');

      const res = await callClaude({
        systemPrompt: CONTINUATION_SYSTEM_PROMPT,
        userPrompt,
        model,
        maxTokens: 16384,
        taskLabel: `pass2-continue:${t.problem.id}`,
        backend: process.env.LLM_BACKEND || 'api',
        budgetLimitUsd: budget,
      });

      const merged = smartJoin(t.content, res.text);
      fs.writeFileSync(t.docPath, merged, 'utf8');
      console.log(
        `[이어쓰기 완료] ${t.problem.id} (+${res.usage?.output_tokens || 0} tok) | 비용 $${res.costUsd.toFixed(3)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
      );
      return { id: t.problem.id, status: 'ok' };
    } catch (err) {
      console.error(`[ERROR] 이어쓰기 실패 (${t.problem.id}): ${err.message}`);
      return { id: t.problem.id, status: 'error', error: err.message };
    }
  });

  const ok = results.filter((r) => r?.status === 'ok').length;
  const errCount = results.filter((r) => r?.status === 'error').length;
  console.log(`\n[이어쓰기 종료] 성공 ${ok} / 오류 ${errCount} | 누적 비용 $${getTotalSpentUsd().toFixed(2)}`);
}

main();
