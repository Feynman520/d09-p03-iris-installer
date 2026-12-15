// Check only the official subscription login commands in a temporary test profile.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {readLock} from '../installer/lib/online.mjs';
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const results = [];
const judge = (name, ok, detail) => { results.push({ name, ok }); console.log(`${ok ? 'OK  ' : 'FAIL'} ${name} -- ${detail}`); };
const product = readLock({ zipRoot: REPO });
if (product?.package?.gateMode === 'official') {
  const { probeOfficial } = await import('./official-login-probe.mjs');
  await probeOfficial({repo:REPO, lock:product, judge});
} else throw new Error('공식 로그인 설치본이 필요합니다.');
const bad = results.filter((r) => !r.ok).length;
console.log(bad === 0 ? `login-probe OK (${results.length}/${results.length})` : `login-probe FAIL (${results.length - bad}/${results.length})`);
setTimeout(() => process.exit(bad === 0 ? 0 : 1), 200);
