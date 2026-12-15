import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { agentShim } from '../installer/lib/shims.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('IRIS 창과 설치기가 쓰는 실행 파일, 구독 선택 및 환경 설정이 일치한다', async (t) => {
  const lock = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'lock.json'), 'utf8'));
  const faceSource = path.resolve(ROOT_DIR, process.env.IRIS_FACE_SOURCE || lock.parts.face.source);
  const wakePath = path.join(faceSource, 'daemon', 'wake.mjs');
  if (!fs.existsSync(wakePath)) {
    if (process.env.IRIS_RELEASE_GATE === '1') assert.fail('비교할 IRIS 창 실행 파일을 찾지 못했습니다.');
    t.skip(`P01 not found next to this checkout: ${wakePath}`);
    return;
  }
  const {launchProblems}=await import('../verify/launch-parity.mjs');
  assert.deepEqual(await launchProblems(faceSource),[]);
});
