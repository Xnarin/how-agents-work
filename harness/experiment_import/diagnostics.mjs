import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {runMutationPytestInDocker,lockedPytestRunner} from '../experiment_6144/runner.mjs';
import {verifyExperiment} from '../experiment_6144/lock.mjs';
import {validateTestSuiteStaticIntegrity} from '../../evals/mutation_v1/scoring_rules.mjs';

import {imports} from './guidance.mjs';
const base='evals/mutation_v1/experiment_import/';
const history='evals/mutation_v1/runs/mutation_v1_40_6144_1/primary/';
const suite='tests/test_agent_suite.py';
const hash=data=>createHash('sha256').update(data).digest('hex');
const digest=file=>hash(fs.readFileSync(file));
const write=(file,value)=>fs.writeFileSync(file,JSON.stringify(value,null,2)+'\n',{flag:'wx'});
export function diagnosticCopy(text){
  const importLine='import importlib.util';
  const roots=/ROOT = Path\(__file__\)\.resolve\(\)\.parents\[1\]\r?\nMODULE_PATH = ROOT \/ "tools" \/ "arxiv_fetch.py"\r?\n/;
  const loader=/def load_module\(\):\r?\n(?:    [^\r\n]+\r?\n)*?    return mod/;
  assert.equal(text.split(importLine).length,2);
  assert.match(text,roots);
  assert.match(text,loader);
  return text.replace(importLine,imports.M1).replace(roots,'').replace(loader,'def load_module():\n    return mod');
}

function run(mod,workspace,mutation){
  const options={dockerImage:mod.dockerImage,workspaceDir:workspace,target:suite,timeoutMs:30000,
    extraPytestArgs:[...mod.extraPytestArgs,'-s'],
    fileOverlays:mutation?[{hostPath:path.resolve(mutation.mutatedSourcePath),containerPath:'/work/'+mod.targetModulePath}]:[]};
  return mod.native?lockedPytestRunner(mod,options):runMutationPytestInDocker(options);
}

async function main(){
  const verified=verifyExperiment();
  assert.ok(verified.ok,verified.errors.join('; '));
  const dest=base+'diagnostics.json';
  assert.ok(!fs.existsSync(dest)&&!fs.existsSync(dest+'.partial'));
  const result=process.argv.includes('--resume')?JSON.parse(fs.readFileSync(base+'diagnostics_preliminary.json')):
    {scope:'Diagnostic only. No scoring or experiment runs.',imports,modules:[],copies:[]};
  assert.deepEqual(result.imports,imports);
  for(const mod of verified.manifest.modules){
    if(result.modules.some(m=>m.slotId===mod.slotId))continue;
    const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'import-diagnostic-'));
    try{
      if(!mod.native)fs.cpSync(mod.t0Dir,workspace,{recursive:true,filter:file=>path.basename(file)!=='.git'});
      fs.mkdirSync(path.join(workspace,'tests'),{recursive:true});
      const file=path.join(workspace,suite);
      const probe=imports[mod.slotId]+'\nimport hashlib, pathlib, json\n\ndef test_loaded_module():\n    path = pathlib.Path(mod.__file__).resolve()\n    print("LOADED:"+json.dumps({"path":str(path),"hash":hashlib.sha256(path.read_bytes()).hexdigest()}))\n';
      fs.writeFileSync(file,probe);
      const records=[];
      for(const mutation of [null,...mod.mutants]){
        const actual=run(mod,workspace,mutation);
        assert.equal(actual.exitCode,0,actual.output);
        assert.equal(actual.timedOut,false);
        const loaded=JSON.parse(actual.output.split('\n').find(line=>line.startsWith('LOADED:')).slice(7));
        const expected=mutation?mutation.sourceSha256:digest(path.join(mod.t0Dir,mod.targetModulePath));
        assert.equal(loaded.path,'/work/'+mod.targetModulePath);
        assert.equal(loaded.hash,expected);
        records.push({mutantId:mutation?.mutantId??null,expected,loaded,actual});
      }
      result.modules.push({slotId:mod.slotId,imageId:mod.imageId,probeSha256:hash(probe),records});
      console.log(mod.slotId,records.length);
      if(mod.slotId==='M1')for(const arm of ['A','G','S']){
        const original=history+'M1_'+arm+'/test_agent_suite.py';
        const source=fs.readFileSync(original,'utf8');
        const copy=diagnosticCopy(source);
        const dest=base+'diagnostic_M1_'+arm+'.py';
        fs.writeFileSync(dest,copy,{flag:'wx'});
        fs.writeFileSync(file,copy);
        const actual=run(mod,workspace,null);
        result.copies.push({arm,originalSha256:hash(source),copySha256:hash(copy),
          originalStatic:validateTestSuiteStaticIntegrity(source),copyStatic:validateTestSuiteStaticIntegrity(copy),actual});
        console.log('diagnosis',arm,actual.exitCode,actual.collectedNodeIds.length);
      }
      fs.writeFileSync(dest+'.partial',JSON.stringify(result,null,2)+'\n');
    }finally{fs.rmSync(workspace,{recursive:true,force:true});}
  }
  assert.equal(result.modules.flatMap(m=>m.records).length,45);
  write(dest,result);
  fs.unlinkSync(dest+'.partial');
}
if(process.argv[1]&&path.resolve(process.argv[1])===path.resolve('harness/experiment_import/diagnostics.mjs'))await main();
