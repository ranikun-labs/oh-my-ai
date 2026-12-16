#!/usr/bin/env node
// RPL-534: PR diff에서 테스트를 숨기는 변경을 찾는다.
//  - 테스트 파일 삭제, 실행 대상 밖으로 이름 변경(rename), 테스트 케이스(test/it/describe) 줄 수 감소
//  - skip/only/todo 추가: test.skip·it.only 형태와 node:test 옵션 객체({ skip, only, todo })
//  - 기대값(assert/expect 줄)만 바뀌고 다른 코드는 없는 변경(휴리스틱)
// 검사는 파일별로 추가·제거된 줄을 한 텍스트로 이어 붙인 뒤 한다. 줄 단위 검사는 옵션 이름과 값이
// 다른 줄에 있는 경우를 놓치므로 쓰지 않는다. 주석은 상태를 따라 보수적으로 지운다(AST는 쓰지 않는다).
//  - 한 줄 주석(//)은 줄 끝까지, 블록 주석(/* */)은 닫는 */까지 지운다. 같은 줄의 나머지 코드는 남긴다.
//  - 문자열(' " `) 안의 // 와 /* 는 주석이 아니다. 판단이 애매하면 코드를 남긴다(오탐은 허용, 미탐은 불허).
// 위반이 있어도 PR 커밋 본문에 "테스트 계약 변경 근거: <사유>" 줄이 있으면 통과한다.
// 근거 줄은 같은 줄에 사유가 있어야 인정한다. 근거 줄은 PR 작성자가 직접 쓰므로
// 실수 방지 장치이지 보안 경계가 아니다.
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
// 공백·줄바꿈을 허용해 여러 줄에 걸친 호출도 잡는다. test.skip, test\n.only 등.
const SKIP_OR_ONLY_CALL = /\b(?:describe|it|test|suite)\s*\.\s*(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bt\s*\.\s*skip\s*\(/;
// 옵션 객체: { skip: true }, { skip: 'reason' }, { only: true }, { todo: ... }. 값이 false면 통과.
// 값이 다른 줄에 있어도(skip:\n true) 잡는다. 단축 표기 { skip }, { only }도 잡는다.
const SKIP_OPTION = /\b(?:skip|only|todo)\s*:\s*(?!false\b)\S|\{\s*(?:skip|only|todo)\s*[,}]/;
const CASE_START = /\b(?:test|it|describe)\s*\(/g;
const ASSERT_LIKE = /\b(?:assert|expect|equal|deepEqual|strictEqual|deepStrictEqual|match|ok)\b|===|!==|\.toBe\(|\.toEqual\(/;

function isBlank(line) {
  return line.trim().length === 0;
}

// 주석을 지운다. 문자열 상태를 따라가며, 판단이 애매하면 코드를 남긴다.
// 작은따옴표·큰따옴표 문자열은 줄바꿈에서 끝난다고 본다. 그래서 잘못 열린 문자열이 뒤 줄을 삼키지 않는다.
export function stripComments(text) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\' && i + 1 < text.length) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === quote || (ch === '\n' && quote !== '`')) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end === -1) break;
      i = end + 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') quote = ch;
    out += ch;
    i += 1;
  }
  return out;
}

// (B) 최소 제거: 줄 전체가 // 주석인 줄과, 한 줄 안에서 /* 로 열고 */ 로 닫히는 블록만 지운다.
// 정규식·문자열을 잘못 읽어도 실행 코드를 지우지 않는다. 그래서 (A)가 놓친 것을 잡는 보완책이다.
export function stripMinimal(text) {
  return text
    .split('\n')
    .map(line => (/^\s*\/\//.test(line) ? '' : line.replace(/\/\*(?:(?!\*\/).)*\*\//g, '')))
    .join('\n');
}

function countMatches(text, pattern) {
  return (text.match(pattern) || []).length;
}

// 한 텍스트에서 skip/only/todo 검출 여부.
function detectSkip(text) {
  return SKIP_OR_ONLY_CALL.test(text) || SKIP_OPTION.test(text);
}

// hunk마다 (A)와 (B) 두 방식으로 텍스트를 만든다. hunk 사이에는 상태를 넘기지 않는다.
function hunkVariants(hunk) {
  const added = hunk.added.join('\n');
  const removed = hunk.removed.join('\n');
  return {
    addedA: stripComments(added),
    addedB: stripMinimal(added),
    removedA: stripComments(removed),
    removedB: stripMinimal(removed),
  };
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
    // hunk 단위로 검사한다. 각 hunk는 (A) 상태 기반 제거와 (B) 최소 제거 두 텍스트로 본다.
    // 둘 중 하나라도 걸리면 위반이다. hunk 사이에는 주석·문자열 상태를 넘기지 않는다.
    const variants = file.hunks.map(hunkVariants);
    if (variants.some(v => detectSkip(v.addedA) || detectSkip(v.addedB))) {
      violations.push({ path: file.path, code: 'SKIP_OR_ONLY_ADDED', detail: 'skip/only/todo 추가' });
    }
    for (const key of ['A', 'B']) {
      const removedCases = variants.reduce((sum, v) => sum + countMatches(v[`removed${key}`], CASE_START), 0);
      const addedCases = variants.reduce((sum, v) => sum + countMatches(v[`added${key}`], CASE_START), 0);
      if (removedCases > addedCases) {
        violations.push({
          path: file.path,
          code: 'TEST_CASE_REMOVED',
          detail: `테스트 케이스 시작 줄 ${removedCases - addedCases}개 감소`,
        });
        break;
      }
    }
    const removedLines = variants.flatMap(v => v.removedA.split('\n')).filter(line => !isBlank(line));
    const addedLines = variants.flatMap(v => v.addedA.split('\n')).filter(line => !isBlank(line));
    if (removedLines.length > 0
        && removedLines.every(line => ASSERT_LIKE.test(line))
        && addedLines.every(line => ASSERT_LIKE.test(line))) {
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
  let currentHunk = null;
  let inHunk = false;
  for (const line of text.split('\n')) {
    const header = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (header) {
      current = { path: header[2], oldPath: header[1], status: 'modified', removed: [], added: [], hunks: [] };
      files.push(current);
      currentHunk = null;
      inHunk = false;
      continue;
    }
    if (!current) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
      currentHunk = { removed: [], added: [] };
      current.hunks.push(currentHunk);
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
    if (line.startsWith('+')) {
      current.added.push(line.slice(1));
      currentHunk.added.push(line.slice(1));
    } else if (line.startsWith('-')) {
      current.removed.push(line.slice(1));
      currentHunk.removed.push(line.slice(1));
    }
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
