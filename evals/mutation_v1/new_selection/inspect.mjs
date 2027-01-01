import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {loadMutationExclusionLists,runMutationPytestInDocker} from '../../../harness/18_mutation_eval.mjs';
import {calibrationNodeIds} from '../../../harness/lib/mutation_calibration.mjs';
import {enumerateModuleMutantsViaDocker,buildShuffledStrataPools} from '../../../harness/18b_generate_mutants.mjs';
const root='evals/mutation_v1/new_selection';
const spec=JSON.parse(fs.readFileSync('evals/mutation_v1/mutant_generation_spec.json'));
const read=f=>JSON.parse(fs.readFileSync(f));
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const id=process.argv[2];
const slot=id.slice(0,2);
const rank=Number(id.slice(3));
const cfg=spec.slotSearchQueries[slot];
const repo=read(root+'/queries.json')[slot].ranks[rank-1];
const cache=path.resolve('evals/mutation_v1/.cache/new_selection/'+id+'_source');
const file=root+'/'+id+'_paired_inventory.json';
const excluded=loadMutationExclusionLists().excludedRepos.has(repo.repo.toLowerCase());
const dockerImage=process.argv[3]??'gitself-mut-'+slot.toLowerCase()+':py312';
const extraPytestArgs=process.argv.slice(4);
const run=(cmd,args)=>execFileSync(cmd,args,{encoding:'utf8',timeout:120000}).trim();
const inventory={slot,rank,repo,excluded,pairs:[]};
if(excluded || !spec.moduleEligibility.allowedLicenses.includes(repo.license)) {
 inventory.reason=excluded?'Blacklisted':'License outside allowlist';
 fs.writeFileSync(file,JSON.stringify(inventory,null,2)+'\n',{flag:'wx'});
 process.exit(0);
}
if(!fs.existsSync(cache))run('git',['clone','--depth=1','--no-tags','--quiet','https://github.com/'+repo.repo+'.git',cache]);
inventory.revision=run('git',['-C',cache,'rev-parse','HEAD']);
const files=run('git',['-C',cache,'ls-files','*.py']).split('\n').sort();
const lines=f=>fs.readFileSync(path.join(cache,f),'utf8').split(/\r?\n/);
const loc=f=>{const text=lines(f);return text.length-Number(text.at(-1)==='');};
for(const source of files) {
 const base=path.basename(source);
 if(/(^|\/)(tests?|testing)\//.test(source)||/^test_|_test\.py$/.test(base)||spec.moduleEligibility.excludeFilenames.includes(base))continue;
 const candidates=files.filter(f=>path.basename(f)==='test_'+base||path.basename(f)===base.replace(/\.py$/,'_test.py'));
 if(!candidates.length)continue;
 for(const test of candidates) {
  const qualified=source.replace(/^src\//,'').replace(/\.py$/,'').replaceAll('/','.');
  const text=lines(test).join('\n');
  const module=qualified.split('.').at(-1);
  const parent=qualified.split('.').slice(0,-1).join('.');
  const explicit=text.includes(qualified)||text.includes(source)||text.includes('/'+base)||
    (parent&&text.includes('from '+parent+' import '+module))||
    (text.includes('import_module')&&text.includes(parent+'.')&&text.includes('"'+module+'"'));
  const ambiguous=candidates.length>1||files.filter(f=>path.basename(f)===base).length>1;
  const pair={file:source,test,loc:loc(source),testLoc:loc(test),pairing:explicit?'explicit':ambiguous?'ambiguous':'unique filename'};
  if(ambiguous&&!explicit){inventory.pairs.push({...pair,eligibleLoc:false,reason:'Ambiguous basename without a reference to the source path'});continue;}
  pair.eligibleLoc=pair.loc>=150&&pair.loc<=500&&pair.testLoc<=600;
  inventory.pairs.push(pair);
 }
}
if(fs.existsSync(file)) {if(JSON.stringify(read(file))!==JSON.stringify(inventory))throw Error('Inventory drift');}
else fs.writeFileSync(file,JSON.stringify(inventory,null,2)+'\n',{flag:'wx'});
console.log(id,inventory.pairs.filter(p=>p.eligibleLoc).map(p=>p.file));
for(const pair of inventory.pairs.filter(p=>p.eligibleLoc)) {
 const options={dockerImage,workspaceDir:cache,target:pair.test,timeoutMs:60000,extraPytestArgs};
 const name=root+'/'+id+'_'+(extraPytestArgs.length?'serial_':'')+pair.file.replaceAll('/','_')+'_'+hash(pair.test).slice(0,10)+'.json';
 if(fs.existsSync(name)) {const prior=read(name);if(prior.floorPossible&&!fs.existsSync(name+'.rejected'))break;continue;}
 const clean=[runMutationPytestInDocker(options),runMutationPytestInDocker(options)];
 const ids=clean.map(run=>calibrationNodeIds(run,pair.test));
 const result={pair,dockerImage,extraPytestArgs,clean,cleanValid:Boolean(ids[0]&&JSON.stringify(ids[0])===JSON.stringify(ids[1]))};
 if(result.cleanValid) {
  const candidates=enumerateModuleMutantsViaDocker({dockerImage,t0DirAbs:cache,targetModuleRelPath:pair.file,includeStratum2a:cfg.domainCoveredByS});
  const pools=buildShuffledStrataPools({slotId:slot,candidates,seedPrefix:spec.basePrngSeedPrefix});
  result.pools=Object.fromEntries(Object.entries(pools).map(([s,p])=>[s,{seed:p.seedString,items:p.items.map(({mutatedSource,...item})=>({...item,sourceSha256:hash(mutatedSource)}))}]));
  result.floorPossible=['S1','S2a','S2b'].every(s=>(pools[s]?.items.length??0)>=cfg['minStratum'+s.slice(1)]);
 }
 fs.writeFileSync(name,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
 console.log(pair.file,result.cleanValid,result.floorPossible,clean[0].output.slice(0,140));
 if(result.floorPossible)break;
}
