// RPL-115: 폴더에 있는 모든 Agent 정의의 공통 실수를 잡는다. 검사 내용과 한계는 lib/agent-definitions.mjs 머리말 참고.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_DIRS, checkDefinition, findDefinitions } from './lib/agent-definitions.mjs';
import { discoverSkills } from './lib/skill-discovery.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const skillNames = new Set(discoverSkills(root).skills.map(skill => skill.name));
assert.ok(skillNames.has('research'), 'Skill 발견 실패');

// 실제 정의
const files = findDefinitions(root);
for (const dir of AGENT_DIRS) assert.ok(files.some(file => file.startsWith(dir + '/')), `${dir}에서 정의를 찾지 못함`);
const failures = [];
for (const file of files) {
  const { errors, notices } = checkDefinition(fs.readFileSync(path.join(root, file), 'utf8'), { fileName: file, skillNames });
  failures.push(...errors.map(error => `${file}: ${error}`));
  for (const notice of notices) console.log(`알림 ${file}: ${notice}`);
}
assert.deepEqual(failures, [], '잘못된 Agent 정의:\n' + failures.join('\n'));

// 자동 발견: 새 파일은 등록 없이 잡히고, .md가 아닌 파일은 빠진다.
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-definitions-'));
try {
  fs.mkdirSync(path.join(temp, '.claude/agents'), { recursive: true });
  fs.writeFileSync(path.join(temp, '.claude/agents/new-one.md'), '');
  fs.writeFileSync(path.join(temp, '.claude/agents/note.txt'), '');
  assert.deepEqual(findDefinitions(temp), ['.claude/agents/new-one.md']);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}

// 합성 정의: [설명, frontmatter 줄, 본문, 기대 오류(null이면 통과)]
const base = ['name: sample', 'description: 예시 작업자', 'tools: Read, Grep'];
const cases = [
  ['정상', base, '작업자다.', null],
  ['목록 표기', ['name: sample', 'description: "예: 작업자"', 'tools:', '  - Read', '  - Grep', 'skills: [research]'], '', null],
  ['괄호 안 쉼표', ['name: sample', 'description: d', 'tools: Read, Agent(a, b)'], '', null],
  ['읽기 전용 부정문', ['name: sample', 'description: d', 'tools: Read, Edit'], 'You are not a read-only worker.', null],
  ['다른 이름', ['name: other', ...base.slice(1)], '', /파일 이름과 다릅니다/],
  ['중복 키', [...base, 'tools: Bash'], '', /중복 키: tools/],
  ['키 오타', [...base, 'disalowedTools: Write'], '', /모르는 키: disalowedTools/],
  ['중첩 객체', [...base, 'hooks:', '  PreToolUse: x'], '', /해석할 수 없는/],
  ['따옴표 없는 콜론', ['name: sample', 'description: use: this', 'tools: Read'], '', /따옴표가 필요/],
  ['설명 없음', ['name: sample', 'tools: Read'], '', /description이 없습니다/],
  ['tools 없음', ['name: sample', 'description: d'], '', /tools가 없습니다/],
  ['tools 빈 값', ['name: sample', 'description: d', 'tools:'], '', /tools가 없습니다/],
  ['와일드카드', ['name: sample', 'description: d', 'tools: "*"'], '', /전체 허용/],
  ['MCP 와일드카드', ['name: sample', 'description: d', 'tools: Read, mcp__x__*'], '', /전체 허용/],
  ['MCP 서버 전체', ['name: sample', 'description: d', 'tools: Read, mcp__x'], '', /전체 허용/],
  ['허용·금지 모순', [...base, 'disallowedTools: Agent, Grep'], '', /함께 있습니다: Grep/],
  ['읽기 전용인데 Write', ['name: sample', 'description: d', 'tools: Read, Write'], 'You are a read-only worker.', /쓰기 도구가 있습니다: Write/],
  ['설명만 읽기 전용인데 Edit', ['name: sample', 'description: 읽기 전용 조회', 'tools: Read, Edit'], '', /쓰기 도구가 있습니다: Edit/],
  ['없는 Skill', [...base, 'skills:', '  - no-such-skill'], '', /없는 Skill입니다: no-such-skill/],
];
const check = (lines, body) => checkDefinition(['---', ...lines, '---', body].join('\n'), { fileName: 'sample.md', skillNames });
for (const [label, lines, body, expected] of cases) {
  const { errors } = check(lines, body);
  if (expected === null) assert.deepEqual(errors, [], label);
  else assert.ok(errors.some(error => expected.test(error)), `${label}: ${JSON.stringify(errors)}`);
}
assert.ok(checkDefinition('본문만', { fileName: 'sample.md', skillNames }).errors.length > 0, 'frontmatter 없음');

// 읽기 전용 + Bash는 실패가 아니라 알림이다.
const bash = check(['name: sample', 'description: d', 'tools: Read, Bash'], '읽기 전용 작업자다.');
assert.deepEqual(bash.errors, []);
assert.match(bash.notices.join(), /PreToolUse 가드/);

// RPL-120: 반환 분량 상한. 두 Agent 모두 "## Return budget" 절과 줄 수, 상한을 넘기는 방법을 가져야 한다.
const returnBudgets = [
  ['claude/agents/ops-runner.md', 'at most 25 lines'],
  ['.claude/agents/independent-reviewer.md', 'at most 60 lines'],
];
for (const [file, limit] of returnBudgets) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  const section = text.slice(text.indexOf('## Return budget'));
  assert.ok(text.includes('## Return budget'), `${file}: Return budget 절이 없음`);
  assert.ok(section.includes(limit), `${file}: 분량 상한(${limit})이 없음`);
  assert.ok(section.includes('exceed the budget instead'), `${file}: 'exceed the budget instead' 규칙이 없음`);
  assert.ok(/BLOCKED/.test(section) && /UNKNOWN/.test(section) && /NOT_RUN/.test(section) && /HEAD SHA/.test(section),
    `${file}: 잘라내면 안 되는 항목이 빠짐`);
}
assert.match(fs.readFileSync(path.join(root, '.claude/agents/independent-reviewer.md'), 'utf8'), /BLOCKER, MAJOR/, 'reviewer: BLOCKER·MAJOR 보존 규칙이 없음');
// FAILED와 실패한 테스트의 종료 코드도 잘라내면 안 된다.
{
  const reviewer = fs.readFileSync(path.join(root, '.claude/agents/independent-reviewer.md'), 'utf8');
  const section = reviewer.slice(reviewer.indexOf('## Return budget'));
  assert.match(section, /Never cut[^\n]*FAILED/, 'reviewer: FAILED 보존 규칙이 없음');
  assert.match(section, /exit code of a failed test/, 'reviewer: 실패 테스트의 종료 코드 보존 규칙이 없음');
}

console.log(`Agent 정의 공통 검사 PASS: 정의 ${files.length}개, 합성 사례 ${cases.length + 2}개, 반환 분량 상한 ${returnBudgets.length}개. 런타임 도구 제한은 NOT_RUN.`);
