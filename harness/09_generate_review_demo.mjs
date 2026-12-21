import fs from 'node:fs';
import path from 'node:path';
import { DOCS_DIR, ROOT_DIR, loadDotEnv } from './lib/env.mjs';
import { callClaude, getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

const SKILL_DIR = path.join(ROOT_DIR, 'skills', 'how-agents-work');

function numberLines(filePath) {
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((line, idx) => `L${String(idx + 1).padStart(3, '0')}: ${line}`)
    .join('\n');
}

async function main() {
  const skillMd = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const refs = [
    '05-error-recovery.md',
    '14-concurrency.md',
    '15-reliability.md',
    '18-streaming-and-production-gateway.md',
  ]
    .map((f) => `### LOADED REFERENCE: references/${f}\n${fs.readFileSync(path.join(SKILL_DIR, 'references', f), 'utf8')}`)
    .join('\n\n');

  const llmCode = numberLines(path.join(ROOT_DIR, 'harness', 'lib', 'llm.mjs'));
  const pass1Code = numberLines(path.join(ROOT_DIR, 'harness', '02_pass1.mjs'));

  const systemPrompt = `${skillMd}\n\n---\n# Loaded References\n${refs}`;
  const userPrompt = [
    `Mode: Review`,
    `아래는 이 저장소(how-agents-work) 자체의 실제 LLM 실행 하네스 코드입니다.`,
    `\`how-agents-work\` 스킬의 **Review 모드**와 **Independent Failure-Mode Review** 원칙에 따라, 실제 프로덕션에서 터질 수 있는 결함을 우선순위(High/Medium) 순으로 5~6개 찾아 정밀 리뷰 리포트를 작성해 주세요.`,
    `모든 위치는 제공된 실제 파일 경로와 L001 라인 번호만 인용하고, 한국어로 작성하되 이모지(📌, 🧠, ✅ 등)는 쓰지 마세요.`,
    ``,
    `## FILE: harness/lib/llm.mjs`,
    '```javascript',
    llmCode,
    '```',
    ``,
    `## FILE: harness/02_pass1.mjs`,
    '```javascript',
    pass1Code,
    '```',
  ].join('\n');

  console.log('[Review Demo 시작] harness/lib/llm.mjs + harness/02_pass1.mjs 셀프 리뷰 (claude-opus-5-5)...');
  const res = await callClaude({
    systemPrompt,
    userPrompt,
    model: 'claude-opus-5-5',
    maxTokens: 32000,
    taskLabel: 'review-demo:dogfood',
    backend: 'api',
    budgetLimitUsd: Number(process.env.BUDGET_LIMIT_USD || 88),
  });

  if (res.stopReason !== 'end_turn') {
    throw new Error(`Aborted save: stopReason=${res.stopReason} (expected end_turn)`);
  }

  let body = res.text.trim();
  if (body.startsWith('```markdown') || body.startsWith('```md')) {
    body = body.replace(/^```(?:markdown|md)\s*\n/, '').replace(/\n```\s*$/, '');
  }
  if (body.length < 400) {
    throw new Error(`Aborted save: review body too short (${body.length} chars)`);
  }
  const fenceCount = (body.match(/^\s*```/gm) || []).length;
  if (fenceCount % 2 !== 0) {
    throw new Error(`Aborted save: unbalanced markdown code fences (${fenceCount})`);
  }
  const summaryRows = [...body.matchAll(/^\|\s*(\d+)\s*\|/gm)].length;
  const findings = [...body.matchAll(/^### Finding (\d+)\./gm)].length;
  if (summaryRows > 0 && findings !== summaryRows) {
    throw new Error(`Aborted save: summary rows (${summaryRows}) != findings (${findings})`);
  }

  const doc = [
    `---`,
    `title: "Review 모드 실전 데모 — 자체 하네스 코드 Dogfooding 리뷰"`,
    `---`,
    ``,
    `# Review 모드 실전 데모: \`how-agents-work\` 스킬로 자체 하네스 코드 리뷰하기`,
    ``,
    `> *"이 스킬을 내 프로젝트에 설치하면 실제로 어떤 문제를 잡아주나요?"*에 대한 실전 시연입니다.  `,
    `> 가상 예제가 아니라 **이 저장소 자체의 실제 소스코드**([\`harness/lib/llm.mjs\`](https://github.com/Xnarin/how-agents-work/blob/main/harness/lib/llm.mjs) · [\`harness/02_pass1.mjs\`](https://github.com/Xnarin/how-agents-work/blob/main/harness/02_pass1.mjs))에 \`how-agents-work\` 스킬의 **Review 모드**(\`claude-opus-5-5\`)를 직접 실행해 얻은 원본 리뷰 결과입니다.  `,
    `> *실행 조건: 일반 스킬의 1~2개 자동 라우팅 대신, 에러 복구·동시성·신뢰성·스트리밍 4개 플레이북(\`05\`, \`14\`, \`15\`, \`18\`)을 명시적으로 로드한 집중 감사(deep-audit) 조건으로 실행했습니다.*`,
    ``,
    `---`,
    ``,
    body,
    ``,
  ].join('\n');

  fs.writeFileSync(path.join(DOCS_DIR, 'review-demo.md'), doc, 'utf8');
  console.log(
    `[Review Demo 완료] docs/review-demo.md 저장 | 비용 $${res.costUsd.toFixed(3)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
  );
}

main();
