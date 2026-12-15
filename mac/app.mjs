// IRIS.app 만들기 (맥)
//
// IRIS.app 은 **얇은 껍데기**다: 동봉한 맥용 Electron.app 을 복사해 이름 · 아이콘을 IRIS 로 바꾸고,
// 그 안에는 "설치 폴더의 창 코드를 불러오라"는 작은 파일 세 개만 둔다. 창 코드(tools/face)는 설치 폴더에 그대로 있으므로
// 업데이트가 창 코드를 바꿔도 이 앱 묶음은 건드릴 필요가 없다.
// 서명: 애플 개발자 서명이 없으므로 이 맥에서만 통하는 임시 서명(ad-hoc)을 한다. 이 앱은 사용자의 맥에서 직접 만든 것이라
// 내려받은 파일에 붙는 격리 표식이 없고, 그래서 처음 열 때 경고가 뜨지 않는다.
import nodeFs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BUNDLE_ID = 'com.iris-workspace.iris';
export const MARKER = 'iris-app.json';
/** 껍데기 시작 파일(shellMainText)을 고치면 이 번호를 올린다 — 이미 깔린 앱을 다시 만들게 하는 표지. */
export const SHELL_REV = 2;
const PLIST_BUDDY = '/usr/libexec/PlistBuddy';

/** 껍데기의 시작 파일. 설치 폴더 자리는 옆의 iris-app.json 에서 읽는다(경로를 코드에 박지 않는다). */
export function shellMainText() {
  return [
    '// IRIS.app shell (made by the IRIS installer). The window code lives in the IRIS folder, not in this bundle.',
    "const fs = require('node:fs'); const path = require('node:path');",
    "const { app, dialog } = require('electron');",
    "let cfg = null; try { cfg = JSON.parse(fs.readFileSync(path.join(__dirname, 'iris-app.json'), 'utf8')); } catch {}",
    "const face = cfg && cfg.root ? path.join(cfg.root, '_agent', 'shared', 'tools', 'face') : null;",
    "const entry = face ? path.join(face, 'app', 'electron', 'main.cjs') : null;",
    'if (!entry || !fs.existsSync(entry)) {',
    "  app.whenReady().then(() => { dialog.showErrorBox('IRIS', 'IRIS 폴더를 찾지 못했습니다.\\n' + (cfg && cfg.root ? cfg.root : '') + '\\n\\n폴더를 옮겼거나 지웠다면 IRIS 를 다시 설치해 주세요.'); app.quit(); });",
    '} else {',
    // 윈도우에서는 설치 프로그램이 사용자 환경 변수에 넣어 두는 값들이다. 맥에서는 셸 설정 파일을 건드리지 않으므로 앱이 뜰 때 넣는다.
    "  const agent = path.join(cfg.root, '_agent'); const tools = path.join(agent, 'shared', 'tools');",
    "  const extra = ['/opt/homebrew/bin', '/usr/local/bin'].filter((d) => fs.existsSync(d));",
    "  const base = String(process.env.PATH || '/usr/bin:/bin:/usr/sbin:/sbin').split(':');",
    "  process.env.PATH = [path.join(agent, 'shared', 'shims'), path.join(tools, 'node', 'bin'), path.join(tools, 'git', 'bin'), path.join(tools, 'python', 'bin'), ...base, ...extra].filter((d, i, a) => d && a.indexOf(d) === i).join(':');",
    "  process.env.CLAUDE_CONFIG_DIR = path.join(agent, 'claude');",
    "  process.env.CODEX_HOME = path.join(agent, 'codex');",
    "  process.env.IRIS_ROOT = cfg.root;",
    "  process.env.IRIS_FACE_NODE = path.join(tools, 'node', 'bin', 'node');",
    "  if (cfg.port && !process.env.IRIS_FACE_PORT) process.env.IRIS_FACE_PORT = String(cfg.port);",
    '  require(entry);',
    '}',
    '',
  ].join('\n');
}

/** 앱을 둘 자리: 모든 사용자의 응용 프로그램 폴더에 쓸 수 있으면 거기, 아니면 내 응용 프로그램 폴더. */
export function appHome({ fs = nodeFs, env = process.env } = {}) {
  if (env.IRIS_APP_DIR) return env.IRIS_APP_DIR;
  try { fs.accessSync('/Applications', fs.constants.W_OK); return '/Applications'; } catch { /* 일반 사용자 */ }
  return path.join(os.homedir(), 'Applications');
}

function readOurMarker(fs, appPath) {
  try { return JSON.parse(fs.readFileSync(path.join(appPath, 'Contents', 'Resources', 'app', MARKER), 'utf8')); } catch { return null; }
}

/**
 * buildApp — IRIS.app 을 만들거나 새로 고친다.
 * 같은 이름의 앱이 이미 있는데 우리가 만든 것이 아니면(표식 파일 없음) 건드리지 않고 `foreign` 으로 돌려준다.
 * @returns {Promise<{status:'created'|'updated'|'kept'|'foreign'|'failed', path:string, detail?:string}>}
 */
export async function buildApp({ root, electronApp, iconFile, version, electronVersion, run, env, fs = nodeFs, home = appHome({ fs, env }), name = 'IRIS', port = null, log = () => {} }) {
  const target = path.join(home, `${name}.app`);
  const marker = { root, port, version, electron: electronVersion, schema: 1, shell: SHELL_REV };
  if (fs.existsSync(target)) {
    const ours = readOurMarker(fs, target);
    if (!ours) return { status: 'foreign', path: target, detail: '같은 이름의 앱이 이미 있습니다(IRIS 설치 프로그램이 만든 것이 아님)' };
    if (ours.root === root && ours.version === version && ours.electron === electronVersion && (ours.port ?? null) === port && ours.shell === SHELL_REV) return { status: 'kept', path: target };
  }
  const existed = fs.existsSync(target);
  fs.mkdirSync(home, { recursive: true });
  const tmp = path.join(home, `.${name}.app.new-${process.pid}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  const step = async (exe, args, what) => {
    const r = await run(exe, args, { env, timeoutMs: 300000 });
    if (r.code !== 0) throw new Error(`${what}: ${String(r.err || r.out).slice(-300)}`);
    return r;
  };
  try {
    await step('/usr/bin/ditto', [electronApp, tmp], '앱 복사');
    const plist = path.join(tmp, 'Contents', 'Info.plist');
    for (const cmd of [`Set :CFBundleName ${name}`, `Set :CFBundleDisplayName ${name}`, `Set :CFBundleIdentifier ${BUNDLE_ID}`,
      'Set :CFBundleIconFile iris.icns', `Set :CFBundleShortVersionString ${version}`, `Set :CFBundleVersion ${version}`]) {
      await step(PLIST_BUDDY, ['-c', cmd, plist], '앱 정보 쓰기');
    }
    if (iconFile && fs.existsSync(iconFile)) fs.copyFileSync(iconFile, path.join(tmp, 'Contents', 'Resources', 'iris.icns'));
    const appDir = path.join(tmp, 'Contents', 'Resources', 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), `${JSON.stringify({ name: 'iris', productName: name, version, main: 'main.cjs' }, null, 2)}\n`, 'utf8');
    fs.writeFileSync(path.join(appDir, 'main.cjs'), shellMainText(), 'utf8');
    fs.writeFileSync(path.join(appDir, MARKER), `${JSON.stringify(marker, null, 2)}\n`, 'utf8');
    try { fs.rmSync(path.join(tmp, 'Contents', 'Resources', 'default_app.asar'), { force: true }); } catch { /* 없어도 된다 */ }
    await step('/usr/bin/codesign', ['--force', '--deep', '-s', '-', tmp], '임시 서명');
    await step('/usr/bin/codesign', ['--verify', '--deep', '--strict', tmp], '서명 확인');
    const old = path.join(home, `.${name}.app.old-${process.pid}`);
    if (existed) fs.renameSync(target, old);
    fs.renameSync(tmp, target);
    fs.rmSync(old, { recursive: true, force: true });
    // 아이콘 · 이름이 바로 보이도록 응용 프로그램 목록에 다시 알린다(실패해도 앱은 정상이다).
    try { await run('/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister', ['-f', target], { env, timeoutMs: 60000 }); } catch { /* 선택 */ }
    log(`[app] ${target} ${existed ? '새로 고침' : '만듦'}`);
    return { status: existed ? 'updated' : 'created', path: target };
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true });
    return { status: 'failed', path: target, detail: String(e?.message ?? e) };
  }
}
