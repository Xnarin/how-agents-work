import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT_DIR, writeJson } from './lib/env.mjs';
import {
  AGENT_TOOL_SCHEMAS,
  MULTITURN_POC_CONSTANTS,
  buildMultiturnUserPrompt,
} from '../evals/multiturn_poc/tools_schema.mjs';
import { createWorkspaceToolExecutor } from './17_multiturn_poc.mjs';

export const POC_V2_SIMULATION_PATH = path.join(ROOT_DIR, 'evals', 'multiturn_poc', 'poc_v2_simulation.json');

const PRICE_INPUT_PER_1M = 3.0;
const PRICE_CACHE_WRITE_PER_1M = 3.75;
const PRICE_CACHE_READ_PER_1M = 0.3;
const PRICE_OUTPUT_PER_1M = 15.0;

/**
 * Replays recorded poc_v1 tool calls directly against the live PoC v2
 * createWorkspaceToolExecutor on clean cached M1 t0 so byte counts include
 * exact headers, footers, truncation notices, and byte clamps.
 */
export function replayPocV1ToolOutputs(arm = 'S') {
  const tracePath = path.join(ROOT_DIR, 'evals', 'multiturn_poc', 'runs', 'poc_v1', 'primary', `M1_${arm}`, 'trace.json');
  const m1T0Dir = path.join(ROOT_DIR, 'evals', 'multiturn_poc', '.cache', 'M1', 't0');
  if (!fs.existsSync(tracePath) || !fs.existsSync(m1T0Dir)) {
    throw new Error(`Missing poc_v1 trace (${tracePath}) or cached M1 t0 (${m1T0Dir})`);
  }
  const traceData = JSON.parse(fs.readFileSync(tracePath, 'utf8'));
  const exec = createWorkspaceToolExecutor({
    workspaceDir: m1T0Dir,
    defaultTestTarget: 'tests/test_async.py',
    runTestsFn: () => ({
      exitCode: 0,
      output: '',
      durationMs: 0,
      collectedNodeIds: [],
      collectionErrors: [],
      outcomes: [],
    }),
  });

  let origBytes = 0;
  let replayedBytes = 0;
  const perCall = [];

  for (const ev of traceData.trace || []) {
    const ob = Buffer.byteLength(String(ev.output || ''), 'utf8');
    origBytes += ob;
    let rb = ob;
    if (ev.tool === 'list_files' || ev.tool === 'read_file' || ev.tool === 'search_code') {
      const res = exec.execute(ev.tool, ev.input || {});
      rb = Buffer.byteLength(String(res.output || ''), 'utf8');
    } else if (ev.tool === 'run_tests') {
      rb = Math.min(ob, MULTITURN_POC_CONSTANTS.MAX_TEST_OUTPUT_BYTES);
    }
    replayedBytes += rb;
    perCall.push({
      turn: ev.turn,
      tool: ev.tool,
      input: ev.input,
      origBytes: ob,
      replayedBytes: rb,
      deltaBytes: rb - ob,
    });
  }

  const reductionPct = origBytes > 0 ? Number((((origBytes - replayedBytes) / origBytes) * 100).toFixed(2)) : 0;
  return {
    arm,
    callCount: perCall.length,
    origBytes,
    replayedBytes,
    savedBytes: origBytes - replayedBytes,
    reductionPct,
    perCall,
  };
}

/**
 * Forward cost & reservation simulation under the UNWEAKENED worst-case reservation guard
 * (0.65 tok/byte x 1.25 cache-write + maxTokens x $15/1M output).
 * NOTE: All dollar figures are scenario estimates based on explicit assumptions below,
 * NOT guarantees of 15-run completion.
 */
export function simulateSingleRunProfile({
  name,
  arm = 'S',
  m1Task,
  perRunCapUsd = MULTITURN_POC_CONSTANTS.PER_RUN_CAP_USD,
  maxTurns = MULTITURN_POC_CONSTANTS.MAX_TURNS,
  exploreTurns,
  exploreDeltaBytesPerTurn,
  exploreDeltaTokPerTurn,
  implTurns = 6,
  implDeltaBytesPerTurn = 1500,
  implDeltaTokPerTurn = 650,
  cacheMissTurn = -1,
}) {
  const sysBytes = arm === 'A' ? 1246 : 6370;
  const toolsBytes = Buffer.byteLength(JSON.stringify(AGENT_TOOL_SCHEMAS), 'utf8');
  const userBytes = Buffer.byteLength(buildMultiturnUserPrompt(m1Task), 'utf8');
  const outResUsd = (MULTITURN_POC_CONSTANTS.MAX_TOKENS_PER_TURN * PRICE_OUTPUT_PER_1M) / 1_000_000;

  let msgBytes = userBytes + 120;
  let totIn = arm === 'A' ? 1999 : 3162;
  let cumSetUsd = 0;
  let peakCheckUsd = 0;
  let maxResUsd = 0;
  let blockedAt = null;
  const totalTurns = Math.min(maxTurns, exploreTurns + implTurns);

  for (let t = 1; t <= totalTurns; t++) {
    // Matches estimateMultiTurnWorstCaseCostUsd() strictly without relaxation
    const estInTok = Math.ceil(sysBytes * 0.65) + 256 + Math.ceil((toolsBytes + msgBytes) * 0.65) + 256;
    const resUsd = (estInTok * PRICE_CACHE_WRITE_PER_1M) / 1_000_000 + outResUsd;
    maxResUsd = Math.max(maxResUsd, resUsd);
    peakCheckUsd = Math.max(peakCheckUsd, cumSetUsd + resUsd);
    if (cumSetUsd + resUsd > perRunCapUsd + 1e-9) {
      blockedAt = {
        turn: t,
        cumSetUsd: Number(cumSetUsd.toFixed(4)),
        reservedUsd: Number(resUsd.toFixed(4)),
        checkSumUsd: Number((cumSetUsd + resUsd).toFixed(4)),
      };
      break;
    }

    const isExplore = t <= exploreTurns;
    const addTok = t === 1 ? 0 : isExplore ? exploreDeltaTokPerTurn : implDeltaTokPerTurn;
    const outTok = isExplore ? 180 : t === totalTurns ? 450 : 380;
    const prevIn = totIn;
    totIn = t === 1 ? totIn : prevIn + addTok;

    let turnSetUsd;
    if (t === 1) {
      const cr = arm === 'A' ? 0 : 1113;
      const cw = totIn - cr;
      turnSetUsd = (cw * PRICE_CACHE_WRITE_PER_1M + cr * PRICE_CACHE_READ_PER_1M + outTok * PRICE_OUTPUT_PER_1M) / 1_000_000;
    } else if (t === cacheMissTurn) {
      turnSetUsd = (totIn * PRICE_CACHE_WRITE_PER_1M + outTok * PRICE_OUTPUT_PER_1M) / 1_000_000;
    } else {
      turnSetUsd =
        (prevIn * PRICE_CACHE_READ_PER_1M + addTok * PRICE_CACHE_WRITE_PER_1M + outTok * PRICE_OUTPUT_PER_1M) / 1_000_000;
    }
    cumSetUsd += turnSetUsd;
    msgBytes += (isExplore ? exploreDeltaBytesPerTurn : implDeltaBytesPerTurn) + outTok * 4;
  }

  return {
    name,
    arm,
    assumptions: {
      exploreTurns,
      exploreDeltaBytesPerTurn,
      exploreDeltaTokPerTurn,
      implTurns,
      implDeltaBytesPerTurn,
      implDeltaTokPerTurn,
      cacheMissTurn,
    },
    completedInSim: !blockedAt,
    blockedAt,
    simulatedTurns: blockedAt ? blockedAt.turn - 1 : totalTurns,
    finalInputTokens: totIn,
    finalPayloadKB: Number(((sysBytes + toolsBytes + msgBytes) / 1024).toFixed(1)),
    maxTurnReservedUsd: Number(maxResUsd.toFixed(4)),
    estimatedActualUsd: Number(cumSetUsd.toFixed(4)),
    peakPerRunCheckUsd: Number(peakCheckUsd.toFixed(4)),
  };
}

export function runPocV2Simulation() {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'evals', 'multiturn_poc', 'manifest.json'), 'utf8'));
  const m1Task = manifest.tasks.find((t) => t.slotId === 'M1');

  const replays = {
    A: replayPocV1ToolOutputs('A'),
    G: replayPocV1ToolOutputs('G'),
    S: replayPocV1ToolOutputs('S'),
  };

  const profiles = {
    m1Unreduced: simulateSingleRunProfile({
      name: 'M1_Unreduced_72KB_15t',
      m1Task,
      exploreTurns: 9,
      exploreDeltaBytesPerTurn: 8000,
      exploreDeltaTokPerTurn: 2800,
      implTurns: 6,
    }),
    m1OptTools: simulateSingleRunProfile({
      name: 'M1_OptTools_40KB_14t',
      m1Task,
      exploreTurns: 8,
      exploreDeltaBytesPerTurn: 5000,
      exploreDeltaTokPerTurn: 1750,
      implTurns: 6,
    }),
    m1OptToolsWith1Miss: simulateSingleRunProfile({
      name: 'M1_OptTools_16t_1CacheMiss',
      m1Task,
      exploreTurns: 10,
      exploreDeltaBytesPerTurn: 5000,
      exploreDeltaTokPerTurn: 1750,
      implTurns: 6,
      cacheMissTurn: 12,
    }),
    m2MediumOpt: simulateSingleRunProfile({
      name: 'M2_Medium_OptTools_12t',
      m1Task,
      exploreTurns: 6,
      exploreDeltaBytesPerTurn: 5200,
      exploreDeltaTokPerTurn: 1800,
      implTurns: 6,
    }),
    m3HeavyOpt: simulateSingleRunProfile({
      name: 'M3_Heavy_OptTools_16t',
      m1Task,
      exploreTurns: 10,
      exploreDeltaBytesPerTurn: 6000,
      exploreDeltaTokPerTurn: 2100,
      implTurns: 6,
    }),
    m3ExtremeUnopt: simulateSingleRunProfile({
      name: 'M3_Extreme_Unopt_100KB_16t',
      m1Task,
      exploreTurns: 10,
      exploreDeltaBytesPerTurn: 10000,
      exploreDeltaTokPerTurn: 3400,
      implTurns: 6,
    }),
    m4LightOpt: simulateSingleRunProfile({
      name: 'M4_Light_OptTools_10t',
      m1Task,
      exploreTurns: 4,
      exploreDeltaBytesPerTurn: 4000,
      exploreDeltaTokPerTurn: 1400,
      implTurns: 6,
    }),
  };

  const mixOptUsd =
    6 * profiles.m1OptTools.estimatedActualUsd +
    3 * profiles.m2MediumOpt.estimatedActualUsd +
    3 * profiles.m3HeavyOpt.estimatedActualUsd +
    3 * profiles.m4LightOpt.estimatedActualUsd;
  const mixWith2MissesUsd =
    mixOptUsd + 2 * (profiles.m1OptToolsWith1Miss.estimatedActualUsd - profiles.m1OptTools.estimatedActualUsd);
  const all15UnreducedM1Usd = 15 * profiles.m1Unreduced.estimatedActualUsd;
  const all15HeavyM3Usd = 15 * profiles.m3HeavyOpt.estimatedActualUsd;

  return {
    schemaVersion: 'multiturn-poc-v2-simulation-1',
    generatedAt: new Date().toISOString(),
    disclaimer:
      'All 15-run cost projections are model-based estimates under explicit prompt-cache and turn-shape assumptions, NOT guarantees of completion. Live execution remains governed by the unweakened worst-case reservation guard, the M1 1.25x cost/feasibility gate, and the $6.00 SQLite global hard cap.',
    parameters: {
      model: MULTITURN_POC_CONSTANTS.MODEL,
      perRunCapUsd: MULTITURN_POC_CONSTANTS.PER_RUN_CAP_USD,
      globalCapUsd: MULTITURN_POC_CONSTANTS.GLOBAL_CAP_USD,
      maxTurns: MULTITURN_POC_CONSTANTS.MAX_TURNS,
      maxTestRuns: MULTITURN_POC_CONSTANTS.MAX_TEST_RUNS,
      maxTokensPerTurn: MULTITURN_POC_CONSTANTS.MAX_TOKENS_PER_TURN,
      defaultReadLines: MULTITURN_POC_CONSTANTS.DEFAULT_READ_LINES,
      maxReadLines: MULTITURN_POC_CONSTANTS.MAX_READ_LINES,
      maxReadOutputBytes: MULTITURN_POC_CONSTANTS.MAX_READ_OUTPUT_BYTES,
      maxSearchMatches: MULTITURN_POC_CONSTANTS.MAX_SEARCH_MATCHES,
      maxSearchLineChars: MULTITURN_POC_CONSTANTS.MAX_SEARCH_LINE_CHARS,
      maxSearchOutputBytes: MULTITURN_POC_CONSTANTS.MAX_SEARCH_OUTPUT_BYTES,
      maxListEntries: MULTITURN_POC_CONSTANTS.MAX_LIST_ENTRIES,
      maxListOutputBytes: MULTITURN_POC_CONSTANTS.MAX_LIST_OUTPUT_BYTES,
      maxTestOutputBytes: MULTITURN_POC_CONSTANTS.MAX_TEST_OUTPUT_BYTES,
      pricingPer1M: {
        input: PRICE_INPUT_PER_1M,
        cacheWrite: PRICE_CACHE_WRITE_PER_1M,
        cacheRead: PRICE_CACHE_READ_PER_1M,
        output: PRICE_OUTPUT_PER_1M,
      },
      reservationGuard: 'unchanged_0.65_tok_per_byte_x_1.25_cache_write_plus_max_output',
    },
    exactPocV1ToolReplays: {
      A: {
        callCount: replays.A.callCount,
        origBytes: replays.A.origBytes,
        replayedBytes: replays.A.replayedBytes,
        savedBytes: replays.A.savedBytes,
        reductionPct: replays.A.reductionPct,
      },
      G: {
        callCount: replays.G.callCount,
        origBytes: replays.G.origBytes,
        replayedBytes: replays.G.replayedBytes,
        savedBytes: replays.G.savedBytes,
        reductionPct: replays.G.reductionPct,
      },
      S: {
        callCount: replays.S.callCount,
        origBytes: replays.S.origBytes,
        replayedBytes: replays.S.replayedBytes,
        savedBytes: replays.S.savedBytes,
        reductionPct: replays.S.reductionPct,
        perCall: replays.S.perCall,
      },
    },
    scenarioProfiles: profiles,
    global15RunEstimates: {
      realisticMixOptTools: {
        composition: '6x M1_OptTools + 3x M2_Medium + 3x M3_Heavy + 3x M4_Light',
        estimatedTotalUsd: Number(mixOptUsd.toFixed(4)),
        estimatedFinalTurnGlobalCheckUsd: Number((mixOptUsd + profiles.m1OptTools.maxTurnReservedUsd).toFixed(4)),
        estimatedM1Gate125BufUsd: Number((3 * profiles.m1OptTools.estimatedActualUsd * 5 * 1.25).toFixed(4)),
      },
      realisticMixPlus2CacheMisses: {
        estimatedTotalUsd: Number(mixWith2MissesUsd.toFixed(4)),
        estimatedFinalTurnGlobalCheckUsd: Number((mixWith2MissesUsd + profiles.m1OptTools.maxTurnReservedUsd).toFixed(4)),
      },
      stressAll15UnreducedM1: {
        estimatedTotalUsd: Number(all15UnreducedM1Usd.toFixed(4)),
        estimatedFinalTurnGlobalCheckUsd: Number((all15UnreducedM1Usd + profiles.m1Unreduced.maxTurnReservedUsd).toFixed(4)),
        estimatedM1Gate125BufUsd: Number((3 * profiles.m1Unreduced.estimatedActualUsd * 5 * 1.25).toFixed(4)),
      },
      stressAll15HeavyM3: {
        estimatedTotalUsd: Number(all15HeavyM3Usd.toFixed(4)),
        estimatedFinalTurnGlobalCheckUsd: Number((all15HeavyM3Usd + profiles.m3HeavyOpt.maxTurnReservedUsd).toFixed(4)),
      },
      theoreticalPerRunCapSum15x070Usd: 10.5,
      m1GateMaxMeanRunCostFor6UsdCap: 0.32,
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const sim = runPocV2Simulation();
  writeJson(POC_V2_SIMULATION_PATH, sim);
  console.log(
    JSON.stringify(
      {
        written: POC_V2_SIMULATION_PATH,
        m1SReplay: {
          origBytes: sim.exactPocV1ToolReplays.S.origBytes,
          replayedBytes: sim.exactPocV1ToolReplays.S.replayedBytes,
          reductionPct: sim.exactPocV1ToolReplays.S.reductionPct,
        },
        global15RunEstimates: sim.global15RunEstimates,
      },
      null,
      2
    )
  );
}
