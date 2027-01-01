import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {authorPrompt,imports} from '../harness/experiment_import/guidance.mjs';
import {simulate,EXPERIMENT_ID} from '../harness/experiment_import/simulate.mjs';
import {evidence,verifyImportExperiment} from '../harness/experiment_import/lock.mjs';
import {createTestAuthoringToolExecutor,scoreMutationSuite,MUTATION_EXPERIMENT_ID} from '../harness/experiment_import/runner.mjs';
import {validateTestSuiteStaticIntegrity} from '../evals/mutation_v1/scoring_rules.mjs';
import {buildMutationUserPrompt} from '../evals/mutation_v1/tools_schema.mjs';

const base='evals/mutation_v1/experiment_import/';
const manifest=JSON.parse(fs.readFileSync('evals/mutation_v1/new_selection/registration.json')).manifest;
const suite='tests/test_agent_suite.py';

test('the same direct import guidance is shared by all arms and reveals no hidden answers',()=>{
  for(const mod of manifest.modules){
    const prompt=authorPrompt(mod);
    assert.ok(prompt.startsWith(buildMutationUserPrompt(mod)));
    assert.ok(prompt.includes(imports[mod.slotId]));
    assert.ok(prompt.includes('invalidate the suite'));
    assert.doesNotMatch(prompt,/witness|mutant|stratum|diagnostic|\.cache|\.jsonl/i);
    for(const arm of ['A','G','S'])assert.equal(authorPrompt({...mod,arm}),prompt);
    assert.ok(validateTestSuiteStaticIntegrity(imports[mod.slotId]+'\n\ndef test_ok():\n    assert mod is not None\n').ok);
  }
});

test('forbidden source, hashing and loader patterns still invalidate the whole suite before Docker',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'import-check-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.mkdirSync(path.join(root,'t0'));
  const mod={...manifest.modules[0],t0Dir:'t0'};
  for(const forbidden of ['import importlib.util','x = __file__','x = mod.__spec__','import hashlib',
    'import inspect','x = mod.search.__code__','open("tools/arxiv_fetch.py")','import ast','eval("1")']){
    const source=imports.M1+'\n'+forbidden+'\n\ndef test_ok():\n    assert True\n';
    assert.equal(validateTestSuiteStaticIntegrity(source).ok,false);
    let calls=0;
    const result=scoreMutationSuite({moduleMeta:mod,suiteSourceText:source,rootDir:root,runPytestImpl:()=>{calls++;}});
    assert.equal(result.cleanSuiteValid,false);
    assert.equal(calls,0);
  }
});

test('write and edit identify the exact violations and allow a clean repair',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'import-tools-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const tools=createTestAuthoringToolExecutor({workspaceDir:root,dockerImage:'fixture'});
  const bad='import importlib.util\n\ndef test_ok():\n    assert True\n';
  assert.match(tools.execute('write_file',{path:suite,content:bad}).content,/static_warnings=.*fix before scoring/);
  assert.match(tools.execute('edit_file',{path:suite,old_str:'import importlib.util',new_str:'x = __file__'}).content,/FORBIDDEN_DUNDER_FILE_OR_SPEC/);
  assert.match(tools.execute('edit_file',{path:suite,old_str:'x = __file__',new_str:imports.M1}).content,/static_integrity=OK/);
  assert.equal(fs.readFileSync(path.join(root,suite),'utf8'),bad.replace('import importlib.util',imports.M1));
});

test('the replay charges the new prompt and all observed warnings with the old limits',()=>{
  const replay=simulate();
  assert.deepEqual(replay,JSON.parse(fs.readFileSync(base+'simulation.json')));
  assert.equal(replay.rows.length,32);
  assert.equal(replay.estimate,0.780551);
  assert.equal(replay.projection,5.6200);
  assert.equal(replay.firstFailure.length,0);
  assert.equal(replay.skipped[0].canReserve,false);
  assert.equal(replay.rows.find(r=>r.arm==='G'&&r.turn===10).warnings,3);
  assert.equal(MUTATION_EXPERIMENT_ID,EXPERIMENT_ID);
});

test('the new registration binds all diagnostic evidence and the previous 40-mutant lock',()=>{
  const {settings}=evidence();
  assert.equal(settings.mutantCount,40);
  assert.equal(settings.authorPrompts.length,5);
  const verified=verifyImportExperiment();
  if(fs.existsSync(base+'bundle_lock.json'))assert.ok(verified.ok,verified.errors.join('; '));
  else assert.equal(verified.ok,false);
});
