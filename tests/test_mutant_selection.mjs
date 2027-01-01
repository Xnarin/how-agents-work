import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {validateSelection} from '../harness/18c_selection_audit.mjs';

const rows = fs.readFileSync('evals/mutation_v1/mutant_selection_log.jsonl','utf8')
  .trim().split(/\r?\n/).map(line=>JSON.parse(line));

test('all shuffled prefixes and 38 manifest selections are present', () => {
  assert.equal(rows.length,247);
  const manifest = JSON.parse(fs.readFileSync('evals/mutation_v1/manifest.json','utf8'));
  const spec = JSON.parse(fs.readFileSync('evals/mutation_v1/mutant_generation_spec.json','utf8'));
  const result = validateSelection(rows,manifest,spec,process.cwd());
  assert.equal(result.selected,38);
  assert.equal(result.unresolved,28);
  assert.deepEqual(result,validateSelection(rows));
  assert.deepEqual(result.spanMismatches,[
    {mutantId:'M1-02',manifest:[131,137],ast:[133,137]},
    {mutantId:'M1-04',manifest:[238,239],ast:[238,238]},
    {mutantId:'M5-06',manifest:[82,83],ast:[82,82]},
    {mutantId:'M5-07',manifest:[198,210],ast:[198,198]},
  ]);
});

test('a surviving omitted candidate stays unresolved', () => {
  const modified = structuredClone(rows);
  const row = modified.find(item=>item.replay?.exitCode===1 && item.replay.error===null);
  row.replay = {exitCode:0,error:null,tail:['27 passed']};
  assert.equal(validateSelection(modified).unresolved,validateSelection(rows).unresolved+1);
});

test('missing ranks, false historical decisions and changed selected hashes fail', () => {
  assert.throws(()=>validateSelection(rows.slice(1)),/Invalid selection row/);
  const altered = structuredClone(rows);
  altered[0].historicalDecision='REJECT_KILLED_BY_EXISTING_TESTS';
  assert.throws(()=>validateSelection(altered),/Invalid selection row/);
  const selected = structuredClone(rows);
  selected.find(item=>item.mutantId).normalizedDiffHash='0'.repeat(64);
  assert.throws(()=>validateSelection(selected),/M1-01/);
});

test('a fabricated duplicate cannot hide a skipped candidate', () => {
  const altered = structuredClone(rows);
  const row = altered.find(item=>item.slotId==='M1' && item.stratum==='S1' && item.shuffleRank===3);
  row.stmtStartLine=238;
  row.stmtEndLine=239;
  row.duplicate='overlapping_stmt_span(238-239 overlaps M1-04 238-239)';
  row.replay=null;
  assert.throws(()=>validateSelection(altered),/Candidate enumeration mismatch/);
});
