#!/usr/bin/env node
// 맥 설치 묶음 대조 — 다른 곳(GitHub 빌드 서버)에서 만든 묶음에 서명하기 전에, 그 안의 내용이 우리가 아는 것과 같은지 본다.
// 윈도우 · 맥 어디서나 돈다. 아무것도 고치지 않는다(임시 폴더에 풀어 읽기만 한다).
//
//   node mac/verify-bundle.mjs --bundle <IRIS-Setup-mac-arm64_v….tar.gz> [--ref <설치 패키지 저장소의 커밋>]
//        [--win-zip <IRIS-Setup_v….zip> | --payload <윈도우 묶음의 payload 폴더>] [--face-dir <창 저장소> [--face-ref <커밋>]] [--work <임시 폴더>] [--keep] [--paired]
//   --paired = 릴리스에 붙이기 전의 대조. 묶음의 판과 그 안의 창의 판이 윈도우 묶음의 것과 같아야 한다.
//
// 보는 것:
//   ① 지문 파일(.sha256)의 글이 묶음의 실제 sha256 · 파일 이름과 같다.
//   ② 묶음의 맨 위에는 정해진 것만 있고, 설치 프로그램 코드(installer · lib · mac · lock.json)가 저장소의 그 커밋과 파일 하나까지 같다.
//   ③ 목록 파일(manifest.json)의 부품마다 크기와 sha256 이 실제 파일과 같고, 목록에 없는 파일이 payload 에 없다.
//   ④ 맥 부품은 맥 고정표(mac/lock.json)의 sha256 과 같다. 코덱스는 npm 이 받은 묶음의 integrity 가 고정표와 같다.
//   ⑤ (윈도우 묶음을 주면) 두 시스템 공통 부품과 정책 · 세팅 폴더가 윈도우 묶음의 것과 같다. 훅은 맥 판(mac/hooks)이다.
//   ⑥ (창 저장소를 주면) 창의 제품 파일이 그 커밋과 같고, 의존 묶음의 목록이 창의 잠금 파일(package-lock.json)과 같다.
//   ⑦ 업데이트 적용 도구(apply.mjs)가 저장소의 그 커밋과 같다.
// 끝줄: `verify-bundle: status=ok|fail checks=<본 항목 수> failed=<틀린 항목 수> skipped=<보지 못한 항목 수>` · 종료 코드 0 = 모두 같음, 1 = 다른 곳 있음, 2 = 인자 오류.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CODE_TREES, HOOKS_REPLACED, extractWinZip, macRootAgents, sha256File, tarExtract, tarRead } from './build.mjs';

const MAC_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.dirname(MAC_DIR);
const TOP_LEVEL = ['installer', 'lib', 'lock.json', 'mac', 'package.json', 'payload'];
const readJson = (file) => { const s = fs.readFileSync(file, 'utf8'); return JSON.parse(s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s); };

export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(argv[i]);
    if (!m) continue;
    o[m[1]] = m[2] ?? (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
  }
  return o;
}

/** git 이 파일 내용에 붙이는 이름(blob sha1). 저장소의 커밋과 견줄 때 쓴다 — 작업 폴더의 줄끝 설정과 상관없다. */
export function blobSha(buf) {
  return createHash('sha1').update(`blob ${buf.length}\0`).update(buf).digest('hex');
}

/** 지문 파일의 글 `<hex>  <파일 이름>\n` 을 읽는다. 모양이 다르면 null. */
export function parseShaText(text) {
  const m = /^([0-9a-f]{64}) {2}([^\r\n\/\\]+)\n$/.exec(String(text));
  return m ? { hex: m[1], name: m[2] } : null;
}

/** 폴더 안의 파일을 `a/b/c` 꼴 경로로 모두 모은다(링크는 따라가지 않는다). */
export function walk(dir, rel = '', out = []) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const r = rel ? `${rel}/${ent.name}` : ent.name;
    if (ent.isDirectory()) walk(path.join(dir, ent.name), r, out); else out.push(r);
  }
  return out;
}

/** 두 목록(이름 → 지문)을 견줘 다른 곳을 글로 돌려준다. */
export function diffMaps(want, got, label) {
  const problems = [];
  for (const [k, v] of want) { if (!got.has(k)) problems.push(`${label}: 묶음에 없음 — ${k}`); else if (got.get(k) !== v) problems.push(`${label}: 내용이 다름 — ${k}`); }
  for (const k of got.keys()) if (!want.has(k)) problems.push(`${label}: 저장소에 없는 파일이 묶음에 있음 — ${k}`);
  return problems;
}

/** 창의 제품 파일인가(윈도우 고정표의 제외 목록 그대로: '/' 없는 이름은 맨 위 칸만 가린다). */
export function faceProductFilter(exclude) {
  const top = new Set(exclude.filter((e) => !e.includes('/')));
  const deep = exclude.filter((e) => e.includes('/'));
  return (rel) => {
    const parts = rel.split('/');
    for (let i = 1; i <= parts.length; i++) {
      const p = parts.slice(0, i).join('/');
      if ((i === 1 && top.has(p)) || deep.includes(p) || parts[i - 1] === '__pycache__') return false;
    }
    return true;
  };
}

/** 의존 묶음에 깔린 것(node_modules/.package-lock.json)이 잠금 파일과 같은 묶음인가. 다른 곳을 글로 돌려준다. */
export function compareInstalledLock(installed, lock) {
  const problems = [];
  const have = installed?.packages ?? {}; const want = lock?.packages ?? {};
  for (const [key, pkg] of Object.entries(have)) {
    const w = want[key];
    if (!w) { problems.push(`잠금 파일에 없는 묶음 — ${key}`); continue; }
    if (w.version !== pkg.version) problems.push(`판이 다름 — ${key} (${pkg.version} ≠ ${w.version})`);
    else if (w.integrity && pkg.integrity && w.integrity !== pkg.integrity) problems.push(`integrity 가 다름 — ${key}`);
    if (w.dev) problems.push(`개발용 묶음이 실림 — ${key}`);
  }
  return problems;
}

function git(repo, args) {
  const r = spawnSync('git', ['-C', repo, ...args], { encoding: 'buffer', maxBuffer: 256 << 20, windowsHide: true });
  if (r.status !== 0) throw new Error(`git ${args.slice(0, 3).join(' ')} → ${r.status}: ${String(r.stderr || r.error?.message || '').slice(-400)}`);
  return r.stdout;
}
/** 그 커밋의 파일 목록: 경로 → blob sha1 (링크 · 하위 저장소는 뺀다). */
function treeAt(repo, ref, paths = []) {
  const out = git(repo, ['ls-tree', '-r', '-z', ref, ...(paths.length ? ['--', ...paths] : [])]).toString('utf8');
  const map = new Map();
  for (const row of out.split('\0')) {
    const m = /^(\d+) (\w+) ([0-9a-f]{40})\t([\s\S]+)$/.exec(row);
    if (m && m[2] === 'blob' && m[1] !== '120000') map.set(m[4], m[3]);
  }
  return map;
}
// 저장소가 윈도우 줄끝(CRLF)으로 꺼내도록 정해 둔 윈도우 스크립트. 저장된 내용은 LF 이므로 LF 로 되돌려 견준다.
export const WIN_SCRIPT = /\.(cmd|bat|ps1|vbs)$/i;
export function blobOfFile(file) {
  let buf = fs.readFileSync(file);
  if (WIN_SCRIPT.test(file)) buf = Buffer.from(buf.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
  return blobSha(buf);
}

export async function verify(opts, { log = console.log } = {}) {
  const bundle = path.resolve(String(opts.bundle));
  const ref = String(opts.ref ?? 'HEAD');
  const work = path.resolve(opts.work ? String(opts.work) : fs.mkdtempSync(path.join(os.tmpdir(), 'iris-vb-')));
  const stage = path.join(work, 'stage');
  let checks = 0; const failed = []; const skipped = [];
  const ok = (msg) => { checks++; log(`ok: ${msg}`); };
  const bad = (msg, details = []) => { checks++; failed.push(msg); log(`FAIL: ${msg}`); for (const d of details.slice(0, 12)) log(`      ${d}`); if (details.length > 12) log(`      … 그 밖에 ${details.length - 12}건`); };
  const skip = (msg) => { skipped.push(msg); log(`skip: ${msg}`); };
  const judge = (msg, problems) => (problems.length ? bad(msg, problems) : ok(msg));

  try {
    // ① 지문 파일
    const name = path.basename(bundle);
    const sum = sha256File(bundle);
    const side = `${bundle}.sha256`;
    const parsed = fs.existsSync(side) ? parseShaText(fs.readFileSync(side, 'utf8')) : null;
    if (!parsed) bad('지문 파일(.sha256)이 없거나 모양이 다르다(`<sha256>  <파일 이름>` 한 줄)');
    else judge(`지문 파일 = 묶음의 실제 sha256 (${sum.slice(0, 12)}…) · 파일 이름`, [parsed.hex !== sum ? `sha256 이 다름: 파일 ${parsed.hex} ≠ 실제 ${sum}` : null, parsed.name !== name ? `파일 이름이 다름: ${parsed.name} ≠ ${name}` : null].filter(Boolean));
    if (!/^IRIS-Setup-mac-arm64_v\d+\.\d+\.\d+_\d{4}-\d{2}-\d{2}\.tar\.gz$/.test(name)) bad(`묶음 이름이 약속한 모양이 아니다: ${name}`);

    // ② 맨 위 · 설치 프로그램 코드
    fs.rmSync(stage, { recursive: true, force: true }); fs.mkdirSync(stage, { recursive: true });
    tarExtract(bundle, stage);
    const top = fs.readdirSync(stage).sort();
    judge('묶음의 맨 위에는 정해진 것만 있다', top.join() === TOP_LEVEL.join() ? [] : [`있는 것: ${top.join(', ')}`, `있어야 할 것: ${TOP_LEVEL.join(', ')}`]);
    const tree = treeAt(REPO, ref, [...Object.keys(CODE_TREES), 'lock.json', 'updater/apply.mjs']);
    for (const [dir, skipFn] of Object.entries(CODE_TREES)) {
      const want = new Map([...tree].filter(([p]) => p.startsWith(`${dir}/`)).filter(([p]) => {
        const rel = p.slice(dir.length + 1).split('/');
        for (let i = 1; i <= rel.length; i++) if (skipFn(rel.slice(0, i).join('/'))) return false;
        return true;
      }));
      const got = new Map(fs.existsSync(path.join(stage, dir)) ? walk(path.join(stage, dir)).map((r) => [`${dir}/${r}`, blobOfFile(path.join(stage, dir, ...r.split('/')))]) : []);
      judge(`코드 폴더 ${dir}/ = 저장소의 ${ref} (${want.size}개 파일)`, diffMaps(want, got, dir));
    }
    judge(`lock.json = 저장소의 ${ref}`, fs.existsSync(path.join(stage, 'lock.json')) && blobOfFile(path.join(stage, 'lock.json')) === tree.get('lock.json') ? [] : ['내용이 다르거나 없음']);
    const payload = path.join(stage, 'payload');
    const manifest = readJson(path.join(payload, 'manifest.json'));
    const version = String(manifest.package?.version ?? '');
    const pkgWant = `${JSON.stringify({ name: 'iris-installer-mac', version, type: 'module', private: true }, null, 2)}\n`;
    judge('package.json 은 묶음 만들기가 쓰는 네 칸뿐이다', fs.readFileSync(path.join(stage, 'package.json'), 'utf8') === pkgWant ? [] : ['내용이 다름']);
    judge(`묶음 이름의 판 = 목록 파일의 판 (${version})`, name.includes(`_v${version}_`) ? [] : [`이름 ${name}`]);

    // ③ 목록 파일 ↔ 실제 파일
    const macLock = readJson(path.join(stage, 'mac', 'lock.json'));
    const wantIds = [...new Set([...macLock.neutral, ...Object.keys(macLock.parts), 'updater'])].sort();
    judge('목록 파일의 부품 = 고정표의 부품', Object.keys(manifest.parts).sort().join() === wantIds.join() ? [] : [`목록: ${Object.keys(manifest.parts).sort().join(', ')}`, `고정표: ${wantIds.join(', ')}`]);
    judge('목록 파일의 시스템 = darwin-arm64 · 형식 2', manifest.platform === 'darwin-arm64' && manifest.schema === 2 ? [] : [`${manifest.platform} · ${manifest.schema}`]);
    const partProblems = []; const listed = new Set(['manifest.json']);
    for (const [idp, part] of Object.entries(manifest.parts)) {
      if (!part.file) { if (part.kind !== 'download') partProblems.push(`${idp}: 파일 칸이 없다`); continue; }
      listed.add(part.file);
      const abs = path.join(payload, ...String(part.file).split('/'));
      if (!fs.existsSync(abs)) { partProblems.push(`${idp}: 파일이 없다 — ${part.file}`); continue; }
      if (fs.statSync(abs).size !== Number(part.bytes)) partProblems.push(`${idp}: 크기가 목록과 다르다`);
      if (sha256File(abs) !== part.sha256) partProblems.push(`${idp}: sha256 이 목록과 다르다`);
    }
    judge(`부품 ${Object.keys(manifest.parts).length}개의 크기 · sha256 = 목록 파일`, partProblems);
    const loose = walk(payload).filter((r) => !listed.has(r) && !r.startsWith('policy/') && !r.startsWith('setup/'));
    judge('목록에 없는 파일이 payload 에 없다', loose.map((r) => `목록에 없음 — ${r}`));

    // ④ 맥 부품 ↔ 맥 고정표
    const pinProblems = [];
    for (const [idp, part] of Object.entries(macLock.parts)) {
      const m = manifest.parts[idp]; if (!m) continue;
      if (part.sha256 && m.sha256 !== String(part.sha256).toLowerCase()) pinProblems.push(`${idp}: sha256 이 고정표와 다르다`);
      if (String(m.version) !== String(part.version)) pinProblems.push(`${idp}: 판이 고정표와 다르다 (${m.version} ≠ ${part.version})`);
    }
    judge('맥 부품의 sha256 · 판 = 맥 고정표', pinProblems);
    const codex = macLock.parts.codex;
    if (codex?.kind === 'npm-prefix' && manifest.parts.codex?.file) {
      const inner = JSON.parse(tarRead(path.join(payload, ...manifest.parts.codex.file.split('/')), ['-xzO', './node_modules/.package-lock.json']).toString('utf8'));
      const got = inner.packages?.[`node_modules/${codex.npm}`];
      judge(`코덱스: npm 이 받은 묶음의 integrity · 판 = 고정표 (${codex.version})`, got?.integrity === codex.integrity && got?.version === codex.version ? [] : [`받은 것: ${got?.version} ${got?.integrity}`]);
    }

    // ⑤ 윈도우 묶음과 같은 것
    let winPayload = opts.payload ? path.resolve(String(opts.payload)) : null;
    if (!winPayload && opts['win-zip']) winPayload = extractWinZip(path.resolve(String(opts['win-zip'])), path.join(work, 'win'));
    if (!winPayload) skip('두 시스템 공통 부품 · 정책 · 세팅 폴더를 윈도우 묶음과 견주지 않았다(--win-zip 이나 --payload 를 주지 않음)');
    else {
      const winManifest = readJson(path.join(winPayload, 'manifest.json'));
      const neutralProblems = [];
      for (const idp of macLock.neutral) {
        if (idp === 'face') continue; // 창은 맥용 의존 묶음으로 따로 만든다(⑥)
        const w = winManifest.parts?.[idp]; const m = manifest.parts[idp];
        if (!w || !m) { neutralProblems.push(`${idp}: 한쪽 목록에 없다`); continue; }
        if (w.sha256 !== m.sha256 || w.file !== m.file) neutralProblems.push(`${idp}: 윈도우 묶음의 것과 다르다`);
      }
      judge(`공통 부품 ${macLock.neutral.length - 1}개 = 윈도우 묶음(${winManifest.package?.version ?? '?'})의 것`, neutralProblems);
      // --paired = 릴리스에 붙일 때. 같은 판의 윈도우 묶음과 짝이어야 한다(판 번호 하나 · 두 시스템의 창도 같은 판).
      if (opts.paired) {
        judge(`짝: 묶음의 판 = 윈도우 묶음의 판 (${manifest.package?.version})`, String(manifest.package?.version) === String(winManifest.package?.version) ? [] : [`윈도우 묶음은 ${winManifest.package?.version}`]);
        judge(`짝: 창의 판 = 윈도우 묶음의 창의 판 (${manifest.parts.face?.version})`, String(manifest.parts.face?.version) === String(winManifest.parts?.face?.version) ? [] : [`윈도우 묶음의 창은 ${winManifest.parts?.face?.version}`]);
      }
      const want = new Map(); const hookBlobs = new Map([...tree].filter(([p]) => p.startsWith('mac/hooks/')).map(([p, v]) => [`policy/hooks/${p.slice('mac/hooks/'.length)}`, `blob:${v}`]));
      for (const dir of ['policy', 'setup']) for (const r of walk(path.join(winPayload, dir))) {
        const rel = `${dir}/${r}`;
        if (rel === 'policy/_cosmos.ico' || (rel.startsWith('policy/hooks/') && HOOKS_REPLACED.test(rel.slice('policy/hooks/'.length)))) continue;
        want.set(rel, `sha:${sha256File(path.join(winPayload, dir, ...r.split('/')))}`);
      }
      for (const [p, v] of hookBlobs) want.set(p, v);
      // 루트 지침만은 윈도우 글 + 「맥에서 읽는 법」 절이다(build.mjs macRootAgents). 절의 글은 묶음의 mac/ 폴더 것 — 그 폴더는 위에서 커밋과 견줬다.
      try {
        const winRoot = fs.readFileSync(path.join(winPayload, 'policy', 'root-AGENTS.md'), 'utf8');
        const notes = fs.readFileSync(path.join(stage, 'mac', 'policy', 'root-AGENTS.mac.md'), 'utf8');
        want.set('policy/root-AGENTS.md', `sha:${createHash('sha256').update(Buffer.from(macRootAgents(winRoot, notes), 'utf8')).digest('hex')}`);
      } catch (e) { want.set('policy/root-AGENTS.md', `sha:(기대 값을 만들지 못함 — ${e.message})`); }
      const got = new Map();
      for (const dir of ['policy', 'setup']) for (const r of (fs.existsSync(path.join(payload, dir)) ? walk(path.join(payload, dir)) : [])) {
        const rel = `${dir}/${r}`; const abs = path.join(payload, dir, ...r.split('/'));
        got.set(rel, hookBlobs.has(rel) ? `blob:${blobOfFile(abs)}` : `sha:${sha256File(abs)}`);
      }
      judge(`정책 · 세팅 폴더 = 윈도우 묶음의 것 + 맥 판 훅 (${want.size}개 파일)`, diffMaps(want, got, 'payload'));
    }

    // ⑥ 창
    const faceFile = manifest.parts.face?.file ? path.join(payload, ...manifest.parts.face.file.split('/')) : null;
    if (!faceFile) bad('창 부품이 목록에 없다');
    else {
      const names = tarRead(faceFile, ['-tz']).toString('utf8').split(/\r?\n/).filter(Boolean);
      const pre = names.filter((n) => /^\.\/node_modules\/node-pty\/prebuilds\/[^/]+\/$/.test(n)).map((n) => n.split('/')[4]);
      judge('창: 가상 터미널 부품은 맥용(darwin-arm64)만 실렸다', pre.join() === 'darwin-arm64' && names.includes('./node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper') ? [] : [`실린 것: ${pre.join(', ') || '없음'}`]);
      judge('창: 윈도우용 실행 파일(.exe · .dll)이 없다', names.filter((n) => /\.(exe|dll)$/i.test(n)).slice(0, 20));
      if (!opts['face-dir']) skip('창의 제품 파일을 창 저장소와 견주지 않았다(--face-dir 을 주지 않음)');
      else {
        const faceDir = path.resolve(String(opts['face-dir'])); const faceRef = String(opts['face-ref'] ?? 'HEAD');
        const keep = faceProductFilter(readJson(path.join(stage, 'lock.json')).parts.face.exclude ?? []);
        const want = new Map([...treeAt(faceDir, faceRef)].filter(([p]) => keep(p)));
        const out = path.join(work, 'face'); fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out, { recursive: true });
        tarExtract(faceFile, out, { extra: ['--exclude', './node_modules'] });
        fs.rmSync(path.join(out, 'node_modules'), { recursive: true, force: true });
        const got = new Map(walk(out).map((r) => [r, blobOfFile(path.join(out, ...r.split('/')))]));
        judge(`창의 제품 파일 = 창 저장소의 ${faceRef} (${want.size}개 파일)`, diffMaps(want, got, '창'));
        const faceVersion = JSON.parse(git(faceDir, ['show', `${faceRef}:package.json`]).toString('utf8')).version;
        judge(`창의 판 = 목록 파일 (${faceVersion})`, String(manifest.parts.face.version) === String(faceVersion) ? [] : [`목록 ${manifest.parts.face.version}`]);
        const installed = JSON.parse(tarRead(faceFile, ['-xzO', './node_modules/.package-lock.json']).toString('utf8'));
        const lock = JSON.parse(git(faceDir, ['show', `${faceRef}:package-lock.json`]).toString('utf8'));
        judge(`창의 의존 묶음 ${Object.keys(installed.packages ?? {}).length}개 = 창의 잠금 파일`, compareInstalledLock(installed, lock));
      }
    }

    // ⑦ 업데이트 적용 도구
    const upFile = manifest.parts.updater?.file ? path.join(payload, ...manifest.parts.updater.file.split('/')) : null;
    if (!upFile) bad('업데이트 적용 도구가 목록에 없다');
    else {
      const upNames = tarRead(upFile, ['-tz']).toString('utf8').split(/\r?\n/).filter((n) => n && n !== './');
      const same = upNames.join() === './apply.mjs' && blobSha(tarRead(upFile, ['-xzO', './apply.mjs'])) === tree.get('updater/apply.mjs');
      judge(`업데이트 적용 도구(apply.mjs) = 저장소의 ${ref}`, same ? [] : [`실린 것: ${upNames.join(', ')}`]);
    }
  } finally {
    if (!opts.keep) fs.rmSync(work, { recursive: true, force: true });
  }
  log(`verify-bundle: status=${failed.length ? 'fail' : 'ok'} checks=${checks} failed=${failed.length} skipped=${skipped.length}`);
  return { ok: failed.length === 0, checks, failed, skipped };
}

const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
  const opts = parseArgs(process.argv.slice(2));
  if (!opts.bundle || opts.bundle === true || !fs.existsSync(String(opts.bundle))) { console.error('사용법: node mac/verify-bundle.mjs --bundle <묶음.tar.gz> [--ref <커밋>] [--win-zip <zip>] [--face-dir <창 저장소> --face-ref <커밋>]'); process.exit(2); }
  verify(opts).then((r) => process.exit(r.ok ? 0 : 1)).catch((e) => { console.error(`verify-bundle: 대조를 끝내지 못했습니다 — ${e?.message ?? e}`); process.exit(1); });
}
