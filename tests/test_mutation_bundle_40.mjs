import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {ROOT_DIR} from '../harness/lib/env.mjs';
import {MUTATION_V1_CONSTANTS as limits} from '../evals/mutation_v1/tools_schema.mjs';
import {MUTATION_BUDGET_DB_PATH,MUTATION_EXPERIMENT_ID,MUTATION_RUNS_ROOT,
  runMutationPytestInDocker,validateExecutionOptions,reserveExperiment,lockedPytestRunner} from '../harness/18_mutation_eval.mjs';
import {evidence,verifyBundle40} from '../harness/18e_bundle_40.mjs';

const options={experimentId:MUTATION_EXPERIMENT_ID,rootDir:ROOT_DIR,
  outputDir:path.join(MUTATION_RUNS_ROOT,MUTATION_EXPERIMENT_ID),budgetDbPath:MUTATION_BUDGET_DB_PATH,
  perRunCapUsd:limits.PER_RUN_CAP_USD,globalCapUsd:limits.GLOBAL_CAP_USD,callTurnImpl:null,
  runPytestImpl:runMutationPytestInDocker,enforceMutantFloor:true};

test('registered inputs have exactly 40 distinct mutants in five slots',()=>{
  const {manifest}=evidence();
  assert.equal(manifest.modules.length,5);
  assert.equal(new Set(manifest.modules.flatMap(m=>m.mutants.map(x=>x.mutantId))).size,40);
  const result=verifyBundle40();
  if(fs.existsSync('evals/mutation_v1/new_selection/bundle_lock.json')){
    assert.ok(result.ok,result.errors.join('; '));
    assert.deepEqual(result.manifest,manifest);
  }else assert.equal(result.ok,false);
});

test('execution options cannot create another budget or bypass the registered runner',()=>{
  validateExecutionOptions(options);
  for(const override of [{experimentId:'other'},{outputDir:'other'},{budgetDbPath:'other'},
    {rootDir:'other'},{perRunCapUsd:0.1},{globalCapUsd:1},{callTurnImpl:()=>{}},
    {runPytestImpl:()=>{}},{enforceMutantFloor:false}]){
    assert.throws(()=>validateExecutionOptions({...options,...override}),/differ/);
  }
});

test('a partial run permanently consumes the one-shot reservation',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mutation-reserve-'));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
  const output=path.join(root,'runs','trial'),db=path.join(root,'budget.sqlite');
  reserveExperiment(output,db);
  assert.throws(()=>reserveExperiment(output,db),/already started/);
  fs.writeFileSync(db,'aborted');
  assert.throws(()=>reserveExperiment(path.join(root,'other'),db),/already started/);
});

test('the native image sees the authoring suite and the registered existing test',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'mutation-native-'));
  t.after(()=>fs.rmSync(root,{force:true,recursive:true}));
  const mod=JSON.parse(fs.readFileSync('evals/mutation_v1/new_selection/calibration_inputs.json')).modules[3];
  const suite='tests/test_agent_suite.py';
  fs.mkdirSync(path.join(root,'tests'));
  fs.writeFileSync(path.join(root,suite),'def test_probe():\n    assert True\n');
  for(const target of [suite,mod.existingPytestTarget]){
    const run=lockedPytestRunner(mod,{workspaceDir:root,dockerImage:mod.dockerImage,target,timeoutMs:30000});
    assert.equal(run.exitCode,0);
    assert.equal(run.collectedNodeIds.length,target===suite?1:mod.baseline.length);
  }
});
