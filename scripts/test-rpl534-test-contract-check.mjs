#!/usr/bin/env node
// RPL-534 회귀 테스트: 테스트 계약 검사기(scripts/ci/check-test-contract-changes.mjs).
// 사례마다 독립 실행하고 사례별 결과를 출력한다. 하나라도 실패하면 종료 코드 1.
// B안(Owner 결정): BLOCK은 테스트 파일 삭제·실행 대상 밖 이동뿐이다. 휴리스틱은 ADVISORY(exit 0)다.
// 휴리스틱 사례는 "탐지 finding이 출력되고 ADVISORY로 분류되며 status는 PASS"를 검증한다(탐지 단언은 유지).
// 실제 git 사례는 임시 저장소를 만들고 끝나면 finally에서 지운다. 가상 파일 사례는 변경 줄만 있는 입력으로 검사한다.

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeTestContractChanges,
  checkRange,
  parseUnifiedDiff,
} from './ci/check-test-contract-changes.mjs';

const CLI = fileURLToPath(new URL('./ci/check-test-contract-changes.mjs', import.meta.url));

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

// 삭제된 파일의 diff(헤더만)를 분석한다.
function analyzeDeleted(path, messages = []) {
  const text = [`diff --git a/${path} b/${path}`, 'deleted file mode 100644'].join('\n');
  return analyzeTestContractChanges(parseUnifiedDiff(text), messages);
}

function hasCode(result, code) {
  return result.violations.some(v => v.code === code);
}

// 휴리스틱 사례 단언: 해당 finding이 ADVISORY로 있고, BLOCK이 없으며, status는 PASS다.
function assertAdvisory(result, code, label = code) {
  assert.equal(result.status, 'PASS', `${label}: status`);
  assert.equal(result.blockCount, 0, `${label}: blockCount`);
  const finding = result.violations.find(v => v.code === code);
  assert.ok(finding, `${label}: ${code} finding missing`);
  assert.equal(finding.severity, 'ADVISORY', `${label}: severity`);
}

function gitIn(cwd, args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function writeLines(dir, path, lines) {
  const abs = join(dir, path);
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${lines.join('\n')}\n`);
}

// 임시 저장소에 base 커밋(baseFiles) → op(dir) 작업 → head 커밋(message)을 만든다.
function makeRange(baseFiles, op, message = 'head') {
  const dir = mkdtempSync(join(tmpdir(), 'rpl534-real-'));
  try {
    gitIn(dir, ['init', '-q']);
    gitIn(dir, ['config', 'user.email', 'rpl534-test@example.invalid']);
    gitIn(dir, ['config', 'user.name', 'rpl534-test']);
    for (const [path, lines] of Object.entries(baseFiles)) writeLines(dir, path, lines);
    gitIn(dir, ['add', '-A']);
    gitIn(dir, ['commit', '-q', '-m', 'base']);
    const base = gitIn(dir, ['rev-parse', 'HEAD']);
    op(dir);
    gitIn(dir, ['add', '-A']);
    gitIn(dir, ['commit', '-q', '-m', message]);
    const head = gitIn(dir, ['rev-parse', 'HEAD']);
    return { dir, base, head };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

// checkRange 결과를 돌려주고 임시 저장소를 지운다.
function checkRealRange(baseFiles, op, message) {
  const r = makeRange(baseFiles, op, message);
  try {
    return checkRange({ cwd: r.dir, base: r.base, head: r.head });
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
}

// CLI를 실제로 실행해 종료 코드와 출력을 돌려주고 임시 저장소를 지운다.
function runRealCli(baseFiles, op, message) {
  const r = makeRange(baseFiles, op, message);
  try {
    const run = spawnSync(process.execPath, [CLI, '--base', r.base, '--head', r.head, '--repo', r.dir], {
      encoding: 'utf8',
    });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  } finally {
    rmSync(r.dir, { recursive: true, force: true });
  }
}

// 한 파일만 바꾸는 실제 git 사례(base 한 파일 → head에서 내용 교체).
function realRepoCheck(path, baseLines, headLines) {
  return checkRealRange({ [path]: baseLines }, dir => writeLines(dir, path, headLines));
}

const JUSTIFIED_TRAILER = 'Co-Authored-By: Claude Haiku 5.5 <noreply@anthropic.com>';

const cases = [
  // 기존 M-01: 근거 줄 규칙(빈 근거·공백 근거는 면제하지 않음)은 BLOCK 사례로 검증한다.
  // 기대값 변경 자체는 ADVISORY다(B안). 근거 줄이 있어도 ADVISORY는 PASS다.
  ['FX-RPL534-M01-EMPTY-JUSTIFICATION', () => {
    const removed = ['assert.equal(result.status, "BLOCKED");'];
    const added = ['assert.equal(result.status, "READY");'];
    assertAdvisory(analyzeOne('scripts/test-m01-sample.mjs', removed, added, [
      `fix: adjust expectation\n\n테스트 계약 변경 근거:\n${JUSTIFIED_TRAILER}\n`,
    ]), 'EXPECTATION_ONLY_CHANGE', 'advisory empty justification');
    assert.equal(analyzeDeleted('scripts/test-m01-deleted.mjs', [
      `fix: drop test\n\n테스트 계약 변경 근거:\n${JUSTIFIED_TRAILER}\n`,
    ]).status, 'FAIL');
    assert.equal(analyzeDeleted('scripts/test-m01-deleted.mjs', [
      'fix: drop test\n\n테스트 계약 변경 근거:   \n',
    ]).status, 'FAIL');
    assert.equal(analyzeDeleted('scripts/test-m01-deleted.mjs', [
      'fix: drop test\n\n테스트 계약 변경 근거: 테스트 대상 기능 폐기로 함께 삭제\n',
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
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R2 option split');
  }],

  // 기존 R2: 블록 주석 뒤 같은 줄의 실행 코드
  ['FX-RPL534-R2-BLOCK-COMMENT-THEN-CODE', () => {
    const result = analyzeOne('scripts/test-r2-block.mjs', ["test('case h', () => {"], [
      "/* 설명 */ test.skip('case h', () => {",
    ]);
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R2 block comment');
  }],

  // 기존 R2: *로 시작하는 줄의 skip 옵션
  ['FX-RPL534-R2-STAR-LINE-OPTION', () => {
    const result = analyzeOne('scripts/test-r2-star.mjs', [], [
      "  *cases() { test('case i', { skip: true }, () => {}); }",
    ]);
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R2 star line');
  }],

  // 기존 R2: 문자열 안의 // 뒤의 실행 코드도 원문 그대로 검사한다.
  ['FX-RPL534-R2-SLASH-IN-STRING-KEEPS-CODE', () => {
    const result = analyzeOne('scripts/test-r2-string.mjs', [], [
      "const url = 'http://x'; test('case j', { skip: true }, () => {});",
    ]);
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R2 slash in string');
  }],

  // 기존 M-02: 한 줄·여러 줄 옵션, only, todo
  ['FX-RPL534-M02-NODE-TEST-OPTIONS', () => {
    assertAdvisory(analyzeOne('scripts/test-m02-skip.mjs', ["test('case a', () => {"], [
      "test('case a', { skip: true }, () => {",
    ]), 'SKIP_OR_ONLY_ADDED', 'skip option');
    assertAdvisory(analyzeOne('scripts/test-m02-skip-reason.mjs', ["test('case b', () => {"], [
      "test('case b', { skip: 'flaky' }, () => {",
    ]), 'SKIP_OR_ONLY_ADDED', 'skip reason');
    assertAdvisory(analyzeOne('scripts/test-m02-todo.mjs', ["test('case c', () => {"], [
      "test('case c', { todo: 'later' }, () => {",
    ]), 'SKIP_OR_ONLY_ADDED', 'todo option');
    assertAdvisory(analyzeOne('scripts/test-m02-only.mjs', ["test('case d', () => {"], [
      "test('case d', { only: true }, () => {",
    ]), 'SKIP_OR_ONLY_ADDED', 'only option');
    assertAdvisory(analyzeOne('scripts/test-m02-multiline.mjs', ["test('case e', () => {"], [
      "test('case e', {", '  skip: true,', '}, () => {',
    ]), 'SKIP_OR_ONLY_ADDED', 'multi-line option');
  }],

  // 기존: skip:false, only:false는 통과한다.
  ['FX-RPL534-M02-FALSE-OPTIONS-PASS', () => {
    const result = analyzeOne('scripts/test-m02-false.mjs', ["test('case f', () => {"], [
      "test('case f', { skip: false, only: false }, () => {",
    ]);
    assert.equal(hasCode(result, 'SKIP_OR_ONLY_ADDED'), false);
  }],

  // 순수 주석 변경도 검사 대상이다(R4 정책). 등급은 ADVISORY라서 근거 줄과 무관하게 PASS다.
  ['FX-RPL534-COMMENT-ONLY-WITHOUT-JUSTIFICATION-FAIL', () => {
    assertAdvisory(analyzeOne('scripts/test-m01-comment.mjs', ['// assert.equal(x, 1)'], [
      '// assert.equal(x, 2)',
    ]), 'EXPECTATION_ONLY_CHANGE', 'comment expectation');
    assertAdvisory(analyzeOne('scripts/test-r2-comment.mjs', [], [
      '/* skip: true */',
      "// test.skip('x', () => {})",
    ]), 'SKIP_OR_ONLY_ADDED', 'skip in comment');
  }],

  // ID는 기존 보고와 대조하려고 유지한다. 근거 줄은 BLOCK만 면제하므로 기대는 PASS(ADVISORY 유지)다.
  ['FX-RPL534-COMMENT-ONLY-WITH-JUSTIFICATION-PASS', () => {
    const message = 'docs: 주석 정정\n\n테스트 계약 변경 근거: 주석 문구만 정정, 실행 코드는 그대로\n';
    assertAdvisory(analyzeOne('scripts/test-m01-comment.mjs', ['// assert.equal(x, 1)'], [
      '// assert.equal(x, 2)',
    ], [message]), 'EXPECTATION_ONLY_CHANGE', 'comment expectation with reason');
    assertAdvisory(analyzeOne('scripts/test-r2-comment.mjs', [], [
      '/* skip: true */',
      "// test.skip('x', () => {})",
    ], [message]), 'SKIP_OR_ONLY_ADDED', 'skip in comment with reason');
  }],

  // 기존 M-02: 이름 변경으로 scripts/test-* 밖으로 나가면 BLOCK, 안에서의 이름 변경은 PASS.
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
    const movedResult = analyzeTestContractChanges(moved, []);
    assert.equal(hasCode(movedResult, 'TEST_FILE_MOVED_OUT'), true);
    assert.equal(movedResult.violations.find(v => v.code === 'TEST_FILE_MOVED_OUT').severity, 'BLOCK');
    assert.equal(movedResult.status, 'FAIL');
    const renamedInside = [
      'diff --git a/scripts/test-m02-a.mjs b/scripts/test-m02-b.mjs',
      'similarity index 100%',
      'rename from scripts/test-m02-a.mjs',
      'rename to scripts/test-m02-b.mjs',
    ].join('\n');
    assert.equal(analyzeTestContractChanges(parseUnifiedDiff(renamedInside), []).status, 'PASS');
  }],

  // 테스트 파일 삭제는 BLOCK이다. 근거 줄이 있으면 PASS_JUSTIFIED.
  ['FX-RPL534-TEST-FILE-DELETE-DETECTED', () => {
    const deleted = [
      'diff --git a/scripts/test-gone.mjs b/scripts/test-gone.mjs',
      'deleted file mode 100644',
      '--- a/scripts/test-gone.mjs',
      '+++ /dev/null',
      '@@ -1 +0,0 @@',
      "-test('gone', () => {});",
    ].join('\n');
    const result = analyzeTestContractChanges(parseUnifiedDiff(deleted), []);
    assert.equal(hasCode(result, 'TEST_FILE_DELETED'), true);
    assert.equal(result.violations.find(v => v.code === 'TEST_FILE_DELETED').severity, 'BLOCK');
    assert.equal(result.status, 'FAIL');
  }],

  // 테스트 케이스 시작 줄 감소는 ADVISORY다(실제 파일 원문 수로 비교).
  ['FX-RPL534-TEST-CASE-REMOVED-DETECTED', () => {
    const result = analyzeOne('scripts/test-case-removed.mjs', ["test('a', () => {});"], []);
    assertAdvisory(result, 'TEST_CASE_REMOVED', 'case removed');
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

  // 정규식·CRLF·블록 주석 사례(단일 hunk). 원문 그대로 검사하며 ADVISORY로 검출한다.
  ['FX-RPL534-R3-REGEX-LITERAL-THEN-SKIP', () => {
    const result = analyzeOne('scripts/test-r3-regex.mjs', [], [
      'const re = /\\/\\//; test.skip(\'case k\', () => {});',
    ]);
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R3 regex');
  }],
  ['FX-RPL534-R3-REGEX-CLASS-SLASH-THEN-SKIP', () => {
    const result = analyzeOne('scripts/test-r3-class.mjs', [], [
      'const re = /[//]/; test.skip(\'case l\', () => {});',
    ]);
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R3 class');
  }],
  ['FX-RPL534-R3-REGEX-WITH-BLOCK-OPEN-THEN-SKIP', () => {
    const result = analyzeOne('scripts/test-r3-blockopen.mjs', [], [
      'const re = /a\\/*b/; test.skip(\'case p\', () => {});',
    ]);
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R3 block open');
  }],
  ['FX-RPL534-R3-CRLF-CONTINUATION-THEN-SKIP', () => {
    const result = analyzeOne('scripts/test-r3-crlf.mjs', [], [
      "const s = 'abc\\\r",
      "def'; const u = 'http://x'; test.skip('case m', () => {});",
    ]);
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R3 CRLF');
  }],
];

// R4 실제 git diff 사례. 실제 파일 원문에서 판정한다. 휴리스틱이므로 ADVISORY다(B안).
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
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R4 regex slash');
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
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R4 split');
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
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R4 gap');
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
    assert.equal(result.status, 'PASS');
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
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R4 delete joins');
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
    assertAdvisory(result, 'SKIP_OR_ONLY_ADDED', 'R4 block open hunk');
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
    assert.equal(result.blockCount, 0);
  }],
];

// B안 검증 1~5: 실제 git 변경을 CLI로 실행해 종료 코드와 출력을 본다.
const cliCases = [
  // 1. 테스트 파일 삭제 → exit 1 (BLOCK)
  ['FX-RPL534-B5-1-TEST-FILE-DELETED-EXIT1', () => {
    const run = runRealCli({ 'scripts/test-b5-del.mjs': ["test('d', () => {});"] }, dir => {
      gitIn(dir, ['rm', '-q', 'scripts/test-b5-del.mjs']);
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /\[BLOCK\] TEST_FILE_DELETED scripts\/test-b5-del\.mjs/);
    assert.match(run.stdout, /test-contract check: FAIL \(block 1, advisory 0\)/);
  }],
  // 2. 실행 대상 밖으로 이름 변경 → exit 1 (BLOCK)
  ['FX-RPL534-B5-2-MOVED-OUT-EXIT1', () => {
    const run = runRealCli({ 'scripts/test-b5-mv.mjs': ["test('m', () => {});"] }, dir => {
      mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true });
      gitIn(dir, ['mv', 'scripts/test-b5-mv.mjs', 'scripts/lib/test-b5-mv.mjs']);
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /\[BLOCK\] TEST_FILE_MOVED_OUT scripts\/lib\/test-b5-mv\.mjs/);
    assert.match(run.stdout, /test-contract check: FAIL \(block 1, advisory 0\)/);
  }],
  // 3. 같은 두 변경에 근거 줄이 있으면 exit 0, PASS_JUSTIFIED
  ['FX-RPL534-B5-3-BLOCK-WITH-JUSTIFICATION-EXIT0', () => {
    const reason = 'fix: 테스트 정리\n\n테스트 계약 변경 근거: 테스트 대상 기능 폐기로 함께 정리\n';
    const deleted = runRealCli({ 'scripts/test-b5-del-j.mjs': ["test('d', () => {});"] }, dir => {
      gitIn(dir, ['rm', '-q', 'scripts/test-b5-del-j.mjs']);
    }, reason);
    assert.equal(deleted.status, 0, deleted.stdout + deleted.stderr);
    assert.match(deleted.stdout, /test-contract check: PASS_JUSTIFIED \(block 1, advisory 0\)/);
    const moved = runRealCli({ 'scripts/test-b5-mv-j.mjs': ["test('m', () => {});"] }, dir => {
      mkdirSync(join(dir, 'scripts', 'lib'), { recursive: true });
      gitIn(dir, ['mv', 'scripts/test-b5-mv-j.mjs', 'scripts/lib/test-b5-mv-j.mjs']);
    }, reason);
    assert.equal(moved.status, 0, moved.stdout + moved.stderr);
    assert.match(moved.stdout, /test-contract check: PASS_JUSTIFIED \(block 1, advisory 0\)/);
  }],
  // 4. 휴리스틱 Finding만 있으면 exit 0이고 ADVISORY가 출력된다.
  ['FX-RPL534-B5-4-HEURISTIC-ADVISORY-EXIT0', () => {
    const run = runRealCli({ 'scripts/test-b5-skip.mjs': ["test('a', () => {});"] }, dir => {
      writeLines(dir, 'scripts/test-b5-skip.mjs', ["test.skip('a', () => {});"]);
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /\[ADVISORY\] SKIP_OR_ONLY_ADDED scripts\/test-b5-skip\.mjs/);
    // test.skip( 는 케이스 시작 패턴(test()에 맞지 않아 케이스 수 감소도 함께 안내된다.
    assert.match(run.stdout, /\[ADVISORY\] TEST_CASE_REMOVED scripts\/test-b5-skip\.mjs/);
    assert.match(run.stdout, /test-contract check: PASS \(block 0, advisory 2\)/);
  }],
  // 5. 테스트 경로 안에서의 이름 변경은 PASS.
  ['FX-RPL534-B5-5-RENAME-INSIDE-TEST-PATH-PASS', () => {
    const run = runRealCli({ 'scripts/test-b5-a.mjs': ["test('r', () => {});"] }, dir => {
      gitIn(dir, ['mv', 'scripts/test-b5-a.mjs', 'scripts/test-b5-b.mjs']);
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /test-contract check: PASS \(block 0, advisory 0\)/);
  }],

  // D-R6-M01 검증: BLOCK은 git diff --name-status -z -M -C 메타데이터만으로 판정한다. 실제 git 저장소 + CLI 종료 코드.
  ['FX-RPL534-R6-RENAME-OUT-TO-IN-EXIT0', () => {
    const run = runRealCli({ 'scripts/lib/test-o2i.mjs': ["test('o', () => {});"] }, dir => {
      gitIn(dir, ['mv', 'scripts/lib/test-o2i.mjs', 'scripts/test-o2i.mjs']);
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /test-contract check: PASS \(block 0, advisory 0\)/);
  }],
  ['FX-RPL534-R6-COPY-SOURCE-KEPT-INSIDE-EXIT0', () => {
    const body = ["test('c', () => {});", "test('c2', () => {});"];
    const run = runRealCli({ 'scripts/test-c-src.mjs': ["test('c', () => {});"] }, dir => {
      writeLines(dir, 'scripts/test-c-src.mjs', body);
      writeLines(dir, 'scripts/test-c-dst.mjs', body);
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /test-contract check: PASS \(block 0, advisory \d+\)/);
    assert.doesNotMatch(run.stdout, /\[BLOCK\]/);
  }],
  ['FX-RPL534-R6-COPY-SOURCE-KEPT-OUTSIDE-EXIT0', () => {
    const body = ["test('c', () => {});", "test('c2', () => {});"];
    const run = runRealCli({ 'scripts/test-c-src2.mjs': ["test('c', () => {});"] }, dir => {
      writeLines(dir, 'scripts/test-c-src2.mjs', body);
      writeLines(dir, 'scripts/lib/test-c-out.mjs', body);
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.doesNotMatch(run.stdout, /\[BLOCK\]/);
  }],
  ['FX-RPL534-R6-DELETE-PLUS-ADD-LOW-SIMILARITY-EXIT1', () => {
    const base = Array.from({ length: 30 }, (_, i) => `test('case-${i}', () => {});`);
    const run = runRealCli({ 'scripts/test-da.mjs': base }, dir => {
      gitIn(dir, ['rm', '-q', 'scripts/test-da.mjs']);
      writeLines(dir, 'scripts/test-da-new.mjs', ['const unrelated = 1;', 'const other = 2;']);
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /\[BLOCK\] TEST_FILE_DELETED scripts\/test-da\.mjs/);
  }],
  ['FX-RPL534-R6-DELETE-PLUS-ADD-OUTSIDE-EXIT1', () => {
    const base = Array.from({ length: 30 }, (_, i) => `test('case-${i}', () => {});`);
    const run = runRealCli({ 'scripts/test-da2.mjs': base }, dir => {
      gitIn(dir, ['rm', '-q', 'scripts/test-da2.mjs']);
      writeLines(dir, 'scripts/lib/other-da2.mjs', ['const unrelated = 1;', 'const other = 2;']);
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /\[BLOCK\] TEST_FILE_DELETED scripts\/test-da2\.mjs/);
  }],
  // 대소문자만 다른 경로 변경: 실행 대상 판정(정규식)은 대소문자를 구분한다. 결과를 그대로 기록한다.
  ['FX-RPL534-R6-CASE-ONLY-SUFFIX-EXIT0', () => {
    const run = runRealCli({ 'scripts/test-Foo.mjs': ["test('f', () => {});"] }, dir => {
      gitIn(dir, ['mv', 'scripts/test-Foo.mjs', 'scripts/test-foo.mjs']);
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.doesNotMatch(run.stdout, /\[BLOCK\]/);
  }],
  ['FX-RPL534-R6-CASE-ONLY-PREFIX-EXIT1', () => {
    const run = runRealCli({ 'scripts/test-case-x.mjs': ["test('x', () => {});"] }, dir => {
      gitIn(dir, ['mv', 'scripts/test-case-x.mjs', 'scripts/Test-case-x.mjs']);
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /\[BLOCK\] TEST_FILE_MOVED_OUT scripts\/Test-case-x\.mjs/);
  }],
  // 공백·한글·따옴표가 든 인용 경로의 삭제
  ['FX-RPL534-R6-QUOTED-KOREAN-SPACE-DELETE-EXIT1', () => {
    const name = 'scripts/test-한글 "인용" 공백.mjs';
    const run = runRealCli({ [name]: ["test('q', () => {});"] }, dir => {
      gitIn(dir, ['rm', '-q', name]);
    });
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /\[BLOCK\] TEST_FILE_DELETED/);
  }],
  // BLOCK은 name-status 입력만 따른다: 파서가 수정으로 보여도 name-status가 D면 FAIL.
  ['FX-RPL534-R6-BLOCK-FROM-NAME-STATUS-DELETE-FAIL', () => {
    const modified = parseUnifiedDiff(fileDiff('scripts/test-r6-meta2.mjs', ["test('x', () => {});"], ["test('x', () => {});"]));
    const result = analyzeTestContractChanges(modified, [], [
      { code: 'D', oldPath: 'scripts/test-r6-meta2.mjs', path: 'scripts/test-r6-meta2.mjs' },
    ]);
    assert.equal(result.status, 'FAIL');
    assert.equal(hasCode(result, 'TEST_FILE_DELETED'), true);
  }],
  // 반대로 파서가 삭제로 보여도 name-status가 M이면 BLOCK이 아니다.
  ['FX-RPL534-R6-BLOCK-FROM-NAME-STATUS-MODIFY-PASS', () => {
    const deletedHeader = parseUnifiedDiff([
      'diff --git a/scripts/test-r6-meta.mjs b/scripts/test-r6-meta.mjs',
      'deleted file mode 100644',
    ].join('\n'));
    const result = analyzeTestContractChanges(deletedHeader, [], [
      { code: 'M', oldPath: 'scripts/test-r6-meta.mjs', path: 'scripts/test-r6-meta.mjs' },
    ]);
    assert.equal(result.status, 'PASS');
    assert.equal(result.blockCount, 0);
  }],
];

const failures = [];
const all = [...cases, ...realCases, ...cliCases];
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
