// 설치기와 IRIS 창은 같은 설정 파일을 사용한다. 로그인 자료는 각 공식 프로그램이 보관한다.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { assertInside } from './paths.mjs';

export const modeFile=root=>path.join(root,'_agent','setup','iris-gate-mode.json');
export function installedMode(root,io=fs){
  if(!root)return null;
  const file=modeFile(root);
  if(!io.existsSync(file)){
    const receipt=path.join(path.dirname(file),'package-receipt.json');
    if(!io.existsSync(receipt))return null;
    try{
      const saved=JSON.parse(io.readFileSync(receipt,'utf8').replace(/^\uFEFF/,''));
      return saved?.env?.gateMode==='official'?'official':null;
    }catch{throw new Error('설치 기록에서 IRIS Gate 연결 방식을 확인하지 못했습니다.');}
  }
  let data;
  try{data=JSON.parse(io.readFileSync(file,'utf8').replace(/^\uFEFF/,''));}catch{}
  if(data?.version!==1||!['official','legacy'].includes(data.mode))throw new Error('IRIS Gate 설정을 읽지 못했습니다. 기존 설정은 그대로입니다.');
  return data.mode;
}
export function checkGateUpgrade(root,lock,io=fs) {
  if(lock?.package?.gateMode!=='official'||!root)return;
  if(installedMode(root,io)==='legacy'){
    throw new Error('이 PC는 기존 연결 방식을 유지하도록 설정되어 있습니다. 새 IRIS Gate로 바꿀지 먼저 결정해 주세요. 설치 파일은 변경하지 않았습니다.');
  }
}
export function usesOfficial(ctx) {
  const mode=installedMode(ctx?.root,ctx?.fs??fs);
  if(mode)return mode==='official';
  return ctx?.lock?.package?.gateMode==='official'||ctx?.receipt?.env?.gateMode==='official';
}
export function prepareMode(ctx){
  const {root}=ctx,io=ctx.fs??fs;
  const file=assertInside(root,modeFile(root),{fs:io});
  const mode=installedMode(root,io);
  if(mode && io.existsSync(file))return false;
  io.mkdirSync(path.dirname(file),{recursive:true});
  const tmp=file+'.'+randomUUID()+'.tmp';
  try{
    io.writeFileSync(tmp,JSON.stringify({version:1,mode:'official'})+'\n',{encoding:'utf8',flag:'wx'});
    if(io.existsSync(file))throw new Error('연결 설정이 바뀌어서 설치를 멈췄습니다.');
    io.renameSync(tmp,file);
  }catch(e){try{io.unlinkSync(tmp);}catch{} throw e;}
  return true;
}
const jobs=new Map();
const checkAgent=provider=>{if(!['claude','codex'].includes(provider))throw new Error('지원하지 않는 로그인입니다.');};
const keyFor=(root,provider)=>path.resolve(root)+'|'+provider;
function clientEnv(root) {
  const agent=path.join(root,'_agent');
  const env={...process.env,CLAUDE_CONFIG_DIR:path.join(agent,'claude'),CODEX_HOME:path.join(agent,'codex')};
  const k=Object.keys(env).find(k=>k.toUpperCase()==='PATH')||'PATH';
  env[k]=path.join(agent,'shared','tools','node')+path.delimiter+(env[k]||'');
  return env;
}
async function officialClient(root,provider){
  checkAgent(provider);
  const tools=path.join(root,'_agent','shared','tools');
  const file=assertInside(root,path.join(tools,'face','daemon','official-cli.mjs'),{fs});
  const exe=assertInside(root,path.join(tools,provider,provider+'.cmd'),{fs});
  if(!fs.existsSync(exe)||!fs.existsSync(file))throw new Error('공식 로그인 프로그램이 설치되지 않았습니다.');
  const cli=await import(pathToFileURL(file).href);
  const env=clientEnv(root);
  return {status:()=>cli.officialStatus(provider,{env,tools}),login:signal=>cli.officialLogin(provider,signal,env,tools)};
}
const failed=(reason,message)=>({ok:false,state:'failed',cli:'pending',relay:'unused',official:true,reason,message});
const ok=(reused=false)=>({ok:true,state:'done',cli:'done',relay:'unused',official:true,accounts:1,reused,reason:null});
const waiting=()=>({ok:true,state:'waiting',cli:'pending',relay:'unused',official:true,reason:null});
export async function officialLoginStep({provider,root,start=false,retry=false,client=officialClient,save=()=>{}}) {
  checkAgent(provider);
  const key=keyFor(root,provider);
  const prior=jobs.get(key);
  if(prior&&!prior.finished)return waiting();
  if(!start&&prior?.finished&&!prior.passed)return prior.result;
  let cli;
  try{cli=await client(root,provider);}catch{return failed('cli-missing','공식 프로그램을 설치한 뒤 다시 시도해 주세요.');}
  const inspect=async()=>{
    try{return (await cli.status())?.state==='ok';}catch{return false;}
  };
  const remember=result=>{
    save({state:result.state,cli:result.cli==='done',relay:false,official:true,reason:result.reason,reused:!!result.reused});
    return result;
  };
  if(!retry&&await inspect()){
    if(jobs.get(key)!==prior)return waiting();
    return remember(ok(!prior));
  }
  if(!start)return remember(failed('login-required','공식 프로그램에서 구독 계정으로 로그인해 주세요.'));
  if(jobs.get(key)!==prior)return waiting();
  const ctl=new AbortController();
  const job={finished:false,passed:false,ctl};
  jobs.set(key,job);
  const result=remember(waiting());
  job.promise=(async()=>{
    try{
      job.passed=!!(await cli.login(ctl.signal))&&await inspect();
    }catch{}
    job.result=job.passed?ok():failed('window-closed','공식 로그인 화면에서 계정을 확인한 뒤 다시 시도해 주세요.');
    job.finished=true;
    try{remember(job.result);}catch{}
  })();
  return result;
}
export function cancelOfficialLogins(root){
  for(const [id,job] of jobs)if(id.startsWith(path.resolve(root)+'|')&&!job.finished)job.ctl.abort();
}
export async function verifyOfficialLogins(root,providers,client=officialClient){
  const enabled=[...new Set((providers||[]).map(p=>p==='chatgpt'?'codex':p).filter(p=>p==='claude'||p==='codex'))];
  const accounts=[];
  for(const provider of enabled) {
    try{if((await (await client(root,provider)).status()).state==='ok')accounts.push(provider);}catch{}
  }
  const ready=enabled.length>0 && enabled.length===accounts.length;
  return {ok:ready,official:true,state:ready?'done':'failed',accounts:accounts.length,reason:ready?null:'login-required',
    message:ready?'공식 프로그램에서 로그인을 확인했습니다.':'선택한 서비스의 공식 로그인을 확인해 주세요.'};
}
