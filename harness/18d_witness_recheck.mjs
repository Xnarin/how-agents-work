import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {calibrateAllModulesInDocker} from './18_mutation_eval.mjs';

const dir = 'evals/mutation_v1';
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const manifest = JSON.parse(fs.readFileSync(dir+'/manifest.json'));
const prior = JSON.parse(fs.readFileSync(dir+'/calibration_report.json'));
const failureIds = prior.modules.flatMap(m=>m.mutants.filter(x=>!x.gate3WitnessKilledMutant2of2).map(x=>x.mutantId));
const evidence = {originalReportSha256:hash(dir+'/calibration_report.json'),scope:'Retest of seven failed witnesses only',modules:[]};
const output = dir+'/repair_evidence/witness_recheck.json';
assert.ok(!fs.existsSync(output) && !fs.existsSync(output+'.partial'), 'Evidence already exists');
for (const mod of manifest.modules) {
  const mutants = mod.mutants.filter(x=>failureIds.includes(x.mutantId));
  if (!mutants.length) continue;
  const input = mutants.map(m=>({mutantId:m.mutantId,mutantSha256:hash(m.mutatedSourcePath),
    witnessSha256:hash(m.witnessTestPath),originalWitnessSha256:hash(dir+'/repair_evidence/original_witness/'+m.witnessTestPath.split('/').at(-1))}));
  const {modules:[result]} = calibrateAllModulesInDocker({manifest:{modules:[{...mod,mutants}]}});
  assert.deepEqual(result.cleanExistingNodeIds,prior.modules.find(x=>x.slotId===mod.slotId).cleanExistingNodeIds);
  evidence.modules.push({slotId:mod.slotId,existingPytestTarget:mod.existingPytestTarget,
    cleanExistingRuns:result.cleanExistingRuns,cleanExistingPassed:result.cleanExistingPassed,
    mutants:result.mutants.map((x,i)=>({...x,...input[i]}))});
  console.log(mod.slotId,result.mutants.map(x=>[x.mutantId,x.gate3WitnessKilledMutant2of2,x.witnessRuns.map(r=>[r.exitCode,r.durationMs])]));
  fs.writeFileSync(output+'.partial',JSON.stringify(evidence,null,2)+'\n');
}
fs.copyFileSync(output+'.partial',output,fs.constants.COPYFILE_EXCL);
fs.unlinkSync(output+'.partial');
