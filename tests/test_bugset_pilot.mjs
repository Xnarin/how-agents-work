import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PILOT,SEEN,systemPrompt,userPrompt} from '../harness/bugset_v1/pilot.mjs';
test('arms share everything except the skill and have similar length',()=>{
  const [g,s]=PILOT.arms.map(a=>systemPrompt(a).split('\n\n---\n\n'));
  assert.deepEqual(g.slice(0,-1),s.slice(0,-1));
  assert.notEqual(g.at(-1),s.at(-1));
  assert.ok(Math.abs(g.at(-1).length/s.at(-1).length-1)<.1);
});
test('the task prompt does not tell the agent about the bug',()=>{
  const text=userPrompt({source:'a.py',focus:['f'],existingTests:[]});
  assert.match(text,/`f`/);assert.doesNotMatch(text,/undefined|https?:|#\d+/);
});
test('contaminated bugs are real check bugs and study repos never reach the pilot',()=>{
  const {study,check}=JSON.parse(fs.readFileSync('evals/bugset_v1/dev_split.json'));
  for(const id of SEEN)assert.ok(check.some(b=>b.id===id),id);
  const repos=new Set(study.map(b=>b.repo));assert.ok(check.every(b=>!repos.has(b.repo)));
});
test('arm A is the shared prompt without any skill',()=>{
  assert.ok(systemPrompt('S').startsWith(systemPrompt('A')+'\n\n---\n\n'));
  assert.ok(systemPrompt('G').startsWith(systemPrompt('A')+'\n\n---\n\n'));
});
