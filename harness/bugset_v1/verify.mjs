// Usage: node harness/bugset_v1/verify.mjs dev [limit]. Resumable. Holdout prints counts only.
import fs from 'node:fs';
import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {sha} from './collect.mjs';

const [split,limit]=process.argv.slice(2);
if(!['dev','holdout'].includes(split))throw new Error('split: dev | holdout');
const dir='evals/bugset_v1/',out=dir+split+'_verification.jsonl',IMAGE='gitself-bugset:py312',PARALLEL=1,MIN_FREE_GB=5;
const read=file=>fs.existsSync(file)?fs.readFileSync(file,'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line)):[];
const freeGb=()=>{const s=fs.statfsSync('C:/');return s.bavail*s.bsize/2**30;};
const docker=(args,timeout=60_000)=>new Promise(resolve=>execFile('docker',args,{timeout,maxBuffer:32<<20},(error,stdout,stderr)=>resolve({ok:!error,stdout,stderr:String(stderr||error||'')})));
const parse=r=>{const line=r.stdout.split('\n').findLast(l=>l.startsWith('RESULT '));return line?JSON.parse(line.slice(7)):{status:'RUNNER_FAILED',detail:r.stderr.slice(-300)};};

async function verify(bug){
  const name='gitself-bug-'+randomUUID().slice(0,8),started=Date.now();
  const arg=JSON.stringify({repo:bug.repo,fixCommit:bug.fixCommit,sourceFile:bug.sourceFile,testFiles:bug.testFiles});
  try{
    const up=await docker(['run','-d','--name',name,'-e','UV_LINK_MODE=hardlink','--memory=4g','--memory-swap=4g','--cpus=6','--tmpfs=/ram:exec,size=2500m','--pids-limit=1024','--security-opt=no-new-privileges',IMAGE,'sleep','1800']);
    if(!up.ok)return {status:'RUNNER_FAILED',detail:up.stderr.slice(-300)};
    await docker(['cp','harness/bugset_v1/in_container.py',name+':/run.py']);
    let result=parse(await docker(['exec',name,'python','/run.py','prepare',arg],900_000));
    if(result.status==='PREPARED'){
      const cut=await docker(['network','disconnect','bridge',name]);
      if(!cut.ok)return {status:'RUNNER_FAILED',detail:'network not cut'};
      result=parse(await docker(['exec',name,'python','/run.py','check',arg],800_000));
    }
    return {...result,seconds:Math.round((Date.now()-started)/1000)};
  }finally{await docker(['rm','-f',name],120_000);}
}

const done=new Set(read(out).map(r=>r.id));
const todo=read(dir+split+'_strict.jsonl').sort((a,b)=>sha('verify:'+a.id)<sha('verify:'+b.id)?-1:1).filter(b=>!done.has(b.id)).slice(0,Number(limit)||Infinity);
let stopped=false;
await Promise.all(Array.from({length:PARALLEL},async()=>{
  while(todo.length&&!stopped){
    if(freeGb()<MIN_FREE_GB){stopped=true;console.log('STOPPED: free disk below '+MIN_FREE_GB+' GB');break;}
    const bug=todo.shift(),result=await verify(bug);
    if(result.status==='RUNNER_FAILED'){stopped=true;console.log('STOPPED: runner failure',split==='dev'?result.detail:'');break;}
    fs.appendFileSync(out,JSON.stringify({id:bug.id,category:bug.category,...result})+'\n');
    if(split==='dev')console.log(result.status,result.seconds+'s',bug.id,result.detectingCount??'',(result.detail||'').replace(/\s+/g,' ').slice(-160));
  }
}));
const counts={};for(const r of read(out))counts[r.status]=(counts[r.status]||0)+1;
console.log(JSON.stringify({split,stopped,counts,freeGb:Number(freeGb().toFixed(1))}));
