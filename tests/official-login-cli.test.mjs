// 설치기에 포함된 로그인 연결부를 Windows 명령 전달자와 함께 검사한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {setTimeout as pause} from 'node:timers/promises';
import {prepareMode} from '../installer/lib/official-gate.mjs';
import {startLogin,loginStatus,verifyLogins} from '../installer/lib/online.mjs';
import {newReceiptV2,writeReceipt,readReceipt} from '../installer/lib/receipt.mjs';

const repo=path.dirname(import.meta.dirname);
const lock=JSON.parse(fs.readFileSync(path.join(repo,'lock.json'),'utf8'));
const face=process.env.IRIS_FACE_SOURCE||path.resolve(repo,lock.parts.face.source);
test('설치한 두 공식 프로그램을 통해 로그인과 확인을 하고 계정이나 열쇠를 기록하지 않는다',{
  skip:process.platform!=='win32'?'Windows 명령 전달자 검사':!fs.existsSync(face)?'IRIS 창 원본이 필요합니다':false,
  timeout:60000,
},async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'iris cli 확인 '));
  t.after(()=>{if(path.dirname(root)===os.tmpdir() && path.basename(root).startsWith('iris cli 확인 '))fs.rmSync(root,{recursive:true,force:true,maxRetries:5,retryDelay:250});});
  const tools=path.join(root,'_agent','shared','tools');
  fs.cpSync(path.join(face,'daemon'),path.join(tools,'face','daemon'),{recursive:true,filter:f=>fs.statSync(f).isDirectory()||f.endsWith('.mjs')});
  fs.copyFileSync(path.join(import.meta.dirname,'fixtures','official-login-probe.mjs'),path.join(root,'probe.mjs'));
  writeReceipt(root,newReceiptV2({root,name:'gate-test',manifest:{},createdBy:'test'}));
  prepareMode({root,lock});
  const unexpected=()=>{throw Error('기존 중계기가 호출됐습니다.');};
  for(const provider of ['claude','chatgpt']){
    const agent=provider==='chatgpt'?'codex':provider;
    const args={root,provider,resolveConfigPathFn:unexpected,relayImportFn:unexpected};
    assert.equal((await startLogin(args)).reason,'cli-missing');
    fs.mkdirSync(path.join(tools,agent),{recursive:true});
    fs.mkdirSync(path.join(root,'_agent',agent),{recursive:true});
    fs.writeFileSync(path.join(tools,agent,agent+'.cmd'),'@echo off\r\n"'+process.execPath+'" "%~dp0..\\..\\..\\..\\probe.mjs" '+agent+' %*\r\nexit /b %errorlevel%\r\n');
    assert.equal((await loginStatus(args)).reason,'login-required');
    assert.equal((await startLogin(args)).state,'waiting');
    let state;
    const end=Date.now()+12000;
    do {await pause(80);state=await loginStatus(args);}while(state.state==='waiting'&&Date.now()<end);
    assert.equal(state.state,'done');assert.equal(state.official,true);
    assert.equal((await startLogin(args)).state,'done');
    assert.equal(fs.readFileSync(path.join(root,'simulated-'+agent),'utf8'),'1');
    assert.equal(readReceipt(root).login[provider].official,true);
  }
  const check={root,providers:['claude','chatgpt'],resolveConfigPathFn:unexpected};
  assert.equal((await verifyLogins(check)).accounts,2);
  assert.equal((await verifyLogins({root,resolveConfigPathFn:unexpected})).accounts,2);
  const receipt=JSON.stringify(readReceipt(root));
  assert.doesNotMatch(receipt,/fixture@|access_token|refresh_token|longkey/);
  fs.unlinkSync(path.join(root,'simulated-codex'));
  assert.equal((await verifyLogins(check)).ok,false);
  assert.equal((await verifyLogins({...check,providers:['claude']})).ok,true);
  assert.equal(fs.existsSync(path.join(tools,'teamclaude')),false);
});
