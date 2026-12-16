#!/usr/bin/env node
// RPL-534 회귀 테스트: 테스트 계약 검사기(scripts/ci/check-test-contract-changes.mjs).
// 사례마다 독립 실행하고 사례별 결과를 출력한다. 하나라도 실패하면 종료 코드 1.
// 사례 문자열은 검사기 입력을 그대로 담으므로, 새 테스트 파일은 검사기가 근거 줄로 면제한다.

import assert from 'node:assert/strict';
import { analyzeTestContractChanges, parseUnifiedDiff } from './ci/check-test-contract-changes.mjs';

// 한 파일의 hunk 하나를 만든다. removed/added는 줄 내용(접두 +/- 없이).
function fileDiff(path, removed, added) {
  const lines = [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    ...removed.map(line => `-${line}`),
    ...added.map(line => `+${line}`),
  ];
  return lines.join('\n');
}

// 여러 hunk를 가진 파일 diff. hunks: [{ removed: string[], added: string[] }]
function multiHunkDiff(path, hunks) {
  const lines = [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
  ];
  hunks.forEach((hunk, index) => {
    lines.push(`@@ -${index * 10 + 1} +${index * 10 + 1} @@`);
    lines.push(...hunk.removed.map(line => `-${line}`));
    lines.push(...hunk.added.map(line => `+${line}`));
  });
  return lines.join('\n');
}

function analyzeOne(path, removed, added, messages = []) {
  return analyzeTestContractChanges(parseUnifiedDiff(fileDiff(path, removed, added)), messages);
}

function hasCode(result, code) {
  return result.violations.some(v => v.code === code);
}

const JUSTIFIED_TRAILER = 'Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>';

const cases = [
  // R1 M-01 (회귀 유지): 빈 근거 줄 뒤 trailer, 공백만 있는 근거는 면제하지 않는다.
  ['FX-RPL534-M01-EMPTY-JUSTIFICATION', () => {
    const removed = ['assert.equal(result.status, "BLOCKED");'];
    const added = ['assert.equal(result.status, "READY");'];
    const emptyReason = analyzeOne('scripts/test-m01-sample.mjs', removed, added, [
      `fix: adjust expectation\n\n테스트 계약 변경 근거:\n${JUSTIFIED_TRAILER}\n`,
    ]);
    assert.equal(emptyReason.status, 'FAIL');
    const spacesOnly = analyzeOne('scripts/test-m01-sample.mjs', removed, added, [
      'fix: adjust expectation\n\n테스트 계약 변경 근거:   \n',
    ]);
    assert.equal(spacesOnly.status, 'FAIL');
    const withReason = analyzeOne('scripts/test-m01-sample.mjs', removed, added, [
      'fix: adjust expectation\n\n테스트 계약 변경 근거: 정책 변경으로 기대 상태가 바뀜\n',
    ]);
    assert.equal(withReason.status, 'PASS_JUSTIFIED');
  }],

  // R2 M-02(a): 옵션 이름과 값이 다른 줄에 있어도 잡는다.
  ['FX-RPL534-R2-OPTION-NAME-VALUE-SPLIT', () => {
    const result = analyzeOne('scripts/test-r2-split.mjs', [], [
      "test('case g', {",
      '  skip:',
      '    true,',
      '}, () => {',
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],

  // R2 M-02(b): 블록 주석이 끝난 뒤 같은 줄의 실행 코드(test.skip)를 잡는다.
  ['FX-RPL534-R2-BLOCK-COMMENT-THEN-CODE', () => {
    const result = analyzeOne('scripts/test-r2-block.mjs', ["test('case h', () => {"], [
      "/* 설명 */ test.skip('case h', () => {",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],

  // R2 M-02(b): *로 시작하는 줄(generator 메서드)의 skip 옵션을 잡는다.
  ['FX-RPL534-R2-STAR-LINE-OPTION', () => {
    const result = analyzeOne('scripts/test-r2-star.mjs', [], [
      "  *cases() { test('case i', { skip: true }, () => {}); }",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],

  // R2 (기존 계속 맞아야 함): 문자열 안의 // 때문에 뒤의 실행 코드를 주석으로 지우지 않는다.
  ['FX-RPL534-R2-SLASH-IN-STRING-KEEPS-CODE', () => {
    const result = analyzeOne('scripts/test-r2-string.mjs', [], [
      "const url = 'http://x'; test('case j', { skip: true }, () => {});",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],

  // 기존 사례(한 줄 옵션, 여러 줄 옵션, only, todo): 계속 잡는다.
  ['FX-RPL534-M02-NODE-TEST-OPTIONS', () => {
    const single = analyzeOne('scripts/test-m02-skip.mjs', ["test('case a', () => {"], [
      "test('case a', { skip: true }, () => {",
    ]);
    assert.equal(hasCode(single, 'SKIP_OR_ONLY_ADDED'), true, 'skip option');
    const reason = analyzeOne('scripts/test-m02-skip-reason.mjs', ["test('case b', () => {"], [
      "test('case b', { skip: 'flaky' }, () => {",
    ]);
    assert.equal(hasCode(reason, 'SKIP_OR_ONLY_ADDED'), true, 'skip reason');
    const todo = analyzeOne('scripts/test-m02-todo.mjs', ["test('case c', () => {"], [
      "test('case c', { todo: 'later' }, () => {",
    ]);
    assert.equal(hasCode(todo, 'SKIP_OR_ONLY_ADDED'), true, 'todo option');
    const only = analyzeOne('scripts/test-m02-only.mjs', ["test('case d', () => {"], [
      "test('case d', { only: true }, () => {",
    ]);
    assert.equal(hasCode(only, 'SKIP_OR_ONLY_ADDED'), true, 'only option');
    const multiline = analyzeOne('scripts/test-m02-multiline.mjs', ["test('case e', () => {"], [
      "test('case e', {", '  skip: true,', '}, () => {',
    ]);
    assert.equal(hasCode(multiline, 'SKIP_OR_ONLY_ADDED'), true, 'multi-line option');
  }],

  // 기존 사례: skip:false, only:false는 통과한다.
  ['FX-RPL534-M02-FALSE-OPTIONS-PASS', () => {
    const result = analyzeOne('scripts/test-m02-false.mjs', ["test('case f', () => {"], [
      "test('case f', { skip: false, only: false }, () => {",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), false);
  }],

  // 기존 사례: 주석 안의 skip·only는 검사 대상이 아니다. 순수 주석 변경은 PASS.
  ['FX-RPL534-COMMENT-ONLY-PASS', () => {
    const lineComment = analyzeOne('scripts/test-m01-comment.mjs', ['// assert.equal(x, 1)'], [
      '// assert.equal(x, 2)',
    ]);
    assert.equal(lineComment.status, 'PASS');
    const blockComment = analyzeOne('scripts/test-r2-comment.mjs', [], [
      '/* skip: true */',
      '// test.skip(\'x\', () => {})',
    ]);
    assert.equal(blockComment.status, 'PASS');
  }],

  // 기존 사례: 이름 변경으로 scripts/test-* 밖으로 나가면 FAIL, 안에서의 이름 변경은 PASS.
  ['FX-RPL534-M02-RENAME-OUT', () => {
    const renamedOut = [
      'diff --git a/scripts/test-m02-moved.mjs b/scripts/lib/test-m02-moved.mjs',
      'similarity index 100%',
      'rename from scripts/test-m02-moved.mjs',
      'rename to scripts/lib/test-m02-moved.mjs',
    ].join('\n');
    const moved = parseUnifiedDiff(renamedOut);
    assert.equal(moved[0].oldPath, 'scripts/test-m02-moved.mjs');
    assert.equal(moved[0].path, 'scripts/lib/test-m02-moved.mjs');
    const result = analyzeTestContractChanges(moved, []);
    assert.equal(hasCode(result, 'TEST_FILE_MOVED_OUT'), true);
    const renamedInside = [
      'diff --git a/scripts/test-m02-a.mjs b/scripts/test-m02-b.mjs',
      'similarity index 100%',
      'rename from scripts/test-m02-a.mjs',
      'rename to scripts/test-m02-b.mjs',
    ].join('\n');
    assert.equal(analyzeTestContractChanges(parseUnifiedDiff(renamedInside), []).status, 'PASS');
  }],

  // 기존 파서 보강: "--"로 시작하는 내용 줄은 헤더가 아니다.
  ['FX-RPL534-PARSER-DASH-LINES', () => {
    const files = parseUnifiedDiff(fileDiff(
      'scripts/test-m02-dash.mjs',
      ['-- assert.equal(a, 1)'],
      ['-- assert.equal(a, 2)'],
    ));
    assert.deepEqual(files[0].removed, ['-- assert.equal(a, 1)']);
    assert.deepEqual(files[0].added, ['-- assert.equal(a, 2)']);
  }],
];

// R3 D-M01: 정규식·CRLF 문자열·hunk 경계 회귀 사례. 수정 전에는 미탐(PASS)이고 수정 후에는 검출(FAIL)이어야 한다.
// 단 hunk 경계 오탐 사례(FX-RPL534-R3-UNRELATED-HUNKS-NO-FALSE-POSITIVE)는 수정 전 FAIL, 수정 후 PASS다.
cases.push(
  ['FX-RPL534-R3-REGEX-LITERAL-THEN-SKIP', () => {
    const result = analyzeOne('scripts/test-r3-regex.mjs', [], [
      'const re = /\\/\\//; test.skip(\'case k\', () => {});',
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  ['FX-RPL534-R3-REGEX-CLASS-SLASH-THEN-SKIP', () => {
    const result = analyzeOne('scripts/test-r3-class.mjs', [], [
      'const re = /[//]/; test.skip(\'case l\', () => {});',
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  ['FX-RPL534-R3-REGEX-WITH-BLOCK-OPEN-THEN-SKIP', () => {
    const result = analyzeOne('scripts/test-r3-blockopen.mjs', [], [
      'const re = /a\\/*b/; test.skip(\'case p\', () => {});',
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  ['FX-RPL534-R3-CRLF-CONTINUATION-THEN-SKIP', () => {
    const result = analyzeOne('scripts/test-r3-crlf.mjs', [], [
      "const s = 'abc\\\r",
      "def'; const u = 'http://x'; test.skip('case m', () => {});",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  ['FX-RPL534-R3-BLOCK-OPEN-IN-FIRST-HUNK-SKIP-IN-NEXT', () => {
    const diff = multiHunkDiff('scripts/test-r3-hunks.mjs', [
      { removed: [], added: ['/* 설명 시작'] },
      { removed: [], added: ["test.skip('case n', () => {});", '*/'] },
    ]);
    const result = analyzeTestContractChanges(parseUnifiedDiff(diff), []);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  ['FX-RPL534-R3-UNRELATED-HUNKS-NO-FALSE-POSITIVE', () => {
    const diff = multiHunkDiff('scripts/test-r3-unrelated.mjs', [
      { removed: [], added: ['const label = \'x\'; const skip'] },
      { removed: [], added: [': string = \'y\';'] },
    ]);
    const result = analyzeTestContractChanges(parseUnifiedDiff(diff), []);
    assert.equal(result.status, 'PASS');
  }],
);

const failures = [];
for (const [id, run] of cases) {
  try {
    run();
    process.stdout.write(`passed: ${id}\n`);
  } catch (error) {
    failures.push(id);
    process.stdout.write(`FAILED: ${id} — ${error.message.split('\n')[0]}\n`);
  }
}
process.stdout.write(`RPL-534 test-contract check cases: ${cases.length - failures.length}/${cases.length} passed\n`);
if (failures.length > 0) process.exit(1);
