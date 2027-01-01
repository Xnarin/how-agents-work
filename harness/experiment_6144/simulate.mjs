import fs from 'node:fs';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {MUTATION_V1_CONSTANTS as limits,AGENT_TOOL_SCHEMAS,buildMutationSystemPrompt} from '../../evals/mutation_v1/tools_schema.mjs';
import {buildCachedAnthropicPayload,estimateMultiTurnWorstCaseCostUsd} from '../recovery_40/agent_llm.mjs';
import {estimateStrictCostUsd} from '../lib/budget.mjs';

export const MAX_TOKENS=6144;
export const GLOBAL_CAP_USD=6;
export const EXPERIMENT_ID='mutation_v1_40_6144_1';
const prior='mutation_v1_40_recovery_1';
const runs='evals/mutation_v1/runs/'+prior+'/';
const output='evals/mutation_v1/experiment_6144/simulation.json';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=file=>JSON.parse(fs.readFileSync(file));
const round=n=>Number(n.toFixed(6));
const project=n=>Math.ceil(n*6*1.2*10000)/10000;

export function simulate(){
  const db=new DatabaseSync('data/budget_'+prior+'.sqlite',{readOnly:true});
  let ledger;
  try{
    db.exec('PRAGMA query_only=ON; BEGIN');
    ledger=db.prepare('SELECT * FROM budget_reservations ORDER BY task_label,attempt').all();
  } finally {db.close();}
  assert.equal(ledger.length,15);
  const rows=[];
  const scenarios=[];
  const history={};
  for(const arm of ['A','G','S']){
    const trajectory=read(runs+'primary/M1_'+arm+'/trajectory.json');
    const systemPrompt=buildMutationSystemPrompt(arm);
    let actual=0,full=0,worst=0,allowedWorst=0;
    const inputs=[];
    for(const turn of trajectory.turnRecords){
      const record=ledger.find(x=>x.task_label===prior+'::primary::M1::'+arm+':t'+turn.turn);
      assert.equal(record.status,'SETTLED');
      assert.equal(record.attempt,1);
      assert.equal(record.model,limits.MODEL);
      const messages=trajectory.messages.slice(0,1+(turn.turn-1)*2);
      const cached=buildCachedAnthropicPayload({messages,tools:AGENT_TOOL_SCHEMAS,systemPrompt});
      const estimate=maxTokens=>estimateMultiTurnWorstCaseCostUsd({model:limits.MODEL,systemPrompt,
        tools:cached.tools,messages:cached.messages,maxTokens});
      const old=estimate(limits.MAX_TOKENS_PER_TURN),next=estimate(MAX_TOKENS);
      assert.equal(old.payloadBytes,turn.payloadBytes);
      assert.equal(old.worstCaseUsd,turn.worstCaseReservedUsd);
      assert.equal(old.worstCaseUsd,record.reserved_usd);
      assert.equal(record.settled_usd,turn.actualCostUsd);
      const usage={input_tokens:record.input_tokens,cache_creation_input_tokens:record.cache_write_tokens,
        cache_read_input_tokens:record.cache_read_tokens,output_tokens:record.output_tokens};
      assert.equal(estimateStrictCostUsd(limits.MODEL,usage),record.settled_usd);
      const future=estimateStrictCostUsd(limits.MODEL,{...usage,output_tokens:turn.truncated?MAX_TOKENS:usage.output_tokens});
      const canReserve=round(full+next.worstCaseUsd)<=limits.PER_RUN_CAP_USD;
      assert.ok(canReserve);
      actual=round(actual+record.settled_usd);
      full=round(full+future);
      worst=round(worst+next.worstCaseUsd);
      if(allowedWorst===turn.turn-1&&worst<=limits.PER_RUN_CAP_USD)allowedWorst++;
      const row={arm,turn:turn.turn,payloadBytes:old.payloadBytes,oldReserve:old.worstCaseUsd,newReserve:next.worstCaseUsd,
        actual:record.settled_usd,full,scenarioCharge:future,canReserve,oldOutputTokens:record.output_tokens,
        truncated:turn.truncated};
      rows.push(row);
      inputs.push(row);
    }
    const last=inputs.at(-1);
    assert.equal(last.truncated,true);
    const lastRecord=ledger.find(x=>x.task_label===prior+'::primary::M1::'+arm+':t'+last.turn);
    const allInputTokens=lastRecord.input_tokens+lastRecord.cache_write_tokens+lastRecord.cache_read_tokens;
    const followUps=[0,4096,12288,24576,65536,131072].map(extraBytes=>{
      const nextReserve=round(last.newReserve+Math.ceil(extraBytes*0.65)*1.25*3/1e6);
      const cacheReadTokens=allInputTokens;
      const cachedCharge=estimateStrictCostUsd(limits.MODEL,{cache_read_input_tokens:cacheReadTokens,
        cache_creation_input_tokens:Math.ceil(extraBytes*0.65),output_tokens:MAX_TOKENS});
      return {extraBytes,nextReserve,cachedCharge,canReserve:round(full+nextReserve)<=limits.PER_RUN_CAP_USD,
        remainingUsd:round(limits.PER_RUN_CAP_USD-full-nextReserve)};
    });
    const retryAfterHold=round(full-last.scenarioCharge+2*last.newReserve);
    const ledgerAfterTwoHolds=round(full-last.scenarioCharge+3*last.newReserve);
    const completedTurn=round(actual+(4096-last.oldOutputTokens)*15/1e6);
    const extraBytes=16384;
    const nextReserve=round(last.newReserve+Math.ceil(extraBytes*0.65)*1.25*3/1e6);
    const completion=[512,4096].map(outputTokens=>{
      const nextCharge=estimateStrictCostUsd(limits.MODEL,{cache_read_input_tokens:allInputTokens,
        cache_creation_input_tokens:Math.ceil(extraBytes*0.65),output_tokens:outputTokens});
      return {outputTokens,extraBytes,nextReserve,nextCharge,completedTurn,allInputTokens,
        canReserve:round(completedTurn+nextReserve)<=limits.PER_RUN_CAP_USD,total:round(completedTurn+nextCharge)};
    });
    scenarios.push({arm,actual,full,worst,allowedWorst,followUps,completion,retryAfterHold,
      retryPermitted:retryAfterHold<=limits.PER_RUN_CAP_USD,ledgerAfterTwoHolds,
      thirdAttemptPermitted:ledgerAfterTwoHolds<=limits.PER_RUN_CAP_USD});
    history[arm]=hash(fs.readFileSync(runs+'primary/M1_'+arm+'/trajectory.json'));
  }
  assert.equal(rows.length,15);
  const actual=round(scenarios.reduce((sum,s)=>sum+s.actual,0));
  const full=round(scenarios.reduce((sum,s)=>sum+s.full,0));
  const oldSummary=read(runs+'summary.json');
  assert.equal(actual,oldSummary.m1Gate.m1TotalUsd);
  assert.equal(oldSummary.m1Gate.invalidCleanSuiteArms,3);
  assert.equal(oldSummary.m1Gate.proceed,false);
  return {experimentId:EXPERIMENT_ID,sourceExperiment:prior,ledgerSha256:hash(JSON.stringify(ledger)),history,
    maxTokens:MAX_TOKENS,globalCapUsd:GLOBAL_CAP_USD,perRunCapUsd:limits.PER_RUN_CAP_USD,
    rows,scenarios,actual,full,actualProjection:project(actual),fullProjection:project(full),
    outputOnlyLowerBoundProjection:project(full+3*MAX_TOKENS*15/1e6),
    followUpProjections:scenarios[0].followUps.map((item,i)=>{
      const cases=scenarios.map(s=>s.followUps[i]);
      const withCache=round(full+cases.reduce((total,c)=>total+c.cachedCharge,0));
      const withWorst=round(full+cases.reduce((total,c)=>total+c.nextReserve,0));
      return {extraBytes:item.extraBytes,allCanReserve:cases.every(c=>c.canReserve),
        withCache,cacheProjection:project(withCache),withWorst,worstProjection:project(withWorst)};
    }),
    m1MaxUsd:Math.floor(GLOBAL_CAP_USD/7.2*1e6)/1e6,
    completionProjections:[512,4096].map((outputTokens,i)=>{
      const total=round(scenarios.reduce((sum,s)=>sum+s.completion[i].total,0));
      return {lastToolOutputTokens:4096,extraBytes:16384,outputTokens,total,projection:project(total),
        allCanReserve:scenarios.every(s=>s.completion[i].canReserve)};
    }),
    stressOnly:'A max_tokens stop ends the cell. Follow-up stress estimates are arithmetic bounds, not possible continuations.',
    scenariosAreConditional:true,priorGate:'INCONCLUSIVE'};
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  const result=simulate();
  fs.writeFileSync(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(result.actual,result.full,result.fullProjection,result.scenarios.map(s=>[s.arm,s.allowedWorst,s.followUps.map(t=>t.canReserve)]));
}
