// IRIS Doctor — 창 안 치료(2026-12-04 사용자 결정: "치료 과정이 Doctor 창 안에서 · 까만 터미널 창 없이 · 안 되는 점을 적어서도 치료").
// IRIS 창의 Doctor 화면에서 「치료하기」를 누르면 이 파일의 일이 돈다. 하는 일은 터미널 차림표의 [1] 치료와 같다(lib\treat\flow.mjs 의 treat 을 그대로 부른다).
//
// 얼개 — 창은 Doctor 를 "짧게 끝나는 자식"으로만 부르는데, 치료는 원인 찾기 10분 · 방법 하나 20분까지 걸린다(lib\connect.mjs 와 같은 틀):
//   treat start            짧은 명령. 적어 준 증상(표준 입력 — 명령 줄에 싣지 않는다)을 받아 두고 **일꾼**(treat run)을 떼어 띄운 뒤 JSON 한 줄로 끝난다.
//   treat run              일꾼(안쪽 전용). 살펴보기 → 원인 찾기 → 계획을 적어 두고 답을 기다림 → 고치기 → 결과. 걸음마다 상태 파일에 적는다.
//   treat status           짧은 명령. 상태 파일을 읽어 JSON 한 줄로.
//   treat answer <yes|no>  짧은 명령. 계획 화면의 「치료 시작」 · 「그만두기」 — 표시 파일을 놓는다(일꾼이 0.5초마다 본다).
//   treat stop             짧은 명령. 「그만두기」(원인 찾는 중) · 「멈추기」(고치는 중).
//
// 지킬 것:
//   · 「치료 시작」 답이 오기 전에는 아무것도 바꾸지 않는다(원인 찾기는 읽기만). 계획을 보여 주고 15분 동안 답이 없으면 그만둔다.
//   · 「멈추기」 = 치료의 안전 멈춤과 같은 길: 새 변경을 시작하지 않고, 돌고 있던 에이전트 실행은 우리가 띄운 그 프로세스만 끝낸 뒤
//     다시 살펴봐서 나빠졌으면 그 변경을 되돌린다(flow.mjs — stopRequested).
//   · 상태 파일 · 이 명령들의 답에 싣는 글(계획 · 결과)은 **열쇠 · 이메일 모양을 가리고 길이를 자른 것**뿐이다. 진료 기록의 자리(경로) · 계정 이름 · 프로그램이 낸 글은 싣지 않는다.
//     그 글은 화면에 보이기 위한 것이다 — 부르는 쪽(IRIS 창의 데몬)은 로그 · 기록 · 밖으로 보내는 것에 싣지 않는다.
//   · 사용자가 적은 증상은 가린 뒤에만 에이전트에게 주고(agent.mjs), 그 치료의 진료 기록에만 남긴다. 장부에는 "적었는가"만. 받아 둔 파일은 일꾼이 읽자마자 지운다.
//   · 한 번에 하나: 일 잠금(treat-job.lock)을 쥔 일꾼만 상태 파일을 쓴다. 터미널의 치료 · 창 안 계정 연결이 도는 동안에는 시작하지 않는다.
//   · 창이 닫혀도 · IRIS 가 꺼져도 일꾼은 끝까지 간다(떼어 띄움). 일꾼도 터미널과 같은 보호 장치(자기 파일 지킴이 · 배포본 지문)를 건다.
//   · 사용자가 누른 길이므로 장부에 남긴다(치료를 시작했으면 flow 가 시작 · 끝을, 시작하지 않고 끝났으면 여기서 한 줄).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { doctorPaths, ensureHome, writeAtomic, readJsonFile } from './home.mjs';
import { acquireFileLock, fileLockLive, TREAT_LOCK_ABANDON_MS } from './lock.mjs';
import { linkStatus, TREAT_JOB_ABANDON_MS } from './link.mjs';
import { connectPaths, JOB_ABANDON_MS as CONNECT_ABANDON_MS } from './connect.mjs';
import { runInChild } from './deadline.mjs';
import { clean } from './report.mjs';
import { plainText, plainOf } from './plain.mjs';
import { makeGuard, checkShipped } from './integrity.mjs';
import { pickServices } from './session.mjs';
import { treat as defaultTreat, MAX_AGENT_RUNS } from './treat/flow.mjs';
import { note, saveCheckup } from './journal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

// 상태 낱말(닫힌 목록): idle 한 적 없음 · starting 일꾼이 일을 잡음 · finding 살펴보고 원인을 찾는 중 · asking 계획을 보여 주고 답을 기다림
//                      · treating 고치는 중 · done 끝남(결과 있음) · failed 끝내지 못함 · cancelled 시작하지 않고 그만둠
export const STATES = ['idle', 'starting', 'finding', 'asking', 'treating', 'done', 'failed', 'cancelled'];
const ACTIVE = new Set(['starting', 'finding', 'asking', 'treating']);
// 까닭 낱말(닫힌 목록 — 화면이 이 낱말로 말을 고른다)
export const WHYS = ['busy', 'updating', 'connecting', 'no-report', 'no-root', 'no-home', 'no-record', 'interrupted', 'guard', 'timeout', 'failed'];
export const RESULTS = ['resolved', 'improved', 'unresolved', 'nothing'];
export const ITEM_OUTCOMES = ['resolved', 'improved', 'unverified', 'unresolved', 'rolled-back', 'conflict', 'skipped', 'not-started'];
const ITEM_STATES = ['wait', 'run', 'done'];
const AGENTS = ['claude', 'codex'];
const CERT = ['confirmed', 'likely', 'unknown'];
const HUMAN_STATES = ['todo', 'cleared', 'unknown'];

export const ASK_MS = 15 * 60_000;   // 계획을 보여 주고 답을 기다리는 한도
export const SYMPTOM_MAX = 300;      // 적어 준 증상의 길이
const TOUCH_MS = 15_000;
const DIAG_MS = 90_000;
const JOB_ID = /^[0-9]{10,16}-[0-9a-f]{12}$/;
const KEY = /^(?:post:)?[a-z0-9][a-z0-9:._-]{0,47}$/i;

const iso = (t) => new Date(t).toISOString();
const pidAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = (v) => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);
const secs = (from, now, max = 86400 * 365) => (from === null ? null : Math.max(0, Math.min(max, Math.floor((now - from) / 1000))));

export function treatPaths(root) {
  const home = doctorPaths(root).home;
  return { state: path.join(home, 'treat-job.json'), lock: path.join(home, 'treat-job.lock'), answer: path.join(home, 'treat-job.answer'), stop: path.join(home, 'treat-job.stop'), symptom: path.join(home, 'treat-job.symptom') };
}

/** 적어 준 증상을 한 줄 · 300자로 다듬는다(가림은 에이전트에게 줄 때 · 기록할 때 한다). 글이 없으면 null. */
export function tidySymptom(v) {
  if (typeof v !== 'string') return null;
  const s = v.replace(/\p{Cc}+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, SYMPTOM_MAX);
  return s || null;
}

// ── 글과 모양: 밖으로 나가는 것은 모두 이 함수들을 거친다(일꾼이 적을 때 한 번 · 읽어서 답할 때 한 번 더 — 상태 파일이 손을 탔어도 정해 둔 모양만 나간다)
const HOME_RE = (() => { try { const h = os.homedir(); return h && h.length > 3 ? new RegExp(h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi') : null; } catch { return null; } })();
/** 치료의 글 한 토막 → 창에 보일 글: 한 줄로 · 열쇠와 이메일 모양 가림 · 사용자 폴더 자리 가림 · 창의 말로 · 길이 자름 */
export function pubText(v, max = 240) {
  if (typeof v !== 'string') return '';
  let s = v.replace(/\s+/g, ' ').trim();
  if (HOME_RE) s = s.replace(HOME_RE, '(사용자 폴더)');
  return plainText(clean(s)).slice(0, max);
}
const txt = (v, max) => (typeof v === 'string' ? v.replace(/\p{Cc}+/gu, ' ').trim().slice(0, max) : '');
const list = (a, n, max) => (Array.isArray(a) ? a.map((x) => txt(x, max)).filter(Boolean).slice(0, n) : []);

function shapePlan(p) {
  if (!p || typeof p !== 'object') return null;
  const items = (Array.isArray(p.items) ? p.items : []).slice(0, 6).map((x) => ({
    key: typeof x?.key === 'string' && KEY.test(x.key) ? x.key : null, kind: x?.kind === 'agent' ? 'agent' : 'rx', agent: AGENTS.includes(x?.agent) ? x.agent : null,
    title: txt(x?.title, 80), cause: txt(x?.cause, 240), certainty: CERT.includes(x?.certainty) ? x.certainty : 'unknown',
    does: list(x?.does, 6, 200), alt: list(x?.alt, 3, 160), impact: txt(x?.impact, 200), ends: x?.ends === true,
  })).filter((x) => x.key && x.title);
  if (!items.length) return null;
  return { items, human: list(p.human, 6, 120), notes: list(p.notes, 6, 240), max: MAX_AGENT_RUNS };
}
function shapeItems(a, now) {
  return (Array.isArray(a) ? a : []).slice(0, 10).map((x) => {
    const state = ITEM_STATES.includes(x?.state) ? x.state : 'wait';
    return {
      key: typeof x?.key === 'string' && KEY.test(x.key) ? x.key : null, title: txt(x?.title, 80), state,
      outcome: state === 'done' && ITEM_OUTCOMES.includes(x?.outcome) ? x.outcome : null, note: state === 'done' ? txt(x?.note, 240) : '', did: state === 'done' ? list(x?.did, 6, 160) : [],
      attempt: Number.isInteger(x?.attempt) && x.attempt > 0 && x.attempt <= 20 ? x.attempt : null, max: Number.isInteger(x?.max) && x.max > 0 && x.max <= 20 ? x.max : null,
      agent: AGENTS.includes(x?.agent) ? x.agent : null, at: stamp(x?.at) === null ? null : x.at,
      since: state === 'run' ? secs(stamp(x?.at), now, 86400) : null,
    };
  }).filter((x) => x.key && x.title);
}
function shapeResult(r) {
  if (!r || typeof r !== 'object' || !RESULTS.includes(r.outcome)) return null;
  return {
    outcome: r.outcome, halted: r.halted === 'stopped' || r.halted === 'safety' ? r.halted : null,
    items: (Array.isArray(r.items) ? r.items : []).slice(0, 10).map((x) => ({ key: typeof x?.key === 'string' && KEY.test(x.key) ? x.key : null, title: txt(x?.title, 80), outcome: ITEM_OUTCOMES.includes(x?.outcome) ? x.outcome : null, note: txt(x?.note, 240), did: list(x?.did, 6, 160) })).filter((x) => x.key && x.title && x.outcome),
    pending: list(r.pending, 6, 80),
    still: (Array.isArray(r.still) ? r.still : []).slice(0, 8).map((x) => ({ name: txt(x?.name, 40), say: txt(x?.say, 120) })).filter((x) => x.name),
    stale: r.stale === true,
    human: (Array.isArray(r.human) ? r.human : []).slice(0, 6).map((x) => ({ title: txt(x?.title, 120), guide: txt(x?.guide, 300), state: HUMAN_STATES.includes(x?.state) ? x.state : 'todo' })).filter((x) => x.title),
    notes: list(r.notes, 6, 240),
  };
}

/** 상태 파일을 읽어 정해 둔 모양으로만 돌려준다(안쪽용 — 일 번호 포함). 없거나 깨졌으면 idle. */
function readRaw(root, { now = Date.now(), isAlive = pidAlive } = {}) {
  const idle = { id: null, state: 'idle', agent: null, left: null, since: null, plan: null, items: [], result: null, why: null, stopping: false, symptom: false, at: null, age: null };
  if (!root) return idle;
  const tp = treatPaths(root);
  const j = readJsonFile(tp.state);
  if (!j || typeof j !== 'object' || !STATES.includes(j.state) || j.state === 'idle' || typeof j.id !== 'string' || !JOB_ID.test(j.id)) return idle;
  let state = j.state, why = WHYS.includes(j.why) ? j.why : null;
  if (ACTIVE.has(state)) {
    // 진행 중이라고 적혀 있는데 그 일꾼의 일 잠금이 살아 있지 않으면 = 도중에 끊긴 것(PC 가 꺼졌거나 일꾼이 죽음)
    const lock = readJsonFile(tp.lock);
    const live = !!lock && lock.job === j.id && fileLockLive(tp.lock, { now, isAlive, abandonMs: TREAT_JOB_ABANDON_MS });
    if (!live) { state = 'failed'; why = 'interrupted'; }
  }
  if (state === 'failed' && !why) why = 'failed';
  if (state === 'cancelled') why = why === 'timeout' ? 'timeout' : null;
  if (state !== 'failed' && state !== 'cancelled') why = null;
  const at = stamp(j.at), phaseAt = stamp(j.phaseAt), dl = state === 'asking' ? stamp(j.deadline) : null;
  const result = state === 'done' ? shapeResult(j.result) : null;
  if (state === 'done' && !result) { state = 'failed'; why = 'failed'; }
  const showPlan = state === 'asking' || state === 'treating' || state === 'done';
  return {
    id: j.id, state, agent: AGENTS.includes(j.agent) ? j.agent : null,
    left: dl === null ? null : Math.max(0, Math.min(ASK_MS / 1000, Math.ceil((dl - now) / 1000))),
    since: state === 'finding' || state === 'treating' ? secs(phaseAt, now, 86400) : null,
    plan: showPlan ? shapePlan(j.plan) : null,
    items: state === 'treating' ? shapeItems(j.items, now).map(({ at: _at, ...x }) => x) : [],
    result, why, stopping: ACTIVE.has(state) && j.stopping === true, symptom: j.symptom === true,
    at: at === null ? null : iso(at), age: secs(at, now),
  };
}

/**
 * 창이 읽는 상태(JSON 한 줄의 내용). 일 번호 · 프로세스 번호 · 진료 기록의 자리 · 계정 이름 · 열쇠 없음.
 * → { v:1, state, agent, left, since, plan, items, result, why, stopping, symptom, at, age }
 *   left = 답을 기다리는 한도까지 남은 초(asking 일 때만) · since = 그 걸음을 시작한 뒤 지난 초(finding · treating) · age = 그 상태가 적힌 뒤 지난 초
 */
export function readTreat(root, o = {}) {
  const { id: _id, ...pub } = readRaw(root, o);
  return { v: 1, ...pub };
}

/**
 * `treat start` — 읽기만으로 가릴 수 있는 것을 먼저 가리고, 증상을 받아 두고, 일꾼을 떼어 띄운 뒤 일을 잡은 것을 본다.
 * → { v:1, ok:true, state } | { v:1, ok:false, why }   why: busy(다른 치료가 진행 중) · connecting(계정 연결이 진행 중) · failed
 */
export async function startTreat({ root, symptom = null, now = Date.now(), entry, spawnFn = spawn, waitMs = 8000, env = process.env, isAlive = pidAlive }) {
  const no = (why) => ({ v: 1, ok: false, why });
  if (!root || !entry) return no('failed');
  const tp = treatPaths(root), home = doctorPaths(root).home;
  if (fileLockLive(tp.lock, { now, isAlive, abandonMs: TREAT_JOB_ABANDON_MS }) || fileLockLive(path.join(home, 'treat.lock'), { now, isAlive, abandonMs: TREAT_LOCK_ABANDON_MS })) return no('busy');
  if (fileLockLive(connectPaths(root).lock, { now, isAlive, abandonMs: CONNECT_ABANDON_MS })) return no('connecting');
  const id = `${now}-${crypto.randomBytes(6).toString('hex')}`;
  const sx = tidySymptom(symptom);
  const dropSymptom = () => { try { const j = readJsonFile(tp.symptom); if (!j || j.id === id) fs.rmSync(tp.symptom, { force: true }); } catch {} };
  try { if (sx) { ensureHome(root); writeAtomic(tp.symptom, JSON.stringify({ id, text: sx })); } else fs.rmSync(tp.symptom, { force: true }); } catch { return no('failed'); }
  let exited = null, child;
  try {
    // 떼어 띄운다(detached): 이 명령이 끝나도 · 부른 창이 닫혀도 일꾼은 끝까지 간다. 창 없이 · 입출력 없이(부른 쪽의 통로를 쥐지 않는다). 증상은 명령 줄에 싣지 않는다.
    child = spawnFn(process.execPath, [entry, 'treat', 'run', '--job', id], { detached: true, windowsHide: true, stdio: 'ignore', shell: false, env: { ...env, IRIS_ROOT: root } });
    child.on?.('error', () => { exited = -1; });
    child.on?.('exit', (code) => { exited = Number.isInteger(code) ? code : -1; });
    child.unref?.();
  } catch { dropSymptom(); return no('failed'); }
  const until = Date.now() + waitMs;
  for (;;) {
    const cur = readRaw(root, { isAlive });
    if (cur.id === id) return { v: 1, ok: true, state: cur.state };
    if (exited !== null) { dropSymptom(); return no(exited === 3 ? 'busy' : 'failed'); } // 일꾼이 상태를 한 번도 적지 못하고 끝남(3 = 다른 일이 그 사이 잡음)
    if (Date.now() >= until) return { v: 1, ok: true, state: 'starting' }; // 아직 뜨는 중(느린 PC) — 창은 status 로 이어 본다
    await sleep(100);
  }
}

/**
 * `treat answer <yes|no>` · `treat stop` — 표시 파일을 놓는다(내용 = 그 일의 번호). → { v:1, ok }
 *   yes · no = 계획을 보여 주고 답을 기다릴 때만 / stop = 진행 중일 때만
 */
export function signalTreat({ root, what, now = Date.now(), isAlive = pidAlive }) {
  if (!root || !['yes', 'no', 'stop'].includes(what)) return { v: 1, ok: false };
  const cur = readRaw(root, { now, isAlive });
  if (!cur.id || !ACTIVE.has(cur.state)) return { v: 1, ok: false };
  const tp = treatPaths(root);
  try {
    if (what === 'stop') writeAtomic(tp.stop, cur.id);
    else { if (cur.state !== 'asking') return { v: 1, ok: false }; writeAtomic(tp.answer, `${cur.id} ${what}`); }
    return { v: 1, ok: true };
  } catch { return { v: 1, ok: false }; }
}

const defaultDiagnose = (ctx) => runInChild(path.join(HERE, 'worker.mjs'), { offline: false, root: ctx?.root || null, only: null }, DIAG_MS);
const updateInProgress = (root) => { try { return !!root && fs.existsSync(path.join(root, '_agent', 'setup', 'agent-update.lock')); } catch { return false; } };

/**
 * 일꾼 — 치료 한 번을 끝까지 한다. → { code, state, why }   code: 0 끝남(결과 있음) · 1 실패 · 그만둠 · 3 다른 일이 진행 중이라 시작하지 않음
 * (시험은 diagnoseFn · statusFn · deps.agent 에 가짜를 넣는다 — 실제 에이전트 호출 · 실제 치료를 하지 않는다.)
 */
export async function runTreatJob({ root, ctx, id, clock = () => Date.now(), tickMs = 500, askMs = ASK_MS, pid = process.pid, treatFn = defaultTreat, diagnoseFn = defaultDiagnose, statusFn = null, guard = null, shippedCheck = checkShipped, deps = {}, list = undefined }) {
  if (!root || !JOB_ID.test(String(id))) return { code: 1, state: 'failed', why: 'failed' };
  const tp = treatPaths(root);
  try { ensureHome(root); } catch { return { code: 1, state: 'failed', why: 'no-home' }; }
  const lock = acquireFileLock(tp.lock, { now: clock(), pid, abandonMs: TREAT_JOB_ABANDON_MS, extra: { job: id } });
  if (!lock.ok) return { code: 3, state: 'failed', why: 'busy' };
  const drop = (file) => { try { fs.rmSync(file, { force: true }); } catch {} };
  /** 표시 파일을 읽고 치운다. 이 일의 것이면 번호 뒤의 글('' 포함), 아니면 null */
  const take = (file) => { let t = null; try { t = fs.readFileSync(file, 'utf8').trim(); } catch { return null; } drop(file); return t === id ? '' : t.startsWith(`${id} `) ? t.slice(id.length + 1).trim() : null; };
  drop(tp.answer); drop(tp.stop); // 지난 일의 표시가 남아 있으면 치운다
  // 받아 둔 증상(이 일의 것만) — 읽자마자 지운다
  let symptom = null;
  try { const j = readJsonFile(tp.symptom); if (j && j.id === id) symptom = tidySymptom(j.text); } catch {}
  drop(tp.symptom);

  const st = { state: 'starting', agent: null, plan: null, items: [], result: null, why: null, deadline: null, stopping: false, phaseAt: iso(clock()) };
  const base = { v: 1, id, pid, startedAt: iso(clock()), symptom: !!symptom };
  const put = () => { try { writeAtomic(tp.state, JSON.stringify({ ...base, at: iso(clock()), ...st })); } catch {} };
  const phase = (s) => { if (st.state !== s) { st.state = s; st.phaseAt = iso(clock()); } };
  put();

  let answer = null, stopFlag = false, timedOut = false, lastTouch = clock(), end = null;
  const tick = setInterval(() => {
    if (clock() - lastTouch >= TOUCH_MS) { lastTouch = clock(); lock.touch(lastTouch); }
    const a = take(tp.answer); if (a !== null && st.state === 'asking' && answer === null) answer = a === 'yes' ? 'yes' : 'no';
    if (take(tp.stop) !== null && !stopFlag) { stopFlag = true; st.stopping = true; put(); }
  }, tickMs);

  const P = (v, max) => pubText(v, max);
  const on = (ev) => {
    if (!ev || typeof ev !== 'object') return;
    if (ev.type === 'finding') { phase('finding'); if (AGENTS.includes(ev.agent)) st.agent = ev.agent; }
    else if (ev.type === 'plan') {
      st.plan = shapePlan({ items: (ev.items || []).map((x) => ({ ...x, title: P(x.title, 80), cause: P(x.cause, 240), does: (x.does || []).map((d) => P(d, 200)), alt: (x.alt || []).map((d) => P(d, 160)), impact: P(x.impact, 200) })), human: (ev.human || []).map((h) => P(h, 120)), notes: (ev.notes || []).map((n) => P(n, 240)) });
    } else if (ev.type === 'treating') { phase('treating'); st.items = (ev.items || []).map((x) => ({ key: x.key, title: P(x.title, 80), state: 'wait' })); }
    else if (ev.type === 'item') {
      let it = st.items.find((x) => x.key === ev.key);
      if (!it) { it = { key: ev.key, title: P(ev.title, 80), state: 'wait' }; st.items.push(it); }
      if (ev.state === 'run') Object.assign(it, { state: 'run', at: iso(clock()), attempt: ev.attempt ?? null, max: ev.max ?? null, agent: ev.agent ?? null });
      else if (ev.state === 'done') Object.assign(it, { state: 'done', outcome: ev.outcome, note: P(ev.note, 240), did: (ev.did || []).map((d) => P(d, 160)) });
    } else if (ev.type === 'result') {
      st.result = shapeResult({
        outcome: ev.outcome, halted: ev.halted, stale: ev.stale,
        items: (ev.items || []).map((x) => ({ key: x.key, title: P(x.title, 80), outcome: x.outcome, note: P(x.note, 240), did: (x.did || []).map((d) => P(d, 160)) })),
        pending: (ev.pending || []).map((t) => P(t, 80)),
        still: (ev.still || []).map((f) => { let p = {}; try { p = plainOf(f); } catch {} return { name: P(p.name || f?.title || '', 40), say: P(p.say || f?.summary || '', 120) }; }),
        human: (ev.human || []).map((h) => ({ title: P(h.title, 120), guide: P(h.guide, 300), state: h.state })),
      });
    } else if (ev.type === 'end') end = ev;
    else return;
    put();
  };
  // 계획을 보여 주고 답을 기다린다(치료가 더하는 물음은 이것 하나 — 증상은 시작하기 전에 받았다). 「치료 시작」만 'y'.
  const ask = async () => {
    if (stopFlag || !st.plan) return '';
    phase('asking'); const deadline = clock() + askMs; st.deadline = iso(deadline); put();
    for (;;) {
      if (answer !== null || stopFlag) break;
      if (clock() >= deadline) { timedOut = true; break; }
      await sleep(Math.min(tickMs, 250));
    }
    st.deadline = null;
    if (answer === 'yes' && !stopFlag) { phase('treating'); put(); return 'y'; }
    put();
    return '';
  };

  let g = guard;
  try { g = g || makeGuard({ dir: path.dirname(HERE), updating: () => updateInProgress(root) }); } catch { g = { check: () => ({ ok: true }), tripped: false }; }
  const rediagnose = async () => {
    let r = null; try { r = await diagnoseFn(ctx); } catch {}
    const ok = !!(r?.ok && r.value && Array.isArray(r.value.findings));
    if (ok) saveCheckup({ root, report: r.value, from: 'treat', now: clock() }); else note({ root, kind: 'checkup-failed', from: 'treat', now: clock() });
    return ok ? r.value : null;
  };

  let fin = { state: 'failed', why: 'failed' }, out = null;
  try {
    let shipped = { known: false }; try { shipped = shippedCheck(path.dirname(HERE)); } catch {}
    if (shipped.known && !shipped.ok) fin = { state: 'failed', why: 'guard' }; // Doctor 의 프로그램 파일이 배포본과 다르다 — 터미널과 같이, 치료를 시작하지 않는다
    else {
      let status = null; try { status = statusFn ? statusFn() : linkStatus({ root, now: clock() }); } catch {}
      out = await treatFn({
        ctx, diag: { state: 'idle', report: null }, say: () => {}, ask, rediagnose, now: clock, deps, ...(list ? { list } : {}),
        status: status || {}, pickServices: status ? pickServices : () => [],
        afterAgent: () => { try { g.check(); } catch {} }, guardTripped: () => !!g.tripped,
        on, symptom, askSymptom: false, stopRequested: () => stopFlag, via: 'window',
      });
      const o = end?.outcome ?? out?.outcome;
      if (st.result) fin = { state: 'done', why: null };
      else if (o === 'declined') fin = { state: 'cancelled', why: timedOut ? 'timeout' : null };
      else if (o === 'nothing') {
        st.result = shapeResult({ outcome: 'nothing', notes: (end?.notes || []).map((n) => P(n, 240)), human: (end?.human || []).map((h) => ({ title: P(h.title, 120), guide: P(h.guide, 300), state: h.state })) });
        fin = st.result ? { state: 'done', why: null } : { state: 'failed', why: 'failed' };
      } else fin = { state: 'failed', why: WHYS.includes(end?.why) ? end.why : o === 'busy' ? 'busy' : o === 'no-report' ? 'no-report' : g.tripped ? 'guard' : 'failed' };
    }
  } catch { fin = { state: 'failed', why: 'interrupted' }; }
  clearInterval(tick);
  // 여기는 치료 잠금을 푼 뒤다(treat 이 스스로 푼다) — 끝 상태를 적고, 치료를 시작하지 않고 끝났으면 장부에 한 줄 남기고, 일 잠금을 푼다
  st.state = fin.state; st.why = fin.why; st.deadline = null; st.stopping = false; st.phaseAt = iso(clock());
  if (fin.state !== 'done') st.result = null;
  put();
  const started = !!(out?.caseId || end?.caseId || st.result?.items?.length);
  if (!started) note({ root, kind: 'treat-end', from: 'window', what: 'window', now: clock(), outcome: fin.state === 'cancelled' ? 'declined' : fin.state === 'done' ? 'nothing' : 'not-started', ...(fin.state !== 'done' && fin.why ? { why: fin.why } : {}), ...(symptom ? { symptom: true } : {}) });
  drop(tp.answer); drop(tp.stop);
  lock.release();
  return { code: fin.state === 'done' ? 0 : 1, state: fin.state, why: fin.why };
}
