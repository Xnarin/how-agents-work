import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
const root='evals/mutation_v1/new_selection/';
const read=file=>JSON.parse(fs.readFileSync(root+file));
const hash=file=>createHash('sha256').update(fs.readFileSync(root+file)).digest('hex');
const id=process.argv[2];
const slotId=id.slice(0,2),rank=Number(id.slice(3,5));
const inventory=read(id.slice(0,5)+'_paired_inventory.json');
const pair=read(id+'.json');
const folder=id.replace(/\.py$/,'');
const rows=fs.readFileSync(root+folder+'/decisions.jsonl','utf8').trim().split('\n').map(JSON.parse);
const selected=rows.filter(r=>r.status==='ACCEPTED_VALID');
assert.equal(selected.length,8);
for(const item of selected){
 assert.equal(item.witnessHash,hash(folder+'/test_'+item.id+'.py'));
 assert.equal(item.sourceSha256,hash(folder+'/'+item.id+'.py'));
 assert.deepEqual(item.witnessRuns.map(r=>r.exitCode),[0,0,1,1]);
}
const result={slotId,rank,repo:inventory.repo,revision:inventory.revision,targetModulePath:pair.pair.file,
 existingPytestTarget:pair.pair.test,extraPytestArgs:pair.extraPytestArgs,cleanNodes:pair.clean[0].collectedNodeIds.length,
 decisionsSha256:hash(folder+'/decisions.jsonl'),selected:selected.map(r=>r.id),status:'ACCEPTED_VALID'};
fs.writeFileSync(root+slotId+'_result.json',JSON.stringify(result,null,2)+'\n',{flag:'wx'});
console.log(slotId,result.selected);
