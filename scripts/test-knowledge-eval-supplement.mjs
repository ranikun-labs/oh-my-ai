#!/usr/bin/env node
// RPL-574 보충 세트 채점기 단위 테스트. 네트워크와 docs 클론이 필요 없다(입력은 고정 문자열).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scoreItem, summarize } from '../evals/knowledge-resolve/eval-supplement-lib.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const setPath = join(repoRoot, 'evals/knowledge-resolve/eval-set-supplement.json');
let failures = 0;
function check(name, fn) {
  try {
    fn();
    console.log(`PASS ${name}`);
  } catch (e) {
    failures += 1;
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

const okCov = { 'harness-foundation-docs': { state: 'offline', manifest_sha: 'a'.repeat(40) } };
const out = (results, excluded = [], coverage = okCov) => ({ stdout: JSON.stringify({ coverage, results, excluded }), exit: 0 });
const hit = { repo: 'harness-foundation-docs', id: 'ADR-0023', eligibility: 'effective' };
const item = (expect, extra = {}) => ({ id: 'T01', type: 'body_only', topic: 't', expect, ...extra });
const posItem = item({ include: [{ repo: 'harness-foundation-docs', id: 'ADR-0023', eligibility: 'effective' }], exclude: [] });

check('양성: 기대 문서가 맞는 상태로 있으면 PASS', () => {
  const s = scoreItem(posItem, out([hit]));
  assert.equal(s.status, 'PASS');
  assert.equal(s.include_hits, '1/1');
});

check('음성: 기대 문서가 없으면 FAIL', () => {
  assert.equal(scoreItem(posItem, out([])).status, 'FAIL');
});

check('음성: 상태가 다르면(partial≠effective) 맞지 않은 것으로 본다', () => {
  assert.equal(scoreItem(posItem, out([{ ...hit, eligibility: 'partial' }])).status, 'FAIL');
});

check('음성: 기대 문서는 맞아도 금지 문서가 결과에 있으면 PARTIAL로 기록된다', () => {
  const it = item({ include: [{ repo: 'harness-foundation-docs', id: 'ADR-0023', eligibility: 'effective' }], exclude: [{ repo: 'harness-foundation-docs', id: 'ADR-0020' }] });
  const s = scoreItem(it, out([hit, { repo: 'harness-foundation-docs', id: 'ADR-0020', eligibility: 'effective' }]));
  assert.equal(s.status, 'PARTIAL');
  assert.deepEqual(s.unwanted_in_results, ['harness-foundation-docs/ADR-0020']);
});

check('음성: 여러 기대 중 일부만 맞으면 PARTIAL', () => {
  const it = item({ include: [{ repo: 'harness-foundation-docs', id: 'ADR-0023' }, { repo: 'harness-foundation-docs', id: 'ADR-0099' }], exclude: [] });
  assert.equal(scoreItem(it, out([hit])).status, 'PARTIAL');
});

check('음성 문항: 금지 문서가 결과에 있으면 FAIL', () => {
  const it = item({ include: [], exclude: [{ repo: 'harness-foundation-docs', id: 'ADR-0023' }] });
  assert.equal(scoreItem(it, out([hit])).status, 'FAIL');
  assert.equal(scoreItem(it, out([])).status, 'PASS');
});

check('음성 문항: expect_empty인데 결과가 있으면 FAIL', () => {
  const it = item({ include: [], exclude: [], expect_empty: true });
  assert.equal(scoreItem(it, out([hit])).status, 'FAIL');
  assert.equal(scoreItem(it, out([])).status, 'PASS');
});

check('draft 제외: 기대가 excluded(reason)이면 제외 목록에서 맞는다', () => {
  const it = item({ include: [{ repo: 'harness-foundation-docs', id: 'decision-log', where: 'excluded', reason: 'draft_hidden' }], exclude: [{ repo: 'harness-foundation-docs', id: 'decision-log' }] });
  const ex = { repo: 'harness-foundation-docs', id: 'decision-log', reason: 'draft_hidden' };
  assert.equal(scoreItem(it, out([], [ex])).status, 'PASS');
  assert.equal(scoreItem(it, out([{ repo: 'harness-foundation-docs', id: 'decision-log', eligibility: 'effective' }], [])).status, 'FAIL');
});

check('NOT_RUN: 종료 코드가 0이 아니면 실행하지 못한 것으로 센다', () => {
  const s = scoreItem(posItem, { stdout: '', exit: 2 });
  assert.equal(s.status, 'NOT_RUN');
});

check('NOT_RUN: stdout이 JSON이 아니면 NOT_RUN', () => {
  assert.equal(scoreItem(posItem, { stdout: 'not json', exit: 0 }).status, 'NOT_RUN');
});

check('NOT_RUN: 결과를 낸 레포가 하나도 없으면 NOT_RUN(접근 불가)', () => {
  const cov = { 'harness-foundation-docs': { state: 'unreachable', manifest_sha: null } };
  assert.equal(scoreItem(posItem, out([], [], cov)).status, 'NOT_RUN');
});

check('NOT_RUN: 조회한 레포 일부가 unreachable이면 음성 문항도 NOT_RUN(일부만 읽힌 결과로 채점하지 않는다)', () => {
  const cov = {
    'harness-foundation-docs': { state: 'offline', manifest_sha: 'a'.repeat(40) },
    'shared-ai-architecture': { state: 'unreachable', manifest_sha: null },
  };
  const neg = item({ include: [], exclude: [{ repo: 'harness-foundation-docs', id: 'ADR-0020' }], expect_empty: true });
  assert.equal(scoreItem(neg, out([], [], cov)).status, 'NOT_RUN');
  assert.equal(scoreItem(posItem, out([hit], [], cov)).status, 'NOT_RUN');
});

check('NOT_RUN: 조회한 레포 중 remote_mismatch·drift 같은 제외 상태가 있어도 NOT_RUN', () => {
  const cov = {
    'harness-foundation-docs': { state: 'ok', manifest_sha: 'a'.repeat(40) },
    'shared-ai-architecture': { state: 'drift', manifest_sha: 'b'.repeat(40) },
  };
  assert.equal(scoreItem(posItem, out([hit], [], cov)).status, 'NOT_RUN');
});

check('NOT_RUN: spawn 오류도 NOT_RUN', () => {
  assert.equal(scoreItem(posItem, { stdout: '', exit: null, error: 'ENOENT' }).status, 'NOT_RUN');
});

check('요약은 NOT_RUN을 PASS·PARTIAL·FAIL과 따로 세고 id 순으로 정렬한다', () => {
  const scored = [
    { id: 'S02', status: 'FAIL' },
    { id: 'S01', status: 'NOT_RUN' },
    { id: 'S03', status: 'PASS' },
    { id: 'S04', status: 'PARTIAL' },
  ];
  const s = summarize(scored);
  assert.deepEqual([s.total, s.PASS, s.PARTIAL, s.FAIL, s.NOT_RUN], [4, 1, 1, 1, 1]);
  assert.deepEqual(s.items.map(x => x.id), ['S01', 'S02', 'S03', 'S04']);
});

check('결정성: 같은 입력은 같은 채점 결과를 낸다', () => {
  const a = JSON.stringify(scoreItem(posItem, out([hit])));
  const b = JSON.stringify(scoreItem(posItem, out([hit])));
  assert.equal(a, b);
});

check('보충 세트 문서 형식: 8~12문항, id 유일, 근거 필수, 기대 문서 또는 음성 기준 존재', () => {
  const set = JSON.parse(readFileSync(setPath, 'utf8'));
  assert.ok(set.questions.length >= 8 && set.questions.length <= 12, `문항 수 ${set.questions.length}`);
  const ids = new Set(set.questions.map(q => q.id));
  assert.equal(ids.size, set.questions.length);
  const types = new Set(['body_only', 'rationale', 'negative_noise', 'negative_absent', 'negative_draft']);
  for (const q of set.questions) {
    assert.ok(types.has(q.type), `${q.id} type`);
    assert.ok(Array.isArray(q.evidence) && q.evidence.length > 0 && q.evidence[0].path, `${q.id} 근거 누락`);
    assert.ok(q.expect.include.length > 0 || q.expect.exclude.length > 0, `${q.id} 기준 없음`);
  }
});

check('보충 세트에 기기 경로·비공개 주제 단어가 없다(공개 저장소 규칙)', () => {
  const text = readFileSync(setPath, 'utf8');
  assert.ok(!/\/home\/|\/tmp\/|@[a-z0-9.-]+\.[a-z]{2,}/i.test(text), '기기 경로 또는 이메일 형태');
  assert.ok(!/가격|요금|매출|의료|진료|환자|개인정보/.test(text), '금지 주제 단어');
});

check('보충 세트는 기존 23문항 파일과 별도 파일이다', () => {
  const set = JSON.parse(readFileSync(setPath, 'utf8'));
  assert.equal(set.name, 'knowledge-resolve-supplement-v1');
  assert.ok(set.questions.every(q => /^S\d\d$/.test(q.id)));
});

if (failures > 0) {
  console.log(`\n${failures}개 실패`);
  process.exit(1);
}
console.log('\n모든 보충 채점 테스트 통과');
