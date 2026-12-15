// 맥 설치 프로그램(mac/)의 시험 — 윈도우에서도 도는 것만(순수 함수 · 파일 모양). 맥에서 실제로 깔아 보는 확인은 mac/ci.sh 가 한다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { mergedLock } from '../mac/install.mjs';
import { CLEAN_VARS, agentShim, gitShim, toolShim, macPathParts, shimsDir, writeMacShims } from '../mac/shims.mjs';
import { shellMainText, BUNDLE_ID, MARKER } from '../mac/app.mjs';
import { ORDER, fixExec } from '../mac/stages/unpack.mjs';
import { macRootAgents, ROOT_AGENTS_MARK } from '../mac/build.mjs';

const REPO = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const read = (...p) => fs.readFileSync(path.join(REPO, ...p), 'utf8');
const json = (...p) => JSON.parse(read(...p).replace(/^\uFEFF/, ''));

test('맥 고정표: 공통 부품은 윈도우 고정표에 있고, 맥 부품은 받을 주소와 지문을 갖는다', () => {
  const win = json('lock.json'), mac = json('mac', 'lock.json');
  assert.equal(mac.schema, 1);
  assert.equal(mac.package.platform, 'darwin-arm64');
  for (const id of mac.neutral) assert.ok(win.parts[id], `공통 부품 ${id} 가 윈도우 고정표에 없다`);
  for (const [id, part] of Object.entries(mac.parts)) {
    assert.ok(['tar', 'wheel', 'app-zip', 'download', 'npm-prefix'].includes(part.kind), `${id}: 모르는 종류 ${part.kind}`);
    if (part.kind === 'npm-prefix') continue;
    assert.match(String(part.url ?? ''), /^https:\/\//, `${id}: https 주소`);
    if (part.kind !== 'download') assert.match(String(part.sha256 ?? ''), /^[0-9a-f]{64}$/, `${id}: sha256`);
    assert.doesNotMatch(JSON.stringify(part), /win32|win_amd64|windows|\.exe"/i, `${id}: 윈도우용 파일을 가리킨다`);
  }
  for (const id of ['python', 'node', 'git', 'uv', 'electron', 'codex', 'claude']) assert.ok(mac.parts[id], `맥 부품 ${id}`);
});

test('고정표 합치기: 공통 부품은 윈도우 표에서, 맥 부품은 맥 표에서, 묶음의 목록 파일이 있으면 그 값이 우선', () => {
  const win = { package: { version: '9.9.9', name: 'x' }, parts: { face: { version: '1', dest: 'a' }, hooks: { version: '1' }, node: { version: 'win' } } };
  const mac = { package: { platform: 'darwin-arm64' }, neutral: ['face', 'nope'], parts: { node: { version: 'mac', kind: 'tar' } } };
  const m = mergedLock(win, mac, { parts: { face: { sha256: 'abc' }, extra: { version: '3' } } });
  assert.deepEqual(Object.keys(m.parts).sort(), ['extra', 'face', 'node']);
  assert.deepEqual(m.parts.face, { version: '1', dest: 'a', sha256: 'abc' });
  assert.equal(m.parts.node.version, 'mac');
  assert.equal(m.parts.hooks, undefined, '공통 목록에 없는 윈도우 부품은 가져오지 않는다');
  assert.deepEqual(m.package, { version: '9.9.9', name: 'x', platform: 'darwin-arm64' });
  assert.equal(win.parts.face.sha256, undefined, '받은 표를 고치지 않는다');
});

test('푸는 순서는 맥 고정표의 부품을 빠짐없이 다룬다(일부러 건너뛰는 것만 빼고)', () => {
  const mac = json('mac', 'lock.json');
  const src = read('mac', 'stages', 'unpack.mjs');
  const skip = new Set([.../const SKIP = new Set\(\[([^\]]*)\]\)/.exec(src)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  for (const id of [...mac.neutral, ...Object.keys(mac.parts)]) assert.ok(ORDER.includes(id) || skip.has(id), `${id} 를 풀지도 건너뛰지도 않는다`);
  assert.equal(ORDER[0], 'python', '윈도우에서 만든 zip 을 푸는 도구가 파이썬이라 파이썬이 먼저다');
  assert.equal(new Set(ORDER).size, ORDER.length);
});

test('명령 전달자: 지우는 환경 값 목록이 윈도우 판과 같고, 설정 폴더와 구독 로그인 옵션을 준다', () => {
  const winSrc = read('installer', 'lib', 'shims.mjs');
  const winList = [.../const clean=\[([^\]]*)\]/.exec(winSrc)[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
  assert.deepEqual([...CLEAN_VARS], winList, '맥과 윈도우의 목록이 다르다 — 한쪽에 더했으면 다른 쪽에도 더한다');
  for (const [agent, cfg, dir] of [['claude', 'CLAUDE_CONFIG_DIR', 'claude'], ['codex', 'CODEX_HOME', 'codex']]) {
    const t = agentShim(agent);
    assert.ok(t.startsWith('#!/bin/sh\n'));
    assert.ok(!t.includes('\r'), '줄끝은 LF');
    assert.ok(t.includes(`unset ${CLEAN_VARS.join(' ')}\n`));
    assert.ok(t.includes(`${cfg}="$(cd "$here/../.." && pwd)/${dir}"; export ${cfg}\n`));
    assert.ok(t.trimEnd().endsWith('"$@"'));
    assert.ok(t.includes(`exec "$here/../tools/${agent}/${agent}"`));
  }
  assert.ok(agentShim('codex').includes(' -c model_provider=openai -c forced_login_method=chatgpt "$@"'), '코덱스는 구독 로그인만');
  assert.ok(!agentShim('claude').includes('forced_login_method'));
  assert.ok(gitShim().includes('GIT_EXEC_PATH="$g/libexec/git-core"'));
  assert.equal(toolShim('tools/uv/uv'), '#!/bin/sh\nhere="$(cd "$(dirname "$0")" && pwd)"\nexec "$here/../tools/uv/uv" "$@"\n');
});

test('PATH 맨 앞 폴더의 차례: 전달자 → node → git → python', () => {
  const root = path.join(os.tmpdir(), 'iris-x');
  const tools = path.join(root, '_agent', 'shared', 'tools');
  assert.deepEqual(macPathParts(root), [shimsDir(root), path.join(tools, 'node', 'bin'), path.join(tools, 'git', 'bin'), path.join(tools, 'python', 'bin')]);
});

test('전달자 쓰기: 파일이 생기고, 두 번 써도 내용이 같다', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-macshim-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const first = writeMacShims(root);
  for (const name of ['claude', 'codex', 'git', 'node']) assert.ok(first.includes(name), `전달자 ${name}`);
  const before = Object.fromEntries(first.map((n) => [n, fs.readFileSync(path.join(shimsDir(root), n), 'utf8')]));
  const second = writeMacShims(root);
  assert.deepEqual([...second].sort(), [...first].sort());
  for (const n of second) assert.equal(fs.readFileSync(path.join(shimsDir(root), n), 'utf8'), before[n]);
  if (process.platform !== 'win32') for (const n of first) assert.ok(fs.statSync(path.join(shimsDir(root), n)).mode & 0o100, `${n} 실행 권한`);
});

test('실행 권한 고치기: 실행 파일 머리(Mach-O · #!)를 가진 파일에만 권한을 준다', { skip: process.platform === 'win32' ? '윈도우에는 실행 권한 비트가 없다' : false }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-fixexec-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'bin'));
  fs.writeFileSync(path.join(dir, 'bin', 'tool'), '#!/bin/sh\necho hi\n', { mode: 0o644 });
  fs.writeFileSync(path.join(dir, 'bin', 'macho'), Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]), { mode: 0o644 });
  fs.writeFileSync(path.join(dir, 'note.txt'), 'plain text\n', { mode: 0o644 });
  fixExec(fs, dir);
  assert.ok(fs.statSync(path.join(dir, 'bin', 'tool')).mode & 0o100);
  assert.ok(fs.statSync(path.join(dir, 'bin', 'macho')).mode & 0o100);
  assert.equal(fs.statSync(path.join(dir, 'note.txt')).mode & 0o111, 0);
});

test('앱 껍데기의 시작 파일: 문법이 맞고, 설치 폴더를 옆의 표지 파일에서 읽으며, 경로를 박아 두지 않는다', () => {
  const text = shellMainText();
  assert.doesNotThrow(() => new vm.Script(text, { filename: 'main.js' }));
  assert.ok(text.includes(`'${MARKER}'`));
  assert.doesNotMatch(text, /\/Users\/|C:\\\\/, '사용자 경로가 박혀 있다');
  for (const name of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'IRIS_ROOT', 'IRIS_FACE_NODE']) assert.ok(text.includes(`process.env.${name}`), name);
  assert.equal(BUNDLE_ID, 'com.iris-workspace.iris');
});

test('맥에서 도는 스크립트와 훅은 LF 줄끝 · 올바른 첫 줄 · BOM 없음', () => {
  const files = [['mac', 'install.sh'], ['mac', 'web-install.sh'], ['mac', 'uninstall.sh'], ['mac', 'ci.sh'],
    ...fs.readdirSync(path.join(REPO, 'mac', 'hooks')).filter((f) => f.endsWith('.py')).map((f) => ['mac', 'hooks', f]), ['mac', 'unzip.py']];
  for (const p of files) {
    const buf = fs.readFileSync(path.join(REPO, ...p));
    assert.equal(buf.includes(13), false, `${p.join('/')} 에 CR 이 있다(맥에서 실행되지 않는다)`);
    assert.notEqual(buf[0], 0xef, `${p.join('/')} 에 BOM 이 있다`);
    if (p.at(-1).endsWith('.sh')) assert.ok(buf.toString('utf8').startsWith('#!/bin/sh\n'), `${p.join('/')} 첫 줄`);
  }
});

test('맥 판 경로 보호 훅: 루트에 새로 둘 수 있는 이름의 규칙이 윈도우 판과 글자까지 같다', () => {
  const line = (text) => /^ROOT_ALLOW_NEW = .*$/m.exec(text)?.[0];
  const win = line(read('payload-src', 'policy', 'hooks', 'guard-iris-path.py'));
  assert.ok(win, '윈도우 판에서 규칙 줄을 찾지 못했다');
  assert.equal(line(read('mac', 'hooks', 'guard-iris-path.py')), win);
});

test('한 줄 설치: 받은 파일의 지문을 대조한 뒤에만 풀고, 지우기는 휴지통으로 옮긴다', () => {
  const web = read('mac', 'web-install.sh');
  assert.ok(web.indexOf('shasum -a 256') > 0 && web.indexOf('shasum -a 256') < web.indexOf('tar -x'), '지문 대조가 풀기보다 먼저다');
  assert.match(web, /IRIS_BUNDLE_SHA256/);
  const un = read('mac', 'uninstall.sh');
  assert.match(un, /\.Trash\/IRIS-uninstall-/);
  assert.doesNotMatch(un, /\brm -rf\b/, '지우기 스크립트는 아무것도 영구히 지우지 않는다');
});

test('맥 묶음의 루트 지침 = 윈도우 글 그대로 + 자기개선 구역 앞의 「맥에서 읽는 법」 절', () => {
  const win = read('payload-src', 'policy', 'root-AGENTS.md'), notes = read('mac', 'policy', 'root-AGENTS.mac.md');
  const out = macRootAgents(win, notes);
  const title = notes.split('\n')[0];
  assert.match(title, /^## 맥에서 읽는 법/);
  const at = out.indexOf(title), mark = out.indexOf(ROOT_AGENTS_MARK);
  assert.ok(at !== -1 && at < mark, '절은 자기개선 구역 앞에 있다');
  assert.equal(out.slice(0, at), win.slice(0, win.indexOf(ROOT_AGENTS_MARK)), '절 앞의 글은 윈도우 글과 글자까지 같다');
  assert.equal(out.slice(mark), win.slice(win.indexOf(ROOT_AGENTS_MARK)), '자기개선 구역은 그대로다');
  assert.equal(out.split('\r').length, win.split('\r').length, '줄끝을 바꾸지 않는다');
  assert.ok(notes.trim().split('\n').length <= 10, '맥 안내 절은 열 줄을 넘지 않는다(읽히지 않는 규칙은 규칙이 아니다)');
  assert.doesNotMatch(notes, /\/Users\/|C:\\/, '설치 경로 원문을 적지 않는다');
  assert.throws(() => macRootAgents(out, notes), '이미 들어 있으면 두 번 넣지 않는다');
  assert.throws(() => macRootAgents(win.replace(ROOT_AGENTS_MARK, '<!-- x'), notes), '구역 표시가 없으면 멈춘다');
  const crlf = macRootAgents(win.replace(/\n/g, '\r\n'), notes);
  assert.ok(!/[^\r]\n/.test(crlf), '윈도우 글이 CRLF 면 절도 CRLF 로 넣는다');
});

test('GitHub 작업 파일은 읽기 권한만 갖고, 릴리스를 만들거나 고치지 않는다', () => {
  const yml = read('.github', 'workflows', 'mac.yml');
  assert.match(yml, /permissions:\s*\n\s+contents: read\b/);
  assert.doesNotMatch(yml, /release (create|upload|edit|delete)|contents: write/);
  assert.match(yml, /sh mac\/ci\.sh /);
});
