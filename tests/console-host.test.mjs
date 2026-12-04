// tests/console-host.test.mjs — static check ㉔ (verify/console-host.mjs).
// 2026-12-03 컴퓨터실(윈도우 10) 신고: 코덱스 세션이 열린 뒤 조금 있다가 끊김.
// IRIS 창은 node-pty 가 함께 들고 있는 새 콘솔 호스트로 세션을 띄운다. 그 두 파일이
// 실린 zip 에서 빠지면 오류 없이 윈도우 기본 호스트로 돌아가 고친 것이 조용히 사라진다.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bundledConsoleHost, consoleHostLocations, CONSOLE_HOST_FILES } from '../verify/console-host.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tree(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'iris-conhost-'));
  for (const rel of files) {
    const p = path.join(dir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'x');
  }
  return dir;
}
const full = (d) => [`${d}/conpty.node`, `${d}/conpty/conpty.dll`, `${d}/conpty/OpenConsole.exe`];

test('㉔ both host files beside the only conpty.node -> ok', () => {
  const dir = tree(full('prebuilds/win32-x64'));
  try {
    const r = bundledConsoleHost(dir);
    assert.equal(r.ok, true);
    assert.deepEqual(r.checked, ['prebuilds/win32-x64']);
    assert.deepEqual(r.missing, []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('㉔ one host file missing -> fail, and the detail names it', () => {
  for (const gone of CONSOLE_HOST_FILES) {
    const dir = tree(full('prebuilds/win32-x64').filter((f) => !f.endsWith(`/${gone}`)));
    try {
      const r = bundledConsoleHost(dir);
      assert.equal(r.ok, false);
      assert.deepEqual(r.missing, [`prebuilds/win32-x64/conpty/${gone}`]);
      assert.match(r.detail, new RegExp(gone.replace('.', '\\.')));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }
});

test('㉔ no conpty.node anywhere -> fail (a folder of host files alone does not count)', () => {
  const dir = tree(['build/Release/conpty/conpty.dll', 'build/Release/conpty/OpenConsole.exe', 'prebuilds/win32-x64/pty.node']);
  try {
    const r = bundledConsoleHost(dir);
    assert.equal(r.ok, false);
    assert.deepEqual(r.checked, []);
    assert.match(r.detail, /no conpty\.node/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('㉔ every location that has conpty.node must have both files (the loader may pick any of them)', () => {
  const dir = tree([...full('prebuilds/win32-x64'), 'build/Release/conpty.node']);
  try {
    const r = bundledConsoleHost(dir);
    assert.equal(r.ok, false);
    assert.deepEqual(r.checked, ['build/Release', 'prebuilds/win32-x64']);
    assert.deepEqual(r.missing, ['build/Release/conpty/conpty.dll', 'build/Release/conpty/OpenConsole.exe']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const both = tree([...full('prebuilds/win32-x64'), ...full('build/Release')]);
  try { assert.equal(bundledConsoleHost(both).ok, true); } finally { fs.rmSync(both, { recursive: true, force: true }); }
});

test('㉔ the shipped package is checked as win32-x64 whatever PC runs the check', () => {
  assert.deepEqual(consoleHostLocations(), ['build/Release', 'build/Debug', 'prebuilds/win32-x64']);
  const dir = tree(full('prebuilds/win32-arm64'));
  try { assert.equal(bundledConsoleHost(dir).ok, false); } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('㉔ static.mjs runs the check on the face zip that was actually packed', () => {
  const src = fs.readFileSync(path.join(ROOT, 'verify', 'static.mjs'), 'utf8');
  assert.match(src, /import \{ bundledConsoleHost \} from '\.\/console-host\.mjs'/);
  assert.match(src, /bundledConsoleHost\(facePtyDir\)/);
  assert.match(src, /record\('㉔ bundled console host in shipped face zip/);
});
