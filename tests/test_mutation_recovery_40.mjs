import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {SqliteBudgetGuard} from '../harness/lib/budget.mjs';
import {consumeAnthropicAgentStream,callAnthropicAgentTurn} from '../harness/recovery_40/agent_llm.mjs';
import {checkM1MutationGate,runMutationOrchestration,validateMutationGlobalCap} from '../harness/recovery_40/runner.mjs';
import {priorLedger,PRIOR_USD,REMAINING_USD} from '../harness/recovery_40/lock.mjs';

const model='claude-sonnet-4-6';
const initial={type:'message_start',message:{model,usage:{input_tokens:200,output_tokens:0}}};
const start={type:'content_block_start',index:0,content_block:{type:'tool_use',id:'a',name:'write_file',input:{}}};
const delta={type:'content_block_delta',index:0,delta:{type:'input_json_delta',partial_json:'{"path":"tests/'}};
const end={type:'content_block_stop',index:0};
const stop={type:'message_stop'};
const reason=stop_reason=>({type:'message_delta',delta:{stop_reason},usage:{output_tokens:2560}});
const stream=events=>new Response(events.map(evt=>'data: '+JSON.stringify(evt)+'\r\n\r\n').join(''));
const consume=events=>consumeAnthropicAgentStream(stream(events),model);

test('the prior paid ledger is read-only and every reserved dollar is still counted',()=>{
  const prior=priorLedger();
  assert.equal(prior.effectiveUsd,PRIOR_USD);
  assert.equal(PRIOR_USD+REMAINING_USD,4);
  assert.equal(prior.byStatus.RESERVED.count,1);
  assert.equal(prior.byStatus.HELD_UNCERTAIN.count,3);
  assert.throws(()=>validateMutationGlobalCap(4));
  const stage=['A','G','S'].map(arm=>({arm,costUsd:0.15,cleanSuiteValid:true,status:'COMPLETED'}));
  assert.equal(checkM1MutationGate(stage).proceed,false);
  stage[0].costUsd=0.14;
  assert.equal(checkM1MutationGate(stage).proceed,true);
});

test('explicit token cutoff discards all content, including partly closed tool blocks',async()=>{
  for(const events of [[initial,start,delta,reason('max_tokens'),stop],[initial,start,delta,end,reason('max_tokens'),stop]]){
    const result=await consume(events);
    assert.equal(result.truncated,true);
    assert.equal(result.stopReason,'max_tokens');
    assert.deepEqual(result.contentBlocks,[]);
    assert.deepEqual(result.toolUses,[]);
    assert.equal(result.text,'');
  }
  const completed={...delta,delta:{type:'input_json_delta',partial_json:'{"path":"tests/a.py"}'}};
  const result=await consume([initial,start,completed,end,reason('tool_use'),stop]);
  assert.equal(result.toolUses[0].input.path,'tests/a.py');
});

test('unconfirmed completion, missing usage and ordinary malformed blocks fail',async()=>{
  const cases=[
    [[initial,start,delta,reason('max_tokens')],'STREAM_TRUNCATED'],
    [[initial,start,delta,stop],'STREAM_NO_STOP_REASON'],
    [[initial,start,delta,reason('tool_use'),stop],'STREAM_UNCLOSED_CONTENT_BLOCK'],
    [[initial,start,delta,end,reason('tool_use'),stop],'STREAM_MALFORMED_TOOL_JSON'],
    [[start,delta,reason('max_tokens'),stop],'STREAM_INCOMPLETE_USAGE'],
    [[initial,start,delta,{type:'message_delta',delta:{stop_reason:'max_tokens'}},stop],'STREAM_INCOMPLETE_USAGE'],
  ];
  for(const [events,code] of cases)await assert.rejects(consume(events),{code});
});

test('a failed response followed by a denied retry stops the entire stage',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mutation-recovery-'));
  const guard=new SqliteBudgetGuard(path.join(root,'temporary.sqlite'));
  t.after(()=>{guard.close();fs.rmSync(root,{recursive:true,force:true});});
  const manifest=JSON.parse(fs.readFileSync('evals/mutation_v1/new_selection/registration.json')).manifest;
  const mod={...manifest.modules[0],t0Dir:'mock'};
  fs.mkdirSync(path.join(root,'mock'));
  let requests=0;
  const callTurnImpl=async opts=>callAnthropicAgentTurn({...opts,apiKey:'synthetic',budgetGuard:guard,
    budgetLimitUsd:0.07,globalBudgetLimitUsd:REMAINING_USD,sleepImpl:async()=>{},
    fetchImpl:async()=>{requests++;return stream([initial,start,delta,reason('tool_use'),stop]);}});
  const result=await runMutationOrchestration({manifest:{modules:[mod]},rootDir:root,outputDir:path.join(root,'out'),
    callTurnImpl,runPytestImpl:()=>{throw Error('Unexpected pytest');}});
  assert.equal(requests,1);
  assert.equal(result.abortedEarly,true);
  assert.match(result.abortReason,/M1:A.*FAILED_INFRA/);
  const cell=JSON.parse(fs.readFileSync(path.join(root,'out/primary/M1_A/result.json')));
  assert.equal(cell.terminationReason,'RETRY_BUDGET_EXCEEDED');
  assert.equal(cell.status,'FAILED_INFRA');
  assert.equal(guard.getSummary('mutation_v1_40_recovery_1::primary::M1::A').countsByStatus.HELD_UNCERTAIN,1);
  assert.deepEqual(fs.readdirSync(path.join(root,'out/primary')),['M1_A']);
});
test('token-limited responses settle once, with no tool execution or extra model attempt',async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mutation-recovery-'));
  const guard=new SqliteBudgetGuard(path.join(root,'temporary.sqlite'));
  t.after(()=>{guard.close();fs.rmSync(root,{recursive:true,force:true});});
  let requests=0;
  const opts={model,apiKey:'synthetic',budgetGuard:guard,budgetScope:'case',globalBudgetScope:'global',
    budgetLimitUsd:0.55,globalBudgetLimitUsd:REMAINING_USD,maxTokens:2560,systemPrompt:'fixture',
    messages:[{role:'user',content:'test'}],sleepImpl:async()=>{},fetchImpl:async()=>{
      requests++;return stream([initial,start,delta,reason('max_tokens'),stop]);
    }};
  const result=await callAnthropicAgentTurn(opts);
  assert.equal(requests,1);
  assert.equal(result.truncated,true);
  assert.deepEqual(result.toolUses,[]);
  assert.equal(guard.getSummary('case').countsByStatus.SETTLED,1);
  await assert.rejects(callAnthropicAgentTurn({...opts,budgetScope:'mismatch',maxTokens:2559,maxRetries:1}),{code:'STREAM_MAX_TOKENS_MISMATCH'});
  assert.equal(guard.getSummary('mismatch').countsByStatus.HELD_UNCERTAIN,1);
});
