// 맥용 ⑨ 마무리 검사: 깐 것이 실제로 도는지 하나씩 돌려 보고, 창이 읽는 인수 문서(handoff.json)를 쓴다.
//
// 검사 하나가 실패하면 설치를 "끝남"으로 적지 않는다(인수 문서의 state 가 setup-incomplete 가 된다).
// 로그인은 설치 프로그램에서 하지 않는다 — 창의 IRIS Gate 가 맡는다. 그래서 로그인 칸은 "설치에서는 필요 없음"으로 적는다.
import nodeFs from 'node:fs';
import path from 'node:path';
import { StageError } from '../../installer/lib/errors.mjs';
import { writeHandoff } from '../../installer/setup/handoff.mjs';
import { readReceipt, writeReceipt } from '../../installer/lib/receipt.mjs';
import { shimsDir } from '../shims.mjs';
import { partOf } from './unpack.mjs';

export const id = 'checks';

export async function run(ctx) {
  const fs = ctx?.fs ?? nodeFs;
  const root = ctx?.root;
  if (!root) throw new StageError('E-CHECKS', '설치 폴더 경로가 없어 검사할 수 없습니다.', { ctx: 'root' });
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  const shims = shimsDir(root);
  const tools = path.join(root, '_agent', 'shared', 'tools');
  const env = { ...ctx.env };
  const results = [];
  const add = (name, ok, detail = '', { soft = false } = {}) => { results.push({ name, ok: !!ok, soft, detail: String(detail).slice(0, 200) }); };

  const version = async (name, exe, args, want, opts = {}) => {
    const r = await ctx.run(exe, args, { env, cwd: root, timeoutMs: 120000 });
    const text = `${r.out} ${r.err}`.trim();
    add(name, r.code === 0 && (!want || text.includes(String(want))), text.split('\n')[0], opts);
  };
  await version('node', path.join(shims, 'node'), ['--version'], partOf(ctx, 'node')?.version);
  await version('python', path.join(shims, 'python'), ['--version'], partOf(ctx, 'python')?.version);
  await version('git', path.join(shims, 'git'), ['--version'], partOf(ctx, 'git')?.version);
  await version('uv', path.join(shims, 'uv'), ['--version'], partOf(ctx, 'uv')?.version);
  await version('codex', path.join(shims, 'codex'), ['--version'], partOf(ctx, 'codex')?.version);
  const claudeExe = path.join(tools, 'claude', 'claude');
  if (fs.existsSync(claudeExe)) await version('claude', path.join(shims, 'claude'), ['--version'], partOf(ctx, 'claude')?.version);
  else add('claude', false, '아직 내려받지 못함', { soft: true });

  // 창: 데몬 파일이 있고, 가상 터미널 부품이 이 맥에서 실제로 프로그램을 띄울 수 있는가.
  const face = path.join(tools, 'face');
  add('face files', fs.existsSync(path.join(face, 'daemon', 'server.mjs')) && fs.existsSync(path.join(face, 'app', 'electron', 'main.cjs')));
  const ptyScript = "const pty=require(process.argv[1]);const p=pty.spawn('/bin/echo',['pty-ok'],{cols:80,rows:24});let s='';p.onData(d=>s+=d);p.onExit(()=>{console.log(s.includes('pty-ok')?'pty-ok':'pty-bad');process.exit(0)});setTimeout(()=>{console.log('pty-timeout');process.exit(1)},8000)";
  const pty = await ctx.run(path.join(tools, 'node', 'bin', 'node'), ['-e', ptyScript, path.join(face, 'node_modules', 'node-pty')], { env, timeoutMs: 30000 });
  add('terminal (node-pty)', pty.code === 0 && pty.out.includes('pty-ok'), pty.err || pty.out);

  // 설정 파일이 읽히는가.
  const json = (name, file) => { try { JSON.parse(fs.readFileSync(file, 'utf8')); add(name, true); } catch (e) { add(name, false, e.message); } };
  json('claude settings.json', path.join(root, '_agent', 'claude', 'settings.json'));
  json('claude .claude.json', path.join(root, '_agent', 'claude', '.claude.json'));
  add('codex config.toml', fs.existsSync(path.join(root, '_agent', 'codex', 'config.toml')));
  add('soul-state.json', fs.existsSync(path.join(root, 'soul-state.json')));
  add('ontology graph', fs.existsSync(path.join(root, '_ontology', 'graph.json')) || fs.existsSync(path.join(root, '_ontology', 'graph.yml')) || ctx.receipt?.setup?.ontology?.status === 'done', '', { soft: true });

  // 훅: 일괄 종료 막기가 실제로 막는가(막아야 할 명령 하나, 통과해야 할 명령 하나).
  const hook = path.join(root, '_agent', 'claude', 'scripts', 'block-blanket-kill.py');
  if (fs.existsSync(hook)) {
    const ask = async (command) => {
      const r = await ctx.run('/bin/sh', ['-c', `printf '%s' "$IRIS_HOOK_IN" | "${path.join(shims, 'python')}" "${hook}"`], { env: { ...env, IRIS_HOOK_IN: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }) }, timeoutMs: 30000 });
      return r.code === 0 && r.out.includes('"deny"');
    };
    add('hook blocks blanket kill', (await ask('pkill node')) === true && (await ask('ls -la')) === false);
  } else add('hook blocks blanket kill', false, '훅 스크립트 없음');

  // 훅: 경로 가드가 루트의 새 낱개 파일을 막고 작업 폴더 안의 파일은 통과시키는가. 안티그래비티 훅 다리도 같은 물음에 같은 답을 내는가.
  const scripts = path.join(root, '_agent', 'claude', 'scripts');
  const guard = path.join(scripts, 'guard-iris-path.py');
  const bridge = path.join(scripts, 'agy-hook-bridge.py');
  const feed = async (script, input) => {
    const r = await ctx.run('/bin/sh', ['-c', `printf '%s' "$IRIS_HOOK_IN" | "${path.join(shims, 'python')}" "${script}"`], { env: { ...env, IRIS_ROOT: root, IRIS_HOOK_IN: JSON.stringify(input) }, timeoutMs: 40000 });
    return r.code === 0 ? r.out : null;
  };
  // 실제로 쓰지 않는다 — 판정만 받는다. 이름은 루트에 둘 수 있는 문서 이름(IRIS-* · AGENTS.md …)에 걸리지 않는 것으로.
  const stray = path.join(root, 'setup-check-probe.txt');
  const inside = path.join(root, '_agent', 'setup', 'setup-check-probe.txt');
  if (fs.existsSync(guard)) {
    const a = await feed(guard, { tool_name: 'Write', tool_input: { file_path: stray }, cwd: root });
    const b = await feed(guard, { tool_name: 'Write', tool_input: { file_path: inside }, cwd: root });
    add('hook guards the root folder', a != null && a.includes('"deny"') && b != null && !b.includes('"deny"'));
  } else add('hook guards the root folder', false, '훅 스크립트 없음');
  if (fs.existsSync(bridge)) {
    const a = await feed(bridge, { toolCall: { name: 'write_file', args: { Path: stray } }, workspacePaths: [root] });
    const b = await feed(bridge, { toolCall: { name: 'run_command', args: { CommandLine: 'ls', Cwd: root } }, workspacePaths: [root] });
    add('antigravity hook bridge', a != null && a.includes('"deny"') && b != null && b.includes('"allow"'));
  } else add('antigravity hook bridge', false, '훅 다리 없음');

  // 앱: 만들었으면 서명이 맞는가.
  const app = ctx.receipt?.setup?.relay?.recorded?.app;
  if (app?.path && ['created', 'updated', 'kept'].includes(app.status)) {
    const r = await ctx.run('/usr/bin/codesign', ['--verify', '--deep', '--strict', app.path], { env, timeoutMs: 120000 });
    add('IRIS.app signature', r.code === 0, r.err);
  } else add('IRIS.app', false, app?.status ?? 'none', { soft: true });

  const fail = results.filter((r) => !r.ok && !r.soft);
  const soft = results.filter((r) => !r.ok && r.soft);
  const pass = results.filter((r) => r.ok);
  for (const r of results) log(`[checks] ${r.ok ? '통과' : (r.soft ? '대기' : '실패')} ${r.name}${r.detail ? ` — ${r.detail}` : ''}`);
  const recorded = { pass: pass.length, pending: soft.length, fail: fail.length, results };

  // 로그인 칸: 설치에서는 하지 않는다(창의 IRIS Gate 몫).
  try {
    const onDisk = readReceipt(root) ?? ctx.receipt;
    if (onDisk) {
      onDisk.online = onDisk.online ?? {};
      onDisk.online.logins = { claude: { state: 'not-needed' }, chatgpt: { state: 'not-needed' } };
      onDisk.online.status = 'done';
      writeReceipt(root, onDisk);
      if (ctx.receipt && ctx.receipt !== onDisk) ctx.receipt.online = onDisk.online;
    }
  } catch (e) { log(`[checks] 영수증의 로그인 칸을 적지 못했습니다: ${e?.message ?? e}`); }

  const failed = fail.length ? { id: 'checks', code: 'E-CHECKS', message: `마무리 검사 ${fail.length}개가 실패했습니다: ${fail.map((f) => f.name).join(', ')}` } : null;
  try {
    const h = writeHandoff(ctx, { checks: { pass: pass.length, pending: soft.length, fail: fail.length }, pending: ctx.pendingSoFar ?? [], assumeDone: failed ? [] : ['checks'], failed });
    recorded.handoff = { state: h.handoff.state };
  } catch (e) {
    throw new StageError('E-CHECKS', '창에 넘길 인수 문서를 쓰지 못했습니다.', { error: String(e?.message ?? e) });
  }
  if (failed) throw new StageError('E-CHECKS', failed.message, { results: fail });
  return { recorded, pending: soft.map((s) => ({ capability: s.name, reason: s.detail || '준비되지 않음' })) };
}
