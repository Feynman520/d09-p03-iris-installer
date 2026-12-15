// 맥용 ⑦ 실행 준비: IRIS.app 을 만든다(윈도우의 「IRIS Face.cmd + 바탕화면 바로가기」 자리).
import nodeFs from 'node:fs';
import path from 'node:path';
import { StageError } from '../../installer/lib/errors.mjs';
import { buildApp } from '../app.mjs';
import { partOf } from './unpack.mjs';

export const id = 'relay';

export async function run(ctx) {
  const fs = ctx?.fs ?? nodeFs;
  const root = ctx?.root;
  if (!root) throw new StageError('E-RELAY', '설치 폴더 경로가 없어 실행기 준비를 할 수 없습니다.', { ctx: 'root' });
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  const tools = path.join(root, '_agent', 'shared', 'tools');
  const electron = partOf(ctx, 'electron');
  const face = partOf(ctx, 'face');
  const electronApp = electron ? path.join(root, ...String(electron.dest).split('/'), 'Electron.app') : null;
  const recorded = { mode: 'official', app: null };
  const pending = [];
  if (!electronApp || !fs.existsSync(electronApp)) {
    throw new StageError('E-RELAY', 'IRIS 앱의 바탕 부품(Electron)이 없어 앱을 만들지 못했습니다.', { electronApp });
  }
  if (ctx.env?.IRIS_INSTALLER_NO_APP === '1') {
    recorded.app = { status: 'skipped', reason: 'IRIS_INSTALLER_NO_APP=1' };
    return { recorded, pending };
  }
  const r = await buildApp({
    root,
    electronApp,
    iconFile: path.join(tools, 'face', 'app', 'iris.icns'),
    version: String(face?.version ?? ctx.lock?.package?.version ?? '0.0.0'),
    electronVersion: String(electron.version ?? ''),
    run: ctx.run,
    env: ctx.env,
    fs,
    port: ctx.env?.IRIS_FACE_PORT ? Number(ctx.env.IRIS_FACE_PORT) : null,
    name: ctx.appName ?? 'IRIS',
    log,
  });
  recorded.app = r;
  if (r.status === 'failed') throw new StageError('E-RELAY', 'IRIS 앱을 만들지 못했습니다.', { detail: r.detail, path: r.path });
  if (r.status === 'foreign') {
    pending.push({ capability: 'IRIS 앱', reason: `${r.path} 자리에 다른 앱이 있어 만들지 않았습니다 — 그 앱의 이름을 바꾸거나 옮긴 뒤 설치를 다시 실행해 주세요` });
  }
  log(`[launcher] IRIS 앱: ${r.status} (${r.path})`);
  return { recorded, pending };
}
