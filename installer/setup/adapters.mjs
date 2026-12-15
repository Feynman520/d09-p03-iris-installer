// ⑤-6 에이전트 연결부 (설계-v2 6-2, 계약 v2 6단계)
//
// 클로드·코덱스가 **파일만으로** 플러그인·MCP 서버·훅·스킬을 보게 만든다.
// CLI 설치 명령(`claude plugin install`·`claude mcp add`·`codex mcp add`)은 한 번도
// 부르지 않는다 — T03 실측(`.superpowers\sdd\구현계획-v2\task-3-report.md`)이
// 파일 다섯 개(marketplace.json·known_marketplaces.json·installed_plugins.json·
// settings.json·.claude.json)와 `plugins\cache\` 복사본만으로 `claude plugin list`·
// `claude mcp list` 가 전부 인식함을 증명했다.
//
// 이 단계의 규칙(계약 v2 "멱등·무삭제"):
//   · 설정 파일은 **없는 키만 추가**한다. 그 사람이 이미 넣어 둔 값·훅·MCP 서버는
//     한 글자도 바꾸지 않는다(S08·S09).
//   · 두 번 돌려도 변경 0. 세 번째 실행이 첫 번째와 같은 바이트를 남긴다.
//   · 구독(클로드만/코덱스만)과 무관하게 **양쪽 다 등록**한다(D2-17). 나중에 구독을
//     하나 더 붙여도 설정이 이미 되어 있다.
//   · 도구 폴더 위치는 잠금표(lock.json)의 `dest` 가 정한다 — 여기에 경로를 박지 않는다.
//
// 심링크는 쓰지 않는다: 이 윈도우에서 비관리자 계정은 심링크를 못 만든다(T03 실측).
// 그래서 플러그인 캐시도 코덱스 스킬도 **실제 복사**다.
import nodeFs from 'node:fs';
import path from 'node:path';
import { StageError } from '../lib/errors.mjs';
import {
  assertInside, ensureDir, copyIfAbsent, copyTreeIfAbsent, writeIfAbsent,
} from '../lib/paths.mjs';
import { policyDir } from '../lib/payload.mjs';
import {
  seedClaudePermissions, seedCodexPermissions, seedClaudeFirstRun, seedCodexFirstRun,
  claudeSettingsPath, claudeConfigJsonPath, codexConfigTomlPath,
} from '../lib/firstrun.mjs';

export const id = 'adapters';

// 로컬 마켓플레이스 이름. 꾸러미가 들고 온 플러그인은 전부 이 하나에 속한다
// (깃허브 마켓플레이스와 달리 인터넷이 필요 없다).
export const MARKETPLACE = 'iris-local';

// 대화 기록 보존 기간. 기본값(30일)이면 몇 달 전 대화가 조용히 사라진다.
// 10년이면 사실상 "지우지 않음"이고, 설치기의 무삭제 약속과도 맞는다.
export const CLEANUP_PERIOD_DAYS = 3650;

// 훅 스크립트(부품 `hooks`)와 그 이름. `.test.py` 짝은 스크립트 옆에 같이 두되
// 훅으로 등록하지는 않는다(시험 파일이다).
// bg-leftover-guard.py(2.0.42)는 클로드 전용 Stop 훅이다 — 코덱스 hooks.json 에는 넣지 않는다.
// 맥(윈도우가 아닌 곳)에서만 타는 갈래의 표지. 윈도우에서는 아래 모든 값이 예전 그대로다.
// 맥의 차이: 일괄 종료 막기와 경로 보호 훅은 맥 판(mac/hooks 의 파이썬 파일)이고, 안티그래비티 훅 다리의 맥 판도 가드 옆에 함께 놓는다
// (윈도우에서는 다리가 따로 된 부품 `agy-hook-bridge` 로 풀린다 — 놓기만 하고 등록하지 않는 것은 같다).
const WIN = process.platform === 'win32';
export const HOOK_SCRIPTS = WIN
  ? ['block-blanket-kill.ps1', 'guard-iris-path.py', 'bg-leftover-guard.py']
  : ['block-blanket-kill.py', 'guard-iris-path.py', 'bg-leftover-guard.py'];
export const HOOK_EXTRAS = WIN
  ? ['block-blanket-kill.test.py', 'guard-iris-path.test.py', 'bg-leftover-guard.test.py']
  : ['block-blanket-kill.test.py', 'guard-iris-path.test.py', 'bg-leftover-guard.test.py', 'agy-hook-bridge.py', 'agy-hook-bridge.test.py'];

// 클로드 플러그인 5종. `part` = 잠금표 부품 id(= 도구 폴더 위치), `name` = 플러그인
// 이름(`<name>@iris-local` 로 켜진다). document-skills 만 허가서상 내려받기라
// 꾸러미에 없을 수 있다(`optional`).
export const CLAUDE_PLUGINS = Object.freeze([
  { part: 'superpowers', name: 'superpowers', description: '설계·계획·시험 주도 개발 등 작업 절차 스킬 묶음' },
  { part: 'self-improve', name: 'self-improve', description: '같은 실수를 반복하지 않도록 교훈을 기록·규칙화하는 자기개선 도구' },
  { part: 'frontend-design', name: 'frontend-design', description: '화면 디자인 감각을 잡아 주는 프런트엔드 디자인 지침' },
  { part: 'insane-search', name: 'insane-search', description: '차단된 사이트의 원문을 여러 경로로 확보하는 검색 도구' },
  { part: 'document-skills', name: 'document-skills', description: '엑셀·워드·파워포인트·PDF 문서를 직접 만들고 고치는 스킬 묶음', optional: true },
]);

// 문서 자동화 MCP 5종(파이썬). 오피스·한컴이 없어도 등록은 한다 — 나중에 깔면
// 바로 쓰이고, 지금은 `pending` 으로만 알린다(설계-v2 6-3 검사 2).
export const DOCUMENT_MCPS = Object.freeze([
  { part: 'hwp-automation', name: 'hwp-automation', app: 'hancom', label: '문서 자동화(한글)' },
  { part: 'excel-automation', name: 'excel-automation', app: 'office', label: '문서 자동화(엑셀)' },
  { part: 'ppt-automation', name: 'ppt-automation', app: 'office', label: '문서 자동화(파워포인트)' },
  { part: 'word-automation', name: 'word-automation', app: 'office', label: '문서 자동화(워드)' },
  { part: 'pdf-automation', name: 'pdf-automation', app: null, label: '문서 자동화(PDF)' },
]);

// ---------------------------------------------------------------------------
// 경로 계산 — 전부 잠금표 `dest` 에서 나온다
// ---------------------------------------------------------------------------

// manifest 가 먼저, 없으면 lock. `dest`·`entry`·`env` 는 잠금표에만 있는 필드라
// 둘 다 본다(manifest 는 dest 까지만 싣는다 — build\collect.mjs).
export function lockField(ctx, partId, field) {
  const fromManifest = ctx?.manifest?.parts?.[partId]?.[field];
  if (fromManifest !== undefined && fromManifest !== null) return fromManifest;
  const fromLock = ctx?.lock?.parts?.[partId]?.[field];
  return fromLock === undefined ? null : fromLock;
}

// `_agent/shared/tools/...`(슬래시) → `<root>\_agent\shared\tools\...`
export function underRoot(root, rel) {
  if (!rel) return null;
  const clean = String(rel).replace(/^[\\/]+/, '');
  if (!clean || clean === '.') return root;
  return path.join(root, clean.split('/').join(path.sep));
}

// 잠금표가 정한 그 도구의 폴더. dest 가 없으면 null.
export function toolDir(ctx, partId) {
  return underRoot(ctx.root, lockField(ctx, partId, 'dest'));
}

// 도구의 실행 진입점(잠금표 `entry`). entry 가 없으면 폴더만 돌려준다.
export function toolEntry(ctx, partId) {
  const dir = toolDir(ctx, partId);
  const entry = lockField(ctx, partId, 'entry');
  if (!dir) return null;
  return entry ? path.join(dir, String(entry).split('/').join(path.sep)) : dir;
}

// 도구의 판. 잠금표에 없으면 dest 의 마지막 칸(커밋 짧은 해시가 거기 들어간다).
export function toolVersion(ctx, partId) {
  const v = lockField(ctx, partId, 'version');
  if (v) return String(v);
  const dest = lockField(ctx, partId, 'dest');
  if (!dest) return 'unknown';
  const last = String(dest).split('/').filter(Boolean).pop();
  return last || 'unknown';
}

export const nodeExePath = (root) => (WIN
  ? path.join(root, '_agent', 'shared', 'tools', 'node', 'node.exe')
  : path.join(root, '_agent', 'shared', 'tools', 'node', 'bin', 'node'));
export const pythonShimPath = (root) => path.join(root, '_agent', 'shared', 'shims', WIN ? 'python.cmd' : 'python');
export const venvPythonPath = (root) => (WIN
  ? path.join(root, '_agent', 'runtime', 'venvs', 'document-mcp', 'Scripts', 'python.exe')
  : path.join(root, '_agent', 'runtime', 'venvs', 'document-mcp', 'bin', 'python'));
export const claudeScriptsDir = (root) => path.join(root, '_agent', 'claude', 'scripts');
export const checkFreshPath = (root) => path.join(root, '_ontology', 'check_fresh.py');
export const codexHomeDir = (root) => path.join(root, '_agent', 'codex');
export const codexSkillsDir = (root) => path.join(root, '_agent', 'codex', 'skills');
export const marketplaceDir = (root) => path.join(root, '_agent', 'claude', 'plugins', 'marketplaces', MARKETPLACE);
export const pluginCacheDir = (root, name, version) => path.join(root, '_agent', 'claude', 'plugins', 'cache', MARKETPLACE, name, version);
// 플레이라이트 MCP 는 실행한 폴더에 `.playwright-mcp\` 스냅샷 폴더를 만든다(T01).
// 그래서 전용 작업 폴더를 정해 두고 래퍼 .cmd 가 거기로 옮겨 간 뒤 실행한다 —
// MCP 설정에는 "실행 폴더" 항목이 없기 때문이다.
export const playwrightWrapDir = (root) => path.join(root, '_agent', 'shared', 'tools', 'playwright-mcp');
export const playwrightWorkDir = (root) => path.join(playwrightWrapDir(root), 'work');
export const playwrightWrapper = (root) => path.join(playwrightWrapDir(root), WIN ? 'playwright-mcp.cmd' : 'playwright-mcp.sh');

// ---------------------------------------------------------------------------
// 작은 유틸
// ---------------------------------------------------------------------------

function atomicWrite(fs, file, text) {
  ensureDir(path.dirname(file), { fs });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, text, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw e;
  }
  return file;
}

function readJson(fs, file) {
  if (!fs.existsSync(file)) return { data: {}, existed: false, ok: true };
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { data: {}, existed: true, ok: false, reason: 'not-an-object' };
    }
    return { data: parsed, existed: true, ok: true };
  } catch (err) {
    return { data: {}, existed: true, ok: false, reason: `unreadable: ${err.message}` };
  }
}

// 읽기 → mutate(data) 가 추가한 키 목록을 돌려줌 → 바뀐 게 있을 때만 원자 쓰기.
// 읽을 수 없는 기존 파일은 **건드리지 않는다**(그 사람 파일을 날리는 것보다 낫다).
function mergeJson(fs, root, file, mutate) {
  assertInside(root, file);
  const { data, existed, ok, reason } = readJson(fs, file);
  if (!ok) return { path: file, written: 'unchanged', added: [], reason };
  const added = mutate(data) ?? [];
  if (added.length === 0) return { path: file, written: 'unchanged', added: [] };
  atomicWrite(fs, file, `${JSON.stringify(data, null, 2)}\n`);
  return { path: file, written: existed ? 'merged' : 'created', added };
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// data[key] 가 객체가 아니면 새 객체로 바꿔 돌려준다(원래 값이 객체면 그대로).
function objectAt(data, key) {
  if (!isPlainObject(data[key])) data[key] = {};
  return data[key];
}

function crlf(lines) {
  return `${lines.join('\r\n')}\r\n`;
}

// ---------------------------------------------------------------------------
// 설치기 소유 판정 — 업데이트(--auto)가 갱신해도 되는 항목인가
// ---------------------------------------------------------------------------
//
// 이 단계의 기본 규칙은 "없는 키만 추가"다(머리말). 그런데 그 규칙만으로는
// **업데이트가 아무것도 못 고친다**: 새 판의 playwright-mcp 가 `…\npm\
// playwright-mcp\0.0.41` 로 옮겨 가도 `.claude.json` 의 명령은 옛 판 폴더를
// 계속 가리켜 MCP 서버가 통째로 죽는다.
//
// 그래서 딱 한 갈래만 예외로 둔다 — **우리가 쓴 것이 분명한 항목**:
// 명령·경로가 `<root>\_agent\shared\tools` 또는 `<root>\_agent\claude\scripts`
// 아래를 가리키는 MCP 서버·훅 항목. 이 둘은 설치기가 만들고 설치기만 쓰는
// 폴더라, 거기를 가리키는 줄은 지난 설치가 쓴 우리 줄이다.
//
// 반대로 **절대 건드리지 않는 것**: 그 사람이 손수 넣은 키(우리가 쓰는 이름이
// 아예 아닌 것), 그리고 이름은 같아도 명령이 저 두 폴더 **밖**을 가리키는 항목
// (= 그 사람이 자기 설치본으로 바꿔 놓은 것). 그런 항목은 그대로 둔다.
export function installerOwnedDirs(root) {
  return [
    path.join(root, '_agent', 'shared', 'tools'),
    path.join(root, '_agent', 'claude', 'scripts'),
  ];
}

// 문자열(명령·경로·인자) 하나가 설치기 소유 폴더 아래를 가리키나.
export function isInstallerOwnedPath(root, value) {
  if (!root || typeof value !== 'string' || !value.trim()) return false;
  const text = value.replace(/"/g, '');
  const dirs = installerOwnedDirs(root).map((d) => d.toLowerCase().replace(/[\\/]+$/, ''));
  // 명령 한 줄 안에 여러 경로가 섞여 있을 수 있어(powershell -File "<경로>")
  // 부분 문자열로 본다 — 슬래시 방향만 맞춰 준다.
  const hay = text.toLowerCase().split('/').join('\\');
  return dirs.some((d) => hay.includes(`${d}\\`));
}

// 플러그인 쪽 "우리 것" 판정. 플러그인 캐시(`_agent\claude\plugins\cache\
// iris-local\…`)도 설치기가 만들고 설치기만 쓰는 자리라 같은 예외를 받는다 —
// 새 판은 캐시 폴더 이름(판)이 달라지므로, 이 갱신이 없으면 업데이트해도
// 플러그인은 옛 판 폴더를 계속 가리킨다.
export function isOurPluginCache(root, p) {
  if (!root || typeof p !== 'string' || !p.trim()) return false;
  const base = path.join(root, '_agent', 'claude', 'plugins', 'cache', MARKETPLACE).toLowerCase();
  return p.toLowerCase().split('/').join('\\').startsWith(`${base}\\`);
}

// marketplace.json 의 `source` 는 marketplace 폴더 기준 **상대경로**다
// (`../../cache/iris-local/<이름>/<판>`). 우리가 쓴 모양인지만 본다.
export function isOurPluginSource(source) {
  if (typeof source !== 'string') return false;
  return source.split('\\').join('/').includes(`cache/${MARKETPLACE}/`);
}

// MCP 서버 항목(객체) 전체를 본다: command 와 args 중 하나라도 우리 폴더면 우리 것.
export function isInstallerOwnedEntry(root, entry) {
  if (!entry || typeof entry !== 'object') return false;
  const candidates = [entry.command, ...(Array.isArray(entry.args) ? entry.args : [])];
  return candidates.some((c) => isInstallerOwnedPath(root, c));
}

const nowIso = () => new Date().toISOString();

// ---------------------------------------------------------------------------
// 등록할 MCP 서버 목록
// ---------------------------------------------------------------------------
//
// 코덱스는 7종 전부를 `[mcp_servers.*]` 로 적는다. 클로드는 **6종**만 적는다
// (플레이라이트 + 문서 MCP 5) — self-improve 는 플러그인 자신이 `.mcp.json`
// (`command:"node"`, `args:["${CLAUDE_PLUGIN_ROOT}/server/index.js"]`)으로 이미
// 띄우기 때문이다. 둘 다 적으면 `claude mcp list` 에 `plugin:self-improve:
// self-improve` 와 `self-improve` 가 함께 떠 같은 도구 9종이 두 벌 보인다
// (2026-09-15 실측). 이 PC 의 실제 운영도 플러그인 쪽 하나만 쓴다.
// 대신 `settings.json` 의 `env.SELF_IMPROVE_DIR` 로 그 플러그인 서버가 영혼 안
// 기록 창고를 보게 이어 준다(플러그인 `.mcp.json` 에는 env 가 없어 세션 환경을
// 물려받는다). 코덱스에는 플러그인 체계가 없으므로 stdio 등록이 유일한 길이다.

export function mcpServerSpecs(ctx) {
  const root = ctx.root;
  const out = [];

  // 플레이라이트: 엣지 채널(D2-11). 래퍼 .cmd 가 작업 폴더로 옮겨 간 뒤 실행한다.
  out.push({
    name: 'playwright',
    part: 'playwright-mcp',
    command: playwrightWrapper(root),
    args: [],
    env: { ...(lockField(ctx, 'playwright-mcp', 'env') ?? { PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: '1' }) },
    entryFile: toolEntry(ctx, 'playwright-mcp'),
    kind: 'browser',
  });

  // 자기개선: 동봉 node 로 server\index.js.
  const selfEnv = lockField(ctx, 'self-improve', 'env') ?? { SELF_IMPROVE_DIR: '_agent/shared/self-improvement' };
  const selfEnvAbs = {};
  for (const [k, v] of Object.entries(selfEnv)) {
    // 잠금표의 env 값이 영혼 안 상대경로면 절대경로로 편다.
    selfEnvAbs[k] = /^_|^\./.test(String(v)) ? underRoot(root, v) : String(v);
  }
  out.push({
    name: 'self-improve',
    part: 'self-improve',
    command: nodeExePath(root),
    args: [toolEntry(ctx, 'self-improve')].filter(Boolean),
    env: selfEnvAbs,
    entryFile: toolEntry(ctx, 'self-improve'),
    kind: 'tool',
    // 클로드에는 적지 않는다(위 머리말) — 플러그인이 같은 서버를 이미 띄운다.
    claude: false,
  });

  // 문서 MCP 5종: venv 파이썬 + server.py.
  for (const doc of DOCUMENT_MCPS) {
    // 맥에는 한컴·오피스 자동화(윈도우 전용 COM)가 없다 — 앱에 기대지 않는 PDF 도구만 등록한다.
    if (!WIN && doc.app) continue;
    out.push({
      name: doc.name,
      part: doc.part,
      command: venvPythonPath(root),
      args: [toolEntry(ctx, doc.part)].filter(Boolean),
      env: { PYTHONUTF8: '1' },
      entryFile: toolEntry(ctx, doc.part),
      kind: 'document',
      app: doc.app,
      label: doc.label,
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// MCP 중계기(설계-MCP중계기.md 9절)
// ---------------------------------------------------------------------------
//
// 로컬 MCP 항목은 이름·env·범위를 그대로 둔 채 실행 명령만 안내원
// (`python -I <tools>\mcp-relay\relay.py shim --id <id>`)으로 쓴다. 실제 실행 명령은
// 등록부(`_agent\shared\mcp-relay\registry\<id>.json`, owner=installer)로 옮긴다.
// 이 형식은 mcp-relay/mcp_relay/store.py·sync.py 가 읽는 것과 같다(시험이 묶음).
//   · 중계기 부품이나 동봉 python 이 없으면 → 예전처럼 직접 항목(안전한 후퇴)
//   · 제외 목록(settings.json `exclude`, 기본 self-improve) → 직접
//   · 사용자가 `relay.py restore` 로 되돌린 항목(status=released) → 직접
export const RELAY_EXCLUDE_DEFAULT = Object.freeze(['self-improve']);
export const relayStateDir = (root) => path.join(root, '_agent', 'shared', 'mcp-relay');
export const relayRegistryId = (agent, name) => `${agent}.global.${name}`;
const SAFE_RELAY_ID = /^[A-Za-z0-9._-]{1,120}$/;

export function relayPaths(ctx) {
  const dir = toolDir(ctx, 'mcp-relay');
  const py = toolDir(ctx, 'python');
  return {
    relayPy: dir ? path.join(dir, 'relay.py') : null,
    // 맥 첫 판은 MCP 중계기를 쓰지 않는다(직접 연결) — python 을 비워 두면 아래 relaySpecs 가 "직접 연결"로 물러난다.
    python: py && WIN ? path.join(py, 'python.exe') : null,
  };
}

function readJsonSafe(fs, file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, '')); } catch { return null; }
}

function relayExclude(fs, root) {
  const s = readJsonSafe(fs, path.join(relayStateDir(root), 'settings.json'));
  return Array.isArray(s?.exclude) ? s.exclude : [...RELAY_EXCLUDE_DEFAULT];
}

// 직접 항목 specs → { specs(안내원 항목으로 바뀐 것 포함), registry(쓸 등록부) }.
// `existingArgsFor(name)` = 지금 설정에 있는 그 항목의 args(사용자가 더한 인자를 실제 명령 쪽으로 옮기려고).
export function relaySpecs(ctx, specs, agent, { fs = nodeFs, existingArgsFor = () => null } = {}) {
  const root = ctx.root;
  const { relayPy, python } = relayPaths(ctx);
  if (!relayPy || !python || !fs.existsSync(relayPy) || !fs.existsSync(python)) {
    return { specs, registry: [], relayed: [], reason: '중계기 부품 또는 동봉 python 없음 — 직접 연결' };
  }
  const exclude = new Set(relayExclude(fs, root));
  const configPath = agent === 'claude' ? claudeConfigJsonPath(root) : codexConfigTomlPath(root);
  const out = [];
  const registry = [];
  const relayed = [];
  for (const spec of specs) {
    const id = relayRegistryId(agent, spec.name);
    if (exclude.has(spec.name) || !SAFE_RELAY_ID.test(id)) { out.push(spec); continue; }
    const file = path.join(relayStateDir(root), 'registry', `${id}.json`);
    const prior = readJsonSafe(fs, file);
    if (prior?.status === 'released') { out.push(spec); continue; }
    const shimArgs = ['-I', relayPy, 'shim', '--id', id];
    // 사용자가 직접 항목에 더해 둔 인자(우리 경로·안내원 인자가 아닌 것)는 실제 명령으로 옮긴다.
    const before = prior?.real?.args ?? existingArgsFor(spec.name) ?? [];
    const extra = (Array.isArray(before) ? before : []).filter((a) => typeof a === 'string'
      && !isInstallerOwnedPath(root, a) && !spec.args.includes(a) && !shimArgs.includes(a));
    const real = { command: spec.command, args: [...spec.args, ...extra] };
    const data = {
      schema: 1, id, agent, scope: 'global', name: spec.name,
      configPath, configKind: agent === 'claude' ? 'claude-user' : 'codex', projectKey: null,
      real, original: real, expandVars: agent === 'claude', status: 'relayed', owner: 'installer',
      convertedAt: prior?.convertedAt ?? nowIso(),
    };
    const same = prior && JSON.stringify(prior.real) === JSON.stringify(real) && prior.status === 'relayed' && prior.owner === 'installer';
    if (!same) registry.push({ file, data });
    relayed.push(spec.name);
    out.push({ ...spec, command: python, args: shimArgs, relayed: true, real });
  }
  return { specs: out, registry, relayed };
}

export function writeRelayRegistry(root, entries, { fs = nodeFs } = {}) {
  const written = [];
  for (const { file, data } of entries) {
    assertInside(root, file);
    ensureDir(path.dirname(file), { fs });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify({ ...data, updatedAt: nowIso() }, null, 2)}\n`, 'utf8');
    fs.renameSync(tmp, file);
    written.push(path.basename(file));
  }
  const settings = path.join(relayStateDir(root), 'settings.json');
  if (entries.length && !fs.existsSync(settings)) {
    fs.writeFileSync(settings, `${JSON.stringify({ autoSync: true, exclude: [...RELAY_EXCLUDE_DEFAULT], python: null, startTimeoutSec: 120 }, null, 2)}\n`, 'utf8');
  }
  return written;
}

// 메뉴판 조사(일회성). 실패해도 설치는 계속 — 첫 세션이 스스로 메뉴판을 만든다.
async function runRelaySurvey(ctx, { fs, root, log }) {
  const { relayPy, python } = relayPaths(ctx);
  if (!relayPy || !python || !fs.existsSync(relayPy) || !fs.existsSync(python)) return { status: 'skipped', reason: '중계기 없음' };
  if (typeof ctx.run !== 'function') return { status: 'skipped', reason: '실행 헬퍼 없음' };
  if (ctx.env?.IRIS_INSTALLER_NO_RELAY_SURVEY === '1' || process.env.IRIS_INSTALLER_NO_RELAY_SURVEY === '1') {
    return { status: 'skipped', reason: 'IRIS_INSTALLER_NO_RELAY_SURVEY' };
  }
  try {
    const res = await ctx.run(python, ['-I', relayPy, '--state', relayStateDir(root), '--root', root, 'survey', '--missing', '--timeout', '60'],
      { cwd: root, env: { ...(ctx.env ?? {}) }, timeoutMs: 240000 });
    let rows = [];
    try { rows = JSON.parse(String(res?.out ?? '[]')); } catch { rows = []; }
    const ok = rows.filter((r) => r.ok).map((r) => r.id);
    const failed = rows.filter((r) => !r.ok).map((r) => ({ id: r.id, stage: r.stage }));
    if (failed.length) log(`[adapters] MCP 중계기 메뉴판 조사 실패 ${failed.length}개(첫 세션이 스스로 만듭니다)`);
    return { status: failed.length ? 'partial' : 'ok', ok, failed };
  } catch (e) {
    return { status: 'failed', reason: String(e?.message ?? e).slice(0, 200) };
  }
}

// ---------------------------------------------------------------------------
// 클로드 훅 (개발 PC 의 살아 있는 `_agent\claude\settings.json` 형식을 그대로 복제)
// ---------------------------------------------------------------------------

// 새 PC에는 시스템 파이썬이 없다. 그래서 훅의 파이썬은 동봉 shim 의 **절대경로**다
// (`python` 만 적으면 PATH 반영 전 첫 세션에서 훅이 통째로 실패한다).
// 훅은 전부 `shell: 'powershell'` 이다(2.0.55, 2026-11-09 학교 컴퓨터실 실측): 클로드코드는 훅을 Git Bash 로 돌리는데
// 동봉 MinGit 에는 bash.exe 가 없어, Git 을 따로 깐 적 없는 PC 에서는 훅이 파워셸로 떨어져 `"a" "b"` 꼴이 문법 오류가 났다.
// 파워셸 고정이면 Git Bash 가 있든 없든 같다. `-Command` 는 끝난 명령의 종료 코드를 1/0 으로 뭉개므로
// 차단(2)이 살아 있게 `; exit $LASTEXITCODE` 를 붙인다(실측: 없으면 1, 있으면 2).
export const CLAUDE_HOOK_SHELL = 'powershell';
const psCall = (exe, ...args) => `& ${[exe, ...args].map((a) => (/[\\/:\s]/.test(a) ? `"${a}"` : a)).join(' ')}`;
// 막는 훅(일괄 종료 막기 · 경로 보호 · 신선도 점검 · 남은 배경 작업): 스크립트의 종료 코드를 그대로 넘긴다 — 차단(2)이 살아야 한다.
const psRun = (exe, ...args) => `${psCall(exe, ...args)}; exit $LASTEXITCODE`;
// 알리기만 하는 훅: **어떤 경우에도 종료 코드 0, 오류 줄 없음 — 오래 걸려도.** 세션 시작 화면에 오류 한 줄을 남기면 안 된다.
// 바깥(클로드코드)의 훅 시간 제한이 먼저 끊으면 `exit 0` 에 닿지 못하고 "훅 시간 초과"가 남는다. 그래서 프로그램을 파워셸 안에서
// 직접 띄워 **바깥 제한보다 짧은 안쪽 제한**만큼만 기다리고, 넘으면 그 프로그램 하나만 끝낸 뒤 0 으로 마친다.
//   · 프로그램은 창 없이 띄우고 표준 출력 · 표준 오류를 받아 온다. 표준 오류는 읽어서 버린다(스크립트 없음 · 불러오기 실패 때의 글).
//   · 제때 끝났을 때만 표준 출력(알림 한 줄)을 그대로 내보낸다 — UTF-8 바이트로 쓴다(콘솔 글자표를 거치면 한글이 깨진다).
//     제한을 넘겨 끊은 경우에는 받다 만 출력을 내보내지 않는다.
//   · 프로그램을 못 띄웠을 때(node 없음)를 포함해 모든 오류는 `try { } catch { }` 가 삼킨다. 끝은 늘 `exit 0`.
//   · 경로는 파워셸 작은따옴표 글(안의 ' 는 '' 로)과 그 안의 큰따옴표로 감싼다 — 빈칸 · 한글이 있어도 깨지지 않는다.
//   · 안쪽 제한은 프로그램을 띄운 **뒤의 기다림**만 잰다. 파워셸이 뜨는 데 이미 오래 걸린 PC 에서는 그 기다림까지 더하면 바깥 제한에
//     닿을 수 있다. 그래서 맨 앞에서 이 파워셸이 뜬 시각을 읽어, 프로그램을 띄우기 전에 이미 `startupLimitMs` 를 넘겼으면 띄우지 않고
//     바로 0 으로 끝낸다 — 시작이 비정상적으로 느린 PC 에서 알림 하나 때문에 더 늦어지지 않게(그 세션은 알림을 한 번 거른다).
// 윈도우 파워셸 5.1 에서 돈다(.NET 의 Process · ReadToEndAsync 만 쓴다). 시험이 실제 파워셸로 잰다(30초 자는 가짜 도구 포함).
const psLiteral = (s) => `'${String(s).replace(/'/g, "''")}'`;
function psRunQuietTimed({ waitMs, startupLimitMs }, exe, ...args) {
  const argLine = args.map((a) => (/[\\/:\s]/.test(a) ? `"${a}"` : a)).join(' ');
  const run = [
    '$p = New-Object System.Diagnostics.Process',
    `$p.StartInfo.FileName = ${psLiteral(exe)}`,
    `$p.StartInfo.Arguments = ${psLiteral(argLine)}`,
    '$p.StartInfo.UseShellExecute = $false',
    '$p.StartInfo.CreateNoWindow = $true',
    '$p.StartInfo.RedirectStandardOutput = $true',
    '$p.StartInfo.RedirectStandardError = $true',
    '$p.StartInfo.StandardOutputEncoding = [Text.Encoding]::UTF8',
    '[void]$p.Start()',
    '$o = $p.StandardOutput.ReadToEndAsync()',
    '$e = $p.StandardError.ReadToEndAsync()',
    `if ($p.WaitForExit(${Number(waitMs)})) { if ($o.Wait(1000) -and $o.Result) { $b = [Text.Encoding]::UTF8.GetBytes($o.Result); $s = [Console]::OpenStandardOutput(); $s.Write($b, 0, $b.Length); $s.Flush() } } else { try { $p.Kill() } catch { } }`,
  ].join('; ');
  return [
    "try { $ErrorActionPreference = 'Stop'",
    '$t0 = [Diagnostics.Process]::GetCurrentProcess().StartTime',
    `if (([DateTime]::Now - $t0).TotalMilliseconds -lt ${Number(startupLimitMs)}) { ${run} }`,
    '} catch { }; exit 0',
  ].join('; ');
}

// 로그인 열쇠 알림 훅(2.0.65) — 세션이 시작될 때 부품 `iris-auth` 의 `status.mjs --hook` 을 한 번 부른다.
// IRIS 열쇠가 곧 끝나거나 끝났을 때만 한 줄을 내고, 알릴 것이 없으면 아무것도 내지 않는다(이 PC 의 파일만 읽는다).
//   · Node 를 띄우는 자리라 윈도우 인증서 목록도 믿게 한다(정적 검사 ㉒) — 값이 비어 있을 때만 채운다.
//   · 알림일 뿐이다: 스크립트가 없거나 깨져 있거나 node 가 없거나 오래 걸려도 종료 코드 0 · 오류 글 없음(psRunQuietTimed).
//   · 시간은 셋이다(전부 "바깥이 먼저 끊지 않게"를 위한 것):
//       바깥 = 클로드코드가 훅을 끊는 시간                          AUTH_NOTICE_TIMEOUT_SEC      20초
//       시작 한도 = 파워셸이 뜨는 데 이만큼 넘게 걸렸으면 node 를 띄우지 않는다   AUTH_NOTICE_STARTUP_LIMIT_MS 10초(바깥의 절반)
//       안쪽 = node 를 띄운 뒤 기다리는 시간(넘으면 그 node 만 끝낸다)       AUTH_NOTICE_INNER_TIMEOUT_MS  5초
//     가장 늦은 경우 = 시작 한도 직전에 띄움(10초) + 안쪽 기다림(5초) + 출력 받기(1초) ≈ 16초 < 바깥 20초.
//   · 클로드 전용. 코덱스 hooks.json 에는 넣지 않는다(코덱스 훅을 바꾸면 첫 실행 신뢰 확인에 닿는다).
export const AUTH_NOTICE_TIMEOUT_SEC = 20;
export const AUTH_NOTICE_STARTUP_LIMIT_MS = 10000;
export const AUTH_NOTICE_INNER_TIMEOUT_MS = 5000;
export const PS_TRUST_SYSTEM_CA = "if (-not $env:NODE_USE_SYSTEM_CA) { $env:NODE_USE_SYSTEM_CA = '1' }";
export const authToolDir = (root) => path.join(root, '_agent', 'shared', 'tools', 'iris-auth');
export function authNoticeHookCommand(node, script, { innerTimeoutMs = AUTH_NOTICE_INNER_TIMEOUT_MS, startupLimitMs = AUTH_NOTICE_STARTUP_LIMIT_MS } = {}) {
  return `${PS_TRUST_SYSTEM_CA}; ${psRunQuietTimed({ waitMs: innerTimeoutMs, startupLimitMs }, node, script, '--hook')}`;
}

// 이 훅이 이 판(2.0.65)을 만드는 동안 거쳐 온 꼴 — 지금 꼴과 함께, **명령 전체가 이 가운데 하나와 글자가 같을 때만** 우리 줄로 보고
// 갈아 끼운다(updateOwnedHook 의 knownCommands). 처음 싣는 판이라 밖에 깔린 옛 꼴은 없지만, 판을 만드는 동안 시험 설치한 곳에는 있을 수 있다.
// 그 사람이 손댄 줄(뒤에 자기 명령을 붙임 · 인자를 바꿈)은 어느 것과도 같지 않으므로 그대로 둔다.
export function historicalAuthNoticeCommands(node, script) {
  const call = `& "${node}" "${script}" --hook`;
  return [
    `${PS_TRUST_SYSTEM_CA}; ${call}; exit $LASTEXITCODE`,                 // 종료 코드를 그대로 넘기던 꼴
    `${PS_TRUST_SYSTEM_CA}; try { ${call} 2>$null } catch { }; exit 0`,   // 늘 0 이지만 안쪽 시간 제한이 없던 꼴
    // 안쪽 제한 6초 · 시작 한도 없음 · 출력 받기 2초이던 꼴
    `${PS_TRUST_SYSTEM_CA}; try { $ErrorActionPreference = 'Stop'; $p = New-Object System.Diagnostics.Process; $p.StartInfo.FileName = ${psLiteral(node)}; $p.StartInfo.Arguments = ${psLiteral(`"${script}" --hook`)}; $p.StartInfo.UseShellExecute = $false; $p.StartInfo.CreateNoWindow = $true; $p.StartInfo.RedirectStandardOutput = $true; $p.StartInfo.RedirectStandardError = $true; $p.StartInfo.StandardOutputEncoding = [Text.Encoding]::UTF8; [void]$p.Start(); $o = $p.StandardOutput.ReadToEndAsync(); $e = $p.StandardError.ReadToEndAsync(); if ($p.WaitForExit(6000)) { if ($o.Wait(2000) -and $o.Result) { $b = [Text.Encoding]::UTF8.GetBytes($o.Result); $s = [Console]::OpenStandardOutput(); $s.Write($b, 0, $b.Length); $s.Flush() } } else { try { $p.Kill() } catch { } }; } catch { }; exit 0`,
  ];
}

// 맥의 훅 명령: 기본 셸(sh)에서 `"<파이썬 심>" "<스크립트>" [인자]` 한 줄. 종료 코드는 그대로 넘어간다.
const shCall = (exe, ...args) => [exe, ...args].map((a) => (/^[A-Za-z0-9_.-]+$/.test(a) ? a : `"${String(a).replace(/(["\\$`])/g, '\\$1')}"`)).join(' ');
function macClaudeHookGroups(root) {
  const scripts = claudeScriptsDir(root);
  const py = pythonShimPath(root);
  return {
    PreToolUse: [
      { matcher: 'Bash', hooks: [{ type: 'command', command: shCall(py, path.join(scripts, 'block-blanket-kill.py')), timeout: 15, statusMessage: '일괄 킬 가드 검사 중' }] },
      { matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash', hooks: [{ type: 'command', command: shCall(py, path.join(scripts, 'guard-iris-path.py')), timeout: 10, statusMessage: 'IRIS 경로 실존 가드 검사 중' }] },
    ],
    SessionStart: [
      { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', command: shCall(py, checkFreshPath(root), '--hook', 'session'), timeout: 30, statusMessage: '온톨로지 신선도 점검' }] },
    ],
    Stop: [
      { hooks: [{ type: 'command', command: shCall(py, path.join(scripts, 'bg-leftover-guard.py')), timeout: 15 }] },
    ],
  };
}
function macCodexHookConfig(root) {
  const scripts = claudeScriptsDir(root);
  const py = pythonShimPath(root);
  return {
    hooks: {
      PreToolUse: [
        { matcher: 'Bash', hooks: [{ type: 'command', command: shCall(py, path.join(scripts, 'block-blanket-kill.py')), timeout: 15, statusMessage: '일괄 킬 가드 검사 중' }] },
        { matcher: 'Bash', hooks: [{ type: 'command', command: shCall(py, path.join(scripts, 'guard-iris-path.py')), timeout: 10, statusMessage: 'IRIS 경로 실존 가드 검사 중' }] },
      ],
      SessionStart: [
        { matcher: 'startup|resume|clear|compact', hooks: [{ type: 'command', command: shCall(py, checkFreshPath(root), '--hook', 'session'), timeout: 30, statusMessage: '온톨로지 신선도 점검' }] },
      ],
    },
  };
}

export function claudeHookGroups(root) {
  if (!WIN) return macClaudeHookGroups(root);
  const scripts = claudeScriptsDir(root);
  const py = pythonShimPath(root);
  return {
    PreToolUse: [
      {
        matcher: 'Bash|PowerShell',
        hooks: [{
          type: 'command',
          command: `powershell -NoProfile -ExecutionPolicy Bypass -File "${path.join(scripts, 'block-blanket-kill.ps1')}"; exit $LASTEXITCODE`,
          shell: CLAUDE_HOOK_SHELL,
          timeout: 15,
          statusMessage: '일괄 킬 가드 검사 중',
        }],
      },
      {
        matcher: 'Write|Edit|MultiEdit|NotebookEdit|Bash|PowerShell',
        hooks: [{
          type: 'command',
          command: psRun(py, path.join(scripts, 'guard-iris-path.py')),
          shell: CLAUDE_HOOK_SHELL,
          timeout: 10,
          statusMessage: 'IRIS 경로 실존 가드 검사 중',
        }],
      },
    ],
    SessionStart: [
      {
        matcher: 'startup|resume|clear|compact',
        hooks: [{
          type: 'command',
          command: psRun(py, checkFreshPath(root), '--hook', 'session'),
          shell: CLAUDE_HOOK_SHELL,
          timeout: 30,
          statusMessage: '온톨로지 신선도 점검',
        }],
      },
    ],
    // 답을 마치기 직전: 이번 차례에 띄우고 안 끈 배경 명령이 있으면 한 번 멈춰 세운다(2.0.42).
    // 끄지 않은 배경 명령은 IRIS 창에 '작업 중'(파란 고리)을 계속 남긴다. Stop 은 matcher 가 없다.
    Stop: [
      {
        hooks: [{
          type: 'command',
          command: psRun(py, path.join(scripts, 'bg-leftover-guard.py')),
          shell: CLAUDE_HOOK_SHELL,
          timeout: 15,
        }],
      },
    ],
  };
}

// 코덱스 `hooks.json` — 개발 PC 의 살아 있는 `_agent\codex\hooks.json` 형식.
// 같은 두 훅이지만 ⓐ 도구 이름이 다르고(`Bash` 만) ⓑ 명령 앞에 파워셸 호출
// 연산자 `&` 가 붙는다.
export function codexHookConfig(root) {
  if (!WIN) return macCodexHookConfig(root);
  const scripts = claudeScriptsDir(root); // 훅 스크립트는 한 벌만 둔다(양쪽이 같은 파일을 부른다)
  const py = pythonShimPath(root);
  return {
    hooks: {
      PreToolUse: [
        {
          matcher: 'Bash',
          hooks: [{
            type: 'command',
            command: `powershell -NoProfile -ExecutionPolicy Bypass -File "${path.join(scripts, 'block-blanket-kill.ps1')}"`,
            timeout: 15,
            statusMessage: '일괄 킬 가드 검사 중',
          }],
        },
        {
          matcher: 'Bash',
          hooks: [{
            type: 'command',
            command: `& "${py}" "${path.join(scripts, 'guard-iris-path.py')}"`,
            timeout: 10,
            statusMessage: 'IRIS 경로 실존 가드 검사 중',
          }],
        },
      ],
      SessionStart: [
        {
          matcher: 'startup|resume|clear|compact',
          hooks: [{
            type: 'command',
            command: `& "${py}" "${checkFreshPath(root)}" --hook session`,
            timeout: 30,
            statusMessage: '온톨로지 신선도 점검',
          }],
        },
      ],
    },
  };
}

// 훅 명령 한 줄을 낱말로 가른다. 따옴표 안은 빈칸이 있어도 한 덩이다.
// 파워셸 꼴(2.0.55)은 `…script.py"; exit $LASTEXITCODE` 처럼 경로 뒤에 `;` 가 붙는다 — 떼고 본다.
// 파워셸 작은따옴표 글 안에 큰따옴표로 감싼 경로(`'"C:\…\x.mjs" --hook'` — 알림 훅의 꼴)도 한 덩이로 읽는다.
function commandTokens(command) {
  const out = [];
  for (const m of String(command ?? '').matchAll(/'?"([^"]*)"'?|(\S+)/g)) {
    const t = (m[1] ?? m[2] ?? '').replace(/"/g, '').replace(/;+$/, '').replace(/^'+|'+$/g, '');
    if (t) out.push(t);
  }
  return out;
}

// 명령 글 안에 그 경로가 **통째로**(앞뒤가 따옴표 · 빈칸 · 글의 끝) 적혀 있나. 대소문자 · 슬래시 방향은 보지 않는다.
// 낱말로 가르는 것과 따로 본다 — 명령의 꼴(따옴표가 겹친 꼴 등)이 달라져도 "우리가 놓은 바로 그 경로"는 놓치지 않게.
function commandMentionsPath(command, wantedPath) {
  const hay = normPath(command);
  const needle = normPath(wantedPath);
  if (!needle) return false;
  for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) {
    const before = i === 0 ? ' ' : hay[i - 1];
    const after = i + needle.length >= hay.length ? ' ' : hay[i + needle.length];
    if (/["'\s]/.test(before) && /["'\s;]/.test(after)) return true;
  }
  return false;
}

const HOOK_SCRIPT_EXT = /\.(ps1|py|cjs|js|mjs)$/i;
const normPath = (p) => String(p ?? '').split('/').join('\\').toLowerCase();

// 훅 하나가 부르는 스크립트의 경로(명령에 적힌 그대로). 없으면 null.
function hookScriptPath(hook) {
  return commandTokens(hook?.command).find((t) => HOOK_SCRIPT_EXT.test(t)) ?? null;
}

// 2.0.64 까지 등록해 온 훅 넷(일괄 종료 막기 · 경로 보호 · 신선도 점검 · 남은 배경 작업)은 지금까지처럼
// **파일 이름**으로 알아본다 — 그 사람이 같은 이름의 자기 사본을 부르도록 돌려 둔 훅도 "이미 있음"으로
// 존중해 온 동작을 바꾸지 않는다(시험이 묶음). 2.0.65 부터 더하는 훅은 이름이 흔할 수 있어
// (`status.mjs` 처럼) 이름이 아니라 **IRIS 가 놓은 경로**로만 알아본다 — 아래 isSameOwnedScript.
export const NAME_MATCHED_HOOKS = Object.freeze([...HOOK_SCRIPTS, 'check_fresh.py']);
const isNameMatched = (name) => NAME_MATCHED_HOOKS.some((n) => n.toLowerCase() === String(name).toLowerCase());

// `candidate`(이미 있는 훅의 스크립트 경로)가 `wanted`(우리가 놓는 스크립트 경로)와 **같은 IRIS 부품의 같은 파일**인가.
//   · 경로가 글자 그대로 같으면 같다(대소문자 · 슬래시 방향 무시).
//   · 둘 다 같은 설치기 소유 폴더 아래이고, 그 폴더 바로 밑 칸(부품 폴더)과 파일 이름이 같으면 같다
//     — 부품 안에서 판 폴더가 바뀌어도(`<부품>\1.0\x.mjs` → `<부품>\1.1\x.mjs`) 옛 훅을 우리 것으로 알아보려고.
// 그 사람이 다른 곳에 둔 같은 이름의 스크립트(`D:\내것\status.mjs`)는 같지 않다.
export function isSameOwnedScript(root, candidate, wanted) {
  const c = normPath(candidate);
  const w = normPath(wanted);
  if (!c || !w) return false;
  if (c === w) return true;
  if (!root) return false;
  if (path.win32.basename(c) !== path.win32.basename(w)) return false;
  for (const dir of installerOwnedDirs(root)) {
    const base = `${normPath(dir).replace(/\\+$/, '')}\\`;
    if (!c.startsWith(base) || !w.startsWith(base)) continue;
    const head = (p) => p.slice(base.length).split('\\')[0];
    return head(c) === head(w);
  }
  return false;
}

// 이미 있는 훅 하나(`h`)가 우리가 놓으려는 훅 하나(`w`)와 같은 스크립트를 부르나.
function hookMatches(root, h, w) {
  const wantedPath = hookScriptPath(w);
  if (!wantedPath) return false;
  const name = path.win32.basename(normPath(wantedPath));
  const cmd = String(h?.command ?? '');
  // 옛 훅 넷: 이름이 명령 어디에든 있으면 같은 훅(지금까지의 동작 그대로).
  if (isNameMatched(name)) return cmd.toLowerCase().includes(name);
  // 새 훅: 명령 안에 IRIS 가 놓은 그 파일이 있어야 한다 — 그 경로가 통째로 적혀 있거나, 스크립트 낱말 가운데 같은 부품의 같은 파일이 있거나.
  if (commandMentionsPath(cmd, wantedPath)) return true;
  return commandTokens(cmd).some((t) => HOOK_SCRIPT_EXT.test(t) && isSameOwnedScript(root, t, wantedPath));
}

// 같은 스크립트를 부르는 훅이 이미 있는지(=우리 훅이 이미 등록됐는지) 본다.
// 옛 훅 넷은 사람이 손으로 고친 경로·인자까지 같을 필요는 없다 — 스크립트 파일 이름이 같으면
// "이미 있다"로 보고 (경로 갱신 말고는) 건드리지 않는다. 새 훅은 IRIS 가 놓은 경로일 때만 "이미 있다".
function findHookEntry(list, entry, root = null) {
  const wanted = (entry?.hooks ?? []).filter((w) => hookScriptPath(w));
  if (wanted.length === 0) return null;
  for (const existing of list) {
    for (const h of existing?.hooks ?? []) {
      if (wanted.some((w) => hookMatches(root, h, w))) return existing;
    }
  }
  return null;
}

// 신선도 훅(`check_fresh.py --hook session`)은 스크립트가 `_ontology` 에, 파이썬이 `shims` 에 있어 명령 어디에도
// 설치기 소유 폴더가 나오지 않는다. 그래서 2.0.54 이전 판이 놓은 옛 꼴(`"<심>" "<설치 폴더>\_ontology\check_fresh.py" --hook session`,
// 껍데기 없음)이 2.0.55 의 파워셸 전환에서 빠져 업데이트해도 그대로 남았다 — Git Bash 없는 PC 에서 세션 시작 때마다 깨지는 꼴이다(2.0.65 에서 고침).
// 이 훅만 따로 알아본다 — 단, **과거 설치기가 실제로 써 넣은 명령 전체와 글자가 같을 때만** 우리 줄이다.
// 갈아 끼울 때는 명령 한 줄을 통째로 바꾸므로, 그 사람이 뒤에 `; 자기 명령` 을 붙였거나 인자를 바꿨다면 그것까지 지우게 된다.
// 그래서 스크립트 경로와 `--hook session` 만 보고 판단하지 않는다: 조금이라도 다르면 그 사람이 손댄 줄로 보고 그대로 둔다
// (그 줄에 신선도 점검이 이미 걸려 있으므로 우리 훅을 하나 더 더하지도 않는다 — 이름 판정이 "이미 있음"으로 본다).
// 꼴은 저장소 이력의 모든 판(2.0.0 ~ 2.0.64, 꼬리표 73개)에서 확인한 두 가지뿐이다. 1.x 판은 이 훅을 등록하지 않았다.
export function historicalFreshnessCommands(root) {
  const shim = pythonShimPath(root);
  const fresh = checkFreshPath(root);
  return [
    `"${shim}" "${fresh}" --hook session`,                        // 2.0.0 ~ 2.0.54 (껍데기 칸 없음)
    `& "${shim}" "${fresh}" --hook session; exit $LASTEXITCODE`,  // 2.0.55 ~ 2.0.64 (shell: powershell)
  ];
}
// 명령 전체가 알려진 꼴 가운데 하나와 같은가. 윈도우 경로라 대소문자만 무시하고(앞뒤 빈칸도), 그 밖에는 글자 그대로 본다.
export function matchesKnownCommand(command, forms) {
  const c = String(command ?? '').trim().toLowerCase();
  return c !== '' && (forms ?? []).some((f) => String(f ?? '').trim().toLowerCase() === c);
}
const isFreshnessHook = (root, w) => normPath(hookScriptPath(w)) === normPath(checkFreshPath(root));

// 업데이트 예외: 이미 있는 **우리** 훅의 명령이 새 판의 명령과 다르면 그 한 줄만 갈아 끼운다(판 폴더가 바뀌면 옛 경로는 없다).
// "우리 줄"인지는 두 가지 가운데 하나로 본다 — 한 훅에 둘을 섞지 않는다:
//   ⓐ 전체 일치(`knownCommands(w)` 가 목록을 준 훅, 그리고 신선도 훅은 **언제나**): 명령 전체가 그 목록의 꼴이나 지금 꼴과 글자가 같을 때만.
//      신선도 훅 · 로그인 열쇠 알림 훅이 이 길이다. 소유 폴더 판정으로 넘어가지 않는다 — 넘어가면 그 사람이 뒤에 붙인 명령이
//      설치 폴더의 프로그램(예: 동봉 node)을 쓰는 것만으로 "우리 줄"이 되어 붙인 명령까지 지워진다(2026-11-27 재검토 "막아야 함").
//   ⓑ 소유 폴더(그 밖의 훅 — 2.0.x 부터의 동작 그대로): 명령이 설치기 소유 폴더를 가리키면 우리 줄.
//      알려진 한계(이 판에서 바꾸지 않음): 이 길의 훅에 그 사람이 `; 자기 명령` 을 붙여 두었으면 갈아 끼울 때 함께 지워진다.
// 그 사람이 다른 곳의 스크립트를 부르도록 바꿔 두었으면 어느 길에서도 손대지 않는다.
function updateOwnedHook(root, existing, wanted, knownCommands = null) {
  let changed = false;
  for (const w of wanted.hooks ?? []) {
    if (!hookScriptPath(w)) continue;
    const listed = typeof knownCommands === 'function' ? knownCommands(w) : null;
    const exact = Array.isArray(listed) ? listed : (isFreshnessHook(root, w) ? [] : null);
    for (const h of existing.hooks ?? []) {
      const cmd = String(h?.command ?? '');
      if (!hookMatches(root, h, w)) continue;
      const ours = exact ? matchesKnownCommand(cmd, [...exact, w.command]) : isInstallerOwnedPath(root, cmd);
      if (!ours) continue; // 그 사람 사본이거나 그 사람이 손댄 줄 — 그대로
      // 2.0.55: 명령과 함께 실행 껍데기(shell)도 우리 값으로 — 옛 판 훅은 shell 이 없어 Git Bash 없는 PC 에서 깨졌다.
      // 2.0.65: 시간 제한(timeout)도 우리 값으로 — 판이 제한을 바꿔도 이미 깔린 PC 에는 옛 값이 남았다.
      const sameShell = w.shell === undefined || h.shell === w.shell;
      const sameTimeout = w.timeout === undefined || h.timeout === w.timeout;
      if (cmd === w.command && sameShell && sameTimeout) continue;
      h.command = w.command;
      if (w.shell !== undefined) h.shell = w.shell;
      if (w.timeout !== undefined) h.timeout = w.timeout;
      changed = true;
    }
  }
  return changed;
}

// hooks 블록에 우리 항목을 **더하기만** 한다(기존 항목은 순서까지 그대로).
// 예외는 하나 — 위 updateOwnedHook 의 "우리 훅 경로 갱신".
// (시험이 되풀이 적용을 직접 재려고 export 한다 — 설치 흐름은 아래 두 쓰기 함수로만 부른다.)
// `knownCommands(w)` = 그 훅을 "명령 전체가 같을 때만" 갈아 끼우게 하는 꼴 목록(없으면 null — updateOwnedHook 머리말).
export function mergeHooks(data, groups, added, prefix, root = null, { knownCommands = null } = {}) {
  const hooks = objectAt(data, 'hooks');
  for (const [event, entries] of Object.entries(groups)) {
    if (!Array.isArray(hooks[event])) {
      if (hooks[event] !== undefined) continue; // 모양이 다르면 손대지 않는다
      hooks[event] = [];
    }
    for (const entry of entries) {
      const existing = findHookEntry(hooks[event], entry, root);
      if (existing) {
        if (root && updateOwnedHook(root, existing, entry, knownCommands)) {
          added.push(`${prefix}${event}[${entry.matcher ?? '*'}](updated)`);
        }
        continue;
      }
      hooks[event].push(entry);
      added.push(`${prefix}${event}[${entry.matcher ?? '*'}]`);
    }
  }
}

// ---------------------------------------------------------------------------
// TOML 병합 — 텍스트로 다룬다(코덱스가 쓴 주석·순서를 살리려고)
// ---------------------------------------------------------------------------

// TOML 기본 문자열: 역슬래시와 따옴표만 이스케이프하면 윈도 경로에 충분하다.
export function tomlString(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function tomlValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return String(value);
  if (Array.isArray(value)) return `[${value.map((v) => tomlValue(v)).join(', ')}]`;
  return tomlString(value);
}

// 최상위(첫 `[table]` 앞) 영역에만 있는 키인지. 테이블 안의 같은 이름은 다른 설정이다.
function topRegion(text) {
  const firstTable = text.search(/^\s*\[/m);
  return firstTable === -1 ? text : text.slice(0, firstTable);
}

export function hasTopKey(text, key) {
  return new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`, 'm').test(topRegion(text));
}

export function hasTable(text, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^\\s*\\[${esc}\\]`, 'm').test(text);
}

// `[table]` 의 본문(다음 테이블 헤더 전까지)에 그 키가 있는지.
export function hasTableKey(text, table, key) {
  const esc = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^\\s*\\[${esc}\\]\\s*$`, 'm').exec(text);
  if (!m) return false;
  const after = text.slice(m.index + m[0].length);
  const next = after.search(/^\s*\[/m);
  const body = next === -1 ? after : after.slice(0, next);
  return new RegExp(`^\\s*${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=`, 'm').test(body);
}

// `[table]` 머리 바로 다음 줄에 키를 끼워 넣는다(테이블이 이미 있을 때).
function insertIntoTable(text, table, line) {
  const esc = table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(`^\\s*\\[${esc}\\]\\s*$`, 'm').exec(text);
  if (!m) return null;
  const at = m.index + m[0].length;
  return `${text.slice(0, at)}\n${line}${text.slice(at)}`;
}

// `[mcp_servers.<이름>]` 블록 하나의 범위(머리 ~ 다음 다른 테이블 앞)를 찾는다.
// `[mcp_servers.<이름>.env]` 같은 하위 테이블은 그 블록의 일부다.
export function findMcpTable(text, name) {
  const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const head = new RegExp(`^[ \\t]*\\[mcp_servers\\.${esc}\\][ \\t]*$`, 'm').exec(text);
  if (!head) return null;
  const start = head.index;
  const after = text.slice(start + head[0].length);
  const headerRe = /^[ \t]*\[([^\]]+)\][ \t]*$/gm;
  let end = text.length;
  let m;
  while ((m = headerRe.exec(after)) !== null) {
    const table = m[1].trim();
    if (table === `mcp_servers.${name}` || table.startsWith(`mcp_servers.${name}.`)) continue;
    end = start + head[0].length + m.index;
    break;
  }
  return { start, end, body: text.slice(start, end) };
}

// 업데이트 예외(위 〈설치기 소유 판정〉의 TOML 판): 그 블록의 `command` 가 우리
// 폴더를 가리키면 `command`·`args` 두 줄만 새 판으로 바꾼다. 블록을 통째로
// 바꾸지 않는다 — 그 사람이 `[mcp_servers.<이름>.env]` 하위 테이블에 손으로
// 더한 줄이나 다른 키는 그대로 남아야 한다.
export function updateOwnedMcpTable(text, name, block, root) {
  const found = findMcpTable(text, name);
  if (!found) return null;
  const cmd = /^[ \t]*command[ \t]*=[ \t]*"((?:[^"\\]|\\.)*)"/m.exec(found.body);
  const value = cmd ? cmd[1].replace(/\\\\/g, '\\').replace(/\\"/g, '"') : null;
  // JSON 쪽(isInstallerOwnedEntry)과 같은 기준: command **또는 args** 가 우리 폴더면 우리 것.
  // 문서 MCP 는 command 가 venv 파이썬(`_agent\runtime\venvs`)이고 server.py 가 args 에 있어,
  // command 만 보던 2.0.51 까지는 업데이트가 이 블록을 건너뛰었다(2026-10-28 업그레이드 실측).
  const argsLine = /^[ \t]*args[ \t]*=.*$/m.exec(found.body);
  const argsText = argsLine ? argsLine[0].replace(/\\\\/g, '\\') : '';
  if (!isInstallerOwnedPath(root, value) && !isInstallerOwnedPath(root, argsText)) return null;

  const newCmdLine = /^[ \t]*command[ \t]*=.*$/m.exec(block);
  const newArgsLine = /^[ \t]*args[ \t]*=.*$/m.exec(block);
  let body = found.body;
  if (newCmdLine) body = body.replace(/^[ \t]*command[ \t]*=.*$/m, newCmdLine[0]);
  if (newArgsLine) body = body.replace(/^[ \t]*args[ \t]*=.*$/m, newArgsLine[0]);
  if (body === found.body) return null;
  return `${text.slice(0, found.start)}${body}${text.slice(found.end)}`;
}

// MCP 서버 한 개를 TOML 블록으로.
export function mcpTomlBlock(spec) {
  const lines = [`[mcp_servers.${spec.name}]`, `command = ${tomlString(spec.command)}`];
  lines.push(`args = ${tomlValue(spec.args ?? [])}`);
  lines.push('startup_timeout_sec = 30');
  const env = spec.env ?? {};
  if (Object.keys(env).length) {
    lines.push('');
    lines.push(`[mcp_servers.${spec.name}.env]`);
    for (const [k, v] of Object.entries(env)) lines.push(`${k} = ${tomlString(v)}`);
  }
  return `${lines.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// 단계 본체
// ---------------------------------------------------------------------------

export async function run(ctx) {
  const fs = ctx?.fs ?? nodeFs;
  const root = ctx?.root;
  if (!root) throw new StageError('E-ADAPTERS', '설치 폴더 경로가 없어 에이전트 설정을 만들 수 없습니다.', { ctx: 'root' });
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};

  const recorded = {
    claude: { files: [], plugins: [], mcp: [], hooks: [], settings: null, marketplace: MARKETPLACE },
    codex: { files: [], mcp: [], skills: { copied: [], kept: 0 }, hooks: null, config: null },
    missing: [],
    apps: {},
  };
  const pending = [];
  const seen = new Set();
  const addPending = (capability, reason) => {
    const key = `${capability}::${reason}`;
    if (seen.has(key)) return;
    seen.add(key);
    pending.push({ capability, reason });
  };
  const rel = (p) => path.relative(root, p).split(path.sep).join('\\') || '.';
  const note = (side, p) => recorded[side].files.push(rel(p));

  ensureDir(assertInside(root, path.join(root, '_agent', 'claude')), { fs });
  ensureDir(assertInside(root, codexHomeDir(root)), { fs });

  // ── 1. 훅 스크립트 두 개 ──────────────────────────────────────────────
  placeHookScripts(ctx, { fs, root, recorded, note, log });

  // ── 2. 클로드 settings.json ───────────────────────────────────────────
  recorded.claude.settings = writeClaudeSettings(ctx, { fs, root, recorded, note, log });

  // ── 3. 클로드 플러그인(로컬 마켓플레이스 + 캐시 복사) ──────────────────
  for (const spec of CLAUDE_PLUGINS) {
    if (spec.optional) continue; // document-skills 는 아래에서 따로
    const r = registerClaudePlugin(ctx, spec, { fs, root, log });
    recorded.claude.plugins.push(r);
    for (const f of r.files ?? []) note('claude', f);
  }
  // document-skills: 허가서상 **내려받기** 부품이라 꾸러미에 없을 수 있다.
  // 있으면 지금 등록하고, 없으면 대기로 남긴다. 온라인 단계가 내려받은 뒤
  // 같은 함수를 다시 부르면 그때 등록된다.
  const docSkills = registerDocumentSkills(ctx, { fs, log });
  recorded.claude.plugins.push(docSkills);
  for (const f of docSkills.files ?? []) note('claude', f);
  if (docSkills.status === 'missing') {
    recorded.missing.push({ what: 'document-skills 플러그인', from: docSkills.source ?? null });
    addPending('문서 작성 스킬(엑셀·워드·PPT·PDF)', '허가서상 내려받기 부품이라 꾸러미에 없음 — 다음 ⑦ 계정 연결 단계가 인터넷에서 받아 자동 등록합니다(인터넷이 없으면 다음 실행에서)');
  }

  // ── 4. 클로드 .claude.json 의 mcpServers (6종 — self-improve 는 플러그인 몫) ─
  const specs = mcpServerSpecs(ctx);
  const directClaudeSpecs = specs.filter((s) => s.claude !== false);
  writePlaywrightWrapper(ctx, { fs, root, recorded, note, log });
  // ── 4-1. MCP 중계기: 로컬 MCP 를 안내원 항목으로(설계-MCP중계기.md 9절) ───
  const claudeJson = readJsonSafe(fs, claudeConfigJsonPath(root));
  const claudeRelay = relaySpecs(ctx, directClaudeSpecs, 'claude', {
    fs, existingArgsFor: (n) => claudeJson?.mcpServers?.[n]?.args ?? null,
  });
  const codexRelay = relaySpecs(ctx, specs, 'codex', { fs });
  const claudeSpecs = claudeRelay.specs;
  recorded.relay = {
    claude: claudeRelay.relayed, codex: codexRelay.relayed, reason: claudeRelay.reason ?? null,
    registry: writeRelayRegistry(root, [...claudeRelay.registry, ...codexRelay.registry], { fs }),
  };
  const claudeMcp = writeClaudeMcpServers(ctx, claudeSpecs, { fs, root });
  recorded.claude.mcp = claudeSpecs.map((s) => s.name);
  recorded.claude.mcpViaPlugin = specs.filter((s) => s.claude === false).map((s) => s.name);
  recorded.claude.mcpFile = { path: rel(claudeMcp.path), written: claudeMcp.written, added: claudeMcp.added };
  if (claudeMcp.written !== 'unchanged') note('claude', claudeMcp.path);

  // ── 5. secrets ────────────────────────────────────────────────────────
  for (const f of writeSecrets(ctx, { fs, root })) note('claude', f);

  // ── 6. 코덱스 config.toml ─────────────────────────────────────────────
  recorded.codex.config = writeCodexConfig(ctx, codexRelay.specs, { fs, root, log });
  recorded.codex.mcp = specs.map((s) => s.name);
  note('codex', codexConfigTomlPath(root));

  // ── 6-2. 첫 실행 물음 미리 답하기(온보딩·폴더 신뢰) ────────────────────
  // v1 설치기(install.mjs)만 부르던 것을 v2 엔진이 빠뜨려 2.0.0~2.0.19 신규 설치는
  // 첫 세션에서 "Do you trust the files in this folder?" 가 영어로 떴다(2026-09-19 실제 사용자 실측).
  // 두 헬퍼 모두 빠진 키만 더한다(있는 값 무접촉) — 두 번 실행해도 변경 0.
  recorded.claude.firstRun = seedClaudeFirstRun(root);
  recorded.codex.firstRun = seedCodexFirstRun(root);
  if (recorded.claude.firstRun.written !== 'unchanged') note('claude', recorded.claude.firstRun.path);
  if (recorded.codex.firstRun.written !== 'unchanged') note('codex', recorded.codex.firstRun.path);

  // ── 7. 코덱스 스킬(superpowers 를 스킬 단위로 풀어서) ──────────────────
  recorded.codex.skills = copySuperpowersSkills(ctx, { fs, root, log });
  if (recorded.codex.skills.status === 'missing') {
    recorded.missing.push({ what: 'superpowers 스킬 폴더', from: recorded.codex.skills.source ?? null });
  }

  // (2.0.67 까지 여기 있던 8번 걸음 = 코덱스 스킬 생성기 부품은 2.0.68 에서 뺐다. 이 단계는 코덱스 스킬 폴더에서 아무것도
  //  지우지 않으므로, 옛 판이 만들어 둔 스킬은 업데이트 뒤에도 그대로 남는다 — 치우는 걸음을 만들지 않는다.)

  // ── 8. 코덱스 훅 ──────────────────────────────────────────────────────
  recorded.codex.hooks = writeCodexHooks(ctx, { fs, root });
  if (recorded.codex.hooks.written !== 'unchanged') note('codex', recorded.codex.hooks.path);

  // ── 9. 대기 판정(오피스·한컴·엣지) ────────────────────────────────────
  const apps = await detectApps(ctx, { log });
  recorded.apps = apps;
  for (const spec of specs) {
    if (spec.kind !== 'document' || !spec.app) continue;
    if (apps[spec.app] === false) {
      addPending(spec.label, spec.app === 'hancom' ? '한컴오피스(한글)가 없음 — 설치하면 바로 쓰입니다' : '마이크로소프트 오피스가 없음 — 설치하면 바로 쓰입니다');
    }
  }
  const edge = ctx?.precheck?.edge?.present ?? ctx?.precheck?.recorded?.edge?.present;
  if (edge === false) addPending('브라우저 조작(Playwright)', '엣지 브라우저를 찾지 못함 — 엣지를 설치하면 바로 쓰입니다');

  // ── 10. MCP 중계기 메뉴판 조사(일회성 — 매 세션이 아니라 설치·업데이트 때 한 번) ──
  if (recorded.relay.claude.length || recorded.relay.codex.length) {
    recorded.relay.survey = await runRelaySurvey(ctx, { fs, root, log });
  }

  // 진입 파일이 아직 없는 MCP 는 기록만 남긴다(⑤-9 검사가 사람에게 보여 준다).
  for (const spec of specs) {
    const f = spec.entryFile;
    if (f && !fs.existsSync(f)) recorded.missing.push({ what: `MCP ${spec.name} 진입 파일`, from: rel(f) });
  }

  log(`[adapters] 클로드 플러그인 ${recorded.claude.plugins.filter((p) => p.status === 'registered' || p.status === 'kept').length}개·MCP ${claudeSpecs.length}개(+플러그인이 띄우는 ${recorded.claude.mcpViaPlugin.length}개)·훅 ${recorded.claude.hooks.length}종, 코덱스 MCP ${specs.length}개·스킬 ${recorded.codex.skills.copied?.length ?? 0}개 등록`);

  return { recorded, pending };
}

// ---------------------------------------------------------------------------
// 1. 훅 스크립트
// ---------------------------------------------------------------------------

// 부품 `hooks` 의 dest 가 이미 `_agent\claude\scripts` 라 ⑤-1 풀기가 끝났으면
// 파일이 거기 있다. 아직 없으면(시험·부분 실행) payload\policy\hooks\ 에서 복사한다.
function hookSource(ctx, name, { fs }) {
  const fromPolicy = path.join(policyDir(ctx, { fs }), 'hooks', name);
  if (fs.existsSync(fromPolicy)) return fromPolicy;
  const dest = lockField(ctx, 'hooks', 'file');
  if (dest && ctx.payloadDir) {
    const stripped = String(dest).replace(/\.zip$/i, '');
    const candidate = path.join(ctx.payloadDir, stripped.split('/').join(path.sep), name);
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function placeHookScripts(ctx, { fs, root, recorded, note, log }) {
  const dir = assertInside(root, claudeScriptsDir(root));
  ensureDir(dir, { fs });
  for (const name of [...HOOK_SCRIPTS, ...HOOK_EXTRAS]) {
    const dst = assertInside(root, path.join(dir, name));
    if (fs.existsSync(dst)) { note('claude', dst); continue; }
    const src = hookSource(ctx, name, { fs });
    const r = copyIfAbsent(src, dst, { fs });
    if (r.missingSource) {
      recorded.missing.push({ what: `훅 스크립트 ${name}`, from: null });
      log(`[adapters] 꾸러미에 훅 스크립트 ${name} 이(가) 없어 파일 복사를 건너뜀(등록은 그대로 함)`);
      continue;
    }
    note('claude', dst);
  }
}

// ---------------------------------------------------------------------------
// 2. 클로드 settings.json
// ---------------------------------------------------------------------------

function writeClaudeSettings(ctx, { fs, root, recorded, note, log }) {
  // 권한 두 줄은 기존 헬퍼가 정본이다(같은 값을 두 군데 적지 않는다).
  const perms = seedClaudePermissions(root);
  const file = claudeSettingsPath(root);
  const groups = claudeHookGroups(root);
  recorded.claude.hooks = Object.entries(groups).flatMap(([event, entries]) => entries.map((e) => `${event}:${e.matcher ?? '*'}`));

  const superEnv = lockField(ctx, 'superpowers', 'env') ?? { SUPERPOWERS_DISABLE_TELEMETRY: '1' };

  const r = mergeJson(fs, root, file, (data) => {
    const added = [];

    // env — 도구 스키마 지연 로드(토큰 절약)와 수퍼파워 원격 수집 끄기.
    // SELF_IMPROVE_DIR 도 여기 둔다: self-improve 플러그인은 자기 `.mcp.json` 으로
    // 서버를 한 번 더 띄우는데(`command: "node"`, env 없음) 그 서버는 세션 환경을
    // 물려받는다. 여기 없으면 플러그인 쪽과 우리가 등록한 쪽이 **서로 다른 기록
    // 창고**를 쓰게 된다(실측 2026-09-15: `claude mcp list` 에 두 항목이 함께 뜬다).
    const env = objectAt(data, 'env');
    const selfDir = (lockField(ctx, 'self-improve', 'env') ?? {}).SELF_IMPROVE_DIR ?? '_agent/shared/self-improvement';
    // DISABLE_AUTOUPDATER(2.0.45): 클로드 내장 자동 업데이트는 IRIS 밖(%USERPROFILE%\.local)에
    // 깔려 하고, IRIS 는 판 폴더의 exe 를 부르므로 써먹지도 못한다 — 업데이트는 updater\agents.mjs 몫.
    const wanted = { ENABLE_TOOL_SEARCH: 'true', SELF_IMPROVE_DIR: underRoot(root, selfDir), DISABLE_AUTOUPDATER: '1', ...superEnv };
    for (const [k, v] of Object.entries(wanted)) {
      if (env[k] === undefined) { env[k] = String(v); added.push(`env.${k}`); }
    }

    // 대화 기록 보존 기간.
    if (data.cleanupPeriodDays === undefined) {
      data.cleanupPeriodDays = CLEANUP_PERIOD_DAYS;
      added.push('cleanupPeriodDays');
    }

    // 훅. 두 훅은 "명령 전체가 알려진 꼴과 같을 때만" 갈아 끼운다(updateOwnedHook ⓐ):
    //   · 신선도 훅 — 2.0.54 이전 판이 놓은 옛 꼴(껍데기 없음)을 파워셸 꼴로. 과거 설치기가 쓴 두 꼴뿐이다.
    //   · 로그인 열쇠 알림 훅 — 이 판을 만드는 동안 거쳐 온 꼴들을 지금 꼴로.
    // 코덱스 hooks.json 에는 목록을 주지 않는다 — 코덱스 쪽 세 훅은 2.0.0 부터 명령 글자가 같아 갈 것이 없고, 그 파일을 바꾸면 훅 신뢰 확인에 닿는다
    // (신선도 훅은 목록이 없어도 전체 일치로만 보므로, 코덱스 쪽에서는 지금 꼴과 같을 때 말고는 건드리지 않는다).
    const freshScript = normPath(checkFreshPath(root));
    const noticeScript = path.join(toolDir(ctx, 'iris-auth') ?? authToolDir(root), 'status.mjs');
    if(Array.isArray(data.hooks?.SessionStart)){
      const known=new Set([authNoticeHookCommand(nodeExePath(root),noticeScript),...historicalAuthNoticeCommands(nodeExePath(root),noticeScript)]);
      const kept=[];
      for(const g of data.hooks.SessionStart){
        if(!Array.isArray(g?.hooks)){kept.push(g);continue;}
        const hooks=g.hooks.filter(h=>!known.has(h?.command));
        if(hooks.length===g.hooks.length)kept.push(g);
        else {
          added.push('hooks.SessionStart.official');
          if(hooks.length)kept.push({...g,hooks});
        }
      }
      data.hooks.SessionStart=kept;
    }
    mergeHooks(data, groups, added, 'hooks.', root, {
      knownCommands: (w) => {
        const script = normPath(hookScriptPath(w));
        if (script === freshScript) return historicalFreshnessCommands(root);
        return null;
      },
    });

    // 로컬 마켓플레이스 알리기. 플러그인 개별 켜기(enabledPlugins)는
    // registerClaudePlugin 이 한다 — 나중에 내려받은 document-skills 도 같은
    // 경로로 켜지게 하려고 한 군데에 모았다.
    const markets = objectAt(data, 'extraKnownMarketplaces');
    if (markets[MARKETPLACE] === undefined) {
      markets[MARKETPLACE] = { source: { source: 'directory', path: marketplaceDir(root) } };
      added.push(`extraKnownMarketplaces.${MARKETPLACE}`);
    }
    return added;
  });

  if (r.written !== 'unchanged' || perms.written !== 'unchanged') note('claude', file);
  if (r.reason) log(`[adapters] settings.json 을 읽지 못해 그대로 두었습니다(${r.reason})`);
  return { path: file, permissions: perms.written, merged: r.written, added: [...(perms.added ?? []), ...r.added], reason: r.reason ?? null };
}

// ---------------------------------------------------------------------------
// 3. 클로드 플러그인
// ---------------------------------------------------------------------------

function toolDirExists(ctx, partId, { fs }) {
  const dir = toolDir(ctx, partId);
  try { return Boolean(dir) && fs.existsSync(dir) && fs.statSync(dir).isDirectory(); } catch { return false; }
}

/**
 * registerClaudePlugin — 플러그인 하나를 파일만으로 등록한다(T03 형식).
 *   ① plugins\cache\iris-local\<이름>\<판>\   ← 도구 폴더 실제 복사(심링크 아님)
 *   ② plugins\marketplaces\iris-local\.claude-plugin\marketplace.json 에 한 줄
 *   ③ plugins\known_marketplaces.json 에 iris-local
 *   ④ plugins\installed_plugins.json 에 <이름>@iris-local
 * settings.json 의 enabledPlugins·extraKnownMarketplaces 는 ②단계에서 따로.
 */
export function registerClaudePlugin(ctx, spec, { fs = nodeFs, root = ctx?.root, log = () => {} } = {}) {
  const src = toolDir(ctx, spec.part);
  const version = toolVersion(ctx, spec.part);
  const files = [];
  if (!toolDirExists(ctx, spec.part, { fs })) {
    log(`[adapters] ${spec.name} 플러그인 폴더가 없어 등록을 건너뜀(${src ? '아직 안 풀림' : '잠금표에 dest 없음'})`);
    return { name: spec.name, status: 'missing', source: src, version, files };
  }

  // ① 캐시 복사
  const cache = assertInside(root, pluginCacheDir(root, spec.name, version));
  const copied = copyTreeIfAbsent(src, cache, { fs, root });
  files.push(cache);

  // ② 로컬 마켓플레이스 — 플러그인 내용은 캐시에 한 벌만 두고, 여기서는
  //    캐시를 가리키는 상대경로만 적는다(같은 2MB를 두 번 복사하지 않는다).
  const mdir = assertInside(root, marketplaceDir(root));
  const mfile = path.join(mdir, '.claude-plugin', 'marketplace.json');
  const source = path.relative(mdir, cache).split(path.sep).join('/');
  const mr = mergeJson(fs, root, mfile, (data) => {
    const added = [];
    if (data.name === undefined) { data.name = MARKETPLACE; added.push('name'); }
    if (data.owner === undefined) { data.owner = { name: 'IRIS' }; added.push('owner'); }
    if (!Array.isArray(data.plugins)) { data.plugins = []; added.push('plugins'); }
    const prior = data.plugins.find((p) => p && p.name === spec.name);
    if (!prior) {
      data.plugins.push({ name: spec.name, source, description: spec.description });
      added.push(`plugins.${spec.name}`);
    } else if (prior.source !== source && isOurPluginSource(prior.source)) {
      // 업데이트: 새 판은 캐시 폴더 이름(판)이 다르다. 우리 캐시를 가리키던
      // 줄만 새 자리로 옮긴다(그 사람이 다른 곳을 가리키게 고쳤으면 그대로).
      prior.source = source;
      added.push(`plugins.${spec.name}(updated)`);
    }
    return added;
  });
  if (mr.written !== 'unchanged') files.push(mfile);

  // ③ 알려진 마켓플레이스
  const kfile = path.join(root, '_agent', 'claude', 'plugins', 'known_marketplaces.json');
  const kr = mergeJson(fs, root, kfile, (data) => {
    if (data[MARKETPLACE] !== undefined) return [];
    data[MARKETPLACE] = {
      source: { source: 'directory', path: mdir },
      installLocation: mdir,
      lastUpdated: nowIso(),
    };
    return [MARKETPLACE];
  });
  if (kr.written !== 'unchanged') files.push(kfile);

  // ④ 설치된 플러그인
  const ifile = path.join(root, '_agent', 'claude', 'plugins', 'installed_plugins.json');
  const key = `${spec.name}@${MARKETPLACE}`;
  const ir = mergeJson(fs, root, ifile, (data) => {
    const added = [];
    if (data.version !== 2) { data.version = 2; added.push('version'); }
    const plugins = objectAt(data, 'plugins');
    if (!Array.isArray(plugins[key])) {
      const when = nowIso();
      plugins[key] = [{ scope: 'user', installPath: cache, version, installedAt: when, lastUpdated: when }];
      added.push(key);
    } else {
      // 같은 이유로(위 마켓플레이스 주석) 우리 캐시를 가리키는 항목의 판·경로만 갱신.
      let touched = false;
      for (const item of plugins[key]) {
        if (!item || item.installPath === cache) continue;
        if (!isOurPluginCache(root, item.installPath)) continue;
        item.installPath = cache;
        item.version = version;
        item.lastUpdated = nowIso();
        touched = true;
      }
      if (touched) added.push(`${key}(updated)`);
    }
    return added;
  });
  if (ir.written !== 'unchanged') files.push(ifile);

  // ⑤ settings.json 에서 켜기 + 마켓플레이스 알리기(온라인 단계가 나중에 이
  //    함수만 다시 불러도 플러그인이 켜지도록 여기에 둔다).
  const sfile = claudeSettingsPath(root);
  const sr = mergeJson(fs, root, sfile, (data) => {
    const added = [];
    const enabled = objectAt(data, 'enabledPlugins');
    if (enabled[key] === undefined) { enabled[key] = true; added.push(`enabledPlugins.${key}`); }
    const markets = objectAt(data, 'extraKnownMarketplaces');
    if (markets[MARKETPLACE] === undefined) {
      markets[MARKETPLACE] = { source: { source: 'directory', path: mdir } };
      added.push(`extraKnownMarketplaces.${MARKETPLACE}`);
    }
    return added;
  });
  if (sr.written !== 'unchanged') files.push(sfile);

  const status = copied.written.length > 0 ? 'registered' : 'kept';
  return { name: spec.name, status, version, installPath: cache, copied: copied.written.length, kept: copied.kept.length, files };
}

/**
 * registerDocumentSkills(ctx) — document-skills 전용 입구.
 *
 * 이 부품만 허가서가 재배포를 막아(`redistribute: download`) 꾸러미에 없을 수
 * 있다. 그래서 ⑤-6 은 "있으면 등록"만 하고, 온라인 단계(⑥)가 내려받은 뒤
 * **같은 함수를 다시 부르면** 그때 등록된다. 두 번 불러도 안전하다(멱등).
 */
export function registerDocumentSkills(ctx, { fs = ctx?.fs ?? nodeFs, log = ctx?.log ?? (() => {}) } = {}) {
  const spec = CLAUDE_PLUGINS.find((p) => p.name === 'document-skills');
  return registerClaudePlugin(ctx, spec, { fs, root: ctx.root, log });
}

// ---------------------------------------------------------------------------
// 4. MCP 서버
// ---------------------------------------------------------------------------

// 플레이라이트 래퍼. MCP 설정에는 "실행 폴더" 항목이 없어서, 스냅샷 폴더가
// 엉뚱한 곳(마지막 작업 폴더)에 생기는 것을 막으려면 래퍼가 필요하다.
// 내용은 ASCII·CRLF(다른 shim 과 같은 규칙) + `%~dp0` 상대경로라 영혼 폴더가
// 어디로 옮겨져도 그대로 동작한다.
export function playwrightWrapperText(ctx) {
  const dest = String(lockField(ctx, 'playwright-mcp', 'dest') ?? '_agent/shared/tools/npm/playwright-mcp');
  const entry = String(lockField(ctx, 'playwright-mcp', 'entry') ?? 'node_modules/@playwright/mcp/cli.js');
  // dest 는 `_agent/shared/tools/npm/playwright-mcp/<판>` — 래퍼는
  // `_agent\shared\tools\playwright-mcp\` 에 있으므로 `..\` 하나로 tools 에 닿는다.
  if (!WIN) {
    // 맥: 같은 일을 하는 셸 스크립트. 브라우저는 맥에 흔한 크롬을 쓴다(엣지 채널은 윈도우 기본 브라우저라서였다).
    const rel = `${dest.replace(/^_agent\/shared\/tools\//, '')}/${entry}`;
    return [
      '#!/bin/sh',
      'here="$(cd "$(dirname "$0")" && pwd)"',
      'mkdir -p "$here/work"',
      'cd "$here/work" || exit 1',
      `exec "$here/../node/bin/node" "$here/../${rel}" --browser chrome "$@"`,
      '',
    ].join('\n');
  }
  const fromTools = dest.replace(/^_agent\/shared\/tools\//, '').split('/').join('\\');
  const cli = `%~dp0..\\${fromTools}\\${entry.split('/').join('\\')}`;
  return crlf([
    '@echo off',
    'setlocal',
    'if not exist "%~dp0work" mkdir "%~dp0work"',
    'cd /d "%~dp0work"',
    `"%~dp0..\\node\\node.exe" "${cli}" --browser msedge %*`,
    'exit /b %errorlevel%',
  ]);
}

function writePlaywrightWrapper(ctx, { fs, root, recorded, note, log }) {
  ensureDir(assertInside(root, playwrightWorkDir(root)), { fs });
  const file = assertInside(root, playwrightWrapper(root));
  const text = playwrightWrapperText(ctx);
  // 설치기 소유 파일이라 내용이 달라졌으면 갱신한다(계약 v2: 우리 파일만 갱신).
  const same = fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text;
  if (!same) {
    atomicWrite(fs, file, text);
    if (!WIN) { try { fs.chmodSync(file, 0o755); } catch { /* 실행 권한을 못 주면 ⑨ 검사가 알린다 */ } }
    log('[adapters] 플레이라이트 실행 래퍼를 썼습니다(스냅샷 폴더 고정)');
  }
  note('claude', file);
  recorded.claude.playwrightWork = path.relative(root, playwrightWorkDir(root)).split(path.sep).join('\\');
  return file;
}

// 인자(args) 배열 병합: 우리가 관리하는 경로 인자(설치기 소유 폴더를 가리키는
// 것)는 새 판 값으로 갈아 끼우고, 그 사람이 손으로 더한 나머지 인자(플래그 등)는
// 그대로 살린다. `existing.args` 를 통째로 버리지 않는다.
function mergeOwnedArgs(root, existingArgs, wantedArgs) {
  const existing = Array.isArray(existingArgs) ? existingArgs : [];
  const wanted = Array.isArray(wantedArgs) ? wantedArgs : [];
  const extra = existing.filter((a) => !isInstallerOwnedPath(root, a) && !wanted.includes(a));
  return extra.length ? [...wanted, ...extra] : wanted;
}

// specs 는 **클로드 몫만** 걸러 넘어온다(6종: 플레이라이트 + 문서 MCP 5).
function writeClaudeMcpServers(ctx, specs, { fs, root }) {
  // 전역 MCP 서버는 settings.json 이 아니라 `.claude.json` 최상위 mcpServers 에
  // 산다(T03 2절 — 이걸 몰라 설치기가 헛발질하기 쉬운 지점).
  const file = claudeConfigJsonPath(root);
  return mergeJson(fs, root, file, (data) => {
    const added = [];
    const servers = objectAt(data, 'mcpServers');
    for (const spec of specs) {
      const wanted = {
        type: 'stdio',
        command: spec.command,
        args: spec.args ?? [],
        env: spec.env ?? {},
      };
      const existing = servers[spec.name];
      if (existing !== undefined) {
        // 업데이트 예외(위 〈설치기 소유 판정〉): 우리가 쓴 줄이고 새 판에서
        // 경로가 달라졌을 때만 갱신한다. 그 사람이 바꿔 놓은 줄은 그대로.
        if (!isInstallerOwnedEntry(root, existing)) continue;
        // env는 병합(그 사람이 손으로 더한 키를 지우지 않는다), args는
        // 우리 소유 경로 부분만 새 값으로(그 사람이 더한 인자는 살린다).
        // 안내원 항목은 인자가 정확히 정해진 모양이다 — 사용자가 더한 인자는
        // relaySpecs 가 이미 실제 명령(등록부) 쪽으로 옮겼다.
        const merged = {
          ...existing,
          type: wanted.type,
          command: wanted.command,
          args: spec.relayed ? wanted.args : mergeOwnedArgs(root, existing.args, wanted.args),
          env: { ...(existing.env ?? {}), ...(wanted.env ?? {}) },
        };
        if (JSON.stringify(merged) === JSON.stringify(existing)) continue;
        servers[spec.name] = merged;
        added.push(`mcpServers.${spec.name}(updated)`);
        continue;
      }
      servers[spec.name] = wanted;
      added.push(`mcpServers.${spec.name}`);
    }
    return added;
  });
}

// ---------------------------------------------------------------------------
// 5. secrets
// ---------------------------------------------------------------------------

export const SECRETS_README = `# API 키 보관함

이 폴더의 \`.env\` 한 곳에서만 API 키를 관리한다. 형식은 한 줄에 하나씩 \`이름=값\`이다.

\`\`\`text
OPENAI_API_KEY=여기에-키를-붙여넣는다
ANTHROPIC_API_KEY=여기에-키를-붙여넣는다
\`\`\`

- 키는 **이 파일에 적지 않는다.** 여기는 이름 예시만 적는 안내문이다.
- 지침(AGENTS.md)·코드·로그에 키 원문을 넣지 않는다. 필요할 때 \`.env\`에서 읽어 쓴다.
- 구독 계정에 로그인할 때는 여기에 키를 넣을 필요가 없다.
`;

function writeSecrets(ctx, { fs, root }) {
  const dir = assertInside(root, path.join(root, '_agent', 'claude', 'secrets'));
  ensureDir(dir, { fs });
  const files = [];
  const env = assertInside(root, path.join(dir, '.env'));
  writeIfAbsent(env, '', { fs });
  files.push(env);
  const readme = assertInside(root, path.join(dir, 'README.md'));
  writeIfAbsent(readme, SECRETS_README, { fs });
  files.push(readme);
  return files;
}

// ---------------------------------------------------------------------------
// 6. 코덱스 config.toml
// ---------------------------------------------------------------------------

function writeCodexConfig(ctx, specs, { fs, root, log }) {
  const file = assertInside(root, codexConfigTomlPath(root));
  // 2.0.54: 이력 사본은 이 단계가 무엇이든 건드리기 **전**의 바이트(승인 두 줄도 이 단계가 쓴다).
  let original = null;
  try { if (fs.existsSync(file)) original = fs.readFileSync(file); } catch { original = null; }
  // 승인·샌드박스 두 줄은 기존 헬퍼가 정본(최상위 키라 파일 맨 위에 들어간다).
  const perms = seedCodexPermissions(root);

  let text = '';
  if (fs.existsSync(file)) {
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (err) {
      log(`[adapters] config.toml 을 읽지 못해 그대로 두었습니다(${err.message})`);
      return { path: file, written: 'unchanged', added: [], permissions: perms.written, reason: `unreadable: ${err.message}` };
    }
  }

  const added = [];
  const migrated=retireInstalledProvider(text);
  if(migrated!==text){text=migrated;added.push('model_provider');}
  // ── 최상위 키: 첫 `[table]` 앞에 들어가야 한다(뒤에 적으면 그 테이블의 키가 된다).
  const topLines = [];
  if (!hasTopKey(text, 'project_root_markers')) {
    topLines.push(`project_root_markers = ${tomlValue(['soul-state.json'])}`);
    added.push('project_root_markers');
  }
  if (!hasTopKey(text, 'web_search')) {
    topLines.push(`web_search = ${tomlString('live')}`);
    added.push('web_search');
  }
  // 코덱스 0.154+ 는 hooks.json 이 새로 생기거나 바뀌면 첫 실행에 "Hooks need review"(신뢰 물음)를 띄운다.
  // 이 훅은 설치기가 직접 쓴 것이고 IRIS 세션은 최대 권한(approval never · danger-full-access)이 사용자 결정이므로
  // 같은 결정의 연장으로 훅 신뢰 물음도 건너뛴다(2026-09-19 데스크탑 실측, 2.0.25). `-c bypass_hook_trust=true` 와 같은 키.
  if (!hasTopKey(text, 'bypass_hook_trust')) {
    topLines.push('bypass_hook_trust = true');
    added.push('bypass_hook_trust');
  }
  if (topLines.length) {
    const block = `${topLines.join('\n')}\n`;
    text = text.length === 0 ? block : `${block}${text.startsWith('\n') ? text : `\n${text}`}`;
  }

  // ── [features] multi_agent — 테이블이 이미 있으면 그 안에 한 줄만 끼운다.
  if (!hasTableKey(text, 'features', 'multi_agent')) {
    const line = 'multi_agent = true';
    if (hasTable(text, 'features')) {
      const merged = insertIntoTable(text, 'features', line);
      if (merged) { text = merged; added.push('features.multi_agent'); }
    } else {
      text = `${endWithBlankLine(text)}[features]\n${line}\n`;
      added.push('features.multi_agent');
    }
  }

  // ── [windows] sandbox — 코덱스 0.154 는 윈도에서 첫 실행 때 "관리자 권한 샌드박스"를 만들려다
  // (UAC·로컬 사용자 생성·방화벽 규칙) 실패하면 "Couldn't set up your sandbox with Administrator permissions"
  // 물음을 띄운다(2026-09-19 실제 사용자 실측). IRIS 세션은 sandbox_mode = danger-full-access 라 샌드박스를
  // 쓰지 않으므로 관리자 설정 자체를 건너뛰게 "unelevated"(제한 토큰 방식)를 미리 적는다. 있으면 손대지 않는다.
  if (WIN && !hasTableKey(text, 'windows', 'sandbox')) {
    const line = 'sandbox = "unelevated"';
    if (hasTable(text, 'windows')) {
      const merged = insertIntoTable(text, 'windows', line);
      if (merged) { text = merged; added.push('windows.sandbox'); }
    } else {
      text = `${endWithBlankLine(text)}[windows]\n${line}\n`;
      added.push('windows.sandbox');
    }
  }

  // ── [mcp_servers.*] 7종 — 이미 있는 이름은 건드리지 않는다.
  // 예외 하나: 그 블록이 **우리가 쓴 것**(명령이 설치기 소유 폴더)이고 새 판에서
  // 경로가 달라졌으면 그 블록만 갈아 끼운다(업데이트가 되게 하는 최소한).
  for (const spec of specs) {
    if (hasTable(text, `mcp_servers.${spec.name}`)) {
      const updated = updateOwnedMcpTable(text, spec.name, mcpTomlBlock(spec), root);
      if (updated) {
        text = updated;
        added.push(`mcp_servers.${spec.name}(updated)`);
      }
      continue;
    }
    text = `${endWithBlankLine(text)}${mcpTomlBlock(spec)}`;
    added.push(`mcp_servers.${spec.name}`);
  }

  if (added.length === 0) {
    return { path: file, written: perms.written === 'unchanged' ? 'unchanged' : 'merged', added: perms.added ?? [], permissions: perms.written };
  }
  // 2.0.54(2026-11-04 다른 선생님 신고 — 업데이트가 연결 이름을 바꿨는데 언제·무엇이 바뀌었는지 기록이 없었다):
  // 바꾸기 전 파일을 통째로 백업하고, 무엇을 더했는지(키 이름·연결 이름 전후만, 비밀값 없음)를 이력 한 줄로 남긴다.
  const history = recordConfigChange({ fs, root, file, before: original, added: [...(perms.added ?? []), ...added], ctx, log });
  atomicWrite(fs, file, text);
  return { path: file, written: 'merged', added: [...(perms.added ?? []), ...added], permissions: perms.written, history };
}

/** 설정 변경 이력 폴더: <영혼>\_agent\setup\config-history\ (history.jsonl + 바꾸기 전 사본) */
export const configHistoryDir = (root) => path.join(root, '_agent', 'setup', 'config-history');

/** 맨 위(첫 [표] 앞)의 model_provider 값. 없으면 null(= 코덱스 기본 openai). */
export function topModelProvider(text) {
  const top = String(text ?? '').split(/^\s*\[/m)[0];
  const m = top.match(/^\s*model_provider\s*=\s*["']([^"']+)["']/m);
  return m ? m[1] : null;
}

function recordConfigChange({ fs, root, file, before, added, ctx, log }) {
  try {
    const dir = assertInside(root, configHistoryDir(root));
    ensureDir(dir, { fs });
    const at = new Date().toISOString();
    let backup = null;
    if (before) {
      backup = path.join(dir, `codex-config.toml.${at.replace(/[-:]/g, '').replace(/\..*$/, '')}.bak`);
      fs.writeFileSync(backup, before);
    }
    const prevProvider = before ? topModelProvider(before.toString('utf8')) : null;
    const entry = {
      at, installer: ctx?.lock?.package?.version ?? null, file: path.relative(root, file), added,
      ...(added.includes('model_provider') ? { connection: { from:prevProvider, to:'openai', note:'공식 프로그램의 계정을 사용합니다.' } } : {}),
      backup: backup ? path.relative(root, backup) : null,
    };
    fs.appendFileSync(path.join(dir, 'history.jsonl'), `${JSON.stringify(entry)}\n`, 'utf8');
    return { recorded: true, backup };
  } catch (e) {
    log(`[adapters] 설정 변경 이력을 남기지 못했습니다(${e.message}) — 설정 쓰기는 계속합니다`);
    return { recorded: false, reason: e.message };
  }
}

function endWithBlankLine(text) {
  if (text.length === 0) return '';
  if (text.endsWith('\n\n')) return text;
  return text.endsWith('\n') ? `${text}\n` : `${text}\n\n`;
}

// ---------------------------------------------------------------------------
// 7. 코덱스 스킬
// ---------------------------------------------------------------------------

// T03 5절의 함정: 플러그인을 통째로 `skills\superpowers\` 에 복사하면
// SKILL.md 가 두 단계 더 깊어져 코덱스가 못 본다. 반드시 **스킬 하나씩**
// `skills\<스킬이름>\SKILL.md` 깊이로 풀어서 복사한다.
function copySuperpowersSkills(ctx, { fs, root, log }) {
  const src = toolDir(ctx, 'superpowers');
  const from = src ? path.join(src, 'skills') : null;
  if (!from || !fs.existsSync(from)) {
    log('[adapters] superpowers 스킬 폴더가 없어 코덱스 스킬 복사를 건너뜀');
    return { status: 'missing', source: from, copied: [], kept: 0 };
  }
  const dstRoot = assertInside(root, codexSkillsDir(root));
  ensureDir(dstRoot, { fs });
  const copied = [];
  let kept = 0;
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const skillDir = path.join(from, entry.name);
    if (!fs.existsSync(path.join(skillDir, 'SKILL.md'))) continue; // 스킬이 아니다
    const dst = assertInside(root, path.join(dstRoot, entry.name));
    const r = copyTreeIfAbsent(skillDir, dst, { fs, root });
    if (r.written.length) copied.push(entry.name); else kept += 1;
  }
  return { status: 'ok', copied, kept };
}

// ---------------------------------------------------------------------------
// 8. 코덱스 훅
// ---------------------------------------------------------------------------

function writeCodexHooks(ctx, { fs, root }) {
  const file = assertInside(root, path.join(codexHomeDir(root), 'hooks.json'));
  const groups = codexHookConfig(root).hooks;
  return mergeJson(fs, root, file, (data) => {
    const added = [];
    mergeHooks(data, groups, added, 'hooks.', root);
    return added;
  });
}

// ---------------------------------------------------------------------------
// 9. 오피스·한컴 판정
// ---------------------------------------------------------------------------

// 준비 검사(③)가 이미 본 게 있으면 그걸 쓰고, 없으면 레지스트리를 직접 본다.
// 없다고 등록을 빼지는 않는다(D2-17) — 나중에 깔면 바로 쓰이게 두고 대기로만 알린다.
async function detectApps(ctx, { log }) {
  const pre = ctx?.precheck?.recorded ?? ctx?.precheck ?? {};
  const out = {
    office: typeof pre.office === 'boolean' ? pre.office : (pre.office?.present ?? null),
    hancom: typeof pre.hancom === 'boolean' ? pre.hancom : (pre.hancom?.present ?? null),
  };
  if (typeof ctx.run !== 'function' || !WIN) return out; // 레지스트리는 윈도우에만 있다

  const probe = async (keys) => {
    for (const key of keys) {
      try {
        const res = await ctx.run('reg', ['query', key], { env: ctx.env });
        if (res && res.code === 0) return true;
      } catch { /* 레지스트리를 못 읽으면 "모름"으로 둔다 */ }
    }
    return false;
  };

  try {
    if (out.office === null) {
      out.office = await probe(['HKLM\\SOFTWARE\\Microsoft\\Office', 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Office']);
    }
    if (out.hancom === null) {
      out.hancom = await probe(['HKCR\\HWPFrame.HwpObject', 'HKLM\\SOFTWARE\\HNC', 'HKLM\\SOFTWARE\\WOW6432Node\\HNC']);
    }
  } catch (e) {
    log(`[adapters] 오피스·한컴 유무를 확인하지 못했습니다(${e?.message ?? e})`);
  }
  return out;
}

// Only the exact template written by earlier installers is ours. Leave all user-defined providers unchanged.
export function retireInstalledProvider(text) {
  const legacy = ['[model_providers.iris]','name = "OpenAI"','base_url = "http://127.0.0.1:3456/backend-api/codex"',
    'wire_api = "responses"','requires_openai_auth = true','supports_websockets = false'];
  const lines=text.match(/[^\n]*\n|[^\n]+$/g)||[];
  const clean=lines.map(l=>l.replace(/\r?\n$/,''));
  const ix=clean.indexOf(legacy[0]);
  if(ix<0 || clean.lastIndexOf(legacy[0])!==ix || !legacy.every((s,j)=>s===clean[ix+j]))return text;
  if(/'''|"""/.test(text))return text;
  const start=clean.findIndex(s=>/^\s*\[/.test(s));
  const sel=clean.findIndex(s=>s==='model_provider = "iris"');
  if(sel<0 || sel>=start)return text;
  for (const line of clean.slice(ix+legacy.length)){
    if (/^\s*\[/.test(line))break;
    if (line.trim() && !/^\s*#/.test(line)) return text;
  }
  if(clean.some((s,i)=>i!==sel && /^\s*model_provider\s*=\s*["']iris["']/.test(s))) return text;
  lines[sel]=lines[sel].replace('"iris"','"openai"');
  lines.splice(ix,legacy.length);
  return lines.join('');
}
