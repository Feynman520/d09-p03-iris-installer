// 「하루 한 번 새 판 · 공지 확인」을 알렸다는 표시 — `<영혼>\_agent\checkin\told.json`
//
// 설치된 IRIS 창은 하루에 한 번 새 판과 공지가 있는지 확인하면서 무작위 설치 번호와 판 번호만 IRIS 서버로
// 보낸다. 창은 "사용자에게 알린 뒤에만" 보내는데, 새로 설치하는 사람에게는 설치 화면 ⑤(요약)가 알린다.
// 이 파일은 그 사실 하나를 창에 건넨다. **설치기는 아무것도 보내지 않는다** — 표시 파일만 쓴다.
//
// 창과의 약속(창이 이렇게 읽는다 — 한쪽만 바꾸지 않는다):
//   자리   `_agent\checkin\told.json`
//   모양   {"told":true,"by":"installer","enabled":true}   체크를 끄고 설치했으면 "enabled":false
//   told === true      → 창은 "이미 알렸다"로 읽는다
//   enabled === false  → 창이 처음 켜질 때 그 스위치를 꺼 둔다(그 뒤로 아무것도 보내지 않는다)
//
// 지키는 것 넷:
//   ① 화면이 묻지 않은 설치(값 없이 온 요청 — 옛 화면 · 무인 설치 · 업데이트)에서는 **쓰지 않는다.**
//      "켬"으로 치지 않는다 — 알리지 않았으니 창이 스스로 알린다.
//   ② 이미 `told.json` 이 있으면 덮어쓰지 않는다(얹어 설치할 때 사용자가 창에서 정한 것을 지킨다).
//      다만 이번 화면에서 체크를 **끈** 경우에는 `enabled:false` 로 고쳐 쓴다 — 끄는 쪽은 언제나 따른다.
//      고쳐 쓸 때 그 파일의 다른 칸(누가 알렸는지 등)은 읽은 그대로 둔다.
//   ③ 같은 폴더의 `install.json` · `sent.json` · `notices.json` 은 창의 것이다 — 만들지도 고치지도 지우지도 않는다.
//   ④ 실패해도 던지지 않는다. 표시를 못 남기면 창이 스스로 알리면 되므로 설치를 멈출 까닭이 없다(기록 한 줄).
//
// 인수 문서(`handoff.json`)와는 별개의 파일이다 — 인수 문서에는 이 값을 넣지 않는다.
import nodeFs from 'node:fs';
import path from 'node:path';
import { assertInside, ensureDir } from '../lib/paths.mjs';

export const CHECKIN_TOLD_BY = 'installer';

export function checkinDir(root) { return path.join(root, '_agent', 'checkin'); }
export function checkinToldPath(root) { return path.join(checkinDir(root), 'told.json'); }

/**
 * checkinDecision(decisions) — 결정 기록(`decisions.json`)의 `checkin` 칸을 세 값으로 읽는다.
 *   true  = 화면에서 알렸고 켠 채로 설치   false = 알렸고 끄고 설치   null = 알리지 않음
 * 참/거짓 **그 값일 때만** 알린 것으로 본다("true" 같은 글자 · 1 · 빈 값은 전부 "알리지 않음").
 */
export function checkinDecision(decisions) {
  const v = decisions?.checkin;
  return typeof v === 'boolean' ? v : null;
}

/** 새로 쓸 때의 모양. 칸의 차례까지 창과의 약속 그대로다. */
export function toldRecord(enabled) {
  return { told: true, by: CHECKIN_TOLD_BY, enabled: enabled === true };
}

// 임시 파일에 쓴 뒤 이름을 바꾼다 — 반쯤 쓰인 표시를 창이 읽지 않게. 실패하면 **우리 임시 파일만** 치운다.
function atomicWriteCompact(fs, file, data) {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw e;
  }
  return file;
}

function readObject(fs, file) {
  try {
    let text = String(fs.readFileSync(file, 'utf8'));
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1); // 맨 앞 BOM 하나는 벗긴다
    const v = JSON.parse(text);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * writeCheckinTold(ctx) — ⑨ 마무리 단계가 인수 문서를 쓴 뒤에 부른다. **던지지 않는다.**
 *
 * @returns {{ written:boolean, reason:string, path:?string, enabled?:boolean, error?:string }}
 *   reason: 'not-asked'   화면이 묻지 않았다 — 아무것도 하지 않음
 *           'new'         새로 썼다
 *           'kept'        이미 있어 그대로 뒀다(체크 켬)
 *           'already-off' 이미 꺼져 있어 그대로 뒀다(체크 끔)
 *           'turned-off'  이미 있던 것을 enabled:false 로 고쳐 썼다(체크 끔)
 *           'failed'      쓰지 못했다(설치는 계속)
 */
export function writeCheckinTold(ctx, { fs = ctx?.fs ?? nodeFs, log = ctx?.log ?? (() => {}) } = {}) {
  const say = (line) => { try { log(line); } catch { /* 기록을 못 남겨도 계속 */ } };
  const choice = checkinDecision(ctx?.decisions);
  if (choice === null) {
    say('[checkin] 설치 화면에서 알리지 않은 설치입니다 — 알림 표시를 쓰지 않습니다(IRIS 창이 스스로 알립니다).');
    return { written: false, reason: 'not-asked', path: null };
  }
  let file = null;
  try {
    const root = ctx.root;
    file = assertInside(root, checkinToldPath(root), { fs });
    if (!fs.existsSync(file)) {
      ensureDir(path.dirname(file), { fs, root });
      atomicWriteCompact(fs, file, toldRecord(choice));
      say(`[checkin] 「하루 한 번 새 판 · 공지 확인」 알림 표시를 남겼습니다(${choice ? '켬' : '끔'}).`);
      return { written: true, reason: 'new', path: file, enabled: choice };
    }
    if (choice === true) {
      say('[checkin] 알림 표시가 이미 있어 그대로 둡니다.');
      return { written: false, reason: 'kept', path: file };
    }
    const prior = readObject(fs, file);
    if (prior && prior.told === true && prior.enabled === false) {
      say('[checkin] 알림 표시가 이미 "끔"이라 그대로 둡니다.');
      return { written: false, reason: 'already-off', path: file, enabled: false };
    }
    // 읽히는 파일이면 다른 칸은 그대로 두고 두 칸만 맞춘다. 읽히지 않으면(깨짐 · 객체 아님) 새 모양으로 쓴다.
    const next = prior
      ? { ...prior, told: true, ...(prior.by == null ? { by: CHECKIN_TOLD_BY } : {}), enabled: false }
      : toldRecord(false);
    // 창은 `enabled:false` 를 한 번 따른 뒤 `applied:true` 를 적어 다시 따르지 않는다. 이번에 새로 끈 것이니 그 표시를 떼어
    // 창이 다음에 켜질 때 한 번 더 따르게 한다(창에서 다시 켜 쓰던 사람이 얹어 설치하며 끈 경우).
    delete next.applied;
    atomicWriteCompact(fs, file, next);
    say('[checkin] 이미 있던 알림 표시를 "끔"(enabled:false)으로 고쳤습니다 — 설치 화면에서 체크를 끄셨습니다.');
    return { written: true, reason: 'turned-off', path: file, enabled: false };
  } catch (e) {
    const error = String(e?.message ?? e);
    say(`[checkin] 알림 표시를 쓰지 못했습니다(설치는 계속합니다 — IRIS 창이 스스로 알립니다): ${error}`);
    return { written: false, reason: 'failed', path: file, error };
  }
}

export default { writeCheckinTold, checkinDecision, checkinToldPath, checkinDir, toldRecord };
