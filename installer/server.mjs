#!/usr/bin/env node
// IRIS installer local server (v2). Launched by installer/bootstrap.ps1 as:
//   node server.mjs --zip-root "<zipRoot>" --port 3460 --node-dir "<nodeDir>"
//                   [--resume] [--auto] [--no-user-env]
// node:http only, no dependencies, ESM. 127.0.0.1 only.
//
// State machine (docs/설치기-API-v2.md -- the contract this file and
// installer/ui/index.html both implement, neither one alone):
//   precheck -> locate -> choice -> structure -> summary -> setup -> online -> done
// plus two flag-only steps: `auto` (the updater's part swap) and
// `reinstall-required` (an --auto run over a 1.x receipt).
//
// Division of labour: this server asks the questions, keeps the answers and
// mirrors progress. It does NOT install anything itself -- the offline work is
// `installer/setup/engine.mjs` (T13~T18) and the online work is
// `installer/lib/online.mjs` (T19), both reached through the thin adapters in
// lib/adapters/ so a missing module answers `E-NOT-IMPLEMENTED` instead of
// stopping the server from booting.
//
// Korean here is only what the screen shows verbatim (`message` fields);
// everything else -- logs, codes, comments -- stays ASCII. The product name of
// the relay is never written in a user-facing message (설계-v2 7절).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  initialState, loadState, saveState, normalizeState, isSamePackage,
  initialSetup, markSetupStage, setupPercent,
} from './lib/state.mjs';
import { precheck as defaultPrecheck } from './lib/precheck.mjs';
import { validateSoulName } from './lib/soulname.mjs';
import {
  validateNodes, buildDecisions, writeDecisions, readDecisions, decisionsPath,
} from './lib/structure-rules.mjs';
import {
  readReceipt, writeReceipt, newReceiptV2, ensureV2Fields, setPrecheck,
  isLegacyReceipt, setupAllDone, onlineDone, markStep as markReceiptStep,
  backupLegacyReceipt, SETUP_STAGE_IDS,
} from './lib/receipt.mjs';
import { createSetupRunner } from './lib/adapters/setup-runner.mjs';
import { createOnlineRunner } from './lib/adapters/online-runner.mjs';
// 2.0.66 「1년 열쇠 받기(권장)」 카드의 화면 글(순수 함수). 프로그램을 띄우는 쪽은 다른 온라인 일처럼 onlineRunner 로 부른다.
import { longKeyMessage } from './lib/longkey.mjs';
import { installedMode, cancelOfficialLogins, checkGateUpgrade } from './lib/official-gate.mjs';
// Update mode only (POST /api/auto). The v1 `install()` is deliberately NOT
// imported any more: an update runs the SAME v2 engine the wizard runs, with
// the stages an update can change reset to `pending` first (lib/update-plan).
import { planUpdateReset, applyUpdateReset } from './lib/update-plan.mjs';
import { relaunchFace as defaultRelaunchFace, finish as defaultFinish } from './lib/handoff.mjs';
import { run as defaultRun } from '../lib/run.mjs';
import { listHolders, stopHolders } from './lib/holders.mjs';
import { trustSystemRoots } from './lib/systemca.mjs';
import { buildReportPayload, sendReport, saveReportCopy } from './lib/report-send.mjs';
import { prepareDoctorAccounts, doctorPrepareLine } from './lib/doctor-prepare.mjs';
import { agyLock } from './lib/agylock.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BODY_LIMIT = 1024 * 1024; // 1 MB

// ---------------------------------------------------------------------------
// small http helpers
// ---------------------------------------------------------------------------
function writeHeaders(res, status, extra = {}) {
  res.writeHead(status, { 'Cache-Control': 'no-store', ...extra });
}

function sendJson(res, status, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  writeHeaders(res, status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

// Rejects with statusCode 413 once `limit` is exceeded, but does NOT destroy
// the request/socket itself -- that is the caller's job, and only *after*
// the 413 JSON response has been written and flushed (see withBody). Doing
// it here raced the response write against the socket teardown and produced
// a client-side ECONNRESET instead of the coded 413.
function readJsonBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let overLimit = false;
    const chunks = [];
    req.on('data', (chunk) => {
      if (overLimit) return; // already rejected; drop without buffering
      size += chunk.length;
      if (size > limit) {
        overLimit = true;
        chunks.length = 0; // release what we had buffered so far
        reject(Object.assign(new Error('payload too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (overLimit) return; // already settled above
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw.trim()) { resolve({}); return; }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('invalid json'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// local-origin guard
// ---------------------------------------------------------------------------
// The installer server binds 127.0.0.1 only, but "local" is not "safe": any
// page the person happens to have open in the same browser can POST to
// http://127.0.0.1:3460/api/... (drive-by CSRF). Two cheap checks close it:
//   1. Origin: a present Origin that is not this very server is rejected. An
//      absent Origin is allowed on purpose -- same-origin GETs, EventSource,
//      bootstrap.ps1's health probe and verify/static.mjs's smoke check all
//      send none.
//   2. Content-Type: application/json cannot be produced by a plain <form>
//      post, so requiring it on every /api POST forces any cross-site attempt
//      into a preflight, which check 1 then refuses.
export function allowedOrigins(port) {
  return [`http://127.0.0.1:${port}`, `http://localhost:${port}`];
}

export function checkApiRequest(req, port) {
  const origin = req.headers?.origin;
  if (origin && !allowedOrigins(port).includes(origin)) {
    return { ok: false, status: 403, reason: 'bad_origin' };
  }
  if (req.method === 'POST') {
    const ct = req.headers?.['content-type'] ?? '';
    if (!ct.toLowerCase().startsWith('application/json')) {
      return { ok: false, status: 415, reason: 'unsupported_media_type' };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// static files -- an allow-list of exactly three, nothing else
// ---------------------------------------------------------------------------
// v2 replaces the old "serve anything under ui/" handler with a fixed table.
// The wizard is one page plus one module plus one data file, so a table is
// both simpler and strictly safer: no path can be built that reaches
// bootstrap.ps1 or the payload, whatever a URL encodes.
const STATIC_FILES = new Map([
  ['/', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/index.html', { file: 'index.html', type: 'text/html; charset=utf-8' }],
  ['/structure.mjs', { file: 'structure.mjs', type: 'text/javascript; charset=utf-8' }],
  ['/presets.json', { file: 'presets.json', type: 'application/json; charset=utf-8' }],
]);

function serveStatic(uiDir, pathname, res) {
  const entry = STATIC_FILES.get(pathname);
  if (!entry) {
    sendJson(res, 404, { ok: false, reason: 'not_found' });
    return;
  }
  fs.readFile(path.join(uiDir, entry.file), (err, data) => {
    if (err) {
      sendJson(res, 404, { ok: false, reason: 'not_found' });
      return;
    }
    writeHeaders(res, 200, { 'Content-Type': entry.type, 'Content-Length': data.length });
    res.end(data);
  });
}

// ---------------------------------------------------------------------------
// zip-side readers
// ---------------------------------------------------------------------------
function readPayloadManifest(zipRoot) {
  try {
    return JSON.parse(fs.readFileSync(path.join(zipRoot, 'payload', 'manifest.json'), 'utf8'));
  } catch {
    return null;
  }
}

function readPackageVersion(zipRoot) {
  return readPayloadManifest(zipRoot)?.package?.version ?? 'unknown';
}

// lock.json is a build-time artifact that also travels in the zip next to
// installer/. Fall back to the repo copy when running from a git checkout.
function readLock(zipRoot) {
  const candidates = [
    zipRoot ? path.join(zipRoot, 'lock.json') : null,
    path.resolve(HERE, '..', 'lock.json'),
  ].filter(Boolean);
  for (const p of candidates) {
    try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { /* try next */ }
  }
  return null;
}

// ---------------------------------------------------------------------------
// soul detection
// ---------------------------------------------------------------------------
// docs/설치기-API-v2.md `soul.mode`:
//   empty        없거나 빈 폴더                  -> 그냥 설치
//   iris         v2 영수증이 있는 IRIS           -> 이어하기/고치기
//   iris-legacy  1.x 영수증 또는 soul-state.json -> 자료 보존 이어 설치 (S09)
//   foreign      IRIS 표시가 없는데 비어 있지 않음 -> 막음
// Read-only: this never creates the folder, so probing the developer PC's real
// C:\IRIS changes nothing.
//
// Top-level names only IRIS (or this installer) ever creates. They matter for
// the "foreign" verdict: as soon as the location is confirmed the installer
// starts logging to <root>\_agent\setup\installer.log, so a run that stops
// right after that leaves a folder whose ONLY content is our own bookkeeping --
// and the next run must not then refuse its own log as someone else's files.
// Judging "foreign" on names that are not ours, rather than on "not empty",
// is what makes a second run of an interrupted install possible.
const IRIS_OWNED_ENTRIES = new Set([
  '_agent', '_ontology', '_trash', '_cleanup', '_document-templates', '_backup',
  'soul-state.json', 'AGENTS.md', 'CLAUDE.md', '_cosmos.ico', 'desktop.ini',
]);

export function detectSoulMode(root, { fsFn = fs, readReceiptFn = readReceipt } = {}) {
  let entries;
  try {
    entries = fsFn.readdirSync(root);
  } catch {
    return 'empty'; // does not exist (or is not a readable directory)
  }
  if (entries.length === 0) return 'empty';
  const receipt = readReceiptFn(root);
  if (receipt) return isLegacyReceipt(receipt) ? 'iris-legacy' : 'iris';
  if (entries.includes('soul-state.json')) return 'iris-legacy';
  if (entries.every((e) => IRIS_OWNED_ENTRIES.has(e))) return 'empty';
  return 'foreign';
}

const SOUL_MESSAGE = {
  empty: '설치할 자리가 비어 있습니다. 이대로 진행합니다.',
  iris: '이미 IRIS가 설치된 폴더입니다. 기존 자료는 그대로 두고 이어서 진행합니다.',
  'iris-legacy': '예전 판 IRIS 폴더입니다. 안에 있는 자료는 건드리지 않고 새 부품과 지침만 놓습니다.',
  foreign: '이 폴더에 IRIS가 아닌 자료가 있습니다. 그 자료를 다른 곳으로 옮긴 뒤 「다시 확인」을 눌러 주세요.',
};

// ---------------------------------------------------------------------------
// re-run verdict (docs/설치기-API-v2.md "재실행·모드")
// ---------------------------------------------------------------------------
// 영수증이 있으면: setup 전부 done + online 미완 -> online / 전부 done -> done
// / 중간까지 갔으면 -> setup. 영수증이 없고 decisions.json 만 있으면 -> summary.
// `--resume` (Face 「설치 이어하기」) forces this verdict over any saved state.
export function resumeVerdict(root, { readReceiptFn = readReceipt, fsFn = fs } = {}) {
  if (!root) return null;
  const receipt = readReceiptFn(root);
  if (receipt && !isLegacyReceipt(receipt)) {
    if (setupAllDone(receipt)) {
      return onlineDone(receipt)
        ? { step: 'done', reason: 'all-done' }
        : { step: 'online', reason: 'setup-done' };
    }
    const started = SETUP_STAGE_IDS.some((id) => {
      const s = receipt.setup?.[id]?.status;
      return s && s !== 'pending';
    });
    if (started) return { step: 'setup', reason: 'setup-partial' };
  }
  if (readDecisions(root, { fs: fsFn })) return { step: 'summary', reason: 'decisions-only' };
  return null;
}

// 2026-09-17 실제 사용자 실측: 2.0.0 이 venv 에서 멈춘 PC 에 2.0.1 을 돌리자 재실행 판정이
// 'setup' 으로 곧장 갔는데, 새 판의 상태는 비어 있어(error 없음·running 아님) 화면이
// 「진행중」 배지만 단 채 아무 단추도 없이 서 버렸다. 영수증이 기억하는 **실패한 단계**를
// 새 상태의 error 로 옮겨 적으면 화면이 "…에서 멈췄습니다 / 다시 시도"를 보여 준다.
export function resumeSetupError(receipt) {
  if (!receipt || isLegacyReceipt(receipt)) return null;
  for (const id of SETUP_STAGE_IDS) {
    const s = receipt.setup?.[id];
    if (s && s.status === 'failed') {
      return {
        stage: id,
        error: { id, code: s.code ?? 'E-RESUME', message: s.message ?? s.detail ?? '이전 실행이 이 단계에서 멈췄습니다. 「다시 시도」를 누르면 여기서부터 이어서 합니다.' },
      };
    }
  }
  return null;
}

// --no-user-env / IRIS_INSTALLER_NO_USER_ENV=1: a userpath implementation that
// records what the install *would* have written to HKCU\Environment and writes
// nothing. Exists for rehearsals on a machine that is already a working IRIS
// soul -- a live install there would repoint CLAUDE_CONFIG_DIR / CODEX_HOME /
// ANTHROPIC_BASE_URL and the user Path at the rehearsal folder.
export function recordingUserpath(record = []) {
  return {
    record,
    recording: true,
    skippedReason: 'no-user-env',
    addUserPath: async (dir) => {
      record.push({ op: 'addUserPath', dir });
      return { changed: false, before: '', after: '', recorded: true };
    },
    removeUserPath: async (dir) => {
      record.push({ op: 'removeUserPath', dir });
      return { changed: false, before: '', after: '', recorded: true };
    },
    setUserEnv: async (name, value) => {
      record.push({ op: 'setUserEnv', name, value });
      return { changed: false, previous: null, recorded: true };
    },
    removeUserEnv: async (name) => {
      record.push({ op: 'removeUserEnv', name });
      return { changed: false, previous: null, recorded: true };
    },
    readUserEnv: async () => ({ exists: false, type: null, value: null }),
  };
}

function withBody(handler) {
  return async (req, res, url) => {
    let body;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = err.statusCode ?? 400;
      if (status === 413) {
        // The client may still be streaming the rest of an oversized body.
        // Write the JSON response (with Connection: close so the socket is not
        // reused for a request we never fully read) and only destroy the
        // request stream once that response has actually been flushed.
        sendJson(res, 413, { ok: false, reason: 'bad_request' }, { Connection: 'close' });
        res.on('finish', () => { req.destroy(); });
      } else {
        sendJson(res, status, { ok: false, reason: 'bad_request' });
      }
      return;
    }
    await handler(body, req, res, url);
  };
}

// ---------------------------------------------------------------------------
// server
// ---------------------------------------------------------------------------

export function startServer({
  port = 3460,
  zipRoot,
  nodeDir,
  stateFile,
  onQuit,
  // v2 seams (all injectable so tests never write under C:\ or spawn anything)
  precheckFn = defaultPrecheck,
  setupRunner = createSetupRunner(),
  onlineRunner = createOnlineRunner(),
  readReceiptFn = readReceipt,
  writeReceiptFn = writeReceipt,
  runFn = defaultRun,
  // 설치 폴더에서 도는 우리 프로그램 찾기·멈추기(lib/holders.mjs). 시험은 가짜를 넣는다.
  holdersFn = { list: (root) => listHolders(root, { run: runFn }), stop: (root, hs) => stopHolders(root, hs, { run: runFn }) },
  openFaceFn,
  // update-mode (POST /api/auto) seams. The install itself is `setupRunner`
  // (the same v2 engine as the wizard) -- there is no v1 install seam any more.
  // IRIS_INSTALLER_NO_FACE_RELAUNCH=1: 업데이트 뒤 IRIS 창을 되살리지 않는다 — verify/upgrade.mjs 가 연습용
  // 루트(C:\IRIS-upg)에서 쓰는 손잡이. 진짜 설치에서는 쓰지 않는다(창이 안 돌아온다).
  relaunchFaceFn = process.env.IRIS_INSTALLER_NO_FACE_RELAUNCH === '1'
    ? (() => ({ ok: false, reason: 'IRIS_INSTALLER_NO_FACE_RELAUNCH=1' }))
    : defaultRelaunchFace,
  finishFn = defaultFinish,
  // 「개발자에게 신고하기」(lib/report-send.mjs) — 시험은 가짜 fetch 를 넣는다.
  reportFetchFn = globalThis.fetch,
  // ⑦ 뒤 검사 12·13 다시 재기 — 시험은 가짜를 넣어 실제 중계기에 닿지 않게 한다.
  relayRecheckFn = null,
  // 2.0.38: 업데이트가 Claude Code 를 채울지 가르는 유무 검사(root → boolean) — 시험은 가짜를 넣는다.
  claudePresentFn = (root) => fs.existsSync(path.join(root, '_agent', 'shared', 'tools', 'claude', 'claude.cmd')),
  // 2.0.39: 업데이트가 설치기 사본(_agent\setup\installer)을 새 판으로 바꿔 끼우는 함수(ctx → 결과) — 시험은 가짜를 넣는다.
  copyInstallerFn = null,
  // 2.0.66: 손 안 가는 IRIS Doctor 계정 준비(lib/doctor-prepare.mjs — 설치본의 Doctor 에게 `link auto` 를 한 번) — 시험은 가짜를 넣는다.
  doctorPrepareFn = null,
  faceDir,
  faceNodeExe,
  workDir,
  noUserEnv = false,
  // 2026-09-13 user decision: the soul folder is ALWAYS C:\IRIS -- the product
  // name, the Face header, the desktop shortcut and the folder are one word,
  // and a beginner is never asked to invent a folder name. The env override
  // exists only so the developer PC (whose real C:\IRIS must not be touched)
  // can rehearse the installer against a throwaway root.
  soulName = process.env.IRIS_INSTALLER_SOUL_NAME || 'IRIS',
  // Test-only seam: an absolute root that replaces C:\<soulName> entirely, so
  // a unit test can drive the whole machine (decisions.json, the receipt, the
  // logs) against a throwaway folder without ever creating anything under C:\.
  // Never set by bootstrap.ps1 or the .cmd -- the product folder is fixed.
  soulRoot: soulRootOverride = null,
  // Automatic update mode: IRIS-설치.cmd --auto, which is how the updater
  // starts this installer for a structural update.
  auto = process.env.IRIS_INSTALLER_AUTO === '1',
  // Face 「설치 이어하기」: IRIS-설치.cmd --resume. Forces the receipt verdict.
  resume = process.env.IRIS_INSTALLER_RESUME === '1',
  // --auto 자가 시작(2.0.22): 자격이 있으면 화면(브라우저 탭)이 POST /api/auto 를 누르기를 기다리지 않고
  // 서버가 스스로 시작한다 — 적용기가 띄운 숨은 설치기에서 브라우저가 안 열리면 업데이트가 영원히
  // 대기했다(2026-09-19 데스크탑 실측 후보). 시험은 false 로 두고 직접 누른다.
  autoSelfStart = process.env.IRIS_INSTALLER_AUTO_SELFSTART !== '0',
} = {}) {
  const uiDir = path.join(HERE, 'ui');
  const version = readPackageVersion(zipRoot);
  const userEnvSkipped = noUserEnv || process.env.IRIS_INSTALLER_NO_USER_ENV === '1';
  const userEnvRecord = [];
  const logDir = workDir ?? (process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'IRIS-Installer')
    : path.join(os.tmpdir(), 'IRIS-Installer'));
  const serverLog = path.join(logDir, 'server.log');

  if (userEnvSkipped) {
    console.log('================================================================');
    console.log('[iris-installer] --no-user-env ACTIVE: HKCU\\Environment will NOT');
    console.log('[iris-installer] be touched (no PATH, no CLAUDE_CONFIG_DIR, no');
    console.log('[iris-installer] CODEX_HOME, no ANTHROPIC_BASE_URL). Rehearsal only --');
    console.log('[iris-installer] the resulting soul is NOT a usable install.');
    console.log('================================================================');
  }

  // --- logging ------------------------------------------------------------
  // Always %LOCALAPPDATA%\IRIS-Installer\server.log; once the soul root is
  // CONFIRMED, a copy also goes to <root>\_agent\setup\installer.log so the log
  // travels with the install (설계-v2 4-2).
  //
  // "Confirmed" is load-bearing, not pedantry: writing the log the moment the
  // root is merely *known* creates <root>\_agent\setup\installer.log before the
  // person has been asked anything -- and then the very next question, "is this
  // folder free?", answers "no, someone else's files are in it", because the
  // only thing in it is our own log. Nothing goes under the soul root until
  // POST /api/locate has said the folder is ours to use (or a receipt already
  // proved it is).
  // Set ONLY by: a successful POST /api/locate (mode !== 'foreign'), a receipt
  // that already proves the folder is ours (the re-run verdict), or the start
  // of an update run. Cleared again by a locate that says 'foreign'.
  let soulConfirmed = false;

  // Every route that WRITES under the soul root goes through this first. Two
  // things it stops, both of which put files in a folder nobody agreed to:
  //   - jumping straight to /api/structure or /api/setup/start (a stale page,
  //     a bookmark, a script) before the location was ever confirmed;
  //   - doing so after /api/locate refused the folder as someone else's.
  // Reading routes (/api/state, /api/setup/progress) are deliberately not
  // guarded -- a screen must always be able to ask where it is.
  function requireLocated(res) {
    if (!state.soul?.root) {
      sendJson(res, 409, { ok: false, reason: 'no_soul', message: '설치 위치 확인을 먼저 해 주세요.' });
      return false;
    }
    if (!soulConfirmed) {
      sendJson(res, 409, { ok: false, reason: 'no_locate', message: '설치 위치 확인을 먼저 해 주세요.' });
      return false;
    }
    return true;
  }

  function soulLogPath() {
    const root = state?.soul?.root;
    return soulConfirmed && root ? path.join(root, '_agent', 'setup', 'installer.log') : null;
  }

  function log(line) {
    const stamped = `${new Date().toISOString()} ${line}\n`;
    for (const file of [serverLog, soulLogPath()]) {
      if (!file) continue;
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(file, stamped, 'utf8');
      } catch { /* logging must never break a step */ }
    }
  }

  // --- state --------------------------------------------------------------
  const restored = loadState(stateFile);
  const samePackage = isSamePackage(restored, version);
  if (restored && !samePackage) {
    console.log(`[iris-installer] saved progress is from package ${restored.packageVersion ?? '?'}; this zip is ${version} -- starting over`);
  }
  let state = samePackage
    ? normalizeState(restored, { zipRoot, nodeDir, packageVersion: version })
    : initialState({ zipRoot, nodeDir, packageVersion: version });
  // Always this run's value: the screen shows a notice when the install did not
  // really write HKCU\Environment, and a restored state must not claim
  // otherwise in either direction.
  state.userEnvSkipped = userEnvSkipped;

  const save = () => saveState(stateFile, state);

  // --- soul root ----------------------------------------------------------
  const soulValidation = soulRootOverride
    ? { ok: true, path: soulRootOverride }
    : validateSoulName(soulName);
  const soulRoot = soulValidation.ok ? soulValidation.path : null;

  function refreshSoul() {
    if (!soulRoot) {
      state.soul = { name: soulName, root: null, mode: null, reason: soulValidation.reason };
      return state.soul;
    }
    state.soul = {
      name: soulName,
      root: soulRoot,
      mode: detectSoulMode(soulRoot, { readReceiptFn }),
    };
    return state.soul;
  }
  refreshSoul();

  // --- automatic update mode ----------------------------------------------
  // Only ever taken over an install that already has a v2 receipt. A 1.x
  // receipt is refused outright (D2-24): 2.0 lays out a different soul, so an
  // in-place part swap would leave a half-2.0 install nobody can reason about.
  function autoEligibility() {
    if (!auto) return { requested: false, eligible: false, reason: 'not_requested' };
    if (!soulValidation.ok) return { requested: true, eligible: false, reason: `name_${soulValidation.reason}` };
    const prior = readReceiptFn(soulRoot);
    if (!prior) return { requested: true, eligible: false, reason: 'no_receipt', root: soulRoot };
    if (isLegacyReceipt(prior)) {
      return {
        requested: true,
        eligible: false,
        reason: 'legacy_receipt',
        root: soulRoot,
        schema: prior.schema ?? 1,
        from: prior.package?.version ?? null,
        to: version,
      };
    }
    return {
      requested: true,
      eligible: true,
      name: soulName,
      root: soulRoot,
      from: prior.package?.version ?? null,
      to: version,
      choice: prior.choice ?? null,
    };
  }
  state.auto = autoEligibility();

  // 손으로 실행한 설치기가 옛 판 위에 있을 때의 「업데이트」 제안(2.0.22). --auto 와 같은 자격
  // (v2 영수증 · 세팅·온라인 끝남 · 영수증 판 < 이 zip 판)이면 state.auto 를 채워 `POST /api/auto` 가
  // 그대로 돌게 하고 화면에는 `update` 카드를 보인다. 같은 판이거나 더 새 판이 깔려 있으면 null(완료 요약).
  const cmpVer = (a, b) => {
    const pa = String(a ?? '').split('.').map((n) => Number(n)), pb = String(b ?? '').split('.').map((n) => Number(n));
    if (pa.length !== 3 || pb.length !== 3 || [...pa, ...pb].some((n) => !Number.isFinite(n))) return 0;
    for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
    return 0;
  };
  function wizardUpdateOffer() {
    if (auto || !soulValidation.ok || !soulRoot) return null;
    const prior = readReceiptFn(soulRoot);
    if (!prior || isLegacyReceipt(prior)) return null;
    if (!setupAllDone(prior) || !onlineDone(prior)) return null;
    const from = prior.package?.version ?? null;
    if (!from || cmpVer(from, version) >= 0) return null;
    state.auto = { requested: false, eligible: true, viaWizard: true, name: soulName, root: soulRoot, from, to: version, choice: prior.choice ?? null };
    state.autoResult = null;
    return { from, to: version };
  }

  // A previous run's leftovers must never decide this one. state.json lives in
  // %LOCALAPPDATA%\IRIS-Installer and survives forever, so an automatic update
  // could open on a `step:'done'` left by the *last* update. The verdict is
  // made here, on the server, before the screen reads the state.
  if (state.auto.eligible) {
    // NOT soulConfirmed yet: merely *being* an update candidate must not put a
    // file in the soul folder. POST /api/auto confirms it when the run starts.
    state.step = 'precheck';
    state.autoResult = null;
    state.installError = null;
    state.install = null;
  } else if (state.auto.reason === 'legacy_receipt') {
    // --auto over a 1.x install: change nothing at all, just say so.
    state.step = 'reinstall-required';
    state.autoResult = null;
    log(`auto refused: receipt schema ${state.auto.schema} < 2 at ${soulRoot}`);
  } else {
    // --- re-run verdict --------------------------------------------------
    // Applied on a fresh start always, and over a restored state only when
    // --resume says so (that is what Face's 「설치 이어하기」 passes).
    const verdict = resumeVerdict(soulRoot, { readReceiptFn });
    if (verdict && (resume || !samePackage || state.step === 'precheck')) {
      // A receipt or a decisions.json under this root is proof the folder is
      // already ours, so the soul-side log may start immediately.
      soulConfirmed = true;
      state.step = verdict.step;
      state.resume = { ...verdict, forced: resume };
      // 전부 끝난 옛 판 위라면 "완료 요약" 대신 「업데이트」 제안(2.0.22).
      if (verdict.step === 'done' && wizardUpdateOffer()) state.step = 'update';
      if (verdict.step === 'summary' || verdict.step === 'setup') {
        state.decisions = state.decisions ?? readDecisions(soulRoot);
      }
      const prior = readReceiptFn(soulRoot);
      if (prior && !isLegacyReceipt(prior)) {
        state.choice = state.choice ?? prior.choice ?? null;
        state.decisions = state.decisions ?? readDecisions(soulRoot);
        if (verdict.step === 'setup' && !state.setup?.error) {
          const seeded = resumeSetupError(prior);
          if (seeded) {
            state.setup.stage = seeded.stage;
            state.setup.error = seeded.error;
            log(`resume: prior run (package ${prior.package?.version ?? '?'}) stopped at ${seeded.stage} (${seeded.error.code}) -- shown as retryable`);
          }
        }
      }
      log(`resume verdict: step=${verdict.step} (${verdict.reason}) forced=${resume}`);
    } else if (verdict && samePackage) {
      // 2026-09-17 실제 사용자 실측(2.0.4): 같은 판을 다시 띄우면(창을 닫았다 다시 연 경우) 저장 상태는
      // setup 에 있는데 soulConfirmed 가 false 라 「다시 시도」가 409 "설치 위치 확인을 먼저 해 주세요"
      // 로 막혔다. 영수증·decisions.json 이 그 폴더 아래 있으면 우리 것임은 이미 증명된 것이다.
      soulConfirmed = true;
      log(`restored state (same package ${version}): receipt/decisions under the soul root prove it is ours -- writes allowed`);
    } else if (resume) {
      state.resume = { step: null, reason: 'nothing-to-resume', forced: true };
    }
  }
  save();
  log(`start version=${version} step=${state.step} soul=${state.soul?.mode ?? 'unknown'} auto=${state.auto.eligible} resume=${resume}`);

  // --- Antigravity 화면 잠금(2.0.67) ---------------------------------------
  // 판정은 lib/agylock.mjs 한 곳이고, 이 설치 폴더의 열쇠만 본다(읽기만 — 설치기는 열쇠 파일을 쓰지 않는다).
  // 서버가 뜰 때 **한 번** 읽어 이 실행이 끝날 때까지 쓴다(도는 중에 파일이 바뀌어도 따라가지 않는다 — 창 · 대시보드와 같다).
  // 값은 메모리에만 두고 `GET /api/state` 응답에만 싣는다: 상태 파일 · 영수증 · 인수 문서에 적지 않는다.
  // 이 판에서 이 값이 바꾸는 것은 화면의 설명 한 줄뿐이다 — 받기 장치를 싣지 않았으므로 열쇠가 열린 PC 에서도
  // Antigravity 는 고를 수 없고, 받은 antigravity 값은 아래 두 선택 길이 잠금과 상관없이 버린다.
  const agyLockNow = agyLock(soulRoot);
  const locksView = () => ({ antigravity: agyLockNow.state });
  log(`screen lock: antigravity=${agyLockNow.state} (${agyLockNow.why})`);
  /** 선택 요청이 antigravity 를 실어 왔는가(목록의 값이든 따로 온 칸이든). 버린다는 기록 한 줄에만 쓴다. */
  const askedAntigravity = (body) => (Array.isArray(body?.subscriptions) && body.subscriptions.includes('antigravity'))
    || (body != null && typeof body === 'object' && Object.hasOwn(body, 'antigravity') && body.antigravity !== false && body.antigravity != null);

  // =========================================================================
  // routes
  // =========================================================================
  const routes = new Map();

  routes.set('GET /api/health', async (req, res) => {
    sendJson(res, 200, {
      ok: true,
      name: 'iris-installer',
      version,
      step: state.step,
      auto: state.auto?.eligible === true,
    });
  });

  routes.set('GET /api/state', async (req, res) => {
    // 2.0.67: `locks` = 화면 잠금(읽기만 — state 에 넣지 않으므로 상태 파일에는 가지 않는다).
    sendJson(res, 200, { ok: true, name: 'iris-installer', version, ...state, locks: locksView() });
  });

  // --- ① 준비 확인 ---------------------------------------------------------
  routes.set('POST /api/precheck', withBody(async (body, req, res) => {
    const result = await precheckFn();
    state.precheck = result;
    const canProceed = (result?.blockers ?? []).length === 0;
    if (canProceed && state.step === 'precheck') state.step = 'locate';
    save();
    log(`precheck blockers=${(result?.blockers ?? []).length} warnings=${(result?.warnings ?? []).length}`);
    sendJson(res, 200, { ok: true, result, canProceed });
  }));

  // --- ② 설치 위치 ---------------------------------------------------------
  routes.set('POST /api/locate', withBody(async (body, req, res) => {
    if (!soulValidation.ok) {
      sendJson(res, 200, {
        ok: false,
        root: null,
        mode: null,
        reason: soulValidation.reason,
        message: '설치 폴더 이름을 쓸 수 없습니다. 설치기를 다시 받아 실행해 주세요.',
      });
      return;
    }
    const soul = refreshSoul();
    const ok = soul.mode !== 'foreign';
    // A refusal also REVOKES an earlier confirmation: the person may have
    // pointed the installer at a folder, been refused, and must not then be
    // able to write into it by skipping ahead.
    soulConfirmed = ok;
    // 이미 설치된(옛 판) IRIS 위에서 새 설치기를 손으로 실행한 경우(2.0.22, 2026-09-19 실제 사용자 실측:
    // "21 을 받아 실행해도 곧바로 설치 완료") — 완료 화면 대신 「업데이트」를 내민다(--auto 와 같은 길).
    const offer = ok ? wizardUpdateOffer() : null;
    if (offer) {
      state.step = 'update';
    } else if (ok && (state.step === 'precheck' || state.step === 'locate')) state.step = 'choice';
    save();
    log(`locate root=${soul.root} mode=${soul.mode}${offer ? ` update=${offer.from}->${offer.to}` : ''}`);
    sendJson(res, 200, { ok, root: soul.root, mode: soul.mode, message: SOUL_MESSAGE[soul.mode], ...(offer ? { update: offer } : {}) });
  }));

  // --- ③ 구독 -------------------------------------------------------------
  // 설계-v2 5절 ④-2: 둘 다 고르면 Claude 가 주도한다. 옛 guideEdition 은 폐지.
  routes.set('POST /api/choice', withBody(async (body, req, res) => {
    const subs = Array.isArray(body?.subscriptions)
      ? [...new Set(body.subscriptions.filter((s) => s === 'claude' || s === 'chatgpt'))]
      : [];
    // 2.0.67: antigravity 는 이 판에서 고를 수 없다 — 잠금과 상관없이 버린다(거절이 아니라 무시: 아래는 그것 없이 온 요청과 똑같이 처리한다).
    // `subscriptions` 에 셋째 값을 넣지 않는다(주도 에이전트 · 로그인 상자 · "전부 로그인돼야 다음"이 그 목록에 묶여 있다).
    if (askedAntigravity(body)) log(`choice: antigravity dropped (not installable in this version; lock=${agyLockNow.state})`);
    if (subs.length === 0) {
      sendJson(res, 200, { ok: false, reason: 'empty', message: '구독을 적어도 하나는 골라 주세요.' });
      return;
    }
    const leadAgent = subs.includes('claude') ? 'claude' : 'chatgpt';
    state.choice = { subscriptions: subs, leadAgent };
    // 2.0.35(2026-09-21 사용자 결정): 설치기는 폴더 구조를 묻지 않는다 — ④ 화면을 건너뛰고 인터뷰 결정
    // (`interview:true`, 만들 폴더 0개)을 스스로 적는다. R/D/P 는 설치 뒤 첫 세션이 인터뷰로 만든다.
    // `POST /api/structure` 는 호환(시험·연습 루트)용으로 남아 이 결정을 덮어쓸 수 있다.
    if (state.step === 'choice' || state.step === 'structure') {
      if (!state.decisions || state.decisions.interview !== true) {
        const decisions = buildDecisions({ interview: true });
        try { state.decisionsPath = writeDecisions(state.soul.root, decisions); } catch (err) { log(`decisions(interview) write failed: ${String(err?.message ?? err)}`); }
        state.decisions = decisions;
      }
      state.step = 'summary';
    }
    save();
    sendJson(res, 200, { ok: true, leadAgent, structure: 'interview' });
  }));

  // --- ④ 작업 폴더 구성 -----------------------------------------------------
  routes.set('POST /api/structure', withBody(async (body, req, res) => {
    if (!requireLocated(res)) return;
    const root = state.soul.root;
    const later = body?.later === true;
    const nodes = Array.isArray(body?.nodes) ? body.nodes : [];
    const verdict = validateNodes(nodes, { later });
    if (!verdict.ok) {
      sendJson(res, 200, { ok: false, errors: verdict.errors });
      return;
    }
    const decisions = buildDecisions({ nodes, later });
    let saved;
    try {
      saved = writeDecisions(root, decisions);
    } catch (err) {
      sendJson(res, 200, {
        ok: false,
        code: 'E-DECISIONS-WRITE',
        message: '적어 주신 폴더 구성을 저장하지 못했습니다. 로그 경로를 복사해 알려 주세요.',
        detail: String(err?.message ?? err),
      });
      return;
    }
    state.decisions = decisions;
    state.decisionsPath = saved;
    if (state.step === 'structure') state.step = 'summary';
    save();
    log(`structure nodes=${decisions.nodes.length} later=${decisions.later} -> ${saved}`);
    sendJson(res, 200, { ok: true, decisions });
  }));

  routes.set('GET /api/presets', async (req, res) => {
    fs.readFile(path.join(uiDir, 'presets.json'), (err, data) => {
      if (err) {
        sendJson(res, 200, { schema: 1, presets: [] });
        return;
      }
      writeHeaders(res, 200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': data.length,
      });
      res.end(data);
    });
  });

  // --- ⑤ 요약 확인 ---------------------------------------------------------
  // The one click that turns answers into an install. This is also where the
  // v2 receipt is created (or refreshed), so the engine and every later step
  // read the answers from one place on disk rather than from this process.
  routes.set('POST /api/summary/confirm', withBody(async (body, req, res) => {
    if (!requireLocated(res)) return;
    const root = state.soul.root;
    try {checkGateUpgrade(root,readLock(state.zipRoot));}
    catch(err){sendJson(res,409,{ok:false,reason:'gate-mode',message:err.message});return;}
    if (!state.choice) {
      sendJson(res, 409, { ok: false, reason: 'no_choice', message: '구독 선택을 먼저 해 주세요.' });
      return;
    }
    let decisions = state.decisions ?? readDecisions(root);
    if (!decisions) {
      sendJson(res, 409, { ok: false, reason: 'no_decisions', message: '작업 폴더 구성을 먼저 마쳐 주세요.' });
      return;
    }
    // 「하루 한 번 새 판 · 공지 확인」(⑤ 화면의 체크). 화면이 참/거짓을 보냈을 때만 결정 기록에 `checkin` 한 칸을 적는다 —
    // ⑨ 마무리 단계가 그 칸으로 IRIS 창에 건넬 알림 표시(`_agent\checkin\told.json`)를 남긴다(setup/checkin.mjs).
    // **값 없이 온 요청(옛 화면 · 무인 설치)은 "켬"이 아니라 "알리지 않음"이다**: 칸을 두지 않고, 앞선 요청이 남긴 칸이 있으면
    // 지운다(이번에는 알리지 않았으므로). 참/거짓이 아닌 값도 값 없음과 같다. 칸이 달라지지 않으면 파일을 다시 쓰지 않는다.
    // 저장에 실패해도 확인은 계속한다(이 실행의 엔진은 메모리의 값을 받는다).
    const checkin = typeof body?.checkin === 'boolean' ? body.checkin : null;
    if (checkin === null ? Object.hasOwn(decisions, 'checkin') : decisions.checkin !== checkin) {
      const next = { ...decisions };
      if (checkin === null) delete next.checkin; else next.checkin = checkin;
      try { state.decisionsPath = writeDecisions(root, next); } catch (err) { log(`decisions(checkin) write failed: ${String(err?.message ?? err)}`); }
      decisions = next;
    }
    state.decisions = decisions;
    try {
      const manifest = readPayloadManifest(state.zipRoot);
      const prior = readReceiptFn(root);
      // S09 (1.x 위에 2.0 을 새로 놓는 길): 옛 영수증은 그 PC 에 1.x 가 무엇을
      // 깔아 두었는지 아는 유일한 기록이다. v2 영수증으로 덮어쓰기 전에 반드시
      // 옆에 사본을 남긴다 -- 설치기의 제1원칙은 "사용자 자료를 지우지 않는다"
      // 이고, 남이 만든 기록도 사용자 자료다. 사본이 이미 있으면 건드리지
      // 않는다(두 번째 실행이 첫 번째의 원본을 덮어쓰면 뜻이 없다).
      if (prior && isLegacyReceipt(prior)) {
        const backup = backupLegacyReceipt(root, prior);
        log(`legacy receipt (schema ${prior.schema ?? 1}) ${backup.written ? 'backed up to' : 'already backed up at'} ${backup.path}`);
      }
      const receipt = prior && !isLegacyReceipt(prior)
        ? ensureV2Fields(prior)
        : newReceiptV2({ root, name: state.soul.name, manifest, createdBy: 'iris-installer' });
      setPrecheck(receipt, state.precheck?.recorded ?? null);
      receipt.choice = state.choice;
      receipt.decisionsPath = decisionsPath(root);
      markReceiptStep(receipt, 'precheck', 'done');
      markReceiptStep(receipt, 'locate', 'done');
      markReceiptStep(receipt, 'choice', 'done');
      markReceiptStep(receipt, 'structure', 'done');
      markReceiptStep(receipt, 'summary', 'done');
      writeReceiptFn(root, receipt);
    } catch (err) {
      sendJson(res, 200, {
        ok: false,
        code: 'E-RECEIPT-WRITE',
        message: '설치 기록을 만들지 못했습니다. 로그 경로를 복사해 알려 주세요.',
        detail: String(err?.message ?? err),
      });
      return;
    }
    state.step = 'setup';
    state.setup = initialSetup();
    save();
    log(`summary confirmed -> setup (checkin=${checkin === null ? 'not-asked' : checkin})`);
    sendJson(res, 200, { ok: true });
  }));

  // --- ⑥ 세팅 엔진 ---------------------------------------------------------
  let setupRunning = false;

  function buildSetupContext(root) {
    const toolsDir = path.join(root, '_agent', 'shared', 'tools');
    const pathParts = [
      state.nodeDir,
      path.join(toolsDir, 'node'),
      path.join(toolsDir, 'python'),
      path.join(toolsDir, 'git', 'cmd'),
    ].filter(Boolean);
    return {
      root,
      payloadDir: path.join(state.zipRoot ?? '', 'payload'),
      manifest: readPayloadManifest(state.zipRoot),
      lock: readLock(state.zipRoot),
      receipt: readReceiptFn(root),
      decisions: state.decisions ?? readDecisions(root),
      choice: state.choice,
      precheck: state.precheck?.recorded ?? null,
      // 엔진의 기록 한 줄을 진행 상태에도 남긴다 — 화면이 "마지막 기록: …"으로 멈춤/진행을 가르게
      // (2026-09-17 사용자 요청: 긴 단계에서 멈춘 건지 진행 중인지 모르겠다).
      log: (line) => {
        log(line);
        state.setup.live = { text: String(line ?? '').replace(/^\[[^\]]*\]\s*/, '').slice(0, 160), at: Date.now() };
      },
      progress: (sub) => {
        const id = state.setup.stage;
        if (!id) return;
        markSetupStage(state.setup, { id, sub });
        save();
      },
      run: runFn,
      fs,
      env: { ...process.env, PATH: `${pathParts.join(';')};${process.env.PATH ?? ''}` },
      offline: true,
      toolsDir,
      ...(userEnvSkipped ? { userpath: recordingUserpath(userEnvRecord) } : {}),
    };
  }

  // ⑦ 중계기가 뜬 뒤 검사 12(클로드 경유)·13(코덱스 경유)만 다시 잰다 — 엔진과 같은 ctx, 온라인 허용.
  async function defaultRelayRecheck(root) {
    const { runChecks } = await import('./setup/checks.mjs');
    const { normalizeContext } = await import('./setup/engine.mjs');
    // 중계기 설정 손질 뒤 살아 있는 중계기에 다시 읽게 한다(재시작 없음, 4초 안에 답 없으면 포기).
    if(installedMode(root)!=='official'){
    const reloadRelay = async () => {
      const ac = new AbortController(); const t = setTimeout(() => ac.abort(), 4000);
      await fetch('http://127.0.0.1:3456/teamclaude/reload', { method: 'POST', signal: ac.signal }).catch(() => {}).finally(() => clearTimeout(t));
    };
    // 코덱스 계정 표시 이름(2.0.30): importFrom 항목에 이메일 displayName 을 채우고 중계기에 다시 읽게 한다 — 옛 판이 남긴
    // 'codex' 이름표가 대시보드에 "CODEX" 로만 보이던 것. 실패해도 재측정은 계속.
    try {
      const { refreshCodexDisplayName, resolveTeamclaudeConfigPath } = await import('./lib/login.mjs');
      const r = refreshCodexDisplayName({ root, teamclaudeConfigPath: resolveTeamclaudeConfigPath({ root }) });
      if (r.changed) { log(`codex displayName -> ${r.email}`); await reloadRelay(); }
    } catch (err) { log(`codex displayName refresh skipped: ${String(err?.message ?? err)}`); }
    // 전환 임계점 기본 100%(2.0.31): 옛 설치가 남긴 0.98 을 1 로 올린다(빠진 칸 채우기와 같은 함수, 계정·토큰 무접촉).
    // 「업데이트」는 relay 단계를 건너뛰므로(KEEP_DONE) 여기서 해야 이미 설치된 PC 에도 닿는다.
    try {
      const { ensureRelayConfigDefaults, resolveTeamclaudeConfigPath } = await import('./lib/login.mjs');
      const { patched } = ensureRelayConfigDefaults(resolveTeamclaudeConfigPath({ root }));
      if (patched.length) { log(`relay config patched: ${patched.join(', ')}`); await reloadRelay(); }
    } catch (err) { log(`relay config defaults skipped: ${String(err?.message ?? err)}`); }
    }
    const ctx = normalizeContext({ ...buildSetupContext(root), offline: false });
    const rc = await runChecks(ctx, { only: ['relay', 'relayCodex'] });
    return {
      at: new Date().toISOString(),
      items: rc.items.map((c) => ({ id: c.id, num: c.num, label: c.label, status: c.status, detail: c.detail })),
    };
  }

  async function runSetupNow() {
    const root = state.soul?.root;
    setupRunning = true;
    state.step = 'setup';
    state.setup.error = null;
    save();
    try {
      const result = await setupRunner.runSetup(buildSetupContext(root), {
        onStage: (event) => {
          if (!event || !event.id) return;
          markSetupStage(state.setup, event);
          save();
        },
      });
      if (result?.ok) {
        for (const entry of state.setup.stages) {
          if (entry.status === 'pending' || entry.status === 'running') entry.status = 'done';
        }
        state.setup.percent = 100;
        state.setup.error = null;
        state.setup.pending = result.pending ?? [];
        state.step = 'online';
        log('setup done -> online');
      } else {
        const failed = result?.failed ?? { id: state.setup.stage, code: result?.code ?? 'E-SETUP', message: result?.message ?? null };
        // markSetupStage first, THEN the summary error -- marking a stage
        // 'failed' rewrites setup.error from the stage's own detail, which
        // would otherwise clobber the (better) message the engine returned.
        const detail = failed.detail == null ? null
          : (typeof failed.detail === 'string' ? failed.detail : JSON.stringify(failed.detail));
        if (failed.id) {
          markSetupStage(state.setup, {
            id: failed.id, status: 'failed', code: failed.code ?? 'E-SETUP',
            message: failed.message ?? null, detail: failed.detail ?? null,
          });
        }
        state.setup.error = {
          id: failed.id ?? state.setup.stage,
          code: failed.code ?? 'E-SETUP',
          message: failed.message ?? '설치 도중 멈췄습니다.',
          detail,
          // 설치 폴더에서 도는 우리 프로그램이 부품을 붙잡고 있으면 화면이 「닫고 다시 시도」를 내민다.
          holders: Array.isArray(failed.detail?.holders) && failed.detail.holders.length ? failed.detail.holders : null,
          // 우리 것이 아닌 프로그램(탐색기·백신·동기화)이 파일을 열어 둔 경우 — 사람이 닫아야 한다.
          blockers: Array.isArray(failed.detail?.blockers) && failed.detail.blockers.length ? failed.detail.blockers : null,
        };
        state.setup.percent = setupPercent(state.setup);
        log(`setup failed at ${state.setup.error.id} (${state.setup.error.code})${detail ? `: ${detail}` : ''}`);
      }
    } catch (err) {
      state.setup.error = {
        id: state.setup.stage,
        code: err?.code ?? 'E-SETUP',
        message: '설치 도중 멈췄습니다. 「다시 시도」를 눌러 주세요.',
        detail: String(err?.message ?? err),
      };
      log(`setup threw: ${String(err?.stack ?? err)}`);
    } finally {
      setupRunning = false;
      save();
    }
  }

  function startSetup(res) {
    if (!requireLocated(res)) return;
    if (setupRunning) {
      sendJson(res, 202, { ok: true, running: true });
      return;
    }
    sendJson(res, 202, { ok: true, running: true });
    // Deliberately not awaited: the response is out and the screen now polls
    // GET /api/setup/progress.
    runSetupNow();
  }

  routes.set('POST /api/setup/start', withBody(async (body, req, res) => { startSetup(res); }));

  // 「다시 시도」 = 실패한 단계부터. The engine skips every stage the receipt
  // already marks `done`, so restarting it IS "resume from the failed stage".
  routes.set('POST /api/setup/retry', withBody(async (body, req, res) => { startSetup(res); }));

  // 「처음부터 다시 설치」(2026-09-17 실제 사용자 요청: 2.0.0 이 멈춘 PC 에서 이어하기가 아니라
  // 새로 하고 싶다). 영수증의 9단계를 전부 `pending` 으로 되돌리고 부품 대조표
  // (unpack-state.json)를 옆으로 옮겨 모든 부품을 다시 놓게 한다. **아무것도 지우지
  // 않는다** — 옛 기록은 resetBy='fresh' 표시와 함께 그 자리에, 옛 부품은 `.prev` 로.
  routes.set('POST /api/setup/fresh', withBody(async (body, req, res) => {
    if (!requireLocated(res)) return;
    if (setupRunning) { sendJson(res, 202, { ok: true, running: true }); return; }
    const root = state.soul.root;
    const receipt = readReceiptFn(root);
    if (receipt && !isLegacyReceipt(receipt)) {
      applyUpdateReset(receipt, {
        reset: [...SETUP_STAGE_IDS],
        reasons: Object.fromEntries(SETUP_STAGE_IDS.map((id) => [id, 'fresh'])),
      });
      for (const id of SETUP_STAGE_IDS) receipt.setup[id].resetBy = 'fresh';
      writeReceiptFn(root, receipt);
    }
    const unpackState = path.join(root, '_agent', 'setup', 'unpack-state.json');
    if (fs.existsSync(unpackState)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      try { fs.renameSync(unpackState, `${unpackState}.prev-${stamp}`); } catch (err) {
        log(`fresh: unpack-state.json 을 옆으로 옮기지 못함: ${String(err?.message ?? err)}`);
      }
    }
    state.setup = initialSetup();
    state.setup.fresh = true;
    save();
    log('setup fresh: receipt stages reset to pending, unpack-state moved aside');
    startSetup(res);
  }));

  // 「IRIS 프로그램 닫고 다시 시도」(2026-09-17): 설치 폴더 `_agent\shared\tools\` 에서 도는 우리
  // 프로그램만 PID 로 하나씩 멈춘 뒤 엔진을 다시 돈다. 다른 프로세스는 이름이 같아도 건드리지 않는다.
  routes.set('POST /api/setup/close-holders', withBody(async (body, req, res) => {
    if (!requireLocated(res)) return;
    if (setupRunning) { sendJson(res, 202, { ok: true, running: true }); return; }
    const root = state.soul.root;
    const found = await holdersFn.list(root);
    const stopped = found.length ? await holdersFn.stop(root, found) : [];
    for (const r of stopped) log(`close-holders: pid ${r.pid} ${r.name ?? ''} ${r.what ?? ''} -> ${r.stopped ? 'stopped' : `NOT stopped (${r.detail ?? r.reason ?? ''})`}`);
    if (state.setup?.error) state.setup.error.holders = null;
    save();
    // 프로세스가 손을 놓는 데 잠깐 걸린다(파일 핸들 정리).
    await new Promise((r) => setTimeout(r, 1500));
    state.setup.closedHolders = stopped;
    startSetup(res);
  }));

  routes.set('GET /api/setup/progress', async (req, res) => {
    sendJson(res, 200, {
      ok: true, ...state.setup, running: setupRunning,
      // 실패 화면이 기록 파일 위치를 바로 보여 주기 위해(2026-09-17).
      logs: { server: serverLog, soul: soulLogPath() },
      now: Date.now(),
    });
  });

  // --- ⑦ 온라인 묶음 -------------------------------------------------------
  let onlineRunning = false;

  async function runOnlineStart() {
    const root = state.soul?.root;
    const subs = state.choice?.subscriptions ?? [];
    onlineRunning = true;
    try {
      state.online.stage = 'net';
      save();
      const net = await onlineRunner.checkNet({ root, subscriptions: subs });
      state.online.net = { ok: net?.ok === true, blocked: net?.blocked ?? [], code: net?.code ?? null };
      save();
      if (!net?.ok) {
        state.online.stage = 'net';
        log(`online net blocked: ${(net?.blocked ?? []).join(',') || net?.code || 'unknown'}`);
        return;
      }
      // 2.0.38 (2026-09-23 사용자 결정): 로그인 상자를 내려받기 전에 먼저 만든다 — Claude Code 를
      // 늘 받게 되면서, 코덱스만 고른 사람이 받는 몇 분 동안 로그인을 못 하고 기다리지 않게.
      // (클로드 상자는 화면이 내려받기 동안 스스로 잠근다.)
      for (const provider of subs) {
        state.online.logins[provider] = state.online.logins[provider]
          ?? { state: 'waiting', cli: 'pending', relay: 'pending', reason: null };
      }
      // Claude Code 는 구독 선택과 상관없이 늘 받는다 — 나중에 대시보드에서 Claude 계정만 더하면
      // IRIS 창에서 바로 쓸 수 있어야 한다. 클로드를 고르지 않은 설치에서 실패하면 막지 않고
      // `optional` 로 표시해 경고만 남긴다(코덱스로 일하는 데는 지장이 없다).
      const claudeWanted = subs.includes('claude');
      state.online.stage = 'claude';
      state.online.claude = { state: 'downloading', source: null, code: null, optional: !claudeWanted };
      save();
      // `log` 를 넘긴다 — 2026-09-16 VM S01 에서 출처 1·2 가 왜 실패했는지 어디에도
      // 남지 않아(기본 log 는 빈 함수) 원인을 되짚을 수 없었다.
      const got = await onlineRunner.installClaude({ root, nodeDir: state.nodeDir, log });
      if (!got?.ok) log(`online claude failed${claudeWanted ? '' : ' (optional — claude not chosen)'}: ${JSON.stringify(got?.detail ?? got?.message ?? null)}`);
      state.online.claude = {
        state: got?.ok ? 'done' : 'failed',
        source: got?.source ?? null,
        code: got?.code ?? null,
        // 2.0.36: 실패 까닭 한 줄(화면 표시용). 없으면 화면이 기본 문구를 쓴다.
        message: got?.ok ? null : (typeof got?.message === 'string' ? got.message.slice(0, 300) : null),
        optional: !claudeWanted,
      };
      save();

      // 2.0.38: Claude Code 가 깔렸으면 문서 스킬도 함께 놓는다(나중에 Claude 계정을 더해도 바로 쓰게).
      if (claudeWanted || got?.ok) {
        // document-skills: 허가서상 꾸러미에 못 싣는 클로드 플러그인이라
        // 여기서 받아 등록한다(설계-v2 13절). 받지 못해도 설치를 멈추지
        // 않는다 — `pending` 으로 남고 완료 보고의 "남은 일"에 실린다.
        state.online.stage = 'document-skills';
        state.online.documentSkills = { state: 'downloading', code: null };
        save();
        const skills = typeof onlineRunner.installDocumentSkills === 'function'
          ? await onlineRunner.installDocumentSkills({
            root, zipRoot: state.zipRoot, lock: readLock(state.zipRoot), subscriptions: [...new Set([...subs, 'claude'])],
          })
          : { ok: false, state: 'pending', code: 'E-NOT-IMPLEMENTED' };
        state.online.documentSkills = {
          state: skills?.ok ? 'done' : (skills?.state === 'skipped' ? 'skipped' : 'pending'),
          code: skills?.code ?? null,
        };
        log(`online document-skills ${state.online.documentSkills.state}${skills?.code ? ` (${skills.code})` : ''}`);
      } else {
        state.online.documentSkills = { state: 'skipped', code: null };
      }
      state.online.stage = 'login';
      for (const provider of subs) {
        state.online.logins[provider] = state.online.logins[provider]
          ?? { state: 'waiting', cli: 'pending', relay: 'pending', reason: null };
      }
    } catch (err) {
      state.online.error = { code: 'E-ONLINE', detail: String(err?.message ?? err) };
      log(`online start threw: ${String(err?.stack ?? err)}`);
    } finally {
      onlineRunning = false;
      save();
    }
  }

  routes.set('POST /api/online/start', withBody(async (body, req, res) => {
    // ⑦ 도 ⑥ 과 똑같이 영혼 폴더에 쓴다(claude.exe·설정·영수증). 위치 확인을
    // 건너뛴 채(또는 'foreign' 판정을 받고도) 여기로 바로 들어오는 길을 막는다.
    if (!requireLocated(res)) return;
    if (onlineRunning) {
      sendJson(res, 202, { ok: true, running: true });
      return;
    }
    sendJson(res, 202, { ok: true, running: true });
    runOnlineStart();
  }));

  routes.set('GET /api/online/status', async (req, res) => {
    const root = state.soul?.root;
    const subs = state.choice?.subscriptions ?? [];
    // Refresh whichever provider is mid-login; everything else is already
    // settled in state.online.
    for (const provider of subs) {
      const entry = state.online.logins[provider];
      if (!entry || entry.state === 'done' || entry.state === 'not-needed') continue;
      try {
        const st = await onlineRunner.loginStatus({ provider, root, nodeDir: state.nodeDir });
        if (st && st.code !== 'E-NOT-IMPLEMENTED') {
          state.online.logins[provider] = {
            state: st.state ?? entry.state,
            cli: st.cli ?? entry.cli,
            relay: st.relay ?? entry.relay,
            reason: st.reason ?? null,
            // 2.0.33: 파이프 로그인이 알아낸 자동 복귀 주소(화면의 "브라우저가 안 열렸으면 여기" 링크). 수동 코드 주소는 절대 아니다.
            mode: entry.mode ?? null,
            url: st.url ?? entry.url ?? null,
            startedAt: entry.startedAt ?? null,
            // 2.0.54: 옮겨 담기 진행 표시(시작 시각 → 화면의 "n초째")와 실패 이유(CLI 마지막 말, 토큰 가림)
            relayStartedAt: st.relayStartedAt ?? null,
            relayPhase: st.relayPhase ?? null,
            detail: st.detail ?? null,
          };
        }
      } catch { /* a polling route must never throw */ }
    }
    const allLoggedIn = subs.length > 0 && subs.every((p) => state.online.logins[p]?.state === 'done');
    if (allLoggedIn && state.online.stage === 'login') state.online.stage = 'relay';
    // 단계가 바뀐 시각 — 화면이 "n분째"를 그려 멈춤/진행을 가르게(2026-09-17 사용자 요청).
    if (state.online.stage !== state.online.stageSeen) {
      state.online.stageSeen = state.online.stage;
      state.online.stageAt = Date.now();
    }
    save();
    // 2.0.66: `longKey` = 「1년 열쇠 받기(권장)」 카드의 상태(읽기만 — 아래 ⑦-부록). state.online 에 넣지 않으므로 상태 파일 · 영수증에는 가지 않는다.
    sendJson(res, 200, { ok: true, step: state.step, ...state.online, official:installedMode(state.soul?.root)==='official', running: onlineRunning, now: Date.now(), longKey: await longKeyView() });
  });

  async function doLogin(body, res, { retry }) {
    const provider = body?.provider;
    if (provider !== 'claude' && provider !== 'chatgpt') {
      sendJson(res, 200, { ok: false, reason: 'bad_provider', message: '알 수 없는 구독입니다.' });
      return;
    }
    if (!requireLocated(res)) return;
    // 2.0.36: Claude Code 를 아직 받는 중이면 로그인을 띄우지 않는다 — 없는 프로그램을 불러 곧장 꺼지면
    // 사람에게는 "로그인 창이 안 뜬다"로만 보였다(2026-09-23 다른 선생님 PC 실사고).
    if (provider === 'claude' && state.online.claude?.state === 'downloading') {
      sendJson(res, 200, { ok: false, provider, reason: 'claude-downloading', message: 'Claude Code를 아직 내려받는 중입니다. 내려받기가 끝나면 로그인 단추가 켜집니다.' });
      return;
    }
    const started = await onlineRunner.startLogin({
      provider, root: state.soul.root, nodeDir: state.nodeDir, retry: !!retry,
    });
    state.online.logins[provider] = {
      state: started?.ok ? (started.state ?? 'waiting') : 'failed',
      cli: started?.cli ?? 'pending',
      relay: started?.relay ?? 'pending',
      reason: started?.reason ?? null,
      mode: started?.mode ?? null,
      url: null,
      // 화면이 "20초가 지나도 링크가 없으면 「다시 로그인」"을 켜는 기준 시각.
      startedAt: Date.now(),
    };
    state.online.stage = 'login';
    save();
    log(`online login provider=${provider} retry=${!!retry} ok=${started?.ok === true}`);
    sendJson(res, 200, {
      ok: started?.ok === true,
      provider,
      ...(started?.code ? { code: started.code } : {}),
      ...(started?.message ? { message: started.message } : {}),
    });
  }

  routes.set('POST /api/online/login', withBody(async (body, req, res) => doLogin(body, res, { retry: false })));
  routes.set('POST /api/online/login/retry', withBody(async (body, req, res) => doLogin(body, res, { retry: true })));

  // 2.0.33 — 로그인 단계에서 구독 다시 고르기(설계 조각 ①, 2026-09-21 사용자 결정).
  // 친구 PC 실측: 클로드 로그인이 막히자 완료도 못 하고 뒤로도 못 갔다. 여기서 빼면 그 상자는 not-needed 가 되어
  // 남은 구독만 끝나면 넘어가고, 더하면 상자가 생기며(끝난 로그인은 done 그대로) 그 구독에 필요한 온라인 단계
  // (클로드 = Claude Code 내려받기·문서 스킬)가 다시 돈다. "빼기"는 이번 설치에서 안 쓰는 것일 뿐, 이미 연결된
  // 계정을 끊지 않는다. 둘 다 빼는 것은 거절한다(비서가 일할 수 없음).
  routes.set('POST /api/online/choice', withBody(async (body, req, res) => {
    if (!requireLocated(res)) return;
    const subs = Array.isArray(body?.subscriptions)
      ? [...new Set(body.subscriptions.filter((s) => s === 'claude' || s === 'chatgpt'))]
      : [];
    // 2.0.67: 위 `POST /api/choice` 와 같다 — antigravity 는 잠금과 상관없이 버린다(로그인 상자는 클로드 · 챗지피티 둘뿐).
    if (askedAntigravity(body)) log(`online choice: antigravity dropped (not installable in this version; lock=${agyLockNow.state})`);
    if (subs.length === 0) {
      sendJson(res, 200, { ok: false, reason: 'empty', message: '구독을 적어도 하나는 남겨 주세요. 비서는 유료 구독 하나가 있어야 일합니다.' });
      return;
    }
    const before = state.choice?.subscriptions ?? [];
    const leadAgent = subs.includes('claude') ? 'claude' : 'chatgpt';
    state.choice = { subscriptions: subs, leadAgent };
    const logins = state.online.logins ?? (state.online.logins = {});
    for (const p of ['claude', 'chatgpt']) {
      const cur = logins[p];
      if (!subs.includes(p)) { logins[p] = { ...(cur ?? {}), state: 'not-needed', reason: null }; continue; }
      if (!cur || cur.state === 'not-needed') logins[p] = { state: 'waiting', cli: 'pending', relay: 'pending', reason: null, mode: null, url: null };
    }
    // 새로 더한 구독이 클로드이고 온라인 묶음이 이미 지나갔으면(claude 단계를 건너뜀) 그 단계를 다시 돌린다.
    const added = subs.filter((p) => !before.includes(p));
    let restarted = false;
    if (state.online.claude) state.online.claude.optional = !subs.includes('claude');
    if (added.includes('claude') && state.online.stage != null && state.online.claude?.state !== 'done' && !onlineRunning) {
      restarted = true;
      runOnlineStart();
    }
    // 영수증의 선택도 갱신 — 인수 문서(handoff)와 완료 보고가 새 선택을 보게.
    try {
      const root = state.soul?.root;
      const receipt = root ? readReceiptFn(root) : null;
      if (receipt && !isLegacyReceipt(receipt)) { receipt.choice = state.choice; writeReceiptFn(root, receipt); }
    } catch { /* the receipt is the engine's; not fatal */ }
    save();
    log(`online choice -> ${subs.join(',')} lead=${leadAgent}${restarted ? ' (claude stage restarted)' : ''}`);
    sendJson(res, 200, { ok: true, subscriptions: subs, leadAgent, restarted });
  }));

  // --- IRIS Doctor: 손 안 가는 계정 준비(2.0.66) ---------------------------------
  // 온라인 묶음이 끝났을 때와 업데이트가 끝났을 때 한 번씩, 설치본의 Doctor 에게 `link auto` 를 부른다(통신 0 · 브라우저 0 ·
  // 만들 것이 없으면 Doctor 가 아무것도 쓰지 않는다 — lib/doctor-prepare.mjs 머리말). Doctor 부품이 없거나 연습 실행 ·
  // 오프라인이면 부르지 않는다.
  // **결과는 기록 한 줄뿐이다.** 상태(state) · 영수증 · 인수 문서 · 응답 어디에도 싣지 않는다 — Doctor 의 준비 여부가
  // 설치 완료 판정(resumeVerdict · setupAllDone · onlineDone)에 섞이면 준비 실패가 "설치 미완료"로 읽혀 재로그인을 되풀이하게 된다.
  // 이 호출은 기다린다 — 그래서 **뒤따르는 일(온라인 묶음의 응답 · 업데이트 끝의 IRIS 창 다시 열기)을 그만큼 늦출 수 있다:
  // 진입부터 통상 20초 안에 돌아온다(시스템이 멈춘 시간은 제외)** (DOCTOR_PREPARE_TIMEOUT_MS = 그 함수에 들어온 때부터 돌려줄
  // 때까지의 전체 마감 · 파일 확인 · 끝내기와 그 확인까지 그 안 · 끝내기는 비동기라 그동안에도 서버는 요청을 받는다. 마감은
  // 타이머로 재므로 PC 가 절전에 들었거나 프로세스가 멈춰 있던 시간은 빠진다). 보통은 node 하나가 떴다 끝나는 시간이다.
  // 무슨 일이 있어도 던지지 않는다.
  async function prepareDoctor(root, where) {
    try {
      if(installedMode(root)==='official'){
        log(`doctor prepare (${where}): not called (official-login)`);
        return;
      }
      const r = await (doctorPrepareFn ?? prepareDoctorAccounts)({ root, noUserEnv: userEnvSkipped });
      log(`doctor prepare (${where}): ${doctorPrepareLine(r)}`);
    } catch (err) {
      log(`doctor prepare (${where}) failed: ${String(err?.name ?? 'Error')}`);
    }
  }
  // 「IRIS Doctor」 바로가기가 **지금** 있는가 — 바탕화면과 시작 메뉴를 **각각** 답한다.
  // 참 = 실행기 단계가 그 자리를 "만들었다 / 이 설치의 것이 이미 있어 그대로 뒀다"고 적었고(ok) **그 기록의 파일이 지금도 있다**.
  // 기록만 믿지 않는다: 설치 뒤에 사람이 지웠거나 옮겼으면 "바탕화면의 「IRIS Doctor」를 여세요"는 거짓말이 된다.
  // 못 만들었거나(실패 · 남의 바로가기를 그대로 둠) 연습 실행이면 거짓. 완료 화면 · 업데이트 완료 글이 이 답대로만 말한다.
  function doctorShortcutsNow(root) {
    const out = { desktop: false, startMenu: false };
    try {
      const rec = readReceiptFn(root)?.setup?.relay?.recorded?.doctorShortcut;
      for (const where of ['desktop', 'startMenu']) {
        const one = rec?.[where];
        if (one?.ok !== true || typeof one.path !== 'string' || !one.path) continue;
        try { out[where] = fs.lstatSync(one.path).isFile(); } catch { out[where] = false; }
      }
    } catch { /* 읽지 못하면 둘 다 "없다" */ }
    return out;
  }
  // 마지막 방송에 실을 칸(2.0.69): 입구는 시작 메뉴다 — `doctorStartMenu` 가 참이면 화면이 "윈도우 키 → IRIS Doctor" 안내를 덧붙인다.
  // `doctorShortcut`(바탕화면, 2.0.66 부터의 칸 이름 그대로)은 옛 판이 만든 것이 지금도 있을 때만 참이고, 시작 메뉴에 없을 때의 안내에만 쓰인다.
  const doctorShortcutFlags = (root) => {
    const now = doctorShortcutsNow(root);
    return { ...(now.desktop ? { doctorShortcut: true } : {}), ...(now.startMenu ? { doctorStartMenu: true } : {}) };
  };

  routes.set('POST /api/online/relay', withBody(async (body, req, res) => {
    if (!requireLocated(res)) return;
    const root = state.soul.root;
    state.online.relay = { ...(state.online.relay ?? {}), state: 'running' };
    state.online.stage = 'relay';
    save();
    const relay = await onlineRunner.startRelay({ root, nodeDir: state.nodeDir, log, providers: state.choice?.subscriptions });
    state.online.relay = {
      state: relay?.ok ? (relay.state ?? 'done') : 'failed',
      accounts: relay?.accounts ?? 0,
      code: relay?.code ?? null,
      // 실패 문장·원문을 화면으로(2026-09-17 실제 사용자 실측: "아직 연결되지 않았습니다"만 보임).
      message: relay?.ok ? null : (relay?.message ?? '중계기를 시작하지 못했습니다.'),
      detail: relay?.ok ? null : (relay?.detail == null ? null : JSON.stringify(relay.detail)),
    };
    if (!relay?.ok) log(`online relay failed: ${state.online.relay.message}${state.online.relay.detail ? ` ${state.online.relay.detail}` : ''}`);
    state.online.stage = 'relay';
    if (relay?.ok) {
      // 검사 12·13 다시 재기(2026-09-19, 코덱스만 쓰는 실제 PC 실측): 신규 설치의 ⑥ 에서는 중계기가 아직 없어
      // 검사 13 이 "대기"로 끝나고 CA 번들(codex-ca-bundle.pem)이 만들어지지 않는다. 그런데 ⑦ 뒤에 아무도 다시
      // 재지 않아 코덱스 심의 SSL_CERT_FILE 이 **없는 파일**을 가리킨 채 남았다 — 대시보드에 코덱스 활동이 안 잡힌 원인.
      // 중계기가 살아 있는 지금 다시 재면 CA 를 만들고(첫 CONNECT) 번들을 쓴다. 실패해도 설치를 막지 않는다(기록만).
      // (2.0.49 부터 코덱스는 가로채기·CA 번들을 쓰지 않는다 — 다시 재기는 계정 수·배선 확인으로 남는다.)
      try {
        const rc = await (relayRecheckFn ?? defaultRelayRecheck)(root);
        state.online.recheck = rc;
        log(`online recheck: ${rc.items.map((c) => `${c.id}=${c.status}`).join(' ')}`);
      } catch (err) {
        state.online.recheck = { at: new Date().toISOString(), items: [], error: String(err?.message ?? err) };
        log(`online recheck failed: ${String(err?.stack ?? err)}`);
      }
      state.online.completed = true;
      state.step = 'done';
      try {
        const receipt = readReceiptFn(root);
        if (receipt && !isLegacyReceipt(receipt)) {
          ensureV2Fields(receipt);
          receipt.online = { ...state.online };
          markReceiptStep(receipt, 'online', 'done');
          // 영수증의 검사 기록(⑨)도 같은 id 를 갈아 끼운다 — 완료 보고·인수 문서가 "대기"를 그대로 들고 있지 않게.
          const rec = receipt.setup?.checks?.recorded;
          if (rec && Array.isArray(rec.items) && Array.isArray(state.online.recheck?.items)) {
            for (const it of state.online.recheck.items) {
              const i = rec.items.findIndex((x) => x && x.id === it.id);
              if (i >= 0) rec.items[i] = it; else rec.items.push(it);
            }
            rec.checks = {
              pass: rec.items.filter((c) => c.status === 'pass').length,
              pending: rec.items.filter((c) => c.status === 'pending').length,
              fail: rec.items.filter((c) => c.status === 'fail').length,
            };
          }
          writeReceiptFn(root, receipt);
        }
      } catch { /* the receipt is the engine's; a failure here is not fatal */ }
      // 인수 문서(handoff.json)는 ⑨ 검사가 로그인 전에 써 둔 것이라 아직
      // `login-pending` 이다. 로그인·중계기가 끝난 지금이 `ready` 로 바뀌는
      // 유일한 순간이다(계약 = docs/인수문서-handoff-v2.md). 엔진처럼 동적으로
      // 부른다 — 이 모듈이 없어도 서버는 떠야 한다.
      try {
        const { refreshHandoffAfterOnline } = await import('./setup/handoff.mjs');
        const r = refreshHandoffAfterOnline({
          root, receipt: readReceiptFn(root), choice: state.choice, fs, log,
        });
        log(`handoff refresh: ${r?.written ? r.handoff?.state : `skipped(${r?.reason ?? 'unknown'})`}`);
      } catch (err) {
        log(`handoff refresh failed: ${String(err?.message ?? err)}`);
      }
      log('online relay ok -> done');
      // 온라인 묶음의 끝: 영수증 · 인수 문서를 다 쓴 **뒤에** Doctor 계정을 손 없이 준비한다(결과는 위 기록에 섞이지 않는다).
      await prepareDoctor(root, 'online');
    }
    save();
    sendJson(res, 200, {
      ok: relay?.ok === true,
      ...(relay?.code ? { code: relay.code } : {}),
      ...(relay?.message ? { message: relay.message } : {}),
      accounts: state.online.relay.accounts,
    });
  }));

  // --- ⑦-부록 1년 열쇠 받기(권장 카드, 2.0.66) ------------------------------
  // 받는 것은 **IRIS 창 세션용 1년 열쇠 하나**다(IRIS 창 설정의 「1년 열쇠 받기」와 같은 도구 · 같은 길). 중계기 설정은 쓰지 않는다.
  // 클로드 로그인이 **끝난 뒤** 사람이 「받기」를 눌렀을 때만 움직인다. 누르지 않으면 어떤 파일도 쓰지 않는다
  // (상태 조회는 읽기만 하고 기록도 남기지 않는다). 건너뛰어도 · 실패해도 · 두 번 눌러도 · 설치 창을 닫아도
  // 기존 로그인과 설치 완료 상태는 그대로다 — 이 카드는 완료 판정(setupAllDone · onlineDone · resumeVerdict)에 들어가지 않는다.
  //   · 진행 상태(승인 주소 포함)는 메모리에만 둔다 — state.online(→ 상태 파일 · 영수증)에 넣지 않고 기록에도 남기지 않는다.
  //   · 결과가 났을 때만 영수증 `online.logins.claude` 에 세 칸을 더한다: longKey(true/false) · longKeyExpiresAt · longKeyAt.
  //     이름 · 열쇠는 적지 않는다.
  let longKeySkipped = false;      // 「나중에」 — 메모리에만
  let longKeyEverStarted = false;  // 한 번이라도 띄웠을 때만 종료 길에서 정리한다

  const claudeLoggedIn = () => installedMode(state.soul?.root)!=='official' && (state.choice?.subscriptions ?? []).includes('claude')
    && state.online?.logins?.claude?.state === 'done';

  async function longKeyView() {
    const view = {
      offered: false, state: 'idle', skipped: longKeySkipped,
      url: null, startedAt: null, expiresAt: null, reason: null, message: null,
    };
    try {
      const root = state.soul?.root;
      if (!root || !soulConfirmed || !claudeLoggedIn()) return view;
      if (typeof onlineRunner.longKeyStatus !== 'function') return view;
      const job = await onlineRunner.longKeyStatus({ root });
      if (job && typeof job.state === 'string' && job.state !== 'idle') {
        return {
          ...view, offered: true, state: job.state, url: job.url ?? null, startedAt: job.startedAt ?? null,
          expiresAt: job.expiresAt ?? null, reason: job.reason ?? null, message: job.message ?? null,
        };
      }
      const rec = state.online.logins.claude;
      if (rec.longKey === true) {
        const expiresAt = rec.longKeyExpiresAt ?? null;
        return { ...view, offered: true, state: 'done', expiresAt, message: longKeyMessage({ state: 'done', expiresAt }) };
      }
      if (typeof onlineRunner.longKeyAvailability !== 'function') return view;
      const avail = await onlineRunner.longKeyAvailability({ root, nodeDir: state.nodeDir });
      return { ...view, offered: avail?.available === true, reason: avail?.available === true ? null : (avail?.reason ?? null) };
    } catch {
      return view; // 조회 창구는 던지지 않는다
    }
  }

  // 결과가 난 것만 적는다: 받음 = true, 못 받음 = false. 이미 "받음"이 적혀 있으면 그 뒤의 실패가 그 줄을 고치지 않는다
  // (앞서 받은 열쇠는 그대로 유효하다).
  async function recordLongKey(result) {
    try {
      const got = result?.state === 'done';
      const prior = state.online?.logins?.claude ?? null;
      if (!got && prior?.longKey === true) return;
      const patch = {
        longKey: got,
        longKeyExpiresAt: got ? (result?.expiresAt ?? null) : null,
        longKeyAt: new Date().toISOString(),
      };
      if (prior) state.online.logins.claude = { ...prior, ...patch };
      save();
      const root = state.soul?.root;
      const receipt = root ? readReceiptFn(root) : null;
      if (receipt && !isLegacyReceipt(receipt)) {
        receipt.online = receipt.online ?? {};
        receipt.online.logins = receipt.online.logins ?? {};
        receipt.online.logins.claude = { ...(receipt.online.logins.claude ?? {}), ...patch };
        writeReceiptFn(root, receipt);
        // 인수 문서가 이미 있으면 1년 열쇠 한 줄만 갈아 끼운다(다른 칸은 그대로). 없으면 만들지 않는다.
        try {
          const { refreshHandoffLongKey } = await import('./setup/handoff.mjs');
          refreshHandoffLongKey({ root, receipt, fs });
        } catch (err) {
          log(`longkey handoff line skipped: ${String(err?.message ?? err)}`);
        }
      }
    } catch (err) {
      log(`longkey record failed: ${String(err?.message ?? err)}`);
    }
  }

  // 설치 창이 닫힐 때: 자기가 띄운 그 프로그램(PID 하나)만 끝낸다. 띄운 적이 없으면 아무것도 하지 않는다.
  // (서버 프로세스가 여기까지 오지 못하고 죽어도 자식은 남지 않는다 — lib/longkey.mjs 머리말.)
  async function stopOwnLongKey() {
    if(state.soul?.root)cancelOfficialLogins(state.soul.root);
    if (!longKeyEverStarted || typeof onlineRunner.stopLongKey !== 'function') return;
    try { await onlineRunner.stopLongKey({ root: state.soul?.root }); } catch { /* 종료 길을 막지 않는다 */ }
  }

  routes.set('GET /api/online/longkey', async (req, res) => {
    sendJson(res, 200, { ok: true, longKey: await longKeyView(), now: Date.now() });
  });

  routes.set('POST /api/online/longkey', withBody(async (body, req, res) => {
    if (!requireLocated(res)) return;
    if (!claudeLoggedIn()) {
      sendJson(res, 200, { ok: false, reason: 'claude-login-first', message: 'Claude 로그인이 끝난 뒤에 받을 수 있습니다.', longKey: await longKeyView() });
      return;
    }
    if (typeof onlineRunner.startLongKey !== 'function') {
      sendJson(res, 200, { ok: false, code: 'E-NOT-IMPLEMENTED', message: '이 설치기에는 1년 열쇠 받기가 들어 있지 않습니다.', longKey: await longKeyView() });
      return;
    }
    longKeySkipped = false;
    longKeyEverStarted = true;
    let started;
    try {
      started = await onlineRunner.startLongKey({ root: state.soul.root, nodeDir: state.nodeDir, log, onFinish: recordLongKey });
    } catch (err) {
      started = { ok: false, reason: 'spawn-failed' };
      log(`longkey start threw: ${String(err?.message ?? err)}`);
    }
    sendJson(res, 200, {
      ok: started?.ok === true,
      ...(started?.already ? { already: true } : {}),
      ...(started?.ok === true ? {} : { reason: started?.reason ?? started?.code ?? 'failed', message: started?.message ?? '1년 열쇠 받기를 시작하지 못했습니다. 지금 로그인은 그대로 쓸 수 있습니다.' }),
      longKey: await longKeyView(),
    });
  }));

  // 「나중에」 — 메모리에만 적는다(파일 · 영수증 · 기록 무변경). 돌고 있는 것이 있으면 건드리지 않는다.
  routes.set('POST /api/online/longkey/skip', withBody(async (body, req, res) => {
    longKeySkipped = true;
    sendJson(res, 200, { ok: true, longKey: await longKeyView() });
  }));

  // --- ⑧ 완료 보고 ---------------------------------------------------------
  routes.set('GET /api/report', async (req, res) => {
    const root = state.soul?.root;
    if (!root) {
      sendJson(res, 409, { ok: false, reason: 'no_soul' });
      return;
    }
    const setupDir = path.join(root, '_agent', 'setup');
    let handoff = null;
    try {
      handoff = JSON.parse(fs.readFileSync(path.join(setupDir, 'handoff.json'), 'utf8'));
    } catch { /* not written yet */ }
    let markdown = null;
    let markdownPath = null;
    try {
      const reports = fs.readdirSync(setupDir)
        .filter((f) => f.startsWith('설치보고-') && f.endsWith('.md'))
        .sort();
      if (reports.length > 0) {
        markdownPath = path.join(setupDir, reports[reports.length - 1]);
        markdown = fs.readFileSync(markdownPath, 'utf8');
      }
    } catch { /* not written yet */ }
    const pendingCapabilities = handoff?.pendingCapabilities ?? state.setup?.pending ?? [];
    state.report = { markdownPath, handoffPath: handoff ? path.join(setupDir, 'handoff.json') : null, pendingCapabilities };
    save();
    // 2.0.66: 완료 화면이 "IRIS 가 열리지 않을 때는 「IRIS Doctor」"를 안내해도 되는가(바로가기가 실제로 있을 때만 참 — 2.0.69 부터 입구는 시작 메뉴).
    // 인수 문서(handoff.json)에는 싣지 않는다 — 화면 안내용 칸이다. 바탕화면과 시작 메뉴를 각각 답한다(지금 있는 것만 참).
    const doctorLnk = doctorShortcutsNow(root);
    sendJson(res, 200, { ok: true, markdown, handoff, pendingCapabilities, doctor: { desktopShortcut: doctorLnk.desktop, startMenuShortcut: doctorLnk.startMenu } });
  });

  routes.set('POST /api/open-face', withBody(async (body, req, res) => {
    // Face 를 여는 것도 그 폴더를 "우리 것"으로 다루는 일이다(실행기·바로가기).
    if (!requireLocated(res)) return;
    const root = state.soul.root;
    try {
      const opener = openFaceFn ?? ((opts) => relaunchFaceFn(opts));
      const result = await opener({
        root,
        ...(faceDir ? { faceDir } : {}),
        ...(faceNodeExe ? { nodeExe: faceNodeExe } : {}),
      });
      log(`open-face ok=${result?.ok === true}`);
      sendJson(res, 200, { ok: result?.ok === true, ...(result?.pid ? { pid: result.pid } : {}) });
    } catch (err) {
      sendJson(res, 200, {
        ok: false,
        code: 'E-OPEN-FACE',
        message: 'IRIS 창을 열지 못했습니다. 바탕화면의 「IRIS」 바로가기를 눌러 주세요.',
        detail: String(err?.message ?? err),
      });
    }
  }));

  // --- 로그 경로 복사 -------------------------------------------------------
  routes.set('POST /api/log/path', withBody(async (body, req, res) => {
    sendJson(res, 200, { ok: true, path: serverLog, soulPath: soulLogPath() });
  }));

  // 「개발자에게 신고하기」(2026-09-19): 화면 상태·진단 파일·로그 꼬리를 사용자 이름을 가린 채 묶어
  // 개발자의 접수 양식으로 보낸다. 사람이 단추를 눌렀을 때만 온다(자동 전송 없음). 사본은 로컬에 남긴다.
  // preview=true 면 보내지 않고 묶음만 돌려준다(화면이 "이런 내용을 보냅니다"를 먼저 보여 주게).
  routes.set('POST /api/report/send', withBody(async (body, req, res) => {
    const root = soulConfirmed ? (state.soul?.root ?? null) : null;
    const payload = buildReportPayload({
      state, root, fs,
      logs: { server: serverLog, soul: soulLogPath() },
      memo: body?.memo ?? '', contact: body?.contact ?? '',
    });
    const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
    if (body?.preview) {
      sendJson(res, 200, { ok: true, preview: true, id: payload.id, bytes, payload });
      return;
    }
    const sent = await sendReport(payload, { fetchImpl: reportFetchFn });
    const saved = saveReportCopy({ root, fallbackDir: logDir, payload, fs, sent });
    log(`report ${payload.id} sent=${sent.ok} status=${sent.status ?? '-'}${sent.error ? ` error=${sent.error}` : ''} bytes=${bytes} saved=${saved?.path ?? '-'}`);
    sendJson(res, 200, { ok: sent.ok, id: payload.id, status: sent.status ?? null, error: sent.error ?? null, bytes, savedTo: saved?.path ?? null });
  }));

  // =========================================================================
  // update mode (POST /api/auto) -- the updater's no-click run over a v2
  // install. Since 2.0 it runs the SAME setup engine as the wizard (the v1
  // `install()` only knew 12 of the 33 parts and had the python layout wrong);
  // what an update adds is only "which stages may re-run" (lib/update-plan.mjs)
  // and this SSE stream, which no other path uses.
  // =========================================================================
  const installEvents = [];
  const sseClients = new Set();
  let autoRunning = false;

  function pushEvent(event) {
    installEvents.push(event);
    if (event.part) {
      state.install = state.install ?? { parts: {} };
      state.install.parts[event.part] = event.error ? 'error'
        : event.skipped ? 'skipped'
          : event.status ? event.status
            : event.pct === 100 ? 'done' : 'running';
    }
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const res of sseClients) {
      try { res.write(frame); } catch { sseClients.delete(res); }
    }
  }

  routes.set('GET /api/install/events', async (req, res) => {
    writeHeaders(res, 200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      Connection: 'keep-alive',
    });
    for (const e of installEvents) res.write(`data: ${JSON.stringify(e)}\n\n`);
    sseClients.add(res);
    req.on('close', () => { sseClients.delete(res); });
  });

  async function runAuto(info, manifest, lock) {
    const root = info.root;
    const forward = (e) => pushEvent({ part: null, pct: null, error: null, ...e, done: false });
    const relaunchFace = () => {
      try {
        return relaunchFaceFn({
          root,
          ...(faceDir ? { faceDir } : {}),
          ...(faceNodeExe ? { nodeExe: faceNodeExe } : {}),
        });
      } catch (err) {
        return { ok: false, reason: String(err?.message ?? err) };
      }
    };
    let relaunched = null;

    // 설계 4-5: 실패 항목이 있어도 창은 다시 연다 -- the updater shut the daemon
    // down before handing over, and the unpack stage rolls a failed part back
    // to its .prev copy, so what reopens is the version that worked a minute ago.
    const failAuto = (where, reason, detail = null) => {
      if (relaunched === null) relaunched = relaunchFace();
      state.step = 'auto';
      state.installError = reason;
      state.autoResult = { ok: false, where, reason, detail, relaunched: relaunched?.ok ?? false };
      save();
      pushEvent({ part: 'relaunch', pct: null, skipped: false, status: relaunched?.ok ? 'done' : 'error', error: null, done: false });
      pushEvent({ part: where, pct: null, skipped: false, status: 'error', error: reason, detail, done: true });
    };

    try {
      forward({ part: 'precheck', pct: 0, status: 'running' });
      const pre = await precheckFn();
      state.precheck = pre;
      save();
      if ((pre?.blockers ?? []).length > 0) { failAuto('precheck', 'precheck_failed'); return; }
      forward({ part: 'precheck', pct: 5, status: 'done' });

      state.soul = { name: info.name, root, mode: 'iris' };
      state.choice = info.choice ?? { subscriptions: ['claude'], leadAgent: 'claude' };
      state.decisions = state.decisions ?? readDecisions(root);
      save();

      // --- 업데이트 = 세팅 엔진 한 번 더 --------------------------------
      // 판단(어느 단계를 다시 도나)은 lib/update-plan.mjs, 실행은 ⑤ 엔진이다.
      // 여기서 하는 일은 셋뿐: 영수증의 해당 단계를 `pending` 으로 되돌리고,
      // 마법사와 **똑같은** ctx 로 엔진을 부르고, 단계 진행을 이 화면의 SSE
      // 틀(part/pct/status)로 옮겨 방송하는 것.
      const priorReceipt = ensureV2Fields(readReceiptFn(root) ?? {});
      const plan = planUpdateReset({ receipt: priorReceipt, lock, manifest });
      applyUpdateReset(priorReceipt, plan);
      try {
        writeReceiptFn(root, priorReceipt);
      } catch (err) {
        failAuto('receipt', 'receipt_write_failed', String(err?.message ?? err));
        return;
      }
      log(`auto reset stages=${plan.reset.join(',')} kept=${plan.keptDone.join(',') || '-'} changedParts=${plan.changed.length}`);

      state.setup = initialSetup();
      save();
      const result = await setupRunner.runSetup(buildSetupContext(root), {
        onStage: (event) => {
          if (!event || !event.id) return;
          markSetupStage(state.setup, event);
          save();
          forward({
            part: event.id,
            pct: typeof event.percent === 'number' ? Math.min(95, event.percent) : null,
            status: event.status === 'skipped-done' ? 'skipped' : event.status,
            ...(event.status === 'skipped-done' ? { skipped: true } : {}),
          });
        },
      });
      if (!result?.ok) {
        const failed = result?.failed ?? { id: 'setup', code: result?.code ?? 'E-SETUP', message: result?.message ?? null };
        state.setup.error = {
          id: failed.id ?? 'setup',
          code: failed.code ?? 'E-SETUP',
          message: failed.message ?? '업데이트 도중 멈췄습니다.',
        };
        save();
        failAuto(failed.id ?? 'setup', failed.code ?? 'E-SETUP', failed.message ?? null);
        return;
      }
      for (const entry of state.setup.stages) {
        if (entry.status === 'pending' || entry.status === 'running') entry.status = 'done';
      }
      state.setup.percent = 100;
      state.setup.pending = result.pending ?? [];

      // 2.0.38 (2026-09-23 사용자 결정 — 두 비서 늘 설치): 2.0.37 이하에서 ChatGPT 만 골라 설치한 PC 는
      // Claude Code 가 아예 없다. 업데이트가 온라인 단계를 건너뛰므로 여기서 채운다 — 프로그램이 **없을 때만**
      // (있으면 판이 달라도 건드리지 않는다). Face(wake.mjs missingAgents)와 같은 기준(`claude.cmd` 유무).
      // 실패해도 업데이트는 끝난다(기록만) — 코덱스로 일하는 데는 지장이 없다.
      if (!claudePresentFn(root)) {
        try {
          forward({ part: 'claude-fill', pct: 95, status: 'running' });
          const got = await onlineRunner.installClaude({ root, nodeDir: state.nodeDir, log });
          log(`update claude fill: ${got?.ok ? `ok source=${got?.source ?? '-'}` : `failed (optional) ${JSON.stringify(got?.detail ?? got?.message ?? null)}`}`);
          forward({ part: 'claude-fill', pct: 96, status: got?.ok ? 'done' : 'error' });
        } catch (err) {
          log(`update claude fill failed (optional): ${String(err?.stack ?? err)}`);
          forward({ part: 'claude-fill', pct: 96, status: 'error' });
        }
      }

      // 2.0.39: 업데이트도 설치기 사본(_agent\setup\installer)을 새 판으로 바꿔 끼운다. 사본을 만드는 곳은
      // `checks` 단계뿐인데 업데이트는 그 단계를 건너뛰므로(KEEP_DONE), 없으면 업데이트한 PC 의 사본에
      // `IRIS-삭제.cmd` 같은 새 파일이 영영 생기지 않는다(2026-09-29 예행연습에서 발견).
      // 영수증 파일이 디스크에 있는 진짜 영혼에서만(`_agent\setup` 폴더만으로는 안 된다 — 이 서버의 기록 파일도
      // 거기 생긴다) — 시험의 가짜 영수증으로 엉뚱한 곳에 폴더를 만들지 않는다.
      // 실패해도 업데이트는 끝난다(기록만) — 설치된 IRIS 는 사본 없이도 돈다.
      if (fs.existsSync(path.join(root, '_agent', 'setup', 'package-receipt.json'))) {
        try {
          const copyFn = copyInstallerFn ?? (await import('./setup/handoff.mjs')).copyInstallerProgram;
          const copied = copyFn(buildSetupContext(root));
          log(`update installer copy: ok=${copied?.ok} replaced=${copied?.replaced} ${copied?.previousVersion ?? '-'} -> ${copied?.version ?? '-'}`);
        } catch (err) {
          log(`update installer copy failed (optional): ${String(err?.stack ?? err)}`);
        }
      }

      // 업데이트 경로도 검사 12·13 을 다시 잰다(2.0.21, 2026-09-19). 업데이트는 `checks` 단계를 건너뛰고(KEEP_DONE)
      // 온라인 단계도 없으므로, 2.0.20 의 "⑦ 뒤 재측정"만으로는 이미 설치된 PC 가 「업데이트」를 눌러도
      // 코덱스 CA 번들이 끝내 만들어지지 않는다. 계정 연결이 끝난 PC 에서만: 중계기를 띄우고(살아 있으면 무접촉)
      // 다시 재어 결과를 상태·영수증에 싣는다. 실패해도 업데이트는 끝난다(기록만).
      let updateRecheck = null;
      if (priorReceipt?.online?.completed === true || priorReceipt?.steps?.online === 'done') {
        try {
          forward({ part: 'relay-recheck', pct: 96, status: 'running' });
          const relay = await onlineRunner.startRelay({ root, nodeDir: state.nodeDir, log, providers:state.choice?.subscriptions??priorReceipt?.choice?.subscriptions });
          if (relay?.ok) {
            updateRecheck = await (relayRecheckFn ?? defaultRelayRecheck)(root);
            log(`auto recheck: ${updateRecheck.items.map((c) => `${c.id}=${c.status}`).join(' ')}`);
          } else {
            updateRecheck = { at: new Date().toISOString(), items: [], error: relay?.message ?? '중계기를 시작하지 못했습니다' };
            log(`auto recheck skipped: relay not up (${updateRecheck.error})`);
          }
          forward({ part: 'relay-recheck', pct: 97, status: updateRecheck.error ? 'error' : 'done' });
        } catch (err) {
          updateRecheck = { at: new Date().toISOString(), items: [], error: String(err?.message ?? err) };
          log(`auto recheck failed: ${String(err?.stack ?? err)}`);
          forward({ part: 'relay-recheck', pct: 97, status: 'error' });
        }
        state.online = { ...(state.online ?? {}), recheck: updateRecheck };
      }

      // 새 판을 실제로 놓았으니 영수증의 판 표시도 새 것으로. 엔진이 방금
      // 영수증을 여러 번 고쳐 썼으므로 디스크에서 다시 읽어서 고친다.
      try {
        const after = ensureV2Fields(readReceiptFn(root) ?? priorReceipt);
        if (updateRecheck && Array.isArray(updateRecheck.items) && updateRecheck.items.length) {
          const rec = after.setup?.checks?.recorded;
          if (rec && Array.isArray(rec.items)) {
            for (const it of updateRecheck.items) {
              const i = rec.items.findIndex((x) => x && x.id === it.id);
              if (i >= 0) rec.items[i] = it; else rec.items.push(it);
            }
            rec.checks = {
              pass: rec.items.filter((c) => c.status === 'pass').length,
              pending: rec.items.filter((c) => c.status === 'pending').length,
              fail: rec.items.filter((c) => c.status === 'fail').length,
            };
          }
          after.online = { ...(after.online ?? {}), recheck: updateRecheck };
        }
        const pkg = manifest?.package ?? {};
        after.package = {
          ...(after.package ?? {}),
          name: pkg.name ?? after.package?.name ?? 'IRIS',
          version: pkg.version ?? after.package?.version ?? null,
          built: pkg.built ?? manifest?.built ?? after.package?.built ?? null,
          guideVersion: pkg.guideVersion ?? after.package?.guideVersion ?? null,
          license: pkg.license ?? after.package?.license ?? 'MIT',
        };
        after.update = {
          from: info.from ?? null,
          to: info.to ?? (pkg.version ?? null),
          at: new Date().toISOString(),
          reset: plan.reset,
          changedParts: plan.changed,
        };
        markReceiptStep(after, 'setup', 'done');
        writeReceiptFn(root, after);
        // 인수 문서의 판 표시도 함께(2.0.32, verify/upgrade.mjs 31→32 실측): 깨끗한 업데이트는 checks 단계를 건너뛰어
        // handoff.json 을 다시 쓰지 않으므로 packageVersion 이 옛 판으로 남았다. 그 자리 하나만 고쳐 쓴다(state 등은 무접촉).
        try {
          const { readHandoff, handoffPath } = await import('./setup/handoff.mjs');
          const h = readHandoff(root);
          if (h && typeof h === 'object' && after.package?.version && h.packageVersion !== after.package.version) {
            h.packageVersion = after.package.version;
            const file = handoffPath(root);
            fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(h, null, 2)}\n`, 'utf8');
            fs.renameSync(`${file}.tmp`, file);
            log(`handoff packageVersion -> ${after.package.version}`);
          }
        } catch (err) { log(`handoff version refresh skipped: ${String(err?.message ?? err)}`); }
      } catch (err) {
        // 판 표시를 못 고쳐도 설치 자체는 끝났다 — 기록만 남기고 계속한다.
        log(`auto receipt version refresh failed: ${String(err?.message ?? err)}`);
      }

      // 2.0.66: 업데이트의 끝에서도 Doctor 계정을 손 없이 준비한다(이미 설치된 PC 가 이 판으로 올라올 때 1년 열쇠가 있으면 사본).
      // 영수증을 다 쓴 뒤 · IRIS 창을 다시 열기 전. 결과는 기록 한 줄뿐 — 업데이트의 성공 · 실패에 섞지 않는다.
      await prepareDoctor(root, 'update');

      forward({ part: 'login', pct: 96, status: 'skipped', skipped: true });

      const relaunch = relaunchFace();
      relaunched = relaunch;
      forward({ part: 'relaunch', pct: 99, status: relaunch?.ok ? 'done' : 'error' });

      finishFn({
        root,
        receipt: readReceiptFn(root),
        ...(workDir ? { workDir } : {}),
        setStep: (s) => { state.step = s; save(); },
        quit: () => {
          setTimeout(() => { if (onQuit) onQuit(); else process.exit(0); }, 1500);
        },
      });

      state.autoResult = {
        ok: true, from: info.from, to: info.to, relaunched: relaunch?.ok ?? false, pid: relaunch?.pid ?? null,
      };
      state.step = 'done';
      save();
      // 마지막 방송에 칸 둘(참일 때만): 「IRIS Doctor」 바로가기가 시작 메뉴 · 바탕화면에 지금 있는가 — 화면이 그 답대로 안내 한 줄을 덧붙인다.
      pushEvent({ part: null, pct: 100, skipped: false, status: 'done', error: null, done: true, ...doctorShortcutFlags(root) });
    } catch (err) {
      failAuto('setup', err?.code ?? 'install_failed', String(err?.message ?? err));
    } finally {
      autoRunning = false;
      save();
    }
  }

  // 업데이트 시작(화면의 POST /api/auto 와 --auto 자가 시작이 같은 함수를 쓴다). → { status, body }
  async function beginAuto() {
    const info = state.auto?.eligible ? state.auto : autoEligibility();
    if (!info.eligible) return { status: 409, body: { ok: false, reason: info.reason ?? 'not_eligible' } };
    if (autoRunning) return { status: 202, body: { ok: true, running: true } };
    const manifest = readPayloadManifest(state.zipRoot);
    const lock = readLock(state.zipRoot);
    if (!manifest || !lock) return { status: 500, body: { ok: false, reason: 'payload_unreadable' } };
    try {checkGateUpgrade(info.root??soulRoot,lock);}
    catch(err){return {status:409,body:{ok:false,reason:'gate-mode',message:err.message}};}

    // 2.0.66 — 자리 선점: **첫 기다림(await) 앞에서** "진행 중"을 세운다. 전에는 아래의 프로그램 조회를 기다린 뒤에야
    // 세웠기 때문에, 그 사이에 들어온 둘째 진입(화면의 POST 가 둘 · POST + 800ms 자가 시작)이 같은 확인을 통과해
    // runAuto 가 둘 돌 수 있었다(풀기 · 영수증 · 중계기 시작 · 창 다시 열기가 겹친다). 위의 확인들은 전부 기다림 없는
    // 동기 코드라, 여기까지 온 진입은 한 번에 하나뿐이다.
    // 푸는 자리: runAuto 에 넘기기 전에 여기서 나가는 모든 길(아래 save() 가 던지는 것 포함 — 전에는 그 길에서
    // "진행 중"이 영영 남았다)은 finally 가 풀고, 넘긴 뒤에는 runAuto 의 finally 가 푼다.
    autoRunning = true;
    let handedOver = false;
    try {
      // 업데이트는 설치 폴더의 IRIS 프로그램(창·데몬·중계기·대시보드·IRIS Cowork 모듈)이 부품을 쥐고 있으면 풀기에서 멈춘다
      // (2026-09-19 데스크탑 실측: E-UNPACK "IRIS 프로그램 8개가 아직 실행 중", 2.0.26). 창 「업데이트」 길은 적용기가
      // 데몬만 끄고 나머지는 두며, 손 실행 길은 아무것도 끄지 않았다. 여기서 **우리 프로그램만 PID 로** 닫고 시작한다
      // (⑥ 의 「IRIS 프로그램 닫고 다시 시도」와 같은 holdersFn — 이름·포트 일괄 종료 없음). 끝나면 relaunch 가 창을 다시 연다.
      try {
        const hs = await holdersFn.list(info.root ?? soulRoot);
        if (Array.isArray(hs) && hs.length) {
          const r = await holdersFn.stop(info.root ?? soulRoot, hs);
          log(`auto: closed ${hs.length} IRIS program(s) before unpack (${hs.map((h) => `${h.name}:${h.pid}`).join(',')}) -> ${JSON.stringify(r?.stopped ?? r ?? null).slice(0, 200)}`);
        }
      } catch (err) {
        log(`auto: closing IRIS programs failed (continuing, unpack will report holders): ${String(err?.message ?? err)}`);
      }

      soulConfirmed = true; // a v2 receipt is proof the folder is ours
      installEvents.length = 0;
      state.step = 'auto';
      state.install = { parts: {} };
      state.installError = null;
      state.autoResult = null;
      state.userEnvSkipped = userEnvSkipped;
      save();
      handedOver = true;
      runAuto(info, manifest, lock);
      return { status: 202, body: { ok: true, from: info.from, to: info.to } };
    } finally {
      if (!handedOver) autoRunning = false;
    }
  }

  routes.set('POST /api/auto', withBody(async (body, req, res) => {
    const r = await beginAuto();
    sendJson(res, r.status, r.body);
  }));

  routes.set('POST /api/quit', async (req, res) => {
    sendJson(res, 200, { ok: true });
    setTimeout(async () => {
      // 2.0.66: 1년 열쇠 받기를 띄워 둔 채 닫으면 그 프로그램(자기 PID)만 먼저 끝낸다. 띄운 적이 없으면 아무 일도 없다.
      await stopOwnLongKey();
      if (onQuit) onQuit();
      else process.exit(0);
    }, 200);
  });

  // Routes that v1 had and v2 does not. 410 rather than 404 so an old cached
  // page (or a stale bookmark) gets a verdict instead of looking like a broken
  // server.
  for (const gone of ['POST /api/name', 'POST /api/install', 'POST /api/login', 'POST /api/handoff']) {
    routes.set(gone, async (req, res) => {
      sendJson(res, 410, { ok: false, reason: 'gone', step: state.step });
    });
  }
  routes.set('GET /api/login/status', async (req, res) => {
    sendJson(res, 410, { ok: false, reason: 'gone', step: state.step });
  });

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      // Guard every /api/* request (routed or not) before anything reads a
      // body or touches state -- an unknown /api path must not be a hole.
      if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
        const guard = checkApiRequest(req, server.address()?.port ?? port);
        if (!guard.ok) {
          sendJson(res, guard.status, { ok: false, reason: guard.reason });
          return;
        }
      }
      const handler = routes.get(`${req.method} ${url.pathname}`);
      if (handler) {
        await handler(req, res, url);
        return;
      }
      if (req.method === 'GET') {
        serveStatic(uiDir, url.pathname, res);
        return;
      }
      sendJson(res, 404, { ok: false, reason: 'not_found' });
    } catch (err) {
      try {
        sendJson(res, 500, { ok: false, reason: 'internal_error', message: String(err?.message ?? err) });
      } catch {
        // response already sent/closed; nothing more to do
      }
    }
  });
  // The setup engine does synchronous file work in this process, so the event
  // loop can freeze for seconds. With Node's default keep-alive (5 s + 1 s) the
  // idle timer then fires before the poll phase reads a request that arrived
  // during the freeze, and the socket is destroyed with it unread -> RST ->
  // fetch() "ECONNRESET" (2.0.39 e2e). Keep it long, but under headersTimeout.
  server.keepAliveTimeout = 55_000;

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const actualPort = server.address().port;
      if (auto && autoSelfStart && state.auto?.eligible) {
        setTimeout(() => {
          beginAuto().then((r) => log(`auto self-start: ${r.status} ${JSON.stringify(r.body)}`))
            .catch((err) => log(`auto self-start failed: ${String(err?.stack ?? err)}`));
        }, 800);
      }
      resolve({
        server,
        port: actualPort,
        url: `http://127.0.0.1:${actualPort}`,
        close: () => new Promise((res) => {
          // 2.0.66: a 1년 열쇠 helper this server started (own PID only) must not outlive it. No-op when none was started.
          stopOwnLongKey();
          // An open SSE response keeps the socket alive forever, so
          // server.close() would never call back. End them first.
          for (const client of sseClients) { try { client.end(); } catch { /* already gone */ } }
          sseClients.clear();
          server.close(() => res());
        }),
      });
    });
  });
}

function parseArgs(argv) {
  const args = { port: 3460 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--zip-root') args.zipRoot = argv[++i];
    else if (a === '--port') args.port = Number(argv[++i]);
    else if (a === '--node-dir') args.nodeDir = argv[++i];
    // Rehearsal switch (also IRIS_INSTALLER_NO_USER_ENV=1): run the real
    // install but record the HKCU\Environment writes instead of making them.
    else if (a === '--no-user-env') args.noUserEnv = true;
    // Automatic update mode (also IRIS_INSTALLER_AUTO=1) -- bootstrap.ps1
    // passes this through from IRIS-설치.cmd --auto.
    else if (a === '--auto') args.auto = true;
    // Resume mode (also IRIS_INSTALLER_RESUME=1) -- Face's 「설치 이어하기」.
    else if (a === '--resume') args.resume = true;
    else throw new Error(`unknown arg: ${a}`);
  }
  return args;
}

const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  // 2.0.62: 윈도우가 믿는 인증서(보안장비가 바꿔 끼운 기관 인증서 포함)를 이 프로세스와 자식 Node 가 함께 믿게 한다.
  const ca = trustSystemRoots();
  console.log(`[ca] system roots: ${ca.ok ? `+${ca.added} (bundled ${ca.bundled}, windows ${ca.system})` : `skipped (${ca.reason})`}${ca.envSet ? ', NODE_USE_SYSTEM_CA=1 for children' : ''}`);
  const args = parseArgs(process.argv.slice(2));
  const work = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'IRIS-Installer')
    : path.join(os.tmpdir(), 'IRIS-Installer');
  const stateFile = path.join(work, 'state.json');
  startServer({ ...args, stateFile })
    .then(({ port }) => {
      console.log(`iris-installer server listening on 127.0.0.1:${port}`);
    })
    .catch((err) => {
      console.error(`iris-installer server failed to start: ${err?.stack ?? err}`);
      process.exit(1);
    });
}

export { parseArgs };
