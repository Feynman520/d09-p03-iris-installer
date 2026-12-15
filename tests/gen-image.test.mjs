// 2.0.65 — 그림 도구 부품(gen-image.py + 판정 도우미 codex-ready.py)의 동작 시험.
//
// 지키는 것: 이 시험은 네트워크에 닿지 않는다. 중계기 포트를 두드리지 않고(도우미를 가짜로 바꾸거나 상태 파일을 준다),
// API 열쇠를 주지 않으며(모델 목록 조회 없음), 진짜 코덱스를 띄우지 않는다(가짜 프로세스). 설정 폴더는 임시 폴더다.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(REPO, 'payload-src', 'tools');
const PROBE = path.join(REPO, 'tests', 'fixtures', 'gen_image_probe.py');
const tmp = fs.mkdtempSync(path.join(process.env.IRIS_TEST_TMP || os.tmpdir(), 'iris-genimage-'));
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

// 이 PC 의 파이썬(설치 PC 에서는 동봉 파이썬이 돌린다). 없으면 시험을 건너뛴다 — 조용히 통과시키지 않는다.
let PY = null;
for (const [cmd, pre] of [['python', []], ['py', ['-3']]]) {
  try { execFileSync(cmd, [...pre, '-c', 'pass'], { stdio: 'ignore' }); PY = [cmd, pre]; break; } catch { /* 다음 */ }
}
const skip = PY ? false : '이 PC 에 파이썬이 없다';

// 가짜 도우미: readiness() 가 정해 둔 답을 돌려준다(중계기를 읽지 않는다).

// 임시 도구 폴더 하나. helper: 'real' | 'missing' | 글(그 내용으로 codex-ready.py 를 쓴다)
function makeTools(label, { helper = 'real', auth = null } = {}) {
  const base = path.join(tmp, label);
  const tools = path.join(base, 'tools');
  const cfg = path.join(base, 'claude');
  const codexHome = path.join(base, 'codex');
  for (const d of [tools, cfg, codexHome, path.join(base, 'temp')]) fs.mkdirSync(d, { recursive: true });
  fs.copyFileSync(path.join(SRC, 'gen-image.py'), path.join(tools, 'gen-image.py'));
  if (helper === 'real') fs.copyFileSync(path.join(SRC, 'codex-ready.py'), path.join(tools, 'codex-ready.py'));
  else if (helper !== 'missing') fs.writeFileSync(path.join(tools, 'codex-ready.py'), helper);
  if (auth !== null) fs.writeFileSync(path.join(codexHome, 'auth.json'), auth);
  const env = { ...process.env };
  for (const k of ['NODE_TEST_CONTEXT', 'OPENAI_API_KEY']) delete env[k];
  Object.assign(env, {
    PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1',
    IRIS_ROOT: base, CLAUDE_CONFIG_DIR: cfg, CODEX_HOME: codexHome,
    TEMP: path.join(base, 'temp'), TMP: path.join(base, 'temp'),
    OPENAI_API_KEY: '', // 빈 값 → 열쇠 없음(임시 설정 폴더에도 .env 가 없다) → 모델 목록 조회 · API 호출이 일어날 수 없다
  });
  return { base, tools, env, script: path.join(tools, 'gen-image.py') };
}

function py(t, args) {
  const r = spawnSync(PY[0], [...PY[1], ...args], { env: t.env, encoding: 'utf8', timeout: 120000, windowsHide: true });
  assert.equal(r.error, undefined, r.error?.message);
  return { code: r.status, out: r.stdout ?? '', err: r.stderr ?? '' };
}
const gen = (t, args) => py(t, [t.script, ...args]);

test('수동 전환에서는 계정을 확인하지 못해도 이전 중계기나 유료 연결로 넘어가지 않는다',()=>{
  const t=makeTools('manual-official');
  const setup=path.join(t.base,'_agent','setup');
  fs.mkdirSync(setup,{recursive:true});
  const flag=path.join(setup,'iris-gate-mode.json');
  const ready=path.join(t.tools,'codex-ready.py');
  fs.writeFileSync(flag,'{"version":1,"mode":"official"}');
  let r=py(t,[ready,'--json']);
  assert.equal(r.code,1);
  assert.equal(JSON.parse(r.out.trim().split(/\r?\n/).slice(0,-1).join('\n')).reason,'gate-missing');
  r=gen(t,['--check']);
  assert.equal(r.code,1);
  assert.match(r.out,/IRIS Gate: provider=none/);
  assert.doesNotMatch(r.out,/provider=api|candidate model|local codex login|teamclaude/i);
  for(const args of [['--provider','api'],['--exact-size']]){
    assert.equal(gen(t,['--check',...args]).code,4);
  }
  fs.writeFileSync(flag,'{');
  assert.equal(gen(t,['--check']).code,1);
  fs.writeFileSync(flag,'{"version":1,"mode":"official"}');
  fs.writeFileSync(ready,'def official_mode(): return True\ndef readiness(cli_check=True): return {"ok":True,"accounts":["selected"],"kind":"ready","reason":"ok"}\n');
  assert.match(gen(t,['--check']).out,/provider=codex/);
  const prompt=path.join(t.base,'request.txt');
  const out=path.join(t.base,'never.png');
  fs.writeFileSync(prompt,'test');
  r=gen(t,['--prompt-file',prompt,'--out',out,'--simulate-codex-fail']);
  assert.equal(r.code,1);
  assert.match(r.out,/다시 보내지 않았습니다/);
  assert.equal(fs.existsSync(out),false);
});

test('그림은 현재 설치 폴더에서 해당 요청의 결과만 가져온다',{skip},()=>{
  const t=makeTools('manual-image-root');
  const put=(parts,value)=>{
    const file=path.join(t.base,...parts);
    fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,value);
  };
  put(['_agent','setup','iris-gate-mode.json'],'{"version":1,"mode":"official"}');
  put(['_agent','shared','shims','codex.cmd'],'rem IRIS Gate official');
  const id='f4384f13-846c-4c01-9322-0477ceb764b9';
  put(['_agent','codex','generated_images',id,'test.png'],'right');
  put(['codex','generated_images',id,'test.png'],'wrong');
  const exec=tid=>{
    const r=py(t,[PROBE,t.tools,'manual',tid]);
    assert.equal(r.code,0,r.err);
    return JSON.parse(r.out).ok;
  };
  assert.equal(exec(id),true);
  assert.equal(fs.readFileSync(path.join(t.tools,'out.png'),'utf8'),'right');
  assert.equal(exec('../generated_images/'+id),false);
  assert.equal(exec('unrelated'),false);
});

test('본 요청문은 별도 입력으로 넘기고 참조 그림 옵션은 -- 뒤에서 끝난다', {skip}, () => {
  const t = makeTools('refs');
  const dir=path.join(t.base,'_agent');
  fs.mkdirSync(path.join(dir,'setup'),{recursive:true});
  fs.writeFileSync(path.join(dir,'setup','iris-gate-mode.json'),'{"version":1,"mode":"official"}');
  fs.mkdirSync(path.join(dir,'shared','shims'),{recursive:true});
  fs.writeFileSync(path.join(dir,'shared','shims','codex.cmd'),'rem IRIS Gate official');
  const ask = (...refs) => {
    const r = py(t, [PROBE, t.tools, 'cmd', ...refs]);
    assert.equal(r.code, 0, r.err);
    return JSON.parse(r.out.trim().split(/\r?\n/).at(-1)).cmd;
  };
  const two = ask('a.png', 'b.png');
  const sep = two.indexOf('--');
  assert.ok(sep > 0, '-- 가 있다');
  assert.deepEqual(two.slice(sep - 4, sep), ['-i', 'a.png', '-i', 'b.png']);
  assert.equal(two.length, sep + 2, '-- 뒤에는 요청문 하나뿐');
  assert.equal(two[sep+1],'-');

  const none = ask();
  assert.ok(!none.includes('--') && !none.includes('-i'), '참조 그림이 없으면 예전과 같은 명령');
  assert.equal(none.at(-1),'-');
});

test('설정이나 도우미가 없어도 유료 API나 옛 중계기를 호출하지 않는다',{skip},()=>{
  for(const [label,helper] of [['missing','missing'],['broken','bad!'],['no-marker','real']]){
    const t=makeTools(label,{helper,auth:'LEAK-EXAMPLE'});
    const r=gen(t,['--check']);
    assert.equal(r.code,1);
    assert.doesNotMatch(r.out+r.err,/LEAK|provider=api|teamclaude|3456/i);
    assert.equal(gen(t,['--check','--exact-size']).code,4);
  }
});
