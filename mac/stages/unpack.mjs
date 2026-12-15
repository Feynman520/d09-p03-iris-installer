// 맥용 ① 부품 풀기 + ② 심·환경 (윈도우의 installer/setup/unpack.mjs 와 같은 자리, 같은 약속)
//
// 약속:
//   · 묶음 안의 파일은 풀기 전에 목록(manifest)의 sha256 과 대조한다. 다르면 풀지 않고 멈춘다.
//   · 부품은 `<설치 폴더>/_agent/shared/tools` 등 고정표의 dest 안에서만 산다. 사용자 자료는 지우지 않는다.
//   · 같은 판을 다시 돌리면 이미 깔린 부품은 건너뛴다(기록 = `_agent/setup/mac-parts.json`).
//   · 창(face) 부품을 새 판으로 바꿀 때 그 안의 `state`(대화 · 설정)와 `modules`(확장 모듈)는 새 폴더로 옮겨 보존한다.
import nodeFs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { StageError } from '../../installer/lib/errors.mjs';
import { assertInside, ensureDir } from '../../installer/lib/paths.mjs';
import { prepareMode } from '../../installer/lib/official-gate.mjs';
import { writeReceiptEnv, writeCodexInstalled } from '../../installer/setup/unpack.mjs';
import { shimsDir, writeMacShims, macPathParts } from '../shims.mjs';

export const id = 'unpack';

// 푸는 순서: 파이썬이 먼저다(윈도우에서 만든 zip 을 푸는 도구가 파이썬 스크립트라서).
export const ORDER = [
  'python', 'pyyaml', 'node', 'git', 'uv', 'age', 'electron', 'codex',
  'face', 'superpowers', 'self-improve', 'playwright-mcp', 'pdf-automation', 'document-mcp-wheelhouse',
  'frontend-design', 'insane-search', 'gen-image', 'hwpx-templates', 'ontology',
];
// slot = 그 폴더를 통째로 새 판으로 바꾼다 / merge = 여러 부품이 함께 쓰는 폴더에 우리 파일만 놓는다.
const MERGE = new Set(['gen-image', 'hwpx-templates', 'ontology', 'pyyaml', 'document-mcp-wheelhouse']);
const CARRY_OVER = { face: ['state', 'modules'] };
const EXCLUDE = { face: ['node_modules/electron/dist'] }; // 윈도우용 일렉트론 본체(맥에서는 따로 싣는 맥용을 쓴다)
const SKIP = new Set(['ontology-spec', 'folder-icon', 'claude', 'agy-hook-bridge']); // 뼈대 단계 몫 · 맥에서는 안 씀 · 내려받기(아래) · 윈도우용 훅 다리(맥 판은 mac/hooks 에서 훅과 함께 놓인다)

export const statePath = (root) => path.join(root, '_agent', 'setup', 'mac-parts.json');
const readState = (fs, root) => { try { return JSON.parse(fs.readFileSync(statePath(root), 'utf8')); } catch { return {}; } };
function writeState(fs, root, state) {
  const file = statePath(root);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  fs.renameSync(`${file}.tmp`, file);
}

export function partOf(ctx, partId) {
  return ctx?.manifest?.parts?.[partId] ?? ctx?.lock?.parts?.[partId] ?? null;
}
const destOf = (root, part) => path.join(root, ...String(part.dest).replace(/^\/+/, '').split('/').filter(Boolean));
const identityOf = (part) => `${part.version ?? ''}|${part.sha256 ?? part.commit ?? ''}|${part.bytes ?? ''}`;

export function sha256File(fs, file) {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    for (;;) { const n = fs.readSync(fd, buf, 0, buf.length, null); if (!n) break; h.update(buf.subarray(0, n)); }
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

async function must(ctx, exe, args, what, opts = {}) {
  const r = await ctx.run(exe, args, { env: ctx.env, timeoutMs: 900000, ...opts });
  if (r.code !== 0) throw new StageError('E-UNPACK', `${what}에 실패했습니다.`, { exe, args: args.slice(0, 6), code: r.code, err: String(r.err || r.out).slice(-600) });
  return r;
}

function archiveKind(file) {
  if (/\.(tar\.gz|tgz)$/i.test(file)) return 'tar';
  if (/\.whl$/i.test(file) || /\.zip$/i.test(file)) return 'zip';
  return 'file';
}

/** 부품 하나를 임시 폴더에 푼다. 맥용 앱 묶음(app-zip)은 ditto 로 풀어야 안의 링크와 권한이 남는다. */
async function extractTo(ctx, { part, partId, archive, tmp, python }) {
  const fs = ctx.fs ?? nodeFs;
  fs.mkdirSync(tmp, { recursive: true });
  const kind = part.kind === 'app-zip' ? 'app-zip' : archiveKind(archive);
  if (kind === 'tar') {
    const strip = Number(part.strip ?? 0);
    await must(ctx, '/usr/bin/tar', ['-xzf', archive, '-C', tmp, ...(strip ? ['--strip-components', String(strip)] : [])], `${partId} 풀기`);
    if (part.fixExec) fixExec(fs, tmp);
  } else if (kind === 'app-zip') {
    await must(ctx, '/usr/bin/ditto', ['-x', '-k', archive, tmp], `${partId} 풀기`);
  } else if (kind === 'zip') {
    const ex = (EXCLUDE[partId] ?? []).flatMap((e) => ['--exclude', e]);
    await must(ctx, python, ['-I', path.join(ctx.macDir, 'unzip.py'), archive, tmp, ...ex], `${partId} 풀기`);
  } else {
    fs.copyFileSync(archive, path.join(tmp, path.basename(archive)));
  }
}

// 윈도우 · 리눅스에서 만든 tar 에는 실행 권한이 없을 수 있다. 맥 실행 파일(Mach-O)과 `#!` 로 시작하는 스크립트에 권한을 되살린다.
const MACHO = ['cffaedfe', 'cefaedfe', 'cafebabe', 'bebafeca'];
export function fixExec(fs, dir) {
  let n = 0;
  const buf = Buffer.alloc(4);
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) { n += fixExec(fs, p); continue; }
    if (!ent.isFile()) continue;
    let got = 0;
    try { const fd = fs.openSync(p, 'r'); try { got = fs.readSync(fd, buf, 0, 4, 0); } finally { fs.closeSync(fd); } } catch { continue; }
    if (got >= 2 && ((got === 4 && MACHO.includes(buf.toString('hex'))) || (buf[0] === 0x23 && buf[1] === 0x21))) { fs.chmodSync(p, 0o755); n += 1; }
  }
  return n;
}

function copyTree(fs, src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, ent.name); const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(fs, s, d);
    else if (ent.isSymbolicLink()) { try { fs.rmSync(d, { force: true }); } catch { /* 없음 */ } fs.symlinkSync(fs.readlinkSync(s), d); }
    else { fs.copyFileSync(s, d); try { fs.chmodSync(d, fs.statSync(s).mode & 0o777); } catch { /* 권한 유지는 선택 */ } }
  }
}

export async function run(ctx) {
  const fs = ctx?.fs ?? nodeFs;
  const root = ctx?.root;
  if (!root) throw new StageError('E-UNPACK', '설치 폴더 경로가 없어 부품을 풀 수 없습니다.', { ctx: 'root' });
  if (!ctx.payloadDir) throw new StageError('E-UNPACK', '설치 묶음(payload)을 찾지 못했습니다.', { ctx: 'payloadDir' });
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  const tools = path.join(root, '_agent', 'shared', 'tools');
  ensureDir(assertInside(root, tools, { fs }), { fs });
  const python = path.join(tools, 'python', 'bin', 'python3');
  const state = readState(fs, root);
  const recorded = { parts: {}, skipped: [], downloaded: [] };
  const all = { ...(ctx.lock?.parts ?? {}), ...(ctx.manifest?.parts ?? {}) };
  const ids = [...ORDER.filter((p) => all[p]), ...Object.keys(all).filter((p) => !ORDER.includes(p))]
    .filter((p) => !SKIP.has(p) && all[p].redistribute !== 'download' && all[p].file && all[p].dest);

  let n = 0;
  for (const partId of ids) {
    const part = partOf(ctx, partId);
    n += 1;
    ctx.progress?.({ text: `부품 ${n}/${ids.length}: ${partId}` });
    const dest = assertInside(root, destOf(root, part), { fs });
    const identity = identityOf(part);
    const merge = MERGE.has(partId);
    if (state[partId]?.identity === identity && fs.existsSync(dest) && !merge) { recorded.skipped.push(partId); continue; }

    const archive = path.join(ctx.payloadDir, ...String(part.file).split('/'));
    if (!fs.existsSync(archive)) throw new StageError('E-UNPACK', `설치 묶음에 부품 파일이 없습니다: ${partId}`, { file: part.file });
    if (fs.statSync(archive).isDirectory()) {
      // 폴더째 실린 부품(wheel 모음): 그대로 복사한다.
      copyTree(fs, archive, dest);
    } else {
      if (part.sha256) {
        const got = sha256File(fs, archive);
        if (got !== String(part.sha256).toLowerCase()) {
          throw new StageError('E-UNPACK', `부품 파일이 손상되었거나 바뀌었습니다: ${partId}`, { file: part.file, want: part.sha256, got });
        }
      }
      const tmp = `${dest}.new-${process.pid}`;
      fs.rmSync(tmp, { recursive: true, force: true });
      await extractTo(ctx, { part, partId, archive, tmp, python });
      if (merge) {
        copyTree(fs, tmp, dest);
        fs.rmSync(tmp, { recursive: true, force: true });
      } else {
        const old = `${dest}.old-${process.pid}`;
        if (fs.existsSync(dest)) {
          for (const keep of CARRY_OVER[partId] ?? []) {
            const from = path.join(dest, keep);
            if (fs.existsSync(from) && !fs.existsSync(path.join(tmp, keep))) fs.renameSync(from, path.join(tmp, keep));
          }
          fs.renameSync(dest, old);
        }
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.renameSync(tmp, dest);
        fs.rmSync(old, { recursive: true, force: true });
      }
    }
    state[partId] = { identity, dest: part.dest, at: new Date().toISOString() };
    writeState(fs, root, state);
    recorded.parts[partId] = { version: part.version ?? null, dest: part.dest };
    log(`[unpack] ${partId} → ${part.dest}`);
  }

  // 가상 터미널 부품의 도우미 프로그램은 실행 권한이 있어야 한다(윈도우에서 만든 묶음에는 권한이 없다).
  const helper = path.join(tools, 'face', 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper');
  if (fs.existsSync(helper)) fs.chmodSync(helper, 0o755);

  // 코덱스 실행 파일(작은 실행 스크립트): `tools/codex/codex` → 동봉 node 로 codex.js 를 돈다.
  const codex = partOf(ctx, 'codex');
  if (codex) {
    const launcher = path.join(destOf(root, codex), 'codex');
    const js = String(codex.bin ?? 'node_modules/@openai/codex/bin/codex.js');
    fs.writeFileSync(launcher, `#!/bin/sh\nhere="$(cd "$(dirname "$0")" && pwd)"\nexec "$here/../node/bin/node" "$here/${js}" "$@"\n`, 'utf8');
    fs.chmodSync(launcher, 0o755);
  }

  // 클로드 코드: 재배포할 수 없어 사용자의 맥에서 공식 주소로 내려받고, 공식 목록의 지문과 대조한다.
  const claude = partOf(ctx, 'claude');
  if (claude?.url) {
    const dir = assertInside(root, path.join(destOf(root, claude), String(claude.version)), { fs });
    const exe = path.join(dir, claude.binName ?? 'claude');
    const link = path.join(destOf(root, claude), 'claude');
    const ok = () => fs.existsSync(exe) && (!claude.bytes || fs.statSync(exe).size === Number(claude.bytes)) && sha256File(fs, exe) === String(claude.sha256).toLowerCase();
    if (state.claude?.identity === identityOf(claude) && fs.existsSync(exe)) recorded.skipped.push('claude');
    else if (ctx.offline === true && !ok()) recorded.claudePending = 'offline';
    else {
      if (!ok()) {
        fs.mkdirSync(dir, { recursive: true });
        ctx.progress?.({ text: 'Claude Code 내려받는 중(약 350MB)' });
        const part = `${exe}.part`;
        await must(ctx, '/usr/bin/curl', ['-fL', '--retry', '3', '--retry-delay', '2', '-o', part, claude.url], 'Claude Code 내려받기', { timeoutMs: 3600000 });
        const got = sha256File(fs, part);
        if (got !== String(claude.sha256).toLowerCase()) {
          fs.rmSync(part, { force: true });
          throw new StageError('E-UNPACK', '내려받은 Claude Code 가 공식 지문과 다릅니다. 설치를 멈췄습니다.', { want: claude.sha256, got });
        }
        fs.renameSync(part, exe);
        recorded.downloaded.push('claude');
      }
      fs.chmodSync(exe, 0o755);
      try { fs.rmSync(link, { force: true }); } catch { /* 없음 */ }
      fs.symlinkSync(path.join(String(claude.version), claude.binName ?? 'claude'), link);
      state.claude = { identity: identityOf(claude), dest: claude.dest, at: new Date().toISOString() };
      writeState(fs, root, state);
      recorded.parts.claude = { version: claude.version, dest: claude.dest };
    }
  }

  // 훅 스크립트: 윈도우에서는 `hooks` 부품이 풀리면서 새 판으로 바뀐다. 맥에는 그 부품이 없으므로 여기서 같은 일을 한다 —
  // 묶음이 가진 이름의 파일만 새 판으로 바꾸고(내용이 같으면 그대로), 그 폴더의 다른 파일(사용자의 훅)은 건드리지 않는다.
  const hookSrc = path.join(ctx.payloadDir, 'policy', 'hooks');
  if (fs.existsSync(hookSrc)) {
    const hookDst = assertInside(root, path.join(root, '_agent', 'claude', 'scripts'), { fs });
    ensureDir(hookDst, { fs });
    const changed = [];
    for (const name of fs.readdirSync(hookSrc)) {
      const from = path.join(hookSrc, name), to = path.join(hookDst, name);
      if (!fs.statSync(from).isFile()) continue;
      const want = fs.readFileSync(from);
      let have = null; try { have = fs.readFileSync(to); } catch { /* 없음 */ }
      if (have && Buffer.compare(have, want) === 0) continue;
      fs.writeFileSync(to, want);
      changed.push(name);
    }
    if (changed.length) { recorded.hooks = changed; log(`[unpack] 훅 스크립트 ${changed.length}개를 새 판으로 놓음`); }
  }

  log(`[unpack] 부품 ${Object.keys(recorded.parts).length}개 설치, ${recorded.skipped.length}개는 이미 같은 판`);
  const pending = recorded.claudePending ? [{ capability: 'Claude Code', reason: '인터넷에 연결되지 않아 내려받지 못했습니다 — 연결한 뒤 설치를 다시 실행해 주세요' }] : [];
  return { recorded, pending };
}

/** ② 심 · 환경: 명령 심(셸 스크립트)을 만들고, 뒤 단계가 쓸 환경과 영수증의 환경 칸을 적는다. 사용자의 셸 설정 파일은 건드리지 않는다. */
export async function runEnv(ctx) {
  const fs = ctx?.fs ?? nodeFs;
  const root = ctx?.root;
  if (!root) throw new StageError('E-ENV', '설치 폴더 경로가 없어 환경을 준비할 수 없습니다.', { ctx: 'root' });
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  const claudeCfg = assertInside(root, path.join(root, '_agent', 'claude'), { fs });
  const codexHome = assertInside(root, path.join(root, '_agent', 'codex'), { fs });
  const dir = assertInside(root, shimsDir(root), { fs });
  for (const d of [claudeCfg, codexHome, dir]) ensureDir(d, { fs });

  const recorded = { shimsDir: path.relative(root, dir), shims: [], vars: {}, userEnv: { applied: false, skippedReason: 'macos: shell profile is left untouched', pathAdded: false, previous: {} }, env: null };
  try {
    recorded.gateMode = { mode: 'official', created: prepareMode(ctx) };
    recorded.shims = writeMacShims(root, { uvDest: partOf(ctx, 'uv')?.dest ?? null, ageDest: partOf(ctx, 'age')?.dest ?? null, fs });
  } catch (err) {
    throw new StageError('E-ENV', '명령 바로가기(shim)를 만들지 못했습니다.', { error: String(err?.message ?? err) });
  }
  const vars = { CLAUDE_CONFIG_DIR: claudeCfg, CODEX_HOME: codexHome };
  recorded.vars = { ...vars };
  const basePath = ctx.env?.PATH ?? process.env.PATH ?? '';
  const PATH = [...macPathParts(root), ...String(basePath).split(':')].filter((p, i, a) => p && a.indexOf(p) === i).join(':');
  recorded.env = { PATH, ...vars };
  if (ctx.env && typeof ctx.env === 'object' && ctx.env !== process.env) { try { Object.assign(ctx.env, recorded.env); } catch { /* recorded.env 가 정본 */ } }
  recorded.receiptEnv = writeReceiptEnv(ctx, { root, claudeCfg, codexHome, shims: dir, userEnv: recorded.userEnv });
  const codex = partOf(ctx, 'codex');
  recorded.codexReceipt = writeCodexInstalled(ctx, root, { state: 'installed', version: codex?.version ?? null, source: 'bundled', path: codex?.dest ?? null, verified: true, active: true });
  log(`[env] 심 ${recorded.shims.length}개, 환경 값 ${Object.keys(vars).length}개(사용자 셸 설정은 건드리지 않음)`);
  return { recorded, pending: [] };
}
