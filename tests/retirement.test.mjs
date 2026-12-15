import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeState } from '../installer/lib/state.mjs';
import { retireInstalledProvider } from '../installer/setup/adapters.mjs';
import { verifyLogins, startLogin } from '../installer/lib/online.mjs';
import { partsToUnpack } from '../installer/setup/unpack.mjs';

test('계정 중계기와 닥터를 설치하거나 자동으로 되살리는 길이 없다',()=>{
  const lock=JSON.parse(fs.readFileSync(new URL('../lock.json',import.meta.url),'utf8'));
  const parts={...lock.parts};
  for (const id of ['iris-auth','iris-doctor','teamclaude','manage','dash']) {
    assert.equal(lock.parts[id],undefined,id);
    parts[id]={kind:'dir',file:id+'.zip',dest:'_agent/shared/tools/'+id};
  }
  const selected=partsToUnpack({lock:{...lock,parts}});
  assert.ok(selected.includes('mcp-relay'));
  assert.ok(selected.includes('face'));
  for(const k of ['iris-auth','iris-doctor','teamclaude','manage','dash'])assert.ok(!selected.includes(k));
  for(const name of ['installer/lib/doctor-prepare.mjs','installer/lib/longkey.mjs','installer/lib/proxy.mjs',
    'installer/lib/login.mjs','payload-src/tools/iris-doctor','payload-src/tools/iris-auth','patches/teamclaude']){
    assert.equal(fs.existsSync(new URL('../'+name,import.meta.url)),false,name);
  }
});
test('로그인 도중 설치기를 닫으면 이전 연결 상태와 주소를 사용하지 않는다',()=>{
  const old={step:'online',choice:{subscriptions:['chatgpt']},online:{stage:'relay',relay:{state:'done'},longKey:{message:'stale'},
    logins:{chatgpt:{state:'done',mode:'piped',url:'stale',relay:'done'}}}};
  const out=normalizeState(old,{zipRoot:'fixture',nodeDir:'test',packageVersion:'2.0.73'});
  assert.equal(out.online.verification.state,'pending');
  assert.equal(out.online.stage,'login');
  assert.equal(out.online.logins.chatgpt.state,'waiting');
  assert.doesNotMatch(JSON.stringify(out.online),/stale|relay|longKey/);
  const crashed={...out,online:{...out.online,stage:'verify',verification:{state:'running'}}};
  const next=normalizeState(crashed,{});
  assert.equal(next.online.stage,'login');
  assert.equal(next.online.verification.state,'pending');
});
test('원래 설정을 완전히 확인한 경우에만 접속 정보를 바꾸고 줄 끝과 다른 설정을 보존한다',()=>{
  const block=['model_provider = "iris"','project_doc_max_bytes = 524288','','[model_providers.iris]',
    'name = "OpenAI"','base_url = "http://127.0.0.1:3456/backend-api/codex"','wire_api = "responses"',
    'requires_openai_auth = true','supports_websockets = false','','[features]','multi_agent = true',''].join('\r\n');
  const out=retireInstalledProvider(block);
  assert.match(out,/model_provider = "openai"/);
  assert.match(out,/project_doc_max_bytes = 524288/);
  assert.doesNotMatch(out,/3456|(?<!\r)\n/);
  assert.equal(retireInstalledProvider(out),out);
  for(const custom of [block.replace('3456','7890'),block.replace('[features]','user_option=true\r\n[features]'),
      block.replace('OpenAI','Test'),block+block])assert.equal(retireInstalledProvider(custom),custom);
});
test('공식 설정이 없는 동안 로그인과 확인 모두 멈춘다',async()=>{
  let attempts=0;
  const client=()=>{attempts++;throw Error('unexpected');};
  const dir=path.join(import.meta.dirname,'fixtures','absent-root');
  for(const f of [verifyLogins,startLogin])await assert.rejects(Promise.resolve().then(()=>f({client,root:dir,provider:'claude'})),/공식/);
  assert.equal(attempts,0);
});

import os from 'node:os';
import {retireInstalled} from '../installer/lib/retire-installed.mjs';
function previous(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'iris-retire-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const parts={};
  for(const [k,d] of [['teamclaude','teamclaude'],['dash','teamclaude-dash'],['iris-doctor','iris-doctor'],['iris-auth','iris-auth']]) {
    const dest='_agent/shared/tools/'+d;
    parts[k]={verified:true,dest:dest.replaceAll('/','\\')};
    fs.mkdirSync(path.join(root,dest),{recursive:true});
    fs.writeFileSync(path.join(root,dest,'user.txt'),k);
  }
  return {root,parts};
}
test('업데이트에서 이전 설치본만 보관하고 손으로 고친 실행 파일과 사용자 자료는 남긴다',t=>{
  const {root,parts}=previous(t);
  fs.writeFileSync(path.join(root,'대시보드.cmd'),'custom');
  const moved=retireInstalled(root,{parts});
  assert.equal(moved.length,4);
  for(const {source,previous} of moved) {
    assert.equal(fs.existsSync(path.join(root,source)),false);
    assert.equal(fs.readFileSync(path.join(root,previous,'user.txt'),'utf8'),path.basename(source)==='teamclaude-dash'?'dash':path.basename(source));
  }
  assert.equal(fs.readFileSync(path.join(root,'대시보드.cmd'),'utf8'),'custom');
  assert.deepEqual(retireInstalled(root,{parts}),[]);
});
test('설치 기록이 없거나 경로가 다른 폴더는 옮기지 않는다',t=>{
  const {root,parts}=previous(t);
  assert.deepEqual(retireInstalled(root,{}),[]);
  parts.dash.dest='../outside';
  parts['iris-auth'].verified=false;
  assert.equal(retireInstalled(root,{parts}).length,2);
  for(const d of ['teamclaude-dash','iris-auth'])assert.ok(fs.existsSync(path.join(root,'_agent/shared/tools',d,'user.txt')));
});
test('보관 중 실패하면 앞서 옮긴 프로그램을 제자리에 돌려놓는다',t=>{
  const {root,parts}=previous(t);
  let calls=0;
  const io=Object.create(fs);
  io.renameSync=(src,dst)=>{if(++calls===3)throw new Error('busy'); fs.renameSync(src,dst);};
  assert.throws(()=>retireInstalled(root,{parts},io),/보관 중/);
  for(const p of Object.values(parts))assert.ok(fs.existsSync(path.join(root,p.dest.replaceAll('\\','/'),'user.txt')));
});
