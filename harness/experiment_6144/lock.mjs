import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {ROOT_DIR} from '../lib/env.mjs';
import {verifyRecovery} from '../recovery_40/lock.mjs';
import {MUTATION_V1_CONSTANTS as limits} from '../../evals/mutation_v1/tools_schema.mjs';
import {simulate,EXPERIMENT_ID,MAX_TOKENS,GLOBAL_CAP_USD} from './simulate.mjs';
export {MAX_TOKENS,GLOBAL_CAP_USD};

const base='evals/mutation_v1/experiment_6144/';
const history='evals/mutation_v1/runs/mutation_v1_40_recovery_1/';
const registration=base+'registration.json';
const lock=base+'bundle_lock.json';
const read=file=>fs.readFileSync(path.join(ROOT_DIR,file));
const json=file=>JSON.parse(read(file));
const digest=file=>createHash('sha256').update(read(file)).digest('hex');
const write=(file,data)=>{
  const temp=file+'.'+randomUUID()+'.partial';
  fs.writeFileSync(temp,JSON.stringify(data,null,2)+'\n',{flag:'wx'});
  try{fs.linkSync(temp,file);}finally{fs.unlinkSync(temp);}
};

function verifyRunner(){
  const old=read('harness/recovery_40/runner.mjs').toString().replaceAll('\r\n','\n');
  const current=read('harness/experiment_6144/runner.mjs').toString().replaceAll('\r\n','\n');
  const expected=old.replace("from './agent_llm.mjs'","from '../recovery_40/agent_llm.mjs'")
    .replace('verifyRecovery,REMAINING_USD,PRIOR_USD','verifyExperiment,GLOBAL_CAP_USD,MAX_TOKENS')
    .replaceAll('verifyRecovery()','verifyExperiment()').replaceAll('REMAINING_USD','GLOBAL_CAP_USD')
    .replaceAll('mutation_v1_40_recovery_1',EXPERIMENT_ID)
    .replaceAll('MUTATION_V1_CONSTANTS.MAX_TOKENS_PER_TURN','MAX_TOKENS')
    .replace('    m1Gate.projectedCombinedUsd = Number((PRIOR_USD+m1Gate.projectedFull18Usd).toFixed(6));\n','')
    .replace(/      priorEffectiveUsd: PRIOR_USD,[\s\S]*?\n      m1Gate,/,[
      '      globalCapUsd: GLOBAL_CAP_USD,',
      "      effectiveUsd: budgetGuard ? budgetGuard.getSummary(experimentId+'::global',{byGlobalScope:true}).effectiveUsd : null,",
      '      m1Gate,',
    ].join('\n'));
  assert.equal(current,expected);
}

export function evidence(){
  assert.equal(process.cwd(),ROOT_DIR);
  const previous=verifyRecovery();
  assert.ok(previous.ok,previous.errors.join('; '));
  assert.equal(previous.manifest.modules.length,5);
  assert.equal(previous.manifest.modules.flatMap(m=>m.mutants).length,40);
  verifyRunner();
  const simulation=simulate();
  assert.deepEqual(simulation,json(base+'simulation.json'));
  const summary=json(history+'summary.json');
  assert.equal(summary.abortedEarly,true);
  assert.equal(summary.m1Gate.proceed,false);
  assert.equal(summary.gate.decision,'INCONCLUSIVE');
  const paths=['harness/experiment_6144/runner.mjs','harness/experiment_6144/lock.mjs','harness/experiment_6144/simulate.mjs',
    'tests/test_mutation_6144.mjs',base+'simulation.json',base+'REGISTRATION.md',
    'evals/mutation_v1/recovery_40/bundle_lock.json','evals/mutation_v1/new_selection/bundle_lock.json',
    'evals/mutation_v1/new_selection/registration.json','evals/mutation_v1/new_selection/calibration_report.json',
    'evals/mutation_v1/new_selection/calibration_runs.jsonl',history+'started.json',history+'summary.json'];
  for(const arm of ['A','G','S'])for(const file of ['result.json','trajectory.json','test_agent_suite.py']){
    paths.push(history+'primary/M1_'+arm+'/'+file);
  }
  const settings={experimentId:EXPERIMENT_ID,model:limits.MODEL,temperature:limits.TEMPERATURE,maximumTokensPerTurn:MAX_TOKENS,
    perRunCapUsd:limits.PER_RUN_CAP_USD,globalCapUsd:GLOBAL_CAP_USD,maxTurns:limits.MAX_TURNS,maxTestRuns:limits.MAX_TEST_RUNS,
    maxTestFileBytes:limits.MAX_TEST_FILE_BYTES,arms:limits.ARMS,primarySlots:limits.PRIMARY_MODULES,repeatabilitySlot:limits.REPEATABILITY_MODULE,
    runCount:18,mutantCount:40,priorDecision:'INCONCLUSIVE',priorCostChargedToNewBudget:false,
    registrationAfterSelectionAndCalibration:true,registrationAfterPreviousAttempts:true,
    ledgerSha256:simulation.ledgerSha256,files:Object.fromEntries(paths.map(file=>[file,digest(file)]))};
  return {settings,manifest:previous.manifest};
}

export function register(){
  assert.ok(!fs.existsSync(registration)&&!fs.existsSync(lock),'Registration or lock exists');
  const {settings}=evidence();
  const record={schemaVersion:'mutation-v1-6144-registration-1',registeredAt:new Date().toISOString(),...settings};
  write(registration,record);
  return record;
}
export function verifyRegistration(){
  const {manifest,settings}=evidence();
  const {schemaVersion,registeredAt,...actual}=json(registration);
  assert.equal(schemaVersion,'mutation-v1-6144-registration-1');
  assert.ok(Date.parse(registeredAt)>Date.parse(json(history+'summary.json').completedAt));
  assert.deepEqual(actual,settings);
  return {manifest,registeredAt,settings};
}
export function createLock(){
  assert.ok(!fs.existsSync(lock),'Lock exists');
  const {settings}=verifyRegistration();
  const record={schemaVersion:'mutation-v1-6144-bundle-1',lockedAt:new Date().toISOString(),
    registrationSha256:digest(registration),files:settings.files};
  write(lock,record);
  return record;
}
export function verifyExperiment(){
  try{
    const {manifest,registeredAt,settings}=verifyRegistration();
    const record=json(lock);
    assert.equal(record.schemaVersion,'mutation-v1-6144-bundle-1');
    assert.ok(Date.parse(record.lockedAt)>=Date.parse(registeredAt));
    assert.equal(record.registrationSha256,digest(registration));
    assert.deepEqual(record.files,settings.files);
    return {ok:true,errors:[],manifest,lock:record};
  }catch(error){return {ok:false,errors:[error.message]};}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  assert.ok(['--register','--lock','--verify'].includes(process.argv[2])&&process.argv.length===3);
  if(process.argv[2]==='--register'){
    register();
    console.log('Registration verified',verifyRegistration().registeredAt);
  }else{
    if(process.argv[2]==='--lock')createLock();
    const result=verifyExperiment();
    console.log({ok:result.ok,errors:result.errors});
    if(!result.ok)process.exitCode=1;
  }
}
