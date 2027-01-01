// Collects real bug-fix PRs by evals/bugset_v1/rules.json. Prints counts only, so holdout content stays unread.
import fs from 'node:fs';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';
import path from 'node:path';
import {loadMutationExclusionLists} from '../18_mutation_eval.mjs';

const dir='evals/bugset_v1/';
export const rules=JSON.parse(fs.readFileSync(dir+'rules.json'));
export const sha=text=>createHash('sha256').update(text).digest('hex');
const run=promisify(execFile);
const sleep=ms=>new Promise(r=>setTimeout(r,ms));

async function gh(args){
  for(let attempt=1;;attempt++){
    try{return JSON.parse((await run('gh',['api',...args],{maxBuffer:64<<20})).stdout);}
    catch(error){
      if(attempt===4)throw new Error('gh failed: '+String(error.stderr||error.message).slice(0,300));
      await sleep(attempt*8000);
    }
  }
}
async function pool(items,size,work){
  const out=[];let next=0;
  await Promise.all(Array.from({length:size},async()=>{while(next<items.length){const i=next++;out[i]=await work(items[i]);}}));
  return out;
}

export const isTest=file=>/(^|\/)(tests?|testing)\//.test(file)||/(^|\/)(test_[^/]*|[^/]*_test|conftest)\.py$/.test(file);
export const splitOf=repo=>parseInt(sha(rules.split.seed+':'+repo.toLowerCase()).slice(0,8),16)%3===0?'dev':'holdout';
export function classify(title,body){
  for(const text of [title,(body||'').slice(0,1500)]){
    let best=null,most=0;
    for(const [name,pattern] of Object.entries(rules.categories)){
      const count=(text.match(new RegExp(pattern,'gi'))||[]).length;
      if(count>most){best=name;most=count;}
    }
    if(best)return best;
  }
  return null;
}
/** Returns a rejection reason, or the accepted record. */
export function judge(repo,pr){
  const r=rules.pullRequests;
  if(!new RegExp(r.titlePattern,'i').test(pr.title))return 'title';
  if(pr.changedFiles>r.maxChangedFiles)return 'too_many_files';
  const py=pr.files.nodes.filter(f=>f.path.endsWith('.py'));
  const source=py.filter(f=>!isTest(f.path)),tests=py.filter(f=>isTest(f.path));
  if(source.length!==r.sourceFiles)return 'source_file_count';
  if(tests.length<r.minTestFiles)return 'no_test';
  if(source[0].additions+source[0].deletions>r.maxSourceChangedLines)return 'diff_too_large';
  if(source[0].changeType!=='MODIFIED')return 'source_not_modified';
  const category=classify(pr.title,pr.body);
  if(!category)return 'no_category';
  return {id:repo+'#'+pr.number,repo,number:pr.number,url:pr.url,title:pr.title,category,mergedAt:pr.mergedAt,
    fixCommit:pr.mergeCommit?.oid??null,sourceFile:source[0].path,
    sourceChangedLines:source[0].additions+source[0].deletions,testFiles:tests.map(f=>f.path)};
}

async function main(){
  if(fs.existsSync(dir+'holdout.jsonl'))throw new Error('Already collected');
  const {excludedRepos}=loadMutationExclusionLists();
  for(const m of JSON.parse(fs.readFileSync('evals/mutation_v1/new_selection/registration.json')).manifest.modules)excludedRepos.add(m.repo.toLowerCase());
  const s=rules.repoSearch,repos=new Map(),skipped={excluded:0,license:0};
  for(const q of s.queries){
    const found=await gh(['-X','GET','search/repositories','-f','q='+q+' '+s.suffix,'-f','sort='+s.sort,'-f','order=desc','-F','per_page='+s.perQuery]);
    for(const r of found.items){
      if(repos.has(r.full_name))continue;
      if(excludedRepos.has(r.full_name.toLowerCase())){skipped.excluded++;continue;}
      if(!s.licenses.includes(r.license?.spdx_id)){skipped.license++;continue;}
      repos.set(r.full_name,{repo:r.full_name,stars:r.stargazers_count,license:r.license.spdx_id});
    }
    await sleep(2200);
  }
  console.log('repos',repos.size,skipped);
  const query='query($q:String!,$n:Int!,$c:String){search(query:$q,type:ISSUE,first:$n,after:$c){pageInfo{hasNextPage endCursor} nodes{... on PullRequest{number title body url mergedAt changedFiles mergeCommit{oid} files(first:20){nodes{path additions deletions changeType}}}}}}';
  const reasons={},failed=[];let seen=0;
  const lists=await pool([...repos.values()],5,async({repo})=>{
    const kept=[];let cursor=null;
    try{
      for(let got=0;got<rules.pullRequests.perRepo;got+=50){
        const args=['graphql','-f','query='+query,'-f','q=repo:'+repo+' is:pr is:merged fix in:title merged:>='+rules.pullRequests.mergedFrom+' sort:created-desc','-F','n=50'];
        if(cursor)args.push('-f','c='+cursor);
        const {search}=(await gh(args)).data;
        for(const pr of search.nodes){
          seen++;
          const result=judge(repo,pr);
          if(typeof result==='string')reasons[result]=(reasons[result]||0)+1;else kept.push(result);
        }
        if(!search.pageInfo.hasNextPage)break;
        cursor=search.pageInfo.endCursor;
      }
    }catch(error){failed.push({repo,error:error.message});}
    return kept.sort((a,b)=>sha(rules.split.seed+':'+a.id)<sha(rules.split.seed+':'+b.id)?-1:1).slice(0,rules.maxPerRepo);
  });
  const all=lists.flat();
  for(const split of ['dev','holdout']){
    fs.writeFileSync(dir+split+'.jsonl',all.filter(c=>splitOf(c.repo)===split).map(c=>JSON.stringify(c)).join('\n')+'\n',{flag:'wx'});
  }
  const count=split=>{const x=all.filter(c=>splitOf(c.repo)===split);const by={};for(const c of x)by[c.category]=(by[c.category]||0)+1;
    return {bugs:x.length,repos:new Set(x.map(c=>c.repo)).size,byCategory:by};};
  const report={collectedAt:new Date().toISOString(),rulesSha256:sha(fs.readFileSync(dir+'rules.json')),reposSearched:repos.size,skipped,
    prsSeen:seen,rejected:reasons,failed,dev:count('dev'),holdout:count('holdout'),
    devSha256:sha(fs.readFileSync(dir+'dev.jsonl')),holdoutSha256:sha(fs.readFileSync(dir+'holdout.jsonl'))};
  fs.writeFileSync(dir+'collection_report.json',JSON.stringify(report,null,2)+'\n');
  console.log(JSON.stringify(report,null,2));
}
if(process.argv[1]&&import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href)await main();
