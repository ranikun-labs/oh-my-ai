#!/usr/bin/env node
// RPL-534 검수 수정(R1 MAJOR M-01, M-02)의 회귀 테스트.
// 테스트 계약 검사기(scripts/ci/check-test-contract-changes.mjs)가 숨김 변경을 놓치지 않는지,
// 근거 줄이 빈 채로 다음 trailer를 면제하지 못하는지 확인한다.

import assert from 'node:assert/strict';
import { analyzeTestContractChanges, parseUnifiedDiff } from './ci/check-test-contract-changes.mjs';

const PASS = [];

function pass(id, label) {
  PASS.push(id);
  process.stdout.write(`passed: ${id} ${label}\n`);
}

// 한 파일의 hunk 하나를 만든다. removed/added는 줄 내용(접두 +/- 없이).
function fileDiff(path, removed, added) {
  const lines = [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    `@@ -1 +1 @@`,
    ...removed.map(line => `-${line}`),
    ...added.map(line => `+${line}`),
  ];
  return lines.join('\n');
}

const JUSTIFIED_TRAILER = 'Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>';

// M-01: 근거 줄이 비어 있고 다음 줄이 trailer여도 면제되면 안 된다.
{
  const files = parseUnifiedDiff(fileDiff(
    'scripts/test-m01-sample.mjs',
    ['assert.equal(result.status, "BLOCKED");'],
    ['assert.equal(result.status, "READY");'],
  ));
  const emptyReason = analyzeTestContractChanges(files, [
    `fix: adjust expectation\n\n테스트 계약 변경 근거:\n${JUSTIFIED_TRAILER}\n`,
  ]);
  assert.equal(emptyReason.status, 'FAIL', 'empty justification line must not exempt');
  assert.equal(emptyReason.justified, false);

  const spacesOnly = analyzeTestContractChanges(files, [
    'fix: adjust expectation\n\n테스트 계약 변경 근거:   \n',
  ]);
  assert.equal(spacesOnly.status, 'FAIL', 'whitespace-only justification must not exempt');

  const withReason = analyzeTestContractChanges(files, [
    'fix: adjust expectation\n\n테스트 계약 변경 근거: 정책 변경으로 기대 상태가 바뀜\n',
  ]);
  assert.equal(withReason.status, 'PASS_JUSTIFIED', 'a real reason on the same line still exempts');
  pass('FX-RPL534-M01-EMPTY-JUSTIFICATION', '빈 근거 줄 + trailer, 공백만 있는 근거는 FAIL, 같은 줄 사유는 통과');
}

// M-02(a): node:test 옵션 객체의 skip·todo·only를 감지한다.
{
  const skipOption = analyzeTestContractChanges(parseUnifiedDiff(fileDiff(
    'scripts/test-m02-skip.mjs',
    ["test('case a', () => {"],
    ["test('case a', { skip: true }, () => {"],
  )), []);
  assert.equal(skipOption.status, 'FAIL');
  assert.ok(skipOption.violations.some(v => v.code === 'SKIP_OR_ONLY_ADDED'), 'skip option not detected');

  const skipString = analyzeTestContractChanges(parseUnifiedDiff(fileDiff(
    'scripts/test-m02-skip-reason.mjs',
    ["test('case b', () => {"],
    ["test('case b', { skip: 'flaky' }, () => {"],
  )), []);
  assert.ok(skipString.violations.some(v => v.code === 'SKIP_OR_ONLY_ADDED'), 'skip reason string not detected');

  const todoOption = analyzeTestContractChanges(parseUnifiedDiff(fileDiff(
    'scripts/test-m02-todo.mjs',
    ["test('case c', () => {"],
    ["test('case c', { todo: 'later' }, () => {"],
  )), []);
  assert.ok(todoOption.violations.some(v => v.code === 'SKIP_OR_ONLY_ADDED'), 'todo option not detected');

  const onlyOption = analyzeTestContractChanges(parseUnifiedDiff(fileDiff(
    'scripts/test-m02-only.mjs',
    ["test('case d', () => {"],
    ["test('case d', { only: true }, () => {"],
  )), []);
  assert.ok(onlyOption.violations.some(v => v.code === 'SKIP_OR_ONLY_ADDED'), 'only option not detected');

  const multiline = analyzeTestContractChanges(parseUnifiedDiff(fileDiff(
    'scripts/test-m02-multiline.mjs',
    ["test('case e', () => {"],
    ["test('case e', {", '  skip: true,', '}, () => {'],
  )), []);
  assert.ok(multiline.violations.some(v => v.code === 'SKIP_OR_ONLY_ADDED'), 'multi-line skip option not detected');

  const falseOption = analyzeTestContractChanges(parseUnifiedDiff(fileDiff(
    'scripts/test-m02-false.mjs',
    ["test('case f', () => {"],
    ["test('case f', { skip: false, only: false }, () => {"],
  )), []);
  assert.equal(falseOption.violations.some(v => v.code === 'SKIP_OR_ONLY_ADDED'), false, 'skip:false must not be flagged');
  pass('FX-RPL534-M02-NODE-TEST-OPTIONS', 'skip/todo/only 옵션(한 줄·여러 줄)을 감지하고 false 값은 통과');
}

// M-02(b): 테스트 파일을 실행 대상 밖으로 이름 변경하면 FAIL이다.
{
  const renamedOut = [
    'diff --git a/scripts/test-m02-moved.mjs b/scripts/lib/test-m02-moved.mjs',
    'similarity index 100%',
    'rename from scripts/test-m02-moved.mjs',
    'rename to scripts/lib/test-m02-moved.mjs',
  ].join('\n');
  const moved = parseUnifiedDiff(renamedOut);
  assert.equal(moved.length, 1);
  assert.equal(moved[0].oldPath, 'scripts/test-m02-moved.mjs');
  assert.equal(moved[0].path, 'scripts/lib/test-m02-moved.mjs');
  const result = analyzeTestContractChanges(moved, []);
  assert.equal(result.status, 'FAIL');
  assert.ok(result.violations.some(v => v.code === 'TEST_FILE_MOVED_OUT'), 'rename out of scripts/test-* not detected');

  const renamedInside = [
    'diff --git a/scripts/test-m02-a.mjs b/scripts/test-m02-b.mjs',
    'similarity index 100%',
    'rename from scripts/test-m02-a.mjs',
    'rename to scripts/test-m02-b.mjs',
  ].join('\n');
  const inside = analyzeTestContractChanges(parseUnifiedDiff(renamedInside), []);
  assert.equal(inside.status, 'PASS', 'a rename that stays a test file is not a violation');
  pass('FX-RPL534-M02-RENAME-OUT', 'scripts/test-* 밖으로 이름 변경한 경우 FAIL, 테스트 안에서의 이름 변경은 통과');
}

// M-02 보강 파서: 내용이 "--"나 "++"로 시작하는 줄도 실제 제거·추가 줄로 센다.
{
  const files = parseUnifiedDiff(fileDiff(
    'scripts/test-m02-dash.mjs',
    ['-- assert.equal(a, 1)'],
    ['-- assert.equal(a, 2)'],
  ));
  assert.deepEqual(files[0].removed, ['-- assert.equal(a, 1)']);
  assert.deepEqual(files[0].added, ['-- assert.equal(a, 2)']);
  pass('FX-RPL534-PARSER-DASH-LINES', '--로 시작하는 내용 줄을 파일 헤더로 오인하지 않음');
}

// m-01: 주석만 바뀐 줄은 기대값 변경으로 보지 않는다.
{
  const commentOnly = analyzeTestContractChanges(parseUnifiedDiff(fileDiff(
    'scripts/test-m01-comment.mjs',
    ['// assert.equal(x, 1)'],
    ['// assert.equal(x, 2)'],
  )), []);
  assert.equal(commentOnly.status, 'PASS', 'comment-only change must not be an expectation change');
  pass('FX-RPL534-COMMENT-LINES', '주석 줄만 바뀐 변경은 기대값 변경으로 보지 않음');
}

process.stdout.write(`RPL-534 test-contract check regressions: ${PASS.length} passed\n`);
