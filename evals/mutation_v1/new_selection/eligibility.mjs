import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {runMutationPytestInDocker} from '../../../harness/18_mutation_eval.mjs';
import {calibrationNodeIds} from '../../../harness/lib/mutation_calibration.mjs';
import {enumerateModuleMutantsViaDocker,buildShuffledStrataPools} from '../../../harness/18b_generate_mutants.mjs';
const base='evals/mutation_v1/new_selection';
const spec=JSON.parse(fs.readFileSync('evals/mutation_v1/mutant_generation_spec.json'));
const inventory=JSON.parse(fs.readFileSync(base+'/M1_01_inventory.json'));
const root=path.resolve('evals/mutation_v1/.cache/new_selection/M1_01_source');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const slotId='M1';
const queries=Object.fromEntries(Object.entries(spec.slotSearchQueries).map(([id,cfg])=>{
 const file=base+'/'+id+'_search.json';
 const raw=fs.readFileSync(file);
 const search=JSON.parse(raw);
 if(search.incomplete_results || search.items.length!==15 || search.items.some((r,i)=>i&&r.stargazers_count>search.items[i-1].stargazers_count)) throw Error(id);
 return [id,{query:cfg.query,sort:cfg.sort,maxInspect:cfg.maxInspect,sha256:hash(raw),
   ranks:search.items.map((item,i)=>({rank:i+1,repo:item.full_name,stars:item.stargazers_count,license:item.license?.spdx_id}))}];
}));
if(!fs.existsSync(base+'/queries.json'))fs.writeFileSync(base+'/queries.json',JSON.stringify(queries,null,2)+'\n',{flag:'wx'});
for (const pair of inventory.pairs.filter(p=>p.eligibleLoc)) {
 const file=base+'/M1_01_'+path.basename(pair.file)+'.json';
 if(fs.existsSync(file))throw Error('Previous decision exists '+file);
 const dockerImage='gitself-mut-m1:py312';
 const options={dockerImage,workspaceDir:root,target:pair.test,timeoutMs:60000};
 const clean=[runMutationPytestInDocker(options),runMutationPytestInDocker(options)];
 const ids=clean.map(run=>calibrationNodeIds(run,pair.test));
 const result={pair,clean,cleanValid:Boolean(ids[0]&&JSON.stringify(ids[0])===JSON.stringify(ids[1]))};
 if(result.cleanValid) {
   const candidates=enumerateModuleMutantsViaDocker({dockerImage,t0DirAbs:root,targetModuleRelPath:pair.file,includeStratum2a:true});
   const pools=buildShuffledStrataPools({slotId,candidates,seedPrefix:spec.basePrngSeedPrefix});
   result.pools=Object.fromEntries(Object.entries(pools).map(([s,p])=>[s,{seed:p.seedString,items:p.items.map(({mutatedSource,...item})=>({...item,sourceSha256:hash(mutatedSource)}))}]));
   result.floorPossible=['S1','S2a','S2b'].every((s,i)=>(pools[s]?.items.length??0)>=[3,2,1][i]);
 }
 fs.writeFileSync(file,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
 console.log(pair.file,result.cleanValid,result.floorPossible,Object.entries(result.pools??{}).map(([s,p])=>[s,p.items.length]));
 if(result.floorPossible) break;
}
