// 공식 로그인은 서비스별로 분리한 Doctor 전용 폴더에서 진행한다.
// 계정이 바뀌면 로그인에 성공한 폴더의 번호만 선택한다. 로그인 파일을 읽거나 옮기지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const services=['claude','codex'];
const validId=x=>typeof x==='string'&&/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(x);
const iso=x=>typeof x==='string'&&Number.isFinite(Date.parse(x))?new Date(x).toISOString():null;
const accountName=x=>typeof x==='string'&&x.length<=254&&/^[^\s@\p{C}<>]+@[^\s@\p{C}<>]+$/u.test(x)?x.toLowerCase():null;
function read(file) {
  try {return JSON.parse(fs.readFileSync(file,'utf8').replace(/^\uFEFF/,''));}
  catch(e){if(e.code==='ENOENT')return undefined;throw Error('연결 설정을 읽지 못했습니다.');}
}
export function officialMode(root){
  if(!root)return false;
  const setup=path.join(root,'_agent','setup');
  const m=read(path.join(setup,'iris-gate-mode.json'));
  if(m===undefined){
    const receipt=read(path.join(setup,'package-receipt.json'));
    return receipt?.env?.gateMode==='official';
  }
  if(m?.version!==1||!['official','legacy'].includes(m.mode))throw Error('IRIS Gate 연결 방식을 확인해 주세요.');
  return m.mode==='official';
}
const base=root=>path.join(root,'_agent','doctor');
const file=root=>path.join(base(root),'official-accounts.json');
function settings(root){
  const state=read(file(root));
  if(state===undefined)return {version:1,active:null};
  if(state?.version!==1 || (state.active!==null&&!services.includes(state.active)))throw Error('Doctor 연결 설정을 확인해 주세요.');
  const out={version:1,active:state.active};
  for(const kind of services){
    const c=state[kind];if(!c)continue;
    if(!validId(c.id)||!iso(c.lastOkAt))throw Error('Doctor 연결 기록을 확인해 주세요.');
    out[kind]={id:c.id,lastOkAt:iso(c.lastOkAt),lastFailAt:iso(c.lastFailAt),accountName:accountName(c.accountName)};
  }
  if(out.active&&!out[out.active])throw Error('선택한 연결을 찾지 못했습니다.');
  return out;
}
export function profile(root,kind,id) {
  if(!services.includes(kind) || (id!=null&&!validId(id)))throw Error('올바르지 않은 연결입니다.');
  const place=path.join(base(root),'official-'+kind+'-'+(id||'empty'));
  if(fs.existsSync(place) && (!fs.lstatSync(place).isDirectory()||fs.lstatSync(place).isSymbolicLink()))throw Error('Doctor 폴더를 확인해 주세요.');
  return place;
}
export function selected(root,kind) {
  if(!services.includes(kind))throw Error('알 수 없는 서비스입니다.');
  return settings(root)[kind]||null;
}
export function status(root){
  const s=settings(root);
  const one=kind=>s[kind]?{...s[kind],state:s[kind].lastFailAt?'failed':'ready',staged:false}:{state:'none',staged:false};
  return {official:true,active:s.active,claude:one('claude'),codex:one('codex')};
}
export function remember({root,kind,id,ok,account,now=Date.now(),write,activate=false}){
  if(!services.includes(kind)||!officialMode(root))throw Error('연결 방식을 다시 확인해 주세요.');
  const s=settings(root),prior=s[kind];
  const stamp=new Date(now).toISOString();
  if(ok){
    id??=prior?.id;
    if(!validId(id)||(!activate&&prior?.id!==id))throw Error('선택한 계정이 변경됐습니다.');
    s[kind]={id,accountName:accountName(account)||(prior?.id===id?prior?.accountName:null),lastOkAt:stamp,lastFailAt:null};
    if(activate)s.active=kind;
  }else if(prior&&(!id||prior.id===id))s[kind]={...prior,lastFailAt:stamp};
  else return false;
  write(file(root),JSON.stringify(s)+'\n');
  return true;
}
export function newProfile(root,kind){
  const id=randomUUID(),dir=profile(root,kind,id);
  fs.mkdirSync(dir,{mode:0o700});
  if(kind==='codex')fs.writeFileSync(path.join(dir,'config.toml'),'model_provider = "openai"\nforced_login_method = "chatgpt"\ncli_auth_credentials_store = "file"\n',{flag:'wx'});
  return id;
}
export const loginArgs=kind=>kind==='claude'?['auth','login','--claudeai']:['login'];
export const statusArgs=kind=>kind==='claude'?['auth','status','--json']:['login','status'];
export function checkStatus(kind,result){
  if(result?.code===0){
    if(kind==='claude'){
      try{
        const a=JSON.parse(result.out);
        if(a.loggedIn===true&&a.authMethod==='claude.ai'&&(!a.apiProvider||a.apiProvider==='firstParty')&&accountName(a.email))return {ok:true,account:accountName(a.email)};
      }catch{}
    }else if(kind==='codex' && /^Logged in using ChatGPT(?:\s+as\s+\S+)?\.?$/im.test((result.err||'')+'\n'+(result.out||'')))return {ok:true};
  }
  if(result?.blocked)return {blocked:result.blocked};
  return {ok:false,kind:result?.timeout?'timeout':result?.stopped?'stopped':'auth',guess:'공식 프로그램에서 구독 로그인을 확인하지 못했습니다.'};
}
