#!/usr/bin/env node
// 맥 설치 묶음 만들기. 윈도우 · 리눅스 · 맥 어디서나 돈다(맥이 없어도 새 판을 낼 수 있게).
//
//   node mac/build.mjs --payload <윈도우 묶음의 payload 폴더> --face-dir <창 저장소 폴더> --out <출력 폴더> [--cache <보관 폴더>]
//   node mac/build.mjs --win-zip <IRIS-Setup_v….zip> --face-dir <창 저장소 폴더> --out <출력 폴더>
//
// 하는 일:
//   ① 두 시스템에서 같은 부품(mac/lock.json 의 neutral)은 윈도우 묶음의 것을 그대로 가져온다 — 같은 바이트.
//   ② 맥 전용 부품(node · python · git · uv · age · electron)은 공식 주소에서 받아 고정표의 sha256 과 대조한다.
//   ③ 코덱스는 npm 으로 맥용(darwin arm64) 묶음을 만든다. 창은 저장소에서 제품 파일만 모아 의존 묶음을 깐다(개발용 묶음 제외).
//   ④ 목록 파일(manifest.json)에 실린 파일마다 크기와 sha256 을 적고, 전체를 tar.gz 하나로 묶는다.
// 받은 상류 배포물은 풀지 않고 그대로 싣는다(실행 권한 · 링크가 그대로 남는다). 푸는 일은 사용자의 맥에서 설치 프로그램이 한다.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAC_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(MAC_DIR);
const WIN = process.platform === 'win32';

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) continue;
    o[m[1]] = m[2] ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
  }
  return o;
}
const readJson = (file) => { const s = fs.readFileSync(file, 'utf8'); return JSON.parse(s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s); };
const log = (s) => console.log(s);

export function sha256File(file) {
  const h = createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try { const buf = Buffer.allocUnsafe(1 << 20); for (;;) { const n = fs.readSync(fd, buf, 0, buf.length, null); if (!n) break; h.update(buf.subarray(0, n)); } } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function sh(exe, args, opts = {}) {
  const r = spawnSync(exe, args, { stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8', maxBuffer: 64 << 20, windowsHide: true, ...opts });
  if (r.status !== 0) throw new Error(`${path.basename(exe)} ${args.slice(0, 4).join(' ')} → ${r.status}: ${String(r.stderr || r.stdout || r.error?.message || '').slice(-600)}`);
  return r.stdout;
}
// 윈도우의 tar 는 bsdtar(System32)여야 한다 — Git Bash 의 GNU tar 는 드라이브 문자를 원격 주소로 읽는다.
const TAR = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
function npm(args, opts) {
  const cli = path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const alt = path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js');
  const file = fs.existsSync(cli) ? cli : (fs.existsSync(alt) ? alt : null);
  if (!file) throw new Error('npm 을 찾지 못했습니다(이 node 옆에 npm 이 있어야 합니다)');
  return sh(process.execPath, [file, ...args], opts);
}

function copyTree(src, dst, skip = () => false, rel = '') {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (skip(r, ent)) continue;
    const s = path.join(src, ent.name); const d = path.join(dst, ent.name);
    if (ent.isDirectory()) copyTree(s, d, skip, r);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}

async function download(url, dest) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`내려받기 실패 ${res.status}: ${url}`);
  const tmp = `${dest}.part`;
  const out = fs.createWriteStream(tmp);
  for await (const chunk of res.body) { if (!out.write(chunk)) await new Promise((r) => out.once('drain', r)); }
  await new Promise((r, j) => { out.end(r); out.on('error', j); });
  fs.renameSync(tmp, dest);
}

/** 고정표의 주소에서 받아 보관 폴더에 둔다. 이미 있고 지문이 맞으면 다시 받지 않는다. */
async function ensureCached(partId, part, cacheDir) {
  const file = path.join(cacheDir, path.basename(part.file));
  const good = () => fs.existsSync(file) && sha256File(file) === String(part.sha256).toLowerCase();
  if (!good()) {
    log(`  받는 중: ${partId} ${part.version}`);
    await download(part.url, file);
    if (!good()) { const got = sha256File(file); fs.rmSync(file, { force: true }); throw new Error(`${partId}: 받은 파일의 sha256 이 고정표와 다릅니다(want ${part.sha256}, got ${got})`); }
  }
  if (part.bytes && fs.statSync(file).size !== Number(part.bytes)) throw new Error(`${partId}: 크기가 고정표와 다릅니다`);
  return file;
}

/** 창: 저장소에서 제품 파일만 모으고(윈도우 고정표의 제외 목록 그대로) 실행에 필요한 의존 묶음만 깐다. */
function buildFace({ faceDir, exclude, work, cacheDir }) {
  fs.rmSync(work, { recursive: true, force: true });
  const top = new Set(exclude.filter((e) => !e.includes('/')));
  const deep = exclude.filter((e) => e.includes('/'));
  copyTree(faceDir, work, (rel) => top.has(rel) || deep.some((e) => rel === e || rel.startsWith(`${e}/`)) || /(^|\/)__pycache__$/.test(rel));
  const env = { ...process.env, npm_config_cache: path.join(cacheDir, 'npm-cache'), npm_config_update_notifier: 'false' };
  npm(['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--os=darwin', '--cpu=arm64'], { cwd: work, env });
  const helper = path.join(work, 'node_modules', 'node-pty', 'prebuilds', 'darwin-arm64', 'spawn-helper');
  if (!fs.existsSync(helper)) throw new Error('창: node-pty 의 맥용(darwin-arm64) 부품이 없습니다');
  // 다른 시스템용 가상 터미널 부품은 싣지 않는다(크기).
  const pre = path.join(work, 'node_modules', 'node-pty', 'prebuilds');
  for (const d of fs.readdirSync(pre)) if (d !== 'darwin-arm64') fs.rmSync(path.join(pre, d), { recursive: true, force: true });
  for (const d of ['build', 'third_party', 'deps', 'src']) fs.rmSync(path.join(work, 'node_modules', 'node-pty', d), { recursive: true, force: true });
  return readJson(path.join(work, 'package.json')).version;
}

function buildCodex({ part, work, cacheDir }) {
  fs.rmSync(work, { recursive: true, force: true });
  fs.mkdirSync(work, { recursive: true });
  const env = { ...process.env, npm_config_cache: path.join(cacheDir, 'npm-cache'), npm_config_update_notifier: 'false' };
  npm(['install', '--prefix', work, `${part.npm}@${part.version}`, '--os=darwin', '--cpu=arm64', '--ignore-scripts', '--no-audit', '--no-fund', '--no-save'], { cwd: work, env });
  const lockFile = path.join(work, 'node_modules', '.package-lock.json');
  const got = readJson(lockFile).packages?.[`node_modules/${part.npm}`]?.integrity;
  if (part.integrity && got !== part.integrity) throw new Error(`codex: npm 이 받은 묶음의 integrity 가 고정표와 다릅니다(${got})`);
  if (!fs.existsSync(path.join(work, ...String(part.bin).split('/')))) throw new Error(`codex: 실행 스크립트가 없습니다(${part.bin})`);
  const vendor = fs.readdirSync(path.join(work, 'node_modules', '@openai')).filter((d) => /darwin-arm64/.test(d));
  if (!vendor.length) throw new Error('codex: 맥용(darwin-arm64) 실행 파일 묶음이 깔리지 않았습니다');
  for (const f of ['package.json', 'package-lock.json']) fs.rmSync(path.join(work, f), { force: true });
}

// 윈도우의 tar 는 한글이나 〖 〗 가 든 경로의 파일을 열지 못한다(경로를 시스템 코드 페이지로 바꾸다 글자가 깨진다).
// 그래서 묶음 파일은 경로로 넘기지 않고 node 가 열어서 표준 입력 · 출력으로 잇고, 폴더는 작업 폴더(cwd)로 준다.
/** 폴더를 tar.gz 하나로 묶는다. */
function tarDir(dir, outFile) {
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.rmSync(outFile, { force: true });
  const fd = fs.openSync(outFile, 'w');
  try { sh(TAR, ['-czf', '-', '.'], { cwd: dir, stdio: ['ignore', fd, 'pipe'] }); } finally { fs.closeSync(fd); }
}
/** 묶음을 폴더에 푼다. gz = tar.gz 인가(zip 은 false). extra = tar 에 더 줄 인자. */
export function tarExtract(archive, dest, { gz = true, extra = [] } = {}) {
  fs.mkdirSync(dest, { recursive: true });
  const fd = fs.openSync(archive, 'r');
  try { sh(TAR, [gz ? '-xzf' : '-xf', '-', ...extra], { cwd: dest, stdio: [fd, 'pipe', 'pipe'] }); } finally { fs.closeSync(fd); }
}
/** 묶음에서 읽기만 한다: args 는 `-tz` (이름 목록)나 `-xzO <안의 경로>` (파일 하나의 내용). 돌려주는 값 = 바이트. */
export function tarRead(archive, args) {
  const fd = fs.openSync(archive, 'r');
  try {
    const r = spawnSync(TAR, [args[0], '-f', '-', ...args.slice(1)], { stdio: [fd, 'pipe', 'pipe'], maxBuffer: 256 << 20, windowsHide: true });
    if (r.status !== 0) throw new Error(`tar ${args.join(' ')} → ${r.status}: ${String(r.stderr || r.error?.message || '').slice(-400)}`);
    return r.stdout;
  } finally { fs.closeSync(fd); }
}

export function extractWinZip(zip, dest) {
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  if (WIN) tarExtract(zip, dest, { gz: false });
  else sh('unzip', ['-q', zip, '-d', dest]);
  const hit = fs.existsSync(path.join(dest, 'payload')) ? dest : fs.readdirSync(dest).map((d) => path.join(dest, d)).find((d) => fs.existsSync(path.join(d, 'payload')));
  if (!hit) throw new Error('윈도우 묶음 안에서 payload 폴더를 찾지 못했습니다');
  return path.join(hit, 'payload');
}

/** 묶음에 싣는 코드 폴더와, 그 안에서 싣지 않는 것. 묶음 대조 도구(mac/verify-bundle.mjs)가 같은 표를 쓴다. */
export const CODE_TREES = Object.freeze({
  installer: (rel) => /(^|\/)(ui|AGENTS\.md|CLAUDE\.md)$/.test(rel) || /\.(ps1|cmd|vbs)$/i.test(rel),
  lib: (rel) => /(^|\/)(AGENTS\.md|CLAUDE\.md)$/.test(rel),
  mac: (rel) => /(^|\/)(AGENTS\.md|CLAUDE\.md|tests)$/.test(rel),
});
/** 맥 묶음의 루트 지침 = 윈도우 묶음의 글 + 「맥에서 읽는 법」 절(mac/policy/root-AGENTS.mac.md).
 *  절은 자기개선 구역 바로 앞에 넣는다. 윈도우 글 자체는 한 글자도 바꾸지 않는다. 묶음 대조 도구가 같은 함수로 기대 값을 만든다. */
export const ROOT_AGENTS_MARK = '<!-- self-improve:begin';
export function macRootAgents(winText, notes) {
  const at = winText.indexOf(ROOT_AGENTS_MARK);
  if (at === -1 || winText.indexOf(ROOT_AGENTS_MARK, at + 1) !== -1) throw new Error('루트 지침에서 자기개선 구역 표시를 정확히 하나 찾지 못했습니다');
  const body = String(notes).replace(/\r\n/g, '\n').trim();
  if (!body.startsWith('## ') || winText.includes(body.split('\n')[0])) throw new Error('맥 안내 절의 제목이 없거나 루트 지침에 이미 들어 있습니다');
  const eol = winText.includes('\r\n') ? '\r\n' : '\n';
  return winText.slice(0, at) + body.split('\n').join(eol) + eol + eol + winText.slice(at);
}
/** 윈도우 묶음의 훅 가운데 맥 판(mac/hooks)으로 바꿔 싣는 것. */
export const HOOKS_REPLACED = /^block-blanket-kill\.|^guard-iris-path\./;
export const TAR_EXE = TAR;

export async function build(opts) {
  const winLock = readJson(path.join(REPO, 'lock.json'));
  const macLock = readJson(path.join(MAC_DIR, 'lock.json'));
  const outDir = path.resolve(opts.out ?? path.join(REPO, '_build', 'out-mac'));
  const cacheDir = path.resolve(opts.cache ?? path.join(REPO, '_build', 'cache-mac'));
  const stage = path.join(outDir, 'stage');
  const work = path.join(outDir, 'work');
  for (const d of [outDir, cacheDir]) fs.mkdirSync(d, { recursive: true });
  fs.rmSync(stage, { recursive: true, force: true });
  fs.rmSync(work, { recursive: true, force: true });
  let winPayload = opts.payload ? path.resolve(opts.payload) : null;
  if (!winPayload && opts['win-zip']) winPayload = extractWinZip(path.resolve(opts['win-zip']), path.join(work, 'win'));
  if (!winPayload || !fs.existsSync(path.join(winPayload, 'manifest.json'))) throw new Error('--payload <폴더> 또는 --win-zip <파일> 이 필요합니다(윈도우 묶음의 payload)');
  const winManifest = readJson(path.join(winPayload, 'manifest.json'));
  const version = String(opts.version ?? winLock.package.version);
  const payload = path.join(stage, 'payload');

  log('① 설치 프로그램 코드');
  for (const [dir, skip] of Object.entries(CODE_TREES)) copyTree(path.join(REPO, dir), path.join(stage, dir), skip);
  fs.copyFileSync(path.join(REPO, 'lock.json'), path.join(stage, 'lock.json'));
  fs.writeFileSync(path.join(stage, 'package.json'), `${JSON.stringify({ name: 'iris-installer-mac', version, type: 'module', private: true }, null, 2)}\n`);

  log('② 두 시스템 공통 부품(윈도우 묶음에서 그대로)');
  const parts = {};
  for (const dir of ['policy', 'setup']) copyTree(path.join(winPayload, dir), path.join(payload, dir));
  const hooks = path.join(payload, 'policy', 'hooks');
  for (const f of fs.readdirSync(hooks)) if (HOOKS_REPLACED.test(f)) fs.rmSync(path.join(hooks, f), { force: true });
  copyTree(path.join(MAC_DIR, 'hooks'), hooks);
  fs.rmSync(path.join(payload, 'policy', '_cosmos.ico'), { force: true });
  const rootAgents = path.join(payload, 'policy', 'root-AGENTS.md');
  fs.writeFileSync(rootAgents, macRootAgents(fs.readFileSync(rootAgents, 'utf8'), fs.readFileSync(path.join(MAC_DIR, 'policy', 'root-AGENTS.mac.md'), 'utf8')), 'utf8');
  const add = (idp, part, file) => {
    const abs = path.join(payload, ...String(file).split('/'));
    parts[idp] = { ...part, file, bytes: fs.statSync(abs).size, sha256: sha256File(abs) };
    delete parts[idp].source; delete parts[idp].exclude; delete parts[idp].note; delete parts[idp].notes; delete parts[idp].url; delete parts[idp].fallback;
  };
  for (const idp of macLock.neutral) {
    if (idp === 'face' && opts['face-dir']) continue;
    const part = winManifest.parts?.[idp] ?? winLock.parts?.[idp];
    if (!part?.file) throw new Error(`공통 부품이 윈도우 묶음에 없습니다: ${idp}`);
    const src = path.join(winPayload, ...String(part.file).split('/'));
    const dst = path.join(payload, ...String(part.file).split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
    if (part.sha256 && sha256File(dst) !== part.sha256) throw new Error(`공통 부품의 지문이 윈도우 목록과 다릅니다: ${idp}`);
    add(idp, part, part.file);
  }

  if (opts['face-dir']) {
    log('③ 창(저장소에서 제품 파일 + 의존 묶음)');
    const facePart = winLock.parts.face;
    const faceVersion = buildFace({ faceDir: path.resolve(opts['face-dir']), exclude: facePart.exclude ?? [], work: path.join(work, 'face'), cacheDir });
    const file = 'face/iris-face-mac.tar.gz';
    tarDir(path.join(work, 'face'), path.join(payload, ...file.split('/')));
    add('face', { kind: 'tar', version: faceVersion, strip: 0, fixExec: true, dest: facePart.dest, license: facePart.license ?? 'MIT' }, file);
  }

  // 업데이트 적용 도구(창이 꺼진 사이에 새 판을 바꿔 끼우는 프로그램). 비서 CLI 를 올리는 도구(agents.mjs)는 윈도우 전용이라 싣지 않는다.
  {
    const up = path.join(work, 'updater');
    fs.mkdirSync(up, { recursive: true });
    fs.copyFileSync(path.join(REPO, 'updater', 'apply.mjs'), path.join(up, 'apply.mjs'));
    const file = 'updater/iris-updater-mac.tar.gz';
    tarDir(up, path.join(payload, ...file.split('/')));
    add('updater', { kind: 'tar', version, strip: 0, dest: '_agent/shared/tools/updater', license: 'MIT' }, file);
  }

  log('④ 맥 전용 부품');
  for (const [idp, part] of Object.entries(macLock.parts)) {
    if (part.kind === 'download') { parts[idp] = { ...part }; continue; }
    const dst = path.join(payload, ...String(part.file).split('/'));
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    if (part.kind === 'npm-prefix') {
      buildCodex({ part, work: path.join(work, 'codex'), cacheDir });
      tarDir(path.join(work, 'codex'), dst);
      add(idp, { ...part, kind: 'tar', fixExec: true }, part.file);
    } else {
      fs.copyFileSync(await ensureCached(idp, part, cacheDir), dst);
      add(idp, part, part.file);
    }
  }

  const fingerprint = createHash('sha256').update(Object.keys(parts).sort().map((k) => `${k}:${parts[k].sha256 ?? parts[k].version}`).join('\n')).digest('hex');
  const manifest = { schema: 2, platform: macLock.package.platform, built: new Date().toISOString(), contentFingerprint: fingerprint, package: { name: 'IRIS', version, license: 'MIT', verifiedMacos: macLock.package.verifiedMacos }, parts };
  fs.writeFileSync(path.join(payload, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  log('⑤ 묶기');
  const day = new Date().toISOString().slice(0, 10);
  const name = `IRIS-Setup-mac-arm64_v${version}_${day}.tar.gz`;
  const outFile = path.join(outDir, name);
  tarDir(stage, outFile);
  const sum = sha256File(outFile);
  fs.writeFileSync(`${outFile}.sha256`, `${sum}  ${name}\n`);
  fs.writeFileSync(path.join(outDir, 'last-build.json'), `${JSON.stringify({ file: outFile, name, sha256: sum, bytes: fs.statSync(outFile).size, version, contentFingerprint: fingerprint, built: manifest.built }, null, 2)}\n`);
  fs.rmSync(work, { recursive: true, force: true });
  log(`끝: ${outFile} (${(fs.statSync(outFile).size / 1048576).toFixed(1)} MB) sha256 ${sum}`);
  return { file: outFile, sha256: sum, manifest };
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
  build(parseArgs(process.argv.slice(2))).catch((e) => { console.error(`묶음 만들기 실패: ${e?.message ?? e}`); process.exit(1); });
}
