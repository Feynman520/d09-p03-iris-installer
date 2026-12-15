// 이전 설치 기록과 호환되도록 단계 이름만 유지한다. 이 단계는 IRIS 실행기와 바로가기만 만든다.
import nodeFs from 'node:fs';
import path from 'node:path';
import { StageError } from '../lib/errors.mjs';
import { assertInside } from '../lib/paths.mjs';
import { writeFaceLauncher, faceLauncherPath, faceLauncherContent } from '../lib/handoff.mjs';

export const id = 'relay';

export async function run(ctx) {
  const fs = ctx?.fs ?? nodeFs;
  const root = ctx?.root;
  if (!root) throw new StageError('E-RELAY', '설치 폴더 경로가 없어 실행기 준비를 할 수 없습니다.', { ctx: 'root' });
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  const rel = (p) => path.relative(root, p).split(path.sep).join('\\') || '.';
  const linkCache = new Map();

  const recorded = {
    mode: 'official',
    files: { created: [], kept: [], sideBySide: [] },
    faceLauncher: null,
    desktopShortcut: null,
  };
  const pending = [];
  // ── ③ IRIS Face.cmd + 바탕화면 바로가기 ───────────────────────────────
  // 영혼 이름 = 폴더 이름(설계 11절: 설치 폴더는 `C:\IRIS` 고정, 연습 루트는
  // 그 이름이 곧 영혼 이름이다).
  const name = ctx.name ?? ctx?.receipt?.soul?.name ?? path.basename(root);
  const noUserEnv = (ctx.env?.IRIS_INSTALLER_NO_USER_ENV ?? process.env.IRIS_INSTALLER_NO_USER_ENV) === '1';
  const facePath = faceLauncherPath(root, name);
  assertInside(root, facePath, { fs, cache: linkCache });
  const faceText = faceLauncherContent();
  let faceCurrent = null;
  try { faceCurrent = fs.existsSync(facePath) ? fs.readFileSync(facePath, 'utf8') : null; } catch { /* 다시 쓴다 */ }

  if (faceCurrent === faceText && noUserEnv) {
    // 이미 같은 내용이고 바탕화면도 건너뛰는 연습 실행 → 아무것도 하지 않는다.
    recorded.faceLauncher = { path: rel(facePath), status: 'kept' };
    recorded.files.kept.push(rel(facePath));
    recorded.desktopShortcut = { status: 'skipped', reason: 'IRIS_INSTALLER_NO_USER_ENV=1' };
  } else {
    let r;
    try {
      r = await writeFaceLauncher(root, name, {
        skipShortcut: noUserEnv,
        ...(ctx.desktopDir ? { desktopDir: ctx.desktopDir } : {}),
        ...(typeof ctx.runPs === 'function' ? { runPs: ctx.runPs } : {}),
      });
    } catch (err) {
      throw new StageError('E-RELAY', 'IRIS 실행기를 만들지 못했습니다.', { error: String(err?.message ?? err) });
    }
    const status = faceCurrent === null ? 'created' : (faceCurrent === faceText ? 'kept' : 'updated');
    recorded.faceLauncher = { path: rel(r.cmdPath), status };
    (status === 'created' ? recorded.files.created : recorded.files.kept).push(rel(r.cmdPath));
    recorded.desktopShortcut = noUserEnv
      ? { status: 'skipped', reason: 'IRIS_INSTALLER_NO_USER_ENV=1' }
      : { status: r.shortcut?.ok ? 'created' : 'failed', path: r.lnkPath ?? null, detail: r.shortcut?.detail ?? null };
    if (!noUserEnv && !r.shortcut?.ok) {
      pending.push({ capability: '바탕화면 IRIS 바로가기', reason: '바로가기를 만들지 못했습니다(영혼 폴더의 실행기는 그대로 씁니다)' });
    }
  }

  log('[launcher] IRIS 실행기를 준비했습니다.');
  return { recorded, pending };
}
