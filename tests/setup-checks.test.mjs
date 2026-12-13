// T18 ⑤-9 검사 — 9항목 + 인계 2항목, 그리고 "실패해도 먼저 파일을 쓴다"
//
// 각 검사는 따로 부를 수 있게 export 되어 있다. 여기서는 그 하나하나에
// 통과·대기·실패 세 상황을 만들어 준다(실행 파일·MCP 서버는 가짜로).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import {
  run as runChecksStage, runChecks, checkExe, checkMcp, checkPlugins, checkHooks,
  checkConfig, checkDesktop, checkOntology, checkReceiptIdempotent, checkEdge,
  checkSkeleton, checkStructure, checkRelayRoute, checkRelayCodex, tomlSanity, mcpInitialize, collectMcpServers,
  scanCardIds, recordedPaths, resolveExe, installStartedAt, batchWrap,
  allowedDesktopFiles, allowedDoctorShortcuts, resolveStartMenuDir,
} from '../installer/setup/checks.mjs';
import { writeReceipt, newReceiptV2 } from '../installer/lib/receipt.mjs';
import { CODEX_PROVIDER_ID, CODEX_PROVIDER_LINES } from '../installer/lib/shims.mjs';

const tmp = fs.mkdtempSync(path.join(process.env.IRIS_TEST_TMP || os.tmpdir(), 't18c-'));
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

let seq = 0;
function newRoot(label) {
  const root = path.join(tmp, `${label}-${seq += 1}`);
  fs.mkdirSync(path.join(root, '_agent', 'setup'), { recursive: true });
  return root;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text, null, 2), 'utf8');
  return file;
}

function ctxFor(root, extra = {}) {
  return {
    root,
    fs,
    env: { PATH: 'C:\\windows' },
    log: () => {},
    precheck: { recorded: { edge: { present: true }, office: true, hancom: true } },
    receipt: { schema: 2, setup: {}, online: {} },
    choice: { subscriptions: ['claude'], leadAgent: 'claude' },
    manifest: { package: { name: 'IRIS', version: '2.0.0' } },
    run: async () => ({ code: 0, out: 'v1.0.0', err: '' }),
    // 검사 12 는 중계기(127.0.0.1:3456)에 실제 요청을 보내므로 시험에서는 항상 막아 둔다
    // (이 개발 PC 의 진짜 중계기·계정에 닿으면 안 된다).
    fetch: async () => { throw new Error('offline (test)'); },
    readUserEnv: async () => ({ exists: false, type: null, value: null }),
    ...extra,
  };
}

// 검사 12 의 배선 4곳 중 파일 셋(심·소환하기·영수증 env)을 통과 상태로 놓는다.
function wireRelay(root, receipt) {
  const line = 'set "ANTHROPIC_BASE_URL=http://127.0.0.1:3456"';
  write(path.join(root, '_agent', 'shared', 'shims', 'claude.cmd'), `@echo off\r\n${line}\r\n`);
  write(path.join(root, '소환하기.cmd'), `@echo off\r\n${line}\r\n`);
  if (receipt) receipt.env = { ...(receipt.env ?? {}), ANTHROPIC_BASE_URL: 'http://127.0.0.1:3456', applied: false };
}

// 중계기 흉내: /teamclaude/status 는 계정 목록, /v1/messages 는 지정한 응답.
function fakeRelay({ accounts = [], probe = { status: 200, body: { id: 'msg_1' } } } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method ?? 'GET' });
    if (String(url).endsWith('/teamclaude/status')) {
      return { ok: true, status: 200, json: async () => ({ accounts }), text: async () => '' };
    }
    const body = JSON.stringify(probe.body ?? {});
    return { ok: probe.status >= 200 && probe.status < 300, status: probe.status, json: async () => JSON.parse(body), text: async () => body };
  };
  return { fetchImpl, calls };
}

// ---------------------------------------------------------------------------
// 1. 실행 파일
// ---------------------------------------------------------------------------

test('검사1: 네 실행 파일이 모두 버전을 말하면 통과', async () => {
  const root = newRoot('exe-ok');
  const asked = [];
  const c = await checkExe(ctxFor(root, {
    run: async (exe, args) => { asked.push([path.basename(exe), args[args.length - 1]]); return { code: 0, out: 'v24.17.0', err: '' }; },
  }));
  assert.equal(c.status, 'pass');
  assert.equal(asked.length, 4);
  assert.deepEqual(asked.map((a) => a[0]), ['node', 'python', 'git', 'codex']);
  assert.ok(asked.every((a) => a[1] === '--version'));
});

test('검사1: 하나라도 실행되지 않으면 실패(막음)', async () => {
  const root = newRoot('exe-bad');
  const c = await checkExe(ctxFor(root, {
    run: async (exe) => (/codex/.test(exe) ? { code: 9009, out: '', err: 'not found' } : { code: 0, out: 'ok', err: '' }),
  }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /codex 실행 실패/);
});

test('검사1: 심이 있으면 심을 부른다(사용자가 실제로 쓰는 입구)', () => {
  const root = newRoot('exe-shim');
  write(path.join(root, '_agent', 'shared', 'shims', 'python.cmd'), '@echo off');
  const r = resolveExe(ctxFor(root), 'python');
  assert.equal(r.via, 'shim');
  assert.ok(r.path.endsWith('shims\\python.cmd'));
});

// ---------------------------------------------------------------------------
// 2. MCP initialize
// ---------------------------------------------------------------------------

// 가짜 stdio 서버. `reply` 로 세 가지 성격을 만든다:
//   'result' 정상 응답 · 'error' 거절 · 'silent' 무응답(시간 초과) · 'close' 즉사
function fakeSpawn({ reply = 'result', killed = [] } = {}) {
  return (command, args) => {
    const child = new EventEmitter();
    child.pid = 4242;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => killed.push(command);
    child.stdin = {
      write: (line) => {
        const req = JSON.parse(line);
        setImmediate(() => {
          if (reply === 'result') {
            child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: path.basename(command) } } })}\n`);
          } else if (reply === 'error') {
            child.stdout.emit('data', `${JSON.stringify({ jsonrpc: '2.0', id: req.id, error: { message: '거절' } })}\n`);
          } else if (reply === 'close') {
            child.stderr.emit('data', 'ModuleNotFoundError');
            child.emit('close', 1);
          }
        });
      },
    };
    return child;
  };
}

function withServers(root, servers) {
  write(path.join(root, '_agent', 'claude', '.claude.json'), { mcpServers: servers });
  return root;
}

test('검사2: 등록된 서버가 전부 initialize 에 답하면 통과하고, 띄운 자식은 종료한다', async () => {
  const root = withServers(newRoot('mcp-ok'), {
    playwright: { command: 'C:\\t\\playwright.cmd', args: [] },
    'pdf-automation': { command: 'C:\\t\\python.exe', args: ['server.py'] },
  });
  const killed = [];
  const c = await checkMcp(ctxFor(root), { spawn: fakeSpawn({ killed }) });
  assert.equal(c.status, 'pass');
  assert.equal(c.results.length, 2);
  assert.equal(killed.length, 2, '띄운 것은 전부 내가 정리한다');
  assert.match(c.detail, /실제 화면 열기는 하지 않습니다/);
});

test('검사2: 서버 하나가 답하지 않으면 실패', async () => {
  const root = withServers(newRoot('mcp-bad'), { playwright: { command: 'C:\\t\\playwright.cmd' } });
  const c = await checkMcp(ctxFor(root), { spawn: fakeSpawn({ reply: 'silent' }), timeoutMs: 40 });
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /playwright/);
});

// 2026-09-17 VM S01 6차 실측: 한컴 없는 손님에서 hwp 서버가 initialize 에 **답했는데도** 사람에게는
// "한컴을 깔면 쓴다"가 맞는 말이다. 답을 했든 못 했든 프로그램이 없으면 pending.
test('검사2: 문서 MCP 가 initialize 에 답해도 그 프로그램이 없으면 pass 가 아니라 pending', async () => {
  const root = withServers(newRoot('mcp-doc-answers'), {
    'hwp-automation': { command: 'C:\\t\\python.exe', args: ['server.py'] },
    'pdf-automation': { command: 'C:\\t\\python.exe', args: ['server.py'] },
  });
  const ctx = ctxFor(root, { precheck: { recorded: { edge: { present: true }, office: false, hancom: false } } });
  const c = await checkMcp(ctx, { spawn: fakeSpawn({}) });
  assert.equal(c.status, 'pending');
  const hwp = c.results.find((r) => r.name.endsWith('hwp-automation'));
  assert.equal(hwp.status, 'pending');
  const pdf = c.results.find((r) => r.name.endsWith('pdf-automation'));
  assert.equal(pdf.status, 'pass', 'pdf 는 프로그램이 필요 없으니 답하면 pass');
});

test('검사2: 문서 MCP 는 오피스·한컴이 없으면 실패가 아니라 대기', async () => {
  const root = withServers(newRoot('mcp-doc'), {
    'hwp-automation': { command: 'C:\\t\\python.exe', args: ['server.py'] },
    'excel-automation': { command: 'C:\\t\\python.exe', args: ['server.py'] },
  });
  const ctx = ctxFor(root, { precheck: { recorded: { edge: { present: true }, office: false, hancom: false } } });
  const c = await checkMcp(ctx, { spawn: fakeSpawn({ reply: 'close' }) });
  assert.equal(c.status, 'pending');
  assert.equal(c.results.filter((r) => r.status === 'pending').length, 2);
  assert.match(c.detail, /한컴오피스\(한글\)가 없어 대기/);
});

test('검사2: 클로드 명시 등록이 6개가 아니면 그 사실을 적어 둔다', async () => {
  const root = withServers(newRoot('mcp-count'), { playwright: { command: 'x.cmd' } });
  const c = await checkMcp(ctxFor(root), { spawn: fakeSpawn() });
  assert.match(c.detail, /클로드 명시 등록 1개 — 기대값 6개/);
});

test('검사2: 플러그인이 스스로 띄우는 MCP 도 목록에 들어온다', () => {
  const root = newRoot('mcp-plugin');
  const pdir = path.join(root, '_agent', 'claude', 'plugins', 'cache', 'iris-local', 'self-improve', '0.2.0');
  write(path.join(pdir, '.mcp.json'), { mcpServers: { 'self-improve': { command: 'node', args: ['${CLAUDE_PLUGIN_ROOT}/server/index.js'] } } });
  write(path.join(root, '_agent', 'claude', 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { 'self-improve@iris-local': [{ installPath: pdir, version: '0.2.0' }] },
  });
  const found = collectMcpServers(ctxFor(root));
  assert.equal(found.length, 1);
  assert.equal(found[0].name, 'plugin:self-improve:self-improve');
  // ${CLAUDE_PLUGIN_ROOT} 는 글자 그대로 펴진다(클로드가 하는 것과 같게).
  assert.equal(found[0].args[0], `${pdir}/server/index.js`);
});

test('mcpInitialize: 실행 명령이 없으면 띄우지 않는다', async () => {
  const r = await mcpInitialize({ name: 'x' }, { spawn: () => { throw new Error('띄우면 안 된다'); } });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'no-command');
});

// ---------------------------------------------------------------------------
// 3. 플러그인
// ---------------------------------------------------------------------------

test('검사3: 표지 파일 또는 스킬 파일이 있으면 통과, 폴더가 없으면 실패', () => {
  const root = newRoot('plugins');
  const good = path.join(root, 'cache', 'superpowers');
  write(path.join(good, '.claude-plugin', 'plugin.json'), { name: 'superpowers' });
  const skillOnly = path.join(root, 'cache', 'skills-only');
  write(path.join(skillOnly, 'brainstorming', 'SKILL.md'), '# skill');
  write(path.join(root, '_agent', 'claude', 'plugins', 'installed_plugins.json'), {
    version: 2,
    plugins: {
      'superpowers@iris-local': [{ installPath: good }],
      'skills-only@iris-local': [{ installPath: skillOnly }],
    },
  });
  assert.equal(checkPlugins(ctxFor(root)).status, 'pass');

  write(path.join(root, '_agent', 'claude', 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { 'gone@iris-local': [{ installPath: path.join(root, 'cache', 'gone') }] },
  });
  const bad = checkPlugins(ctxFor(root));
  assert.equal(bad.status, 'fail');
  assert.match(bad.detail, /설치 폴더가 없습니다/);
});

// ---------------------------------------------------------------------------
// 4. 훅 문법
// ---------------------------------------------------------------------------

test('검사4: 훅 스크립트를 각각 파워셸 파서·py_compile·node --check 로 본다(실행하지 않는다)', async () => {
  const root = newRoot('hooks');
  write(path.join(root, '_agent', 'claude', 'scripts', 'block-blanket-kill.ps1'), '# ps');
  write(path.join(root, '_agent', 'claude', 'scripts', 'guard-iris-path.py'), '# py');
  write(path.join(root, '_ontology', 'check_fresh.py'), '# py');
  // 2.0.65: 세션 시작 훅으로 걸리는 로그인 열쇠 알림 스크립트
  write(path.join(root, '_agent', 'shared', 'tools', 'iris-auth', 'status.mjs'), '// mjs');
  const calls = [];
  const c = await checkHooks(ctxFor(root, {
    run: async (exe, args) => { calls.push({ exe: path.basename(exe), args }); return { code: 0, out: '', err: '' }; },
  }));
  assert.equal(c.status, 'pass');
  assert.equal(calls.length, 4);
  assert.equal(calls[0].exe, 'powershell');
  assert.match(calls[0].args[2], /Parser\]::ParseFile/);
  assert.deepEqual(calls[1].args.slice(-3, -1), ['-m', 'py_compile']);
  assert.deepEqual(calls[3].args.slice(-2), ['--check', path.join(root, '_agent', 'shared', 'tools', 'iris-auth', 'status.mjs')], '.mjs 훅은 문법만 본다(--check) — 돌리면 상태 파일을 쓴다');
  assert.match(c.detail, /4개 전부 문법 정상/);
});

test('검사4: 새 설치에는 계정 확인 도구가 있어야 하며 옛 열쇠 알림으로 대신할 수 없다', async () => {
  const root = newRoot('hooks-manual');
  write(path.join(root, '_agent', 'claude', 'scripts', 'block-blanket-kill.ps1'), '# ps');
  write(path.join(root, '_agent', 'claude', 'scripts', 'guard-iris-path.py'), '# py');
  write(path.join(root, '_ontology', 'check_fresh.py'), '# py');
  const calls=[];
  const ctx={...ctxFor(root,{run:async(exe,args)=>{calls.push(args);return {code:0,out:'',err:''};}}),lock:{package:{gateMode:'official'}}};
  const file=path.join(root,'_agent','shared','tools','face','daemon','official-tool.mjs');
  write(file,'// official');
  assert.equal((await checkHooks(ctx)).status,'pass');
  assert.deepEqual(calls.at(-1),['--check',file]);
  fs.unlinkSync(file);
  write(path.join(root,'_agent','shared','tools','iris-auth','status.mjs'),'// old');
  const missing=await checkHooks(ctx);
  assert.equal(missing.status,'fail');
  assert.match(missing.detail,/official-tool[.]mjs/);
});

test('검사4: 로그인 열쇠 알림 스크립트(status.mjs)가 없거나 문법이 깨졌으면 잡는다', async () => {
  const root = newRoot('hooks-auth');
  write(path.join(root, '_agent', 'claude', 'scripts', 'block-blanket-kill.ps1'), '# ps');
  write(path.join(root, '_agent', 'claude', 'scripts', 'guard-iris-path.py'), '# py');
  write(path.join(root, '_ontology', 'check_fresh.py'), '# py');
  const ok = async () => ({ code: 0, out: '', err: '' });
  const missing = await checkHooks(ctxFor(root, { run: ok }));
  assert.equal(missing.status, 'fail');
  assert.match(missing.detail, /status\.mjs\(파일이 없습니다\)/);
  write(path.join(root, '_agent', 'shared', 'tools', 'iris-auth', 'status.mjs'), 'import {');
  const broken = await checkHooks(ctxFor(root, {
    run: async (exe, args) => (args.includes('--check') ? { code: 1, out: '', err: 'SyntaxError: Unexpected end of input' } : { code: 0, out: '', err: '' }),
  }));
  assert.equal(broken.status, 'fail');
  assert.match(broken.detail, /status\.mjs\(문법 오류/);
});

test('배치 파일(.cmd 심)은 cmd.exe 를 거쳐 띄운다(윈도 Node 의 spawn EINVAL 회피)', async () => {
  const root = newRoot('batch');
  write(path.join(root, '_agent', 'shared', 'shims', 'python.cmd'), '@echo off');
  const calls = [];
  await checkExe(ctxFor(root, {
    run: async (exe, args) => { calls.push({ exe, args }); return { code: 0, out: 'ok', err: '' }; },
  }));
  const py = calls.find((c) => c.args.some((a) => String(a).endsWith('python.cmd')));
  assert.equal(path.basename(py.exe), 'cmd.exe');
  assert.deepEqual(py.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.equal(py.args[py.args.length - 1], '--version');
  assert.deepEqual(batchWrap('C:\\t\\git.exe', ['--version']), { exe: 'C:\\t\\git.exe', args: ['--version'] });
});

test('검사4: 문법이 깨졌거나 파일이 없으면 실패', async () => {
  const root = newRoot('hooks-bad');
  write(path.join(root, '_agent', 'claude', 'scripts', 'block-blanket-kill.ps1'), '# ps');
  const c = await checkHooks(ctxFor(root, { run: async () => ({ code: 1, out: 'Missing }', err: '' }) }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /guard-iris-path\.py\(파일이 없습니다\)/);
});

// ---------------------------------------------------------------------------
// 5. 설정 파일
// ---------------------------------------------------------------------------

test('tomlSanity: 표 머리가 깨졌거나 같은 표가 두 번이면 잡는다', () => {
  assert.equal(tomlSanity('[mcp_servers.hwp]\ncommand = "x"\n').ok, true);
  assert.equal(tomlSanity('[mcp_servers.hwp\ncommand = "x"\n').ok, false);
  const dup = tomlSanity('[mcp_servers.x]\na = 1\n[mcp_servers.x]\nb = 2\n');
  assert.equal(dup.ok, false);
  assert.match(dup.problems[0], /두 번 있습니다/);
  // 배열 표는 여러 번 나와도 정상이고, 여러 줄 문자열 안의 대괄호는 무시한다.
  assert.equal(tomlSanity('[[hooks]]\na=1\n[[hooks]]\nb=2\n').ok, true);
  assert.equal(tomlSanity('text = """\n[not a table\n"""\n').ok, true);
});

test('검사5: 설정 3종이 파싱되면 통과, 깨지면 실패', () => {
  const root = newRoot('config');
  write(path.join(root, '_agent', 'claude', 'settings.json'), { permissions: {} });
  write(path.join(root, '_agent', 'claude', '.claude.json'), { mcpServers: {} });
  write(path.join(root, '_agent', 'codex', 'config.toml'), '[mcp_servers.pdf]\ncommand = "python"\n');
  assert.equal(checkConfig(ctxFor(root)).status, 'pass');

  write(path.join(root, '_agent', 'claude', 'settings.json'), '{ broken');
  const bad = checkConfig(ctxFor(root));
  assert.equal(bad.status, 'fail');
  assert.match(bad.detail, /settings\.json/);
});

// ---------------------------------------------------------------------------
// 6. 바탕화면·루트 밖
// ---------------------------------------------------------------------------

test('검사6: 바탕화면에서 허용된 바로가기 하나는 세지 않는다', async () => {
  const root = newRoot('desktop-ok');
  const desktop = path.join(tmp, `desk-${seq}`);
  fs.mkdirSync(desktop, { recursive: true });
  write(path.join(desktop, 'IRIS.lnk'), 'shortcut');
  write(path.join(desktop, '내 문서.txt'), 'old');
  fs.utimesSync(path.join(desktop, '내 문서.txt'), new Date('2020-01-01'), new Date('2020-01-01'));

  const ctx = ctxFor(root, {
    desktopDir: desktop,
    receipt: { schema: 2, setup: { unpack: { startedAt: new Date(Date.now() - 60000).toISOString() } } },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'pass');
  assert.equal(c.strays.length, 0);
});

test('검사6: 설치 뒤 생긴 다른 파일은 실패로 잡는다', async () => {
  const root = newRoot('desktop-bad');
  const desktop = path.join(tmp, `desk-bad-${seq}`);
  fs.mkdirSync(desktop, { recursive: true });
  write(path.join(desktop, 'IRIS.lnk'), 'shortcut');
  write(path.join(desktop, '설치기가 흘린 파일.txt'), 'oops');

  const ctx = ctxFor(root, {
    desktopDir: desktop,
    receipt: { schema: 2, setup: { unpack: { startedAt: new Date(Date.now() - 60000).toISOString() } } },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'fail');
  assert.deepEqual(c.strays.map((s) => s.name), ['설치기가 흘린 파일.txt']);
});

test('검사6: 동기화 클라이언트 임시 파일(.tmp.driveupload 등)은 새 항목으로 세지 않는다', async () => {
  // 2026-09-18 실사용: 바탕화면이 Google Drive 동기화 폴더인 PC 에서 IRIS.lnk 를 올리는 동안
  // `.tmp.driveupload` 가 생겨 검사 6 이 실패 → 설치가 "setup-incomplete" 로 멈췄다.
  const root = newRoot('desktop-sync');
  const desktop = path.join(tmp, `desk-sync-${seq}`);
  fs.mkdirSync(desktop, { recursive: true });
  write(path.join(desktop, 'IRIS.lnk'), 'shortcut');
  write(path.join(desktop, '.tmp.driveupload'), '');
  write(path.join(desktop, '~$보고서.docx'), 'lock');
  write(path.join(desktop, 'Thumbs.db'), 'cache');
  write(path.join(desktop, '설치기가 흘린 파일.txt'), 'oops');

  const ctx = ctxFor(root, {
    desktopDir: desktop,
    receipt: { schema: 2, setup: { unpack: { startedAt: new Date(Date.now() - 60000).toISOString() } } },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'fail');
  assert.deepEqual(c.strays.map((s) => s.name), ['설치기가 흘린 파일.txt'], '동기화 임시 파일 셋은 빠지고 진짜 흘린 파일만 남는다');
});

test('검사6: 윈도가 스스로 놓는 Microsoft Edge.lnk 는 새 항목으로 세지 않는다(VM S02 Windows 10, 2026-09-18)', async () => {
  const root = newRoot('desktop-os');
  const desktop = path.join(tmp, `desk-os-${seq}`);
  fs.mkdirSync(desktop, { recursive: true });
  write(path.join(desktop, 'IRIS.lnk'), 'shortcut');
  write(path.join(desktop, 'Microsoft Edge.lnk'), 'edge updater made this');
  const ctx = ctxFor(root, {
    desktopDir: desktop,
    receipt: { schema: 2, setup: { unpack: { startedAt: new Date(Date.now() - 60000).toISOString() } } },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'pass', c.detail);
  // 목록은 좁다 — 다른 바로가기는 여전히 잡는다.
  write(path.join(desktop, 'Some Game.lnk'), 'not ours');
  const c2 = await checkDesktop(ctx);
  assert.equal(c2.status, 'fail');
  assert.deepEqual(c2.strays.map((s) => s.name), ['Some Game.lnk']);
});

// 2026-10-16 실사용(다른 학교, 재설치): 바탕화면에 원래 있던 업무·스캔 폴더 등이
// "허용되지 않은 새 항목 4개"로 잡혀 설치가 setup-incomplete 로 멈췄다. 원인 = 폴더는 안에 파일을
// 넣기만 해도 수정 시각이 바뀌는데 검사가 수정 시각만 봤다. IRIS 는 바탕화면에 폴더를 만들지 않는다.
test('검사6 (2.0.44): 설치 전부터 있던 폴더는 설치 중에 안을 고쳐도 새 항목이 아니다', async () => {
  const root = newRoot('desktop-old-folder');
  const desktop = path.join(tmp, `desk-oldf-${seq}`);
  fs.mkdirSync(path.join(desktop, '3학년부 자료'), { recursive: true });
  write(path.join(desktop, 'IRIS.lnk'), 'shortcut');
  // 폴더는 지금 만들어졌고(만든 시각 < 설치 시작), 설치 중에 안을 고쳐 수정 시각만 설치 뒤로 간다.
  const later = new Date(Date.now() + 60000);
  fs.utimesSync(path.join(desktop, '3학년부 자료'), later, later);
  const ctx = ctxFor(root, {
    desktopDir: desktop,
    receipt: { schema: 2, setup: { unpack: { startedAt: new Date(Date.now() + 10000).toISOString() } } },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'pass', c.detail);
  assert.equal(c.strays.length, 0);
});

test('검사6 (2.0.44): 설치 중 새로 생긴 폴더는 사용자 것으로 보고 통과(따로 적음), 새 파일은 여전히 실패', async () => {
  const root = newRoot('desktop-new-folder');
  const desktop = path.join(tmp, `desk-newf-${seq}`);
  fs.mkdirSync(path.join(desktop, '새 폴더'), { recursive: true });
  write(path.join(desktop, 'IRIS.lnk'), 'shortcut');
  const ctx = ctxFor(root, {
    desktopDir: desktop,
    receipt: { schema: 2, setup: { unpack: { startedAt: new Date(Date.now() - 60000).toISOString() } } },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'pass', c.detail);
  assert.deepEqual(c.userFolders.map((f) => f.name), ['새 폴더']);
  assert.match(c.detail, /새 폴더/);
  write(path.join(desktop, '설치기가 흘린 파일.txt'), 'oops');
  const c2 = await checkDesktop(ctx);
  assert.equal(c2.status, 'fail');
  assert.deepEqual(c2.strays.map((s) => s.name), ['설치기가 흘린 파일.txt']);
});

test('검사6: 단계 기록에 루트 밖 경로가 있으면 실패', async () => {
  const root = newRoot('outside');
  const ctx = ctxFor(root, {
    desktopDir: null,
    receipt: {
      schema: 2,
      setup: {
        skeleton: { startedAt: new Date().toISOString(), recorded: { files: { created: ['_agent\\setup\\x.json'] } } },
        // 정화 규칙(사용자 프로필 경로 금지)에 이 시험 파일 자체가 걸리지 않도록
        // 가짜 경로는 조각으로 지어 쓴다.
        relay: { recorded: { files: { created: [['C:', 'Users', '다른사람', 'Desktop', 'IRIS.lnk'].join('\\')] } } },
      },
    },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'fail');
  assert.equal(c.outside.length, 1);
  assert.equal(c.outside[0].stage, 'relay');
});

// 2026-09-17 VM S06 실측: relay 가 기록한 이 사용자 바탕화면의 IRIS.lnk(허용 파일)가
// "IRIS 폴더 밖 쓰기 2건"으로 잡혀 검사 6이 실패했다. 이 사용자 바탕화면의 허용 파일은 정상.
test('검사6: 이 사용자 바탕화면의 허용 바로가기(IRIS.lnk)는 루트 밖 쓰기가 아니고, 두 번 기록돼도 한 건', async () => {
  const root = newRoot('own-desktop-lnk');
  const desktop = path.join(tmp, `desk-${seq}`);
  fs.mkdirSync(desktop, { recursive: true });
  const lnk = path.join(desktop, 'IRIS.lnk');
  const ctx = ctxFor(root, {
    desktopDir: desktop,
    receipt: {
      schema: 2,
      setup: {
        relay: { startedAt: new Date().toISOString(), recorded: { files: { created: [lnk, lnk] } } },
      },
    },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'pass', `허용 바로가기는 정상이어야 한다: ${c.detail}`);
  assert.equal(c.outside.length, 0);
});

// ---------------------------------------------------------------------------
// 2.0.66 — 「IRIS Doctor」 바로가기(바탕화면 + 시작 메뉴). 이 허용이 빠지면 새 설치가 검사 6 에서 멈춘다.
// 허용은 좁게: 설치기가 만든 **정확한 두 경로**만(시작 메뉴 폴더 전체 · 이름만 같은 다른 자리는 여전히 실패).
// ---------------------------------------------------------------------------

// 실행기 단계(⑤-7)가 남기는 기록 모양 그대로.
function relayWithDoctor(desktopLnk, startMenuLnk, extra = {}) {
  return {
    startedAt: new Date(Date.now() - 60000).toISOString(),
    recorded: {
      desktopShortcut: { status: 'created', path: extra.irisLnk ?? null, detail: extra.irisLnk ?? null },
      doctorShortcut: {
        status: 'created',
        desktop: desktopLnk ? { ok: true, path: desktopLnk } : { ok: false, path: null, cause: extra.cause ?? 'access denied' },
        startMenu: startMenuLnk ? { ok: true, path: startMenuLnk } : { ok: false, path: null, cause: extra.cause ?? 'access denied' },
      },
    },
  };
}

test('검사6 (2.0.66): 허용 이름 — 「IRIS」 바로가기에 더해 「<이름> Doctor.lnk」 · 「IRIS Doctor.lnk」', () => {
  const root = path.join(tmp, 'names', 'IRIS-연습');
  assert.deepEqual([...allowedDoctorShortcuts(root)], ['IRIS-연습 Doctor.lnk', 'IRIS Doctor.lnk']);
  assert.deepEqual([...allowedDoctorShortcuts(path.join(tmp, 'names', 'IRIS'))], ['IRIS Doctor.lnk']);
  const all = [...allowedDesktopFiles(root)];
  assert.deepEqual(all.slice(0, 3), ['IRIS-연습.lnk', 'IRIS.lnk', 'desktop.ini'], '앞의 셋은 2.0.65 그대로(화면 글이 첫째 이름을 쓴다)');
  for (const n of allowedDoctorShortcuts(root)) assert.ok(all.includes(n));
});

test('검사6 (2.0.66): 새 설치 — 바탕화면에 「IRIS」 와 「IRIS Doctor」 가 새로 생기고 시작 메뉴에도 Doctor 바로가기가 기록돼 있으면 통과', async () => {
  const root = newRoot('doctor-ok');
  const desktop = path.join(tmp, `desk-${seq}`); const programs = path.join(tmp, `programs-${seq}`);
  write(path.join(desktop, 'IRIS.lnk'), 'shortcut');
  write(path.join(desktop, 'IRIS Doctor.lnk'), 'shortcut');
  write(path.join(programs, 'IRIS Doctor.lnk'), 'shortcut');
  const ctx = ctxFor(root, {
    desktopDir: desktop,
    startMenuDir: programs,
    receipt: { schema: 2, setup: { relay: relayWithDoctor(path.join(desktop, 'IRIS Doctor.lnk'), path.join(programs, 'IRIS Doctor.lnk'), { irisLnk: path.join(desktop, 'IRIS.lnk') }) } },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'pass', c.detail);
  assert.deepEqual(c.strays, []); assert.deepEqual(c.outside, []);
  // 영혼 이름이 다른 연습 설치: 그 이름의 Doctor 바로가기도 같은 규칙
  const root2 = path.join(tmp, `practice-${seq += 1}`, 'IRIS-연습');
  fs.mkdirSync(path.join(root2, '_agent', 'setup'), { recursive: true });
  write(path.join(desktop, 'IRIS-연습 Doctor.lnk'), 'shortcut');
  const c2 = await checkDesktop(ctxFor(root2, { desktopDir: desktop, startMenuDir: programs, receipt: { schema: 2, setup: { relay: relayWithDoctor(path.join(desktop, 'IRIS-연습 Doctor.lnk'), path.join(programs, 'IRIS-연습 Doctor.lnk')) } } }));
  assert.equal(c2.status, 'pass', c2.detail);
});

// 2.0.69(2026-12-02 사용자 결정 "바탕화면 바로가기 Doctor 는 필요없음 · 이미 깔린 사람은 그대로 둠") — 영구 시험.
// 새 설치의 기록은 바탕화면 쪽이 "없음(absent)"이고, 옛 판이 만든 바탕화면 것이 남은 PC 는 "그대로 둠(kept)"이다. 둘 다 검사 6 을 통과해야 한다.
test('검사6 (2.0.69): 새 설치 — 바탕화면에는 「IRIS」 하나, Doctor 바로가기는 시작 메뉴에만 기록돼 있으면 통과', async () => {
  const root = newRoot('doctor-menu-only');
  const desktop = path.join(tmp, `desk-${seq}`); const programs = path.join(tmp, `programs-${seq}`);
  write(path.join(desktop, 'IRIS.lnk'), 'shortcut');
  write(path.join(programs, 'IRIS Doctor.lnk'), 'shortcut');
  const relay = {
    startedAt: new Date(Date.now() - 60000).toISOString(),
    recorded: {
      desktopShortcut: { status: 'created', path: path.join(desktop, 'IRIS.lnk'), detail: path.join(desktop, 'IRIS.lnk') },
      doctorShortcut: { status: 'created', desktop: { ok: false, path: null, absent: true }, startMenu: { ok: true, path: path.join(programs, 'IRIS Doctor.lnk') } },
    },
  };
  const c = await checkDesktop(ctxFor(root, { desktopDir: desktop, startMenuDir: programs, receipt: { schema: 2, setup: { relay } } }));
  assert.equal(c.status, 'pass', c.detail);
  assert.deepEqual(c.strays, []); assert.deepEqual(c.outside, []);
});

test('검사6 (2.0.69): 옛 판(2.0.66 ~ 2.0.68)이 만든 바탕화면 「IRIS Doctor」 가 남아 있는 PC 의 업데이트도 통과 — 그 바로가기는 "그대로 둠"으로 기록되고 여전히 허용된 자리다', async () => {
  const root = newRoot('doctor-old-desktop');
  const desktop = path.join(tmp, `desk-${seq}`); const programs = path.join(tmp, `programs-${seq}`);
  write(path.join(desktop, 'IRIS.lnk'), 'shortcut');
  write(path.join(desktop, 'IRIS Doctor.lnk'), 'shortcut');
  write(path.join(programs, 'IRIS Doctor.lnk'), 'shortcut');
  const relay = {
    startedAt: new Date(Date.now() - 60000).toISOString(),
    recorded: {
      desktopShortcut: { status: 'created', path: path.join(desktop, 'IRIS.lnk'), detail: path.join(desktop, 'IRIS.lnk') },
      doctorShortcut: {
        status: 'kept',
        desktop: { ok: true, path: path.join(desktop, 'IRIS Doctor.lnk'), kept: true },
        startMenu: { ok: true, path: path.join(programs, 'IRIS Doctor.lnk'), kept: true },
      },
    },
  };
  const c = await checkDesktop(ctxFor(root, { desktopDir: desktop, startMenuDir: programs, receipt: { schema: 2, setup: { relay } } }));
  assert.equal(c.status, 'pass', c.detail);
  assert.deepEqual(c.strays, []); assert.deepEqual(c.outside, []);
  assert.ok(allowedDesktopFiles(root).includes('IRIS Doctor.lnk'), '허용 이름에서 Doctor 바로가기를 빼지 않았다(빼면 옛 PC 가 검사 6 에서 멈춘다)');
});

test('검사6 (2.0.66): Doctor 바로가기의 허용은 정확한 두 경로뿐 — 시작 메뉴의 다른 파일 · 하위 폴더 · 다른 폴더의 같은 이름 · 다른 사용자는 "폴더 밖 쓰기"', async () => {
  const root = newRoot('doctor-narrow');
  const desktop = path.join(tmp, `desk-${seq}`); const programs = path.join(tmp, `programs-${seq}`);
  fs.mkdirSync(desktop, { recursive: true }); fs.mkdirSync(programs, { recursive: true });
  const check = async (paths) => checkDesktop(ctxFor(root, { desktopDir: desktop, startMenuDir: programs, receipt: { schema: 2, setup: { relay: { startedAt: new Date().toISOString(), recorded: { files: { created: paths } } } } } }));
  // 정확한 둘 → 통과
  let c = await check([path.join(desktop, 'IRIS Doctor.lnk'), path.join(programs, 'IRIS Doctor.lnk')]);
  assert.equal(c.status, 'pass', c.detail);
  // 대소문자만 다른 것은 같은 경로(윈도우)
  c = await check([path.join(programs.toUpperCase(), 'iris doctor.LNK')]);
  assert.equal(c.status, 'pass', c.detail);
  // 하나씩 어긋난 것 → 전부 실패
  const bad = [
    path.join(programs, 'IRIS.lnk'),                         // 시작 메뉴에는 설치기가 「IRIS」 를 만들지 않는다
    path.join(programs, 'Other.lnk'),                        // 시작 메뉴 폴더 전체를 허용하지 않는다
    path.join(programs, 'IRIS', 'IRIS Doctor.lnk'),          // 하위 폴더
    path.join(desktop, 'sub', 'IRIS Doctor.lnk'),            // 바탕화면의 하위 폴더
    path.join(tmp, `elsewhere-${seq}`, 'IRIS Doctor.lnk'),   // 이름만 같은 다른 자리
    path.join(programs, 'IRIS Doctor.lnk.bak'),              // 비슷한 이름
    path.join(`${programs}-old`, 'IRIS Doctor.lnk'),         // 이름이 비슷한 옆 폴더
  ];
  for (const p of bad) {
    c = await check([p]);
    assert.equal(c.status, 'fail', `허용되면 안 된다: ${p}`);
    assert.equal(c.outside.length, 1, p);
  }
  // 정확한 둘 + 어긋난 하나 → 어긋난 하나만 잡힌다
  c = await check([path.join(desktop, 'IRIS Doctor.lnk'), path.join(programs, 'IRIS Doctor.lnk'), bad[1]]);
  assert.equal(c.status, 'fail'); assert.equal(c.outside.length, 1);
});

test('검사6 (2.0.66): 바로가기를 못 만든 설치도 통과한다 — 실패한 까닭(경로가 섞인 오류 글)은 감사 대상이 아니다 · 바탕화면에 허용되지 않은 다른 새 파일은 여전히 실패', async () => {
  const root = newRoot('doctor-failed');
  const desktop = path.join(tmp, `desk-${seq}`); const programs = path.join(tmp, `programs-${seq}`);
  fs.mkdirSync(desktop, { recursive: true });
  // 정화 규칙에 걸리지 않게 가짜 경로는 조각으로 짓는다
  const cause = `Access to the path '${['C:', 'Users', '누군가', 'Desktop', 'IRIS Doctor.lnk'].join('\\')}' is denied.`;
  let c = await checkDesktop(ctxFor(root, { desktopDir: desktop, startMenuDir: programs, receipt: { schema: 2, setup: { relay: relayWithDoctor(null, null, { cause }) } } }));
  assert.equal(c.status, 'pass', c.detail);
  write(path.join(desktop, 'IRIS Doctor 사본.lnk'), 'x');
  c = await checkDesktop(ctxFor(root, { desktopDir: desktop, startMenuDir: programs, receipt: { schema: 2, setup: { relay: relayWithDoctor(null, null, { cause }) } } }));
  assert.equal(c.status, 'fail');
  assert.deepEqual(c.strays.map((s) => s.name), ['IRIS Doctor 사본.lnk']);
});

// 2026-11-28 코드 검토(고치면 좋음): 바탕화면 조회에 실패했을 때의 대비가 프로필 아래 **어느 깊이든** 이름이 Desktop 인 폴더를 받아 줬다.
test('검사6 (2.0.66): 바탕화면 폴더를 찾지 못했을 때의 대비도 한 경로뿐 — <이 사용자 프로필>\\Desktop 바로 아래만, 중첩된 Desktop 은 "폴더 밖 쓰기"', async () => {
  const root = newRoot('doctor-fallback');
  const home = path.join(tmp, `home-${seq}`);
  const programs = path.join(tmp, `programs-${seq}`);
  // 윈도우가 바탕화면 자리를 답하지 않는 PC(빈 답)를 흉내 낸다
  const check = async (paths) => checkDesktop(ctxFor(root, {
    desktopDir: null, startMenuDir: programs, run: async () => ({ code: 1, out: '', err: 'timeout' }),
    env: { PATH: 'C:\\windows', USERPROFILE: home },
    receipt: { schema: 2, setup: { relay: { startedAt: new Date().toISOString(), recorded: { files: { created: paths } } } } },
  }));
  let c = await check([path.join(home, 'Desktop', 'IRIS Doctor.lnk')]);
  assert.equal(c.status, 'pass', c.detail);
  c = await check([path.join(home.toUpperCase(), 'DESKTOP', 'iris doctor.lnk')]);
  assert.equal(c.status, 'pass', `대소문자만 다른 같은 경로: ${c.detail}`);
  for (const bad of [
    path.join(home, 'backup', 'Desktop', 'IRIS Doctor.lnk'),          // 프로필 아래 더 깊은 Desktop
    path.join(home, 'Desktop', 'sub', 'IRIS Doctor.lnk'),             // 바탕화면의 하위 폴더
    path.join(home, 'Desktop', 'Desktop', 'IRIS Doctor.lnk'),
    path.join(`${home}-other`, 'Desktop', 'IRIS Doctor.lnk'),         // 이름이 비슷한 다른 프로필
    path.join(home, 'OneDrive', 'Desktop', 'IRIS Doctor.lnk'),        // 옮겨진 바탕화면은 윈도우가 답해 줄 때만 안다
  ]) {
    c = await check([bad]);
    assert.equal(c.status, 'fail', `허용되면 안 된다: ${bad}`);
    assert.equal(c.outside.length, 1, bad);
  }
  // 「IRIS」 바로가기의 대비 규칙은 2.0.65 그대로다(이 수정이 건드리지 않는다)
  c = await check([path.join(home, 'Desktop', 'IRIS.lnk')]);
  assert.equal(c.status, 'pass', c.detail);

  // 바탕화면이 옮겨진 PC(OneDrive)에서 조회까지 실패한 때: 실행기 단계가 기록한 「IRIS」 바로가기와 **같은 폴더**의 Doctor 바로가기는
  // 정상 설치의 것이다(둘은 같은 물음으로 같은 폴더에 만든다) — 이것까지 막으면 새 설치가 검사 6 에서 멈춘다.
  const moved = path.join(home, 'OneDrive', 'Desktop');
  const withIris = async (doctorLnk) => checkDesktop(ctxFor(root, {
    desktopDir: null, startMenuDir: programs, run: async () => ({ code: 1, out: '', err: 'timeout' }),
    env: { PATH: 'C:\\windows', USERPROFILE: home },
    receipt: { schema: 2, setup: { relay: { startedAt: new Date().toISOString(), recorded: {
      desktopShortcut: { status: 'created', path: path.join(moved, 'IRIS.lnk'), detail: null },
      doctorShortcut: { status: 'created', desktop: { ok: true, path: doctorLnk }, startMenu: { ok: true, path: path.join(programs, 'IRIS Doctor.lnk') } },
    } } } },
  }));
  c = await withIris(path.join(moved, 'IRIS Doctor.lnk'));
  assert.equal(c.status, 'pass', c.detail);
  // 그때에도 다른 폴더(더 깊은 Desktop · 하위 폴더)는 여전히 실패
  for (const bad of [path.join(home, 'backup', 'Desktop', 'IRIS Doctor.lnk'), path.join(moved, 'sub', 'IRIS Doctor.lnk')]) {
    c = await withIris(bad);
    assert.equal(c.status, 'fail', `허용되면 안 된다: ${bad}`);
  }
});

test('검사6 (2.0.66): 시작 메뉴 폴더는 Doctor 바로가기 기록을 만났을 때에만 윈도우에 묻는다 · 답을 못 받으면 기본 자리(%APPDATA% 아래)', async () => {
  const root = newRoot('doctor-ask');
  const desktop = path.join(tmp, `desk-${seq}`);
  fs.mkdirSync(desktop, { recursive: true });
  const appData = path.join(tmp, `appdata-${seq}`);
  const programs = path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs');
  const asked = [];
  const run = (answer) => async (exe, args) => { asked.push((args ?? []).join(' ')); return { code: 0, out: answer, err: '' }; };
  const base = { desktopDir: desktop, env: { PATH: 'C:\\windows', APPDATA: appData } };
  // 기록에 Doctor 바로가기가 없으면 묻지 않는다(2.0.65 까지의 설치 · 연습 실행)
  let c = await checkDesktop(ctxFor(root, { ...base, run: run('X:\\never'), receipt: { schema: 2, setup: { relay: { startedAt: new Date().toISOString(), recorded: { files: { created: [path.join(desktop, 'IRIS.lnk')] } } } } } }));
  assert.equal(c.status, 'pass', c.detail);
  assert.equal(asked.filter((a) => /GetFolderPath\('Programs'\)/.test(a)).length, 0);
  // 바탕화면의 Doctor 바로가기만 있을 때도 묻지 않는다
  c = await checkDesktop(ctxFor(root, { ...base, run: run('X:\\never'), receipt: { schema: 2, setup: { relay: relayWithDoctor(path.join(desktop, 'IRIS Doctor.lnk'), null) } } }));
  assert.equal(c.status, 'pass', c.detail);
  assert.equal(asked.filter((a) => /GetFolderPath\('Programs'\)/.test(a)).length, 0);
  // 시작 메뉴 기록이 있으면 한 번 묻고, 그 답과 정확히 같은 폴더일 때만 허용
  const real = path.join(tmp, `asked-programs-${seq}`);
  c = await checkDesktop(ctxFor(root, { ...base, run: run(`${real}\r\n`), receipt: { schema: 2, setup: { relay: relayWithDoctor(path.join(desktop, 'IRIS Doctor.lnk'), path.join(real, 'IRIS Doctor.lnk')) } } }));
  assert.equal(c.status, 'pass', c.detail);
  assert.equal(asked.filter((a) => /GetFolderPath\('Programs'\)/.test(a)).length, 1);
  // 답을 못 받으면(빈 답 · 경로가 아닌 글) 기본 자리로 본다
  assert.equal(await resolveStartMenuDir({ env: { APPDATA: appData }, run: run('') }), programs);
  assert.equal(await resolveStartMenuDir({ env: { APPDATA: appData }, run: run('not a path') }), programs);
  assert.equal(await resolveStartMenuDir({ env: { APPDATA: appData }, startMenuDir: real, run: run('') }), real);
  c = await checkDesktop(ctxFor(root, { ...base, run: run(''), receipt: { schema: 2, setup: { relay: relayWithDoctor(null, path.join(programs, 'IRIS Doctor.lnk')) } } }));
  assert.equal(c.status, 'pass', c.detail);
});

test('검사6: 꾸러미(zip) 안 원본 경로는 "루트 밖 쓰기"로 세지 않는다', async () => {
  const root = newRoot('pkg-source');
  const zip = path.join(tmp, `zip-src-${seq}`);
  const wheel = path.join(zip, 'payload', 'runtime', 'PyYAML-6.0.3.whl');
  write(wheel, 'wheel');
  const ctx = ctxFor(root, {
    desktopDir: null,
    payloadDir: path.join(zip, 'payload'),
    receipt: {
      schema: 2,
      setup: { venv: { startedAt: new Date().toISOString(), recorded: { paths: { pyyamlWheel: wheel } } } },
    },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'pass', '읽어 온 곳은 쓴 곳이 아니다');
  assert.equal(c.outside.length, 0);
});

test('검사6 (2.0.31): 업데이트가 물려받은 옛 설치 기록의 바퀴 원본(옛 zip 자리)은 잠금표 부품 파일이면 루트 밖 쓰기가 아니다', async () => {
  // verify/upgrade.mjs 실측: ①(옛 zip)의 venv 가 적은 pyyamlWheel 은 ②(새 zip) 의 zipRoot 밖 → 검사를 다시 도는
  // 업데이트에서 "IRIS 폴더 밖 쓰기 1건"으로 실패. 실제 사용자는 Downloads 의 옛 zip 이 그 자리다.
  const root = newRoot('pkg-source-old-zip');
  const oldZip = path.join(tmp, `zip-old-${seq}`);
  const newZip = path.join(tmp, `zip-new-${seq}`);
  const wheel = path.join(oldZip, 'payload', 'runtime', 'PyYAML-6.0.3-cp312-cp312-win_amd64.whl');
  write(wheel, 'wheel');
  const lock = { parts: { pyyaml: { file: 'runtime/PyYAML-6.0.3-cp312-cp312-win_amd64.whl' } } };
  const receipt = { schema: 2, setup: { venv: { startedAt: new Date().toISOString(), recorded: { paths: { pyyamlWheel: wheel } } } } };
  const c = await checkDesktop(ctxFor(root, { desktopDir: null, payloadDir: path.join(newZip, 'payload'), lock, receipt }));
  assert.equal(c.status, 'pass', c.detail);
  // 잠금표에 없는 이름은 여전히 잡는다(진짜 루트 밖 쓰기).
  const stray = path.join(oldZip, 'payload', 'runtime', 'something-else.txt');
  const receipt2 = { schema: 2, setup: { venv: { startedAt: new Date().toISOString(), recorded: { paths: { pyyamlWheel: stray } } } } };
  const c2 = await checkDesktop(ctxFor(root, { desktopDir: null, payloadDir: path.join(newZip, 'payload'), lock, receipt: receipt2 }));
  assert.equal(c2.status, 'fail');
});

test('검사6: 영혼 이름이 IRIS 가 아니어도 그 이름의 바로가기는 통과한다(연습 소울)', async () => {
  // handoff.mjs writeFaceLauncher 는 바로가기를 "<name>.lnk"로 만들고, name 은
  // ctx.name ?? receipt.soul.name ?? path.basename(root) 순으로 정해진다. 이
  // 개발 PC 연습 소울(IRIS_INSTALLER_SOUL_NAME=IRIS-offline)에서는 root 의
  // 마지막 마디가 곧 그 이름이므로, root 를 "IRIS-offline"으로 두고 바탕화면에
  // 같은 이름의 .lnk 를 둔다.
  const root = path.join(tmp, 'IRIS-offline');
  fs.mkdirSync(path.join(root, '_agent', 'setup'), { recursive: true });
  const desktop = path.join(tmp, `desk-offline-${seq += 1}`);
  fs.mkdirSync(desktop, { recursive: true });
  write(path.join(desktop, 'IRIS-offline.lnk'), 'shortcut');

  const ctx = ctxFor(root, {
    desktopDir: desktop,
    receipt: { schema: 2, setup: { unpack: { startedAt: new Date(Date.now() - 60000).toISOString() } } },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'pass');
  assert.equal(c.strays.length, 0);
});

test('검사6: 영혼 이름이 IRIS 가 아니어도 남의(외부) 새 파일은 여전히 실패로 잡는다', async () => {
  const root = path.join(tmp, 'IRIS-offline-2');
  fs.mkdirSync(path.join(root, '_agent', 'setup'), { recursive: true });
  const desktop = path.join(tmp, `desk-offline-bad-${seq += 1}`);
  fs.mkdirSync(desktop, { recursive: true });
  write(path.join(desktop, 'IRIS-offline-2.lnk'), 'shortcut');
  write(path.join(desktop, '설치기가 흘린 파일.txt'), 'oops');

  const ctx = ctxFor(root, {
    desktopDir: desktop,
    receipt: { schema: 2, setup: { unpack: { startedAt: new Date(Date.now() - 60000).toISOString() } } },
  });
  const c = await checkDesktop(ctx);
  assert.equal(c.status, 'fail');
  assert.deepEqual(c.strays.map((s) => s.name), ['설치기가 흘린 파일.txt']);
});

test('recordedPaths 는 원본(zip) 경로는 감사 대상에서 뺀다', () => {
  const found = recordedPaths({ files: { created: ['_agent\\a'] }, source: 'D:\\zip\\payload\\x', from: 'D:\\zip\\y' });
  assert.deepEqual(found, ['_agent\\a']);
});

test('installStartedAt: 가장 이른 단계 시작 시각을 쓴다', () => {
  const t1 = '2026-09-15T01:00:00.000Z';
  const t2 = '2026-09-15T02:00:00.000Z';
  assert.equal(installStartedAt({ setup: { env: { startedAt: t2 }, unpack: { startedAt: t1 } } }), Date.parse(t1));
});

// ---------------------------------------------------------------------------
// 7. 온톨로지
// ---------------------------------------------------------------------------

function card(root, folder, cardId) {
  write(path.join(root, folder, 'AGENTS.md'), `---\n{id: '${cardId}', type: role, code: R01}\n---\n\n# ${folder}\n`);
}

test('검사7: 신선도 통과 + 카드 ID 중복 0 이면 통과', () => {
  const root = newRoot('ont-ok');
  card(root, 'R01-교사(Teacher)', 'iris:AAAA1111');
  card(root, 'R02-연구자(Researcher)', 'iris:BBBB2222');
  const ctx = ctxFor(root, {
    receipt: { schema: 2, setup: { ontology: { recorded: { commands: [{ script: 'check_fresh.py', code: 0 }] } } } },
  });
  const c = checkOntology(ctx);
  assert.equal(c.status, 'pass');
  assert.equal(c.cards, 2);
});

test('검사7: 카드 ID 가 겹치거나 신선도가 실패면 막는다', () => {
  const root = newRoot('ont-bad');
  card(root, 'R01-교사(Teacher)', 'iris:SAME');
  card(root, 'R02-연구자(Researcher)', 'iris:SAME');
  const dup = checkOntology(ctxFor(root, {
    receipt: { schema: 2, setup: { ontology: { recorded: { commands: [{ script: 'check_fresh.py', code: 0 }] } } } },
  }));
  assert.equal(dup.status, 'fail');
  assert.match(dup.detail, /카드 ID 중복 1건/);

  const stale = checkOntology(ctxFor(newRoot('ont-stale'), {
    receipt: { schema: 2, setup: { ontology: { recorded: { commands: [{ script: 'check_fresh.py', code: 2 }] } } } },
  }));
  assert.equal(stale.status, 'fail');
  assert.match(stale.detail, /신선도 확인 실패/);
});

test('scanCardIds 는 _agent·_ontology 같은 도구 폴더는 훑지 않는다', () => {
  const root = newRoot('ont-scan');
  card(root, 'R01-교사(Teacher)', 'iris:AAAA');
  card(root, '_agent', 'iris:AAAA');
  const ids = scanCardIds(fs, root);
  assert.equal(ids.size, 1);
});

// ---------------------------------------------------------------------------
// 8·9. 영수증 멱등 · 엣지
// ---------------------------------------------------------------------------

test('검사8: 영수증을 읽고 다시 써도 같으면 통과하고 임시 파일을 남기지 않는다', () => {
  const root = newRoot('receipt');
  writeReceipt(root, newReceiptV2({ root, name: 'IRIS', manifest: { package: { version: '2.0.0' } }, createdBy: 't' }));
  const c = checkReceiptIdempotent(ctxFor(root));
  assert.equal(c.status, 'pass');
  assert.equal(fs.existsSync(path.join(root, '_agent', 'setup', 'receipt-idempotence.check')), false);
});

test('검사8: 영수증이 없으면 실패', () => {
  assert.equal(checkReceiptIdempotent(ctxFor(newRoot('no-receipt'))).status, 'fail');
});

test('검사9: 엣지가 없으면 실패가 아니라 대기(기록만)', () => {
  const yes = checkEdge(ctxFor(newRoot('edge-y')));
  assert.equal(yes.status, 'pass');
  const no = checkEdge(ctxFor(newRoot('edge-n'), { precheck: { recorded: { edge: { present: false } } } }));
  assert.equal(no.status, 'pending');
  assert.equal(no.pendingCapability.capability, '브라우저 조작(Playwright)');
});

// ---------------------------------------------------------------------------
// 10·11. 앞 단계 인계
// ---------------------------------------------------------------------------

test('검사10·11: 정션으로 막힌 자리는 실패, 꾸러미에 없던 것·번호 충돌은 대기', () => {
  const blocked = checkSkeleton(ctxFor(newRoot('sk1'), {
    receipt: { schema: 2, setup: { skeleton: { recorded: { blocked: [{ what: '_ontology' }], missing: [] } } } },
  }));
  assert.equal(blocked.status, 'fail');

  const missing = checkSkeleton(ctxFor(newRoot('sk2'), {
    receipt: { schema: 2, setup: { skeleton: { recorded: { blocked: [], missing: [{ what: '온톨로지 명세서' }] } } } },
  }));
  assert.equal(missing.status, 'pending');

  const reparse = checkStructure(ctxFor(newRoot('st1'), {
    receipt: { schema: 2, setup: { structure: { recorded: { conflicts: [{ wanted: 'R01-교사(Teacher)', reason: 'reparse-point' }] } } } },
  }));
  assert.equal(reparse.status, 'fail');

  const taken = checkStructure(ctxFor(newRoot('st2'), {
    receipt: { schema: 2, setup: { structure: { recorded: { conflicts: [{ wanted: 'R01-교사(Teacher)', existing: 'R01-나(Me)', reason: 'code-taken' }] } } } },
  }));
  assert.equal(taken.status, 'pending');
});

// ---------------------------------------------------------------------------
// 단계 전체
// ---------------------------------------------------------------------------

function fullyPassingRoot(label) {
  const root = newRoot(label);
  write(path.join(root, '_agent', 'shared', 'shims', 'python.cmd'), '@echo off');
  write(path.join(root, '_agent', 'claude', 'settings.json'), { permissions: {} });
  write(path.join(root, '_agent', 'claude', '.claude.json'), { mcpServers: { playwright: { command: 'x.cmd' } } });
  write(path.join(root, '_agent', 'codex', 'config.toml'), '[mcp_servers.pdf]\ncommand = "python"\n');
  write(path.join(root, '_agent', 'claude', 'scripts', 'block-blanket-kill.ps1'), '# ps');
  write(path.join(root, '_agent', 'claude', 'scripts', 'guard-iris-path.py'), '# py');
  write(path.join(root, '_ontology', 'check_fresh.py'), '# py');
  write(path.join(root, '_agent', 'shared', 'tools', 'iris-auth', 'status.mjs'), '// mjs'); // 2.0.65: 로그인 열쇠 알림 훅의 스크립트
  write(path.join(root, '_agent', 'claude', 'plugins', 'installed_plugins.json'), {
    version: 2, plugins: { 'superpowers@iris-local': [{ installPath: path.join(root, 'cache', 'sp') }] },
  });
  write(path.join(root, 'cache', 'sp', '.claude-plugin', 'plugin.json'), { name: 'superpowers' });
  writeReceipt(root, newReceiptV2({ root, name: 'IRIS', manifest: { package: { version: '2.0.0' } }, createdBy: 't' }));
  wireRelay(root, null);
  return root;
}

function stageCtx(root, extra = {}) {
  const receipt = JSON.parse(fs.readFileSync(path.join(root, '_agent', 'setup', 'package-receipt.json'), 'utf8'));
  for (const id of ['unpack', 'env', 'skeleton', 'structure', 'venv', 'adapters', 'relay', 'ontology']) {
    receipt.setup[id] = { status: 'done', startedAt: new Date(Date.now() - 60000).toISOString(), recorded: {}, pending: [] };
  }
  receipt.setup.ontology.recorded = { commands: [{ script: 'check_fresh.py', code: 0 }] };
  receipt.setup.checks = { status: 'running' };
  wireRelay(root, receipt);
  return ctxFor(root, { receipt, desktopDir: null, ...extra });
}

test('단계 전체: 전부 통과하면 인수 문서·설치보고·진단을 쓰고 대기 목록을 돌려준다', async () => {
  const root = fullyPassingRoot('stage-ok');
  const out = await runChecksStage(stageCtx(root), { spawn: fakeSpawn() });

  assert.equal(out.recorded.checks.fail, 0);
  assert.ok(fs.existsSync(path.join(root, '_agent', 'setup', 'handoff.json')));
  assert.ok(fs.existsSync(path.join(root, '_agent', 'setup', 'diagnostics.json')));
  const report = fs.readdirSync(path.join(root, '_agent', 'setup')).find((f) => f.startsWith('설치보고-'));
  assert.ok(report, '설치보고 md 가 있어야 한다');
  assert.equal(out.recorded.state, 'login-pending', '로그인 전이니 아직 ready 가 아니다');

  // 보고서를 쓰는 순간 이 단계는 아직 running 이지만, 표에는 결말이 찍혀야 한다.
  const md = fs.readFileSync(path.join(root, '_agent', 'setup', report), 'utf8');
  assert.match(md, /마무리 검사\s+완료/);
  assert.match(md, /\[█{20}\] 100%/);
});

test('단계 전체: 검사가 실패해도 **먼저** 파일 셋을 쓰고 나서 E-CHECKS 로 멈춘다', async () => {
  const root = fullyPassingRoot('stage-fail');
  // 훅 파일 하나를 지워 검사 4를 실패시킨다.
  fs.rmSync(path.join(root, '_ontology', 'check_fresh.py'), { force: true });

  const ctx = stageCtx(root);
  await assert.rejects(
    () => runChecksStage(ctx, { spawn: fakeSpawn() }),
    (e) => {
      assert.equal(e.code, 'E-CHECKS');
      assert.match(e.message, /검사 \d+개가 실패했습니다/);
      assert.ok(Array.isArray(e.detail.fail) && e.detail.fail.length > 0);
      return true;
    },
  );

  // 멈추기 **전에** 쓴 파일들이 그대로 있어야 한다.
  const handoff = JSON.parse(fs.readFileSync(path.join(root, '_agent', 'setup', 'handoff.json'), 'utf8'));
  assert.ok(handoff.checks.fail > 0);
  assert.ok(fs.existsSync(path.join(root, '_agent', 'setup', 'diagnostics.json')));
  const md = fs.readdirSync(path.join(root, '_agent', 'setup')).find((f) => f.startsWith('설치보고-'));
  assert.ok(md);
});

test('단계 전체: 검사가 실패하면 인수 문서가 그것을 실패로 적는다(allDone 이 아니다)', async () => {
  // C5 — 검사가 깨졌는데도 `setup.allDone:true` 로 적히면 Face 는 "설치 완료"로
  // 읽고 첫 인사를 해 버린다. 실패한 설치는 인수 문서에서도 실패여야 한다.
  const root = fullyPassingRoot('stage-fail-handoff');
  fs.rmSync(path.join(root, '_ontology', 'check_fresh.py'), { force: true });

  await assert.rejects(() => runChecksStage(stageCtx(root), { spawn: fakeSpawn() }), (e) => e.code === 'E-CHECKS');

  const handoff = JSON.parse(fs.readFileSync(path.join(root, '_agent', 'setup', 'handoff.json'), 'utf8'));
  assert.equal(handoff.setup.allDone, false, '검사가 실패했는데 다 끝났다고 적으면 안 된다');
  assert.ok(handoff.setup.failed, '무엇이 실패했는지 적혀 있어야 한다');
  assert.equal(handoff.setup.failed.id, 'checks');
  assert.equal(handoff.setup.failed.code, 'E-CHECKS');
  assert.equal(handoff.state, 'setup-incomplete', 'Face 는 안내 카드 + 「설치 이어하기」로 가야 한다');
  assert.equal(handoff.setupCompletedAt, null);
});

test('runChecks: only 로 고른 검사만 돌린다(열세 항목이 다 있다)', async () => {
  const root = fullyPassingRoot('only');
  const all = await runChecks(stageCtx(root), { spawn: fakeSpawn() });
  assert.equal(all.items.length, 13);
  assert.deepEqual(all.items.map((c) => c.id), [
    'exe', 'mcp', 'plugins', 'hooks', 'config', 'desktop', 'ontology', 'receipt', 'edge', 'skeleton', 'structure', 'relay', 'relayCodex',
  ]);
  const one = await runChecks(stageCtx(root), { only: ['edge'] });
  assert.equal(one.items.length, 1);
});

test('검사 하나가 터져도 그 검사만 실패로 적고 나머지는 계속한다', async () => {
  const root = fullyPassingRoot('boom');
  const ctx = stageCtx(root, {
    run: async () => { throw new Error('시험용 폭발'); },
  });
  const res = await runChecks(ctx, { spawn: fakeSpawn() });
  assert.equal(res.items.length, 13);
  assert.ok(res.items.some((c) => c.status === 'pass'), '나머지는 계속 돈다');
});

// ---------------------------------------------------------------------------
// 12. 중계기 경유 (2026-09-18 네 번째 실제 PC: 코덱스 계정만 있는 중계기 + 클로드 세션 직행)
// ---------------------------------------------------------------------------

function relayRoot(label) {
  const root = newRoot(label);
  const receipt = { schema: 2, setup: {}, online: {} };
  wireRelay(root, receipt);
  return { root, receipt };
}

test('검사12: 배선 4곳 + 클로드 계정 + 살아 있는 요청 200 이면 통과(요청은 중계기로만 간다)', async () => {
  const { root, receipt } = relayRoot('relay-ok');
  const relay = fakeRelay({ accounts: [{ name: 'a', provider: 'anthropic' }, { name: 'c', provider: 'codex' }] });
  const c = await checkRelayRoute(ctxFor(root, { receipt, fetch: relay.fetchImpl }));
  assert.equal(c.status, 'pass', c.detail);
  assert.equal(c.relay.accounts.anthropic, 1);
  assert.equal(c.probe.status, 200);
  assert.ok(relay.calls.every((k) => k.url.startsWith('http://127.0.0.1:3456/')), '요청은 전부 중계기 주소로만');
  assert.match(c.detail, /살아 있는 요청 1건 통과/);
});

test('검사12: 중계기에 클로드 계정이 0개면 — 클로드 구독을 골랐으면 실패, 코덱스만 골랐으면 통과(배선은 맞고 요청은 보내지 않는다)', async () => {
  const { root, receipt } = relayRoot('relay-codex-only');
  const relay = fakeRelay({ accounts: [{ name: 'c', provider: 'codex' }] });
  const asClaude = await checkRelayRoute(ctxFor(root, { receipt, fetch: relay.fetchImpl, choice: { subscriptions: ['claude'] } }));
  assert.equal(asClaude.status, 'fail');
  assert.match(asClaude.detail, /클로드 계정 0개\(코덱스 1개\)/);
  assert.match(asClaude.detail, /claude\.ai 로그인을 추가/);
  assert.ok(!relay.calls.some((k) => k.url.endsWith('/v1/messages')), '계정이 없으면 살아 있는 요청을 보내지 않는다');

  const asCodex = await checkRelayRoute(ctxFor(root, { receipt, fetch: relay.fetchImpl, choice: { subscriptions: ['codex'] } }));
  assert.equal(asCodex.status, 'pass', asCodex.detail);   // 설계 A': 코덱스만 고른 설치는 클로드 계정 0 이 정상
  assert.match(asCodex.detail, /클로드 계정 0개/);
});

// ---------------------------------------------------------------------------
// 13. 중계기 경유(코덱스) — 2.0.49(2026-10-27): config.toml provider iris(중계기 주소·웹소켓 끔) + 심에 가로채기 줄 없음
// ---------------------------------------------------------------------------

const GOOD_TOML = `model_provider = "${CODEX_PROVIDER_ID}"\n\n[model_providers.${CODEX_PROVIDER_ID}]\n${CODEX_PROVIDER_LINES.join('\n')}\n`;

function codexRoot(label, { shimLines = ['set "CODEX_HOME=%~dp0..\\..\\codex"'], toml = GOOD_TOML } = {}) {
  const root = newRoot(label);
  const receipt = { schema: 2, setup: {}, online: {} };
  wireRelay(root, receipt);
  write(path.join(root, '_agent', 'shared', 'shims', 'codex.cmd'), `@echo off\r\n${shimLines.join('\r\n')}\r\n`);
  if (toml != null) write(path.join(root, '_agent', 'codex', 'config.toml'), toml);
  return { root, receipt };
}

test('검사13: provider iris(중계기 주소·웹소켓 끔) + 심에 가로채기 줄 없음 + 코덱스 계정 = 통과', async () => {
  const { root, receipt } = codexRoot('codex-ok');
  const relay = fakeRelay({ accounts: [{ name: 'c', provider: 'codex' }] });
  const c = await checkRelayCodex(ctxFor(root, { receipt, fetch: relay.fetchImpl, choice: { subscriptions: ['codex'] } }));
  assert.equal(c.status, 'pass', c.detail);
  assert.equal(c.wiring.shim, true);
  assert.equal(c.wiring.provider, true);
  assert.equal(c.relay.accounts.codex, 1);
  assert.match(c.detail, /주소 직접 지정/);
});

test("검사13: 구독 선택값의 실제 ID 는 'chatgpt' — 그 값으로도 코덱스 검사가 돈다", async () => {
  const { root, receipt } = codexRoot('codex-chatgpt-id');
  const relay = fakeRelay({ accounts: [{ name: 'c', provider: 'codex' }] });
  const c = await checkRelayCodex(ctxFor(root, { receipt, fetch: relay.fetchImpl, choice: { subscriptions: ['chatgpt'] } }));
  assert.equal(c.status, 'pass', c.detail);
  assert.notEqual(c.skipped, 'no-codex');
});

test('검사13: 코덱스를 고르지 않은 설치는 해당 없음으로 통과(아무 요청도 보내지 않는다)', async () => {
  const { root, receipt } = relayRoot('codex-skip');
  const relay = fakeRelay({ accounts: [{ name: 'a', provider: 'anthropic' }] });
  const c = await checkRelayCodex(ctxFor(root, { receipt, fetch: relay.fetchImpl, choice: { subscriptions: ['claude'] } }));
  assert.equal(c.status, 'pass');
  assert.equal(c.skipped, 'no-codex');
  assert.equal(relay.calls.length, 0);
});

test('검사13: 옛 가로채기 줄·provider 없음·웹소켓 켬·코덱스 계정 0개면 실패, 중계기가 없으면 대기', async () => {
  const relay = fakeRelay({ accounts: [{ name: 'c', provider: 'codex' }] });
  const run = (o) => checkRelayCodex(ctxFor(o.root, { receipt: o.receipt, fetch: relay.fetchImpl, choice: { subscriptions: ['codex'] } }));

  const stale = await run(codexRoot('codex-stale-shim', { shimLines: ['set "HTTPS_PROXY=http://127.0.0.1:3456"', 'set "SSL_CERT_FILE=x.pem"'] }));
  assert.equal(stale.status, 'fail');
  assert.match(stale.detail, /옛 가로채기 줄\(HTTPS_PROXY, SSL_CERT_FILE\)/);

  const noProv = await run(codexRoot('codex-no-provider', { toml: '[features]\nmulti_agent = true\n' }));
  assert.equal(noProv.status, 'fail');
  assert.match(noProv.detail, /model_provider 가 "iris" 가 아님\(없음\)/);

  const other = await run(codexRoot('codex-other-provider', { toml: 'model_provider = "openai"\n' }));
  assert.match(other.detail, /\("openai"\)/);

  const wsOn = await run(codexRoot('codex-ws-on', { toml: GOOD_TOML.replace('supports_websockets = false', 'supports_websockets = true') }));
  assert.equal(wsOn.status, 'fail');
  assert.match(wsOn.detail, /supports_websockets = false 가 아님/);

  const noToml = await run(codexRoot('codex-no-toml', { toml: null }));
  assert.match(noToml.detail, /config\.toml 이 없음/);

  const ok = codexRoot('codex-no-acct');
  const none = fakeRelay({ accounts: [{ name: 'a', provider: 'anthropic' }] });
  const zero = await checkRelayCodex(ctxFor(ok.root, { receipt: ok.receipt, fetch: none.fetchImpl, choice: { subscriptions: ['codex'] } }));
  assert.equal(zero.status, 'fail');
  assert.match(zero.detail, /코덱스 계정 0개\(클로드 1개\)/);
  assert.match(zero.detail, /ChatGPT 로그인을 추가/);

  const down = codexRoot('codex-down');
  const d = await checkRelayCodex(ctxFor(down.root, { receipt: down.receipt, choice: { subscriptions: ['codex'] } }));
  assert.equal(d.status, 'pending');
  assert.match(d.detail, /중계기가 응답하지 않음/);
});

test('검사12: 신규 설치의 ⑥ — claude 심은 ⑦ 에서 내려받은 뒤 생기므로 없어도 실패가 아니라 대기(2.0.17 다섯 번째 PC)', async () => {
  const root = newRoot('relay-fresh');
  const receipt = { schema: 2, setup: { env: { recorded: { claudeShim: { written: false, expectedExe: null } } } }, online: {} };
  wireRelay(root, receipt);
  fs.rmSync(path.join(root, '_agent', 'shared', 'shims', 'claude.cmd'));   // ⑥ 시점: 심 없음, claude CLI 없음
  const fresh = await checkRelayRoute(ctxFor(root, { receipt }));            // 중계기도 아직 없음(⑦ 뒤 시작)
  assert.equal(fresh.status, 'pending', fresh.detail);
  assert.equal(fresh.wiring.shim, 'deferred');
  assert.match(fresh.detail, /⑦ 계정 연결에서 claude 를 내려받은 뒤/);
  assert.ok(!/심이 없음/.test(fresh.detail));

  // receipt 표시가 없어도 claude CLI 자체가 아직 없으면 같은 판단(업데이트 설치의 옛 영수증 대비).
  const noFlag = await checkRelayRoute(ctxFor(root, { receipt: { schema: 2, setup: {}, online: {}, env: receipt.env } }));
  assert.equal(noFlag.status, 'pending');
  assert.equal(noFlag.wiring.shim, 'deferred');

  // claude CLI 가 있는데 심이 없으면 진짜 문제 — 실패.
  write(path.join(root, '_agent', 'shared', 'tools', 'claude', 'claude.cmd'), '@echo off\r\n');
  const broken = await checkRelayRoute(ctxFor(root, { receipt: { schema: 2, setup: {}, online: {}, env: receipt.env } }));
  assert.equal(broken.status, 'fail');
  assert.match(broken.detail, /claude\.cmd 심이 없음/);
});

test('검사12: 심에 중계기 주소가 없으면 실패(그 길로 연 세션은 직행한다)', async () => {
  const { root, receipt } = relayRoot('relay-shim-bad');
  write(path.join(root, '_agent', 'shared', 'shims', 'claude.cmd'), '@echo off\r\nrem no base url\r\n');
  const relay = fakeRelay({ accounts: [{ name: 'a', provider: 'anthropic' }] });
  const c = await checkRelayRoute(ctxFor(root, { receipt, fetch: relay.fetchImpl }));
  assert.equal(c.status, 'fail');
  assert.match(c.detail, /claude\.cmd 심에 중계기 주소가 없음/);
  assert.equal(c.wiring.shim, false);
});

test('검사12: 사용자 환경변수가 실제 적용된 설치에서 HKCU 값이 다르면 실패, 연습(applied:false)이면 기록만', async () => {
  const { root, receipt } = relayRoot('relay-hkcu');
  const relay = fakeRelay({ accounts: [{ name: 'a', provider: 'anthropic' }] });
  receipt.env.applied = true;
  const wrong = await checkRelayRoute(ctxFor(root, {
    receipt, fetch: relay.fetchImpl, readUserEnv: async () => ({ exists: true, type: 'REG_SZ', value: 'http://localhost:9999' }),
  }));
  assert.equal(wrong.status, 'fail');
  assert.match(wrong.detail, /사용자 환경변수 ANTHROPIC_BASE_URL=http:\/\/localhost:9999/);

  const right = await checkRelayRoute(ctxFor(root, {
    receipt, fetch: relay.fetchImpl, readUserEnv: async () => ({ exists: true, type: 'REG_SZ', value: 'http://127.0.0.1:3456' }),
  }));
  assert.equal(right.status, 'pass', right.detail);

  receipt.env.applied = false;
  const rehearsal = await checkRelayRoute(ctxFor(root, { receipt, fetch: relay.fetchImpl }));
  assert.equal(rehearsal.status, 'pass', rehearsal.detail);
  assert.equal(rehearsal.wiring.userEnv, 'skipped');
});

test('검사12: 중계기가 안 떠 있으면 대기(⑦ 뒤에 다시), 살아 있는 요청이 401/429 면 실패 문장에 까닭', async () => {
  const { root, receipt } = relayRoot('relay-down');
  const down = await checkRelayRoute(ctxFor(root, { receipt }));
  assert.equal(down.status, 'pending');
  assert.match(down.detail, /중계기가 응답하지 않음/);

  const r401 = fakeRelay({ accounts: [{ name: 'a', provider: 'anthropic' }], probe: { status: 401, body: { error: { message: 'invalid x-api-key' } } } });
  const c401 = await checkRelayRoute(ctxFor(root, { receipt, fetch: r401.fetchImpl }));
  assert.equal(c401.status, 'fail');
  assert.match(c401.detail, /계정 토큰을 넣지 않고 그대로 넘겼습니다\(401\)/);

  const r429 = fakeRelay({ accounts: [{ name: 'a', provider: 'anthropic' }], probe: { status: 429, body: { error: { message: 'no account can serve claude-haiku' } } } });
  const c429 = await checkRelayRoute(ctxFor(root, { receipt, fetch: r429.fetchImpl }));
  assert.equal(c429.status, 'fail');
  assert.match(c429.detail, /429: no account can serve/);
});

test('검사12·13 (2.0.31): IRIS_INSTALLER_OFFLINE=1 이면 살아 있는 중계기(3456)를 두드리지 않고 pending 으로 둔다', async () => {
  // 이 개발 PC 처럼 진짜 중계기가 떠 있을 때 연습용 루트의 검사가 남의 중계기를 재고 CA 를 만들라 해서 '실패'로
  // 굴렀다(verify/upgrade.mjs 첫 실행). 연습·검사 실행에서는 fetch 자체를 쓰지 않아야 한다.
  const prev = process.env.IRIS_INSTALLER_OFFLINE;
  process.env.IRIS_INSTALLER_OFFLINE = '1';
  try {
    const { root, receipt } = codexRoot('codex-offline-env');
    const relay = fakeRelay({ accounts: [{ name: 'c', provider: 'codex' }] });
    let fetched = 0;
    const spy = async (...a) => { fetched += 1; return relay.fetchImpl(...a); };
    const c13 = await checkRelayCodex(ctxFor(root, { receipt, fetch: spy, choice: { subscriptions: ['codex'] } }));
    assert.equal(c13.status, 'pending', c13.detail);
    const c12 = await checkRelayRoute(ctxFor(root, { receipt, fetch: spy }));
    assert.notEqual(c12.status, 'fail', c12.detail);
    assert.equal(fetched, 0, '오프라인 연습에서는 중계기에 요청을 보내지 않는다');
  } finally {
    if (prev === undefined) delete process.env.IRIS_INSTALLER_OFFLINE; else process.env.IRIS_INSTALLER_OFFLINE = prev;
  }
});

// ---------------------------------------------------------------------------
// 「하루 한 번 새 판 · 공지 확인」 알림 표시(_agent\checkin\told.json) — 낱개 규칙은 tests/setup-checkin.test.mjs
// ---------------------------------------------------------------------------
const toldFile = (root) => path.join(root, '_agent', 'checkin', 'told.json');

test('단계 전체: 설치 화면의 체크 값(decisions.checkin)대로 알림 표시를 남긴다 — 값이 없으면 쓰지 않는다', async () => {
  const on = fullyPassingRoot('checkin-on');
  await runChecksStage(stageCtx(on, { decisions: { interview: true, nodes: [], checkin: true } }), { spawn: fakeSpawn() });
  assert.equal(fs.readFileSync(toldFile(on), 'utf8'), '{"told":true,"by":"installer","enabled":true}');

  const off = fullyPassingRoot('checkin-off');
  await runChecksStage(stageCtx(off, { decisions: { interview: true, nodes: [], checkin: false } }), { spawn: fakeSpawn() });
  assert.equal(fs.readFileSync(toldFile(off), 'utf8'), '{"told":true,"by":"installer","enabled":false}');

  // 값 없이 온 설치(옛 화면 · 무인 설치): "켬"으로 치지 않는다 — 폴더도 만들지 않는다.
  for (const decisions of [undefined, null, { interview: true, nodes: [] }]) {
    const none = fullyPassingRoot('checkin-none');
    await runChecksStage(stageCtx(none, decisions === undefined ? {} : { decisions }), { spawn: fakeSpawn() });
    assert.equal(fs.existsSync(path.join(none, '_agent', 'checkin')), false);
  }
});

test('단계 전체: 알림 표시는 단계의 결과에 섞이지 않는다 — recorded · 인수 문서는 체크 값과 상관없이 같다', async () => {
  const strip = (v) => JSON.parse(JSON.stringify(v, (k, x) => (typeof x === 'string' ? x.replace(/checkin-(on|none)2-\d+/g, 'ROOT').replace(/\d{4}-\d\d-\d\dT[\d:.]+Z/g, 'T').replace(/설치보고-[\d-]+\.md/g, '설치보고.md') : x)));
  const run = async (label, decisions) => {
    const root = fullyPassingRoot(label);
    const out = await runChecksStage(stageCtx(root, decisions ? { decisions } : {}), { spawn: fakeSpawn(), now: new Date('2026-11-30T00:00:00.000Z') });
    const handoff = JSON.parse(fs.readFileSync(path.join(root, '_agent', 'setup', 'handoff.json'), 'utf8'));
    return { recorded: strip(out.recorded), pending: strip(out.pending), handoff: strip(handoff) };
  };
  const withMark = await run('checkin-on2', { interview: true, nodes: [], checkin: true });
  const without = await run('checkin-none2', null);
  assert.deepEqual(withMark, without);
  assert.doesNotMatch(JSON.stringify(withMark), /checkin|told/, '인수 문서 · 단계 기록에 그 값을 싣지 않는다');
});

test('단계 전체: 이미 있는 표시(창이 쓴 것)는 체크 켬이면 그대로, 끔이면 enabled:false — 창의 다른 파일은 그대로', async () => {
  const seed = (root) => {
    write(toldFile(root), '{"told":true,"by":"window"}');
    write(path.join(root, '_agent', 'checkin', 'install.json'), '{"id":"x"}');
  };
  const keep = fullyPassingRoot('checkin-keep');
  seed(keep);
  await runChecksStage(stageCtx(keep, { decisions: { checkin: true } }), { spawn: fakeSpawn() });
  assert.equal(fs.readFileSync(toldFile(keep), 'utf8'), '{"told":true,"by":"window"}');

  const turnOff = fullyPassingRoot('checkin-turn-off');
  seed(turnOff);
  await runChecksStage(stageCtx(turnOff, { decisions: { checkin: false } }), { spawn: fakeSpawn() });
  assert.equal(fs.readFileSync(toldFile(turnOff), 'utf8'), '{"told":true,"by":"window","enabled":false}');

  for (const root of [keep, turnOff]) {
    assert.equal(fs.readFileSync(path.join(root, '_agent', 'checkin', 'install.json'), 'utf8'), '{"id":"x"}');
    assert.deepEqual(fs.readdirSync(path.join(root, '_agent', 'checkin')).sort(), ['install.json', 'told.json']);
  }
});

test('단계 전체: 알림 표시를 쓰지 못해도 설치는 멈추지 않는다 — 검사는 통과하고 인수 문서도 그대로 쓰인다', async () => {
  const root = fullyPassingRoot('checkin-fail');
  // 그 자리를 파일로 막아 둔다 → 폴더를 만들 수 없어 쓰기가 실패한다.
  write(path.join(root, '_agent', 'checkin'), 'x');
  const lines = [];
  const out = await runChecksStage(stageCtx(root, { decisions: { checkin: true }, log: (l) => lines.push(String(l)) }), { spawn: fakeSpawn() });
  assert.equal(out.recorded.checks.fail, 0, '표시 실패는 검사 실패가 아니다');
  assert.ok(fs.existsSync(path.join(root, '_agent', 'setup', 'handoff.json')));
  assert.equal(fs.readFileSync(path.join(root, '_agent', 'checkin'), 'utf8'), 'x', '막아 둔 파일을 지우지 않는다');
  assert.equal(lines.filter((l) => l.startsWith('[checkin]')).length, 1, '기록 한 줄');
  assert.match(lines.find((l) => l.startsWith('[checkin]')), /쓰지 못했습니다\(설치는 계속합니다/);
});

test('단계 전체: 검사가 실패한 설치에서도 화면이 알린 사실은 남긴다(다시 시도해도 같은 파일)', async () => {
  const root = fullyPassingRoot('checkin-stage-fail');
  fs.rmSync(path.join(root, '_ontology', 'check_fresh.py'), { force: true });
  const decisions = { checkin: false };
  await assert.rejects(() => runChecksStage(stageCtx(root, { decisions }), { spawn: fakeSpawn() }), (e) => e.code === 'E-CHECKS');
  assert.equal(fs.readFileSync(toldFile(root), 'utf8'), '{"told":true,"by":"installer","enabled":false}');
  const before = fs.statSync(toldFile(root)).mtimeMs;
  await assert.rejects(() => runChecksStage(stageCtx(root, { decisions }), { spawn: fakeSpawn() }), (e) => e.code === 'E-CHECKS');
  assert.equal(fs.statSync(toldFile(root)).mtimeMs, before, '다시 쓰지 않는다');
});
