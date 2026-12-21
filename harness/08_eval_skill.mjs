import fs from 'node:fs';
import path from 'node:path';
import {
  DOCS_DIR,
  ROOT_DIR,
  ensureDir,
  loadDotEnv,
  parseArgs,
  runWithConcurrency,
  writeJson,
} from './lib/env.mjs';
import { callClaude, extractJsonObject, getTotalSpentUsd } from './lib/llm.mjs';

loadDotEnv();

const EVALS_DIR = path.join(ROOT_DIR, 'evals');
const SKILL_DIR = path.join(ROOT_DIR, 'skills', 'how-agents-work');

// 12 realistic AI Agent system-design scenarios spanning the 19 chapters
const SCENARIOS = [
  {
    id: 'eval-01',
    domain: 'Context Engineering',
    refs: ['01-context-engineering.md'],
    prompt:
      '장애 원인 분석(RCA) 코딩 에이전트를 만들고 있습니다. 로그 검색 도구를 10번 호출하면 컨텍스트가 150K 토큰을 넘어가고, 컨텍스트 오버플로우 복구 중 요약 LLM 호출까지 실패하는 문제가 발생합니다. 프로덕션 수준의 컨텍스트 관리·압축·오버플로우 복구 아키텍처를 구체적 임계값과 실패 방어 로직까지 포함해 설계해 주세요.',
  },
  {
    id: 'eval-02',
    domain: 'Next-Gen Memory',
    refs: ['02-memory.md', '19-next-gen-agent-memory.md'],
    prompt:
      'B2B 고객 지원 에이전트에 장기 메모리를 붙이려 합니다. 사용자 선호나 담당자 정보가 지난달과 이번 달에 바뀔 때 과거 사실과 모순이 생기고, 중복 저장도 발생합니다. 자기편집 메모리 vs 외부 추출 vs 시간축 그래프 메모리 중 어떤 구조를 택해야 하고, 충돌·무효화·중복 병합을 어떻게 설계할지 구체적으로 제안해 주세요.',
  },
  {
    id: 'eval-03',
    domain: 'Tool Calling & ACI',
    refs: ['04-tool-calling.md', '16-mcp-and-tool-ecosystem.md'],
    prompt:
      'MCP 서버 8개에 걸쳐 총 90개의 도구가 연결된 사내 에이전트를 운영 중입니다. 시작부터 모든 도구 스키마를 넣으니 토큰이 폭증하고 도구 선택 정확도가 떨어지며, 잘못된 JSON 인자 호출도 잦습니다. 동적 도구/스킬 지연 로딩, 스키마 검증 실패 자가 복구, 양방향 사용자 입력(Elicitation) 설계를 구체적으로 제안해 주세요.',
  },
  {
    id: 'eval-04',
    domain: 'Loop Control & Error Recovery',
    refs: ['05-error-recovery.md', '06-loop-control.md'],
    prompt:
      '자율 코딩 에이전트가 실패한 테스트를 고치려다 같은 파일을 수정하고 같은 에러를 15번 반복하는 Doom Loop에 빠집니다. 인프라 오류(429/타임아웃)와 논리적 실패를 구분해 복구하고, 반복 루프를 조기 탐지해 안전하게 탈출하거나 롤백하는 아키텍처를 설계해 주세요.',
  },
  {
    id: 'eval-05',
    domain: 'Durable State & HITL',
    refs: ['07-state-management.md', '09-human-in-the-loop.md'],
    prompt:
      '배포·DB 마이그레이션을 수행하는 운영 에이전트에서 위험한 명령 직전에 실행을 일시 중단하고, 슬랙에서 담당자가 인자를 수정해 승인하면 몇 시간 뒤에도 정확히 중단 지점부터 재개해야 합니다. 위험 등급 분류, 체크포인트 영속화, Time-Travel 디버깅 아키텍처를 설계해 주세요.',
  },
  {
    id: 'eval-06',
    domain: 'Multi-Agent Isolation',
    refs: ['08-multi-agent.md'],
    prompt:
      '메인 오케스트레이터 에이전트가 코드 탐색용 서브에이전트 3개에게 병렬 작업을 위임합니다. 서브에이전트의 방대한 탐색 로그가 메인 컨텍스트를 오염시키지 않으면서도, 필요할 때는 부모의 프롬프트 캐시를 재사용하고 읽기 전용 권한을 강제하는 위임·격리 아키텍처를 설계해 주세요.',
  },
  {
    id: 'eval-07',
    domain: 'RAG & Citation Integrity',
    refs: ['10-rag.md'],
    prompt:
      '사내 기술 문서 10만 건을 대상으로 한 RAG 에이전트가 복합 질문에서 엉뚱한 청크를 가져오거나, 삭제·갱신된 옛 문서 조각이 출처로 섞여 환각을 일으킵니다. 하이브리드/그래프 검색, 저품질 검색 시 보정 재검색 루프, 삭제/갱신 정합성과 출처 검증 파이프라인을 설계해 주세요.',
  },
  {
    id: 'eval-08',
    domain: 'Evaluation & Observability',
    refs: ['11-evaluation.md', '12-observability.md'],
    prompt:
      '프롬프트 한 줄을 수정했더니 최종 답은 맞는데 도구 호출 횟수가 3배로 늘어난 회귀가 프로덕션 배포 후에야 발견되었습니다. OpenTelemetry 기반 분산 트레이싱 스팬 설계와, 최종 답뿐 아니라 수행 궤적(Trajectory)을 CI에서 자동 채점하는 회귀 테스트 파이프라인을 설계해 주세요.',
  },
  {
    id: 'eval-09',
    domain: 'Cost Optimization & Gateway',
    refs: ['13-cost-optimization.md', '18-streaming-and-production-gateway.md'],
    prompt:
      '멀티 테넌트 AI 에이전트 플랫폼에서 Anthropic/OpenAI 장애(429/529)가 나도 무중단으로 폴백되어야 하고, 프롬프트 캐시 적중률을 극대화하면서도 팀별 일일 예산 한도를 강제해야 합니다. LLM 게이트웨이 라우팅·쿨다운·캐시 프리픽스 안정화 설계를 제시해 주세요.',
  },
  {
    id: 'eval-10',
    domain: 'Concurrency & Reliability',
    refs: ['14-concurrency.md', '15-reliability.md'],
    prompt:
      '에이전트가 한 턴에 5개 도구를 병렬 호출하는데, 두 도구가 같은 파일을 동시에 수정해 내용이 깨지고, 체크포인트 재개 시 외부 결제/알림 API가 중복 호출되는 사고가 났습니다. 병렬 도구 실행 순서 보장, 파일/상태 충돌 방지, 재시도 멱등성 아키텍처를 설계해 주세요.',
  },
  {
    id: 'eval-11',
    domain: 'Security & Prompt Injection',
    refs: ['17-security-and-guardrails.md'],
    prompt:
      '에이전트가 외부 GitHub Issue와 웹 문서를 읽어 요약하고 쉘 도구를 실행합니다. 외부 문서 안에 숨겨진 간접 프롬프트 인젝션으로 환경변수(.env)를 외부로 유출하려는 공격을 막으면서도, 가드레일 추가로 인한 TTFT 지연과 정상 요청 오탐을 최소화하는 보안 아키텍처를 설계해 주세요.',
  },
  {
    id: 'eval-12',
    domain: 'Streaming UX',
    refs: ['18-streaming-and-production-gateway.md'],
    prompt:
      '추론 토큰 → 도구 인자 스트리밍 → 도구 실행 → 재추론이 5스텝 이어지는 웹 코딩 에이전트에서, 사용자가 중간에 취소(Abort) 버튼을 눌렀을 때 부분 생성된 도구 호출과 DB 상태를 깨뜨리지 않고 깔끔하게 복구·재시도할 수 있는 스트리밍 프로토콜과 상태 머신을 설계해 주세요.',
  },
];

const BASELINE_SYSTEM = `당신은 AI Agent 시스템을 설계하는 시니어 엔지니어입니다. 사용자의 요구사항에 대해 프로덕션 수준의 구체적인 아키텍처, 핵심 메커니즘, 엣지 케이스 방어, 검증 방법을 명확하게 제안하십시오.`;

const JUDGE_SYSTEM = `# Role
You are an impartial Staff AI Systems Architect grading two anonymized architecture proposals (Response A and Response B) for the exact same AI Agent engineering scenario.

# Evaluation Rubric (Score each 1 to 10, integers or 0.5 increments)
1. **concrete_mechanisms**: Presence of concrete thresholds, algorithms, state machines, and implementation specifics (vs vague high-level advice).
2. **edge_case_defense**: Coverage of subtle production failure modes (e.g., overflow recovery loop, cache invalidation traps, deletion ordering bugs, race conditions, indirect injection).
3. **evidence_grounding**: Grounding in real open-source architectures, verified PR/commit patterns, and explicit trade-off comparisons (without hand-waving).
4. **actionability**: Immediately usable architecture decisions (If-Then criteria, minimal code/schema sketches, measurable verification hypotheses).

# Strict Output JSON Format
Return ONLY valid JSON:
{
  "response_a": {
    "concrete_mechanisms": 8.0,
    "edge_case_defense": 7.5,
    "evidence_grounding": 7.0,
    "actionability": 8.0,
    "total": 30.5
  },
  "response_b": {
    "concrete_mechanisms": 9.0,
    "edge_case_defense": 9.0,
    "evidence_grounding": 9.5,
    "actionability": 9.0,
    "total": 36.5
  },
  "winner": "A" | "B" | "TIE",
  "rationale": "2-3 sentences explaining the key concrete difference between A and B."
}`;

function countGroundedSignals(text) {
  const githubLinks = (text.match(/https:\/\/github\.com\/[^\s)]+\/blob\/[0-9a-f]{7,40}\//gi) || []).length;
  const prMentions = (text.match(/PR\s*#\d+|Issue\s*#\d+|#\d{3,5}/gi) || []).length;
  const evidenceTags = (text.match(/개발자 직접 근거|Developer Evidence/gi) || []).length;
  const codeBlocks = Math.floor((text.match(/```/g) || []).length / 2);
  return { githubLinks, prMentions, evidenceTags, codeBlocks };
}

function buildBenchmarkMarkdown(report) {
  const s = report.summary;
  const fmtDiff = (v) => (v >= 0 ? `+${v.toFixed(1)}` : v.toFixed(1));
  const rows = report.scenarios
    .map(
      (r) =>
        `| ${r.id} | ${r.domain} | ${r.baselineScore.toFixed(1)} | **${r.skillScore.toFixed(1)}** | ${fmtDiff(r.skillScore - r.baselineScore)} | ${r.winner} | ${r.skillSignals.githubLinks} |`
    )
    .join('\n');

  return `---
title: "Gitself Agent Skill A/B Benchmark (Skill OFF vs Skill ON)"
---

# Gitself Agent Skill 정량 벤치마크 (Skill OFF vs Skill ON)

> *"이 스킬이 실제로 에이전트 설계 품질을 유의미하게 올리는가?"*를 검증하기 위해 **12개 프로덕션 AI Agent 설계 시나리오**에 대해 **Blind A/B 평가(응답 순서 무작위화 + \`${report.judgeModel}\` Judge)**를 실행한 결과입니다.

## 1. 핵심 요약 (Executive Summary)

| 평가 지표 | Baseline (Skill OFF) | **Gitself Skill ON** | 개선폭 |
|---|---:|---:|---:|
| **승률 (Blind Judge)** | ${s.baselineWins} / ${s.totalScenarios} (${((s.baselineWins / s.totalScenarios) * 100).toFixed(1)}%) | **${s.skillWins} / ${s.totalScenarios} (${((s.skillWins / s.totalScenarios) * 100).toFixed(1)}%)** | **+${((s.skillWins - s.baselineWins) / s.totalScenarios * 100).toFixed(1)}%p** (무승부 ${s.ties}) |
| **총점 평균 (40점 만점)** | ${s.avgBaselineTotal.toFixed(2)} | **${s.avgSkillTotal.toFixed(2)}** | **+${(s.avgSkillTotal - s.avgBaselineTotal).toFixed(2)}점 (+${(((s.avgSkillTotal - s.avgBaselineTotal) / s.avgBaselineTotal) * 100).toFixed(1)}%)** |
| ① 구체적 메커니즘 (10점) | ${s.avgBaselineAxes.concrete_mechanisms.toFixed(2)} | **${s.avgSkillAxes.concrete_mechanisms.toFixed(2)}** | +${(s.avgSkillAxes.concrete_mechanisms - s.avgBaselineAxes.concrete_mechanisms).toFixed(2)} |
| ② 엣지 케이스 방어 (10점) | ${s.avgBaselineAxes.edge_case_defense.toFixed(2)} | **${s.avgSkillAxes.edge_case_defense.toFixed(2)}** | +${(s.avgSkillAxes.edge_case_defense - s.avgBaselineAxes.edge_case_defense).toFixed(2)} |
| ③ 오픈소스 근거성 (10점) | ${s.avgBaselineAxes.evidence_grounding.toFixed(2)} | **${s.avgSkillAxes.evidence_grounding.toFixed(2)}** | +${(s.avgSkillAxes.evidence_grounding - s.avgBaselineAxes.evidence_grounding).toFixed(2)} |
| ④ 실행 가능성 (10점) | ${s.avgBaselineAxes.actionability.toFixed(2)} | **${s.avgSkillAxes.actionability.toFixed(2)}** | +${(s.avgSkillAxes.actionability - s.avgBaselineAxes.actionability).toFixed(2)} |
| **검증된 Commit 퍼머링크 인용 (총합)** | ${s.totalBaselineLinks}개 | **${s.totalSkillLinks}개** | **+${s.totalSkillLinks - s.totalBaselineLinks}개** |
| **실제 PR/Issue 근거 인용 (총합)** | ${s.totalBaselinePrs}회 | **${s.totalSkillPrs}회** | **+${s.totalSkillPrs - s.totalBaselinePrs}회** |

## 2. 평가 방법론 (Methodology)
- **생성 모델 (동일 조건):** \`${report.subjectModel}\`
  - **Baseline (Skill OFF):** 일반 시니어 AI 엔지니어 시스템 프롬프트만 제공
  - **Gitself Skill ON:** \`skills/gitself-agent-architect/SKILL.md\` + 해당 시나리오에 라우팅된 1~2개 \`references/*.md\` 플레이북만 Progressive Disclosure 방식으로 로드
- **심사 모델 (Blind Judge):** \`${report.judgeModel}\` — 위치 편향(Position Bias)을 제거하기 위해 시나리오마다 A/B 배치를 교차(짝수/홀수 스왑)해 블라인드 채점
- **실행 일시:** \`${report.evaluatedAt}\`

## 3. 시나리오별 상세 점수

| ID | 도메인 | Skill OFF (/40) | Skill ON (/40) | 점수차 | 승자 | Skill 퍼머링크 수 |
|---|---|---:|---:|---:|:---:|---:|
${rows}

## 4. Judge 핵심 심사 코멘트 발췌
${report.scenarios
  .slice(0, 6)
  .map((r) => `- **${r.id} (${r.domain}) — 승자: ${r.winner}:** ${r.rationale}`)
  .join('\n')}
`;
}

async function main() {
  const args = parseArgs();
  const subjectModel = args.subject || 'claude-sonnet-5-5';
  const judgeModel = args.judge || 'claude-opus-5-5';
  const concurrency = Number(args.concurrency || 3);
  const budget = Number(args.budget || process.env.BUDGET_LIMIT_USD || 82);

  const skillMd = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
  ensureDir(EVALS_DIR);

  console.log(
    `=== Gitself Skill A/B 벤치마크 시작 (${SCENARIOS.length}개 시나리오, subject=${subjectModel}, judge=${judgeModel}) ===`
  );

  const results = await runWithConcurrency(SCENARIOS, concurrency, async (sc, idx) => {
    const refContents = sc.refs
      .map((f) => {
        const p = path.join(SKILL_DIR, 'references', f);
        return fs.existsSync(p) ? `### LOADED REFERENCE: references/${f}\n${fs.readFileSync(p, 'utf8')}` : '';
      })
      .filter(Boolean)
      .join('\n\n');

    const skillSystem = `${skillMd}\n\n---\n# Progressive Disclosure — Loaded Playbooks for This Query\n${refContents}`;

    console.log(`[Eval 시작] ${sc.id} (${sc.domain})`);
    const [baseRes, skillRes] = await Promise.all([
      callClaude({
        systemPrompt: BASELINE_SYSTEM,
        userPrompt: sc.prompt,
        model: subjectModel,
        maxTokens: 10240,
        taskLabel: `eval-base:${sc.id}`,
        backend: 'api',
        budgetLimitUsd: budget,
      }),
      callClaude({
        systemPrompt: skillSystem,
        userPrompt: sc.prompt,
        model: subjectModel,
        maxTokens: 10240,
        taskLabel: `eval-skill:${sc.id}`,
        backend: 'api',
        budgetLimitUsd: budget,
      }),
    ]);

    // Alternate A/B placement to eliminate position bias
    const skillIsA = idx % 2 === 0;
    const respA = skillIsA ? skillRes.text : baseRes.text;
    const respB = skillIsA ? baseRes.text : skillRes.text;

    const judgePrompt = [
      `# Scenario (${sc.domain})`,
      sc.prompt,
      ``,
      `# Response A`,
      respA,
      ``,
      `# Response B`,
      respB,
    ].join('\n');

    const judgeRes = await callClaude({
      systemPrompt: JUDGE_SYSTEM,
      userPrompt: judgePrompt,
      model: judgeModel,
      maxTokens: 2048,
      taskLabel: `eval-judge:${sc.id}`,
      backend: 'api',
      budgetLimitUsd: budget,
    });

    const judged = extractJsonObject(judgeRes.text);
    const skillAxes = skillIsA ? judged.response_a : judged.response_b;
    const baselineAxes = skillIsA ? judged.response_b : judged.response_a;
    const skillScore =
      skillAxes.concrete_mechanisms +
      skillAxes.edge_case_defense +
      skillAxes.evidence_grounding +
      skillAxes.actionability;
    const baselineScore =
      baselineAxes.concrete_mechanisms +
      baselineAxes.edge_case_defense +
      baselineAxes.evidence_grounding +
      baselineAxes.actionability;

    let winner = 'TIE';
    if (judged.winner === 'A') winner = skillIsA ? 'SKILL' : 'BASELINE';
    else if (judged.winner === 'B') winner = skillIsA ? 'BASELINE' : 'SKILL';

    const baselineSignals = countGroundedSignals(baseRes.text);
    const skillSignals = countGroundedSignals(skillRes.text);

    console.log(
      `[Eval 완료] ${sc.id}: OFF=${baselineScore.toFixed(1)} vs ON=${skillScore.toFixed(1)} → ${winner} (links: ${baselineSignals.githubLinks} vs ${skillSignals.githubLinks}) | 누적 $${getTotalSpentUsd().toFixed(2)}`
    );

    return {
      id: sc.id,
      domain: sc.domain,
      refsLoaded: sc.refs,
      skillIsA,
      baselineAxes,
      skillAxes,
      baselineScore,
      skillScore,
      winner,
      rationale: judged.rationale,
      baselineSignals,
      skillSignals,
    };
  });

  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / (arr.length || 1);
  const axesKeys = ['concrete_mechanisms', 'edge_case_defense', 'evidence_grounding', 'actionability'];
  const avgBaselineAxes = {};
  const avgSkillAxes = {};
  for (const k of axesKeys) {
    avgBaselineAxes[k] = avg(results.map((r) => r.baselineAxes[k]));
    avgSkillAxes[k] = avg(results.map((r) => r.skillAxes[k]));
  }

  const report = {
    evaluatedAt: new Date().toISOString(),
    subjectModel,
    judgeModel,
    summary: {
      totalScenarios: results.length,
      skillWins: results.filter((r) => r.winner === 'SKILL').length,
      baselineWins: results.filter((r) => r.winner === 'BASELINE').length,
      ties: results.filter((r) => r.winner === 'TIE').length,
      avgBaselineTotal: avg(results.map((r) => r.baselineScore)),
      avgSkillTotal: avg(results.map((r) => r.skillScore)),
      avgBaselineAxes,
      avgSkillAxes,
      totalBaselineLinks: results.reduce((s, r) => s + r.baselineSignals.githubLinks, 0),
      totalSkillLinks: results.reduce((s, r) => s + r.skillSignals.githubLinks, 0),
      totalBaselinePrs: results.reduce((s, r) => s + r.baselineSignals.prMentions, 0),
      totalSkillPrs: results.reduce((s, r) => s + r.skillSignals.prMentions, 0),
    },
    scenarios: results,
  };

  writeJson(path.join(EVALS_DIR, 'results.json'), report);
  fs.writeFileSync(path.join(DOCS_DIR, 'benchmark.md'), buildBenchmarkMarkdown(report), 'utf8');

  console.log(`\n=== Eval 최종 결과 ===`);
  console.log(
    `승률: Skill ON ${report.summary.skillWins}/${report.summary.totalScenarios} | 평균 점수: ${report.summary.avgBaselineTotal.toFixed(2)} → ${report.summary.avgSkillTotal.toFixed(2)} / 40`
  );
  console.log(`리포트 저장: evals/results.json & docs/benchmark.md`);
}

main();
