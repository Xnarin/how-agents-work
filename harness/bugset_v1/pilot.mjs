// Pilot on dev `check` bugs: does skill v2 (S) catch more real bugs than an equally upgraded generic skill (G)?
//   node harness/bugset_v1/pilot.mjs --control [n]   $0: scores the fix's own tests (should catch) and a dummy (should not)
//   node harness/bugset_v1/pilot.mjs --live [A]      paid; `A` adds the no-skill arm on the same bugs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {spawnSync} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {loadDotEnv,ROOT_DIR} from '../lib/env.mjs';
import {BudgetError,SqliteBudgetGuard} from '../lib/budget.mjs';
import {callAnthropicAgentTurn} from '../recovery_40/agent_llm.mjs';
import {InfraError,PYTEST_OUTCOME_RUNNER_PY,clampOutputBytes} from '../17_multiturn_poc.mjs';
import {evaluateCleanSuiteValidity,evaluateMutantKill} from '../../evals/mutation_v1/scoring_rules.mjs';
import {createTestAuthoringToolExecutor} from '../experiment_open/runner.mjs';
import {MUTATION_V1_CONSTANTS as limits,AGENT_TOOL_SCHEMAS,MAX_TOKENS,buildMutationSystemPrompt} from '../experiment_open/limits.mjs';
import {sha} from './collect.mjs';

export const PILOT=Object.freeze({id:'bugset_v1_pilot_1',arms:['G','S'],perRunUsd:2,globalUsd:30,cleanMs:60_000,runMs:90_000});
// Titles of these were visible when skill v2 was written and its recipes resemble them: never score them.
export const SEEN=new Set(['NPC-Worldwide/npcpy#482','MervinPraison/PraisonAI#8903','dynamiq-ai/dynamiq#1146','inclusionAI/AntOmniEvo#62','inclusionAI/AntOmniEvo#24','Eigenwise/atomic-agents#565']);
// pytest 9 reports a failed subTest and then `passed` for its parent; keep the failure.
const RECORD='entry[report.when] = report.outcome';
export const RUNNER=PYTEST_OUTCOME_RUNNER_PY.replace(RECORD,'entry[report.when] = "failed" if entry[report.when] == "failed" else report.outcome');
if(RUNNER===PYTEST_OUTCOME_RUNNER_PY)throw new Error('runner patch did not apply');
// txtai's own test hangs offline, so its bug is not confirmed detectable here.
export const UNCONFIRMED=new Set(['neuml/txtai#1220']);
const dir='evals/bugset_v1/',SUITE=limits.AGENT_TEST_FILE_PATH,IMAGE='gitself-bugset:py312';
const skill=arm=>fs.readFileSync(dir+'skills/'+(arm==='S'?'domain':'generic')+'_v2.md','utf8').replaceAll('\r\n','\n').trim();
export const systemPrompt=arm=>buildMutationSystemPrompt('A').replace('clean runtime <= 15s','clean runtime <= 60s')+(arm==='A'?'':'\n\n---\n\n'+skill(arm));
export function userPrompt(stage){
  return ['# Regression Test Request','',
    '- Target module: `'+stage.source+'`',
    '- Focus area (recently changed code): '+(stage.focus.length?stage.focus.map(f=>'`'+f+'`').join(', '):'module-level code'),
    '- Existing tests to learn from: '+(stage.existingTests.length?stage.existingTests.map(f=>'`'+f+'`').join(', '):'find them with search_code'),'',
    'Write regression tests that would catch realistic defects in the observable behavior of the focus area that existing tests miss.','',
    '- Python 3.12 + pytest in an offline container. Import the module normally. Write only `'+SUITE+'`; everything else is read-only.',
    '- Budget: <= 24576 bytes, <= '+limits.MAX_TEST_FUNCTIONS+' test functions, <= '+limits.MAX_COLLECTED_TEST_NODES+' collected cases, clean runtime <= 60s, max '+limits.MAX_TURNS+' turns, max '+limits.MAX_TEST_RUNS+' run_tests calls.',
    '- Do not inspect source text, bytecode or file hashes, and do not use subprocess, eval, exec, __file__ or importlib.util: they invalidate the suite. Fix all static_warnings.',
    '- 100% of your tests must pass on the current code before you stop.'].join('\n');
}

const docker=(args,{input,timeout=60_000}={})=>{
  const r=spawnSync('docker',args,{input,timeout,maxBuffer:128<<20,windowsHide:true});
  return {code:r.status,timedOut:r.error?.code==='ETIMEDOUT',out:r.stdout??Buffer.alloc(0),err:String(r.stderr??'')};
};
const must=(r,what)=>{if(r.code!==0)throw new InfraError(what+': '+r.err.slice(-300));return r;};
const result=r=>{const line=r.out.toString().split('\n').findLast(l=>l.startsWith('RESULT '));if(!line)throw new InfraError('no result: '+r.err.slice(-300));return JSON.parse(line.slice(7));};

/** One throwaway container per bug, offline once dependencies are installed. */
export function openBug(bug){
  const name='gitself-bug-'+randomUUID().slice(0,8);
  const arg=JSON.stringify({repo:bug.repo,fixCommit:bug.fixCommit,sourceFile:bug.sourceFile,testFiles:bug.testFiles});
  const close=()=>docker(['rm','-f',name],{timeout:120_000});
  try{
    must(docker(['run','-d','--name',name,'-e','UV_LINK_MODE=hardlink','--memory=4g','--memory-swap=4g','--cpus=6','--tmpfs=/ram:exec,size=2500m','--pids-limit=1024','--security-opt=no-new-privileges',IMAGE,'sleep','10800']),'start');
    must(docker(['cp','harness/bugset_v1/in_container.py',name+':/run.py']),'copy');
    const prepared=result(docker(['exec',name,'python','/run.py','prepare',arg],{timeout:1_200_000}));
    if(prepared.status!=='PREPARED')throw new InfraError('prepare: '+prepared.status);
    // Own tests are read before staging removes them; used only by --control.
    const own=bug.testFiles.filter(f=>f.endsWith('.py')&&!/(^|\/)(conftest|__init__)\.py$/.test(f)).map(f=>({path:f,text:must(docker(['exec',name,'cat','/ram/work/'+f]),'read').out.toString()}));
    const raw=docker(['exec',name,'python','/run.py','stage',arg],{timeout:300_000}),stage=result(raw);
    if(stage.status!=='STAGED')throw new InfraError('stage: '+stage.status);
    const buggy=Buffer.from(raw.out.toString().split('\n').find(l=>l.startsWith('BUGGY ')).slice(6),'base64');
    must(docker(['network','disconnect','bridge',name]),'disconnect');
    must(docker(['exec','-i',name,'sh','-c','cat > /ram/runner.py'],{input:RUNNER}),'runner');
    const tar=must(docker(['exec',name,'cat','/ram/ws.tar']),'workspace').out;
    const fixed=must(docker(['exec',name,'cat',stage.project+'/'+stage.source]),'fixed').out;
    const put=(file,data)=>must(docker(['exec','-i',name,'sh','-c','mkdir -p "$(dirname "$1")" && cat > "$1"','sh',file],{input:data}),'write');
    const reset=()=>must(docker(['exec',name,'sh','-c','rm -rf "$1" && cp -a /ram/orig "$1"','sh',stage.project]),'reset');
    const run=({target=SUITE,kExpr=null})=>{
      docker(['exec',name,'rm','-f','/ram/tmp/out.json']);
      const started=Date.now();
      const r=docker(['exec','-w',stage.project,'-e','PYTHONPATH='+stage.project+':/ram/work','-e','HOME=/ram/tmp','-e','TMPDIR=/ram/tmp',name,
        'timeout','-k','5',String(PILOT.runMs/1000),'/ram/venv/bin/python','/ram/runner.py','/ram/tmp/out.json','-q','--tb=short','-p','no:cacheprovider','-o','addopts=',
        '-W','ignore::pytest.PytestDeprecationWarning',...(kExpr?['-k',kExpr]:[]),target],{timeout:PILOT.runMs+30_000});
      const base={exitCode:r.code??1,timedOut:r.code===124||r.code===137||r.timedOut,infraError:null,durationMs:Date.now()-started,
        output:clampOutputBytes((r.out.toString()+'\n'+r.err).trim(),limits.MAX_TEST_OUTPUT_BYTES),collectedNodeIds:[],collectionErrors:[],outcomes:[]};
      if(base.timedOut)return base;
      const report=docker(['exec',name,'cat','/ram/tmp/out.json']);
      if(report.code!==0)return {...base,infraError:'missing pytest report: '+base.output.slice(-300)};
      return {...base,...JSON.parse(report.out)};
    };
    const score=(text,{relaxed=false}={})=>{
      reset();put(stage.project+'/'+SUITE,text);
      const caps=relaxed?{maxBytes:1e9,maxTestFunctions:1e6,maxCollectedNodes:1e6}:{maxBytes:limits.MAX_TEST_FILE_BYTES,maxTestFunctions:limits.MAX_TEST_FUNCTIONS,maxCollectedNodes:limits.MAX_COLLECTED_TEST_NODES};
      const clean=evaluateCleanSuiteValidity({sourceText:text,cleanRun1:run({}),cleanRun2:run({}),...caps,maxCleanRuntimeMs:PILOT.cleanMs});
      if(!clean.valid)return {valid:false,caught:false,cases:clean.collectedCount,issues:clean.issues.slice(0,5)};
      put(stage.project+'/'+stage.source,buggy);
      const first=run({}),kill=evaluateMutantKill({expectedCleanNodeIds:clean.expectedCleanNodeIds,mutantRun1:first,mutantRun2:run({})});
      put(stage.project+'/'+stage.source,fixed);
      return {valid:true,caught:kill.killedPrimary,cases:clean.collectedCount,killing:kill.killingNodeIds?.slice(0,5),issues:kill.issues?.slice(0,3)};
    };
    return {stage,own,tar,fixed,buggy,put,reset,run,score,close};
  }catch(error){close();throw error;}
}

async function runArm(env,arm,cell,{guard,callTurn=callAnthropicAgentTurn}){
  const workspaceDir=fs.mkdtempSync(path.join(os.tmpdir(),'gitself-pilot-'));
  try{
    const untar=spawnSync('tar',['-xf','-','-C',workspaceDir.replaceAll('\\','/')],{input:env.tar,cwd:workspaceDir,windowsHide:true,env:{...process.env,PATH:'C:\\Windows\\System32;'+process.env.PATH}});
    if(untar.status!==0)throw new InfraError('untar: '+String(untar.stderr).slice(-200));
    env.reset();
    const file=path.join(workspaceDir,SUITE),suite=()=>fs.existsSync(file)?fs.readFileSync(file,'utf8'):'';
    const tools=createTestAuthoringToolExecutor({workspaceDir,dockerImage:IMAGE,maxTestRuns:limits.MAX_TEST_RUNS,
      runTestsImpl:options=>{if(suite())env.put(env.stage.project+'/'+SUITE,suite());return env.run(options);}});
    const messages=[{role:'user',content:userPrompt(env.stage)}],scope=PILOT.id+'::'+cell;
    let end='MAX_TURNS',turns=0;
    while(turns<limits.MAX_TURNS){
      let reply;
      try{
        reply=await callTurn({systemPrompt:systemPrompt(arm),tools:AGENT_TOOL_SCHEMAS,messages,model:limits.MODEL,maxTokens:MAX_TOKENS,temperature:0,
          taskLabel:scope+':t'+(turns+1),budgetGuard:guard,budgetScope:scope,budgetLimitUsd:PILOT.perRunUsd,globalBudgetScope:PILOT.id,globalBudgetLimitUsd:PILOT.globalUsd});
      }catch(error){
        // Only this cell's own cap ends the cell; an exhausted experiment budget must stop everything, not score as a miss.
        const d=error.details??{};
        if(error instanceof BudgetError&&d.reservedUsd>d.remainingRunBudgetUsd&&!(d.reservedUsd>d.remainingGlobalBudgetUsd)){end='CELL_BUDGET';break;}
        throw error;
      }
      turns++;
      if(reply.truncated||!reply.toolUses.length){end=reply.truncated?'TRUNCATED':'END_TURN';break;}
      messages.push({role:'assistant',content:reply.contentBlocks});
      messages.push({role:'user',content:reply.toolUses.map(t=>{
        let out;
        try{out=tools.execute(t.name,t.input||{});}
        catch(error){if(error instanceof InfraError)throw error;out={isError:true,content:'TOOL_ERROR: '+error.message};}
        return {type:'tool_result',tool_use_id:t.id,content:String(out.content??''),is_error:Boolean(out.isError)};
      })});
    }
    return {end,turns,testRuns:tools.state.testRunsUsed,suite:suite(),messages};
  }finally{fs.rmSync(workspaceDir,{recursive:true,force:true});}
}

const bugs=()=>JSON.parse(fs.readFileSync(dir+'dev_split.json')).check;
const freeGb=()=>{const s=fs.statfsSync('C:/');return s.bavail*s.bsize/2**30;};
const DUMMY='def test_dummy():\n    assert True\n';

async function control(from,to){
  const out=dir+'pilot_control.jsonl',done=new Set(fs.existsSync(out)?fs.readFileSync(out,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l).id):[]);
  for(const bug of bugs().slice(from,to).filter(b=>!done.has(b.id))){
    let row={id:bug.id};const started=Date.now();
    try{
      const env=openBug(bug);
      try{
        const canned=[{toolUses:[{id:'1',name:'write_file',input:{path:SUITE,content:DUMMY}}]},{toolUses:[{id:'2',name:'run_tests',input:{}}]},{toolUses:[]}];
        const seen=[];
        const loop=await runArm(env,'S','dry',{callTurn:async({messages})=>{seen.push(JSON.stringify(messages.at(-1)));return {contentBlocks:[{type:'text',text:'x'}],...canned[seen.length-1]};}});
        const own=env.own.map(t=>env.score(t.text,{relaxed:true})),dummy=env.score(loop.suite);
        row={...row,focus:env.stage.focus,existing:env.stage.existingTests.length,loopRan:/exitCode=0/.test(seen[2]),dummyValid:dummy.valid,dummyCaught:dummy.caught,
          ownValid:own.some(o=>o.valid),ownCaught:own.some(o=>o.caught),ownIssues:own.flatMap(o=>o.issues??[]).slice(0,2)};
      }finally{env.close();}
    }catch(error){row.error=String(error.message).slice(-300);}
    row.seconds=Math.round((Date.now()-started)/1000);
    fs.appendFileSync(out,JSON.stringify(row)+'\n');console.log(JSON.stringify(row));
  }
}

async function live(arms){
  const outDir=dir+'runs/'+PILOT.id+'/',db='data/budget_'+PILOT.id+'.sqlite';
  loadDotEnv();fs.mkdirSync(outDir,{recursive:true});
  // Only bugs whose environment passed the free control.
  const good=new Set(fs.readFileSync(dir+'pilot_control.jsonl','utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l)).filter(r=>r.loopRan&&r.dummyValid&&!r.dummyCaught).map(r=>r.id));
  const guard=new SqliteBudgetGuard(path.join(ROOT_DIR,db));
  try{
    for(const [i,bug] of bugs().filter(b=>good.has(b.id)&&!SEEN.has(b.id)&&!UNCONFIRMED.has(b.id)).entries()){
      const cells=(i%2?[...arms].reverse():arms).map(arm=>({arm,cell:sha(bug.id).slice(0,8)+'_'+arm})).filter(c=>!fs.existsSync(outDir+c.cell+'.json'));
      if(!cells.length)continue;
      if(freeGb()<5)throw new Error('free disk below 5 GB');
      const env=openBug(bug);
      try{
        for(const {arm,cell} of cells){
          const {messages,suite,...run}=await runArm(env,arm,cell,{guard}),scored=env.score(suite||'\n');
          const row={id:bug.id,category:bug.category,arm,...run,...scored,usd:guard.getSummary(PILOT.id+'::'+cell).effectiveUsd};
          fs.writeFileSync(outDir+cell+'.trajectory.json',JSON.stringify(messages));
          fs.writeFileSync(outDir+cell+'.py',suite);
          fs.writeFileSync(outDir+cell+'.json',JSON.stringify(row,null,2));
          console.log(arm,bug.id,'valid',row.valid,'caught',row.caught,'$'+row.usd.toFixed(3));
        }
      }finally{env.close();}
    }
  }finally{guard.close();}
}
if(process.argv[2]==='--control')await control(Number(process.argv[3]||0),Number(process.argv[4]||99));
else if(process.argv[2]==='--live')await live(process.argv[3]?process.argv[3].split(','):PILOT.arms);
