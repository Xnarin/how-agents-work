import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {enumerateModuleMutantsViaDocker,buildShuffledStrataPools,checkMutantDuplicate} from './18b_generate_mutants.mjs';
import {validateSelection,replay} from './18c_selection_audit.mjs';

const root = 'evals/mutation_v1';
const read = file => fs.readFileSync(file, 'utf8');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(read(root + '/manifest.json'));
const spec = JSON.parse(read(root + '/mutant_generation_spec.json'));
const original = read(root + '/mutant_selection_log.jsonl');
const rows = original.trim().split(/\r?\n/).map(JSON.parse);
const audit = validateSelection(rows, manifest, spec);

export function classify(result) {
  if (result.error === 'ETIMEDOUT') return 'TIMEOUT';
  if (result.error !== null) return 'ERROR';
  if (result.exitCode === 0) return 'SURVIVED';
  if (result.exitCode === 1 && result.tail.some(line=>/\b[1-9]\d* failed\b/.test(line.replace(/\x1b\[[0-9;]*m/g,'')))) return 'TEST_FAILURE';
  return 'ERROR';
}

export function verifySpans(module, moduleRows) {
  const accepted = [];
  const changes = [];
  for (const row of moduleRows) {
    const duplicate = checkMutantDuplicate(row,accepted).reason ?? null;
    if (row.duplicate !== duplicate) changes.push({candidateKey:row.candidateKey,before:row.duplicate,after:duplicate});
    if (row.mutantId) {
      assert.equal(duplicate,null);
      accepted.push(row);
    }
  }
  assert.equal(accepted.length,module.mutants.length);
  return changes;
}

function run() {
  const evidence = {selectionSha256:hash(original),historicalDecisions:'UNKNOWN',spans:audit.spanMismatches,
    duplicateChanges:[],replays:[]};
  const output = root+'/repair_evidence/selection_recheck.json';
  assert.ok(!fs.existsSync(output) && !fs.existsSync(output+'.partial'), 'Evidence already exists');
  for (const mod of manifest.modules) {
    const moduleRows = rows.filter(row=>row.slotId===mod.slotId);
    const candidates = enumerateModuleMutantsViaDocker({...mod,t0DirAbs:path.resolve(mod.t0Dir),
      targetModuleRelPath:mod.targetModulePath,includeStratum2a:mod.domainCoveredByS});
    const pools = buildShuffledStrataPools({slotId:mod.slotId,candidates,seedPrefix:spec.basePrngSeedPrefix});
    const pending = [];
    for (const row of moduleRows) {
      const candidate = pools[row.stratum].items[row.shuffleRank-1];
      for (const key of ['candidateKey','normalizedDiffHash','stmtStartLine','stmtEndLine']) assert.equal(candidate[key],row[key]);
      if (row.mutantId) {
        const selected = mod.mutants.find(m=>m.mutantId===row.mutantId);
        assert.equal(read(selected.mutatedSourcePath).replace(/\r\n/g,'\n'),candidate.mutatedSource);
      }
      if (row.replay && classify(row.replay)!=='TEST_FAILURE') pending.push({row,candidate});
    }
    evidence.duplicateChanges.push(...verifySpans(mod,moduleRows));
    for (const {row,candidate} of pending) {
      const tmp = output+'.'+mod.slotId+'-'+row.stratum+'-'+row.shuffleRank;
      const [result] = replay(mod,[{candidate}],tmp);
      fs.unlinkSync(tmp);
      const record = {slotId:mod.slotId,stratum:row.stratum,shuffleRank:row.shuffleRank,
        candidateKey:row.candidateKey,normalizedDiffHash:row.normalizedDiffHash,
        mutatedSourceSha256:hash(candidate.mutatedSource),original:row.replay,result,classification:classify(result)};
      evidence.replays.push(record);
      fs.writeFileSync(output+'.partial',JSON.stringify(evidence,null,2)+'\n');
      console.log(record.slotId,record.stratum,record.shuffleRank,record.classification);
    }
  }
  assert.equal(evidence.replays.length,24);
  fs.copyFileSync(output+'.partial',output,fs.constants.COPYFILE_EXCL);
fs.unlinkSync(output+'.partial');
}

if (process.argv[1] && path.resolve(process.argv[1])===path.resolve('harness/18d_selection_recheck.mjs')) run();
