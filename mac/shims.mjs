// 맥용 명령 심(작은 셸 스크립트). 윈도우의 installer/lib/shims.mjs 와 같은 일을 한다.
//
// 에이전트 심(claude · codex)은 윈도우와 똑같이: 다른 연결 방식의 환경 값을 비우고(구독 로그인만 쓰도록),
// 계정 폴더를 정하고, 동봉 node 를 PATH 맨 앞에 둔 뒤 공식 프로그램을 그대로 실행한다.
import nodeFs from 'node:fs';
import path from 'node:path';

export const shimsDir = (root) => path.join(root, '_agent', 'shared', 'shims');

/** 아이리스가 띄우는 프로그램의 PATH 맨 앞에 두는 폴더들(심 → node → git → python). */
export function macPathParts(root) {
  const tools = path.join(root, '_agent', 'shared', 'tools');
  return [shimsDir(root), path.join(tools, 'node', 'bin'), path.join(tools, 'git', 'bin'), path.join(tools, 'python', 'bin')];
}

// installer/lib/shims.mjs 의 agentShim 과 같은 목록이어야 한다(시험 tests/mac-install.test.mjs 가 두 목록을 대조한다).
export const CLEAN_VARS = Object.freeze(['TEAMCLAUDE_CONFIG', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN_FD', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_MANTLE', 'IRIS_LONGKEY_FILE', 'ANTHROPIC_CUSTOM_HEADERS', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN', 'CHATGPT_BASE_URL',
  'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'OPENAI_API_HOST', 'OPENAI_ORGANIZATION', 'OPENAI_PROJECT', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
  'ANTIGRAVITY_API_KEY', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'CLOUD_CODE_URL', 'GEMINI_API_KEY', 'GOOGLE_API_KEY']);

const HEAD = ['#!/bin/sh', 'here="$(cd "$(dirname "$0")" && pwd)"'];
const sh = (lines) => `${lines.join('\n')}\n`;

export function toolShim(relFromShared) {
  return sh([...HEAD, `exec "$here/../${relFromShared}" "$@"`]);
}

// git: 휴대용 git 은 자기 부속 프로그램 자리를 환경 값으로 알려 줘야 한다(없으면 맥의 개발 도구 설치 창이 뜬다).
export function gitShim() {
  return sh([...HEAD,
    'g="$here/../tools/git"',
    'GIT_EXEC_PATH="$g/libexec/git-core"; export GIT_EXEC_PATH',
    'GIT_TEMPLATE_DIR="$g/share/git-core/templates"; export GIT_TEMPLATE_DIR',
    '[ -n "$GIT_SSL_CAINFO" ] || [ ! -f /etc/ssl/cert.pem ] || { GIT_SSL_CAINFO=/etc/ssl/cert.pem; export GIT_SSL_CAINFO; }',
    'exec "$g/bin/git" "$@"']);
}

export function agentShim(agent) {
  const cfg = agent === 'claude' ? ['CLAUDE_CONFIG_DIR', 'claude'] : ['CODEX_HOME', 'codex'];
  const options = agent === 'codex' ? ' -c model_provider=openai -c forced_login_method=chatgpt' : '';
  return sh([...HEAD, '# IRIS Gate official',
    `unset ${CLEAN_VARS.join(' ')}`,
    `${cfg[0]}="$(cd "$here/../.." && pwd)/${cfg[1]}"; export ${cfg[0]}`,
    'PATH="$here/../tools/node/bin:$PATH"; export PATH',
    `exec "$here/../tools/${agent}/${agent}"${options} "$@"`]);
}

function writeExec(fs, file, text) {
  let same = false;
  try { same = fs.readFileSync(file, 'utf8') === text; } catch { /* 없음 */ }
  if (!same) fs.writeFileSync(file, text, 'utf8');
  fs.chmodSync(file, 0o755);
}

/** 심을 쓴다. 돌려주는 값 = 쓴 파일 이름 목록. */
export function writeMacShims(root, { uvDest = null, ageDest = null, fs = nodeFs } = {}) {
  const dir = shimsDir(root);
  fs.mkdirSync(dir, { recursive: true });
  const rel = (dest) => String(dest).replace(/^_agent\/shared\//, '');
  const list = [
    ['node', toolShim('tools/node/bin/node')],
    ['python', toolShim('tools/python/bin/python3')],
    ['python3', toolShim('tools/python/bin/python3')],
    ['git', gitShim()],
    ['claude', agentShim('claude')],
    ['codex', agentShim('codex')],
  ];
  if (uvDest) list.push(['uv', toolShim(`${rel(uvDest)}/uv`)]);
  if (ageDest) list.push(['age', toolShim(`${rel(ageDest)}/age`)]);
  for (const [name, text] of list) writeExec(fs, path.join(dir, name), text);
  return list.map(([name]) => name);
}
