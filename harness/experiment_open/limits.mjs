import assert from 'node:assert/strict';
import {MUTATION_V1_CONSTANTS as old,AGENT_TOOL_SCHEMAS as oldTools,
  buildMutationSystemPrompt as oldSystem} from '../../evals/mutation_v1/tools_schema.mjs';
import {authorPrompt as oldPrompt,warningNote} from '../experiment_import/guidance.mjs';
export {warningNote};

export const EXPERIMENT_ID='mutation_v1_40_open_1';
export const MAX_TOKENS=16000;
export const GLOBAL_CAP_USD=36; // 18 cells x per-run cap: the global cap can never cut a cell short
export const changes=Object.freeze({
  MAX_TURNS:30,
  MAX_TEST_RUNS:15,
  MAX_TOKENS_PER_TURN:MAX_TOKENS,
  PER_RUN_CAP_USD:2,
  GLOBAL_CAP_USD,
  MAX_TEST_FILE_BYTES:24_576,
  MAX_TEST_FUNCTIONS:40,
  MAX_COLLECTED_TEST_NODES:100,
});
export const MUTATION_V1_CONSTANTS=Object.freeze({...old,...changes});

// Every replacement must hit exactly once, so no arm can keep a stale limit unnoticed.
function swap(text,pairs){
  for(const [from,to] of pairs){
    assert.equal(text.split(from).length,2,'Expected exactly one: '+from);
    text=text.replace(from,()=>to);
  }
  return text;
}

const base=[['at most 12 KB, at most 15 test functions, at most 25 collected','at most 24 KB, at most 40 test functions, at most 100 collected']];
const overlay=[['`<= 12 KB`, `<= 15` test functions, `<= 25` collected','`<= 24 KB`, `<= 40` test functions, `<= 100` collected']];
export function buildMutationSystemPrompt(arm){
  return swap(oldSystem(arm),arm==='A'?base:[...base,...overlay]);
}
export function authorPrompt(mod){
  return swap(oldPrompt(mod),[
    ['<= 12288 bytes (12 KB), <= 15 test functions, <= 25 collected','<= 24576 bytes (24 KB), <= 40 test functions, <= 100 collected'],
    ['max 12 assistant turns, max 5 `run_tests` calls','max 30 assistant turns, max 15 `run_tests` calls'],
  ]);
}
export const AGENT_TOOL_SCHEMAS=Object.freeze(JSON.parse(swap(JSON.stringify(oldTools),[
  ['max 12 KB, at most 15 test functions','max 24 KB, at most 40 test functions'],
  ['pytest test file contents (max 12 KB)','pytest test file contents (max 24 KB)'],
  ['tests/test_agent_suite.py\\" (max 12 KB)','tests/test_agent_suite.py\\" (max 24 KB)'],
  ['at most 5 invocations','at most 15 invocations'],
])));
