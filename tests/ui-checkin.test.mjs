// 설치 화면 ⑤ 「이대로 설치할까요」의 「하루 한 번 새 판 · 공지 확인」 알림과 체크(`sum-checkin`).
//
// 새로 설치하는 사람에게는 이 화면이 알린다 — 설치된 IRIS 창이 하루에 한 번 새 판 · 공지를 확인하면서 무작위 설치 번호와
// 판 번호만 보낸다는 것을. 그래서 **글이 사용자가 정한 문장 그대로인지**, 체크가 켜진 채로 시작하는지, 그 값이 요약 확인
// 요청(POST /api/summary/confirm)에 참/거짓으로 실리는지를 본다. 브라우저 · 진짜 서버 · 네트워크 없이(가짜 DOM · 가짜 fetch).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const UI = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'installer', 'ui');
const html = fs.readFileSync(path.join(UI, 'index.html'), 'utf8');
const script = /<script type="module">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-ui-checkin-'));
after(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const card = (id) => new RegExp(`<section class="card" id="card-${id}"[\\s\\S]*?</section>`).exec(html)?.[0] ?? '';

// 사용자가 정한 글 — 낱말을 바꾸지 않는다(줄만 나눈다).
const TITLE = '하루 한 번 새 판 · 공지 확인';
const SENTENCES = [
  '하루에 한 번 새 판과 공지가 있는지 확인합니다.',
  '공지를 확인할 때 무작위 설치 번호와 지금 쓰는 판 번호만 IRIS 서버로 보냅니다(이 판에 맞는 안내를 받고, IRIS가 몇 대에서 쓰이는지 세는 데 씁니다).',
  '대화 · 파일 · 폴더 이름 · 계정에 관한 것은 아무것도 보내지 않습니다.',
  '지금 끄거나 나중에 설정 → 업데이트·정보에서 끌 수 있습니다.',
];
// 문장 앞의 꼬리표(2026-12-03 사용자가 고른 모양) — 문장과 같은 순서.
const LABELS = ['하는 일', '보내는 것', '안 보내는 것', '끄는 법'];

test('⑤ 요약 화면: 켜진 체크 하나와 알림 글 전문이 「만들어질 작업 폴더」 아래 · 단추 줄 위에 있다', () => {
  const c = card('summary');
  assert.ok(c, '요약 카드');
  const block = /<label class="pick"[^>]*>[\s\S]*?<\/label>/.exec(c)?.[0] ?? '';
  assert.ok(block, '화면의 다른 체크와 같은 모양(label.pick)');
  assert.match(block, /<input type="checkbox" id="sum-checkin" checked>/, '켜진 채로 시작');
  assert.ok(block.includes(`<b>${TITLE}</b>`), '제목');
  // 2026-12-03(컴퓨터실 점검 — 사용자가 고른 「꼬리표 줄」): 문장마다 앞에 꼬리표 낱말 하나. 문장의 낱말은 그대로다.
  SENTENCES.forEach((s, i) => assert.ok(block.includes(`<span class="k">${LABELS[i]}</span><span class="v">${s}</span>`), `꼬리표 + 본문 문장: ${LABELS[i]} · ${s.slice(0, 24)}…`));
  assert.equal((block.match(/<span class="k">/g) || []).length, LABELS.length, '꼬리표는 넷뿐');
  assert.equal((block.match(/<span class="facts">/g) || []).length, 1, '꼬리표 줄 묶음 하나');
  // 글은 제목 + (꼬리표 + 문장) 넷이 전부다(덧붙이거나 뺀 낱말이 없다).
  const text = block.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  assert.equal(text, [TITLE, ...SENTENCES.flatMap((s, i) => [LABELS[i], s])].join(' '));
  // 꼬리표를 뺀 글은 사용자가 정한 네 문장 그대로다.
  const body = block.replace(/<span class="k">[^<]*<\/span>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
  assert.equal(body, [TITLE, ...SENTENCES].join(' '));

  // 자리: 폴더 미리보기 뒤, 알림 칸 · 단추 줄 앞. 요약 카드에 체크는 이것 하나뿐이다.
  const at = (s) => c.indexOf(s);
  assert.ok(at('id="summary-tree"') > 0 && at('id="summary-tree"') < at('id="sum-checkin"'));
  assert.ok(at('id="sum-checkin"') < at('id="summary-note"') && at('id="summary-note"') < at('id="btn-summary"'));
  assert.equal((c.match(/type="checkbox"/g) || []).length, 1);
  assert.equal((html.match(/id="sum-checkin"/g) || []).length, 1, '화면 전체에 한 번');

  // 이모지 · 그림 글자를 쓰지 않는다(화살표 → 와 가운뎃점 · 은 글의 일부다).
  assert.doesNotMatch(block, /[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u);
});

test('⑤ 요약 화면의 기존 요소는 글자까지 그대로다', () => {
  const c = card('summary');
  for (const line of [
    '<div class="card-head"><span class="mark">⑤</span><h2>이대로 설치할까요</h2><span class="badge" id="badge-summary">대기</span></div>',
    '<p class="hint">여기까지가 사람이 정하는 전부입니다. 아래가 맞으면 설치를 시작하세요. 몇 분 동안 인터넷 없이 혼자 진행합니다.</p>',
    '<div class="rows" id="summary-rows"></div>',
    '<h3>만들어질 작업 폴더</h3>',
    '<pre class="tree" id="summary-tree"></pre>',
    '<p class="sub" style="margin-top:10px">폴더 아이콘은 IRIS 기본 별밭 아이콘으로 정해져 있습니다(고를 것 없음).</p>',
    '<div id="summary-note"></div>',
    '<button class="ghost" id="btn-back-summary">이전</button>',
    '<button class="go" id="btn-summary">이대로 설치 시작</button>',
  ]) assert.ok(c.includes(line), `바뀌었다: ${line.slice(0, 60)}…`);
  // 이 체크만을 위한 모양(CSS)은 없다 — 있던 label.pick 과, 1년 열쇠 카드와 함께 쓰는 꼬리표 줄(.facts)을 쓴다.
  assert.doesNotMatch(html, /sum-checkin\s*\{|#sum-checkin/);
  assert.match(html, /\n\.facts \{ display: grid;/, '꼬리표 줄의 모양은 공용 규칙 하나');
});

test('「이대로 설치 시작」은 체크 값을 요약 확인 요청에 싣고, 복원은 끄고 확인한 기록이 있을 때만 끈다', () => {
  assert.ok(script.includes("    const confirm = await api('/api/summary/confirm', { checkin: $('sum-checkin').checked });"));
  assert.ok(script.includes("    const start = await api('/api/setup/start', {});"), '시작 요청은 그대로');
  assert.ok(script.includes("  if (st.decisions && st.decisions.checkin === false) $('sum-checkin').checked = false;"));
  // 화면이 스스로 켜는 길은 없다(처음 값은 HTML 의 checked 하나).
  assert.doesNotMatch(script, /\$\('sum-checkin'\)\.checked = true/);
});

// ---------------------------------------------------------------------------
// 화면 흐름(가짜 DOM · 가짜 서버)
// ---------------------------------------------------------------------------
let els = new Map();
function makeEl(id, attrs = '') {
  return {
    id, hidden: /\bhidden\b/.test(attrs), disabled: /\bdisabled\b/.test(attrs), checked: /\bchecked\b/.test(attrs),
    textContent: '', className: '', value: '', dataset: {}, style: {}, title: '', _html: '',
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); for (const x of this._html.matchAll(/<[^>]*\bid="([^"]+)"([^>]*)>/g)) els.set(x[1], makeEl(x[1], x[2])); },
    addEventListener() {}, getAttribute() { return null; }, setAttribute(k, v) { this[k] = v; }, querySelectorAll() { return []; }, querySelector() { return null; },
    appendChild() {}, focus() {}, scrollIntoView() {}, closest() { return null; },
  };
}
function freshDom() {
  els = new Map();
  for (const x of html.matchAll(/<[^>]*\bid="([^"]+)"([^>]*)>/g)) if (!els.has(x[1])) els.set(x[1], makeEl(x[1], x[2]));
}
globalThis.document = { getElementById: (id) => els.get(id) || null, querySelectorAll: () => [], querySelector: () => null, addEventListener() {}, createElement: () => makeEl('x') };
globalThis.window = { scrollTo() {}, addEventListener() {}, location: { reload() {} } };
globalThis.EventSource = class { close() {} };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, what, ms = 8000) => { const end = Date.now() + ms; while (Date.now() < end) { if (pred()) return; await sleep(30); } assert.fail(`기다리다 끝남: ${what}`); };
let n = 0;
async function loadUi() {
  fs.copyFileSync(path.join(UI, 'structure.mjs'), path.join(dir, 'structure.mjs'));
  const file = path.join(dir, `ui-${++n}.mjs`);
  fs.writeFileSync(file, script);
  await import(pathToFileURL(file).href);
}
// 요약 화면에서 시작하는 가짜 서버. answers = 요청 길 → 응답(없으면 { ok:true }).
function fakeServer(decisions, posts, answers = {}) {
  globalThis.fetch = async (p, opts = {}) => {
    const method = opts.method || 'GET';
    let body = { ok: true };
    if (p === '/api/state') body = { ok: true, version: '2.0.0', step: 'summary', choice: { subscriptions: ['claude'], leadAgent: 'claude' }, decisions, setup: null, online: null, soul: { root: 'X', mode: 'empty' }, locks: { antigravity: 'locked' } };
    else if (p === '/api/presets') body = { presets: [] };
    else if (method === 'POST') { posts.push({ p, body: opts.body }); body = typeof answers[p] === 'function' ? answers[p]() : (answers[p] ?? body); }
    return { status: 200, json: async () => body };
  };
}

test('화면 흐름 ⑤: 켠 채로 누르면 checkin:true, 끄고 누르면 checkin:false 가 요약 확인 요청에 실린다 — 시작 요청은 그 뒤에 그대로', async () => {
  freshDom();
  const posts = [];
  let confirmOk = false;
  fakeServer({ schema: 1, interview: true, nodes: [] }, posts, {
    // 화면을 ⑤ 에 붙잡아 둔다: 첫 번째는 확인이, 두 번째는 시작이 "아직 안 됨"을 답한다(⑥ 의 되묻기를 돌리지 않으려고).
    '/api/summary/confirm': () => (confirmOk ? { ok: true } : { ok: false, message: '시험: 아직 시작할 수 없습니다.' }),
    '/api/setup/start': { ok: false, message: '시험: 여기서 멈춥니다.' },
  });
  await loadUi();
  await until(() => els.get('card-summary').hidden === false, '⑤ 요약');

  const box = els.get('sum-checkin');
  assert.equal(box.checked, true, '켜진 채로 시작한다(기록에 값이 없으면 그대로)');

  await els.get('btn-summary').onclick();
  assert.deepEqual(posts, [{ p: '/api/summary/confirm', body: JSON.stringify({ checkin: true }) }]);
  assert.match(els.get('summary-note').innerHTML, /시험: 아직 시작할 수 없습니다\./, '확인이 막히면 지금까지처럼 알리고 멈춘다');
  assert.equal(els.get('card-summary').hidden, false);

  // 체크를 끄고 다시 — 확인은 통과, 시작이 막힌다.
  box.checked = false;
  confirmOk = true;
  await els.get('btn-summary').onclick();
  assert.deepEqual(posts.slice(1), [
    { p: '/api/summary/confirm', body: JSON.stringify({ checkin: false }) },
    { p: '/api/setup/start', body: '{}' },
  ]);
  assert.match(els.get('summary-note').innerHTML, /시험: 여기서 멈춥니다\./);
  assert.equal(box.checked, false, '누른 뒤에도 사용자가 정한 대로');
  assert.equal(els.get('btn-summary').disabled, false);
});

test('화면 흐름 ⑤ 복원: 끄고 확인한 기록(checkin:false)이 있으면 끈 채로, 켠 기록이면 켠 채로 되살린다', async () => {
  for (const [checkin, want] of [[false, false], [true, true]]) {
    freshDom();
    const posts = [];
    fakeServer({ schema: 1, interview: true, nodes: [], checkin }, posts, { '/api/summary/confirm': { ok: false, message: '시험' } });
    await loadUi();
    await until(() => els.get('card-summary').hidden === false, '⑤ 요약');
    assert.equal(els.get('sum-checkin').checked, want);
    await els.get('btn-summary').onclick();
    assert.deepEqual(posts, [{ p: '/api/summary/confirm', body: JSON.stringify({ checkin: want }) }]);
  }
});
