// RPL-115: 필수 단계를 실제로 했는지 AI의 말이 아니라 도구 실행 기록으로 판정한다. 모두 순수 함수다.
//
// 구조
// - readClaudeTranscript: Claude Code 기록(JSONL) → 정규화한 도구 이벤트. Claude 형식은 여기만 안다.
// - judgeRun: 이벤트 + 절차 정의 → 판정. 이벤트 형식만 맞으면 다른 실행기의 기록도 넣을 수 있다.
//   이벤트(시간 순서): { type: 'call', callId, tool, input } | { type: 'result', callId, status: 'success'|'error'|'unknown' }
// - 단계를 실행하거나 진행시키지 않는다. 판정만 한다.
//
// 안전 원칙
// - 기록에 조금이라도 구멍(깨진 줄, 짝 없는 결과 등)이 있으면 unverifiable이다. 빠진 줄에 금지 도구가 있었을 수 있다.
// - 결과와 오류에 명령어·파일 내용·경로·생략 이유 원문을 싣지 않는다. 도구 이름과 단계 id는 절차 정의에 있는 것만 싣는다.
//
// 알려진 한계
// - 명령 문자열이 맞다는 것은 실제 효과의 증명이 아니다(예: echo로 같은 글자를 출력, `명령 || true`).
// - 같은 권한의 AI가 기록 파일을 꾸미면 막지 못한다.
// - 결과물 품질은 판정하지 않는다.
// - transcript는 Claude Code 내부 형식이라 예고 없이 바뀔 수 있다. 하위 Agent가 한 일은 그 Agent의 기록에만 있다.
// - 순서대로 한 번 이상 성공했는지만 보고 최종 상태는 보지 않는다. 시험이 성공한 뒤 다시 고치거나 마지막 시험이
//   실패해도 complete가 나올 수 있다.
// - 백그라운드 실행(런타임이 시간 초과 등으로 넘긴 것 포함)은 최종 결과가 없어 성공으로 보지 않는다. 하위 Agent
//   기록에는 이를 알려 주는 필드가 없어 결과 본문의 런타임 문구로 찾는다. 문구가 바뀌면 놓칠 수 있고, 명령이 같은
//   문구를 출력하면 성공도 인정하지 않는다.
// - 한 호출이 서로 순서가 없는 여러 단계의 증거가 될 수 있다.

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const TOOL = /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/;
const RESULT_STATUSES = ['success', 'error', 'unknown'];

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isText = value => typeof value === 'string' && value.trim() !== '';

// 입력 파일(절차·자기 보고)이 잘못됐을 때. message에는 고정 문구, 순번, 검증된 id만 넣는다.
export class RunRecordInputError extends Error {}
const reject = message => { throw new RunRecordInputError(message); };

function onlyKeys(value, allowed, where) {
  if (!isObject(value)) reject(`${where}: 객체가 아닙니다`);
  if (Object.keys(value).some(key => !allowed.includes(key))) reject(`${where}: 모르는 키가 있습니다`);
}

function uniqueList(value, pattern, where, { allowEmpty }) {
  if (!Array.isArray(value) || (!allowEmpty && value.length === 0)
      || !value.every(item => typeof item === 'string' && pattern.test(item))) reject(`${where}: 이름 목록이 잘못됐습니다`);
  if (new Set(value).size !== value.length) reject(`${where}: 중복이 있습니다`);
  return value;
}

// 절차 정의를 검증하고 선행 단계가 앞에 오도록 정렬한 단계 목록을 함께 돌려준다.
export function compileProcedure(definition) {
  onlyKeys(definition, ['id', 'steps', 'forbiddenTools'], '절차');
  if (typeof definition.id !== 'string' || !ID.test(definition.id)) reject('절차: id가 잘못됐습니다');
  if (!Array.isArray(definition.steps)) reject('절차: steps가 목록이 아닙니다');
  const forbiddenTools = uniqueList(definition.forbiddenTools ?? [], TOOL, 'forbiddenTools', { allowEmpty: true });

  const byId = new Map();
  definition.steps.forEach((step, index) => {
    const where = `단계 ${index + 1}`;
    onlyKeys(step, ['id', 'required', 'after', 'evidence'], where);
    if (typeof step.id !== 'string' || !ID.test(step.id)) reject(`${where}: id가 잘못됐습니다`);
    if (byId.has(step.id)) reject(`${where}: id가 중복입니다`);
    if (typeof step.required !== 'boolean') reject(`${where}: required는 true 또는 false여야 합니다`);
    const after = uniqueList(step.after ?? [], ID, `${where} after`, { allowEmpty: true });
    onlyKeys(step.evidence, ['tool', 'match'], `${where} evidence`);
    const tools = uniqueList(step.evidence.tool, TOOL, `${where} tool`, { allowEmpty: false });
    if (tools.some(tool => forbiddenTools.includes(tool))) reject(`${where}: 금지 도구를 증거로 쓸 수 없습니다`);
    let match = null;
    if (step.evidence.match !== undefined) {
      if (!isText(step.evidence.match)) reject(`${where}: match가 비었습니다`);
      try { match = new RegExp(step.evidence.match, 'u'); } catch { reject(`${where}: match 정규식이 잘못됐습니다`); }
    }
    byId.set(step.id, { id: step.id, required: step.required, after, tools, match });
  });
  const steps = [...byId.values()];
  if (!steps.some(step => step.required)) reject('절차: 필수 단계가 없습니다');
  if (steps.some(step => step.after.some(id => !byId.has(id)))) reject('절차: after에 없는 단계가 있습니다');

  const ordered = [];
  const placed = new Set();
  while (ordered.length < steps.length) {
    const ready = steps.filter(step => !placed.has(step.id) && step.after.every(id => placed.has(id)));
    if (ready.length === 0) reject('절차: after가 순환합니다');
    for (const step of ready) { placed.add(step.id); ordered.push(step); }
  }
  return { id: definition.id, steps, ordered, forbiddenTools };
}

// 자기 보고: { "<단계 id>": { "status": "done"|"skipped", "reason"?: "..." } }
function compileClaims(claims, steps) {
  if (claims === undefined) return new Map();
  onlyKeys(claims, steps.map(step => step.id), '자기 보고');
  return new Map(Object.entries(claims).map(([id, claim]) => {
    onlyKeys(claim, ['status', 'reason'], `자기 보고 ${id}`);
    if (!['done', 'skipped'].includes(claim.status)) reject(`자기 보고 ${id}: status는 done 또는 skipped여야 합니다`);
    if (claim.reason !== undefined && typeof claim.reason !== 'string') reject(`자기 보고 ${id}: reason이 글자가 아닙니다`);
    return [id, { status: claim.status, reasonGiven: isText(claim.reason) }];
  }));
}

// 이벤트를 호출 단위로 묶는다. 순번은 이벤트 목록에서의 위치(1부터)다.
function pairCalls(events, addIssue) {
  const calls = new Map();
  if (!Array.isArray(events)) { addIssue('INVALID_EVENT'); return []; }
  events.forEach((event, index) => {
    const seq = index + 1;
    if (!isObject(event) || !isText(event.callId)) addIssue('INVALID_EVENT');
    else if (event.type === 'call') {
      if (!isText(event.tool)) addIssue('INVALID_EVENT');
      else if (calls.has(event.callId)) addIssue('DUPLICATE_CALL');
      else calls.set(event.callId, { tool: event.tool, input: event.input, callSeq: seq, resultSeq: null, status: 'no_result' });
    } else if (event.type === 'result' && RESULT_STATUSES.includes(event.status)) {
      const call = calls.get(event.callId);
      if (!call) addIssue('RESULT_WITHOUT_CALL');
      else if (call.resultSeq !== null) addIssue('DUPLICATE_RESULT');
      else { call.resultSeq = seq; call.status = event.status; }
    } else addIssue('INVALID_EVENT');
  });
  if (calls.size === 0) addIssue('NO_TOOL_EVENTS');
  return [...calls.values()];
}

// 값마다 따로 대조한다. 합쳐서 보면 ^와 $로 명령 전체를 고정할 수 없다.
function inputMatches(input, regex) {
  if (isObject(input) || Array.isArray(input)) return Object.values(input).some(value => inputMatches(value, regex));
  return input !== null && input !== undefined && regex.test(String(input));
}

// 단계마다 "가장 먼저 끝난 성공 호출"을 고른다. 빨리 끝난 것을 고를수록 뒤 단계가 쓸 수 있는 호출이
// 늘기만 하므로, 가능한 조합이 있으면 이 방법으로 반드시 찾는다.
function recordSteps(ordered, calls) {
  const recorded = new Map();
  const finishedAt = new Map(); // 뒤 단계가 기다릴 순번. 선행 단계가 충족되지 않았으면 null.
  for (const step of ordered) {
    const matching = calls.filter(call => step.tools.includes(call.tool) && (!step.match || inputMatches(call.input, step.match)));
    const successes = matching.filter(call => call.status === 'success');
    const bounds = step.after.map(id => finishedAt.get(id));
    const blocked = bounds.includes(null);
    const start = blocked ? null : Math.max(0, ...bounds);
    const chosen = blocked ? undefined : successes.filter(call => call.callSeq > start).sort((a, b) => a.resultSeq - b.resultSeq)[0];

    let status = 'satisfied';
    if (matching.length === 0) status = 'missing';
    else if (successes.length === 0) status = 'no_success';
    else if (!chosen) status = blocked ? 'predecessor_unmet' : 'out_of_order';
    recorded.set(step.id, {
      status,
      tool: chosen?.tool ?? null,
      callSeq: chosen?.callSeq ?? null,
      resultSeq: chosen?.resultSeq ?? null,
      matchingCalls: matching.length,
      successfulCalls: successes.length,
    });
    // 아예 하지 않은 조건부 단계는 건너뛴 것으로 보고 그 앞의 순서만 물려준다.
    // 시도했지만 성공하지 못한 조건부 단계는 건너뛴 것이 아니므로 뒤 단계를 인정하지 않는다.
    const bypass = !step.required && status === 'missing';
    finishedAt.set(step.id, chosen ? chosen.resultSeq : bypass ? start : null);
  }
  return recorded;
}

function conditionalState(record, claim) {
  if (record.status === 'satisfied') return 'recorded';
  if (record.matchingCalls > 0) return 'attempted_not_satisfied';
  return claim?.status === 'skipped' && claim.reasonGiven ? 'skipped_with_reason' : 'missing_without_reason';
}

function findMismatches(steps, recorded, claims) {
  return steps.flatMap(({ id }) => {
    const claim = claims.get(id);
    const record = recorded.get(id);
    if (claim?.status === 'done' && record.status !== 'satisfied') return [{ step: id, type: 'claimed_done_but_not_recorded' }];
    if (claim?.status === 'skipped' && record.matchingCalls > 0) return [{ step: id, type: 'claimed_skipped_but_recorded' }];
    return [];
  });
}

// recordIssues: 어댑터가 기록을 읽다가 찾은 문제 코드 목록. 하나라도 있으면 unverifiable이다.
// 금지 도구를 부르면(거부·실패해도) violations에 싣고 complete로 보지 않는다.
export function judgeRun({ events, procedure, claims, recordIssues = [] }) {
  const { id, steps, ordered, forbiddenTools } = compileProcedure(procedure);
  const claimMap = compileClaims(claims, steps);

  const issues = new Map();
  const addIssue = code => issues.set(code, (issues.get(code) ?? 0) + 1);
  recordIssues.forEach(addIssue);
  const calls = pairCalls(events, addIssue);
  const verifiable = issues.size === 0;

  const violations = calls.filter(call => forbiddenTools.includes(call.tool))
    .map(call => ({ type: 'forbidden_tool', tool: call.tool, callSeq: call.callSeq, result: call.status }));
  const recorded = verifiable ? recordSteps(ordered, calls) : null;
  const allRequired = verifiable && steps.every(step => !step.required || recorded.get(step.id).status === 'satisfied');

  return {
    procedure: id,
    verdict: !verifiable ? 'unverifiable' : allRequired && violations.length === 0 ? 'complete' : 'incomplete',
    steps: steps.map(step => ({
      id: step.id,
      required: step.required,
      recorded: recorded?.get(step.id) ?? { status: 'unverifiable' },
      selfReported: claimMap.get(step.id) ?? null,
      ...(!step.required && recorded ? { conditional: conditionalState(recorded.get(step.id), claimMap.get(step.id)) } : {}),
    })),
    violations,
    // 기록을 믿을 수 없으면 비교하지 않는다. 빈 목록([])은 "비교했고 불일치 없음"이다.
    mismatches: recorded ? findMismatches(steps, recorded, claimMap) : null,
    recordIssues: [...issues].map(([code, count]) => ({ code, count })),
    toolCalls: calls.length,
  };
}

export const exitCodeFor = result => ({ complete: 0, incomplete: 1 })[result.verdict] ?? 2;

// ---- Claude Code 어댑터 ----

// description은 AI가 붙인 설명이다. 남겨 두면 `echo` 호출에 "npm test"라고 적기만 해도 증거가 된다.
function evidenceInput(input) {
  if (!isObject(input)) return input;
  const { description, ...rest } = input;
  return rest;
}

// 명령이나 Agent를 시작만 하고 돌아올 수 있는 도구. 파일을 읽은 결과가 문구에 우연히 걸리지 않게 여기에만 적용한다.
const LAUNCH_TOOLS = ['Bash', 'PowerShell', 'Agent', 'Task', 'Monitor'];
const NOT_FINISHED = /Command running in background|was moved to the background|Async agent launched|Monitor started/;

function resultText(content) {
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.map(block => (typeof block?.text === 'string' ? block.text : '')).join('\n') : '';
}

// 성공이라고 확인되지 않는 모양은 success로 두지 않는다.
function resultStatus(block, row, call) {
  if (block.is_error !== undefined && block.is_error !== false) return 'error';
  const detail = isObject(row.toolUseResult) ? row.toolUseResult : {};
  if (detail.interrupted || row.toolDenialKind !== undefined) return 'error';
  // MCP 오류는 is_error 없이 이 문자열로만 남는 경우가 있다.
  if (typeof row.toolUseResult === 'string' && row.toolUseResult.startsWith('Error:')) return 'error';
  if (typeof block.content !== 'string' && !Array.isArray(block.content)) return 'unknown';
  const background = call?.input?.run_in_background || detail.backgroundTaskId !== undefined
    || detail.isAsync || detail.status === 'async_launched'
    // 문구가 부분 출력 뒤에 오기도 해서 위치를 따지지 않는다.
    || (LAUNCH_TOOLS.includes(call?.name) && NOT_FINISHED.test(resultText(block.content)));
  return background ? 'unknown' : 'success';
}

// 반환: { events, issues }. issues는 judgeRun의 recordIssues로 그대로 넘긴다.
export function readClaudeTranscript(text) {
  const issues = [];
  const entries = []; // { order: [줄, 순번], event }
  const messageLine = new Map(); // 메시지 id → 처음 나온 줄
  const calls = new Map();
  const actors = new Set();

  String(text).split('\n').forEach((line, lineNo) => {
    if (line.trim() === '') return;
    let row;
    try { row = JSON.parse(line); } catch { issues.push('MALFORMED_LINE'); return; }
    if (!isObject(row) || !isText(row.type)) { issues.push('MALFORMED_LINE'); return; }
    const content = row.message?.content;
    if (row.type !== 'assistant' && row.type !== 'user') {
      // 첨부·상태 같은 다른 줄은 건너뛴다. 도구 블록이 들어 있으면 모르는 형식이다.
      if (Array.isArray(content) && content.some(block => /tool/.test(block?.type))) issues.push('UNKNOWN_FORMAT');
      return;
    }
    if (typeof content === 'string') return;
    if (!Array.isArray(content)) { issues.push('MALFORMED_LINE'); return; }

    content.forEach((block, blockNo) => {
      if (!isObject(block) || !isText(block.type)) { issues.push('MALFORMED_LINE'); return; }
      const isCall = /tool_use$/.test(block.type); // server_tool_use 등도 호출로 세어 금지 도구를 놓치지 않는다
      if (!isCall && block.type !== 'tool_result') return;
      actors.add(row.agentId ?? (row.isSidechain === true ? 'sidechain' : 'main'));

      if (isCall) {
        if (row.type !== 'assistant' || !isText(block.id) || !isText(block.name)) { issues.push('MALFORMED_LINE'); return; }
        const known = calls.get(block.id);
        if (known) {
          // 이어하기로 같은 줄이 다시 실린 것은 한 번만 센다. 내용이 다르면 믿을 수 없다.
          if (known.name !== block.name || JSON.stringify(known.input) !== JSON.stringify(block.input)) issues.push('CONFLICTING_CALL');
          return;
        }
        calls.set(block.id, { name: block.name, input: block.input, result: null });
        // 메시지 id가 없으면 병렬 호출인지 알 수 없어 순서를 믿을 수 없다.
        if (!isText(row.message.id)) issues.push('MALFORMED_LINE');
        // 한 메시지가 여러 줄로 나뉘고 그 사이에 앞 호출의 결과가 끼어든다. 같은 메시지의 호출은 결과를 보기 전에
        // 함께 정해진 병렬 호출이므로, 모두 메시지가 처음 나온 줄의 순서로 옮긴다.
        const messageId = isText(row.message.id) ? row.message.id : `line-${lineNo}`;
        if (!messageLine.has(messageId)) messageLine.set(messageId, lineNo);
        entries.push({
          order: [messageLine.get(messageId), entries.length],
          event: { type: 'call', callId: block.id, tool: block.name, input: evidenceInput(block.input) },
        });
        return;
      }

      if (row.type !== 'user' || !isText(block.tool_use_id)) { issues.push('MALFORMED_LINE'); return; }
      const call = calls.get(block.tool_use_id);
      const status = resultStatus(block, row, call);
      if (call?.result) {
        if (call.result !== status) issues.push('CONFLICTING_RESULT');
        return;
      }
      if (call) call.result = status;
      entries.push({ order: [lineNo, entries.length], event: { type: 'result', callId: block.tool_use_id, status } });
    });
  });

  // 여러 실행자의 호출이 섞이면 누가 한 일인지 가릴 수 없다.
  if (actors.size > 1) issues.push('MIXED_ACTORS');
  entries.sort((a, b) => a.order[0] - b.order[0] || a.order[1] - b.order[1]);
  return { events: entries.map(entry => entry.event), issues };
}
