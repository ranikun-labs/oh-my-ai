// RPL-160: harness-writer 에이전트의 도구 allowlist 계약 테스트.
// 세션·오케스트레이션 도구가 Writer 정의에 들어가지 않는지 정적으로 고정하고,
// 제한 Writer 정의는 "기본값"이며 부재가 디스패치를 막는 차단 조건이 아님을 확인한다.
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

// F4 bullet: 기본값(차단 아님). 제한 정의 권장, 부재 시 기존 가드로 진행, 런타임 미관찰은 NOT_RUN/UNKNOWN.
const f4Bullet = [
  '**Restricted Writer definition (default, not a gate).**',
  'tool-restricted Writer definition when one is available',
  '.claude/agents/harness-writer.md',
  'are not blocked for lacking one',
  'NOT_RUN or UNKNOWN',
  'a static check is never reported as runtime enforcement',
  'Never substitute Main or a more expensive model',
];
// 되살아나면 안 되는 옛 차단 문구 (RPL-160 이전 fail-closed 게이트).
const f4Forbidden = [
  'mark that Lane BLOCKED',
  'do not dispatch or resume',
];
const devFlowRef = 'Prefer the restricted Writer definition described in `adaptive-goal-closure`';
const devFlowForbidden = 'Dispatch and resume this Writer only under';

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
    assert.ok(f4Text.includes(term), 'adaptive-goal-closure restricted-Writer default rule missing: ' + term);
  }
  for (const term of f4Forbidden) {
    assert.ok(!f4Text.includes(term), 'adaptive-goal-closure still contains blocking wording: ' + term);
  }
  assert.ok(devFlowText.includes(devFlowRef), 'dev-main-flow must reference the restricted Writer default (non-blocking)');
  assert.ok(!devFlowText.includes(devFlowForbidden), 'dev-main-flow still contains blocking dispatch wording');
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

// 음성 자기검증 2: 반환 계약 누락은 반드시 실패해야 한다.
assert.throws(
  () => checkWriterAgent(real.replace('required CI command', 'CI command')),
  undefined,
  'negative check did not fail: required CI removed',
);

// 음성 자기검증 3: 제한 정의 기본값 규칙 문구 누락은 반드시 실패해야 한다.
const f4Mutations = [
  ['default heading removed', '(default, not a gate)'],
  ['definition path removed', '.claude/agents/harness-writer.md'],
  ['non-blocking clause removed', 'are not blocked for lacking one'],
  ['NOT_RUN/UNKNOWN rule removed', 'NOT_RUN or UNKNOWN'],
  ['static-check rule removed', 'a static check is never reported as runtime enforcement'],
  ['no-substitution rule removed', 'Never substitute Main or a more expensive model'],
];
for (const [label, phrase] of f4Mutations) {
  assert.throws(
    () => checkRoleRules(f4.replace(phrase, ''), devFlow),
    undefined,
    'negative check did not fail: ' + label,
  );
}

// 음성 자기검증 4: 옛 차단 문구를 다시 넣으면 반드시 실패해야 한다.
for (const phrase of f4Forbidden) {
  assert.throws(
    () => checkRoleRules(f4 + '\n' + phrase, devFlow),
    undefined,
    'negative check did not fail: blocking wording re-added: ' + phrase,
  );
}

// 음성 자기검증 5: dev-main-flow 참조 제거와 옛 차단 디스패치 문구 재도입은 반드시 실패해야 한다.
assert.throws(
  () => checkRoleRules(f4, devFlow.replace(devFlowRef, '')),
  undefined,
  'negative check did not fail: dev-main-flow reference removed',
);
assert.throws(
  () => checkRoleRules(f4, devFlow + '\n' + devFlowForbidden),
  undefined,
  'negative check did not fail: dev-main-flow blocking dispatch wording re-added',
);

console.log('Writer agent contract: frontmatter, exact allowlist, denylist, return contract, non-blocking restricted-Writer default rule and dev-main-flow reference PASS; negative mutations (tools 3, return contract 1, default rule 6, blocking re-add 2, dev-main-flow 2) FAIL as expected. Runtime tool hiding and runtime restricted dispatch NOT_RUN (requires agent reload and a live F4 run).');
