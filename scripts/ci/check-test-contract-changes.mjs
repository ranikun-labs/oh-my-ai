#!/usr/bin/env node
// RPL-534: PR diff에서 테스트를 숨기는 변경을 찾는다.
//  - 테스트 파일 삭제, 테스트 케이스(test/it/describe) 줄 수 감소
//  - skip/only/xit 추가
//  - 기대값(assert/expect 줄)만 바뀌고 다른 코드는 없는 변경(휴리스틱)
// 위반이 있어도 PR 커밋 본문에 "테스트 계약 변경 근거: <사유>" 줄이 있으면 통과한다.
// 근거 줄은 PR 작성자가 직접 쓰므로 실수 방지 장치이지 보안 경계가 아니다.
//
// 사용법: node scripts/ci/check-test-contract-changes.mjs --base <sha> --head <sha>
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

export const TEST_PATH = /^scripts\/test-.+\.(mjs|cjs|sh)$|\.(test|spec)\.[cm]?[jt]sx?$/;
export const JUSTIFICATION = /^테스트 계약 변경 근거:\s*\S/m;
const SKIP_OR_ONLY = /\b(?:describe|it|test|suite)\.(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bt\.skip\s*\(/;
const CASE_START = /\b(?:test|it|describe)\s*\(/;
const ASSERT_LIKE = /\b(?:assert|expect|equal|deepEqual|strictEqual|deepStrictEqual|match|ok)\b|===|!==|\.toBe\(|\.toEqual\(/;

function isBlank(line) {
  return line.trim().length === 0;
}

// files: [{ path, status: 'added'|'deleted'|'modified', removed: string[], added: string[] }]
// commitMessages: string[] (PR 범위의 커밋 전체 메시지)
export function analyzeTestContractChanges(files, commitMessages = []) {
  const violations = [];
  for (const file of files) {
    if (!TEST_PATH.test(file.path)) continue;
    if (file.status === 'deleted') {
      violations.push({ path: file.path, code: 'TEST_FILE_DELETED', detail: '테스트 파일 삭제' });
      continue;
    }
    const addedSkip = file.added.filter(line => SKIP_OR_ONLY.test(line));
    if (addedSkip.length > 0) {
      violations.push({ path: file.path, code: 'SKIP_OR_ONLY_ADDED', detail: `skip/only 추가 ${addedSkip.length}줄` });
    }
    const removedCases = file.removed.filter(line => CASE_START.test(line)).length;
    const addedCases = file.added.filter(line => CASE_START.test(line)).length;
    if (removedCases > addedCases) {
      violations.push({
        path: file.path,
        code: 'TEST_CASE_REMOVED',
        detail: `테스트 케이스 시작 줄 ${removedCases - addedCases}개 감소`,
      });
    }
    const removedCode = file.removed.filter(line => !isBlank(line));
    const addedCode = file.added.filter(line => !isBlank(line));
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

// `git diff --unified=0` 출력을 파일별 added/removed 줄로 나눈다.
export function parseUnifiedDiff(text) {
  const files = [];
  let current = null;
  for (const line of text.split('\n')) {
    const header = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (header) {
      current = { path: header[2], status: 'modified', removed: [], added: [] };
      files.push(current);
      continue;
    }
    if (!current) continue;
    if (line.startsWith('new file mode')) current.status = 'added';
    else if (line.startsWith('deleted file mode')) current.status = 'deleted';
    else if (line.startsWith('+++') || line.startsWith('---')) continue;
    else if (line.startsWith('+')) current.added.push(line.slice(1));
    else if (line.startsWith('-')) current.removed.push(line.slice(1));
  }
  return files;
}

function git(args) {
  const result = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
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
  const diff = git(['diff', '--unified=0', '--no-color', `${opts.base}...${opts.head}`]);
  const messages = git(['log', '--format=%B%x00', `${opts.base}..${opts.head}`]).split('\0');
  const result = analyzeTestContractChanges(parseUnifiedDiff(diff), messages);
  for (const v of result.violations) {
    console.log(`[${v.code}] ${v.path}: ${v.detail}`);
  }
  if (result.status === 'FAIL') {
    console.error(
      '::error::테스트 계약 변경이 감지됐다. 커밋 본문에 "테스트 계약 변경 근거: <사유>" 줄을 추가하거나 변경을 되돌려라.',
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
