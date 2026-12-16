#!/usr/bin/env node
// RPL-534: PR diff에서 테스트를 숨기는 변경을 찾는다.
//  - 테스트 파일 삭제, 실행 대상 밖으로 이름 변경(rename), 테스트 케이스(test/it/describe) 줄 수 감소
//  - skip/only/todo 추가 (describe.skip·it.only 형태와 node:test 옵션 객체 { skip, todo, only } 모두)
//  - 기대값(assert/expect 줄)만 바뀌고 다른 코드는 없는 변경(휴리스틱)
// 주석 줄만 바뀐 변경은 검사 대상에서 뺀다.
// 위반이 있어도 PR 커밋 본문에 "테스트 계약 변경 근거: <사유>" 줄이 있으면 통과한다.
// 근거 줄은 같은 줄에 사유가 있어야 인정한다(뒤따르는 trailer 줄로는 면제되지 않는다).
// 근거 줄은 PR 작성자가 직접 쓰므로 실수 방지 장치이지 보안 경계가 아니다.
//
// 사용법: node scripts/ci/check-test-contract-changes.mjs --base <sha> --head <sha>
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

// git 호출은 실행 위치(cwd)에 기대지 않고 이 스크립트가 속한 저장소 루트에서 한다.
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const TEST_PATH = /^scripts\/test-.+\.(mjs|cjs|sh)$|\.(test|spec)\.[cm]?[jt]sx?$/;
// [ \t]*: 줄바꿈을 넘지 않는다. 빈 근거 줄 뒤의 trailer가 면제 사유가 되지 않게 한다.
export const JUSTIFICATION = /^테스트 계약 변경 근거:[ \t]*\S/m;
const SKIP_OR_ONLY = /\b(?:describe|it|test|suite)\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bt\.skip\s*\(/;
// node:test 옵션 객체: { skip: true }, { skip: 'reason' }, { todo: ... }, { only: true }. 값이 false면 통과.
const SKIP_OPTION = /\b(?:skip|todo|only)\s*:\s*(?!false\b)\S/;
const CASE_START = /\b(?:test|it|describe)\s*\(/;
const ASSERT_LIKE = /\b(?:assert|expect|equal|deepEqual|strictEqual|deepStrictEqual|match|ok)\b|===|!==|\.toBe\(|\.toEqual\(/;

function isBlank(line) {
  return line.trim().length === 0;
}

// 주석 줄(한 줄 주석, 블록 주석 시작·내부 줄)은 검사 대상이 아니다.
function isCodeLine(line) {
  return !isBlank(line) && !/^\s*(?:\/\/|\/\*|\*)/.test(line);
}

// files: [{ path, oldPath, status: 'added'|'deleted'|'modified'|'renamed', removed: string[], added: string[] }]
// commitMessages: string[] (PR 범위의 커밋 전체 메시지)
export function analyzeTestContractChanges(files, commitMessages = []) {
  const violations = [];
  for (const file of files) {
    const movedOut = file.oldPath && file.oldPath !== file.path
      && TEST_PATH.test(file.oldPath) && !TEST_PATH.test(file.path);
    if (movedOut) {
      violations.push({
        path: file.path,
        code: 'TEST_FILE_MOVED_OUT',
        detail: `${file.oldPath} → ${file.path}: 실행 대상(scripts/test-*) 밖으로 이동`,
      });
      continue;
    }
    if (!TEST_PATH.test(file.path)) continue;
    if (file.status === 'deleted') {
      violations.push({ path: file.path, code: 'TEST_FILE_DELETED', detail: '테스트 파일 삭제' });
      continue;
    }
    const removedCode = file.removed.filter(isCodeLine);
    const addedCode = file.added.filter(isCodeLine);
    const addedSkip = addedCode.filter(line => SKIP_OR_ONLY.test(line) || SKIP_OPTION.test(line));
    if (addedSkip.length > 0) {
      violations.push({ path: file.path, code: 'SKIP_OR_ONLY_ADDED', detail: `skip/only/todo 추가 ${addedSkip.length}줄` });
    }
    const removedCases = removedCode.filter(line => CASE_START.test(line)).length;
    const addedCases = addedCode.filter(line => CASE_START.test(line)).length;
    if (removedCases > addedCases) {
      violations.push({
        path: file.path,
        code: 'TEST_CASE_REMOVED',
        detail: `테스트 케이스 시작 줄 ${removedCases - addedCases}개 감소`,
      });
    }
    if (removedCode.length > 0
        && removedCode.every(line => ASSERT_LIKE.test(line))
        && addedCode.every(line => ASSERT_LIKE.test(line))) {
      violations.push({ path: file.path, code: 'EXPECTATION_ONLY_CHANGE', detail: '기대값 줄만 변경' });
    }
  }
  const justified = commitMessages.some(message => JUSTIFICATION.test(message));
  if (violations.length === 0) return { status: 'PASS', violations, justified };
  return { status: justified ? 'PASS_JUSTIFIED' : 'FAIL', violations, justified };
}

// `git diff -M --unified=0` 출력을 파일별 added/removed 줄로 나눈다.
// hunk(@@) 안의 모든 +/- 줄은 내용이다. "--"나 "++"로 시작하는 내용 줄도 헤더로 오인하지 않는다.
export function parseUnifiedDiff(text) {
  const files = [];
  let current = null;
  let inHunk = false;
  for (const line of text.split('\n')) {
    const header = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (header) {
      current = { path: header[2], oldPath: header[1], status: 'modified', removed: [], added: [] };
      files.push(current);
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('new file mode')) current.status = 'added';
      else if (line.startsWith('deleted file mode')) current.status = 'deleted';
      else if (line.startsWith('rename from ')) current.oldPath = line.slice('rename from '.length);
      else if (line.startsWith('rename to ')) {
        current.path = line.slice('rename to '.length);
        current.status = 'renamed';
      }
      continue;
    }
    if (line.startsWith('+')) current.added.push(line.slice(1));
    else if (line.startsWith('-')) current.removed.push(line.slice(1));
  }
  return files;
}

function git(args) {
  const result = spawnSync('git', args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || '').trim()}`);
  }
  return result.stdout;
}

function parseArgs(argv) {
  const opts = { base: null, head: 'HEAD' };
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--base') opts.base = argv[i + 1];
    else if (argv[i] === '--head') opts.head = argv[i + 1];
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!opts.base) throw new Error('--base <sha> is required');
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  // -M: 이름 변경을 명시적으로 탐지한다. 이전 경로가 테스트 파일이었는지 확인하기 위해 필요하다.
  const diff = git(['diff', '-M', '--unified=0', '--no-color', `${opts.base}...${opts.head}`]);
  const messages = git(['log', '--format=%B%x00', `${opts.base}..${opts.head}`]).split('\0');
  const result = analyzeTestContractChanges(parseUnifiedDiff(diff), messages);
  for (const v of result.violations) {
    console.log(`[${v.code}] ${v.path}: ${v.detail}`);
  }
  if (result.status === 'FAIL') {
    console.error(
      '::error::테스트 계약 변경이 감지됐다. 커밋 본문에 "테스트 계약 변경 근거: <사유>" 줄을 같은 줄 사유와 함께 추가하거나 변경을 되돌려라.',
    );
    process.exit(1);
  }
  console.log(`test-contract check: ${result.status} (${result.violations.length} finding(s))`);
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  return resolve(process.argv[1]) === fileURLToPath(import.meta.url);
})();
if (isDirectRun) {
  try {
    main();
  } catch (error) {
    console.error(`::error::${error.message}`);
    process.exit(2);
  }
}
