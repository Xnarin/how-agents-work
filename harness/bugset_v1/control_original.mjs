// $0: for bugs whose own tests break the suite rules, run them at their original path on fixed vs buggy code.
import fs from 'node:fs';
import {openBug,SEEN} from './pilot.mjs';
const dir='evals/bugset_v1/',rows=fs.readFileSync(dir+'pilot_control.jsonl','utf8').trim().split('\n').map(l=>JSON.parse(l));
const out=dir+'pilot_control_original.jsonl',done=new Set(fs.existsSync(out)?fs.readFileSync(out,'utf8').split('\n').filter(Boolean).map(l=>JSON.parse(l).id):[]);
const need=new Set(rows.filter(r=>!r.ownCaught&&!SEEN.has(r.id)&&!done.has(r.id)).map(r=>r.id));
for(const bug of JSON.parse(fs.readFileSync(dir+'dev_split.json')).check.filter(b=>need.has(b.id))){
  const row={id:bug.id};
  try{
    const env=openBug(bug);
    try{
      const root='/ram/work/',src=root+bug.sourceFile,targets=env.own.map(t=>root+t.path);
      env.reset();for(const t of env.own)env.put(root+t.path,t.text);
      const failed=r=>r.outcomes.filter(o=>o.call==='failed').map(o=>o.nodeid);
      const passed=r=>new Set(r.outcomes.filter(o=>o.call==='passed').map(o=>o.nodeid));
      row.caught=0;
      for(const target of targets){
        env.put(src,env.fixed);const good=env.run({target});
        env.put(src,env.buggy);const bad=env.run({target});
        const ok=passed(good);row.caught+=failed(bad).filter(n=>ok.has(n)).length;
        (row.exits??=[]).push([good.exitCode,bad.exitCode]);
        if(good.exitCode)row.note=good.output.slice(-300);
      }
    }finally{env.close();}
  }catch(error){row.error=String(error.message).slice(-300);}
  fs.appendFileSync(out,JSON.stringify(row)+'\n');console.log(JSON.stringify(row));
}
