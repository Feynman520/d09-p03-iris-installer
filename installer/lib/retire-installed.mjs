// 이전 설치 기록과 경로가 일치하는 프로그램만 보관한다. 개인 설정과 로그인 파일은 열지 않는다.
import path from 'node:path';
import crypto from 'node:crypto';
import nodeFs from 'node:fs';
import { assertInside } from './paths.mjs';

const folders = new Map([
  ['teamclaude','teamclaude'],['dash','teamclaude-dash'],
  ['iris-auth','iris-auth'],['iris-doctor','iris-doctor'],
]);
// 설치기가 생성한 내용 그대로인 실행 파일만 대상이다. 사용자 수정본은 보존한다.
const launchers = new Map([
  ['소환하기.cmd','32fc0882daa2f9dd964571cf18eb943f75c880c07b6e6e1a1443f6e0beb48543'],
  ['대시보드.cmd','20fbe8853e2218322812ea777539762e5a2bc724bf2ecec9d373402914265e82'],
]);

export function retireInstalled(root, state, fs=nodeFs) {
  if(!state?.parts || ![...folders.keys()].some(id=>state.parts[id]?.verified===true))return [];
  const entries=[];
  const inside=rel=>{
    const abs=assertInside(root,path.join(root,rel),{fs});
    let here=root;
    for(const name of path.relative(root,abs).split(path.sep)) {
      here=path.join(here,name);
      try {
        if(fs.lstatSync(here).isSymbolicLink())throw new Error('보관할 경로에 다른 폴더로 연결되는 항목이 있습니다.');
      } catch(e) { if(e.code!=='ENOENT')throw e; }
    }
    return abs;
  };
  for(const [id,folder] of folders) {
    const old=state.parts[id];
    const rel='_agent/shared/tools/'+folder;
    if(old?.verified!==true || String(old.dest).replaceAll('\\','/')!==rel)continue;
    const src=inside(rel);
    if(!fs.existsSync(src))continue;
    if(!fs.lstatSync(src).isDirectory())throw new Error('보관할 이전 프로그램의 경로를 확인해 주세요.');
    entries.push([src,folder]);
  }
  for(const [file,sha] of launchers) {
    const src=inside(file);
    if(!fs.existsSync(src))continue;
    const s=fs.lstatSync(src);
    if(s.isFile() && s.nlink===1 && s.size<2048 && crypto.createHash('sha256').update(fs.readFileSync(src)).digest('hex')===sha)
      entries.push([src,file]);
  }
  if(!entries.length)return [];
  const base=inside('_agent/setup/history');
  fs.mkdirSync(base,{recursive:true});
  const archive=fs.mkdtempSync(path.join(base,'retired-'));
  const saved=[];
  try {
    for(const [src,name] of entries) {
      const dst=path.join(archive,name);
      if(fs.existsSync(dst))throw new Error('보관 경로가 이미 사용 중입니다.');
      fs.renameSync(src,dst);
      saved.push({src,dst});
    }
  } catch(e) {
    for(const {src,dst} of saved.reverse()) {
      try { if(!fs.existsSync(src))fs.renameSync(dst,src); } catch { /* 보관본을 그대로 둔다. */ }
    }
    throw new Error('이전 프로그램 보관 중 오류가 발생했습니다. 보관 위치 '+path.relative(root,archive)+' ('+(e.code||'error')+')');
  }
  return saved.map(({src,dst})=>({source:path.relative(root,src),previous:path.relative(root,dst)}));
}
