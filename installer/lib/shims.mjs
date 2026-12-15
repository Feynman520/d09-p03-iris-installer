import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
// <root>\_agent\shared\shims\ is the single directory added to the user's
// PATH (docs/설계.md 2-2). Each .cmd is a thin forwarder that pins the
// bundled runtime and this soul's config directories, so `claude` / `codex`
// / `node` behave identically whether they are typed in a terminal, launched
// by the IRIS window.
//
// Two hard constraints on the file contents:
//   - ASCII only. A .cmd is read by cmd.exe in the console's OEM codepage
//     (949 here), so any non-ASCII byte is a corruption risk.
//   - CRLF. cmd.exe mis-parses LF-only batch files in some builds
//     (the repo already enforces this for installer/*.cmd and *.ps1).
//
// Relative-path arithmetic, with %~dp0 = <root>\_agent\shared\shims\ :
//   %~dp0..\tools\...  -> <root>\_agent\shared\tools\...
//   %~dp0..\..\claude  -> <root>\_agent\claude      (CLAUDE_CONFIG_DIR)
//   %~dp0..\..\codex   -> <root>\_agent\codex       (CODEX_HOME)
//
// The agent shims call npm's own generated wrapper (claude.cmd / codex.cmd in
// the npm prefix) rather than `node <pkg>\cli.js` directly: the wrapper is
// what upstream supports, it already knows the package's real entry point
// (which moves between releases), and for codex it is what dispatches to the
// platform-native binary. It needs a `node` on PATH, hence the PATH line.

const AGENT_SHIMS = {
  claude: { envName: 'CLAUDE_CONFIG_DIR', envDir: 'claude', tool: 'claude' },
  codex: { envName: 'CODEX_HOME', envDir: 'codex', tool: 'codex' },
};

function crlf(lines) {
  return lines.join('\r\n') + '\r\n';
}

function nodeShim() {
  return crlf([
    '@echo off',
    'setlocal',
    '"%~dp0..\\tools\\node\\node.exe" %*',
    'exit /b %errorlevel%',
  ]);
}

// git / python / py shims (2026-09-14, field report from a second PC): the
// setup guide's v7 foundations checker finds `git`, `node`, `python` and `py`
// on PATH. That PC had a system Git 2.51 ahead of ours on PATH, the checker
// judged it "older than the pinned 2.54.0.windows.1" and tried a WinGet
// upgrade to that exact version, which the WinGet source no longer carried
// -- setup stopped. The bundled Git/Node/Python ARE the pinned versions, so
// putting them first on PATH (Face prepends <shims>, <tools>\node, <tools>\git\cmd,
// <tools>\python for every session and for the finalize pipeline) makes the
// checker pass without touching the system. These shims cover the shim dir
// itself, which is the one directory the installer adds to the user PATH.
// `py` mimics the Windows launcher just enough for `py -3.12 --version`:
// a leading -3* selector is dropped and the bundled 3.12 runs.
function gitShim() {
  return crlf([
    '@echo off',
    'setlocal',
    '"%~dp0..\\tools\\git\\cmd\\git.exe" %*',
    'exit /b %errorlevel%',
  ]);
}
function pythonShim() {
  return crlf([
    '@echo off',
    'setlocal',
    '"%~dp0..\\tools\\python\\python.exe" %*',
    'exit /b %errorlevel%',
  ]);
}
function pyShim() {
  return crlf([
    '@echo off',
    'setlocal',
    'set "first=%~1"',
    'set "args=%*"',
    'if "%first:~0,2%"=="-3" (',
    '  if "%args%"=="%first%" (set "args=") else (call set "args=%%args:*%first% =%%")',
    ')',
    '"%~dp0..\\tools\\python\\python.exe" %args%',
    'exit /b %errorlevel%',
  ]);
}

export function agentShim(agent) {
  const { envName, envDir, tool } = AGENT_SHIMS[agent];
    const clean=['TEAMCLAUDE_CONFIG','ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_API_KEY',
      'CLAUDE_CODE_OAUTH_TOKEN','CLAUDE_CODE_OAUTH_TOKEN_FD','CLAUDE_CODE_USE_BEDROCK','CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY','CLAUDE_CODE_USE_MANTLE','IRIS_LONGKEY_FILE','ANTHROPIC_CUSTOM_HEADERS','CODEX_API_KEY','CODEX_ACCESS_TOKEN','CHATGPT_BASE_URL',
      'OPENAI_API_KEY','OPENAI_BASE_URL','OPENAI_API_BASE','OPENAI_API_HOST','OPENAI_ORGANIZATION','OPENAI_PROJECT','CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
      'ANTIGRAVITY_API_KEY','GOOGLE_GENAI_USE_VERTEXAI','GOOGLE_CLOUD_PROJECT','GOOGLE_CLOUD_LOCATION','CLOUD_CODE_URL','GEMINI_API_KEY','GOOGLE_API_KEY'];
    const options=agent==='codex'?' -c model_provider=openai -c forced_login_method=chatgpt':'';
    return crlf(['@echo off','setlocal','rem IRIS Gate official',...clean.map(k=>'set "'+k+'="'),
      'set "'+envName+'=%~dp0..\\..\\'+envDir+'"','set "PATH=%~dp0..\\tools\\node;%PATH%"',
      'call "%~dp0..\\tools\\'+tool+'\\'+tool+'.cmd"'+options+' %*','exit /b %errorlevel%']);
}

export function shimsDir(root) {
  return path.join(root, '_agent', 'shared', 'shims');
}

// A shim whose bytes are already exactly right is left alone -- not rewritten
// with the same content. The v2 setup engine's re-run check is "second run
// changes nothing" (docs\세팅엔진-계약-v2.md 검사 8), and a byte-identical
// rewrite still moves the file's mtime, which a fingerprint comparison reads
// as a change (measured 2026-09-15 on the T13 rehearsal root: 5 shims, same
// size, new mtime). `written` still lists every shim that exists afterwards
// -- callers use it as "the set of shims", not "what I just touched".
function writeIfChanged(file, text) {
  try {
    if (fs.readFileSync(file, 'ascii') === text) return false;
  } catch { /* missing or unreadable -> write it */ }
  fs.writeFileSync(file, text, 'ascii');
  return true;
}

// 선택한 공식 프로그램용 실행 파일을 준비한다.
export function writeShims(root, activeAgents = []) {
  const dir = shimsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  const changed = [];
  {
    // 기존 IRIS가 등록한 시작 항목이 남아 있어도 이전 중계기를 실행하지 않는다.
    // 설치기가 만들었던 것과 바이트가 같은 파일만 원본을 보관한 뒤 비활성화한다.
    const old=[
      ['relay-autostart.vbs','21503b73e6d565fca37c20ed18fe1116f06abcceeadf21e6be4c916f607e4a8c',"' IRIS Gate official\r\nWScript.Quit 0\r\n"],
      ['relay-ensure.cmd','3e45a37918d0ed14675f19f3bb07f0fe3d70148ae536a6e40a7adcc1bbb778b8',crlf(['@echo off','rem IRIS Gate official','exit /b 0'])],
      ['relay-ensure.mjs','4458335f712a0518f8c10e5467ec70e29caa479f77c577a3d474ca83b64973a2','// IRIS Gate official\n'],
    ];
    const replacements=[];
    for(const [name,prev,stub] of old){
      const file=path.join(dir,name);
      if(!fs.existsSync(file))continue;
      const stat=fs.lstatSync(file);
      if(!stat.isFile()||stat.nlink!==1)throw new Error('기존 자동 시작 파일의 위치를 확인해 주세요.');
      const bytes=fs.readFileSync(file);
      if(bytes.equals(Buffer.from(stub)))continue;
      if(createHash('sha256').update(bytes).digest('hex')!==prev)throw new Error('사용자가 수정한 자동 시작 파일을 보존하고 설치를 멈췄습니다. '+name);
      const backup=file+'.before-gate';
      if(fs.existsSync(backup) && (!fs.lstatSync(backup).isFile()||!fs.readFileSync(backup).equals(bytes)))throw new Error('기존 자동 시작 사본을 확인해 주세요.');
      replacements.push({file,backup,stub});
    }
    for(const {file,backup,stub} of replacements){
      if(!fs.existsSync(backup))fs.copyFileSync(file,backup,fs.constants.COPYFILE_EXCL);
      if(writeIfChanged(file,stub))changed.push(file);
    }
  }

  for (const [name, text] of [
    ['node.cmd', nodeShim()], ['git.cmd', gitShim()], ['python.cmd', pythonShim()], ['py.cmd', pyShim()],
  ]) {
    const file = path.join(dir, name);
    if (writeIfChanged(file, text)) changed.push(file);
    written.push(file);
  }

  for (const agent of ['claude', 'codex']) {
    if (!activeAgents.includes(agent)) continue;
    const file = path.join(dir, `${agent}.cmd`);
    if (writeIfChanged(file, agentShim(agent))) changed.push(file);
    written.push(file);
  }
  return { dir, written, changed };
}
