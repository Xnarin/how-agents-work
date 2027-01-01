import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ROOT_DIR} from './lib/env.mjs';
import {verifyMutationSkillLock, MUTATION_PRELOCK_FILES, listMutationBundleFiles} from './18a_lock_mutation_eval.mjs';
import {checkMutantDuplicate,computeNormalizedDiffHash,enumerateModuleMutantsViaDocker,buildShuffledStrataPools} from './18b_generate_mutants.mjs';
import {verifyMutationManifestExclusions} from './18_mutation_eval.mjs';
import {checkReport,inputs} from '../evals/mutation_v1/new_selection/recalibrate.mjs';
import {calibrationNodeIds} from './lib/mutation_calibration.mjs';
import {MUTATION_V1_CONSTANTS as limits} from '../evals/mutation_v1/tools_schema.mjs';

const root='evals/mutation_v1/new_selection/';
const registration=root+'registration.json';
const lockFile=root+'bundle_lock.json';
const read=file=>fs.readFileSync(path.join(ROOT_DIR,file));
const json=file=>JSON.parse(read(file));
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
const digest=file=>hash(read(file));
const equal=(a,b)=>assert.deepEqual(a,b);
const files=dir=>fs.readdirSync(path.join(ROOT_DIR,dir),{withFileTypes:true}).flatMap(entry=>{
  const file=dir+entry.name;
  assert.ok(entry.isFile()||entry.isDirectory(),file);
  return entry.isDirectory()?files(file+'/'):[file];
});
const oldHarness='harness/18_mutation_eval.mjs';
const snapshot=root+'calibration_source/18_mutation_eval.mjs';
const specFile='evals/mutation_v1/mutant_generation_spec.json';
const selectedOrder=['S2a','S2b','S1'];

export function verifyHistoricalInputs(){
  const recorded=json(root+'calibration_inputs.json');
  const current=inputs();
  assert.equal(digest(snapshot),recorded.files[oldHarness]);
  const old=read(snapshot).toString().replaceAll('\r\n','\n');
  const active=read(oldHarness).toString().replaceAll('\r\n','\n');
  for(const [start,end] of [
    ['export function buildMutationDockerPytestArgs','function normalizeRelativeFilePath'],
    ['export function scoreMutationSuite','export function checkM1MutationGate'],
    ['export function calibrateAllModulesInDocker','function parseCliArgs'],
  ]){
    const section=text=>text.slice(text.indexOf(start),text.indexOf(end));
    assert.ok(section(old).length>0);
    equal(section(active).replace('copyCleanWorkspace(t0DirAbs,scoringDir);','fs.cpSync(t0DirAbs, scoringDir, { recursive: true });'),section(old));
  }
  current.files[oldHarness]=digest(snapshot);
  equal(current,recorded);
  return recorded;
}

function checkSelection(mod,spec,replayAst){
  const cfg=spec.slotSearchQueries[mod.slotId];
  const base=path.posix.dirname(mod.mutants[0].mutatedSourcePath);
  const key=mod.slotId==='M1'?'M1_01_arxiv_fetch.py':mod.slotId==='M2'?'M2_02_serial_appearance.py':path.basename(base);
  const source=json(root+key+'.json');
  const rows=read(base+'/decisions.jsonl').toString().trim().split(/\r?\n/).map(JSON.parse);
  const accepted=[];
  const original=read(mod.t0Dir+'/'+mod.targetModulePath).toString();
  const rank=Number(key.slice(3,5));
  const search=json(root+mod.slotId+'_search.json');
  const query=json(root+'queries.json')[mod.slotId];
  assert.equal(search.incomplete_results,false);
  assert.equal(search.items.length,15);
  equal(query.ranks,search.items.map((r,i)=>({rank:i+1,repo:r.full_name,stars:r.stargazers_count,...(r.license?{license:r.license.spdx_id}:{})})));
  assert.equal(query.ranks[rank-1].repo,mod.repo);
  for(let i=1;i<rank;i++){
    const id=mod.slotId+'_0'+i;
    const prior=json(root+id+(mod.slotId==='M2'?'_inventory':'_paired_inventory')+'.json');
    if(mod.slotId==='M2')assert.equal(json(root+id+'_result.json').status,'REJECT_UNEXECUTABLE');
    if(mod.slotId==='M5')assert.ok(!prior.pairs.some(p=>p.eligibleLoc));
    if(mod.slotId==='M3'){
      const rejects=files(root).filter(f=>f.startsWith(root+id+'_native')&&f.endsWith('.json.rejected'));
      assert.equal(rejects.length,5);
      for(const file of rejects)verifyRejected(file);
    }
  }
  if(mod.slotId==='M4'){
    const rejected=files(root).filter(f=>f.startsWith(root+'M4_01_native_')&&f.endsWith('.json.rejected'));
    assert.equal(rejected.length,3);
    rejected.forEach(verifyRejected);
  }
  if(replayAst){
    const candidates=enumerateModuleMutantsViaDocker({dockerImage:mod.dockerImage,t0DirAbs:path.join(ROOT_DIR,mod.t0Dir),
      targetModuleRelPath:mod.targetModulePath,includeStratum2a:cfg.domainCoveredByS});
    const pools=buildShuffledStrataPools({slotId:mod.slotId,candidates,seedPrefix:spec.basePrngSeedPrefix});
    for(const stratum of selectedOrder){
      const saved=source.pools[stratum];
      equal(saved.seed,pools[stratum].seedString);
      equal(saved.items,pools[stratum].items.map(({mutatedSource,...item})=>({...item,sourceSha256:hash(mutatedSource)})));
    }
  }
  let index=0;
  for(const stratum of selectedOrder){
    const goal=cfg['targetStratum'+stratum.slice(1)];
    let count=0;
    for(let rank=1;count<goal;rank++){
      const row=rows[index++];
      const candidate=source.pools[stratum].items[rank-1];
      assert.equal(row.stratum,stratum);
      assert.equal(row.rank,rank);
      assert.equal(row.id,stratum+'-'+rank);
      assert.equal(row.seed,spec.basePrngSeedPrefix+':'+mod.slotId+':'+stratum);
      for(const field of ['candidateKey','normalizedDiffHash','sourceSha256'])assert.equal(row[field],candidate[field]);
      const duplicate=checkMutantDuplicate(candidate,accepted);
      if(duplicate.duplicate){
        assert.equal(row.status,'REJECT_DUPLICATE_MUTANT');
        assert.equal(duplicate.reason,row.reason);
        continue;
      }
      const file=base+'/'+row.id+'.py';
      assert.equal(digest(file),row.sourceSha256);
      assert.equal(computeNormalizedDiffHash(original,read(file).toString()),row.normalizedDiffHash);
      const existing=calibrationNodeIds(row.existing,mod.existingPytestTarget);
      if(row.status==='REJECT_KILLED_BY_EXISTING_TESTS'){
        assert.equal(row.existing.exitCode,1);
        assert.ok(row.existing.outcomes.some(o=>o.call==='failed'));
      }else if(row.status==='REJECT_UNEXECUTABLE'){
        assert.notDeepEqual(existing,mod.baseline);
      }else{
        equal(existing,mod.baseline);
        assert.equal(digest(base+'/test_'+row.id+'.py'),row.witnessHash);
        const runs=row.witnessRuns;
        const target='tests/test_agent_suite.py';
        const nodes=calibrationNodeIds(runs[0],target);
        const valid=nodes&&runs.length===4&&runs.every((run,i)=>run.durationMs<=(i<2?15000:29999)&&
          JSON.stringify(calibrationNodeIds(run,target,i>=2))===JSON.stringify(nodes))&&row.killingNodeIds.length&&
          row.killingNodeIds.every(id=>runs.slice(2).every(run=>run.outcomes.some(o=>o.nodeid===id&&o.call==='failed')));
        assert.equal(row.status,valid?'ACCEPTED_VALID':'REJECT_WITNESS_UNRESOLVED');
        if(valid){accepted.push({...candidate,mutantId:row.id});count++;}
      }
    }
  }
  assert.equal(rows.length,index);
  equal(accepted.map(c=>mod.slotId+'-'+c.mutantId),mod.mutants.map(m=>m.mutantId));
}

function verifyRejected(file){
  const rejection=json(file);
  const source=json(file.slice(0,-9));
  const decisions=read(file.slice(0,-14)+'/decisions.jsonl').toString().trim().split(/\r?\n/).map(JSON.parse);
  const relevant=decisions.filter(row=>row.stratum===rejection.stratum);
  assert.equal(relevant.length,rejection.inspected);
  assert.equal(relevant.filter(row=>row.status==='ACCEPTED_VALID').length,rejection.accepted);
  assert.equal(rejection.poolSize,source.pools[rejection.stratum].items.length);
  assert.ok(rejection.accepted+rejection.poolSize-rejection.inspected<rejection.required);
}

export function checkCalibrationHistory(input){
  const report=json(root+'calibration_report.json');
  const log=read(root+'calibration_runs.jsonl');
  const [header,...rows]=log.toString().trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(report.rawSha256,hash(log));
  assert.equal(report.initialHash,hash(JSON.stringify(input)));
  assert.equal(report.finalHash,report.initialHash);
  assert.equal(report.inputsMatch,true);
  equal(header,{startedAt:report.startedAt,initialHash:report.initialHash});
  assert.ok(Date.parse(report.completedAt)>Date.parse(report.startedAt));
  checkReport(report,input);
  let index=0;
  for(const [i,mod] of input.modules.entries()){
    const entry=report.modules[i];
    assert.equal(report.counts[mod.slotId],42);
    assert.equal(entry.repo,mod.repo);
    assert.equal(entry.targetModulePath,mod.targetModulePath);
    assert.equal(entry.existingPytestTarget,mod.existingPytestTarget);
    const verify=(expected,target,mutant)=>{
      const row=rows[index++];
      assert.equal(row.slotId,mod.slotId);
      assert.equal(row.target,target);
      const {output,...actual}=row.run;
      equal(actual,expected);
      assert.equal(row.overlays?.length??0,mutant?1:0);
      if(mutant){
        assert.equal(row.overlays[0].containerPath,'/work/'+mod.targetModulePath);
        assert.equal(path.relative(ROOT_DIR,row.overlays[0].hostPath).replaceAll('\\','/'),mutant.mutatedSourcePath);
      }
    };
    entry.cleanExistingRuns.forEach(run=>verify(run,mod.existingPytestTarget));
    for(const [j,item] of entry.mutants.entries()){
      const mutant=mod.mutants[j];
      assert.equal(item.stratum,mutant.stratum);
      assert.equal(item.operatorId,mutant.operatorId);
      verify(item.existingRun,mod.existingPytestTarget,mutant);
      item.witnessRuns.forEach((run,k)=>verify(run,'tests/test_agent_suite.py',k>=2?mutant:null));
    }
  }
  assert.equal(index,210);
  assert.equal(rows.length,index);
  return report;
}

export function evidence(replayAst=false){
  assert.equal(process.cwd(),ROOT_DIR);
  const skill=verifyMutationSkillLock();
  assert.ok(skill.ok,skill.errors.join('; '));
  const input=verifyHistoricalInputs();
  const report=checkCalibrationHistory(input);
  const spec=json(specFile);
  const modules=input.modules.map(mod=>{
    checkSelection(mod,spec,replayAst);
    const cfg=spec.slotSearchQueries[mod.slotId];
    const rank=json(root+mod.slotId+'_result.json');
    return {...mod,category:cfg.category,domainCoveredByS:cfg.domainCoveredByS,
      license:(mod.slotId==='M1'?rank.rank:rank.repo).license,
      testAuthoringPrompt:'Inspect the named module and its existing test file. Write focused regression tests for observable public behavior and meaningful missing coverage.'};
  });
  const manifest={schemaVersion:'mutation-v1-40-manifest-1',modules};
  const exclusions=verifyMutationManifestExclusions(manifest);
  assert.ok(exclusions.ok,exclusions.errors.join('; '));
  return {manifest,completedAt:report.completedAt};
}

function bindFiles(){
  const names=[...listMutationBundleFiles(),...MUTATION_PRELOCK_FILES,'evals/mutation_v1/skill_lock.json',
    'harness/18e_bundle_40.mjs','tests/test_mutation_bundle_40.mjs',
    ...files(root).filter(file=>file!==lockFile)];
  return Object.fromEntries([...new Set(names)].sort().map(file=>[file,digest(file)]));
}

function writeExclusive(file,value){
  const temp=file+'.'+crypto.randomUUID()+'.partial';
  fs.writeFileSync(temp,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
  try {fs.linkSync(temp,file);} finally {fs.unlinkSync(temp);}
}

export function createBundle40(){
  assert.ok(!fs.existsSync(lockFile)&&!fs.existsSync(registration),'Existing registration or lock');
  const {manifest,completedAt}=evidence(true);
  const registeredAt=new Date().toISOString();
  assert.ok(Date.parse(registeredAt)>Date.parse(completedAt));
  const record={schemaVersion:'mutation-v1-40-registration-1',registeredAt,registeredAfterSelection:true,
    registeredAfterCalibration:true,lockedBeforeLiveApiCalls:true,priorRegistration:'evals/mutation_v1/skill_lock.json',
    priorManifest:'evals/mutation_v1/manifest.json',calibrationCompletedAt:completedAt,manifest,
    experimentId:'mutation_v1_40',perRunCapUsd:limits.PER_RUN_CAP_USD,globalCapUsd:limits.GLOBAL_CAP_USD};
  writeExclusive(registration,record);
  const lock={schemaVersion:'mutation-v1-bundle-lock-40-1',lockedAt:new Date().toISOString(),
    registrationSha256:digest(registration),files:bindFiles()};
  writeExclusive(lockFile,lock);
  return lock;
}

export function verifyBundle40(){
  try{
    const lock=json(lockFile);
    assert.equal(lock.schemaVersion,'mutation-v1-bundle-lock-40-1');
    equal(lock.files,bindFiles());
    assert.equal(lock.registrationSha256,digest(registration));
    const record=json(registration);
    const {manifest,completedAt}=evidence();
    equal(record.manifest,manifest);
    assert.equal(record.schemaVersion,'mutation-v1-40-registration-1');
    assert.equal(record.registeredAfterSelection,true);
    assert.equal(record.registeredAfterCalibration,true);
    assert.equal(record.lockedBeforeLiveApiCalls,true);
    assert.equal(record.calibrationCompletedAt,completedAt);
    assert.equal(record.priorRegistration,'evals/mutation_v1/skill_lock.json');
    assert.equal(record.priorManifest,'evals/mutation_v1/manifest.json');
    assert.ok(Date.parse(record.registeredAt)>Date.parse(completedAt));
    assert.ok(Date.parse(lock.lockedAt)>=Date.parse(record.registeredAt));
    assert.equal(record.experimentId,'mutation_v1_40');
    assert.equal(record.perRunCapUsd,limits.PER_RUN_CAP_USD);
    assert.equal(record.globalCapUsd,limits.GLOBAL_CAP_USD);
    return {ok:true,errors:[],manifest,lock};
  }catch(err){return {ok:false,errors:[err.message]};}
}

if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href){
  assert.ok(['--lock','--verify'].includes(process.argv[2])&&process.argv.length===3);
  if(process.argv[2]==='--lock')createBundle40();
  const verified=verifyBundle40();
  console.log({ok:verified.ok,errors:verified.errors,files:Object.keys(verified.lock?.files??{}).length});
  if(!verified.ok)process.exitCode=1;
}




