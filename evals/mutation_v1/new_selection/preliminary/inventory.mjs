import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {loadMutationExclusionLists,runMutationPytestInDocker} from '../../../harness/18_mutation_eval.mjs';
import {enumerateModuleMutantsViaDocker,buildShuffledStrataPools} from '../../../harness/18b_generate_mutants.mjs';
const base='evals/mutation_v1/new_selection';
const spec=JSON.parse(fs.readFileSync('evals/mutation_v1/mutant_generation_spec.json'));
const read=f=>fs.readFileSync(f,'utf8');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const slotId='M1';
const root=path.resolve(base,'M1_01_source');
const search=JSON.parse(read(base+'/M1_search.json'));
const first=search.items[0];
const revision=execFileSync('git',['-C',root,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const excluded=loadMutationExclusionLists().excludedRepos.has(first.full_name.toLowerCase());
const candidates=execFileSync('git',['-C',root,'ls-files','*.py'],{encoding:'utf8'}).trim().split('\n').sort();
const pairs=[];
for (const file of candidates) {
  if (file.startsWith('tests/') || spec.moduleEligibility.excludeFilenames.includes(path.basename(file))) continue;
  const test='tests/test_'+path.basename(file);
  if (!candidates.includes(test)) continue;
  const source=read(path.join(root,file));
  const lines=text=>text.split(/\r?\n/).length-Number(text.endsWith('\n'));
  const loc=lines(source),testLoc=lines(read(path.join(root,test)));
  const markers=source.split(/\r?\n/).flatMap((line,i)=>/\b(asyncio|concurrent|concurrency|semaphore|lock|taskgroup|limiter|threading|fcntl|flock)\b/i.test(line)?[i+1]:[]);
  pairs.push({file,test,loc,testLoc,markers,eligibleLoc:loc>=150&&loc<=500&&testLoc<=600});
}
const record={slotId,query:spec.slotSearchQueries[slotId],searchSha256:hash(read(base+'/M1_search.json')),rank:1,
  repo:first.full_name,stars:first.stargazers_count,license:first.license.spdx_id,revision,excluded,pairs};
fs.writeFileSync(base+'/M1_01_inventory.json',JSON.stringify(record,null,2)+'\n',{flag:'wx'});
for (const pair of pairs.filter(p=>p.eligibleLoc&&p.markers.length)) {
 const dockerImage='gitself-mut-m1:py312';
 const options={dockerImage,workspaceDir:root,target:pair.test,timeoutMs:60000};
 const clean=[runMutationPytestInDocker(options),runMutationPytestInDocker(options)];
 const candidates=enumerateModuleMutantsViaDocker({dockerImage,t0DirAbs:root,targetModuleRelPath:pair.file,includeStratum2a:true});
 const pools=buildShuffledStrataPools({slotId,candidates,seedPrefix:spec.basePrngSeedPrefix});
 const report={pair,clean,pools};
 fs.writeFileSync(base+'/M1_01_'+path.basename(pair.file)+'.json',JSON.stringify(report,null,2)+'\n',{flag:'wx'});
 console.log(pair.file,clean.map(x=>[x.exitCode,x.collectedNodeIds.length]),Object.entries(pools).map(([s,p])=>[s,p.items.length]));
}
