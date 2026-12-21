#!/usr/bin/env node
// RPL-574 평가 러너 로직 단위 테스트. docs 클론·네트워크가 필요 없다.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { allReposUnreachable, applyRootOverride, nonAccessStates, noRepoProducedResults, RECORDED_ROOT, resolveRootOverride } from '../evals/knowledge-resolve/eval-runner-lib.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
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

check('기록된 루트(/home/user) 문항은 override로 바뀌고 재지정 대상이다', () => {
  const r = applyRootOverride(['--repos', 'harness-foundation-docs', '--root', RECORDED_ROOT], '/tmp/docs');
  assert.deepEqual(r.args, ['--repos', 'harness-foundation-docs', '--root', '/tmp/docs']);
  assert.equal(r.targetsRoot, true);
});

check('override가 없으면 args를 그대로 둔다', () => {
  const r = applyRootOverride(['--root', RECORDED_ROOT], null);
  assert.deepEqual(r.args, ['--root', RECORDED_ROOT]);
  assert.equal(r.targetsRoot, true);
});

check('다른 root를 가진 문항(접근 불가 시험)은 override에도 바뀌지 않는다', () => {
  const r = applyRootOverride(['--root', '/no/such/root'], '/tmp/docs');
  assert.deepEqual(r.args, ['--root', '/no/such/root']);
  assert.equal(r.targetsRoot, false);
});

check('--root가 없는 문항은 그대로 둔다', () => {
  const r = applyRootOverride(['--repos', 'shared-ai-architecture'], '/tmp/docs');
  assert.deepEqual(r.args, ['--repos', 'shared-ai-architecture']);
  assert.equal(r.targetsRoot, false);
});

check('원본 args 배열을 변경하지 않는다', () => {
  const original = ['--root', RECORDED_ROOT];
  applyRootOverride(original, '/tmp/docs');
  assert.deepEqual(original, ['--root', RECORDED_ROOT]);
});

check('모든 coverage가 unreachable이면 true', () => {
  const out = JSON.stringify({ coverage: { a: { state: 'unreachable' }, b: { state: 'unreachable' } } });
  assert.equal(allReposUnreachable(out), true);
});

check('하나라도 ok면 false (결과 0건인 정상 실행과 구분)', () => {
  const out = JSON.stringify({ coverage: { a: { state: 'unreachable' }, b: { state: 'ok' } }, results: [] });
  assert.equal(allReposUnreachable(out), false);
});

check('상대 경로 --root는 한 번 절대 경로로 정규화되고, 확인·실행이 같은 값을 쓴다', () => {
  const abs = resolveRootOverride('docs-root', '/work/runner-cwd');
  assert.equal(abs, '/work/runner-cwd/docs-root');
  const r = applyRootOverride(['--root', RECORDED_ROOT], abs);
  assert.deepEqual(r.args, ['--root', '/work/runner-cwd/docs-root']);
  assert.equal(resolveRootOverride('/abs/docs', '/work/runner-cwd'), '/abs/docs');
});

check('offline·stale_clone만 있으면 접근 불가가 아니다(일시적 연결 문제는 따로 표시)', () => {
  const out = JSON.stringify({ coverage: { a: { state: 'offline' }, b: { state: 'stale_clone' } } });
  assert.equal(allReposUnreachable(out), false);
  assert.deepEqual(nonAccessStates(out), ['offline', 'stale_clone']);
});

check('drift·remote_mismatch 등은 접근 불가가 아니고, unreachable만 접근 불가로 센다', () => {
  const out = JSON.stringify({ coverage: { a: { state: 'unreachable' }, b: { state: 'remote_mismatch' } } });
  assert.equal(allReposUnreachable(out), false);
  assert.deepEqual(nonAccessStates(out), ['remote_mismatch']);
  assert.equal(allReposUnreachable(JSON.stringify({ coverage: { a: { state: 'drift' } } })), false);
});

check('모든 레포가 remote_mismatch면 결과를 낸 레포가 없어 실패(종료 1 경로)', () => {
  const out = JSON.stringify({ coverage: { a: { state: 'remote_mismatch' }, b: { state: 'remote_mismatch' } }, results: [] });
  assert.equal(noRepoProducedResults(out), true);
});

check('offline·stale_clone은 결과를 낸 것으로 보아 실패가 아니다', () => {
  assert.equal(noRepoProducedResults(JSON.stringify({ coverage: { a: { state: 'offline' }, b: { state: 'stale_clone' } } })), false);
});

check('ok 레포가 하나라도 있으면 결과를 낸 것이다', () => {
  assert.equal(noRepoProducedResults(JSON.stringify({ coverage: { a: { state: 'unreachable' }, b: { state: 'ok' } } })), false);
});

check('JSON이 아니거나 coverage가 없으면 null(판정 불가)', () => {
  assert.equal(allReposUnreachable(''), null);
  assert.equal(allReposUnreachable('not json'), null);
  assert.equal(allReposUnreachable(JSON.stringify({ results: [] })), null);
});

check('eval-set.json은 23문항이고 기록된 루트 값을 그대로 유지한다(러너가 파일을 고치지 않음)', () => {
  const set = JSON.parse(readFileSync(join(repoRoot, 'evals/knowledge-resolve/eval-set.json'), 'utf8'));
  assert.equal(set.questions.length, 23);
  const recorded = set.questions.filter(q => q.args.includes(RECORDED_ROOT)).length;
  assert.ok(recorded >= 22, `기록된 루트 문항 ${recorded}개`);
});

if (failures > 0) {
  console.log(`${failures} knowledge eval runner test(s) failed`);
  process.exit(1);
}
console.log('all knowledge eval runner tests passed');
