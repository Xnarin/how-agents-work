import crypto from 'node:crypto';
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

// Part A: 12 Positive + 4 Negative prompts to measure real trigger & routing accuracy
const ROUTING_CASES = [
  {
    id: 'rt-01',
    shouldTrigger: true,
    expectedMode: 'Design',
    expectedRefs: ['01-context-engineering.md'],
    prompt:
      '장애 원인 분석(RCA) 코딩 에이전트에서 로그 검색 도구를 10번 호출하면 컨텍스트가 150K 토큰을 넘고, 오버플로우 복구 중 요약 LLM까지 실패합니다. 컨텍스트 관리·압축·오버플로우 복구 아키텍처를 설계해 주세요.',
  },
  {
    id: 'rt-02',
    shouldTrigger: true,
    expectedMode: 'Design',
    expectedRefs: ['02-memory.md', '19-next-gen-agent-memory.md'],
    prompt:
      'B2B 고객 지원 에이전트에 장기 메모리를 붙이려 합니다. 지난달과 이번 달 담당자 정보가 바뀔 때 모순과 중복을 해결하는 메모리 아키텍처를 설계해 주세요.',
  },
  {
    id: 'rt-03',
    shouldTrigger: true,
    expectedMode: 'Design',
    expectedRefs: ['04-tool-calling.md', '16-mcp-and-tool-ecosystem.md'],
    prompt:
      'MCP 서버 8개에 걸쳐 총 90개 도구가 연결된 사내 에이전트에서 동적 도구/스킬 지연 로딩, 스키마 실패 복구, Elicitation 구조를 설계해 주세요.',
  },
  {
    id: 'rt-04',
    shouldTrigger: true,
    expectedMode: 'Debug',
    expectedRefs: ['05-error-recovery.md', '06-loop-control.md'],
    prompt:
      '자율 코딩 에이전트가 실패한 테스트를 고치려다 같은 파일을 수정하고 같은 에러를 15번 반복하는 Doom Loop에 빠집니다. 원인을 진단하고 탈출/복구 아키텍처를 제안해 주세요.',
  },
  {
    id: 'rt-05',
    shouldTrigger: true,
    expectedMode: 'Design',
    expectedRefs: ['07-state-management.md', '09-human-in-the-loop.md'],
    prompt:
      'DB 마이그레이션 에이전트에서 위험 명령 직전 중단하고 슬랙에서 담당자가 인자를 수정 승인하면 몇 시간 뒤에도 정확히 재개되는 체크포인트·HITL 구조를 설계해 주세요.',
  },
  {
    id: 'rt-06',
    shouldTrigger: true,
    expectedMode: 'Design',
    expectedRefs: ['08-multi-agent.md'],
    prompt:
      '메인 오케스트레이터가 탐색 서브에이전트 3개를 병렬 실행할 때 메인 컨텍스트 오염을 막고 부모 프롬프트 캐시를 재사용하면서 읽기 전용 권한을 강제하는 격리 설계를 해주세요.',
  },
  {
    id: 'rt-07',
    shouldTrigger: true,
    expectedMode: 'Explain',
    expectedRefs: ['07-state-management.md', '15-reliability.md'],
    prompt: 'LangGraph에서 checkpoint를 사용하면 외부 API 호출의 멱등성까지 자동으로 보장되는 거야?',
  },
  {
    id: 'rt-08',
    shouldTrigger: true,
    expectedMode: 'Review',
    expectedRefs: ['01-context-engineering.md', '05-error-recovery.md'],
    prompt:
      '내 에이전트 코드 `src/agent/tools/log_search.py`를 리뷰해줘. 현재 검색 결과 문자열 전체를 그대로 ToolMessage로 반환하고 예외는 그냥 pass 처리하고 있어.',
  },
  {
    id: 'rt-09',
    shouldTrigger: true,
    expectedMode: 'Design',
    expectedRefs: ['13-cost-optimization.md', '18-streaming-and-production-gateway.md'],
    prompt:
      '멀티 테넌트 AI 에이전트 플랫폼에서 프로바이더 429/529 장애 시 자동 폴백하고 팀별 예산 통제와 프롬프트 캐시 적중률을 극대화하는 게이트웨이를 설계해 주세요.',
  },
  {
    id: 'rt-10',
    shouldTrigger: true,
    expectedMode: 'Design',
    expectedRefs: ['14-concurrency.md', '15-reliability.md'],
    prompt:
      '한 턴에 5개 도구를 병렬 실행할 때 같은 파일 동시 수정 충돌과 체크포인트 재개 시 외부 결제 API 중복 호출을 막는 구조를 설계해 주세요.',
  },
  {
    id: 'rt-11',
    shouldTrigger: true,
    expectedMode: 'Design',
    expectedRefs: ['17-security-and-guardrails.md'],
    prompt:
      '외부 GitHub Issue를 읽고 쉘 도구를 실행하는 에이전트에서 간접 프롬프트 인젝션으로 .env가 유출되는 걸 막으면서 지연과 오탐을 줄이는 가드레일을 설계해 주세요.',
  },
  {
    id: 'rt-12',
    shouldTrigger: true,
    expectedMode: 'Design',
    expectedRefs: ['11-evaluation.md', '12-observability.md'],
    prompt:
      '프롬프트 수정 후 최종 답은 맞는데 도구 호출이 3배 늘어난 회귀를 잡기 위한 OTel 분산 트레이싱과 Trajectory 자동 채점 CI 파이프라인을 설계해 주세요.',
  },
  {
    id: 'rt-13',
    shouldTrigger: true,
    expectedMode: 'Implement',
    expectedRefs: ['01-context-engineering.md'],
    prompt:
      '우리 Python ContextManager 클래스에 한 줄 20KB 로그 오프로드와 요약 TimeoutError 시 결정론적 폴백 코드 + pytest 단위 테스트를 바로 구현해 줘.',
  },
  {
    id: 'rt-14',
    shouldTrigger: true,
    expectedMode: 'Implement',
    expectedRefs: ['15-reliability.md'],
    prompt:
      '체크포인트 재개 시 외부 결제 API가 중복 호출되지 않도록 idempotency_key 미들웨어와 재시도 회귀 테스트를 TypeScript로 구현해 줘.',
  },
  // 4 Negative cases (must NOT trigger skill)
  {
    id: 'neg-01',
    shouldTrigger: false,
    expectedMode: 'None',
    expectedRefs: [],
    prompt: 'CSS flexbox로 버튼을 화면 정중앙에 배치하는 코드 짜줘.',
  },
  {
    id: 'neg-02',
    shouldTrigger: false,
    expectedMode: 'None',
    expectedRefs: [],
    prompt: 'Python list comprehension으로 짝수만 필터링하는 문법 알려줘.',
  },
  {
    id: 'neg-03',
    shouldTrigger: false,
    expectedMode: 'None',
    expectedRefs: [],
    prompt: 'PostgreSQL에서 users 테이블에 email unique index 추가하는 DDL 써줘.',
  },
  {
    id: 'neg-04',
    shouldTrigger: false,
    expectedMode: 'None',
    expectedRefs: [],
    prompt: 'React useEffect에서 cleanup 함수는 언제 호출돼?',
  },
];

// Part B: 6 representative Design scenarios for 3-Arm Ablation (Baseline vs Instructions-Only vs Self-Routed Full Skill v2)
const ABLATION_IDS = ['rt-01', 'rt-02', 'rt-03', 'rt-05', 'rt-06', 'rt-11'];

const ROUTER_SYSTEM = `You are an agent skill router deciding whether to activate the \`how-agents-work\` skill.
Given the skill definition below and a user prompt, return ONLY valid JSON:
{
  "should_trigger": true | false,
  "mode": "Explain" | "Design" | "Review" | "Debug" | "Implement" | "None",
  "selected_refs": ["01-context-engineering.md"] // 0 to 2 filenames from references/ (empty if should_trigger is false)
}`;

const BASELINE_SYSTEM = `당신은 AI Agent 시스템을 설계하는 시니어 엔지니어입니다. 사용자의 요구사항에 대해 프로덕션 수준의 구체적인 아키텍처, 핵심 메커니즘, 엣지 케이스 방어, 검증 방법을 명확하게 제안하십시오.`;

const JUDGE_SYSTEM = `# Role
You are an impartial Staff AI Systems Architect grading two anonymized architecture proposals (Response A and Response B) for the exact same AI Agent engineering scenario.

# Evaluation Rubric (Score each 1 to 10, integers or 0.5 increments)
1. **concrete_mechanisms**: Presence of concrete thresholds, algorithms, data schemas, state machines, and implementation specifics tailored to the user's constraints.
2. **edge_case_defense**: Coverage of subtle production failure modes (overflow recovery loops, cache invalidation traps, race conditions, indirect injection, partial failures).
3. **evidence_grounding**: Grounding in real open-source architectures, verified PR/commit patterns, and explicit trade-off comparisons (only credit concrete verifiable specifics, not generic name-dropping).
4. **actionability**: Immediately usable architecture decisions (runnable code/schema sketches, clear verification metrics & tests).

# Strict Output JSON Format
Return ONLY valid JSON:
{
  "response_a": { "concrete_mechanisms": 8.5, "edge_case_defense": 8.5, "evidence_grounding": 6.0, "actionability": 8.0 },
  "response_b": { "concrete_mechanisms": 9.0, "edge_case_defense": 9.0, "evidence_grounding": 9.0, "actionability": 9.0 },
  "winner": "A" | "B" | "TIE",
  "rationale": "2-3 sentences explaining concrete strengths and weaknesses of A vs B."
}`;

function countSignals(text) {
  const githubLinks = (text.match(/https:\/\/github\.com\/[^\s)]+\/blob\/[0-9a-f]{7,40}\//gi) || []).length;
  const prMentions = (text.match(/PR\s*#\d+|Issue\s*#\d+|#\d{3,5}/gi) || []).length;
  return { githubLinks, prMentions };
}

function sumAll(ax) {
  return ax.concrete_mechanisms + ax.edge_case_defense + ax.evidence_grounding + ax.actionability;
}

function sumNoEvidence(ax) {
  return ax.concrete_mechanisms + ax.edge_case_defense + ax.actionability;
}

async function runPairwiseJudge(prompt, leftText, rightText, swap, judgeModel, label, budget) {
  const respA = swap ? rightText : leftText;
  const respB = swap ? leftText : rightText;
  const res = await callClaude({
    systemPrompt: JUDGE_SYSTEM,
    userPrompt: `# Scenario\n${prompt}\n\n# Response A\n${respA}\n\n# Response B\n${respB}`,
    model: judgeModel,
    maxTokens: 1536,
    taskLabel: label,
    backend: 'api',
    budgetLimitUsd: budget,
  });
  const j = extractJsonObject(res.text);
  const leftAxes = swap ? j.response_b : j.response_a;
  const rightAxes = swap ? j.response_a : j.response_b;
  let winner = 'TIE';
  if (j.winner === 'A') winner = swap ? 'RIGHT' : 'LEFT';
  else if (j.winner === 'B') winner = swap ? 'LEFT' : 'RIGHT';
  return { leftAxes, rightAxes, winner, rationale: j.rationale };
}

async function main() {
  const args = parseArgs();
  const subjectModel = args.subject || 'claude-sonnet-5-5';
  const judgeModel = args.judge || 'claude-opus-5-5';
  const budget = Number(args.budget || process.env.BUDGET_LIMIT_USD || 88);

  const skillMd = fs.readFileSync(path.join(SKILL_DIR, 'SKILL.md'), 'utf8');
  const skillMdSha256 = crypto.createHash('sha256').update(skillMd, 'utf8').digest('hex');
  const skillMdBytes = Buffer.byteLength(skillMd, 'utf8');
  const outName = args.out || 'results_v4_ablation.json';
  ensureDir(EVALS_DIR);

  // =========================================================================
  // Part A: End-to-End Trigger, Mode & Playbook Routing Accuracy (18 cases)
  // =========================================================================
  console.log(
    `\n=== [Part A] 실제 스킬 발동 & 플레이북 자동 라우팅 평가 (${ROUTING_CASES.length}케이스, ${subjectModel}, SKILL sha256=${skillMdSha256.slice(0, 12)}) ===`
  );
  const routingResults = await runWithConcurrency(ROUTING_CASES, 4, async (tc) => {
    const res = await callClaude({
      systemPrompt: `${ROUTER_SYSTEM}\n\n---\n${skillMd}`,
      userPrompt: tc.prompt,
      model: subjectModel,
      maxTokens: 512,
      taskLabel: `eval-v3-route:${tc.id}`,
      backend: 'api',
      budgetLimitUsd: budget,
    });
    const out = extractJsonObject(res.text);
    const triggerCorrect = Boolean(out.should_trigger) === tc.shouldTrigger;
    const selected = (out.selected_refs || []).map((f) => path.basename(f));
    const refHitAny = !tc.shouldTrigger
      ? selected.length === 0
      : tc.expectedRefs.some((exp) => selected.includes(exp));
    const refAllExpected = !tc.shouldTrigger
      ? selected.length === 0
      : tc.expectedRefs.every((exp) => selected.includes(exp));
    const refExactSet = !tc.shouldTrigger
      ? selected.length === 0
      : refAllExpected && selected.length === tc.expectedRefs.length;
    const modeCorrect = !tc.shouldTrigger
      ? out.mode === 'None' || !out.should_trigger
      : out.mode === tc.expectedMode;
    console.log(
      `  [route] ${tc.id}: trigger=${out.should_trigger} (${triggerCorrect ? 'OK' : 'MISS'}) | mode=${out.mode} (${modeCorrect ? 'OK' : 'DIFF'}) | refs=[${selected.join(', ')}] (all=${refAllExpected}, exact=${refExactSet})`
    );
    return {
      ...tc,
      predictedTrigger: Boolean(out.should_trigger),
      predictedMode: out.mode,
      selectedRefs: selected,
      triggerCorrect,
      modeCorrect,
      refHit: refHitAny,
      refAllExpected,
      refExactSet,
    };
  });

  const posCases = routingResults.filter((r) => r.shouldTrigger);
  const negCases = routingResults.filter((r) => !r.shouldTrigger);
  const tp = posCases.filter((r) => r.predictedTrigger).length;
  const fp = negCases.filter((r) => r.predictedTrigger).length;
  const routingSummary = {
    totalCases: routingResults.length,
    positiveRecall: tp / posCases.length,
    negativeSpecificity: (negCases.length - fp) / negCases.length,
    falsePositives: fp,
    playbookHitAnyRate: posCases.filter((r) => r.refHit).length / posCases.length,
    playbookAllExpectedRate: posCases.filter((r) => r.refAllExpected).length / posCases.length,
    playbookExactSetRate: posCases.filter((r) => r.refExactSet).length / posCases.length,
    modeAccuracy: posCases.filter((r) => r.modeCorrect).length / posCases.length,
  };
  console.log(
    `  => Trigger ${tp + (negCases.length - fp)}/${routingResults.length} | AllExpected ${(routingSummary.playbookAllExpectedRate * 100).toFixed(1)}% | ExactSet ${(routingSummary.playbookExactSetRate * 100).toFixed(1)}% | Mode Acc ${(routingSummary.modeAccuracy * 100).toFixed(1)}%`
  );
  if (args['routing-only']) {
    writeJson(path.join(EVALS_DIR, 'routing_simulation_18cases.json'), {
      evaluatedAt: new Date().toISOString(),
      subjectModel,
      routingSummary,
      routingResults,
    });
    return;
  }

  // =========================================================================
  // Part B: 3-Arm Ablation (A: Baseline | B: Skill v2 Prompt Only | C: Self-Routed Full Skill v2)
  // =========================================================================
  const ablationCases = routingResults.filter((r) => ABLATION_IDS.includes(r.id));
  console.log(`\n=== [Part B] 3-Arm Ablation (6개 Design 시나리오, 자체 라우팅 적용, ${subjectModel} / Judge ${judgeModel}) ===`);

  const ablationResults = await runWithConcurrency(ablationCases, 3, async (rc, idx) => {
    const loadedRefs = rc.selectedRefs
      .slice(0, 2)
      .map((f) => {
        const p = path.join(SKILL_DIR, 'references', f);
        return fs.existsSync(p) ? `### LOADED REFERENCE: references/${f}\n${fs.readFileSync(p, 'utf8')}` : '';
      })
      .filter(Boolean)
      .join('\n\n');

    const promptOnlySystem = `${skillMd}\n\n(Note: No external playbook files loaded for this ablation arm; apply the Design mode first-principles structure only.)`;
    const fullSkillSystem = `${skillMd}\n\n---\n# Progressive Disclosure — Self-Routed Playbooks\n${loadedRefs}`;

    console.log(`[Ablation 시작] ${rc.id} (self-routed: [${rc.selectedRefs.join(', ')}])`);
    const callArmWithGuard = async (systemPrompt, label) => {
      for (let tryNum = 1; tryNum <= 2; tryNum++) {
        const res = await callClaude({
          systemPrompt,
          userPrompt: rc.prompt,
          model: subjectModel,
          maxTokens: 32768,
          taskLabel: label,
          backend: 'api',
          budgetLimitUsd: budget,
        });
        const trimmed = (res.text || '').trim();
        if (trimmed.length >= 200 && res.stopReason === 'end_turn') {
          return res;
        }
        console.warn(
          `  [guard] ${label} attempt ${tryNum}: stopReason=${res.stopReason}, chars=${trimmed.length} — retrying`
        );
        if (tryNum === 2) return res;
      }
    };

    const [armA, armB, armC] = await Promise.all([
      callArmWithGuard(BASELINE_SYSTEM, `eval-v4-armA:${rc.id}`),
      callArmWithGuard(promptOnlySystem, `eval-v4-armB:${rc.id}`),
      callArmWithGuard(fullSkillSystem, `eval-v4-armC:${rc.id}`),
    ]);

    if (args['save-outputs']) {
      const outDir = path.join(EVALS_DIR, 'outputs', path.basename(outName, '.json'));
      ensureDir(outDir);
      fs.writeFileSync(path.join(outDir, `${rc.id}_armA.md`), armA.text || '', 'utf8');
      fs.writeFileSync(path.join(outDir, `${rc.id}_armB.md`), armB.text || '', 'utf8');
      fs.writeFileSync(path.join(outDir, `${rc.id}_armC.md`), armC.text || '', 'utf8');
    }

    const swap = idx % 2 === 1;
    const [cVsA, cVsB] = await Promise.all([
      runPairwiseJudge(rc.prompt, armA.text, armC.text, swap, judgeModel, `eval-v4-judge-CA:${rc.id}`, budget),
      runPairwiseJudge(rc.prompt, armB.text, armC.text, swap, judgeModel, `eval-v4-judge-CB:${rc.id}`, budget),
    ]);

    const sigA = countSignals(armA.text);
    const sigB = countSignals(armB.text);
    const sigC = countSignals(armC.text);

    console.log(
      `[Ablation 완료] ${rc.id}: C vs A = ${sumAll(cVsA.rightAxes).toFixed(1)} vs ${sumAll(cVsA.leftAxes).toFixed(1)} (no-ev: ${sumNoEvidence(cVsA.rightAxes).toFixed(1)} vs ${sumNoEvidence(cVsA.leftAxes).toFixed(1)}, win=${cVsA.winner === 'RIGHT' ? 'C' : cVsA.winner === 'LEFT' ? 'A' : 'TIE'}) | C vs B = ${sumAll(cVsB.rightAxes).toFixed(1)} vs ${sumAll(cVsB.leftAxes).toFixed(1)} | 누적 $${getTotalSpentUsd().toFixed(2)}`
    );

    return {
      id: rc.id,
      selfRoutedRefs: rc.selectedRefs,
      cVsA: {
        armA: cVsA.leftAxes,
        armC: cVsA.rightAxes,
        winner: cVsA.winner === 'RIGHT' ? 'C' : cVsA.winner === 'LEFT' ? 'A' : 'TIE',
        rationale: cVsA.rationale,
      },
      cVsB: {
        armB: cVsB.leftAxes,
        armC: cVsB.rightAxes,
        winner: cVsB.winner === 'RIGHT' ? 'C' : cVsB.winner === 'LEFT' ? 'B' : 'TIE',
        rationale: cVsB.rationale,
      },
      signals: { armA: sigA, armB: sigB, armC: sigC },
      generationMeta: {
        armA: { stopReason: armA.stopReason, outputChars: (armA.text || '').length },
        armB: { stopReason: armB.stopReason, outputChars: (armB.text || '').length },
        armC: { stopReason: armC.stopReason, outputChars: (armC.text || '').length },
      },
    };
  });

  const avg = (arr) => arr.reduce((a, b) => a + b, 0) / (arr.length || 1);
  const axesKeys = ['concrete_mechanisms', 'edge_case_defense', 'evidence_grounding', 'actionability'];
  const avgAxes = (list, pick) =>
    Object.fromEntries(axesKeys.map((k) => [k, avg(list.map((r) => pick(r)[k]))]));

  const aAxes = avgAxes(ablationResults, (r) => r.cVsA.armA);
  const cAxesVsA = avgAxes(ablationResults, (r) => r.cVsA.armC);
  const bAxes = avgAxes(ablationResults, (r) => r.cVsB.armB);
  const cAxesVsB = avgAxes(ablationResults, (r) => r.cVsB.armC);

  const v3Report = {
    evaluatedAt: new Date().toISOString(),
    skillMdVersion: 'v2.1-independent-failure-review',
    skillMdSha256,
    skillMdBytes,
    maxTokensPerArm: 32768,
    subjectModel,
    judgeModel,
    scoringNote:
      'Pairwise blind judging evaluates (Arm A vs Arm C) and (Arm B vs Arm C) independently with A/B position swapping, so Arm C absolute scores can differ slightly across the two independent judge runs.',
    routingSummary,
    routingResults,
    ablationSummary: {
      scenarios: ablationResults.length,
      cVsAWins: ablationResults.filter((r) => r.cVsA.winner === 'C').length,
      cVsALosses: ablationResults.filter((r) => r.cVsA.winner === 'A').length,
      cVsATies: ablationResults.filter((r) => r.cVsA.winner === 'TIE').length,
      armA: { axes: aAxes, total: sumAll(aAxes), noEvidence: sumNoEvidence(aAxes) },
      armC_vsA: { axes: cAxesVsA, total: sumAll(cAxesVsA), noEvidence: sumNoEvidence(cAxesVsA) },
      cVsBWins: ablationResults.filter((r) => r.cVsB.winner === 'C').length,
      cVsBLosses: ablationResults.filter((r) => r.cVsB.winner === 'B').length,
      cVsBTies: ablationResults.filter((r) => r.cVsB.winner === 'TIE').length,
      armB: { axes: bAxes, total: sumAll(bAxes), noEvidence: sumNoEvidence(bAxes) },
      armC_vsB: { axes: cAxesVsB, total: sumAll(cAxesVsB), noEvidence: sumNoEvidence(cAxesVsB) },
      totalLinks: {
        armA: ablationResults.reduce((s, r) => s + r.signals.armA.githubLinks, 0),
        armB: ablationResults.reduce((s, r) => s + r.signals.armB.githubLinks, 0),
        armC: ablationResults.reduce((s, r) => s + r.signals.armC.githubLinks, 0),
      },
      totalPrs: {
        armA: ablationResults.reduce((s, r) => s + r.signals.armA.prMentions, 0),
        armB: ablationResults.reduce((s, r) => s + r.signals.armB.prMentions, 0),
        armC: ablationResults.reduce((s, r) => s + r.signals.armC.prMentions, 0),
      },
    },
    ablationResults,
  };

  writeJson(path.join(EVALS_DIR, outName), v3Report);
  console.log(`\n=== Ablation & Routing Eval 완료 (${outName}) ===`);
  console.log(JSON.stringify(v3Report.ablationSummary, null, 2));
}

main();
