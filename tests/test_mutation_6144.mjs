import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {simulate,EXPERIMENT_ID,MAX_TOKENS,GLOBAL_CAP_USD} from '../harness/experiment_6144/simulate.mjs';
import {evidence,verifyExperiment} from '../harness/experiment_6144/lock.mjs';
import {checkM1MutationGate,validateMutationPerRunCap,validateMutationGlobalCap,validateExecutionOptions,
  reserveExperiment,MUTATION_BUDGET_DB_PATH,MUTATION_EXPERIMENT_ID,MUTATION_RUNS_ROOT,runMutationPytestInDocker} from '../harness/experiment_6144/runner.mjs';
import {ROOT_DIR} from '../harness/lib/env.mjs';
import {SqliteBudgetGuard} from '../harness/lib/budget.mjs';
import {callAnthropicAgentTurn} from '../harness/recovery_40/agent_llm.mjs';

test('all 15 measured requests and conditional budget scenarios reproduce',()=>{
  const result=simulate();
  assert.deepEqual(result,JSON.parse(fs.readFileSync('evals/mutation_v1/experiment_6144/simulation.json')));
  assert.equal(result.rows.length,15);
  assert.equal(result.actual,0.353812);
  assert.equal(result.full,0.515092);
  assert.equal(result.fullProjection,3.7087);
  assert.ok(result.rows.every(r=>r.canReserve&&Math.abs(r.newReserve-r.oldReserve-0.05376)<0.00000101));
  assert.ok(result.scenarios.every(s=>s.allowedWorst===3&&s.retryPermitted&&!s.thirdAttemptPermitted));
  assert.ok(result.followUpProjections[1].cacheProjection>6);
  assert.equal(result.followUpProjections.at(-1).allCanReserve,false);
  assert.deepEqual(result.completionProjections.map(c=>c.outputTokens),[512,4096]);
  assert.ok(result.completionProjections.every(c=>c.allCanReserve));
  assert.ok(result.completionProjections[0].projection<6);
  assert.ok(result.completionProjections[1].projection===5.343);
});

test('the M1 cost gate and all independent stop criteria remain active',()=>{
  const arms=['A','G','S'].map(arm=>({arm,costUsd:0.277777,cleanSuiteValid:true,status:'COMPLETED'}));
  arms[0].costUsd=0.277779;
  assert.equal(checkM1MutationGate(arms).proceed,true);
  arms[0].costUsd=0.277780;
  assert.equal(checkM1MutationGate(arms).proceed,false);
  arms[0].costUsd=0.1;
  for(const error of [{cleanSuiteValid:false},{terminationReason:'MAX_TURNS_REACHED'},{terminationReason:'PER_RUN_BUDGET_LIMIT'}]){
    const copy=structuredClone(arms);
    Object.assign(copy[0],error);
    Object.assign(copy[1],error);
    assert.equal(checkM1MutationGate(copy).proceed,false);
  }
  assert.throws(()=>validateMutationPerRunCap(0.550001));
  assert.throws(()=>validateMutationGlobalCap(6.000001));
});

test('fixed single-use identity and no injectable execution overrides',t=>{
  assert.equal(MUTATION_EXPERIMENT_ID,EXPERIMENT_ID);
  const options={experimentId:EXPERIMENT_ID,rootDir:ROOT_DIR,outputDir:path.join(MUTATION_RUNS_ROOT,EXPERIMENT_ID),
    budgetDbPath:MUTATION_BUDGET_DB_PATH,perRunCapUsd:0.55,globalCapUsd:GLOBAL_CAP_USD,
    callTurnImpl:null,runPytestImpl:runMutationPytestInDocker,enforceMutantFloor:true};
  validateExecutionOptions(options);
  for(const invalid of [{experimentId:'old'},{globalCapUsd:4},{perRunCapUsd:0.5},{budgetDbPath:'other'},
    {outputDir:'other'},{callTurnImpl:()=>{}},{runPytestImpl:()=>{}},{enforceMutantFloor:false}]){
    assert.throws(()=>validateExecutionOptions({...options,...invalid}));
  }
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'budget-6144-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  reserveExperiment(path.join(root,'run'),path.join(root,'db'));
  assert.throws(()=>reserveExperiment(path.join(root,'run'),path.join(root,'db')));
});

test('6144 token limit and partial output handling use only a synthetic response',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'stream-6144-'));
  const guard=new SqliteBudgetGuard(path.join(root,'temp.sqlite'));
  t.after(()=>{guard.close();fs.rmSync(root,{recursive:true,force:true});});
  const model='claude-sonnet-4-6';
  const request={model,apiKey:'synthetic',maxTokens:MAX_TOKENS,budgetGuard:guard,budgetScope:'single',budgetLimitUsd:0.55,
    globalBudgetScope:'total',globalBudgetLimitUsd:6,systemPrompt:'fixture',messages:[{role:'user',content:'fixture'}],maxRetries:1};
  const fetchImpl=async(_,options)=>{
    assert.equal(JSON.parse(options.body).max_tokens,6144);
    const events=[{type:'message_start',message:{model,usage:{input_tokens:15}}},
      {type:'content_block_start',index:0,content_block:{type:'tool_use',name:'write_file',id:'x',input:{}}},
      {type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"path":'}},
      {type:'message_delta',delta:{stop_reason:'max_tokens'},usage:{output_tokens:6144}},{type:'message_stop'}];
    return new Response(events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''));
  };
  const response=await callAnthropicAgentTurn({...request,fetchImpl});
  assert.equal(response.truncated,true);
  assert.equal(response.toolUses.length,0);
  assert.equal(guard.getSummary('single').countsByStatus.SETTLED,1);
  const reserve=guard.reserve.bind(guard);
  reserve({scope:'near',limitUsd:0.55,globalScope:'total',globalLimitUsd:6,model,worstCaseUsd:0.55});
  assert.throws(()=>reserve({scope:'near',limitUsd:0.55,globalScope:'total',globalLimitUsd:6,model,worstCaseUsd:0.000001}),
    {code:'BUDGET_EXCEEDED'});
});

test('inherited locked evidence and the independent budget settings agree',()=>{
  const {manifest,settings}=evidence();
  assert.equal(manifest.modules.flatMap(m=>m.mutants).length,40);
  assert.equal(settings.maximumTokensPerTurn,6144);
  assert.equal(settings.globalCapUsd,6);
  assert.equal(settings.perRunCapUsd,0.55);
  assert.equal(settings.maxTurns,12);
  assert.equal(settings.maxTestRuns,5);
  assert.equal(settings.maxTestFileBytes,12288);
  const verified=verifyExperiment();
  if(fs.existsSync('evals/mutation_v1/experiment_6144/bundle_lock.json'))assert.ok(verified.ok,verified.errors.join('; '));
  else assert.equal(verified.ok,false);
});
