import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {evaluateCleanSuiteValidity} from '../../evals/mutation_v1/scoring_rules.mjs';
import {MUTATION_V1_CONSTANTS as limits} from '../../evals/mutation_v1/tools_schema.mjs';
import {runMutationPytestInDocker} from '../experiment_6144/runner.mjs';
import {verifyExperiment} from '../experiment_6144/lock.mjs';

const base='evals/mutation_v1/experiment_import/';
const digest=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const diagnostics=JSON.parse(fs.readFileSync(base+'diagnostics.json'));
const bundle=verifyExperiment();
assert.ok(bundle.ok,bundle.errors.join('; '));
const mod=bundle.manifest.modules[0];
const suite=limits.AGENT_TEST_FILE_PATH;
const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'import-diagnostic-'));
try{
  fs.cpSync(mod.t0Dir,workspace,{recursive:true,filter:file=>path.basename(file)!=='.git'});
  const cases=[];
  for(const copy of diagnostics.copies){
    const file=base+'diagnostic_M1_'+copy.arm+'.py';
    assert.equal(digest(file),copy.copySha256);
    const sourceText=fs.readFileSync(file,'utf8');
    fs.writeFileSync(path.join(workspace,suite),sourceText);
    const clean=()=>runMutationPytestInDocker({dockerImage:mod.dockerImage,workspaceDir:workspace,
      target:suite,timeoutMs:limits.MUTANT_TIMEOUT_MS,extraPytestArgs:mod.extraPytestArgs});
    const cleanRun1=clean();
    const cleanRun2=clean();
    const cleanValidity=evaluateCleanSuiteValidity({sourceText,cleanRun1,cleanRun2,
      maxBytes:limits.MAX_TEST_FILE_BYTES,maxTestFunctions:limits.MAX_TEST_FUNCTIONS,
      maxCollectedNodes:limits.MAX_COLLECTED_TEST_NODES,maxCleanRuntimeMs:limits.MAX_CLEAN_RUNTIME_MS});
    cases.push({arm:copy.arm,copySha256:copy.copySha256,cleanRun1,cleanRun2,cleanValidity});
    console.log(copy.arm,cleanRun1.exitCode,cleanRun2.exitCode,cleanValidity.collectedCount,cleanValidity.valid,cleanValidity.issues);
  }
  fs.writeFileSync(base+'clean_diagnostics.json',JSON.stringify({sourceSha256:digest(base+'diagnostics.json'),
    diagnosticOnly:true,cases},null,2)+'\n',{flag:'wx'});
}finally{fs.rmSync(workspace,{recursive:true,force:true});}
