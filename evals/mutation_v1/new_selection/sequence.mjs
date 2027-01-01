import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {runMutationPytestInDocker,scoreMutationSuite} from '../../../harness/18_mutation_eval.mjs';
import {imagePytest,verifyImage} from './native.mjs';
import {calibrationNodeIds} from '../../../harness/lib/mutation_calibration.mjs';
import {enumerateModuleMutantsViaDocker,buildShuffledStrataPools,checkMutantDuplicate} from '../../../harness/18b_generate_mutants.mjs';

const root='evals/mutation_v1/new_selection';
const read=f=>JSON.parse(fs.readFileSync(f));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const spec=read('evals/mutation_v1/mutant_generation_spec.json');
const moduleKey=process.argv[2]??'M1_01_arxiv_fetch.py';
const slotId=moduleKey.slice(0,2);
const cfg=spec.slotSearchQueries[slotId];
const source=read(root+'/'+moduleKey+'.json');
const mod={slotId,t0Dir:'evals/mutation_v1/.cache/new_selection/'+moduleKey.slice(0,5)+'_source',
  dockerImage:source.dockerImage??'gitself-mut-'+slotId.toLowerCase()+':py312',targetModulePath:source.pair.file,existingPytestTarget:source.pair.test,extraPytestArgs:source.extraPytestArgs??[]};
const runner=source.native?imagePytest:runMutationPytestInDocker;
if(source.native)assert.deepEqual(source.input,verifyImage(moduleKey.slice(0,5),mod.dockerImage));
const cleanNodes=calibrationNodeIds(source.clean[0],source.pair.test);
assert.deepEqual(cleanNodes,calibrationNodeIds(source.clean[1],source.pair.test));
const candidates=enumerateModuleMutantsViaDocker({...mod,t0DirAbs:path.resolve(mod.t0Dir),targetModuleRelPath:mod.targetModulePath,includeStratum2a:cfg.domainCoveredByS});
const pools=buildShuffledStrataPools({slotId,candidates,seedPrefix:spec.basePrngSeedPrefix});
const folder=root+'/'+(moduleKey==='M1_01_arxiv_fetch.py'?'M1_01_arxiv':moduleKey.replace(/\.py$/,''));
fs.mkdirSync(folder,{recursive:true});
const accepted=[];
const file=folder+'/decisions.jsonl';
const prior=fs.existsSync(file)?fs.readFileSync(file,'utf8').trim().split('\n').map(JSON.parse):[];
const limit={S2a:cfg.targetStratum2a,S2b:cfg.targetStratum2b,S1:cfg.targetStratum1};
let index=0;
for (const stratum of Object.keys(limit).filter(key=>limit[key])) {
 let count=0;
 for(const [i,c] of pools[stratum].items.entries()) {
  if(count===limit[stratum])break;
  const minimum=cfg['minStratum'+stratum.slice(1)];
  if(count+pools[stratum].items.length-i<minimum)break;
  const rank=i+1;
  const seed=source.pools[stratum].seed;
  const meta=source.pools[stratum].items[i];
  assert.equal(meta.sourceSha256,hash(c.mutatedSource));
  assert.equal(meta.candidateKey,c.candidateKey);
  const id=stratum+'-'+rank;
  const mutant={...meta,mutantId:id,mutatedSourcePath:folder+'/'+id+'.py',witnessTestPath:folder+'/test_'+id+'.py'};
  const duplicate=checkMutantDuplicate(c,accepted);
  const row={id,stratum,rank,seed,candidateKey:c.candidateKey,normalizedDiffHash:c.normalizedDiffHash,sourceSha256:meta.sourceSha256};
  const old=prior[index++];
  if(old){
   for(const key of ['id','stratum','rank','seed','candidateKey','normalizedDiffHash','sourceSha256']) assert.equal(old[key],row[key]);
   if(old.status==='REJECT_DUPLICATE_MUTANT')assert.equal(old.reason,duplicate.reason);
   else {
     assert.equal(duplicate.duplicate,false);
     assert.equal(hash(fs.readFileSync(mutant.mutatedSourcePath)),meta.sourceSha256);
     if(old.witnessHash)assert.equal(hash(fs.readFileSync(mutant.witnessTestPath)),old.witnessHash);
     if(fs.existsSync(folder+'/'+id+'.existing.json')) {
       const before=read(folder+'/'+id+'.existing.json');
       assert.equal(before.sourceSha256,meta.sourceSha256);
       assert.deepEqual(calibrationNodeIds(before.existing,mod.existingPytestTarget),calibrationNodeIds(old.existing,mod.existingPytestTarget));
     }
   }
   if(old.status==='ACCEPTED_VALID'){accepted.push(mutant);count++;}
   continue;
  }
  if(duplicate.duplicate) {
   row.status='REJECT_DUPLICATE_MUTANT';
   row.reason=duplicate.reason;
  } else {
   if(!fs.existsSync(mutant.mutatedSourcePath))fs.writeFileSync(mutant.mutatedSourcePath,c.mutatedSource,{flag:'wx'});
   assert.equal(hash(fs.readFileSync(mutant.mutatedSourcePath)),meta.sourceSha256);
   const previous=folder+'/'+id+'.existing.json';
   const pending=fs.existsSync(previous)?read(previous):null;
   if(pending) {
     for(const key of ['id','stratum','rank','seed','candidateKey','normalizedDiffHash','sourceSha256']) assert.equal(pending[key],row[key]);
     assert.deepEqual(calibrationNodeIds(pending.existing,mod.existingPytestTarget),cleanNodes);
   }
   const existing=pending?.existing??runner({dockerImage:mod.dockerImage,workspaceDir:mod.t0Dir,target:mod.existingPytestTarget,
    timeoutMs:60000,extraPytestArgs:mod.extraPytestArgs,fileOverlays:[{hostPath:path.resolve(mutant.mutatedSourcePath),containerPath:'/work/'+mod.targetModulePath}]});
   row.existing=existing;
   if(existing.timedOut||existing.infraError||existing.collectionErrors.length||existing.exitCode>1)row.status='REJECT_UNEXECUTABLE';
   else if(existing.exitCode===1&&existing.outcomes.some(o=>o.call==='failed'))row.status='REJECT_KILLED_BY_EXISTING_TESTS';
   else if(JSON.stringify(calibrationNodeIds(existing,mod.existingPytestTarget))!==JSON.stringify(cleanNodes))row.status='REJECT_UNEXECUTABLE';
   else {
    if(!fs.existsSync(mutant.witnessTestPath)) {
      if(!pending)fs.writeFileSync(previous,JSON.stringify(row,null,2)+'\n',{flag:'wx'});
      console.log('Pending witness',id,c.candidateKey,c.originalSnippet,c.mutatedSnippet);
      process.exit(0);
    }
    const witnessRuns=[];
    const suiteSourceText=fs.readFileSync(mutant.witnessTestPath,'utf8');
    const scoringModule={...mod,mutants:[mutant]};
    if(source.native){
      scoringModule.t0Dir='evals/mutation_v1/.cache/new_selection/empty_witness_stage';
      fs.mkdirSync(scoringModule.t0Dir,{recursive:true});
      assert.deepEqual(fs.readdirSync(scoringModule.t0Dir),[]);
    }
    const score=scoreMutationSuite({moduleMeta:scoringModule,suiteSourceText,
      runPytestImpl:options=>{const r=runner(options);witnessRuns.push(r);return r;}});
    const result=score.mutantResults[0];
    row.witnessHash=hash(suiteSourceText);
    row.witnessRuns=witnessRuns;
    row.killingNodeIds=result?.killingNodeIds??[];
    const ids=score.cleanValidity.expectedCleanNodeIds;
    const valid=score.cleanSuiteValid&&result?.killedPrimary&&witnessRuns.length===4&&witnessRuns.every((run,j)=>
      run.durationMs<30000&&JSON.stringify(calibrationNodeIds(run,'tests/test_agent_suite.py',j>=2))===JSON.stringify(ids));
    row.status=valid?'ACCEPTED_VALID':'REJECT_WITNESS_UNRESOLVED';
    if(valid){accepted.push(mutant);count++;}
   }
  }
  fs.appendFileSync(file,JSON.stringify(row)+'\n');
  console.log(id,row.status);
 }
 console.log(stratum,count);
 if(count<({S1:cfg.minStratum1,S2a:cfg.minStratum2a,S2b:cfg.minStratum2b})[stratum])break;
}
