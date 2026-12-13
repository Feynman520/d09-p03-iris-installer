// IRIS Doctor — 창 안 계정 연결(2026-12-04 사용자 결정: "까만 터미널 창 없이 · 누르면 바로 브라우저로").
// IRIS 창의 Doctor 화면에서 「연결하기 · 다시 연결 · 바꾸기 · 확인하기」를 누르면 이 파일의 일이 돈다.
//
// 얼개 — 창은 Doctor 를 "짧게 끝나는 자식"으로만 부른다는 약속을 지키면서, 15분까지 걸리는 브라우저 승인을 기다려야 한다:
//   connect start <서비스>   짧은 명령. **일꾼**(connect run)을 떼어 띄우고(detached — 창의 프로세스 묶음 밖), 일꾼이 일을 잡은 것을 본 뒤 JSON 한 줄로 끝난다.
//   connect run              일꾼(안쪽 전용). 로그인 프로그램을 **창 없이** 띄우고(브라우저는 그 프로그램이 스스로 연다) → 실제 연결 확인 → 연결. 진행 상태를 파일에 적는다.
//   connect status           짧은 명령. 상태 파일을 읽어 JSON 한 줄로.
//   connect cancel · reopen  짧은 명령. 표시 파일을 놓는다 — 일꾼이 0.5초마다 본다.
//
// 지킬 것:
//   · 상태 파일 · 표시 파일 · 이 명령들의 답에는 **열쇠 · 계정 이름 · 로그인 주소 · 프로그램이 낸 글을 싣지 않는다**(상태 낱말 · 까닭 낱말 · 시각뿐).
//     로그인 프로그램이 낸 글은 이 프로세스의 메모리에서 버린다. 「브라우저 다시 열기」도 주소를 붙잡아 두지 않고 로그인 걸음을 제자리에서 다시 시작한다.
//   · 연결을 바꾸는 차례는 터미널의 것과 같다(lib/commands.mjs): 새 연결은 후보로 받고 → 실제 확인에 성공한 그 후보만 바꿔 낀다. 실패 · 취소면 옛 연결 그대로.
//   · 한 번에 하나만: 일 잠금(connect.lock)을 쥔 일꾼만 상태 파일을 쓴다. 연결을 읽고 쓰는 일은 연결 잠금(withLinkLock) 안에서 한다.
//     끝 상태는 **연결 잠금을 푼 뒤에** 적는다 — 창이 「연결됨」을 보고 곧바로 요약(link summary)을 읽어도 "바쁨"이 아니게.
//   · 끝내는 것은 우리가 띄운 그 프로세스뿐이다(번호로 — lib/launch.mjs 의 control.stop).
//   · 사용자가 누른 길이므로 장부에 한 줄 남긴다(성공 · 실패 · 까닭 낱말만).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { doctorPaths, ensureHome, writeAtomic, readJsonFile } from './home.mjs';
import { acquireFileLock, fileLockLive } from './lock.mjs';
import { stageClaudeFromIris, commitClaude, discardClaude, prepareCodexHome, stageCodexHome, commitCodex, discardCodex, codexLoggedIn, readCard, recordProbe, withLinkLock, keyPrint, treatingNow, irisKeyUsable } from './link.mjs';
import { probeOnce } from './commands.mjs';
import { officialMode,newProfile,selected,remember,loginArgs } from './official.mjs';
import { runAgent } from './launch.mjs';
import { note } from './journal.mjs';

export const SERVICES = ['claude', 'codex'];
export const MODES = ['link', 'verify'];
// 상태 낱말(닫힌 목록): idle 한 적 없음 · starting 일꾼이 일을 잡음 · waiting 브라우저 승인을 기다림 · verifying 실제 연결을 확인하는 중 · linked · failed · cancelled
export const STATES = ['idle', 'starting', 'waiting', 'verifying', 'linked', 'failed', 'cancelled'];
const ACTIVE = new Set(['starting', 'waiting', 'verifying']);
// 까닭 낱말(닫힌 목록 — 화면이 이 낱말로 말을 고른다. 여기 없는 낱말은 밖으로 나가지 않는다)
export const WHYS = [
  'timeout', 'no-login', 'no-program', 'blocked',                                  // 로그인 걸음
  'probe-timeout', 'probe-auth', 'probe-limit', 'probe-network', 'probe-failed',   // 실제 연결 확인
  'busy', 'treating', 'stuck', 'swap-failed', 'interrupted', 'failed',             // 겹침 · 바꿔 끼기 · 끊김
  'no-iris-key', 'expired', 'not-subscription-key', 'expiry-unknown', 'no-card',   // 시작하기 전에 가려지는 것
];
const KEY_WHY = new Set(['no-iris-key', 'expired', 'not-subscription-key', 'expiry-unknown']);
const PROBE_WHY = { timeout: 'probe-timeout', auth: 'probe-auth', limit: 'probe-limit', network: 'probe-network', spawn: 'no-program', unknown: 'probe-failed' };

export const LOGIN_MS = 15 * 60_000;      // 브라우저 승인을 기다리는 한도(터미널의 코덱스 로그인과 같다)
export const JOB_ABANDON_MS = 5 * 60_000; // 일 잠금: 소식(15초마다 새로 적음)이 5분 넘게 없으면 버려진 것
const TOUCH_MS = 15_000;
const JOB_ID = /^[0-9]{10,16}-[0-9a-f]{12}$/;

const iso = (t) => new Date(t).toISOString();
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function connectPaths(root) {
  const home = doctorPaths(root).home;
  return { state: path.join(home, 'connect.json'), lock: path.join(home, 'connect.lock'), cancel: path.join(home, 'connect.cancel'), reopen: path.join(home, 'connect.reopen') };
}

/** 상태 파일을 읽어 정해 둔 모양으로만 돌려준다(안쪽용 — 일 번호 포함). 없거나 깨졌으면 idle. */
function readRaw(root, { now = Date.now(), isAlive = pidAlive } = {}) {
  const idle = { id: null, state: 'idle', service: null, mode: null, why: null, left: null, at: null, age: null };
  if (!root) return idle;
  const cp = connectPaths(root);
  const j = readJsonFile(cp.state);
  if (!j || typeof j !== 'object' || !STATES.includes(j.state) || j.state === 'idle' || !SERVICES.includes(j.service) || typeof j.id !== 'string' || !JOB_ID.test(j.id)) return idle;
  let state = j.state, why = WHYS.includes(j.why) ? j.why : null;
  const at = typeof j.at === 'string' && Number.isFinite(Date.parse(j.at)) ? Date.parse(j.at) : null;
  if (ACTIVE.has(state)) {
    // 진행 중이라고 적혀 있는데 그 일꾼의 일 잠금이 살아 있지 않으면 = 도중에 끊긴 것(PC 가 꺼졌거나 일꾼이 죽음)
    const lock = readJsonFile(cp.lock);
    const live = !!lock && lock.job === j.id && fileLockLive(cp.lock, { now, isAlive, abandonMs: JOB_ABANDON_MS });
    if (!live) { state = 'failed'; why = 'interrupted'; }
  }
  if (state === 'failed' && !why) why = 'failed';
  if (state !== 'failed') why = null;
  const dl = state === 'waiting' && typeof j.deadline === 'string' ? Date.parse(j.deadline) : NaN;
  const left = Number.isFinite(dl) ? Math.max(0, Math.min(LOGIN_MS / 1000, Math.ceil((dl - now) / 1000))) : null;
  const age = at === null ? null : Math.max(0, Math.min(86400 * 365, Math.floor((now - at) / 1000)));
  return { id: j.id, state, service: j.service, mode: MODES.includes(j.mode) ? j.mode : 'link', why, left, at: at === null ? null : iso(at), age };
}

/**
 * 창이 읽는 상태(JSON 한 줄의 내용). 계정 이름 · 열쇠 · 주소 · 일 번호 · 프로세스 번호 없음.
 * → { v:1, state, service, mode, why, left, at, age }   left = 승인 한도까지 남은 초(waiting 일 때만) · age = 그 상태가 적힌 뒤 지난 초
 */
export function readState(root, o = {}) {
  const { id: _id, ...pub } = readRaw(root, o);
  return { v: 1, ...pub };
}

const fail = (why) => ({ state: 'failed', why: WHYS.includes(why) ? why : 'failed' });
const LINKED = { state: 'linked' };
const CANCELLED = { state: 'cancelled' };
const probeWhy = (p) => (p?.blocked ? 'blocked' : PROBE_WHY[p?.kind] || 'probe-failed');

/**
 * `connect start` — 일꾼을 띄우기 전에 읽기만으로 가릴 수 있는 것을 먼저 가리고(그때는 아무것도 쓰지 않는다), 일꾼을 떼어 띄운 뒤 일을 잡은 것을 본다.
 * → { v:1, ok:true, state, service } | { v:1, ok:false, why }
 *   why: busy(다른 연결이 진행 중) · treating(치료 중) · no-iris-key · expired · not-subscription-key · expiry-unknown(클로드 — IRIS 1년 열쇠가 없거나 못 씀)
 *        · no-card(확인만 하려는데 연결이 없음) · failed
 */
export async function startJob({ root, ctx, service, mode = 'link', now = Date.now(), entry, spawnFn = spawn, waitMs = 8000, env = process.env, isAlive = pidAlive }) {
  const no = (why) => ({ v: 1, ok: false, why });
  if (!root || !SERVICES.includes(service) || !MODES.includes(mode) || !entry) return no('failed');
  const cp = connectPaths(root), paths = doctorPaths(root);
  if (treatingNow(root, now)) return no('treating');
  if (fileLockLive(cp.lock, { now, isAlive, abandonMs: JOB_ABANDON_MS })) return no('busy');
  if(officialMode(root)){
    if(mode==='verify'&&!selected(root,service))return no('no-card');
  }else if (mode === 'verify') {
    const card = readCard(root, service);
    if (!card || (service === 'claude' ? !card.token : !codexLoggedIn(paths.codexHome))) return no('no-card');
  } else if (service === 'claude') {
    const k = irisKeyUsable(ctx?.claudeDir, now);
    if (!k.ok) return no(KEY_WHY.has(k.why) ? k.why : 'failed');
  }
  const id = `${now}-${crypto.randomBytes(6).toString('hex')}`;
  let exited = null, child;
  try {
    // 떼어 띄운다(detached): 이 명령이 끝나도 · 부른 창이 닫혀도 일꾼은 승인을 마저 기다린다. 창 없이 · 입출력 없이(부른 쪽의 통로를 쥐지 않는다).
    child = spawnFn(process.execPath, [entry, 'connect', 'run', '--job', id, '--service', service, '--mode', mode], { detached: true, windowsHide: true, stdio: 'ignore', shell: false, env: { ...env, IRIS_ROOT: root } });
    child.on?.('error', () => { exited = -1; });
    child.on?.('exit', (code) => { exited = Number.isInteger(code) ? code : -1; });
    child.unref?.();
  } catch { return no('failed'); }
  const until = Date.now() + waitMs;
  for (;;) {
    const cur = readRaw(root, { isAlive });
    if (cur.id === id) return { v: 1, ok: true, state: cur.state, service };
    if (exited !== null) return no(exited === 3 ? 'busy' : 'failed'); // 일꾼이 상태를 한 번도 적지 못하고 끝남(3 = 다른 연결이 그 사이 일을 잡음)
    if (Date.now() >= until) return { v: 1, ok: true, state: 'starting', service }; // 아직 뜨는 중(느린 PC) — 창은 status 로 이어 본다
    await sleep(100);
  }
}

/** `connect cancel` · `connect reopen` — 진행 중인 일이 있을 때만 표시 파일을 놓는다(내용 = 그 일의 번호). → { v:1, ok } */
export function signalJob({ root, what, now = Date.now(), isAlive = pidAlive }) {
  if (!root || (what !== 'cancel' && what !== 'reopen')) return { v: 1, ok: false };
  const cur = readRaw(root, { now, isAlive });
  if (!cur.id || !ACTIVE.has(cur.state)) return { v: 1, ok: false };
  if (what === 'reopen' && cur.state !== 'waiting') return { v: 1, ok: false }; // 다시 열 브라우저가 있는 것은 승인을 기다릴 때뿐
  try { writeAtomic(connectPaths(root)[what], cur.id); return { v: 1, ok: true }; } catch { return { v: 1, ok: false }; }
}

/**
 * 일꾼 — 일 하나를 끝까지 한다. → { code, state, why }   code: 0 연결됨 · 1 실패 · 취소 · 3 다른 연결이 진행 중이라 시작하지 않음
 * (시험은 run 에 가짜를 넣는다 — 실제 로그인 · 실제 확인 호출을 하지 않는다.)
 */
export async function runJob({ root, ctx, id, service, mode = 'link', clock = () => Date.now(), run = runAgent, baseEnv = undefined, tickMs = 500, loginMs = LOGIN_MS, pid = process.pid }) {
  if (!root || !SERVICES.includes(service) || !MODES.includes(mode) || !JOB_ID.test(String(id))) return { code: 1, ...fail('failed') };
  const cp = connectPaths(root);
  let paths;
  try { paths = ensureHome(root); } catch { return { code: 1, ...fail('failed') }; }
  const lock = acquireFileLock(cp.lock, { now: clock(), pid, abandonMs: JOB_ABANDON_MS, extra: { job: id } });
  if (!lock.ok) return { code: 3, ...fail('busy') };
  const base = { v: 1, id, service, mode, pid, startedAt: iso(clock()) };
  const put = (state, extra = {}) => { try { writeAtomic(cp.state, JSON.stringify({ ...base, at: iso(clock()), state, why: null, deadline: null, ...extra })); } catch {} };
  const drop = (file) => { try { fs.rmSync(file, { force: true }); } catch {} };
  const mine = (file) => { let t = null; try { t = fs.readFileSync(file, 'utf8').trim(); } catch { return false; } drop(file); return t === id; };
  drop(cp.cancel); drop(cp.reopen); // 지난 일의 표시가 남아 있으면 치운다
  put('starting');

  let phase = 'starting', control = {}, cancelled = false, wantReopen = false, lastTouch = clock();
  const tick = setInterval(() => {
    if (clock() - lastTouch >= TOUCH_MS) { lastTouch = clock(); lock.touch(lastTouch); }
    if (mine(cp.cancel)) cancelled = true;
    if (mine(cp.reopen) && phase === 'waiting') wantReopen = true;
    // 띄우는 준비가 끝나기 전에는 control.stop 이 아직 없다 — 생길 때까지 틱마다 다시 해 본다(이미 끝내는 중이면 false 가 돌아올 뿐이다)
    if (cancelled && (phase === 'waiting' || phase === 'verifying')) control.stop?.('cancel');
    else if (wantReopen && phase === 'waiting' && control.stop?.('reopen')) wantReopen = false;
  }, tickMs);
  const extra = baseEnv ? { baseEnv } : {};
  const toolsDir = ctx?.layout === 'installed' ? ctx.toolsDir : null;
  const check = async (o) => { phase = 'verifying'; control = {}; put('verifying'); return probeOnce({ root, ctx, now: clock(), run, control, ...extra, ...o }); };

  // 있는 연결을 실제로 한 번 확인만 한다(「확인하기」)
  const verify = async () => {
    const card = readCard(root, service);
    if (!card || (service === 'claude' ? !card.token : !codexLoggedIn(paths.codexHome))) return fail('no-card');
    const p = await check({ kind: service, card });
    if (cancelled) return CANCELLED;
    if (p.blocked) return fail('blocked');
    recordProbe({ root, kind: service, ok: !!p.ok, now: clock() });
    return p.ok ? LINKED : fail(probeWhy(p));
  };

  // 클로드 = IRIS 1년 열쇠의 사본. 처음이거나 같은 열쇠면 곧바로 카드, 다른 열쇠면 후보 → 확인에 성공한 그 열쇠만 바꿔 낀다.
  const manualLink=async()=>{
    const kind=service;
    let card=selected(root,kind);
    if(mode==='link'){
      const deadline=clock()+loginMs;
      for(;;){
        if(cancelled)return CANCELLED;
        if(clock()>=deadline)return fail('timeout');
        const profileId=newProfile(root,kind);
        phase='waiting';control={};
        put(phase,{deadline:iso(deadline)});
        const lr=await run({kind,root,toolsDir,profileId,purpose:'login',args:loginArgs(kind),capture:true,
          timeoutMs:Math.max(1,deadline-clock()),now:clock(),control,...extra});
        phase='between';
        if(cancelled||lr.stopped==='cancel')return CANCELLED;
        if(lr.stopped==='reopen'&&!lr.alive)continue;
        if(lr.blocked)return fail('blocked');
        if(lr.code!==0)return fail(lr.timeout?'timeout':lr.error?'no-program':'no-login');
        card={id:profileId};break;
      }
    }
    if(!card)return fail('no-card');
    const p=await check({kind,card});
    if(cancelled || mine(cp.cancel))return CANCELLED;
    if(p.ok||mode==='verify')remember({root,kind,id:card.id,ok:!!p.ok,account:p.account,now:clock(),write:writeAtomic,activate:mode==='link'});
    return p.ok?LINKED:fail(probeWhy(p));
  };
  const claudeLink = async () => {
    const s = stageClaudeFromIris({ root, claudeDir: ctx?.claudeDir, now: clock() });
    if (!s.ok) return fail(KEY_WHY.has(s.why) ? s.why : 'failed');
    const card = readCard(root, 'claude', { staged: s.staged });
    if (!card) { if (s.staged) discardClaude({ root }); return fail('failed'); }
    const p = await check({ kind: 'claude', card });
    if (cancelled) { if (s.staged) discardClaude({ root }); return CANCELLED; }
    if (!s.staged) {
      if (p.blocked) return fail('blocked');
      recordProbe({ root, kind: 'claude', ok: !!p.ok, now: clock() });
      return p.ok ? LINKED : fail(probeWhy(p));
    }
    if (p.ok && commitClaude({ root, now: clock(), expect: keyPrint(card.token) })) return LINKED;
    discardClaude({ root });
    return fail(p.ok ? 'swap-failed' : probeWhy(p));
  };

  // 코덱스 = Doctor 전용 로그인(브라우저에서 사용자가 승인). 이미 연결이 있으면 후보 폴더에 받고, 확인에 성공한 뒤에만 폴더째 바꿔 낀다.
  const codexLink = async () => {
    const p0 = prepareCodexHome({ root, now: clock() });
    const staged = codexLoggedIn(p0.codexHome);
    const next = staged ? stageCodexHome({ root, now: clock() }) : null;
    const target = next || p0.codexHome;
    const dir = next ? { codexHomeDir: next } : {};
    const deadline = clock() + loginMs;
    let lr = { timeout: true };
    for (;;) {
      const left = deadline - clock();
      if (cancelled) break;
      if (left <= 0) { lr = { ...lr, timeout: true }; break; }
      phase = 'waiting'; control = {};
      put('waiting', { deadline: iso(deadline) });
      // 창 없이 띄운다(capture) — 브라우저는 로그인 프로그램이 스스로 연다. 그 프로그램이 낸 글(로그인 주소가 들어 있다)은 받아서 버린다.
      lr = await run({ kind: 'codex', root, toolsDir, args: ['login'], capture: true, timeoutMs: left, now: clock(), ...dir, purpose: 'login', control, ...extra });
      lr = { blocked: lr?.blocked || null, timeout: !!lr?.timeout, error: !!lr?.error, stopped: lr?.stopped || null, alive: !!lr?.alive };
      // 「브라우저 다시 열기」 = 주소를 붙잡아 두지 않고 로그인 걸음을 제자리에서 다시 시작한다(같은 폴더 · 남은 시간). 끝내지 못한 프로그램이 살아 있으면 하나 더 띄우지 않는다.
      if (lr.stopped === 'reopen' && !cancelled && !lr.alive && !codexLoggedIn(target)) continue;
      break;
    }
    phase = 'between';
    if (lr.blocked) { if (next) discardCodex({ root, next }); return fail('blocked'); }
    if (cancelled) { if (next && !lr.alive) discardCodex({ root, next }); return CANCELLED; } // 후보만 버린다(처음 연결이면 버릴 옛 연결이 없다)
    if (!codexLoggedIn(target)) {
      if (next && !lr.alive) discardCodex({ root, next });
      return fail(lr.timeout ? 'timeout' : lr.error ? 'no-program' : lr.stopped ? 'failed' : 'no-login');
    }
    const p = await check({ kind: 'codex', card: null, ...dir });
    if (cancelled) { if (next && !p.alive) discardCodex({ root, next }); return CANCELLED; }
    if (!staged) {
      // 처음 연결: 로그인은 남기고, 확인 결과만 카드에 적는다
      if (p.blocked) return fail('blocked');
      recordProbe({ root, kind: 'codex', ok: !!p.ok, now: clock() });
      return p.ok ? LINKED : fail(probeWhy(p));
    }
    let swapped = false, swapError = false;
    if (p.ok) { try { swapped = commitCodex({ root, next, now: clock(), verified: true }); } catch { swapError = true; } }
    if (swapped) return LINKED;
    if (swapError) return fail('swap-failed'); // 되돌렸거나 쪽지가 남았다 — 후보는 건드리지 않는다(다음 실행의 복구가 쪽지를 보고 정리한다)
    if (!p.alive) discardCodex({ root, next });
    return fail(p.ok ? 'swap-failed' : probeWhy(p));
  };

  let end = fail('failed');
  try {
    if (treatingNow(root, clock())) end = fail('treating');
    else {
      const r = await withLinkLock(root, ({ recovered }) => {
        if (service === 'codex' && recovered === 'failed') return fail('stuck'); // 끊긴 바꿔 끼기를 아직 정리하지 못함 — 코덱스 폴더를 건드리지 않는다
        if(officialMode(root))return manualLink();
        return mode === 'verify' ? verify() : service === 'claude' ? claudeLink() : codexLink();
      }, { now: clock(), pid, refuseIf: () => treatingNow(root, clock()) });
      end = r?.busy ? fail(treatingNow(root, clock()) ? 'treating' : 'busy') : STATES.includes(r?.state) ? r : fail('failed');
    }
  } catch { end = fail('failed'); }
  clearInterval(tick);
  // 여기는 연결 잠금을 푼 뒤다 — 끝 상태를 적고, 장부에 한 줄 남기고, 일 잠금을 푼다
  put(end.state, { why: end.state === 'failed' ? end.why : null });
  note({ root, kind: mode === 'verify' ? 'probe' : 'link', now: clock(), from: 'window', service, what: mode === 'verify' ? 'verify' : 'connect', ok: end.state === 'linked', ...(end.state === 'failed' ? { why: end.why } : end.state === 'cancelled' ? { why: 'cancelled' } : {}) });
  drop(cp.cancel); drop(cp.reopen);
  lock.release();
  return { code: end.state === 'linked' ? 0 : 1, state: end.state, why: end.state === 'failed' ? end.why : null };
}
