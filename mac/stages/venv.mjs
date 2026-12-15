// 맥용 ⑤ 파이썬 환경: PDF 도구(MCP)가 쓰는 가상환경 하나.
//
// 윈도우는 묶음에 실은 wheel 로 인터넷 없이 깔지만, 맥 첫 판은 설치할 때 PyPI 에서 받는다.
// 받는 파일은 전부 잠금 파일(mac/python-locks/document-mcp.lock)의 sha256 과 대조한다(--require-hashes).
// 인터넷이 없거나 실패하면 설치를 멈추지 않고 "대기 기능"으로 남긴다 — 다음에 설치를 다시 돌리면 이어서 깐다.
import nodeFs from 'node:fs';
import path from 'node:path';
import { StageError } from '../../installer/lib/errors.mjs';
import { assertInside } from '../../installer/lib/paths.mjs';
import { partOf } from './unpack.mjs';

export const id = 'venv';
export const KEY_MODULES = ['mcp', 'pypdf', 'pypdfium2', 'PIL', 'yaml'];

export async function run(ctx) {
  const fs = ctx?.fs ?? nodeFs;
  const root = ctx?.root;
  if (!root) throw new StageError('E-VENV', '설치 폴더 경로가 없어 파이썬 환경을 만들 수 없습니다.', { ctx: 'root' });
  const log = typeof ctx.log === 'function' ? ctx.log : () => {};
  const tools = path.join(root, '_agent', 'shared', 'tools');
  const python = path.join(tools, 'python', 'bin', 'python3');
  const uvPart = partOf(ctx, 'uv');
  const uv = uvPart ? path.join(root, ...String(uvPart.dest).split('/'), 'uv') : null;
  const venv = assertInside(root, path.join(root, '_agent', 'runtime', 'venvs', 'document-mcp'), { fs });
  const venvPython = path.join(venv, 'bin', 'python');
  const lockFile = path.join(ctx.macDir, 'python-locks', 'document-mcp.lock');
  const recorded = { venv: path.relative(root, venv), python: null, installed: false, modules: {}, yaml: null };
  const pending = [];
  const env = { ...ctx.env, UV_PYTHON_DOWNLOADS: 'never', UV_NO_CONFIG: '1', PYTHONUTF8: '1' };

  // 온톨로지가 쓰는 yaml 은 동봉 파이썬에 직접 들어 있어야 한다(부품 풀기 단계가 넣었다).
  const y = await ctx.run(python, ['-I', '-c', 'import yaml,sys;print(yaml.__version__)'], { env });
  recorded.yaml = y.code === 0 ? y.out.trim() : null;
  if (y.code !== 0) throw new StageError('E-VENV', '동봉 파이썬에서 yaml 묶음을 불러오지 못했습니다.', { err: String(y.err).slice(-400) });
  const v = await ctx.run(python, ['--version'], { env });
  recorded.python = v.out.trim() || null;

  const wait = (reason) => { pending.push({ capability: '문서 자동화(PDF)', reason }); return { recorded, pending }; };
  if (!uv || !fs.existsSync(uv)) return wait('uv 부품이 없어 파이썬 환경을 만들지 못했습니다');
  if (!fs.existsSync(lockFile)) return wait('파이썬 묶음 잠금 파일이 없습니다');
  if (ctx.offline === true) return wait('인터넷 없이 설치해 파이썬 묶음을 받지 못했습니다 — 연결한 뒤 설치를 다시 실행하면 깔립니다');

  if (!fs.existsSync(venvPython)) {
    const r = await ctx.run(uv, ['venv', venv, '--python', python, '--no-project'], { env, timeoutMs: 300000 });
    if (r.code !== 0) return wait(`가상환경을 만들지 못했습니다(${String(r.err).split('\n').pop().slice(0, 160)})`);
  }
  ctx.progress?.({ text: 'PDF 도구의 파이썬 묶음 받는 중' });
  const r = await ctx.run(uv, ['pip', 'install', '--python', venvPython, '--require-hashes', '--only-binary', ':all:', '--no-deps', '-r', lockFile], { env, timeoutMs: 900000 });
  if (r.code !== 0) {
    log(`[venv] 파이썬 묶음 설치 실패: ${String(r.err).slice(-600)}`);
    return wait('파이썬 묶음을 받지 못했습니다 — 인터넷을 확인한 뒤 설치를 다시 실행하면 깔립니다');
  }
  const mods = KEY_MODULES.filter((m) => m !== 'yaml');
  const c = await ctx.run(venvPython, ['-I', '-c', `import importlib,json;print(json.dumps({m:bool(importlib.import_module(m)) for m in ${JSON.stringify(mods)}}))`], { env });
  if (c.code !== 0) return wait(`깐 파이썬 묶음을 불러오지 못했습니다(${String(c.err).split('\n').pop().slice(0, 160)})`);
  try { recorded.modules = JSON.parse(c.out.trim().split('\n').pop()); } catch { recorded.modules = {}; }
  recorded.installed = true;
  log(`[venv] PDF 도구용 파이썬 환경 준비 끝(${Object.keys(recorded.modules).length}개 묶음 확인)`);
  return { recorded, pending };
}
