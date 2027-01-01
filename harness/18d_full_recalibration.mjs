import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {calibrateAllModulesInDocker,runMutationPytestInDocker} from './18_mutation_eval.mjs';
import {mutationCalibrationInputs} from './18a_lock_mutation_eval.mjs';

const root = 'evals/mutation_v1';
const output = root+'/repair_evidence/full_recalibration.json';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const manifest = JSON.parse(fs.readFileSync(root+'/manifest.json'));
function snapshot() {
  const inputs = mutationCalibrationInputs();
  inputs.images = Object.fromEntries(manifest.modules.map(m=>[m.slotId,
    execFileSync('docker',['image','inspect','--format','{{.Id}}',m.dockerImage],{encoding:'utf8'}).trim()]));
  return inputs;
}
assert.ok(!fs.existsSync(output) && !fs.existsSync(output+'.partial'),'Evidence already exists');
const startedAt = new Date().toISOString();
const inputs = snapshot();
const initialHash = hash(inputs);
fs.writeFileSync(output+'.partial',JSON.stringify({startedAt,inputs,initialHash},null,2)+'\n',{flag:'wx'});
let count = 0;
const report = calibrateAllModulesInDocker({manifest,runPytestImpl(options) {
  const run = runMutationPytestInDocker(options);
  console.log(++count,options.dockerImage,options.target,run.exitCode,run.durationMs);
  return run;
}});
const finalInputs = snapshot();
const finalHash = hash(finalInputs);
const completedAt = new Date().toISOString();
const inputsMatch = initialHash===finalHash;
const result = {...report,startedAt,completedAt,inputs,initialHash,finalHash,inputsMatch};
if (!inputsMatch) {
  result.ok = false;
  result.errors.push('Input changes during calibration');
  result.finalInputs = finalInputs;
}
fs.writeFileSync(output,JSON.stringify(result,null,2)+'\n',{flag:'wx'});
fs.unlinkSync(output+'.partial');
console.log({count,inputsMatch,totals:result.totals,errors:result.errors});
if (!result.ok) process.exitCode = 1;
