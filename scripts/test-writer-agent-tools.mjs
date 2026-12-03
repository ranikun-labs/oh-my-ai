// RPL-160: harness-writer 에이전트의 도구 allowlist 계약 테스트.
// 세션·오케스트레이션 도구가 Writer 정의에 들어가지 않는지 정적으로 고정하고,
// F4/dev-main-flow가 제한 정의로 Writer를 디스패치·재개하도록 하는 문구를 확인한다.
// 런타임이 실제로 도구를 숨기는지는 검증하지 않는다(에이전트 재로드 후 확인 필요, NOT_RUN).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const agentPath = path.join(root, '.claude/agents/harness-writer.md');
const f4Path = path.join(root, 'skills/adaptive-goal-closure/SKILL.md');
const devFlowPath = path.join(root, 'skills/dev-main-flow/SKILL.md');

const expectedKeys = ['description', 'disallowedTools', 'effort', 'model', 'name', 'tools'];
const expectedTools = 'Read, Grep, Glob, Edit, Write, Bash';
const expectedDenied = 'Agent, NotebookEdit';
const noSessionToolsSentence = 'You must never call session or orchestration tools';
const returnContractTerms = ['fixed full HEAD SHA', 'required CI', 'CI run link or ID', 'impact check', 'root causes fixed', 'NOT_RUN'];

// F4 bullet: 제한 정의로 디스패치, 미제한 Writer 재개 금지, 런타임 미증명 시 NOT_RUN/UNKNOWN.
const f4Bullet = [
  '**Restricted Writer dispatch and resume (fail-closed).**',
  'tool-restricted Writer definition',
  '.claude/agents/harness-writer.md',
  'do not dispatch or resume an unrestricted Writer',
  'mark that Lane BLOCKED with the exact resume condition',
  'unless the Owner explicitly approves a bounded exception for that Lane',
  'Never substitute Main or a more expensive model',
  'NOT_RUN or UNKNOWN',
  'a static check is never reported as runtime enforcement',
];
const devFlowRef = 'restricted-definition rule in `adaptive-goal-closure`';

function checkWriterAgent(source) {
  const match = source.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(match, 'frontmatter missing');
  const entries = match[1].split(/\r?\n/).map(line => {
    const parsed = line.match(/^([A-Za-z][A-Za-z0-9]*): (.+)$/);
    assert.ok(parsed, 'unexpected metadata shape: ' + line);
    return [parsed[1], parsed[2]];
  });
  const keys = entries.map(([key]) => key);
  assert.equal(new Set(keys).size, keys.length, 'duplicate key');
  assert.deepEqual([...keys].sort(), [...expectedKeys].sort(), 'unexpected metadata keys');
  const meta = Object.fromEntries(entries);

  assert.equal(meta.name, 'harness-writer');
  assert.ok(meta.description && !meta.description.includes('\n'), 'description must be one line');
  assert.equal(meta.model, 'haiku');
  assert.equal(meta.effort, 'medium');

  // 정확한 allowlist. 여기에 없는 도구(MCP, Agent, 와일드카드 포함)는 호출 불가가 된다.
  assert.equal(meta.tools, expectedTools, 'tools allowlist drift');
  const toolNames = meta.tools.split(',').map(t => t.trim());
  assert.ok(!toolNames.some(t => t.startsWith('mcp__')), 'MCP tool in allowlist');
  assert.ok(!toolNames.includes('Agent'), 'Agent in allowlist');
  assert.ok(!toolNames.includes('*'), 'wildcard in allowlist');

  assert.equal(meta.disallowedTools, expectedDenied, 'denylist drift');
  assert.ok(meta.disallowedTools.split(',').map(t => t.trim()).includes('Agent'), 'Agent must be denied');

  const body = source.slice(match[0].length);
  assert.ok(body.includes(noSessionToolsSentence), 'no-session-tools sentence missing');
  assert.ok(body.includes('Writer'), 'Writer role missing');
  for (const term of returnContractTerms) {
    assert.ok(body.includes(term), 'return contract missing: ' + term);
  }
}

function checkRoleRules(f4Text, devFlowText) {
  for (const term of f4Bullet) {
    assert.ok(f4Text.includes(term), 'adaptive-goal-closure restricted-Writer rule missing: ' + term);
  }
  assert.ok(devFlowText.includes(devFlowRef), 'dev-main-flow must reference the adaptive restricted-Writer rule');
}

// 실제 파일 검사
const real = fs.readFileSync(agentPath, 'utf8');
const f4 = fs.readFileSync(f4Path, 'utf8');
const devFlow = fs.readFileSync(devFlowPath, 'utf8');
checkWriterAgent(real);
checkRoleRules(f4, devFlow);

// 음성 자기검증 1: 도구 목록을 위반하게 바꾼 메모리 사본은 반드시 실패해야 한다.
const toolsLine = 'tools: ' + expectedTools;
const toolMutations = [
  ['Agent added', toolsLine + ', Agent'],
  ['send_message added', toolsLine + ', mcp__claude-code-remote__send_message'],
  ['wildcard', 'tools: *'],
];
assert.ok(real.includes(toolsLine), 'fixture line not found');
for (const [label, replacement] of toolMutations) {
  const mutated = real.replace(toolsLine, replacement);
  assert.throws(() => checkWriterAgent(mutated), undefined, 'negative check did not fail: ' + label);
}

// 음성 자기검증 2: 반환 계약 누락과 F4/dev-main-flow 규칙 누락은 반드시 실패해야 한다.
assert.throws(
  () => checkWriterAgent(real.replace('required CI command', 'CI command')),
  undefined,
  'negative check did not fail: required CI removed',
);
assert.throws(
  () => checkRoleRules(f4.replace('do not dispatch or resume an unrestricted Writer', ''), devFlow),
  undefined,
  'negative check did not fail: fail-closed no-dispatch sentence removed',
);
assert.throws(
  () => checkRoleRules(f4.replace('mark that Lane BLOCKED with the exact resume condition', ''), devFlow),
  undefined,
  'negative check did not fail: BLOCKED wording removed',
);
assert.throws(
  () => checkRoleRules(f4.replace('(fail-closed)', ''), devFlow),
  undefined,
  'negative check did not fail: fail-closed heading removed',
);
assert.throws(
  () => checkRoleRules(f4.replace('.claude/agents/harness-writer.md', ''), devFlow),
  undefined,
  'negative check did not fail: definition path removed',
);
assert.throws(
  () => checkRoleRules(f4, devFlow.replace(devFlowRef, '')),
  undefined,
  'negative check did not fail: dev-main-flow reference removed',
);

console.log('Writer agent contract: frontmatter, exact allowlist, denylist, return contract, fail-closed adaptive restricted-dispatch rule and dev-main-flow reference PASS; 9 negative mutations FAIL as expected. Runtime tool hiding and runtime restricted dispatch NOT_RUN (requires agent reload and a live F4 run).');
