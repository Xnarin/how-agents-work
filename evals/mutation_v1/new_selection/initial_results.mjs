import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const root='evals/mutation_v1/new_selection/';
const read=file=>JSON.parse(fs.readFileSync(root+file));
const hash=file=>createHash('sha256').update(fs.readFileSync(root+file)).digest('hex');
const rank=read('queries.json').M1.ranks[0];
const inventory=read('M1_01_inventory.json');
const pair=read('M1_01_arxiv_fetch.py.json');
const rows=fs.readFileSync(root+'M1_01_arxiv/decisions.jsonl','utf8').trim().split('\n').map(JSON.parse);
const accepted=rows.filter(r=>r.status==='ACCEPTED_VALID');
assert.equal(accepted.length,8);
for(const item of accepted){
 assert.equal(item.witnessHash,hash('M1_01_arxiv/test_'+item.id+'.py'));
 assert.equal(item.sourceSha256,hash('M1_01_arxiv/'+item.id+'.py'));
 assert.deepEqual(item.witnessRuns.map(r=>r.exitCode),[0,0,1,1]);
}
const M1={slotId:'M1',rank,revision:inventory.revision,targetModulePath:pair.pair.file,existingPytestTarget:pair.pair.test,
  cleanNodes:pair.clean[0].collectedNodeIds.length,decisionsSha256:hash('M1_01_arxiv/decisions.jsonl'),
  selected:accepted.map(r=>r.id),status:'ACCEPTED_VALID'};
fs.writeFileSync(root+'M1_result.json',JSON.stringify(M1,null,2)+'\n',{flag:'wx'});
const M2=read('M2_01_inventory.json');
const files=fs.readdirSync(root).filter(f=>f.startsWith('M2_01_')&&f.endsWith('.py.json'));
assert.equal(files.length,M2.pairs.filter(p=>p.eligibleLoc).length);
const failures=files.map(f=>{const result=read(f);assert.equal(result.cleanValid,false);return {pair:result.pair,reason:'Missing seqio in offline Python 3.12 image',sha256:hash(f)};});
const rejected={slotId:'M2',rank:M2.rank,repo:M2.repo,revision:M2.revision,failures,
  dependencyChecks:['M2_01_pandas.log','M2_01_pandas_source.log'].map(file=>({file,sha256:hash(file)})),
  reason:'All eligible paired clean tests failed collection. Required pandas<2.0.0 failed both Python 3.12 binary and source wheel checks under the available environment.',status:'REJECT_UNEXECUTABLE'};
fs.writeFileSync(root+'M2_01_result.json',JSON.stringify(rejected,null,2)+'\n',{flag:'wx'});
