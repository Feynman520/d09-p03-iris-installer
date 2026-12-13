// installer/ui/index.html(v2 화면 8장)을 **글자 수준**으로 지키는 시험.
// node --test 에는 DOM이 없으므로, 화면 동작 자체는 verify/e2e-checklist.md(사람)와
// installer/ui/mock-server.mjs(가짜 서버)로 확인하고, 여기서는 "절대 깨지면 안 되는 약속"만 본다.
//
// 이 파일은 v1 시험(tests/handoff.test.mjs 안의 ⓐ~ⓕ 6카드 시험 2벌)을 대신한다 — v2는 카드가
// 8장이고 상태 이름·복원 방식이 모두 바뀌었다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const UI = path.join(REPO, 'installer', 'ui');
const html = () => fs.readFileSync(path.join(UI, 'index.html'), 'utf8');

test('ui/index.html: 중계 프로그램 상표 이름 0회 · 바깥 자원 0건 · 20칸 막대 · doctype', () => {
  const src = html();

  assert.ok(!src.includes('TeamClaude'), '화면은 중계 프로그램의 상표 이름을 쓰지 않는다(= "계정 연결")');
  assert.ok(src.includes('계정 연결'), '중계기는 화면에서 「계정 연결」로 부른다');
  assert.ok(src.includes('Claude 계정 로그인'));
  assert.ok(src.includes('ChatGPT 계정 로그인'));

  // 단일 파일 — 인터넷이 끊긴 PC에서도 똑같이 보여야 한다.
  assert.ok(!/(src|href)\s*=\s*["']https?:/i.test(src), '바깥 CDN·글꼴 참조가 없어야 한다');
  assert.ok(!/@import/.test(src));
  // 같은 폴더의 structure.mjs 만 모듈로 가져온다.
  assert.ok(/from '\.\/structure\.mjs'/.test(src), 'structure.mjs를 상대 경로로 import 한다');
  assert.ok(/<script type="module">/.test(src));

  // 20칸 고정 진행 막대(전역 표기 규칙), 퍼센트는 내림.
  assert.ok(src.includes('█') && src.includes('░'));
  assert.ok(/BAR_CELLS\s*=\s*20/.test(src), '진행 막대는 20칸');
  assert.ok(src.includes('Math.floor'), '퍼센트는 올림이 아니라 내림');

  assert.ok(src.startsWith('<!doctype html>\n'), '첫 줄은 doctype(없으면 옛 방식으로 그려진다)');
});

test('ui/index.html: 카드 8장 + 업데이트 2장이 모두 있다', () => {
  const src = html();
  for (const mark of ['①', '②', '③', '④', '⑤', '⑥', '⑦', '⑧']) {
    assert.ok(src.includes(mark), `카드 표시 ${mark} 없음`);
  }
  for (const id of ['precheck', 'locate', 'choice', 'structure', 'summary', 'setup', 'online', 'done', 'auto', 'reinstall', 'update', 'report']) {
    assert.ok(src.includes('card-' + id), `카드 id card-${id} 없음`);
  }
  // 계약의 step 순서
  assert.ok(/const STEPS = \['precheck', 'locate', 'choice', 'structure', 'summary', 'setup', 'online', 'done'\]/.test(src));
  // 1.x 영수증 안내는 홈페이지·릴리스 노트와 같은 한 문장이어야 한다(설계 11절).
  assert.ok(src.includes('2.0은 설치 방식이 바뀌어 새로 설치합니다. 기존 자료는 그대로 두고 설치기를 실행하면 됩니다.'));
});

test('ui/index.html: 계약(API v2)의 길만 부른다', () => {
  const src = html();
  const must = [
    '/api/state', '/api/precheck', '/api/locate', '/api/choice', '/api/structure', '/api/presets',
    '/api/summary/confirm', '/api/setup/start', '/api/setup/progress', '/api/setup/retry', '/api/setup/fresh', '/api/setup/close-holders',
    '/api/online/start', '/api/online/status', '/api/online/login', '/api/online/login/retry',
    '/api/online/relay', '/api/report', '/api/report/send', '/api/open-face', '/api/log/path',
  ];
  for (const p of must) assert.ok(src.includes(p), `계약의 길 ${p} 를 부르지 않는다`);
  // v1에만 있던 길은 업데이트 카드(/api/auto·SSE) 말고는 남아 있지 않아야 한다.
  for (const gone of ['/api/name', '/api/install\'', '/api/login/status', '/api/handoff', '/api/health']) {
    assert.ok(!src.includes(gone), `v1의 길 ${gone} 이 남아 있다`);
  }
});

test('ui/index.html: 설치 9단계와 오류 코드가 한국어 설명과 함께 있다', () => {
  const src = html();
  for (const [id, label] of [
    ['unpack', '풀기'], ['env', '환경변수'], ['skeleton', '영혼 뼈대'], ['structure', '작업 폴더'],
    ['venv', '파이썬 환경'], ['adapters', '에이전트 연결'], ['relay', '계정 연결 준비'],
    ['ontology', '목록 카드'], ['checks', '검사'],
  ]) {
    assert.ok(src.includes("['" + id + "', '" + label + "']"), `단계 ${id}(${label}) 없음`);
  }
  for (const code of ['E-UNPACK', 'E-ENV', 'E-SKELETON', 'E-STRUCTURE', 'E-VENV', 'E-ADAPTERS', 'E-RELAY', 'E-ONTOLOGY', 'E-CHECKS']) {
    assert.ok(src.includes(code), `오류 코드 ${code} 의 쉬운 설명이 없다`);
  }
  assert.ok(src.includes('다시 시도'), '실패 카드에는 「다시 시도」가 있다');
  assert.ok(src.includes('로그 경로 복사'), '실패 카드에는 「로그 경로 복사」가 있다');
  // 2026-09-17 실제 사용자 요청: 처음부터 다시 + 자세한 원인.
  assert.ok(src.includes('처음부터 다시 설치'), '실패 카드에는 「처음부터 다시 설치」가 있다');
  assert.ok(src.includes('자세한 원인 보기'), '실패 카드는 원문(detail)과 기록 파일 위치를 펼침 상자로 보여 준다');
  assert.ok(/st\.error\.detail/.test(src) && /logs\.soul/.test(src), '원문과 기록 파일 경로를 진행 상태에서 읽는다');
  assert.ok(src.includes('IRIS 프로그램 닫고 다시 시도') && /st\.error\.holders/.test(src), '붙잡은 IRIS 프로그램 목록과 「닫고 다시 시도」가 있다');
  // 2026-09-17 사용자 요청: 긴 단계에서 멈춤/진행이 보여야 한다 — 경과 시간·마지막 기록·회전 표시.
  assert.ok(/function fmtElapsed/.test(src) && /st\.live/.test(src) && /x\.startedAt/.test(src), '진행 중인 단계에 경과 시간과 마지막 기록을 붙인다');
  // 2026-09-17 실제 사용자 실측: 로그인은 끝났는데 계정 연결(중계기)이 실패하면 누를 단추가 없었다.
  assert.ok(src.includes('계정 연결 다시 시도') && /relay\.message/.test(src), '중계기 실패에 원인 문장과 「계정 연결 다시 시도」가 있다');
  assert.ok(/x\.sub && x\.sub\.total/.test(src), '풀기 단계에는 부품별 하위 막대가 있다');
});

test('ui/index.html: 로그인 실패 4종·기다림 없는 다시 로그인·구독 다시 고르기·완료 보고 5순서', () => {
  const src = html();
  for (const reason of ['window-closed', 'login-exited', 'page-blocked', 'import-failed']) {
    assert.ok(src.includes("'" + reason + "'"), `로그인 실패 까닭 ${reason} 안내가 없다`);
  }
  assert.ok(src.includes('다른 망'), '차단된 망일 때의 안내');
  // 2.0.33(2026-09-21 사용자 결정 "로그인은 무조건 자동"): 검은 창·코드 붙여넣기·2분 대기 없음.
  assert.ok(!/120000/.test(src) && !/retryAt/.test(src), '「다시 로그인」은 기다림 없이 바로 눌린다');
  assert.ok(src.includes('다시 로그인') && !src.includes('다시 열기'), '실패 뒤 단추는 「다시 로그인」');
  assert.ok(src.includes('검은 창은 열리지 않습니다') && !src.includes('검은 창이 잠깐 열리고'), '로그인 상자 문구에 검은 창이 없다');
  assert.ok(src.includes('코드를 복사해 붙여넣는 일은 없습니다'), '수동 코드 붙여넣기가 없음을 밝힌다');
  // 2.0.36: 망 점검의 "막힌 곳" 이름표에는 platform.claude.com 이라는 호스트 이름이 들어간다 — 금지 대상은 그 주소로 가는 링크다.
  assert.ok(/llink-/.test(src) && /s\.url/.test(src) && !/https?:\/\/platform\.claude\.com/.test(src) && !/oauth\/code/.test(src), '자동 복귀 주소 링크만 그린다');
  assert.ok(src.includes('id="login-choice"') && src.includes('/api/online/choice') && src.includes('chk-claude') && src.includes('chk-chatgpt'), '로그인 단계에서 구독을 다시 고르는 상자가 있다');
  for (const head of ['1. 하려던 일', '2. 기존 자료의 안전', '3. 결과', '4. 남은 일의 뜻', '5. 이제 하실 일']) {
    assert.ok(src.includes(head), `완료 보고 순서 「${head}」 없음`);
  }
  assert.ok(src.includes('별밭 아이콘'), '요약에 아이콘 한 줄이 있다');
});

// 2026-12-03 컴퓨터실 점검(사용자 신고): 「로그인」을 누른 뒤의 "브라우저가 안 열리면" 링크가 어두운 바탕에 브라우저 기본 파란
// 글씨 한 줄이라 보이지 않았다(링크 색 규칙이 없었다). 사용자가 고른 모양 = 단추 줄 아래의 안내 상자 + 단추 모양 링크,
// 로그인 상자의 설명 세 문장은 번호 걸음. 낱말은 그대로다.
test('ui/index.html: 로그인 상자 — 「브라우저 열기」는 상자 + 단추 모양 링크, 설명은 번호 걸음(낱말 그대로)', () => {
  const src = html();
  // ① 링크의 색과 모양은 화면이 정한다 — 브라우저 기본 색에 맡기지 않는다.
  const rule = /\na\.open-link \{([^}]*)\}/.exec(src)?.[1] ?? '';
  assert.match(rule, /color: var\(--iris\)/, '링크 글자 색');
  assert.match(rule, /border: 1px solid/, '단추처럼 테두리');
  assert.match(rule, /text-decoration: none/);
  assert.match(src, /\n\.open-box \{[^}]*background: var\(--raised\)/, '안내 상자');
  // ② 상자는 단추 줄(.acts) 뒤에 있고, 처음에는 숨어 있으며, 주소는 서버가 준 것만 건다.
  const box = /'<div class="open-box" id="lopen-' \+ esc\(p\) \+ '" hidden><span class="q">' \+ esc\(OPEN_BOX_ASK\) \+ '<\/span>' \+\s*'<a class="open-link" id="llink-' \+ esc\(p\) \+ '" target="_blank" rel="noopener">' \+ esc\(OPEN_BOX_BUTTON\) \+ '<\/a><\/div>'/.exec(src);
  assert.ok(box, '상자의 꼴');
  assert.ok(src.indexOf("'<button class=\"go\" id=\"btn-login-'") < box.index, '「로그인」 단추 아래');
  assert.ok(src.includes("const OPEN_BOX_ASK = '브라우저가 열리지 않았나요?';") && src.includes("const OPEN_BOX_BUTTON = '브라우저 열기 ↗';"));
  assert.ok(src.includes("      if (openBox) openBox.hidden = !show;"), '보이는 조건은 그대로(진행 중 + 주소 + 창 없는 로그인)');
  assert.ok(src.includes("      const show = !!s.url && (s.state === 'waiting' || s.state === 'cli-done') && s.mode === 'piped';"));
  assert.ok(!src.includes('여기를 누르세요'), '옛 글씨 링크는 남지 않는다');
  assert.ok(!/<a [^>]*href="' \+ esc\((?!lk\.url)/.test(src.slice(box.index, box.index + box[0].length)), '상자 안에 고정 주소가 없다');
  // ③ 설명 세 문장 = 번호 걸음. 이어 붙이면 2.0.33 부터의 글 그대로다.
  const steps = /const LOGIN_BOX_STEPS = \[\n((?:  '[^'\n]*',\n){3})\];/.exec(src)?.[1] ?? '';
  const list = [...steps.matchAll(/  '([^'\n]*)',\n/g)].map((m) => m[1]);
  assert.equal(list.join(' '), '「로그인」을 누르면 브라우저에 로그인 화면이 뜹니다(검은 창은 열리지 않습니다). 평소 쓰는 계정으로 로그인하고 「허용(Authorize)」을 누르면 브라우저가 저절로 돌아오고 이 화면이 다음으로 넘어갑니다. 코드를 복사해 붙여넣는 일은 없습니다.');
  assert.ok(src.includes("function loginBoxHtml() { return '<ol class=\"steps\">' + LOGIN_BOX_STEPS.map((t) => '<li>' + esc(t) + '</li>').join('') + '</ol>'; }"));
  assert.ok(src.includes("'<div class=\"sub ltext\" id=\"ltext-' + esc(p) + '\">' + loginBoxHtml() + '</div>'"), '처음 그릴 때');
  assert.ok(src.includes('      else text.innerHTML = loginBoxHtml();'), '다시 그릴 때');
  assert.ok(!src.includes('LOGIN_BOX_TEXT'), '한 문단짜리 옛 상수는 남지 않는다');
  assert.match(src, /\nol\.steps > li::before \{ content: counter\(s\);/, '번호 표시');
});

test('ui/index.html: 복원은 GET /api/state의 step으로 첫 화면을 정한다', () => {
  const src = html();
  assert.ok(/STEPS\.indexOf\(st\.step\)/.test(src), 'state.step으로 첫 화면을 고른다');
  assert.ok(src.includes("st.step === 'reinstall-required'"));
  assert.ok(src.includes("st.step === 'auto'"));
  // v1의 판정 값은 더 쓰지 않는다(계약이 blockers/warnings 로 바뀌었다).
  for (const gone of ['canProceedOffline', 'allOk', 'userEnvSkipped', 'reopenAvailable', 'installError']) {
    assert.ok(!src.includes(gone), `v1 판정 값 ${gone} 이 남아 있다`);
  }
  assert.ok(src.includes('blockers') && src.includes('warnings'), '준비 확인은 blockers·warnings 를 읽는다');
});

test('ui/index.html: 되묻기는 실패가 이어지면 간격을 넓히고, 카드에 「연결 확인 중…」을 띄운다', () => {
  const src = html();

  // 고정 1초 setInterval 은 없어야 한다 — 서버가 죽어도 영원히 1초마다 두드리는 화면이 된다.
  assert.ok(!/setInterval\(/.test(src), '되묻기는 setInterval 이 아니라 물러나는 setTimeout 고리로 돈다');

  assert.ok(/POLL_BASE = 1000/.test(src), '기본 간격 1초');
  assert.ok(/POLL_MAX = 10000/.test(src), '상한 10초');
  assert.ok(/POLL_TOLERATE = 3/.test(src), '연이어 3번 실패해야 간격을 넓힌다');
  assert.ok(/Math\.min\(POLL_MAX, delay \* 2\)/.test(src), '간격은 두 배씩(1→2→4→8→10초)');

  // 성공하면 곧바로 1초로 돌아오고 안내도 지운다.
  assert.ok(/fails = 0;\s*\n\s*delay = POLL_BASE;\s*\n\s*conn\(false\);/.test(src), '한 번 성공하면 간격과 안내를 되돌린다');

  // 카드마다 제 안내 자리를 쓴다(오류 문구와 섞이지 않게).
  assert.ok(src.includes('id="setup-conn"') && src.includes('id="online-conn"'));
  assert.ok(src.includes('연결 확인 중…'));

  // 끝났거나(=stop) 카드를 떠나면 멈춘다.
  assert.ok(src.includes("if (step !== 'setup' && setupPoll) setupPoll.stop();"));
  assert.ok(src.includes("if (step !== 'online' && onlinePoll) onlinePoll.stop();"));
  assert.ok(/res === 'stop'/.test(src));
  // 서버가 대답은 했지만 500이면 그것도 실패로 센다.
  assert.ok(/status >= 500\) return 'error'/.test(src));
});

test('ui/index.html: 이름 칸은 40글자를 넘겨 적을 수 없다', () => {
  const src = html();
  assert.ok((src.match(/maxlength="40"/g) || []).length >= 2, '한글·영어 칸 모두 maxlength=40');
});

test('ui/index.html: 서버가 없어도 프리셋을 읽을 길이 하나 더 있다', () => {
  const src = html();
  assert.ok(src.includes("fetch('/api/presets')"));
  assert.ok(src.includes("fetch('./presets.json')"), '/api/presets 가 없으면 파일을 직접 읽는다');
});

test('ui/: zip에 들어가는 화면 파일 3개는 NUL 바이트나 CRLF 없이 UTF-8이다', () => {
  for (const name of ['index.html', 'structure.mjs', 'presets.json']) {
    const buf = fs.readFileSync(path.join(UI, name));
    assert.ok(!buf.includes(0), `${name} 에 NUL 바이트가 있다(git이 바이너리로 본다)`);
    assert.equal(buf[0] === 0xEF && buf[1] === 0xBB, false, `${name} 에 BOM이 있다`);
  }
});

test('ui/index.html: 자동 업데이트 카드는 세팅 9단계 id를 날것으로 보이지 않는다(STAGE_LABEL)', () => {
  const src = html();
  assert.ok(/const STAGE_LABEL = Object\.fromEntries\(SETUP_STAGES\)/.test(src), 'STAGE_LABEL = SETUP_STAGES 한글 이름표');
  assert.ok(/STAGE_LABEL\[k\] \|\| PART_LABEL\[k\] \|\| k/.test(src), '자동 업데이트 줄은 STAGE_LABEL부터 찾은 뒤 PART_LABEL, 마지막에만 id');
  // SETUP_STAGES(세팅 9단계) 각 id마다 한글 이름표가 실제로 붙어 있어야
  // STAGE_LABEL[k]가 채워지고, 자동 업데이트 카드에 'unpack — 바꾸는 중' 같은
  // 날것 id가 남지 않는다.
  const m = src.match(/const SETUP_STAGES = \[([\s\S]*?)\];/);
  assert.ok(m, 'SETUP_STAGES 정의를 찾지 못했다');
  const pairs = [...m[1].matchAll(/\['([a-z]+)', '([^']+)'\]/g)];
  const ids = pairs.map((p) => p[1]);
  for (const id of ['unpack', 'env', 'skeleton', 'structure', 'venv', 'adapters', 'relay', 'ontology', 'checks']) {
    assert.ok(ids.includes(id), `단계 id ${id} 가 SETUP_STAGES에 없다`);
  }
  for (const [, label] of pairs) {
    assert.ok(label.trim().length > 0, '단계마다 빈 문자열이 아닌 한글 이름표가 있어야 한다');
  }
});

test('ui/mock-server.mjs: 127.0.0.1에만 귀를 열고, 화면 파일만 내준다', () => {
  const src = fs.readFileSync(path.join(UI, 'mock-server.mjs'), 'utf8');
  assert.ok(src.includes("server.listen(PORT, '127.0.0.1'"), '바깥에서 닿을 수 있으면 안 된다');
  assert.ok(src.includes('startsWith(HERE)'), 'installer/ui 밖의 파일을 내주면 안 된다');
  assert.ok(!src.includes('TeamClaude'));
});

// 2.0.66 — 「IRIS Doctor」 안내 한 줄. 바로가기가 **실제로 있을 때만** 보인다(서버가 실행기 단계의 기록 + 지금 그 파일이 있는지로 답한다).
// 2.0.69(2026-12-02 사용자 결정 "바탕화면 바로가기 Doctor 는 필요없음 · 이미 깔린 사람은 그대로 둠") — 영구 시험:
//   새 설치의 문은 시작 메뉴 하나. 안내는 시작 메뉴 것이 있으면 "윈도우 키 → IRIS Doctor",
//   시작 메뉴 것은 없고 옛 판의 바탕화면 것만 남은 PC 에서만 "바탕화면의 「IRIS Doctor」", 어디에도 없으면 안내 없음.
test('ui/index.html (2.0.69): 「IRIS Doctor」 안내는 바로가기가 있을 때만 — 시작 메뉴가 먼저, 완료 보고와 업데이트 완료가 같은 고르기, 없으면 "바로가기 하나뿐"', () => {
  const src = html();
  assert.ok(src.includes("const DOCTOR_HINT = 'IRIS가 열리지 않을 때는 키보드의 윈도우 키를 누르고 IRIS Doctor 라고 쳐서 여세요. 복구용 계정은 거기서 연결합니다.';"), '시작 메뉴 안내 글은 한 곳에 한 번');
  assert.ok(src.includes("const DOCTOR_HINT_DESKTOP = 'IRIS가 열리지 않을 때는 바탕화면의 「IRIS Doctor」를 여세요. 복구용 계정은 거기서 연결합니다.';"), '옛 판의 바탕화면 것만 남은 PC 의 안내 글도 한 곳에 한 번');
  assert.equal(src.split('복구용 계정은 거기서 연결합니다').length - 1, 2, '글은 두 상수에만 — 쓰는 자리에 따로 적지 않는다');
  assert.equal(src.split('바탕화면의 「IRIS Doctor」를 여세요').length - 1, 1, '"바탕화면의 「IRIS Doctor」"는 옛 PC 용 상수 한 곳에만');
  // 고르기는 한 함수: 시작 메뉴 것이 있으면 그것 · 없고 바탕화면 것이 있으면 그것 · 둘 다 없으면 빈 글
  const pick = /function doctorHint\(startMenu, desktop\) \{ return ([^\n]+); \}/.exec(src);
  assert.ok(pick, 'doctorHint 한 줄');
  const hint = (startMenu, desktop) => new Function('startMenu', 'desktop', 'DOCTOR_HINT', 'DOCTOR_HINT_DESKTOP', `return ${pick[1]};`)(startMenu, desktop, 'MENU', 'DESK');
  assert.equal(hint(true, false), 'MENU', '새 설치(시작 메뉴에만)');
  assert.equal(hint(true, true), 'MENU', '둘 다 있으면 시작 메뉴 안내 — 바탕화면 것을 지워도 맞는 글');
  assert.equal(hint(false, true), 'DESK', '옛 판의 바탕화면 것만 남은 PC');
  assert.equal(hint(false, false), '', '어디에도 없으면 안내하지 않는다');
  // 완료 보고: 서버의 답(doctor.startMenuShortcut · doctor.desktopShortcut)으로 고른다
  assert.match(src, /const doctorLnk = !!\(rep\.doctor && rep\.doctor\.desktopShortcut === true\);/);
  assert.ok(src.includes(`(doctorHint(doctorMenu, doctorLnk) ? '<p class="sub">' + doctorHint(doctorMenu, doctorLnk) + '</p>' : '')`), '완료 보고의 안내 줄');
  // 업데이트 완료: 마지막 방송의 doctorStartMenu · doctorShortcut 으로 같은 함수가 고른다
  assert.ok(src.includes(`(doctorHint(e.doctorStartMenu === true, e.doctorShortcut === true) ? '<br>' + doctorHint(e.doctorStartMenu === true, e.doctorShortcut === true) : '')`), '업데이트 완료의 안내 줄');
  assert.ok(!/\? '<br>' \+ DOCTOR_HINT\b/.test(src) && !/\+ DOCTOR_HINT \+ '<\/p>'/.test(src), '상수를 쓰는 자리에서 직접 고르지 않는다');
  // "바탕화면에 만든 것"은 사실대로, 바탕화면과 시작 메뉴를 **각각**(2026-11-28 두 번째 코드 검토 2-4):
  //   둘 다 → "…둘뿐입니다(…시작 메뉴에도 있습니다)."   바탕화면만 → "…둘뿐입니다."
  //   시작 메뉴만 → "…하나뿐입니다(…시작 메뉴에 있습니다)."   둘 다 없음 → "…하나뿐입니다."
  assert.match(src, /const doctorMenu = !!\(rep\.doctor && rep\.doctor\.startMenuShortcut === true\);/);
  assert.match(src, /const madeOnDesktop = doctorLnk\s*\?/);
  const made = /const madeOnDesktop = doctorLnk\s*\? ([^\n]+)\n\s*: ([^\n]+);/.exec(src);
  assert.ok(made, 'madeOnDesktop 의 두 갈래');
  const say = (expr, doctorMenu) => new Function('doctorMenu', `return ${expr};`)(doctorMenu);
  assert.equal(say(made[1], true), '바탕화면에 만든 것은 「IRIS」와 「IRIS Doctor」 바로가기 둘뿐입니다(「IRIS Doctor」는 시작 메뉴에도 있습니다).');
  assert.equal(say(made[1], false), '바탕화면에 만든 것은 「IRIS」와 「IRIS Doctor」 바로가기 둘뿐입니다.', '시작 메뉴 것이 없으면 "시작 메뉴에도"를 말하지 않는다');
  assert.equal(say(made[2], true), '바탕화면에 만든 것은 「IRIS」 바로가기 하나뿐입니다(「IRIS Doctor」 바로가기는 시작 메뉴에 있습니다).');
  assert.equal(say(made[2], false), '바탕화면에 만든 것은 「IRIS」 바로가기 하나뿐입니다.');
  assert.equal(src.split('시작 메뉴에도 있습니다').length - 1, 1, '"시작 메뉴에도"는 둘 다 있는 갈래 한 곳에만');
  // 설치 전 안내(② 설치 위치)도 바깥에 만드는 것을 사실대로 말한다 — 2.0.69: 바탕화면에는 「IRIS」 하나, Doctor 는 시작 메뉴
  assert.ok(src.includes('바탕화면에는 「IRIS」 바로가기 하나만 만듭니다. IRIS가 열리지 않을 때 쓰는 「IRIS Doctor」는 시작 메뉴에 둡니다.'));
  assert.ok(!src.includes('「IRIS Doctor」 바로가기만 만듭니다'), '바탕화면에 Doctor 바로가기를 만든다고 말하지 않는다');
  // 가짜 서버도 그 칸을 준다 — 깃발 없음 = 새 설치(시작 메뉴에만) · 옛 PC 는 --doctor-desktop · 없는 경우는 --no-doctor-shortcut
  const mock = fs.readFileSync(path.join(UI, 'mock-server.mjs'), 'utf8');
  assert.match(mock, /doctor: \{ desktopShortcut: flag\('doctor-desktop'\) && !flag\('no-doctor-shortcut'\), startMenuShortcut: !flag\('no-doctor-shortcut'\) && !flag\('no-doctor-startmenu'\) \}/);
});
