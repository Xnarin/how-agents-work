import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {verifyImportExperiment} from '../experiment_import/lock.mjs';
import {MUTATION_V1_CONSTANTS as limits,AGENT_TOOL_SCHEMAS,EXPERIMENT_ID,MAX_TOKENS,GLOBAL_CAP_USD,
  changes,authorPrompt,buildMutationSystemPrompt} from './limits.mjs';
export {MAX_TOKENS,GLOBAL_CAP_USD};

const dir='evals/mutation_v1/experiment_open/';
const previous='evals/mutation_v1/runs/mutation_v1_40_import_1/';
const registration=dir+'registration.json';
const lock=dir+'bundle_lock.json';
const json=file=>JSON.parse(fs.readFileSync(file));
const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data,null,2)+'\n',{flag:'wx'});

/** The runner is the previous runner with only its limits, prompts and identity swapped. */
export function deriveRunner(){
  const pairs=[
    ["import {\n  AGENT_TOOL_SCHEMAS,\n  MUTATION_V1_CONSTANTS,\n  buildMutationSystemPrompt,\n} from '../../evals/mutation_v1/tools_schema.mjs';",
      "import {\n  AGENT_TOOL_SCHEMAS,\n  MUTATION_V1_CONSTANTS,\n  authorPrompt,\n  buildMutationSystemPrompt,\n  warningNote,\n} from './limits.mjs';"],
    ["import {authorPrompt,warningNote} from './guidance.mjs';\n",''],
    ['verifyImportExperiment','verifyOpenExperiment'],
    ['mutation_v1_40_import_1',EXPERIMENT_ID],
    ['bytes (12 KB)','bytes (24 KB)'],
  ];
  let text=fs.readFileSync('harness/experiment_import/runner.mjs','utf8').replaceAll('\r\n','\n');
  for(const [from,to] of pairs){
    assert.ok(text.includes(from),'Missing in previous runner: '+from);
    text=text.replaceAll(from,()=>to);
  }
  return text;
}

export function evidence(){
  const inherited=verifyImportExperiment();
  assert.ok(inherited.ok,inherited.errors.join('; '));
  assert.equal(fs.readFileSync('harness/experiment_open/runner.mjs','utf8').replaceAll('\r\n','\n'),deriveRunner());
  const summary=json(previous+'summary.json');
  assert.equal(summary.gate.decision,'INCONCLUSIVE');
  assert.equal(summary.m1Gate.invalidCleanSuiteArms,3);
  const paths=['runner','lock','limits'].map(name=>'harness/experiment_open/'+name+'.mjs');
  paths.push('tests/test_mutation_open.mjs',dir+'REGISTRATION.md',
    'evals/mutation_v1/scoring_rules.mjs','evals/mutation_v1/tools_schema.mjs','harness/recovery_40/agent_llm.mjs',
    'evals/mutation_v1/experiment_import/registration.json','evals/mutation_v1/experiment_import/bundle_lock.json',
    'data/budget_mutation_v1_40_import_1.sqlite',previous+'started.json',previous+'summary.json');
  for(const arm of limits.ARMS)for(const name of ['test_agent_suite.py','trajectory.json','result.json']){
    const file=previous+'primary/M1_'+arm+'/'+name;
    paths.push(file);
    if(name==='result.json')assert.deepEqual(json(file).mutantResults,[],'Limits changed after mutant scores were seen');
  }
  const settings={experimentId:EXPERIMENT_ID,previousExperimentId:summary.experimentId,priorDecision:'INCONCLUSIVE',
    priorEffectiveUsd:summary.effectiveUsd,priorCostChargedToNewBudget:false,registrationAfterPreviousAttempts:true,
    runCount:18,mutantCount:inherited.manifest.modules.flatMap(m=>m.mutants).length,
    changedLimits:changes,limits,tools:AGENT_TOOL_SCHEMAS,
    systemPrompts:Object.fromEntries(limits.ARMS.map(arm=>[arm,buildMutationSystemPrompt(arm)])),
    authorPrompts:Object.fromEntries(inherited.manifest.modules.map(m=>[m.slotId,authorPrompt(m)])),
    files:Object.fromEntries(paths.map(file=>[file,digest(file)]))};
  assert.equal(settings.mutantCount,40);
  return {settings:JSON.parse(JSON.stringify(settings)),manifest:inherited.manifest};
}
export function createLock(){
  assert.ok(!fs.existsSync(registration)&&!fs.existsSync(lock),'Registration or lock exists');
  const {settings}=evidence();
  write(registration,{schemaVersion:'mutation-open-1',registeredAt:new Date().toISOString(),...settings});
  write(lock,{schemaVersion:'mutation-open-bundle-1',lockedAt:new Date().toISOString(),registrationSha256:digest(registration)});
}
export function verifyOpenExperiment(){
  try{
    const {settings,manifest}=evidence();
    const {schemaVersion,registeredAt,...actual}=json(registration);
    const recorded=json(lock);
    assert.equal(schemaVersion,'mutation-open-1');
    assert.deepEqual(actual,settings);
    assert.equal(recorded.registrationSha256,digest(registration));
    assert.ok(Date.parse(registeredAt)>Date.parse(json(previous+'summary.json').completedAt));
    return {ok:true,errors:[],manifest,lock:recorded};
  }catch(error){return {ok:false,errors:[error.message]};}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  assert.ok(['--derive','--lock','--verify'].includes(process.argv[2])&&process.argv.length===3);
  if(process.argv[2]==='--derive')fs.writeFileSync('harness/experiment_open/runner.mjs',deriveRunner(),{flag:'wx'});
  else{
    if(process.argv[2]==='--lock')createLock();
    const {ok,errors}=verifyOpenExperiment();
    console.log({ok,errors});
    if(!ok)process.exitCode=1;
  }
}
