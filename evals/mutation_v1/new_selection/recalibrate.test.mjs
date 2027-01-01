import fs from 'node:fs';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {checkReport} from './recalibrate.mjs';
import {verifyHistoricalInputs} from '../../../harness/18e_bundle_40.mjs';

const base='evals/mutation_v1/new_selection/';
const read=file=>JSON.parse(fs.readFileSync(base+file));
const hash=data=>createHash('sha256').update(data).digest('hex');
const manifest=read('calibration_inputs.json');

test('integrated inputs match selection, source trees and local Docker images',()=>{
  assert.deepEqual(verifyHistoricalInputs(),manifest);
  assert.deepEqual(manifest.modules.map(m=>m.slotId),['M1','M2','M3','M4','M5']);
  assert.equal(manifest.modules.flatMap(m=>m.mutants).length,40);
  assert.equal(new Set(manifest.modules.flatMap(m=>m.mutants.map(x=>x.mutantId))).size,40);
  assert.deepEqual(manifest.modules[1].extraPytestArgs,['-n','0']);
  assert.deepEqual(manifest.modules.filter(m=>m.native).map(m=>m.slotId),['M4']);
});

test('every recorded Docker run agrees with the common gate report',()=>{
  const result=read('calibration_report.json');
  const payload=fs.readFileSync(base+'calibration_runs.jsonl');
  const [header,...rows]=payload.toString().trim().split('\n').map(JSON.parse);
  assert.equal(hash(payload),result.rawSha256);
  assert.equal(header.startedAt,result.startedAt);
  assert.equal(header.initialHash,hash(JSON.stringify(manifest)));
  assert.equal(result.initialHash,header.initialHash);
  assert.equal(result.finalHash,header.initialHash);
  assert.equal(result.inputsMatch,true);
  checkReport(result,manifest);
  let index=0;
  for(const [i,mod] of manifest.modules.entries()){
    const entry=result.modules[i];
    const verify=(expected,target,mutant)=>{
      const row=rows[index++];
      assert.equal(row.slotId,mod.slotId);
      assert.equal(row.target,target);
      const {output,...actual}=row.run;
      assert.deepEqual(actual,expected);
      assert.equal(row.overlays?.length??0,mutant?1:0);
      if(mutant)assert.equal(row.overlays[0].containerPath,'/work/'+mod.targetModulePath);
    };
    for(const run of entry.cleanExistingRuns)verify(run,mod.existingPytestTarget,false);
    for(const item of entry.mutants){
      verify(item.existingRun,mod.existingPytestTarget,true);
      item.witnessRuns.forEach((run,j)=>verify(run,'tests/test_agent_suite.py',j>=2));
    }
    assert.equal(result.counts[mod.slotId],42);
  }
  assert.equal(index,rows.length);
  assert.equal(index,210);
});

test('missing evidence, timeout and incomplete denominators cannot pass',()=>{
  const report=read('calibration_report.json');
  for(const damage of [
    copy=>copy.modules.pop(),
    copy=>copy.modules[0].mutants.pop(),
    copy=>copy.modules[0].mutants[0].witnessRuns.pop(),
    copy=>copy.modules[0].mutants[0].witnessRuns[1].durationMs=15001,
    copy=>copy.modules[0].mutants[0].witnessRuns[3].durationMs=30000,
    copy=>copy.modules[0].mutants[0].existingRun.timedOut=true,
    copy=>copy.modules[0].mutants[0].existingRun.collectedNodeIds.pop(),
    copy=>copy.totals.S2b--,
  ]){
    const altered=structuredClone(report);
    damage(altered);
    assert.throws(()=>checkReport(altered,manifest));
  }
});
