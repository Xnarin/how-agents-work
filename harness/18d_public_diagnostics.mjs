import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {randomUUID,createHash} from 'node:crypto';
import {enumerateModuleMutantsViaDocker,buildShuffledStrataPools} from './18b_generate_mutants.mjs';

const root='evals/mutation_v1';
const read = file => JSON.parse(fs.readFileSync(file));
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const manifest=read(root+'/manifest.json');
const spec=read(root+'/mutant_generation_spec.json');
const dir=root+'/repair_evidence';
const audit=read(dir+'/selection_recheck.json');
const output=dir+'/public_diagnostics.json';
const probe=path.resolve('harness/18d_public_probes.py');
const evidence={scope:'Supplementary public API diagnostics only. Not a substitute for 30-second registered test decisions.',
  probeHash:hash(fs.readFileSync(probe)),selectionHash:hash(fs.readFileSync(dir+'/selection_recheck.json')),modules:[]};
assert.ok(!fs.existsSync(output) && !fs.existsSync(output+'.partial'),'Evidence already exists');
function run(mod,source) {
  const name='gitself-diagnostic-'+randomUUID();
  const workspace=fs.mkdtempSync(path.join(os.tmpdir(),'diagnostic-'));
  try {
    const file=path.join(workspace,'source.py');
    fs.writeFileSync(file,source);
    const args=['run','--rm','--pull=never','--network=none','--name',name,'--read-only',
      '--tmpfs','/tmp:rw,size=128m','-e','PYTHONDONTWRITEBYTECODE=1','-e','HOME=/tmp','-e','PYTHONPATH=/repo:/repo/src',
      '-v',path.resolve(mod.t0Dir)+':/repo:ro','-v',file+':/repo/'+mod.targetModulePath+':ro',
      '-v',probe+':/tmp/probe.py:ro','-w','/repo',mod.dockerImage,'python','/tmp/probe.py',mod.slotId];
    const result=spawnSync('docker',args,{encoding:'utf8',timeout:mod.slotId==='M2'?15000:30000});
    const timedOut=result.error?.code==='ETIMEDOUT';
    if (result.error) {
      const cleanup=spawnSync('docker',['rm','-f',name],{encoding:'utf8',timeout:10000});
      if (cleanup.status!==0 && !cleanup.stderr?.includes('No such container: '+name)) throw Error('Cleanup failed '+name);
    }
    const observations=result.stdout.trim().split(/\r?\n/).filter(Boolean).map(JSON.parse);
    if ((!timedOut&&result.status!==0)||!observations.length) throw Error(result.stderr || String(result.error));
    return {timedOut,exitCode:result.status,observations};
  } finally {
    fs.rmSync(workspace,{force:true,recursive:true});
  }
}
for (const mod of manifest.modules.slice(1)) {
  const candidates=enumerateModuleMutantsViaDocker({...mod,t0DirAbs:path.resolve(mod.t0Dir),
    targetModuleRelPath:mod.targetModulePath,includeStratum2a:mod.domainCoveredByS});
  const pools=buildShuffledStrataPools({slotId:mod.slotId,candidates,seedPrefix:spec.basePrngSeedPrefix});
  const clean=run(mod,fs.readFileSync(path.join(mod.t0Dir,mod.targetModulePath)));
  assert.equal(clean.exitCode,0);
  const details={slotId:mod.slotId,clean,probes:[]};
  evidence.modules.push(details);
  for (const row of audit.replays.filter(r=>r.slotId===mod.slotId&&r.classification!=='TEST_FAILURE')) {
    const c=pools[row.stratum].items[row.shuffleRank-1];
    assert.equal(row.normalizedDiffHash,c.normalizedDiffHash);
    assert.equal(row.mutatedSourceSha256,hash(c.mutatedSource));
    const result=run(mod,c.mutatedSource);
    const same=JSON.stringify(result.observations)===JSON.stringify(clean.observations);
    details.probes.push({candidateKey:row.candidateKey,shuffleRank:row.shuffleRank,stratum:row.stratum,
      sourceSha256:row.mutatedSourceSha256,originalSnippet:c.originalSnippet,mutatedSnippet:c.mutatedSnippet,
      same,result});
    console.log(mod.slotId,row.stratum,row.shuffleRank,same,result.timedOut);
    fs.writeFileSync(output+'.partial',JSON.stringify(evidence,null,2)+'\n');
  }
  if (mod.slotId==='M3') {
    const m=mod.mutants.find(m=>m.mutantId==='M3-04');
    const source=fs.readFileSync(m.mutatedSourcePath);
    details.registered={mutantId:m.mutantId,sourceSha256:hash(source),result:run(mod,source)};
  }
}
assert.equal(evidence.modules.flatMap(m=>m.probes).length,23);
fs.writeFileSync(output,JSON.stringify(evidence,null,2)+'\n',{flag:'wx'});
fs.unlinkSync(output+'.partial');
