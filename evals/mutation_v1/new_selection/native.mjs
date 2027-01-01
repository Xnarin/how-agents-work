import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomUUID,createHash} from 'node:crypto';
import {spawnSync,execFileSync} from 'node:child_process';
import assert from 'node:assert/strict';
import {buildMutationDockerPytestArgs} from '../../../harness/18_mutation_eval.mjs';
import {calibrationNodeIds} from '../../../harness/lib/mutation_calibration.mjs';
import {enumerateModuleMutantsViaDocker,buildShuffledStrataPools} from '../../../harness/18b_generate_mutants.mjs';

const root='evals/mutation_v1/new_selection';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const read=file=>JSON.parse(fs.readFileSync(file));
const spec=read('evals/mutation_v1/mutant_generation_spec.json');
const sourceRoot=id=>path.resolve('evals/mutation_v1/.cache/new_selection/'+id+'_source');
const image=id=>'gitself-mut-'+id.toLowerCase()+'-native:py312';
export function verifyImage(id, imageName=image(id)) {
 const suffix=imageName===image(id)?'_native':'_native_v2';
 const input=read(root+'/'+id+suffix+'_input.json');
 const source=sourceRoot(id);
 const revision=execFileSync('git',['-C',source,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
 assert.equal(revision,input.commit);
 assert.equal(hash(fs.readFileSync(path.resolve('evals/mutation_v1/.cache/new_selection/'+id+'_image/source.tar'))),input.tarSha256);
 assert.equal(execFileSync('docker',['image','inspect',imageName,'--format','{{.Id}}'],{encoding:'utf8'}).trim(),input.imageId);
 return input;
}

export function imagePytest(options) {
 const reportDir=fs.mkdtempSync(path.join(os.tmpdir(),'gitself-native-'));
 const name='gitself-native-'+randomUUID();
 const overlays=[...(options.fileOverlays??[])];
 if(options.target==='tests/test_agent_suite.py') overlays.push({
    hostPath:path.join(options.workspaceDir,options.target),containerPath:'/work/'+options.target});
 try {
  const args=buildMutationDockerPytestArgs({...options,reportDir,fileOverlays:overlays});
  const mount=args.findIndex(arg=>arg.endsWith(':/work:ro'));
  assert.ok(mount>0&&args[mount-1]==='-v');
  args.splice(mount-1,2);
  args.splice(1,0,'--name',name,'--pull=never');
  const start=Date.now();
  const proc=spawnSync('docker',args,{encoding:'utf8',timeout:options.timeoutMs,maxBuffer:8388608,windowsHide:true});
  const durationMs=Date.now()-start;
  const timedOut=proc.error?.code==='ETIMEDOUT';
  if(proc.error) {
   const cleanup=spawnSync('docker',['rm','-f',name],{encoding:'utf8',timeout:10000});
   if(cleanup.status!==0&&!cleanup.stderr?.includes('No such container: '+name)) throw Error('Cleanup failed '+name);
   if(!timedOut)throw proc.error;
  }
  const result={exitCode:timedOut?124:proc.status,timedOut,infraError:null,durationMs,
   output:(proc.stdout??'')+'\n'+(proc.stderr??''),collectedNodeIds:[],collectionErrors:[],outcomes:[]};
  if(!timedOut) {
   const report=read(path.join(reportDir,'outcomes.json'));
   assert.equal(report.exitCode,proc.status);
   for(const key of ['collectedNodeIds','collectionErrors','outcomes']) {
    assert.ok(Array.isArray(report[key]));
    result[key]=report[key];
   }
  }
  return result;
 } finally {
  fs.rmSync(reportDir,{recursive:true,force:true});
 }
}

function run(id) {
 const nativeV2=process.argv[3]==='v2';
 const dockerImage=nativeV2?image(id).replace('-native:','-native-v2:'):image(id);
 const input=verifyImage(id,dockerImage),slotId=id.slice(0,2);
 const cfg=spec.slotSearchQueries[slotId];
 const inventory=read(root+'/'+id+'_paired_inventory.json');
 assert.equal(input.commit,inventory.revision);
 const source=sourceRoot(id);
 for(const pair of inventory.pairs.filter(p=>p.eligibleLoc)) {
  if(nativeV2&&!['fastapi/exceptions.py','scripts/prepare_release.py'].includes(pair.file)) continue;
  const file=root+'/'+id+(nativeV2?'_native_v2_':'_native_')+pair.file.replaceAll('/','_')+'_'+hash(pair.test).slice(0,10)+'.json';
  if(fs.existsSync(file)) {
    if(read(file).floorPossible&&!fs.existsSync(file+'.rejected')) break;
    continue;
  }
  const options={dockerImage,workspaceDir:source,target:pair.test,timeoutMs:60000};
  const clean=[imagePytest(options),imagePytest(options)];
  const ids=clean.map(r=>calibrationNodeIds(r,pair.test));
  const result={pair,clean,cleanValid:Boolean(ids[0]&&JSON.stringify(ids[0])===JSON.stringify(ids[1])),input,dockerImage,native:true};
  if(result.cleanValid) {
   const candidates=enumerateModuleMutantsViaDocker({dockerImage,t0DirAbs:source,targetModuleRelPath:pair.file,includeStratum2a:cfg.domainCoveredByS});
   const pools=buildShuffledStrataPools({slotId,candidates,seedPrefix:spec.basePrngSeedPrefix});
   result.pools=Object.fromEntries(Object.entries(pools).map(([s,p])=>[s,{seed:p.seedString,items:p.items.map(({mutatedSource,...item})=>({...item,sourceSha256:hash(mutatedSource)}))}]));
   result.floorPossible=['S1','S2a','S2b'].every(s=>(pools[s]?.items.length??0)>=cfg['minStratum'+s.slice(1)]);
  }
  fs.writeFileSync(file,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
  console.log(pair.file,result.cleanValid,result.floorPossible,clean.map(r=>r.durationMs));
  if(result.floorPossible)break;
 }
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve(root+'/native.mjs'))run(process.argv[2]);
