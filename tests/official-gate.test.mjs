// 새 IRIS Gate 경로에서는 실제 브라우저와 로그인 계정, 윈도우 설정을 사용하지 않는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {setImmediate as tick} from 'node:timers/promises';
import {installedMode,modeFile,prepareMode,officialLoginStep,verifyOfficialLogins,cancelOfficialLogins} from '../installer/lib/official-gate.mjs';
import {startLogin,loginStatus,verifyLogins} from '../installer/lib/online.mjs';
import {runEnv,partsToUnpack} from '../installer/setup/unpack.mjs';
import {runSetup} from '../installer/setup/engine.mjs';
import {checkRelayRoute,checkRelayCodex} from '../installer/setup/checks.mjs';
import {buildHandoff} from '../installer/setup/handoff.mjs';
import {shimsDir,agentShim,writeShims} from '../installer/lib/shims.mjs';
const lock=JSON.parse(fs.readFileSync(new URL('../lock.json',import.meta.url),'utf8'));
function fixture(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'iris-setup-gate-'));
  t.after(()=>{if(path.dirname(root)===os.tmpdir()&&path.basename(root).startsWith('iris-setup-gate-'))fs.rmSync(root,{recursive:true,force:true,maxRetries:4});});
  const changed=[];
  const userpath={recording:true,addUserPath:async()=>({changed:false}),setUserEnv:async(k,v)=>{changed.push(k);return {};},setRunKey:async()=>{changed.push('autostart');}};
  return {root,lock,env:{IRIS_INSTALLER_NO_USER_ENV:'0'},receipt:{},choice:{subscriptions:['claude','chatgpt']},userpath,changed};
}
function put(file,text='fixture'){
  fs.mkdirSync(path.dirname(file),{recursive:true});
  fs.writeFileSync(file,text);
}
test('공식 연결의 새 지침과 기존 개인 지침을 구분하고 이전 지침은 읽기만 한다',t=>{
  const ctx=fixture(t);
  ctx.receipt.env={gateMode:'official'};
  const file=path.join(ctx.root,'AGENTS.md');
  const fresh=fs.readFileSync(new URL('../payload-src/policy/root-AGENTS.md',import.meta.url),'utf8');
  const ui=fs.readFileSync(new URL('../installer/ui/index.html',import.meta.url),'utf8');
  assert.match(fresh,/IRIS Gate에서 사용자가 선택한 계정만 사용/);
  assert.doesNotMatch(fresh,/중계기 항상 경유|안 되면 API로 넘어가/);
  assert.match(ui,/handoff\.reviewRelayRule/);
  assert.doesNotMatch(ui,/중계기 준비/);
  put(file,fresh);
  assert.ok(!buildHandoff(ctx).reviewRelayRule);
  const previous='# 중계기 항상 경유\n이용자의 편집 내용은 외부에 노출하지 않는다.';
  put(file,previous);
  const handoff=buildHandoff(ctx);
  assert.equal(handoff.reviewRelayRule,true);
  assert.equal(handoff.gateMode,'official');
  assert.ok(!JSON.stringify(handoff).includes('이용자의 편집 내용'));
  assert.equal(fs.readFileSync(file,'utf8'),previous);
});
test('새 설치와 반복 설치에는 중계기, 자동 시작 등록, 1년짜리 로그인 안내가 없다',async t=>{
  const ctx=fixture(t);
  const {root}=ctx;
  const tools=path.join(root,'_agent','shared','tools');
  for(const name of ['official-cli','official-gate','official-sessions','official-runtime','official-mode','official-records','official-tool'])put(path.join(tools,'face','daemon',name+'.mjs'));
  for(const name of ['claude','codex'])put(path.join(tools,name,name+'.cmd'));
  assert.equal(installedMode(root),null);
  const first=await runEnv(ctx);
  assert.equal(installedMode(root),'official');
  assert.equal(first.recorded.gateMode.created,true);
  assert.equal(ctx.receipt.env.gateMode,'official');
  assert.equal(ctx.receipt.env.TEAMCLAUDE_CONFIG,undefined);
  assert.equal(ctx.receipt.env.ANTHROPIC_BASE_URL,undefined);
  assert.deepEqual(ctx.changed.sort(),['CLAUDE_CONFIG_DIR','CODEX_HOME']);
  for(const agent of ['claude','codex']){
    const shim=fs.readFileSync(path.join(shimsDir(root),agent+'.cmd'),'utf8');
    assert.equal(shim,agentShim(agent));
    assert.doesNotMatch(shim,/3456|relay-ensure|teamclaude\.json/);
    if(agent==='codex')assert.match(shim,/model_provider=openai -c forced_login_method=chatgpt/);
    assert.doesNotMatch(shim,/[^\x00-\x7f]|[^\r]\n/);
  }
  assert.equal(fs.existsSync(path.join(shimsDir(root),'relay-autostart.vbs')),false);
  const no=()=>{throw Error('기존 중계기를 조회했습니다.');};
  assert.equal((await checkRelayRoute(ctx,{fetchFn:no})).status,'pass');
  assert.equal((await checkRelayCodex(ctx,{fetchFn:no})).status,'pass');
  const repeat=await runEnv(ctx);
  assert.equal(repeat.recorded.gateMode.created,false);
  put(path.join(shimsDir(root),'codex.cmd'),'@echo off\r\nexit /b 1\r\n');
  assert.equal((await checkRelayCodex(ctx)).status,'fail');
});
test('새 설치에는 이전 중계기를 풀지 않고 기존 자동 시작 파일은 사본을 보관한 뒤 중지한다',async t=>{
  const ctx=fixture(t);
  const parts=partsToUnpack(ctx);
  for(const id of ['teamclaude','manage','dash','iris-auth'])assert.equal(parts.includes(id),false);
  for(const id of ['codex','face','mcp-relay'])assert.equal(parts.includes(id),true);
  const {dir}=writeShims(ctx.root,['claude','codex']);
  const vbs=path.join(dir,'relay-autostart.vbs');
  const before = [
    "' IRIS: start the TeamClaude relay at logon without a console window (HKCU Run key points here).",
    'Set sh = CreateObject("WScript.Shell")',
    'Set fso = CreateObject("Scripting.FileSystemObject")',
    'dir = fso.GetParentFolderName(WScript.ScriptFullName)',
    'sh.Run """" & dir & "\\relay-ensure.cmd""", 0, False', ''
  ].join('\r\n');
  put(vbs,before);
  await runEnv(ctx);
  assert.equal(fs.readFileSync(vbs+'.before-gate','utf8'),before);
  assert.doesNotMatch(fs.readFileSync(vbs,'utf8'),/sh.Run|relay-ensure/);
  assert.equal(writeShims(ctx.root,['codex'],{official:true}).changed.length,0);
  put(vbs,'custom');
  assert.throws(()=>writeShims(ctx.root,[],{official:true}),/수정한/);
  assert.equal(fs.readFileSync(vbs,'utf8'),'custom');
});
test('기존 설정이 손상되면 보존하고 멈춘다. 기존 사용자의 명시적 선택도 보존한다',async t=>{
  const ctx=fixture(t),file=modeFile(ctx.root);
  put(file,'not-json');await assert.rejects(runEnv(ctx));
  assert.equal(fs.readFileSync(file,'utf8'),'not-json');
  assert.deepEqual(ctx.changed,[]);
  put(file,JSON.stringify({version:1,mode:'legacy'}));
  assert.throws(()=>prepareMode(ctx),/보존/);
  assert.equal(installedMode(ctx.root),'legacy');
});
test('기존 방식을 유지하겠다고 정한 PC는 부품을 바꾸기 전에 업데이트를 멈춘다',async t=>{
  const ctx=fixture(t),file=modeFile(ctx.root);
  const original=JSON.stringify({version:1,mode:'legacy'});
  put(file,original);
  let writes=0,calls=0;
  const result=await runSetup(ctx,{writeReceipt(){writes++;},modules:{unpack:{run:async()=>{calls++;throw new Error('must not unpack');}}}});
  assert.equal(result.ok,false);
  assert.equal(result.failed.code,'E-GATE-MODE');
  assert.equal(writes,0);assert.equal(calls,0);
  assert.equal(fs.readFileSync(file,'utf8'),original);
});
test('설정 파일이 없어도 설치 기록에 공식 연결이 남으면 옛 중계기를 부르지 않는다',async t=>{
  const ctx=fixture(t),file=modeFile(ctx.root);
  put(path.join(path.dirname(file),'package-receipt.json'),JSON.stringify({env:{gateMode:'official'}}));
  assert.equal(installedMode(ctx.root),'official');
  assert.equal(prepareMode(ctx),true);
  assert.equal(JSON.parse(fs.readFileSync(file,'utf8')).mode,'official');
});
test('공식 로그인이 성공할 때만 완료한다. 계정 주소나 자격 정보는 저장하지 않는다', async t=>{
  const {root}=fixture(t);
  let finish,active=false,attempts=0;
  const saved=[];
  const fakeEmail=['fake','example.invalid'].join('@');
  const client=async()=>({login:()=>{attempts++;return new Promise(r=>{finish=r;});},status:async()=>({state:active?'ok':'signedOut',email:fakeEmail,other:'PRIVATE'})});
  const args={root,provider:'claude',client,save:v=>saved.push(v)};
  assert.equal((await officialLoginStep({...args,start:true})).state,'waiting');
  assert.equal((await officialLoginStep({...args,start:true})).state,'waiting');
  assert.equal((await officialLoginStep(args)).state,'waiting');
  assert.equal(attempts,1);active=true;finish(true);await tick();
  assert.equal((await officialLoginStep(args)).state,'done');
  assert.doesNotMatch(JSON.stringify(saved),/fake@|PRIVATE/);
  assert.equal((await verifyOfficialLogins(root,['chatgpt','claude'],client)).accounts,2);
  active=false;
  assert.equal((await verifyOfficialLogins(root,['chatgpt','claude'],client)).ok,false);
});
test('창을 닫으면 해당 설치에서 시작한 로그인만 취소한다',async t=>{
  const {root}=fixture(t);
  const client=async()=>({login:signal=>new Promise(r=>signal.addEventListener('abort',()=>r(false))),status:async()=>({state:'signedOut'})});
  const args={provider:'codex',root,client};
  await officialLoginStep({...args,start:true});cancelOfficialLogins(root);await tick();
  assert.equal((await officialLoginStep(args)).state,'failed');
});
test('공식 실행 파일이 없을 때 옛 계정 파일이나 중계기로 전환하지 않는다',async t=>{
  const ctx=fixture(t),root=ctx.root;prepareMode(ctx);
  let attempts=0;
  const no=()=>{attempts++;throw new Error('예전 연결을 시도했습니다.');};
  const args={root,provider:'chatgpt',resolveConfigPathFn:no,cliLoginStatusFn:no,relayImportFn:no,ensureProxyFn:no,countAccountsFn:no,providers:['chatgpt']};
  assert.equal((await startLogin(args)).reason,'cli-missing');
  assert.equal((await loginStatus(args)).reason,'cli-missing');
  assert.equal((await verifyLogins(args)).ok,false);
  assert.equal(attempts,0);
});
