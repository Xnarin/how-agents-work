import fs from 'node:fs';
import path from 'node:path';
import { DOCS_DIR, ROOT_DIR, loadDotEnv } from './lib/env.mjs';
import { callClaude, getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

const DEMO_PATH = path.join(DOCS_DIR, 'review-demo.md');

function numberLines(filePath, from, to) {
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .slice(from - 1, to)
    .map((line, idx) => `L${String(from + idx).padStart(3, '0')}: ${line}`)
    .join('\n');
}

async function main() {
  let existing = fs.readFileSync(DEMO_PATH, 'utf8');

  // Ensure explicit execution-condition note is present at top
  const condNote = `> *실행 조건: 일반 스킬의 1~2개 자동 라우팅 대신, 에러 복구·동시성·신뢰성·스트리밍 4개 플레이북(\`05\`, \`14\`, \`15\`, \`18\`)을 명시적으로 로드한 집중 감사(deep-audit) 조건으로 실행했습니다.*`;
  if (!existing.includes('실행 조건:')) {
    existing = existing.replace(
      '직접 실행해 얻은 원본 리뷰 결과입니다.',
      `직접 실행해 얻은 원본 리뷰 결과입니다.  \n${condNote}`
    );
  }

  const llmTail = numberLines(path.join(ROOT_DIR, 'harness', 'lib', 'llm.mjs'), 185, 293);
  const systemPrompt = `당신은 기존 리뷰 리포트의 끊긴 지점(Finding 5 코드 블록 중간)부터 자연스럽게 이어서 문서를 완결하는 시니어 엔지니어입니다.

절대 규칙:
1. 앞부분 내용을 절대 반복하지 마십시오.
2. 정확히 마지막 줄 \`function isRetryableStatus(s) { return s === 408 || s === 429 || s === 529 || (s >= 500 &&\` 바로 다음 토큰부터 이어서 Finding 5 코드 블록을 닫고(\`\`\`), Finding 5의 Verification test를 작성한 뒤, 요약 표의 6번 항목인 **\`### Finding 6. claude-cli 경로: UTF-8 청크 깨짐, 타임아웃 없음, stdin EPIPE 미처리, stopReason 위조 [Medium]\`** 전체를 동일한 형식(Location, Current behavior, Failure mode, Open-source precedent, Recommended change, Verification test)으로 작성하고 문서를 깔끔하게 마무리하십시오.
3. 제공된 \`harness/lib/llm.mjs\` 실제 라인 번호만 인용하고, 없는 외부 GitHub URL을 창작하지 마십시오(외부 근거가 필요하면 기존 본문에 이미 등장한 근거만 언급하거나 [Architecture Inference]로 명시).
4. 이모지(📌, 🧠, ✅ 등)를 사용하지 마십시오.
5. 바깥쪽 \`\`\`markdown 코드 펜스로 감싸지 마십시오.`;

  const userPrompt = [
    `# 기존 미완성 리뷰 문서 끝부분`,
    existing.slice(-3500),
    ``,
    `# 참조 소스코드: harness/lib/llm.mjs (L185-L293)`,
    '```javascript',
    llmTail,
    '```',
    ``,
    `정확히 끊긴 \`(s >= 500 &&\` 바로 뒤부터 이어서 Finding 5 완결 + Finding 6 전체까지 작성해 주세요.`,
  ].join('\n');

  console.log('[Review Demo 이어쓰기] Finding 5 마무리 + Finding 6 완결 (claude-opus-5-5)...');
  const res = await callClaude({
    systemPrompt,
    userPrompt,
    model: 'claude-opus-5-5',
    maxTokens: 12000,
    taskLabel: 'review-demo:complete',
    backend: 'api',
    budgetLimitUsd: Number(process.env.BUDGET_LIMIT_USD || 88),
  });

  if (res.stopReason !== 'end_turn') {
    throw new Error(`이어쓰기 미완료: stopReason=${res.stopReason}`);
  }

  let addition = res.text;
  if (addition.startsWith('```markdown') || addition.startsWith('```md')) {
    addition = addition.replace(/^```(?:markdown|md)\s*\n/, '').replace(/\n```\s*$/, '');
  }

  const trimmedEnd = existing.trimEnd();
  const needsSpace = !trimmedEnd.endsWith(' ') && !addition.startsWith(' ') && !addition.startsWith('\n');
  const merged = trimmedEnd + (needsSpace ? ' ' : '') + addition.trimEnd() + '\n';

  // Strict verification gates before saving
  const fenceCount = (merged.match(/^\s*```/gm) || []).length;
  if (fenceCount % 2 !== 0) {
    throw new Error(`저장 중단: 코드 블록 불균형 (fenceCount=${fenceCount})`);
  }
  const summaryRows = [...merged.matchAll(/^\|\s*(\d+)\s*\|/gm)].length;
  const findings = [...merged.matchAll(/^### Finding (\d+)\./gm)].length;
  if (findings !== summaryRows) {
    throw new Error(`저장 중단: 요약 표(${summaryRows}) != Finding(${findings})`);
  }

  fs.writeFileSync(DEMO_PATH, merged, 'utf8');
  console.log(
    `[Review Demo 완결 성공] Findings ${findings}/${summaryRows} | fences=${fenceCount} (balanced) | 비용 $${res.costUsd.toFixed(3)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
  );
}

main();
