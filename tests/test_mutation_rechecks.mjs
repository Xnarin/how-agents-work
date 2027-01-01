import fs from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {validateSelection} from '../harness/18c_selection_audit.mjs';
import {classify,verifySpans} from '../harness/18d_selection_recheck.mjs';
import {calibrationNodeIds} from '../harness/lib/mutation_calibration.mjs';

const root = 'evals/mutation_v1/';
const read = file => JSON.parse(fs.readFileSync(root+file));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const original = read('calibration_report.json');
const manifest = read('manifest.json');
const evidence = 'repair_evidence/';

test('rechecked witnesses, originals and mutants match the recorded hashes and four-run evidence', () => {
  const result = read(evidence+'witness_recheck.json');
  assert.equal(result.originalReportSha256,hash(root+'calibration_report.json'));
  const failures = original.modules.flatMap(m=>m.mutants.filter(x=>!x.gate3WitnessKilledMutant2of2).map(x=>x.mutantId));
  assert.deepEqual(result.modules.flatMap(m=>m.mutants.map(x=>x.mutantId)),failures);
  for (const module of result.modules) {
    const input = manifest.modules.find(m=>m.slotId===module.slotId);
    const baseline = original.modules.find(m=>m.slotId===module.slotId).cleanExistingNodeIds;
    assert.equal(module.existingPytestTarget,input.existingPytestTarget);
    assert.equal(module.cleanExistingRuns.length,2);
    for (const run of module.cleanExistingRuns) assert.deepEqual(calibrationNodeIds(run,input.existingPytestTarget),baseline);
    for (const item of module.mutants) {
      const mutant = input.mutants.find(m=>m.mutantId===item.mutantId);
      const backup = root+evidence+'original_witness/'+mutant.witnessTestPath.split('/').at(-1);
      assert.equal(item.originalWitnessSha256,hash(backup));
      assert.equal(item.originalWitnessSha256,original.inputs.files[mutant.witnessTestPath]);
      assert.equal(item.witnessSha256,hash(mutant.witnessTestPath));
      assert.equal(item.mutantSha256,hash(mutant.mutatedSourcePath));
      assert.equal(item.mutantSha256,original.inputs.files[mutant.mutatedSourcePath]);
      assert.deepEqual(calibrationNodeIds(item.existingRun,input.existingPytestTarget),baseline);
      const runs = item.witnessRuns;
      const target = 'tests/test_agent_suite.py';
      const nodes = calibrationNodeIds(runs[0],target);
      assert.ok(nodes?.length);
      assert.deepEqual(calibrationNodeIds(runs[1],target),nodes);
      assert.ok(runs.slice(0,2).every(r=>r.durationMs<=15000));
      if (item.mutantId === 'M3-04') {
        assert.equal(item.gate3WitnessKilledMutant2of2,false);
        assert.equal(runs.length,3);
        assert.deepEqual(calibrationNodeIds(runs[2],target),nodes);
      } else {
        assert.equal(item.gate3WitnessKilledMutant2of2,true);
        assert.equal(runs.length,4);
        for (const run of runs.slice(2)) assert.deepEqual(calibrationNodeIds(run,target,true),nodes);
        assert.ok(item.killingNodeIds.length);
        assert.ok(item.killingNodeIds.every(id=>runs.slice(2).every(r=>r.outcomes.some(o=>o.nodeid===id&&o.call==='failed'))));
      }
    }
  }
});

test('AST span corrections and replay evidence leave the original audit unchanged', () => {
  const result = read(evidence+'selection_recheck.json');
  const source = root+'mutant_selection_log.jsonl';
  const rows = fs.readFileSync(source,'utf8').trim().split(/\r?\n/).map(JSON.parse);
  const audit = validateSelection(rows);
  assert.equal(result.selectionSha256,hash(source));
  assert.equal(audit.unresolved,28);
  assert.deepEqual(result.spans,audit.spanMismatches);
  const correction = read(evidence+'span_corrections.json');
  assert.equal(correction.manifestSha256,hash(root+'manifest.json'));
  assert.deepEqual(correction.spans,result.spans);
  assert.deepEqual(correction.duplicateChanges,result.duplicateChanges);
  assert.equal(correction.spans.length,4);
  assert.deepEqual(result.duplicateChanges,manifest.modules.flatMap(m=>verifySpans(m,rows.filter(r=>r.slotId===m.slotId))));
  const pending = rows.filter(r=>r.replay && classify(r.replay)!=='TEST_FAILURE');
  assert.equal(pending.length,24);
  assert.equal(result.replays.length,pending.length);
  for (const [i,item] of result.replays.entries()) {
    const row = pending[i];
    for (const key of ['slotId','stratum','shuffleRank','candidateKey','normalizedDiffHash']) assert.equal(item[key],row[key]);
    assert.deepEqual(item.original,row.replay);
    assert.equal(item.classification,classify(item.result));
    assert.equal(row.historicalDecision,'UNKNOWN');
  }
  const additional = ['extra_candidate.json','extra_candidate_m5.json'].map(name=>read(evidence+name));
  assert.deepEqual(additional.map(r=>r.candidateKey),result.duplicateChanges.filter(c=>c.after===null).map(c=>c.candidateKey));
  for (const extra of additional) {
    const row = rows.find(r=>r.slotId===extra.slotId && r.candidateKey===extra.candidateKey);
    assert.equal(extra.normalizedDiffHash,row.normalizedDiffHash);
    assert.equal(extra.shuffleRank,row.shuffleRank);
    assert.equal(classify(extra.result),'TEST_FAILURE');
    assert.equal(extra.classification,'TEST_FAILURE');
  }
});

test('time limits and collection errors cannot become test failures', () => {
  const tail = ['35 failed, 2 passed in 1.2s'];
  assert.equal(classify({error:'ETIMEDOUT',exitCode:-9,tail}),'TIMEOUT');
  assert.equal(classify({error:null,exitCode:2,tail}),'ERROR');
  assert.equal(classify({error:null,exitCode:0,tail:['37 passed']}),'SURVIVED');
});
