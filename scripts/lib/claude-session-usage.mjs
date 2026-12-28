// Claude Code 세션 JSONL(~/.claude/projects/<slug>/<sessionId>.jsonl)에서 오늘 토큰 사용량을 집계한다.
// 순수 함수 위주다. 파일 읽기는 collectClaudeUsage 한 곳뿐이다.
//
// 원칙
// - 허용 목록 필드만 읽는다. message.content, last-prompt, attachment 등 원문은 어떤 경로로도 복사하지 않는다.
// - 한 API 요청은 여러 줄로 기록되므로 requestId(없으면 message.id) 기준으로 한 번만 센다.
// - 없거나 정수가 아닌 값은 0이 아니라 null(UNKNOWN)이다. 합계에서는 제외하고 미확인 건수로 따로 보여준다.
// - 파일 경로(슬러그에 cwd가 들어간다)는 결과에 넣지 않는다.

import fs from "node:fs";
import path from "node:path";

export const USAGE_SCHEMA = "oh-my-ai.usage-today.v1";
export const SOURCES_MISSING = Object.freeze(["codex", "claude-otel"]);
export const PARTIAL_NOTICE = "부분 합계: Claude JSONL만, Codex 미포함";
export const TOKEN_FIELDS = Object.freeze(["input", "output", "thinking", "cacheRead", "cacheWrite1h", "cacheWrite5m"]);
export const GROUP_BY_VALUES = Object.freeze(["model", "agent"]);
// 어드바이저(advisor) 사용량은 실행자 토큰(TOKEN_FIELDS)과 따로 센다. 실행자 합계에는 섞지 않는다.
export const ADVISOR_TOKEN_FIELDS = Object.freeze(["input", "output", "cacheRead", "cacheWrite"]);
const ADVISOR_ITERATION_TYPE = "advisor_message";
// 실험 arm 이름. 저장소 밖으로 나가는 식별자라 자유 문자열을 막는다. 값은 요약 출력에만 그대로 쓴다.
export const EXPERIMENT_ARM_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u;
const EXPERIMENT_ARM_ENV = "HARNESS_EXPERIMENT_ARM";
// 하위 에이전트 meta.json 은 agentType 한 필드만 읽는다. description 등 자유 텍스트 필드는 읽지도 출력하지도 않는다.
const AGENT_ID_RE = /^[A-Za-z0-9_-]{1,64}$/u;
const AGENT_TYPE_RE = /^[A-Za-z0-9_-]{1,64}$/u;
const AGENT_META_MAX_BYTES = 64 * 1024;
const RESERVED_AGENT_TYPES = Object.freeze(["main", "UNKNOWN"]);
const TOKEN_LABELS = Object.freeze({
  input: "입력",
  output: "출력",
  thinking: "추론(참고, 합계 미포함)",
  cacheRead: "캐시 읽기",
  cacheWrite1h: "캐시 쓰기 1h",
  cacheWrite5m: "캐시 쓰기 5m",
});
function asInt(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function asStr(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed.length > 256 || /[\u0000-\u001f\u007f]/u.test(trimmed)) return null;
  return trimmed;
}

function asObj(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : null;
}

// 어드바이저 사용량 한 요청 분. 관측 근거가 없으면 null(UNKNOWN)이다(0으로 채우지 않는다).
// - 관측 근거는 top.advisorModel 이 있거나 type=advisor_message 항목이 1건 이상인 경우뿐이다.
//   실제 JSONL 은 어드바이저를 쓰지 않은 일반 요청에도 usage.iterations(type 은 message 등)를 남기므로,
//   iterations 가 있다는 사실만으로는 관측으로 보지 않는다.
// - iterations 가 있고 근거가 있으면 advisor_message 항목 수가 호출 수다.
// - iterations 가 없고 advisorModel 만 있으면 호출 수는 null(UNKNOWN), 모델만 알려진다.
// - 토큰은 advisor_message 항목들의 합이다. 필드가 하나라도 없으면 그 필드는 null(부분 합을 전체처럼 쓰지 않는다).
// - cacheWrite 는 1h + 5m 이고, 한쪽이라도 없으면 null이다.
function parseAdvisor(top, rawUsage) {
  const modelTop = asStr(top.advisorModel);
  const iterations = Array.isArray(rawUsage.iterations) ? rawUsage.iterations : null;

  const models = new Set(modelTop === null ? [] : [modelTop]);
  const sums = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const missing = new Set();
  let calls = 0;
  for (const item of iterations ?? []) {
    const it = asObj(item);
    if (it?.type !== ADVISOR_ITERATION_TYPE) continue;
    calls += 1;
    const itModel = asStr(it.model);
    if (itModel !== null) models.add(itModel);
    const cc = asObj(it.cache_creation);
    const w1h = asInt(cc?.ephemeral_1h_input_tokens);
    const w5m = asInt(cc?.ephemeral_5m_input_tokens);
    const values = {
      input: asInt(it.input_tokens),
      output: asInt(it.output_tokens),
      cacheRead: asInt(it.cache_read_input_tokens),
      cacheWrite: w1h === null || w5m === null ? null : w1h + w5m,
    };
    for (const field of ADVISOR_TOKEN_FIELDS) {
      if (values[field] === null) missing.add(field);
      else sums[field] += values[field];
    }
  }

  // 근거가 없으면(advisorModel 없음, advisor_message 0건) 관측 없음이다. iterations 존재만으로는 관측으로 보지 않는다.
  if (modelTop === null && calls === 0) return null;

  const tokens = {};
  for (const field of ADVISOR_TOKEN_FIELDS) {
    tokens[field] = iterations === null || missing.has(field) ? null : sums[field];
  }
  return { models: [...models].sort(), calls: iterations === null ? null : calls, tokens };
}

// 로컬 시간대 기준 "오늘" 구간. 날짜 문자열도 로컬 기준이다.
export function todayWindow(now = new Date()) {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const pad = (n) => String(n).padStart(2, "0");
  const date = `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`;
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || "UNKNOWN";
  return { date, timezone, startMs: start.getTime(), endMs: end.getTime() };
}

// text 한 덩어리를 요청 단위 record 배열로 바꾼다. 같은 파일 안의 중복 행은 여기서 제거한다.
// file 인자는 진단용으로만 받고 결과에는 저장하지 않는다(경로에 cwd가 들어간다).
export function parseClaudeSessionJsonl(text, { file = null, surface = "UNKNOWN" } = {}) {
  const stats = { linesRead: 0, malformedLines: 0, requestsSeen: 0, duplicateRowsRemoved: 0, unkeyedRows: 0 };
  const records = [];
  const seen = new Set();

  for (const line of String(text ?? "").split("\n")) {
    if (line.trim() === "") continue;
    stats.linesRead += 1;

    let row;
    try {
      row = JSON.parse(line);
    } catch {
      stats.malformedLines += 1;
      continue;
    }
    const top = asObj(row);
    if (!top) {
      stats.malformedLines += 1;
      continue;
    }
    if (top.type !== "assistant") continue;

    const message = asObj(top.message);
    const usage = asObj(message?.usage);
    if (!usage) continue;

    const requestId = asStr(top.requestId);
    const messageId = asStr(message.id);
    const key = requestId ?? messageId;
    if (key === null) {
      stats.unkeyedRows += 1;
      continue;
    }
    stats.requestsSeen += 1;
    if (seen.has(key)) {
      stats.duplicateRowsRemoved += 1;
      continue;
    }
    seen.add(key);

    const details = asObj(usage.output_tokens_details);
    const cacheCreation = asObj(usage.cache_creation);
    records.push({
      source: { runtime: "claude", surface, collector: "jsonl" },
      scope: {
        sessionId: asStr(top.sessionId),
        turnIndex: null,
        agent: top.isSidechain === true ? "sidechain" : "main",
        agentId: asStr(top.agentId),
        agentType: null,
        repo: null,
        workRef: null,
      },
      identity: {
        requestId: requestId ?? messageId,
        messageId,
        model: asStr(message.model),
        requestedModel: asStr(top.requestedModel) ?? asStr(message.requestedModel),
        effort: asStr(top.effort),
        ts: asStr(top.timestamp),
      },
      usage: {
        input: asInt(usage.input_tokens),
        output: asInt(usage.output_tokens),
        thinking: asInt(details?.thinking_tokens),
        cacheRead: asInt(usage.cache_read_input_tokens),
        cacheWrite1h: asInt(cacheCreation?.ephemeral_1h_input_tokens),
        cacheWrite5m: asInt(cacheCreation?.ephemeral_5m_input_tokens),
        advisor: parseAdvisor(top, usage),
      },
      accuracy: { usage: "observed", identity: "observed", scope: "observed" },
    });
  }

  return { records, stats };
}

// 여러 파일의 record를 합친다. 같은 requestId는 처음 나온 것 하나만 남긴다.
export function mergeRecords(recordGroups) {
  const seen = new Set();
  const merged = [];
  let removed = 0;
  for (const group of recordGroups) {
    for (const record of group) {
      const key = record.identity.requestId;
      if (seen.has(key)) {
        removed += 1;
        continue;
      }
      seen.add(key);
      merged.push(record);
    }
  }
  return { records: merged, duplicatesRemoved: removed };
}

function sumField(records, field) {
  // 기록이 0건이면 관측된 미확인 값도 없으므로 0이다.
  if (records.length === 0) return { total: 0, unknown: 0 };
  let total = null;
  let unknown = 0;
  for (const record of records) {
    const value = record.usage[field];
    if (value === null) {
      unknown += 1;
      continue;
    }
    total = (total ?? 0) + value;
  }
  return { total, unknown };
}

// 어드바이저 관측이 없는 요청(advisor === null)은 세지 않는다. observedRequests 가 0이면 어드바이저 줄을 출력하지 않는다.
function summarizeAdvisor(records) {
  let observedRequests = 0;
  let callsSum = 0;
  let callsKnown = 0;
  let callsUnknownRequests = 0;
  const models = new Set();
  const sums = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const known = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const unknown = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const record of records) {
    const advisor = record.usage.advisor;
    if (advisor === null) continue;
    observedRequests += 1;
    for (const model of advisor.models) models.add(model);
    if (advisor.calls === null) callsUnknownRequests += 1;
    else {
      callsSum += advisor.calls;
      callsKnown += 1;
    }
    for (const field of ADVISOR_TOKEN_FIELDS) {
      const value = advisor.tokens[field];
      if (value === null) unknown[field] += 1;
      else {
        sums[field] += value;
        known[field] += 1;
      }
    }
  }
  const tokens = {};
  for (const field of ADVISOR_TOKEN_FIELDS) tokens[field] = known[field] > 0 ? sums[field] : null;
  return {
    observedRequests,
    calls: callsKnown > 0 ? callsSum : null,
    callsUnknownRequests,
    models: [...models].sort(),
    tokens,
    unknown,
  };
}

function summarizeGroup(records) {
  const tokens = {};
  const unknown = {};
  for (const field of TOKEN_FIELDS) {
    const { total, unknown: count } = sumField(records, field);
    tokens[field] = total;
    unknown[field] = count;
  }
  return { requests: records.length, tokens, unknown, advisor: summarizeAdvisor(records) };
}

// window가 있으면 그 구간의 record만 센다. 시각이 없거나 깨진 record는 집계에서 빼고 건수만 보고한다.
export function summarizeUsage(records, { groupBy = null, window = null, coverage = null, experiment = null } = {}) {
  const inWindow = [];
  let excludedOutsideWindow = 0;
  let excludedNoTimestamp = 0;
  for (const record of records) {
    if (!window) {
      inWindow.push(record);
      continue;
    }
    const ms = record.identity.ts === null ? NaN : Date.parse(record.identity.ts);
    if (!Number.isFinite(ms)) {
      excludedNoTimestamp += 1;
      continue;
    }
    if (ms < window.startMs || ms >= window.endMs) {
      excludedOutsideWindow += 1;
      continue;
    }
    inWindow.push(record);
  }

  const summary = {
    schema: USAGE_SCHEMA,
    groupBy,
    period: window ? { date: window.date, timezone: window.timezone } : null,
    scope: { runtime: "claude", surface: "UNKNOWN", partial: true, notice: PARTIAL_NOTICE, sourcesMissing: [...SOURCES_MISSING] },
    coverage: coverage ? { ...coverage } : null,
    experiment: experiment ? { arm: experiment.arm } : null,
    excluded: { outsideWindow: excludedOutsideWindow, noTimestamp: excludedNoTimestamp },
    totals: summarizeGroup(inWindow),
    groups: null,
    records: inWindow,
  };

  if (groupBy === "model") {
    const byModel = new Map();
    for (const record of inWindow) {
      const key = record.identity.model ?? "UNKNOWN";
      if (!byModel.has(key)) byModel.set(key, []);
      byModel.get(key).push(record);
    }
    summary.groups = [...byModel.keys()].sort().map((model) => ({ model, ...summarizeGroup(byModel.get(model)) }));
  }

  if (groupBy === "agent") {
    // main 이 맨 앞, UNKNOWN 이 맨 뒤, 나머지는 이름순. 메인 세션은 에이전트 개수를 세지 않는다.
    const byAgent = new Map();
    for (const record of inWindow) {
      const key = record.scope.agent === "main" ? "main" : (record.scope.agentType ?? "UNKNOWN");
      if (!byAgent.has(key)) byAgent.set(key, []);
      byAgent.get(key).push(record);
    }
    const rank = (name) => (name === "main" ? 0 : name === "UNKNOWN" ? 2 : 1);
    const keys = [...byAgent.keys()].sort((a, b) => rank(a) - rank(b) || (a < b ? -1 : a > b ? 1 : 0));
    summary.groups = keys.map((agentType) => {
      const records = byAgent.get(agentType);
      const distinctAgents = agentType === "main"
        ? null
        : new Set(records.map((r) => r.scope.agentId).filter((id) => id !== null)).size;
      return { agentType, distinctAgents, ...summarizeGroup(records) };
    });
  }
  return summary;
}

function listJsonlFiles(root) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(root);
  return out;
}

// 하위 에이전트 한 명의 meta.json(agent-<agentId>.meta.json)에서 agentType만 꺼낸다.
// 파싱 오류 메시지는 버린다(JSON.parse 메시지에는 원문 조각이 들어갈 수 있다). 파일 경로는 반환하지 않는다.
function readAgentMeta(dir, agentId) {
  const invalid = { status: "invalid", agentType: "UNKNOWN" };
  if (!AGENT_ID_RE.test(agentId)) return invalid; // 경로 조립 전에 막는다(../ 방지).
  const file = path.join(dir, `agent-${agentId}.meta.json`);
  let stat;
  try {
    stat = fs.lstatSync(file);
  } catch (error) {
    return error?.code === "ENOENT" ? { status: "missing", agentType: "UNKNOWN" } : invalid;
  }
  if (!stat.isFile() || stat.size > AGENT_META_MAX_BYTES) return invalid;
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return invalid;
  }
  const agentType = asObj(meta)?.agentType;
  if (typeof agentType !== "string" || !AGENT_TYPE_RE.test(agentType) || RESERVED_AGENT_TYPES.includes(agentType)) return invalid;
  return { status: "read", agentType };
}

// agentId 가 없는 하위 행은 meta 를 찾을 수 없으므로 UNKNOWN 으로 두고 meta 건수에 넣지 않는다.
function resolveAgentType(dir, agentId, cache, agentMeta) {
  if (agentId === null) return "UNKNOWN";
  const key = `${dir}\u0000${agentId}`;
  if (!cache.has(key)) {
    const { status, agentType } = readAgentMeta(dir, agentId);
    agentMeta[status] += 1;
    cache.set(key, agentType);
  }
  return cache.get(key);
}

// 디렉터리를 훑어 record를 모은다. window.startMs 이전에 수정된 파일은 열지 않는다.
// (오늘 기록이 있는 파일은 오늘 수정되므로 이 생략은 결과를 바꾸지 않는다.)
export function collectClaudeUsage({ root, window }) {
  const coverage = {
    rootFound: false,
    files: 0,
    filesSkippedBeforeWindow: 0,
    filesUnreadable: 0,
    linesRead: 0,
    malformedLines: 0,
    requestsSeen: 0,
    requestsDeduped: 0,
    duplicateRowsRemoved: 0,
    unkeyedRows: 0,
    agentMeta: { read: 0, missing: 0, invalid: 0 },
    sourcesMissing: [...SOURCES_MISSING],
  };
  const agentTypeCache = new Map();
  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) return { records: [], coverage };
  coverage.rootFound = true;

  const groups = [];
  for (const file of listJsonlFiles(root)) {
    let mtimeMs;
    try {
      mtimeMs = fs.statSync(file).mtimeMs;
    } catch {
      coverage.filesUnreadable += 1;
      continue;
    }
    if (window && mtimeMs < window.startMs) {
      coverage.filesSkippedBeforeWindow += 1;
      continue;
    }
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      coverage.filesUnreadable += 1;
      continue;
    }
    coverage.files += 1;
    const { records, stats } = parseClaudeSessionJsonl(text, { file });
    coverage.linesRead += stats.linesRead;
    coverage.malformedLines += stats.malformedLines;
    coverage.requestsSeen += stats.requestsSeen;
    coverage.duplicateRowsRemoved += stats.duplicateRowsRemoved;
    coverage.unkeyedRows += stats.unkeyedRows;
    const dir = path.dirname(file);
    for (const record of records) {
      if (record.scope.agent !== "sidechain") continue;
      record.scope.agentType = resolveAgentType(dir, record.scope.agentId, agentTypeCache, coverage.agentMeta);
    }
    groups.push(records);
  }

  const merged = mergeRecords(groups);
  coverage.requestsDeduped = merged.records.length;
  coverage.duplicateRowsRemoved += merged.duplicatesRemoved;
  return { records: merged.records, coverage };
}

// 어드바이저 줄. 관측이 없으면 null을 돌려 줄 자체를 빼므로 기존 출력은 그대로 남는다.
function advisorLine(advisor) {
  if (!advisor || advisor.observedRequests === 0) return null;
  const models = advisor.models.length > 0 ? advisor.models.join(", ") : "UNKNOWN";
  const t = advisor.tokens;
  const u = advisor.unknown;
  return `어드바이저(advisor, 실행자 토큰과 별도) 모델 ${models} · 호출 ${formatPartial(advisor.calls, advisor.callsUnknownRequests)} · 입력 ${formatPartial(t.input, u.input)} · 출력 ${formatPartial(t.output, u.output)} · 캐시 읽기 ${formatPartial(t.cacheRead, u.cacheRead)} · 캐시 쓰기 ${formatPartial(t.cacheWrite, u.cacheWrite)}`;
}

// 사람이 읽는 한국어 출력. 미확인(null)은 0이 아니라 UNKNOWN으로 쓴다.
export function renderUsageText(summary) {
  const fmt = (v) => (v === null ? "UNKNOWN" : v.toLocaleString("en-US"));
  const lines = [];
  const period = summary.period ? `${summary.period.date} (로컬 시간대 ${summary.period.timezone})` : "UNKNOWN";
  lines.push(`Claude 사용량 · 오늘 ${period}`);
  lines.push(PARTIAL_NOTICE);
  lines.push(`미수집 소스: ${summary.scope.sourcesMissing.join(", ")}`);
  if (summary.experiment) lines.push(`실험 arm: ${summary.experiment.arm} (관측 태그만, 저장·비교 없음)`);
  if (summary.coverage && !summary.coverage.rootFound) {
    lines.push("Claude 세션 기록 폴더를 찾지 못했습니다. --root 로 지정할 수 있습니다.");
  }

  const block = (title, data) => {
    lines.push(title);
    lines.push(`  요청 ${data.requests}건`);
    for (const field of TOKEN_FIELDS) {
      lines.push(`  ${TOKEN_LABELS[field]} ${fmt(data.tokens[field])}`);
    }
    const unknownParts = TOKEN_FIELDS.filter((f) => data.unknown[f] > 0).map((f) => `${TOKEN_LABELS[f]} ${data.unknown[f]}건`);
    if (unknownParts.length > 0) lines.push(`  미확인으로 제외(UNKNOWN): ${unknownParts.join(" / ")}`);
    const advisor = advisorLine(data.advisor);
    if (advisor) lines.push(`  ${advisor}`);
  };

  block("합계", summary.totals);
  if (summary.totals.requests === 0) lines.push("오늘 기록된 요청이 없습니다.");
  if (summary.groups) {
    const byAgent = summary.groupBy === "agent";
    if (summary.groups.length === 0) lines.push(byAgent ? "에이전트별: 오늘 기록 없음" : "모델별: 오늘 기록 없음");
    for (const group of summary.groups) block(byAgent ? agentGroupLabel(group) : `모델 ${group.model}`, group);
    if (byAgent && summary.groups.some((g) => g.agentType === "UNKNOWN")) {
      lines.push("UNKNOWN: meta.json 이 없거나 잘못됐거나, agentId 가 없는 하위 에이전트 행입니다.");
    }
  }

  if (summary.coverage) {
    const c = summary.coverage;
    lines.push(
      `읽은 파일 ${c.files}개 기준(오늘 아닌 파일은 열지 않음): 줄 ${c.linesRead} · 잘못된 줄 ${c.malformedLines} · 요청 행 ${c.requestsSeen} → 중복 제거 후 요청 ${c.requestsDeduped}건 · 중복 행 제외 ${c.duplicateRowsRemoved} · 요청 키 없는 행 ${c.unkeyedRows}`,
    );
    if (summary.groupBy === "agent" && c.agentMeta) {
      lines.push(`하위 에이전트 meta.json: 읽음 ${c.agentMeta.read} · 없음 ${c.agentMeta.missing} · 잘못됨 ${c.agentMeta.invalid} (agentType 필드만 사용)`);
    }
  }
  lines.push(`기간 밖 제외 ${summary.excluded.outsideWindow}건 · 시각 없는 행 제외 ${summary.excluded.noTimestamp}건`);
  lines.push("추론 토큰은 출력과 겹칠 수 있어 별도 표시만 하고 합계에 넣지 않았습니다(겹침 여부 미확인).");
  return `${lines.join("\n")}\n`;
}

const USAGE_TEXT = [
  "usage: oh-my-ai usage today [--group-by model|agent] [--json] [--root <dir>] [--arm <name>]",
  "usage: oh-my-ai usage session [--session <id>] [--f1] [--json] [--root <dir>] [--arm <name>]",
];

// --arm 값이 있으면 우선하고, 없으면 HARNESS_EXPERIMENT_ARM 을 쓴다. 둘 다 없으면 null(태그 없음).
// 잘못된 값은 메시지에 되돌려 쓰지 않는다(임의 문자열이 출력에 섞이지 않게).
function pickExperimentArm(flag, env) {
  const raw = flag ?? (env[EXPERIMENT_ARM_ENV] || null);
  if (raw === null) return { ok: true, experiment: null };
  if (!EXPERIMENT_ARM_RE.test(raw)) return { ok: false };
  return { ok: true, experiment: { arm: raw } };
}
const ARM_INVALID_MESSAGE = "invalid experiment arm: 영문·숫자로 시작하는 영문·숫자·._- 1~32자여야 합니다 (--arm 또는 HARNESS_EXPERIMENT_ARM)";

function agentGroupLabel(group) {
  if (group.agentType === "main") return "main";
  return group.distinctAgents > 0 ? `${group.agentType} (에이전트 ${group.distinctAgents}개)` : group.agentType;
}

// CLI 인자 처리. 반환값은 종료 코드다. 잘못된 인자는 2.
export function runUsageCommand(argv, { env = process.env, now = new Date(), stdout, stderr } = {}) {
  const fail = (message) => {
    stderr.write(`${message}\n`);
    for (const line of USAGE_TEXT) stderr.write(`${line}\n`);
    return 2;
  };

  if (argv[0] === "session") return runUsageSessionCommand(argv.slice(1), { env, stdout, stderr });
  if (argv[0] !== "today") return fail(argv[0] ? `unknown usage subcommand: ${argv[0]}` : "usage subcommand required: today|session");

  let groupBy = null;
  let json = false;
  let root = null;
  let arm = null;
  const rest = argv.slice(1);
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--json") {
      if (json) return fail("--json given more than once");
      json = true;
    } else if (arg === "--group-by") {
      if (groupBy !== null) return fail("--group-by given more than once");
      const value = rest[i + 1];
      if (!GROUP_BY_VALUES.includes(value)) return fail(`--group-by supports only "model" or "agent" (got: ${value ?? "nothing"})`);
      groupBy = value;
      i += 1;
    } else if (arg === "--root") {
      if (root !== null) return fail("--root given more than once");
      const value = rest[i + 1];
      if (typeof value !== "string" || value === "" || value.startsWith("--")) return fail("--root requires a directory");
      root = value;
      i += 1;
    } else if (arg === "--arm") {
      if (arm !== null) return fail("--arm given more than once");
      const value = rest[i + 1];
      if (typeof value !== "string" || value === "" || value.startsWith("--")) return fail("--arm requires a name");
      arm = value;
      i += 1;
    } else {
      return fail(`unknown argument: ${arg}`);
    }
  }
  const picked = pickExperimentArm(arm, env);
  if (!picked.ok) return fail(ARM_INVALID_MESSAGE);

  const home = env.HOME || "";
  const resolvedRoot = root ?? path.join(home, ".claude", "projects");
  const window = todayWindow(now);
  const { records, coverage } = collectClaudeUsage({ root: resolvedRoot, window });
  const summary = summarizeUsage(records, { groupBy, window, coverage, experiment: picked.experiment });

  if (json) {
    stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  } else {
    stdout.write(renderUsageText(summary));
  }
  return 0;
}

// ---------------------------------------------------------------------------
// usage session (RPL-141): 세션 하나(메인 + 하위 에이전트)의 전체 기간 사용량.
// 레이아웃: <root>/<slug>/<sessionId>.jsonl 과 <root>/<slug>/<sessionId>/subagents/agent-<id>.jsonl(+ .meta.json).
// ---------------------------------------------------------------------------

export const SESSION_USAGE_SCHEMA = "oh-my-ai.usage-session.v1";
export const SESSION_ID_RE = /^[A-Za-z0-9-]{1,64}$/u;
const SESSION_SCOPE_NOTICE = "범위: 이 세션만 · Codex·다른 세션 미포함 · 추론 토큰은 출력과 겹칠 수 있어 별도";

function readDirSafe(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

// 메인 세션 파일만 나열한다(<root>/<slug>/<id>.jsonl). 심링크와 하위 디렉터리는 제외한다.
function listMainSessions(root) {
  const out = [];
  for (const slug of readDirSafe(root)) {
    if (!slug.isDirectory()) continue;
    const slugDir = path.join(root, slug.name);
    for (const entry of readDirSafe(slugDir)) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const sessionId = entry.name.slice(0, -".jsonl".length);
      if (!SESSION_ID_RE.test(sessionId)) continue;
      const file = path.join(slugDir, entry.name);
      let mtimeMs;
      try {
        mtimeMs = fs.statSync(file).mtimeMs;
      } catch {
        continue;
      }
      out.push({ sessionId, slugDir, file, mtimeMs });
    }
  }
  // 최신 수정 시각이 앞. 같은 시각이면 세션 id 순(결정적 선택).
  return out.sort((a, b) => b.mtimeMs - a.mtimeMs || (a.sessionId < b.sessionId ? -1 : a.sessionId > b.sessionId ? 1 : 0));
}

// 기본 세션: 가장 최근에 수정된 메인 세션 id. 없으면 null.
export function findLatestMainSession(root) {
  return listMainSessions(root)[0] ?? null;
}

// 세션 하나를 메인 파일과 subagents/*.jsonl 전체 기간으로 모은다. 같은 requestId는 한 번만 센다.
// 하위 에이전트 파일의 행은 isSidechain 값과 무관하게 sidechain 으로 취급하고 meta.json 의 agentType 으로 묶는다.
export function collectClaudeSessionUsage({ root, sessionId }) {
  const coverage = {
    rootFound: false,
    sessionFound: false,
    files: 0,
    subagentFiles: 0,
    filesUnreadable: 0,
    linesRead: 0,
    malformedLines: 0,
    requestsSeen: 0,
    requestsDeduped: 0,
    duplicateRowsRemoved: 0,
    unkeyedRows: 0,
    agentMeta: { read: 0, missing: 0, invalid: 0 },
    sourcesMissing: [...SOURCES_MISSING],
  };
  let stat;
  try {
    stat = fs.statSync(root);
  } catch {
    stat = null;
  }
  if (!stat || !stat.isDirectory()) return { records: [], coverage };
  coverage.rootFound = true;
  if (!SESSION_ID_RE.test(sessionId)) return { records: [], coverage };

  const main = listMainSessions(root).find((candidate) => candidate.sessionId === sessionId);
  if (!main) return { records: [], coverage };
  coverage.sessionFound = true;

  const subDir = path.join(main.slugDir, sessionId, "subagents");
  const sources = [{ file: main.file, subagent: false }];
  for (const entry of readDirSafe(subDir)) {
    if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
    sources.push({ file: path.join(subDir, entry.name), subagent: true });
    coverage.subagentFiles += 1;
  }

  const agentTypeCache = new Map();
  const groups = [];
  let mainWake = null;
  for (const { file, subagent } of sources) {
    let text;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      coverage.filesUnreadable += 1;
      continue;
    }
    coverage.files += 1;
    // 메인 세션 파일만 행 순서대로 읽어 깨어난 원인을 붙인다(하위 에이전트 파일은 원인 구분 없이 sidechain 으로 센다).
    if (!subagent) mainWake = analyzeMainWakeText(text);
    const { records, stats } = parseClaudeSessionJsonl(text, { file });
    coverage.linesRead += stats.linesRead;
    coverage.malformedLines += stats.malformedLines;
    coverage.requestsSeen += stats.requestsSeen;
    coverage.duplicateRowsRemoved += stats.duplicateRowsRemoved;
    coverage.unkeyedRows += stats.unkeyedRows;
    for (const record of records) {
      if (subagent) record.scope.agent = "sidechain";
      if (record.scope.agent !== "sidechain") continue;
      record.scope.agentType = resolveAgentType(subDir, record.scope.agentId, agentTypeCache, coverage.agentMeta);
    }
    groups.push(records);
  }

  const merged = mergeRecords(groups);
  coverage.requestsDeduped = merged.records.length;
  coverage.duplicateRowsRemoved += merged.duplicatesRemoved;
  return { records: merged.records, coverage, mainWake };
}

// ---------------------------------------------------------------------------
// 깨어난 원인 (RPL-141): 메인 세션이 어떤 신호 때문에 깨어나 요청했는지 센다.
// 메인 세션 행을 순서대로 읽으며 "현재 원인"을 들고 있다가, 뒤따르는 assistant 요청을 그 원인에 붙인다.
// 본문(message.content 텍스트)은 아래 판정에만 쓰고 출력에는 넣지 않는다.
// ---------------------------------------------------------------------------

export const WAKE_CAUSE_LABELS = Object.freeze({
  owner: "사용자 입력",
  agent_message: "다른 에이전트 메시지",
  agent_notification: "하위 에이전트 완료 알림",
  remote_notification: "원격 알림",
  stop_hook: "Stop 훅",
  compaction: "압축 요약",
  unknown: "원인 미확인",
});
const WAKE_UNKNOWN = "unknown";
const WAKE_CAUSE_ORDER = Object.freeze(Object.keys(WAKE_CAUSE_LABELS));
const STOP_HOOK_PREFIX = "Stop hook feedback";
const REMOTE_NOTIFICATION_MARK = "queued-remote-notifications";

// 본문 텍스트. content 는 문자열이거나 블록 배열이다(text 블록만 쓴다).
function messageBodyText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((block) => (asObj(block)?.type === "text" && typeof block.text === "string" ? block.text : "")).join("");
}

// 원인 판정: user 행(깨어남)과 attachment.queued_command 행(도중 도착)이 같이 쓴다. body 는 본문 텍스트(판정에만 쓴다).
// 원인을 정하면 그 원인을, 원인을 바꾸지 않는 행이면 null 을 돌려준다. 판정 순서는 고정이다.
function wakeCauseOfRow(top, body) {
  if (top.isCompactSummary === true) return "compaction";
  const kind = asStr(asObj(top.origin)?.kind);
  if (kind === "human") return "owner";
  if (kind === "peer") return "agent_message";
  if (kind === "task-notification") {
    return body.includes(REMOTE_NOTIFICATION_MARK) ? "remote_notification" : "agent_notification";
  }
  if (kind !== null) return WAKE_UNKNOWN; // 모르는 origin.kind 는 isMeta 보다 먼저 unknown 으로 보낸다.
  if (top.isMeta === true && body.startsWith(STOP_HOOK_PREFIX)) return "stop_hook";
  if (top.isMeta === true) return null; // 스킬 본문 등 메타 행은 원인을 바꾸지 않는다.
  return WAKE_UNKNOWN;
}

// user 행: tool_result 는 원인을 바꾸지 않는다. 나머지는 깨어남이다.
function wakeCauseOfUserRow(top) {
  const content = asObj(top.message)?.content;
  if (Array.isArray(content) && content.some((block) => asObj(block)?.type === "tool_result")) return null;
  return wakeCauseOfRow(top, messageBodyText(content));
}

// queued_command 행: 턴을 시작하지 않고 턴 도중에 도착한 신호다. prompt 가 본문이다.
function wakeCauseOfQueuedRow(attachment) {
  return wakeCauseOfRow(attachment, typeof attachment.prompt === "string" ? attachment.prompt : "");
}

// 도구 이름. mcp__서버__도구 는 서버까지만 묶는다(도구 이름 조각은 출력에 넣지 않는다).
function toolGroupName(name) {
  if (name.startsWith("mcp__")) {
    const server = name.split("__")[1];
    if (server) return `mcp__${server}`;
  }
  return name;
}

// 메인 세션 텍스트 한 덩어리를 원인별 집계와 도구 호출 수로 바꾼다. 하위 에이전트 행(isSidechain)은 뺀다.
// 요청은 requestId(없으면 message.id) 기준으로 한 번만 세며, 같은 요청이 여러 행으로 나뉜 경우 도구는 tool_use id 로 중복을 뺀다.
export function analyzeMainWakeText(text) {
  const buckets = new Map(); // cause -> { turns, records, midTurnArrivals, requestsAfterArrival }
  const bucketOf = (cause) => {
    if (!buckets.has(cause)) buckets.set(cause, { turns: 0, records: [], midTurnArrivals: 0, requestsAfterArrival: 0 });
    return buckets.get(cause);
  };
  const seenRequests = new Set();
  const seenTools = new Set();
  const toolCounts = new Map();
  let cause = WAKE_UNKNOWN; // 턴을 시작한 원인. 도중 도착은 이 값을 바꾸지 않는다.
  let arrivalCause = null; // 마지막 도착 뒤, 다음 깨어남 또는 다음 도착 전까지 열린 창의 원인

  for (const line of String(text ?? "").split("\n")) {
    if (line.trim() === "") continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const top = asObj(row);
    if (!top || top.isSidechain === true) continue;

    if (top.type === "user") {
      const next = wakeCauseOfUserRow(top);
      if (next !== null) {
        cause = next;
        bucketOf(cause).turns += 1;
        arrivalCause = null; // 깨어남은 도착 창을 닫는다.
      }
      continue;
    }
    if (top.type === "attachment") {
      const attachment = asObj(top.attachment);
      if (attachment?.type !== "queued_command") continue;
      const arrival = wakeCauseOfQueuedRow(attachment);
      if (arrival === null) continue;
      bucketOf(arrival).midTurnArrivals += 1;
      arrivalCause = arrival; // 다음 도착 또는 깨어남 전까지 도착 뒤 요청을 참고값으로 센다.
      continue;
    }
    if (top.type !== "assistant") continue;

    const message = asObj(top.message);
    const requestKey = asStr(top.requestId) ?? asStr(message?.id);
    const content = Array.isArray(message?.content) ? message.content : [];
    for (const block of content) {
      const b = asObj(block);
      if (b?.type !== "tool_use") continue;
      const name = toolGroupName(asStr(b.name) ?? "UNKNOWN");
      // 이름 대신 원본 이름으로 중복 키를 만든다(같은 도구가 다른 요청에서 쓰였으면 다른 호출이다).
      const rawName = asStr(b.name) ?? "UNKNOWN";
      const callKey = asStr(b.id) ?? `${requestKey ?? ""}\u0000${rawName}`;
      if (seenTools.has(callKey)) continue;
      seenTools.add(callKey);
      toolCounts.set(name, (toolCounts.get(name) ?? 0) + 1);
    }

    // parseClaudeSessionJsonl 은 한 줄에 대해 요청 record 를 0건 또는 1건 만든다(필드 허용 목록은 거기서만 관리한다).
    const [record] = parseClaudeSessionJsonl(line).records;
    if (!record) continue;
    if (seenRequests.has(record.identity.requestId)) continue;
    seenRequests.add(record.identity.requestId);
    bucketOf(cause).records.push(record);
    if (arrivalCause !== null) bucketOf(arrivalCause).requestsAfterArrival += 1; // 참고값: 위 요청과 겹치므로 더하지 않는다.
  }

  // 메인 요청이 하나도 없는 세션은 기존 출력을 유지하려고 빈 목록을 낸다.
  // 그 밖에는 요청·깨어남·도중 도착 중 하나라도 있는 원인을 남긴다. 원인별 요청 합은 메인 요청 수와 같다.
  const totalRequests = [...buckets.values()].reduce((sum, bucket) => sum + bucket.records.length, 0);
  const wakeCauses = totalRequests === 0
    ? []
    : [...buckets.entries()]
    .filter(([, bucket]) => bucket.records.length > 0 || bucket.turns > 0 || bucket.midTurnArrivals > 0)
    .map(([key, bucket]) => {
      const group = summarizeGroup(bucket.records);
      return {
        cause: key,
        label: WAKE_CAUSE_LABELS[key],
        turns: bucket.turns,
        requests: group.requests,
        tokens: group.tokens,
        unknown: group.unknown,
        cacheWrite: cacheWriteOf(bucket.records),
        midTurnArrivals: bucket.midTurnArrivals,
        requestsAfterArrival: bucket.requestsAfterArrival,
      };
    })
    .sort((a, b) => b.requests - a.requests || b.turns - a.turns || WAKE_CAUSE_ORDER.indexOf(a.cause) - WAKE_CAUSE_ORDER.indexOf(b.cause));
  const mainTools = [...toolCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { wakeCauses, mainTools };
}

// 캐시 쓰기 = 1h + 5m. 한쪽이라도 없는 요청은 합산에서 빼고 미확인 건수로 센다(부분 합을 전체처럼 보이지 않게).
function cacheWriteOf(records) {
  if (records.length === 0) return { total: 0, unknown: 0 };
  let total = null;
  let unknown = 0;
  for (const record of records) {
    const a = record.usage.cacheWrite1h;
    const b = record.usage.cacheWrite5m;
    if (a === null || b === null) {
      unknown += 1;
      continue;
    }
    total = (total ?? 0) + a + b;
  }
  return { total, unknown };
}

function formatPartial(total, unknown) {
  if (total === null) return "UNKNOWN";
  const value = total.toLocaleString("en-US");
  return unknown > 0 ? `${value} (미확인 ${unknown}건 제외)` : value;
}

// 깨어난 원인 줄. 기록이 없으면 null을 돌려 줄을 빼므로 기존 출력은 그대로 남는다.
function wakeCauseLine(causes) {
  if (!causes || causes.length === 0) return null;
  const parts = causes.map(
    (c) => `${c.label} ${c.turns}번·요청 ${c.requests}건·캐시 읽기 ${formatPartial(c.tokens.cacheRead, c.unknown.cacheRead)}`,
  );
  return `깨어난 원인별(main): ${parts.join(" / ")}`;
}

// 도중 도착 줄. 도착이 없으면 null을 돌려 줄을 뺀다. 횟수는 신호 수이지 에이전트 수가 아니다(한 에이전트가 메시지와 완료 알림을 둘 다 낼 수 있다).
// 도착 뒤 요청 수는 참고값이며 위 요청 수와 겹치므로 더하지 않는다.
function midTurnLine(causes) {
  const arrived = (causes ?? []).filter((c) => c.midTurnArrivals > 0);
  if (arrived.length === 0) return null;
  const parts = arrived.map((c) => `${c.label} ${c.midTurnArrivals}건(도착 뒤 요청 ${c.requestsAfterArrival}건, 참고)`);
  return `도중 도착 신호(main, 신호 수·에이전트 수 아님, 요청과 겹침): ${parts.join(" / ")}`;
}

// 도구 줄. 상위 5개만 쓴다. 기록이 없으면 null.
function mainToolsLine(tools) {
  if (!tools || tools.length === 0) return null;
  return `main 도구: ${tools.slice(0, 5).map((t) => `${t.name} ${t.count}`).join(" / ")}`;
}

function f1RoleLabel(group) {
  if (group.agentType === "main") return "main";
  if (group.agentType === "UNKNOWN") return "UNKNOWN";
  return group.distinctAgents > 0 ? `${group.agentType}(에이전트 ${group.distinctAgents}개)` : group.agentType;
}

// F1 보고에 붙이는 한국어 사용량 블록. summary 는 summarizeUsage(records, {groupBy:"agent"}) 결과여야 한다.
// 관측되지 않은 값은 0이 아니라 UNKNOWN 으로 쓴다. 기록이 0건인 세션만 0이 나온다.
// 출력에는 프롬프트·내용·description·파일 경로·세션 id 를 넣지 않는다.
export function claudeSessionUsageF1Block(summary) {
  const records = summary.records ?? [];
  const totals = summary.totals;
  const cacheWrite = cacheWriteOf(records);
  const lines = [];
  lines.push("사용량 (Claude 세션 기록 관측값, 공식 청구 아님 · 비용 UNKNOWN)");
  lines.push(
    `- 합계: 요청 ${totals.requests}건 · 입력 ${formatPartial(totals.tokens.input, totals.unknown.input)} · 출력 ${formatPartial(totals.tokens.output, totals.unknown.output)} · 캐시 읽기 ${formatPartial(totals.tokens.cacheRead, totals.unknown.cacheRead)} · 캐시 쓰기 ${formatPartial(cacheWrite.total, cacheWrite.unknown)}`,
  );

  const groupPart = (label, group) => {
    const base = `${label} ${group.requests}건 출력 ${formatPartial(group.tokens.output, group.unknown.output)}`;
    // 어드바이저 호출 수는 관측된 그룹에만 붙인다(없으면 기존 문구 그대로).
    return group.advisor && group.advisor.observedRequests > 0
      ? `${base} · 어드바이저 호출 ${formatPartial(group.advisor.calls, group.advisor.callsUnknownRequests)}`
      : base;
  };
  const roleGroups = summary.groupBy === "agent" ? (summary.groups ?? []) : summarizeUsage(records, { groupBy: "agent" }).groups;
  lines.push(
    roleGroups.length === 0
      ? "- 역할별: 기록 없음"
      : `- 역할별: ${roleGroups.map((g) => groupPart(f1RoleLabel(g), g)).join(" / ")}`,
  );
  const modelGroups = summarizeUsage(records, { groupBy: "model" }).groups;
  lines.push(
    modelGroups.length === 0
      ? "- 모델별: 기록 없음"
      : `- 모델별: ${modelGroups.map((g) => groupPart(g.model, g)).join(" / ")}`,
  );
  const wakeLine = wakeCauseLine(summary.wakeCauses);
  if (wakeLine) lines.push(`- ${wakeLine}`);
  const arrivalLine = midTurnLine(summary.wakeCauses);
  if (arrivalLine) lines.push(`- ${arrivalLine}`);
  const toolsLine = mainToolsLine(summary.mainTools);
  if (toolsLine) lines.push(`- ${toolsLine}`);
  const advisor = advisorLine(totals.advisor);
  if (advisor) lines.push(`- ${advisor}`);
  if (summary.experiment) lines.push(`- 실험 arm: ${summary.experiment.arm}`);
  lines.push(`- ${SESSION_SCOPE_NOTICE}`);
  return `${lines.join("\n")}\n`;
}

// usage session 인자 처리. 반환값은 종료 코드: 잘못된 인자 2, 세션을 찾지 못함 1, 성공 0.
export function runUsageSessionCommand(rest, { env = process.env, stdout, stderr } = {}) {
  const fail = (message) => {
    stderr.write(`${message}\n`);
    for (const line of USAGE_TEXT) stderr.write(`${line}\n`);
    return 2;
  };

  let sessionId = null;
  let f1 = false;
  let json = false;
  let root = null;
  let arm = null;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === "--session") {
      if (sessionId !== null) return fail("--session given more than once");
      const value = rest[i + 1];
      if (typeof value !== "string" || value.startsWith("--")) return fail("--session requires a session id");
      // 값을 메시지에 되돌려 쓰지 않는다(임의 문자열이 출력에 섞이지 않게).
      if (!SESSION_ID_RE.test(value)) return fail("invalid session id: 영문·숫자·하이픈 1~64자여야 합니다");
      sessionId = value;
      i += 1;
    } else if (arg === "--f1") {
      if (f1) return fail("--f1 given more than once");
      f1 = true;
    } else if (arg === "--json") {
      if (json) return fail("--json given more than once");
      json = true;
    } else if (arg === "--root") {
      if (root !== null) return fail("--root given more than once");
      const value = rest[i + 1];
      if (typeof value !== "string" || value === "" || value.startsWith("--")) return fail("--root requires a directory");
      root = value;
      i += 1;
    } else if (arg === "--arm") {
      if (arm !== null) return fail("--arm given more than once");
      const value = rest[i + 1];
      if (typeof value !== "string" || value === "" || value.startsWith("--")) return fail("--arm requires a name");
      arm = value;
      i += 1;
    } else {
      return fail(`unknown argument: ${arg}`);
    }
  }
  if (f1 && json) return fail("--f1 and --json cannot be combined");
  const picked = pickExperimentArm(arm, env);
  if (!picked.ok) return fail(ARM_INVALID_MESSAGE);

  const resolvedRoot = root ?? path.join(env.HOME || "", ".claude", "projects");
  if (sessionId === null) {
    const latest = findLatestMainSession(resolvedRoot);
    if (!latest) {
      stderr.write("Claude 세션 기록을 찾지 못했습니다. --root 로 지정할 수 있습니다.\n");
      return 1;
    }
    sessionId = latest.sessionId;
  }

  const { records, coverage, mainWake } = collectClaudeSessionUsage({ root: resolvedRoot, sessionId });
  if (!coverage.sessionFound) {
    stderr.write("세션을 찾지 못했습니다. --session 값을 확인하거나 --root 로 지정하세요.\n");
    return 1;
  }
  const summary = {
    ...summarizeUsage(records, { groupBy: "agent", window: null, coverage, experiment: picked.experiment }),
    wakeCauses: mainWake?.wakeCauses ?? [],
    mainTools: mainWake?.mainTools ?? [],
  };

  if (json) {
    const byModel = summarizeUsage(records, { groupBy: "model" }).groups;
    // 세션 id 는 출력하지 않는다(F1 블록과 같은 노출 기준). 세션 단위 records 에서 scope.sessionId 만 뺀다.
    const safeRecords = summary.records.map((record) => ({ ...record, scope: { ...record.scope, sessionId: null } }));
    stdout.write(`${JSON.stringify({ ...summary, records: safeRecords, schema: SESSION_USAGE_SCHEMA, byModel }, null, 2)}\n`);
  } else if (f1) {
    stdout.write(claudeSessionUsageF1Block(summary));
  } else {
    stdout.write(`세션 기준 (메인 + 하위 에이전트)\n${claudeSessionUsageF1Block(summary)}`);
  }
  return 0;
}
