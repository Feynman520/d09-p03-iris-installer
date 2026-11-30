// 「하루 한 번 새 판 · 공지 확인」 알림 표시 — `<영혼>\_agent\checkin\told.json` (installer/setup/checkin.mjs)
//
// 설치 화면 ⑤ 의 체크 값(결정 기록의 `checkin`)이 표시 파일 한 장이 되는 길만 본다. 전부 임시 폴더 —
// 진짜 설치 폴더 · 네트워크에 닿지 않는다(설치기는 아무것도 보내지 않는다. 표시 파일만 쓴다).
//
// 창과의 약속: {"told":true,"by":"installer","enabled":true|false} · 값이 없으면 쓰지 않음 ·
// 이미 있으면 덮지 않음(체크를 끈 경우에만 enabled:false 로 고침) · 같은 폴더의 창 파일은 건드리지 않음 ·
// 실패해도 설치를 멈추지 않음.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  writeCheckinTold, checkinDecision, checkinToldPath, checkinDir, toldRecord, CHECKIN_TOLD_BY,
} from '../installer/setup/checkin.mjs';
import { runSetup, STAGES } from '../installer/setup/engine.mjs';
import { writeReceipt, newReceiptV2 } from '../installer/lib/receipt.mjs';

const tmp = fs.mkdtempSync(path.join(process.env.IRIS_TEST_TMP || os.tmpdir(), 'checkin-'));
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

let seq = 0;
function newRoot(label) {
  const root = path.join(tmp, `${label}-${seq += 1}`);
  fs.mkdirSync(path.join(root, '_agent', 'setup'), { recursive: true });
  return root;
}
function ctxFor(root, decisions, extra = {}) {
  const lines = [];
  return { root, fs, decisions, log: (l) => lines.push(String(l)), lines, ...extra };
}
const ON = '{"told":true,"by":"installer","enabled":true}';
const OFF = '{"told":true,"by":"installer","enabled":false}';
const readText = (root) => fs.readFileSync(checkinToldPath(root), 'utf8');
// 창이 쓴 파일을 흉내 낸다(같은 폴더의 다른 세 파일 포함).
function seed(root, files) {
  fs.mkdirSync(checkinDir(root), { recursive: true });
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(checkinDir(root), name), text, 'utf8');
}

test('자리와 모양: _agent\\checkin\\told.json · 칸은 told · by · enabled 셋', () => {
  const root = newRoot('shape');
  assert.equal(checkinToldPath(root), path.join(root, '_agent', 'checkin', 'told.json'));
  assert.equal(CHECKIN_TOLD_BY, 'installer');
  assert.equal(JSON.stringify(toldRecord(true)), ON);
  assert.equal(JSON.stringify(toldRecord(false)), OFF);
});

test('결정 기록의 checkin 은 참/거짓 그 값일 때만 "알렸다"이다 — 그 밖은 전부 "알리지 않음"', () => {
  assert.equal(checkinDecision({ checkin: true }), true);
  assert.equal(checkinDecision({ checkin: false }), false);
  for (const d of [null, undefined, {}, { checkin: null }, { checkin: 'true' }, { checkin: 'false' }, { checkin: 1 }, { checkin: 0 }, { checkin: {} }]) {
    assert.equal(checkinDecision(d), null, JSON.stringify(d));
  }
});

test('체크 켬 → {"told":true,"by":"installer","enabled":true} (폴더가 없으면 만들고, 임시 파일을 남기지 않는다)', () => {
  const root = newRoot('on');
  const ctx = ctxFor(root, { interview: true, nodes: [], checkin: true });
  const r = writeCheckinTold(ctx);
  assert.deepEqual({ written: r.written, reason: r.reason, enabled: r.enabled }, { written: true, reason: 'new', enabled: true });
  assert.equal(readText(root), ON, '글자까지 창과의 약속 그대로');
  assert.deepEqual(fs.readdirSync(checkinDir(root)), ['told.json'], '표시 파일 하나뿐 — 임시 파일 · 창의 파일을 만들지 않는다');
  assert.equal(ctx.lines.length, 1, '기록 한 줄');
  assert.ok(!ctx.lines[0].includes(root), '기록에 경로를 싣지 않는다');
});

test('체크 끔 → enabled:false', () => {
  const root = newRoot('off');
  const r = writeCheckinTold(ctxFor(root, { checkin: false }));
  assert.deepEqual({ written: r.written, reason: r.reason, enabled: r.enabled }, { written: true, reason: 'new', enabled: false });
  assert.equal(readText(root), OFF);
});

test('값 없음(옛 화면 · 무인 설치) → 파일도 폴더도 만들지 않는다 — "켬"으로 치지 않는다', () => {
  for (const decisions of [null, undefined, {}, { interview: true, nodes: [] }, { checkin: null }, { checkin: 'true' }, { checkin: 1 }]) {
    const root = newRoot('absent');
    const ctx = ctxFor(root, decisions);
    const r = writeCheckinTold(ctx);
    assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'not-asked' }, JSON.stringify(decisions));
    assert.equal(fs.existsSync(checkinDir(root)), false, '폴더조차 만들지 않는다');
  }
  // 이미 창이 쓴 표시가 있는 PC 에서도 값이 없으면 손대지 않는다.
  const root = newRoot('absent-existing');
  seed(root, { 'told.json': '{"told":true,"by":"window"}' });
  writeCheckinTold(ctxFor(root, { interview: true }));
  assert.equal(readText(root), '{"told":true,"by":"window"}');
});

test('이미 있는 told.json(창이 쓴 것): 체크 켬이면 한 글자도 바꾸지 않는다', () => {
  for (const prior of ['{"told":true,"by":"window"}', '{"told":true,"by":"window","enabled":false}', '{\n  "told": true,\n  "by": "window",\n  "at": "2026-11-30"\n}\n', '깨진 글 {']) {
    const root = newRoot('keep');
    seed(root, { 'told.json': prior });
    const before = fs.statSync(checkinToldPath(root)).mtimeMs;
    const r = writeCheckinTold(ctxFor(root, { checkin: true }));
    assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'kept' });
    assert.equal(readText(root), prior, '사용자가 창에서 정한 것(끔 포함)을 덮지 않는다');
    assert.equal(fs.statSync(checkinToldPath(root)).mtimeMs, before, '다시 쓰지도 않는다');
    assert.deepEqual(fs.readdirSync(checkinDir(root)), ['told.json']);
  }
});

test('이미 있는 told.json: 체크 끔이면 enabled:false 로 고쳐 쓴다 — 다른 칸은 읽은 그대로', () => {
  const a = newRoot('turn-off');
  seed(a, { 'told.json': '{"told":true,"by":"window"}' });
  const r = writeCheckinTold(ctxFor(a, { checkin: false }));
  assert.deepEqual({ written: r.written, reason: r.reason, enabled: r.enabled }, { written: true, reason: 'turned-off', enabled: false });
  assert.equal(readText(a), '{"told":true,"by":"window","enabled":false}');

  // 켜져 있던 것도 끈다. 창이 적어 둔 다른 칸은 남는다.
  const b = newRoot('turn-off-on');
  seed(b, { 'told.json': '{"told":true,"by":"window","enabled":true,"at":"2026-11-30T00:00:00.000Z"}' });
  writeCheckinTold(ctxFor(b, { checkin: false }));
  assert.deepEqual(JSON.parse(readText(b)), { told: true, by: 'window', enabled: false, at: '2026-11-30T00:00:00.000Z' });

  // 창이 예전의 "끔"을 따른 뒤 적어 둔 applied 표시는 뗀다 — 이번에 새로 끈 것을 창이 다음에 켜질 때 한 번 더 따르게.
  const b2 = newRoot('turn-off-applied');
  seed(b2, { 'told.json': '{"told":true,"by":"installer","enabled":true,"applied":true}' });
  writeCheckinTold(ctxFor(b2, { checkin: false }));
  assert.deepEqual(JSON.parse(readText(b2)), { told: true, by: 'installer', enabled: false });

  // 이미 꺼져 있으면 다시 쓰지 않는다(되풀이 실행 변경 0).
  const c = newRoot('already-off');
  seed(c, { 'told.json': '{"told":true,"by":"window","enabled":false}' });
  const before = fs.statSync(checkinToldPath(c)).mtimeMs;
  assert.equal(writeCheckinTold(ctxFor(c, { checkin: false })).reason, 'already-off');
  assert.equal(readText(c), '{"told":true,"by":"window","enabled":false}');
  assert.equal(fs.statSync(checkinToldPath(c)).mtimeMs, before);

  // 읽히지 않는 파일(깨짐 · 객체 아님 · 알렸다는 칸 없음)도 끄는 쪽은 따른다.
  for (const [prior, want] of [
    ['깨진 글 {', { told: true, by: 'installer', enabled: false }],
    ['[1,2]', { told: true, by: 'installer', enabled: false }],
    ['{"enabled":true}', { enabled: false, told: true, by: 'installer' }],
    ['\uFEFF{"told":true,"by":"window"}', { told: true, by: 'window', enabled: false }],
  ]) {
    const root = newRoot('turn-off-odd');
    seed(root, { 'told.json': prior });
    assert.equal(writeCheckinTold(ctxFor(root, { checkin: false })).reason, 'turned-off', prior);
    assert.deepEqual(JSON.parse(readText(root)), want, prior);
    assert.deepEqual(fs.readdirSync(checkinDir(root)), ['told.json'], '임시 파일을 남기지 않는다');
  }
});

test('같은 폴더의 창 파일(install.json · sent.json · notices.json)은 만들지도 고치지도 지우지도 않는다', () => {
  const windowFiles = {
    'install.json': '{"id":"00000000-0000-4000-8000-000000000000"}',
    'sent.json': '{"day":"2026-11-30"}',
    'notices.json': '[]',
  };
  for (const [checkin, told] of [[true, null], [false, null], [true, '{"told":true,"by":"window"}'], [false, '{"told":true,"by":"window"}']]) {
    const root = newRoot('neighbors');
    seed(root, told == null ? windowFiles : { ...windowFiles, 'told.json': told });
    const stamps = Object.keys(windowFiles).map((n) => fs.statSync(path.join(checkinDir(root), n)).mtimeMs);
    writeCheckinTold(ctxFor(root, { checkin }));
    assert.deepEqual(fs.readdirSync(checkinDir(root)).sort(), ['install.json', 'notices.json', 'sent.json', 'told.json']);
    Object.entries(windowFiles).forEach(([name, text], i) => {
      assert.equal(fs.readFileSync(path.join(checkinDir(root), name), 'utf8'), text, name);
      assert.equal(fs.statSync(path.join(checkinDir(root), name)).mtimeMs, stamps[i], `${name} 을 다시 쓰지 않는다`);
    });
  }
  // 표시가 없는 새 설치에서도 창의 파일을 대신 만들지 않는다.
  const fresh = newRoot('neighbors-fresh');
  writeCheckinTold(ctxFor(fresh, { checkin: true }));
  for (const name of Object.keys(windowFiles)) assert.equal(fs.existsSync(path.join(checkinDir(fresh), name)), false, name);
});

test('되풀이 실행: 두 번 돌려도 같은 파일(두 번째는 쓰지 않는다)', () => {
  for (const [checkin, text, second] of [[true, ON, 'kept'], [false, OFF, 'already-off']]) {
    const root = newRoot('again');
    assert.equal(writeCheckinTold(ctxFor(root, { checkin })).reason, 'new');
    const before = fs.statSync(checkinToldPath(root)).mtimeMs;
    assert.equal(writeCheckinTold(ctxFor(root, { checkin })).reason, second);
    assert.equal(readText(root), text);
    assert.equal(fs.statSync(checkinToldPath(root)).mtimeMs, before);
  }
});

test('쓰기 실패는 던지지 않는다 — 기록 한 줄만 남기고 돌아온다(설치는 계속)', () => {
  // ① 쓰기 자체가 실패(디스크 가득 · 권한 없음)
  const a = newRoot('fail-write');
  const failWrite = { ...fs, writeFileSync: () => { throw new Error('ENOSPC: no space left'); } };
  const ctxA = ctxFor(a, { checkin: true }, { fs: failWrite });
  let r;
  assert.doesNotThrow(() => { r = writeCheckinTold(ctxA); });
  assert.deepEqual({ written: r.written, reason: r.reason }, { written: false, reason: 'failed' });
  assert.match(r.error, /ENOSPC/);
  assert.equal(fs.existsSync(checkinToldPath(a)), false);
  assert.equal(ctxA.lines.length, 1);
  assert.match(ctxA.lines[0], /쓰지 못했습니다\(설치는 계속합니다/);

  // ② 이름 바꾸기가 실패 → 우리 임시 파일만 치우고, 있던 표시는 그대로
  const b = newRoot('fail-rename');
  seed(b, { 'told.json': '{"told":true,"by":"window"}', 'install.json': '{}' });
  const failRename = { ...fs, renameSync: () => { throw new Error('EPERM: operation not permitted'); } };
  assert.doesNotThrow(() => { r = writeCheckinTold(ctxFor(b, { checkin: false }, { fs: failRename })); });
  assert.equal(r.reason, 'failed');
  assert.equal(readText(b), '{"told":true,"by":"window"}', '반쯤 쓰인 표시가 없다');
  assert.deepEqual(fs.readdirSync(checkinDir(b)).sort(), ['install.json', 'told.json'], '임시 파일을 치웠고 이웃 파일은 그대로');

  // ③ 그 자리가 폴더가 아니라 파일(누가 막아 둠)
  const c = newRoot('fail-notdir');
  fs.writeFileSync(checkinDir(c), 'x', 'utf8');
  assert.doesNotThrow(() => { r = writeCheckinTold(ctxFor(c, { checkin: true })); });
  assert.equal(r.reason, 'failed');
  assert.equal(fs.readFileSync(checkinDir(c), 'utf8'), 'x', '막아 둔 파일을 지우거나 바꾸지 않는다');

  // ④ 기록 함수가 터져도 · 설치 폴더 값이 없어도 던지지 않는다
  const d = newRoot('fail-log');
  assert.doesNotThrow(() => { r = writeCheckinTold({ root: d, fs, decisions: { checkin: true }, log: () => { throw new Error('log broke'); } }); });
  assert.equal(r.reason, 'new');
  assert.doesNotThrow(() => { r = writeCheckinTold({ fs, decisions: { checkin: true }, log: () => {} }); });
  assert.equal(r.reason, 'failed');
});

test('그 자리가 설치 폴더 밖을 가리키는 연결(정션)이면 밖에 쓰지 않는다', (t) => {
  const root = newRoot('junction');
  const outside = path.join(tmp, `outside-${seq += 1}`);
  fs.mkdirSync(outside, { recursive: true });
  try {
    fs.symlinkSync(outside, checkinDir(root), 'junction');
  } catch {
    t.skip('이 PC 에서는 연결 폴더를 만들 수 없다');
    return;
  }
  let r;
  assert.doesNotThrow(() => { r = writeCheckinTold(ctxFor(root, { checkin: true })); });
  assert.equal(r.reason, 'failed');
  assert.deepEqual(fs.readdirSync(outside), [], '설치 폴더 밖에는 아무것도 쓰지 않는다');
});

test('엔진: 결정 기록의 checkin 이 마지막 단계(⑨)의 ctx 까지 그대로 간다', async () => {
  for (const checkin of [true, false, undefined]) {
    const root = newRoot('engine');
    writeReceipt(root, newReceiptV2({ root, name: path.basename(root), manifest: { package: { version: '2.0.0' } }, createdBy: 'test' }));
    const decisions = { schema: 1, interview: true, nodes: [], ...(checkin === undefined ? {} : { checkin }) };
    const modules = {};
    let result = null;
    for (const id of STAGES) {
      modules[id] = async (ctx) => {
        // ⑨ 자리에서 진짜 함수를 부른다 — 서버가 준 결정 기록 → 엔진 → 단계 ctx → 표시 파일.
        if (id === 'checks') result = writeCheckinTold(ctx);
        return { recorded: {}, pending: [] };
      };
    }
    const res = await runSetup({
      root, fs, decisions, choice: { subscriptions: ['claude'], leadAgent: 'claude' },
      manifest: { package: { name: 'IRIS', version: '2.0.0' } }, lock: { parts: {} },
      run: async () => ({ code: 0, out: '', err: '' }), env: { PATH: 'C:\\windows' }, offline: true,
    }, { modules });
    assert.equal(res.ok, true);
    if (checkin === undefined) {
      assert.equal(result.reason, 'not-asked');
      assert.equal(fs.existsSync(checkinDir(root)), false);
    } else {
      assert.equal(result.reason, 'new');
      assert.equal(readText(root), checkin ? ON : OFF);
    }
  }
});
