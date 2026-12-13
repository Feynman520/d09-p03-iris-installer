// verify/login-probe.mjs -- 실제 PC 로그인 시험 (2.0.36, 2026-09-23)
//
// 배경: 2.0.35 를 다른 선생님 PC 에 깔 때 Claude Code 내려받기가 실패했는데 로그인 단추가 켜져 있어,
// 없는 CLI 로 로그인을 띄우고 곧장 꺼졌다 -- 사람에게는 "로그인 브라우저가 전혀 안 뜬다"로만 보였다.
// 단위 시험은 가짜 spawn 으로 돌아 "진짜로 받고 진짜로 띄우는" 길을 밟지 않았다. 이 스크립트가 매 판 밟는다:
//
//   ① 받기       임시 영혼 폴더에 lock.json 의 Claude Code 를 실제로 받는다(installClaude, 출처 1 → 2 폴백).
//   ② 로그인 띄움  startPipedLogin(창 없음) → 출력에서 로그인 주소 → netstat 으로 자동 복귀 포트 복원.
//                 판정 = redirect_uri 가 http://localhost:<포트>/callback 인가(코드 붙여넣기 주소가 아닌가).
//                 OAuth 는 끝내지 않는다(계정 0 추가) -- 주소가 잡히면 자기가 띄운 PID 하나만 끝낸다.
//   ③ CLI 없음    빈 영혼 폴더(영수증만 있음)에서 startPipedLogin 이 cli-missing 으로 던지고, startLogin 이
//                 failed/cli-missing + 안내를 기록하고, loginStatus 가 그 기록을 그대로 돌려주는가.
//   ⑥ 1년 열쇠    (2.0.66) 설치 화면의 권장 카드가 띄우는 도구(iris-auth\longkey.mjs 의 IRIS 창 세션용 길 — 계정 인자
//                 없음)를 임시 폴더에서 브라우저 없이 · 3초 한도로 띄워, 승인 주소가 이 PC 로 돌아오는 모양인가 +
//                 승인 없이는 아무것도 쓰지 않는가(폴더 전체의 SHA-256 지문). 승인 · 열쇠 교환은 하지 않는다(네트워크 0).
//
// 안전 규칙: 쓰는 곳은 _build/login-probe/ 하나뿐이며 끝나면 지운다. CLAUDE_CONFIG_DIR 은 임시 폴더를
// 가리키므로(startPipedLogin) 이 PC 의 클로드 설정·계정·중계기(3456)는 건드리지 않는다. 프로세스는 이
// 스크립트가 띄운 로그인 PID 만 PID 로 끝낸다(이름 기반 종료 없음). 모델 호출 0.
//
// Usage: node verify/login-probe.mjs        인터넷이 필요하다(약 230 MB, 이 PC 실측 16초)
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { installClaude, readLock, startLogin, loginStatus } from '../installer/lib/online.mjs';
import { startPipedLogin, pipedLoginInfo } from '../installer/lib/login.mjs';
import { writeReceipt, newReceiptV2 } from '../installer/lib/receipt.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORK = path.join(REPO, '_build', 'login-probe');
const nodeDir = path.dirname(process.execPath);
const t0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${m}`);
const results = [];
const judge = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name} -- ${detail}`); };

function freshRoot(name) {
  const root = path.join(WORK, name);
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  fs.mkdirSync(path.join(root, '_agent', 'setup'), { recursive: true });
  const tc = path.join(root, 'teamclaude-probe.json');
  fs.writeFileSync(tc, JSON.stringify({ accounts: [] }));
  return { root, tc };
}

async function probeDownloadAndLogin() {
  const { root, tc } = freshRoot('online');
  const lock = readLock({ zipRoot: REPO });
  const want = lock?.parts?.claude ?? {};
  log(`lock claude version=${want.version} bytes=${want.bytes}`);
  let last = -1;
  const got = await installClaude({
    root, nodeDir, lock, subscriptions: ['claude'], log,
    onProgress: (p) => {
      if (!p.total) return;
      const pct = Math.floor((p.done / p.total) * 4) * 25;
      if (pct !== last) { last = pct; log(`download ${p.source} ${pct}%`); }
    },
  });
  judge('① Claude Code 받기', !!got.ok, `state=${got.state} source=${got.source ?? '-'} version=${got.version ?? '-'} code=${got.code ?? '-'}`);
  if (!got.ok) return;

  let pid = null;
  try {
    startPipedLogin({ provider: 'claude', root, nodeDir, teamclaudeConfigPath: tc, log });
    pid = pipedLoginInfo('claude')?.pid ?? null;
    let info = null;
    for (let i = 0; i < 120; i++) {
      await new Promise((r) => setTimeout(r, 500));
      info = pipedLoginInfo('claude');
      if (info?.url || info?.exited) break;
    }
    const redirect = info?.url ? new URL(info.url).searchParams.get('redirect_uri') : null;
    judge('② 자동 복귀 로그인 주소', !!redirect && /^http:\/\/localhost:\d+\/callback$/.test(redirect),
      `pid=${pid} exited=${info?.exited} redirect_uri=${redirect ?? '-'}`);
  } catch (e) {
    judge('② 자동 복귀 로그인 주소', false, `startPipedLogin threw code=${e?.code} ${e?.message}`);
  } finally {
    if (pid) {
      try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); log(`ended own login pid=${pid}`); }
      catch { log(`own login pid=${pid} already gone`); }
    }
  }
}

async function probeCliMissing() {
  const { root, tc } = freshRoot('no-cli');
  // 영수증이 있어야 startLogin 이 실패를 기록한다(실제 설치에서는 앞 단계가 이미 만들어 둔다).
  writeReceipt(root, newReceiptV2({ root, name: 'login-probe', manifest: {}, createdBy: 'verify/login-probe' }));
  let code = null;
  try { startPipedLogin({ provider: 'claude', root, nodeDir, teamclaudeConfigPath: tc }); } catch (e) { code = e?.code ?? null; }
  judge('③ⓐ CLI 없으면 띄우지 않음', code === 'cli-missing', `code=${code}`);
  const s = await startLogin({ provider: 'claude', root, nodeDir, teamclaudeConfigPath: tc });
  judge('③ⓑ startLogin 안내', s?.state === 'failed' && s?.reason === 'cli-missing' && !!s?.message, `state=${s?.state} reason=${s?.reason}`);
  const st = await loginStatus({ provider: 'claude', root, teamclaudeConfigPath: tc });
  judge('③ⓒ loginStatus 가 기록 유지', st?.state === 'failed' && st?.reason === 'cli-missing', `state=${st?.state} reason=${st?.reason}`);
}

// ⑥ (2.0.66) 1년 열쇠 승인 주소의 모양 — 설치 화면의 「1년 열쇠 받기(권장)」 카드가 띄우는 꼴
//   (동봉 도구 `iris-auth\longkey.mjs` 의 IRIS 창 세션용 길 — 계정 인자 없음)을 임시 폴더에서 띄운다.
//   브라우저를 열지 않고(--no-open) 승인도 하지 않으므로 열쇠 교환 요청은 한 번도 나가지 않는다(네트워크 0 · 계정 0).
//   짧은 한도(3초)로 스스로 끝나게 하고, 그동안 찍힌 승인 주소의 모양과 "아무것도 쓰지 않았다"를 본다.
//   (번호 ④ ⑤ 는 코덱스 로그인 · 중계기 로그인 몫으로 비워 둔다 — 아직 싣지 않았다.)
// 폴더 전체의 지문 = 파일마다 (상대 경로 · 크기 · 내용 전체의 SHA-256). 내용이 한 바이트라도 바뀌면 달라진다.
function treeFingerprint(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { out.push(`${path.relative(dir, p)}/`); walk(p); } else {
        const bytes = fs.readFileSync(p);
        out.push(`${path.relative(dir, p)}:${bytes.length}:${crypto.createHash('sha256').update(bytes).digest('hex')}`);
      }
    }
  };
  walk(dir);
  return out.sort().join('\n');
}

async function probeLongKeyAddress() {
  const { root, tc } = freshRoot('longkey');
  // 이 길이 건드리면 안 되는 파일을 하나 심어 둔다(중계기 설정 모양 — 계정 줄 하나).
  fs.writeFileSync(tc, `${JSON.stringify({ proxy: { port: 1 }, accounts: [{ name: 'probe', type: 'oauth', accessToken: 'probe-a', refreshToken: 'probe-r', expiresAt: 1 }] }, null, 2)}\n`);
  const claudeDir = path.join(root, '_agent', 'claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  const tool = path.join(REPO, 'payload-src', 'tools', 'iris-auth', 'longkey.mjs');
  const env = { ...process.env, USERPROFILE: root, HOME: root, TEAMCLAUDE_CONFIG: tc, CLAUDE_CONFIG_DIR: claudeDir };
  delete env.IRIS_LONGKEY_FILE;
  const before = treeFingerprint(root);
  let out = '';
  let code = null;
  try {
    out = execFileSync(process.execPath, [tool, '--no-open', '--timeout', '3'], { env, encoding: 'utf8', timeout: 30000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    code = 0;
  } catch (e) {
    out = String(e?.stdout ?? '');
    code = e?.status ?? null;
  }
  const url = /https:\/\/claude\.ai\/oauth\/authorize\?\S+/.exec(out)?.[0] ?? null;
  let shape = false;
  let detail = 'no approval address in the output';
  if (url) {
    const u = new URL(url);
    const q = (k) => u.searchParams.get(k);
    const redirect = q('redirect_uri');
    const noSecrets = ['access_token', 'refresh_token', 'token', 'code_verifier'].every((k) => q(k) == null);
    shape = /^http:\/\/localhost:\d+\/callback$/.test(redirect ?? '') && q('response_type') === 'code'
      && q('code_challenge_method') === 'S256' && !!q('code_challenge') && !!q('state')
      && q('scope') === 'user:inference' && q('login_hint') == null && noSecrets;
    detail = `redirect_uri=${redirect ?? '-'} scope=${q('scope') ?? '-'} challenge=${q('code_challenge_method') ?? '-'} hint=${q('login_hint') == null ? 'none' : 'PRESENT'} secrets=${noSecrets ? 'none' : 'PRESENT'}`;
  }
  judge('⑥ⓐ 1년 열쇠 승인 주소의 모양', shape, detail);
  const line = out.split('\n').filter((l) => l.startsWith('RESULT ')).pop() ?? null;
  let result = null;
  try { result = line ? JSON.parse(line.slice(7)) : null; } catch { result = null; }
  const untouched = treeFingerprint(root) === before;
  judge('⑥ⓑ 승인이 없으면 아무것도 쓰지 않음',
    untouched && code === 1 && result?.ok === false && typeof result?.error === 'string',
    `exit=${code} files=${untouched ? 'unchanged' : 'CHANGED'} ok=${result?.ok ?? '-'}`);
}

const product = readLock({ zipRoot: REPO });
if (product?.package?.gateMode === 'official') {
  const { probeOfficial } = await import('./official-login-probe.mjs');
  await probeOfficial({repo:REPO, lock:product, judge});
} else try {
  await probeDownloadAndLogin();
  await probeCliMissing();
  await probeLongKeyAddress();
} finally {
  await new Promise((r) => setTimeout(r, 500));
  try { fs.rmSync(WORK, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 }); } catch (e) { log(`could not remove ${WORK}: ${e?.message}`); }
}
const bad = results.filter((r) => !r.ok).length;
console.log(bad === 0 ? `login-probe OK (${results.length}/${results.length})` : `login-probe FAIL (${results.length - bad}/${results.length})`);
setTimeout(() => process.exit(bad === 0 ? 0 : 1), 200);
