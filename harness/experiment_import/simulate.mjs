import fs from 'node:fs';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {buildMutationUserPrompt,buildMutationSystemPrompt,AGENT_TOOL_SCHEMAS,MUTATION_V1_CONSTANTS as limits} from '../../evals/mutation_v1/tools_schema.mjs';
import {buildCachedAnthropicPayload,estimateMultiTurnWorstCaseCostUsd} from '../recovery_40/agent_llm.mjs';
import {MAX_TOKENS,GLOBAL_CAP_USD} from '../experiment_6144/simulate.mjs';
import {authorPrompt,warningSuffix} from './guidance.mjs';

export const EXPERIMENT_ID='mutation_v1_40_import_1';
const previous='mutation_v1_40_6144_1';
const source='evals/mutation_v1/runs/'+previous+'/';
const hash=data=>createHash('sha256').update(data).digest('hex');
const read=file=>JSON.parse(fs.readFileSync(file));
const round=n=>Number(n.toFixed(6));
const project=total=>Math.ceil(total*6*1.2*10000)/10000;
export function simulate(){
  const db=new DatabaseSync('data/budget_'+previous+'.sqlite',{readOnly:true});
  let ledger;
  try{db.exec('PRAGMA query_only=ON; BEGIN');ledger=db.prepare('SELECT * FROM budget_reservations ORDER BY task_label,attempt').all();}
  finally{db.close();}
  assert.equal(ledger.length,32);
  const modules=read('evals/mutation_v1/new_selection/registration.json').manifest.modules;
  const module=modules[0];
  const slots=modules.map(m=>({slotId:m.slotId,addedBytes:Buffer.byteLength(authorPrompt(m))-Buffer.byteLength(buildMutationUserPrompt(m)),
    promptSha256:hash(authorPrompt(m))}));
  const rows=[];
  const profiles=[];
  const skipped=[];
  for(const arm of ['A','G','S']){
    const trajectory=read(source+'primary/M1_'+arm+'/trajectory.json');
    const systemPrompt=buildMutationSystemPrompt(arm);
    let charged=0,base=0;
    let previousDelta=0;
    for(const turn of trajectory.turnRecords){
      const messages=trajectory.messages.slice(0,1+(turn.turn-1)*2);
      assert.equal(messages[0].content,buildMutationUserPrompt(module));
      const estimate=messages=>{
        const cache=buildCachedAnthropicPayload({messages,tools:AGENT_TOOL_SCHEMAS,systemPrompt});
        return estimateMultiTurnWorstCaseCostUsd({systemPrompt,tools:cache.tools,messages:cache.messages,
          maxTokens:MAX_TOKENS,model:limits.MODEL});
      };
      const old=estimate(messages);
      const amended=structuredClone(messages);
      amended[0].content=authorPrompt(module);
      let warnings=0;
      for(const message of amended.slice(1)){
        if(message.role!=='user'||!Array.isArray(message.content))continue;
        for(const block of message.content){
          if(block.type==='tool_result'&&typeof block.content==='string'&&block.content.includes('static_warnings=')){
            block.content=block.content.replace(/static_warnings=([^)]*)/,value=>value+warningSuffix);
            warnings++;
          }
        }
      }
      const current=estimate(amended);
      const deltaTokens=Math.ceil((current.payloadBytes-old.payloadBytes)*0.65);
      assert.equal(old.worstCaseUsd,turn.worstCaseReservedUsd);
      assert.equal(old.payloadBytes,turn.payloadBytes);
      const required=round(charged+current.worstCaseUsd);
      const canReserve=required<=limits.PER_RUN_CAP_USD;
      if(turn.skipped){
        skipped.push({arm,turn:turn.turn,required,canReserve});
        continue;
      }
      const record=ledger.find(x=>x.task_label===previous+'::primary::M1::'+arm+':t'+turn.turn);
      assert.equal(record.status,'SETTLED');
      assert.equal(record.attempt,1);
      assert.equal(record.settled_usd,turn.actualCostUsd);
      assert.equal(record.reserved_usd,old.worstCaseUsd);
      const deltaCost=round((previousDelta*0.1+(deltaTokens-previousDelta)*1.25)*3/1e6);
      previousDelta=deltaTokens;
      const estimatedCharge=round(record.settled_usd+deltaCost);
      base=round(base+record.settled_usd);
      charged=round(charged+estimatedCharge);
      rows.push({arm,turn:turn.turn,warnings,addedBytes:current.payloadBytes-old.payloadBytes,oldReserve:old.worstCaseUsd,newReserve:current.worstCaseUsd,required,
        canReserve,actual:record.settled_usd,deltaCost,estimatedCharge});
    }
    profiles.push({arm,base,charged,firstDenied:rows.find(r=>r.arm===arm&&!r.canReserve)?.turn??null});
  }
  assert.equal(rows.length,32);
  const actual=round(profiles.reduce((sum,row)=>sum+row.base,0));
  const estimate=round(profiles.reduce((sum,row)=>sum+row.charged,0));
  assert.equal(actual,read(source+'summary.json').effectiveUsd);
  const firstFailure=rows.filter(r=>!r.canReserve);
  const reachable=round(rows.filter(r=>{
    const profile=profiles.find(p=>p.arm===r.arm);
    return profile.firstDenied===null||r.turn<profile.firstDenied;
  }).reduce((sum,r)=>sum+r.estimatedCharge,0));
  return {experimentId:EXPERIMENT_ID,previous,ledgerSha256:hash(JSON.stringify(ledger)),slots,rows,skipped,profiles,
    actual,estimate,projection:project(estimate),reachable,reachableProjection:project(reachable),globalCapUsd:GLOBAL_CAP_USD,firstFailure,
    assumption:'Replay old messages unchanged except for shared user guidance. Prompt and warning increments are cache writes on first occurrence, then cache reads. This is a cost sensitivity check, not a prediction.'};
}
if(process.argv[1]?.endsWith('simulate.mjs')){
  const result=simulate();
  fs.writeFileSync('evals/mutation_v1/experiment_import/simulation.json',JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(result.actual,result.estimate,result.projection,result.profiles,result.skipped);
}
