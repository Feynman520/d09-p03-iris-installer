// 수동 계정 전환판에는 중계기용 복귀 주소와 1년 열쇠 발급 절차가 없다.
// 새 홈에서 실제 프로그램의 버전, 로그인 명령, 로그아웃 판정을 검사한다.
// 로그인 성공·실패 처리는 모의 계정으로 따로 검사한다. 사용자의 계정을 열지 않는다.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { officialLoginStep } from '../installer/lib/official-gate.mjs';
import { isolatedEnv, makeRunDir, removeRunDir, parseCliVersion, prepareClaude, startDeadServer } from './firstrun-probe.mjs';

export async function probeOfficial({ repo, lock, judge }) {
  if (process.platform !== 'win32') throw new Error('Windows에서 공식 프로그램의 명령 전달자를 확인해야 합니다.');
  const face = path.resolve(process.env.IRIS_FACE_SOURCE || path.resolve(repo, lock.parts.face.source));
  const cli = await import(pathToFileURL(path.join(face, 'daemon', 'official-cli.mjs')).href);
  const work = makeRunDir(path.join(os.tmpdir(), 'iris-login-check'));
  const isolated = await startDeadServer();
  try {
    const root = path.join(work, 'cli');
    const home = path.join(work, 'fresh');
    const tools = path.join(root, '_agent', 'shared', 'tools');
    const env = isolatedEnv({ root, home, deadUrl:isolated.url });
    env.PATH = path.dirname(process.execPath) + path.delimiter + env.PATH;
    for (const d of [env.CLAUDE_CONFIG_DIR, env.CODEX_HOME]) fs.mkdirSync(d, { recursive:true });
    for (const provider of ['claude', 'codex']) {
      const missing = await officialLoginStep({root, provider, start:false});
      judge(provider + ' 미설치 안내', missing.state === 'failed' && missing.reason === 'cli-missing', missing.reason);
    }
    const prepared = await prepareClaude({work, lock, deadUrl:isolated.url});
    judge('공식 Claude Code를 설치하고 버전을 확인한다', prepared.ok && prepared.version === lock.parts.claude.version, prepared.version || '받지 못함');
    const cache = path.join(repo, '_build', 'cache', 'npm');
    const codex = JSON.parse(fs.readFileSync(path.join(cache, 'codex.meta.json'), 'utf8'));
    if (codex.version !== lock.parts.codex.version) throw new Error('검사할 코덱스의 버전이 다릅니다.');
    fs.cpSync(path.join(cache, 'codex'), path.join(tools, 'codex'), {recursive:true});
    for (const name of ['claude', 'codex']) {
      const bundled = path.join(tools, name, name + '.cmd');
      if (!fs.existsSync(bundled)) { judge(name + ' 실행 파일 준비', false, '동봉한 명령 전달자가 없습니다.'); continue; }
      const control = (...args) => {
        const cmd = cli.program(name, args, env, tools);
        if (!cmd.windowsVerbatimArguments) throw new Error('설치기 밖의 프로그램을 선택했습니다.');
        const r = spawnSync(cmd.file, cmd.args, {env, cwd:work, windowsHide:true, windowsVerbatimArguments:true,
          encoding:'utf8', timeout:30000, stdio:['ignore','pipe','pipe']});
        return r.status === 0 ? r.stdout : '';
      };
      const version = parseCliVersion(control('--version'));
      judge(name + ' 실제 실행 버전', version === lock.parts[name].version, version || '확인 실패');
      const help = name === 'claude' ? control('auth','login','--help') : control(...cli.CODEX_OPTIONS,'login','--help');
      judge(name + ' 공식 구독 로그인 명령', name === 'claude' ? /--claudeai\b/.test(help) : /codex login/i.test(help), '인수 지원 여부');
      const state = await cli.officialStatus(name, {env, tools, usage:false});
      judge(name + ' 빈 계정으로는 연결하지 않는다', state.state === 'signedOut', state.state);
    }
    const fixture = spawnSync(process.execPath, ['--test','--test-reporter=spec',path.join(repo,'tests','official-login-cli.test.mjs')],
      { cwd:repo, windowsHide:true, timeout:90000, env:{ ...env, IRIS_FACE_SOURCE:face }, encoding:'utf8' });
    const ok = fixture.status === 0 && /pass\s+1\b/.test(fixture.stdout) && /skipped\s+0\b/.test(fixture.stdout);
    judge('설치 화면에서 로그인하고 다시 확인하는 절차', ok, '두 서비스의 모의 계정 사용');
    judge('자동 전환, 닥터 및 장기 로그인 부품 제외', ['teamclaude','manage','dash','iris-auth','iris-doctor'].every(p=>!lock.parts[p]),'부품 목록 대조');
    console.log('실제 계정의 로그인 승인과 대화 재개는 이 검사에 포함하지 않습니다.');
  } finally {
    await isolated.close();
    // 상태를 돌려준 직후에도 자식 프로그램이 기록 파일을 닫는 중일 수 있다.
    // 비동기 종료 처리와 잠금 해제가 진행되도록 검사 사이에 실행 기회를 준다.
    let result;
    for (const ms of [350, 750, 1500, 2500, 4000]) {
      await delay(ms);
      result = removeRunDir(work);
      if (result.removed) break;
    }
    if (!result.removed) throw new Error('임시 로그인 검사 폴더를 정리하지 못했습니다. ' + result.error);
  }
}
