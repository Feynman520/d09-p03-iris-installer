import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { startServer } from '../installer/server.mjs';
import { planUpdateReset, applyUpdateReset, ALWAYS_RESET } from '../installer/lib/update-plan.mjs';

// 자동 업데이트 모드(`IRIS-설치.cmd --auto`).
//
// 2.0 부터 업데이트는 **세팅 엔진을 한 번 더 도는 것**이다(설계-v2 11절). 옛 v1
// `install()` 은 33개 부품 중 12개만 알고 파이썬을 strip:0 으로 풀어 놓았기 때문에
// 이 경로에서 완전히 빠졌다 — 아래 시험이 그것을 못 박는다.
//
// 진짜 영혼은 하나도 건드리지 않는다: 영혼 이름은 지어낸 것이고(이 PC 의 C:\IRIS 가
// 아니다), 영혼 폴더는 `soulRoot` 주입으로 임시 폴더 안(SOUL_ROOT)에 두며, 영수증
// 읽기·쓰기·세팅 엔진·창 다시 열기·마무리가 전부 주입이라 C:\ 아래에 아무것도 쓰지
// 않는다(2.0.39 전에는 soulRoot 를 안 넘겨 서버 기록이 진짜 C:\ALPHA-AUTO-TEST 에
// 쌓였다). 대신 **잠금표만은 진짜**를 먹인다 — 업데이트가 현재 부품을 다 보는지가 이
// 시험의 핵심이기 때문이다.
const HERE = path.dirname(fileURLToPath(import.meta.url));
const REAL_LOCK = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'lock.json'), 'utf8'));

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-auto-'));
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

const SOUL = 'ALPHA-AUTO-TEST';
// 서버의 영혼 폴더(기록 installer.log 가 쌓이는 곳) — 임시 폴더 안, 만들지는 않는다.
const SOUL_ROOT = path.join(tmp, SOUL);

// 진짜 빌드의 manifest 처럼 **부품마다 지문이 있는** 목록. 잠금표에 sha256 이
// 없는 부품(`kind: dir` 은 빌드가 zip 을 만들며 지문을 낸다)도 여기서는 지문을
// 갖는다 — 그래야 "판이 같다/다르다"를 부품 단위로 가릴 수 있다.
const MANIFEST_PARTS = Object.fromEntries(Object.entries(REAL_LOCK.parts).map(([id, p]) => [id, {
  version: p.version ?? null,
  sha256: p.sha256 ?? `${id}-sha256-v1`,
  dest: p.dest ?? null,
  file: p.file ?? null,
}]));

// 꾸러미 한 벌: payload\manifest.json + 진짜 lock.json(판만 이번 것으로).
function makeZipRoot(name, version = '2.0.0') {
  const dir = path.join(tmp, name);
  fs.mkdirSync(path.join(dir, 'payload'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'payload', 'manifest.json'),
    JSON.stringify({
      schema: 2,
      built: '2026-09-15T00:00:00.000Z',
      package: { name: 'IRIS', version },
      parts: MANIFEST_PARTS,
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'lock.json'),
    JSON.stringify({ ...REAL_LOCK, package: { ...(REAL_LOCK.package ?? {}), version } }),
    'utf8',
  );
  return dir;
}

// 지금 깔려 있는 것 = 이번 잠금표와 **같은 판**(달라진 부품 0개)이라고 적은 영수증.
function unpackRecordedFromLock(overrides = {}) {
  const parts = {};
  for (const [id, p] of Object.entries(REAL_LOCK.parts)) {
    const tail = p.dest ? String(p.dest).split('/').filter(Boolean).pop() : null;
    parts[id] = {
      identity: { version: p.version ?? null, sha256: MANIFEST_PARTS[id].sha256, tail: tail ?? null },
      dest: p.dest ?? null,
      verified: true,
    };
  }
  for (const [id, identity] of Object.entries(overrides)) {
    parts[id] = { ...(parts[id] ?? {}), identity };
  }
  return { total: Object.keys(parts).length, parts };
}

const FAKE_MANIFEST = { schema: 2, package: { name: 'IRIS', version: '2.0.0' }, parts: MANIFEST_PARTS };

const STAGE_IDS = ['unpack', 'env', 'skeleton', 'structure', 'venv', 'adapters', 'relay', 'ontology', 'checks'];

// 아홉 단계가 전부 done 인 v2 영수증(= 정상적으로 끝난 2.x 설치).
function priorReceipt({ version = '1.9.0', partOverrides = {} } = {}) {
  const setup = {};
  for (const id of STAGE_IDS) {
    setup[id] = { status: 'done', startedAt: '2026-09-14T00:00:00.000Z', finishedAt: '2026-09-14T00:01:00.000Z' };
  }
  setup.unpack.recorded = unpackRecordedFromLock(partOverrides);
  return {
    schema: 2,
    package: { name: 'IRIS', version, guideVersion: '14', license: 'MIT' },
    soul: { root: SOUL_ROOT, name: SOUL, createdBy: 'iris-installer' },
    choice: { subscriptions: ['claude', 'chatgpt'], leadAgent: 'claude' },
    installed: {},
    setup,
    online: { completed: true },
    steps: { precheck: 'done', locate: 'done', choice: 'done', structure: 'done', summary: 'done', setup: 'done', online: 'done' },
  };
}

// 영수증을 파일 대신 메모리에 두는 가짜 디스크(읽기는 늘 사본을 준다).
function receiptStore(initial) {
  const state = { receipt: JSON.parse(JSON.stringify(initial)), writes: [] };
  return {
    state,
    readReceiptFn: () => JSON.parse(JSON.stringify(state.receipt)),
    writeReceiptFn: (root, r) => {
      state.receipt = JSON.parse(JSON.stringify(r));
      state.writes.push(JSON.parse(JSON.stringify(r)));
    },
  };
}

// 세팅 엔진 자리에 끼우는 가짜. 받은 ctx 를 그대로 보관하고, 아홉 단계를
// 방송만 한 뒤 성공을 돌려준다(진짜 단계 모듈은 하나도 돌지 않는다).
function fakeSetupRunner({ ok = true, failed = null, onCtx = () => {} } = {}) {
  const calls = [];
  return {
    calls,
    runner: {
      runSetup: async (ctx, options = {}) => {
        calls.push(ctx);
        onCtx(ctx);
        for (const [i, id] of STAGE_IDS.entries()) {
          options.onStage?.({ id, status: 'running', percent: Math.floor((i / STAGE_IDS.length) * 100) });
          if (!ok && failed?.id === id) {
            options.onStage?.({ id, status: 'failed', code: failed.code, message: failed.message, percent: 0 });
            return { ok: false, failed, pending: [] };
          }
          options.onStage?.({ id, status: 'done', percent: Math.floor(((i + 1) / STAGE_IDS.length) * 100) });
        }
        return { ok: true, failed: null, pending: [] };
      },
    },
  };
}

// 준비 확인은 주입한다: 자동 갱신 경로는 blockers 가 0 일 때만 진행하는데,
// 진짜 precheck 은 이 PC 에서 실제로 3456~3460 포트를 두드려 보므로 (다른
// 시험이 함께 도는 동안 느려지면 'foreign' 으로 읽혀) 결과가 기계 상태에
// 좌우된다. 이 파일이 보려는 것은 갱신 흐름이지 이 PC 의 포트 상태가 아니다.
const OK_PRECHECK = { blockers: [], warnings: [], info: {}, recorded: {} };

async function waitForStep(url, want, tries = 200) {
  for (let i = 0; i < tries; i++) {
    const s = await (await fetch(`${url}/api/state`)).json();
    if (s.step === want) return s;
    await new Promise((r) => setTimeout(r, 20));
  }
  const s = await (await fetch(`${url}/api/state`)).json();
  assert.fail(`step never became ${want} (it is ${s.step}, installError=${s.installError})`);
}

// The event buffer is replayed to any client that connects, so reading it
// after the run is over sees everything that was emitted.
async function readBufferedEvents(url) {
  const ctrl = new AbortController();
  const stream = await fetch(`${url}/api/install/events`, { signal: ctrl.signal });
  const reader = stream.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  const frames = [];
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    const { value, done } = await Promise.race([
      reader.read(),
      new Promise((r) => setTimeout(() => r({ value: undefined, done: false }), 300)),
    ]);
    if (done) break;
    if (value) buf += decoder.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf('\n\n')) !== -1) {
      const raw = buf.slice(0, i).replace(/^data: /, '');
      buf = buf.slice(i + 2);
      if (raw.trim()) frames.push(JSON.parse(raw));
    }
    if (frames.some((f) => f.done)) break;
  }
  ctrl.abort();
  return frames;
}

// ===========================================================================
// 되돌릴 단계 고르기 (순수 함수)
// ===========================================================================

test('plan: 바뀐 부품이 없으면 unpack·env·adapters 셋만 되돌리고 나머지는 done 으로 둔다', () => {
  const receipt = priorReceipt();
  const plan = planUpdateReset({ receipt, lock: REAL_LOCK, manifest: FAKE_MANIFEST });
  assert.deepEqual(plan.reset, [...ALWAYS_RESET]);
  assert.deepEqual(plan.changed, [], '같은 잠금표를 다시 먹였으니 달라진 부품은 없다');
  assert.ok(plan.keptDone.includes('venv'));
  assert.ok(plan.keptDone.includes('relay'));
  assert.ok(plan.keptDone.includes('skeleton') && plan.keptDone.includes('ontology'));
});

test('plan: 파이썬 판이 달라지면 venv 도 다시 돈다', () => {
  const receipt = priorReceipt({
    partOverrides: { python: { version: '3.12.10', sha256: `${'0'.repeat(63)}9`, tail: 'python' } },
  });
  const plan = planUpdateReset({ receipt, lock: REAL_LOCK, manifest: FAKE_MANIFEST });
  assert.ok(plan.reset.includes('venv'), `venv 가 되돌려져야 한다: ${JSON.stringify(plan)}`);
  assert.deepEqual(plan.changed, ['python']);
  assert.match(plan.reasons.venv, /python/);
  assert.ok(!plan.reset.includes('skeleton'), '사람의 영혼 쪽 단계는 그대로');
});

test('plan: 창 실행기가 가리키는 부품(face)이 바뀌면 relay 도 다시 돈다', () => {
  const receipt = priorReceipt({
    partOverrides: { face: { version: null, sha256: 'face-sha256-v0', tail: 'face' } },
  });
  const plan = planUpdateReset({ receipt, lock: REAL_LOCK, manifest: FAKE_MANIFEST });
  assert.ok(plan.reset.includes('relay'));
  assert.ok(!plan.reset.includes('venv'));
});

test('plan: 영수증에 기록이 아예 없는 부품은 "모름 = 바뀜"으로 본다(건너뛰지 않는다)', () => {
  const receipt = priorReceipt();
  delete receipt.setup.unpack.recorded.parts.uv;
  const plan = planUpdateReset({ receipt, lock: REAL_LOCK, manifest: FAKE_MANIFEST });
  assert.deepEqual(plan.changed, ['uv']);
  assert.ok(plan.reset.includes('venv'));
});

test('plan (Task 24b #3): document-mcp-wheelhouse 는 manifest 에 지문이 없어도 잠금표 sha256 변화를 놓치지 않는다', () => {
  // 진짜 manifest 는 이 부품(폴더)에 sha256 을 못 낸다 — lock.json 의 sha256
  // (requirements.lock 지문)만이 정체성이다.
  const manifest = JSON.parse(JSON.stringify(FAKE_MANIFEST));
  delete manifest.parts['document-mcp-wheelhouse'].sha256;

  const oldSha = REAL_LOCK.parts['document-mcp-wheelhouse'].sha256;
  const receipt = priorReceipt({
    partOverrides: { 'document-mcp-wheelhouse': { version: null, sha256: oldSha, tail: 'document-mcp' } },
  });

  // 새 잠금표: requirements.lock 지문만 바뀌었다(바퀴 내용이 실제로 달라졌다).
  const lock = JSON.parse(JSON.stringify(REAL_LOCK));
  lock.parts['document-mcp-wheelhouse'].sha256 = `${'f'.repeat(63)}9`;

  const plan = planUpdateReset({ receipt, lock, manifest });
  assert.ok(plan.changed.includes('document-mcp-wheelhouse'), 'lock.json 의 sha256 변화가 changed 로 잡혀야 한다');
  assert.ok(plan.reset.includes('venv'), 'venv 도 다시 만들어야 한다');
  assert.match(plan.reasons.venv, /document-mcp-wheelhouse/);
});

test('applyUpdateReset: 옛 기록을 지우지 않고 status 만 pending 으로 되돌린다', () => {
  const receipt = priorReceipt();
  const plan = planUpdateReset({ receipt, lock: REAL_LOCK, manifest: FAKE_MANIFEST });
  applyUpdateReset(receipt, plan);
  assert.equal(receipt.setup.unpack.status, 'pending');
  assert.equal(receipt.setup.adapters.status, 'pending');
  assert.equal(receipt.setup.unpack.resetBy, 'auto-update');
  assert.ok(receipt.setup.unpack.recorded.parts.node, '옛 풀기 기록은 그대로 남아 있다');
  assert.equal(receipt.setup.checks.status, 'done');
});

// 2.0.68(2026-11-29 사용자 결정): 부품 `ui-ux-pro-max` 를 잠금표에서 뺐다. 그 부품이 적힌 옛 영수증(2.0.67 이하 설치)을 만나도
// 업데이트는 그 부품에 대해 아무것도 계획하지 않는다 — 바뀐 부품으로 세지 않고, 그 때문에 단계를 더 되돌리지 않으며, 옛 기록을 지우지도 않는다.
test('plan (2.0.68): 잠금표에서 빠진 부품이 옛 영수증에 적혀 있어도 계획은 그 부품을 건드리지 않는다(바뀜 0 · 되돌림 그대로 · 기록 그대로)', () => {
  const GONE = 'ui-ux-pro-max';
  assert.equal(GONE in REAL_LOCK.parts, false, '이 부품은 잠금표에 없다');
  const receipt = priorReceipt();
  const oldRecord = {
    identity: { version: '2.15.0', sha256: `${'e'.repeat(63)}1`, tail: '2.15.0' },
    dest: '_agent/shared/tools/npm/ui-ux-pro-max/2.15.0',
    verified: true,
  };
  receipt.setup.unpack.recorded.parts[GONE] = oldRecord;
  receipt.setup.adapters.recorded = { codex: { uiUx: { status: 'ok' } } };

  const base = planUpdateReset({ receipt: priorReceipt(), lock: REAL_LOCK, manifest: FAKE_MANIFEST });
  const plan = planUpdateReset({ receipt, lock: REAL_LOCK, manifest: FAKE_MANIFEST });
  assert.deepEqual(plan, base, '그 부품이 영수증에 있든 없든 계획이 같다');
  assert.equal(plan.changed.includes(GONE), false);
  assert.deepEqual(plan.reset, [...ALWAYS_RESET]);

  applyUpdateReset(receipt, plan);
  assert.deepEqual(receipt.setup.unpack.recorded.parts[GONE], oldRecord, '옛 풀기 기록을 지우지 않는다');
  assert.deepEqual(receipt.setup.adapters.recorded.codex.uiUx, { status: 'ok' }, '옛 설정 단계 기록도 그대로');
});

// ===========================================================================
// 서버 경로
// ===========================================================================

test('auto: 업데이트는 v2 세팅 엔진을 돌린다 — 실제 잠금표의 모든 부품, v1 install() 은 부르지 않는다', async () => {
  const zipRoot = makeZipRoot('zip-auto');
  const store = receiptStore(priorReceipt({ version: '1.9.0' }));
  const relaunchCalls = [];
  const finishCalls = [];
  const engine = fakeSetupRunner();

  const { url, close } = await startServer({
    // 2.0.21: 업데이트 경로의 중계기 재측정 이음새 — 실제 중계기에 닿지 않게
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, 'state-auto.json'),
    soulName: SOUL, soulRoot: SOUL_ROOT,
    auto: true,
    readReceiptFn: store.readReceiptFn,
    writeReceiptFn: store.writeReceiptFn,
    setupRunner: engine.runner,
    relaunchFaceFn: (opts) => { relaunchCalls.push(opts); return { ok: true, how: 'wscript', pid: 777 }; },
    finishFn: (opts) => { finishCalls.push(opts); return { ok: true }; },
    onQuit: () => {},
  });

  try {
    const health = await (await fetch(`${url}/api/health`)).json();
    assert.equal(health.auto, true);
    const before = await (await fetch(`${url}/api/state`)).json();
    assert.equal(before.auto.eligible, true);
    assert.equal(before.auto.from, '1.9.0');
    assert.equal(before.auto.to, '2.0.0');

    const started = await fetch(`${url}/api/auto`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(started.status, 202);

    const end = await waitForStep(url, 'done');
    assert.equal(end.autoResult.ok, true);
    assert.equal(end.autoResult.from, '1.9.0');
    assert.equal(end.autoResult.to, '2.0.0');
    assert.equal(end.autoResult.relaunched, true);

    // ① 엔진이 한 번, 마법사와 같은 ctx 로 불렸다
    assert.equal(engine.calls.length, 1, '세팅 엔진이 정확히 한 번 돈다');
    const ctx = engine.calls[0];
    assert.equal(ctx.root, SOUL_ROOT);
    assert.equal(ctx.offline, true);
    assert.equal(Object.keys(ctx.lock.parts).length, Object.keys(REAL_LOCK.parts).length);
    assert.deepEqual(ctx.lock.parts, REAL_LOCK.parts, '설치할 부품 이름과 버전, 지문이 전부 같아야 한다');
    for (const part of ['python','node','codex','claude','face','iris-doctor','mcp-relay']) {
      assert.ok(ctx.lock.parts[part], part + ' 필수 부품 누락');
    }
    assert.equal(ctx.lock.parts.python.version, REAL_LOCK.parts.python.version);
    assert.deepEqual(ctx.choice, priorReceipt().choice, 'ⓑⓒ 는 영수증이 답한다');
    assert.equal(ctx.payloadDir, path.join(zipRoot, 'payload'));

    // ② 되돌린 단계 = unpack·env·adapters, 나머지는 done 인 채
    const setup = ctx.receipt.setup;
    for (const id of ALWAYS_RESET) assert.equal(setup[id].status, 'pending', `${id} 는 다시 돌아야 한다`);
    for (const id of ['skeleton', 'structure', 'venv', 'relay', 'ontology', 'checks']) {
      assert.equal(setup[id].status, 'done', `${id} 는 그대로 두어야 한다(바뀐 부품 없음)`);
    }

    // ③ 영수증의 판이 새 것으로 바뀌고 무엇을 되돌렸는지 남는다
    assert.equal(store.state.receipt.package.version, '2.0.0');
    assert.equal(store.state.receipt.update.from, '1.9.0');
    assert.deepEqual(store.state.receipt.update.reset, [...ALWAYS_RESET]);

    // ④ 로그인은 건너뛰고 창은 다시 열린다
    assert.equal(relaunchCalls.length, 1);
    assert.equal(finishCalls.length, 1);

    // ⑤ 화면이 읽는 흐름: 단계 이름이 그대로 part 로 나가고 끝 프레임은 하나
    const frames = await readBufferedEvents(url);
    const terminal = frames.filter((f) => f.done);
    assert.equal(terminal.length, 1, `exactly one terminal frame, got ${JSON.stringify(frames)}`);
    assert.equal(terminal[0].error, null);
    assert.equal(terminal[0].pct, 100);
    const byPart = Object.fromEntries(frames.filter((f) => f.part).map((f) => [f.part, f]));
    assert.equal(byPart.precheck.status, 'done');
    assert.equal(byPart.unpack.status, 'done');
    assert.equal(byPart.checks.status, 'done');
    assert.equal(byPart.login.skipped, true);
    assert.equal(byPart.relaunch.status, 'done');
  } finally {
    await close();
  }
});

test('auto: 서버는 v1 install() 을 더 이상 들이지 않는다(코드에 그 길이 없다)', () => {
  const source = fs.readFileSync(path.join(HERE, '..', 'installer', 'server.mjs'), 'utf8');
  assert.ok(!/from '\.\/lib\/install\.mjs'/.test(source), 'server.mjs 가 lib/install.mjs 를 import 하면 안 된다');
  assert.ok(!/installFn/.test(source), 'v1 install 주입 자리(installFn)가 남아 있으면 안 된다');
  assert.ok(/planUpdateReset/.test(source), '업데이트는 lib/update-plan.mjs 로 단계를 고른다');
});

test('auto: 파이썬 판이 바뀐 꾸러미면 venv 도 되돌린 채로 엔진이 돈다', async () => {
  const zipRoot = makeZipRoot('zip-auto-venv');
  const store = receiptStore(priorReceipt({
    partOverrides: {
      python: { version: '3.12.10', sha256: `${'0'.repeat(63)}1`, tail: 'python' },
      uv: { version: '0.0.1', sha256: `${'0'.repeat(63)}2`, tail: 'uv' },
    },
  }));
  const engine = fakeSetupRunner();

  const { url, close } = await startServer({
    // 2.0.21: 업데이트 경로의 중계기 재측정 이음새 — 실제 중계기에 닿지 않게
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, 'state-auto-venv.json'),
    soulName: SOUL, soulRoot: SOUL_ROOT,
    auto: true,
    readReceiptFn: store.readReceiptFn,
    writeReceiptFn: store.writeReceiptFn,
    setupRunner: engine.runner,
    relaunchFaceFn: () => ({ ok: true, pid: 5 }),
    finishFn: () => ({ ok: true }),
    onQuit: () => {},
  });
  try {
    await fetch(`${url}/api/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await waitForStep(url, 'done');
    const setup = engine.calls[0].receipt.setup;
    assert.equal(setup.venv.status, 'pending', '파이썬·uv 판이 바뀌었으면 파이썬 환경을 다시 만든다');
    assert.equal(setup.unpack.status, 'pending');
    assert.equal(setup.skeleton.status, 'done');
    assert.deepEqual(store.state.receipt.update.changedParts, ['python', 'uv']);
  } finally {
    await close();
  }
});

// 2.0.38 (두 비서 늘 설치): 2.0.37 이하 ChatGPT 단독 설치 PC 는 Claude Code 가 없다 — 업데이트가 채운다.
for (const [label, present, fillOk] of [
  ['Claude Code 가 없으면 업데이트가 채우고, 실패해도 업데이트는 끝난다', false, false],
  ['Claude Code 가 있으면 업데이트는 건드리지 않는다', true, true],
]) {
  test(`auto: ${label}`, async () => {
    const zipRoot = makeZipRoot(`zip-auto-claude-${present ? 'has' : 'none'}`);
    const store = receiptStore(priorReceipt());
    const engine = fakeSetupRunner();
    const fills = [];
    const { url, close } = await startServer({
      onlineRunner: {
        startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }),
        installClaude: async (args) => { fills.push(args.root); return fillOk ? { ok: true, source: 'claude.ai' } : { ok: false, message: 'blocked' }; },
      },
      relayRecheckFn: async () => ({ at: '2026-09-23T00:00:00.000Z', items: [] }),
      claudePresentFn: () => present,
      autoSelfStart: false,
      holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) },
      port: 0,
      precheckFn: async () => OK_PRECHECK,
      zipRoot,
      nodeDir: path.join(tmp, 'node'),
      stateFile: path.join(tmp, `state-auto-claude-${present ? 'has' : 'none'}.json`),
      soulName: SOUL, soulRoot: SOUL_ROOT,
      auto: true,
      readReceiptFn: store.readReceiptFn,
      writeReceiptFn: store.writeReceiptFn,
      setupRunner: engine.runner,
      relaunchFaceFn: () => ({ ok: true, pid: 5 }),
      finishFn: () => ({ ok: true }),
      onQuit: () => {},
    });
    try {
      await fetch(`${url}/api/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      await waitForStep(url, 'done');
      assert.equal(fills.length, present ? 0 : 1, present ? '있으면 내려받지 않는다' : '없으면 한 번 받는다');
      assert.equal(store.state.receipt.update.to, '2.0.0', '채우기 결과와 상관없이 업데이트는 끝까지 간다');
    } finally {
      await close();
    }
  });
}

// 2.0.39: 업데이트는 `checks` 단계(설치기 사본을 만드는 유일한 곳)를 건너뛴다 — 그래서 업데이트 경로가
// 사본을 직접 새 판으로 바꿔 끼워야 `IRIS-삭제.cmd` 가 업데이트한 PC 에도 생긴다(2026-09-29 예행연습 발견).
test('auto: 업데이트가 설치기 사본을 새 판으로 바꿔 끼운다(IRIS-삭제.cmd 포함)', async () => {
  const zipRoot = makeZipRoot('zip-auto-copy');
  fs.mkdirSync(path.join(zipRoot, 'installer'), { recursive: true });
  fs.mkdirSync(path.join(zipRoot, 'lib'), { recursive: true });
  for (const f of ['IRIS-설치.cmd', 'IRIS-삭제.cmd', 'uninstall.ps1', 'server.mjs']) {
    fs.writeFileSync(path.join(zipRoot, 'installer', f), `new ${f}\n`, 'utf8');
  }
  fs.writeFileSync(path.join(zipRoot, 'lib', 'run.mjs'), 'new run\n', 'utf8');
  fs.writeFileSync(path.join(zipRoot, 'IRIS-설치.cmd'), 'new entry\n', 'utf8');

  // 1.9.0 사본이 이미 있는 가짜 영혼(임시 폴더 — 진짜 C:\ 아래가 아니다).
  const soulRoot = path.join(tmp, 'soul-auto-copy');
  const copyDir = path.join(soulRoot, '_agent', 'setup', 'installer');
  fs.mkdirSync(path.join(copyDir, 'installer'), { recursive: true });
  fs.writeFileSync(path.join(copyDir, '.version'), '1.9.0\n', 'utf8');
  fs.writeFileSync(path.join(copyDir, 'IRIS-설치.cmd'), 'old entry\n', 'utf8');
  fs.writeFileSync(path.join(copyDir, 'installer', 'server.mjs'), 'old server\n', 'utf8');
  // 진짜 영혼의 표시 = 디스크 위 영수증 파일(읽기는 아래 가짜 저장소가 한다).
  fs.writeFileSync(path.join(soulRoot, '_agent', 'setup', 'package-receipt.json'), '{}\n', 'utf8');

  const store = receiptStore(priorReceipt());
  const engine = fakeSetupRunner();
  const { url, close } = await startServer({
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-29T00:00:00.000Z', items: [] }),
    claudePresentFn: () => true,
    autoSelfStart: false,
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) },
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, 'state-auto-copy.json'),
    soulName: SOUL,
    soulRoot,
    auto: true,
    readReceiptFn: store.readReceiptFn,
    writeReceiptFn: store.writeReceiptFn,
    setupRunner: engine.runner,
    relaunchFaceFn: () => ({ ok: true, pid: 5 }),
    finishFn: () => ({ ok: true }),
    onQuit: () => {},
  });
  try {
    await fetch(`${url}/api/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await waitForStep(url, 'done');
    assert.equal(fs.readFileSync(path.join(copyDir, '.version'), 'utf8').trim(), '2.0.0', '사본의 판이 새 판으로');
    assert.ok(fs.existsSync(path.join(copyDir, 'installer', 'IRIS-삭제.cmd')), '새 판에 생긴 삭제기가 사본에도 있다');
    assert.equal(fs.readFileSync(path.join(copyDir, 'installer', 'server.mjs'), 'utf8'), 'new server.mjs\n', '낡은 파일은 새 것으로');
    assert.ok(fs.existsSync(path.join(copyDir, 'lib', 'run.mjs')));
    assert.ok(fs.existsSync(path.join(`${copyDir}.prev`, '.version')), '직전 사본은 installer.prev 에 한 세대');
  } finally {
    await close();
  }
});

test('auto: 영수증 파일이 디스크에 없는 영혼이면 설치기 사본을 만들지 않는다(엉뚱한 곳에 폴더 금지)', async () => {
  const zipRoot = makeZipRoot('zip-auto-nocopy');
  fs.mkdirSync(path.join(zipRoot, 'installer'), { recursive: true });
  fs.writeFileSync(path.join(zipRoot, 'installer', 'IRIS-설치.cmd'), 'x\n', 'utf8');
  const soulRoot = path.join(tmp, 'soul-auto-nocopy');   // 일부러 만들지 않는다
  const store = receiptStore(priorReceipt());
  const calls = [];
  const { url, close } = await startServer({
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-29T00:00:00.000Z', items: [] }),
    claudePresentFn: () => true,
    copyInstallerFn: (ctx) => { calls.push(ctx.root); return { ok: true }; },
    autoSelfStart: false,
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) },
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, 'state-auto-nocopy.json'),
    soulName: SOUL,
    soulRoot,
    auto: true,
    readReceiptFn: store.readReceiptFn,
    writeReceiptFn: store.writeReceiptFn,
    setupRunner: fakeSetupRunner().runner,
    relaunchFaceFn: () => ({ ok: true, pid: 5 }),
    finishFn: () => ({ ok: true }),
    onQuit: () => {},
  });
  try {
    await fetch(`${url}/api/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await waitForStep(url, 'done');
    assert.equal(calls.length, 0);
    assert.equal(fs.existsSync(path.join(soulRoot, '_agent', 'setup', 'installer')), false, '사본 폴더를 새로 만들지 않는다');
    assert.equal(store.state.receipt.update.to, '2.0.0', '업데이트는 끝까지 간다');
  } finally {
    await close();
  }
});

test('auto: requested on a PC with no receipt falls back to the ordinary wizard', async () => {
  const zipRoot = makeZipRoot('zip-auto-fresh');
  const engine = fakeSetupRunner();
  const { url, close } = await startServer({
    // 2.0.21: 업데이트 경로의 중계기 재측정 이음새 — 실제 중계기에 닿지 않게
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, 'state-fresh.json'),
    soulName: SOUL, soulRoot: SOUL_ROOT,
    auto: true,
    readReceiptFn: () => null, // no install here yet
    setupRunner: engine.runner,
    relaunchFaceFn: () => { throw new Error('relaunch must not run'); },
  });
  try {
    const st = await (await fetch(`${url}/api/state`)).json();
    assert.equal(st.auto.requested, true);
    assert.equal(st.auto.eligible, false);
    assert.equal(st.auto.reason, 'no_receipt');

    const refused = await fetch(`${url}/api/auto`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { ok: false, reason: 'no_receipt' });
    assert.equal(engine.calls.length, 0, '세팅 엔진은 돌지 않았다');

    // and the normal wizard is still there (v2: the location step replaced
    // the old "name the folder" step -- the folder is fixed)
    const health = await (await fetch(`${url}/api/health`)).json();
    assert.equal(health.auto, false);
    const locate = await fetch(`${url}/api/locate`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(locate.status, 200);
    assert.equal((await locate.json()).root, SOUL_ROOT);
  } finally {
    await close();
  }
});

test('auto: without the flag nothing is automatic, even over an existing install', async () => {
  const zipRoot = makeZipRoot('zip-auto-off');
  const { url, close } = await startServer({
    // 2.0.21: 업데이트 경로의 중계기 재측정 이음새 — 실제 중계기에 닿지 않게
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, 'state-off.json'),
    soulName: SOUL, soulRoot: SOUL_ROOT,
    auto: false,
    readReceiptFn: () => priorReceipt(),
  });
  try {
    // 2.0.22: 옛 판(1.9.0) 위라 화면에 「업데이트」를 *제안*한다 — 사람이 단추를 누르기 전엔 아무것도 돌지 않는다.
    const st = await (await fetch(`${url}/api/state`)).json();
    assert.equal(st.step, 'update');
    assert.equal(st.auto.requested, false);
    assert.equal(st.auto.viaWizard, true);
    assert.equal(st.auto.eligible, true);
    assert.equal(st.autoResult, null);
    assert.equal(st.setup?.percent ?? 0, 0, '자동으로 시작된 것이 없다');
  } finally {
    await close();
  }
  // 같은 판이 이미 깔려 있으면 제안도 없고 /api/auto 는 거절한다.
  const same = await startServer({
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
    port: 0, precheckFn: async () => OK_PRECHECK, zipRoot: makeZipRoot('zip-auto-off-same'),
    nodeDir: path.join(tmp, 'node'), stateFile: path.join(tmp, 'state-off-same.json'), soulName: SOUL, soulRoot: SOUL_ROOT, auto: false,
    readReceiptFn: () => priorReceipt({ version: '2.0.0' }),
  });
  try {
    const st = await (await fetch(`${same.url}/api/state`)).json();
    assert.deepEqual(st.auto, { requested: false, eligible: false, reason: 'not_requested' });
    assert.equal(st.step, 'done');
    const refused = await fetch(`${same.url}/api/auto`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(refused.status, 409);
    assert.deepEqual(await refused.json(), { ok: false, reason: 'not_requested' });
  } finally {
    await same.close();
  }
});

// The updater hands the installer the soul to update by setting
// IRIS_INSTALLER_SOUL_NAME (= the last folder name of plan.root) alongside
// IRIS_INSTALLER_AUTO. Without this the installer would fall back to its
// built-in default and update a different soul than the one the plan named --
// which on this development PC means the real one instead of a rehearsal.
test('auto: the soul to update comes from IRIS_INSTALLER_SOUL_NAME, not from a hardcoded root', async () => {
  const zipRoot = makeZipRoot('zip-auto-env');
  const before = process.env.IRIS_INSTALLER_SOUL_NAME;
  const seen = [];
  process.env.IRIS_INSTALLER_SOUL_NAME = 'ALPHA-FROM-ENV';
  let server;
  try {
    server = await startServer({
    // 2.0.21: 업데이트 경로의 중계기 재측정 이음새 — 실제 중계기에 닿지 않게
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
      port: 0,
      precheckFn: async () => OK_PRECHECK,
      zipRoot,
      nodeDir: path.join(tmp, 'node'),
      stateFile: path.join(tmp, 'state-env.json'),
      auto: true,
      // no soulName override: the env var is the only thing naming the soul
      readReceiptFn: (root) => { seen.push(root); return priorReceipt(); },
    });
    const st = await (await fetch(`${server.url}/api/state`)).json();
    assert.equal(st.auto.eligible, true);
    assert.equal(st.auto.name, 'ALPHA-FROM-ENV');
    assert.equal(st.auto.root, 'C:\\ALPHA-FROM-ENV');
  } finally {
    if (before === undefined) delete process.env.IRIS_INSTALLER_SOUL_NAME;
    else process.env.IRIS_INSTALLER_SOUL_NAME = before;
    if (server) await server.close();
  }
  // Which root was probed is the point; how many times is not (the startup
  // also asks detectSoulMode about the same folder).
  assert.deepEqual([...new Set(seen)], ['C:\\ALPHA-FROM-ENV'], 'eligibility was checked against the soul the env var names');
});

// ---------------------------------------------------------------------------
// Stale state (review round 2, critical 1). state.json is persistent
// (%LOCALAPPDATA%\IRIS-Installer\state.json), so an automatic update opens on
// whatever the last run left behind. The screen's enterAutoMode() returns early
// on `step:'done'`+autoResult.ok and on installError -- and by then the daemon
// is already shut down, so "the screen showed an old result" means "the person
// has no IRIS window". The server clears the run-specific fields before the
// screen ever reads them.
// ---------------------------------------------------------------------------

function writeStaleState(file, extra) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    step: 'done',
    zipRoot: 'C:\\somewhere-old',
    nodeDir: 'C:\\somewhere-old\\node',
    soul: { name: SOUL, root: SOUL_ROOT, existing: 'soul' },
    install: { parts: { face: 'error', node: 'done' } },
    packageVersion: '2.0.0', // 1.4.4+: a saved state is resumed only by the package version that wrote it (makeZipRoot default)
    ...extra,
  }, null, 2), 'utf8');
}

test('auto: a previous update left step=done + autoResult -- the update still starts', async () => {
  const zipRoot = makeZipRoot('zip-stale-done');
  const stateFile = path.join(tmp, 'state-stale-done.json');
  writeStaleState(stateFile, {
    autoResult: { ok: true, from: '1.1.0', to: '1.2.0', relaunched: true, pid: 42 },
  });

  const store = receiptStore(priorReceipt());
  const engine = fakeSetupRunner();
  const { url, close } = await startServer({
    // 2.0.21: 업데이트 경로의 중계기 재측정 이음새 — 실제 중계기에 닿지 않게
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile,
    soulName: SOUL, soulRoot: SOUL_ROOT,
    auto: true,
    readReceiptFn: store.readReceiptFn,
    writeReceiptFn: store.writeReceiptFn,
    setupRunner: engine.runner,
    relaunchFaceFn: () => ({ ok: true, how: 'wscript', pid: 778 }),
    finishFn: () => ({ ok: true }),
    onQuit: () => {},
  });

  try {
    // What the screen reads before it decides anything: nothing that would
    // make enterAutoMode() render the old success instead of calling
    // startAuto().
    const st = await (await fetch(`${url}/api/state`)).json();
    assert.equal(st.auto.eligible, true);
    assert.notEqual(st.step, 'done', 'a fresh update must not open on the previous run\'s "done"');
    assert.equal(st.step, 'precheck');
    assert.equal(st.autoResult, null, 'the previous run\'s result must not be replayed');
    assert.equal(st.installError, null);
    assert.equal(st.install, null, 'the previous run\'s part badges must not be rendered');
    // and this run's zipRoot won, not the old one recorded in the file
    assert.equal(st.zipRoot, zipRoot);

    // the run the screen would now start really does start
    const started = await fetch(`${url}/api/auto`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(started.status, 202);
    const end = await waitForStep(url, 'done');
    assert.equal(end.autoResult.ok, true);
    assert.equal(end.autoResult.to, '2.0.0', 'the new result replaced the stale one');
    assert.equal(engine.calls.length, 1);
  } finally {
    await close();
  }

  // the cleared state is persisted, not only held in memory -- a browser that
  // refreshes before POST /api/auto reads the file, not the old object
  const onDisk = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(onDisk.autoResult.to, '2.0.0');
});

test('auto: a first install that failed long ago left installError -- the update still starts', async () => {
  const zipRoot = makeZipRoot('zip-stale-error');
  const stateFile = path.join(tmp, 'state-stale-error.json');
  writeStaleState(stateFile, { step: 'install', installError: 'payload-missing' });

  const store = receiptStore(priorReceipt());
  const engine = fakeSetupRunner();
  const { url, close } = await startServer({
    // 2.0.21: 업데이트 경로의 중계기 재측정 이음새 — 실제 중계기에 닿지 않게
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile,
    soulName: SOUL, soulRoot: SOUL_ROOT,
    auto: true,
    readReceiptFn: store.readReceiptFn,
    writeReceiptFn: store.writeReceiptFn,
    setupRunner: engine.runner,
    relaunchFaceFn: () => ({ ok: true, how: 'wscript', pid: 779 }),
    finishFn: () => ({ ok: true }),
    onQuit: () => {},
  });

  try {
    const st = await (await fetch(`${url}/api/state`)).json();
    assert.equal(st.auto.eligible, true);
    assert.equal(st.installError, null, 'an old failure must not be shown as this update\'s failure');
    assert.equal(st.step, 'precheck');
    assert.equal(st.autoResult, null);

    const started = await fetch(`${url}/api/auto`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(started.status, 202);
    const end = await waitForStep(url, 'done');
    assert.equal(end.autoResult.ok, true);
    assert.equal(engine.calls.length, 1);
  } finally {
    await close();
  }
});

// The ordinary (non-automatic) wizard still resumes where it left off: the
// clearing above is guarded by auto.eligible, because there a leftover step is
// exactly what a refresh is supposed to restore.
test('auto: without the flag a leftover step/installError is still restored (the wizard resumes)', async () => {
  const zipRoot = makeZipRoot('zip-stale-wizard');
  const stateFile = path.join(tmp, 'state-stale-wizard.json');
  writeStaleState(stateFile, { step: 'install', installError: 'payload-missing' });

  const { url, close } = await startServer({
    // 2.0.21: 업데이트 경로의 중계기 재측정 이음새 — 실제 중계기에 닿지 않게
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile,
    soulName: SOUL, soulRoot: SOUL_ROOT,
    auto: false,
    readReceiptFn: () => priorReceipt(),
  });
  try {
    const st = await (await fetch(`${url}/api/state`)).json();
    assert.equal(st.auto.eligible, false);
    assert.equal(st.step, 'install');
    assert.equal(st.installError, 'payload-missing');
    assert.deepEqual(st.install.parts, { face: 'error', node: 'done' });
  } finally {
    await close();
  }
});

test('auto: 엔진이 멈추면 그 단계 이름으로 멈춤을 적고, 창은 그래도 다시 연다', async () => {
  const zipRoot = makeZipRoot('zip-auto-fail');
  const store = receiptStore(priorReceipt());
  const relaunchCalls = [];
  const engine = fakeSetupRunner({
    ok: false,
    failed: { id: 'unpack', code: 'E-UNPACK', message: '부품 "face" 을(를) 푸는 중 문제가 생겼습니다.' },
  });
  const { url, close } = await startServer({
    // 2.0.21: 업데이트 경로의 중계기 재측정 이음새 — 실제 중계기에 닿지 않게
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: '2026-09-19T00:00:00.000Z', items: [] }),
    autoSelfStart: false, // 2.0.22: --auto self-start off so each test drives POST /api/auto itself
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) }, // 2.0.26: no real process scan in tests
    port: 0,
    precheckFn: async () => OK_PRECHECK,
    zipRoot,
    nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, 'state-fail.json'),
    soulName: SOUL, soulRoot: SOUL_ROOT,
    auto: true,
    readReceiptFn: store.readReceiptFn,
    writeReceiptFn: store.writeReceiptFn,
    setupRunner: engine.runner,
    relaunchFaceFn: (opts) => { relaunchCalls.push(opts); return { ok: true }; },
    finishFn: () => { throw new Error('finish must not run after a failure'); },
    onQuit: () => {},
  });
  try {
    const started = await fetch(`${url}/api/auto`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    assert.equal(started.status, 202);

    let st;
    for (let i = 0; i < 200; i++) {
      st = await (await fetch(`${url}/api/state`)).json();
      if (st.autoResult) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(st.autoResult.ok, false);
    assert.equal(st.autoResult.where, 'unpack');
    assert.equal(st.autoResult.reason, 'E-UNPACK');
    assert.equal(st.installError, 'E-UNPACK');
    assert.equal(st.step, 'auto', 'a failed run must not claim to be done');
    assert.equal(store.state.receipt.package.version, '1.9.0', '멈춘 업데이트는 판을 새 것으로 적지 않는다');

    // 설계 4-5 (review round 2, important 3): the updater already shut the
    // daemon down, so a failure with no relaunch leaves the person with no
    // window at all. The unpack stage rolled the failed part back to .prev, so
    // the window that reopens is the one that worked before the update.
    assert.equal(relaunchCalls.length, 1, 'a failed update still reopens the window');
    assert.equal(relaunchCalls[0].root, SOUL_ROOT);
    assert.equal(st.autoResult.relaunched, true);

    const frames = await readBufferedEvents(url);
    const terminal = frames.filter((f) => f.done);
    assert.equal(terminal.length, 1, 'still exactly one terminal frame');
    assert.equal(terminal[0].error, 'E-UNPACK');
    const relaunchFrame = frames.filter((f) => f.part === 'relaunch');
    assert.equal(relaunchFrame.length, 1);
    assert.equal(relaunchFrame[0].status, 'done');
  } finally {
    await close();
  }
});

test('auto(2.0.21): 계정 연결이 끝난 PC 의 업데이트는 중계기를 띄우고 검사 12·13 을 다시 재어 영수증의 대기 항목을 갈아 끼운다', async () => {
  const zipRoot = makeZipRoot('zip-auto-recheck');
  const prior = priorReceipt({ version: '2.0.19' });
  prior.setup.checks.recorded = { checks: { pass: 1, pending: 1, fail: 0 }, items: [
    { id: 'exe', num: 1, label: '실행 파일', status: 'pass', detail: 'ok' },
    { id: 'relayCodex', num: 13, label: '중계기 경유(코덱스)', status: 'pending', detail: '중계기가 응답하지 않음' },
  ] };
  const store = receiptStore(prior);
  const engine = fakeSetupRunner();
  const relayCalls = [];
  let recheckRoot = null;
  const { url, close } = await startServer({
    onlineRunner: { startRelay: async (a) => { relayCalls.push(a); return { ok: true, state: 'done', accounts: 1 }; } },
    relayRecheckFn: async (root) => { recheckRoot = root; return { at: 't', items: [{ id: 'relayCodex', num: 13, label: '중계기 경유(코덱스)', status: 'pass', detail: 'CA 번들 갱신' }] }; },
    port: 0, precheckFn: async () => OK_PRECHECK, zipRoot, nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, 'state-auto-recheck.json'), soulName: SOUL, soulRoot: SOUL_ROOT, auto: true,
    readReceiptFn: store.readReceiptFn, writeReceiptFn: store.writeReceiptFn, setupRunner: engine.runner,
    relaunchFaceFn: () => ({ ok: true, how: 'wscript', pid: 1 }), finishFn: () => ({ ok: true }), onQuit: () => {},
  });
  try {
    await fetch(`${url}/api/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const end = await waitForStep(url, 'done');
    assert.equal(end.autoResult.ok, true);
    assert.equal(relayCalls.length, 1, '중계기를 한 번 띄운다(살아 있으면 무접촉)');
    assert.ok(recheckRoot, '재측정이 돌았다');
    const rec = store.state.receipt.setup.checks.recorded;
    assert.equal(rec.items.find((c) => c.id === 'relayCodex').status, 'pass');
    assert.deepEqual(rec.checks, { pass: 2, pending: 0, fail: 0 });
    assert.equal(store.state.receipt.online.recheck.items.length, 1);
    assert.equal((await (await fetch(`${url}/api/state`)).json()).online.recheck.items[0].status, 'pass');
  } finally {
    await close();
  }
});

test('auto(2.0.22): with --auto the server starts the update by itself -- no browser page needed', async () => {
  const zipRoot = makeZipRoot('zip-auto-self');
  const store = receiptStore(priorReceipt({ version: '1.9.0' }));
  const engine = fakeSetupRunner();
  const relaunchCalls = [];
  const { url, close } = await startServer({
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: 't', items: [] }),
    autoSelfStart: true,
    port: 0, precheckFn: async () => OK_PRECHECK, zipRoot, nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, 'state-auto-self.json'), soulName: SOUL, soulRoot: SOUL_ROOT, auto: true,
    readReceiptFn: store.readReceiptFn, writeReceiptFn: store.writeReceiptFn, setupRunner: engine.runner,
    relaunchFaceFn: (o) => { relaunchCalls.push(o); return { ok: true, how: 'wscript', pid: 5 }; }, finishFn: () => ({ ok: true }), onQuit: () => {},
  });
  try {
    const end = await waitForStep(url, 'done', 400);
    assert.equal(end.autoResult.ok, true);
    assert.equal(engine.calls.length, 1, 'the engine ran exactly once without any POST');
    assert.equal(relaunchCalls.length, 1);
    assert.equal(store.state.receipt.package.version, '2.0.0');
  } finally {
    await close();
  }
});

// ---------------------------------------------------------------------------
// 2.0.66 -- IRIS Doctor at the end of an update: hands-free account preparation (one `link auto`,
// lib/doctor-prepare.mjs) and the "IRIS Doctor shortcut" hint on the last event. A fake stands in
// for the preparer: no Doctor is run.
// ---------------------------------------------------------------------------

// words that only the preparation result has (the receipt legitimately names the part `iris-doctor`)
const PREPARE_WORDS = /doctor.?prepare|"linked"|"prepared"|has-card|no-iris-key|timedOut/i;

async function runUpdate(label, { engine = fakeSetupRunner(), doctorPrepareFn, receipt = priorReceipt({ version: '1.9.0' }) } = {}) {
  const zipRoot = makeZipRoot(`zip-doctor-${label}`);
  const store = receiptStore(receipt);
  const order = [];
  const { url, close } = await startServer({
    onlineRunner: { startRelay: async () => ({ ok: true, state: 'done', accounts: 1 }) },
    relayRecheckFn: async () => ({ at: 't', items: [] }),
    autoSelfStart: false,
    holdersFn: { list: async () => [], stop: async () => ({ ok: true, stopped: [] }) },
    port: 0, precheckFn: async () => OK_PRECHECK, zipRoot, nodeDir: path.join(tmp, 'node'),
    stateFile: path.join(tmp, `state-doctor-${label}.json`), soulName: SOUL, soulRoot: SOUL_ROOT, auto: true,
    workDir: path.join(tmp, `logs-doctor-${label}`),
    readReceiptFn: store.readReceiptFn, writeReceiptFn: store.writeReceiptFn, setupRunner: engine.runner,
    relaunchFaceFn: () => { order.push('relaunch'); return { ok: true, how: 'wscript', pid: 9 }; },
    finishFn: () => ({ ok: true }), onQuit: () => {},
    ...(doctorPrepareFn ? { doctorPrepareFn: async (opts) => { order.push('doctor'); return doctorPrepareFn(opts, store); } } : {}),
  });
  try {
    await fetch(`${url}/api/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const want = engine.fails ? 'auto' : 'done';
    const end = await waitForStep(url, want, 400);
    const frames = await readBufferedEvents(url);
    const log = fs.readFileSync(path.join(tmp, `logs-doctor-${label}`, 'server.log'), 'utf8');
    return { end, frames, store, order, log };
  } finally {
    await close();
  }
}

test('auto (2.0.66): the update asks Doctor for the hands-free preparation exactly once -- after the new version is recorded, before the window reopens; never when the update failed', async () => {
  const calls = [];
  const ok = await runUpdate('once', { doctorPrepareFn: async (opts, store) => { calls.push({ ...opts, versionThen: store.state.receipt.package.version }); return { called: true, ok: true, exit: 0, timedOut: false, ms: 3, claude: { linked: true, why: 'linked' }, codex: { prepared: false, why: 'ready' } }; } });
  assert.equal(ok.end.autoResult.ok, true);
  assert.equal(calls.length, 1, 'once per update');
  assert.equal(calls[0].root, SOUL_ROOT);
  assert.equal(calls[0].noUserEnv, false);
  assert.equal(calls[0].versionThen, '2.0.0', 'the receipt already says the new version');
  assert.deepEqual(ok.order, ['doctor', 'relaunch'], 'before the IRIS window is reopened');
  assert.match(ok.log, /doctor prepare \(update\): ok claude=linked codex=ready \(3ms\)/);

  // the engine stops -> the update failed -> Doctor is not asked
  let asked = 0;
  const failing = fakeSetupRunner({ ok: false, failed: { id: 'unpack', code: 'E-UNPACK', message: 'x' } });
  failing.fails = true;
  const bad = await runUpdate('failed', { engine: failing, doctorPrepareFn: async () => { asked += 1; return { called: false, why: 'no-doctor' }; } });
  assert.equal(bad.end.autoResult.ok, false);
  assert.equal(asked, 0);
});

test('auto (2.0.66): whatever the preparation answers -- or throws -- the update result, the receipt and the events are the same', async () => {
  const outcomes = {
    made: async () => ({ called: true, ok: true, exit: 0, timedOut: false, ms: 1, claude: { linked: true, why: 'linked' }, codex: { prepared: true, why: 'prepared' } }),
    notCalled: async () => ({ called: false, why: 'rehearsal' }),
    failed: async () => ({ called: true, ok: false, exit: 2, timedOut: false, ms: 1, claude: null, codex: null }),
    timedOut: async () => ({ called: true, ok: false, exit: null, timedOut: true, alive: true, ms: 20000, claude: null, codex: null }),
    thrown: async () => { throw new Error('boom'); },
  };
  // the receipt without its time stamps (when the update ran, when each stage was reset)
  const strip = (r) => { const c = JSON.parse(JSON.stringify(r)); if (c.update) delete c.update.at; for (const s of Object.values(c.setup ?? {})) delete s.resetAt; return c; };
  const seen = {};
  for (const [i, [name, fn]] of Object.entries(outcomes).entries()) {
    // the label goes into temp file names that the state echoes back, so it must not contain the words looked for below
    const run = await runUpdate(`same-${i}`, { doctorPrepareFn: fn });
    seen[name] = { result: run.end.autoResult, step: run.end.step, receipt: strip(run.store.state.receipt), frames: run.frames.map((f) => [f.part, f.status, f.done === true]) };
    assert.ok(!PREPARE_WORDS.test(JSON.stringify(run.store.state.receipt)), `${name}: the receipt carries the preparation result`);
    assert.ok(!PREPARE_WORDS.test(JSON.stringify(run.end)), `${name}: the state carries the preparation result`);
    assert.equal((run.log.match(/doctor prepare \(update\)/g) ?? []).length, 1, `${name}: exactly one log line`);
  }
  assert.equal(seen.made.result.ok, true);
  for (const name of Object.keys(outcomes)) assert.deepEqual(seen[name], seen.made, `${name} must end exactly like "made"`);
});

test('auto (2.0.66): the last event carries doctorShortcut only when the receipt says the desktop shortcut was made AND that file is there right now', async () => {
  const lnk = path.join(tmp, 'doctor-lnk', 'IRIS Doctor.lnk'); // a stand-in file: the server only asks "is it there?"
  fs.mkdirSync(path.dirname(lnk), { recursive: true });
  fs.writeFileSync(lnk, 'lnk');
  const withShortcut = priorReceipt({ version: '1.9.0' });
  withShortcut.setup.relay.recorded = { doctorShortcut: { status: 'created', desktop: { ok: true, path: lnk }, startMenu: { ok: false, path: null, cause: 'x' } } };
  const a = await runUpdate('hint-yes', { receipt: withShortcut, doctorPrepareFn: async () => ({ called: false, why: 'no-doctor' }) });
  const lastA = a.frames.find((f) => f.done);
  assert.equal(lastA.doctorShortcut, true);
  // not made (a rehearsal, a failure, a foreign shortcut left alone, or an install from before 2.0.66 whose relay stage did not re-run),
  // or made once but deleted since -- the record alone is not believed
  const deleted = { doctorShortcut: { status: 'created', desktop: { ok: true, path: path.join(tmp, 'doctor-lnk', 'deleted', 'IRIS Doctor.lnk') }, startMenu: { ok: false, path: null, cause: 'x' } } };
  for (const [label, recorded] of [['deleted-since', deleted], ['skipped', { doctorShortcut: { status: 'skipped', reason: 'x' } }], ['foreign', { doctorShortcut: { status: 'failed', desktop: { ok: false, path: null, foreign: true, cause: 'x' }, startMenu: { ok: false, path: null, cause: 'x' } } }], ['none', {}]]) {
    const r = priorReceipt({ version: '1.9.0' });
    r.setup.relay.recorded = recorded;
    const b = await runUpdate(`hint-${label}`, { receipt: r, doctorPrepareFn: async () => ({ called: false, why: 'no-doctor' }) });
    const last = b.frames.find((f) => f.done);
    assert.equal('doctorShortcut' in last, false, `${label}: the key is absent, the event keeps its 2.0.65 shape`);
  }
});

// 2.0.69 (2026-12-02 decision: the door to IRIS Doctor is the Start menu; no desktop shortcut for new installs, an existing one is left alone).
// The update-done note picks its hint from these two keys, so each must say only what is true right now.
test('auto (2.0.69): the last event carries doctorStartMenu when the Start menu shortcut is recorded AND there, and doctorShortcut only for a desktop one that is still there', async () => {
  const dir = path.join(tmp, 'doctor-lnk-269');
  const menu = path.join(dir, 'p', 'IRIS Doctor.lnk');
  const desk = path.join(dir, 'd', 'IRIS Doctor.lnk');
  for (const f of [menu, desk]) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, 'lnk'); }
  const gone = path.join(dir, 'gone', 'IRIS Doctor.lnk');
  const cases = [
    // a new 2.0.69 install, then an update: Start menu only
    ['new', { status: 'kept', desktop: { ok: false, path: null, absent: true }, startMenu: { ok: true, path: menu, kept: true } }, { doctorStartMenu: true }],
    // installed by 2.0.66-2.0.68 and the person kept the desktop one: both keys
    ['old-kept', { status: 'kept', desktop: { ok: true, path: desk, kept: true }, startMenu: { ok: true, path: menu, kept: true } }, { doctorStartMenu: true, doctorShortcut: true }],
    // installed by 2.0.66-2.0.68 and the person deleted the desktop one: it is not claimed (and nothing recreates it)
    ['old-deleted', { status: 'kept', desktop: { ok: false, path: null, absent: true }, startMenu: { ok: true, path: menu, kept: true } }, { doctorStartMenu: true }],
    // the Start menu one was deleted since: not claimed either
    ['menu-gone', { status: 'created', desktop: { ok: false, path: null, absent: true }, startMenu: { ok: true, path: gone } }, {}],
    // the Start menu place failed on a PC that still has the old desktop one
    ['desktop-only', { status: 'partial', desktop: { ok: true, path: desk, kept: true }, startMenu: { ok: false, path: null, cause: 'x' } }, { doctorShortcut: true }],
  ];
  for (const [label, doctorShortcut, want] of cases) {
    const r = priorReceipt({ version: '1.9.0' });
    r.setup.relay.recorded = { doctorShortcut };
    const run = await runUpdate(`menu-${label}`, { receipt: r, doctorPrepareFn: async () => ({ called: false, why: 'no-doctor' }) });
    const last = run.frames.find((f) => f.done);
    const got = {};
    for (const k of ['doctorStartMenu', 'doctorShortcut']) if (k in last) got[k] = last[k];
    assert.deepEqual(got, want, label);
  }
  assert.ok(fs.existsSync(desk) && fs.existsSync(menu), 'the update neither deletes nor moves the stand-in shortcuts');
  assert.ok(!fs.existsSync(gone), 'and does not create one at a recorded place that is empty');
});

// ---------------------------------------------------------------------------
// 2.0.66 — the update must start exactly once.
//
// beginAuto() used to look at "is an update running?" and only raise the flag
// after it had waited for the process listing. A second entry that arrived in
// between (two POSTs from the page, or a POST plus the 800 ms self-start) passed
// the same look and a second runAuto started beside the first: two unpacks, two
// receipt writers, two relay starts, two window reopens. The flag is now raised
// before the first wait. These tests HOLD the process listing open on purpose
// and enter a second time while it is held -- they do not switch the timer off
// and do not depend on how fast this PC is.
// ---------------------------------------------------------------------------

function heldGate() {
  let open;
  const promise = new Promise((resolve) => { open = resolve; });
  return { promise, open };
}

async function until(what, cond, { ms = 15000, every = 20 } = {}) {
  const end = Date.now() + ms;
  for (;;) {
    if (await cond()) return;
    if (Date.now() > end) assert.fail(`timed out waiting for: ${what}`);
    await new Promise((r) => setTimeout(r, every));
  }
}

async function startRaceServer(label, { selfStart, list, stop }) {
  const zipRoot = makeZipRoot(`zip-race-${label}`);
  const store = receiptStore(priorReceipt({ version: '1.9.0' }));
  const engine = fakeSetupRunner();
  const counts = { list: 0, stop: 0, relay: 0, relaunch: 0, finish: 0 };
  const stateFile = path.join(tmp, `state-race-${label}.json`);
  const logDir = path.join(tmp, `logs-race-${label}`);
  const srv = await startServer({
    onlineRunner: { startRelay: async () => { counts.relay += 1; return { ok: true, state: 'done', accounts: 1 }; } },
    relayRecheckFn: async () => ({ at: 't', items: [] }),
    autoSelfStart: selfStart,
    holdersFn: {
      list: async (root) => { counts.list += 1; return list(root, counts); },
      stop: async (root, hs) => { counts.stop += 1; return stop ? stop(root, hs) : { ok: true, stopped: hs.map((h) => h.pid) }; },
    },
    doctorPrepareFn: async () => ({ called: false, why: 'no-doctor' }),
    port: 0, precheckFn: async () => OK_PRECHECK, zipRoot, nodeDir: path.join(tmp, 'node'),
    stateFile, soulName: SOUL, soulRoot: SOUL_ROOT, auto: true, workDir: logDir,
    readReceiptFn: store.readReceiptFn, writeReceiptFn: store.writeReceiptFn, setupRunner: engine.runner,
    relaunchFaceFn: () => { counts.relaunch += 1; return { ok: true, how: 'wscript', pid: 9 }; },
    finishFn: () => { counts.finish += 1; return { ok: true }; }, onQuit: () => {},
  });
  const posts = [];
  const post = () => {
    const p = (async () => {
      const res = await fetch(`${srv.url}/api/auto`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      return { status: res.status, body: await res.json() };
    })();
    posts.push(p);
    return p;
  };
  const serverLog = () => { try { return fs.readFileSync(path.join(logDir, 'server.log'), 'utf8'); } catch { return ''; } };
  // close only after every request of this test has been answered: a request still in flight keeps its socket
  // past server.close() for the whole keep-alive time, and a failing test would look like a hanging one.
  const close = async () => { await Promise.allSettled(posts); await srv.close(); };
  return { ...srv, close, post, counts, engine, store, stateFile, serverLog };
}

// a made-up program entry: the stop function is a fake too, nothing on this PC is looked up or closed
const FAKE_HOLDER = [{ name: 'iris-made-up', pid: 1 }];

test('auto (2.0.66, entry race): two requests while the process listing is still pending -> listing, closing, the run and the relay start happen exactly once; the second request is told "already running"', async () => {
  const hold = heldGate();
  const s = await startRaceServer('two-posts', { selfStart: false, list: async () => { await hold.promise; return FAKE_HOLDER; } });
  try {
    const first = s.post(); // stays inside beginAuto, waiting for the listing
    await until('the first entry reaches the process listing', () => s.counts.list === 1);

    // enters while the first is still held. It must be answered at once; if it (wrongly) goes on to the listing
    // as well, this fails here instead of hanging on a request that never returns.
    const secondPending = s.post();
    let second = null;
    await until('the second entry is answered', async () => {
      if (s.counts.list > 1) return true;
      second = await Promise.race([secondPending, new Promise((r) => setTimeout(() => r(null), 5))]);
      return second !== null;
    });
    assert.equal(s.counts.list, 1, 'the second entry must not get past "is an update running?"');
    assert.equal(second.status, 202);
    assert.deepEqual(second.body, { ok: true, running: true }, 'the second entry is told an update is already running');
    assert.equal(s.counts.list, 1, 'the second entry did not list processes again');
    assert.equal(s.engine.calls.length, 0, 'nothing has run yet -- the first entry is still held');

    hold.open();
    const one = await first;
    assert.equal(one.status, 202);
    assert.equal(one.body.running, undefined);
    assert.equal(one.body.from, '1.9.0');
    await waitForStep(s.url, 'done', 400);

    assert.deepEqual(s.counts, { list: 1, stop: 1, relay: 1, relaunch: 1, finish: 1 });
    assert.equal(s.engine.calls.length, 1, 'the setup engine ran once');
    assert.equal(s.store.state.receipt.package.version, '2.0.0');
    assert.equal((await readBufferedEvents(s.url)).filter((f) => f.done).length, 1, 'exactly one terminal frame');
  } finally {
    hold.open();
    await s.close();
  }
});

test('auto (2.0.66, entry race): a request and the --auto self-start (timer left ON) while the listing is pending -> still exactly one run', async () => {
  const hold = heldGate();
  const s = await startRaceServer('post-and-selfstart', { selfStart: true, list: async () => { await hold.promise; return FAKE_HOLDER; } });
  const selfStartLine = () => /auto self-start: (\d+) (\{.*\})/.exec(s.serverLog());
  try {
    const posted = s.post();
    await until('one entry reaches the process listing', () => s.counts.list === 1);
    // Whichever of the two got in first is held. The other one is answered at once: the POST by its response,
    // the self-start by its log line. Wait for the one that is NOT held -- never for a fixed time.
    let early = null;
    await until('the entry that is not held is answered', async () => {
      if (s.counts.list > 1) return true; // both got in: the assertion below reports it
      const line = selfStartLine();
      if (line) { early = { who: 'self-start', status: Number(line[1]), body: JSON.parse(line[2]) }; return true; }
      const settled = await Promise.race([posted, new Promise((r) => setTimeout(() => r(null), 5))]);
      if (settled) { early = { who: 'post', ...settled }; return true; }
      return false;
    });
    assert.equal(s.counts.list, 1, 'the second entry must not get past "is an update running?"');
    assert.equal(early.status, 202);
    assert.deepEqual(early.body, { ok: true, running: true }, `${early.who} came second and is told an update is already running`);
    assert.equal(s.engine.calls.length, 0);

    hold.open();
    await waitForStep(s.url, 'done', 400);
    const viaPost = await posted;
    await until('the self-start has been answered too', () => selfStartLine() !== null);
    const line = selfStartLine();
    const answers = [viaPost.body, JSON.parse(line[2])];
    assert.equal(answers.filter((b) => b.running === true).length, 1, 'one of the two was "already running"');
    assert.equal(answers.filter((b) => b.from === '1.9.0').length, 1, 'the other one started the update');

    assert.deepEqual(s.counts, { list: 1, stop: 1, relay: 1, relaunch: 1, finish: 1 });
    assert.equal(s.engine.calls.length, 1);
  } finally {
    hold.open();
    await s.close();
  }
});

test('auto (2.0.66, entry race): when the first entry fails BEFORE the run is handed over, the claim is released -- the next entry starts the update', async () => {
  // The failure: the progress file cannot be written at the moment beginAuto saves "step = auto"
  // (its temp name is occupied by a folder). Before 2.0.66 that left "running" raised for good.
  let trap = null;
  const s = await startRaceServer('released', {
    selfStart: false,
    list: async (root, counts) => {
      if (counts.list === 1) { trap = `${s.stateFile}.tmp`; fs.mkdirSync(trap, { recursive: true }); }
      return [];
    },
  });
  try {
    const failed = await s.post();
    assert.equal(failed.status, 500, 'the first entry fails before the run starts');
    assert.equal(s.engine.calls.length, 0);
    assert.equal(s.counts.relay, 0);

    fs.rmSync(trap, { recursive: true, force: true }); // the cause is gone
    const again = await s.post();
    assert.equal(again.status, 202);
    assert.equal(again.body.running, undefined, 'not "already running": the failed entry released its claim');
    assert.equal(again.body.from, '1.9.0');
    await waitForStep(s.url, 'done', 400);
    assert.equal(s.engine.calls.length, 1);
    assert.deepEqual(s.counts, { list: 2, stop: 0, relay: 1, relaunch: 1, finish: 1 });
  } finally {
    if (trap) fs.rmSync(trap, { recursive: true, force: true });
    await s.close();
  }
});
