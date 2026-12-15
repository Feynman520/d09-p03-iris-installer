// 「하루 한 번 새 판 · 공지 확인」 체크 값이 서버를 지나가는 길 — POST /api/summary/confirm 의 `checkin` 칸.
//
// 화면 ⑤ 가 보낸 참/거짓이 결정 기록(decisions.json)의 `checkin` 한 칸이 되고, 세팅 엔진이 받는 ctx.decisions 로
// 그대로 간다. 값 없이 온 요청(옛 화면 · 무인 설치)은 "켬"이 아니라 **"알리지 않음"** 이다 — 칸을 두지 않는다.
// 서버는 임시 폴더(soulRoot)만 쓰고 엔진 · 온라인 묶음은 가짜다(진짜 설치 폴더 · 네트워크에 닿지 않는다).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from '../installer/server.mjs';
import { SETUP_STAGE_IDS, readReceipt } from '../installer/lib/receipt.mjs';
import { readDecisions, decisionsPath } from '../installer/lib/structure-rules.mjs';
import { writeCheckinTold, checkinToldPath, checkinDir } from '../installer/setup/checkin.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-server-checkin-'));
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const zipRoot = path.join(tmp, 'zip-root');
fs.mkdirSync(path.join(zipRoot, 'payload'), { recursive: true });
fs.writeFileSync(path.join(zipRoot, 'payload', 'manifest.json'),
  JSON.stringify({ schema: 1, package: { name: 'IRIS', version: '2.0.0' }, parts: {} }), 'utf8');
fs.writeFileSync(path.join(zipRoot, 'lock.json'),
  JSON.stringify({ schema: 1, package: { version: '2.0.0' }, parts: {} }), 'utf8');

const JSON_HDR = { 'Content-Type': 'application/json' };
const post = (url, p, body) => fetch(`${url}${p}`, { method: 'POST', headers: JSON_HDR, body: JSON.stringify(body ?? {}) });
const getJson = async (url, p) => (await fetch(`${url}${p}`)).json();

// 가짜 엔진: 받은 결정 기록을 적어 두고, ⑨ 자리에서 하는 것과 같은 함수로 표시 파일을 쓴다.
function capturingEngine(seen) {
  return {
    async runSetup(ctx, { onStage }) {
      seen.decisions = ctx.decisions;
      seen.told = writeCheckinTold({ root: ctx.root, fs, decisions: ctx.decisions, log: () => {} });
      for (const id of SETUP_STAGE_IDS) onStage({ id, status: 'done' });
      return { ok: true, pending: [] };
    },
  };
}

let seq = 0;
async function start(seen = {}) {
  const id = `s${++seq}`;
  const soulRoot = path.join(tmp, 'souls', id);
  const server = await startServer({
    port: 0,
    zipRoot,
    nodeDir: path.dirname(process.execPath),
    stateFile: path.join(tmp, `state-${id}.json`),
    soulRoot,
    workDir: path.join(tmp, 'logs', id),
    precheckFn: async () => ({ blockers: [], warnings: [], info: {}, recorded: { os: { ok: true, build: 26200 } } }),
    setupRunner: capturingEngine(seen),
    onlineRunner: {
      checkNet: async () => ({ ok: true, blocked: [] }),
      installClaude: async () => ({ ok: true, source: 'claude.ai' }),
      installDocumentSkills: async () => ({ ok: true, state: 'done', commit: 'deadbee' }),
      startLogin: async () => ({ ok: true, state: 'waiting', cli: 'pending', relay: 'pending' }),
      loginStatus: async () => ({ state: 'done', cli: 'done', relay: 'done', reason: null }),
      verifyLogins: async () => ({ ok: true, state: 'done', accounts: 1 }),
    },
    relayRecheckFn: async () => ({ at: '2026-11-30T00:00:00.000Z', items: [] }),
    reportFetchFn: async () => ({ status: 200 }),
  });
  return { ...server, soulRoot, seen };
}

async function toSummary(url) {
  await post(url, '/api/precheck');
  await post(url, '/api/locate');
  await post(url, '/api/choice', { subscriptions: ['claude'] });
}

async function runSetupToEnd(url) {
  const started = await post(url, '/api/setup/start');
  assert.equal(started.status, 202);
  for (let i = 0; i < 300; i += 1) {
    const body = await getJson(url, '/api/setup/progress');
    if (Number(body.percent) === 100) return body;
    await new Promise((r) => setTimeout(r, 20));
  }
  return assert.fail('세팅이 끝나지 않았다');
}

for (const [label, checkin, text] of [
  ['켬', true, '{"told":true,"by":"installer","enabled":true}'],
  ['끔', false, '{"told":true,"by":"installer","enabled":false}'],
]) {
  test(`요약 확인에 checkin:${checkin}(체크 ${label}) → 결정 기록 한 칸 → 엔진 ctx → 표시 파일`, async () => {
    const s = await start();
    try {
      await toSummary(s.url);
      assert.equal(Object.hasOwn(readDecisions(s.soulRoot), 'checkin'), false, '확인 전에는 칸이 없다');

      assert.deepEqual(await (await post(s.url, '/api/summary/confirm', { checkin })).json(), { ok: true }, '응답은 지금까지와 같다');
      const saved = readDecisions(s.soulRoot);
      assert.equal(saved.checkin, checkin);
      assert.equal(saved.interview, true, '결정 기록의 다른 칸은 그대로');
      assert.equal((await getJson(s.url, '/api/state')).decisions.checkin, checkin);

      await runSetupToEnd(s.url);
      assert.equal(s.seen.decisions.checkin, checkin, '엔진이 받는 ctx.decisions 에 그 값이 있다');
      assert.equal(s.seen.told.reason, 'new');
      assert.equal(fs.readFileSync(checkinToldPath(s.soulRoot), 'utf8'), text);

      // 영수증에는 이 값을 따로 적지 않는다(결정 기록의 경로만 있다).
      assert.doesNotMatch(JSON.stringify(readReceipt(s.soulRoot)), /"checkin"|"told"/);
    } finally {
      await s.close();
    }
  });
}

test('값 없이 온 요약 확인(옛 화면 · 무인 설치)은 "알리지 않음" — 결정 기록을 건드리지 않고 표시 파일도 없다', async () => {
  const s = await start();
  try {
    await toSummary(s.url);
    const before = fs.readFileSync(decisionsPath(s.soulRoot), 'utf8');

    assert.deepEqual(await (await post(s.url, '/api/summary/confirm')).json(), { ok: true });
    assert.equal(fs.readFileSync(decisionsPath(s.soulRoot), 'utf8'), before, '결정 기록 파일은 한 글자도 바뀌지 않는다');
    assert.equal(Object.hasOwn((await getJson(s.url, '/api/state')).decisions, 'checkin'), false);

    await runSetupToEnd(s.url);
    assert.equal(Object.hasOwn(s.seen.decisions, 'checkin'), false, '"켬"으로 채워 넣지 않는다');
    assert.equal(s.seen.told.reason, 'not-asked');
    assert.equal(fs.existsSync(checkinDir(s.soulRoot)), false);
  } finally {
    await s.close();
  }
});

test('참/거짓이 아닌 값은 값 없음과 같다("false" 같은 글자 · 0 · null · 객체)', async () => {
  for (const odd of ['false', 'true', 0, 1, null, {}, []]) {
    const s = await start();
    try {
      await toSummary(s.url);
      assert.deepEqual(await (await post(s.url, '/api/summary/confirm', { checkin: odd })).json(), { ok: true });
      assert.equal(Object.hasOwn(readDecisions(s.soulRoot), 'checkin'), false, JSON.stringify(odd));
    } finally {
      await s.close();
    }
  }
});

test('다시 확인하면 마지막 요청을 따른다 — 값이 바뀌면 바뀌고, 값 없이 오면 칸을 지운다', async () => {
  const s = await start();
  try {
    await toSummary(s.url);
    await post(s.url, '/api/summary/confirm', { checkin: true });
    assert.equal(readDecisions(s.soulRoot).checkin, true);

    await post(s.url, '/api/summary/confirm', { checkin: false });
    assert.equal(readDecisions(s.soulRoot).checkin, false);
    assert.equal((await getJson(s.url, '/api/state')).decisions.checkin, false);

    // 값 없이 온 요청 = 이번에는 알리지 않았다. 앞선 값을 물려받아 표시를 쓰지 않는다.
    await post(s.url, '/api/summary/confirm');
    assert.equal(Object.hasOwn(readDecisions(s.soulRoot), 'checkin'), false);
    assert.equal(readDecisions(s.soulRoot).interview, true);
    await runSetupToEnd(s.url);
    assert.equal(s.seen.told.reason, 'not-asked');
    assert.equal(fs.existsSync(checkinDir(s.soulRoot)), false);
  } finally {
    await s.close();
  }
});
