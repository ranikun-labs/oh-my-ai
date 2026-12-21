// RPL-482: scripts/main-tool-usage.mjs 계약 테스트 (합성 JSONL fixture, Node 표준 라이브러리만 사용).
// 검증: 중복 tool_use 1회 계산, 사이드체인 제외, env -C / git -C 분류, cd 체인 분류,
// --since 필터, 잘못된 JSON 줄 건수, 명령 원문 비노출. 실패 시 종료 코드 1.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { analyzeJsonl, classifyBashCommand } from './main-tool-usage.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'main-tool-usage.mjs');
const MARKER = 'SECRET_MARKER_7731';

const rec = (ts, content, extra = {}) => JSON.stringify({ type: 'assistant', timestamp: ts, isSidechain: false, message: { content }, ...extra });
const bash = (id, command) => ({ type: 'tool_use', id, name: 'Bash', input: { command } });

const lines = [
  rec('2026-12-20T00:00:00Z', [
    bash('t1', 'env -C /x node scripts/a.mjs'),
    { type: 'tool_use', id: 't2', name: 'Read', input: { file_path: '/x/a' } },
    { type: 'tool_use', id: 't3', name: 'Agent', input: { run_in_background: true, subagent_type: 'ops-runner', model: 'haiku' } },
  ]),
  rec('2026-12-21T00:00:00Z', [
    bash('t1', 'env -C /x node scripts/a.mjs'), // 같은 id 중복: 1회만 계산
    bash('t4', 'cd /x && git -C /x log --oneline'), // cd 체인: git으로 분류
    { type: 'tool_use', id: 't5', name: 'mcp__jira__search', input: {} },
  ]),
  rec('2026-12-21T01:00:00Z', [bash('t6', `grep ${MARKER} file`)], { isSidechain: true }), // 사이드체인: 제외
  '{not json',
  JSON.stringify({ type: 'user', timestamp: '2026-12-21T02:00:00Z', message: { content: [] } }),
  rec('2026-12-21T03:00:00Z', [{ type: 'tool_use', id: 't7', name: 'Agent', input: {} }, bash('t8', 'cd /x; cd /y')]),
  rec('2026-12-21T07:00:00Z', [bash('t9', `grep ${MARKER} file`)]),
];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-tool-usage-'));
const fixture = path.join(dir, 'session.jsonl');
fs.writeFileSync(fixture, lines.join('\n') + '\n');

try {
  // 1) 분류 규칙 단위 검사 (cd 체인 포함)
  assert.equal(classifyBashCommand('env -C /x node scripts/a.mjs'), 'node');
  assert.equal(classifyBashCommand('git -C /x log'), 'git');
  assert.equal(classifyBashCommand('/usr/bin/gh api repos/x'), 'gh');
  assert.equal(classifyBashCommand('FOO=1 grep x y'), 'grep');
  assert.equal(classifyBashCommand('cd /x && git -C /x log --oneline'), 'git', 'cd && 체인은 뒤 명령으로 분류');
  assert.equal(classifyBashCommand('cd /x; node scripts/a.mjs'), 'node', 'cd ; 체인은 뒤 명령으로 분류');
  assert.equal(classifyBashCommand('cd /x; cd /y'), '기타', 'cd만 이어진 체인은 기타');
  assert.equal(classifyBashCommand('cd /x'), '기타', 'cd 단독은 기타');
  assert.equal(classifyBashCommand('python3 x.py'), '기타');

  // 2) 전체 구간 집계
  const full = await analyzeJsonl(fixture);
  assert.equal(full.parseErrors, 1, '잘못된 JSON 줄은 1건으로 세고 건너뛴다');
  assert.equal(full.sidechainExcluded, 1, '사이드체인 줄은 제외');
  assert.equal(full.uniqueToolUses, 8, '중복 id t1은 1회, 사이드체인 t6 제외');
  assert.equal(full.tools.Bash, 4, 'Bash: t1, t4, t8, t9 (중복 t1은 1회)');
  assert.equal(full.tools.mcp, 1, 'mcp__ 접두어는 mcp로 묶는다');
  assert.equal(full.tools.Read, 1);
  assert.deepEqual(full.bash, { node: 1, git: 1, '기타': 1, grep: 1 }, 'Bash 분류: cd 체인 포함');
  assert.deepEqual(full.agent.background, { true: 1, unset: 1 }, 'Agent t3(true), t7(unset)');
  assert.deepEqual(full.agent.subagentType, { 'ops-runner': 1, unset: 1 });
  assert.deepEqual(full.agent.model, { haiku: 1, unset: 1 });

  // 3) --since 필터 (경계 포함, 이전 줄 제외)
  const since = await analyzeJsonl(fixture, { since: '2026-12-21T00:00:00Z' });
  assert.equal(since.beforeSinceExcluded, 1, '2026-12-20 줄은 --since 이전이라 제외');
  assert.deepEqual(since.bash, { node: 1, git: 1, '기타': 1, grep: 1 }, '경계 시각 줄은 포함');
  assert.equal(since.tools.Read, undefined, '제외된 구간의 Read는 없음');
  assert.deepEqual(since.agent.background, { unset: 1 }, '제외 구간의 Agent(t3)는 없음');

  // 4) 원문 비노출: 텍스트·JSON 출력 모두 명령 인자 마커를 포함하지 않는다
  const text = execFileSync(process.execPath, [script, fixture], { encoding: 'utf8' });
  const json = execFileSync(process.execPath, [script, fixture, '--json'], { encoding: 'utf8' });
  assert.ok(!text.includes(MARKER), '텍스트 출력에 명령 원문이 노출되면 안 된다');
  assert.ok(!json.includes(MARKER), 'JSON 출력에 명령 원문이 노출되면 안 된다');
  assert.equal(JSON.parse(json).parseErrors, 1, '--json 출력은 기계 판독 가능해야 한다');

  // 5) 옵션 값 누락은 종료 코드 2
  let usageStatus = 0;
  try { execFileSync(process.execPath, [script, fixture, '--since'], { stdio: 'pipe' }); }
  catch (err) { usageStatus = err.status; }
  assert.equal(usageStatus, 2, '--since 값이 없으면 종료 코드 2');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}

console.log('main-tool-usage contract: cd-chain and env/git -C classification, dedupe, sidechain exclusion, --since, parse-error count, no raw command output, usage exit code PASS');
