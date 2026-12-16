#!/usr/bin/env node
// RPL-534 회귀 테스트: 테스트 계약 검사기(scripts/ci/check-test-contract-changes.mjs).
// 사례마다 독립 실행하고 사례별 결과를 출력한다. 하나라도 실패하면 종료 코드 1.
// 실제 git 저장소 사례는 임시 저장소를 만들어 checkRange로 검사한다(고정 Base·HEAD의 실제 파일 원문 기준).
// 단일 hunk 사례는 변경 줄만 있는 가상 파일로 검사한다.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  analyzeTestContractChanges,
  checkRange,
  parseUnifiedDiff,
} from './ci/check-test-contract-changes.mjs';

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

function analyzeOne(path, removed, added, messages = []) {
  return analyzeTestContractChanges(parseUnifiedDiff(fileDiff(path, removed, added)), messages);
}

function hasCode(result, code) {
  return result.violations.some(v => v.code === code);
}

function gitIn(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

// 실제 임시 저장소에 base 커밋과 head 커밋을 만들고 checkRange로 검사한다.
function realRepoCheck(path, baseLines, headLines) {
  const dir = mkdtempSync(join(tmpdir(), 'rpl534-real-'));
  gitIn(dir, ['init', '-q']);
  gitIn(dir, ['config', 'user.email', 'rpl534-test@example.invalid']);
  gitIn(dir, ['config', 'user.name', 'rpl534-test']);
  const abs = join(dir, path);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${baseLines.join('\n')}\n`);
  gitIn(dir, ['add', '-A']);
  gitIn(dir, ['commit', '-q', '-m', 'base']);
  const base = gitIn(dir, ['rev-parse', 'HEAD']);
  writeFileSync(abs, `${headLines.join('\n')}\n`);
  gitIn(dir, ['add', '-A']);
  gitIn(dir, ['commit', '-q', '-m', 'head']);
  const head = gitIn(dir, ['rev-parse', 'HEAD']);
  return checkRange({ cwd: dir, base, head });
}

const JUSTIFIED_TRAILER = 'Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>';

const cases = [
  // 기존 M-01: 빈 근거 줄 뒤 trailer, 공백만 있는 근거는 면제하지 않는다.
  ['FX-RPL534-M01-EMPTY-JUSTIFICATION', () => {
    const removed = ['assert.equal(result.status, "BLOCKED");'];
    const added = ['assert.equal(result.status, "READY");'];
    assert.equal(analyzeOne('scripts/test-m01-sample.mjs', removed, added, [
      `fix: adjust expectation\n\n테스트 계약 변경 근거:\n${JUSTIFIED_TRAILER}\n`,
    ]).status, 'FAIL');
    assert.equal(analyzeOne('scripts/test-m01-sample.mjs', removed, added, [
      'fix: adjust expectation\n\n테스트 계약 변경 근거:   \n',
    ]).status, 'FAIL');
    assert.equal(analyzeOne('scripts/test-m01-sample.mjs', removed, added, [
      'fix: adjust expectation\n\n테스트 계약 변경 근거: 정책 변경으로 기대 상태가 바뀜\n',
    ]).status, 'PASS_JUSTIFIED');
  }],

  // 기존 R2: 옵션 이름과 값이 다른 줄(단일 hunk 가상 파일)
  ['FX-RPL534-R2-OPTION-NAME-VALUE-SPLIT', () => {
    const result = analyzeOne('scripts/test-r2-split.mjs', [], [
      "test('case g', {",
      '  skip:',
      '    true,',
      '}, () => {',
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],

  // 기존 R2: 블록 주석 뒤 같은 줄의 실행 코드
  ['FX-RPL534-R2-BLOCK-COMMENT-THEN-CODE', () => {
    const result = analyzeOne('scripts/test-r2-block.mjs', ["test('case h', () => {"], [
      "/* 설명 */ test.skip('case h', () => {",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],

  // 기존 R2: *로 시작하는 줄의 skip 옵션
  ['FX-RPL534-R2-STAR-LINE-OPTION', () => {
    const result = analyzeOne('scripts/test-r2-star.mjs', [], [
      "  *cases() { test('case i', { skip: true }, () => {}); }",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],

  // 기존 R2: 문자열 안의 // 뒤의 실행 코드도 원문 그대로 검사한다.
  ['FX-RPL534-R2-SLASH-IN-STRING-KEEPS-CODE', () => {
    const result = analyzeOne('scripts/test-r2-string.mjs', [], [
      "const url = 'http://x'; test('case j', { skip: true }, () => {});",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],

  // 기존 M-02: 한 줄·여러 줄 옵션, only, todo
  ['FX-RPL534-M02-NODE-TEST-OPTIONS', () => {
    assert.equal(hasCode(analyzeOne('scripts/test-m02-skip.mjs', ["test('case a', () => {"], [
      "test('case a', { skip: true }, () => {",
    ]), 'SKIP_OR_ONLY_ADDED'), true, 'skip option');
    assert.equal(hasCode(analyzeOne('scripts/test-m02-skip-reason.mjs', ["test('case b', () => {"], [
      "test('case b', { skip: 'flaky' }, () => {",
    ]), 'SKIP_OR_ONLY_ADDED'), true, 'skip reason');
    assert.equal(hasCode(analyzeOne('scripts/test-m02-todo.mjs', ["test('case c', () => {"], [
      "test('case c', { todo: 'later' }, () => {",
    ]), 'SKIP_OR_ONLY_ADDED'), true, 'todo option');
    assert.equal(hasCode(analyzeOne('scripts/test-m02-only.mjs', ["test('case d', () => {"], [
      "test('case d', { only: true }, () => {",
    ]), 'SKIP_OR_ONLY_ADDED'), true, 'only option');
    assert.equal(hasCode(analyzeOne('scripts/test-m02-multiline.mjs', ["test('case e', () => {"], [
      "test('case e', {", '  skip: true,', '}, () => {',
    ]), 'SKIP_OR_ONLY_ADDED'), true, 'multi-line option');
  }],

  // 기존: skip:false, only:false는 통과한다.
  ['FX-RPL534-M02-FALSE-OPTIONS-PASS', () => {
    const result = analyzeOne('scripts/test-m02-false.mjs', ["test('case f', () => {"], [
      "test('case f', { skip: false, only: false }, () => {",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), false);
  }],

  // R4 정책 변경(Owner 결정): 순수 주석 변경도 검사 대상이다. 근거가 없으면 FAIL.
  ['FX-RPL534-COMMENT-ONLY-WITHOUT-JUSTIFICATION-FAIL', () => {
    const expectation = analyzeOne('scripts/test-m01-comment.mjs', ['// assert.equal(x, 1)'], [
      '// assert.equal(x, 2)',
    ]);
    assert.equal(expectation.status, 'FAIL');
    const skipInComment = analyzeOne('scripts/test-r2-comment.mjs', [], [
      '/* skip: true */',
      "// test.skip('x', () => {})",
    ]);
    assert.equal(skipInComment.status, 'FAIL');
  }],

  // R4 정책 변경(Owner 결정): 같은 주석 변경도 같은 줄 근거가 있으면 PASS_JUSTIFIED.
  ['FX-RPL534-COMMENT-ONLY-WITH-JUSTIFICATION-PASS', () => {
    const message = 'docs: 주석 정정\n\n테스트 계약 변경 근거: 주석 문구만 정정, 실행 코드는 그대로\n';
    const expectation = analyzeOne('scripts/test-m01-comment.mjs', ['// assert.equal(x, 1)'], [
      '// assert.equal(x, 2)',
    ], [message]);
    assert.equal(expectation.status, 'PASS_JUSTIFIED');
    const skipInComment = analyzeOne('scripts/test-r2-comment.mjs', [], [
      '/* skip: true */',
      "// test.skip('x', () => {})",
    ], [message]);
    assert.equal(skipInComment.status, 'PASS_JUSTIFIED');
  }],

  // 기존 M-02: 이름 변경으로 scripts/test-* 밖으로 나가면 FAIL, 안에서의 이름 변경은 PASS.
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
    assert.equal(hasCode(analyzeTestContractChanges(moved, []), 'TEST_FILE_MOVED_OUT'), true);
    const renamedInside = [
      'diff --git a/scripts/test-m02-a.mjs b/scripts/test-m02-b.mjs',
      'similarity index 100%',
      'rename from scripts/test-m02-a.mjs',
      'rename to scripts/test-m02-b.mjs',
    ].join('\n');
    assert.equal(analyzeTestContractChanges(parseUnifiedDiff(renamedInside), []).status, 'PASS');
  }],

  // 기존 유지: 테스트 파일 삭제 탐지.
  ['FX-RPL534-TEST-FILE-DELETE-DETECTED', () => {
    const deleted = [
      'diff --git a/scripts/test-gone.mjs b/scripts/test-gone.mjs',
      'deleted file mode 100644',
      '--- a/scripts/test-gone.mjs',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      "-test('gone', () => {});",
    ].join('\n');
    assert.equal(hasCode(analyzeTestContractChanges(parseUnifiedDiff(deleted), []), 'TEST_FILE_DELETED'), true);
  }],

  // 기존 유지: 테스트 케이스 시작 줄 감소 탐지(실제 파일 원문 수로 비교).
  ['FX-RPL534-TEST-CASE-REMOVED-DETECTED', () => {
    const result = analyzeOne('scripts/test-case-removed.mjs', ["test('a', () => {});"], []);
    assert.equal(hasCode(result, 'TEST_CASE_REMOVED'), true);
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

  // 정규식·CRLF·블록 주석 사례(단일 hunk). 원문 그대로 검사하므로 검출된다.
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
];

// R4 실제 git diff 사례. 실제 파일 원문에서 판정한다.
// 각 사례의 "수정 전" 결과는 scratchpad의 r4-evidence.mjs로 7cf7770에서 확인했다.
const realCases = [
  // R4 D-M01: 정규식 리터럴 안의 // 를 포함한 실행 코드. 원문 기준으로 검출한다.
  ['FX-RPL534-R4-D-M01-REGEX-SLASH-SLASH', () => {
    const result = realRepoCheck('scripts/test-r4-regex.mjs', [
      'const re = 0;',
      "test('case q', () => {});",
    ], [
      "const re = /\\/\\//; test.skip('case q', () => {});",
      "test('case q', () => {});",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  // R4 D-R4-M01: 옵션 이름과 값 사이에 바뀌지 않은 빈 줄이 있어 두 변경이 서로 다른 hunk로 갈라진다.
  ['FX-RPL534-R4-D-R4-M01-SPLIT-BY-UNCHANGED-LINE', () => {
    const result = realRepoCheck('scripts/test-r4-split.mjs', [
      "test('case s', {",
      '  timeout: 5,',
      '',
      '  retries: 2,',
      '}, () => {});',
    ], [
      "test('case s', {",
      '  skip:',
      '',
      '    true,',
      '}, () => {});',
    ]);
    assert.equal(result.status, 'FAIL');
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  // 문맥 간격이 3줄을 넘는 여러 줄 표현(빈 줄 4개).
  ['FX-RPL534-R4-GAP-OVER-THREE-LINES', () => {
    const result = realRepoCheck('scripts/test-r4-gap.mjs', [
      "test('case u', {",
      '  timeout: 5,',
      '',
      '',
      '',
      '',
      '  retries: 2,',
      '}, () => {});',
    ], [
      "test('case u', {",
      '  skip:',
      '',
      '',
      '',
      '',
      '    true,',
      '}, () => {});',
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  // 변경되지 않은 기존 skip은 위반이 아니다.
  ['FX-RPL534-R4-UNCHANGED-EXISTING-SKIP-PASS', () => {
    const result = realRepoCheck('scripts/test-r4-unchanged.mjs', [
      "test.skip('old', () => {});",
      'const a = 1;',
    ], [
      "test.skip('old', () => {});",
      'const a = 2;',
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), false);
  }],
  // 줄 삭제로 실행 표현이 새로 이어진 경우: skip:과 true 사이의 주석 줄을 지운다.
  ['FX-RPL534-R4-DELETE-JOINS-SKIP', () => {
    const result = realRepoCheck('scripts/test-r4-delete.mjs', [
      "test('case t', {",
      '  skip:',
      '  // note',
      '  true,',
      '}, () => {});',
    ], [
      "test('case t', {",
      '  skip:',
      '  true,',
      '}, () => {});',
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  // 첫 hunk에서 블록 주석을 열고 뒤 hunk에 skip 실행 코드가 온다. 원문 기준으로 검출한다.
  ['FX-RPL534-R4-BLOCK-OPEN-IN-FIRST-HUNK-SKIP-IN-NEXT', () => {
    const result = realRepoCheck('scripts/test-r4-blockhunk.mjs', [
      'const a = 1;',
      'const b = 2;',
      'const c = 3;',
    ], [
      '/* 설명 시작',
      'const b = 2;',
      "test.skip('case n', () => {});",
      '*/',
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), true);
  }],
  // 무관한 hunk 사이에 가짜 패턴이 생기지 않는다: 떨어진 두 줄을 이어 붙이지 않는다.
  ['FX-RPL534-R4-UNRELATED-HUNKS-NO-FALSE-POSITIVE', () => {
    const result = realRepoCheck('scripts/test-r4-unrelated.mjs', [
      "const label = 'x';",
      'const other = 2;',
      'const k: number = 1;',
    ], [
      "const label = 'x'; const skip",
      'const other = 2;',
      ": string = 'y';",
    ]);
    assert.equal(result.status, 'PASS');
  }],
];

const failures = [];
const all = [...cases, ...realCases];
for (const [id, run] of all) {
  try {
    run();
    process.stdout.write(`passed: ${id}\n`);
  } catch (error) {
    failures.push(id);
    process.stdout.write(`FAILED: ${id} — ${error.message.split('\n')[0]}\n`);
  }
}
process.stdout.write(`RPL-534 test-contract check cases: ${all.length - failures.length}/${all.length} passed\n`);
if (failures.length > 0) process.exit(1);
