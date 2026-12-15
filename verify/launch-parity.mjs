// Compare the launcher's target, provider and subscription settings to the IRIS window.
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {agentShim} from '../installer/lib/shims.mjs';
export async function launchProblems(source){
  const load=name=>import(pathToFileURL(path.join(source,'daemon',name+'.mjs')).href);
  const {CODEX_OPTIONS,subscriptionEnv}=await load('official-cli');
  const {KNOWN_AGENTS,toolCmdPath}=await load('wake');
  const errors=[];
  const vars=['ANTHROPIC_BASE_URL','ANTHROPIC_AUTH_TOKEN','ANTHROPIC_API_KEY','CLAUDE_CODE_OAUTH_TOKEN','CODEX_API_KEY',
    'CODEX_ACCESS_TOKEN','OPENAI_BASE_URL','CHATGPT_BASE_URL','OPENAI_API_KEY','IRIS_LONGKEY_FILE','TEAMCLAUDE_CONFIG',
    'GOOGLE_GENAI_USE_VERTEXAI','GOOGLE_API_KEY','GEMINI_API_KEY','ANTIGRAVITY_API_KEY'];
  for(const agent of ['claude','codex']){
    const cmd=agentShim(agent);
    const root=path.resolve(source);
    const expected=path.relative(path.join(root,'_agent','shared','shims'),toolCmdPath(root,agent)).split(path.sep).join('\\');
    if(!KNOWN_AGENTS.includes(agent)||!cmd.includes('call "%~dp0'+expected+'"'))errors.push(agent+' 실행 파일');
    if(/3456|relay-ensure|relay-autostart/.test(cmd))errors.push(agent+' 자동 연결');
    if(agent==='codex'&&(!cmd.includes(CODEX_OPTIONS.join(' ')+' %*')||!cmd.includes('forced_login_method=chatgpt')))errors.push('구독 옵션');
    const env=subscriptionEnv(Object.fromEntries(vars.map(k=>[k,'test'])));
    for(const k of vars)if(env[k]||!cmd.includes('set "'+k+'="'))errors.push(agent+' '+k);
  }
  return errors;
}
