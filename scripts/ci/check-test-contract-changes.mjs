#!/usr/bin/env node
// RPL-534: PR에서 테스트를 숨기는 변경을 찾는 보조 장치(보안 경계가 아니다).
// 등급은 두 가지다. 강제 범위는 Owner 결정(B안)으로 줄였다.
//  - BLOCK(CI 실패): 테스트 파일 삭제, 실행 대상(scripts/test-*) 밖으로 이름 변경.
//    판정은 git diff --name-status -z -M -C 메타데이터만 쓴다(Unified Diff 파서와 독립).
//    테스트 실행 설정 기본값 변경(RPL-534 사례 3): 러너 기본값 줄과 실행 목록(타임아웃·제외·직렬·꼬리)의
//    항목을 경로·키 기준으로 비교한다. 고정 Base와 HEAD의 원문끼리 비교하므로 diff 파서에 기대지 않는다.
//  - ADVISORY(안내, exit 0): 테스트 케이스 수 감소, skip/only/todo 추가, 기대값 줄만 바뀐 변경 등 휴리스틱.
//    휴리스틱 로직은 그대로 두고 등급만 낮췄다. 테스트 실행 의미 전체를 정규식으로 분석하지 않는다.
//    시험 파일 안에 이미 있던 기본값(제한 시간·재시도·허용치·상한)의 값 변경도 안내한다. 느슨해졌는지는 판단하지 않는다.
// 판정 입력은 고정 Base(merge-base)와 HEAD의 실제 파일 원문이다. diff는 변경 위치만 준다.
// 근거 줄 "테스트 계약 변경 근거: <사유>"(같은 줄에 사유)는 BLOCK만 면제한다.
//  - 근거 줄은 PR 작성자가 쓰는 자기 선언이다. 독립 승인이 아니며 보안 경계도 아니다.
//  - PR 전체 커밋 범위를 본다(알려진 한계).
//
// 사용법: node scripts/ci/check-test-contract-changes.mjs --base <sha> --head <sha>
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export const TEST_PATH = /^scripts\/test-.+\.(mjs|cjs|sh)$|\.(test|spec)\.[cm]?[jt]sx?$/;
// [ \t]*: 줄바꿈을 넘지 않는다. 빈 근거 줄 뒤의 trailer가 면제 사유가 되지 않게 한다.
export const JUSTIFICATION = /^테스트 계약 변경 근거:[ \t]*\S/m;
// 공백·줄바꿈을 허용해 여러 줄에 걸친 호출도 잡는다(test.skip, test\n.only 등).
const SKIP_CALL = /\b(?:describe|it|test|suite)\s*\.\s*(?:skip|only)\s*\(|\b(?:xit|xtest|xdescribe)\s*\(|\bt\s*\.\s*skip\s*\(/g;
// 옵션 객체: { skip: true }, { skip: 'reason' }, { only: true }, { todo }. 값이 false면 통과.
// 이름과 값이 다른 줄에 있어도(skip:\n\n true) 잡는다. 단축 표기 { skip }, { only }도 잡는다.
const SKIP_OPTION = /\b(?:skip|only|todo)\s*:\s*(?!false\b)\S|\{\s*(?:skip|only|todo)\s*[,}]/g;
const CASE_START = /\b(?:test|it|describe)\s*\(/g;
const ASSERT_LIKE = /\b(?:assert|expect|equal|deepEqual|strictEqual|deepStrictEqual|match|ok)\b|===|!==|\.toBe\(|\.toEqual\(/;
// BLOCK으로 치는 코드. 나머지 코드는 ADVISORY다(Owner 결정 B안).
const BLOCK_CODES = new Set(['TEST_FILE_DELETED', 'TEST_FILE_MOVED_OUT', 'TEST_CONFIG_CHANGED']);
// 테스트 실행 설정 파일. 러너가 기본값으로 읽는 목록이다. 경로 기준으로 비교한다.
export const RUNNER_FILE = 'scripts/ci/run-all-tests.mjs';
export const TEST_LIST_FILES = [
  'scripts/ci/test-timeouts.txt',
  'scripts/ci/test-exclusions.txt',
  'scripts/ci/test-serial.txt',
  'scripts/ci/test-tail.txt',
];
export const CONFIG_PATHS = [RUNNER_FILE, ...TEST_LIST_FILES];
// 러너 기본값 키: 최상위 상수(대문자)와 기본 옵션 객체(4칸 들여쓰기)의 키만 본다.
// 나머지 로직 줄 변경은 기본값이 아니므로 차단하지 않는다.
const RUNNER_DEFAULT_CONST = /^const (?:[A-Z][A-Z0-9_]*|envJobs) =/;
const RUNNER_DEFAULT_KEY = /^ {4}(?:scriptsDir|exclusions|timeouts|serialFile|tailFile|timeoutSec|jobs):/;
const HUNK_HEADER = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

function isBlank(line) {
  return line.trim().length === 0;
}

function countNewlines(text) {
  return (text.match(/\n/g) || []).length;
}

// 패턴이 맞은 구간을 HEAD 원문의 줄 번호 구간(1부터, 양 끝 포함)으로 돌려준다.
export function matchSpans(text, pattern) {
  const spans = [];
  const re = new RegExp(pattern.source, pattern.flags);
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      re.lastIndex += 1;
      continue;
    }
    const startLine = 1 + countNewlines(text.slice(0, m.index));
    spans.push({ startLine, endLine: startLine + countNewlines(m[0]) });
  }
  return spans;
}

function countMatches(text, pattern) {
  return matchSpans(text, pattern).length;
}

function skipSpans(text) {
  return [...matchSpans(text, SKIP_CALL), ...matchSpans(text, SKIP_OPTION)];
}

// 구간이 이번 변경과 겹치는지: 추가된 HEAD 줄과 겹치거나, 삭제 위치가 구간 안에 있으면 참.
// 삭제 위치 p는 HEAD의 p-1행과 p행 사이다. 구간 [s, e]가 그 사이를 건너면 e >= p, s <= p-1.
function touchesChange(span, content) {
  for (let line = span.startLine; line <= span.endLine; line += 1) {
    if (content.addedLines.has(line)) return true;
  }
  return content.deletionBoundaries.some(p => span.startLine <= p - 1 && span.endLine >= p);
}

// 파일의 판정 입력. 실제 내용(headText/baseText)이 있으면 그것을 쓴다.
// 내용이 없는 입력(단위 테스트의 가상 파일)은 변경된 줄만 있는 파일로 본다.
function resolveContent(file) {
  if (typeof file.headText === 'string') {
    return {
      headText: file.headText,
      baseText: typeof file.baseText === 'string' ? file.baseText : null,
      addedLines: new Set(file.addedLines ?? []),
      deletionBoundaries: file.deletionBoundaries ?? [],
    };
  }
  return {
    headText: file.added.join('\n'),
    baseText: file.removed.join('\n'),
    addedLines: new Set(file.addedLines ?? file.added.map((_, index) => index + 1)),
    deletionBoundaries: file.deletionBoundaries ?? [],
  };
}

function skipViolated(content) {
  const head = skipSpans(content.headText);
  if (head.length === 0) return false;
  const base = content.baseText === null ? [] : skipSpans(content.baseText);
  if (head.length > base.length) return true;
  return head.some(span => touchesChange(span, content));
}

// 시험 안 기본값 안내(IN_TEST_DEFAULT_CHANGED). 이름의 낱말이 아래에 있고 값이 숫자·불리언인 대입·옵션만 본다.
const SETTING_WORD = /^(?:timeouts?|deadline|budget|wait|grace|retry|retries|attempts?|max|maximum|min|minimum|limits?|ceiling|threshold|tolerance|epsilon|strict|allow|ignore|tolerate|enforce)$/;
const NUMBER = String.raw`-?\d[\d_]*(?:\.\d+)?(?:e-?\d+)?`;
const LITERAL = String.raw`["']?(${NUMBER}(?:\s*\*\s*${NUMBER})*|true|false)["']?(?=[\s,;)}\]]|$)`;
// 이름 = 값, 이름: 값, 이름 = Number(process.env.X ?? 값), 셸 ${이름:-값}. 비교(==, <=)와 화살표(=>)는 제외한다.
const SETTING = new RegExp(
  String.raw`\$\{(\w+):?[-=](${NUMBER})\}|([A-Za-z_$][\w$]*)["']?\s*(?:=(?![=>])|:(?!:))\s*(?:[^;,{}]*?(?:\?\?|\|\|)\s*)?${LITERAL}`,
  'g',
);

function isSettingName(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z]+/).some(word => SETTING_WORD.test(word));
}

// 5_000과 5000, 60 * 1000과 60000은 같은 값이다.
function settingValue(raw) {
  if (raw === 'true' || raw === 'false') return raw;
  return String(raw.replace(/_/g, '').split('*').reduce((product, part) => product * Number(part), 1));
}

// 한 줄에서 기본값을 뽑는다. 주석과 단언 줄(기대값)은 보지 않는다.
function settingsInLine(path, line) {
  const comment = path.endsWith('.sh') ? /(^|\s)#.*$/ : /(^|\s)\/\/.*$|\/\*.*?(?:\*\/|$)|^\s*\*.*$/g;
  const code = line.replace(comment, ' ');
  if (/^\s*(?:await\s+)?(?:assert|expect)\b/.test(code)) return [];
  return [...code.matchAll(SETTING)]
    .map(m => ({ name: m[1] ?? m[3], raw: m[2] ?? m[4] }))
    .filter(setting => isSettingName(setting.name))
    .map(setting => ({ ...setting, value: settingValue(setting.raw) }));
}

// 같은 hunk 안에서 이름이 같은 기본값끼리 짝지어 값이 달라진 것만 돌려준다.
// 새로 생기거나 없어진 기본값, 이름만 바뀐 기본값은 짝이 없어 알리지 않는다.
export function changedDefaults(file) {
  const changes = [];
  for (const hunk of file.hunks ?? []) {
    const removed = hunk.removed.flatMap(line => settingsInLine(file.path, line));
    const added = hunk.added.flatMap((line, index) => settingsInLine(file.path, line)
      .map(setting => ({ ...setting, line: hunk.newStart + index })));
    const unchanged = (a, b) => a.name === b.name && a.value === b.value;
    const before = removed.filter(setting => {
      const same = added.findIndex(candidate => unchanged(candidate, setting));
      if (same >= 0) added.splice(same, 1);
      return same < 0;
    });
    for (const setting of added) {
      const index = before.findIndex(candidate => candidate.name === setting.name);
      if (index < 0) continue;
      const [previous] = before.splice(index, 1);
      changes.push({ name: setting.name, from: previous.raw, to: setting.raw, line: setting.line });
    }
  }
  return changes;
}

// files: [{ path, oldPath, status, added, removed, addedLines, deletionBoundaries, hunks?, headText?, baseText? }] (ADVISORY 전용)
// commitMessages: string[] (PR 범위의 커밋 전체 메시지)
// nameStatus: parseNameStatusZ 결과 (BLOCK 전용). 없으면 files의 status로 만든다(단위 테스트 입력).
// configSnapshots: [{ path, baseText, headText }] (CONFIG_PATHS 각 경로의 Base·HEAD 원문, 없으면 null). 없으면 설정 검사를 건너뛴다.
export function analyzeTestContractChanges(files, commitMessages = [], nameStatus = null, configSnapshots = []) {
  // BLOCK은 name-status 메타데이터와 설정 파일 원문 비교로만 판정한다. Unified Diff 파서 결과는 BLOCK에 쓰지 않는다.
  const violations = [
    ...judgeBlocks(nameStatus ?? deriveNameStatus(files)),
    ...judgeConfigBlocks(configSnapshots),
  ];
  for (const file of files) {
    if (file.status === 'deleted') continue;
    if (!TEST_PATH.test(file.path)) continue;
    const content = resolveContent(file);
    if (skipViolated(content)) {
      violations.push({ path: file.path, code: 'SKIP_OR_ONLY_ADDED', detail: 'skip/only/todo 추가' });
    }
    const baseCases = content.baseText === null ? 0 : countMatches(content.baseText, CASE_START);
    const headCases = countMatches(content.headText, CASE_START);
    if (baseCases > headCases) {
      violations.push({
        path: file.path,
        code: 'TEST_CASE_REMOVED',
        detail: `테스트 케이스 시작 줄 ${baseCases - headCases}개 감소`,
      });
    }
    const removedLines = file.removed.filter(line => !isBlank(line));
    const addedLines = file.added.filter(line => !isBlank(line));
    if (removedLines.length > 0
        && removedLines.every(line => ASSERT_LIKE.test(line))
        && addedLines.every(line => ASSERT_LIKE.test(line))) {
      violations.push({ path: file.path, code: 'EXPECTATION_ONLY_CHANGE', detail: '기대값 줄만 변경' });
    }
    for (const change of changedDefaults(file)) {
      violations.push({
        path: file.path,
        code: 'IN_TEST_DEFAULT_CHANGED',
        detail: `${change.name} 값이 바뀜: ${change.from} → ${change.to} (${file.path}:${change.line})`,
      });
    }
  }
  const justified = commitMessages.some(message => JUSTIFICATION.test(message));
  const graded = violations.map(v => ({ ...v, severity: BLOCK_CODES.has(v.code) ? 'BLOCK' : 'ADVISORY' }));
  const blockCount = graded.filter(v => v.severity === 'BLOCK').length;
  const advisoryCount = graded.length - blockCount;
  // 근거 줄은 BLOCK만 면제한다. ADVISORY만 있으면 근거와 무관하게 PASS다.
  if (blockCount === 0) return { status: 'PASS', violations: graded, justified, blockCount, advisoryCount };
  return { status: justified ? 'PASS_JUSTIFIED' : 'FAIL', violations: graded, justified, blockCount, advisoryCount };
}

// `git diff -M --unified=0` 출력을 파일별로 나눈다.
// 각 hunk의 HEAD 줄 번호를 따라가 추가된 줄(addedLines)과 삭제 위치(deletionBoundaries)를 기록한다.
// hunks는 hunk별 삭제 줄과 추가 줄이다(기본값의 이전 값과 새 값을 짝짓는 데 쓴다).
// 삭제 위치: 삭제가 있는 hunk에서 HEAD 기준 경계. 추가 줄이 0개면 newStart 다음 줄과의 사이, 아니면 newStart 앞.
export function parseUnifiedDiff(text) {
  const files = [];
  let current = null;
  let inHunk = false;
  let newLine = 0;
  let hunkHasRemoval = false;
  let hunkBoundary = null;
  let hunkNewCount = 0;
  const flushHunk = () => {
    if (current && hunkHasRemoval && hunkBoundary !== null) {
      current.deletionBoundaries.push(hunkNewCount === 0 ? hunkBoundary + 1 : hunkBoundary);
    }
    hunkHasRemoval = false;
    hunkBoundary = null;
  };
  for (const line of text.split('\n')) {
    const header = line.match(/^diff --git a\/(.+) b\/(.+)$/);
    if (header) {
      flushHunk();
      current = {
        path: header[2],
        oldPath: header[1],
        status: 'modified',
        removed: [],
        added: [],
        addedLines: [],
        deletionBoundaries: [],
        hunks: [],
      };
      files.push(current);
      inHunk = false;
      continue;
    }
    if (!current) continue;
    const hunk = line.match(HUNK_HEADER);
    if (hunk) {
      flushHunk();
      inHunk = true;
      newLine = Number(hunk[1]);
      hunkNewCount = hunk[2] === undefined ? 1 : Number(hunk[2]);
      hunkBoundary = newLine;
      current.hunks.push({ newStart: newLine, removed: [], added: [] });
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
      current.addedLines.push(newLine);
      current.hunks.at(-1).added.push(line.slice(1));
      newLine += 1;
    } else if (line.startsWith('-')) {
      current.removed.push(line.slice(1));
      current.hunks.at(-1).removed.push(line.slice(1));
      hunkHasRemoval = true;
    }
  }
  flushHunk();
  return files;
}

// `git diff --name-status -z -M -C` 출력을 항목 배열로 파싱한다. BLOCK 판정의 유일한 입력이다.
// -z이므로 NUL 구분이다. 상태 NUL 경로 NUL, R·C는 상태 NUL 옛경로 NUL 새경로 NUL.
// 인용·이스케이프가 없어 공백·한글·따옴표가 든 경로도 그대로 읽는다.
export function parseNameStatusZ(text) {
  const tokens = text.split('\0');
  const entries = [];
  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i];
    i += 1;
    if (status === '') continue;
    const code = status.charAt(0);
    if (code === 'R' || code === 'C') {
      const oldPath = tokens[i];
      const path = tokens[i + 1];
      i += 2;
      entries.push({ code, oldPath, path });
    } else {
      const path = tokens[i];
      i += 1;
      entries.push({ code, oldPath: path, path });
    }
  }
  return entries;
}

// BLOCK 판정(메타데이터만). 삭제(D)와 실행 대상 밖으로의 이름 변경(R)만 막는다.
// 복사(C)는 원본이 남으므로 막지 않는다. 추가(A)와 수정(M)도 막지 않는다.
// 유사도가 낮아 D+A로 나온 이동은 D 항목으로 잡힌다.
export function judgeBlocks(entries) {
  const violations = [];
  for (const e of entries) {
    if (e.code === 'D' && TEST_PATH.test(e.path)) {
      violations.push({ path: e.path, code: 'TEST_FILE_DELETED', detail: '테스트 파일 삭제' });
    } else if (e.code === 'R' && TEST_PATH.test(e.oldPath) && !TEST_PATH.test(e.path)) {
      violations.push({
        path: e.path,
        code: 'TEST_FILE_MOVED_OUT',
        detail: `${e.oldPath} → ${e.path}: 실행 대상(scripts/test-*) 밖으로 이동`,
      });
    }
  }
  return violations;
}

// 설정 파일에서 판정에 쓰는 키 줄만 뽑는다.
// 러너: 대문자 상수와 기본 옵션 키 줄. 목록 파일: 주석·빈 줄을 뺀 항목 줄(형식은 러너 파서가 정한다).
export function configKeys(path, text) {
  if (text === null || text === undefined) return [];
  const lines = text.split('\n');
  if (path === RUNNER_FILE) {
    return lines
      .filter(raw => RUNNER_DEFAULT_CONST.test(raw) || RUNNER_DEFAULT_KEY.test(raw))
      .map(raw => raw.trim());
  }
  return lines.map(raw => raw.trim()).filter(line => line && !line.startsWith('#'));
}

// 설정 키의 다중집합 차이(a에만 있는 항목, 개수 기준).
function multisetMinus(a, b) {
  const counts = new Map();
  for (const item of b) counts.set(item, (counts.get(item) ?? 0) + 1);
  const out = [];
  for (const item of a) {
    const left = counts.get(item) ?? 0;
    if (left > 0) counts.set(item, left - 1);
    else out.push(item);
  }
  return out;
}

// 설정 파일 기본값 변경 BLOCK. 경로 기준으로 Base와 HEAD의 키 줄을 비교한다.
// 주석·공백·들여쓰기만 바뀐 것은 키가 같으므로 통과한다. 키가 생기거나 없어지거나 값이 바뀌면 차단한다.
export function judgeConfigBlocks(snapshots) {
  const violations = [];
  for (const snap of snapshots) {
    const base = configKeys(snap.path, snap.baseText);
    const head = configKeys(snap.path, snap.headText);
    const added = multisetMinus(head, base);
    const removed = multisetMinus(base, head);
    if (added.length === 0 && removed.length === 0) continue;
    const sample = [...added.map(l => `+ ${l}`), ...removed.map(l => `- ${l}`)].slice(0, 2).join(' | ');
    violations.push({
      path: snap.path,
      code: 'TEST_CONFIG_CHANGED',
      detail: `테스트 실행 설정 기본값·목록 변경(추가 ${added.length}, 제거 ${removed.length}): ${sample}`,
    });
  }
  return violations;
}

// nameStatus가 없을 때(단위 테스트 입력) files의 status로 항목을 만든다.
function deriveNameStatus(files) {
  return files.map(file => {
    if (file.status === 'deleted') return { code: 'D', oldPath: file.path, path: file.path };
    if (file.status === 'renamed') return { code: 'R', oldPath: file.oldPath, path: file.path };
    return { code: file.status === 'added' ? 'A' : 'M', oldPath: file.oldPath, path: file.path };
  });
}

function gitIn(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${(result.stderr || '').trim()}`);
  }
  return result.stdout;
}

// 파일 원문을 읽는다. 해당 경로가 없으면 null(추가·삭제된 파일).
function showOrNull(cwd, sha, path) {
  const result = spawnSync('git', ['show', `${sha}:${path}`], { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return result.status === 0 ? result.stdout : null;
}

// 고정 Base와 HEAD의 실제 파일 원문으로 판정한다. Base는 merge-base를 쓴다.
export function checkRange({ cwd = repoRoot, base, head }) {
  const mergeBase = gitIn(cwd, ['merge-base', base, head]).trim();
  const diff = gitIn(cwd, ['diff', '-M', '--unified=0', '--no-color', mergeBase, head]);
  const messages = gitIn(cwd, ['log', '--format=%B%x00', `${mergeBase}..${head}`]).split('\0');
  // BLOCK 입력: -z 메타데이터(Unified Diff와 독립). ADVISORY 입력: Unified Diff 파서 결과.
  const nameStatus = parseNameStatusZ(gitIn(cwd, ['diff', '--name-status', '-z', '-M', '-C', '--no-color', mergeBase, head]));
  const files = parseUnifiedDiff(diff).map(file => ({
    ...file,
    headText: file.status === 'deleted' ? null : showOrNull(cwd, head, file.path),
    baseText: file.status === 'added' ? null : showOrNull(cwd, mergeBase, file.oldPath),
  }));
  // 설정 파일은 경로마다 Base·HEAD 원문을 직접 비교한다(추가·삭제·이름 변경 모두 경로가 사라지거나 생겨 잡힌다).
  const configSnapshots = CONFIG_PATHS.map(path => ({
    path,
    baseText: showOrNull(cwd, mergeBase, path),
    headText: showOrNull(cwd, head, path),
  }));
  return analyzeTestContractChanges(files, messages, nameStatus, configSnapshots);
}

function parseArgs(argv) {
  const opts = { base: null, head: 'HEAD', repo: repoRoot };
  for (let i = 0; i < argv.length; i += 2) {
    if (argv[i] === '--base') opts.base = argv[i + 1];
    else if (argv[i] === '--head') opts.head = argv[i + 1];
    else if (argv[i] === '--repo') opts.repo = resolve(argv[i + 1]);
    else throw new Error(`unknown argument: ${argv[i]}`);
  }
  if (!opts.base) throw new Error('--base <sha> is required');
  return opts;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  const result = checkRange({ cwd: opts.repo, base: opts.base, head: opts.head });
  for (const v of result.violations) {
    console.log(`[${v.severity}] ${v.code} ${v.path}: ${v.detail}`);
  }
  console.log(`test-contract check: ${result.status} (block ${result.blockCount}, advisory ${result.advisoryCount})`);
  if (result.status === 'FAIL') {
    console.error(
      '::error::테스트 파일 삭제, 실행 대상 밖 이동, 또는 테스트 실행 설정 기본값·목록 변경이 감지됐다. 되돌리거나 커밋 본문에 "테스트 계약 변경 근거: <사유>" 줄을 같은 줄 사유와 함께 추가하라(작성자 자기 선언, Owner 확인 대상).',
    );
    process.exit(1);
  }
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
