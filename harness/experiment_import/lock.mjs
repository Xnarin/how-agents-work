import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {pathToFileURL} from 'node:url';
import {verifyExperiment} from '../experiment_6144/lock.mjs';
import {MAX_TOKENS,GLOBAL_CAP_USD} from '../experiment_6144/simulate.mjs';
import {evaluateCleanSuiteValidity,validateTestSuiteStaticIntegrity} from '../../evals/mutation_v1/scoring_rules.mjs';
import {MUTATION_V1_CONSTANTS as limits} from '../../evals/mutation_v1/tools_schema.mjs';
import {imports,authorPrompt} from './guidance.mjs';
import {diagnosticCopy} from './diagnostics.mjs';
import {simulate,EXPERIMENT_ID} from './simulate.mjs';
export {MAX_TOKENS,GLOBAL_CAP_USD};

const base='evals/mutation_v1/experiment_import/';
const previous='evals/mutation_v1/runs/mutation_v1_40_6144_1/';
const registration=base+'registration.json';
const lock=base+'bundle_lock.json';
const read=file=>fs.readFileSync(file);
const json=file=>JSON.parse(read(file));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const digest=file=>hash(read(file));
const write=(file,data)=>{
  const temp=file+'.'+randomUUID()+'.partial';
  fs.writeFileSync(temp,JSON.stringify(data,null,2)+'\n',{flag:'wx'});
  try{fs.linkSync(temp,file);}finally{fs.unlinkSync(temp);}
};

function verifyRunner(){
  const old=read('harness/experiment_6144/runner.mjs').toString().replaceAll('\r\n','\n');
  const current=read('harness/experiment_import/runner.mjs').toString().replaceAll('\r\n','\n');
  const expected=old.replace('verifyExperiment,GLOBAL_CAP_USD,MAX_TOKENS','verifyImportExperiment,GLOBAL_CAP_USD,MAX_TOKENS')
    .replaceAll('verifyExperiment()','verifyImportExperiment()')
    .replaceAll('mutation_v1_40_6144_1',EXPERIMENT_ID)
    .replace('  buildMutationUserPrompt,\n','')
    .replace('import {imagePytest}',"import {authorPrompt,warningNote} from './guidance.mjs';\nimport {imagePytest}")
    .replace('const userPrompt = buildMutationUserPrompt(moduleMeta);','const userPrompt = authorPrompt(moduleMeta);')
    .replaceAll("const note = statCheck.ok ? 'static_integrity=OK' : `static_warnings=${statCheck.violations.join(',')}`;","const note = warningNote(statCheck);");
  assert.equal(current,expected);
}

export function verifyDiagnostics(manifest){
  const diagnostics=json(base+'diagnostics.json');
  const checks=json(base+'clean_diagnostics.json');
  assert.deepEqual(diagnostics.imports,imports);
  assert.equal(checks.sourceSha256,digest(base+'diagnostics.json'));
  assert.equal(checks.diagnosticOnly,true);
  assert.deepEqual(diagnostics.modules.map(m=>m.slotId),manifest.modules.map(m=>m.slotId));
  for(const [i,mod] of manifest.modules.entries()){
    const record=diagnostics.modules[i];
    assert.equal(record.imageId,mod.imageId);
    assert.deepEqual(record.records.map(r=>r.mutantId),[null,...mod.mutants.map(m=>m.mutantId)]);
    for(const [j,row] of record.records.entries()){
      const expected=j?mod.mutants[j-1].sourceSha256:digest(mod.t0Dir+'/'+mod.targetModulePath);
      assert.equal(row.loaded.path,'/work/'+mod.targetModulePath);
      assert.equal(row.loaded.hash,expected);
      assert.equal(row.expected,expected);
      assert.equal(row.actual.exitCode,0);
      assert.equal(row.actual.timedOut,false);
      assert.equal(row.actual.infraError,null);
      assert.equal(row.actual.durationMs<30000,true);
      assert.deepEqual(row.actual.collectedNodeIds,['tests/test_agent_suite.py::test_loaded_module']);
      assert.equal(row.actual.outcomes[0].call,'passed');
      const lines=row.actual.output.split('\n').filter(line=>line.startsWith('LOADED:'));
      assert.equal(lines.length,1);
      assert.deepEqual(JSON.parse(lines[0].slice(7)),row.loaded);
    }
  }
  assert.deepEqual(diagnostics.copies.map(c=>c.arm),['A','G','S']);
  assert.deepEqual(checks.cases.map(c=>c.arm),['A','G','S']);
  for(const [i,copy] of diagnostics.copies.entries()){
    const original=read(previous+'primary/M1_'+copy.arm+'/test_agent_suite.py');
    const text=read(base+'diagnostic_M1_'+copy.arm+'.py').toString();
    assert.equal(hash(original),copy.originalSha256);
    assert.equal(hash(text),copy.copySha256);
    assert.equal(diagnosticCopy(original.toString()),text);
    assert.equal(validateTestSuiteStaticIntegrity(original.toString()).ok,false);
    assert.equal(validateTestSuiteStaticIntegrity(text).ok,true);
    const item=checks.cases[i];
    assert.equal(item.copySha256,copy.copySha256);
    const cleanValidity=evaluateCleanSuiteValidity({sourceText:text,cleanRun1:item.cleanRun1,cleanRun2:item.cleanRun2,
      maxBytes:limits.MAX_TEST_FILE_BYTES,maxTestFunctions:limits.MAX_TEST_FUNCTIONS,
      maxCollectedNodes:limits.MAX_COLLECTED_TEST_NODES,maxCleanRuntimeMs:limits.MAX_CLEAN_RUNTIME_MS});
    assert.deepEqual(cleanValidity,item.cleanValidity);
    assert.equal(item.cleanRun1.exitCode,0);
    assert.equal(item.cleanRun2.exitCode,0);
    assert.equal(cleanValidity.collectedCount,[30,25,33][i]);
    assert.equal(cleanValidity.valid,i===1);
  }
}

export function evidence(){
  const inherited=verifyExperiment();
  assert.ok(inherited.ok,inherited.errors.join('; '));
  verifyRunner();
  verifyDiagnostics(inherited.manifest);
  const simulation=simulate();
  assert.deepEqual(simulation,json(base+'simulation.json'));
  const summary=json(previous+'summary.json');
  assert.equal(summary.gate.decision,'INCONCLUSIVE');
  assert.equal(summary.m1Gate.invalidCleanSuiteArms,3);
  const prior=json('evals/mutation_v1/experiment_6144/registration.json');
  const paths=['harness/experiment_import/runner.mjs','harness/experiment_import/lock.mjs',
    'harness/experiment_import/guidance.mjs','harness/experiment_import/simulate.mjs',
    'harness/experiment_import/diagnostics.mjs','harness/experiment_import/clean_diagnostics.mjs',
    'tests/test_mutation_import.mjs',base+'simulation.json',base+'diagnostics.json',base+'clean_diagnostics.json',
    base+'REGISTRATION.md','evals/mutation_v1/experiment_6144/registration.json',
    'evals/mutation_v1/experiment_6144/bundle_lock.json',previous+'started.json',previous+'summary.json'];
  for(const arm of limits.ARMS){
    paths.push(base+'diagnostic_M1_'+arm+'.py');
    for(const name of ['test_agent_suite.py','trajectory.json','result.json'])paths.push(previous+'primary/M1_'+arm+'/'+name);
  }
  const {schemaVersion,registeredAt,files,ledgerSha256,...unchanged}=prior;
  const settings={...unchanged,experimentId:EXPERIMENT_ID,previousExperimentId:prior.experimentId,
    ledgerSha256:simulation.ledgerSha256,imports,authorPrompts:inherited.manifest.modules.map(m=>({slotId:m.slotId,prompt:authorPrompt(m)})),
    importChecksAreDiagnosticOnly:true,priorDecision:summary.gate.decision,
    priorEffectiveUsd:summary.effectiveUsd,priorCostChargedToNewBudget:false,files:Object.fromEntries(paths.map(file=>[file,digest(file)]))};
  assert.equal(settings.maximumTokensPerTurn,MAX_TOKENS);
  assert.equal(settings.globalCapUsd,GLOBAL_CAP_USD);
  assert.equal(settings.perRunCapUsd,0.55);
  return {settings,manifest:inherited.manifest};
}
export function register(){
  assert.ok(!fs.existsSync(registration)&&!fs.existsSync(lock));
  const {settings}=evidence();
  write(registration,{schemaVersion:'mutation-import-1',registeredAt:new Date().toISOString(),...settings});
}
function verifyRegistration(){
  const {manifest,settings}=evidence();
  const {schemaVersion,registeredAt,...actual}=json(registration);
  assert.equal(schemaVersion,'mutation-import-1');
  assert.ok(Date.parse(registeredAt)>Date.parse(json(previous+'summary.json').completedAt));
  assert.deepEqual(actual,settings);
  return {manifest,registeredAt,settings};
}
export function createLock(){
  assert.ok(!fs.existsSync(lock));
  const {settings}=verifyRegistration();
  write(lock,{schemaVersion:'mutation-import-bundle-1',lockedAt:new Date().toISOString(),
    registrationSha256:digest(registration),files:settings.files});
}
export function verifyImportExperiment(){
  try{
    const {manifest,registeredAt,settings}=verifyRegistration();
    const recorded=json(lock);
    assert.equal(recorded.schemaVersion,'mutation-import-bundle-1');
    assert.ok(Date.parse(recorded.lockedAt)>=Date.parse(registeredAt));
    assert.equal(recorded.registrationSha256,digest(registration));
    assert.deepEqual(recorded.files,settings.files);
    return {ok:true,errors:[],manifest,lock:recorded};
  }catch(error){return {ok:false,errors:[error.message]};}
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  assert.ok(['--register','--lock','--verify'].includes(process.argv[2])&&process.argv.length===3);
  if(process.argv[2]==='--register'){
    register();
    console.log('Registration verified',verifyRegistration().registeredAt);
  }else{
    if(process.argv[2]==='--lock')createLock();
    const result=verifyImportExperiment();
    console.log({ok:result.ok,errors:result.errors});
    if(!result.ok)process.exitCode=1;
  }
}
