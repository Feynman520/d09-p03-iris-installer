import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { run } from '../../lib/run.mjs';
import { toolsDir } from './install.mjs';
import { writeReceipt, markStep } from './receipt.mjs';

// Step ⓕ of the wizard: hand the finished soul over to IRIS-Face and get out
// of the way. Nothing here is interactive -- the person has already logged in
// (Task 13); this module writes the two files Face needs, starts it, waits
// for one live session, stamps the receipt and quits.
//
// Layout (fixed by docs/설계.md 4-1/4-2 + installer/lib/install.mjs LAYOUT):
//   <root>\_agent\setup\first-request.txt    첫 요청문 (3문장)
//   <root>\_agent\setup\first-session.json   launch.mjs --first-session spec
//   <root>\_agent\shared\tools\face\         IRIS-Face
//   <root>\_agent\shared\tools\node\node.exe 동봉 node
//   <root>\_setup-guides\<가이드 파일명>      세팅가이드 두 판
//   <root>\<영혼이름> Face.cmd                소환기 (+ 바탕화면 .lnk)

export const FACE_PORT = 3458;

export function setupDir(root) { return path.join(root, '_agent', 'setup'); }
export function firstRequestPath(root) { return path.join(setupDir(root), 'first-request.txt'); }
export function firstSessionSpecPath(root) { return path.join(setupDir(root), 'first-session.json'); }
export function faceDirFor(root) { return path.join(toolsDir(root), 'face'); }
export function nodeExeFor(root) { return path.join(toolsDir(root), 'node', 'node.exe'); }
export function faceLogPath(root) { return path.join(setupDir(root), 'face-launch.log'); }

// ---------------------------------------------------------------------------
// ① 첫 요청문 -- docs/설계.md 4-2
// ---------------------------------------------------------------------------

// The guide's real file name comes from the manifest that shipped in this
// zip (`guides:<basename>` keys, build/collect.mjs) -- never a literal
// "_v10.md" in the source, which would silently point the agent at a file
// that does not exist the moment the guide version moves.
// Strict on purpose (fix round 1 finding 4): if the *chosen* edition's guide is
// not in the manifest, this fails instead of handing the person the other
// edition. A Codex-led soul pointed at the Claude guide would be told to
// follow instructions written for a CLI it does not have -- a wrong contract is
// worse than a loud stop.
export function resolveGuide(manifest, edition = 'claude') {
  const wanted = (edition === 'chatgpt' || edition === 'codex') ? 'Codex' : 'Claude';
  const basenames = Object.keys(manifest?.parts ?? {})
    .filter((k) => k.startsWith('guides:'))
    .map((k) => k.slice('guides:'.length));
  if (basenames.length === 0) return null;
  const basename = basenames.find((b) => b.includes(`(${wanted} 실행판)`));
  if (!basename) return null;
  return {
    basename,
    edition: wanted,
    version: manifest?.package?.guideVersion ?? null,
  };
}

// 'claude' | 'chatgpt' | 'codex' -> the guide edition word used in the filename.
export function guideEditionWord(edition = 'claude') {
  return (edition === 'chatgpt' || edition === 'codex') ? 'Codex' : 'Claude';
}

// Three sentences, one line (the prompt is typed into a terminal), absolute
// paths only: ① 계약서(세팅가이드) 위치 ② 인수인계 노트(영수증) 위치
// ③ Face 노란 카드(AskUserQuestion) 방지.
export function firstRequestText({ root, guideBasename }) {
  const guide = path.join(root, '_setup-guides', guideBasename);
  const receipt = path.join(root, '_agent', 'setup', 'package-receipt.json');
  return `${guide}대로 세팅해 줘. 설치 패키지가 먼저 깔아 둔 것은 ${receipt}에 있어. 나한테 물을 것은 일반 문장으로 물어봐.`;
}

export function writeFirstRequest(root, { edition = 'claude', manifest } = {}) {
  const guide = resolveGuide(manifest, edition);
  if (!guide) {
    const anyGuide = Object.keys(manifest?.parts ?? {}).some((k) => k.startsWith('guides:'));
    throw anyGuide
      ? Object.assign(
        new Error(`manifest has guides but none for the ${guideEditionWord(edition)} edition`),
        { code: `guide-missing:${edition}` },
      )
      : Object.assign(new Error('manifest carries no guides:<basename> part'), { code: 'no-guide-in-manifest' });
  }
  const text = firstRequestText({ root, guideBasename: guide.basename });
  const dest = firstRequestPath(root);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, `${text}\n`, 'utf8');
  return { path: dest, text, guide };
}

// ---------------------------------------------------------------------------
// ② 소환기 <영혼이름> Face.cmd + 바탕화면 바로가기
// ---------------------------------------------------------------------------

// Same shape as this PC's IRIS-Face.cmd, with two deliberate differences:
// every path is %~dp0-relative (the file sits at the soul root, so the soul
// may be called anything and may even be moved), and there is no
// machine-specific environment line. ASCII + CRLF so cmd.exe reads it the
// same way under any code page -- which is also why the soul name never
// appears *inside* the file, only in its name.
//
// Face v2.49 (2026-09-12) runs with no console window: the .cmd hands off to
// wscript.exe + launch-hidden.vbs, which reads the node to use from
// IRIS_FACE_NODE (the bundled node here -- a fresh PC has no `node` on PATH
// until the shims are picked up). `--console` (or a Face too old to ship the
// .vbs) falls back to the visible `node launch.mjs` window.
// 2.0.45: after the window is up, ask the agent updater (tools\updater\agents.mjs,
// docs\설계-비서자동업데이트.md) whether Claude Code / Codex are due a check. `--kick`
// returns at once and starts the real work detached and hidden, so opening IRIS
// is not slowed down; an older updater part without the file is simply skipped.
export const AGENT_UPDATE_KICK = 'if exist "%~dp0_agent\\shared\\tools\\updater\\agents.mjs" "%IRIS_FACE_NODE%" "%~dp0_agent\\shared\\tools\\updater\\agents.mjs" --kick >nul 2>&1';

// IRIS 시작 = 공용 MCP 중계기 시작(설계-MCP중계기.md 7절). `start ""` 로 띄우고 실행기는 바로 끝나므로
// 중계기는 어떤 세션 가계도에도 속하지 않는다(Face 창 닫기가 세션 가계도를 끝내도 살아남는다).
// pythonw = 창 없음. 이미 떠 있으면 중계기 스스로 곧바로 끝난다(포트 3461 단독 점유).
export const MCP_RELAY_KICK = 'if exist "%~dp0_agent\\shared\\tools\\mcp-relay\\relay.py" if exist "%~dp0_agent\\shared\\tools\\python\\pythonw.exe" start "" "%~dp0_agent\\shared\\tools\\python\\pythonw.exe" -I "%~dp0_agent\\shared\\tools\\mcp-relay\\relay.py" daemon';

export function faceLauncherContent() {
  return [
    '@echo off',
    'chcp 65001 >nul',
    'rem IRIS: Claude Code / Codex sessions in one window.',
    'rem Daemon 127.0.0.1:3458 + window. Usage: this file [--browser] [--no-open] [--console]',
    'rem Default = no console window (wscript launch-hidden.vbs -> launch.mjs). --console = visible window.',
    'setlocal',
    'set "IRIS_FACE_NODE=%~dp0_agent\\shared\\tools\\node\\node.exe"',
    MCP_RELAY_KICK,
    'if "%~1"=="--console" goto console',
    'if not exist "%~dp0_agent\\shared\\tools\\face\\launch-hidden.vbs" goto console',
    'wscript.exe //nologo "%~dp0_agent\\shared\\tools\\face\\launch-hidden.vbs" %*',
    AGENT_UPDATE_KICK,
    'endlocal',
    'exit /b 0',
    ':console',
    AGENT_UPDATE_KICK,
    '"%IRIS_FACE_NODE%" "%~dp0_agent\\shared\\tools\\face\\launch.mjs" %*',
    'endlocal',
    '',
  ].join('\r\n');
}

export function faceLauncherPath(root, name) { return path.join(root, `${name} Face.cmd`); }

// PowerShell is run from a temp .ps1 written as UTF-8 *with BOM* rather than
// through -Command: a Korean soul name in a -Command string arrives mangled
// under a non-UTF-8 console code page, and a BOM-less .ps1 is read as ANSI by
// Windows PowerShell 5.1 (the repo-wide R-004 rule).
export async function defaultRunPs(script) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'iris-shortcut-')), 'shortcut.ps1');
  try {
    fs.writeFileSync(file, '\ufeff' + script, 'utf8'); // BOM: PS 5.1 reads a BOM-less .ps1 as ANSI
    return await run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file,
    ], { timeoutMs: 30000 });
  } finally {
    fs.rmSync(path.dirname(file), { recursive: true, force: true });
  }
}

const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;

// `desktopDir` is injectable so a rehearsal writes into a temp folder instead
// of the real desktop. When it is null the script asks Windows itself
// ([Environment]::GetFolderPath) -- the desktop is often redirected (OneDrive)
// and guessing %USERPROFILE%\Desktop would silently create a dead shortcut.
export async function writeFaceLauncher(root, name, { desktopDir = null, runPs = defaultRunPs, skipShortcut = false } = {}) {
  const cmdPath = faceLauncherPath(root, name);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(cmdPath, faceLauncherContent(), 'utf8');

  if (skipShortcut) {
    return { cmdPath, lnkPath: null, shortcut: { ok: false, detail: 'skipped' } };
  }

  // Desktop shortcut = "<name>.lnk" ("IRIS" -- the one thing that lives
  // outside C:\IRIS, 2026-09-13 user decision). The .cmd keeps the
  // "<name> Face.cmd" shape because setup guide v10 §9 names it as the
  // default door; renaming it means a guide edition.
  const lnkPath = desktopDir ? path.join(desktopDir, `${name}.lnk`) : null;
  // Icon: a shortcut to a .cmd gets the black console icon by default -- not
  // what "IRIS" on a beginner's desktop should look like. Use Face's own icon
  // when it ships one (P01 app\iris.ico); until then Windows' default stays.
  const icoPath = path.join(faceDirFor(root), 'app', 'iris.ico');
  const iconLine = fs.existsSync(icoPath) ? [`$sc.IconLocation = ${psQuote(`${icoPath},0`)}`] : [];
  const script = [
    '$ErrorActionPreference = \'Stop\'',
    desktopDir ? `$desk = ${psQuote(desktopDir)}` : '$desk = [Environment]::GetFolderPath(\'Desktop\')',
    `$lnk = Join-Path $desk ${psQuote(`${name}.lnk`)}`,
    '$shell = New-Object -ComObject WScript.Shell',
    '$sc = $shell.CreateShortcut($lnk)',
    `$sc.TargetPath = ${psQuote(cmdPath)}`,
    `$sc.WorkingDirectory = ${psQuote(root)}`,
    '$sc.WindowStyle = 7',
    '$sc.Description = \'IRIS\'',
    ...iconLine,
    '$sc.Save()',
    'Write-Output $lnk',
  ].join('\n');

  let shortcut;
  try {
    const r = await runPs(script);
    shortcut = r.code === 0
      ? { ok: true, detail: (r.out ?? '').trim() || null }
      : { ok: false, detail: (r.err || r.out || `powershell exit ${r.code}`).trim() };
  } catch (err) {
    shortcut = { ok: false, detail: String(err?.message ?? err) };
  }
  const resolved = lnkPath ?? (shortcut.ok && shortcut.detail ? shortcut.detail : null);
  return { cmdPath, lnkPath: resolved, shortcut };
}

// ---------------------------------------------------------------------------
// IRIS Doctor shortcuts (2.0.66)
// ---------------------------------------------------------------------------

// IRIS Doctor is what a user opens when IRIS itself is stuck, so its door must
// not depend on the IRIS window: a Start menu shortcut named "<name> Doctor"
// ("IRIS Doctor" on a real install). 2.0.66 - 2.0.68 also put one on the
// desktop; from 2.0.69 the desktop one is no longer made (2026-12-02 user
// decision -- the desktop holds the "IRIS" shortcut alone, as fixed on
// 2026-09-13). A desktop shortcut an earlier version made is left where it is.
//
// Shape (fixed by the Doctor start file, which is tested with exactly this):
//   target     %SystemRoot%\System32\cmd.exe
//   arguments  /d /c ""<root>\_agent\shared\tools\iris-doctor\IRIS Doctor.cmd""
//              (/d = skip cmd AutoRun; doubled quotes survive special characters)
//   start in   the user's profile folder -- NOT the install folder: an open
//              Doctor terminal would otherwise hold the root as its current
//              directory and block an update or the uninstaller from moving it
//   window     normal (the user reads this terminal)
export const DOCTOR_START_FILE = 'IRIS Doctor.cmd';
export function doctorDirFor(root) { return path.join(toolsDir(root), 'iris-doctor'); }
export function doctorStartFile(root) { return path.join(doctorDirFor(root), DOCTOR_START_FILE); }
export function doctorShortcutName(name) { return `${name} Doctor.lnk`; }
export function doctorShortcutArguments(startFile) { return `/d /c ""${startFile}""`; }

/**
 * writeDoctorShortcut(root, name, { desktopDir, startMenuDir, runPs })
 *   -> { present, startFile, ok, shortcuts: [{ where: 'desktop'|'startmenu', ok, status, path, detail }] }
 *      status: 'created'  there was none and it was made
 *              'kept'     a shortcut of that name already opens THIS install's Doctor -- nothing was
 *                         written (not even re-saved: a repeated run changes no file)
 *              'foreign'  a shortcut of that name is there and opens something else (the user's own,
 *                         or another install's Doctor) -- left exactly as it is, never overwritten
 *              'failed'   it could not be made
 *              'absent'   (desktop only, 2.0.69) nothing of ours is there and nothing was made
 *      ok (of one place) = created or kept. ok (of the whole) = the Start menu place is ok.
 *
 * 2.0.69 (2026-12-02 user decision "the desktop Doctor shortcut is not needed"): the door is the
 * Start menu shortcut alone. The desktop is only LOOKED AT, never written:
 *   - a desktop shortcut of this install that an earlier version (2.0.66 - 2.0.68) made is left
 *     exactly as it is and reported 'kept' (the user said: PCs that already have it keep it);
 *   - when there is none -- a new install, or the user deleted it -- none is made ('absent');
 *   - a shortcut of that name that opens something else is not ours and not our business ('absent').
 * Nothing on the desktop can fail the step or raise a pending line any more.
 *
 * "This install's" is judged the way the uninstaller judges it (installer\uninstall.ps1
 * Test-DoctorLnk): the normalized target is %SystemRoot%\System32\cmd.exe AND the arguments are
 * exactly /d /c ""<path>"" with <path>, normalized, equal to this root's Doctor start file. The file
 * name alone proves nothing. A shortcut that cannot be read counts as foreign (it is not ours to
 * replace).
 *
 * Never throws and never fails the install: a place that could not be written
 * is reported (the start file in the install folder still works). When the
 * Doctor part is not there (no start file) nothing is made -- `present:false`.
 * `desktopDir` / `startMenuDir` are injectable so tests and rehearsals write
 * into temp folders; when null the script asks Windows itself (the desktop is
 * often redirected to OneDrive).
 */
export async function writeDoctorShortcut(root, name, { desktopDir = null, startMenuDir = null, runPs = defaultRunPs } = {}) {
  const startFile = doctorStartFile(root);
  if (!fs.existsSync(startFile)) return { present: false, startFile, ok: false, shortcuts: [] };
  const lnkName = doctorShortcutName(name);
  const icoPath = path.join(faceDirFor(root), 'app', 'iris.ico');
  const iconLine = fs.existsSync(icoPath) ? [`      $sc.IconLocation = ${psQuote(`${icoPath},0`)}`] : [];
  // One place at a time, each in its own try: the desktop can be read-only
  // (school image) while the Start menu is fine, or the other way round.
  const place = (where, dirExpr) => [
    'try {',
    `    $dir = ${dirExpr}`,
    '    if (-not $dir) { throw \'folder not found\' }',
    `    $lnk = Join-Path $dir ${psQuote(lnkName)}`,
    '    if (Test-Path -LiteralPath $lnk) {',
    // Something of that name is already there. Read it (CreateShortcut on an existing file only
    // loads it) and decide whose it is; in neither case is it saved.
    '      $mine = $false',
    '      try { $old = $shell.CreateShortcut($lnk); $mine = (Test-Mine ([string]$old.TargetPath) ([string]$old.Arguments)) } catch { $mine = $false }',
    `      if ($mine) { Write-Output ('KEPT|${where}|' + $lnk) } else { Write-Output ('FOREIGN|${where}|' + $lnk) }`,
    '    } else {',
    '      if (-not (Test-Path -LiteralPath $dir)) { [void][IO.Directory]::CreateDirectory($dir) }',
    '      $sc = $shell.CreateShortcut($lnk)',
    '      $sc.TargetPath = $cmd',
    '      $sc.Arguments = $wantArgs',
    '      $sc.WorkingDirectory = [Environment]::GetFolderPath(\'UserProfile\')',
    '      $sc.WindowStyle = 1',
    '      $sc.Description = \'IRIS Doctor\'',
    ...iconLine,
    '      $sc.Save()',
    `      Write-Output ('OK|${where}|' + $lnk)`,
    '    }',
    `} catch { Write-Output ('FAIL|${where}|' + $_.Exception.Message) }`,
  ];
  // The desktop is look-only (2.0.69): this block has NO branch that creates, saves or deletes.
  // KEPT = a shortcut of that name is there and opens this install's Doctor (an earlier version made
  // it; it stays). NONE = everything else: nothing there, something foreign, or the folder could not
  // be asked -- in none of these is anything of ours on the desktop, and none is made.
  const look = (where, dirExpr) => [
    'try {',
    `    $dir = ${dirExpr}`,
    '    $mine = $false; $lnk = $null',
    `    if ($dir) { $lnk = Join-Path $dir ${psQuote(lnkName)} }`,
    '    if ($lnk -and (Test-Path -LiteralPath $lnk)) {',
    '      try { $old = $shell.CreateShortcut($lnk); $mine = (Test-Mine ([string]$old.TargetPath) ([string]$old.Arguments)) } catch { $mine = $false }',
    '    }',
    `    if ($mine) { Write-Output ('KEPT|${where}|' + $lnk) } else { Write-Output 'NONE|${where}|' }`,
    `} catch { Write-Output 'NONE|${where}|' }`,
  ];
  const script = [
    '$ErrorActionPreference = \'Stop\'',
    '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
    '$cmd = Join-Path $env:SystemRoot \'System32\\cmd.exe\'',
    `$start = ${psQuote(startFile)}`,
    `$wantArgs = ${psQuote(doctorShortcutArguments(startFile))}`,
    // Same normalization as the uninstaller: full path, no trailing backslash, letter case ignored.
    'function Get-Norm([string]$p) { if (-not $p) { return $null }; $f = [IO.Path]::GetFullPath($p); if ($f.Length -gt 3) { $f = $f.TrimEnd(\'\\\') }; return $f }',
    'function Test-Mine([string]$target, [string]$arguments) {',
    '  try {',
    '    $t = Get-Norm $target',
    '    if (-not $t -or -not [string]::Equals($t, (Get-Norm $cmd), [StringComparison]::OrdinalIgnoreCase)) { return $false }',
    '    $m = [regex]::Match($arguments, \'^\\s*/d\\s+/c\\s+""([^"]+)""\\s*$\', [Text.RegularExpressions.RegexOptions]::IgnoreCase)',
    '    if (-not $m.Success) { return $false }',
    '    return [string]::Equals((Get-Norm $m.Groups[1].Value), (Get-Norm $start), [StringComparison]::OrdinalIgnoreCase)',
    '  } catch { return $false }',
    '}',
    '$shell = New-Object -ComObject WScript.Shell',
    ...look('desktop', desktopDir ? psQuote(desktopDir) : '[Environment]::GetFolderPath(\'Desktop\')'),
    ...place('startmenu',startMenuDir ? psQuote(startMenuDir) : '[Environment]::GetFolderPath(\'Programs\')'),
  ].join('\n');

  const found = new Map();
  let failure = null;
  try {
    const r = await runPs(script);
    for (const line of String(r?.out ?? '').split(/\r?\n/)) {
      const m = /^(OK|KEPT|FOREIGN|FAIL|NONE)\|(desktop|startmenu)\|(.*)$/.exec(line.trim());
      if (m) found.set(m[2], { word: m[1], text: m[3].trim() });
    }
    if (r?.code !== 0) failure = String(r?.err || r?.out || `powershell exit ${r?.code}`).trim();
  } catch (err) {
    failure = String(err?.message ?? err);
  }
  const shortcuts = ['desktop', 'startmenu'].map((where) => {
    const hit = found.get(where);
    if (where === 'desktop') {
      // Look-only: 'kept' needs the script's own word AND a path; anything else (NONE, no answer, a
      // word this place cannot produce) is 'absent'. The desktop never fails and never is 'created'.
      if (hit?.word === 'KEPT' && hit.text) return { where, ok: true, status: 'kept', path: hit.text, detail: null };
      return { where, ok: false, status: 'absent', path: null, detail: null };
    }
    if (hit?.word === 'OK') return { where, ok: true, status: 'created', path: hit.text, detail: null };
    if (hit?.word === 'KEPT') return { where, ok: true, status: 'kept', path: hit.text, detail: null };
    // A foreign shortcut's path is not reported as ours: nothing of ours is there.
    if (hit?.word === 'FOREIGN') return { where, ok: false, status: 'foreign', path: null, detail: 'a shortcut of that name is already there and opens something else; it was left as it is' };
    return { where, ok: false, status: 'failed', path: null, detail: hit?.text || failure || 'no answer from PowerShell' };
  });
  // The whole is ok when the door is there: the Start menu place. The desktop does not count.
  return { present: true, startFile, ok: shortcuts.some((s) => s.where === 'startmenu' && s.ok), shortcuts };
}

// ---------------------------------------------------------------------------
// ③ 첫 세션 spec + Face 실행
// ---------------------------------------------------------------------------

// Model/effort defaults mirror P01 daemon/agents.mjs AGENTS[...].default, with
// effort pinned to 'high' for the setting-up session (task-14-brief). Both are
// overridable so a rehearsal can pick a cheap model.
// permission/approval/sandbox: the setting-up session starts with maximum
// agent permissions, stated explicitly rather than left to the config files
// (user decision 2026-09-14). Face's launch.mjs (v2.59+) forwards these to
// POST /api/sessions; an older Face ignores them and falls back to the
// settings the installer seeded (firstrun.mjs seedPermissions).
const AGENT_DEFAULTS = {
  claude: { agent: 'claude', model: 'opus', effort: 'high', permission: 'bypassPermissions' },
  // 2026-09-23: GPT-6 Sol replaced GPT-5.6 Sol/Luna (Terra has no successor) - same default as Face 2.74.
  codex: { agent: 'codex', model: 'gpt-6-sol', effort: 'high', approval: 'never', sandbox: 'danger-full-access' },
};

export function defaultSpecFor(leadAgent = 'claude') {
  const key = (leadAgent === 'chatgpt' || leadAgent === 'codex') ? 'codex' : 'claude';
  return { ...AGENT_DEFAULTS[key] };
}

export function writeFirstSessionSpec(root, { leadAgent = 'claude', promptFile, model, effort } = {}) {
  const base = defaultSpecFor(leadAgent);
  const spec = {
    cwd: root,
    agent: base.agent,
    model: model ?? base.model,
    effort: effort ?? base.effort,
    ...(base.permission ? { permission: base.permission } : {}),
    ...(base.approval ? { approval: base.approval } : {}),
    ...(base.sandbox ? { sandbox: base.sandbox } : {}),
    promptFile: promptFile ?? firstRequestPath(root),
  };
  const dest = firstSessionSpecPath(root);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, `${JSON.stringify(spec, null, 2)}\n`, 'utf8');
  return { path: dest, spec };
}

// Detached on purpose: Face outlives the installer (which quits seconds
// later). stdout/stderr go to <root>\_agent\setup\face-launch.log so a failed
// handoff has something to read.
export function launchFace({
  root,
  nodeDir,
  nodeExe,
  spec,
  faceDir,
  port = FACE_PORT,
  extraArgs = [],
  env,
  spawnFn = spawn,
  logFile,
} = {}) {
  const exe = nodeExe ?? (nodeDir ? path.join(nodeDir, 'node.exe') : nodeExeFor(root));
  const dir = faceDir ?? faceDirFor(root);
  const specPath = spec ?? firstSessionSpecPath(root);
  const args = [
    path.join(dir, 'launch.mjs'),
    '--first-session', specPath,
    '--port', String(port),
    ...extraArgs,
  ];

  const log = logFile ?? faceLogPath(root);
  let stdio = 'ignore';
  let fd = null;
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fd = fs.openSync(log, 'a');
    stdio = ['ignore', fd, fd];
  } catch { /* no log file -- still launch */ }

  try {
    const child = spawnFn(exe, args, {
      cwd: dir,
      detached: true,
      stdio,
      windowsHide: true,
      env: env ? { ...process.env, ...env } : process.env,
    });
    child.unref?.();
    return { pid: child.pid, command: `${exe} ${args.join(' ')}`, logFile: log };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

// Reopening the window after an automatic update (2026-09-14), as opposed to
// launchFace() above which hands a brand-new soul its first setting-up
// session. There is nothing to hand over here: the soul has been set up for a
// while, its sessions were resumed from Face's own state, and injecting the
// "세팅해 줘" first request again would be flatly wrong. So this is the plain
// launcher, the same one the desktop shortcut runs -- the hidden one when
// Face ships it (v2.49+), the visible `node launch.mjs` window otherwise.
export function relaunchFace({
  root, faceDir, nodeExe, spawnFn = spawn, logFile, env,
} = {}) {
  const dir = faceDir ?? faceDirFor(root);
  const vbs = path.join(dir, 'launch-hidden.vbs');
  const exe = nodeExe ?? nodeExeFor(root);
  const spawnOpts = {
    cwd: dir,
    detached: true,
    windowsHide: true,
    env: env ? { ...process.env, ...env } : process.env,
  };
  if (fs.existsSync(vbs)) {
    // Same line as the desktop .cmd (faceLauncherContent): the .vbs uses
    // IRIS_FACE_NODE and otherwise a bare "node" looked up on PATH -- and this
    // process's PATH is the one from before the install (2026-09-23, three
    // fresh PCs: "IRIS-Face could not start node.exe").
    const child = spawnFn('wscript.exe', ['//nologo', vbs], {
      ...spawnOpts, env: { ...spawnOpts.env, IRIS_FACE_NODE: exe }, stdio: 'ignore',
    });
    child.unref?.();
    return { ok: true, how: 'wscript', pid: child.pid, launcher: vbs };
  }
  const log = logFile ?? faceLogPath(root);
  let stdio = 'ignore';
  let fd = null;
  try {
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fd = fs.openSync(log, 'a');
    stdio = ['ignore', fd, fd];
  } catch { /* no log file -- still launch */ }
  try {
    const child = spawnFn(exe, [path.join(dir, 'launch.mjs')], { ...spawnOpts, stdio });
    child.unref?.();
    return { ok: true, how: 'node', pid: child.pid, launcher: path.join(dir, 'launch.mjs'), logFile: log };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

// Windows path comparison, identical to P01 launch.mjs's own normCwd (which is
// what decides there whether a session already exists for a folder): forward
// slashes are separators too, a trailing separator means nothing, and case
// does not matter.
export function normCwd(p) {
  return String(p || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
}

// Ready = the daemon answers /api/health with 200 *and* /api/sessions lists at
// least one session whose cwd is this soul root.
//
// The health endpoint's `sessions` count alone is not enough (fix round 1
// finding 1): it is the daemon's GLOBAL count, and on a PC that was already
// running Face -- the normal case for a re-install, and for the default port
// 3458 generally -- somebody else's session satisfies `>= 1` while this soul
// got none. That would stamp steps.handoff=done over a handoff that never
// happened, and the person would be left with an installed soul and no
// setting-up session.
export async function waitFaceReady({
  root, port = FACE_PORT, timeoutMs = 60000, intervalMs = 500, fetchFn = fetch,
} = {}) {
  const deadline = Date.now() + timeoutMs;
  const wanted = root ? normCwd(root) : null;
  let tries = 0;
  let lastHealth = null;
  let lastSessions = null;
  let lastError = null;
  for (;;) {
    tries += 1;
    try {
      const res = await fetchFn(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) {
        lastHealth = await res.json();
        const sres = await fetchFn(`http://127.0.0.1:${port}/api/sessions`);
        if (sres.ok) {
          const list = await sres.json();
          lastSessions = Array.isArray(list) ? list : [];
          const mine = wanted === null
            ? lastSessions
            : lastSessions.filter((s) => normCwd(s?.cwd) === wanted);
          if (mine.length >= 1) {
            return { ok: true, health: lastHealth, session: mine[0], sessions: lastSessions.length, tries };
          }
        }
      }
    } catch (err) {
      lastError = String(err?.message ?? err);
    }
    if (Date.now() >= deadline) {
      return {
        ok: false,
        health: lastHealth,
        tries,
        error: lastError,
        // What was actually seen, so a failure says "the daemon is up with N
        // sessions, none of them in this folder" rather than just "timed out".
        sessions: lastSessions === null ? null : lastSessions.length,
        foreignSessions: lastSessions === null ? null : lastSessions.map((s) => s?.cwd ?? null),
        wantedCwd: wanted,
      };
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

// ---------------------------------------------------------------------------
// ④ 마무리
// ---------------------------------------------------------------------------

export function defaultWorkDir(env = process.env) {
  return env.LOCALAPPDATA
    ? path.join(env.LOCALAPPDATA, 'IRIS-Installer')
    : path.join(os.tmpdir(), 'IRIS-Installer');
}

// The unpacked node under %LOCALAPPDATA%\IRIS-Installer\node is ~100 MB of
// cache that has no reason to survive a finished install. It cannot normally
// be deleted from inside itself (the running server *is* that node.exe, and
// Windows locks a running image), so a best-effort rmSync is followed by a
// detached retry that runs after this process is gone. `deferRemove:false`
// turns that retry off (tests, rehearsal).
export function finish({
  root, receipt, workDir = defaultWorkDir(), quit = null, setStep = null,
  spawnFn = spawn, deferRemove = true,
} = {}) {
  let receiptWritten = false;
  if (receipt) {
    markStep(receipt, 'handoff', 'done');
    writeReceipt(root, receipt);
    receiptWritten = true;
  }
  setStep?.('done');

  const nodeCache = path.join(workDir, 'node');
  let cacheRemoved = false;
  let cacheError = null;
  let deferred = false;
  try {
    if (fs.existsSync(nodeCache)) {
      fs.rmSync(nodeCache, { recursive: true, force: true });
    }
    cacheRemoved = !fs.existsSync(nodeCache);
  } catch (err) {
    cacheError = String(err?.message ?? err);
  }
  if (!cacheRemoved && fs.existsSync(nodeCache) && deferRemove) {
    try {
      const child = spawnFn('cmd.exe', ['/c', 'ping', '-n', '6', '127.0.0.1', '>nul', '&', 'rmdir', '/s', '/q', nodeCache], {
        detached: true, stdio: 'ignore', windowsHide: true,
      });
      child.unref?.();
      deferred = true;
    } catch (err) {
      cacheError = cacheError ?? String(err?.message ?? err);
    }
  }

  quit?.();
  return { ok: true, receiptWritten, cacheRemoved, cacheError, deferred, nodeCache };
}
