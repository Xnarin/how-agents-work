import fs from 'node:fs';
import path from 'node:path';
import { DOCS_DIR, ROOT_DIR, ensureDir, loadDotEnv, runWithConcurrency } from './lib/env.mjs';
import { callClaude, getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

const INTERVIEW_DIR = path.join(DOCS_DIR, 'interview');
const SKILL_INTERVIEW_REFS = path.join(ROOT_DIR, 'skills', 'agent-interview-drill', 'references');

const SYSTEM_PROMPT = `# Role
당신은 Staff AI Agent Engineer 기술 면접관입니다.
주어진 문서는 총 25문항(Q1~Q25) 중 출력 한도로 마지막 문항 도중에 끊긴 미완성 면접 질문집입니다.

# 절대 규칙
1. 앞부분(이미 완료된 문항들)을 절대 반복하지 마십시오.
2. 정확히 끊긴 마지막 문항의 문장부터 자연스럽게 이어서 완결하고, 그 다음 번호부터 **정확히 Q25까지** 빠짐없이 작성하십시오.
3. 각 문항은 기존 포맷(### Q{번호}. ... / 출제 의도 / 모범 답변 구조 / 단골 꼬리 질문 / 감점 답변)을 엄격히 유지하십시오.
4. 기존 문서에 등장한 오픈소스 근거(상수·PR·컴포넌트)의 밀도와 톤을 유지하되, 없는 PR 번호나 상수를 지어내지 마십시오.
5. 윈도우 이모지(📌, 🧠, ✅ 등)를 사용하지 마십시오.
6. 바깥쪽 \`\`\`markdown 펜스로 감싸지 말고 순수 이어쓰기 마크다운만 출력하십시오.
`;

function smartJoin(existing, addition) {
  const cleanAdd = addition.replace(/^```(?:markdown|md)\s*\n/, '').replace(/\n```\s*$/, '');
  const trimmedEnd = existing.trimEnd();
  if (/^\s*###\s+Q\d+/.test(cleanAdd)) {
    return trimmedEnd + '\n\n' + cleanAdd.trimStart() + '\n';
  }
  const lastLine = trimmedEnd.split('\n').pop() || '';
  const needsSpace =
    lastLine.length > 0 &&
    !lastLine.endsWith(' ') &&
    !cleanAdd.startsWith(' ') &&
    !cleanAdd.startsWith('\n') &&
    !/^[.,)\]:]/.test(cleanAdd);
  return trimmedEnd + (needsSpace ? ' ' : '') + cleanAdd + '\n';
}

async function main() {
  const files = fs
    .readdirSync(INTERVIEW_DIR)
    .filter((f) => /^0\d-.*\.md$/.test(f))
    .sort();

  const targets = files.map((name) => {
    const filePath = path.join(INTERVIEW_DIR, name);
    const content = fs.readFileSync(filePath, 'utf8');
    const qMatches = [...content.matchAll(/^### Q(\d+)\./gm)].map((m) => Number(m[1]));
    const lastQ = qMatches.length ? Math.max(...qMatches) : 0;
    return { name, filePath, content, count: qMatches.length, lastQ };
  });

  const incomplete = targets.filter((t) => t.lastQ < 25 || !t.content.trim().endsWith('.'));
  console.log(`=== 면접 100문항 완결 보강 (${incomplete.length}/${targets.length}개 파일) ===`);

  await runWithConcurrency(incomplete, 4, async (t) => {
    console.log(`[면접 보강 시작] ${t.name} (현재 ${t.count}문항, 마지막 Q${t.lastQ} → Q25까지)`);
    const userPrompt = [
      `# 미완성 면접 문서: ${t.name}`,
      `현재 Q${t.lastQ} 도중에 끊겼습니다. Q${t.lastQ}을 자연스럽게 마무리한 뒤 Q${t.lastQ + 1}부터 정확히 Q25까지 완결하십시오.`,
      ``,
      `--- EXISTING DOCUMENT (TAIL 18,000 CHARS) ---`,
      t.content.slice(-18000),
      `--- END OF EXISTING DOCUMENT (여기서 끊김 — 바로 다음부터 이어쓰기) ---`,
    ].join('\n');

    const res = await callClaude({
      systemPrompt: SYSTEM_PROMPT,
      userPrompt,
      model: 'claude-opus-5-5',
      maxTokens: 16384,
      taskLabel: `interview-complete:${t.name}`,
      backend: 'api',
      budgetLimitUsd: Number(process.env.BUDGET_LIMIT_USD || 88),
    });

    const merged = smartJoin(t.content, res.text);
    fs.writeFileSync(t.filePath, merged, 'utf8');
    const finalCount = [...merged.matchAll(/^### Q(\d+)\./gm)].length;
    console.log(
      `[면접 보강 완료] ${t.name}: 총 ${finalCount}문항 | 비용 $${res.costUsd.toFixed(3)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
    );
  });

  // Sync all 4 tracks into skills/agent-interview-drill/references/ for standalone install
  ensureDir(SKILL_INTERVIEW_REFS);
  let grandTotal = 0;
  for (const name of files) {
    const src = path.join(INTERVIEW_DIR, name);
    const dst = path.join(SKILL_INTERVIEW_REFS, name);
    fs.copyFileSync(src, dst);
    const cnt = [...fs.readFileSync(src, 'utf8').matchAll(/^### Q(\d+)\./gm)].length;
    grandTotal += cnt;
    console.log(`  [sync] ${name}: ${cnt}문항 → skills/agent-interview-drill/references/${name}`);
  }
  console.log(`\n✅ 총 면접 문항 수: ${grandTotal} / 100`);
}

main();
