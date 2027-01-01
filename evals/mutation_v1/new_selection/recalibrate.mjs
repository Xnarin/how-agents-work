import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {calibrateAllModulesInDocker,runMutationPytestInDocker} from '../../../harness/18_mutation_eval.mjs';
import {calibrationNodeIds} from '../../../harness/lib/mutation_calibration.mjs';
import {imagePytest,verifyImage} from './native.mjs';

const folder='evals/mutation_v1/new_selection';
const cache='evals/mutation_v1/.cache/new_selection';
const read=file=>JSON.parse(fs.readFileSync(file));
const hash=data=>createHash('sha256').update(data).digest('hex');
const digest=file=>hash(fs.readFileSync(file));
const specFile='evals/mutation_v1/mutant_generation_spec.json';
const spec=read(specFile);
const keys=['M1_01_arxiv_fetch.py','M2_02_serial_appearance.py','M3_02_auth_ms_token_manager.py_0d690280a1',
  'M4_01_native_graphify_google_workspace.py_de489278d0','M5_03_scripts_corruption_engine.py_1bac694bb6'];
const manifestFile=folder+'/calibration_inputs.json';
const output=folder+'/calibration_report.json';
const run=(cmd,args)=>execFileSync(cmd,args,{encoding:'utf8',timeout:90000}).trim();

function treeHash(dir) {
  const tree=createHash('sha256');
  function walk(rel) {
    for (const name of fs.readdirSync(path.join(dir,rel)).sort()) {
      if(name==='.git') continue;
      const next=path.join(rel,name);
      const file=path.join(dir,next);
      const stat=fs.lstatSync(file);
      if(stat.isDirectory()) walk(next);
      else {
        const data=stat.isSymbolicLink()?fs.readlinkSync(file):fs.readFileSync(file);
        tree.update(JSON.stringify([next.replaceAll('\\','/'),stat.isSymbolicLink(),hash(data)]));
      }
    }
  }
  walk('');
  return tree.digest('hex');
}

export function inputs() {
  const files=[specFile,'harness/18_mutation_eval.mjs','harness/17_multiturn_poc.mjs',
    'harness/lib/mutation_calibration.mjs','evals/mutation_v1/scoring_rules.mjs','evals/mutation_v1/tools_schema.mjs',
    folder+'/native.mjs',folder+'/recalibrate.mjs',folder+'/queries.json'];
  const queries=read(folder+'/queries.json');
  const modules=keys.map(key=>{
    const slotId=key.slice(0,2),id=key.slice(0,5);
    const selection=folder+'/'+slotId+'_result.json';
    const sourceFile=folder+'/'+key+'.json';
    const base=folder+'/'+(slotId==='M1'?'M1_01_arxiv':key.replace(/\.py$/,''));
    const log=base+'/decisions.jsonl';
    const search=folder+'/'+slotId+'_search.json';
    files.push(selection,sourceFile,log,search);
    const result=read(selection),source=read(sourceFile);
    assert.equal(result.status,'ACCEPTED_VALID');
    assert.equal(result.slotId,slotId);
    assert.equal(result.decisionsSha256,digest(log));
    assert.equal(queries[slotId].sha256,digest(search));
    assert.equal(queries[slotId].query,spec.slotSearchQueries[slotId].query);
    const rank=slotId==="M1"?result.rank:result.repo;
    assert.deepEqual(rank,queries[slotId].ranks[Number(id.slice(3))-1]);
    assert.equal(source.pair.file,result.targetModulePath);
    assert.equal(source.pair.test,result.existingPytestTarget);
    const extraPytestArgs=result.extraPytestArgs??[];
    assert.deepEqual(extraPytestArgs,slotId==='M2'?['-n','0']:[]);
    assert.deepEqual(extraPytestArgs,source.extraPytestArgs??[]);
    const t0Dir=cache+'/'+id+'_source';
    assert.equal(run('git',['-C',t0Dir,'rev-parse','HEAD']),result.revision);
    const dockerImage=source.dockerImage??'gitself-mut-m1:py312';
    const imageId=run('docker',['image','inspect',dockerImage,'--format','{{.Id}}']);
    const native=source.native===true;
    assert.equal(native,slotId==='M4');
    if(native)assert.deepEqual(source.input,verifyImage(id,dockerImage));
    const baseline=calibrationNodeIds(source.clean[0],source.pair.test);
    assert.equal(baseline.length,result.cleanNodes);
    assert.deepEqual(calibrationNodeIds(source.clean[1],source.pair.test),baseline);
    const rows=fs.readFileSync(log,'utf8').trim().split(/\r?\n/).map(JSON.parse).filter(row=>row.status==='ACCEPTED_VALID');
    assert.deepEqual(rows.map(row=>row.id),result.selected);
    assert.equal(rows.length,8);
    const mutants=rows.map(row=>{
      const candidate=source.pools[row.stratum].items[row.rank-1];
      assert.equal(candidate.candidateKey,row.candidateKey);
      assert.equal(candidate.sourceSha256,row.sourceSha256);
      const mutatedSourcePath=base+'/'+row.id+'.py';
      const witnessTestPath=base+'/test_'+row.id+'.py';
      assert.equal(digest(mutatedSourcePath),row.sourceSha256);
      assert.equal(digest(witnessTestPath),row.witnessHash);
      files.push(mutatedSourcePath,witnessTestPath);
      return {mutantId:slotId+'-'+row.id,stratum:row.stratum,operatorId:candidate.operatorId,
        mutatedSourcePath,witnessTestPath,sourceSha256:row.sourceSha256,witnessSha256:row.witnessHash};
    });
    return {slotId,repo:rank.repo,revision:result.revision,t0Dir,treeSha256:treeHash(t0Dir),dockerImage,imageId,
      native,extraPytestArgs,existingTestRef:source.pair.test,existingPytestTarget:source.pair.test,
      targetModulePath:source.pair.file,baseline,mutants};
  });
  return {modules,files:Object.fromEntries(files.map(file=>[file,digest(file)]))};
}

export function checkReport(report,manifest) {
  assert.deepEqual(report.modules.map(m=>m.slotId),manifest.modules.map(m=>m.slotId));
  for(const [i,mod] of manifest.modules.entries()){
    const entry=report.modules[i];
    assert.equal(entry.ok,true);
    assert.deepEqual(entry.cleanExistingNodeIds,mod.baseline);
    assert.equal(entry.cleanExistingRuns.length,2);
    for(const run of entry.cleanExistingRuns)assert.deepEqual(calibrationNodeIds(run,mod.existingPytestTarget),mod.baseline);
    assert.deepEqual(entry.mutants.map(x=>x.mutantId),mod.mutants.map(x=>x.mutantId));
    for(const item of entry.mutants){
      assert.ok(item.gate2SurvivedExisting&&item.gate3WitnessCleanValid&&item.gate3WitnessKilledMutant2of2);
      assert.deepEqual(calibrationNodeIds(item.existingRun,mod.existingPytestTarget),mod.baseline);
      const target='tests/test_agent_suite.py';
      const nodes=calibrationNodeIds(item.witnessRuns[0],target);
      assert.ok(nodes?.length);
      assert.equal(item.witnessRuns.length,4);
      for(const [j,run] of item.witnessRuns.entries()){
        assert.ok(run.durationMs<=(j<2?15000:29999));
        assert.deepEqual(calibrationNodeIds(run,target,j>=2),nodes);
      }
      assert.ok(item.killingNodeIds.length);
      assert.ok(item.killingNodeIds.every(id=>item.witnessRuns.slice(2).every(run=>run.outcomes.some(o=>o.nodeid===id&&o.call==='failed'))));
    }
  }
  assert.deepEqual(report.totals,{all:40,S1:20,S2a:9,S2b:11});
  assert.deepEqual(report.errors,[]);
  assert.equal(report.ok,true);
}

function main(){
  assert.ok(!fs.existsSync(output)&&!fs.existsSync(output+'.partial'),'Existing evidence');
  const startedAt=new Date().toISOString();
  const manifest=inputs();
  if(fs.existsSync(manifestFile))assert.deepEqual(read(manifestFile),manifest);
  else fs.writeFileSync(manifestFile,JSON.stringify(manifest,null,2)+'\n',{flag:'wx'});
  const initialHash=hash(JSON.stringify(manifest));
  const counts={};
  const raw=output+'.partial';
  fs.writeFileSync(raw,JSON.stringify({startedAt,initialHash})+'\n',{flag:'wx'});
  const shadow=cache+'/empty_witness_stage';
  fs.mkdirSync(shadow,{recursive:true});
  assert.deepEqual(fs.readdirSync(shadow),[]);
  const execution={modules:manifest.modules.map(m=>m.native?{...m,t0Dir:shadow}:m)};
  let report;
  try {
    report=calibrateAllModulesInDocker({manifest:execution,runPytestImpl(options){
      const mod=manifest.modules.find(m=>m.dockerImage===options.dockerImage);
      assert.ok(mod);
      const run=(mod.native?imagePytest:runMutationPytestInDocker)({...options,extraPytestArgs:mod.extraPytestArgs});
      counts[mod.slotId]=(counts[mod.slotId]??0)+1;
      fs.appendFileSync(raw,JSON.stringify({slotId:mod.slotId,target:options.target,overlays:options.fileOverlays,run})+'\n');
      if(counts[mod.slotId]===42)console.log(mod.slotId,'42 runs');
      return run;
    }});
  } catch(err) {
    report={ok:false,errors:[err.message],modules:[],totals:{}};
  }
  const finalHash=hash(JSON.stringify(inputs()));
  const inputsMatch=initialHash===finalHash&&digest(manifestFile)===hash(JSON.stringify(manifest,null,2)+'\n');
  if(!inputsMatch){report.ok=false;report.errors.push('Input drift');}
  if(report.ok) {
    try {checkReport(report,manifest);} catch(err){report.ok=false;report.errors.push(err.message);}
  }
  const result={...report,startedAt,completedAt:new Date().toISOString(),initialHash,finalHash,inputsMatch,counts,rawSha256:digest(raw)};
  fs.writeFileSync(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  fs.renameSync(raw,folder+'/calibration_runs.jsonl');
  console.log(result.ok,result.totals,result.errors);
  if(!result.ok)process.exitCode=1;
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve(folder+'/recalibrate.mjs'))main();

