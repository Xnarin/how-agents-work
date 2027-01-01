// Title-only subset, chosen from the dev sample alone. Prints dev titles but only counts for holdout.
import fs from 'node:fs';
import {classify,sha} from './collect.mjs';
const dir='evals/bugset_v1/',out={};
for(const split of ['dev','holdout']){
  const rows=fs.readFileSync(dir+split+'.jsonl','utf8').trim().split('\n').map(line=>JSON.parse(line));
  const kept=rows.flatMap(row=>{const category=classify(row.title,'');return category?[{...row,category}]:[];});
  fs.writeFileSync(dir+split+'_strict.jsonl',kept.map(row=>JSON.stringify(row)).join('\n')+'\n');
  const by={};for(const row of kept)by[row.category]=(by[row.category]||0)+1;
  out[split]={bugs:kept.length,repos:new Set(kept.map(row=>row.repo)).size,byCategory:by,sha256:sha(fs.readFileSync(dir+split+'_strict.jsonl'))};
  if(split==='dev')for(const row of kept.sort((a,b)=>sha('strict:'+a.id)<sha('strict:'+b.id)?-1:1).slice(0,40))console.log(row.category[0],row.id,'|',row.title.slice(0,120));
}
fs.writeFileSync(dir+'strict_report.json',JSON.stringify(out,null,2)+'\n');
console.log(JSON.stringify(out,null,1));
