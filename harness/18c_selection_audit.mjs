import {pathToFileURL} from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {randomUUID,createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {enumerateModuleMutantsViaDocker,buildShuffledStrataPools,checkMutantDuplicate} from './18b_generate_mutants.mjs';

const dir='evals/mutation_v1';
const read=file=>fs.readFileSync(file,'utf8').replace(/\r\n/g,'\n');
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const driver = `
import json, os, shutil, subprocess, sys, tempfile
target, test = sys.argv[1:]
shutil.copytree('/source', '/tmp/t0', ignore=shutil.ignore_patterns('.git'))
for item in json.load(open('/inputs/rows.json')):
    with tempfile.TemporaryDirectory() as work:
        repo = work + '/repo'
        shutil.copytree('/tmp/t0', repo)
        shutil.copyfile('/inputs/' + item['file'], os.path.join(repo, target))
        env = dict(os.environ, HOME=work, PYTHONPATH=repo + ':' + repo + '/src')
        process = subprocess.Popen(['pytest', '-q', '-o', 'cache_dir='+work+'/pc', test],
            cwd=repo, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
        try:
            output = process.communicate(timeout=30)[0]
            error = None
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, 9)
            output = process.communicate()[0]
            error = 'ETIMEDOUT'
        print(json.dumps(dict(exitCode=process.returncode, error=error,
            tail=output.decode(errors='replace').strip().splitlines()[-4:])), flush=True)
`;

export function replay(module, inputs, output) {
  const name = 'gitself-selection-' + randomUUID();
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'selection-'));
  let outputFd;
  try {
    const index = inputs.map(({candidate}, i) => {
      fs.writeFileSync(path.join(workspace, String(i)), candidate.mutatedSource);
      return {file:String(i)};
    });
    fs.writeFileSync(path.join(workspace, 'rows.json'), JSON.stringify(index));
    fs.writeFileSync(path.join(workspace, 'driver.py'), driver);
    outputFd = fs.openSync(output,'w');
    const result = spawnSync('docker', ['run','--name',name,'--rm','--pull=never','--network=none',
      '-v',path.resolve(module.t0Dir)+':/source:ro','-v',workspace+':/inputs:ro',
      '--tmpfs','/tmp:rw,size=512m',module.dockerImage,'python','/inputs/driver.py',
      module.targetModulePath,module.existingPytestTarget],
      {stdio:['ignore',outputFd,'inherit'],timeout:inputs.length*35000+90000});
    if(result.error) {
      const cleanup = spawnSync('docker',['rm','-f',name],{encoding:'utf8'});
      if(cleanup.status!==0 && !cleanup.stderr?.includes('No such container')) throw new Error('Cleanup failed '+name);
    }
    if(result.status!==0) throw new Error('Replay failed '+name);
    return read(output).trim().split('\n').map(line=>JSON.parse(line));
  } finally {
    if (outputFd !== undefined) fs.closeSync(outputFd);
    fs.rmSync(workspace,{recursive:true,force:true});
  }
}

const destination = dir+'/.cache/selection-'+randomUUID()+'.jsonl';
function run() {
  const enumerateOnly=process.argv.includes("--enumerate-only");
  const replaySlot=process.argv.find(value=>/^--slot=M[1-5]$/.test(value))?.slice(7);
  const original=replaySlot ? read(dir+'/mutant_selection_log.jsonl').trim().split('\n').map(line=>JSON.parse(line)) : null;
  const spec=JSON.parse(read(dir+"/mutant_generation_spec.json"));
  const manifest=JSON.parse(read(dir+"/manifest.json"));
  const rows = [];
  for(const module of manifest.modules) {
    const pending = [];
    const {slotId,t0Dir,targetModulePath,existingPytestTarget}=module;
    const candidates=enumerateModuleMutantsViaDocker({...module,t0DirAbs:path.resolve(t0Dir),
      targetModuleRelPath:targetModulePath,includeStratum2a:module.domainCoveredByS});
    const pools=buildShuffledStrataPools({slotId,candidates,seedPrefix:spec.basePrngSeedPrefix});
    const accepted=[];
    for(const stratum of new Set(module.mutants.map(mutant=>mutant.stratum))) {
      const pool=pools[stratum];
      const chosen=module.mutants.filter(mutant=>mutant.stratum===stratum);
      const lastRank=Math.max(...chosen.map(mutant=>mutant.shuffleRank));
      for(let shuffleRank=1;shuffleRank<=lastRank;shuffleRank++) {
        const candidate=pool.items[shuffleRank-1];
        const mutant=chosen.find(item=>item.shuffleRank===shuffleRank);
        const {candidateKey,normalizedDiffHash,stmtStartLine,stmtEndLine}=candidate;
        const duplicate=checkMutantDuplicate(candidate,accepted);
        if(mutant) {
          if(duplicate.duplicate||mutant.candidateKey!==candidateKey||mutant.normalizedDiffHash!==normalizedDiffHash||
            read(mutant.mutatedSourcePath)!==candidate.mutatedSource) throw new Error(mutant.mutantId);
          accepted.push(mutant);
        }
        const row={slotId,stratum,shuffleRank,candidateKey,normalizedDiffHash,stmtStartLine,stmtEndLine,
          poolSize:pool.items.length,seed:pool.seedString,mutantId:mutant?.mutantId??null,
          historicalDecision:mutant?'MANIFEST_SELECTED':'UNKNOWN',duplicate:duplicate.reason??null,
          targetSha256:hash(path.join(t0Dir,targetModulePath)),testSha256:hash(path.join(t0Dir,existingPytestTarget)),
          replay:null};
        rows.push(row);
        if(!duplicate.duplicate && !mutant) pending.push({row,candidate});
      }
    }
    if(enumerateOnly) continue;
    if(replaySlot && slotId!==replaySlot) {
      for(const {row} of pending) {
        const prior=original.find(item=>item.slotId===slotId && item.stratum===row.stratum && item.shuffleRank===row.shuffleRank);
        if(!prior || prior.normalizedDiffHash!==row.normalizedDiffHash || prior.testSha256!==row.testSha256 ||
          prior.targetSha256!==row.targetSha256) throw new Error('Missing original replay '+slotId);
        row.replay=prior.replay;
      }
      continue;
    }
    const results = replay(module,pending,destination+'.'+slotId);
    if(results.length!==pending.length) throw new Error('Incomplete replay '+slotId);
    pending.forEach(({row},i)=>{row.replay=results[i]});
    fs.writeFileSync(destination+'.partial',rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
  }
  if(enumerateOnly) {
    console.log(fingerprint(rows));
  } else {
    const audit = validateSelection(rows,manifest,spec);
    fs.renameSync(destination+'.partial',destination);
    console.log({destination,...audit});
  }
}

// Pin the ordered AST metadata independently from the mutable replay results.
function fingerprint(rows) {
  const records = rows.map(row=>[row.slotId,row.stratum,row.shuffleRank,row.poolSize,
    row.candidateKey,row.normalizedDiffHash,row.stmtStartLine,row.stmtEndLine]);
  return createHash('sha256').update(JSON.stringify(records)).digest('hex');
}

export function validateSelection(rows, manifest, spec, rootDir=process.cwd()) {
  manifest ??= JSON.parse(read(path.join(rootDir,dir,'manifest.json')));
  spec ??= JSON.parse(read(path.join(rootDir,dir,'mutant_generation_spec.json')));
  let count = 0;
  let selected = 0;
  let unresolved = 0;
  const spanMismatches = [];
  for (const module of manifest.modules) {
    const {slotId,t0Dir,targetModulePath,existingPytestTarget} = module;
    const targetSha256 = hash(path.join(rootDir,t0Dir,targetModulePath));
    const testSha256 = hash(path.join(rootDir,t0Dir,existingPytestTarget));
    const accepted = [];
    for (const stratum of new Set(module.mutants.map(item=>item.stratum))) {
      const chosen = module.mutants.filter(item=>item.stratum===stratum);
      const lastRank = Math.max(...chosen.map(item=>item.shuffleRank));
      const poolSize = rows[count]?.poolSize;
      for (let rank=1;rank<=lastRank;rank++) {
        const row = rows[count++];
        const mutant = chosen.find(item=>item.shuffleRank===rank);
        const seed = spec.basePrngSeedPrefix+':'+slotId+':'+stratum;
        if (!row || row.slotId!==slotId || row.stratum!==stratum || row.shuffleRank!==rank ||
            row.seed!==seed || !Number.isInteger(poolSize) || poolSize<lastRank || row.poolSize!==poolSize ||
            row.targetSha256!==targetSha256 || row.testSha256!==testSha256 ||
            !row.candidateKey?.startsWith(stratum+':') || !/^[a-f0-9]{64}$/.test(row.normalizedDiffHash) ||
            row.mutantId!==(mutant?.mutantId??null) ||
            row.historicalDecision!==(mutant?'MANIFEST_SELECTED':'UNKNOWN')) {
          throw new Error('Invalid selection row '+count);
        }
        const duplicate = checkMutantDuplicate(row,accepted).reason??null;
        if (row.duplicate!==duplicate || ((mutant||duplicate) && row.replay!==null)) {
          throw new Error('Inconsistent replay '+count);
        }
        if (mutant) {
          if (duplicate || ['candidateKey','normalizedDiffHash']
              .some(field=>mutant[field]!==row[field])) throw new Error(mutant.mutantId);
          if (['stmtStartLine','stmtEndLine'].some(field=>mutant[field]!==row[field])) {
            spanMismatches.push({mutantId:mutant.mutantId, manifest:[mutant.stmtStartLine,mutant.stmtEndLine],
              ast:[row.stmtStartLine,row.stmtEndLine]});
            unresolved++;
          }
          accepted.push(mutant);
          selected++;
        } else if (!duplicate) {
          if (!Array.isArray(row.replay?.tail)) throw new Error('Missing replay '+count);
          if (row.replay.error!==null || row.replay.exitCode!==1 ||
              !row.replay.tail.some(line=>/\b[1-9]\d* failed\b/.test(line.replace(/\x1b\[[0-9;]*m/g,'')))) unresolved++;
        }
      }
    }
  }
  if (rows.length!==count) throw new Error('Unexpected selection rows');
  if (fingerprint(rows)!=='8d8b553718bc3b85bfe02f481a323f72ba056e44dc016d4e03c7c427184a7cbe') throw new Error('Candidate enumeration mismatch');
  return {unresolved, selected, spanMismatches};
}

if (process.argv[1] && import.meta.url===pathToFileURL(path.resolve(process.argv[1])).href) run();
