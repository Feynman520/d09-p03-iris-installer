#!/usr/bin/env node
// IRIS 맥 설치 프로그램 (Apple silicon). 실행: <묶음>/mac/install.sh 가 동봉 node 로 이 파일을 돈다.
//
//   node mac/install.mjs [--root <폴더>] [--offline] [--no-app]
//
// 윈도우 설치 프로그램과 **같은 세팅 엔진**(installer/setup/engine.mjs)의 아홉 단계를 순서대로 돈다.
// 맥에서 다른 다섯 단계(부품 풀기 · 심과 환경 · 파이썬 환경 · 실행 준비 · 마무리 검사)만 mac/stages 의 것으로 바꿔 끼운다.
// 뼈대 · 작업 폴더 · 에이전트 연결부 · 온톨로지 단계는 윈도우와 같은 코드다.
//
// 약속: 사용자 자료를 지우거나 덮어쓰지 않는다 · 같은 판을 다시 돌려도 안전하다 · 실패하면 지우지 않고 멈춘다 ·
//       로그인은 여기서 하지 않는다(설치 뒤 IRIS 창의 IRIS Gate 에서 한다).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { runSetup, STAGES, stageLabel } from '../installer/setup/engine.mjs';
import { newReceiptV2, readReceipt, writeReceipt } from '../installer/lib/receipt.mjs';
import { run as runExe } from '../lib/run.mjs';
import * as unpack from './stages/unpack.mjs';
import * as venv from './stages/venv.mjs';
import * as relay from './stages/relay.mjs';
import * as checks from './stages/checks.mjs';
import { macPathParts } from './shims.mjs';

const MAC_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUNDLE = path.dirname(MAC_DIR);

function parseArgs(argv) {
  const out = { root: null, offline: false, noApp: false, quiet: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') out.root = argv[++i];
    else if (a.startsWith('--root=')) out.root = a.slice(7);
    else if (a === '--offline') out.offline = true;
    else if (a === '--no-app') out.noApp = true;
    else if (a === '--quiet') out.quiet = true;
    else if (a === '--auto') out.auto = true; // 업데이트 적용 도구가 부른다 — 끝나면(실패해도) IRIS 앱을 다시 연다
    else if (a === '--open') out.open = true; // 한 줄 설치가 부른다 — 설치가 잘 끝났을 때만 IRIS 앱을 연다
  }
  return out;
}

/** 이 폴더의 IRIS 가 지금 돌고 있으면 그 데몬의 PID, 아니면 null. 도는 프로그램의 파일을 바꿔 끼우지 않으려고 본다. */
export function runningDaemon(root) {
  try {
    const face = path.join(root, '_agent', 'shared', 'tools', 'face');
    const pid = Number(String(fs.readFileSync(path.join(face, 'state', 'daemon.pid'), 'utf8')).replace(/\D/g, ''));
    if (!pid) return null;
    const r = spawnSync('/bin/ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' });
    return String(r.stdout || '').includes(path.join(face, 'daemon', 'server.mjs')) ? pid : null;
  } catch { return null; }
}

/** 업데이트 뒤 창을 다시 띄운다. 사용자가 창 없이 남지 않게, 설치가 실패했어도 부른다. */
function reopenApp(root, out, again = true) {
  const recorded = readReceipt(root)?.setup?.relay?.recorded?.app?.path;
  const candidates = [recorded, '/Applications/IRIS.app', path.join(os.homedir(), 'Applications', 'IRIS.app')];
  const appPath = candidates.find((p) => p && fs.existsSync(path.join(p, 'Contents', 'Resources', 'app', 'iris-app.json')));
  if (!appPath) { out('IRIS 앱을 찾지 못해 다시 열지 못했습니다.'); return false; }
  try { spawn('/usr/bin/open', [appPath], { detached: true, stdio: 'ignore' }).unref(); out(`IRIS 앱을 ${again ? '다시 ' : ''}엽니다: ${appPath}`); return true; }
  catch (e) { out(`IRIS 앱을 다시 열지 못했습니다: ${e?.message ?? e}`); return false; }
}

const readJson = (file) => { const s = fs.readFileSync(file, 'utf8'); return JSON.parse(s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s); };

/** 윈도우 고정표의 공통 부품 + 맥 고정표의 맥 부품을 한 표로 합친다(묶음의 목록 파일이 있으면 그 값이 우선). */
export function mergedLock(winLock, macLock, manifest) {
  const parts = {};
  for (const idp of macLock.neutral ?? []) if (winLock.parts?.[idp]) parts[idp] = { ...winLock.parts[idp] };
  for (const [idp, part] of Object.entries(macLock.parts ?? {})) parts[idp] = { ...part };
  for (const [idp, part] of Object.entries(manifest?.parts ?? {})) parts[idp] = { ...(parts[idp] ?? {}), ...part };
  return { ...winLock, package: { ...(winLock.package ?? {}), ...(macLock.package ?? {}) }, parts };
}

export async function main(argv = process.argv.slice(2), { out = console.log } = {}) {
  const args = parseArgs(argv);
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    out(`이 설치 프로그램은 애플 실리콘(M 칩) 맥용입니다. 지금 컴퓨터: ${process.platform} ${process.arch}`);
    return 2;
  }
  const root = path.resolve(args.root ?? process.env.IRIS_INSTALL_ROOT ?? path.join(os.homedir(), 'IRIS'));
  const home = os.homedir();
  if (root === home || root === '/' || !root.startsWith('/')) { out(`설치 폴더로 쓸 수 없는 자리입니다: ${root}`); return 2; }

  const payloadDir = path.join(BUNDLE, 'payload');
  const winLock = readJson(path.join(BUNDLE, 'lock.json'));
  const macLock = readJson(path.join(MAC_DIR, 'lock.json'));
  const manifest = fs.existsSync(path.join(payloadDir, 'manifest.json')) ? readJson(path.join(payloadDir, 'manifest.json')) : null;
  const lock = mergedLock(winLock, macLock, manifest);
  const fullManifest = { ...(manifest ?? {}), package: { name: 'IRIS', license: 'MIT', ...(manifest?.package ?? {}), version: manifest?.package?.version ?? winLock.package?.version ?? null }, parts: lock.parts };

  fs.mkdirSync(root, { recursive: true });
  const name = path.basename(root);
  let receipt = readReceipt(root);
  const already = receipt?.macInstall?.version === fullManifest.package.version && receipt?.macInstall?.fingerprint === (manifest?.contentFingerprint ?? null);
  if (!already && runningDaemon(root)) {
    out('IRIS 가 실행 중입니다. IRIS 를 끝낸 뒤(창의 전원 단추 또는 Cmd+Q) 같은 명령을 다시 실행해 주세요.');
    out('실행 중인 프로그램의 파일은 바꾸지 않았습니다.');
    return 4;
  }
  if (!receipt) { receipt = newReceiptV2({ root, name, manifest: fullManifest, createdBy: 'mac-installer' }); receipt.platform = 'darwin-arm64'; writeReceipt(root, receipt); }
  else { receipt.package = { ...(receipt.package ?? {}), version: fullManifest.package.version, built: fullManifest.built ?? receipt.package?.built ?? null }; receipt.platform = 'darwin-arm64'; }
  // 새 판을 얹을 때는 모든 단계를 다시 돈다(단계마다 이미 있는 것은 스스로 건너뛴다). 같은 판에서 실패 뒤 다시 돌릴 때만 끝난 단계를 건너뛴다.
  const sameRun = receipt.macInstall?.version === fullManifest.package.version && receipt.macInstall?.fingerprint === (manifest?.contentFingerprint ?? null);
  if (!sameRun) { receipt.setup = {}; }
  receipt.macInstall = { version: fullManifest.package.version, fingerprint: manifest?.contentFingerprint ?? null, at: new Date().toISOString() };
  writeReceipt(root, receipt);

  const basePath = ['/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':');
  const env = { ...process.env, PATH: [...macPathParts(root), basePath].join(':'), LANG: process.env.LANG || 'ko_KR.UTF-8', IRIS_ROOT: root };
  delete env.CLAUDE_CONFIG_DIR; delete env.CODEX_HOME;
  if (args.noApp) env.IRIS_INSTALLER_NO_APP = '1';

  const ctx = {
    root, name, payloadDir, manifest: fullManifest, lock, receipt, macDir: MAC_DIR,
    decisions: { interview: true }, choice: { subscriptions: [], leadAgent: 'claude' },
    env, run: runExe, offline: args.offline,
    log: args.quiet ? () => {} : (line) => { if (/^\[(engine|checks)\]/.test(line)) out(`  ${line}`); },
    progress: (sub) => { if (sub?.text && !args.quiet) out(`    · ${sub.text}`); },
  };
  out(`IRIS ${fullManifest.package.version ?? ''} 을(를) 설치합니다 → ${root}`);
  const result = await runSetup(ctx, {
    modules: { unpack, env: { runEnv: unpack.runEnv }, venv, relay, checks },
    onStage: (e) => { if (e.status === 'running' && !e.sub) out(`[${STAGES.indexOf(e.id) + 1}/${STAGES.length}] ${stageLabel(e.id)}`); },
  });
  if (!result.ok) {
    out('');
    out(`설치가 멈췄습니다: ${result.failed?.message ?? '알 수 없는 오류'} (${result.failed?.code ?? ''})`);
    out(`자세한 기록: ${path.join(root, '_agent', 'setup', 'setup.log')}`);
    out('만든 것은 지우지 않았습니다. 원인을 고친 뒤 같은 명령을 다시 실행하면 멈춘 단계부터 이어 갑니다.');
    if (args.auto) reopenApp(root, out);
    return 1;
  }
  const app = result.stages?.relay?.recorded?.app ?? readReceipt(root)?.setup?.relay?.recorded?.app;
  out('');
  out('설치가 끝났습니다.');
  if (app?.path && app.status !== 'foreign' && app.status !== 'skipped') out(`IRIS 앱: ${app.path}`);
  for (const p of result.pending ?? []) out(`  나중에 준비되는 기능: ${p.capability} — ${p.reason}`);
  // 지우는 방법을 설치 폴더 안에 둔다(묶음은 임시 폴더라 설치 뒤 사라진다).
  try {
    const dst = path.join(root, '_agent', 'setup', 'uninstall.sh');
    fs.copyFileSync(path.join(MAC_DIR, 'uninstall.sh'), dst);
    fs.chmodSync(dst, 0o755);
    out(`지우는 방법: sh "${dst}"`);
  } catch (e) { out(`지우기 스크립트를 놓지 못했습니다: ${e?.message ?? e}`); }
  if (args.auto || args.open) reopenApp(root, out, args.auto === true);
  return 0;
}

// 맥의 임시 폴더(/var/folders/…)는 /private/var 로 이어진 길이라, 받은 경로와 실제 경로의 글자가 다르다 — 실제 경로끼리 견준다.
// (글자로만 견주면 한 줄 설치에서 이 파일이 아무 일도 하지 않고 조용히 끝난다 — 2026-12-16 맥미니 실측.)
const realOf = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
if (process.argv[1] && realOf(process.argv[1]) === realOf(fileURLToPath(import.meta.url))) {
  main().then((code) => process.exit(code), (e) => { console.error(e?.stack ?? String(e)); process.exit(1); });
}
