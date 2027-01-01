// Splits verified dev bugs by repo: `study` may be read to write the skill, `check` is only for the pilot.
import fs from 'node:fs';
import {sha} from './collect.mjs';
const dir='evals/bugset_v1/';
const read=f=>fs.readFileSync(dir+f,'utf8').trim().split('\n').map(l=>JSON.parse(l));
// Judged from title and failure message only, before any diff was opened.
const excluded={
  'truera/trulens#3050':'검색 점수 계산','yusufkaraaslan/Skill_Seekers#503':'문서 분할','hindsightai/hindsight#7643':'설정 안내 문구',
  'mikehasa/agentacct#97':'테스트가 소스 글자를 검사','mikehasa/agentacct#292':'CLI 명령 추가','HKUDS/nanobot#7580':'화면 이미지 표시',
  'emcie-co/parlant#783':'실행 속도에 의존','Arize-ai/openinference#4650':'추적 속성 형식','rllm-org/rllm#770':'직렬화',
  'OpenByteInc/QuantDinger#514':'거래소 조회',
};
const meta=new Map(read('dev_strict.jsonl').map(b=>[b.id,b]));
const ok=read('dev_verification.jsonl').filter(r=>r.status==='VERIFIED'&&!excluded[r.id]).map(r=>({...meta.get(r.id),detecting:r.detecting}));
const half=b=>parseInt(sha('skill_study_1:'+b.repo.toLowerCase()).slice(0,8),16)%2?'check':'study';
const out={excluded,study:ok.filter(b=>half(b)==='study'),check:ok.filter(b=>half(b)==='check')};
fs.writeFileSync(dir+'dev_split.json',JSON.stringify(out,null,2)+'\n');
for(const k of ['study','check']){const by={};for(const b of out[k])by[b.category[0]]=(by[b.category[0]]||0)+1;console.log(k,out[k].length,'repos',new Set(out[k].map(b=>b.repo)).size,by);}
