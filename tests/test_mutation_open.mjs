import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import {MUTATION_V1_CONSTANTS as limits,AGENT_TOOL_SCHEMAS,EXPERIMENT_ID,GLOBAL_CAP_USD,
  authorPrompt,buildMutationSystemPrompt} from '../harness/experiment_open/limits.mjs';
import {evidence} from '../harness/experiment_open/lock.mjs';
import {MUTATION_EXPERIMENT_ID,checkM1MutationGate,scoreMutationSuite} from '../harness/experiment_open/runner.mjs';

const {modules}=JSON.parse(fs.readFileSync('evals/mutation_v1/new_selection/registration.json')).manifest;

test('no arm, module or tool still states an old limit',()=>{
  const texts=[...limits.ARMS.map(buildMutationSystemPrompt),...modules.map(authorPrompt),
    // read_file's 12 KB is the unchanged per-read output limit
    JSON.stringify(AGENT_TOOL_SCHEMAS.filter(t=>t.name!=='read_file'))];
  for(const text of texts){
    assert.doesNotMatch(text,/12 KB|12288|(at most|<=|max) `?(15|25)`? (test functions|collected)|max 12 assistant|(at most|max) 5 (`run_tests`|invocations)/);
    assert.match(text,/24 KB/);
  }
});

test('three passing suites like the previous ones clear the M1 gate; invalid ones still stop it',()=>{
  const row=(arm,cleanSuiteValid,costUsd=0.6)=>({arm,status:'COMPLETED',terminationReason:'END_TURN',costUsd,cleanSuiteValid});
  assert.ok(checkM1MutationGate([row('A',true),row('G',true),row('S',true)]).proceed);
  assert.equal(checkM1MutationGate([row('A',true),row('G',false),row('S',false)]).proceed,false);
  assert.equal(GLOBAL_CAP_USD,18*limits.PER_RUN_CAP_USD);
});

test('the scorer accepts 35 and 100 collected cases and rejects 101 or a failing case',()=>{
  const suite='import tools.arxiv_fetch as mod\n\ndef test_ok():\n    assert mod\n';
  const score=(count,broken=false)=>scoreMutationSuite({moduleMeta:modules[0],suiteSourceText:suite,rootDir:process.cwd(),
    runPytestImpl:()=>{
      const ids=Array.from({length:count},(_,i)=>'tests/test_agent_suite.py::test_ok['+i+']');
      return {exitCode:broken?1:0,timedOut:false,infraError:null,output:'',durationMs:10,collectedNodeIds:ids,collectionErrors:[],
        outcomes:ids.map((nodeid,i)=>({nodeid,setup:'passed',call:broken&&!i?'failed':'passed',teardown:'passed',wasxfail:false}))};
    }});
  assert.equal(score(35).cleanSuiteValid,true);
  assert.equal(score(100).cleanSuiteValid,true);
  assert.equal(score(101).cleanSuiteValid,false);
  assert.equal(score(35,true).cleanSuiteValid,false);
});

test('the registration binds the inherited 40 mutants to the new id',()=>{
  assert.equal(MUTATION_EXPERIMENT_ID,EXPERIMENT_ID);
  assert.equal(evidence().settings.mutantCount,40);
});
