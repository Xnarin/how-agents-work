import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {pathToFileURL} from 'node:url';
import {ROOT_DIR} from '../lib/env.mjs';
import {verifyBundle40} from '../18e_bundle_40.mjs';
import {MUTATION_V1_CONSTANTS} from '../../evals/mutation_v1/tools_schema.mjs';

const base='evals/mutation_v1/recovery_40/';
const lockPath=base+'bundle_lock.json';
const originalDb='data/budget_mutation_v1_40.sqlite';
const originalRun='evals/mutation_v1/runs/mutation_v1_40/';
const read=file=>fs.readFileSync(path.join(ROOT_DIR,file));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=file=>hash(read(file));
export const PRIOR_USD=0.774724;
export const REMAINING_USD=3.225276;
const priorStatus={SETTLED:{count:9,usd:0.151642},HELD_UNCERTAIN:{count:3,usd:0.465537},RESERVED:{count:1,usd:0.157545}};

export function priorLedger(file=path.join(ROOT_DIR,originalDb)){
  const db=new DatabaseSync(file,{readOnly:true});
  try{
    db.exec('PRAGMA query_only=ON; BEGIN');
    const rows=db.prepare('SELECT * FROM budget_reservations ORDER BY reservation_id').all();
    const runs=db.prepare('SELECT * FROM poc_runs ORDER BY run_key').all();
    const sums={SETTLED:0,RESERVED:0,HELD_UNCERTAIN:0};
    const counts={SETTLED:0,RESERVED:0,HELD_UNCERTAIN:0};
    for(const row of rows){
      assert.ok(Object.hasOwn(sums,row.status));
      assert.equal(row.global_scope,'mutation_v1_40::global');
      const amount=row.status==='SETTLED'?row.settled_usd:row.reserved_usd;
      assert.ok(Number.isFinite(amount)&&amount>=0);
      const micros=Math.round(amount*1e6);
      assert.ok(Math.abs(amount-micros/1e6)<1e-10);
      sums[row.status]+=micros;
      counts[row.status]++;
    }
    const byStatus=Object.fromEntries(Object.keys(sums).map(k=>[k,{usd:sums[k]/1e6,count:counts[k]}]));
    const effectiveUsd=Object.values(sums).reduce((a,b)=>a+b,0)/1e6;
    return {byStatus,effectiveUsd,ledgerSha256:hash(JSON.stringify({rows,runs})),
      runs:runs.map(r=>({slotId:r.slot_id,arm:r.arm,status:r.status}))};
  }finally{db.close();}
}

function evidence(){
  const previous=verifyBundle40();
  assert.ok(previous.ok,previous.errors.join('; '));
  const ledger=priorLedger();
  assert.deepEqual(ledger.byStatus,priorStatus);
  assert.equal(ledger.effectiveUsd,PRIOR_USD);
  assert.equal(Number((MUTATION_V1_CONSTANTS.GLOBAL_CAP_USD-PRIOR_USD).toFixed(6)),REMAINING_USD);
  assert.deepEqual(ledger.runs.map(r=>[r.slotId,r.arm,r.status]).sort(),[
    ['M1','A','COMPLETED_RESOURCE_LIMIT'],['M1','G','IN_PROGRESS']]);
  const paths=['harness/recovery_40/agent_llm.mjs','harness/recovery_40/runner.mjs',
    'harness/recovery_40/lock.mjs','tests/test_mutation_recovery_40.mjs',base+'RECOVERY.md',
    'evals/mutation_v1/new_selection/bundle_lock.json','harness/lib/llm.mjs',
    ...['started.json','primary/M1_A/result.json','primary/M1_A/test_agent_suite.py','primary/M1_A/trajectory.json'].map(f=>originalRun+f)];
  return {manifest:previous.manifest,record:{schemaVersion:'mutation-v1-recovery-40-1',
    experimentId:'mutation_v1_40_recovery_1',priorExperimentId:'mutation_v1_40',
    priorDecision:'INCONCLUSIVE',priorLedger:ledger,remainingUsd:REMAINING_USD,globalCapUsd:4,perRunCapUsd:0.55,
    files:Object.fromEntries(paths.map(file=>[file,digest(file)]))}};
}

export function createRecovery(){
  assert.equal(fs.existsSync(lockPath),false);
  const {record}=evidence();
  const lock={...record,lockedAt:new Date().toISOString()};
  const temporary=lockPath+'.'+randomUUID()+'.partial';
  fs.writeFileSync(temporary,JSON.stringify(lock,null,2)+'\n',{flag:'wx'});
  try{fs.linkSync(temporary,lockPath);}finally{fs.unlinkSync(temporary);}
  return lock;
}
export function verifyRecovery(){
  try{
    const lock=JSON.parse(read(lockPath));
    const {lockedAt,...current}=lock;
    assert.ok(Number.isFinite(Date.parse(lockedAt)));
    const {manifest,record}=evidence();
    assert.deepEqual(current,record);
    return {ok:true,errors:[],manifest,lock};
  }catch(err){return {ok:false,errors:[err.message]};}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  assert.ok(['--lock','--verify'].includes(process.argv[2])&&process.argv.length===3);
  if(process.argv[2]==='--lock')createRecovery();
  const result=verifyRecovery();
  console.log({ok:result.ok,errors:result.errors,remainingUsd:result.lock?.remainingUsd});
  if(!result.ok)process.exitCode=1;
}
