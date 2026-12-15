// 2.0.35 — 설치기는 폴더 구조를 묻지 않고(IRIS 폴더만), 첫 세션이 인터뷰로 R/D/P 를 만든다. 심은 중계기를 스스로 띄운다.
// (2026-09-21 사용자 결정. "잘 되는 패키지를 고장 내면 안 된다" — 업데이트 PC 의 옛 경로는 그대로 두고 입력만 바꾼다.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildDecisions } from '../installer/lib/structure-rules.mjs';
import * as structure from '../installer/setup/structure.mjs';
import { firstMessageText, rootHasRoles } from '../installer/setup/handoff.mjs';
import { writeShims, agentShim, shimsDir } from '../installer/lib/shims.mjs';

const mk = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `iris-interview-${n}-`));

test('buildDecisions({interview:true}): 만들 폴더 0개, R 까지 전부 미룸, 영어 이름 미정 0', () => {
  const d = buildDecisions({ interview: true, now: new Date('2026-09-21T00:00:00Z') });
  assert.equal(d.interview, true);
  assert.equal(d.later, false);
  assert.deepEqual(d.nodes, []);
  assert.deepEqual(d.deferred, ['R', 'D', 'P', 'S', 'T', 'tags']);
  assert.deepEqual(d.nameEnMissing, []);
  // 옛 경로는 그대로다
  const old = buildDecisions({ later: true });
  assert.equal(old.interview, undefined);
  assert.ok(old.nodes.length >= 1);
});

test('structure 단계: interview 결정이면 아무 폴더도 만들지 않고 정상 완료(recorded.interview)', async () => {
  const root = mk('structure');
  const before = fs.readdirSync(root);
  const { recorded } = await structure.run({ root, decisions: buildDecisions({ interview: true }), log: () => {} });
  assert.equal(recorded.interview, true);
  assert.deepEqual(recorded.created, []);
  assert.deepEqual(recorded.conflicts, []);
  assert.deepEqual(fs.readdirSync(root), before, '루트에 새 폴더가 생기면 안 된다');
  // 옛 경로(빈 목록 + later 아님)는 여전히 E-STRUCTURE 로 막는다 — 실수로 폴더 0개 설치가 되지 않게
  await assert.rejects(structure.run({ root, decisions: { nodes: [], later: false }, log: () => {} }), /E-STRUCTURE|만들 폴더 목록/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('firstMessageText: 인터뷰면 대본을 읽고 바로 시작하라는 문장, 아니면 기존 문장 그대로', () => {
  const a = firstMessageText({ interview: true });
  assert.match(a, /interview\.md/);
  assert.match(a, /역할/);
  assert.match(a, /선택형 질문 도구는 쓰지/);
  assert.doesNotMatch(a, /무엇부터 할지/);
  const b = firstMessageText({ nameEnMissing: ['R01-x'] });
  assert.match(b, /무엇부터 할지/);
  assert.doesNotMatch(b, /interview\.md/);
});

test('rootHasRoles: 루트 바로 아래 R##- 폴더가 있을 때만 true', () => {
  const root = mk('roles');
  assert.equal(rootHasRoles(root), false);
  fs.mkdirSync(path.join(root, '_agent'));
  assert.equal(rootHasRoles(root), false);
  fs.mkdirSync(path.join(root, 'R01-교사(Teacher)'));
  assert.equal(rootHasRoles(root), true);
  assert.equal(rootHasRoles(path.join(root, 'nope')), false, '없는 폴더는 false(던지지 않음)');
  fs.rmSync(root, { recursive: true, force: true });
});

test('실행 파일은 공식 프로그램만 부르고 자동 시작 명령을 만들지 않는다',t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'iris-launcher-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  writeShims(root,['claude','codex']);
  for(const name of ['claude','codex']){
    const body=fs.readFileSync(path.join(shimsDir(root),name+'.cmd'),'ascii');
    assert.equal(body,agentShim(name));
    assert.doesNotMatch(body,/3456|relay-ensure|relay-autostart/);
  }
  assert.equal(fs.readdirSync(shimsDir(root)).some(n=>n.startsWith('relay-')),false);
  assert.deepEqual(writeShims(root,['claude','codex']).changed,[]);
});
