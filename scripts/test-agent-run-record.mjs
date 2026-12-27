// RPL-115: 실행 기록 검증기 테스트. fixture는 모두 합성 데이터이고, 줄 구조만 실제 Claude Code 기록을 따른다.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { compileProcedure, judgeRun, readClaudeTranscript, RunRecordInputError } from './lib/agent-run-record.mjs';

const cli = fileURLToPath(new URL('./agent-run-record.mjs', import.meta.url));
const fixture = name => fileURLToPath(new URL(`./fixtures/agent-run/${name}`, import.meta.url));
const SENTINEL = 'SENTINEL-DO-NOT-PRINT';

function run(args) {
  const { status, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8' });
  assert.ok(!(stdout + stderr).includes(SENTINEL), '입력 원문이 출력됨');
  assert.ok(!(stdout + stderr).includes('fixtures/agent-run'), '경로가 출력됨');
  return { status, stderr, result: stdout ? JSON.parse(stdout) : null };
}
const judge = (name, ...extra) => run(['--procedure', fixture('procedure.json'), '--transcript', fixture(`${name}.jsonl`), ...extra]);

// [기록, 종료 코드, 판정, 단계 상태(read, edit, test)]
const cases = [
  ['complete', 0, 'complete', ['satisfied', 'satisfied', 'satisfied']],
  ['missing-but-claimed', 1, 'incomplete', ['satisfied', 'satisfied', 'missing']], // echo + description "npm test"는 증거가 아니다
  ['out-of-order', 1, 'incomplete', ['satisfied', 'satisfied', 'out_of_order']],
  ['failed-command', 1, 'incomplete', ['satisfied', 'satisfied', 'no_success']],
  ['forbidden-tool', 1, 'incomplete', ['satisfied', 'satisfied', 'satisfied']],
  ['retry-then-complete', 0, 'complete', ['satisfied', 'satisfied', 'satisfied']],
  ['call-without-result', 1, 'incomplete', ['satisfied', 'satisfied', 'no_success']],
  ['background-command', 1, 'incomplete', ['satisfied', 'satisfied', 'no_success']],
  ['moved-to-background', 1, 'incomplete', ['satisfied', 'satisfied', 'no_success']], // 런타임이 넘긴 명령. 알려 주는 필드가 없다
  ['parallel-calls', 1, 'incomplete', ['satisfied', 'out_of_order', 'predecessor_unmet']],
  ['split-message-parallel', 1, 'incomplete', ['satisfied', 'out_of_order', 'predecessor_unmet']],
  ['split-message-complete', 0, 'complete', ['satisfied', 'satisfied', 'satisfied']],
  ['broken-line', 2, 'unverifiable', ['unverifiable', 'unverifiable', 'unverifiable']],
];
for (const [name, status, verdict, steps] of cases) {
  const out = judge(name);
  assert.equal(out.status, status, name);
  assert.equal(out.result.verdict, verdict, name);
  assert.deepEqual(out.result.steps.slice(0, 3).map(step => step.recorded.status), steps, name);
}
assert.deepEqual(judge('forbidden-tool').result.violations, [{ type: 'forbidden_tool', tool: 'WebFetch', callSeq: 7, result: 'error' }]);
assert.equal(judge('split-message-complete').result.steps[3].conditional, 'recorded');

// 자기 보고는 기록과 따로 표시하고, 필수 단계를 채우지 않는다.
const claimsArgs = ['--claims', fixture('claims-all-done.json')];
const claimed = judge('missing-but-claimed', ...claimsArgs);
assert.equal(claimed.status, 1);
assert.deepEqual(claimed.result.steps[2].selfReported, { status: 'done', reasonGiven: false });
assert.equal(claimed.result.steps[2].recorded.status, 'missing');
assert.deepEqual(claimed.result.mismatches, [{ step: 'test', type: 'claimed_done_but_not_recorded' }]);
assert.equal(claimed.result.steps[3].conditional, 'skipped_with_reason');
assert.equal(judge('complete').result.steps[3].conditional, 'missing_without_reason');
assert.deepEqual(judge('split-message-complete', ...claimsArgs).result.mismatches, [{ step: 'docs', type: 'claimed_skipped_but_recorded' }]);
assert.equal(judge('broken-line', ...claimsArgs).result.mismatches, null);

// CLI 입력 오류는 모두 2다.
const procedureArgs = ['--procedure', fixture('procedure.json')];
for (const args of [
  [],
  procedureArgs,
  [...procedureArgs, '--transcript', fixture(`${SENTINEL}.jsonl`)],
  [...procedureArgs, '--transcript', fixture('complete.jsonl'), `--${SENTINEL}`, 'x'],
  ['--procedure', fixture('complete.jsonl'), '--transcript', fixture('complete.jsonl')],
  [...procedureArgs, '--transcript', fixture('complete.jsonl'), '--claims', fixture('procedure.json')],
]) {
  const out = run(args);
  assert.equal(out.status, 2);
  assert.ok(out.stderr.trim() && out.result === null);
}

// 잘못된 절차 정의는 거부한다.
const procedure = JSON.parse(fs.readFileSync(fixture('procedure.json'), 'utf8'));
const step = (id, extra = {}) => ({ id, required: true, evidence: { tool: ['Read'] }, ...extra });
const badProcedures = {
  '모르는 키': { ...procedure, extra: 1 },
  '단계의 모르는 키': { id: 'p', steps: [step('a', { optional: true })] },
  '증거의 모르는 키': { id: 'p', steps: [step('a', { evidence: { tool: ['Read'], matches: 'x' } })] },
  '중복 id': { id: 'p', steps: [step('a'), step('a')] },
  '없는 after': { id: 'p', steps: [step('a', { after: ['b'] })] },
  '순환': { id: 'p', steps: [step('a', { after: ['b'] }), step('b', { after: ['a'] })] },
  '자기 참조': { id: 'p', steps: [step('a', { after: ['a'] })] },
  '잘못된 정규식': { id: 'p', steps: [step('a', { evidence: { tool: ['Read'], match: '(' } })] },
  '빈 정규식': { id: 'p', steps: [step('a', { evidence: { tool: ['Read'], match: '' } })] },
  '필수 단계 0개': { id: 'p', steps: [step('a', { required: false })] },
  '단계 없음': { id: 'p', steps: [] },
  '빈 도구 목록': { id: 'p', steps: [step('a', { evidence: { tool: [] } })] },
  '도구 와일드카드': { id: 'p', steps: [step('a')], forbiddenTools: ['mcp__*'] },
  '증거가 금지 도구': { id: 'p', steps: [step('a')], forbiddenTools: ['Read'] },
  '객체 아님': [],
};
for (const [label, bad] of Object.entries(badProcedures)) assert.throws(() => compileProcedure(bad), RunRecordInputError, label);

// 판정 함수는 Claude 형식을 모른다. 다른 실행기의 이벤트를 바로 넣을 수 있다.
let next = 0;
const call = (tool, status = 'success', input = {}) => {
  const callId = `c${++next}`;
  return [{ type: 'call', callId, tool, input }, ...(status ? [{ type: 'result', callId, status }] : [])];
};
const verdictOf = (steps, events, extra = {}) => judgeRun({ events, procedure: { id: 'p', steps }, ...extra });
const chain = [
  step('a'),
  step('b', { required: false, after: ['a'], evidence: { tool: ['Fix'] } }),
  step('c', { after: ['b'], evidence: { tool: ['Test'] } }),
];
// 조건부 단계를 건너뛰어도 그 앞의 순서는 지켜야 한다.
assert.equal(verdictOf(chain, [...call('Read'), ...call('Test')]).verdict, 'complete');
assert.equal(verdictOf(chain, [...call('Test'), ...call('Read')]).verdict, 'incomplete');
// 조건부 단계를 시도했으면 성공한 뒤여야 한다.
const failedFix = verdictOf(chain, [...call('Read'), ...call('Fix', 'error'), ...call('Test')]);
assert.equal(failedFix.verdict, 'incomplete');
assert.equal(failedFix.steps[1].conditional, 'attempted_not_satisfied');
assert.equal(verdictOf(chain, [...call('Read'), ...call('Test'), ...call('Fix')]).verdict, 'incomplete');
// 늦게 끝난 호출보다 먼저 끝난 호출을 골라야 뒤 단계가 인정된다.
const slow = [{ type: 'call', callId: 's', tool: 'Read', input: {} }, ...call('Read'), ...call('Test'), { type: 'result', callId: 's', status: 'success' }];
assert.equal(verdictOf([step('a'), step('c', { after: ['a'], evidence: { tool: ['Test'] } })], slow).verdict, 'complete');

// 믿을 수 없는 이벤트는 unverifiable이고, 그래도 보이는 위반은 남긴다.
const good = call('Read');
for (const [label, events] of Object.entries({
  '빈 기록': [],
  '목록 아님': null,
  '모르는 이벤트': [...good, { type: 'note', callId: 'x' }],
  '모르는 결과 상태': [good[0], { ...good[1], status: 'ok' }],
  '짝 없는 결과': [...good, { type: 'result', callId: 'lost', status: 'success' }],
  '중복 호출': [good[0], ...good],
  '중복 결과': [...good, good[1]],
})) assert.equal(verdictOf([step('a')], events).verdict, 'unverifiable', label);
const partial = judgeRun({ events: [...good, ...call('WebFetch')], recordIssues: ['MALFORMED_LINE'], procedure: { id: 'p', steps: [step('a')], forbiddenTools: ['WebFetch'] } });
assert.equal(partial.verdict, 'unverifiable');
assert.equal(partial.violations.length, 1);

// 어댑터: 모르거나 모순된 형식
const rows = fs.readFileSync(fixture('complete.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const adapt = list => readClaudeTranscript(list.map(row => JSON.stringify(row)).join('\n'));
const clone = value => structuredClone(value);
assert.deepEqual(adapt(rows).issues, []);
assert.deepEqual(adapt([...rows, ...rows]), adapt(rows), '같은 줄의 반복은 한 번만 센다');
assert.deepEqual(readClaudeTranscript('').events, []);
assert.deepEqual(readClaudeTranscript('일반 글').issues, ['MALFORMED_LINE']);
const callIndex = rows.findIndex(row => row.message?.content?.[0]?.type === 'tool_use');
const resultIndex = callIndex + 1;
const altered = (index, change) => { const list = clone(rows); change(list[index]); return adapt(list); };
assert.ok(altered(callIndex, row => { row.type = 'model'; }).issues.includes('UNKNOWN_FORMAT'));
assert.ok(altered(callIndex, row => { row.agentId = 'other-agent'; }).issues.includes('MIXED_ACTORS'));
assert.ok(altered(callIndex, row => { delete row.message.content[0].name; }).issues.includes('MALFORMED_LINE'));
assert.ok(altered(callIndex, row => { delete row.message; }).issues.includes('MALFORMED_LINE'));
assert.equal(altered(callIndex, row => { row.message.content[0].type = 'server_tool_use'; }).events[0].tool, 'Read');
assert.equal(altered(resultIndex, row => { row.toolUseResult = { backgroundTaskId: 'b1' }; }).events[1].status, 'unknown');
assert.equal(altered(resultIndex, row => { row.toolUseResult = { interrupted: true }; }).events[1].status, 'error');
const statusOf = (tool, change) => {
  const list = clone(rows);
  list[callIndex].message.content[0].name = tool;
  change(list[resultIndex], list[resultIndex].message.content[0]);
  return adapt(list).events[1].status;
};
for (const [tool, notice] of [
  ['Bash', 'Command running in background with ID: b1.'],
  ['Bash', '부분 출력\n\nCommand was moved to the background (ID: b1) so that a message can reach you.'],
  ['Agent', 'Async agent launched successfully.'],
  ['Monitor', 'Monitor started (task b1)'],
]) {
  assert.equal(statusOf(tool, (_, block) => { block.content = notice; }), 'unknown', notice);
  assert.equal(statusOf(tool, (_, block) => { block.content = [{ type: 'text', text: '앞' }, { type: 'text', text: notice }]; }), 'unknown', notice);
  assert.equal(statusOf('Read', (_, block) => { block.content = notice; }), 'success', '파일 내용의 문구는 무시한다');
}
assert.equal(statusOf('Read', (_, block) => { delete block.content; }), 'unknown');
assert.equal(statusOf('mcp__x__y', row => { row.toolUseResult = 'Error: failed'; }), 'error');
assert.equal(statusOf('Read', row => { row.toolDenialKind = 'user'; }), 'error');
assert.ok(altered(callIndex, row => { delete row.message.id; }).issues.includes('MALFORMED_LINE'));
const conflicting = clone(rows);
conflicting.push(clone(rows[callIndex]), clone(rows[resultIndex]));
conflicting.at(-2).message.content[0].input = {};
conflicting.at(-1).message.content[0].is_error = true;
assert.deepEqual(adapt(conflicting).issues, ['CONFLICTING_CALL', 'CONFLICTING_RESULT']);

console.log(`실행 기록 검증기 PASS: 기록 ${cases.length}종, 잘못된 절차 ${Object.keys(badProcedures).length}종, 입력 오류·자기 보고·어댑터 형식.`);
